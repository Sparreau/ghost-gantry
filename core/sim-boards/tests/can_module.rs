//! Klipper's half of the CAN bus, `firmware/hostclock/can.py`, on a bus of ours: Python uses it the
//! way Klipper does, and it stops the program when there's no bus it can use.

use sim_boards::link::{Link, Packet};
use sim_boards::{abi::CanFrame, CanBus};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

/// As in Klipper's `serialhdl.py`, and then its C code, which reads and writes the descriptor.
const LIKE_KLIPPER: &str = r#"
import os, struct, can
filters = [{"can_id": 0x109, "can_mask": 0x7ff, "extended": False}]
bus = can.interface.Bus(channel="can0", can_filters=filters, bustype="socketcan")
bus.send(can.Message(arbitration_id=0x3f0, data=[1, 2, 3], is_extended_id=False))
bus.close = bus.shutdown
os.set_blocking(bus.fileno(), False)
os.write(bus.fileno(), struct.pack("=IB3x8s", 0x108, 8, b"question"))
os.set_blocking(bus.fileno(), True)
print(struct.unpack("=IB3x8s", os.read(bus.fileno(), 16)), flush=True)
bus.close()
"#;

fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("gg-can-module-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn python(dir: &Path, code: &str) -> Child {
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../firmware/hostclock");
    let clock = dir.join("dw_hostclock.so");
    if !clock.exists() {
        let mut cc = Command::new("cc");
        cc.args(["-shared", "-fPIC", "-o"]).arg(&clock).arg(source.join("dw_hostclock.c"));
        assert!(cc.args(["-ldl", "-lpthread"]).status().unwrap().success());
    }
    Command::new("python3")
        .args(["-B", "-c", code])
        .env("PYTHONPATH", source)
        .env("LD_PRELOAD", clock)
        .env("DW_CLOCK", dir.join("clock"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

fn next(board: &mut dyn Link) -> CanFrame {
    let give_up = Instant::now() + Duration::from_secs(20);
    loop {
        match board.receive() {
            Some(Packet::Frame(frame)) => return frame,
            None if Instant::now() < give_up => std::thread::sleep(Duration::from_millis(5)),
            other => panic!("{other:?}"),
        }
    }
}

fn text(out: &Output) -> (String, String) {
    let text = |b: &[u8]| String::from_utf8_lossy(b).trim().to_string();
    (text(&out.stdout), text(&out.stderr))
}

fn stops(out: Output, because: &str) {
    let (said, why) = text(&out);
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    assert!(said.is_empty(), "it went on: {out:?}");
    assert!(why.contains(because) && !why.contains("Traceback"), "{why}");
}

#[test]
fn klipper_talks_to_a_board_over_it() {
    let dir = folder("talks");
    // As when both have just been started
    let klipper = python(&dir, LIKE_KLIPPER);
    std::thread::sleep(Duration::from_secs(1));
    let bus = CanBus::open(&dir.join("can0")).unwrap();
    let mut board = bus.link(1_000_000);
    let hello = next(&mut *board);
    assert_eq!((hello.id, hello.len, &hello.data[..3]), (0x3f0, 3, &[1, 2, 3][..]));
    assert_eq!(next(&mut *board), CanFrame { id: 0x108, len: 8, data: *b"question" });
    for (id, data, read) in [(0x10b, b"not mine", 0), (0x109, b"answered", 16)] {
        let frame = CanFrame { id, len: 8, data: *data };
        assert_eq!(board.send(&mut Packet::Frame(frame)), read);
    }
    let out = klipper.wait_with_output().unwrap();
    assert_eq!(text(&out), ("(265, 8, b'answered')".into(), "".into()));
}

#[test]
fn without_a_bus_it_can_use_the_program_stops() {
    let dir = folder("stops");
    let run = || python(&dir, LIKE_KLIPPER).wait_with_output().unwrap();
    stops(run(), "there's no simulated CAN bus at");
    // Left by a `simd` that's gone
    drop(UnixListener::bind(dir.join("can0")).unwrap());
    stops(run(), "there's no simulated CAN bus at");
    // Something else
    std::fs::remove_file(dir.join("can0")).unwrap();
    let _other = UnixListener::bind(dir.join("can0")).unwrap();
    stops(run(), "there's no simulated CAN bus at");
}

#[test]
fn another_version_is_refused() {
    let dir = folder("version");
    let _bus = CanBus::open(&dir.join("can0")).unwrap();
    let code = format!("import can; can.HELLO = b'DWCAN000'\n{LIKE_KLIPPER}");
    stops(python(&dir, &code).wait_with_output().unwrap(), "is from another version of simd");
}

/// Klipper retries a bus that it lost, as it does when its adapter is unplugged.
#[test]
fn a_bus_that_was_there_and_went_is_an_error_klipper_knows() {
    let dir = folder("went");
    let bus = CanBus::open(&dir.join("can0")).unwrap();
    let code = format!(
        "{LIKE_KLIPPER}
import os
os.remove(os.environ['DW_CLOCK'][:-5] + 'can0')
try:
    can.interface.Bus(channel='can0', can_filters=filters, bustype='socketcan')
except can.CanError as e:
    print(e)"
    );
    let program = python(&dir, &code);
    let mut board = bus.link(1_000_000);
    next(&mut *board);
    next(&mut *board);
    board.send(&mut Packet::Frame(CanFrame { id: 0x109, len: 0, data: [0; 8] }));
    let (said, _) = text(&program.wait_with_output().unwrap());
    assert!(said.contains("there's no simulated CAN bus at"), "{said}");
}

#[test]
fn what_it_doesnt_know_fails_loudly() {
    let dir = folder("unknown");
    let _bus = CanBus::open(&dir.join("can0")).unwrap();
    for (code, why) in [
        ("can.Notifier", "has no `Notifier`"),
        ("import can.interfaces", "'can' is not a package"),
        ("bus.set_filters([])", "no attribute 'set_filters'"),
        ("can.interface.detect_available_configs()", "no attribute 'detect_available_configs'"),
        ("can.interface.Bus(channel='can0', can_filters=[], bustype='slcan')", "no bustype 'slcan'"),
        ("can.interface.Bus(channel='can0', can_filters=[], bitrate=5)", "argument 'bitrate'"),
        ("can.Message(arbitration_id=0x3f0, data=[], is_extended_id=True)", "11-bit ids"),
        ("bus.send(message, timeout=1)", "argument 'timeout'"),
    ] {
        let code = format!(
            "import can
bus = can.interface.Bus(channel='can0', can_filters=[], bustype='socketcan')
message = can.Message(arbitration_id=0x3f0, data=[], is_extended_id=False)
{code}"
        );
        let out = python(&dir, &code).wait_with_output().unwrap();
        let (_, said) = text(&out);
        assert!(!out.status.success() && said.contains(why), "{code}\n{said}");
    }
}
