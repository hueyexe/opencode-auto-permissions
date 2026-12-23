import { describe, expect, test } from "bun:test"
import { rmSync, writeFileSync } from "node:fs"
import server from "../src/server.ts"
import { settingsPath } from "../src/settings.ts"

describe("server settings RPC", () => {
  test("saving settings changes the next V2 review without reinstalling", async () => {
    const generatedModels: unknown[] = []
    const queue: unknown[] = []
    let wake: (() => void) | undefined
    let signal: AbortSignal | undefined
    let handlers: any
    const pending = [{ id: "per_1", sessionID: "ses_root", action: "shell", resources: ["git push origin main"], save: [] }]

    const pushEvent = (event: unknown) => {
      queue.push(event)
      wake?.()
      wake = undefined
    }

    const context: any = {
      options: {},
      location: { directory: "/repo" },
      agent: {
        transform: async (fn: (draft: any) => void) => {
          fn({ update: (_id: string, update: (agent: any) => void) => update({}) })
        },
      },
      rpc: {
        register: async (_definition: unknown, registered: unknown) => {
          handlers = registered
          return { dispose() {} }
        },
      },
      event: {
        subscribe(options?: { signal?: AbortSignal }) {
          signal = options?.signal
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  while (queue.length === 0) {
                    if (signal?.aborted) return { done: true, value: undefined }
                    await new Promise<void>((resolve) => {
                      wake = resolve
                      signal?.addEventListener("abort", () => resolve(), { once: true })
                    })
                  }
                  return { done: false, value: queue.shift() }
                },
              }
            },
          }
        },
      },
      permission: {
        list: async () => [...pending],
        reply: async () => {
          pending.length = 0
        },
      },
      session: {
        get: async () => ({ id: "ses_root", location: { directory: "/repo" } }),
        context: async () => [],
        create: async (input: Record<string, unknown>) => {
          generatedModels.push(input.model)
          return { id: "ses_review" }
        },
        generate: async () => ({ text: '{"decision":"allow","reasonCode":"requested_action","reason":"Requested."}' }),
        remove: async () => {},
        prompt: async () => {},
      },
    }

    const cleanup = await server.setup(context)
    try {
      expect(handlers).toBeDefined()
      const saved = await handlers.saveSettings({ patch: { model: "reviewer/second" } })
      expect(saved.ok).toBeTrue()

      pushEvent({ type: "permission.asked", location: { directory: "/repo" }, data: pending[0] })
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(generatedModels).toEqual([{ providerID: "reviewer", id: "second" }])

      pending.push({ id: "per_2", sessionID: "ses_root", action: "shell", resources: ["git push origin dev"], save: [] })
      writeFileSync(settingsPath(), JSON.stringify({ model: "reviewer/third" }), "utf8")
      await new Promise((resolve) => setTimeout(resolve, 1_300))
      pushEvent({ type: "permission.asked", location: { directory: "/repo" }, data: pending[0] })
      await new Promise((resolve) => setTimeout(resolve, 150))

      expect(generatedModels).toEqual([
        { providerID: "reviewer", id: "second" },
        { providerID: "reviewer", id: "third" },
      ])
    } finally {
      await cleanup?.()
      rmSync(settingsPath(), { force: true })
    }
    expect(signal?.aborted).toBeTrue()
  })
})
