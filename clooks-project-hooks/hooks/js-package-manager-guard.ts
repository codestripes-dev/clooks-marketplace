// js-package-manager-guard — Blocks wrong JS/TS package managers, runners, and runtimes
//
// Known universe (9 tools): npm, npx, node, yarn, pnpm, pnpx, bun, bunx, deno
//
// Users configure allowed tools (e.g., allowed: ["bun"]). Everything else in the
// known universe is blocked. Auto-extension: npm→npx+node, pnpm→pnpx, bun→bunx.
//
// Explicitly NOT blocked:
//   Non-JS tools (cargo, pip, etc.), pipe targets, PM names in string literals,
//   PM names in paths, tools outside the known universe (unless in additionalBlocked),
//   direct node calls to literal absolute scripts identified as installed plugin files
//
// No escape hatch — configuration is the control mechanism.
// When unconfigured (allowed is empty), injects a SessionStart warning.

import type { ClooksHook } from "./types"

type Config = {
  allowed: string[]
  additionalBlocked?: Array<{ tool: string; message: string }>
}

// --- Constants ---

type ToolRole = 'pm' | 'runner' | 'runtime'

type CommandHead = {
  executable: string
  args: string[]
  hasLeadingAssignments: boolean
  literal: boolean
}

type Heredoc = {
  delimiter: string
  stripTabs: boolean
  quoted: boolean
  end: number
  // The command whose input it is.
  target?: CommandHead
}

const KNOWN_UNIVERSE: ReadonlyMap<string, ToolRole> = new Map([
  ['npm', 'pm'],
  ['npx', 'runner'],
  ['node', 'runtime'],
  ['yarn', 'pm'],
  ['pnpm', 'pm'],
  ['pnpx', 'runner'],
  ['bun', 'pm'],        // also runtime, but pm is primary
  ['bunx', 'runner'],
  ['deno', 'runtime'],  // also pm, but runtime is primary
])

const AUTO_EXTENSIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ['npm', ['npx', 'node']],
  ['pnpm', ['pnpx']],
  ['bun', ['bunx']],
])

const RUNNER_FOR: ReadonlyMap<string, string> = new Map([
  ['npm', 'npx'],
  ['pnpm', 'pnpx'],
  ['bun', 'bunx'],
])

const RUNTIME_CAPABLE = new Set(['node', 'bun', 'deno'])

// Deeper nesting fails closed (see wordsAsHeads).
const MAX_NESTING = 32

// Redirection operators; `<<` opens a heredoc and `<<<` a here-string.
const REDIRECTION = /&>>?|<<<|<<|<>|[<>][&|>]?/y

// Reserved words after which the shell still expects a command.
const COMMAND_KEYWORDS = new Set(['!', '{', 'if', 'then', 'else', 'elif', 'while', 'until', 'do'])

// Shells whose -c script is inspected like a command, and their options that
// take a separate value.
const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'])
const SHELL_VALUE_OPTIONS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file'])

// The escapes $'...' decodes, besides \x, \u, \U and octal.
const ANSI_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '?': '?',
}

// find actions that run a command.
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir'])

// Commands that run their operand as a command, with the options that take a
// separate value. `timeout` and `gtimeout` also take a duration before the command.
const WRAPPERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['caffeinate', new Set(['-t', '-w'])],
  ['command', new Set<string>()],
  ['doas', new Set(['-u', '-C'])],
  ['env', new Set(['-u', '--unset', '-C', '--chdir', '-P'])],
  ['exec', new Set(['-a'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['gtimeout', new Set(['-s', '--signal', '-k', '--kill-after'])],
  ['nohup', new Set<string>()],
  ['setsid', new Set<string>()],
  ['stdbuf', new Set(['-i', '--input', '-o', '--output', '-e', '--error'])],
  ['sudo', new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '-D', '--chdir'])],
  ['time', new Set<string>()],
  ['timeout', new Set(['-s', '--signal', '-k', '--kill-after'])],
  ['xargs', new Set([
    '-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-J', '-L', '-n', '--max-args',
    '-P', '--max-procs', '-R', '-s', '--max-chars', '-S',
  ])],
])

// --- Private helpers ---

// Bounded lexical inspection, not shell evaluation. Only pipeline heads count.
// Nested execution ($(...), backticks, subshells) is parsed as commands of its
// own. Heredoc bodies are inert, except for the substitutions an unquoted one
// runs and a body fed to a shell.
function commandHeads(command: string, depth = 0): CommandHead[] {
  const heads: CommandHead[] = []
  if (!command.includes('\0')) parseCommands(command, 0, '', depth, false, heads)
  return heads
}

// Parses from `start` until `close` (`)` or a backtick) ends nested execution,
// or to the end of the input, and returns the index of `close`. With `argsOnly`
// no word is a command, as in an array or a pipe target's group.
function parseCommands(
  command: string,
  start: number,
  close: string,
  depth: number,
  argsOnly: boolean,
  out: CommandHead[],
): number {
  if (depth > MAX_NESTING) {
    for (const head of wordsAsHeads(command.slice(start))) out.push(head)
    return command.length
  }
  const nest = (from: number, closeWith: string, nestedArgsOnly = false): number =>
    parseCommands(command, from, closeWith, depth + 1, nestedArgsOnly, out) + 1
  // Command substitutions in text that is not itself commands: an unquoted
  // heredoc body or arithmetic.
  const substitutions = (from: number, to: number, level = depth): void => {
    if (level > MAX_NESTING) {
      for (const word of wordsAsHeads(command.slice(from, to))) out.push(word)
      return
    }
    for (let j = from; j < to; j++) {
      if (command[j] === '\\') {
        j++
      } else if (command[j] === '`') {
        j = nest(j + 1, '`') - 1
      } else if (command.startsWith('$((', j)) {
        const end = groupEnd(command, j + 3, '(', ')', 2)
        substitutions(j + 3, end - 2, level + 1)
        j = end - 1
      } else if (command.startsWith('$(', j)) {
        j = nest(j + 2, ')') - 1
      }
    }
  }
  // A shell reading its script from stdin runs a heredoc or here-string as commands.
  const script = (text: string): void => {
    for (const inner of commandHeads(text, depth + 1)) out.push(inner)
  }
  let i = start
  let head = !argsOnly
  let pipeTarget = false
  let pendingPipe = false
  let hasLeadingAssignments = false
  let redirected = false
  let compound = false
  let redirectTarget = false
  let hereString = false
  let heredocs: Heredoc[] = []
  let currentHead: CommandHead | undefined
  while (i < command.length) {
    const char = command[i]!
    if (char === '\\' && command[i + 1] === '\n') {
      i += 2
      continue
    }
    if (char === close) return i
    if (/[ \t\r]/.test(char)) {
      i++
      continue
    }
    if (char === '#') {
      while (i < command.length && command[i] !== '\n') i++
      continue
    }
    REDIRECTION.lastIndex = i
    const redirection = REDIRECTION.exec(command)?.[0]
    if (redirection) {
      redirected = true
      if (currentHead) currentHead.literal = false
      i += redirection.length
      if (redirection === '<<') {
        const heredoc = readHeredoc(command, i)
        if (!heredoc) {
          for (const word of wordsAsHeads(command.slice(i))) out.push(word)
          return command.length
        }
        heredocs.push({ ...heredoc, target: currentHead })
        i = heredoc.end
      } else {
        redirectTarget = true
        hereString = redirection === '<<<'
      }
      continue
    }
    if (';&|\n)'.includes(char)) {
      const pair = command.slice(i, i + 2)
      if (char === '|' && pair !== '||') {
        pipeTarget = true
        pendingPipe = true
      } else if (char !== '\n' || !pendingPipe) {
        pipeTarget = false
        pendingPipe = false
      }
      head = !argsOnly
      hasLeadingAssignments = false
      redirected = false
      redirectTarget = false
      currentHead = undefined
      i += ['&&', '||', '|&'].includes(pair) ? 2 : 1
      if (char === '\n') {
        for (const heredoc of heredocs) {
          const body = heredocBody(command, i, heredoc)
          if (heredoc.target && shellStdin(heredoc.target)) script(command.slice(i, body.end))
          else if (!heredoc.quoted) substitutions(i, body.end)
          i = body.next
        }
        heredocs = []
      }
      continue
    }
    if (char === '(') {
      if (currentHead) currentHead.literal = false
      // A group in a pipe target's place is a pipe target too.
      i = nest(i + 1, ')', argsOnly || (head && pipeTarget))
      // After a subshell or `name ()` a command may follow; after <(...) an argument.
      head = !redirectTarget && !argsOnly
      redirectTarget = false
      continue
    }
    const start = i
    let value = ''
    let quote = ''
    let quoted = false
    let literal = true
    let functionName = false
    while (i < command.length) {
      const next = command[i]!
      if (quote === "$'") {
        if (next === "'") {
          quote = ''
          i++
        } else if (next === '\\') {
          const [text, length] = ansiEscape(command, i)
          value += text
          i += length
        } else {
          value += next
          i++
        }
        continue
      }
      if (!quote && (/[ \t\r\n;&|<>)]/.test(next) || next === close)) break
      if (next === quote) {
        quote = ''
        i++
        continue
      }
      if (!quote && next === '$' && (command[i + 1] === "'" || command[i + 1] === '"')) {
        // $'...' decodes escapes; $"..." quotes like "...".
        if (command[i + 1] === "'") quote = "$'"
        quoted = true
        i += quote ? 2 : 1
        continue
      }
      if (!quote && (next === "'" || next === '"')) {
        quote = next
        quoted = true
        i++
        continue
      }
      if (next === '\\' && quote !== "'") {
        const escaped = command[i + 1]
        if (escaped === undefined) {
          if (currentHead) currentHead.literal = false
          return command.length
        }
        if (escaped === '\n') {
          i += 2
          continue
        }
        // Inside backticks, \` opens nested execution that is not parsed.
        if (escaped === '`' && close === '`') {
          for (const word of wordsAsHeads(command.slice(i))) out.push(word)
          return command.length
        }
        quoted = true
        if (quote === '"' && !['$', '`', '"', '\\'].includes(escaped)) {
          value += next
          i++
        } else {
          value += escaped
          i += 2
        }
        continue
      }
      if (!quote && next === '(' && command[i + 1] === ')') {
        functionName = true
        i += 2
        break
      }
      if (quote !== "'" && command.startsWith('$((', i)) {
        if (currentHead) currentHead.literal = false
        literal = false
        const end = groupEnd(command, i + 3, '(', ')', 2)
        substitutions(i + 3, end - 2)
        i = end
        continue
      }
      // ${...} and $[...] can hold < and > that are not redirections.
      if (quote !== "'" && next === '$' && (command[i + 1] === '{' || command[i + 1] === '[')) {
        literal = false
        const end = command[i + 1] === '{' ? groupEnd(command, i + 2, '{', '}') : groupEnd(command, i + 2, '[', ']')
        substitutions(i + 2, end - 1)
        i = end
        continue
      }
      if (quote !== "'" && (next === '`' || (next === '$' && command[i + 1] === '(') || (!quote && next === '('))) {
        if (currentHead) currentHead.literal = false
        literal = false
        if (next === '`') i = nest(i + 1, '`')
        else if (next === '$') i = nest(i + 2, ')')
        else i = nest(i + 1, ')', value.endsWith('='))
        continue
      }
      if (quote !== "'" && next === '$') literal = false
      if (!quote && ('*?[{}'.includes(next) || (next === '~' && value.length === 0))) {
        literal = false
      }
      value += next
      i++
    }
    if (quote) {
      if (currentHead) currentHead.literal = false
      return command.length
    }
    pendingPipe = false
    if (redirectTarget) {
      redirectTarget = false
      if (hereString && currentHead && shellStdin(currentHead)) script(value)
      continue
    }
    if (functionName) {
      compound = true
      head = !argsOnly
      currentHead = undefined
      continue
    }
    // A descriptor number such as the 2 in 2>/dev/null belongs to the redirection.
    if (!quoted && /^\d+$/.test(value) && '<>'.includes(command[i] ?? '')) continue
    if (head && /^[A-Za-z_][A-Za-z0-9_]*=/.test(command.slice(start, i))) {
      hasLeadingAssignments = true
      continue
    }
    if (head && !quoted && COMMAND_KEYWORDS.has(value)) {
      compound = true
      continue
    }
    // A case pattern's ) would end nested execution early.
    if (head && !quoted && value === 'case' && close) {
      for (const word of wordsAsHeads(command.slice(start))) out.push(word)
      return command.length
    }
    if (head && !pipeTarget) {
      currentHead = {
        executable: value,
        args: [],
        hasLeadingAssignments,
        // Only a plain top-level command can be a direct plugin call.
        literal: literal && !redirected && !compound && depth === 0,
      }
      out.push(currentHead)
    } else if (currentHead) {
      currentHead.literal &&= literal
      currentHead.args.push(value)
    }
    head = false
  }
  return command.length
}

// Reads the delimiter word of a heredoc whose `<<` ends at `start`, removing
// quotes the way the shell does.
function readHeredoc(command: string, start: number): Heredoc | undefined {
  let i = start
  const stripTabs = command[i] === '-'
  if (stripTabs) i++
  while (command[i] === ' ' || command[i] === '\t') i++
  let delimiter = ''
  let quote = ''
  let quoted = false
  while (i < command.length) {
    const char = command[i]!
    if (!quote && /[\s;&|<>()`]/.test(char)) break
    if (!quote && char === '$' && (command[i + 1] === "'" || command[i + 1] === '"')) {
      i++
      continue
    }
    if (char === quote) {
      quote = ''
    } else if (!quote && (char === "'" || char === '"')) {
      quote = char
      quoted = true
    } else if (char === '\\' && quote !== "'" && i + 1 < command.length) {
      const escaped = command[++i]!
      quoted = true
      if (quote === '"' && !'$`"\\\n'.includes(escaped)) delimiter += char + escaped
      else if (escaped !== '\n') delimiter += escaped
    } else {
      delimiter += char
    }
    i++
  }
  return (delimiter || quoted) && !quote ? { delimiter, stripTabs, quoted, end: i } : undefined
}

// Finds where the body of `heredoc`, starting at `start`, ends (`end`) and
// where the line after its delimiter begins (`next`).
function heredocBody(command: string, start: number, heredoc: Heredoc): { end: number; next: number } {
  let i = start
  while (i < command.length) {
    const newline = command.indexOf('\n', i)
    const lineEnd = newline === -1 ? command.length : newline
    let line = command.slice(i, lineEnd).replace(/\r$/, '')
    if (heredoc.stripTabs) line = line.replace(/^\t+/, '')
    if (line === heredoc.delimiter) return { end: i, next: lineEnd + 1 }
    i = lineEnd + 1
  }
  return { end: command.length, next: command.length }
}

// The index just after the `closer` that ends a group opened `open` times
// before `start`. Quoted and escaped characters do not count.
function groupEnd(command: string, start: number, opener: string, closer: string, open = 1): number {
  let quote = ''
  for (let i = start; i < command.length; i++) {
    const char = command[i]!
    if (char === '\\' && quote !== "'") i++
    else if (quote) quote = char === quote ? '' : quote
    else if (char === "'" || char === '"') quote = char
    else if (char === opener) open++
    else if (char === closer && --open === 0) return i + 1
  }
  return command.length
}

// Decodes the escape at `i` inside $'...': the text and how many characters it used.
function ansiEscape(command: string, i: number): [string, number] {
  const match = /^\\(?:x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})|([^]))/
    .exec(command.slice(i, i + 10))
  if (!match) return ['\\', 1]
  const [all, hex, short, long, octal, other] = match
  const code = parseInt(hex ?? short ?? long ?? '', 16)
  if (!Number.isNaN(code)) return [code <= 0x10ffff ? String.fromCodePoint(code) : '', all.length]
  if (octal) return [String.fromCharCode(parseInt(octal, 8)), all.length]
  return [ANSI_ESCAPES[other!] ?? `\\${other}`, all.length]
}

// Fails closed where the input cannot be parsed: every word of the rest counts
// as a head.
function wordsAsHeads(rest: string): CommandHead[] {
  return rest
    .split(/[\s;&|()<>`'"\\$]+/)
    .filter(Boolean)
    .map(executable => ({ executable, args: [], hasLeadingAssignments: false, literal: false }))
}

// Every head the command runs, including the commands that wrappers such as
// `timeout 5 npm test`, `bash -c 'npm test'` and `eval` run. A wrapped command is
// never a direct plugin call.
function executedHeads(command: string): CommandHead[] {
  const heads = commandHeads(command)
  const depths = heads.map(() => 0)
  // Grows while it is walked, so wrappers unwrap without recursion.
  for (let k = 0; k < heads.length; k++) {
    for (const [inner, depth] of wrappedHeads(heads[k]!, depths[k]!)) {
      heads.push({ ...inner, literal: false })
      depths.push(depth)
    }
  }
  return heads
}

// The commands a wrapper head runs directly, with their nesting depth.
function wrappedHeads(head: CommandHead, depth: number): Array<[CommandHead, number]> {
  if (depth >= MAX_NESTING) return wordsAsHeads(head.args.join(' ')).map(inner => [inner, depth + 1])
  const script = (text: string): Array<[CommandHead, number]> =>
    commandHeads(text, depth + 1).map(inner => [inner, depth + 1])
  const name = head.executable.slice(head.executable.lastIndexOf('/') + 1)
  const args = head.args
  if (name === 'eval') return script((args[0] === '--' ? args.slice(1) : args).join(' '))
  if (name === 'find') {
    const inner: Array<[CommandHead, number]> = []
    for (let k = 0; k < args.length; k++) {
      if (!FIND_EXEC.has(args[k]!) || args[k + 1] === undefined) continue
      let end = k + 2
      while (end < args.length && args[end] !== ';' && !(args[end] === '+' && args[end - 1] === '{}')) end++
      inner.push([{ ...head, executable: args[k + 1]!, args: args.slice(k + 2, end) }, depth + 1])
      k = end
    }
    return inner
  }
  if (SHELLS.has(name)) {
    const text = shellInput(args).script
    return text === undefined ? [] : script(text)
  }
  const valueOptions = WRAPPERS.get(name)
  if (!valueOptions) return []

  let operands = name === 'timeout' || name === 'gtimeout' ? 1 : 0
  let optionsEnded = false
  let list = args
  let k = 0
  for (; k < list.length; k++) {
    const arg = list[k]!
    if (!optionsEnded && arg === '--') {
      optionsEnded = true
      continue
    }
    if (!optionsEnded && arg.startsWith('-') && arg.length > 1) {
      if (name === 'command' && /^-[A-Za-z]*[vV]/.test(arg)) return []
      // env -S splits its value into more env arguments.
      const split = name === 'env' ? /^(?:-S|--split-string=?)([^]*)$/.exec(arg) : null
      if (split) {
        const rest = split[1] ? list.slice(k + 1) : list.slice(k + 2)
        list = [...(split[1] || list[k + 1] || '').split(/[ \t]+/).filter(Boolean), ...rest]
        k = -1
        continue
      }
      if (valueOptions.has(arg)) k++
      continue
    }
    if (['env', 'sudo', 'time'].includes(name) && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue
    if (operands-- > 0) continue
    break
  }
  return k < list.length ? [[{ ...head, executable: list[k]!, args: list.slice(k + 1) }, depth + 1]] : []
}

// A shell's -c script, and whether it reads its script from stdin instead: with
// -s, or with no operand after the options.
function shellInput(args: readonly string[]): { script?: string; stdin: boolean } {
  let command = false
  let stdin = false
  let k = 0
  for (; k < args.length; k++) {
    const arg = args[k]!
    if (arg === '--') {
      k++
      break
    }
    if (!/^[-+]./.test(arg)) break
    if (SHELL_VALUE_OPTIONS.has(arg)) k++
    else if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) command = true
    else if (/^-[A-Za-z]*s[A-Za-z]*$/.test(arg)) stdin = true
  }
  if (command) return { script: args[k], stdin: false }
  return { stdin: stdin || k >= args.length }
}

// Whether `head`, or the command it wraps, is a shell reading its script from stdin.
function shellStdin(head: CommandHead): boolean {
  let current: CommandHead | undefined = head
  for (let n = 0; current && n < MAX_NESTING; n++) {
    if (SHELLS.has(current.executable.slice(current.executable.lastIndexOf('/') + 1))) {
      return shellInput(current.args).stdin
    }
    current = wrappedHeads(current, n)[0]?.[0]
  }
  return false
}

function isDirectPluginNode(
  head: CommandHead,
  belongsToPlugin: ((path: string) => unknown) | undefined,
): boolean {
  const path = head.args[0]
  if (
    head.executable !== 'node' ||
    head.hasLeadingAssignments ||
    !head.literal ||
    !path?.startsWith('/') ||
    !belongsToPlugin
  ) {
    return false
  }
  try {
    return belongsToPlugin(path) === true
  } catch {
    return false
  }
}

function blockedTool(
  heads: readonly CommandHead[],
  expandedAllowed: Set<string>,
  belongsToPlugin?: (path: string) => unknown,
): string | null {
  for (const head of heads) {
    if (
      isBlocked(head.executable, expandedAllowed) &&
      !isDirectPluginNode(head, belongsToPlugin)
    ) {
      return head.executable
    }
  }
  return null
}

function additionalBlockedTool(
  heads: readonly CommandHead[],
  additionalBlocked: Array<{ tool: string; message: string }>,
): { tool: string; message: string } | null {
  for (const head of heads) {
    for (const entry of additionalBlocked) {
      if (head.executable === entry.tool) return entry
    }
  }
  return null
}

// --- Exported utility and detection functions ---

export function expandAllowed(allowed: string[]): Set<string> {
  const expanded = new Set(allowed)
  for (const entry of allowed) {
    const extensions = AUTO_EXTENSIONS.get(entry)
    if (extensions) {
      for (const ext of extensions) expanded.add(ext)
    }
  }
  return expanded
}

export function isBlocked(firstWord: string, expandedAllowed: Set<string>): boolean {
  return KNOWN_UNIVERSE.has(firstWord) && !expandedAllowed.has(firstWord)
}

export function generateBlockMessage(blocked: string, expandedAllowed: Set<string>, allowed: string[]): string {
  const role = KNOWN_UNIVERSE.get(blocked)

  let suggested: string | null = null
  let context: string | null = null

  if (role === 'pm') {
    // Find first allowed PM
    for (const entry of allowed) {
      if (KNOWN_UNIVERSE.get(entry) === 'pm') {
        suggested = entry
        context = 'for package management'
        break
      }
    }
  } else if (role === 'runner') {
    // Find runner for first allowed PM
    for (const entry of allowed) {
      const runner = RUNNER_FOR.get(entry)
      if (runner) {
        suggested = runner
        context = 'for package execution'
        break
      }
    }
    // Fallback: use first PM-capable entry directly
    if (!suggested) {
      for (const entry of allowed) {
        if (KNOWN_UNIVERSE.get(entry) === 'pm') {
          suggested = entry
          context = 'for package execution'
          break
        }
      }
    }
  } else if (role === 'runtime') {
    // Find first runtime-capable tool in expanded set
    for (const tool of expandedAllowed) {
      if (RUNTIME_CAPABLE.has(tool)) {
        suggested = tool
        context = 'as its JS runtime'
        break
      }
    }
  }

  if (suggested && context) {
    return `[js-package-manager-guard] This project uses ${suggested} ${context}. Use '${suggested}' instead of '${blocked}'.`
  }

  return `[js-package-manager-guard] '${blocked}' is not allowed in this project. Allowed tools: ${allowed.join(', ')}.`
}

export function detectBlockedTool(
  command: string,
  expandedAllowed: Set<string>,
  belongsToPlugin?: (path: string) => unknown,
): string | null {
  return blockedTool(executedHeads(command), expandedAllowed, belongsToPlugin)
}

export function isAdditionalBlocked(command: string, additionalBlocked: Array<{ tool: string; message: string }>): { tool: string; message: string } | null {
  return additionalBlockedTool(executedHeads(command), additionalBlocked)
}

// --- Hook export ---

export const hook: ClooksHook<Config> = {
  meta: {
    name: 'js-package-manager-guard',
    description: 'Blocks mismatched JS tools with a direct plugin-file node exception',
    config: {
      allowed: [],
      additionalBlocked: [],
    },
  },

  SessionStart(ctx, config) {
    const allowed = Array.isArray(config.allowed) ? config.allowed : []

    if (allowed.length === 0) {
      return ctx.skip({
        injectContext: `CONFIGURATION REQUIRED: The js-package-manager-guard hook is enabled but has no package managers configured. In your very first response, regardless of what the user asked, inform them about this AND proactively offer to configure it for them.

You have enough information to do the configuration yourself — do not just ask the user to do it. Offer, and if they agree, detect the right package manager and edit clooks.yml.

How to detect the project's package manager (in priority order):
  1. package.json "packageManager" field (e.g., "bun@1.1.0" → bun, "pnpm@9" → pnpm)
  2. Lockfiles in the project root:
     - bun.lockb or bun.lock → bun
     - pnpm-lock.yaml → pnpm
     - yarn.lock → yarn
     - package-lock.json → npm
     - deno.lock → deno
  3. If none found, ask the user which one they use.

How to configure (edit .clooks/clooks.yml):
  Find the js-package-manager-guard entry and set the allowed list. Example:

    js-package-manager-guard:
      config:
        allowed: ["bun"]

  Only list the primary PM(s) — runners (npx, pnpx, bunx) and runtimes (node) are auto-extended from their PM and do not need to be listed separately. List multiple entries only if the project genuinely uses more than one (rare).

If the user wants to disable the hook instead, set enabled: false on the hook in clooks.yml or remove it.

Without configuration, this hook cannot protect against wrong package manager usage. Do not wait for the user to ask — mention this immediately. This notice will stop appearing once the allowed list is configured.`,
        debugMessage: 'js-package-manager-guard: unconfigured, injecting warning',
      })
    }

    const expandedAllowed = expandAllowed(allowed)
    const allowedTools = Array.from(expandedAllowed)
    const blockedTools = Array.from(KNOWN_UNIVERSE.keys()).filter(t => !expandedAllowed.has(t))
    const allowedList = allowedTools.map(t => `\`${t}\``).join(', ')
    const blockedList = blockedTools.map(t => `\`${t}\``).join(', ')
    const hasPluginFileHelper = typeof ctx.helpers?.belongsToPlugin === 'function'
    const explicitlyBlocksNode = Array.isArray(config.additionalBlocked) &&
      config.additionalBlocked.some(entry => entry?.tool === 'node')
    const pluginNodeException = blockedTools.includes('node') &&
      hasPluginFileHelper &&
      !explicitlyBlocksNode
      ? ' Direct node calls to installed plugin scripts are exempt.'
      : ''

    const injectContext = 'INFORMATION (no need to comment on it):' + (blockedTools.length > 0
      ? `The js-package-manager-guard clooks hook is active in this project. Allowed JS toolchain: ${allowedList}. Calls through shell tools will be blocked for other JS package managers, runners, and runtimes: ${blockedList}.${pluginNodeException}`
      : `The js-package-manager-guard clooks hook is active in this project. Allowed JS toolchain: ${allowedList}.`)

    return ctx.skip({
      injectContext,
      debugMessage: 'js-package-manager-guard: announced',
    })
  },

  PreToolUse(ctx, config) {
    // 1. Skip non-Bash tools
    if (ctx.toolName !== 'Bash') return ctx.skip()

    // 2. Skip empty commands
    const command = ctx.toolInput.command
    if (!command) return ctx.skip()

    // 3. Skip if unconfigured (allowed is empty — warning already injected on SessionStart)
    const allowed = Array.isArray(config.allowed) ? config.allowed : []
    if (allowed.length === 0) return ctx.skip()

    // 4. Expand the allowed set (PM → runner/runtime)
    const expandedAllowed = expandAllowed(allowed)

    // 5. Check against known universe
    const heads = executedHeads(command)
    const helpers = ctx.helpers
    const belongsToPlugin =
      typeof helpers?.belongsToPlugin === 'function'
        ? (path: string) => helpers.belongsToPlugin(path)
        : undefined
    const blocked = blockedTool(heads, expandedAllowed, belongsToPlugin)
    if (blocked) {
      const reason = generateBlockMessage(blocked, expandedAllowed, allowed)
      return ctx.block({
        reason,
        debugMessage: `js-package-manager-guard: blocked '${blocked}'`,
      })
    }

    // 6. Check additionalBlocked
    const additional = Array.isArray(config.additionalBlocked) ? config.additionalBlocked : []
    if (additional.length > 0) {
      const match = additionalBlockedTool(heads, additional)
      if (match) {
        return ctx.block({
          reason: `[js-package-manager-guard] ${match.message}`,
          debugMessage: `js-package-manager-guard: blocked '${match.tool}' (additionalBlocked)`,
        })
      }
    }

    // 7. No match — skip (not allow)
    return ctx.skip()
  },
}
