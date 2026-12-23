import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Keep tests away from a developer's real auto-permissions settings file.
process.env.OPENCODE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "opencode-auto-permissions-test-"))
