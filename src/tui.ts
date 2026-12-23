import { Plugin } from "@opencode-ai/plugin/tui"
import type { Context } from "@opencode-ai/plugin/tui/plugin"
import { REVIEWER_AGENT_ID, SERVER_REVIEW_MARKER } from "./agent.ts"
import { denialContinuation, sameLocation, SERVER_PLUGIN_ID } from "./context.ts"

import { describeError, writeDiagnostic } from "./diagnostics.ts"
import { installReviewer } from "./reviewer.ts"
import { resolveConfig } from "./settings.ts"
import { protocolForVersion } from "./stable.ts"
import type { DenialKind, RuntimeContext } from "./types.ts"
import { PLUGIN_VERSION } from "./version.ts"

export const id = "opencode.auto-permissions"

const plugin = Plugin.define({
  id,
  async setup(context) {
    if (await serverOwnsV2Review(context)) return
    const config = resolveConfig(context.options)
    const dispose = installReviewer(fromContext(context), { protocols: ["v2"], getConfig: () => config })
    return reconcileServerOwnership(context, dispose)
  },
})

/**
 * Reconciles TUI fallback ownership when the initial server capability probe
 * was inconclusive. A transient plugin-list failure must not permanently leave
 * two reviewers running; once the server marker appears, the TUI reviewer is
 * disposed.
 */
function reconcileServerOwnership(context: Context, dispose: () => void): () => void {
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    dispose()
  }
  const timer = setInterval(() => {
    if (stopped) return
    void serverOwnsV2Review(context)
      .then((owns) => {
        if (owns) stop()
      })
      .catch(() => undefined)
  }, 5_000)
  timer.unref?.()
  return stop
}

async function serverOwnsV2Review(context: Context): Promise<boolean> {
  const client = context.client as unknown as {
    plugin?: {
      list?: (input?: { location?: Context["location"] }) => Promise<unknown>
      awaitActivation?: (input?: { location?: Context["location"] }) => Promise<unknown>
    }
    agent?: { list?: (input?: { location?: Context["location"] }) => Promise<unknown> }
  }
  if (typeof client?.plugin?.list !== "function" || typeof client?.agent?.list !== "function") {
    return false
  }
  const location = context.location ? { location: context.location } : undefined
  if (typeof client.plugin.awaitActivation === "function") {
    await Promise.race([
      client.plugin.awaitActivation(location).catch(() => undefined),
      delay(2_000),
    ])
  }
  const plugins = await listWithRetry(() => client.plugin!.list!(location))
  if (!plugins?.some((entry) =>
    isRecord(entry) &&
    Reflect.get(entry, "id") === SERVER_PLUGIN_ID &&
    Reflect.get(Reflect.get(entry, "state") ?? {}, "status") === "active"
  )) {
    return false
  }
  const agents = unwrap(await client.agent.list(location).catch(() => undefined))
  if (!Array.isArray(agents)) return false
  return agents.some((entry) =>
    isRecord(entry) &&
    Reflect.get(entry, "id") === REVIEWER_AGENT_ID &&
    typeof Reflect.get(entry, "description") === "string" &&
    Reflect.get(entry, "description").includes(SERVER_REVIEW_MARKER)
  )
}

async function listWithRetry(list: () => Promise<unknown>): Promise<unknown[] | undefined> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const value = unwrap(await list())
      if (Array.isArray(value)) return value
    } catch {
      // Retry transient plugin-list failures before falling back.
    }
    if (attempt < 4) await delay(200)
  }
  return undefined
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Minimal structural type for the transitional TUI plugin API used by older
 * betas and the stable v1 TUI. The current plugin package dropped these
 * declarations, so they are kept locally for the legacy entrypoint below.
 */
interface LegacyTuiState {
  session: {
    get(sessionID: string): { id: string; parentID?: string } | undefined
    messages(sessionID: string): Array<{ id: string }>
    permission(sessionID: string): unknown[]
  }
  part(messageID: string): unknown[]
  path: { directory: string }
}

interface LegacyTuiApi {
  client: unknown
  state: LegacyTuiState
  event: { on(type: string, handler: (event: unknown) => void): () => void }
  ui: { toast: (input: { title?: string; message: string; variant?: string; duration?: number }) => void }
  lifecycle: { onDispose(dispose: () => void): unknown }
}

type LegacyTuiPlugin = (api: LegacyTuiApi, options: Readonly<Record<string, unknown>> | undefined) => Promise<void>

export const tui: LegacyTuiPlugin = async (api, options) => {
  if (await isStableRuntime(api.client)) return
  const config = resolveConfig(options ?? {})
  const dispose = installReviewer(fromLegacyApi(api, options ?? {}), { protocols: ["v2"], getConfig: () => config })
  api.lifecycle.onDispose(dispose)
}

export default { ...plugin, tui }

function fromContext(context: Context): RuntimeContext {
  recordEnvironment(context.options, context.client, context.data.session)
  const data = context.data as unknown as RuntimeContext["data"]
  return {
    options: context.options,
    client: context.client,
    data: {
      ...data,
      on(type, handler) {
        if (type !== "permission.asked" && type !== "permission.v2.asked") {
          return data.on(type, handler)
        }
        return data.on(type, (event) => {
          const eventLocation = typeof event === "object" && event !== null
            ? (Reflect.get(event, "location") as { directory?: string; workspaceID?: string } | undefined)
            : undefined
          if (eventLocation && !sameLocation(eventLocation, context.location)) return
          handler(event)
        })
      },
    },
    ...(context.location ? { location: context.location } : {}),
    showToast(input) {
      context.ui.toast.show(input)
    },
    resumeAfterDenial(sessionID, reason, kind) {
      void resumeV2Session(context, sessionID, reason, kind)
    },
  }
}

/**
 * Records the plugin version and the client capabilities this TUI process can
 * see. Multiple OpenCode generations expose different client shapes, so the
 * resume path probes rather than assumes, and the diagnostics make the probe
 * result observable.
 */
function recordEnvironment(
  options: Readonly<Record<string, unknown>>,
  client: unknown,
  sessionData: unknown,
): void {
  const config = resolveConfig(options)
  if (!config.diagnosticsPath) return
  writeDiagnostic(config.diagnosticsPath, {
    timestamp: new Date().toISOString(),
    event: "plugin_environment",
    version: PLUGIN_VERSION,
    clientCapabilities: clientCapabilities(client, sessionData),
  })
}

function clientCapabilities(client: unknown, sessionData: unknown): string[] {
  const value = client as Record<string, any>
  const state = sessionData as { status?: unknown }
  const capabilities: string[] = []
  if (typeof value?.session?.prompt === "function") capabilities.push("session.prompt")
  if (typeof value?.v2?.session?.prompt === "function") capabilities.push("v2.session.prompt")
  if (typeof value?.session?.permission?.reply === "function") capabilities.push("session.permission.reply")
  if (typeof value?.permission?.reply === "function") capabilities.push("permission.reply")
  if (typeof value?.permission?.request?.list === "function") capabilities.push("permission.request.list")
  if (typeof value?.health?.get === "function") capabilities.push("health.get")
  if (typeof value?.global?.health === "function") capabilities.push("global.health")
  if (typeof state?.status === "function") capabilities.push("session.status")
  return capabilities
}

/**
 * Writes the denial continuation into the main session so the coding agent
 * observes the block reason and keeps working. OpenCode V2 does not surface
 * the permission reject message to the agent on its own, so after replying we
 * admit a durable user prompt carrying the reason and safer-continuation
 * guidance. While the agent loop is still running the prompt is steered into
 * the active run so the feedback lands mid-turn; when the session has gone
 * idle it is admitted with resume so a fresh loop starts. Both the current
 * flat client and the older `v2` client shapes are supported.
 */
async function resumeV2Session(
  context: Context,
  sessionID: string,
  reason: string,
  kind: DenialKind = "denied",
): Promise<void> {
  const config = resolveConfig(context.options)
  // A denial inside a subagent lands after OpenCode has already errored the
  // parent's task handle. Never resume a child or an unknown session; only a
  // resolved root session can be continued safely.
  const session = context.data.session.get(sessionID)
  if (!session || session.parentID) {
    writeDiagnostic(config.diagnosticsPath, {
      timestamp: new Date().toISOString(),
      sessionID,
      event: "resume_failed",
      errorMessage: session ? "denial continuation skipped for a child session" : "denial continuation skipped for an unknown session",
    })
    return
  }
  const client = context.client as unknown as {
    session?: { prompt?: (input: Record<string, unknown>) => Promise<unknown> }
    v2?: { session?: { prompt?: (input: Record<string, unknown>) => Promise<unknown> } }
  }
  const text = continuation(reason, kind)
  const running = isRunning(context, sessionID)
  const flatPrompt = client?.session?.prompt
  const legacyPrompt = client?.v2?.session?.prompt
  if (typeof flatPrompt !== "function" && typeof legacyPrompt !== "function") {
    writeDiagnostic(config.diagnosticsPath, {
      timestamp: new Date().toISOString(),
      sessionID,
      event: "resume_failed",
      errorMessage: "session prompt API unavailable in this runtime",
    })
    return
  }
  try {
    if (typeof flatPrompt === "function") {
      await flatPrompt.call(client!.session, {
        sessionID,
        text,
        ...(running ? { delivery: "steer" } : { resume: true }),
      })
      writeResume(config.diagnosticsPath, sessionID, "resumed", running ? "steer" : "resume")
      return
    }
    await legacyPrompt!.call(client!.v2!.session, {
      sessionID,
      prompt: { text },
      delivery: running ? "steer" : "queue",
      resume: true,
    })
    writeResume(config.diagnosticsPath, sessionID, "resumed", running ? "steer" : "queue")
  } catch (error) {
    try {
      if (typeof flatPrompt === "function") {
        await flatPrompt.call(client!.session, { sessionID, text, resume: true })
      } else {
        await legacyPrompt!.call(client!.v2!.session, {
          sessionID,
          prompt: { text },
          delivery: "queue",
          resume: true,
        })
      }
      writeResume(config.diagnosticsPath, sessionID, "resumed", "resume_fallback")
    } catch (fallbackError) {
      writeDiagnostic(config.diagnosticsPath, {
        timestamp: new Date().toISOString(),
        sessionID,
        event: "resume_failed",
        errorMessage: describeError(fallbackError).message,
      })
    }
  }
}

function writeResume(
  path: string | undefined,
  sessionID: string,
  event: "resumed",
  delivery: "steer" | "resume" | "resume_fallback" | "queue",
): void {
  writeDiagnostic(path, { timestamp: new Date().toISOString(), sessionID, event, delivery })
}

function isRunning(context: Context, sessionID: string): boolean {
  const status = (context.data.session as { status?: (sessionID: string) => string }).status
  return typeof status === "function" ? status.call(context.data.session, sessionID) === "running" : false
}

function continuation(reason: string, kind: DenialKind = "denied"): string {
  return denialContinuation(reason, kind)
}

async function isStableRuntime(client: unknown): Promise<boolean> {
  const value = client as {
    health?: { get?: () => Promise<unknown> }
    global?: { health?: () => Promise<unknown> }
  }
  const health = typeof value?.health?.get === "function"
    ? value.health.get
    : typeof value?.global?.health === "function"
      ? value.global.health
      : undefined
  if (!health) return false
  try {
    const result = unwrap(await health.call(value.health ?? value.global))
    return protocolForVersion((result as { version?: string })?.version) === "stable"
  } catch {
    return false
  }
}

function unwrap(result: unknown): unknown {
  let value = result
  for (let depth = 0; depth < 3 && typeof value === "object" && value !== null && "data" in value; depth++) {
    value = (value as { data?: unknown }).data
  }
  return value
}

function fromLegacyApi(api: LegacyTuiApi, options: Readonly<Record<string, unknown>>): RuntimeContext {
  recordEnvironment(options, api.client, api.state.session)
  return {
    options,
    client: api.client,
    data: {
      on(type, handler) {
        return api.event.on(type as never, handler as never)
      },
      session: {
        root(sessionID) {
          const seen = new Set<string>()
          let current = sessionID
          while (!seen.has(current)) {
            seen.add(current)
            const parentID = api.state.session.get(current)?.parentID
            if (!parentID) return current
            current = parentID
          }
          return sessionID
        },
        get: (sessionID) => api.state.session.get(sessionID),
        message: {
          list: (sessionID) =>
            api.state.session.messages(sessionID).map((info) => ({ info, parts: api.state.part(info.id) })),
          get: (sessionID, messageID) => {
            const info = api.state.session.messages(sessionID).find((message) => message.id === messageID)
            return info ? { info, parts: api.state.part(info.id) } : undefined
          },
          sync: async () => {},
        },
        permission: {
          list: (sessionID) => api.state.session.permission(sessionID) as never,
          sync: async () => {},
        },
      },
      location: {
        default: () => ({ directory: api.state.path.directory }),
      },
    },
    location: { directory: api.state.path.directory },
    showToast: api.ui.toast,
    resumeAfterDenial(sessionID, reason, kind) {
      void resumeLegacySession(api, sessionID, reason, kind)
    },
  }
}

/**
 * Best-effort denial continuation for transitional V2 betas that call the
 * legacy TUI entrypoint. Their session prompt API takes `prompt: { text }`
 * instead of a flat `text` field; the stable client's `session.prompt` uses a
 * `{ path, query, body }` shape that must not be called accidentally.
 */
async function resumeLegacySession(
  api: LegacyTuiApi,
  sessionID: string,
  reason: string,
  kind: DenialKind = "denied",
): Promise<void> {
  const session = api.state.session.get(sessionID)
  if (!session || session.parentID) return
  const client = api.client as {
    v2?: { session?: { prompt?: (input: Record<string, unknown>) => Promise<unknown> } }
    session?: { prompt?: (input: Record<string, unknown>) => Promise<unknown> }
    permission?: { request?: { list?: unknown } }
  }
  try {
    if (typeof client?.v2?.session?.prompt === "function") {
      await client.v2!.session!.prompt!({
        sessionID,
        prompt: { text: continuation(reason, kind) },
        delivery: "queue",
        resume: true,
      })
      return
    }
    if (
      typeof client?.session?.prompt === "function" &&
      typeof client?.permission?.request?.list === "function"
    ) {
      await client.session!.prompt!({ sessionID, text: continuation(reason, kind), resume: true })
    }
  } catch {
    // Resuming is best effort; the rejection itself already failed closed.
  }
}
