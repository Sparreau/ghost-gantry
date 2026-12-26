//! How a board talks to the Klipper host: USB serial as a pseudo-terminal, or CAN (`can_bus.rs`).
//! `TestLink` is in memory, for tests that play the host themselves.
//!
//! These only move packets in and out of Linux. `Line` gives them their time on the wire.

use crate::abi::CanFrame;
use sim_types::Ns;
use std::collections::VecDeque;
use std::ffi::CString;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Packet {
    Bytes(Vec<u8>),
    Frame(CanFrame),
}

impl Packet {
    fn has_bytes_left(&self) -> bool {
        matches!(self, Packet::Bytes(bytes) if !bytes.is_empty())
    }
}

pub trait Link: Send {
    /// To wait on, if it's a file.
    fn fd(&self) -> Option<RawFd> {
        None
    }
    /// The next packet from Klipper, if one has arrived.
    fn receive(&mut self) -> Option<Packet>;
    /// Hand Klipper a packet. Returns how many bytes of it Klipper is going to read. Bytes there's
    /// no room for yet stay in `packet`.
    fn send(&mut self, packet: &mut Packet) -> usize;
    /// How long packets take. Klipper allows for this when it works out a board's clock, so it
    /// must match what Klipper assumes: see `calculate_bittime` in its `serialqueue.c`.
    fn wire(&self) -> Wire;
}

/// Time on the wire.
#[derive(Clone, Copy, Debug)]
pub struct Wire {
    ns_per_bit: f64,
    bits_per_packet: u32,
    /// The part of those that comes after the packet has been received.
    gap_bits: u32,
    /// Packets the chip can hold while they wait to go out.
    mailboxes: usize,
}

impl Wire {
    /// USB: Klipper counts it as taking no time.
    pub const USB: Wire = Wire { ns_per_bit: 0.0, bits_per_packet: 0, gap_bits: 0, mailboxes: 64 };

    /// A CAN bus, without the extra bits that some data needs. The two directions don't hold
    /// each other up as they would on a real bus.
    pub fn can(bits_per_second: u32) -> Wire {
        let ns_per_bit = 1e9 / bits_per_second as f64;
        Wire { ns_per_bit, bits_per_packet: 47, gap_bits: 4, mailboxes: 3 }
    }

    fn time(&self, bits: u32) -> Ns {
        (self.ns_per_bit * bits as f64).round() as Ns
    }
}

/// One direction of a link: packets and when each has fully arrived.
struct Lane {
    queue: VecDeque<(Ns, Packet)>,
    free_at: Ns,
}

impl Lane {
    fn put(&mut self, wire: &Wire, now: Ns, packet: Packet) {
        let len = match &packet {
            Packet::Bytes(b) => b.len() as u32,
            Packet::Frame(f) => f.len,
        };
        let start = now.max(self.free_at);
        let bits = wire.bits_per_packet + 8 * len;
        self.free_at = start + wire.time(bits);
        self.queue.push_back((start + wire.time(bits - wire.gap_bits), packet));
    }
}

/// A board's link with its wire, on the simulated clock.
pub(crate) struct Line {
    link: Box<dyn Link>,
    wire: Wire,
    rx: Lane,
    tx: Lane,
    /// Packets at the front of `rx` that the board has been told about.
    told: usize,
    /// The board was refused, and hasn't been told there's room again.
    refused: bool,
}

impl Line {
    pub fn new(link: Box<dyn Link>) -> Line {
        let lane = || Lane { queue: VecDeque::new(), free_at: 0 };
        Line { wire: link.wire(), link, rx: lane(), tx: lane(), told: 0, refused: false }
    }

    pub fn fd(&self) -> Option<RawFd> {
        self.link.fd()
    }

    /// Put what Klipper has sent on the wire. It was sent at `now`. False if there was nothing.
    pub fn take_in(&mut self, now: Ns) -> bool {
        let before = self.rx.queue.len();
        while let Some(packet) = self.link.receive() {
            self.rx.put(&self.wire, now, packet);
        }
        self.rx.queue.len() > before
    }

    /// When the board next has something to hear about, if nothing else happens first.
    pub fn due(&self) -> Ns {
        let rx = self.rx.queue.get(self.told).map_or(Ns::MAX, |p| p.0);
        let tx = if self.refused { self.room_at() } else { Ns::MAX };
        rx.min(tx)
    }

    /// When a mailbox is free.
    fn room_at(&self) -> Ns {
        let waiting = self.tx.queue.len();
        if waiting < self.wire.mailboxes {
            0
        } else {
            self.tx.queue[waiting - self.wire.mailboxes].0
        }
    }

    /// What the board should be told at `now`: (something arrived, there's room to send).
    pub fn news(&mut self, now: Ns) -> (bool, bool) {
        let before = self.told;
        while self.rx.queue.get(self.told).is_some_and(|p| p.0 <= now) {
            self.told += 1;
        }
        let room = self.refused && self.room_at() <= now;
        self.refused &= !room;
        (self.told > before, room)
    }

    pub fn receive(&mut self, data: &mut [u8]) -> usize {
        let mut got = 0;
        while got < data.len() && self.told > 0 {
            let Some((_, Packet::Bytes(bytes))) = self.rx.queue.front_mut() else { break };
            let n = bytes.len().min(data.len() - got);
            data[got..got + n].copy_from_slice(&bytes[..n]);
            bytes.drain(..n);
            got += n;
            if bytes.is_empty() {
                self.rx.queue.pop_front();
                self.told -= 1;
            }
        }
        got
    }

    pub fn receive_frame(&mut self) -> Option<CanFrame> {
        if self.told == 0 {
            return None;
        }
        self.told -= 1;
        match self.rx.queue.pop_front() {
            Some((_, Packet::Frame(frame))) => Some(frame),
            _ => None,
        }
    }

    /// The board sends. False if it must wait.
    pub fn send(&mut self, now: Ns, packet: Packet) -> bool {
        if self.room_at() > now {
            self.refused = true;
            return false;
        }
        self.tx.put(&self.wire, now, packet);
        true
    }

    /// When Klipper should next be handed something.
    pub fn next_out(&self) -> Ns {
        self.tx.queue.front().map_or(Ns::MAX, |p| p.0)
    }

    /// Hand Klipper everything that has arrived by `now`. Returns the bytes it will read.
    pub fn hand_out(&mut self, now: Ns) -> usize {
        let mut handed = 0;
        while let Some((t, packet)) = self.tx.queue.front_mut() {
            if *t > now {
                break;
            }
            handed += self.link.send(packet);
            if packet.has_bytes_left() {
                break;
            }
            self.tx.queue.pop_front();
        }
        handed
    }

    /// The board restarted. What it had already sent still goes out.
    pub fn reset(&mut self) {
        while self.link.receive().is_some() {}
        self.rx.queue.clear();
        self.told = 0;
        self.refused = false;
    }
}

pub(crate) fn check(ret: libc::c_int) -> io::Result<libc::c_int> {
    if ret < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(ret)
    }
}

pub(crate) fn context(what: impl std::fmt::Display) -> impl FnOnce(io::Error) -> io::Error {
    move |e| io::Error::new(e.kind(), format!("{what}: {e}"))
}

/// A pseudo-terminal, with links to it at the paths the config uses.
pub struct Pty {
    master: OwnedFd,
    /// Kept open so the terminal survives Klipper closing its end.
    _slave: OwnedFd,
    links: Vec<PathBuf>,
}

impl Pty {
    /// `links` are symlinks to create, such as the config's `/dev/serial/by-id/...` path.
    /// Uses `/dev/pts/ptmx`, so two containers that share `/dev/pts` both see the terminal.
    pub fn open(links: &[PathBuf]) -> io::Result<Pty> {
        // SAFETY: plain system calls; the descriptors are owned at once
        let (master, slave, name) = unsafe {
            let flags = libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC;
            let m = check(libc::open(c"/dev/pts/ptmx".as_ptr(), flags | libc::O_NONBLOCK))
                .map_err(context("/dev/pts/ptmx"))?;
            let master = OwnedFd::from_raw_fd(m);
            let mut number: libc::c_int = 0;
            check(libc::ioctl(m, libc::TIOCSPTLCK, &number))?;
            check(libc::ioctl(m, libc::TIOCGPTN, &mut number))?;
            let name = format!("/dev/pts/{number}");
            let c_name = CString::new(name.as_str())?;
            let s = check(libc::open(c_name.as_ptr(), flags)).map_err(context(&name))?;
            let slave = OwnedFd::from_raw_fd(s);
            let mut tio: libc::termios = std::mem::zeroed();
            check(libc::tcgetattr(s, &mut tio))?;
            libc::cfmakeraw(&mut tio);
            check(libc::tcsetattr(s, libc::TCSANOW, &tio))?;
            (master, slave, name)
        };
        for link in links {
            if let Some(dir) = link.parent() {
                std::fs::create_dir_all(dir).map_err(context(dir.display()))?;
            }
            let _ = std::fs::remove_file(link);
            symlink(&name, link).map_err(context(link.display()))?;
        }
        Ok(Pty {
            master,
            _slave: slave,
            links: links.to_vec(),
        })
    }

    /// The terminal's path, such as `/dev/pts/3`.
    pub fn path(&self) -> io::Result<PathBuf> {
        std::fs::read_link(format!("/proc/self/fd/{}", self._slave.as_raw_fd()))
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        for link in &self.links {
            let _ = std::fs::remove_file(link);
        }
    }
}

impl Link for Pty {
    fn fd(&self) -> Option<RawFd> {
        Some(self.master.as_raw_fd())
    }
    fn receive(&mut self) -> Option<Packet> {
        let mut buf = vec![0u8; 4096];
        // SAFETY: reads into a buffer of the given size
        let n =
            unsafe { libc::read(self.master.as_raw_fd(), buf.as_mut_ptr().cast(), buf.len()) };
        buf.truncate(n.max(0) as usize);
        (!buf.is_empty()).then_some(Packet::Bytes(buf))
    }
    fn send(&mut self, packet: &mut Packet) -> usize {
        let Packet::Bytes(bytes) = packet else { return 0 };
        // SAFETY: writes from a slice
        let n =
            unsafe { libc::write(self.master.as_raw_fd(), bytes.as_ptr().cast(), bytes.len()) };
        bytes.drain(..n.max(0) as usize).len()
    }
    fn wire(&self) -> Wire {
        Wire::USB
    }
}

/// Packets in memory. Clone it to keep an end for the test.
#[derive(Clone)]
pub struct TestLink {
    pub to_board: Arc<Mutex<VecDeque<Packet>>>,
    pub from_board: Arc<Mutex<Vec<Packet>>>,
    wire: Wire,
}

impl TestLink {
    pub fn new(wire: Wire) -> TestLink {
        TestLink { to_board: Default::default(), from_board: Default::default(), wire }
    }
}

impl Link for TestLink {
    fn receive(&mut self) -> Option<Packet> {
        self.to_board.lock().unwrap().pop_front()
    }
    fn send(&mut self, packet: &mut Packet) -> usize {
        let packet = std::mem::replace(packet, Packet::Bytes(Vec::new()));
        self.from_board.lock().unwrap().push(packet);
        0
    }
    fn wire(&self) -> Wire {
        self.wire
    }
}
