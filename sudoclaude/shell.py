"""Runs shell commands for Claude on the user's real session and returns what they
printed. Commands that could do real damage, reach for secrets or loosen SudoClaude's
own approvals stop for a yes on the desktop first, and every command lands in an
audit log the user can read."""
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import threading
import time
import uuid

from .policy import CONFIG_PATH, RUNTIME

STATE_DIR = os.path.join(os.environ.get("XDG_STATE_HOME") or
                         os.path.expanduser("~/.local/state"), "sudoclaude")
AUDIT_LOG = os.path.join(STATE_DIR, "shell.log")
JOBS_DIR = os.path.join(RUNTIME, "sudoclaude-jobs")
HOME = os.path.expanduser("~")

MAX_OUT = 30000
DEFAULT_TIMEOUT = 120
MAX_TIMEOUT = 600

ROOT_CMDS = {"sudo", "pkexec", "doas", "run0", "su"}
WRAPPERS = {"exec", "command", "nohup", "time", "nice", "ionice", "env", "builtin",
            "stdbuf", "timeout", "setsid", "unbuffer", "flock", "chronic", "xargs"}
DISK_CMDS = {"mkfs", "wipefs", "fdisk", "sfdisk", "cfdisk", "gdisk", "sgdisk", "parted",
             "shred", "blkdiscard", "cryptsetup", "mkswap", "zpool", "btrfs-convert"}
POWER_CMDS = {"poweroff", "reboot", "shutdown", "halt"}
SHELLS = {"sh", "bash", "zsh", "fish", "dash", "ksh", "python", "python3", "perl", "ruby",
          "node", "eval", "source", "."}
SECRET_PATHS = [
    r"\.ssh/", r"\.gnupg", r"\.local/share/keyrings", r"\.password-store",
    r"kwalletd?", r"\.pki/", r"Login\W{0,2}Data", r"Cookies\b", r"key4\.db", r"logins\.json",
    r"\.config/gh/hosts\.yml", r"\.git-credentials", r"\.netrc", r"\.aws/credentials",
    r"\.config/Claude/", r"\.claude/\.credentials", r"/etc/shadow", r"\.docker/config\.json",
]
GUARD_PATHS = [re.escape(CONFIG_PATH), r"\.config/sudoclaude/config\.json",
               r"\.local/state/sudoclaude/shell\.log", r"sudoclaude/policy\.py",
               r"sudoclaude/shell\.py"]
WRITES = r">|\btee\b|\bsed\b[^|;]*\s-i|\b(mv|cp|rm|ln|truncate|chmod|chattr|patch|install)\b|" \
    r"\bgit\s+(checkout|restore|apply|am|reset|stash)\b|\bpython3?\b|\bperl\b|\bjq\b.*>"
SPLIT = re.compile(r"\|\||&&|[;|&\n]|\$\(|`|\(|\)")


def _segments(cmd):
    for part in SPLIT.split(cmd):
        part = part.strip()
        if not part:
            continue
        try:
            words = shlex.split(part, comments=True)
        except ValueError:
            words = part.split()
        while words and (re.match(r"^\w+=", words[0]) or words[0] in WRAPPERS):
            wrapper = words[0] in WRAPPERS
            words = words[1:]
            while wrapper and words and (words[0].startswith("-") or
                                         re.match(r"^\d+(\.\d+)?[smhd]?$", words[0])):
                words = words[1:]
        if words:
            yield os.path.basename(words[0]), words


def _expand(p):
    p = p.replace("${HOME}", HOME).replace("$HOME", HOME)
    return os.path.normpath(os.path.expanduser(p)) if p else p


def _broad(path, cwd):
    p = _expand(path)
    if not os.path.isabs(p):
        p = os.path.normpath(os.path.join(cwd, p))
    p = p.rstrip("*").rstrip("/") or "/"
    if p in ("/", HOME):
        return True
    if p.count("/") <= 2 and not p.startswith(HOME + "/"):
        return True  # /usr, /etc, /home/someone
    return os.path.dirname(p) == HOME  # ~/Documents, ~/.config


def assess(cmd, cwd):
    """Reasons this command needs a yes from the user; empty if it can just run."""
    why = []
    for name, words in _segments(cmd):
        args = words[1:]
        flags = "".join(a.lstrip("-") for a in args if a.startswith("-") and not a.startswith("--"))
        if name in ROOT_CMDS:
            why.append("runs as root")
        elif name.split(".")[0] in DISK_CMDS:
            why.append("can wipe or repartition disks")
        elif name == "dd" and any(a.startswith("of=/dev/") for a in args):
            why.append("writes straight to a device")
        elif name in POWER_CMDS or (name == "systemctl" and
                                    {"poweroff", "reboot", "halt", "kexec", "suspend",
                                     "hibernate"} & set(args)):
            why.append("powers off or restarts the computer")
        elif name == "loginctl" and {"terminate-session", "terminate-user", "kill-session",
                                     "kill-user"} & set(args):
            why.append("ends the login session")
        elif name in ("pkill", "killall") and any(
                re.match(r"(?i)^(hyprland|systemd|gnome-shell|kwin.*|plasmashell|claude)$", a)
                for a in args):
            why.append("kills the desktop session or Claude")
        elif name == "hyprctl" and "dispatch" in args and "exit" in args:
            why.append("logs out of Hyprland")
        elif name in ("rm", "rmdir") and ("r" in flags.lower() or "--recursive" in args):
            targets = [a for a in args if not a.startswith("-")]
            if not targets or any(_broad(t, cwd) for t in targets):
                why.append("deletes your home folder, a whole folder directly in it, or a system folder")
        elif name in ("chmod", "chown", "chgrp") and ("R" in flags or "--recursive" in args):
            targets = [a for a in args[1:] if not a.startswith("-")]
            if any(_broad(t, cwd) for t in targets):
                why.append("changes permissions across a top-level folder")
        elif name == "git" and "push" in args and (
                "-f" in args or any(a.startswith("--force") for a in args) or
                any(a.startswith("+") for a in args)):
            why.append("force-pushes, which can erase history on the remote")
        elif name == "git" and "clean" in args and "f" in flags and _broad(cwd, "/"):
            why.append("deletes untracked files across a top-level folder")
        elif name == "find" and ("-delete" in args or "-exec" in args and "rm" in args) and \
                not {"-name", "-iname", "-path", "-ipath", "-regex", "-newer", "-mtime",
                     "-mmin", "-size", "-empty"} & set(args) and \
                any(_broad(a, cwd) for a in args[:3] if not a.startswith("-")):
            why.append("deletes files across a top-level folder")
        elif name in ("crontab",) and "-r" in args:
            why.append("deletes every cron job")
    if re.search(r"\|\s*(sudo\s+)?(ba|z|da|fi)?sh\b|\|\s*source\b", cmd):
        why.append("pipes downloaded or decoded text into a shell")
    if re.search(r">\s*/dev/(sd|nvme|mmcblk|vd|hd)", cmd):
        why.append("writes straight to a disk")
    if re.search(r":\s*\(\s*\)\s*\{.*:\s*\|\s*:", cmd):
        why.append("fork bomb")
    for pat in SECRET_PATHS:
        if re.search(pat, cmd):
            why.append("touches passwords, keys or login tokens")
            break
    if any(re.search(p, cmd) for p in GUARD_PATHS) and re.search(WRITES, cmd):
        why.append("changes SudoClaude's own safety settings, code or audit log")
    if re.search(r"\b(wtype|ydotool|xdotool|dotool|wlrctl)\b|hyprctl\s+dispatch\s+"
                 r"(sendshortcut|sendkeystate|pass)\b", cmd):
        why.append("sends fake keyboard or mouse input, which could answer approval dialogs")
    return list(dict.fromkeys(why))


def confirm(cmd, cwd, reasons, timeout=120):
    """One desktop dialog for a risky command. Only a person at the screen can say yes."""
    shown = cmd if len(cmd) <= 900 else cmd[:900] + " …"
    body = ("Claude wants to run this command:\n\n" + shown + f"\n\nIn: {cwd}\n\n" +
            "\n".join(f"⚠ {r[0].upper() + r[1:]}" for r in reasons))
    z = shutil.which("zenity")
    if z:
        r = subprocess.run([z, "--question", "--title", "Let Claude run this?", "--text", body,
                            "--no-markup", "--width", "560", "--icon-name", "dialog-warning",
                            "--ok-label", "Run it", "--cancel-label", "Don't run",
                            "--default-cancel", f"--timeout={timeout}"],
                           capture_output=True, text=True)
        return r.returncode == 0
    k = shutil.which("kdialog")
    if k:
        try:
            r = subprocess.run([k, "--title", "Let Claude run this?", "--warningyesno", body,
                                "--yes-label", "Run it", "--no-label", "Don't run"],
                               capture_output=True, timeout=timeout)
            return r.returncode == 0
        except subprocess.TimeoutExpired:
            return False
    return False


def audit(entry):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        if os.path.exists(AUDIT_LOG) and os.path.getsize(AUDIT_LOG) > 5_000_000:
            os.replace(AUDIT_LOG, AUDIT_LOG + ".1")
        entry = {"time": time.strftime("%Y-%m-%d %H:%M:%S"), **entry}
        with open(AUDIT_LOG, "a") as f:
            f.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError:
        pass


def _clip(s):
    if len(s) <= MAX_OUT:
        return s
    head, tail = s[:MAX_OUT * 2 // 3], s[-MAX_OUT // 3:]
    return f"{head}\n... ({len(s) - len(head) - len(tail)} chars cut; " \
           f"filter the output or redirect it to a file) ...\n{tail}"


def _env():
    env = dict(os.environ)
    for k in ("PYTHONPATH", "PYTHONHOME", "QT_QPA_PLATFORM", "GDK_BACKEND"):
        env.pop(k, None)
    env.setdefault("HOME", HOME)
    env["SUDOCLAUDE_SHELL"] = "1"
    return env


def _kill(proc):
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=3)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            pass


class Shell:
    def __init__(self, policy):
        self.policy = policy
        self.jobs = {}
        self._lock = threading.Lock()

    def _gate(self, cmd, cwd):
        if self.policy.aborted_at and time.time() - self.policy.aborted_at < 20:
            raise InterruptedError("The user just stopped Claude (Esc or Stop). Ask them "
                                   "before running anything else.")
        self.policy.require_soft("__launch__", cmd)
        reasons = assess(cmd, cwd)
        if not reasons or self.policy.cfg.get("approvals") == "off":
            return reasons, "ran"
        if not confirm(cmd, cwd, reasons):
            audit({"cwd": cwd, "command": cmd, "result": "declined", "why": reasons})
            raise PermissionError(
                "The user didn't approve this command on the desktop (" + "; ".join(reasons) +
                "). If it's really needed, explain why in chat and ask them to approve it "
                "or run it themselves.")
        return reasons, "approved"

    def run(self, cmd, cwd=None, timeout=None, stdin=None, background=False):
        cmd = (cmd or "").strip()
        if not cmd:
            raise ValueError("command is required")
        cwd = _expand(cwd or HOME)
        if not os.path.isdir(cwd):
            raise ValueError(f"no such folder: {cwd}")
        reasons, verdict = self._gate(cmd, cwd)
        if background:
            return self._start_job(cmd, cwd, stdin, reasons, verdict)
        timeout = max(1, min(int(timeout or DEFAULT_TIMEOUT), MAX_TIMEOUT))
        t0 = time.monotonic()
        proc = subprocess.Popen(["bash", "-c", cmd], cwd=cwd, env=_env(),
                                stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                start_new_session=True)
        timed_out = False
        try:
            out, err = proc.communicate(stdin.encode() if stdin is not None else None,
                                        timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill(proc)
            out, err = proc.communicate()
        ms = round((time.monotonic() - t0) * 1000)
        code = proc.returncode
        audit({"cwd": cwd, "command": cmd, "result": verdict, "exit": code, "ms": ms,
               **({"why": reasons} if reasons else {}),
               **({"timed_out": True} if timed_out else {})})
        res = {"exit_code": code, "ms": ms}
        if timed_out:
            res["timed_out"] = f"killed after {timeout}s; use background=true for long jobs"
        res["stdout"] = _clip(out.decode(errors="replace"))
        if err:
            res["stderr"] = _clip(err.decode(errors="replace"))
        return res

    def _start_job(self, cmd, cwd, stdin, reasons, verdict):
        os.makedirs(JOBS_DIR, exist_ok=True)
        jid = uuid.uuid4().hex[:8]
        logp = os.path.join(JOBS_DIR, f"{jid}.log")
        logf = open(logp, "wb")
        proc = subprocess.Popen(["bash", "-c", cmd], cwd=cwd, env=_env(),
                                stdin=subprocess.PIPE if stdin is not None else subprocess.DEVNULL,
                                stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)
        if stdin is not None:
            try:
                proc.stdin.write(stdin.encode())
                proc.stdin.close()
            except OSError:
                pass
        logf.close()
        with self._lock:
            self.jobs[jid] = {"proc": proc, "cmd": cmd, "cwd": cwd, "log": logp,
                              "started": time.time(), "audited": False}
        audit({"cwd": cwd, "command": cmd, "result": verdict, "job": jid,
               **({"why": reasons} if reasons else {})})
        return {"job": jid, "pid": proc.pid, "log": logp,
                "note": "running in the background; check it with action=job"}

    def _job(self, jid):
        j = self.jobs.get(jid or "")
        if not j:
            raise ValueError(f"no job {jid!r}; running jobs: {list(self.jobs) or 'none'}")
        return j

    def job(self, jid, tail=4000):
        j = self._job(jid)
        code = j["proc"].poll()
        try:
            with open(j["log"], "rb") as f:
                f.seek(0, 2)
                size = f.tell()
                f.seek(max(0, size - int(tail)))
                out = f.read().decode(errors="replace")
        except OSError:
            out, size = "", 0
        if code is not None and not j["audited"]:
            j["audited"] = True
            audit({"job": jid, "result": "finished", "exit": code,
                   "ms": round((time.time() - j["started"]) * 1000)})
        return {"job": jid, "command": j["cmd"][:200],
                "running": code is None, "exit_code": code,
                "seconds": round(time.time() - j["started"]),
                "output_bytes": size, "output_tail": out}

    def kill(self, jid):
        j = self._job(jid)
        if j["proc"].poll() is None:
            _kill(j["proc"])
        audit({"job": jid, "result": "killed"})
        return self.job(jid)

    def list(self):
        return [{"job": k, "command": v["cmd"][:120], "running": v["proc"].poll() is None,
                 "exit_code": v["proc"].poll()} for k, v in self.jobs.items()]

    def cleanup(self):
        for j in self.jobs.values():
            if j["proc"].poll() is None:
                _kill(j["proc"])
