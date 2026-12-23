import type { Rpc } from "@opencode/plugin/rpc"

const issueSchema = {
  type: "object",
  properties: {
    key: { type: "string" },
    message: { type: "string" },
  },
  required: ["key", "message"],
  additionalProperties: false,
} as const

const valuesSchema = {
  type: "object",
  properties: {
    model: { type: "string" },
    variant: { type: "string" },
    timeoutMs: { type: "number" },
    userMessageCount: { type: "number" },
    shadow: { type: "boolean" },
    sessionApprovals: { type: "boolean" },
    debug: { type: "boolean" },
  },
  required: ["model", "variant", "timeoutMs", "userMessageCount", "shadow", "sessionApprovals", "debug"],
  additionalProperties: false,
} as const

const patchSchema = {
  type: "object",
  properties: valuesSchema.properties,
  additionalProperties: false,
} as const

const viewSchema = {
  type: "object",
  properties: {
    values: valuesSchema,
    overridden: { type: "array", items: { type: "string" } },
    issues: { type: "array", items: issueSchema },
    path: { type: "string" },
    debugPath: { type: "string" },
  },
  required: ["values", "overridden", "issues", "path", "debugPath"],
  additionalProperties: false,
} as const

export const AUTO_PERMISSIONS_RPC_ID = "opencode.auto-permissions"

// Rpc.define() is an identity function (its only runtime check rejects
// "rpc."-prefixed error names, and this definition has no errors), so the
// plain object below is identical at runtime. A type-only import keeps the
// shape check without bundling @opencode/plugin and its second Effect copy.
export const AutoPermissionsRpc = {
  id: AUTO_PERMISSIONS_RPC_ID,
  methods: {
    settings: {
      input: { type: "object", additionalProperties: false },
      output: viewSchema,
    },
    saveSettings: {
      input: {
        type: "object",
        properties: { patch: patchSchema },
        required: ["patch"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          issues: { type: "array", items: issueSchema },
          view: viewSchema,
        },
        required: ["ok", "issues", "view"],
        additionalProperties: false,
      },
    },
  },
  events: {},
} satisfies Rpc.Definition
