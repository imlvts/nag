---
name: nag
description: Work with the user's personal assistant `nag` - their long-term goals, tasks, reminders and the log of why things happened. Use when the user mentions nag, asks what they should be doing, wants a task or reminder recorded, reports finishing something nag tracks, or asks why nag did something.
---

# nag

`nag` tracks the user's goals and tasks in a git repo (nag-db) and messages them over Telegram/Discord. Use the `nag` command for everything; it validates, logs and syncs. Do not edit files in nag-db by hand.

## The rule
The user decides what the system is and what the goals are. You help them figure it out and organize it. Never create, change, pause or finish a goal, change a setting, or approve a proposal on your own judgement. When they clearly tell you to, pass their exact words: `--said "<quote>"`. The command refuses without it. Never invent or paraphrase the quote. If you only think a change is a good idea, ask.

## Everyday use
```
nag status                      overview
nag tasks [--goal g] [--json]   open tasks
nag goals; nag show <id>        goals; full detail of anything (t- n- p- r- ids, or a goal id)
nag task add "<title>" --goal g --due "2026-01-31 15:00" --remind "tomorrow 9:00" --why "<reason>"
nag task done|start|drop|reopen <id> --why "<reason>"
nag task snooze <id> "in 2h"
nag note --goal g status.md     replace a goal's status note (content on stdin; --append to add)
```
Always give `--why`, stating the real reason (what was said, or what you observed). Check `nag tasks` before adding, to avoid duplicates. Mark a task done only if you saw it finished or the user said so.

`nag watch add "<what counts as news, in full>" --check "0 9 * * 1"` looks something up online on a schedule (only when the user asks for it); `nag watch` lists them.

## Answering "why" and "when"
```
nag why <id>                    the recorded chain of causes
nag log --since "2026-01-01" --type "task.*" -n 100
nag sql "select type, count(*) from events group by type"     (tables: nag sql --help)
```
Report what the log says. If it doesn't say, tell the user that.

## With the user's say-so
```
nag goal add <id> --title "..." --body "<their words>" --said "..."
nag goal set <id> check "0 10 * * 1-5" --said "..."
nag goal edit <id> --file new.md --said "..."
nag config set quietHours.from 23:00 --said "..."
nag approve|reject <p-id> --said "..."
```
`nag send "<text>" --why "..."` messages the user's phone and counts against their nag limit; use it only when they asked to be told there. Full command list: `nag help`.
