# The relay server

`relay/` is a Node + TypeScript server. It:

- serves the built glasses app at `/` and a WebSocket at `/ws` (token required)
- runs **Claude Code sessions** through the Claude Agent SDK, one **git worktree + branch per session**
- turns permission requests into **approval cards** and Claude's questions into the **question inbox**
- gives every session an in-process **glasses MCP server** (`notify`, `show_card`, `ask_choice`)
- answers **"how's everything going?"** across all sessions
- shows your other Claude Code sessions (terminal, VS Code, Remote Control) through hooks, and
  sessions on machines you SSH into (`npm run hooks -- remote user@host`)
- runs the **notes** session, which edits your Apple Notes to-do list (`relay/src/notes.ts`)
- tracks each session's **context window** use (`relay/src/context.ts`)
- keeps your laptop's own windows in sync with sessions the glasses continued
- locks the whole app behind a swipe pattern or password (optional, recommended)
- cleans dictated replies with **Groq** (optional)

It runs on your Mac (the normal setup), or on an always-on server ([UPLOAD.md](../UPLOAD.md)).

## Run it

- **Menu bar app:** `npm run app` builds VibeProd.app, which runs `deploy/up.sh` and keeps it running.
- **Terminal:** `npm run up` (Ctrl-C stops it). Options: `--demo`, `--tunnel tailscale|cloudflare`,
  `--no-watch`, `--no-open`, `--no-prompt`.

Both write `relay/.env`, install the hooks, build the glasses app, open the tunnel, start the relay in
watch mode (edits to `glasses/`, `relay/`, `shared/` and `relay/.env` go live by themselves) and make
the install QR. `npm run doctor` checks the whole setup.

## Claude credentials

`CLAUDE_AUTH` in `relay/.env`:

- **`login` (default):** sessions use your Claude Code login on this Mac (`claude` → `/login`),
  including your claude.ai connectors. Nothing to paste.
- **`token`:** for a server with no login. Run `claude setup-token` on your Mac and paste the token into
  `CLAUDE_CODE_OAUTH_TOKEN`, or set `ANTHROPIC_API_KEY` (billed per use). Connectors don't load this way.

Sessions load your normal Claude Code settings (`~/.claude`, each repo's `CLAUDE.md`, MCP servers
and connectors), so anything you set up for Claude Code works here too.

## Repos and worktrees

- `REPOS_DIR` (default `~/code`): every git repo up to 3 levels down shows up under **new session**
  on the lens, most recently used first.
- Each session runs `git worktree add -b shell/<task>-<id> <WORKTREES_DIR>/<repo>-<task>-<id>`.
  Claude works and commits there. **It never pushes**: pushing is on the always-ask list.
- Merge when you're happy: `git merge shell/<task>-<id>` in the repo (or ask a session to open a PR).
- Clean up old worktrees: `git worktree list` / `git worktree remove <path>`.

Sessions survive relay restarts: they come back as *stopped*, and sending a message resumes the
same Claude conversation.

## Your other Claude Code sessions (terminal, VS Code, Remote Control)

The relay also shows every other Claude Code session on its machine, tagged `ext` on the lens.
Remote Control sessions count: they run the normal CLI on your Mac.

```bash
npm run hooks -- install     # adds hooks to ~/.claude/settings.json (backup kept); `remove` undoes it
```

- **Live status:** prompts, tool use, todo progress and "done" arrive through the hooks. Sessions from
  before the hooks (last 24 h) are listed from `~/.claude/projects` via the Agent SDK.
- **Approvals and questions:** while the glasses app is open, permission prompts and
  `AskUserQuestion` come to the lens (up to 10 min, then the normal prompt takes over). With the
  app closed, nothing changes at your desk.
- **Messages:** if the session is working, your message is delivered when it finishes the current
  step (its Stop hook hands it to Claude). If it's idle, replying **continues that same session**
  (same ID, same conversation, same row). Pick it up again at your desk (`claude --resume`, or keep
  typing in Remote Control) and it's handed back. Avoid typing in it at the desk *while* the
  relay is running it.
- Pause and stop stay with wherever the session runs. The hook script does nothing when the relay
  is down, and the relay's own sessions skip it.

### Sessions on machines you SSH into

Claude Code running on another machine (over SSH, including Remote Control started there) only shows
up if that machine has the hooks too. From your Mac:

```bash
npm run hooks -- remote user@host          # `remote-remove user@host` undoes it
```

It installs the hook script on that machine over SSH (needs `curl` and `python3` there) and merges
the hooks into its `~/.claude/settings.json` (backup kept). Events go to the relay's `PUBLIC_URL`
(the same tunnel the glasses use), so it works from anywhere, with no SSH tunnel to keep open.
The script holds your `SHELL_TOKEN` (file mode 700), so only do this on machines you trust.

On the lens these sessions are tagged with the machine's hostname. Status, approvals, questions and
replies while it's working all work. A reply to an **idle** one waits until it next finishes a step
there: the relay can't resume a conversation stored on another machine. "How's everything going?"
summarizes them from their messages instead of asking them, and they have no context gauge.

## Antigravity sessions

Antigravity's VS Code extension runs a local hub (`agy --hub`, one per window) that writes its port and
CSRF token to `~/.gemini/antigravity/daemon/hub_<port>.json`. The relay (`relay/src/antigravity.ts`) talks to
the newest live hub. All hubs share one conversation store, so any open window shows every conversation.
Nothing to install; with no VS Code window open, the sessions show as stopped.

- **Listing:** conversations touched in the last day, every 3 s while one is running (else 8 s), with
  title, run state, workspace and a live feed of their steps (your messages, Antigravity's replies,
  commands and files), labelled `agy`.
- **Reply** sends your message into the same conversation; it appears in VS Code too. **stop** cancels
  the running turn.
- **new → antigravity** starts a conversation in the repo you pick. It works in the folder itself (no
  worktree). If an Antigravity project points at that folder it runs in that project, otherwise it's told
  which folder to work in.
- **Approvals:** a step waiting for you becomes an approval card. Commands can be approved or denied from
  the lens; for anything else, or if this Antigravity version refuses, the lens says to answer in VS Code.
- "How's everything going?" summarizes Antigravity sessions from their steps (it doesn't ask them).

### Antigravity on machines you SSH into

A VS Code window connected with Remote-SSH runs the Antigravity extension, and its hub, on the remote
machine. List those hosts in `relay/.env`:

```bash
AGY_SSH_HOSTS=sky2 sky1          # names as in ~/.ssh/config
```

The relay reads the hub file there over SSH (only while a VS Code window is connected does one exist),
opens a tunnel to its port (`ssh -N -L`), and shows those sessions tagged `agy` plus the host. Everything
above works the same, except starting new ones (those start on the Mac).

SSH has to log in without a prompt, because the relay can't type a password. Either:

- **a key:** `ssh-copy-id sky2` once (you type the password one last time), or
- **share VS Code's connection:** in `~/.ssh/config`, for those hosts,
  `ControlMaster auto`, `ControlPath ~/.ssh/cm_sockets/%r@%h:%p`, `ControlPersist 4h`
  (and `mkdir -p ~/.ssh/cm_sockets`). VS Code's login becomes the shared connection and the relay
  rides on it, so no key is stored on the server.

It uses Antigravity's documented `product.v1.ConversationService` (list, create) and its internal language
server API (steps, send, cancel, approve), which can change between Antigravity versions.

### Keeping your laptop in sync

An open VS Code tab or terminal never re-reads its conversation from disk, so it can't show turns the
glasses added. The relay (`relay/src/desk.ts`) watches which sessions are open on the Mac (each VS Code
Claude tab runs `claude --resume=<id>`; the hooks report the rest), and:

- after the glasses finish a turn on a laptop session that **isn't** open there, it waits until you've
  stopped iterating (90 s with no new turn from the glasses), lets go of the session and opens it in VS Code (`vscode://anthropic.claude-code/open?session=<id>`) or
  Terminal, freshly loaded. Turn this off with **settings → laptop sync** on the lens.
- if a tab **is** open, it's out of date: the lens says so. Close it, then **open on laptop**.
- **open on laptop** on a session screen does the same on demand.

## Chats, quick phrases, connectors

- **chat** (hub, sessions, or new): a one-off with no repo, in its own folder under `~/.claude-shell/chats`.
  Sessions use your Claude Code login (`CLAUDE_AUTH=login`, the default), so your claude.ai connectors
  (Gmail, Calendar, Drive, Slack, …) are available. Connect or authorize them at claude.ai → Settings →
  Connectors; new ones show up in the next chat. Connector calls ask for approval like any tool; use
  "↓ always" for the ones you trust. `CLAUDE_AUTH=token` uses the token instead (servers), without connectors.
- **Quick phrases** (continue, lgtm, elaborate, draft plan, summarize): one pinch sends them to a session.
  Edit `~/.claude-shell/data/phrases.json`; changes show within seconds.
- **How's everything going?** asks each recent session itself (up to 8, active in the last day, 4 at a
  time, up to 90 s each): "what are you working on, what's done, what's next, anything blocking?".
  - An **idle** session gets the question as a real message in its chat, so you see it and the reply
    there too.
  - A session that's **busy or waiting on you** is asked in a **fork** (`forkSession`,
    `persistSession: false`, no hooks, no tools): Claude with its full context, but nothing is
    written back, so its work isn't interrupted.
  - Sessions with no saved conversation (helper sessions some apps run, sessions on SSH machines) and
    cleared ones aren't asked.

  The answers are summarized into an overview plus a card per session (where it stands, **since last**
  compared with the previous check kept in `DATA_DIR/last-status.json`, and its answer in its own
  words). Swipe ← → through the cards. Pinch the button again while it's asking to **cancel**: no more
  sessions are asked, ones answering are interrupted, and no report opens. The summary is never saved
  as a Claude session, so it doesn't pile up in your session lists.
- **Clearing dead sessions:** stopped, errored, or idle for 3+ hours (never one waiting on you, nor the
  notes session). Clearing only hides them (`DATA_DIR/cleared.json`); new activity brings one back,
  and **show N cleared** brings back all of them.
- **Notes:** the notes tile sends your dictation to one long-lived session in
  `DATA_DIR/notes-workspace` with Apple Notes tools (`list_notes`, `read_note`, `write_note`,
  `create_note`, `preferences`). It finds your main to-do list (and remembers it), then rewrites it
  neatly. Every rewrite backs up the old note to `DATA_DIR/notes-backups`. macOS asks once whether
  VibeProd may control Notes.

## Approvals (no rules editor)

One preset, set in **Settings → approvals** on the lens:

| Preset | Allows without asking |
|---|---|
| careful | reading files |
| **balanced** (default) | reads, edits inside the session's worktree, tests, builds, lint, `git status/diff/log/add/commit` |
| trusting | everything except the dangerous list |
| everything | everything, the dangerous list included (nothing asks, in any session) |

**↓ always** on an approval card teaches the preset a rule, for example `Bash(npm run migrate *)`.
These show in Settings, and **forget learned** clears them.

**Always asks, unless the preset is *everything*:** `rm -rf`, `sudo`, `git push`, `git reset --hard`, `curl … | sh`,
`ssh/scp`, `npm publish`, anything touching `.env`, and edits outside the worktree. Logic is in
`relay/src/approvals.ts`; tweak the lists there if you want.

## Always on

To keep sessions reachable while the Mac sleeps, run the relay on a free Oracle Cloud VM instead:
see [UPLOAD.md](../UPLOAD.md). Logs there: `journalctl -u claude-shell -f`. Back up `~/.claude-shell/data`.

## App lock

`APP_PATTERN` (a swipe pattern) and/or `APP_PASSWORD` in `relay/.env` lock the whole app
(`relay/src/lock.ts`):

- A new connection gets nothing (no sessions, no state) and can only send `app.unlock`.
- The right pattern or password returns a signed pass for that device (`APP_LOCK_HOURS`, default 12),
  which it sends when it reconnects. Changing the pattern, password or `SHELL_TOKEN` voids every pass.
- 5 wrong tries lock everyone out for 15 minutes (logged on the relay).
- **Settings → app lock** on the lens forgets the pass right away.

## Security notes

- `SHELL_TOKEN` is in the install link, so treat the QR like a password. Turn on the app lock as well,
  so a leaked link alone isn't enough.
- The relay can run commands through Claude. Keep the approval preset on **balanced** or **careful**
  until you trust your setup. *everything* removes the approval check entirely.
- Text from mail, messages and web pages can contain instructions aimed at Claude (prompt injection).
  The approval card is your check: read what a session wants to run before you swipe →.

## Endpoints

| Path | Auth | What |
|---|---|---|
| `/` | none (static UI) | glasses app |
| `/ws?k=TOKEN[&s=PASS]` | token (+ app-lock pass) | all live data and commands (see `shared/protocol.ts`) |
| `/install?k=TOKEN` | token | install QR page |
| `/hooks` (POST) | token header | Claude Code hook events from your other sessions |
| `/status.json?k=TOKEN` | token | small summary for the menu bar app (counts, address; no session content) |
| `/healthz` | none | returns `ok` |
