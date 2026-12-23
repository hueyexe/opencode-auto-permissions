import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

const RPC_ID = "opencode.auto-permissions"

type Values = {
  model: string
  variant: string
  timeoutMs: number
  userMessageCount: number
  shadow: boolean
  sessionApprovals: boolean
  debug: boolean
}

type Issue = { key: string; message: string }
type View = {
  values: Values
  overridden: string[]
  issues: Issue[]
  path: string
  debugPath: string
}
type SaveResult = { ok: boolean; issues: Issue[]; view: View }

function rpcOutput<T>(body: unknown): T | undefined {
  if (typeof body !== "object" || body === null || !("output" in body)) return undefined
  return (body as { output?: T }).output
}

type Draft = {
  model: string
  variant: string
  timeoutMs: string
  userMessageCount: string
  shadow: boolean
  sessionApprovals: boolean
  debug: boolean
}

type Field = { editor: any; last: string; connection: any; change: (text: string) => void }

function draftFrom(values: Values): Draft {
  return {
    model: values.model,
    variant: values.variant,
    timeoutMs: String(values.timeoutMs),
    userMessageCount: String(values.userMessageCount),
    shadow: values.shadow,
    sessionApprovals: values.sessionApprovals,
    debug: values.debug,
  }
}

function toValues(draft: Draft): Values {
  return {
    model: draft.model,
    variant: draft.variant,
    timeoutMs: Number(draft.timeoutMs),
    userMessageCount: Number(draft.userMessageCount),
    shadow: draft.shadow,
    sessionApprovals: draft.sessionApprovals,
    debug: draft.debug,
  }
}

export default plugin.defineWindow((ctx: any) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")
  const Servers = ctx.GetService("Servers")
  const changed = ctx.CreateSignal()
  const fields = new Map<string, Field>()

  let phase: "idle" | "loading" | "ready" | "error" = "idle"
  let view: View | undefined
  let draft: Draft | undefined
  let baseline: Values | undefined
  let overridden = new Set<string>()
  let error = ""
  let notice = ""
  let issues: Issue[] = []
  let saving = false

  function isLocalServer(key: unknown) {
    return key == null || key === "local" || key === "sidecar"
  }

  function rpcOptions() {
    if (!isLocalServer(Servers?.Current?.())) return { server: "local" }
    const session = Sessions?.Routed?.()
    const directory = session
      ? (isLocalServer(session.serverId) ? session.directory : undefined)
      : Composer?.Directory?.()
    return { server: "local", ...(directory ? { directory } : {}) }
  }

  function changedPatch(): Partial<Values> {
    if (!draft || !baseline) return {}
    const next = toValues(draft)
    const base = baseline
    return Object.fromEntries(
      (Object.keys(next) as (keyof Values)[])
        .filter((key) => next[key] !== base[key])
        .map((key) => [key, next[key]]),
    ) as Partial<Values>
  }

  async function load() {
    phase = "loading"
    error = ""
    notice = ""
    changed.Fire()
    try {
      const res = await Server.RpcAsync(RPC_ID, "settings", {}, rpcOptions())
      const next = res.ok ? rpcOutput<View>(res.json) : undefined
      if (!next) {
        phase = "error"
        error = res.error ?? "Auto Permissions settings are unavailable. Is the server plugin running?"
        changed.Fire()
        return
      }
      apply(next)
      phase = "ready"
      changed.Fire()
    } catch (cause) {
      phase = "error"
      error = cause instanceof Error ? cause.message : String(cause)
      changed.Fire()
    }
  }

  function apply(next: View) {
    view = next
    draft = draftFrom(next.values)
    baseline = { ...next.values }
    overridden = new Set(next.overridden)
    issues = next.issues
  }

  async function save() {
    if (!draft || saving) return
    const patch = changedPatch()
    if (Object.keys(patch).length === 0) {
      notice = "No changes to save."
      changed.Fire()
      return
    }
    saving = true
    notice = ""
    issues = []
    changed.Fire()
    try {
      const res = await Server.RpcAsync(
        RPC_ID,
        "saveSettings",
        { patch },
        rpcOptions(),
      )
      const result = res.ok ? rpcOutput<SaveResult>(res.json) : undefined
      saving = false
      if (!result) {
        issues = [{ key: "$rpc", message: res.error ?? "Could not save settings." }]
        changed.Fire()
        return
      }
      if (!result.ok) {
        issues = result.issues
        changed.Fire()
        return
      }
      apply(result.view)
      notice = "Saved. New permission reviews use these settings."
      changed.Fire()
    } catch (cause) {
      saving = false
      issues = [{ key: "$rpc", message: cause instanceof Error ? cause.message : String(cause) }]
      changed.Fire()
    }
  }

  function editorFor(key: keyof Draft, value: string, change: (text: string) => void) {
    let field = fields.get(key)
    if (!field) {
      const editor = ctx.CreateEditor(value)
      const created: Field = { editor, last: value, connection: undefined, change }
      created.connection = editor.Changed.Connect((text: string) => {
        if (created.last === text) return
        created.last = text
        created.change(text)
      })
      fields.set(key, created)
      field = created
    }
    field.change = change
    if (field.last !== value) {
      field.last = value
      field.editor.SetText(value)
    }
    return field.editor
  }

  function textRow(
    key: "model" | "variant" | "timeoutMs" | "userMessageCount",
    title: string,
    description: string,
    placeholder: string,
    numeric = false,
  ) {
    if (!draft) return null
    const managed = overridden.has(key)
    const value = draft[key]
    const editor = editorFor(key, value, (text) => {
      if (!draft) return
      draft = { ...draft, [key]: text }
      changed.Fire()
    })
    return ui.settingsRow(
      {
        id: key,
        title,
        description: managed ? `${description} Set in opencode.json.` : description,
      },
      ui.field({
        key,
        label: title,
        editor,
        placeholder,
        disabled: managed || saving,
        invalid: issues.some((issue) => issue.key === key),
        w: numeric ? 110 : 300,
        shrink: true,
        minW: 0,
      }),
    )
  }

  function switchRow(
    key: "shadow" | "sessionApprovals" | "debug",
    title: string,
    description: string,
  ) {
    if (!draft) return null
    const managed = overridden.has(key)
    return ui.settingsRow(
      {
        id: key,
        title,
        description: managed ? `${description} Set in opencode.json.` : description,
      },
      ui.switch({
        key,
        label: title,
        checked: draft[key],
        disabled: managed || saving,
        onChange: (event: any) => {
          if (!draft) return
          draft = { ...draft, [key]: event.checked }
          changed.Fire()
        },
      }),
    )
  }

  function renderState(): any[] {
    if (phase === "loading") return [ui.text("Loading settings…", { color: "text-weak" })]
    if (phase === "error") {
      return [
        ui.button({
          text: "Try again",
          size: "small",
          onPress: () => void load(),
        }),
      ]
    }
    if (!view || !draft) return []
    const content: any[] = [
      ui.col({ gap: 2, w: "full" }, [
        textRow(
          "model",
          "Reviewer model",
          "Optional provider/model override. Leave empty to use the requesting session's model.",
          "provider/model",
        ),
        textRow(
          "variant",
          "Reviewer variant",
          "Optional model variant for permission review, for example low.",
          "default",
        ),
        textRow(
          "timeoutMs",
          "Timeout (ms)",
          "Per-model review timeout from 100 to 300000 milliseconds.",
          "30000",
          true,
        ),
        textRow(
          "userMessageCount",
          "Recent user messages",
          "How many recent user messages the reviewer sees, from 1 to 20.",
          "8",
          true,
        ),
        switchRow(
          "sessionApprovals",
          "Session approvals",
          "Reuse guarded, narrow approvals for the current session.",
        ),
        switchRow(
          "shadow",
          "Shadow mode",
          "Evaluate and record decisions without answering permission requests.",
        ),
        switchRow(
          "debug",
          "Decision diagnostics",
          "Record privacy-minimized decisions to the diagnostics file.",
        ),
      ]),
    ]
    if (view.debugPath) {
      content.push(
        ui.text(`Diagnostics: ${view.debugPath}`, { size: 12, color: "text-weak", wrap: true }),
      )
    }
    content.push(
      ui.row({ gap: 8, align: "center", w: "full" }, [
        ui.button({
          text: "Save",
          variant: "primary",
          size: "small",
          loading: saving,
          disabled: saving,
          onPress: () => void save(),
        }),
        ui.button({
          text: "Reload",
          variant: "ghost",
          size: "small",
          disabled: saving,
          onPress: () => void load(),
        }),
        notice ? ui.text(notice, { size: 12, color: "text-weak" }) : null,
      ].filter(Boolean)),
    )
    return content
  }

  function render(_view: any) {
    const children: any[] = []
    if (view) {
      children.push(
        ui.text(`Settings file: ${view.path}`, { size: 12, color: "text-weak", wrap: true }),
      )
    }
    if (issues.length) {
      children.push(...issues.map((issue) => ui.text(issue.message, { color: "status-danger-strong", wrap: true })))
    }
    if (error) {
      children.push(ui.text(error, { color: "status-danger-strong", wrap: true }))
    }
    children.push(...renderState())
    return ui.col({ w: "full", pad: 16, gap: 12, fill: "bg-base" }, children)
  }

  ctx.AddSettingsPage({
    id: "auto-permissions",
    title: "Auto Permissions",
    description: "Configure automatic permission review.",
    icon: "settings",
    entries: [
      { id: "model", title: "Reviewer model", description: "provider/model", keywords: "auto permissions reviewer" },
      { id: "variant", title: "Reviewer variant", description: "model variant", keywords: "auto permissions" },
      { id: "sessionApprovals", title: "Session approvals", description: "Reuse narrow approvals", keywords: "auto permissions" },
      { id: "shadow", title: "Shadow mode", description: "Evaluate without replying", keywords: "auto permissions" },
      { id: "debug", title: "Decision diagnostics", description: "Diagnostics file", keywords: "auto permissions" },
    ],
    render(view: any) {
      return render(view)
    },
  })

  void load()
})
