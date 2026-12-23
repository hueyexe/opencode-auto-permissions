import type { ReviewModel } from "./types.ts"
import { defaultDiagnosticsPath } from "./diagnostics.ts"

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 300_000
const DEFAULT_USER_MESSAGE_COUNT = 8

export interface Config {
  model: ReviewModel | undefined
  modelLabel: string | undefined
  variant: string | undefined
  timeoutMs: number
  userMessageCount: number
  shadow: boolean
  sessionApprovals: boolean
  runtime: "auto" | "stable" | "v2"
  diagnosticsPath: string | undefined
}

export interface ConfigIssue {
  key: string
  message: string
}

export interface ConfigRead {
  config: Config
  issues: ConfigIssue[]
}

export function parseConfig(options: Readonly<Record<string, unknown>>): Config {
  const { config, issues } = readConfig(options)
  if (issues[0]) throw new Error(issues[0].message)
  return config
}

export function configIssues(options: Readonly<Record<string, unknown>>): ConfigIssue[] {
  return readConfig(options).issues
}

export function readConfig(options: Readonly<Record<string, unknown>>): ConfigRead {
  const issues: ConfigIssue[] = []
  const issue = (key: string, message: string) => issues.push({ key, message })
  const modelValue = options.model
  const variant = parseVariant(options.variant, issue)
  const model = parseModel(modelValue, issue)
  return {
    config: {
      model: model ? { ...model, ...(variant ? { variant } : {}) } : undefined,
      modelLabel: model && typeof modelValue === "string" ? modelValue : undefined,
      variant,
      timeoutMs: boundedInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, 100, MAX_TIMEOUT_MS, "timeoutMs", issue),
      userMessageCount: boundedInteger(
        options.userMessageCount,
        DEFAULT_USER_MESSAGE_COUNT,
        1,
        20,
        "userMessageCount",
        issue,
      ),
      shadow: options.shadow === true,
      sessionApprovals: options.sessionApprovals !== false,
      runtime: parseRuntime(options.runtime, issue),
      diagnosticsPath: parseDiagnosticsPath(options.debug, issue),
    },
    issues,
  }
}

function parseModel(value: unknown, issue: (key: string, message: string) => void): ReviewModel | undefined {
  if (value === undefined) return undefined
  const message = 'Auto Permissions model must use "provider/model" form'
  if (typeof value !== "string" || !value.trim()) {
    issue("model", message)
    return undefined
  }
  const slash = value.indexOf("/")
  if (slash < 1 || slash === value.length - 1) {
    issue("model", message)
    return undefined
  }
  const providerID = value.slice(0, slash).trim()
  const id = value.slice(slash + 1).trim()
  if (!providerID || !id) {
    issue("model", message)
    return undefined
  }
  return { providerID, id }
}

function parseVariant(value: unknown, issue: (key: string, message: string) => void): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string" && value.trim()) return value.trim()
  issue("variant", "Auto Permissions variant must be a non-empty string")
  return undefined
}

function parseDiagnosticsPath(
  value: unknown,
  issue: (key: string, message: string) => void,
): string | undefined {
  if (value === undefined || value === false) return undefined
  if (value === true) return defaultDiagnosticsPath()
  if (typeof value === "string" && value.trim()) return value.trim()
  issue("debug", "Auto Permissions debug must be true, false, or a file path")
  return undefined
}

function parseRuntime(
  value: unknown,
  issue: (key: string, message: string) => void,
): Config["runtime"] {
  if (value === undefined) return "auto"
  if (value === "auto" || value === "stable" || value === "v2") return value
  issue("runtime", 'Auto Permissions runtime must be "auto", "stable", or "v2"')
  return "auto"
}

function boundedInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
  issue: (key: string, message: string) => void,
): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    issue(name, `Auto Permissions ${name} must be an integer from ${minimum} to ${maximum}`)
    return fallback
  }
  return value as number
}
