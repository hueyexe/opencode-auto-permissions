import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }
const path = join(root, "gui", "plugin.toml")
const text = readFileSync(path, "utf8")
const next = text.replace(/^version = ".*"$/m, `version = "${pkg.version}"`)
if (next === text) process.exit(0)
if (!next.includes(`version = "${pkg.version}"`)) throw new Error("gui/plugin.toml has no version line")
writeFileSync(path, next)
