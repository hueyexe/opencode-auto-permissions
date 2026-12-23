// @bun
// src/rpc.ts
var issueSchema = {
  type: "object",
  properties: {
    key: { type: "string" },
    message: { type: "string" }
  },
  required: ["key", "message"],
  additionalProperties: false
};
var valuesSchema = {
  type: "object",
  properties: {
    model: { type: "string" },
    variant: { type: "string" },
    timeoutMs: { type: "number" },
    userMessageCount: { type: "number" },
    shadow: { type: "boolean" },
    sessionApprovals: { type: "boolean" },
    debug: { type: "boolean" }
  },
  required: ["model", "variant", "timeoutMs", "userMessageCount", "shadow", "sessionApprovals", "debug"],
  additionalProperties: false
};
var patchSchema = {
  type: "object",
  properties: valuesSchema.properties,
  additionalProperties: false
};
var viewSchema = {
  type: "object",
  properties: {
    values: valuesSchema,
    overridden: { type: "array", items: { type: "string" } },
    issues: { type: "array", items: issueSchema },
    path: { type: "string" },
    debugPath: { type: "string" }
  },
  required: ["values", "overridden", "issues", "path", "debugPath"],
  additionalProperties: false
};
var AUTO_PERMISSIONS_RPC_ID = "opencode.auto-permissions";
var AutoPermissionsRpc = {
  id: AUTO_PERMISSIONS_RPC_ID,
  methods: {
    settings: {
      input: { type: "object", additionalProperties: false },
      output: viewSchema
    },
    saveSettings: {
      input: {
        type: "object",
        properties: { patch: patchSchema },
        required: ["patch"],
        additionalProperties: false
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          issues: { type: "array", items: issueSchema },
          view: viewSchema
        },
        required: ["ok", "issues", "view"],
        additionalProperties: false
      }
    }
  },
  events: {}
};
export {
  AUTO_PERMISSIONS_RPC_ID,
  AutoPermissionsRpc
};
