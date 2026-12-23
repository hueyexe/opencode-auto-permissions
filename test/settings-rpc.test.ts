import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SettingsStore, type SettingsValues } from "../src/settings.ts"
import { registerSettingsRpc } from "../src/settings-rpc.ts"

const defaults: SettingsValues = {
  model: "",
  variant: "",
  timeoutMs: 30_000,
  userMessageCount: 8,
  shadow: false,
  sessionApprovals: true,
  debug: false,
}

describe("settings RPC", () => {
  test("reads and saves settings through the registered handlers", async () => {
    const directory = mkdtempSync(join(tmpdir(), "auto-permissions-rpc-"))
    try {
      const store = new SettingsStore({}, join(directory, "settings.json"))
      let handlers: any
      let changed = 0
      const registration = await registerSettingsRpc(
        {
          register: async (_definition, registered) => {
            handlers = registered
            return { dispose() {} }
          },
        },
        store,
        () => {
          changed += 1
        },
      )
      expect(registration).toBeDefined()
      expect((await handlers.settings({})).values).toEqual(defaults)

      const saved = await handlers.saveSettings({ patch: { shadow: true } })
      expect(saved.ok).toBeTrue()
      expect(changed).toBe(1)

      const rejected = await handlers.saveSettings({ patch: { timeoutMs: 1 } })
      expect(rejected.ok).toBeFalse()
      expect(changed).toBe(1)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test("does nothing when the server has no RPC registry", async () => {
    const directory = mkdtempSync(join(tmpdir(), "auto-permissions-rpc-"))
    try {
      const store = new SettingsStore({}, join(directory, "settings.json"))
      expect(await registerSettingsRpc(undefined, store, () => {})).toBeUndefined()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
