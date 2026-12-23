import { AutoPermissionsRpc } from "./rpc.ts"
import type { SettingsPatch, SettingsStore } from "./settings.ts"

export interface RpcRegistration {
  dispose?(): Promise<void> | void
}

export async function registerSettingsRpc(
  rpc: { register?: (definition: typeof AutoPermissionsRpc, handlers: unknown) => Promise<RpcRegistration> } | undefined,
  settings: SettingsStore,
  onChange: () => Promise<void> | void,
): Promise<RpcRegistration | undefined> {
  if (typeof rpc?.register !== "function") return undefined
  return rpc.register(AutoPermissionsRpc, {
    settings: async () => settings.view(),
    saveSettings: async (input: { patch: SettingsPatch }) => {
      const result = await settings.save(input.patch)
      if (result.ok) await onChange()
      return result
    },
  })
}
