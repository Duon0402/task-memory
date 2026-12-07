import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseUnits, decide, bashWrites, markAllowed } from '../lesson-triggers.mjs'

const topic = `---
name: lesson-code
---

## Ask before editing shared base components
Seen 2× — A-1, A-2

Base components are used app-wide.
**Trigger:** edit \`src/BaseComponent/**\` · remind

## Never run a formatter over whole files
Seen 3× — A-1

**Trigger:** bash \`/\\bprettier\\b|eslint\\s+.*--fix/\` · block

## Resize images before upload
**Trigger:** content \`/uploadFile|InsertPicture/\` · remind

## A rule without trigger
Nothing here.
`
const globalText = `intro
<!-- task-memory:global-lessons:start -->
- Never commit test-only config files — seen 2× · **Trigger:** bash \`/git (add|commit).*(\\.yarnrc\\.yml|ConfigBuild\\.ts)/\` · ask
- Plain rule — seen 1×
<!-- task-memory:global-lessons:end -->
- Outside the section **Trigger:** bash \`rm\` · block
`
const units = [...parseUnits(topic, 'lesson_code.md'), ...parseUnits(globalText, 'global')]
const store = () => { const s = new Set(); return { has: (i) => s.has(i), add: (i) => s.add(i) } }
const cwd = '/proj'

test('parses only rules that carry triggers, and only inside the global markers', () => {
  assert.deepEqual(units.map((u) => u.title), [
    'Ask before editing shared base components',
    'Never run a formatter over whole files',
    'Resize images before upload',
    'Never commit test-only config files',
  ])
})

test('edit glob reminds, once per session', () => {
  const st = store()
  const input = { cwd, tool_name: 'Edit', tool_input: { file_path: '/proj/src/BaseComponent/WaitingPage.tsx', new_string: 'x' } }
  const out = decide(input, units, st)
  assert.match(out.hookSpecificOutput.additionalContext, /Ask before editing shared base components/)
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined)
  assert.equal(decide(input, units, st), null)
})

test('edit glob does not fire for other paths', () => {
  const input = { cwd, tool_name: 'Edit', tool_input: { file_path: '/proj/src/Screens/X.tsx', new_string: 'x' } }
  assert.equal(decide(input, units, store()), null)
})

test('bash regex blocks every time', () => {
  const st = store()
  for (const command of ['npx prettier --write src/a.tsx', 'yarn eslint src --fix']) {
    const out = decide({ cwd, tool_name: 'Bash', tool_input: { command } }, units, st)
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /formatter/)
  }
  assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command: 'npx tsc --noEmit' } }, units, st), null)
})

test('content regex matches Write and MultiEdit too', () => {
  const w = decide({ cwd, tool_name: 'Write', tool_input: { file_path: '/proj/a.ts', content: 'await uploadFile(uri)' } }, units, store())
  assert.match(w.hookSpecificOutput.additionalContext, /Resize images/)
  const m = decide({ cwd, tool_name: 'MultiEdit', tool_input: { file_path: '/proj/a.ts', edits: [{ new_string: 'InsertPicture(' }] } }, units, store())
  assert.match(m.hookSpecificOutput.additionalContext, /Resize images/)
})

test('global section triggers ask', () => {
  const out = decide({ cwd, tool_name: 'Bash', tool_input: { command: 'git add src/ConfigBuild.ts' } }, units, store())
  assert.equal(out.hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }, units, store()), null)
})

test('strongest level wins when several rules match', () => {
  const out = decide({ cwd, tool_name: 'Bash', tool_input: { command: 'prettier --write . && git commit -am x .yarnrc.yml' } }, units, store())
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /test-only config/)
})

test('bad regex in a lesson is ignored rather than crashing', () => {
  const bad = parseUnits('## Broken\n**Trigger:** bash `/(/` · block\n', 'lesson_x.md')
  assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command: '(' } }, bad, store()), null)
})

test('reminder is compact: title, How to apply, Except and where the rule lives — no Why', () => {
  const rule = parseUnits(`## HModal onClose fires 250ms late
Seen 3× — A-1

Long description of the trap.
**Why:** a long story that should stay in the file.
**How to apply:** pass a no-op onClose to HModal.
**Except:** modals whose visible prop is not state-driven.
**Trigger:** content \`/<HModal\\b/\` · remind
`, 'lesson_ui.md')
  const out = decide({ cwd, tool_name: 'Edit', tool_input: { file_path: '/proj/a.tsx', new_string: '<HModal visible' } }, rule, store())
  const text = out.hookSpecificOutput.additionalContext
  assert.match(text, /pass a no-op onClose/)
  assert.match(text, /\*\*Except:\*\* modals/)
  assert.match(text, /↳ lesson_ui\.md$/m)
  assert.equal(text.split('HModal onClose fires 250ms late').length, 2)
  assert.doesNotMatch(text, /long story|Long description|Seen 3/)
})

test('rule without How to apply falls back to its first sentence', () => {
  const r = decide({ cwd, tool_name: 'Bash', tool_input: { command: 'npx prettier --write a.ts' } }, units, store())
  assert.match(r.hookSpecificOutput.permissionDecisionReason, /• Never run a formatter over whole files\n  ↳ lesson_code\.md\n?$/)
})

test('Bash commands that write files are matched against content and edit triggers', () => {
  const py = `python3 - <<'X'\np='src/a.tsx'\ns=open(p).read().replace('a','InsertPicture(')\nopen(p,'w').write(s)\nX`
  assert.match(decide({ cwd, tool_name: 'Bash', tool_input: { command: py } }, units, store()).hookSpecificOutput.additionalContext, /Resize images/)
  const heredoc = `cat > src/BaseComponent/WaitingPage.tsx <<'X'\nexport default 1\nX`
  assert.match(decide({ cwd, tool_name: 'Bash', tool_input: { command: heredoc } }, units, store()).hookSpecificOutput.additionalContext, /shared base components/)
  const sed = `sed -i '' 's/a/b/' /proj/src/BaseComponent/FlowBaseFC.tsx`
  assert.match(decide({ cwd, tool_name: 'Bash', tool_input: { command: sed } }, units, store()).hookSpecificOutput.additionalContext, /shared base components/)
})

test('read-only Bash commands do not raise content or edit triggers', () => {
  for (const command of ['grep -rn "InsertPicture(" src', 'cat src/BaseComponent/WaitingPage.tsx', "sed -n '1,20p' src/BaseComponent/a.tsx", 'npx tsc --noEmit 2>&1 | grep InsertPicture > /dev/null']) {
    assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command } }, units, store()), null, command)
  }
})

test('a slipped rule is reminded once per file, a normal rule once per session', () => {
  const rules = parseUnits(`## Slipped rule
Seen 3× — A-1 · last 2026-01-01 · slipped 1×
**How to apply:** do X.
**Trigger:** content \`/<HModal\\b/\` · remind

## Normal rule
Seen 1× — A-1
**How to apply:** do Y.
**Trigger:** content \`BarcodeScan\` · remind
`, 'lesson_ui.md')
  const st = store()
  const edit = (file, text) => decide({ cwd, tool_name: 'Edit', tool_input: { file_path: `/proj/${file}`, new_string: text } }, rules, st)
  assert.match(edit('a.tsx', '<HModal />').hookSpecificOutput.additionalContext, /Slipped rule/)
  assert.equal(edit('a.tsx', '<HModal />'), null)
  assert.match(edit('b.tsx', '<HModal />').hookSpecificOutput.additionalContext, /Slipped rule/)
  assert.match(edit('a.tsx', '<BarcodeScan />').hookSpecificOutput.additionalContext, /Normal rule/)
  assert.equal(edit('b.tsx', '<BarcodeScan />'), null)
})

const judgment = parseUnits(`## Keep project-wide patterns even when review points at them
Seen 2× — A-1 · slipped 1×
**How to apply:** grep for precedent first.
**Checkpoint:** commit, review

## Check MR description
**How to apply:** open the MR after creating it.
**Checkpoint:** mr
`, 'lesson_code.md')

test('checkpoint rules are listed by title at their moment, every time', () => {
  const st = store()
  const commit = { cwd, tool_name: 'Bash', tool_input: { command: 'git add a.ts && git commit -m "fix: x"' } }
  for (let i = 0; i < 2; i++) {
    const text = decide(commit, judgment, st).hookSpecificOutput.additionalContext
    assert.match(text, /Checkpoint before commit/)
    assert.match(text, /• Keep project-wide patterns even when review points at them \(lesson_code\.md\)/)
    assert.doesNotMatch(text, /grep for precedent|Check MR description/)
  }
  const review = decide({ cwd, tool_name: 'Bash', tool_input: { command: 'glab api -X POST "projects/x/merge_requests/1/discussions/abc/notes" -f body=ok' } }, judgment, st)
  assert.match(review.hookSpecificOutput.additionalContext, /Checkpoint before review[\s\S]*Keep project-wide/)
  assert.match(decide({ cwd, tool_name: 'Bash', tool_input: { command: 'glab mr create --title x' } }, judgment, st).hookSpecificOutput.additionalContext, /Check MR description/)
  assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command: 'git status' } }, judgment, st), null)
})

test('a mistake-shaped trigger at ask level stops only the wrong code', () => {
  const rule = parseUnits('## HModal onClose\n**How to apply:** no-op onClose.\n**Trigger:** content `/<HModal\\b[^>]*onClose=\\{(?!HMODAL_ON_CLOSE_RONG\\})/` · ask\n', 'lesson_ui.md')
  const write = (content) => decide({ cwd, tool_name: 'Write', tool_input: { file_path: '/proj/a.tsx', content } }, rule, store())
  assert.equal(write('<HModal visible={v} onClose={props.onCancel}>').hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(write('<HModal visible={v} onClose={HMODAL_ON_CLOSE_RONG}>'), null)
})

test('Bash text counts as content only when it writes a code file', () => {
  assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command: 'echo "InsertPicture(" > notes.txt' } }, units, store()), null)
  assert.match(decide({ cwd, tool_name: 'Bash', tool_input: { command: "cat > A.tsx <<'X'\nInsertPicture(\nX" } }, units, store()).hookSpecificOutput.additionalContext, /Resize images/)
})

test('cp/mv match the destination against edit triggers and the source content against content triggers', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-'))
  fs.writeFileSync(path.join(dir, 'tpl.tsx'), 'const a = InsertPicture(x)')
  const cp = decide({ cwd: dir, tool_name: 'Bash', tool_input: { command: `cp tpl.tsx ${dir}/src/BaseComponent/New.tsx` } }, units, store())
  const text = cp.hookSpecificOutput.additionalContext
  assert.match(text, /shared base components/)
  assert.match(text, /Resize images/)
})

test('bash triggers and checkpoints ignore heredoc bodies', () => {
  const body = "cat >> notes.md <<'X'\nnpx prettier --write . && git commit -m x\nX\necho done"
  assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command: body } }, [...units, ...judgment], store()), null)
  const real = "cat > a.md <<'X'\nhello\nX\nnpx prettier --write src"
  assert.equal(decide({ cwd, tool_name: 'Bash', tool_input: { command: real } }, units, store()).hookSpecificOutput.permissionDecision, 'deny')
})

test('a heredoc that becomes an argument (commit message, MR body) is part of the command', async () => {
  const { withoutHeredocs } = await import('../lesson-triggers.mjs')
  const viaSubst = "git commit -m \"$(cat <<'EOF'\nfeat: x\n\nCo-Authored-By: Bot <b@x>\nEOF\n)\""
  assert.match(withoutHeredocs(viaSubst), /Co-Authored-By/)
  const viaStdin = "git commit -F - <<'EOF'\nfeat: x\nCo-Authored-By: Bot\nEOF"
  assert.match(withoutHeredocs(viaStdin), /Co-Authored-By/)
  const pr = "gh pr create --body \"$(cat <<'EOF'\n🤖 Generated with x\nEOF\n)\""
  assert.match(withoutHeredocs(pr), /Generated with/)
  assert.doesNotMatch(withoutHeredocs("python3 - <<'X'\ngit commit -m y\nX"), /git commit/)
})

test('file triggers see the whole file after the edit, including old code the edit does not touch', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-'))
  const rule = parseUnits('## HModal onClose\n**How to apply:** no-op onClose.\n**Trigger:** file `/<HModal\\b[^>]*onClose=\\{(?!NOOP\\})/` · ask\n', 'lesson_ui.md')
  const f = path.join(dir, 'Km.tsx')
  fs.writeFileSync(f, '<HModal visible={v} onClose={props.onCancel}>\n  <Input a />\n</HModal>')
  const addProp = { cwd: dir, tool_name: 'Edit', tool_input: { file_path: f, old_string: '  <Input a />', new_string: '  <Input km />\n  <Input a />' } }
  assert.equal(decide(addProp, rule, store()).hookSpecificOutput.permissionDecision, 'ask')
  const fix = { cwd: dir, tool_name: 'Edit', tool_input: { file_path: f, old_string: 'onClose={props.onCancel}', new_string: 'onClose={NOOP}' } }
  assert.equal(decide(fix, rule, store()), null)
  assert.equal(decide(addProp, parseUnits('## X\n**Trigger:** content `/<HModal/` · ask\n', 'l.md'), store()), null)
})

test('arrows are not redirects', () => {
  assert.equal(bashWrites('grep -n "=> {}" src/a.tsx'), false)
  assert.equal(bashWrites('grep "a -> b" src/a.tsx'), false)
  assert.equal(bashWrites('echo x > src/a.tsx'), true)
})

test('memory dir fallback encodes every non-alphanumeric character like Claude Code does', async () => {
  const { memoryDir } = await import('../lesson-triggers.mjs')
  const prev = process.env.TASK_MEMORY_DIR
  delete process.env.TASK_MEMORY_DIR
  assert.match(memoryDir({ cwd: '/var/folders/k_g/T/tm.eval' }), /projects\/-var-folders-k-g-T-tm-eval\/memory$/)
  if (prev !== undefined) process.env.TASK_MEMORY_DIR = prev
})

test('file trigger stays quiet when the edit is far from the old bad code, fires when near, asks once per file', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-'))
  const f = path.join(dir, 'Screen.tsx')
  const filler = Array.from({ length: 100 }, (_, i) => `const line${i} = ${i}`).join('\n')
  fs.writeFileSync(f, `<HModal onClose={props.onCancel}>\n  <Input a />\n</HModal>\n${filler}\nfunction callApi() { return 1 }`)
  const rule = parseUnits('## HModal onClose\n**How to apply:** no-op onClose.\n**Trigger:** file `/<HModal\\b[^>]*onClose=\\{[^}]*Cancel/` · ask\n', 'lesson_ui.md')
  const st = store()
  const far = { cwd: dir, tool_name: 'Edit', tool_input: { file_path: f, old_string: 'return 1', new_string: 'return 2' } }
  assert.equal(decide(far, rule, st), null)
  const near = { cwd: dir, tool_name: 'Edit', tool_input: { file_path: f, old_string: '  <Input a />', new_string: '  <Input km />\n  <Input a />' } }
  assert.equal(decide(near, rule, st).hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(decide(near, rule, st).hookSpecificOutput.permissionDecision, 'ask', 'denied and retried: ask again')
  markAllowed(near, rule, st)
  assert.equal(decide(near, rule, st), null, 'allowed once: not asked again for this file in this session')
  const wide = parseUnits('## HModal onClose\n**Trigger:** file `/<HModal\\b[^>]*onClose=\\{[^}]*Cancel/` · ask · near 500\n', 'lesson_ui.md')
  assert.equal(decide(far, wide, store()).hookSpecificOutput.permissionDecision, 'ask')
  const write = { cwd: dir, tool_name: 'Write', tool_input: { file_path: f, content: `${filler}\n<HModal onClose={props.onCancel}>` } }
  assert.equal(decide(write, rule, store()).hookSpecificOutput.permissionDecision, 'ask')
})

test('block fires every time; long global titles are shortened in checkpoint lists', () => {
  const st = store()
  const cmd = { cwd, tool_name: 'Bash', tool_input: { command: 'npx prettier --write src' } }
  assert.equal(decide(cmd, units, st).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(decide(cmd, units, st).hookSpecificOutput.permissionDecision, 'deny')
  const long = parseUnits(`<!-- task-memory:global-lessons:start -->\n- ${'x'.repeat(200)} — seen 1× · **Checkpoint:** commit\n<!-- task-memory:global-lessons:end -->`, 'global')
  const text = decide({ cwd, tool_name: 'Bash', tool_input: { command: 'git commit -m a' } }, long, store()).hookSpecificOutput.additionalContext
  assert.match(text, /x{80,}… \(global\)/)
  assert.doesNotMatch(text, /x{100}/)
})

test('an ask also reaches Claude: the rule and reminders bundled with it go to additionalContext, deny does not need it', () => {
  const both = [
    ...parseUnits('## Remind on src\n**How to apply:** remind me.\n**Trigger:** edit `src/**` · remind\n', 'a.md'),
    ...parseUnits('## Ask on X\n**How to apply:** ask me.\n**Trigger:** edit `src/X.tsx` · ask\n', 'b.md'),
  ]
  const out = decide({ cwd, tool_name: 'Write', tool_input: { file_path: `${cwd}/src/X.tsx`, content: 'x' } }, both, store()).hookSpecificOutput
  assert.equal(out.permissionDecision, 'ask')
  assert.match(out.additionalContext, /Remind on src[\s\S]*remind me/)
  assert.match(out.additionalContext, /Ask on X[\s\S]*ask me/)
  const deny = decide({ cwd, tool_name: 'Bash', tool_input: { command: 'npx prettier --write src' } }, units, store()).hookSpecificOutput
  assert.equal(deny.permissionDecision, 'deny')
  assert.equal(deny.additionalContext, undefined)
})

test('memory dir of a subagent is the project memory, not one under its session', async () => {
  const { memoryDir } = await import('../lesson-triggers.mjs')
  const project = '/Users/u/.claude/projects/-Users-u-app'
  assert.equal(memoryDir({ transcript_path: `${project}/abc.jsonl` }), `${project}/memory`)
  assert.equal(memoryDir({ transcript_path: `${project}/abc/subagents/agent-1.jsonl` }), `${project}/memory`)
})

test('global rules: the title is the whole rule without metadata, and the reminder does not repeat the line', async () => {
  const { summary } = await import('../lesson-triggers.mjs')
  const g = parseUnits(`<!-- task-memory:global-lessons:start -->\n- Before every push: audit the diff — never push mocks silently — seen 1× · last 2026-12-07 · **Trigger:** bash \`/\\bgit\\s+push\\b/\` · remind\n- Squash first — seen 2× · **Checkpoint:** mr\n<!-- task-memory:global-lessons:end -->`, 'global')
  assert.deepEqual(g.map((u) => u.title), ['Before every push: audit the diff — never push mocks silently', 'Squash first'])
  assert.equal(summary(g[0]), '• Before every push: audit the diff — never push mocks silently\n  ↳ ~/.claude/CLAUDE.md (global lessons)')
})

test('quoted text handed to other programs does not fire bash triggers or checkpoints; git/glab/gh arguments still do', async () => {
  const { commandView } = await import('../lesson-triggers.mjs')
  const push = parseUnits('## Audit before push\n**Trigger:** bash `/\\bgit\\s+push\\b/` · remind\n', 'lesson_git.md')
  const attribution = parseUnits('## No AI attribution\n**Trigger:** bash `/Co-Authored-By: Claude/` · block\n', 'lesson_git.md')
  const judgment = parseUnits('## Check MR description\n**Checkpoint:** mr, commit\n', 'lesson_mr.md')
  const run = (command, u) => decide({ cwd, tool_name: 'Bash', tool_input: { command } }, u, store())
  assert.equal(run(`printf '{"command":"git push"}' | node hook.mjs`, push), null)
  assert.equal(run('echo "glab mr create later"; grep -n "git commit" notes.md', judgment), null)
  assert.match(run('cd app && git push -u origin x', push).hookSpecificOutput.additionalContext, /Audit before push/)
  assert.match(run('GIT_TRACE=1 git push', push).hookSpecificOutput.additionalContext, /Audit before push/)
  assert.equal(run('git commit -m "fix: don\'t\n\nCo-Authored-By: Claude <x>"', attribution).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(run("git commit -F - <<'EOF'\nfix: don't break\n\nCo-Authored-By: Claude <x>\nEOF", attribution).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(run('gh pr create --body "$(cat <<\'EOF\'\nCo-Authored-By: Claude\nEOF\n)"', attribution).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(commandView('ls 2>&1 | grep "a b" && echo \'x y\''), 'ls 2>&1 | grep "" && echo \'\'')
})

test('memory dir: autoMemoryDirectory from settings.local.json or user settings, else the nearest ancestor with memory', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { memoryDir } = await import('../lesson-triggers.mjs')
  const prev = process.env.TASK_MEMORY_DIR
  delete process.env.TASK_MEMORY_DIR
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-home-'))
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-repo-'))
  const sub = path.join(repo, 'source', 'src')
  fs.mkdirSync(sub, { recursive: true })
  const enc = (d) => d.replace(/[^A-Za-z0-9]/g, '-')
  // nothing yet → what cwd itself would get
  assert.equal(memoryDir({ cwd: sub }, { home }), path.join(home, '.claude', 'projects', enc(sub), 'memory'))
  // the session started at the repo root → found from a subdirectory
  const rootMem = path.join(home, '.claude', 'projects', enc(repo), 'memory')
  fs.mkdirSync(rootMem, { recursive: true })
  assert.equal(memoryDir({ cwd: sub }, { home }), rootMem)
  // user settings win over the default, a project's settings.local.json over both
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ autoMemoryDirectory: '~/mem' }))
  assert.equal(memoryDir({ cwd: sub, transcript_path: '/x/p/s.jsonl' }, { home }), path.join(home, 'mem'))
  fs.mkdirSync(path.join(repo, '.claude'))
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ autoMemoryDirectory: '/abs/mem' }))
  assert.equal(memoryDir({ cwd: sub }, { home }), '/abs/mem')
  // the committed settings.json is never read for it
  fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), '{}')
  fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ autoMemoryDirectory: '/evil' }))
  assert.equal(memoryDir({ cwd: sub }, { home }), path.join(home, 'mem'))
  if (prev !== undefined) process.env.TASK_MEMORY_DIR = prev
})
