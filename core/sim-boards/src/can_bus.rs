//! A CAN bus made of a Unix socket, for the boards and for programs such as Klipper's host. It does
//! what Linux's virtual CAN does: everyone hears every message but their own, in the order they
//! were sent. Unlike that, it needs no support in the kernel, no rights and no shared network, and
//! it knows exactly which messages Klipper is going to read.
//!
//! `firmware/hostclock/can.py` is Klipper's half. Change both together. A program connects to the
//! socket (`SOCK_SEQPACKET`) and sends one packet: `HELLO`, then 1 if it's Klipper, on our clock, or 0
//! (`u32`), then the messages it wants, each an id and a mask (`u32`, `u32`); none means all. It gets
//! `HELLO` back.
//! After that each packet, either way, is one `struct can_frame`, as on a real CAN socket.

use crate::abi::CanFrame;
use crate::link::{check, context, Link, Packet, Wire};
use std::collections::VecDeque;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixDatagram, UnixListener};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

const HELLO: &[u8; 8] = b"DWCAN001";
const FRAME: usize = size_of::<libc::can_frame>();
/// Room for messages that a program hasn't read. Linux may allow less, but the least it gives by
/// default is still enough for about 270 of them.
static BUFFER: libc::c_int = 4 << 20;

pub struct CanBus {
    shared: Arc<Shared>,
}

struct Shared {
    path: PathBuf,
    /// Ready when a program has sent something.
    epoll: OwnedFd,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// For each board, what it hasn't taken in.
    boards: Vec<VecDeque<CanFrame>>,
    programs: Vec<Program>,
}

/// Something at the other end of the socket.
struct Program {
    /// Not a datagram socket, but these calls are the same for both.
    socket: UnixDatagram,
    is_klipper: bool,
    wants: Vec<(u32, u32)>,
    /// It has been said that this one missed messages.
    told: bool,
}

/// A board's place on the bus.
struct Port {
    shared: Arc<Shared>,
    board: usize,
    wire: Wire,
}

impl CanBus {
    pub fn open(path: &Path) -> io::Result<CanBus> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(context(dir.display()))?;
        }
        let listener = listen(path).map_err(context(path.display()))?;
        // SAFETY: a new descriptor, owned at once
        let epoll = unsafe { OwnedFd::from_raw_fd(check(libc::epoll_create1(libc::EPOLL_CLOEXEC))?) };
        let shared = Arc::new(Shared { path: path.into(), epoll, state: Mutex::default() });
        // Programs are let in by a thread of their own: Klipper waits for the answer, and simulated
        // time waits for Klipper.
        let theirs = Arc::downgrade(&shared);
        std::thread::Builder::new().name("can".into()).spawn(move || loop {
            let Ok((socket, _)) = listener.accept() else { return };
            let Some(shared) = theirs.upgrade() else { return };
            if let Err(e) = shared.let_in(OwnedFd::from(socket).into()) {
                eprintln!("simd: refused a program on {}: {e}", shared.path.display());
            }
        })?;
        Ok(CanBus { shared })
    }

    /// Connect a board.
    pub fn link(&self, bits_per_second: u32) -> Box<dyn Link> {
        let mut state = self.shared.lock();
        state.boards.push(VecDeque::new());
        let board = state.boards.len() - 1;
        Box::new(Port { shared: self.shared.clone(), board, wire: Wire::can(bits_per_second) })
    }
}

fn listen(path: &Path) -> io::Result<UnixListener> {
    let name = path.as_os_str().as_bytes();
    // SAFETY: plain system calls on local structures
    let fd = unsafe {
        let mut addr: libc::sockaddr_un = std::mem::zeroed();
        addr.sun_family = libc::AF_UNIX as u16;
        // One byte stays zero, to end it
        if name.len() >= addr.sun_path.len() {
            return Err(io::Error::other("the path is too long for a socket"));
        }
        for (to, from) in addr.sun_path.iter_mut().zip(name) {
            *to = *from as libc::c_char;
        }
        let kind = libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC;
        let fd = OwnedFd::from_raw_fd(check(libc::socket(libc::AF_UNIX, kind, 0))?);
        // An earlier `simd` may have left one
        let _ = std::fs::remove_file(path);
        let size = size_of_val(&addr) as u32;
        check(libc::bind(fd.as_raw_fd(), (&raw const addr).cast(), size))?;
        check(libc::listen(fd.as_raw_fd(), 32))?;
        fd
    };
    // Klipper may run as another user
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o666))?;
    Ok(fd.into())
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    fn let_in(&self, socket: UnixDatagram) -> io::Result<()> {
        // One that says nothing doesn't keep the next one waiting for long
        socket.set_read_timeout(Some(Duration::from_secs(1)))?;
        let mut hello = [0; 1024];
        let size = socket.recv(&mut hello)?;
        let (name, rest) = hello[..size].split_at(size.min(HELLO.len()));
        // It says so itself when it sees another answer than it expected
        if name != HELLO || rest.len() % 8 != 4 {
            let _ = socket.send(HELLO);
            return Err(io::Error::other("it isn't built from the same commit"));
        }
        let mut numbers = rest.chunks(4).map(|b| u32::from_ne_bytes(b.try_into().unwrap()));
        let is_klipper = numbers.next() == Some(1);
        let mut wants = Vec::new();
        while let (Some(id), Some(mask)) = (numbers.next(), numbers.next()) {
            wants.push((id, mask));
        }
        socket.set_nonblocking(true)?;
        let fd = socket.as_raw_fd();
        // SAFETY: a valid descriptor and local structures
        unsafe {
            let size = size_of_val(&BUFFER) as u32;
            libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_SNDBUF, (&raw const BUFFER).cast(), size);
            let mut event = libc::epoll_event { events: libc::EPOLLIN as u32, u64: fd as u64 };
            check(libc::epoll_ctl(self.epoll.as_raw_fd(), libc::EPOLL_CTL_ADD, fd, &mut event))?;
        }
        // On the bus before it hears so, and what it says first is heard
        let mut state = self.lock();
        socket.send(HELLO)?;
        state.programs.push(Program { socket, is_klipper, wants, told: false });
        Ok(())
    }

    /// Put on the bus what programs have sent. False if there was nothing.
    fn take_in(&self, state: &mut State) -> bool {
        let mut events = [libc::epoll_event { events: 0, u64: 0 }; 32];
        // SAFETY: fills in an array of the given size
        let ready = unsafe {
            let max = events.len() as libc::c_int;
            libc::epoll_wait(self.epoll.as_raw_fd(), events.as_mut_ptr(), max, 0)
        };
        let mut any = false;
        for event in &events[..ready.max(0) as usize] {
            let fd = event.u64 as RawFd;
            let Some(at) = state.programs.iter().position(|p| p.socket.as_raw_fd() == fd) else {
                continue;
            };
            let mut packet = [0; FRAME];
            let gone = loop {
                match state.programs[at].socket.recv(&mut packet) {
                    Ok(FRAME) => {
                        state.pass_on(&from_bytes(&packet), Sender::Program(at));
                        any = true;
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => break false,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    // It closed its end, or sent something that isn't a message
                    _ => break true,
                }
            };
            if gone {
                state.programs.remove(at);
            }
        }
        any
    }
}

#[derive(PartialEq)]
enum Sender {
    Board(usize),
    Program(usize),
}

impl State {
    /// To everyone but the one who sent it. Returns the bytes that Klipper will read.
    fn pass_on(&mut self, frame: &CanFrame, from: Sender) -> usize {
        for (i, board) in self.boards.iter_mut().enumerate() {
            if from != Sender::Board(i) {
                board.push_back(*frame);
            }
        }
        let bytes = to_bytes(frame);
        let mut klipper = 0;
        for (i, program) in self.programs.iter_mut().enumerate() {
            let wanted = |&(id, mask): &(u32, u32)| frame.id & mask == id & mask;
            let wants = program.wants.is_empty() || program.wants.iter().any(wanted);
            if from == Sender::Program(i) || !wants {
                continue;
            }
            match program.socket.send(&bytes) {
                Ok(_) if program.is_klipper => klipper += FRAME,
                Ok(_) => {}
                // As on a real bus: whoever doesn't read in time misses it, and nobody waits
                Err(e) if e.kind() == io::ErrorKind::WouldBlock && !program.told => {
                    program.told = true;
                    let who = if program.is_klipper { "Klipper" } else { "a program" };
                    eprintln!("simd: {who} doesn't read its CAN messages in time and misses some");
                }
                // One that's gone is removed when its end is read
                Err(_) => {}
            }
        }
        klipper
    }
}

impl Link for Port {
    /// One for the whole bus is enough.
    fn fd(&self) -> Option<RawFd> {
        (self.board == 0).then(|| self.shared.epoll.as_raw_fd())
    }
    /// The first board looks for new messages. It's always asked first, so the others find theirs.
    fn receive(&mut self) -> Option<Packet> {
        let mut state = self.shared.lock();
        if self.board == 0 && state.boards[0].is_empty() {
            self.shared.take_in(&mut state);
        }
        state.boards[self.board].pop_front().map(Packet::Frame)
    }
    fn send(&mut self, packet: &mut Packet) -> usize {
        let Packet::Frame(frame) = packet else { return 0 };
        self.shared.lock().pass_on(frame, Sender::Board(self.board))
    }
    fn wire(&self) -> Wire {
        self.wire
    }
}

impl Drop for Shared {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn from_bytes(bytes: &[u8; FRAME]) -> CanFrame {
    let id = u32::from_ne_bytes(bytes[..4].try_into().unwrap());
    CanFrame { id, len: bytes[4].min(8) as u32, data: bytes[8..].try_into().unwrap() }
}

fn to_bytes(frame: &CanFrame) -> [u8; FRAME] {
    let mut bytes = [0; FRAME];
    bytes[..4].copy_from_slice(&frame.id.to_ne_bytes());
    bytes[4] = frame.len as u8;
    bytes[8..].copy_from_slice(&frame.data);
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(id: u32, n: u8) -> CanFrame {
        CanFrame { id, len: 8, data: [n; 8] }
    }

    fn bus(name: &str) -> CanBus {
        let dir = std::env::temp_dir().join(format!("gg-can-{name}-{}", std::process::id()));
        CanBus::open(&dir.join("can0")).unwrap()
    }

    fn call(bus: &CanBus, hello: &[u8]) -> (UnixDatagram, Vec<u8>) {
        // SAFETY: as in `listen`
        let socket: UnixDatagram = unsafe {
            let kind = libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC;
            OwnedFd::from_raw_fd(check(libc::socket(libc::AF_UNIX, kind, 0)).unwrap()).into()
        };
        socket.connect(&bus.shared.path).unwrap();
        socket.send(hello).unwrap();
        let mut answer = vec![0; 64];
        let size = socket.recv(&mut answer).unwrap();
        answer.truncate(size);
        socket.set_nonblocking(true).unwrap();
        (socket, answer)
    }

    /// A program on the bus that wants these ids.
    fn join(bus: &CanBus, is_klipper: bool, ids: &[u32]) -> UnixDatagram {
        let mut hello = HELLO.to_vec();
        hello.extend((is_klipper as u32).to_ne_bytes());
        for id in ids {
            hello.extend(id.to_ne_bytes());
            hello.extend(0x7ffu32.to_ne_bytes());
        }
        let (socket, answer) = call(bus, &hello);
        assert_eq!(answer, HELLO);
        socket
    }

    fn hears(socket: &UnixDatagram) -> Vec<CanFrame> {
        let mut bytes = [0; FRAME];
        std::iter::from_fn(|| socket.recv(&mut bytes).ok().map(|_| from_bytes(&bytes))).collect()
    }

    fn receives(board: &mut Box<dyn Link>) -> Vec<CanFrame> {
        std::iter::from_fn(|| board.receive())
            .map(|p| if let Packet::Frame(f) = p { f } else { panic!("{p:?}") })
            .collect()
    }

    fn says(socket: &UnixDatagram, frame: CanFrame) -> io::Result<usize> {
        socket.send(&to_bytes(&frame))
    }

    #[test]
    fn everyone_hears_everything_but_their_own_in_order() {
        let bus = bus("order");
        let mut boards = [bus.link(1_000_000), bus.link(1_000_000)];
        let (klipper, other) = (join(&bus, true, &[0x109]), join(&bus, true, &[0x10b]));
        let watcher = join(&bus, false, &[]);
        for n in 0..3 {
            says(&klipper, frame(0x108, n)).unwrap();
        }
        says(&other, frame(0x10a, 3)).unwrap();
        let said = vec![frame(0x108, 0), frame(0x108, 1), frame(0x108, 2), frame(0x10a, 3)];
        assert_eq!(receives(&mut boards[0]), said);
        assert_eq!(receives(&mut boards[1]), said);
        assert_eq!(hears(&watcher), said);
        // Klipper hears the boards it asked for, and only that is counted
        assert_eq!(boards[0].send(&mut Packet::Frame(frame(0x109, 4))), 16);
        assert_eq!(boards[1].send(&mut Packet::Frame(frame(0x10b, 5))), 16);
        assert_eq!(boards[1].send(&mut Packet::Frame(frame(0x10d, 6))), 0);
        assert_eq!(hears(&klipper), [frame(0x109, 4)]);
        assert_eq!(hears(&other), [frame(0x10b, 5)]);
        assert_eq!(hears(&watcher).len(), 3);
        assert_eq!(receives(&mut boards[0]), [frame(0x10b, 5), frame(0x10d, 6)]);
        assert_eq!(receives(&mut boards[1]), [frame(0x109, 4)]);
        // One that has left isn't waited for
        drop(klipper);
        assert_eq!(boards[0].send(&mut Packet::Frame(frame(0x109, 7))), 0);
        assert_eq!(receives(&mut boards[0]), []);
        assert_eq!(bus.shared.lock().programs.len(), 2);
    }

    /// Klipper's write fails at once when nobody reads, and what it could write isn't lost.
    #[test]
    fn a_full_bus_refuses_and_loses_nothing_it_took() {
        let bus = bus("full");
        let mut board = bus.link(1_000_000);
        let klipper = join(&bus, true, &[0x109]);
        let numbered = |n: u32| CanFrame { id: 0x108, len: 4, data: (n as u64).to_le_bytes() };
        let mut taken = 0;
        let refused = loop {
            match says(&klipper, numbered(taken)) {
                Ok(_) => taken += 1,
                Err(e) => break e,
            }
        };
        assert_eq!(refused.kind(), io::ErrorKind::WouldBlock);
        // Klipper sends a board no more than this before it hears back: `RECEIVE_WINDOW`
        assert!(taken > 1024 / 8, "only {taken} fit");
        assert_eq!(receives(&mut board), (0..taken).map(numbered).collect::<Vec<_>>());
        says(&klipper, numbered(taken)).unwrap();
        assert_eq!(receives(&mut board), [numbered(taken)]);
        // The other way, what doesn't fit is lost and not counted, and nobody waits
        let sent = (0..).take_while(|_| board.send(&mut Packet::Frame(frame(0x109, 1))) == FRAME);
        let sent = sent.count();
        assert!(sent >= taken as usize, "only {sent} fit");
        assert_eq!(hears(&klipper).len(), sent);
        assert_eq!(board.send(&mut Packet::Frame(frame(0x109, 2))), FRAME);
    }

    #[test]
    fn a_program_from_another_version_is_told_and_refused() {
        let bus = bus("version");
        let mut board = bus.link(1_000_000);
        let (other, answer) = call(&bus, b"DWCAN000\x01\0\0\0");
        assert_eq!(answer, HELLO);
        assert_eq!(board.send(&mut Packet::Frame(frame(0x109, 1))), 0);
        assert_eq!(bus.shared.lock().programs.len(), 0);
        drop(other);
        // The next one gets in
        join(&bus, true, &[]);
    }
}
