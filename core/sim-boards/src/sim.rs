//! The scheduler: every board and device on one simulated clock.
//!
//! Each board's firmware runs on its own thread, but only the thread holding the baton runs.
//! Whoever has the earliest next event gets it, along with a limit: the time the next one in
//! line is waiting for. A board asks again before it goes past its limit. So everything that
//! touches a pin, a device or the machine happens in exact time order, whatever the PC is doing.
//!
//! The thread that called `Sim::run` is the conductor. It gets the baton when simulated time
//! has caught up with real time. It takes in what Klipper has sent, waits, and lets time go on.

use crate::baton::Baton;
use crate::bus::{self, Bus};
use crate::chip;
use crate::host_clock::{real_ns, HostClock};
use crate::link::{Line, Link};
use crate::pace::{Pace, PaceStats, Speed};
use crate::port::{BoardPort, Exit, Firmware};
use sim_types::{ns_to_ticks, ticks_to_ns, BoardId, Device, Ns, World};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::Duration;

/// How long a board takes to start again after a reset.
const BOOT_TIME: Ns = 5_000_000;
/// How long a board gets to answer a message before everything else goes on.
const REPLY: Ns = 1_000;
/// The conductor sleeps at least this long when there's nothing from Klipper, so events are
/// handled in small groups. They still carry their exact times.
const MIN_SLEEP: Duration = Duration::from_micros(100);

pub struct BoardSpec {
    pub name: String,
    pub firmware: Box<dyn Firmware>,
    pub uid: [u8; 12],
    pub link: Box<dyn Link>,
    /// What the chip's own temperature sensor measures, unless a device is on that pin.
    pub chip_celsius: f32,
}

pub(crate) struct Board {
    pub name: String,
    pub mcu: String,
    pub uid: [u8; 12],
    pub line: Line,
    pub chip_celsius: f32,
    hz: u64,
    /// When its clock last started from zero.
    boot: Ns,
    /// What its thread is waiting for; `Ns::MAX` while it runs, or if it has died.
    wake: Ns,
    /// Whether something arriving wakes it before that.
    asleep: bool,
    /// What it's told when it next runs: (something arrived, there's room to send).
    pub news: (bool, bool),
    /// How far it may run without asking.
    pub limit: Ns,
    pub resets: u32,
}

impl Board {
    fn due(&self) -> Ns {
        if self.asleep {
            self.wake.min(self.line.due())
        } else {
            self.wake
        }
    }
    pub fn time_of(&self, clock: u64) -> Ns {
        self.boot.saturating_add(ticks_to_ns(clock, self.hz))
    }
    pub fn clock_at(&self, t: Ns) -> u64 {
        ns_to_ticks(t.saturating_sub(self.boot), self.hz)
    }
}

pub(crate) struct State {
    pub bus: Bus,
    pub boards: Vec<Board>,
    pub now: Ns,
    /// Nothing may happen after this yet: real time hasn't got there.
    allowed: Ns,
    pub closing: bool,
    turns: u64,
}

impl State {
    fn earliest(&self) -> Ns {
        self.boards.iter().map(Board::due).fold(self.bus.earliest_event(), Ns::min)
    }

    /// Run device events until a board is next, and set its limit. `None`: nothing more is
    /// allowed yet.
    fn next_board(&mut self) -> Option<usize> {
        loop {
            let event = self.bus.earliest_event();
            let (i, due) =
                self.boards.iter().map(Board::due).enumerate().min_by_key(|&(_, t)| t)?;
            if self.closing || event.min(due) > self.allowed {
                return None;
            }
            if event <= due {
                self.now = self.now.max(event);
                self.bus.run_earliest_event(self.now);
                continue;
            }
            self.now = self.now.max(due);
            let others = self.boards.iter().enumerate().filter(|&(k, _)| k != i);
            let next = others.map(|(_, b)| b.due()).fold(event, Ns::min);
            let b = &mut self.boards[i];
            b.news = b.line.news(self.now);
            b.limit = next.min(self.allowed).min(b.line.due());
            self.turns += 1;
            return Some(i);
        }
    }
}

pub(crate) struct Core {
    state: Mutex<State>,
    /// One for each board, then the conductor's.
    batons: Vec<Baton>,
}

/// The simulator is closing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Closed;

impl Core {
    pub fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("another simulator thread panicked")
    }

    fn conductor(&self) -> &Baton {
        self.batons.last().unwrap()
    }

    /// Give up the turn until time `wake`, or until input arrives if `asleep`. Called by board
    /// `me`'s thread, which holds the baton. Returns when it has it again.
    pub fn wait_until(
        &self,
        me: usize,
        wake: Ns,
        asleep: bool,
    ) -> Result<MutexGuard<'_, State>, Closed> {
        let mut s = self.lock();
        s.boards[me].wake = wake;
        s.boards[me].asleep = asleep;
        let next = s.next_board();
        if next != Some(me) {
            drop(s);
            next.map_or(self.conductor(), |b| &self.batons[b]).give();
            self.batons[me].wait();
            s = self.lock();
        }
        if s.closing {
            return Err(Closed);
        }
        let b = &mut s.boards[me];
        b.wake = Ns::MAX;
        b.asleep = false;
        Ok(s)
    }
}

fn board_thread(core: Arc<Core>, me: usize, mut firmware: Box<dyn Firmware>) {
    core.batons[me].wait();
    let mut wake = 0;
    while core.wait_until(me, wake, false).is_ok() {
        let exit = firmware.run(&BoardPort::new(core.clone(), me));
        if exit == Exit::Closed {
            break;
        }
        let mut guard = core.lock();
        let s = &mut *guard;
        let t = s.now;
        let name = &s.boards[me].name;
        wake = match exit {
            Exit::Reset => t + BOOT_TIME,
            Exit::Bootloader => {
                eprintln!("{name}: asked for its bootloader; starting it again instead");
                t + BOOT_TIME
            }
            Exit::Failed(why) => {
                eprintln!("{name}: the firmware stopped: {why}");
                Ns::MAX
            }
            Exit::Closed => unreachable!(),
        };
        s.bus.release_board(t, BoardId(me as u8));
        let b = &mut s.boards[me];
        b.line.reset();
        b.boot = wake;
        b.resets += 1;
    }
    core.conductor().give();
}

/// Where real time goes, in nanoseconds, and what each pause was waiting for.
#[derive(Clone, Copy, Debug, Default)]
pub struct Work {
    pub rounds: u64,
    /// Running the boards, devices and machine. Real time over this is the headroom.
    pub active: Ns,
    /// Waiting for Klipper to do what it had to by then.
    pub klipper: Ns,
    /// Pauses because a round took too long, because Linux woke this program late, and because
    /// Klipper took too long.
    pub paused_active: Ns,
    pub paused_late: Ns,
    pub paused_klipper: Ns,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Stats {
    pub now: Ns,
    pub real: Duration,
    pub pace: PaceStats,
    pub work: Work,
    /// Times a board was given the turn.
    pub turns: u64,
}

pub struct Sim {
    core: Arc<Core>,
    threads: Vec<JoinHandle<()>>,
    /// Starts with the first `run`.
    pace: Option<Pace>,
    speed: Speed,
    host_clock: Option<HostClock>,
    work: Work,
    warned: bool,
}

impl Sim {
    /// `devices` name their boards by position in `boards`: `BoardId(0)` is the first.
    pub fn new(
        boards: Vec<BoardSpec>,
        devices: Vec<Box<dyn Device>>,
        world: Box<dyn World + Send>,
        speed: Speed,
    ) -> Sim {
        assert!(!boards.is_empty(), "a simulator needs a board");
        let bus = Bus::new(boards.len(), devices, world);
        let batons = (0..=boards.len()).map(|_| Baton::default()).collect();
        let (boards, firmware): (Vec<_>, Vec<_>) = boards
            .into_iter()
            .map(|spec| {
                let board = Board {
                    name: spec.name,
                    mcu: spec.firmware.mcu().to_string(),
                    uid: spec.uid,
                    line: Line::new(spec.link),
                    chip_celsius: spec.chip_celsius,
                    hz: spec.firmware.clock_hz(),
                    boot: 0,
                    wake: 0,
                    asleep: false,
                    news: (false, false),
                    limit: 0,
                    resets: 0,
                };
                (board, spec.firmware)
            })
            .unzip();
        let state = State { bus, boards, now: 0, allowed: 0, closing: false, turns: 0 };
        let core = Arc::new(Core { state: Mutex::new(state), batons });
        let threads = firmware
            .into_iter()
            .enumerate()
            .map(|(i, fw)| {
                let (core, name) = (core.clone(), core.lock().boards[i].name.clone());
                let start = move || {
                    core.batons[i].claim();
                    board_thread(core, i, fw)
                };
                std::thread::Builder::new().name(name).spawn(start).expect("start a thread")
            })
            .collect();
        Sim { core, threads, pace: None, speed, host_clock: None, work: Work::default(), warned: false }
    }

    /// Let Klipper's host read this simulator's clock. Without it, two-board homing fails after
    /// a pause.
    pub fn share_clock(&mut self, clock: HostClock) {
        self.host_clock = Some(clock);
    }

    /// Run until simulated time `until`, calling `hook` every `every` of simulated time. The hook
    /// returns false to stop early. Always call this from the same thread.
    pub fn run(&mut self, until: Ns, every: Ns, mut hook: impl FnMut(Ns, &mut Bus) -> bool) {
        let core = &*self.core;
        core.conductor().claim();
        let mut s = core.lock();
        let pace = self.pace.get_or_insert_with(|| Pace::new(self.speed));
        let mut next_hook = s.now + every;
        // Each round starts with everything up to `s.now` done, and with Klipper's clock at
        // `s.now`. So that's when Klipper sent whatever has come in since the last round, and
        // it's when the boards get it: no delay for Klipper to misjudge a board's clock by.
        let work = &mut self.work;
        let (mut active, mut late) = (0, 0);
        while s.now < until {
            let start = real_ns();
            if let Some(clock) = &mut self.host_clock {
                clock.wait_for_klipper();
            }
            let ready = real_ns();
            let klipper = (ready - start) as Ns;
            let now = s.now;
            let heard = s.boards.iter_mut().fold(false, |any, b| b.line.take_in(now) | any);
            if heard && !self.warned && self.host_clock.as_ref().is_some_and(|c| !c.in_use()) {
                self.warned = true;
                eprintln!(
                    "WARNING: Klipper isn't reading simulated time, so homing with two boards \
                     will fail after a pause. Start it with firmware/hostclock loaded."
                );
            }
            // Stop at the next hook, so it sees the state at its own time. Stop just after each
            // message to a board, and when each reply has crossed the wire. Then Klipper sees
            // how long a reply really took, and that's how it works out a board's clock.
            let mail = |b: &Board| b.line.due().saturating_add(REPLY).min(b.line.next_out());
            let mail = s.boards.iter().map(mail).fold(Ns::MAX, Ns::min);
            let klipper_stop = self.host_clock.as_ref().map_or(Ns::MAX, HostClock::next_stop);
            let stop = until.min(next_hook).min(mail.min(klipper_stop).max(now + 1));
            let paused = pace.stats.paused;
            let real = pace.allow(now, s.earliest().min(stop));
            s.allowed = real.min(stop);
            let paused = pace.stats.paused - paused;
            // All three may have played a part; blame the longest
            match klipper.max(active).max(late) {
                most if most == active => work.paused_active += paused,
                most if most == late => work.paused_late += paused,
                _ => work.paused_klipper += paused,
            }
            if let Some(clock) = &mut self.host_clock {
                clock.publish(s.allowed);
            }
            if let Some(b) = s.next_board() {
                drop(s);
                core.batons[b].give();
                core.conductor().wait();
                s = core.lock();
            }
            s.now = s.now.max(s.allowed);
            let now = s.now;
            let handed = s.boards.iter_mut().map(|b| b.line.hand_out(now)).sum();
            if let Some(clock) = &mut self.host_clock {
                clock.handed_out(handed);
            }
            if s.now >= next_hook {
                next_hook += every;
                if !hook(now, &mut s.bus) {
                    return;
                }
            }
            let done = real_ns();
            active = (done - ready) as Ns;
            work.rounds += 1;
            work.active += active;
            work.klipper += klipper;
            if self.speed != Speed::Free && s.allowed == real && !pace.is_late(now) {
                let out = s.boards.iter().map(|b| b.line.next_out()).fold(Ns::MAX, Ns::min);
                let klipper = self.host_clock.as_ref().map_or(Ns::MAX, HostClock::next_stop);
                let next = s.earliest().min(out).min(until).min(next_hook).min(klipper);
                let mut fds: Vec<libc::pollfd> = s
                    .boards
                    .iter()
                    .filter_map(|b| b.line.fd())
                    .map(|fd| libc::pollfd { fd, events: libc::POLLIN, revents: 0 })
                    .collect();
                drop(s);
                let sleep = pace.sleep_until(next).max(MIN_SLEEP);
                wait_for_input(&mut fds, sleep);
                late = ((real_ns() - done) as Ns).saturating_sub(sleep.as_nanos() as Ns);
                s = core.lock();
            }
        }
    }

    pub fn now(&self) -> Ns {
        self.core.lock().now
    }

    pub fn stats(&self) -> Stats {
        let s = self.core.lock();
        let (real, pace) = self.pace.as_ref().map(|p| (p.elapsed(), p.stats)).unwrap_or_default();
        Stats { now: s.now, real, pace, work: self.work, turns: s.turns }
    }

    /// Change pacing between runs, after releasing the conductor's lock.
    pub fn set_rate(&mut self, rate: f64) {
        assert!(rate.is_finite() && rate > 0.0);
        self.speed = Speed::Real(rate);
        if let Some(pace) = &mut self.pace {
            pace.rebase(self.core.lock().now, self.speed);
        }
    }

    /// Use the devices and the machine between runs.
    pub fn with_bus<R>(&self, f: impl FnOnce(Ns, &mut Bus) -> R) -> R {
        let mut s = self.core.lock();
        let now = s.now;
        f(now, &mut s.bus)
    }
}

impl Drop for Sim {
    fn drop(&mut self) {
        // After a panic elsewhere the state can't be trusted, and the process is ending anyway
        let Ok(mut s) = self.core.state.lock() else { return };
        s.closing = true;
        drop(s);
        for (i, t) in self.threads.drain(..).enumerate() {
            self.core.batons[i].give();
            let _ = t.join();
        }
    }
}

fn wait_for_input(fds: &mut [libc::pollfd], time: Duration) {
    let time = libc::timespec {
        tv_sec: time.as_secs() as libc::time_t,
        tv_nsec: time.subsec_nanos() as libc::c_long,
    };
    // SAFETY: the array and the time outlive the call
    unsafe {
        libc::ppoll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, &time, std::ptr::null());
    }
}

impl State {
    pub fn read_adc(&mut self, me: usize, t: Ns, pin: u32) -> f32 {
        const CHIP_TEMPERATURE: u32 = 0xfe;
        let b = &self.boards[me];
        self.bus.adc(t, bus::pin(BoardId(me as u8), pin)).unwrap_or_else(|| match pin {
            CHIP_TEMPERATURE => chip::temperature_adc(&b.mcu, b.chip_celsius),
            // Nothing connected: the boards' thermistor inputs have a pull-up resistor
            _ => 1.0,
        })
    }
}
