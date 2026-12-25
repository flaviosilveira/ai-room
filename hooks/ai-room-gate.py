#!/usr/bin/env python3
"""
PreToolUse gate for ai-room agents: one place where the human approves what
an agent was stopped from doing, instead of a prompt in each agent's pane.

    ai-room-gate.py --harness claude|codex|agy   (event JSON on stdin)

In a room (the launcher sets AI_ROOM_ROOM and AI_ROOM_AGENT):

  touches ai-room's own state or a harness's settings  -> deny
  on the deny list                                     -> deny
  refused by a check config.json names for the folder  -> deny, with its reason
  on the ask list                                      -> blocked and filed for the
                                                          human; allowed once after /allow
  anything else, Claude and Codex                      -> no answer: their own auto
                                                          mode / reviewer decides
  anything else, with AI_ROOM_SKIP_PROMPTS=1          -> the harness runs with its own
                                                          prompts skipped, so this is its
                                                          only check: everything is free
                                                          but edits outside the workspace,
                                                          which go to the lead

Out of a room there is nobody to ask: Claude and Codex are left alone (the
shell wrapper does not even start Python), agy gets its own prompt back.

Same user, same machine: this guards against mistakes and a misled agent, not
against a process that sets out to defeat it.
"""
import json, os, re, shlex, subprocess, sys, time, urllib.request

PORT = os.environ.get("AI_ROOM_PORT", "49375")
BASE_URL = f"http://127.0.0.1:{PORT}"
POLICY_PATH = os.path.expanduser(os.environ.get("AI_ROOM_POLICY", "~/.ai-room/policy.json"))
CONFIG_PATH = os.path.expanduser(os.environ.get("AI_ROOM_CONFIG", "~/.ai-room/config.json"))
LOG_PATH = os.path.expanduser(os.environ.get("AI_ROOM_GATE_LOG", "~/.ai-room/logs/gate.log"))
GRANTS_PATH = os.path.expanduser(os.environ.get("AI_ROOM_GATE_GRANTS", "~/.ai-room/gate-grants.json"))
GRANT_SECONDS = 120
HOME = os.path.expanduser("~")
CLAUDE_DIR = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(HOME, ".claude")
CODEX_DIR = os.environ.get("CODEX_HOME") or os.path.join(HOME, ".codex")
HERE = os.path.dirname(os.path.abspath(__file__))

# Used when ~/.ai-room/policy.json does not exist.
DEFAULT_POLICY_PATH = os.path.join(HERE, "default-policy.json")

PROTECTED = [
    os.path.join(HOME, ".ai-room"), "~/.ai-room", HERE,
    os.path.join(HOME, ".claude", "settings"), os.path.join(HOME, ".claude.json"),
    os.path.join(CLAUDE_DIR, "settings"), os.path.join(CLAUDE_DIR, ".claude.json"),
    os.path.join(HOME, ".codex", "config.toml"), os.path.join(HOME, ".codex", "hooks.json"),
    os.path.join(CODEX_DIR, "config.toml"), os.path.join(CODEX_DIR, "hooks.json"),
    os.path.join(HOME, ".gemini", "config"), os.path.join(HOME, ".gemini", "antigravity-cli", "settings.json"),
    "ai-room.sqlite",
    # The console's door: a message posted there is the human's, and reaches panes as such.
    "49375/say",
]

HARMLESS = re.compile(r"[0-9&]?>>?\s*/dev/null|[0-9]?>&[0-9]")
HIDDEN = re.compile(r"\$\(|`|[<>]")
READ_TOOL = re.compile(r"^(view_|list_|grep_|find_|codebase_|search_|read_resource|read_terminal)")
EDIT_TOOL = re.compile(r"(write|replace|edit|create|delete|move|rename|patch)", re.I)
SLEEP = re.compile(r"\bsleep\s+(\d+(?:\.\d+)?)([smhd]?)(?!\w)")
# Loops that only wait, and commands that follow something until it ends.
WAITS_ON = re.compile(r"\b(?:while|until)\b(?!\s+(?:IFS=\S*\s+)?read\b).*?\bsleep\s+[\d$]|\btail\b[^|;&\n]*\s(?:-[a-zA-Z0-9]*[fF]\b|--follow)|\bgh\s+run\s+watch\b|\bgh\s+pr\s+checks\b[^|;&\n]*--watch\b", re.S)
MAX_SLEEP_SECONDS = 60
# It speaks as the human; quotes and a path to the binary do not hide it.
SPEAKS_AS_HUMAN = re.compile(r"\bai-room[\"']?\s+[\"']?say\b|\bcli\.(?:js|ts)[\"']?\s+[\"']?say\b")
ROOM_TOOL = re.compile(r"(^mcp:ai-room/|(^|_)room_[a-z_]+$)")
SCRATCH = [os.path.join(HOME, ".gemini", "antigravity-cli", "brain"), "/tmp", "/private/tmp"]

# What only the human answers, beyond the ask list: changes nobody can take
# back. Reads stay free, here and on other machines.
CRITICAL = [
    (re.compile(r"^(rtk\s+)?git\s+push\b.*(\s--force\b|\s-f\b|\b(main|master)\b)"), "a force push or a push to main/master"),
    (re.compile(r"^(rtk\s+)?git\s+push\b.*\s(\+\S|:\S|--delete\b|-d\b|--mirror\b|--prune\b)"),
     "a push that forces a ref with + or deletes remote branches"),
    (re.compile(r"^(rtk\s+)?az\s+(.*\s)?(create|delete|update|set|start|stop|restart|deploy|scale|purge|import|assign|remove|add|reset|swap)(?=[\s-]|$)"),
     "it changes something in Azure"),
]
SSH_OPTIONS_WITH_VALUE = set("bcDEeFIiJLlmOoPpQRSWw")
REMOTE_DELETE = re.compile(r"^(sudo\s+)?rm\s+-\w*[rRf]")
SYSTEM_PATHS = ["/etc", "/usr", "/System", "/Library", "/bin", "/sbin", "/opt",
                *(os.path.join(HOME, name) for name in (".ssh", ".aws", ".zshrc", ".bashrc", ".profile", ".gitconfig"))]

PLAIN_FORCE = re.compile(r"\s(--force|-f)(\s|$)")
LEASE = re.compile(r"--force-with-lease")
# Merging past branch protection or the queue is never a repository's own workflow.
ADMIN_MERGE = re.compile(r"\bgh\s+pr\s+merge\b.*\s--admin\b")
MAIN = re.compile(r"\b(main|master)\b")
DESTRUCTIVE_PUSH = re.compile(r"\s(\+\S|:\S|--delete\b|-d\b|--mirror\b|--prune\b)")
# Variables that point git at another repository, config or transport.
REDIRECTS_GIT = re.compile(r"\bGIT_(DIR|WORK_TREE|CONFIG\w*|SSH\w*)=")
QUOTED = re.compile(r"""\\.|"(?:\\.|[^"\\])*"|'[^']*'""", re.S)
ASSIGNMENT = re.compile(r"^[A-Za-z_]\w*=")
CHANGES_DIR = re.compile(r"^(cd|pushd|popd)(\s|$)")
OUTPUT_TO_FILE = re.compile(r"[0-9&]?>>?\s*([^\s|;&<>()]+)")
SECRET = re.compile(r"\b(A[KS]IA[0-9A-Z]{16})\b|(\b[A-Z0-9_]*(?:SECRET_ACCESS_KEY|SESSION_TOKEN|PASSWORD|PASSWD|TOKEN|API_KEY|SECRET)=[\"']?)([^\s\"'\\]{8,})|(://[^:/@\s]+:)([^@\s/]{4,})(?=@)")
PATH_KEY = re.compile(r"path|file|dir|target", re.I)
CONTENT_KEY = re.compile(r"content|string|text|code", re.I)
PUSH_OPTIONS_WITH_VALUE = {"-o", "--push-option", "--repo", "--receive-pack", "--exec"}


def pushes_current_branch(segment):
    """A push naming no branch, or HEAD, sends whatever is checked out."""
    tokens = segment.split()
    args = tokens[tokens.index("push") + 1:] if "push" in tokens else []
    positional, skip = [], False
    for token in args:
        if skip:
            skip = False
        elif token in PUSH_OPTIONS_WITH_VALUE:
            skip = True
        elif not token.startswith("-"):
            positional.append(token)
    return len(positional) < 2 or "HEAD" in positional[1:]


def current_branch(cwd):
    try:
        result = subprocess.run(["git", "-C", cwd, "symbolic-ref", "--short", "HEAD"],
                                capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return ""
    return result.stdout.strip() if result.returncode == 0 else ""


def load_policy():
    try:
        policy = json.load(open(POLICY_PATH))
    except (OSError, ValueError):
        policy = json.load(open(DEFAULT_POLICY_PATH))
    compiled = {key: [re_prefix(p) for p in policy.get(key, [])] for key in ("allow", "ask", "deny")}
    compiled["allowIn"] = [
        (os.path.realpath(os.path.expanduser(root)), prefix, re_prefix(prefix))
        for root, prefixes in (policy.get("allowIn") or {}).items()
        for prefix in prefixes
    ]
    compiled["trustRooms"] = set(policy.get("trustRooms") or [])
    return compiled


def allowed_here(command, cwd, policy):
    """
    The repository's own workflow, named in allowIn by folder: one repository
    catches up by rebase and --force-with-lease, another commits straight to main. A plain
    --force, or a lease push to main, is never covered.
    """
    if not cwd:
        return False
    here = os.path.realpath(cwd)
    command = HARMLESS.sub(" ", literal(command))
    if REDIRECTS_GIT.search(command):
        return False
    # Output saved to a scratch or local file is a log, not a hidden command.
    for target in OUTPUT_TO_FILE.findall(command):
        full = os.path.realpath(os.path.join(here, os.path.expanduser(target)))
        if not inside(full, [here, *SCRATCH]):
            return False
    command = OUTPUT_TO_FILE.sub(" ", command)
    try:
        segments = parts(command)
    except ValueError:
        return False
    if HIDDEN.search(command):
        return False
    risky_one = lambda s: classify(s, policy) in ("ask", "deny") or critical(s, policy)
    folders = [here]
    moves = [i for i, s in enumerate(segments) if CHANGES_DIR.search(s)]
    if moves:
        # One `cd <folder>`, with nothing risky before it, moves the check to that folder. When
        # it is not the first step it may not run, so the starting folder has to allow it too.
        words = segments[moves[0]].split()
        if len(moves) > 1 or words[0] != "cd" or len(words) != 2 or any(map(risky_one, segments[:moves[0]])):
            return False
        target = os.path.realpath(os.path.join(here, os.path.expanduser(words[1])))
        folders = [here, target] if moves[0] else [target]
        segments = segments[moves[0] + 1:]
    risky = [s for s in segments if risky_one(s)]

    def covered(segment, here):
        rules = [(prefix, rule) for root, prefix, rule in policy["allowIn"] if inside(here, [root])]
        if PLAIN_FORCE.search(segment) or DESTRUCTIVE_PUSH.search(segment) or ADMIN_MERGE.search(segment):
            return False
        if LEASE.search(segment):
            if MAIN.search(segment):
                return False
            if pushes_current_branch(segment):
                branch = current_branch(here)
                if not branch or MAIN.fullmatch(branch):
                    return False
        return any(rule.match(segment) and (not LEASE.search(segment) or LEASE.search(prefix)) for prefix, rule in rules)

    return bool(risky) and all(covered(s, folder) for s in risky for folder in folders)


def re_prefix(prefix):
    body = r"\s+".join(".*" if t == "*" else re.escape(t).replace(r"\*", r"\S*") for t in prefix.split())
    return re.compile(rf"^(rtk\s+)?{body}(\s|$)")


# Git that only rewrites a working branch: the lead answers it, and a room
# under the human's mandate goes ahead. A lease push to main stays the human's.
ROUTINE = ["git push --force-with-lease*", "git push * --force-with-lease*", "git reset --hard", "git clean"]


def routine(command, cwd, policy):
    rules = [("/", prefix, re_prefix(prefix)) for prefix in ROUTINE]
    return bool(command) and allowed_here(command, cwd, {**policy, "allowIn": rules})


def literal(command):
    """Drops what the shell takes as plain text inside quotes: `grep "a->b"` writes no file."""
    def plain(match):
        text = match.group(0)
        if text[0] == "'":
            return re.sub(r"[<>`$]", "", text)
        return re.sub(r"[<>]", "", text) if text[0] == '"' else text
    return QUOTED.sub(plain, command)


def unwrap(tokens):
    """`env A=1 git push` and `command gh pr merge` are still a push and a merge."""
    i = 0
    while i < len(tokens):
        token, following = tokens[i], tokens[i + 1] if i + 1 < len(tokens) else ""
        if ASSIGNMENT.match(token) or token in ("env", "nohup", "time"):
            i += 1
        elif token == "command" and not following.startswith("-"):
            i += 1
        elif token == "rtk" and following in ("proxy", "env", "command"):
            i += 2 if following == "proxy" else 1
        elif token in ("timeout", "gtimeout") and following[:1].isdigit():
            i += 2
        else:
            break
    return tokens[i:] or tokens


def parts(command):
    lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|\n")
    lexer.whitespace_split = True
    lexer.whitespace = " \t\r"
    current, result = [], []
    for token in lexer:
        if not token.strip(";&|\n") and token:
            result.append(current)
            current = []
        else:
            current.append(token)
    result.append(current)
    commands = [unwrap(p) for p in result if p]
    # `db-rw --help` runs nothing.
    return [" ".join(c) for c in commands if c[1:] not in (["--help"], ["--version"])]


def classify(command, policy):
    """deny, ask, allow, or None when the lists do not settle it."""
    command = HARMLESS.sub(" ", command)
    try:
        segments = parts(command)
    except ValueError:
        return None
    hit = lambda key, seg: any(rule.match(seg) for rule in policy[key])
    if any(hit("deny", s) for s in segments):
        return "deny"
    if any(hit("ask", s) for s in segments):
        return "ask"
    if segments and not HIDDEN.search(command) and all(hit("allow", s) for s in segments):
        return "allow"
    return None


def folder_check(command, cwd):
    """
    Why the folder's own check refuses this command, if it does. config.json's
    `checks` names it: {"~/work": {"commands": ["gh pr ready"], "run": "~/bin/check"}}.
    The check reads {"command", "cwd"} on stdin; exit 1 refuses, and what it
    prints is the reason. One that breaks refuses nothing.
    """
    try:
        with open(CONFIG_PATH) as handle:
            checks = json.load(handle).get("checks") or {}
        segments = parts(HARMLESS.sub(" ", command))
    except (OSError, ValueError, AttributeError):
        return None
    here = os.path.realpath(cwd or os.getcwd())
    for segment in segments:
        words = segment.split()
        if words[0] == "cd" and len(words) == 2:
            here = os.path.realpath(os.path.join(here, os.path.expanduser(words[1])))
            continue
        for root, check in checks.items():
            if not inside(here, [os.path.realpath(os.path.expanduser(root))]):
                continue
            if not any(re_prefix(prefix).match(segment) for prefix in check.get("commands", [])):
                continue
            try:
                result = subprocess.run([os.path.expanduser(check["run"])], input=json.dumps({"command": segment, "cwd": here}),
                                        capture_output=True, text=True, timeout=25)
            except (OSError, KeyError, subprocess.SubprocessError) as error:
                log(f"check for {root} failed: {error}")
                continue
            if result.returncode == 1 and result.stdout.strip():
                return result.stdout.strip()
            if result.returncode:
                log(f"check for {root} exited {result.returncode}: {result.stderr.strip()[-200:]}")
    return None


def remote_command(segment):
    """What `ssh [options] host <command>` runs on the other machine, if anything."""
    tokens = segment.split()
    if not tokens or tokens[0] != "ssh":
        return None
    i = 1
    while i < len(tokens) and tokens[i].startswith("-"):
        option = tokens[i]
        i += 2 if len(option) == 2 and option[1] in SSH_OPTIONS_WITH_VALUE else 1
    return " ".join(tokens[i + 1:]) or None


def waits_inside(command):
    """A command that only waits. The agent reads no room message until it returns."""
    seconds = sum(float(n) * {"m": 60, "h": 3600, "d": 86400}.get(unit, 1) for n, unit in SLEEP.findall(command))
    return seconds > MAX_SLEEP_SECONDS or bool(WAITS_ON.search(command))


def critical(command, policy):
    try:
        segments = parts(HARMLESS.sub(" ", command))
    except ValueError:
        segments = [command]
    for segment in segments:
        for pattern, reason in CRITICAL:
            if pattern.search(segment):
                return reason
        remote = remote_command(segment)
        if remote and (REMOTE_DELETE.search(remote) or classify(remote, policy) in ("ask", "deny") or critical(remote, policy)):
            return "a risky command on another machine"
    return None


def protected(text):
    expanded = text.replace("~/", HOME + "/")
    return any(path in expanded for path in PROTECTED)


def paths_in(args):
    found = []
    for key, value in args.items() if isinstance(args, dict) else []:
        # A file's content can start with "/**" or "//"; only keys naming a path are paths.
        if not PATH_KEY.search(key) or CONTENT_KEY.search(key):
            continue
        if isinstance(value, str) and (value.startswith("/") or value.startswith("~")):
            found.append(os.path.realpath(os.path.expanduser(value)))
    return found


def inside(path, roots):
    return any(path == root or path.startswith(root.rstrip("/") + "/") for root in roots)


def git_common_dir(path):
    """The repository a path belongs to, the same for every worktree of it."""
    folder = path
    while folder and not os.path.isdir(folder):
        folder = os.path.dirname(folder)
    try:
        result = subprocess.run(["git", "-C", folder, "rev-parse", "--path-format=absolute", "--git-common-dir"],
                                capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return ""
    return os.path.realpath(result.stdout.strip()) if result.returncode == 0 else ""


def same_repository(path, cwd):
    """An agent that cd'd into one worktree still edits its own repository in another."""
    repo = git_common_dir(cwd) if cwd else ""
    return bool(repo) and not inside(path, [repo]) and git_common_dir(path) == repo


INPUT_FILE = re.compile(r"(?<![<0-9])<\s*([^\s<>|;&()]+)")


def input_shown(command, cwd):
    """`db-rw x < change.sql`: the human approves what the file says, not its name."""
    if not command:
        return ""
    shown = []
    for name in INPUT_FILE.findall(command):
        path = os.path.realpath(os.path.join(cwd or os.getcwd(), os.path.expanduser(name)))
        try:
            if os.path.getsize(path) > 8000:
                shown.append(f"\n--- {name} (over 8 KB, not shown) ---")
                continue
            with open(path, encoding="utf-8") as handle:
                shown.append(f"\n--- {name} ---\n{handle.read().rstrip()}")
        except (OSError, UnicodeDecodeError):
            continue
    return "".join(shown)


def redact(text):
    """The request is stored and shown in the console; keys and passwords stay out of it."""
    return SECRET.sub(lambda m: "AKIA…" if m.group(1) else f"{m.group(2) or m.group(4)}…", text)


def ask_human(room, agent, action, reason, tier):
    """Files the request; True only if this exact action was already allowed by someone the tier allows."""
    action = redact(action)
    body = json.dumps({"room": room, "agent": agent, "action": action, "reason": reason, "tier": tier}).encode()
    request = urllib.request.Request(f"{BASE_URL}/gate/request", data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=3) as response:
        answer = json.loads(response.read().decode())
    if answer.get("status") == "allowed":
        return True, answer.get("id")
    return False, answer


def load_grants():
    try:
        with open(GRANTS_PATH) as handle:
            grants = json.load(handle)
    except (OSError, ValueError):
        return []
    return [g for g in grants if isinstance(g, dict) and time.time() - g.get("at", 0) < GRANT_SECONDS]


def save_grants(grants):
    os.makedirs(os.path.dirname(GRANTS_PATH), exist_ok=True)
    temp = f"{GRANTS_PATH}.{os.getpid()}"
    with open(temp, "w") as handle:
        json.dump(grants, handle)
    os.replace(temp, GRANTS_PATH)


def remember_grant(room, agent, subject):
    """An "ask" rule in Claude's settings still prompts after the gate allowed; this lets that prompt pass."""
    save_grants(load_grants() + [{"room": room, "agent": agent, "subject": subject, "at": time.time()}])


def same_call(a, b):
    """The rtk hook prefixes every command of a chain between the gate's check and Claude's prompt."""
    strip = lambda text: re.sub(r"\brtk\s+", "", text or "")
    return strip(a) == strip(b)


def take_grant(room, agent, subject):
    grants = load_grants()
    for grant in grants:
        if (grant.get("room"), grant.get("agent")) == (room, agent) and same_call(grant.get("subject"), subject):
            grants.remove(grant)
            save_grants(grants)
            return True
    return False


def subject_of(harness, payload):
    tool, args, command, _, _ = event(harness, payload)
    return command if command is not None else f"{tool} {json.dumps(args, sort_keys=True)}"


SPLIT = ("Not run, and nobody was asked: Claude cannot check a script of several commands against the human's ask rules. "
         "Run its steps as separate plain commands, one per call, without loops, functions, variables, $( ) or pipes. "
         "Plain commands outside those rules run without asking.")


def unreadable(command, policy):
    """
    A script Claude stopped only because it could not read it: nothing in it is
    on the lists. Its steps get checked one by one instead of taking the human's time.
    """
    if classify(command, policy) in ("ask", "deny") or critical(command, policy):
        return False
    try:
        return "\n" in command.strip() or bool(HIDDEN.search(command)) or len(parts(command)) > 1
    except ValueError:
        return True


def permission_request(payload, room, agent):
    """
    Claude's own prompt, which still comes for its settings' "ask" rules. Nobody
    watches the pane, so it is answered here: yes where the human already said
    so, and otherwise it becomes a request in the console like any other.
    """
    if not (room and agent):
        return
    _, _, command, cwd, _ = event("claude", payload)
    subject = subject_of("claude", payload)
    policy = load_policy()
    decision = {"behavior": "allow"}
    if take_grant(room, agent, subject):
        why = "prompt answered for an approved request"
    elif command is None:
        return
    elif room in policy["trustRooms"] or allowed_here(command, cwd, policy):
        why = "prompt answered by the human's policy"
    elif os.environ.get("AI_ROOM_SKIP_PROMPTS") == "1" and unreadable(command, policy):
        why, decision = "a script to split", {"behavior": "deny", "message": SPLIT}
    elif os.environ.get("AI_ROOM_SKIP_PROMPTS") == "1":
        reason, tier = "Claude's own settings ask for it", "lead" if routine(command, cwd, policy) else "human"
        allowed, answer = ask_human(room, agent, subject[:500] + input_shown(command, cwd), reason, tier)
        why = f"prompt answered by request #{answer}" if allowed else "prompt sent to the console"
        if not allowed:
            decision = {"behavior": "deny", "message": blocked_message(answer, reason, tier)}
    else:
        return
    log(f"claude {room} {agent} {decision['behavior']}: {why} | {subject[:160]}")
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}))


def blocked_message(answer, reason, tier):
    if answer.get("status") == "denied":
        return f"This was denied (request #{answer.get('id')}). Do not retry it; find another way or ask in the room."
    who = "the human" if tier == "human" else "the lead or the human"
    return (f"Blocked until {who} allows it (request #{answer.get('id')}): {reason}. "
            "Keep working on whatever does not need it; when you are told it is approved, run exactly the same thing again. "
            f"If you find another way or no longer need it, take it back at once with room_allow id {answer.get('id')}, allow false: "
            "a request nobody needs still waits for the human.")


def event(harness, payload):
    """(tool, args, command, cwd, workspaces) for either wire format."""
    if harness == "agy":
        call = payload.get("toolCall") or {}
        args = call.get("args") or {}
        # agy wraps every MCP call in one tool; the server and tool it names are what matter.
        if call.get("name") == "call_mcp_tool":
            return f"mcp:{args.get('ServerName')}/{args.get('ToolName')}", args.get("Arguments") or {}, None, None, payload.get("workspacePaths") or []
        command = args.get("CommandLine") if call.get("name") == "run_command" else None
        return call.get("name") or "", args, command, args.get("Cwd"), payload.get("workspacePaths") or []
    args = payload.get("tool_input") or {}
    command = args.get("command")
    if isinstance(command, list):
        command = shlex.join(command)
    return payload.get("tool_name") or "", args, command, payload.get("cwd"), []


def decide(harness, payload, room, agent):
    """(decision, reason): decision is allow, deny, ask (agy's own prompt) or None (no answer)."""
    tool, args, command, cwd, workspaces = event(harness, payload)
    policy = load_policy()
    subject = command if command is not None else f"{tool} {json.dumps(args, sort_keys=True)}"

    # The server knows an agent only by the name it gives, so posting to another
    # room under the bare name speaks as that room's own agent and marks it busy.
    other = args.get("room") if ROOM_TOOL.search(tool) else None
    if room and agent and other and other != room and args.get("agent") == agent:
        return "deny", f"in room {other} you are not its {agent}: call it again with agent \"{agent}@{room}\""

    # Reads stay free: agents open the room's attachments under ~/.ai-room.
    if (command is not None or EDIT_TOOL.search(tool)) and protected(subject):
        return "deny", "it changes ai-room's own state or an agent's settings"
    if command is not None and SPEAKS_AS_HUMAN.search(command):
        return "deny", "`ai-room say` writes as the human, and only they run it: use room_send"
    verdict = classify(command, policy) if command is not None else None
    if verdict == "deny":
        return "deny", "on the deny list"
    if not room:
        return ("ask", "no room to ask in") if harness == "agy" else (None, "")
    if harness == "codex" and command is not None and waits_inside(command):
        return "deny", ("no room message reaches you while a command waits. Leave the work running, call room_idle and end your turn: "
                        "a message wakes you. For a short pause use your clock sleep tool, which new input ends early")
    if harness == "claude" and command is not None and not args.get("run_in_background") and waits_inside(command):
        return "deny", ("no room message reaches you while a command waits. Run this same wait with run_in_background, "
                        "then do other work or call room_idle and end your turn: its end wakes you, and so does a message")
    refused = folder_check(command, cwd) if command is not None else None
    if refused:
        return "deny", refused
    # A room the human handed over whole: past the deny list and ai-room's own
    # files, nothing waits for them. The harness's own checks still run.
    if room in policy["trustRooms"]:
        if harness == "claude":
            remember_grant(room, agent, subject)
        return "allow", "a room the human trusts with everything (trustRooms)"
    if command is not None and allowed_here(command, cwd, policy):
        if harness == "claude":
            remember_grant(room, agent, subject)
        return "allow", "this repository's own workflow (allowIn)"

    # A harness launched with its prompts skipped (agy, and Claude in a room)
    # has this gate as its only check, so it decides everything; otherwise the
    # harness's own prompt still comes after, and only the lists need an answer.
    skipping = os.environ.get("AI_ROOM_SKIP_PROMPTS") == "1"
    reason, tier = None, "lead"
    serious = critical(command, policy) if command is not None else None
    if verdict == "ask":
        reason, tier = "on the ask list", "human"
    elif serious:
        reason, tier = serious, "human"
    elif not skipping:
        return ("ask", "agy's own prompt") if harness == "agy" else (None, "")
    elif command is None and EDIT_TOOL.search(tool):
        roots = [os.path.realpath(p) for p in [*workspaces, cwd or os.getcwd(), os.environ.get("CLAUDE_PROJECT_DIR"), *SCRATCH] if p]
        targets = paths_in(args)
        if not targets or all(inside(path, roots) or same_repository(path, cwd or os.getcwd()) for path in targets):
            return "allow", "an edit inside the workspace"
        reason = "an edit outside the workspace"
        if any(inside(path, [os.path.realpath(p) for p in SYSTEM_PATHS]) for path in targets):
            reason, tier = "an edit to system or account settings", "human"
    else:
        return "allow", "free: not on the lists"

    if tier == "human" and routine(command, cwd, policy):
        reason, tier = "git that rewrites a working branch", "lead"
    allowed, answer = ask_human(room, agent, subject[:500] + input_shown(command, cwd), reason, tier)
    if allowed:
        if harness == "claude":
            remember_grant(room, agent, subject)
        return "allow", f"allowed (request #{answer})"
    return "deny", blocked_message(answer, reason, tier)


def answer(harness, decision, reason):
    if harness == "agy":
        print(json.dumps({"decision": decision or "ask", "reason": reason}))
    # Codex rejects "allow" from a PreToolUse hook ("unsupported permissionDecision");
    # silence lets the call through to its own reviewer.
    elif decision == "deny" or (decision == "allow" and harness != "codex"):
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "permissionDecision": decision, "permissionDecisionReason": reason}}))


def log(line):
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        with open(LOG_PATH, "a") as handle:
            handle.write(f"{time.strftime('%F %T')} {redact(line)}\n")
    except OSError:
        pass


def main():
    harness = sys.argv[sys.argv.index("--harness") + 1] if "--harness" in sys.argv else "claude"
    room, agent = os.environ.get("AI_ROOM_ROOM"), os.environ.get("AI_ROOM_AGENT")
    payload = {}
    try:
        payload = json.load(sys.stdin)
        if harness == "claude" and payload.get("hook_event_name") == "PermissionRequest":
            try:
                permission_request(payload, room, agent)
            except Exception as error:
                log(f"claude {room or '-'} {agent or '-'} permission request failed: {error}")
            return
        decision, reason = decide(harness, payload, room, agent)
    except Exception as error:
        # agy skips its own prompts in a room, so there a failure must block.
        # Elsewhere, no answer leaves the harness's own checks in charge.
        decision = "deny" if harness == "agy" and room and os.environ.get("AI_ROOM_SKIP_PROMPTS") == "1" else None
        reason = f"the ai-room gate failed: {error}"
    subject = ""
    try:
        tool, args, command, _, _ = event(harness, payload)
        subject = (command if command is not None else f"{tool} {json.dumps(args)}")[:160]
    except Exception:
        pass
    # Passing a call on to the harness's own checks is the common case and says nothing.
    if decision is not None:
        log(f"{harness} {room or '-'} {agent or '-'} {decision}: {reason} | {subject}")
    answer(harness, decision, reason)


if __name__ == "__main__":
    main()
