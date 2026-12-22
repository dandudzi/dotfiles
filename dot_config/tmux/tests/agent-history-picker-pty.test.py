#!/usr/bin/env python3
"""Exercise the real tmux/fzf popup in an isolated server, using synthetic transcripts."""
import fcntl
import json
import os
import pathlib
import pty
import re
import select
import sqlite3
import struct
import subprocess
import tempfile
import termios
import time

HELPER = pathlib.Path(__file__).resolve().parents[1] / "scripts/codex-next-waiting.sh"
ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]")


def main():
    with tempfile.TemporaryDirectory(prefix="agent-history-pty-", dir="/tmp") as temp:
        root = pathlib.Path(temp)
        socket = str(root / "tmux.sock")
        env = dict(os.environ, TERM="xterm-256color", FZF_DEFAULT_OPTS="", FZF_DEFAULT_OPTS_FILE="",
                   CODEX_HOME=str(root / "codex"), XDG_DATA_HOME=str(root / "data"),
                   AGENT_ATTENTION_LOCK_PATH=str(root / "lock"), AGENT_ATTENTION_RUNTIME_DIR=str(root / "runtime"),
                   AGENT_ATTENTION_TEST_DISABLE_PROCESS_CHECK="1")
        env.pop("TMUX", None)
        def tmux(*args):
            return subprocess.check_output(["tmux", "-S", socket, *args], env=env, text=True).strip()
        def helper(*args, data=None):
            return subprocess.check_output(["/bin/sh", str(HELPER), *args], env={**env, "TMUX": socket + ",0,0"}, input=data, text=True).strip()
        def message(text):
            return json.dumps({"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}}) + "\n"
        rollout = root / "codex/sessions/rollout-test-thread.jsonl"
        rollout.parent.mkdir(parents=True)
        rollout.write_text(json.dumps({"type": "session_meta", "payload": {"id": "thread"}}) + "\n" + message("ORIGINAL matching transcript amberneedle"))
        database = root / "data/opencode/opencode.db"
        database.parent.mkdir(parents=True)
        db = sqlite3.connect(database)
        db.executescript("CREATE TABLE session_v2(id TEXT PRIMARY KEY); CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT,type TEXT,seq INTEGER,data TEXT); CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,data TEXT); INSERT INTO session_v2 VALUES('tab');")
        db.execute("INSERT INTO session_message VALUES(?,?,?,?,?)", ("msg", "tab", "user", 1, json.dumps({"text": "OpenCode conversation sapphirekeyword"})))
        db.commit(); db.close()
        (root / "bin").mkdir()
        # Native command names let the isolated helper validate the fixture panes.
        source = root / "fixture.c"
        source.write_text("#include <unistd.h>\nint main(void) { sleep(90); return 0; }\n")
        for name in ("codex", "opencode"):
            subprocess.run(["cc", str(source), "-o", str(root / "bin" / name)], check=True)
        tmux("-f", "/dev/null", "new-session", "-d", "-s", "fixture", str(root / "bin/codex") + " 90")
        pid = fd = None
        try:
            tmux("new-window", "-d", "-t", "fixture", str(root / "bin/opencode") + " 90")
            time.sleep(0.2)
            panes = dict(line.split("\t") for line in tmux("list-panes", "-a", "-F", "#{pane_current_command}\t#{pane_id}").splitlines())
            for name, identity, title in (("codex", "thread", "Codex fixture"), ("opencode", "tab", "Open fixture")):
                pane = panes[name]
                helper("--register", pane, "test-owner", "act", name)
                now = int(time.time() * 1000)
                helper("--publish-sessions", pane, "test-owner", "act", "1", data=json.dumps({"selected": identity, "sessions": [{"id": identity, "incarnation": "one", "title": title, "directory": "/fixture", "firstSeenMs": now, "latestActivityMs": now, "working": False, "inputs": []}]}))
            tmux("select-window", "-t", panes["opencode"])
            tmux("bind-key", "-n", "C-S-s", "run-shell", "-b", f"/bin/sh {HELPER} --choose-active #{{q:client_name}}")
            pid, fd = pty.fork()
            if pid == 0:
                fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 140, 0, 0))
                os.execvpe("tmux", ["tmux", "-S", socket, "attach", "-t", "fixture"], env)
            def drain(seconds):
                end = time.monotonic() + seconds
                data = b""
                while time.monotonic() < end:
                    if select.select([fd], [], [], 0.05)[0]:
                        try: data += os.read(fd, 65536)
                        except OSError: break
                return ANSI.sub(b"", data).decode("utf-8", "replace")
            def wait_for(needle, timeout=5):
                end = time.monotonic() + timeout
                data = ""
                while time.monotonic() < end:
                    data += drain(0.15)
                    if re.sub(r"\s+", "", needle) in re.sub(r"\s+", "", data): return data
                raise AssertionError(f"missing screen text {needle!r}: {data[-5000:]!r}")
            drain(0.4)
            client = tmux("list-clients", "-F", "#{client_name}")
            controller = subprocess.Popen(["tmux", "-S", socket, "run-shell", "-b", f"/bin/sh {HELPER} --choose-active {client}"], env=env)
            controller.wait(timeout=3)
            wait_for("Ctrl+F  Find in history")
            os.write(fd, b"Codex")
            drain(0.5)
            os.write(fd, b"\x06")
            wait_for("Ctrl+F  Find by session title")
            drain(0.4)
            os.write(fd, b"amberneedle")
            wait_for("ORIGINAL matching transcript")
            os.write(fd, b"\x15sapphirekeyword")
            wait_for("OpenCode conversation")
            os.write(fd, b"\x15newuniquephrase")
            drain(0.5)
            with rollout.open("a") as file: file.write(message("LIVE newuniquephrase appended"))
            wait_for("LIVE newuniquephrase", timeout=8)
            os.write(fd, b"\x06")
            wait_for("Ctrl+F  Find in history")
            os.write(fd, b"\x06")
            wait_for("LIVE newuniquephrase")
            os.write(fd, b"\x1b")
            drain(0.8)
            assert tmux("display-message", "-p", "-c", client, "#{pane_id}") == panes["opencode"]
            tmux("run-shell", "-b", f"/bin/sh {HELPER} --choose-active {client}")
            wait_for("Ctrl+F  Find in history")
            os.write(fd, b"\x06")
            wait_for("Ctrl+F  Find by session title")
            os.write(fd, b"amberneedle")
            wait_for("ORIGINAL matching transcript")
            os.write(fd, b"\r")
            drain(0.8)
            assert tmux("display-message", "-p", "-c", client, "#{pane_id}") == panes["codex"]
            print("real popup history, preview, refresh, mode restoration, cancellation and selection passed")
        finally:
            subprocess.run(["tmux", "-S", socket, "kill-server"], env=env, stderr=subprocess.DEVNULL, check=False)
            if fd is not None: os.close(fd)
            if pid: os.waitpid(pid, 0)


if __name__ == "__main__":
    main()
