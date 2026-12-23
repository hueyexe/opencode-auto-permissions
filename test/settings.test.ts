import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configIssues } from "../src/config.ts"
import { SettingsStore, settingsPath, watchSettings, type SettingsValues } from "../src/settings.ts"

const defaults: SettingsValues = {
  model: "",
  variant: "",
  timeoutMs: 30_000,
  userMessageCount: 8,
  shadow: false,
  sessionApprovals: true,
  debug: false,
}

function tempPath() {
  const directory = mkdtempSync(join(tmpdir(), "auto-permissions-settings-"))
  mkdirSync(join(directory, "auto-permissions"))
  return { directory, path: join(directory, "auto-permissions", "settings.json") }
}

describe("settings file", () => {
  test("uses defaults and writes only changed values", async () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({}, path)
      expect(store.view().values).toEqual(defaults)

      const result = await store.save({ ...defaults, model: "reviewer/fast", shadow: true })
      expect(result.ok).toBeTrue()
      expect(store.config.model).toEqual({ providerID: "reviewer", id: "fast" })
      expect(store.config.shadow).toBeTrue()
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ model: "reviewer/fast", shadow: true })

      const reset = await store.save({ ...defaults })
      expect(reset.ok).toBeTrue()
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({})
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("keeps plugin options authoritative and shows overridden keys", async () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({ model: "option/model", timeoutMs: 5_000 }, path)
      writeFileSync(path, JSON.stringify({ shadow: true }), "utf8")
      const result = await store.save({ model: "file/model", timeoutMs: 60_000 })
      expect(result.ok).toBeTrue()
      expect(result.view.overridden).toEqual(["model", "timeoutMs"])
      expect(result.view.values.model).toBe("option/model")
      expect(result.view.values.timeoutMs).toBe(5_000)
      expect(store.config.model).toEqual({ providerID: "option", id: "model" })
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ shadow: true })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("merges a patch without overwriting untouched fields", async () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({}, path)
      await store.save({ shadow: true })
      writeFileSync(path, JSON.stringify({ shadow: true, timeoutMs: 45_000 }), "utf8")
      await store.save({ model: "reviewer/fast" })
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        shadow: true,
        timeoutMs: 45_000,
        model: "reviewer/fast",
      })
      expect(store.config.timeoutMs).toBe(45_000)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("reloads settings changed by another process", async () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({}, path)
      writeFileSync(path, JSON.stringify({ shadow: true }), "utf8")
      expect(store.reload().shadow).toBeTrue()
      expect(store.config.shadow).toBeTrue()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("keeps the last valid settings when a reload finds broken JSON", async () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({}, path)
      await store.save({ shadow: true, model: "reviewer/fast" })
      writeFileSync(path, "{broken", "utf8")
      expect(store.reload().shadow).toBeTrue()
      expect(store.config.model).toEqual({ providerID: "reviewer", id: "fast" })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("rejects invalid values without touching the file or runtime config", async () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({}, path)
      await store.save({ ...defaults, shadow: true })
      const before = readFileSync(path, "utf8")

      const result = await store.save({ ...defaults, timeoutMs: 99, shadow: false })
      expect(result.ok).toBeFalse()
      expect(result.issues[0]?.key).toBe("timeoutMs")
      expect(readFileSync(path, "utf8")).toBe(before)
      expect(store.config.shadow).toBeTrue()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("ignores invalid file fields, reports them and keeps valid fields", () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({}, path)
      writeFileSync(path, JSON.stringify({ timeoutMs: 1_000, shadow: "yes" }), "utf8")
      const view = store.view()
      expect(view.values.timeoutMs).toBe(1_000)
      expect(view.values.shadow).toBeFalse()
      expect(view.issues.map((issue) => issue.key)).toContain("shadow")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("reports broken JSON and falls back to defaults", () => {
    const { directory, path } = tempPath()
    try {
      writeFileSync(path, "{broken", "utf8")
      const store = new SettingsStore({}, path)
      expect(store.config.timeoutMs).toBe(30_000)
      expect(store.view().issues[0]?.key).toBe("$file")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("preserves a debug path, runtime override and unknown keys on save", async () => {
    const { directory, path } = tempPath()
    try {
      const store = new SettingsStore({}, path)
      writeFileSync(path, JSON.stringify({ debug: "/tmp/decisions.jsonl", runtime: "v2", future: 1 }), "utf8")
      expect(store.view().values.debug).toBeTrue()
      expect(store.view().debugPath).toBe("/tmp/decisions.jsonl")

      const result = await store.save({ ...defaults, debug: true, model: "reviewer/fast" })
      expect(result.ok).toBeTrue()
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
        debug: "/tmp/decisions.jsonl",
        runtime: "v2",
        future: 1,
        model: "reviewer/fast",
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("settings helpers", () => {
  test("resolves the global OpenCode config directory", () => {
    expect(settingsPath({ OPENCODE_CONFIG_DIR: "/tmp/oc" })).toBe("/tmp/oc/auto-permissions/settings.json")
    expect(settingsPath({ XDG_CONFIG_HOME: "/tmp/xdg" })).toBe("/tmp/xdg/opencode/auto-permissions/settings.json")
  })

  test("notifies when the settings file changes", async () => {
    const { directory, path } = tempPath()
    let calls = 0
    const stop = watchSettings(path, () => {
      calls += 1
    }, { intervalMs: 20, debounceMs: 20 })
    try {
      writeFileSync(path, JSON.stringify({ shadow: true }), "utf8")
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(calls).toBeGreaterThan(0)
    } finally {
      stop()
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("reports every invalid config field at once", () => {
    expect(configIssues({ model: "bad", variant: "", timeoutMs: 1, userMessageCount: 99, debug: 1 }).map((issue) => issue.key)).toEqual([
      "variant",
      "model",
      "timeoutMs",
      "userMessageCount",
      "debug",
    ])
  })
})
