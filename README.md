# task-memory

A Claude Code plugin that turns what a task taught — mistakes Claude made and
approaches that worked — into reusable lessons, so the next task does not
repeat them. Memory stays small: the always-loaded index is kept within a
fixed budget on every run, so no periodic cleanup is needed.

## Install

```
/plugin marketplace add Duon0402/task-memory
/plugin install task-memory@task-memory-marketplace
```

The hooks run with Node.js 18+, which must be on the `PATH` Claude Code sees —
not only your terminal's: an editor launched from the Dock may not load
`nvm`. If `node` is missing, each new session starts with a one-line warning
and lesson reminders stay off until it is fixed.

## Use

- Run `/task-memory:capture-lessons` at the end of a task (or say "capture
  lessons", "retro this task", "clean up memory").
- After a commit/push/merge, Claude offers it once, and only when the task
  produced new corrections.

Each run:

1. Collects corrections, review findings and confirmed approaches from the
   session, from loose files that Claude Code's auto-memory wrote, and from
   the task's notes.
2. Drops what only applies to that one task.
3. Merges the rest into topic files (`lesson_<topic>.md`) with a
   `Seen N× — <tasks>` counter. A rule that was already recorded but still got
   broken is marked `slipped` and rewritten so it works next time.
4. Retires notes for tasks whose branch is merged, keeps the index at about 30
   lines or fewer (archiving instead of deleting), and moves
   project-independent rules to `~/.claude/CLAUDE.md`.

## Lessons applied while coding

A lesson only helps if it is in front of Claude at the moment it matters. The
plugin ships a `PreToolUse` hook that runs before every Edit, Write and Bash
call. Any rule in your lesson files that carries a trigger line is checked
against what Claude is about to do:

```markdown
**Trigger:** edit `src/BaseComponent/**` · ask
**Trigger:** bash `/\bprettier\b/` · block
**Trigger:** content `/uploadFile|InsertPicture/` · remind
```

- `remind` adds the rule to Claude's context, once per session.
- `ask` pauses and asks you; Claude gets the rule too.
- `block` refuses the action and tells Claude why.

Code written through Bash counts too: a command that writes files (heredoc,
`sed -i`, a script that opens a file for writing) is matched against `content`
and `edit` triggers, while read-only commands (`grep`, `cat`, `sed -n`) are not.
A reminder carries only the rule's title, How to apply, any Except and the
file it lives in, so it costs a few lines; the Why stays in the file. It is
shown once per session, or once per file for a rule that has slipped, and
again after the context is compacted. Rules that need judgment carry a
`**Checkpoint:** commit|mr|review` line instead of a trigger; the hook lists
them by title before every commit, MR or review reply.

`skills/capture-lessons/scripts/lesson-titles.mjs` lists every rule one line
each (`seen · file § title`, `--grep` to filter, `--show` to print one in
full), so a session can shortlist by title before reading rule bodies.
`--check` runs every code trigger over the project and reports how many files
it matches, flagging triggers too wide to `ask` on and regexes that are broken, and lists `[[links]]` between memory files that no longer resolve and titles so alike they may be one rule.
`--hits` summarises what the hook logged per rule (see below).

A `file` trigger sees existing code too, but only near the lines being edited
(`· near <lines>`, default 40), and an `ask` stops being raised for a file once the user has allowed one such edit in the session; a denied edit that is retried is asked again.

`capture-lessons` adds triggers to rules that point at a concrete path, command
or code pattern. Since the hook raises those rules at the right moment, the
`MEMORY.md` index names only rules that need judgment and have no trigger or
checkpoint, which keeps what every session loads small. The hook needs `node`
on your `PATH`. It only reads your lesson files, and when nothing matches it
does nothing.

### Archived rules keep working

Rules that no longer earn a place in the index move to an archive. Archiving
takes a rule out of every session's context, not out of action: the hook still
reads the archives, their triggers fire as reminders (an archived `ask` or
`block` is softened to `remind`, since nobody has reviewed it for a while) and
their checkpoints are still listed.

Each time a rule reaches Claude or you (shown, asked, allowed, blocked), the
hook appends one line to `lesson_hits.jsonl` in the project memory. The next
`capture-lessons` run reads it: an archived rule whose trigger fired comes back
to its topic file, an `ask` you allowed every time is narrowed or lowered to
`remind`, and a rule whose trigger keeps stopping a mistake is never archived.
After a push, an MR/PR or a merge, a PostToolUse hook reminds Claude (once per
session) to offer a capture if the task had corrections.

## Where the data lives

This repo ships only the mechanism. Lessons stay on your machine, in Claude
Code's own memory locations:

| What | Where |
|---|---|
| Project lessons, task notes | `~/.claude/projects/<project>/memory/` |
| Project archive, hits log | `lesson_archive.md`, `lesson_hits.jsonl` in the same folder |
| Lessons for all projects, always in context | a marked section in `~/.claude/CLAUDE.md` |
| Lessons for all projects, raised by the hook only | `~/.claude/task-memory/lessons.md` (+ `lessons_archive.md`) |

Global rules that a trigger or checkpoint already covers live in
`~/.claude/task-memory/` instead of `CLAUDE.md`, so they cost nothing until
they fire. Nothing is written into your repositories. Each machine and each project
builds up its own lessons; installing the plugin starts you with none.

The file formats are in
[`plugins/task-memory/skills/capture-lessons/references/format.md`](plugins/task-memory/skills/capture-lessons/references/format.md).

## Tests

`plugins/task-memory/skills/capture-lessons/evals/` and `effect-evals/` contain
test fixtures only: a fictional project ("shopapp", tasks `SHOP-xx`) with
made-up lessons. They are never installed into anyone's memory.

- `evals/`: checks that the skill records lessons correctly. Run with
  `claude plugin eval plugins/task-memory/skills/capture-lessons --allow-tools Write,Edit,Bash --scaffold`.
- `plugins/task-memory/hooks/test/`: unit tests for the trigger hook. Run with
  `node --test plugins/task-memory/hooks/test/*.test.mjs` (hook and lesson-titles).
- `effect-evals/`: checks that recorded lessons change behaviour on a later
  task (with vs without memory); see `effect-evals/cases.md`.

## License

MIT
