"""A stand-in for the browser: follows simd's state on port 28200, with nothing but Python."""
import base64
import json
import os
import socket
import struct
import threading
import time


class Page:
    """Keeps the hello, the newest value of every field, every bead, and counts of what came."""

    def __init__(self, address=("127.0.0.1", 28200), origin=None):
        self.sock = socket.create_connection(address, timeout=20)
        key = base64.b64encode(os.urandom(16)).decode()
        lines = ["GET /state HTTP/1.1", f"Host: {address[0]}:{address[1]}", "Upgrade: websocket",
                 "Connection: Upgrade", f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13"]
        if origin:
            lines.append(f"Origin: {origin}")
        self.sock.sendall("\r\n".join([*lines, "", ""]).encode())
        self.buffer = b""
        while b"\r\n\r\n" not in self.buffer:
            data = self.sock.recv(4096)
            if not data:
                break
            self.buffer += data
        head, _, self.buffer = self.buffer.partition(b"\r\n\r\n")
        self.status = int(head.split(b" ")[1])
        if self.status != 101:
            return
        self.changed = threading.Condition()
        self.hello, self.frame, self.history, self.replies = None, {}, None, {}
        self.beads, self.plate, self.frames, self.next_id = bytearray(), None, 0, 0
        self.problems, self.watchers = [], []
        self.closed = False
        threading.Thread(target=self._run, daemon=True).start()
        self.wait(lambda: self.hello and self.frame)

    def _exactly(self, n):
        while len(self.buffer) < n:
            data = self.sock.recv(1 << 20)
            if not data:
                raise ConnectionError("simd closed the connection")
            self.buffer += data
        out, self.buffer = self.buffer[:n], self.buffer[n:]
        return out

    def _run(self):
        try:
            while True:
                first, length = self._exactly(2)
                if length == 126:
                    length = struct.unpack(">H", self._exactly(2))[0]
                elif length == 127:
                    length = struct.unpack(">Q", self._exactly(8))[0]
                body = self._exactly(length)
                with self.changed:
                    if first & 15 == 1:
                        self._message(json.loads(body))
                    elif first & 15 == 2:
                        self._beads(body)
                    self.changed.notify_all()
        except (OSError, ConnectionError):
            with self.changed:
                self.closed = True
                self.changed.notify_all()

    def _message(self, m):
        kind = m["type"]
        if kind == "hello":
            self.hello = m
        elif kind == "history":
            self.history = m["frames"]
        elif kind == "reply":
            self.replies[m["id"]] = m
        elif kind == "frame":
            if self.frame and m["t"] <= self.frame["t"]:
                self.problems.append(f"time went from {self.frame['t']} to {m['t']}")
            self.frames += 1
            self.frame.update(m)
            if self.plate is not None and self.plate == self.frame["plate"]:
                if len(self.beads) // 32 < m["beads"]:
                    self.problems.append(f"frame counts {m['beads']} beads, {len(self.beads) // 32} came")
            for watch in self.watchers:
                watch(m)

    def _beads(self, body):
        magic, plate, first, count = struct.unpack_from("<4I", body)
        if magic != 0x44414542 or len(body) != 16 + 32 * count:
            self.problems.append("a malformed bead message")
        if plate != self.plate:
            self.plate, self.beads = plate, bytearray()
        if first != len(self.beads) // 32:
            self.problems.append(f"beads from {first}, expected {len(self.beads) // 32}")
        self.beads += body[16:]

    def wait(self, ready, timeout=30):
        with self.changed:
            if not self.changed.wait_for(lambda: ready() or self.closed, timeout) or self.closed:
                raise RuntimeError("simd didn't send what was expected")

    def send(self, message):
        data = json.dumps(message).encode()
        mask = os.urandom(4)
        size = bytes([0x80 | len(data)]) if len(data) < 126 else b"\xfe" + struct.pack(">H", len(data))
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self.sock.sendall(b"\x81" + size + mask + body)

    def command(self, name, /, **arguments):
        """None if it was done, else the reason why not."""
        self.next_id += 1
        me = self.next_id
        self.send({"do": name, "id": me, **arguments})
        self.wait(lambda: me in self.replies)
        reply = self.replies.pop(me)
        return None if reply["ok"] else reply["error"]

    def later(self, seconds=0.1):
        """The newest whole frame, at least this much simulated time from now."""
        until = self.frame["t"] + seconds
        self.wait(lambda: self.frame["t"] >= until)
        with self.changed:
            return json.loads(json.dumps(self.frame))


class TrueHeights:
    """The machine's own idea of what a probe should read.

    Klipper's Z and the machine's differ by a constant once Z is homed. Tap triggers when the
    toolhead has been lifted `trigger` mm, with the nozzle tip on the bed. So the true reading is
    the bed's height, less the trigger travel, in Klipper's terms.
    """

    def __init__(self, page, trigger=1.5):
        self.page, self.trigger, self.beds, self.low = page, trigger, [], None
        page.watchers.append(self._watch)

    def _watch(self, m):
        track = m.get("track")
        for xyz, tap in zip(track["xyz"], track["tap"]) if track else []:
            if tap > 0.5:
                self.low = xyz[2]  # the tip rests on the bed
            elif self.low is not None:
                self.beds.append(self.low)
                self.low = None

    def expected(self, klipper_z):
        """For every touch so far. `klipper_z`: the toolhead's Z, at rest in the air now."""
        time.sleep(0.3)
        offset = klipper_z - self.page.later()["xyz"][2]
        return [bed - self.trigger + offset for bed in self.beds]
