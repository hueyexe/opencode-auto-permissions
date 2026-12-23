# Local Desktop development

Recommended setup: load this checkout from the **global** OpenCode config, so
the reviewer agent also exists in the isolated reviewer location. Disable it
only in projects where it should not run.

## Prerequisites

- Bun is installed (`bun --version`).
- OpenCode Desktop is installed.
- The plugin repo has dependencies (`bun install`).
- The local checkout path is in the global `plugins` list.

To disable it for one project, add the matching control IDs to that project's
`opencode.json`:

```jsonc
{
  "plugins": [
    "-opencode-auto-permissions",
    "-opencode.auto-permissions",
    "-opencode.auto-permissions.server"
  ]
}
```

## First run

```sh
bun run dev:prepare
```

This builds the server part and creates a scratch project at
`/tmp/opencode/auto-permissions-dev/project`. The scratch project stays empty
when the checkout is already loaded globally. Then:

1. Start OpenCode Desktop normally.
2. Open `/tmp/opencode/auto-permissions-dev/project` as a folder/project.
3. Start a **new session** inside that project. Opening the folder alone does
   not activate its project config in Desktop.
4. Open **Settings > Extensions > Plugins**. Expect one Auto Permissions entry
   loaded from this checkout, not from npm.
5. Open **Settings > Auto Permissions**. Expect the settings page.

If the checkout is not in the global config, `dev:prepare` still creates a
project-scoped entry for the GUI part, but the isolated reviewer agent will be
missing. Add the checkout to the global plugin list before testing reviews.

## Standalone CLI

To exercise the local plugin in the terminal without the shared Desktop service:

```sh
bun run dev:cli
```

This runs `opencode --standalone` inside the scratch project. It uses the same
global dev entry as Desktop. Disable the dev plugin in projects that should not
load it. `--standalone` starts a private server; it does not isolate
configuration by itself.

## Fast loop

Close Desktop, then run:

```sh
bun run dev:desktop
```

It rebuilds, finds `opencode-desktop`, and launches it against the scratch
project with `--plugin-hot`. If the binary is not on `PATH`, find it with:

```sh
grep -R "^Exec=" ~/.local/share/applications /usr/share/applications 2>/dev/null | grep -i opencode
```

Then run:

```sh
OPENCODE_DESKTOP=/path/to/opencode-desktop bun run dev:desktop
```

While Desktop is running:

- Edit `gui/init.ts` and save. The page should reload in place.
- For server edits, run `bun run dev:watch` in another terminal, then click
  **Reload** under Settings > Extensions > Plugins. If that is not enough, run
  `opencode service restart`.
- If hot reload asks for approval again or misses a change, use the normal
  launch plus the **Reload** button and report which part failed.

## Reset

```sh
rm -rf /tmp/opencode/auto-permissions-dev
```

Then run `bun run dev:prepare` again. Useful diagnostics are
`opencode service status` and `~/.local/share/opencode/log/opencode.log`.
