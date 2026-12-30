import { open, realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, resolve } from "node:path"
import type { InspectedScript } from "./types.ts"

export const MAX_SCRIPT_FILES = 3

export interface ScriptLimits {
  maxChars: number
  maxFiles: number
}

export interface ScriptReference {
  path: string
  /** Run by its own path, so a compiled program is possible. */
  direct?: true
  unresolved?: true
  written?: true
}

interface Segment {
  words: string[]
  outputs: string[]
  input?: string
  /** The operators between the previous command and this one, such as `&&` or `|`. */
  operator: string
}

interface Token {
  text: string
  kind: "word" | "separator" | "input" | "output"
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"])
const INTERPRETERS = /^(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript|swift|Rscript)$/
const WRAPPERS = new Set(["env", "time", "nohup", "nice", "command", "exec", "sudo", "stdbuf", "caffeinate"])
// Where the system's own programs live: a wrapper named by such a path is still that wrapper.
const SYSTEM_PROGRAM = /^\/(?:bin|sbin|usr\/(?:bin|sbin)|opt\/homebrew\/(?:bin|Cellar))\//
// Flags after which the program is on the command line or is a module, so there is no file to read.
const SHELL_INLINE_FLAGS = /^(?:-[a-zA-Z]*c[a-zA-Z]*|-)$/
const INTERPRETER_INLINE_FLAGS = /^(?:-[a-zA-Z]*[ce]|-m|-|--eval|--print)$/
const VALUE_FLAGS = new Set(["--with", "--python", "-p", "--project", "--directory", "--env-file", "-W", "-X", "-r"])
const WRAPPER_VALUE_FLAGS = new Map<string, Set<string>>([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-P", "-S", "--split-string"])],
  ["sudo", new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-D", "--chdir", "-h", "--host", "-p", "--prompt", "-r", "-t", "-U"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["stdbuf", new Set(["-i", "--input", "-o", "--output", "-e", "--error"])],
  ["caffeinate", new Set(["-t", "-w"])],
  ["exec", new Set(["-a"])],
  ["timeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
  ["gtimeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
])
// Shell words that can stand before a command without changing what it runs.
const LEADING_WORDS = new Set(["export", "then", "do", "else", "if", "elif", "while", "until", "{", "!"])
// Commands that cannot change a file, apart from redirections, which are checked separately.
const READ_ONLY = new Set([
  ":", "[", "[[", "basename", "break", "cat", "chmod", "continue", "cut", "date", "df", "diff", "dirname", "done", "du",
  "echo", "esac", "exit", "false", "fi", "file", "for", "grep", "head", "id", "ls", "mkdir", "printf", "ps", "pwd",
  "read", "readlink", "realpath", "return", "rg", "seq", "set", "shift", "sleep", "stat", "tail", "test", "tr", "true",
  "type", "uname", "unset", "wait", "wc", "which", "}",
])
// Commands that write only to a file they name.
const WRITES_NAMED_FILE = new Set(["awk", "fd", "find", "jq", "sed", "sort", "uniq"])
const READ_ONLY_SUBCOMMANDS = new Set(["add", "diff", "log", "ls-files", "rev-parse", "show", "st", "status"])
const LAUNCH_FLAG = /^(?:-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/
const XARGS_VALUE_FLAGS = new Set(["-a", "-d", "-E", "-I", "-J", "-j", "-L", "-n", "-P", "-R", "-S", "-s"])
// A path the shell works out only when it runs the command.
const UNKNOWN_PATH = /[$`*?]|^[<>]\(/
const CHDIR_FLAGS = new Map<string, Set<string>>([
  ["env", new Set(["-C", "--chdir"])],
  ["sudo", new Set(["-D", "--chdir"])],
])
const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|py|rb|pl|js|mjs|cjs|ts|command|scpt|swift|php|r)$/i
const SENSITIVE_PATH =
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|Keychains)(?:\/|$)|\.env(?:\.[\w-]+)?$|api-info|credential|secret|token|\.netrc$|\.pem$|\.key$|(?:^|\/)id_[a-z0-9_]+$/i
// An unquoted value ends at a shell operator and is never a call, so a redaction cannot hide code.
const SECRET_ASSIGNMENT =
  /((?:api[_-]?key|token|secret|passw(?:or)?d|authorization)[\w-]*["']?\s*[:=]\s*)(?:(["'])(?:bearer\s+)?[^\s"'`$()]{6,}\2|(?:bearer\s+)?[^\s"'`$();|&<>]{6,}(?=[\s"'$);|&<>]|$))/gi

const UNREAD_REASONS: Partial<Record<InspectedScript["status"], string>> = {
  truncated: "A script is too large to review.",
  withheld: "A script's path looks sensitive, so it was not read.",
  binary: "A script contains binary data.",
  missing: "A script was not found.",
  unreadable: "A script could not be read.",
  not_a_file: "A script could not be read.",
  unresolved: "The command runs code that could not be read.",
  skipped: "The command runs too many scripts to review.",
  written_by_command: "The command could change a script before running it.",
}

/** Says why the user must answer: some code the command runs was not read. Names no paths. */
export function unreadReason(scripts: InspectedScript[] | undefined): string | undefined {
  return scripts?.map((script) => UNREAD_REASONS[script.status]).find((reason) => reason !== undefined)
}

/** Lists the local files a shell command would execute. One level only: imports are not followed. */
export function findScriptReferences(command: string, cwd: string, home = homedir()): ScriptReference[] {
  const found: ScriptReference[] = []
  const variables = new Map<string, string>([["HOME", home], ["PWD", cwd]])
  // What on disk may differ by the time a script runs: anything at all, or files these words name.
  let changed = false
  const touched: string[] = []
  let directory = cwd
  // Set by `env -C` and `sudo -D`, which move only the command they run.
  let wrapperDirectory: string | undefined

  const expand = (value: string): string =>
    value
      .replace(/^~(?=\/|$)/, home)
      .replace(/\$\{?(\w+)\}?/g, (match, name: string) => variables.get(name) ?? match)

  const locate = (value: string, base = wrapperDirectory ?? directory) =>
    isAbsolute(value) ? resolve(value) : resolve(base, value)

  const touch = (words: string[]) => touched.push(...words.map((word) => word.toLowerCase()))

  const add = (word: string, direct = false) => {
    const value = expand(word)
    if (value === "/dev/null") return
    const unresolved = value.startsWith("/dev/") || UNKNOWN_PATH.test(value)
      || (!isAbsolute(value) && UNKNOWN_PATH.test(wrapperDirectory ?? directory))
    const path = unresolved ? value : locate(value)
    let reference = found.find((item) => item.path === path)
    if (!reference) {
      reference = { path, ...(direct ? { direct } : {}), ...(unresolved ? { unresolved } : {}) }
      found.push(reference)
    }
    // Compare names only: a copy into a directory, or a linked path, still reaches the same file.
    const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase()
    if (!unresolved && (changed || touched.some((item) => item.includes(name)))) reference.written = true
  }

  // Code with no file to read, such as the output of another command.
  const flag = (label: string) => {
    if (!found.some((item) => item.path === label)) found.push({ path: label, unresolved: true })
  }

  const visit = (text: string, depth: number) => {
    if (depth > 2) return flag(text)
    const substitutions: string[] = []
    const parsed = segments(tokenize(text, substitutions))
    for (const inner of substitutions) {
      const outer = directory
      visit(inner, depth + 1)
      directory = outer
    }
    const subshells: string[] = []
    for (const { words, outputs, input, operator } of parsed) {
      for (const char of operator) {
        if (char === "(") subshells.push(directory)
        else if (char === ")") directory = subshells.pop() ?? directory
      }
      for (const output of outputs.map(expand)) {
        if (UNKNOWN_PATH.test(output)) changed = true
        else touch([output])
      }
      const piped = /^\|&?[\s(]*$/.test(operator)
      let index = 0
      wrapperDirectory = undefined
      for (; index < words.length; index++) {
        const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[index]!)
        if (assignment) {
          variables.set(assignment[1]!, expand(assignment[2]!))
          continue
        }
        const word = words[index]!
        if (LEADING_WORDS.has(word)) continue
        const wrapper = SYSTEM_PROGRAM.test(word) ? word.slice(word.lastIndexOf("/") + 1) : word
        if (WRAPPERS.has(wrapper) || wrapper === "timeout" || wrapper === "gtimeout") {
          const valueFlags = WRAPPER_VALUE_FLAGS.get(wrapper)
          let lookupOnly = false
          while (words[index + 1]?.startsWith("-")) {
            const flag = words[++index]!
            if (flag === "--") break
            if (wrapper === "command" && /^-p*[vV]/.test(flag)) {
              lookupOnly = true
              break
            }
            const option = wrapperOption(flag, valueFlags)
            let value = option.value
            if (value === undefined && valueFlags?.has(option.name) && words[index + 1] !== undefined) value = words[++index]
            if (value !== undefined && CHDIR_FLAGS.get(wrapper)?.has(option.name)) {
              wrapperDirectory = locate(expand(value))
            }
          }
          if (lookupOnly) {
            index = words.length
            break
          }
          if ((wrapper === "timeout" || wrapper === "gtimeout") && /^\d/.test(words[index + 1] ?? "")) index++
          continue
        }
        break
      }
      if (words[index] === undefined) continue
      let program = expand(words[index]!)
      let args = words.slice(index + 1)

      if (program === "cd") {
        directory = resolve(directory, expand(args[0] ?? "~"))
        continue
      }
      if (program === "uv" && args[0] === "run") {
        args = skipFlags(args.slice(1))
        if (args[0] === undefined) {
          if (piped) flag("uv run")
          changed = true
          continue
        }
        if (SCRIPT_EXTENSION.test(args[0])) {
          add(args[0])
          touch(args.slice(1))
          continue
        }
        program = expand(args[0])
        args = args.slice(1)
      }
      if (program === "source" || program === ".") {
        if (args[0]) add(args[0])
        touch(args.slice(1))
        continue
      }
      if (program === "eval" || /^[$`]/.test(program)) {
        flag(program)
        changed = true
        continue
      }

      const name = program.slice(program.lastIndexOf("/") + 1)
      const isShell = SHELLS.has(name)
      if (isShell || INTERPRETERS.test(name)) {
        const inlinePattern = isShell ? SHELL_INLINE_FLAGS : INTERPRETER_INLINE_FLAGS
        const inline = args.findIndex((arg) => inlinePattern.test(arg))
        // With `-s`, a shell reads its program from stdin and the rest are arguments.
        const file = isShell && /^-[a-zA-Z]*s$/.test(args[0] ?? "") ? undefined : skipFlags(args, isShell)[0]
        const fileIndex = file === undefined ? -1 : args.indexOf(file)
        if (inline !== -1 && (fileIndex === -1 || inline < fileIndex)) {
          const code = args[inline + 1]
          if (args[inline] === "-") {
            if (piped) flag(name)
          } else if (isShell && code) {
            // A subshell: it starts where the wrapper put it, and its own `cd` ends with it.
            const outer = directory
            directory = wrapperDirectory ?? directory
            visit(code, depth + 1)
            directory = outer
            continue
          } else if (code?.startsWith("$(")) flag(name)
          changed = true
          continue
        }
        const script = file === "run" || file === "x" ? args[fileIndex + 1] : file
        if (script !== undefined && (script === file ? !["test", "install"].includes(script) : SCRIPT_EXTENSION.test(script))) {
          add(script)
          touch(args.slice(args.indexOf(script) + 1))
        } else if (file === undefined && input) add(input)
        else {
          if (file === undefined && piped) flag(name)
          changed = true
        }
        continue
      }

      // A command named by path is run directly; system binaries are not worth reading.
      if (program.includes("/") && !SYSTEM_PROGRAM.test(program)) {
        add(program, true)
        touch(args)
        continue
      }

      const launched = launchedCommand(name, args)
      if (launched !== undefined) {
        if (launchesCode(launched)) flag(name)
        changed = true
      } else if (WRITES_NAMED_FILE.has(name)) touch(args)
      else if ((name === "git" || name === "jj") && READ_ONLY_SUBCOMMANDS.has(args[0] === "-C" ? args[2]! : args[0]!)) touch(args)
      else if (!READ_ONLY.has(name)) changed = true
    }
    // A later step of a loop comes before the next pass.
    if (changed && parsed.some(({ words }) => words[0] === "do")) {
      for (const reference of found) if (!reference.unresolved) reference.written = true
    }
  }

  visit(command, 0)
  return found
}

/** Reads the scripts a tool call would run so the reviewer can judge what they do. */
export async function inspectScripts(
  toolInput: unknown,
  directory: string | undefined,
  limits: ScriptLimits,
): Promise<InspectedScript[]> {
  if (typeof toolInput !== "object" || toolInput === null) return []
  const command = Reflect.get(toolInput, "command")
  if (typeof command !== "string") return []
  const workdir = Reflect.get(toolInput, "workdir")
  const base = directory ?? process.cwd()
  const cwd = typeof workdir === "string" ? resolve(base, workdir) : base

  const scripts: InspectedScript[] = []
  let used = 0
  for (const reference of findScriptReferences(command, cwd)) {
    if (reference.unresolved) scripts.push({ path: reference.path, status: "unresolved" })
    else if (reference.written) scripts.push({ path: reference.path, status: "written_by_command" })
    else if (used >= limits.maxFiles) scripts.push({ path: reference.path, status: "skipped" })
    else {
      const script = await readScript(reference, limits.maxChars)
      if (script.content !== undefined) used++
      scripts.push(script)
    }
  }
  return scripts
}

async function readScript({ path, direct }: ScriptReference, maxBytes: number): Promise<InspectedScript> {
  try {
    // Judge the link target, so a harmless name cannot point the reviewer at a secret.
    const target = await realpath(path)
    if (SENSITIVE_PATH.test(path) || SENSITIVE_PATH.test(target)) return { path, status: "withheld" }
    // Never open pipes or devices: reading them can hang the review.
    if (!(await stat(target)).isFile()) return { path, status: "not_a_file" }
    const handle = await open(target, "r")
    try {
      const buffer = Buffer.alloc(maxBytes + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const bytes = buffer.subarray(0, Math.min(bytesRead, maxBytes))
      if (bytes.includes(0)) return { path, status: direct && isCompiled(bytes) ? "compiled" : "binary" }
      return {
        path,
        status: bytesRead > maxBytes ? "truncated" : "read",
        content: bytes.toString("utf8").replace(SECRET_ASSIGNMENT, "$1$2[redacted]$2"),
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return { path, status: code === "ENOENT" ? "missing" : "unreadable" }
  }
}

/** True for ELF and Mach-O. A shell would run a text file that only starts like one, so its header must hold a NUL. */
function isCompiled(bytes: Buffer): boolean {
  const header = bytes.subarray(0, 16)
  const nul = header.indexOf(0)
  const newline = header.indexOf(10)
  return ["7f454c46", "cffaedfe", "cefaedfe", "cafebabe", "cafebabf"].includes(header.toString("hex", 0, 4))
    && nul !== -1 && (newline === -1 || nul < newline)
}

/** The command that `xargs`, or `find` and `fd` with an exec flag, would run for each item. */
function launchedCommand(name: string, args: string[]): string | undefined {
  if (name === "find" || name === "fd") {
    const index = args.findIndex((arg) => LAUNCH_FLAG.test(arg))
    return index === -1 ? undefined : (args[index + 1] ?? "")
  }
  if (name !== "xargs" && name !== "parallel") return undefined
  let index = 0
  while (args[index]?.startsWith("-")) index += XARGS_VALUE_FLAGS.has(args[index]!) ? 2 : 1
  return args[index] ?? ""
}

/** Whether a launched command runs a script, rather than a plain tool such as `grep`. */
function launchesCode(command: string): boolean {
  const name = command.slice(command.lastIndexOf("/") + 1)
  return SHELLS.has(name) || INTERPRETERS.test(name) || WRAPPERS.has(name) || /[{$`]/.test(command)
    || (command.includes("/") && !SYSTEM_PROGRAM.test(command))
}

/** Splits `--chdir=dir` and bundled short flags: in `-Eu root`, `-u` is the flag that takes a value. */
function wrapperOption(flag: string, valueFlags: Set<string> | undefined): { name: string; value?: string } {
  if (flag.startsWith("--")) {
    const equals = flag.indexOf("=")
    return equals === -1 ? { name: flag } : { name: flag.slice(0, equals), value: flag.slice(equals + 1) }
  }
  for (let index = 1; index < flag.length; index++) {
    const name = `-${flag[index]}`
    if (valueFlags?.has(name)) return { name, ...(index + 1 < flag.length ? { value: flag.slice(index + 1) } : {}) }
  }
  return { name: flag }
}

function skipFlags(args: string[], isShell = false): string[] {
  let index = 0
  while (index < args.length) {
    const arg = args[index]!
    if (arg === "--") return args.slice(index + 1)
    if (isShell && /^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/.test(arg)) {
      index += 2
      continue
    }
    if (!arg.startsWith("-")) break
    index += !isShell && VALUE_FLAGS.has(arg) ? 2 : 1
  }
  return args.slice(index)
}

function segments(tokens: Token[]): Segment[] {
  const result: Segment[] = []
  let current: Segment | undefined
  let operator = ""
  for (const token of tokens) {
    if (token.kind === "separator") {
      operator += token.text
      current = undefined
      continue
    }
    if (!current) {
      current = { words: [], outputs: [], operator }
      operator = ""
      result.push(current)
    }
    if (token.kind === "word") current.words.push(token.text)
    else if (token.kind === "output") current.outputs.push(token.text)
    else current.input ??= token.text
  }
  return result
}

/** A small shell tokenizer: quotes, escapes, operators, redirections and heredocs. */
function tokenize(command: string, substitutions: string[] = []): Token[] {
  const tokens: Token[] = []
  const heredocs: string[] = []
  let word = ""
  let started = false
  let redirect: "input" | "output" | "heredoc" | "herestring" | undefined

  const flush = () => {
    if (!started) return
    if (redirect === "heredoc") heredocs.push(word)
    else if (redirect === "herestring") {
      // Here-strings feed literal text to stdin, not a file path.
    } else if (redirect === "input") tokens.push({ text: word, kind: "input" })
    else tokens.push({ text: word, kind: redirect === "output" ? "output" : "word" })
    word = ""
    started = false
    redirect = undefined
  }

  for (let index = 0; index < command.length; index++) {
    const char = command[index]!
    if (char === "'" || char === '"') {
      const end = closingQuote(command, index, char === '"' ? substitutions : undefined)
      const inner = command.slice(index + 1, end)
      word += char === '"' ? inner.replace(/\\(["\\$`])/g, "$1") : inner
      started = true
      index = end
    } else if (char === "`") {
      const end = closingBacktick(command, index)
      substitutions.push(command.slice(index + 1, end).replace(/\\([\\`$])/g, "$1"))
      word += command.slice(index, end + 1)
      started = true
      index = end
    } else if ((char === "$" || char === "<" || char === ">") && command[index + 1] === "(") {
      // Keep a substitution inside its word, so it neither splits the command nor looks like a path.
      const end = closingParen(command, index + 1)
      substitutions.push(command.slice(index + 2, end))
      word += command.slice(index, end + 1)
      started = true
      index = end
    } else if (char === "\\") {
      const next = command[++index] ?? ""
      if (next !== "\n") {
        word += next
        started = true
      }
    } else if (char === "#" && !started) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index++
    } else if (char === " " || char === "\t") {
      flush()
    } else if (char === ">" || char === "<") {
      if (/^\d$/.test(word)) {
        word = ""
        started = false
      }
      flush()
      if (command.startsWith("<<<", index)) {
        redirect = "herestring"
        index += 2
      } else if (command.startsWith("<<", index)) {
        redirect = "heredoc"
        index += command[index + 2] === "-" ? 2 : 1
      } else {
        redirect = char === "<" ? "input" : "output"
        if (command[index + 1] === ">" || command[index + 1] === "&") index++
      }
    } else if (";&|()\n".includes(char)) {
      flush()
      tokens.push({ text: char, kind: "separator" })
      if (char === "\n") {
        while (heredocs.length) {
          const delimiter = heredocs.shift()!
          while (index < command.length) {
            const newline = command.indexOf("\n", index + 1)
            const end = newline === -1 ? command.length : newline
            const line = command.slice(index + 1, end)
            index = end
            if (line.replace(/^\t+/, "") === delimiter) break
          }
        }
      }
    } else {
      word += char
      started = true
    }
  }
  flush()
  return tokens
}

function closingParen(command: string, open: number): number {
  let depth = 0
  for (let index = open; index < command.length; index++) {
    const char = command[index]
    if (char === "'" || char === '"') index = closingQuote(command, index)
    else if (char === "\\") index++
    else if (char === "(") depth++
    else if (char === ")" && --depth === 0) return index
  }
  return command.length
}

function closingBacktick(command: string, start: number): number {
  for (let index = start + 1; index < command.length; index++) {
    if (command[index] === "\\") index++
    else if (command[index] === "`") return index
  }
  return command.length
}

/** Finds the closing quote, noting any `$(...)` or backticks a double-quoted string would run. */
function closingQuote(command: string, start: number, substitutions?: string[]): number {
  const quote = command[start]
  for (let index = start + 1; index < command.length; index++) {
    if (quote === '"' && command[index] === "\\") index++
    else if (quote === '"' && command.startsWith("$(", index)) {
      const end = closingParen(command, index + 1)
      substitutions?.push(command.slice(index + 2, end))
      index = end
    } else if (quote === '"' && command[index] === "`") {
      const end = closingBacktick(command, index)
      substitutions?.push(command.slice(index + 1, end).replace(/\\(["\\`$])/g, "$1"))
      index = end
    } else if (command[index] === quote) return index
  }
  return command.length
}
