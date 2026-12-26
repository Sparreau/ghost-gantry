"""Run firmware/quicklook/quicklook.py for the page's server, so that it can be stopped cleanly.

    uv run --no-project python web/server/quicklook_run.py voron-24 FILE.gcode

It stops when its input closes: the page asked for that, or the server is gone. Windows has no gentler
way to interrupt a program that has no console. Its containers go with it, but never someone else's:
quicklook.py refuses to start beside another one, and only what it made itself is removed.
"""

import _thread
import os
import shutil
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "firmware" / "quicklook"))

import quicklook  # noqa: E402

ours = threading.Event()
stopped = threading.Event()
unfinished: list[Path] = []
write_index = quicklook.write_index


def noted(folder: Path, making: str | None = None, failed: dict | None = None) -> None:
    """quicklook.py lists what it's making just before it makes its containers.

    The server hears the name from here. The list is shared, so it may name someone else's.
    """
    if making:
        print(f"making {making}", flush=True)
        unfinished[:] = [folder / f"{making}.part"]
        ours.set()
    else:
        ours.clear()
    write_index(folder, making, failed)


def watch(asked: int, container: str) -> None:
    while os.read(asked, 1024):
        pass
    stopped.set()
    _thread.interrupt_main()
    # It's most likely waiting for a container, which has to end before it can notice.
    while True:
        if ours.is_set():
            quicklook.clear(container)
        time.sleep(0.5)


def build() -> str | None:
    """Make sure `simd` is as new as the code: an old one waits forever, and gives no reason."""
    # Usually there's nothing to build, and it takes 2 seconds
    slow = threading.Timer(4, print, ["building"], {"flush": True})
    slow.start()
    try:
        quicklook.sim.build_simulator()
    except quicklook.sim.SimError as e:
        by_hand = "bash tools/rust.sh cargo build --release -p simd"
        why = str(e).strip().splitlines()
        text = why[0] if by_hand.removeprefix("bash ") in why[0] else (
            f"The simulator is older than its code and couldn't be built. To see why, run: {by_hand} ({why[-1]})"
        )
        return text
    finally:
        slow.cancel()
    return None


def main() -> int:
    # Keep the input for ourselves. A program started while another thread waits on an input they
    # share would hang at once in Windows.
    asked = os.dup(0)
    os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
    quicklook.write_index = noted
    container = f"gg-fw-quicklook-{quicklook.Printer.load(sys.argv[1]).id}"
    threading.Thread(target=watch, args=(asked, container), daemon=True).start()
    try:
        if wrong := build():
            print(f"quicklook: {wrong}", file=sys.stderr)
            return 1
        code = quicklook.main()
    except KeyboardInterrupt:
        print("quicklook: stopped by hand", file=sys.stderr)
        code = 1
    if code and stopped.is_set():
        # The page's own upload too, as the server may be gone
        upload = Path(sys.argv[2]).resolve().parent
        if upload.parent.name == "quicklook-page":
            unfinished.append(upload)
        for folder in unfinished:
            shutil.rmtree(folder, ignore_errors=True)
    return code


if __name__ == "__main__":
    sys.exit(main())
