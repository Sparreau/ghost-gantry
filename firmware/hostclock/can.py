"""The simulator's CAN buses, for Klipper: a stand-in for the few parts of python-can that it uses.

Klipper asks python-can for a bus, sends one message, and hands the bus's file descriptor to its own
C code, which reads and writes one `struct can_frame` at a time. Here the bus is a socket that `simd`
made, `/run/dw/can0` for `can0`, which carries the same frames. So Klipper needs no changes, Linux
needs no CAN support and no container needs extra rights.

It belongs beside klippy.py and canbus_query.py, where only those two find it: Python looks beside
the program first. Everything else still gets the real python-can.

core/sim-boards/src/can_bus.rs is the other half: change both together.
"""

import errno
import os
import socket
import struct
import sys
import time

FOLDER = os.path.dirname(os.environ.get("DW_CLOCK", "/run/dw/clock"))
HELLO = b"DWCAN001"
FRAME = struct.Struct("=IB3x8s")
WAIT_S = 5  # for `simd` to make the socket: both may have just been started
EXTENDED = 0x80000000  # Linux's mark for a 29-bit id


class CanError(IOError):
    pass


class Message:
    def __init__(self, *, arbitration_id, data, is_extended_id):
        if is_extended_id or not 0 <= arbitration_id < 0x800 or len(data) > 8:
            raise NotImplementedError("the simulated CAN bus has 11-bit ids and up to 8 bytes")
        self.arbitration_id = arbitration_id
        self.data = bytearray(data)
        self.dlc = len(self.data)


class Bus:
    _connected = False  # whether this program has been on a bus before

    def __init__(self, *, channel, can_filters, bustype):
        if bustype != "socketcan":
            raise NotImplementedError(f"the simulated CAN bus has no bustype {bustype!r}")
        wants = b""
        for f in can_filters:
            if set(f) != {"can_id", "can_mask", "extended"} or f["extended"]:
                raise NotImplementedError(f"the simulated CAN bus has no filter like {f}")
            wants += struct.pack("=II", f["can_id"], f["can_mask"] | EXTENDED)
        self._path = os.path.join(FOLDER, channel)
        self._socket = self._connect()
        self._say_hello(wants)
        Bus._connected = True

    def _connect(self):
        give_up = time.monotonic() + WAIT_S
        while True:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            try:
                s.connect(self._path)
                return s
            except OSError as e:
                s.close()
                missing = e.errno in (errno.ENOENT, errno.ECONNREFUSED)
                if missing and time.monotonic() < give_up and not Bus._connected:
                    time.sleep(0.1)
                    continue
                problem = f"there's no simulated CAN bus at {self._path}: {e.strerror}"
            # `simd` was there and has gone. Klipper tries again, as it does without its adapter
            if missing and Bus._connected:
                raise CanError(problem)
            stop(problem, "simd makes it when it starts.")

    def _say_hello(self, wants):
        # Not Python's own timeout, which uses poll(): dw_hostclock.c would let simulated time pass
        self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_RCVTIMEO, struct.pack("ll", WAIT_S, 0))
        self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4 << 20)
        # Then time waits until it has read what it's sent. canbus_query.py isn't
        on_simds_clock = "dw_hostclock" in os.environ.get("LD_PRELOAD", "")
        try:
            self._socket.send(HELLO + struct.pack("=I", on_simds_clock) + wants)
            answer = self._socket.recv(64)
        except OSError as e:
            answer = e.strerror
        if answer != HELLO:
            stop(f"{self._path} is from another version of simd ({answer!r}, not {HELLO!r})",
                 "Build both from the same commit.")  # fmt: skip

    def send(self, msg):
        try:
            self._socket.send(FRAME.pack(msg.arbitration_id, msg.dlc, bytes(msg.data)))
        except OSError as e:
            raise CanError(f"{self._path}: {e.strerror}")

    def recv(self, timeout):
        """For canbus_query.py. Klipper's own C code does its reading."""
        self._socket.settimeout(timeout)
        try:
            can_id, size, data = FRAME.unpack(self._socket.recv(FRAME.size))
        except socket.timeout:
            return None
        return Message(arbitration_id=can_id, data=data[:size], is_extended_id=False)

    def fileno(self):
        return self._socket.fileno()

    def shutdown(self):
        self._socket.close()


class interface:
    Bus = Bus


def stop(problem, hint):
    """End the program. Klipper would log it and try for 90 seconds, though it can't work."""
    print(f"can.py: {problem}, so this stops here. {hint}", file=sys.stderr, flush=True)
    os._exit(1)


def __getattr__(name):
    raise AttributeError(f"the simulator's can.py has no `{name}`: see firmware/hostclock/can.py")
