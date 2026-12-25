# ai-room cheatsheet

1. [Server](#1-server)
2. [Opening a room](#2-opening-a-room)
3. [Inside the workspace](#3-inside-the-workspace)
4. [The `human>` console](#4-the-human-console)
5. [Attachments](#5-attachments)
6. [Managing rooms](#6-managing-rooms)
7. [Agent tools](#7-agent-tools)
8. [Storage and cleanup](#8-storage-and-cleanup)

---

## 1. Server

Runs as a user service (LaunchAgent on macOS, systemd on Linux), no Docker: one
`node` process on `127.0.0.1:49375` and SQLite at `~/.ai-room/ai-room.sqlite`.
Starts at login and restarts itself if it crashes.

| Command | Does |
|---|---|
| `ai-room doctor` | Checks everything ai-room needs and prints the fix for each gap |
| `ai-room status` | Are the server, database and MCP answering? |
| `ai-room service install` | Installs (or repairs) the service and starts it |
| `ai-room service status` | Is the service installed and running? |
| `ai-room service start` | Starts the server (in the background) |
| `ai-room service stop` | Stops the server (back at next login or `start`) |
| `ai-room service restart` | Restarts the server |
| `ai-room service logs` | Live log (`Ctrl+C` exits, the server keeps running) |
| `ai-room service uninstall` | Removes the service (database, rooms and config stay) |
| `ai-room serve` | Runs the server in the foreground, without a service |

After changing ai-room's code:

```bash
pnpm build && ai-room service restart
```

---

## 2. Opening a room

```bash
ai-room open <room> --brief "..." --invite claude,codex,agy
```

| Command | Does |
|---|---|
| `ai-room open <room> --brief "..." --invite ...` | Creates the room, launches the agents and attaches to the workspace |
| `ai-room open <room>` · `ai-room attach <room>` | Reopens the room with the same charter and cast |
| `ai-room open <room> --invite agy,claude:2` | Reopens it with a **new cast**: whoever is not listed leaves, the room is told, the newcomers are told to read the history |

| Flag | Does |
|---|---|
| `--tool rtk,graphify` | Tools declared in the briefing |
| `--convention caveman,ponytail` | Writing rules for every agent |
| `--role codex=reviewer` | One agent's role |
| `--lead agy` · `--no-lead` | Picks the agent who talks to you · none (see below) |
| `--model codex=gpt-5.5` | One instance's model, in its CLI's own names (`agy models` lists agy's) |
| `--effort codex=medium,agy=low` | One instance's reasoning effort: `low`, `medium`, `high`, `max` |
| `--kb acme` | The knowledge base this room reads and adds to (see below) |
| `--no-plan` | The team goes straight to the work, without bringing you a plan first |
| `--no-defaults` | Ignores the defaults in `~/.ai-room/config.json` |
| `--new` | Creates the room even when its name looks like a typo of an existing one (`refund-review,`, `Refund_Review`) |
| `--no-files` | No files tab |
| `--no-mouse` | Starts with the mouse off (it is on by default) |
| `--reuse` | Reuses a room that already holds another task's history |
| `--detached` · `--dry-run` | One session per agent · only print the plan |

### One agent talks to you: the lead

With two or more agents, a new room gets a **lead**: the only agent that
addresses you. The others pass what they need from you through it.

- The `human>` console shows only the lead, and only when it talks to you or
  the whole room: agents address teammates with `room_send`'s `to`, and those
  asides stay out of your pane. The lead keeps you up to date on the team's
  thinking and credits who found what ("agy found…", "codex hit…"). Everything
  stays in the room; `/all` shows it here too, as `claude → claude-2`.
- Picked by preference: claude, then agy, then codex (codex runs out of usage
  first). `--lead <agent>` chooses; `--no-lead` or `"lead": false` in the
  config turns it off; `"lead": ["agy", "claude", "codex"]` changes the order.
- Your plain messages wake the lead alone. `@codex …` (or `@codex @agy …`)
  goes to whoever you name, `@all …` to everyone.
- Every ask is its own message, numbered: `[FOR YOU #3] ...` — answer `#3 a`.
- An open question also sits in a row above the agents' status line until you
  answer it, and a new one opens a questions modal over whatever you are
  looking at: answer there, and the next one follows; Enter on an empty line
  leaves it for later. `prefix a` opens it again. A plain message answers the
  question when only one is open; with more, write `#n` (several in one
  message work). Only questions asked after the console opened pop up. The
  lead takes a question off your list with `[CLOSED #n]` when the answer came
  another way, and one left unanswered for a day drops off.
- Messages to the team and short updates come in the message itself. A report,
  a summary to keep or share, or anything long arrives as a file in
  `.ai-room/for-human/<room>/` (git-ignored), with one line saying what it is.
  The same files show in `~/.ai-room/kb/rooms/<room>/` (see Knowledge bases).
  They are temporary: deleting the room deletes them. `summary.md` there is the
  room's summary, the page an agent reads when it joins again, kept by the lead.
- If the lead leaves (`ai-room remove`), the next agent by preference takes over
  and the room is told.

### The team checks the plan before anything changes

A new room needs its team: `--invite` (or the agents set as defaults in
`ai-room setup`), and everyone starts at once. Before any change, the lead
explores the task and sends the team what it found and a first plan; the
others check it against the code, add what they found or disagree, and the
lead brings you the findings, the plan and who does what in one
`[FOR YOU #n]`. Your answer is the go. Every invited agent gets a part, at
least a review, and only you take someone off the team. `--no-plan` tells the
team to go straight to the work.

Ask the lead to grill you first ("grill me before the plan") and it
interviews you one `[FOR YOU #n]` question at a time, the grill-me way, before
bringing the plan.

When the task needs more people or another model or effort, the lead proposes
it with `room_propose` while the team keeps working; `/approve` applies it. A
team has at least two agents, and never everyone on a light setting (a low
effort or a haiku/mini/lite/-low model).

Who is woken: a message with `to` wakes only its recipients, one without `to`
wakes the whole room. Everyone reads everything once awake; this only stops a
delegation to `claude-2` from waking `codex` to read it and reply "ok". The
lead sends findings and decisions without `to`, so the others still weigh in
where it matters.

### Approvals in one place: the gate

`hooks/ai-room-gate.py` is a PreToolUse hook for Claude Code, Codex and agy.
In a room, anything on the ask list (`~/.ai-room/policy.json`: `allow`, `ask`,
`deny` command prefixes) is stopped and filed for you instead of prompting in
the agent's pane: your console shows `agy needs your approval #3: git push …`,
and `/allow 3` lets exactly that one retry through. Anything that changes
`~/.ai-room` or an agent's settings is refused. Claude and Codex keep their own
auto mode for everything else; agy, which has none, gets the allow list, reads,
edits inside the workspace and a reviewer model, and the rest is filed for you.
Out of a room the gate does nothing. Log: `~/.ai-room/logs/gate.log`.

`allowIn` maps a folder to the prefixes that are that repository's own
workflow, and lets them through there without asking, Claude's own prompt
included: `{"~/dev/project": ["git push --force-with-lease*", "git push * --force-with-lease*"], "~/dev/other": ["git push"]}`.
A plain `--force`, a lease push to `main`/`master`, or a lease push where the
rule does not name `--force-with-lease` still waits for you.

Two kinds of request. What is merely unusual (a command the reviewer
questioned, an edit outside the workspace) goes to the room's lead, who answers
it with `room_allow`. Production, secrets and what cannot be undone — the ask
list, a push to `main`/`master`, data sent out with `curl -d`, `scp`/`ssh`,
anything in `us-west-1`, a deploy — wait for you; the lead says in a line
whether it would approve, and the team keeps working meanwhile. `/allow 3 5 7`
answers several at once. The gate works the kind out itself on every retry, so
a lead's approval never counts for a request that is yours.

### Pull requests wake their agent

An agent that opens or babysits a PR calls `room_watch_pr` with its URL and
goes idle. Every 3 minutes (`AI_ROOM_PR_POLL_MS`) the server reads each watched
PR with `gh` and, on a new comment or review, an approval, a conflict with the
base, CI failing or turning green, or a merge or close, posts a message from
`github` to that agent alone, which wakes it. Merged or closed ends the watch.

### Several instances of one agent

Number them: the name picks the CLI, so `claude-2` runs Claude Code as a separate
participant, with its own pane, session and wake.

```bash
ai-room open review --brief "..." --invite claude:3,codex:2 \
  --role claude=implementer --role claude-2=skeptic --role claude-3=security
```

`claude:3` or `"claude*3"` is three instances in total: `claude`, `claude-2`,
`claude-3` (at most 5 of one agent). In zsh an unquoted `*` is a file glob and
fails with `no matches found`: quote it, use `:`, or add
`alias ai-room='noglob ai-room'` to `~/.zshrc`.

`ai-room open` trusts the folder it runs in for Claude Code and Codex (in
`~/.claude.json` and `~/.codex/config.toml`), so no pane stops at "trust this
folder?". Claude's question defaults to "No, exit", which with several claude
panes used to close one of them.

Same model, independent samples: they reach different conclusions, but in one
room they drift toward whoever spoke first. Give each a different `--role` to
keep the views apart. Each instance spends its own tokens; with many panes use
`Ctrl-b z` to zoom one and `Ctrl-b m` to hide the rest.

Defaults for new rooms, in `~/.ai-room/config.json`. `ai-room setup` asks for
them, suggesting the agents and tools it finds installed; the first
`ai-room open` offers it when the file does not exist yet (not now, or don't ask again). By hand:

```json
{ "defaults": { "tools": ["rtk", "graphify"], "convention": "caveman,ponytail" } }
```

Flags given on the command line win; an existing room keeps its own charter.
`"invite": ["claude", "codex", "agy"]` and `"mouse": false` are accepted too.

---

## 3. Inside the workspace

Press `Ctrl-b`, let go, then the key. Holding Ctrl for the second key works
too (`Ctrl-b Ctrl-t` = `Ctrl-b t`). On a Mac it is Ctrl, never Cmd.

| Key | Does |
|---|---|
| `F12` | Leaves the workspace; agents keep running |
| `Ctrl-b d` · `Ctrl-b q` | Same detach |
| `Ctrl-b m` | Menu: show/hide agents, the human (monitor) and files |
| `Ctrl-b t` | Goes to the files tab, and back |
| `Ctrl-b 0` · `Ctrl-b 1` | Agents tab · files tab |
| `Ctrl-b M` | Mouse off/on. On (default): click a pane to focus it, scroll, drag to copy |
| `Ctrl-b arrows` | Moves between panes |
| `Ctrl-b z` | Pane full screen (again to restore) |
| `Ctrl-b x` or `Ctrl-b X` | Closes the room (asks first) |

The files tab is a separate tab (window 1): one Vim, the tree on the left and
the file on the right. With NERDTree installed (any of `~/.vim/bundle`,
`~/.vim/plugged`, `~/.vim/pack/*`, or Neovim's lazy/plugged/packer folders),
the tree is NERDTree, even when your vimrc does not load it: Enter or `o` opens
a file, `I` toggles hidden files (shown by default, so `.ai-room/for-human/`
is there), `m` creates, renames or deletes, and `:Kb` shows the knowledge
vault, `:Project` the project again. Without it the tree is Vim's netrw: Enter
opens, `-` goes up, `%` new file, `d` new folder, `R` renames, `D` deletes,
`:Lexplore` brings the tree back. Either way `:w` saves, `Ctrl-w w` moves
between the two and `:qa` quits. `AI_ROOM_FILES=yazi` brings back yazi, with a
Vim pane beside it; `AI_ROOM_EDITOR` picks another editor.
Copying from a file there: select with the mouse (releasing copies) or `v`/`V`
and `y`; it reaches the system clipboard on macOS, Linux and WSL, and over
SSH through tmux and the terminal.
Copying text out of a pane: drag inside it, and releasing copies to the
clipboard. Without the mouse: `Ctrl-b [`, move to the start, `Space`, move to
the end, `Enter`. For the terminal's own selection across panes, turn the mouse
off with `Ctrl-b M`.

On Windows (WSL), a copy reaches the Windows clipboard through `clip.exe`.
With the mouse on, a right-click goes to tmux instead of pasting: paste with
`Ctrl+Shift+V` in Windows Terminal, and hold `Shift` while dragging to use the
terminal's own selection. To paste an image in `human>`, use `Alt+V` or
`/paste`: Windows Terminal keeps `Ctrl+V` for its own paste, which carries no
image. The image is read from the Windows clipboard.

Pasting in `human>`: `Ctrl+V` pastes anything (text, a screenshot, a copied
file); `Cmd+V` only text, because the terminal itself cannot paste an image.

Closing the terminal window is only a detach: `ai-room attach <room>` gets you back.
Hiding a pane never stops its agent. To stop one for good, use `ai-room remove`:
it leaves the roster (reopening will not relaunch it), is no longer woken, and
the room is told so the others pick up its part.

---

## 4. The `human>` console

| Command | Does |
|---|---|
| text + Enter | Sends a message to the room |
| paste several lines | Becomes a single message |
| `/show` | Lists what is pasted and attached in the draft; Backspace after a token removes it |
| `/clear` | Clears the screen; the room's history and the draft stay |
| `/usage [days]` | Tokens each agent of the room spent, from Claude's and Codex's own logs; for Codex, how much of its plan window it used. `ai-room usage [room] [--days N]` from the shell |
| `/all` | With a lead: toggles between only the lead and every agent |
| `/who` | Agent status (it is also always on the monitor's top border) |
| `/attach <agent>` | Goes to the agent's pane |
| `/panes` · `/hide <x>` · `/show <x>` | Lists, hides and shows panes |
| `/agents` | Live panes and sessions |
| `/remove <agent>` · `/add <agent> [role]` | Takes an agent out · brings one in |
| `/approve` | Approves the lead's plan and launches the team (no plan: launches whoever is waiting) |
| `/allow` · `/allow <n…>` · `/allow all` · `/deny <n…\|all>` | Lists what the gate stopped agents from doing · allows those requests once (`all` asks `/allow all yes` when one of them is production or secrets) · refuses them |
| `@codex …` · `@all …` | A message for one agent · for everyone (plain text goes to the lead) |
| `/add codex sim` | Codex already there: confirms another instance, numbered for you |
| `/detach` | Leaves the workspace |
| `/close yes` | Closes the room |
| `/skills [filter]` | Project, user and plugin skills, with their descriptions |
| `/` + `Tab` | Completes console commands and skill names |
| `/<skill> @agent text` | Asks that agent to run the skill: types `/skill text` (Claude, agy) or `$skill text` (Codex) in its pane |
| `/<skill> text` | Without `@`: asks the room, and whoever fits runs it |
| `/reload` | Restarts this console with the ai-room now on disk (it says when there is a newer one) |
| `/help` · `/quit` | Help · leaves the console |

---

## 5. Attachments

A paste or an attachment lands in the line as a token — `[Pasted #1: 40 lines]`,
`[Image #2]`, `[PDF #3: spec.pdf]` — like in Claude Code and Codex. Move the
cursor around it and keep writing; Backspace right after a token removes it
whole. Enter sends the line as one message, each paste expanded in its place.
`/show` lists the tokens; only the tokens still on the line are sent.

| Command | Does |
|---|---|
| `Ctrl+V`, `Alt+V` or `/paste` | Pastes the clipboard: a screenshot or a copied file is attached, text goes in as a token |
| `/file <path>` | Attaches a file (png, jpeg, gif, webp, pdf, text) |
| drag a file in | Attaches it too |

Limits: 10MB per file, 5 per message. Agents only receive the metadata and open
the file with `room_attachment` when they need it.

---

## Knowledge bases

A knowledge base per company or project — the business, its rules, the
decisions and why they were made, the deploy, the stack — that every room bound
to it starts from. Agents read its index on joining and then only the sections
their task touches, so a large base does not cost every agent all of it. Bind a room with
`--kb <name>` at `open`. Without it, a new room takes the base of the latest
room opened in the same folder, in a folder above it, or in another worktree of
the same repository (never from a folder next to it, nor from your home
folder); with none, the lead asks you which base to use. When a task teaches
something lasting, an agent proposes the section's new text; it lands only when
you approve it. Each time the lead updates the room's summary, ai-room reminds
it to propose what the milestone settled.

| In the console | Does |
|---|---|
| `/kb` | The room's base, its sections and the updates waiting for you |
| `/kb <n>` · `/kb approve <n>` · `/kb reject <n>` | Reads, approves or rejects update #k<n> |
| `/kb all` · `/kb reject all` | Approves · rejects every update waiting in the room's base |
| `/kb use <name>` | Binds the room to a base, new or existing (`none` unbinds) |

The bases live in `~/.ai-room/knowledge.sqlite`, apart from the rooms' messages,
and the web view shows them in its **Base** tab. To read and study them, each
base also has a Markdown copy in `~/.ai-room/kb/<base>/` — an `index.md` and one
file per section — rewritten on every approval and when the server starts. Open
`~/.ai-room/kb` in any editor or as an Obsidian vault. It is read-only: an edit
there is overwritten; change a section through a proposal and `/kb approve`.
Beside the bases, `~/.ai-room/kb/rooms/<room>` links to each room's reports in
its project, as soon as the room has written one, so the editor you keep on the
vault already shows them. They are temporary: the link and the files go when
the room is deleted. `rooms` cannot be a base's name.

## The web view, from the phone

`ai-room serve` also serves the rooms at `http://127.0.0.1:49376`: open rooms,
the lead's feed, sending as the human, requests to allow or deny, the plan to
approve and the reports. It asks for the token `ai-room web` prints.

In a room, paste a screenshot (Ctrl+V), drag a file onto the message box or
use 📎: it goes with the next message as an attachment (up to 5, 10MB each;
png, jpeg, gif, webp, pdf or text). **＋ Nova sala** on the room list creates a
room — name, brief, project folder (a `C:\…` path is read as `/mnt/c/…` under
WSL), agents and an optional knowledge base — by running
`ai-room open <room> --new …` in that folder; the log lands in
`~/.ai-room/logs/web-open-<room>.log`.

| Command | Does |
|---|---|
| `ai-room web` | Shows the address, the token, and the tunnel's address if one runs |
| `ai-room web --tunnel` | Starts a Cloudflare quick tunnel (needs `cloudflared`; no account, no domain) and shows its `https://….trycloudflare.com` address, as a QR code with `qrencode` |
| `ai-room web --stop` | Ends the tunnel |
| `ai-room web --rotate` | Makes a new token and signs every browser out |

Sign in on the phone before leaving: it stays signed in while the address
lives. A restart of the tunnel (a reboot, `--stop`) brings a new address, and
the Mac has to stay awake meanwhile. Only the web view's port is ever
tunnelled; the agents' MCP port has no login.

## 6. Managing rooms

| Command | Does |
|---|---|
| `ai-room rooms [query]` | Lists rooms (JSON, with activity and participants) |
| `ai-room rooms --names` | Names only, one per line (`\| wc -l` counts them) |
| `ai-room who <room>` | Participants and status |
| `ai-room messages <room> [--limit N \| --all]` | History as JSON: the newest 100, the newest N, or all of it |
| `ai-room search <text> [--room R] [--agent A] [--first] [--limit N] [--json]` | Finds text in every room's messages, oldest first: `<room>  <agent>  #<id>  <date>  <snippet>`. `--first` for who said it first (who opened PR #3126); the match is literal and ignores ASCII case |
| `ai-room pane <room> <pane> [show\|hide\|toggle]` | Shows/hides a pane from the shell |
| `ai-room remove <room> <agent>` | Takes one agent out (e.g. it hit its usage limit); the rest keep working |
| `ai-room add <room> <agent> [--role <role>]` | Brings an agent in, or back, with its own pane |
| `ai-room add <room> codex --yes` | Codex already there: opens the next instance (`codex-2`, `codex-3`…) without asking |
| `ai-room close <room>` | Closes the panes; history and charter stay |
| `ai-room delete <room> [<room>...]` | Deletes one or more rooms for good (one confirmation); `--yes` for scripts |
| `ai-room rooms test --names \| xargs -o ai-room delete` | Deletes every room matching the query |

---

### Speak to a room from any terminal

| Command | Does |
|---|---|
| `ai-room say <room> "message"` | Writes in the room as you |
| `ai-room say --all "message"` | Writes in every open room; it answers no question and approves no plan |

Both show the text and the rooms, and ask before sending. Agents cannot run
them. Each room's lead is woken; start with `@all` to call every agent, at the
cost of a turn of each.

### When an agent's plan runs out

At 10% left, ai-room tells the room and names who takes the agent's open work:
someone on another plan first, then the lead. If the plan ends without that
warning, it asks for the handover then. An agent out of quota sleeps until its
reset, and is woken when it is back.

## 7. Agent tools

| Tool | Automatic? | How to use |
|---|---|---|
| **rtk** | Yes (Claude and Codex) | A hook compresses shell command output. `rtk gain` shows the savings |
| **ponytail** | Yes (Claude and Codex) | Minimal code. `/ponytail lite\|full\|ultra\|off`, `/ponytail-review`, `/ponytail-audit`. On agy only through `--convention ponytail` |
| **caveman** | Through the convention | `--convention caveman`: every agent answers tersely |
| **graphify** | No | The agent runs `graphify extract` and `graphify query "..."` when the room declares `--tool graphify` |
| **grill-me** | No | `/grill-me` in a fresh conversation, plan mode off. Interrogates the plan; writes nothing |
| **grill-with-docs** | No | `/grill-with-docs` in the repo. Same interview, writes `CONTEXT.md` and ADRs in `docs/adr/` |

`--tool` only declares a tool in the briefing; it never installs or runs it.
`--convention` puts the rule in every agent's briefing, agy included.

`ai-room doctor` lists which of these are installed and the install command
for each one that is not. Installing plugins and hooks is left to you: it
changes each agent's own configuration.

---

## 8. Storage and cleanup

| Command | Does |
|---|---|
| `ai-room storage` | Size of the database, attachments and logs; the largest rooms |
| `ai-room storage --json` | Same, as JSON |
| `ai-room attachments prune --older-than 30d` | Deletes old attachment files (history keeps the metadata) |
| `ai-room delete <room> [<room>...]` | Deletes whole rooms |
| `ai-room compact` | Shrinks the database after `delete`/`prune` |

To free space: `storage` → `delete` / `prune` → `compact`.
