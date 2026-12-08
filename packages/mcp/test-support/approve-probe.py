import json, os, pty, select, subprocess, sys, time

# Drives the real CLI on a real PTY: the terminal is both stdin and stdout,
# stderr stays a pipe. Usage: approve-probe.py <node> <cli.js> <state-dir> <ref> <answer>
# Sends <answer> once the Ja/Nein prompt appears and reports what the terminal
# and the stderr pipe carried.

master, slave = pty.openpty()
child = subprocess.Popen(
    [sys.argv[1], sys.argv[2], "approve", "--ref", sys.argv[4], "--state-dir", sys.argv[3]],
    stdin=slave,
    stdout=slave,
    stderr=subprocess.PIPE,
)
os.close(slave)
answer = sys.argv[5].encode()
sent = False
terminal = b""
end = time.monotonic() + 20
while time.monotonic() < end and child.poll() is None:
    ready, _, _ = select.select([master], [], [], 0.1)
    if master in ready:
        try:
            terminal += os.read(master, 65536)
        except OSError:
            pass
    if not sent and b"Ja/Nein" in terminal:
        os.write(master, answer)
        sent = True
if child.poll() is None:
    child.kill()
child.wait()
# Drain whatever the terminal still carries after the child exited.
while True:
    try:
        data = os.read(master, 65536)
    except OSError:
        break
    if not data:
        break
    terminal += data
stderr = child.stderr.read().decode(errors="replace")
os.close(master)
print(
    json.dumps(
        {
            "code": child.returncode,
            "terminal": terminal.decode(errors="replace"),
            "stderr": stderr,
            "sent": sent,
        }
    )
)
