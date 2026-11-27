import json
import subprocess
import sys
import time

conversation = sys.argv[1] if len(sys.argv) > 1 else "e163e957-3339-4481-a60f-5330e1135cae"
message = sys.argv[2] if len(sys.argv) > 2 else "Reply with exactly: stream probe ok"
timeout = float(sys.argv[3]) if len(sys.argv) > 3 else 180.0

process = subprocess.Popen(
    [
        "/usr/local/bin/agy",
        "--conversation",
        conversation,
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
    ],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    bufsize=1,
    cwd="/home/ldl/nav_agent",
)
process.stdin.write(json.dumps({"event": "user", "message": {"content": message}}) + "\n")
process.stdin.flush()

started = time.time()
count = 0
while time.time() - started < timeout:
    line = process.stdout.readline()
    if not line:
        break
    count += 1
    print(line.rstrip()[:4000])
    try:
        parsed = json.loads(line)
    except Exception:
        continue
    if parsed.get("event") == "result":
        break

process.terminate()
print("---STDERR---")
print(process.stderr.read()[:4000])
print("---LINES---", count)
