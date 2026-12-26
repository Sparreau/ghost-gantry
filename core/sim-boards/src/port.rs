//! What a board's firmware can do: the same operations a chip's hardware gives it. Real firmware
//! uses this through `library.rs`; tests can write small firmware in Rust.

use crate::abi::{CanFrame, Shared, IRQ_RX, IRQ_TX_READY};
use crate::bus;
use crate::chip;
use crate::link::Packet;
use crate::sim::{Closed, Core, State};
use sim_types::{BoardId, Drive, Ns};
use std::cell::UnsafeCell;
use std::sync::Arc;

/// Why the firmware stopped running.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Exit {
    /// The simulator is closing.
    Closed,
    /// The `reset` command: it starts again with clean memory.
    Reset,
    Bootloader,
    Failed(String),
}

pub trait Firmware: Send {
    fn mcu(&self) -> &str;
    fn clock_hz(&self) -> u64;
    /// Run from power-on. Return `Closed` as soon as a call on the port gives an error.
    fn run(&mut self, port: &BoardPort) -> Exit;
}

/// One board's connection to the simulator, for its own thread. Times are board clock counts.
pub struct BoardPort {
    core: Arc<Core>,
    me: usize,
    shared: UnsafeCell<Shared>,
}

impl BoardPort {
    pub(crate) fn new(core: Arc<Core>, me: usize) -> BoardPort {
        let port = BoardPort { core, me, shared: UnsafeCell::default() };
        port.resume(&mut port.core.lock());
        port
    }

    /// The firmware library reads this directly, on this same thread.
    pub(crate) fn shared(&self) -> *mut Shared {
        self.shared.get()
    }

    fn board(&self) -> BoardId {
        BoardId(self.me as u8)
    }

    /// Copy the new limit and any input to where the firmware looks.
    fn resume(&self, s: &mut State) {
        let (rx, tx) = std::mem::take(&mut s.boards[self.me].news);
        // SAFETY: only this board's thread uses `shared`, and no reference to it is kept
        let shared = unsafe { &mut *self.shared.get() };
        if rx {
            shared.pending |= IRQ_RX;
        }
        if tx {
            shared.pending |= IRQ_TX_READY;
        }
        self.set_limit(s, s.boards[self.me].limit);
    }

    fn set_limit(&self, s: &State, limit: Ns) {
        // SAFETY: as in `resume`
        unsafe { (*self.shared.get()).limit = s.boards[self.me].clock_at(limit) };
    }

    pub fn limit(&self) -> u64 {
        // SAFETY: as in `resume`
        unsafe { (*self.shared.get()).limit }
    }

    /// Input flags (`abi::IRQ_*`) since the last call.
    pub fn take_pending(&self) -> u32 {
        // SAFETY: as in `resume`
        unsafe { std::mem::take(&mut (*self.shared.get()).pending) }
    }

    /// Wait until everything else has reached `clock`.
    pub fn run_to(&self, clock: u64) -> Result<(), Closed> {
        if clock > self.limit() {
            let t = self.core.lock().boards[self.me].time_of(clock);
            let mut s = self.core.wait_until(self.me, t, false)?;
            self.resume(&mut s);
        }
        Ok(())
    }

    /// Sleep until `wake` or until something arrives. Returns the clock then.
    pub fn sleep(&self, wake: u64) -> Result<u64, Closed> {
        let t = self.core.lock().boards[self.me].time_of(wake);
        let mut s = self.core.wait_until(self.me, t, true)?;
        self.resume(&mut s);
        Ok(s.boards[self.me].clock_at(s.now))
    }

    /// A device or the machine may have made something due sooner than the limit.
    fn at<R>(&self, clock: u64, f: impl FnOnce(&mut State, Ns) -> R) -> R {
        let mut s = self.core.lock();
        let t = s.boards[self.me].time_of(clock);
        s.now = s.now.max(t);
        let r = f(&mut s, t);
        let event = s.bus.earliest_event();
        if event < s.boards[self.me].limit {
            // Not before now, or the firmware would have to stop where it is
            let limit = event.max(t);
            s.boards[self.me].limit = limit;
            self.set_limit(&s, limit);
        }
        r
    }

    pub fn drive(&self, clock: u64, pin: u32, drive: Drive) {
        self.at(clock, |s, t| s.bus.drive(t, bus::pin(self.board(), pin), drive));
    }

    pub fn read(&self, clock: u64, pin: u32) -> bool {
        self.at(clock, |s, t| s.bus.read(t, bus::pin(self.board(), pin)))
    }

    /// 0 to 1.
    pub fn read_adc(&self, clock: u64, pin: u32) -> f32 {
        self.at(clock, |s, t| s.read_adc(self.me, t, pin))
    }

    pub fn pwm(&self, clock: u64, pin: u32, duty: f32) {
        self.at(clock, |s, t| s.bus.pwm(t, bus::pin(self.board(), pin), duty));
    }

    /// False if there's no room yet; `IRQ_TX_READY` says when to try again.
    fn send_packet(&self, packet: Packet) -> bool {
        let mut s = self.core.lock();
        let now = s.now;
        s.boards[self.me].line.send(now, packet)
    }

    pub fn send(&self, data: &[u8]) -> bool {
        self.send_packet(Packet::Bytes(data.to_vec()))
    }

    pub fn send_can(&self, frame: &CanFrame) -> bool {
        self.send_packet(Packet::Frame(*frame))
    }

    /// Bytes read; 0 if there's nothing.
    pub fn receive(&self, data: &mut [u8]) -> usize {
        self.core.lock().boards[self.me].line.receive(data)
    }

    pub fn receive_can(&self) -> Option<CanFrame> {
        self.core.lock().boards[self.me].line.receive_frame()
    }

    /// What `debug_read` finds at a chip address.
    pub fn read_chip(&self, addr: u32, size: u32) -> u32 {
        let s = self.core.lock();
        let b = &s.boards[self.me];
        chip::read_memory(&b.mcu, &b.uid, addr, size).unwrap_or_else(|| {
            eprintln!("{}: read of chip address {addr:#x}, which isn't simulated: 0", b.name);
            0
        })
    }

    pub fn log(&self, text: &str) {
        eprintln!("{}: {text}", self.core.lock().boards[self.me].name);
    }

    pub(crate) fn uid(&self) -> [u8; 12] {
        self.core.lock().boards[self.me].uid
    }
}
