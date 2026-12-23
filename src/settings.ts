import { readFileSync, unwatchFile, watchFile } from "node:fs"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { configIssues, parseConfig, readConfig, type Config, type ConfigIssue } from "./config.ts"

const EDITABLE_KEYS = [
  "model",
  "variant",
  "timeoutMs",
  "userMessageCount",
  "shadow",
  "sessionApprovals",
  "debug",
] as const
type EditableKey = (typeof EDITABLE_KEYS)[number]
const FILE_KEYS = [...EDITABLE_KEYS, "runtime"] as const

const DEFAULTS: Record<EditableKey, unknown> = {
  model: undefined,
  variant: undefined,
  timeoutMs: 30_000,
  userMessageCount: 8,
  shadow: false,
  sessionApprovals: true,
  debug: false,
}

export interface SettingsValues {
  model: string
  variant: string
  timeoutMs: number
  userMessageCount: number
  shadow: boolean
  sessionApprovals: boolean
  debug: boolean
}

export type SettingsPatch = Partial<SettingsValues>

export interface SettingsView {
  values: SettingsValues
  overridden: string[]
  issues: ConfigIssue[]
  path: string
  debugPath: string
}

export interface SettingsSaveResult {
  ok: boolean
  issues: ConfigIssue[]
  view: SettingsView
}

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.OPENCODE_CONFIG_DIR?.trim()
    ? resolve(env.OPENCODE_CONFIG_DIR.trim())
    : join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "opencode")
  return join(base, "auto-permissions", "settings.json")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function fieldIssues(key: string, value: unknown): ConfigIssue[] {
  if (key === "shadow" || key === "sessionApprovals") {
    return typeof value === "boolean" ? [] : [{ key, message: `Auto Permissions ${key} must be true or false` }]
  }
  return configIssues({ [key]: value })
}

type FileRead = {
  raw: Record<string, unknown>
  values: Record<string, unknown>
  issues: ConfigIssue[]
}

function readFile(path: string): FileRead {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { raw: {}, values: {}, issues: [] }
    return {
      raw: {},
      values: {},
      issues: [{ key: "$file", message: `cannot read settings: ${error instanceof Error ? error.message : String(error)}` }],
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { raw: {}, values: {}, issues: [{ key: "$file", message: "settings file is not valid JSON; using defaults" }] }
  }
  if (!isRecord(parsed)) {
    return { raw: {}, values: {}, issues: [{ key: "$file", message: "settings file must contain one JSON object; using defaults" }] }
  }
  const entries = FILE_KEYS.filter((key) => Object.hasOwn(parsed, key))
  const issues = entries.flatMap((key) => fieldIssues(key, parsed[key]))
  const invalid = new Set(issues.map((issue) => issue.key))
  const values = Object.fromEntries(
    entries.filter((key) => !invalid.has(key)).map((key) => [key, parsed[key]]),
  )
  return { raw: parsed, values, issues }
}

function effectiveValues(
  options: Readonly<Record<string, unknown>>,
  fileValues: Record<string, unknown>,
): Record<string, unknown> {
  const effective: Record<string, unknown> = {}
  FILE_KEYS.forEach((key) => {
    const value = options[key] !== undefined ? options[key] : fileValues[key]
    if (value !== undefined) effective[key] = value
  })
  return effective
}

function viewFor(
  options: Readonly<Record<string, unknown>>,
  file: FileRead,
  path: string,
): SettingsView {
  const effective = effectiveValues(options, file.values)
  const read = readConfig(effective)
  const config = read.config
  const overridden = EDITABLE_KEYS.filter((key) => options[key] !== undefined)
  const issues = [...file.issues, ...read.issues]
  return {
    values: {
      model: config.modelLabel ?? "",
      variant: config.variant ?? "",
      timeoutMs: config.timeoutMs,
      userMessageCount: config.userMessageCount,
      shadow: config.shadow,
      sessionApprovals: config.sessionApprovals,
      debug: config.diagnosticsPath !== undefined,
    },
    overridden,
    issues: dedupeIssues(issues),
    path,
    debugPath: config.diagnosticsPath ?? "",
  }
}

function dedupeIssues(issues: ConfigIssue[]): ConfigIssue[] {
  const seen = new Set<string>()
  return issues.filter((issue) => {
    const key = `${issue.key}:${issue.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function patchIssues(input: SettingsPatch): ConfigIssue[] {
  if (!isRecord(input)) return [{ key: "$patch", message: "settings patch must be an object" }]
  const issues: ConfigIssue[] = []
  const raw: Record<string, unknown> = {}
  Object.keys(input).forEach((key) => {
    if (!(EDITABLE_KEYS as readonly string[]).includes(key)) {
      issues.push({ key, message: `unknown setting ${key}` })
      return
    }
    const value = (input as Record<string, unknown>)[key]
    if (key === "model" || key === "variant") {
      if (typeof value !== "string") {
        issues.push({ key, message: `Auto Permissions ${key} must be a string` })
        return
      }
      if (value.trim()) raw[key] = value.trim()
      return
    }
    if (key === "shadow" || key === "sessionApprovals" || key === "debug") {
      if (typeof value !== "boolean") {
        issues.push({ key, message: `Auto Permissions ${key} must be true or false` })
        return
      }
      raw[key] = value
      return
    }
    raw[key] = value
  })
  if (issues.length) return issues
  return configIssues(raw)
}

function patchRaw(input: SettingsPatch): Record<string, unknown> {
  const raw: Record<string, unknown> = {}
  if (typeof input.model === "string" && input.model.trim()) raw.model = input.model.trim()
  if (typeof input.variant === "string" && input.variant.trim()) raw.variant = input.variant.trim()
  const keys = ["timeoutMs", "userMessageCount", "shadow", "sessionApprovals", "debug"] as const
  keys.forEach((key) => {
    if (input[key] !== undefined) raw[key] = input[key]
  })
  return raw
}

export class SettingsStore {
  readonly path: string
  private readonly options: Readonly<Record<string, unknown>>
  private current: Config

  constructor(options: Readonly<Record<string, unknown>>, path = settingsPath()) {
    this.options = options
    this.path = path
    this.current = this.loadConfig()
  }

  get config(): Config {
    return this.current
  }

  private loadConfig(): Config {
    const file = readFile(this.path)
    return parseConfig(effectiveValues(this.options, file.values))
  }

  reload(): Config {
    const file = readFile(this.path)
    if (file.issues.length) return this.current
    const read = readConfig(effectiveValues(this.options, file.values))
    if (!read.issues.length) this.current = read.config
    return this.current
  }

  view(): SettingsView {
    return viewFor(this.options, readFile(this.path), this.path)
  }

  async save(input: SettingsPatch): Promise<SettingsSaveResult> {
    const issues = patchIssues(input)
    if (issues.length) return { ok: false, issues, view: this.view() }

    const file = readFile(this.path)
    const next: Record<string, unknown> = { ...file.raw }
    const raw = patchRaw(input)
    const overridden = new Set(EDITABLE_KEYS.filter((key) => this.options[key] !== undefined))
    const keys = Object.keys(input) as EditableKey[]
    keys.forEach((key) => {
      if (overridden.has(key)) return
      const value = key === "debug" && input.debug === true && typeof file.raw.debug === "string"
        ? file.raw.debug
        : raw[key]
      if (value === DEFAULTS[key]) {
        delete next[key]
        return
      }
      next[key] = value
    })
    if (JSON.stringify(next) === JSON.stringify(file.raw)) {
      return { ok: true, issues: [], view: this.view() }
    }

    try {
      await writeAtomic(this.path, `${JSON.stringify(next, null, 2)}\n`)
    } catch (error) {
      return {
        ok: false,
        issues: [{ key: "$file", message: `cannot save settings: ${error instanceof Error ? error.message : String(error)}` }],
        view: this.view(),
      }
    }

    const read = readConfig(effectiveValues(this.options, readFile(this.path).values))
    if (read.issues.length) return { ok: false, issues: read.issues, view: this.view() }
    this.current = read.config
    return { ok: true, issues: [], view: this.view() }
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporary, text, "utf8")
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export function watchSettings(
  path: string,
  onChange: () => void | Promise<void>,
  options: { intervalMs?: number; debounceMs?: number } = {},
): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const listener = () => {
    if (stopped) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      if (!stopped) void Promise.resolve(onChange()).catch(() => undefined)
    }, options.debounceMs ?? 100)
    timer.unref?.()
  }
  const watcher = watchFile(path, { interval: options.intervalMs ?? 1_000 }, listener)
  watcher.unref?.()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    unwatchFile(path, listener)
  }
}

export function resolveConfig(options: Readonly<Record<string, unknown>>, path?: string): Config {
  return new SettingsStore(options, path).config
}
