#!/usr/bin/env node
// PreToolUse hook: surfaces a recorded lesson at the moment Claude is about to
// repeat the action it warns about. Lessons stay in the user's own memory files;
// this script only reads their `**Trigger:**` lines (format.md §2).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const TRIGGER = /\*\*Trigger:\*\*\s*(edit|bash|content|file)\s+`([^`]+)`\s*·\s*(remind|ask|block)(?:\s*·\s*near\s+(\d+))?/g
// A `file` trigger fires only when the edit lands within this many lines of the
// matched code, so touching an unrelated part of a file with old bad code stays quiet.
const NEAR_DEFAULT = 40
const GLOBAL_START = '<!-- task-memory:global-lessons:start -->'
const GLOBAL_END = '<!-- task-memory:global-lessons:end -->'
const RANK = { remind: 0, ask: 1, block: 2 }
const CHECKPOINT = /\*\*Checkpoint:\*\*\s*([a-z][a-z ,|]*)/i
// Moments where rules that need judgment (no code pattern to match) are listed
// by title, every time: before a commit, before opening/updating an MR or PR,
// and before replying to review.
const CHECKPOINT_EVENTS = {
  commit: /\bgit\s+commit\b/,
  mr: /\b(glab\s+mr\s+(create|update)|gh\s+pr\s+(create|edit))\b/,
  review: /\bglab\s+(api\b[^\n]*\/discussions|mr\s+note)\b|\bgh\s+pr\s+(review|comment)\b/,
}
const CODE_FILE = /\.(tsx?|jsx?|mjs|cjs|vue|cs|py|java|kt|swift|dart|go|rb|php|css|scss)$/i
// Moments when a task reaches a milestone: the PostToolUse hook reminds Claude,
// once per session per kind, to offer capture-lessons (SKILL.md "When to offer it").
const MILESTONES = {
  push: /\bgit\s+push\b/,
  mr: /\b(glab\s+mr\s+create|gh\s+pr\s+create)\b/,
  merge: /\b(glab\s+mr\s+merge|gh\s+pr\s+merge)\b/,
}
// The project archive and the hook-only global files (format.md §4, §7).
export const ARCHIVE = 'lesson_archive.md'
export const HITS = 'lesson_hits.jsonl'
const GLOBAL_LESSONS = 'lessons.md'
const GLOBAL_ARCHIVE = 'lessons_archive.md'
// Past this size the hits log keeps only its newest half; capture-lessons clears it after digesting.
const HITS_MAX_BYTES = 128 * 1024

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// Claude Code's `autoMemoryDirectory` setting moves a project's memory out of
// ~/.claude/projects/. It is honoured from .claude/settings.local.json (nearest one
// at or above cwd) and from user settings, never from the committed
// .claude/settings.json — the same sources Claude Code itself reads it from.
export function configuredMemoryDir(cwd, home = os.homedir()) {
  const sources = []
  for (let dir = cwd; dir; dir = path.dirname(dir)) {
    sources.push(path.join(dir, '.claude', 'settings.local.json'))
    if (dir === path.dirname(dir)) break
  }
  sources.push(path.join(home, '.claude', 'settings.json'))
  for (const file of sources) {
    const value = readJson(file)?.autoMemoryDirectory
    if (typeof value !== 'string' || !value.trim()) continue
    if (value.startsWith('~/')) return path.join(home, value.slice(2))
    if (path.isAbsolute(value)) return value
  }
  return null
}

const encode = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-')

export function memoryDir(input, { home = os.homedir() } = {}) {
  if (process.env.TASK_MEMORY_DIR) return process.env.TASK_MEMORY_DIR
  const cwd = input.cwd || process.cwd()
  const configured = configuredMemoryDir(cwd, home)
  if (configured) return configured
  if (input.transcript_path) {
    // A subagent's transcript lives in <project>/<session>/subagents/.
    let dir = path.dirname(input.transcript_path)
    if (path.basename(dir) === 'subagents') dir = path.dirname(path.dirname(dir))
    return path.join(dir, 'memory')
  }
  // No transcript (a script run by hand): the memory belongs to the directory the
  // session started in, which may be above cwd — e.g. `--check` run from src/.
  // Take the nearest ancestor that has a memory dir; none → the one cwd would get.
  const projects = path.join(home, '.claude', 'projects')
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const candidate = path.join(projects, encode(dir), 'memory')
    if (fs.existsSync(candidate)) return candidate
    if (dir === path.dirname(dir)) break
  }
  return path.join(projects, encode(cwd), 'memory')
}

export function globalFile() {
  return process.env.TASK_MEMORY_GLOBAL || path.join(os.homedir(), '.claude', 'CLAUDE.md')
}

// Global rules that need not be in context every session — every moment they
// matter is caught by a trigger or checkpoint — live here, read only by the hook
// and by capture-lessons, next to the global archive.
export function globalDir() {
  return process.env.TASK_MEMORY_GLOBAL_DIR || path.join(os.homedir(), '.claude', 'task-memory')
}

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

// A rule is a `## ` block in a topic file, or one `- ` line in the global
// section. Triggers attach to the rule they appear in.
export function parseRules(text, source) {
  const units = []
  const push = (title, body) => {
    const triggers = [...body.matchAll(TRIGGER)].map(([, kind, pattern, level, near]) => ({ kind, pattern, level, near: near ? Number(near) : NEAR_DEFAULT }))
    const seen = Number((body.match(/seen (\d+)×/i) || [])[1] || 0)
    const slipped = /slipped \d+×/i.test(body)
    const checkpoints = ((body.match(CHECKPOINT) || [])[1] || '').split(/[\s,|]+/).filter((c) => c in CHECKPOINT_EVENTS)
    units.push({ id: `${source}#${title}`, source, title, body, seen, slipped, triggers, checkpoints })
  }
  if (source === 'global') {
    const start = text.indexOf(GLOBAL_START)
    const end = text.indexOf(GLOBAL_END)
    if (start < 0 || end < start) return units
    for (const line of text.slice(start, end).split('\n')) {
      // The title is the whole rule: everything before its metadata (` — seen N×`,
      // a trigger or a checkpoint). A rule may itself contain ` — `.
      if (line.startsWith('- ')) push(globalTitle(line.slice(2)), line)
    }
    return units
  }
  for (const block of text.split(/^## /m).slice(1)) {
    const [title, ...rest] = block.split('\n')
    push(title.trim(), rest.join('\n'))
  }
  return units
}

export function globalTitle(text) {
  return text
    .replace(/\s+—\s+seen \d+×[\s\S]*$/i, '')
    .replace(/\s*·?\s*\*\*(Trigger|Checkpoint):\*\*[\s\S]*$/, '')
    .trim()
}

// An archived rule left the index but keeps its triggers, capped at `remind`: a
// trigger nobody has reviewed for a while may have gone stale, and a stale reminder
// costs a few lines where a stale ask or block would stop the user's work.
export function parseUnits(text, source, { archived = false } = {}) {
  return parseRules(text, source)
    .filter((u) => u.triggers.length || u.checkpoints.length)
    .map((u) => (archived ? { ...u, archived, triggers: u.triggers.map((t) => ({ ...t, level: 'remind' })) } : u))
}

// Every file rules are read from: [path, source, archived]. Sources: a project
// topic file by name, `global` for the section in ~/.claude/CLAUDE.md, and
// `global:<file>` for the hook-only global files.
export function ruleSources(dir, { archive = true } = {}) {
  let files = []
  try {
    files = fs.readdirSync(dir).filter((f) => f.startsWith('lesson_') && f.endsWith('.md') && f !== 'lesson_stats.md')
  } catch {}
  const out = files.sort().map((f) => [path.join(dir, f), f, f === ARCHIVE])
  out.push([globalFile(), 'global', false])
  out.push([path.join(globalDir(), GLOBAL_LESSONS), `global:${GLOBAL_LESSONS}`, false])
  out.push([path.join(globalDir(), GLOBAL_ARCHIVE), `global:${GLOBAL_ARCHIVE}`, true])
  return archive ? out : out.filter(([, , archived]) => !archived)
}

export function loadUnits(dir) {
  return ruleSources(dir).flatMap(([file, source, archived]) => parseUnits(read(file), source, { archived }))
}

function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*'
      i++
      if (glob[i + 1] === '/') i++
    } else if (c === '*') re += '[^/]*'
    else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`(^|/)${re}$`)
}

function toRegExp(pattern) {
  const m = pattern.match(/^\/(.*)\/([a-z]*)$/)
  try {
    return m ? new RegExp(m[1], m[2]) : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  } catch {
    return null
  }
}

// Code is often written through Bash (heredoc, python/node script, sed -i) as
// well as Edit/Write. A command that writes files is matched against content and
// edit triggers too; a read-only one (grep, cat, sed -n) is not, so searching for
// a pattern does not raise the lesson about writing it.
const WRITES = [
  /(^|[^0-9&>=-])>>?\s*(?!&|\/dev\/null)[^\s|&;]/,
  /\bsed\s+(-[a-zA-Z]*i|--in-place)/,
  /\bperl\s+-[a-zA-Z]*i/,
  /\btee\b/,
  /\bopen\([^)]*['"][wa]\+?['"]/,
  /\.write\(|\bwrite_text\(|\bwriteFileSync?\(/,
  /\bgit\s+apply\b|\bpatch\s+-/,
]

// Heredoc bodies are data (file content, a script), not the command being run:
// bash triggers and checkpoints look at the command without them. A body that
// becomes an argument — `-m "$(cat <<EOF …)"`, or `git commit -F - <<EOF` — is
// part of the command (a commit message, an MR description) and is kept.
const HEREDOC_ARGUMENT = /\$\(\s*cat\s+<<|\bgit\s+commit\b/

export function withoutHeredocs(command) {
  const lines = command.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i])
    if (HEREDOC_ARGUMENT.test(lines[i])) continue
    const tags = [...lines[i].matchAll(/<<-?\s*(['"]?)([\w-]+)\1/g)].map((m) => m[2])
    for (const tag of tags) {
      while (i + 1 < lines.length && lines[i + 1].trim() !== tag) i++
      i++
    }
  }
  return out.join('\n')
}

// What bash triggers and checkpoints look at. Quoted text is data for the
// program it is handed to — `echo "git push"`, `grep "glab mr create" f`,
// `printf '{"command":"git commit"}' | node hook.mjs` run none of those — so it is
// blanked, except in commands run by git/glab/gh, where quoted text is a commit
// message or MR body that rules (attribution, MR template) must see. A heredoc
// still present here is an argument (see withoutHeredocs) and is kept verbatim.
const KEEP_QUOTED = new Set(['git', 'glab', 'gh'])
const PREFIX_WORDS = new Set(['sudo', 'env', 'time', 'command', 'exec', 'nohup'])

function headOf(words) {
  for (const w of words) {
    if (/^[A-Za-z_]\w*=/.test(w) || PREFIX_WORDS.has(w) || w.startsWith('-')) continue
    return path.basename(w)
  }
  return ''
}

export function commandView(command) {
  let out = ''
  let raw = ''
  let blank = ''
  let words = []
  let word = ''
  let quote = null
  let tags = []
  const endWord = () => {
    if (word) words.push(word)
    word = ''
  }
  const add = (text, toBlank = text) => {
    raw += text
    blank += toBlank
  }
  const flush = (sep) => {
    endWord()
    out += (KEEP_QUOTED.has(headOf(words)) ? raw : blank) + sep
    raw = blank = ''
    words = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote === "'") {
      add(c, c === "'" ? c : '')
      if (c === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (c === '\\') {
        add(c + (command[i + 1] ?? ''), '')
        i++
        continue
      }
      add(c, c === '"' ? c : '')
      if (c === '"') quote = null
      continue
    }
    if (c === '\\') {
      add(c + (command[i + 1] ?? ''))
      word += command[i + 1] ?? ''
      i++
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      word += c
      add(c)
      continue
    }
    const heredoc = command.slice(i).match(/^<<-?\s*(['"]?)([\w-]+)\1/)
    if (heredoc) {
      tags.push(heredoc[2])
      endWord()
      add(heredoc[0])
      i += heredoc[0].length - 1
      continue
    }
    if (c === '\n' && tags.length) {
      // Body of a heredoc kept as an argument: copied as is, apostrophes included.
      const lines = command.slice(i + 1).split('\n')
      let n = 0
      for (const tag of tags) {
        const end = lines.findIndex((l, k) => k >= n && l.trim() === tag)
        if (end < 0) break
        n = end + 1
      }
      tags = []
      if (n) {
        const body = lines.slice(0, n).join('\n')
        add('\n' + body)
        i += body.length + 1
        flush('')
        continue
      }
    }
    const redirect = (c === '&' && (command[i - 1] === '>' || command[i - 1] === '<' || command[i + 1] === '>')) || (c === '|' && command[i - 1] === '>')
    if (!redirect && (c === '\n' || c === ';' || c === '|' || c === '&')) {
      const two = command[i + 1] === c && c !== '\n' && c !== ';'
      flush(two ? c + c : c)
      if (two) i++
      continue
    }
    if (/\s/.test(c)) endWord()
    else word += c
    add(c)
  }
  flush('')
  return out
}

export function bashWrites(command) {
  return WRITES.some((re) => re.test(command))
}

function relative(file, cwd) {
  return file && cwd && file.startsWith(cwd + '/') ? file.slice(cwd.length + 1) : file
}

const PATH_TOKEN = /(?:^|[\s'"`(=>])((?:\.{0,2}\/|~\/)?[\w.@-]+(?:\/[\w.@-]+)+|[\w.@-]+\.[a-z]{1,5})(?=$|[\s'"`);|&<])/gi

function readSmall(file) {
  try {
    return fs.statSync(file).size < 512 * 1024 ? fs.readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

// cp/mv/rsync/install put an existing file's content at a new path: the
// destination is matched against edit triggers, the source content against
// content triggers.
function copies(command, cwd) {
  const files = []
  const content = []
  for (const part of command.split(/&&|\|\||;|\n/)) {
    const m = part.trim().match(/^(?:sudo\s+)?(cp|mv|rsync|install)\s+(.*)$/)
    if (!m) continue
    const args = m[2].split(/\s+/).filter((a) => a && !a.startsWith('-')).map((a) => a.replace(/^['"]|['"]$/g, ''))
    if (args.length < 2) continue
    const dest = args.pop()
    for (const src of args) {
      files.push(relative(dest.endsWith('/') ? dest + path.basename(src) : dest, cwd))
      content.push(readSmall(path.resolve(cwd || '.', src)))
    }
  }
  return { files, content: content.join('\n') }
}

// The file as it will be after an Edit/MultiEdit/Write: `file` triggers look at
// all of it, so a mistake already sitting in old code is caught when the file is
// touched for something else.
const lineAt = (text, index) => text.slice(0, index).split('\n').length

// Returns the file as it will be plus the line ranges the edit writes; ranges
// are null when the whole file is new (Write) or unknown.
function fileAfter(input) {
  const t = input.tool_input || {}
  if (input.tool_name === 'Write') return { text: t.content || '', ranges: null }
  let text = readSmall(path.resolve(input.cwd || '.', t.file_path || ''))
  const edits = input.tool_name === 'MultiEdit' ? t.edits || [] : [t]
  for (const e of edits) {
    if (!e.old_string) continue
    text = e.replace_all ? text.split(e.old_string).join(e.new_string ?? '') : text.replace(e.old_string, () => e.new_string ?? '')
  }
  const ranges = []
  for (const e of edits) {
    const n = e.new_string ?? ''
    if (!n) continue
    for (let i = text.indexOf(n); i >= 0; i = e.replace_all ? text.indexOf(n, i + 1) : -1) {
      ranges.push([lineAt(text, i), lineAt(text, i + n.length)])
    }
  }
  return { text, ranges: ranges.length ? ranges : null }
}

function subject(input) {
  const t = input.tool_input || {}
  const cwd = input.cwd || ''
  const command = t.command || ''
  if (input.tool_name === 'Bash') {
    const copied = copies(command, cwd)
    const writes = bashWrites(command)
    const paths = writes ? [...command.matchAll(PATH_TOKEN)].map((m) => relative(m[1], cwd)) : []
    // The command text counts as written code only when it writes a code file,
    // so `echo "<HModal>" > notes.txt` does not raise the HModal lesson.
    const codePaths = paths.filter((f) => CODE_FILE.test(f))
    const content = [codePaths.length ? command : '', copied.content].filter(Boolean).join('\n')
    const existing = codePaths.map((f) => readSmall(path.resolve(cwd || '.', f.replace(/^~\//, os.homedir() + '/'))))
    return {
      tool: 'Bash',
      files: [...copied.files, ...paths],
      command: commandView(withoutHeredocs(command)),
      content,
      fileContent: [content, ...existing].filter(Boolean).join('\n'),
      ranges: null,
    }
  }
  const file = relative(t.file_path || '', cwd)
  const content = [t.new_string, t.content, ...(t.edits || []).map((e) => e.new_string)].filter(Boolean).join('\n')
  const after = file ? fileAfter(input) : { text: '', ranges: null }
  return { tool: input.tool_name, files: file ? [file] : [], command, content, fileContent: after.text, ranges: after.ranges }
}

export function matches(trigger, s) {
  if (trigger.kind === 'bash') {
    const re = toRegExp(trigger.pattern)
    return s.tool === 'Bash' && !!re && re.test(s.command)
  }
  if (trigger.kind === 'edit') return s.files.some((f) => globToRegExp(trigger.pattern).test(f))
  const text = trigger.kind === 'file' ? s.fileContent : s.content
  if (!text) return false
  const re = toRegExp(trigger.pattern)
  if (!re) return false
  if (trigger.kind !== 'file' || !s.ranges) return re.test(text)
  return fileMatchLine(re, text, s.ranges, trigger.near) !== null
}

// First line of a match that lies within `near` lines of an edited range.
export function fileMatchLine(re, text, ranges, near = NEAR_DEFAULT) {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  for (const m of text.matchAll(g)) {
    const line = lineAt(text, m.index)
    if (ranges.some(([a, b]) => line >= a - near && line <= b + near)) return line
    if (!m[0].length) break
  }
  return null
}

// The reminder carries only what is needed to act — title, How to apply and any
// Except — plus where the rule lives. Why and history stay in the file and are
// read only when a case needs judgment, so a reminder costs a few lines.
export function summary(unit) {
  const lines = unit.body.replace(TRIGGER, '').split('\n').map((l) => l.trim())
  const pick = (label) => lines.find((l) => l.startsWith(`**${label}:**`))
  const how = pick('How to apply')
  const except = pick('Except')
  // A global rule is one line whose title already says everything; repeating the
  // line (with its seen/last metadata) would only cost tokens.
  const action = how
    ? how.replace(/^\*\*How to apply:\*\*\s*/, '')
    : unit.source === 'global'
      ? ''
      : lines.find((l) => l && !/^seen \d/i.test(l) && !l.startsWith('**')) || ''
  const where = sourceLabel(unit.source) + (unit.archived ? ' (archived)' : '')
  return [`• ${unit.title}`, action && `  ${action}`, except && `  ${except}`, `  ↳ ${where}`].filter(Boolean).join('\n')
}

export function sourceLabel(source) {
  if (source === 'global') return '~/.claude/CLAUDE.md (global lessons)'
  if (source.startsWith('global:')) return `~/.claude/task-memory/${source.slice('global:'.length)}`
  return source
}

// Every time a rule reaches Claude or the user, one JSON line goes to the hits log
// in the project memory dir. capture-lessons reads it (`lesson-titles.mjs --hits`)
// to restore archived rules that still fire, to soften asks the user always
// allows, and to keep rules that keep stopping a mistake out of the archive.
export function hitsLog(dir, today = new Date().toISOString().slice(0, 10)) {
  const file = path.join(dir, HITS)
  return (unit, event) => {
    const line = JSON.stringify({ date: today, rule: unit.title, source: unit.source, archived: !!unit.archived, event }) + '\n'
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(file, line)
      if (fs.statSync(file).size > HITS_MAX_BYTES) {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
        fs.writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n')
      }
    } catch {}
  }
}

// Reminders are shown once per session per rule: after that the rule is
// already in context, and repeating it on every edit would only cost tokens.
// A rule that has slipped (the mistake recurred although it was recorded) is
// shown once per file instead: being in context once was not enough for it.
function storeFile(sessionId) {
  return path.join(os.tmpdir(), `task-memory-${(sessionId || 'nosession').replace(/[^\w-]/g, '')}.json`)
}

function seenStore(sessionId) {
  const file = storeFile(sessionId)
  let seen = []
  try {
    seen = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {}
  return {
    has: (id) => seen.includes(id),
    add: (id) => {
      seen.push(id)
      try {
        fs.writeFileSync(file, JSON.stringify(seen))
      } catch {}
    },
  }
}

// Global rules are one long line each; a checkpoint list only needs enough to recognise them.
const short = (title) => (title.length > 90 ? title.slice(0, 87).trimEnd() + '…' : title)

export function checkpointEvents(s) {
  return s.tool === 'Bash' ? Object.keys(CHECKPOINT_EVENTS).filter((e) => CHECKPOINT_EVENTS[e].test(s.command)) : []
}

function hitsFor(s, units) {
  const hits = []
  for (const u of units) {
    const hit = u.triggers.filter((t) => matches(t, s)).sort((a, b) => RANK[b.level] - RANK[a.level])[0]
    if (hit) hits.push({ unit: u, level: hit.level })
  }
  return hits
}

const askKey = (h, s) => `ask:${h.unit.id}@${s.files[0] || ''}`

// PostToolUse: the action ran, so the user allowed it — only now is an ask
// marked as answered for this file. A denied action that is retried is asked again.
// Only an ask actually put to the user is logged as allowed: once the file is
// marked, later actions on it were never asked.
export function markAllowed(input, units, store, log) {
  const s = subject(input)
  for (const h of hitsFor(s, units)) {
    if (h.level !== 'ask' || store?.has(askKey(h, s))) continue
    store?.add(askKey(h, s))
    log?.(h.unit, 'allowed')
  }
}

export function milestoneEvents(s) {
  return s.tool === 'Bash' ? Object.keys(MILESTONES).filter((m) => MILESTONES[m].test(s.command)) : []
}

// PostToolUse after a push, an MR/PR or a merge: the offer to capture lessons is
// a line in SKILL.md, easily forgotten mid-task, so the hook raises it — once per
// session per kind of milestone. Whether to ask is still Claude's call.
export function milestone(input, store) {
  const fresh = milestoneEvents(subject(input)).filter((m) => !store?.has(`milestone:${m}`))
  if (!fresh.length) return null
  for (const m of fresh) store?.add(`milestone:${m}`)
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext:
        `Task milestone (${fresh.join('/')}) — task-memory: if this task had corrections from the user or a reviewer ` +
        'since its last capture (`last_capture` in the task file), offer capture-lessons with one short question. ' +
        'If nothing was corrected, say nothing about it.',
    },
  }
}

export function decide(input, units, store, log) {
  const s = subject(input)
  const hits = hitsFor(s, units)
  // remind: once per session (once per file for a slipped rule). ask: until the
  // user has allowed one such action on the file this session. block: every time.
  const key = (h) => (h.level === 'ask' ? askKey(h, s) : h.unit.slipped && s.files.length ? `${h.unit.id}@${s.files[0]}` : h.unit.id)
  const shown = hits.filter((h) => h.level === 'block' || !store?.has(key(h)))
  // Checkpoint rules are listed by title every time their moment comes: a list
  // of titles is cheap, and these rules have no pattern that could raise them earlier.
  const events = checkpointEvents(s)
  const listed = units.filter((u) => u.checkpoints.some((c) => events.includes(c)) && !shown.some((h) => h.unit === u))
  if (!shown.length && !listed.length) return null
  const level = shown.reduce((a, h) => (RANK[h.level] > RANK[a] ? h.level : a), 'remind')
  const parts = shown.map((h) => summary(h.unit))
  if (listed.length) {
    parts.push(
      `Checkpoint before ${events.join('/')} — confirm each of these was respected (open the file only if unsure):\n` +
        listed.map((u) => `• ${short(u.title)} (${u.source}${u.archived ? ', archived' : ''})`).join('\n')
    )
  }
  const text = parts.join('\n\n')
  for (const h of shown) if (h.level === 'remind') store?.add(key(h))
  for (const h of shown) log?.(h.unit, { remind: 'shown', ask: 'asked', block: 'blocked' }[h.level])
  const header = 'Recorded lesson (task-memory) for what you are about to do (open the rule at ↳ only if you need its Why):'
  if (level === 'remind') {
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `${header}\n\n${text}` } }
  }
  // The reason of an `ask` is shown to the user only; additionalContext is what
  // Claude sees, so the rule (and any reminders marked shown above) reach it too.
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: level === 'block' ? 'deny' : 'ask',
      permissionDecisionReason: `${header}\n\n${text}`,
      ...(level === 'ask' && { additionalContext: `${header}\n\n${text}` }),
    },
  }
}

async function main() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  let input
  try {
    input = JSON.parse(raw)
  } catch {
    return
  }
  // SessionStart after compaction: reminders given before were summarised away,
  // so forget them and let each rule be raised again.
  if (process.argv.includes('--session-start')) {
    try {
      fs.unlinkSync(storeFile(input.session_id))
    } catch {}
    return
  }
  const dir = memoryDir(input)
  const store = seenStore(input.session_id)
  if (process.argv.includes('--post')) {
    markAllowed(input, loadUnits(dir), store, hitsLog(dir))
    const out = milestone(input, store)
    if (out) process.stdout.write(JSON.stringify(out))
    return
  }
  const out = decide(input, loadUnits(dir), store, hitsLog(dir))
  if (out) process.stdout.write(JSON.stringify(out))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
