"""Follow what `simd` tells the browser, one frame at a time, and send it the page's commands."""

import base64
import json
import os
import socket
import threading
import time


class State(threading.Thread):
    """Keeps every text frame's parts that a test asks for, with the time each arrived."""

    def __init__(self, port: int, keep: tuple[str, ...]):
        super().__init__(daemon=True)
        self.port, self.keep = port, keep
        self.frames: list[tuple[float, dict]] = []
        self.problem = None
        self.socket: socket.socket | None = None
        self.replies: dict[int, dict] = {}

    def run(self) -> None:
        try:
            self.follow()
        except OSError as e:
            self.problem = str(e)

    def follow(self) -> None:
        with socket.create_connection(("127.0.0.1", self.port), 10) as s:
            key = base64.b64encode(os.urandom(16)).decode()
            s.sendall(f"GET /state HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nUpgrade: websocket\r\n"
                      f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                      "Sec-WebSocket-Version: 13\r\n\r\n".encode())  # fmt: skip
            stream = s.makefile("rb")
            if b"101" not in stream.readline():
                raise OSError("simd refused the state stream")
            while stream.readline() not in (b"\r\n", b""):
                pass
            self.socket = s
            while head := stream.read(2):
                size = head[1] & 127
                if size > 125:
                    size = int.from_bytes(stream.read({126: 2, 127: 8}[size]), "big")
                data = stream.read(size)
                if head[0] & 15 == 1:
                    frame = json.loads(data)
                    if frame.get("type") == "reply":
                        self.replies[frame["id"]] = frame
                    if any(k in frame for k in self.keep):
                        kept = {k: frame[k] for k in (*self.keep, "t") if k in frame}
                        self.frames.append((time.time(), kept))

    def at(self, when: float) -> dict:
        """The newest frame at that time."""
        return next(f for t, f in reversed(self.frames) if t <= when)

    def command(self, do: str, **more) -> None:
        """What a click in the page does. Raises ValueError with simd's reason if it refuses."""
        number = len(self.replies) + 1
        body = json.dumps({"do": do, "id": number, **more}).encode()
        mask = os.urandom(4)
        size = bytes([128 | len(body)]) if len(body) < 126 else b"\xfe" + len(body).to_bytes(2, "big")
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(body))
        self.socket.sendall(b"\x81" + size + mask + masked)
        end = time.time() + 10
        while number not in self.replies:
            if time.time() > end:
                raise ValueError(f"no answer to {do}")
            time.sleep(0.05)
        if not self.replies[number]["ok"]:
            raise ValueError(self.replies[number]["error"])
