# nag

A personal assistant that knows your long-term goals, does what can be automated, and messages you on Telegram or Discord about what needs you.

**The one rule:** you decide what the system is and what the goals are. The assistant helps you figure it out and organize it. In code: agents cannot write goals, settings or nag's source. They can only file a *proposal*, and you get Approve / Reject buttons showing the exact change.

## Setup

Needs Node 22.13+, git, and a logged-in `claude` or `codex`.

```bash
git clone <this repo> nag && cd nag && npm ci
./bin/nag.js init --tz Europe/Berlin     # creates ../nag-db
./bin/nag.js install --service           # `nag` command, claude/codex skill, systemd user service (launchd on macOS)
nag doctor
```

Bot tokens go in `~/.config/nag/config.toml`, outside both repos (or use `nag secret set telegram`):

```toml
[discord]
AUTH_TOKEN="..."

[telegram]
AUTH_TOKEN="..."
```

Then message your bot. It replies with the `nag config set telegram.owner <id>` command that pairs it with you. Everyone else is ignored. For Discord, the bot must share a server with you; no privileged intents are needed.

**Moving to another machine:** same steps, with `nag init --clone <nag-db url>`, then add tokens and run `nag takeover`. Only the active machine runs the bots; the CLI works on all of them through git.

Logs: `journalctl --user -u nag -f`. Restart: `systemctl --user restart nag`.

## How it works

```
Telegram / Discord / CLI ─┐                      ┌─ validate, limit, log ─ nag-db (git)
cron per goal, daily review ─► claude or codex ─► JSON actions
task reminders ───────────────────(no model)─────► outbox ─ quiet hours, limits ─► you
```

- **Agents only return JSON.** By default they can read nag-db and nothing else. nag checks each action, applies it and logs it with its reason.
- **Reminders use no model**, so they are free and reliable. They repeat until you tap Done, Snooze or Drop, and give up after `nag.maxRepeats`.
- **Everything outgoing has a "Why?" button**, answered from the log and not made up by a model. `nag why <id>` does the same.
- **Limits** cover runs per hour and day, estimated dollars per day, and nags per hour and day. They are counted from the log, so a restart doesn't reset them. `usdPerDay` works with claude only; codex reports no cost.

A revised proposal replaces the earlier one, and proposals overtaken by events close themselves, so only live ones keep their buttons.

## Conversations

While you're chatting, nag keeps one `claude` or `codex` process open and talks to it over JSON lines (`claude --input-format stream-json`, `codex app-server`), sending only your message and what changed since the last turn. After `session.idleMinutes` (60) of silence, or once it passes `session.maxTokens`, the conversation ends: a short summary is saved to the log and the next message starts fresh with recent messages and the last 10 summaries. See them with `nag log --type conversation.summary`. Sessions stay on one machine; after a restart nag resumes them by id, and if one is lost it rebuilds the context from nag-db. `session.idleMinutes 0` turns this off.

## Watches

Ask in chat for things like "tell me when a new Zig release is out" or "check weekly for cheap flights to Lisbon in May". nag looks right away, then on the schedule, and messages you only about what is new, with the source. What it has already told you is remembered in `watches/`. "Not useful" on a finding makes it narrow the search; "Stop watching" ends it. Also: `/watches`, `/check w-...`, `nag watch`.

If grok is installed and signed in for nag, every lookup asks Claude (or Codex) and grok at the same time and merges what they find; each finding says who found it. One failing doesn't stop the other. Turn grok off with `nag config set watch.grok false`. It needs `bwrap` and its own login, kept apart from your normal grok:

```bash
mkdir -p ~/.config/nag/grok && GROK_HOME=~/.config/nag/grok grok login --device-code
```

grok runs in a sandbox that contains an empty folder and that login, not your home folder. The cost grok reports counts toward `limits.usdPerDay` like any other run.

The agent that reads the web sees only the watch's own text, never your goals, tasks, mail or files, so a hostile page has nothing private to leak. Up to `limits.watches` (15) and `limits.watchRunsPerDay` (20), at most hourly each.

## Email

nag can watch any number of Gmail inboxes and tell you about mail that needs you. For each account, turn on 2-Step Verification, make an [app password](https://myaccount.google.com/apppasswords), then:

```bash
nag mail add you@gmail.com
```

That stores this in `~/.config/nag/config.toml` (you can also write it yourself):

```toml
[[gmail]]
ADDRESS="you@gmail.com"
PASSWORD="xxxx xxxx xxxx xxxx"

[[gmail]]
ADDRESS="you@work.example"
PASSWORD="xxxx xxxx xxxx xxxx"
NAME="work"
```

New mail is collected every `mail.everyMinutes` and sorted in one batch: tell you, make a task, or ignore. `nag why g-...` says why. Tell nag in chat how to treat mail and it proposes a rule for `mail.rules`. `mail.query` is a Gmail search that decides what is looked at at all; by default it skips promotions, social and forums.

- **Read-only.** Mailboxes are opened read-only, so nothing is marked, moved, deleted or sent. An app password itself allows full access, so treat it like the account's password.
- **Strangers write email.** The agent that reads it has no tools, and can only suggest a message or a task. It can't touch goals, settings or other tasks. Links from mail are never passed on; you get a link to the mail in Gmail instead.
- **What is stored.** Sender and subject go into nag-db. The text stays on this machine in `.nag/mail/` for `mail.keepDays` days, though what nag writes to you about a mail is logged like any message. The text is sent to claude or codex to be sorted.

## Coding sessions

`/rc <repo>` in chat (or just asking) starts `claude --rc` in a new window of your tmux session and sends you its remote-control link. It works only in repos you list, one session per repo, and only when you ask:

```bash
nag config set rc.session mysession
nag config set rc.repos '["~/projects/parser", "work=/var/data/thing"]'
```

At most `limits.rcOpen` (4) can be open at once and `limits.rcPerHour` (8) started per hour. The tmux session must already exist. Open each repo in claude once first, to answer its trust question.

## Goals

`goals/<id>/goal.md` in nag-db. Each goal picks how it is tracked:

```
---
title: "Ship the parser"
check: 0 10 * * 1-5
context: ["git -C ~/projects/parser log --oneline -15", "gh issue list -R me/parser"]
dirs: ["~/projects/parser"]
tools: ["WebSearch"]
approvedTools: ["Bash(gh issue comment *)"]
---
What I want and why.
```

| field | meaning |
|---|---|
| `check` | cron for its own check; otherwise the daily review covers it |
| `context` | shell commands run before each check, output shown to the agent. Any CLI is a data source: git, mail, calendars |
| `dirs` | folders the agent may read |
| `tools` | extra claude tools it may always use, e.g. `mcp__notion__search` |
| `approvedTools` | tools it may use only for an action you approved |

A goal with `tools` always gets its own run, so text from one goal's sources can't reach another goal's tools. codex has no per-tool grants: it gets a read-only sandbox, or a writable one for approved actions. Its read-only sandbox can read files outside nag-db.

The agent keeps its own notes beside it, mainly `status.md`. Your standing instructions go in `instructions.md`.

## nag-db

| path | what |
|---|---|
| `events/YYYY-MM.jsonl` | append-only log of everything, with `why` and `cause` |
| `runs/` | every agent run: full prompt, output, cost |
| `goals/ tasks/ proposals/ notes/` | current state |
| `outbox/ sent/` | every message |
| `media/` | images |
| `config.json` | your changes to the defaults in `src/config.js` |

It contains your private messages, so keep its remote private. Query it with `nag log` or `nag sql "select ..."`.

## Upgrading itself

- **New commits:** checked every 12h; you get an Upgrade button (`upgrade.mode`: ask, auto, off). It installs, runs the tests, and goes back if they fail or the new version won't start.
- **Changing its own code:** ask for it in chat. After you approve, an agent works on a separate branch and runs the tests, and you approve again before it is merged.

Both need a clean checkout.

## Development

`npm test` uses a fake Telegram server and a fake agent, so it costs nothing. `NAG_DB` and `NAG_CONFIG_DIR` point nag at another db and config.
