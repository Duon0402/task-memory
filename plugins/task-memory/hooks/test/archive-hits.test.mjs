import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseUnits, decide, markAllowed, milestone, loadUnits, hitsLog, HITS } from '../lesson-triggers.mjs'
import { checkSimilar, checkTriggers, loadRules, summariseHits } from '../../skills/capture-lessons/scripts/lesson-titles.mjs'

const store = () => {
  const s = new Set()
  return { has: (i) => s.has(i), add: (i) => s.add(i) }
}
const cwd = '/proj'
const bash = (command) => ({ cwd, tool_name: 'Bash', tool_input: { command } })

// Temporary project memory dir plus global dir, so nothing reads the real ~/.claude.
function sandbox(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-test-'))
  const mem = path.join(root, 'memory')
  const glob = path.join(root, 'global')
  fs.mkdirSync(mem)
  fs.mkdirSync(glob)
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(name.startsWith('global/') ? path.join(glob, name.slice(7)) : path.join(mem, name), text)
  }
  const prev = { g: process.env.TASK_MEMORY_GLOBAL, d: process.env.TASK_MEMORY_GLOBAL_DIR }
  process.env.TASK_MEMORY_GLOBAL = path.join(glob, 'CLAUDE.md')
  process.env.TASK_MEMORY_GLOBAL_DIR = glob
  const restore = () => {
    for (const [k, v] of [['TASK_MEMORY_GLOBAL', prev.g], ['TASK_MEMORY_GLOBAL_DIR', prev.d]]) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
  return { mem, restore }
}

test('archived rules keep their triggers, capped at remind, and say they are archived', () => {
  const units = parseUnits('## Never run prettier on whole files\n**Trigger:** bash `/\\bprettier\\b/` · block\n', 'lesson_archive.md', { archived: true })
  const out = decide(bash('npx prettier --write src'), units, store())
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined)
  assert.match(out.hookSpecificOutput.additionalContext, /↳ lesson_archive\.md \(archived\)/)
})

test('loadUnits reads the project archive and the hook-only global files, not lesson_stats', () => {
  const { mem, restore } = sandbox({
    'lesson_ui.md': '## Active\n**Trigger:** bash `active-cmd` · ask\n',
    'lesson_archive.md': '# ui\n## Old one\n**Trigger:** bash `old-cmd` · block\n',
    'lesson_stats.md': '## Not a rule\n**Trigger:** bash `stats-cmd` · block\n',
    'global/CLAUDE.md': '<!-- task-memory:global-lessons:start -->\n- In context — seen 1× · **Trigger:** bash `ctx-cmd` · remind\n<!-- task-memory:global-lessons:end -->\n',
    'global/lessons.md': '## Hook only global\n**Trigger:** bash `hook-cmd` · ask\n',
    'global/lessons_archive.md': '## Archived global\n**Checkpoint:** commit\n',
  })
  try {
    const units = loadUnits(mem)
    const by = Object.fromEntries(units.map((u) => [u.title, u]))
    assert.deepEqual(Object.keys(by).sort(), ['Active', 'Archived global', 'Hook only global', 'In context', 'Old one'])
    assert.equal(by['Old one'].archived, true)
    assert.equal(by['Old one'].triggers[0].level, 'remind')
    assert.equal(by['Hook only global'].triggers[0].level, 'ask')
    const ask = decide(bash('hook-cmd'), units, store())
    assert.match(ask.hookSpecificOutput.permissionDecisionReason, /↳ ~\/\.claude\/task-memory\/lessons\.md/)
    const commit = decide(bash('git commit -m x'), units, store())
    assert.match(commit.hookSpecificOutput.additionalContext, /Archived global \(global:lessons_archive\.md, archived\)/)
  } finally {
    restore()
  }
})

test('every rule that reaches Claude or the user is logged; an ask is logged allowed only once actually asked', () => {
  const units = parseUnits('## Remind me\n**Trigger:** bash `rem-cmd` · remind\n\n## Ask me\n**Trigger:** bash `ask-cmd` · ask\n\n## Block me\n**Trigger:** bash `blk-cmd` · block\n', 'lesson_x.md')
  const log = []
  const rec = (u, event) => log.push(`${u.title}:${event}`)
  const st = store()
  decide(bash('rem-cmd'), units, st, rec)
  decide(bash('rem-cmd'), units, st, rec) // once per session: not shown, not logged
  decide(bash('ask-cmd'), units, st, rec)
  markAllowed(bash('ask-cmd'), units, st, rec)
  decide(bash('ask-cmd'), units, st, rec) // already allowed on this file: not asked
  markAllowed(bash('ask-cmd'), units, st, rec) // so not logged as allowed again
  decide(bash('blk-cmd'), units, st, rec)
  decide(bash('blk-cmd'), units, st, rec)
  assert.deepEqual(log, ['Remind me:shown', 'Ask me:asked', 'Ask me:allowed', 'Block me:blocked', 'Block me:blocked'])
})

test('hitsLog appends JSON lines to the memory dir and summariseHits groups them, archived first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-hits-'))
  try {
    const old = { title: 'Old rule', source: 'lesson_archive.md', archived: true }
    const live = { title: 'Live rule', source: 'lesson_ui.md' }
    hitsLog(dir, '2026-12-01')(live, 'asked')
    hitsLog(dir, '2026-12-02')(live, 'allowed')
    hitsLog(dir, '2026-12-03')(live, 'asked')
    hitsLog(dir, '2026-11-20')(old, 'shown')
    const text = fs.readFileSync(path.join(dir, HITS), 'utf8')
    assert.equal(text.trim().split('\n').length, 4)
    assert.deepEqual(summariseHits(text + 'not json\n'), [
      'ARCHIVED · shown 1 · last 2026-11-20 · lesson_archive.md § Old rule',
      'asked 2, allowed 1 · last 2026-12-03 · lesson_ui.md § Live rule',
    ])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a milestone reminds to offer capture-lessons once per session per kind', () => {
  const st = store()
  const first = milestone(bash('git push -u origin feat/x'), st)
  assert.equal(first.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.match(first.hookSpecificOutput.additionalContext, /\(push\).*capture-lessons/)
  assert.equal(milestone(bash('git push'), st), null)
  assert.match(milestone(bash('glab mr create --title x'), st).hookSpecificOutput.additionalContext, /\(mr\)/)
  assert.equal(milestone(bash('echo "git push"'), store()), null)
  assert.equal(milestone({ cwd, tool_name: 'Edit', tool_input: { file_path: '/proj/a.ts', new_string: 'git push' } }, store()), null)
})

test('check runs archived triggers as remind (never WIDE) and loadRules marks archived rules', () => {
  const { mem, restore } = sandbox({ 'lesson_archive.md': '## Old wide\n**Trigger:** file `/onClose/` · ask\n' })
  try {
    assert.deepEqual(loadRules(mem).map((r) => r.title), [])
    const rules = loadRules(mem, { archive: true })
    assert.equal(rules[0].archived, true)
    const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.tsx`, 'onClose={x}']))
    const [line] = checkTriggers(rules, Object.keys(files), (f) => files[f])
    assert.match(line, /^ok {5}· 8 files · file remind · lesson_archive\.md \(archived\) § Old wide/)
  } finally {
    restore()
  }
})

test('check flags titles that share most of their words', () => {
  const rules = [
    { source: 'lesson_a.md', title: 'Never run prettier over whole files' },
    { source: 'lesson_archive.md', title: 'Never run prettier on whole source files' },
    { source: 'lesson_b.md', title: 'Resize images before upload' },
    { source: 'global', title: 'Chỉ tạo spec plan khi người dùng yêu cầu' },
    { source: 'global:lessons.md', title: 'Tạo spec plan khi người dùng yêu cầu rõ' },
  ]
  assert.deepEqual(checkSimilar(rules), [
    'SIMILAR? · lesson_a.md § Never run prettier over whole files ~ lesson_archive.md § Never run prettier on whole source files',
    'SIMILAR? · global § Chỉ tạo spec plan khi người dùng yêu cầu ~ global:lessons.md § Tạo spec plan khi người dùng yêu cầu rõ',
  ])
})
