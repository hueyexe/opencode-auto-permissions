import { mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const scratch = "/tmp/opencode/auto-permissions-dev"
const project = join(scratch, "project")

async function prepare() {
  await mkdir(project, { recursive: true })
  const globalConfig = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
  const globalText = (
    await Promise.all(
      ["opencode.json", "opencode.jsonc"].map((name) =>
        readFile(join(globalConfig, name), "utf8").catch(() => ""),
      ),
    )
  ).join("")
  const globalDev = globalText.includes(root)
  const published = globalText.replaceAll(root, "").includes("opencode-auto-permissions")

  const config = {
    $schema: "https://opencode.ai/config.json",
    plugins: globalDev
      ? []
      : published
        ? ["-opencode-auto-permissions", "-opencode.auto-permissions", "-opencode.auto-permissions.server", root]
        : [root],
  }
  await writeFile(join(project, "opencode.json"), `${JSON.stringify(config, null, 2)}\n`)
  await writeFile(
    join(project, "README.md"),
    [
      "# Auto Permissions development project",
      "",
      "This folder is disposable and exists only for development sessions.",
      "",
      `Local plugin: ${root}`,
      "",
      globalDev
        ? "The local plugin is loaded from the global OpenCode config."
        : "The local plugin is loaded by this project config.",
      "",
    ].join("\n"),
  )

  console.log(`Scratch project: ${project}`)
  console.log(`Local plugin:    ${root}`)
  console.log(`Global dev entry: ${globalDev ? "yes" : "no"}`)
  if (!globalDev) {
    console.log("The dev plugin is project-scoped; the reviewer agent may be missing in the isolated reviewer location.")
    console.log(`Add ${root} to the global OpenCode plugins list to avoid that.`)
  }
  if (globalDev && published) {
    console.log("Global config also mentions a published auto-permissions plugin; disable one to avoid duplicates.")
  }
  console.log("")
  console.log("First run without flags:")
  console.log("  1. Start OpenCode Desktop normally.")
  console.log(`  2. Open the folder ${project}.`)
  console.log("  3. Start a new session in that project (opening the folder alone is not enough).")
  console.log("  4. Approve the local plugin if asked.")
  console.log("  5. Settings > Extensions > Plugins should show ONE Auto Permissions entry from the local path.")
  console.log("  6. Settings > Auto Permissions should show the settings page.")
  console.log("")
  console.log("If you see two Auto Permissions entries, or no page, stop and report what the plugin list says.")
}

async function cli() {
  await prepare()
  console.log(`Starting standalone OpenCode in ${project}`)
  const child = Bun.spawn(["opencode", "--standalone"], {
    cwd: project,
    stdio: ["inherit", "inherit", "inherit"],
  })
  process.exitCode = await child.exited
}

async function launch() {
  await prepare()
  const desktop = process.env.OPENCODE_DESKTOP || Bun.which("opencode-desktop")
  if (!desktop) {
    console.log("Could not find opencode-desktop.")
    console.log("Find it with:")
    console.log('  grep -R "^Exec=" ~/.local/share/applications /usr/share/applications 2>/dev/null | grep -i opencode')
    console.log("Then run:")
    console.log("  OPENCODE_DESKTOP=/path/to/opencode-desktop bun run dev:desktop")
    process.exitCode = 1
    return
  }
  console.log(`Launching ${desktop} with --plugin-hot for ${project}`)
  const child = Bun.spawn([desktop, "--plugin-hot", project], {
    cwd: root,
    stdio: ["inherit", "inherit", "inherit"],
  })
  const code = await child.exited
  if (code !== 0) console.log(`OpenCode Desktop exited with code ${code}.`)
}

const command = process.argv[2]
switch (command) {
  case "prepare":
    await prepare()
    break
  case "launch":
    await launch()
    break
  case "cli":
    await cli()
    break
  default:
    console.log("Usage: bun scripts/dev-desktop.ts prepare|launch|cli")
    process.exitCode = 1
}
