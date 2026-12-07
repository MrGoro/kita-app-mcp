import json, os, pty, select, subprocess, sys, time

master, slave = pty.openpty()
child = subprocess.Popen([sys.argv[1], sys.argv[2], '--base-url', sys.argv[3], '--session', sys.argv[4]], stdin=slave, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
os.close(slave)
output = b''
terminal = b''
steps = [(b'E-Mail: ', b'live-parent@example.test\n'), (b'Passwort: ', b'live-secret-password\n'), (b'Einmalcode: ', b'654321\n')]
end = time.monotonic() + 15
while time.monotonic() < end and (child.poll() is None or steps):
    ready, _, _ = select.select([master, child.stdout], [], [], .1)
    for stream in ready:
        try: data = os.read(stream if isinstance(stream, int) else stream.fileno(), 65536)
        except OSError: data = b''
        if stream == master: terminal += data
        else: output += data
    if steps and steps[0][0] in output:
        os.write(master, steps.pop(0)[1])
if child.poll() is None:
    child.kill()
stdout, stderr = child.communicate()
os.close(master)
print(json.dumps({'code': child.returncode, 'stdout': (output + stdout).decode(errors='replace'), 'terminal': terminal.decode(errors='replace'), 'stderr': stderr.decode(errors='replace'), 'remaining': len(steps)}))
