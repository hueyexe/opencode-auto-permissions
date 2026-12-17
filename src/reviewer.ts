import { REVIEWER_AGENT_ID } from "./agent.ts"
import { OpenCodeClientAdapter } from "./opencode-client.ts"
import { parseConfig, type Config } from "./config.ts"
import {
  collectReviewInput,
  isRequestPending,
  normalizeAskedEvent,
  normalizeRepliedEvent,
} from "./context.ts"
import { applyDeterministicPolicy } from "./policy.ts"
import { buildReviewPrompt } from "./prompt.ts"
import type {
  Decision,
  PermissionEvaluation,
  PermissionProtocol,
  PermissionRequest,
  ReviewInput,
  ReviewModel,
  ReviewerClient,
  RuntimeContext,
} from "./types.ts"
import { parseDecision } from "./verdict.ts"
import { describeError, failureCategory, writeDiagnostic } from "./diagnostics.ts"

export interface ReviewerOverrides {
  client?: ReviewerClient
  protocols?: PermissionProtocol[]
  onDecision?(request: PermissionRequest, decision: Decision, shadow: boolean): void
  onFailure?(request: PermissionRequest, error: unknown): void
}

export function installReviewer(context: RuntimeContext, overrides: ReviewerOverrides = {}): () => void {
  const config = parseConfig(context.options)
  const client = overrides.client ?? new OpenCodeClientAdapter(context.client, config.askOnUncertainty)
  const inFlight = new Map<string, AbortController>()
  const sharedReviews = new Map<string, Promise<Decision>>()
  const sessionApprovals = new Set<string>()
  const sharedReviewController = new AbortController()
  const configuredProtocols: PermissionProtocol[] = overrides.protocols ?? ["stable", "v2"]
  const protocols = new Set(configuredProtocols)
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "plugin_started",
  })
  void client.prewarm?.().catch(() => undefined)

  const offReplied = context.data.on("permission.v2.replied", (event) => {
    const reply = normalizeRepliedEvent(event)
    if (reply) cancelReview(config, inFlight, reply.requestID)
  })
  const offStableReplied = context.data.on("permission.replied", (event) => {
    const reply = normalizeRepliedEvent(event)
    if (reply) cancelReview(config, inFlight, reply.requestID)
  })

  const offAsked = context.data.on("permission.v2.asked", (event) => {
    const asked = normalizeAskedEvent(event)
    if (!asked || !protocols.has(asked.protocol) || inFlight.has(asked.id))
      return

    const controller = new AbortController()
    const startedAt = performance.now()
    writeReceived(config, asked)
    inFlight.set(asked.id, controller)
    void reviewAndReply(context, client, config, asked, controller.signal, overrides, startedAt, sharedReviews, sessionApprovals, sharedReviewController.signal)
      .catch(async (error) => {
        if (controller.signal.aborted) return
        await rejectAfterFailure(context, client, config, asked, startedAt, error, overrides)
      })
      .finally(() => {
        if (inFlight.get(asked.id) === controller) inFlight.delete(asked.id)
      })
  })
  const offStableAsked = context.data.on("permission.asked", (event) => {
    const normalized = normalizeAskedEvent(event)
    const asked = normalized && configuredProtocols.length === 1
      ? { ...normalized, protocol: configuredProtocols[0]! }
      : normalized
    if (!asked || !protocols.has(asked.protocol) || inFlight.has(asked.id))
      return
    const controller = new AbortController()
    const startedAt = performance.now()
    writeReceived(config, asked)
    inFlight.set(asked.id, controller)
    void reviewAndReply(context, client, config, asked, controller.signal, overrides, startedAt, sharedReviews, sessionApprovals, sharedReviewController.signal)
      .catch(async (error) => {
        if (controller.signal.aborted) return
        await rejectAfterFailure(context, client, config, asked, startedAt, error, overrides)
      })
      .finally(() => {
        if (inFlight.get(asked.id) === controller) inFlight.delete(asked.id)
      })
  })

  return () => {
    offAsked()
    offStableAsked()
    offReplied()
    offStableReplied()
    for (const controller of inFlight.values()) controller.abort("plugin disposed")
    sharedReviewController.abort("plugin disposed")
    inFlight.clear()
    sharedReviews.clear()
    sessionApprovals.clear()
  }
}

export interface EvaluateRegistration {
  dispose(): Promise<void>
}

export type EvaluateRegistrar = (
  name: "evaluate",
  callback: (input: PermissionEvaluation) => Promise<void>,
) => Promise<EvaluateRegistration>

/**
 * Reviews asks through the V2 permission evaluation hook. It runs before a
 * permission request exists, so the verdict also applies where replying to
 * `permission.asked` cannot suppress the prompt (for example OpenCode Desktop).
 */
export function installEvaluateReviewer(context: RuntimeContext, register: EvaluateRegistrar): () => void {
  const config = parseConfig(context.options)
  const client = new OpenCodeClientAdapter(context.client, config.askOnUncertainty)
  const sharedReviews = new Map<string, Promise<Decision>>()
  const sessionApprovals = new Set<string>()
  const controller = new AbortController()
  let registration: EvaluateRegistration | undefined
  let disposed = false

  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "plugin_started",
  })
  void client.prewarm?.().catch(() => undefined)

  void register("evaluate", async (evaluation) => {
    if (controller.signal.aborted) return
    await evaluatePermission(
      context,
      { config, client, sharedReviews, sessionApprovals, overrides: {}, signal: controller.signal },
      evaluation,
      controller.signal,
      performance.now(),
    )
  })
    .then((value) => {
      if (disposed) {
        void value.dispose()
        return
      }
      registration = value
    })
    .catch((error) => {
      writeDiagnostic(config.diagnosticsPath, {
        timestamp: new Date().toISOString(),
        event: "failure",
        failureCategory: failureCategory(error),
        errorMessage: describeError(error).message,
      })
    })

  return () => {
    disposed = true
    controller.abort("plugin disposed")
    void registration?.dispose()
    sharedReviews.clear()
    sessionApprovals.clear()
  }
}

async function evaluatePermission(
  context: RuntimeContext,
  runtime: ReviewRuntime,
  evaluation: PermissionEvaluation,
  parentSignal: AbortSignal,
  startedAt: number,
): Promise<void> {
  if (evaluation.effect !== "ask" || parentSignal.aborted) return
  // The hidden reviewer's own session must never be reviewed recursively.
  if (evaluation.agent === REVIEWER_AGENT_ID) return

  const source = evaluationSource(evaluation.source)
  const request: PermissionRequest = {
    id: `evaluate:${evaluation.sessionID}:${evaluation.action}`,
    sessionID: evaluation.sessionID,
    action: evaluation.action,
    resources: [...evaluation.resources],
    // shortcut: evaluation exposes no save patterns, so session approvals only
    // apply on the asked-event path; add them here if the hook exposes save.
    always: [],
    ...(source ? { source } : {}),
    protocol: "v2",
  }
  writeReceived(runtime.config, request)

  try {
    const reviewed = await reviewRequest(context, runtime, request, parentSignal, startedAt)
    if (!reviewed || parentSignal.aborted) return
    if (reviewed.decision.kind === "ask") {
      evaluation.message ??= reviewed.decision.reason
      writeDecision(runtime.config, request, startedAt, reviewed.decision, reviewed.source, "manual")
      return
    }
    if (reviewed.decision.kind === "deny") {
      evaluation.effect = "deny"
      evaluation.message = `Auto Permissions blocked this action: ${reviewed.decision.reason}`
      writeDecision(runtime.config, request, startedAt, reviewed.decision, reviewed.source, "hook")
      return
    }
    evaluation.effect = "allow"
    writeDecision(runtime.config, request, startedAt, reviewed.decision, reviewed.source, "hook", "once")
  } catch (error) {
    if (parentSignal.aborted) return
    writeFailure(runtime.config, request, startedAt, error)
    if (runtime.config.shadow || failureCategory(error) === "cancelled") return
    const reason = failureCategory(error) === "timeout"
      ? "Permission review timed out before a safety decision was made, so the action remains blocked. This was not a safety denial."
      : "Permission review could not complete, so the action remains blocked. This was not a safety denial."
    evaluation.effect = "deny"
    evaluation.message = `Auto Permissions blocked this action: ${reason}`
  }
}

function evaluationSource(value: PermissionEvaluation["source"]): PermissionRequest["source"] {
  if (value?.type !== "tool" || typeof value.messageID !== "string") return undefined
  const callID = typeof value.id === "string" ? value.id : value.callID
  return typeof callID === "string" && callID
    ? { type: "tool", messageID: value.messageID, callID }
    : undefined
}

interface ReviewRuntime {
  config: Config
  client: ReviewerClient
  sharedReviews: Map<string, Promise<Decision>>
  sessionApprovals: Set<string>
  overrides: ReviewerOverrides
  signal: AbortSignal
}

interface ReviewedDecision {
  decision: Decision
  input: ReviewInput
  source: "policy" | "model" | "session"
}

async function reviewRequest(
  context: RuntimeContext,
  runtime: ReviewRuntime,
  request: PermissionRequest,
  parentSignal: AbortSignal,
  startedAt: number,
): Promise<ReviewedDecision | null> {
  const { config, client, sharedReviews, sessionApprovals, overrides, signal } = runtime
  const input = await collectReviewInput(context, request, config.userMessageCount)
  if (parentSignal.aborted) return null

  const policyDecision = applyDeterministicPolicy(input)
  const approvalKey = reusableApprovalKey(config, request, input)
  const cachedDecision = !policyDecision && approvalKey && sessionApprovals.has(approvalKey)
    ? {
        kind: "allow" as const,
        reasonCode: "session_approval_reused",
        reason: "Reuses an approved narrow pattern from this session.",
      }
    : undefined
  const reviewKey = concurrentReviewKey(request, input)
  let shared = sharedReviews.get(reviewKey)
  if (!policyDecision && !cachedDecision && !shared) {
    shared = modelDecision(context, client, config, input, signal)
    sharedReviews.set(reviewKey, shared)
    void shared.finally(() => {
      if (sharedReviews.get(reviewKey) === shared) sharedReviews.delete(reviewKey)
    }).catch(() => undefined)
  }
  const decision = policyDecision ?? cachedDecision ?? (await shared!)
  if (parentSignal.aborted) return null

  if (approvalKey && (decision.kind === "allow" || decision.kind === "allow_session")) {
    sessionApprovals.add(approvalKey)
  }

  overrides.onDecision?.(request, decision, config.shadow)
  const source = decisionSource(policyDecision, cachedDecision)
  if (config.shadow) {
    writeDecision(config, request, startedAt, decision, source)
    return null
  }
  return { decision, input, source }
}

async function reviewAndReply(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  request: PermissionRequest,
  parentSignal: AbortSignal,
  overrides: ReviewerOverrides,
  startedAt: number,
  sharedReviews: Map<string, Promise<Decision>>,
  sessionApprovals: Set<string>,
  sharedReviewSignal: AbortSignal,
): Promise<void> {
  const reviewed = await reviewRequest(
    context,
    { config, client, sharedReviews, sessionApprovals, overrides, signal: sharedReviewSignal },
    request,
    parentSignal,
    startedAt,
  )
  if (!reviewed || parentSignal.aborted) return
  const { decision, input, source } = reviewed

  const pending = await isRequestPending(context, request)
  if (!pending || parentSignal.aborted) return

  if (decision.kind === "ask") {
    writeDecision(config, request, startedAt, decision, source, "manual")
    return
  }

  if (decision.kind === "allow" || decision.kind === "allow_session") {
    const reply = decision.kind === "allow_session" && eligibleForSessionApproval(config, request, input)
      ? "always"
      : "once"
    const result = await client.reply({
      sessionID: request.sessionID,
      requestID: request.id,
      reply,
      protocol: request.protocol,
    })
    writeDecision(
      config,
      request,
      startedAt,
      decision,
      source,
      result,
      reply === "always" ? "session" : "once",
    )
    return
  }

  const result = await client.reply({
    sessionID: request.sessionID,
    requestID: request.id,
    reply: "reject",
    message: `Auto Permissions blocked this action: ${decision.reason}`,
    protocol: request.protocol,
  })
  context.showToast?.({ title: "Blocked", message: decision.reason, variant: "warning", duration: 4_000 })
  writeDecision(config, request, startedAt, decision, source, result)
  if (result === "replied") context.resumeAfterDenial?.(request.sessionID, decision.reason, "denied")
}

async function rejectAfterFailure(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  request: PermissionRequest,
  startedAt: number,
  error: unknown,
  overrides: ReviewerOverrides,
): Promise<void> {
  writeFailure(config, request, startedAt, error)
  overrides.onFailure?.(request, error)
  if (config.shadow || !(await isRequestPending(context, request))) return

  const category = failureCategory(error)
  const reason = category === "timeout"
    ? "Permission review timed out before a safety decision was made, so the action remains blocked. This was not a safety denial."
    : "Permission review could not complete, so the action remains blocked. This was not a safety denial."
  const result = await client.reply({
    sessionID: request.sessionID,
    requestID: request.id,
    reply: "reject",
    message: `Auto Permissions blocked this action: ${reason}`,
    protocol: request.protocol,
  })
  context.showToast?.({ title: "Blocked", message: reason, variant: "warning", duration: 4_000 })
  if (result === "replied") context.resumeAfterDenial?.(request.sessionID, reason, "review_failed")
}

function eligibleForSessionApproval(
  config: Config,
  request: PermissionRequest,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
): boolean {
  if (!config.sessionApprovals || request.always.length === 0) return false
  if (request.always.some((pattern) => isBroadPattern(pattern))) return false
  if ([...request.resources, ...request.always].some((value) => isSensitiveTarget(value))) return false
  if (["read", "glob", "grep", "list", "lsp"].includes(request.action)) return true
  if (request.action !== "shell" && request.action !== "bash") return false
  const command = typeof input.request.toolInput === "object" && input.request.toolInput !== null
    ? Reflect.get(input.request.toolInput, "command")
    : input.request.resources.join(" && ")
  if (typeof command !== "string") return false
  return !isSensitiveTarget(command)
    && !/\b(?:sudo|rm|rmdir|shred|git\s+(?:push|reset|clean|rebase)|npm\s+publish|pnpm\s+publish|yarn\s+npm\s+publish|deploy|terraform\s+apply|kubectl\s+(?:apply|delete)|curl\b[^\n|]*\|\s*(?:ba|z|k)?sh)\b/i.test(command)
}

function reusableApprovalKey(
  config: Config,
  request: PermissionRequest,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
): string | undefined {
  if (!eligibleForSessionApproval(config, request, input)) return undefined
  return JSON.stringify([input.context.rootSessionID, request.action, request.always])
}

function concurrentReviewKey(
  request: PermissionRequest,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
): string {
  return JSON.stringify([input.context.rootSessionID, request.action, request.resources, input.request.toolInput])
}

function decisionSource(
  policyDecision: Decision | null,
  cachedDecision: Decision | undefined,
): "policy" | "model" | "session" {
  return policyDecision ? "policy" : cachedDecision ? "session" : "model"
}

function isBroadPattern(pattern: string): boolean {
  const value = pattern.trim()
  return !value || value === "*" || value === "**" || /^[\\/]?(?:tmp|home|Users)[\\/][*?]+$/i.test(value)
    || /^[*?]/.test(value) || /\*\*/.test(value)
    || /^(?:git|npm|pnpm|yarn|bun|cargo|go|sudo|rm)\s+[*?]+$/i.test(value)
}

function isSensitiveTarget(value: string): boolean {
  return /(?:^|[\\/])(?:\.ssh|\.aws|\.gnupg|Keychains?|credentials?|tokens?)(?:[\\/]|$)|(?:^|[\\/])\.env(?:\.|$)/i.test(value)
}

function writeDecision(
  config: Config,
  request: PermissionRequest,
  startedAt: number,
  decision: Decision,
  source: "policy" | "model" | "session",
  replyResult?: "replied" | "not_found" | "manual" | "hook",
  approvalScope?: "once" | "session",
): void {
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    requestID: request.id,
    sessionID: request.sessionID,
    protocol: request.protocol,
    action: request.action,
    resourceCount: request.resources.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    event: "decision",
    source,
    decision: decision.kind,
    reasonCode: decision.reasonCode,
    reason: decision.reason,
    shadow: config.shadow,
    ...(replyResult ? { replyResult } : {}),
    ...(approvalScope ? { approvalScope } : {}),
  })
}

function writeFailure(config: Config, request: PermissionRequest, startedAt: number, error: unknown): void {
  const described = describeError(error)
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    requestID: request.id,
    sessionID: request.sessionID,
    protocol: request.protocol,
    action: request.action,
    resourceCount: request.resources.length,
    elapsedMs: Math.round(performance.now() - startedAt),
    event: "failure",
    failureCategory: failureCategory(error),
    errorName: described.name,
    errorMessage: described.message,
    ...(described.tag ? { errorTag: described.tag } : {}),
    ...(described.code !== undefined ? { errorCode: described.code } : {}),
    ...(described.status !== undefined ? { errorStatus: described.status } : {}),
  })
}

function writeReceived(config: Config, request: PermissionRequest): void {
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "request_received",
    requestID: request.id,
    sessionID: request.sessionID,
    protocol: request.protocol,
    action: request.action,
    resourceCount: request.resources.length,
  })
}

function cancelReview(config: Config, inFlight: Map<string, AbortController>, requestID: string): void {
  const controller = inFlight.get(requestID)
  if (!controller || controller.signal.aborted) return
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "request_cancelled",
    requestID,
  })
  controller.abort("permission resolved")
}

async function modelDecision(
  context: RuntimeContext,
  client: ReviewerClient,
  config: Config,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
  parentSignal: AbortSignal,
): Promise<Decision> {
  const inheritedModel = input.context.model
  const candidates: ReviewModel[] = []
  if (config.model) {
    candidates.push(config.model)
    if (inheritedModel && !sameModelId(inheritedModel, config.model)) {
      // Reviewer-only variants may not exist on the session's provider.
      candidates.push(inheritedModel)
    }
  } else if (inheritedModel) {
    candidates.push({ ...inheritedModel, ...(config.variant ? { variant: config.variant } : {}) })
  }
  if (candidates.length === 0) throw new Error("Auto Permissions could not determine the requesting session model")

  let lastError: unknown
  for (const [index, model] of candidates.entries()) {
    if (parentSignal.aborted) throw new DOMException("Review cancelled", "AbortError")
    const diagnostic = {
      sessionID: input.context.rootSessionID,
      providerID: model.providerID,
      modelID: model.id,
      ...(model.variant ? { variant: model.variant } : {}),
      attempt: index + 1,
    }
    writeDiagnostic(config.diagnosticsPath, {
      ...diagnostic, timestamp: new Date().toISOString(), event: "model_attempt",
    })
    try {
      const decision = await singleModelDecision(client, config, input, parentSignal, model)
      writeDiagnostic(config.diagnosticsPath, {
        ...diagnostic, timestamp: new Date().toISOString(), event: "model_decision", decision: decision.kind,
      })
      return decision
    } catch (error) {
      // A cancelled review must not trigger a fallback review.
      if (parentSignal.aborted) throw error
      writeDiagnostic(config.diagnosticsPath, {
        ...diagnostic, timestamp: new Date().toISOString(), event: "model_failure",
        failureCategory: failureCategory(error), errorMessage: describeError(error).message,
      })
      lastError = error
    }
  }
  throw lastError
}

/**
 * Tries the dedicated reviewer model first and falls back to the requesting
 * session's model once when that model times out, errors, or returns an
 * invalid decision. A valid deny verdict is authoritative and never retried
 * on another model. Each attempt receives the full timeout budget so a slow
 * primary does not consume the fallback's window.
 */
async function singleModelDecision(
  client: ReviewerClient,
  config: Config,
  input: Awaited<ReturnType<typeof collectReviewInput>>,
  parentSignal: AbortSignal,
  model: ReviewModel,
): Promise<Decision> {
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort("review timed out"), config.timeoutMs)
  const abort = () => timeout.abort(parentSignal.reason)
  parentSignal.addEventListener("abort", abort, { once: true })
  let rejectOnAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => reject(new DOMException("Review aborted", "AbortError"))
    timeout.signal.addEventListener("abort", rejectOnAbort, { once: true })
  })

  try {
    if (parentSignal.aborted) abort()
    let structured: unknown
    try {
      structured = await Promise.race([aborted, client.generate({
        prompt: buildReviewPrompt(input),
        model,
        parentSessionID: input.context.rootSessionID,
        ...(input.context.directory ? { location: { directory: input.context.directory } } : {}),
        signal: timeout.signal,
      })])
    } catch (error) {
      if (timeout.signal.aborted && !parentSignal.aborted) throw new Error("Permission review timed out")
      throw error
    }
    const decision = parseDecision(structured, config.askOnUncertainty)
    if (!decision) throw new Error("Reviewer returned an invalid decision")
    return decision
  } finally {
    clearTimeout(timer)
    timeout.signal.removeEventListener("abort", rejectOnAbort)
    parentSignal.removeEventListener("abort", abort)
  }
}

function sameModelId(left: ReviewModel, right: ReviewModel): boolean {
  return left.providerID === right.providerID && left.id === right.id
}
