import base64
import json
import os
import struct
import sys
import threading

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "connector"))
import agent  # noqa: E402

lock = threading.Lock()
out = sys.stdout
sys.stdout = sys.stderr


def emit(row):
    with lock:
        out.write(json.dumps(row) + "\n")
        out.flush()


class Ws:
    def send_binary(self, data):
        emit({"binary": base64.b64encode(data).decode("ascii")})

    def send_text(self, text):
        emit({"text": text})


conn = agent.Connection.__new__(agent.Connection)
conn.cfg = {}
conn.allowed = {"manage": True, "vms": True, "containers": True}
conn.channels = {}
conn.ws = Ws()
conn.pkg = None

for line in sys.stdin:
    row = json.loads(line)
    if "binary" in row:
        data = base64.b64decode(row["binary"])
        ch = conn.channels.get(struct.unpack(">I", data[:4])[0])
        if ch:
            ch.write(data[4:])
        continue
    msg = json.loads(row["text"])
    if msg.get("op") in ("open", "ack", "commit", "close", "call"):
        conn.handle(msg)
