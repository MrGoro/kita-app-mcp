import json, os, pty, select, subprocess, sys, time

# Drives the real CLI on a real PTY: stdin is the terminal, stdout/stderr are
# pipes. Usage: approve-probe.py <node> <cli.js> <state-dir> <ref> <answer>
# Sends <answer> once the Ja/Nein prompt appears and reports what the terminal
# and the pipes carried.

master, slave = pty.openpty()
child = subprocess.Popen(
    [sys.argv[1], sys.argv[2], "approve", "--ref", sys.argv[4], "--state-dir", sys.argv[3]],
    stdin=slave,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
os.close(slave)
answer = sys.argv[5].encode()
sent = False
output = b""
terminal = b""
end = time.monotonic() + 20
while time.monotonic() < end and child.poll() is None:
    ready, _, _ = select.select([master, child.stdout], [], [], 0.1)
    for stream in ready:
        fd = stream if isinstance(stream, int) else stream.fileno()
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        if stream == master or fd == master:
            terminal += data
        else:
            output += data
    if not sent and b"Ja/Nein" in output:
        os.write(master, answer)
        sent = True
if child.poll() is None:
    child.kill()
stdout, stderr = child.communicate()
os.close(master)
print(
    json.dumps(
        {
            "code": child.returncode,
            "stdout": (output + stdout).decode(errors="replace"),
            "terminal": terminal.decode(errors="replace"),
            "stderr": stderr.decode(errors="replace"),
            "sent": sent,
        }
    )
)