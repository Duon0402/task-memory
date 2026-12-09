#!/usr/bin/env node
// Lists lesson rules one line each (seen · file § title) so a session can scan
// every rule cheaply and open only the ones that look related.
//
//   lesson-titles.mjs                    all rules, highest Seen first per file
//   lesson-titles.mjs --grep "HModal|Barcode"
//   lesson-titles.mjs --show "HModal"     print the full rule(s) whose "file § title" contains the text
//   lesson-titles.mjs --check [--root src]  run every content/file trigger over the code under
//                                         root: how many files it matches, and which regexes are broken;
//                                         also lists [[links]] between memory files that resolve to no file,
//                                         and frontmatter that YAML would refuse to parse
//                                         and titles so alike they may be one rule (SIMILAR?)
//   lesson-titles.mjs --hits [--clear]   what the hook logged per rule (shown/asked/allowed/blocked),
//                                         archived rules marked; --clear empties the log after digesting
//   options: --archive (include the project and global archives), --dir <memory dir>
//
// Rules are read from the project topic files, the section in ~/.claude/CLAUDE.md
// and the hook-only global files in ~/.claude/task-memory/ (format.md §7).
//
// --grep matches title, How to apply, Except and trigger patterns but prints only
// the title: a rule worded differently is still found through the component,
// command or path it names, while the output stays one line per rule.

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { HITS, memoryDir, parseRules, ruleSources } from '../../../hooks/lesson-triggers.mjs'

const CODE_FILE = /\.(tsx?|jsx?|mjs|cjs|vue|cs|py|java|kt|swift|dart|go|rb|php|css|scss)$/i
const SKIP_DIR = new Set(['node_modules', '.git', 'build', 'dist', 'Pods', 'android', 'ios', '.next', 'coverage'])
// An ask/block trigger matching more files than this stops most edits of that kind of file:
// it is almost certainly broader than the mistake it is meant to catch.
const WIDE = 5

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

export function loadRules(dir, { archive = false } = {}) {
  return ruleSources(dir, { archive }).flatMap(([file, source, archived]) =>
    parseRules(read(file), source).map((r) => (archived ? { ...r, archived } : r))
  )
}

export function searchable(rule) {
  const keep = rule.body.split('\n').filter((l) => /^\*\*(How to apply|Except|Trigger):\*\*/.test(l.trim()))
  return [rule.title, ...keep].join('\n')
}

export function titleLines(rules, grep) {
  const re = grep ? new RegExp(grep, 'i') : null
  const picked = rules.filter((r) => !re || re.test(searchable(r)))
  const bySource = new Map()
  for (const r of picked) bySource.set(r.source, [...(bySource.get(r.source) || []), r])
  const out = []
  for (const [source, list] of bySource) {
    for (const r of list.sort((a, b) => b.seen - a.seen)) out.push(`${r.seen}× · ${source} § ${r.title}`)
  }
  return out
}

export function showRules(rules, text) {
  const needle = text.toLowerCase()
  return rules
    .filter((r) => `${r.source} § ${r.title}`.toLowerCase().includes(needle))
    .map((r) => `## ${r.title}  (${r.source})\n${r.body.trim()}`)
}

function codeFiles(root, out = []) {
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {}
  for (const e of entries) {
    if (out.length > 20000) break
    const p = path.join(root, e.name)
    if (e.isDirectory()) {
      if (!SKIP_DIR.has(e.name)) codeFiles(p, out)
    } else if (CODE_FILE.test(e.name)) out.push(p)
  }
  return out
}

// One line per content/file trigger: how many code files under root it matches today.
// An archived rule's triggers run at `remind` whatever they say, so they are never WIDE,
// but a broken regex in one is reported like any other.
export function checkTriggers(rules, files, readFile = (f) => fs.readFileSync(f, 'utf8')) {
  const texts = files.map((f) => [f, readFile(f)])
  const out = []
  for (const r of rules) {
    const where = `${r.source}${r.archived ? ' (archived)' : ''} § ${r.title}`
    for (const t of r.triggers.filter((x) => x.kind === 'content' || x.kind === 'file')) {
      const level = r.archived ? 'remind' : t.level
      const m = t.pattern.match(/^\/(.*)\/([a-z]*)$/)
      let re
      try {
        re = m ? new RegExp(m[1], m[2]) : new RegExp(t.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      } catch (e) {
        out.push(`BROKEN · ${t.kind} ${level} · ${where} · ${t.pattern}`)
        continue
      }
      const n = texts.filter(([, text]) => re.test(text)).length
      const flag = level !== 'remind' && n > WIDE ? 'WIDE   ' : 'ok     '
      out.push(`${flag}· ${n} files · ${t.kind} ${level} · ${where}`)
    }
  }
  return out
}

// Titles that share most of their words are probably one rule recorded twice, or two
// rules that should be generalised into one (SKILL.md step 5). Only a hint: the
// capture still opens both and decides.
const STOP = new Set(['the', 'and', 'for', 'not', 'before', 'with', 'when', 'from', 'into', 'that', 'this', 'khi', 'thì', 'của', 'cho', 'với', 'không'])
const titleWords = (title) =>
  new Set((title.toLowerCase().match(/[\p{L}\p{N}_.@/-]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w)))

export function checkSimilar(rules, threshold = 0.5) {
  const words = rules.map((r) => titleWords(r.title))
  const out = []
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const shared = [...words[i]].filter((w) => words[j].has(w)).length
      const union = words[i].size + words[j].size - shared
      if (shared >= 3 && union && shared / union >= threshold) {
        out.push(`SIMILAR? · ${rules[i].source} § ${rules[i].title} ~ ${rules[j].source} § ${rules[j].title}`)
      }
    }
  }
  return out
}

// The hook's log, one line per rule: how often it reached Claude (shown), stopped
// for the user (asked → allowed, the rest denied or abandoned) or refused (blocked).
export function summariseHits(text) {
  const byRule = new Map()
  for (const line of text.split('\n')) {
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    const key = `${e.source} § ${e.rule}`
    const r = byRule.get(key) || { key, archived: false, shown: 0, asked: 0, allowed: 0, blocked: 0, last: '' }
    if (e.event in r) r[e.event]++
    r.archived ||= !!e.archived
    if (e.date > r.last) r.last = e.date
    byRule.set(key, r)
  }
  return [...byRule.values()]
    .sort((a, b) => b.archived - a.archived || b.last.localeCompare(a.last))
    .map((r) => {
      const counts = ['shown', 'asked', 'allowed', 'blocked'].filter((k) => r[k]).map((k) => `${k} ${r[k]}`)
      return `${r.archived ? 'ARCHIVED · ' : ''}${counts.join(', ')} · last ${r.last} · ${r.key}`
    })
}

// [[slug]] links between memory files resolve by frontmatter `name:` or by file stem.
// An unresolved link may be an intentional placeholder, so it is reported, not treated as broken.
export function checkLinks(files) {
  const known = new Set()
  for (const [file, text] of files) {
    known.add(file.replace(/\.md$/, ''))
    const m = text.match(/^---\n[\s\S]*?^name:\s*(.+?)\s*$/m)
    if (m) known.add(m[1].replace(/^["']|["']$/g, ''))
  }
  const out = []
  for (const [file, text] of files) {
    for (const m of text.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g)) {
      const slug = m[1].trim()
      if (!known.has(slug)) out.push(`LINK?  · ${file} → [[${slug}]]`)
    }
  }
  return out
}

// Memory files without frontmatter: the index and the trend log (format.md §5, §6).
const NO_FRONTMATTER = new Set(['MEMORY.md', 'lesson_stats.md'])

// A plain (unquoted) YAML scalar that cannot be one: `: ` would open a nested
// mapping ("Failed to parse frontmatter … compact mappings"), ` #` starts a
// comment that silently cuts the value, and these first characters are YAML syntax.
function plainScalarProblem(value) {
  if (/:\s|:$/.test(value)) return "unquoted ': ' — wrap the value in double quotes"
  if (/\s#/.test(value)) return "unquoted ' #' starts a comment — wrap the value in double quotes"
  if (/^[&*!|>%@`]/.test(value)) return `value starts with '${value[0]}' — wrap it in double quotes`
  return null
}

// No YAML library is available to a plugin script, so this checks the subset
// memory files use: `key: value` lines, nested by indentation, values plain or
// quoted (or a flow [..]/{..} collection, left alone). It catches what has
// actually broken Claude Code's parser; it is not a full YAML validator.
export function checkFrontmatter(files) {
  const out = []
  for (const [file, text] of files) {
    if (NO_FRONTMATTER.has(file)) continue
    const lines = text.split('\n')
    if (lines[0] !== '---') {
      out.push(`FRONTMATTER? · ${file} · no frontmatter (file must start with ---)`)
      continue
    }
    const end = lines.indexOf('---', 1)
    if (end < 0) {
      out.push(`FRONTMATTER? · ${file} · frontmatter is never closed with ---`)
      continue
    }
    const keys = new Set()
    for (let i = 1; i < end; i++) {
      const line = lines[i]
      if (!line.trim() || line.trim().startsWith('#')) continue
      const m = line.match(/^(\s*)([\w.-]+):(?:\s+(.*))?$/)
      if (!m) {
        out.push(`FRONTMATTER? · ${file}:${i + 1} · not a 'key: value' line`)
        continue
      }
      if (!m[1]) keys.add(m[2])
      const value = (m[3] || '').trim()
      if (!value || /^[[{]/.test(value)) continue
      const q = value[0]
      let problem = null
      if (q === '"' || q === "'") {
        if (value.length < 2 || value[value.length - 1] !== q) problem = 'quoted value is not closed on the same line'
      } else problem = plainScalarProblem(value)
      if (problem) out.push(`FRONTMATTER? · ${file}:${i + 1} · ${problem}`)
    }
    for (const k of ['name', 'description']) if (!keys.has(k)) out.push(`FRONTMATTER? · ${file} · missing '${k}'`)
  }
  return out
}

function memoryFiles(dir) {
  let names = []
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
  } catch {}
  return names.sort().map((f) => [f, read(path.join(dir, f))])
}

function main(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const dir = opt('--dir') || process.env.TASK_MEMORY_DIR || memoryDir({ cwd: process.cwd() })
  if (argv.includes('--hits')) {
    const file = path.join(dir, HITS)
    const lines = summariseHits(read(file))
    process.stdout.write((lines.length ? lines.join('\n') : '(no hits logged)') + '\n')
    if (argv.includes('--clear')) fs.rmSync(file, { force: true })
    return
  }
  if (argv.includes('--check')) {
    // Archived triggers still run (at remind), so they are checked too.
    const all = loadRules(dir, { archive: true })
    const root = path.resolve(opt('--root') || (fs.existsSync('src') ? 'src' : '.'))
    const lines = checkTriggers(all, codeFiles(root))
    const mem = memoryFiles(dir)
    const extra = [...checkLinks(mem), ...checkFrontmatter(mem), ...checkSimilar(all)]
    process.stdout.write((lines.length ? lines.join('\n') : '(no content/file triggers)') + '\n')
    if (extra.length) process.stdout.write(extra.join('\n') + '\n')
    return
  }
  const rules = loadRules(dir, { archive: argv.includes('--archive') })
  const show = opt('--show')
  const lines = show ? showRules(rules, show) : titleLines(rules, opt('--grep'))
  process.stdout.write((lines.length ? lines.join(show ? '\n\n' : '\n') : '(no matching rule)') + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
