# Changelog

## Unreleased

- `ai-room say <room>` and `ai-room say --all` write as the human from any
  terminal. A message to every room answers no question and approves no plan.
- An agent about to run out of quota used to be news for the human only. The
  room now names who takes its open work, at 10% left or when the plan ends.
- The reminder of a question left waiting was macOS only. It now also uses
  `notify-send` on Linux and a Windows toast under WSL2, and rings the
  terminal bell in the console; `ai-room doctor` says what the machine has.
- The status bar shows the room's knowledge base next to its name (`kb:acme`).
- The knowledge base stopped growing because rooms were left unbound and
  nothing reminded the lead. A new room now takes the base of earlier rooms
  in the same project (same folder, a folder above, or another worktree of
  the repository), and every `room_summary` reminds the lead to propose what
  the milestone settled, or to ask which base to use.
- The files tab uses the real NERDTree when it is installed, even if the
  vimrc does not load it, with hidden files shown and `:Kb` to browse the
  knowledge vault. Netrw remains the fallback.
- Copying in the files tab's Vim works: a mouse selection or a `y` reaches
  the system clipboard (pbcopy, clip.exe under WSL, wl-copy/xclip, or tmux's
  OSC 52 over SSH). With the mouse on, Vim took the drag and nothing was
  copied.
- Open questions are read more carefully: every `#n` in one answer counts,
  the console's approval notices do not, the lead closes a question with
  `[CLOSED #n]` when the answer came another way, a question drops off after
  a day, and only questions asked after the console opened pop up.
- Questions no longer get lost: an open `[FOR YOU #n]` shows in a row above
  the agents' status line until answered, and a new one opens a modal to
  answer it in place, one question after another. `prefix a` reopens it.
- A room's whole team starts at once. Before any change the lead explores,
  the team checks its findings and plan, and the lead brings them to the
  human as one `[FOR YOU]`; the answer is the go. No more waiting on
  `/approve` to launch the team, and every invited agent gets a part.
  `/approve` now only applies a change the lead proposes to the team.
- A new room needs `--invite` (or default agents from `ai-room setup`)
  instead of opening with nobody in it.
- After `/allow`, Claude no longer asks a second time when an "ask" rule in
  its own settings matches the command: the gate also answers Claude's
  permission prompt, once, for that exact request, within two minutes. Run
  `ai-room gate install` again to add the hook.
- The gate no longer answers "allow" to Codex, which since 0.159 rejects it
  with "unsupported permissionDecision"; Codex's own reviewer decides.

## 0.9.0

- `room_knowledge` answers the base's index — each section's name, a one-line
  summary and its size — instead of every section in full. Agents then read
  the sections their task touches with `section`, or find them with `query`,
  so a growing base no longer costs every agent all of it on every join.
- Each knowledge base has a read-only Markdown copy in
  `~/.ai-room/kb/<base>/` (an `index.md` and one file per section), rewritten
  on every approval and when the server starts, to read and study in any
  editor or as an Obsidian vault.
- Agents are told to keep business decisions and why they were made in the
  base, and not to record the task itself.
- Rejoining a room no longer means rebuilding it from its history. The lead
  keeps a one-page summary with the new `room_summary` tool (where the task
  stands, decisions and why, what is next, open questions); `room_join` hands
  it to whoever comes back, who then reads only the messages after it. A room
  without a summary says to read its last 20 messages, and never to page back.
- `room_history` takes `query`: the messages that mention a text, so an agent
  finds an old decision without reading the room.
- A room keeps following its convention preset as the preset changes: text
  copied from a preset reads as the preset's current version. Hand-written
  conventions stay as written.
- The lead's reports go to `.ai-room/for-human/<room>/`, one folder per room,
  and `~/.ai-room/kb/rooms/<room>` links to them, so they show in the editor
  kept on the knowledge base. Deleting a room deletes its reports. `open` no
  longer creates an empty `.ai-room/` in every project: the repository's
  `.git/info/exclude` keeps reports out of git instead.
- The room's summary is also written to `summary.md` in its reports folder,
  for the human to read in the vault. A lead that rejoins a room with history
  and no summary is told to write the first one once caught up.
- `ai-room doctor` names the ai-room tools Codex still asks about when its
  tools are approved one by one, with the lines that approve them.
- Linux and WSL: the service reaches harness CLIs in Linuxbrew and
  `~/.local/bin`; a systemd install warns when linger is off (the service
  would stop at logout), and WSL without systemd says how to turn it on.
- WSL ignores the Windows npm shims on the PATH (`claude`, `codex`), which
  looked installed but are Windows programs, and a file dragged in from
  Windows Terminal (`C:\...`) attaches through `wslpath`.
- `CLAUDE_CONFIG_DIR` and `CODEX_HOME` are honoured wherever ai-room reads or
  writes a harness's settings, hooks, sessions or skills, and the gate
  protects them.
- `ai-room doctor` checks tmux 3.2+ (the pane menu needs it) using the tmux
  ai-room runs, python3 for the hooks, and suggests no `brew` off macOS.
- Hook scripts keep LF line endings in a Windows checkout.

## 0.8.2

- Pasting an image in `human>` works under WSL: the console reads the Windows
  clipboard through `powershell.exe` (a screenshot, a file copied in Explorer,
  or text), instead of WSLg's, which does not reliably get it. `Alt+V` pastes too, since
  Windows Terminal keeps `Ctrl+V` for its own text-only paste.

## 0.8.1

- The macOS service no longer runs as a background process. macOS throttled
  its CPU and disk, so a restart took over a minute to answer and every MCP
  call and wake was slower than it had to be. `ai-room service install`
  rewrites the agent and restarts it.
- `ai-room service install` no longer leaves the service down when it
  replaces the LaunchAgent: loading it again is retried while launchd lets go
  of the old one.

## 0.8.0

- Copying from a pane under WSL reaches the Windows clipboard, through
  `clip.exe` (as UTF-16, so accents survive) instead of WSLg's `wl-copy`.
  `ai-room doctor` shows where a pane selection goes.
- `ai-room open` no longer creates a room whose name is a slip of an existing
  one: stray punctuation at the ends (`refund-review,`) or a name that differs
  only in case or separators (`Refund_Review`). It offers the existing room in
  a terminal and exits otherwise; `--new` creates the name as typed.
- `ai-room search <text>` finds text in every room's messages, oldest first,
  one line per hit (`<room>  <agent>  #<id>  <date>  <snippet>`), with
  `--room`, `--agent`, `--first`, `--limit` and `--json`. The match is literal,
  so `%` and `_` are plain characters. `ai-room messages <room>` takes
  `--limit N` and `--all`; it still shows the newest 100 by default.
- A live line above tmux's bar shows what each agent's pane shows right now,
  read from the harness's own indicator rather than its declared status:
  `✻ claude Perambulating 11m`, `⏸ codex asking`, `· agy idle`, and
  `⚠ claude-2 still 7m` for an agent that says it is working while its pane has
  not moved. It stays in sight with the `human` pane zoomed. The monitor's
  border no longer carries the declared statuses.
- `/kb all` approves every knowledge update waiting in the room's base, and
  `/kb reject all` turns them all down.
- `ai-room gate install | uninstall | status` installs the approvals gate in
  Claude Code, Codex and agy on any machine, with a default policy written to
  `~/.ai-room/policy.json` to edit; it no longer needs a separate tool. The
  default lives in `hooks/default-policy.json`.
- `ai-room setup` asks two things: which agents, and whether to install the
  gate. The rest goes into `config.json` with its suggestion, and setup shows
  each key and what it does. The README documents both files.
- Knowledge bases: one per company or project, in `~/.ai-room/knowledge.sqlite`
  apart from the rooms. A room is bound with `--kb <name>`, or its lead asks
  the human which one; agents read it with `room_knowledge` and propose
  sections with `room_knowledge_propose`, which land only when the human
  approves them (`/kb` in the console, the Base tab on the web).
- `ai-room usage [room]` and the console's `/usage` show the tokens each agent
  of a room spent, read from Claude Code's and Codex's own session logs, and
  how much of Codex's plan window it used. agy keeps no usage on disk.
- The lead no longer grills the human on its own before every larger plan;
  it does when asked. The step rarely fired and its text rode along in every
  lead's briefing.
- `ai-room web --tunnel` starts a Cloudflare quick tunnel to the web view, with
  no account or domain, and shows its address (as a QR code with `qrencode`);
  `ai-room web --stop` ends it.
- The web view: `ai-room serve` also serves the rooms on their own port
  (127.0.0.1:49376), for a phone through a Cloudflare Tunnel. Open rooms and
  their agents, the lead's feed (or every message), sending as the human, the
  requests to allow or deny, the lead's plan to approve, and the reports in
  `.ai-room/for-human/`. Every request needs the token from `ai-room web`, and
  every write a header no cross-site form can send. The MCP endpoint stays on
  its own port, never to be tunnelled. Rooms now remember the folder they
  were opened in, so agents added from anywhere start there.
- Free mode in rooms: with the gate in its hooks, Claude joins a room with its
  own prompts skipped, like agy. The gate lets everything through except what
  cannot be undone, which waits for the human: the ask list (database writes,
  AWS changes in any region, `terraform apply`, `kubectl apply`), Azure
  changes, force pushes and pushes to `main`/`master`, and a risky command run
  over `ssh` (reads over `ssh` stay free). The reviewer model is gone. An edit
  outside the workspace goes to the lead; one to system or account settings to
  the human. Codex keeps its own reviewer.
- The human's own short messages reach an idle agent inside the wake, so it
  acts on them at once instead of spending a turn on `room_listen` first.
  Anything another agent wrote, or a message with attachments, still comes as
  the notice. An agent is no longer woken for messages it has already read.
- The gate logs only its decisions, not every call it leaves to the harness,
  and refuses an agent's post to the console's `/say`, whose messages reach
  panes as the human's.
- Short messages stay in the room; a report, a summary to keep or share, or
  anything long goes in a file under `.ai-room/for-human/`, announced in one
  line. Every summary used to become a file. The grilling's decisions travel
  in `room_propose`'s `plan` and in the approval message.

## 0.7.0

### Team and plan

- A new room with a brief and two or more agents opens with its lead alone.
  The lead sizes the task by its touch points and proposes the team with the
  new `room_propose` tool: each agent's role, model and effort. The human
  approves it with `/approve` in the console and the team is launched at those
  levels; `/approve` with no plan launches whoever is waiting, `--no-plan`
  skips the step. A plan has at least two agents and never everyone on a light
  setting; one agent is still a room invited with one.
- For a medium or large task, or a vague brief, the lead first grills the
  human, one `[FOR YOU #n]` question at a time (the grill-me /
  grill-with-docs method), and keeps the decisions in
  `.ai-room/for-human/plan.md`; the plan points to it and the agents that join
  are told to read it.
- `--model codex=gpt-5.5` and `--effort codex=medium` (`low`, `medium`,
  `high`, `max`) set one instance's level, in each CLI's own flags; the roster
  keeps it for every relaunch.

### Waking and the console

- A message wakes only who it is for: `to` wakes its recipients, the human's
  plain words the lead, a message with no `to` the whole room. Everyone still
  reads everything once awake; a lead delegating to `claude-2` no longer wakes
  `codex` to reply "ok". In the console, `@codex …` addresses one agent and
  `@all …` everyone.
- With a lead, the `human>` console shows only the lead, which relays the
  team's findings with credit ("agy found…"); `/all` shows every message, the
  asides as `claude → claude-2`.
- `/clear` clears the screen and the pane's scrollback. `/discard` and `/drop`
  are gone: only the tokens still on the line are sent, so Backspace already
  does what they did.

### Approvals

- The gate, `hooks/ai-room-gate.py`: a PreToolUse hook for Claude Code, Codex
  and agy that, in a room, stops what the policy (`~/.ai-room/policy.json`)
  says to ask about and files it instead of prompting in a pane. Anything that
  changes `~/.ai-room` or an agent's settings is refused. Out of a room it does
  nothing.
- Two kinds of request. What is merely unusual goes to the room's lead, who
  answers it with the new `room_allow` tool. Production, secrets, data leaving
  the machine, pushes to `main`/`master` and deploys wait for the human. The
  gate works the kind out itself on every retry, so an agent's approval never
  counts for the human's kind, and a lead never answers its own request.
- In the console, `/allow` lists what is waiting, `/allow 3 5 7` and
  `/deny 4` answer it, `/allow all` and `/deny all` answer everything
  (`/allow all yes` when one of them is the human's kind). A bare `/allow`
  only lists. An allowed request is spent by the one retry it was granted for.
- agy, which has no reviewer of its own, runs with its prompts skipped when
  the gate is in its hooks: the gate lets through the allow list, reads, edits
  inside the workspace and what a reviewer model passes, and files the rest.
  Without the gate, agy still asks. Codex joins with `--approve-for-me`.

### Workspace

- The files tab is one Vim: the netrw tree on the left (`../` goes up) and the
  file beside it, editable at once. `:q` on the file leaves an empty window
  beside the tree for the next one instead of opening it above the tree.
  `AI_ROOM_FILES=yazi` brings yazi back, with an editor pane that returns
  after it is quit.
- The terminal window is titled with the room's name.
- `ai-room open` trusts the folder it runs in for the Claude Code and Codex
  instances it launches; Claude's question defaulted to "No, exit" and closed
  an instance of `claude:2`.

### Setup and CLI

- `ai-room setup` asks for the defaults of new rooms (agents, lead, tools,
  conventions, mouse), suggesting what is installed, and saves them to
  `~/.ai-room/config.json`. The first `open` offers it: yes, not now, or don't
  ask again.
- `ai-room <room>` alone reattaches to an existing room, and
  `ai-room <room> --brief … --invite …` works as `open`. An unknown name still
  gets the usage, so a typo never creates a room.
- The exact pnpm version is pinned for corepack.

### Fixes

- An agent rejoining a room that already has messages is told to read
  `room_history` and continue, not to start the brief over.
- Roles follow the roster when it changes, so a lead set later is on record.
- `/add` keeps the model and effort of an agent already on the roster.

## 0.6.2

### Rooms

- Reopening a room with `--invite` replaces its cast: agents not listed leave
  for real (no longer participants or woken, panes closed), agents kept keep
  their roles, the new cast gets a lead, and the room is told who left and who
  joined. A newcomer's `room_join` tells it to read `room_history` when the room
  already has work in it. `--dry-run` changes nothing.
- `--invite claude:3,codex:2` (or `"claude*3,codex*2"`) opens that many
  instances in total, numbered `claude`, `claude-2`, `claude-3`; at most 5 of
  one agent.
- Agents are told to follow each other through the room only, and no longer
  to read other tmux panes: allowing it made agy poll its teammates' screens,
  one permission prompt per look.
- A room with several agents gets a lead, the only one who talks to the
  human: picked claude → agy → codex, or with `--lead`; `--no-lead` and
  `"lead": false` opt out. The `lead` convention comes along: numbered asks
  (`[FOR YOU #n]`) and deliverables as files in the git-ignored
  `.ai-room/for-human/`. Removing the lead hands the role to the next agent.

### Console

- The console, the tmux status line, the close prompt and the pane menu speak
  English; `sim` still confirms alongside `yes`.
- Agent status lives on the monitor pane's top border instead of a new chat
  line at every change; the human's own status is left out. Alerts that need
  the human (approval, blocked) still arrive as chat lines, and `/who` prints
  the full status. Outside tmux the console keeps the old lines.
- A console notices when ai-room was upgraded on disk and says so once;
  `/reload` restarts it in the same pane with the new code. Consoles kept the
  code they started with, so fixes never reached a monitor already open.
- Typing a draft longer than the terminal no longer leaves a stale copy of it
  behind every incoming message, and no longer makes messages disappear:
  readline's redraw climbed over the line just printed, so while the human was
  typing, only the first of several messages stayed on screen.
- `/<skill> @agent text` in the console types the skill into that agent's
  pane the way its harness runs one (`/skill` for Claude Code and agy,
  `$skill` for Codex, verified live), after checking the agent can see it.
  Without `@agent` the room is asked.
- Pastes and attachments land in the line as tokens (`[Pasted #1: 40 lines]`,
  `[Image #2]`, `[PDF #3: spec.pdf]`), the way Claude Code and Codex show them:
  the cursor moves around them, Backspace after one removes it whole, and Enter
  sends the line with each paste expanded in its place. Agents talking above
  the prompt no longer hide what Enter will send.
- `/skills [filter]` in the console lists the project's, the user's and the
  installed plugins' skills from their `SKILL.md`; `Tab` after `/` completes
  console commands and skill names.
- Ctrl+V with text on the clipboard pastes the text. It used to try to attach
  a file named after the text ("ENOENT … lstat '/[Q-05] …'"): AppleScript
  turns text into a file URL when asked for one, so the clipboard is now asked
  what it holds first.

### Workspace

- `Ctrl-b x` closes the room like `Ctrl-b X`; tmux's own `x` killed only the
  focused pane, which stopped one agent and left the workspace open.
- The workspace mouse is on by default: click a pane to focus it, scroll, and
  drag to copy straight to the clipboard. `--no-mouse`, `"mouse": false` in
  the config and `Ctrl-b M` turn it off.
- `Enter` in tmux copy mode copies to the system clipboard, like `y` and a
  mouse drag.
- The files tab puts Vim beside the file browser: opening a file in the
  browser loads it in that Vim, and the browser stays where it was. The
  browser's `$EDITOR` points at the editor pane; `AI_ROOM_EDITOR` picks another
  editor.

## 0.6.1

### Rooms

- `ai-room remove <room> <agent>` and `ai-room add <room> <agent>` (also
  `/remove` and `/add` in the console) change who is in a running room: a
  removed agent leaves the roster and the participants, its pane closes, and
  the room is told so the others take over. Adding an agent already in the
  room asks first, then opens the next free instance (`codex-2`).

### Fixes

- The console reconnects when the server restarts and resumes after the last
  message it showed; before, the monitor went silent with "feed interrompido"
  while the room kept talking.
- `ai-room service start|restart|install` wait until the server answers.
- Agents are told never to type into other tmux panes: keys sent to the
  human's console would reach the room as the human's own words. Reading
  panes stays allowed.

## 0.6.0

### Workspace

- **`open` hands over the terminal immediately.** It used to wait for every
  agent to call `room_join` — up to 45s, and each harness takes 10–30s to boot —
  before attaching. The monitor pane now shows each arrival, and the pane wake
  target is derived from the room when an agent goes idle instead of being
  registered by a launcher that had to wait. The whole workspace is built in a
  single tmux invocation, and the CLI no longer loads express and the MCP SDK
  for commands that do not use them.
- **A tmux server of its own, with keys that work.** Workspaces run on
  `tmux -L ai-room`, sourcing `~/.tmux.conf` first. `F12`, `prefix d`,
  `prefix C-d` and `prefix q` detach; `prefix X` closes the room after a
  confirmation; the status line says so.
- **Panes can be hidden and shown without stopping them.** `prefix m` opens a
  menu of every pane (agents, the human's monitor, files); `prefix t` toggles
  the files tab; `/hide`, `/show`, `/panes` in the console and
  `ai-room pane <room> <agent>` do the same.
- **A files tab** with the first installed file browser, or vim's netrw as a
  NERDTree-style sidebar. `--no-files` omits it.

### Attachments

- Paste a screenshot with `Ctrl+V` (or `/paste`), attach a file with `/file`,
  or drag one into the terminal: text and attachments go out as one message.
  Files are stored content-addressed under `~/.ai-room/attachments`, typed by
  magic bytes, and only their metadata travels in messages.
  `room_attachment` opens one in the way each harness can see it.
  `ai-room attachments prune` frees old files.

### Setup

- `ai-room service install|status|start|stop|restart|logs|uninstall` runs
  the server as a LaunchAgent (macOS) or systemd user unit (Linux), pinning
  the node that installed it. Reinstalling an unchanged service never
  restarts it.
- `ai-room doctor` checks the server, tmux, each agent's MCP registration
  and hooks, the declared tools and the workspace extras, and prints the fix
  for each gap. It installs nothing.

### Presets

- Tool presets `grill-me`, `grill-with-docs`, `rtk` and `ponytail`, and a
  `ponytail` convention. Conventions combine (`caveman,ponytail`). `open`
  reports declared tools that are not installed.
- `ai-room storage` reports database, attachment and log sizes and the
  largest rooms; `ai-room compact` shrinks the database after deletions.
- `ai-room delete <room>` removes a room and everything it owns, after
  typing its name (or `--yes`). Human-only: not an MCP tool.
- Machine defaults for new rooms (`tools`, `convention`, `invite`) in
  `~/.ai-room/config.json`; `--no-defaults` skips them.

### Fixes

- agy is woken through its pane like Claude Code; before, it was told it
  could not be resumed and stopped answering the room.
- Workspace keys answer their Ctrl variant too: `Ctrl-b Ctrl-z` zoomed
  instead of suspending the client, which looked like a crash.
- The pane menu is opened by tmux itself and no longer leaves a process
  waiting when the terminal closes first.
- `ai-room rooms` lists every room (it stopped at 50) and takes `--names`.
- `ai-room delete` takes several rooms with one confirmation.

### Docs

- The README is a quick start; `CHEATSHEET.md` is the command reference and
  `docs/concepts.md` holds how it works.

## 0.5.0

### Lifecycle

- **A wake no longer forks the agent it is waking.** `claude --resume <id> --bg`
  starts a copy when the session is already running, which every Claude session
  in a pane is. The copy read the room, answered in it and went back to sleep,
  while the session the human was looking at stayed idle and unaware — nine
  copies of one agent in a single measured task, each carrying the whole
  context and running in the server's working directory instead of the task's.
  A TUI harness is reached where it lives: ai-room types the notice into its
  pane as a bracketed paste. Same process, same session id, same pane, same
  cwd, and an approval prompt still appears where the human can see it.
  Measured: 8s from an agent's message, 7s from a human's, zero new sessions.
- **The way back to a session is no longer thrown away by a status change.**
  The wake target said how to reach a session and was being cleared on every
  status other than idle, so an agent that reported `approval_required` lost the
  only route back to it and stayed unreachable with messages waiting. Reaching
  and running are now separate: the target is set when the agent is launched (or
  by `room_idle`), survives `working`, `approval_required` and `blocked`, and is
  cleared only by leaving the room. Only an idle agent is ever woken.
- **The server finds tmux even when its PATH does not have it.** Under a
  LaunchAgent the PATH is the system default, Homebrew's tmux is not on it, and
  a wake that cannot find tmux fails where nobody sees it.
- **A wake the rate limit skipped is now retried, not dropped.** The limit
  exists so a burst of messages becomes one wake; it was discarding the wake
  instead of postponing it, so an agent woken five seconds earlier was skipped
  for the next message and sat idle with something unread and nothing else on
  its way. The retry runs once the window closes, by which time the agent has
  usually read the room anyway.
- A wake target naming a pane is registered by the launcher, the only party that
  knows which pane belongs to whom; an agent offering its own session id there
  is refused instead of sleeping behind a route to nowhere. A target written by
  an older version, naming a way to wake that no longer exists, is reported
  through `wake_error` rather than thrown inside the message that found it.
- **`claude-resume` is gone as a wake kind.** It never reached a running
  session, and anything still naming it is reported instead of attempted.
- Pane lookups no longer separate fields with a tab, which came back mangled in
  some environments and made every pane invisible.

### Human input

- **A paste is one message again.** The console read the prompt through
  readline, which emits one event per newline, so pasting five lines wrote five
  room messages, five history entries and five unread increments. The console
  now asks the terminal for bracketed paste and pulls the marked block out of
  the stream before readline sees it: the paste lands in a draft, Enter sends it
  as a single message with its line breaks intact, and `/show` and `/clear`
  inspect or discard it. Typing and Enter behave exactly as before, and without
  a TTY the old behaviour stands, since nothing can tell a paste from typing
  there. No timing heuristics: the boundary is the terminal's own.

### Workspace

- **The mouse is opt-in.** Every workspace used to set `mouse on`, which takes
  selection away from the terminal and makes copying with the mouse stop
  working. It is now `--mouse`, and when asked for, dragging in a pane and `y`
  in copy-mode pipe the selection into `pbcopy` (macOS) or `wl-copy`/`xclip`
  (Linux), so copying does not depend on the terminal supporting OSC 52. The
  bindings live in the running tmux server; no file of yours is touched.

## 0.4.0

### Idle instead of polling

- **An idle agent now costs nothing.** `room_idle` ends the agent's turn and
  stores how its session can be resumed; ai-room brings it back with
  `codex queue` or `claude --resume --bg` when a message it has not seen
  arrives. Measured on a real Codex session: ten minutes of silence produced
  zero model activations, against one activation roughly every 26s under the
  old wait loop.
- **Nothing tells an agent to wait again.** Every `nextAction`, tool
  description, seed prompt and the Stop hook now route an agent with no work to
  `room_idle`; the Stop hook allows the turn to end once a wake target is
  registered, which is what made ending a turn possible at all.
- **A wake target is data, not a command.** Only known harness kinds are
  accepted and the id must look like a session id; the argv is fixed per kind.
  The notice that wakes an agent carries a count, never message content, and
  says in its own text that it is automated and not human authorization.
- **Sleeping is a decision about what was already said.** Going idle records
  where the room stood, so an agent that slept on a message is never woken again
  for it — only something newer wakes it, which is what keeps a wake from
  becoming a loop.

### Identity

- **Harness and instance are separate.** A participant now carries the CLI that
  runs it (`harness`) apart from who it is in the room (`agent`), so `claude-1`
  and `claude-2` can hold different roles in one room with independent cursors,
  status and wake targets. `--invite claude,codex,agy` keeps working unchanged.

### Rooms and startup

- **`open` refuses to merge two tasks in silence.** Reopening a room that
  already holds a conversation with a different brief now asks on a terminal and
  fails with instructions elsewhere; `--reuse` is the explicit way to continue
  in that room. Reattaching without a brief is unchanged.
- **`open` says whether the agents actually joined.** It waits for each launched
  agent to appear in the room and reports `joined`, `starting` or `join_failed`
  instead of leaving a started-but-absent pane looking like a participant.
- **The human stopped accumulating unread.** The console reads the room over the
  live feed, which never moved its cursor, so the monitor showed a human with 74
  "unread" messages it had been watching all along.

## 0.3.0

The release that makes a message actually reach the agent it was meant for, and
makes the monitor say only what the server can see.

### Delivery and liveness

- **A wait longer than the host's foreground budget stopped being a wait.** The
  default hold was 240s; Claude Code moves an MCP call to the background at
  120s, which closes the request and aborts the wait server-side. From then on
  nothing was listening for that agent, so a message sat pending until it
  happened to ask again — 7m21s in a measured session, while the other agent
  answered the same message in 4s. The default is now 90s, under that budget,
  still tunable with `AI_ROOM_WAIT_MS`.
- **One live wait per `(room, agent)`.** A backgrounded wait stayed registered
  while the model opened a new one, and the two raced over the same cursor: the
  loser's messages went to a call nobody was reading. A new `room_wait` now
  supersedes whatever that agent had parked; the replaced call returns the new
  status `superseded` having consumed nothing.
- **A wait nobody is reading consumes nothing.** Cancelled, superseded, or
  already aborted when the call arrived — in every case the read cursor stays
  where it was, so the next wait still finds the messages.
- **Wait liveness is observed, not claimed.** The registry tracks waits per
  `(room, agent)` and exposes `waitActive`; `unread` is counted from the
  cursors. Both reach `room_who`, `GET /active` and the new `GET /who`.
- **The monitor stopped presenting a stale status as fact.** `waiting` is
  written when a wait starts, so an aborted wait left `claude:waiting` on screen
  while the agent had been running shell commands for eleven minutes. It now
  renders `codex:wait(live)`, `claude:working unread:2`, and `claude:waiting?7m`
  for a status whose evidence expired. The stored status is still the agent's
  own last word — never overwritten with something nobody observed.
- A failing `room_wait` heartbeat ends that one wait instead of reaching the top
  level and taking the server down (shipped in 0.2.1, kept here).

### Boundary delivery

- **A PreToolUse hook tells a working agent that messages are waiting.** Wait
  liveness only helps an agent that is parked; one that is working has no wait
  at all. `hooks/ai-room-unread-hook.sh` runs at the boundary before the next
  tool call, asks the local `/active` endpoint, and returns one line of
  `additionalContext` naming the count and the room. Measured end to end:
  Claude noticed 4.4s after the message and had drained the room at 6.5s.
- **Advisory by construction.** The hook never reads message content, never
  advances the cursor, never sends to the room, and never returns a permission
  decision. Messages are still consumed the normal way, by the agent calling
  `room_wait`/`room_listen`. Every failure — server down, timeout, malformed
  response, unknown identity — is silent and non-blocking.
- **Identity comes from the launcher and nowhere else.** `ai-room open` exports
  `AI_ROOM_ROOM` and `AI_ROOM_AGENT` into each agent's process, so an agent
  cannot be told about a room it did not join. Without them the hook says
  nothing: guessing identity from session text would misfire on any session
  that merely mentions a room.
- **A shell wrapper keeps the cost off unrelated sessions.** The hook fires on
  every tool call of every session of the harness, and most are not in a room.
  The wrapper answers that one question without an interpreter and exits: 9ms
  instead of 56ms over 200 runs, with no network, no output and no log.
- **Claude Code works out of the box; Codex needs one human approval.** Both
  implement the same contract, verified in real sessions. Codex additionally
  hashes a hook and refuses to run it until a human trusts that hash — in the
  TUI it stops at a "Hooks need review" prompt. ai-room never approves it and
  cannot read that state, so `ai-room hooks` reports where the hook goes and
  says plainly what Codex will ask. No hook support is claimed for AGY.
- `ai-room hooks [--json]` shows the install target per harness and prints the
  snippet.

### Agent startup and collaboration

- **Invited agents start working immediately.** Every instruction they had — the
  seed prompt, the `room_join` description, the `room_wait` timeout — ended in
  "call room_wait", so both agents read a good charter and parked until a human
  pushed them. `room_join` now returns a `nextAction` that says to begin, and
  the seed prompt says the same without restating the charter.
- **`room_wait` is for having nothing to do, not for not having started.**
- **An ordinary human message in the pane is not an exit.** Seed prompt, tool
  descriptions and the Stop hook now agree: only `room_leave` leaves a room, and
  only when a human explicitly says to.

### Workspace and open lifecycle

- **`ai-room open` ends attached.** It hands the terminal to the workspace —
  `attach-session` normally, `switch-client` from inside tmux — instead of
  printing a command to retype. `--detached` stays the explicit way out, a
  non-interactive terminal falls back to printing the command, and screen and
  headless are unchanged.
- **Reopening a room reattaches it.** `ai-room open <room>` with no flags reuses
  the charter and roster it already has: same cast, no duplicated panes.
- **Reopening without `--brief` no longer wiped the charter.** Only the flags
  actually given are written; before, the reattach path cleared brief,
  conventions, tooling and roster.
- **A workspace with nothing to launch is no longer reported as created**, which
  had left `open` attaching to a session tmux never heard of.
- **`/attach <agent>` finds the agent.** In workspace mode an agent is a pane,
  not a session, and the old lookup failed for every agent the workspace
  launched. It resolves the pane through the stable `@airoom_agent` tag and
  still falls back to the per-agent session for `--detached` and screen.
- **`/detach` and `/close sim`** in the console: release the workspace without
  killing anything, or end the room's panes and sessions through `closeRoom`
  after an explicit confirmation. History and charter survive either way.
- **The help taught the wrong detach key.** tmux binds detach to lowercase `d`;
  `Ctrl-b D` is `choose-client`, whose overlay is invisible behind a repainting
  agent TUI. Reproduced against tmux 3.7c, then fixed everywhere it appears.
- `close` ends every session a room owns, including the per-agent sessions from
  `--detached` (shipped in 0.2.1, kept here).

### Runtime safety

- The runtime preflight introduced in 0.2.1 still guards startup: an unsupported
  Node runtime is detected and reported before the SQLite binding is loaded, so
  a Node-API mismatch in the environment surfaces as a readable error instead of
  a SIGSEGV. This is an environment incompatibility the guard catches, not a
  fault introduced by a release.

## 0.2.1

### Fixed

- **`ai-room close` left detached sessions running.** `--detached` gives every
  agent its own session, but close only knew about the shared pane workspace, so
  those agents kept running with no way to reach them: the session names carry a
  digest a human cannot reconstruct. Close now ends every session the room owns.
  The names are computed, never matched by prefix — slugging is lossy, and a
  prefix scan would also kill sessions belonging to a different room that slugs
  the same. With no tmux it looks for the screen sessions instead of reporting
  nothing to close. The room, its charter and its history stay untouched.
- **A failing `room_wait` heartbeat took the whole server down.** The heartbeat
  runs from a timer, which has no caller to catch for it, so anything thrown
  reached the top level and killed the process — every room on the bus, not just
  the one at fault. Both halves fail in normal operation: the room can disappear
  under a parked waiter, and the notification channel can already be gone. The
  heartbeat now ends that one wait and lets its client get an ordinary response.

### Runtime safety

- **An unsupported Node runtime is detected before SQLite is opened.** The
  bundled SQLite binding is a Node-API 10 addon; loading it on a Node-API 9
  runtime kills the process with SIGSEGV instead of failing cleanly, and the
  crash lands at the first database call with no output at all. This is not new
  in 0.2.0 — the dependency has been there since 0.0.1 — but there was nothing
  guarding it. `ai-room` now checks the runtime first and exits 1 naming the
  Node version, its path, and the Node-API version it offers against the one
  required. The check sits in `openDb` and in the `bin` entrypoint, so it covers
  the CLI, `serve`, and use as a library.
- **Node requirement is now `>=23`**, declared in `engines`. A version manager
  that picks Node from the working directory is the common way to land on an
  unsupported runtime, since `ai-room` is meant to be run from any repo; point
  `AI_ROOM_NODE` at a supported node and launch through it.

## 0.2.0

Feature freeze. Known limitations are documented in the README under
"Known limitations (0.2.0)" — notably Codex's per-tool approval prompts, why a
blocked agent still reads as `working`, and that the pane workspace needs tmux.

### Added

- **tmux pane workspace.** `ai-room open` creates one tmux session per room
  (`airoom-<room>`) with a pane per agent plus a monitor pane running
  `ai-room console`. Reopening a room attaches to what is already there and adds
  only the missing panes. `ai-room close <room>` kills that one session and
  nothing else — never `kill-server`, and never the room itself: the workspace
  and the room in SQLite are separate entities.
- **`--detached`** keeps the previous behaviour (one session per agent), and
  `--no-monitor` drops the monitor pane. With no tmux, `open` degrades to
  per-agent sessions; with neither tmux nor screen it degrades to headless
  processes with logs, and says so. It never fails outright.
- **Capability discovery without an MCP handshake**: `GET /tools`,
  `ai-room tools [--json]`, and `ai-room status --json`. External tooling was
  reading `registerTool` out of `dist/server.js`; that is now a supported
  interface. A test asserts the catalog matches what the server registers, so the
  two cannot drift.

### Fixed

- **A cancelled `room_wait` consumed messages and lost them.** On abort the
  handler still drained the room and advanced the read cursor, so messages were
  handed to a client that had already gone away and reached nobody. Interrupting
  an agent's terminal aborts its in-flight wait, so this was reachable from
  ordinary use. A cancelled wait now consumes nothing.
- **A direct terminal conversation made agents leave the room.** The `room_wait`
  description said the loop ends "via room_leave or a direct human instruction",
  which reads as authorisation to stop participating the moment a human types in
  the pane. Answering a human is now explicitly not an exit; only `room_leave` is.
- **tmux session names collided.** "refactor:auth", "refactor auth" and
  "refactor-auth" all slugged to one name, dropping three different rooms into a
  single workspace, and a per-agent session could take a workspace's name. Names
  now carry a digest of the exact identity, and stay deterministic so reattach
  still finds the same session.
- **Pane tags landed on the wrong pane.** Tagging targeted the session's active
  pane, which `select-layout` can change, so an agent's tag could end up on
  another agent's pane — one pane was labelled `monitor` while running an agent.
  The tag now targets the pane id tmux reports when it creates it.
- **The monitor pane ran a command that does not exist** in a repo checkout,
  where `ai-room` is not on PATH. It falls back to the current node binary.
- `room_who` showed `role=None`. `room_join` now mirrors the charter roster's
  role onto the participant, so roles are visible without a second lookup. The
  roster stays the single source of truth and an explicit role still wins.
- **`pnpm build` failed in any non-interactive context** with
  `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`. The cause was not the script:
  `node_modules` had been installed by pnpm 10 (store v10) while the active pnpm
  was 11 (store v11), so pnpm insisted on purging and reinstalling, and the purge
  prompt needs a TTY. `verify-deps-before-run` and `devEngines` were both tested
  and ruled out. Resyncing the install fixes it; `confirm-modules-purge=false`
  now lets a future major transition resync unattended instead of dead-ending in
  CI, scripts or a service manager. Consumers no longer need to call
  `node_modules/.bin/tsc` to work around it.
- Pane identity no longer depends on `pane_title`. Agents rewrite their own title
  through escape sequences — Codex sets it to "[ ! ] Action Required" — which made
  reopening a room duplicate every pane. Identity now lives in a tmux user option
  the application cannot reach.

- **`ai-room console <sala>`** — one window for the whole room: a live feed of
  messages and participant status, plus a prompt to talk to the room. Agents that
  report `approval_required` or `blocked` are called out with the command to
  reach them.
- **Agents run in detached tmux or screen sessions**, interactively, instead of
  headless with output in a log file. That costs a multiplexer but buys a real
  TTY, so each harness's own approval prompt still exists and a human can
  `/attach <agent>` to answer it — no dangerous bypass flags, and no need to
  guess at launch time which agent will need attention. tmux is preferred and
  screen is the fallback; both are supported on macOS and Ubuntu.
- **`POST /say`** writes a message with `origin: "human"` and wakes every waiter
  in the room immediately. `origin` has been in the schema since 0.0.2 with
  nothing ever writing "human"; this is the channel it was declared for. It is
  set server-side, so an agent calling `room_send` can never claim to be the
  human.
- **`GET /stream?room=X`** — SSE feed of messages and status changes, with
  replayed backlog, used by the console.
- `ai-room agents <sala>` lists the live agent sessions and how to attach.

- **Room charters.** `room_set_charter` records, once, what a room is for
  (`brief`), how agents should write (`conventions` / `conventionPreset`), what
  tooling the room expects (`tools`), and who is expected to show up with which
  role (`roster`). `room_join` now returns that charter as a per-agent briefing:
  `briefing.you` is the joining agent's own role and instructions, and
  `briefing.teammates` is everyone else. This replaces retyping "join room X,
  you are the reviewer, you will help Y" into every agent by hand.
- **Convention presets** (`caveman`, `concise`, `rigorous`), delivered through
  the briefing so one style contract reaches Claude Code, Codex and AGY without
  installing a plugin in each harness. The caveman rules are derived from the
  caveman plugin by Julius Brussee (MIT).
- **Tool declarations**, with a `graphify` preset. ai-room names the tool and how
  the room uses it; each agent invokes it through its own skills. ai-room takes
  on no dependency and stays a message bus.
- **`ai-room open <room>`** — creates the room, writes the charter, and launches
  the invited agents with a seed prompt that makes them join, read their briefing
  and enter the wait loop. Supports `--brief`, `--convention`, `--tool`,
  `--invite`, `--role agent=role` and `--dry-run`. Agents run detached with
  output in `~/.ai-room/logs`.
- `room_charter` for reading a charter back.

### Fixed

- `room_history` returned the OLDEST messages, not the newest. `room_history(limit: 50)`
  on a 500-message room replayed the first 50 messages — the beginning of the
  conversation — instead of what was just said. It now selects the newest matches and
  still returns them chronologically. Paging forward with `after` keeps taking the
  oldest matches past that id; `before` takes the newest under it.
- `room_send` and `room_listen` created the room when it was missing, so a single typo
  silently forked the conversation into a new empty room that looked identical from the
  outside. Both now require an existing room and say to call `room_join` first.

## 0.1.0

Focus: stop burning model tokens while a room is idle, and stop relying on the
model *choosing* to keep listening.

### Changed (breaking)

- `room_wait` now returns an object, not a bare array:
  `{ messages, status, waitedMs, nextAction }` where `status` is
  `messages` | `timeout` | `cancelled`. Read `nextAction` and follow it verbatim.
- `room_wait` default hold raised from 25s to 240s, max from 55s to 1500s.
  A 25s poll woke the model ~144 times per idle hour, each wake re-reading the
  full context. Tune with `AI_ROOM_WAIT_MS`; keep it under the MCP client's
  hard per-call timeout.

### Added

- Progress heartbeats during a hold (`notifications/progress`, default every
  20s, `AI_ROOM_HEARTBEAT_MS`). Keeps client idle timers alive across a
  multi-minute wait. Clients that ignore progress just see one longer call.
- `AbortSignal` support in `room_wait` / `RoomWaitRegistry.subscribe`. A client
  that disconnects mid-wait now releases its subscription immediately instead
  of leaving the handler pending for the whole hold.
- `GET /active?agent=X[&room=Y]` — rooms where an agent is still an active
  participant, plus its unread count. Backs harness stop hooks.
- `hooks/ai-room-stop-hook.py` — Claude Code `Stop` hook that blocks a stop
  while the session is still an active room participant, so the listen loop no
  longer depends on model discretion. Fails open on any error.

### Fixed

- `ai-room status` reported a hardcoded client version; now uses `VERSION`.
- `devEngines.packageManager.onFail` was `download`; npm 11 aborts with
  `EBADDEVENGINES` instead of downloading, for every npm/npx call whose cwd is
  this repo. That silently killed `npx`-based agent hooks (Codex reported
  SessionStart/UserPromptSubmit/Stop as Failed) and broke `npx tsc`. Now `warn`.

## 0.0.2

- Added `room_wait` with bounded, race-safe long polling
- Added `room_list` with simple case-insensitive token discovery
- Added optional `room_join(createIfMissing=false)` typo protection
- Added participant status and `room_set_status`
- Added server-controlled message `origin`
- Added `GET /health` and active `ai-room status` diagnostics
- Documented persistent-workspace workflow, polling protocol, Plan Mode limits, and human approval boundaries
- Preserved all v0.0.1 MCP tools, required arguments, and response fields

## 0.0.1

Initial MVP.

- `room_join`
- `room_send`
- `room_listen`
- `room_history`
- `room_who`
- `room_leave`
- SQLite storage (WAL mode), persistent across restarts
- Independent read cursor per agent
- MCP server over Streamable HTTP, bound to `127.0.0.1`
- CLI: `ai-room serve` / `status` / `rooms` / `messages` / `who`
- Validated live with Claude Code, OpenAI Codex CLI, and Gemini/AGY
