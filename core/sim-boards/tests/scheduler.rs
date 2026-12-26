//! The scheduler's promises, tested with small firmware written in Rust.

mod common;

use common::*;
use sim_boards::link::{Packet, TestLink, Wire};
use sim_boards::port::BoardPort;
use sim_boards::*;
use sim_types::*;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const MS: Ns = 1_000_000;

struct Fake<F> {
    hz: u64,
    run: F,
}

impl<F: FnMut(&BoardPort) -> Result<(), Closed> + Send> Firmware for Fake<F> {
    fn mcu(&self) -> &str {
        "test"
    }
    fn clock_hz(&self) -> u64 {
        self.hz
    }
    fn run(&mut self, port: &BoardPort) -> Exit {
        match (self.run)(port) {
            Ok(()) => Exit::Reset,
            Err(Closed) => Exit::Closed,
        }
    }
}

fn board(
    name: &str,
    hz: u64,
    run: impl FnMut(&BoardPort) -> Result<(), Closed> + Send + 'static,
) -> BoardSpec {
    with_link(name, hz, TestLink::new(Wire::USB), run)
}

fn with_link(
    name: &str,
    hz: u64,
    link: TestLink,
    run: impl FnMut(&BoardPort) -> Result<(), Closed> + Send + 'static,
) -> BoardSpec {
    BoardSpec {
        name: name.into(),
        firmware: Box::new(Fake { hz, run }),
        uid: [0; 12],
        link: Box::new(link),
        chip_celsius: 40.0,
    }
}

/// Toggle a pin every `period` ticks for ever.
fn blinker(pin: u32, period: u64) -> impl FnMut(&BoardPort) -> Result<(), Closed> + Send {
    move |port| {
        for n in 1.. {
            let t = port.sleep(n * period)?;
            assert_eq!(t, n * period, "woke at the time asked for");
            port.run_to(t)?;
            port.drive(t, pin, if n % 2 == 0 { Drive::Low } else { Drive::High });
        }
        Ok(())
    }
}

#[test]
fn boards_interleave_in_exact_time_order() {
    let (a, b) = (pin(0, 'A', 1), pin(1, 'B', 2));
    let log: Log<(Ns, Drive)> = Log::default();
    // The log is shared, and Bus itself panics if time ever goes backwards
    let devices: Vec<Box<dyn Device>> = vec![
        Box::new(Probe { pin: a, log: log.clone() }),
        Box::new(Probe { pin: b, log: log.clone() }),
    ];
    let boards = vec![
        board("a", 180_000_000, blinker(number(a), 1234)),
        board("b", 64_000_000, blinker(number(b), 777)),
    ];
    let mut sim = Sim::new(boards, devices, Box::new(TestWorld::default()), Speed::Free);
    sim.run(10 * MS, MS, |_, _| true);
    let times: Vec<Ns> = log.lock().unwrap().iter().map(|e| e.0).collect();
    assert!(times.is_sorted());
    let mut want: Vec<Ns> = (1..=1458)
        .map(|n| ticks_to_ns(n * 1234, 180_000_000))
        .chain((1..=823).map(|n| ticks_to_ns(n * 777, 64_000_000)))
        .collect();
    want.sort();
    assert_eq!(times, want);
}

/// The whole point: a motor on one board, a switch on the other. The switch must be seen to
/// close at the first look after the step that closes it, never before and never late.
#[test]
fn a_switch_on_one_board_sees_a_motor_on_the_other() {
    const STEP: u64 = 45_000; // 250 us at 180 MHz
    const LOOK: u64 = 640; // 10 us at 64 MHz
    let (motor, switch) = (pin(0, 'F', 11), pin(1, 'B', 6));
    let seen = Arc::new(Mutex::new(None));
    let seen2 = seen.clone();
    let boards = vec![
        board("motor", 180_000_000, blinker(number(motor), STEP)),
        board("switch", 64_000_000, move |port| {
            for n in 1.. {
                let t = port.sleep(n * LOOK)?;
                port.run_to(t)?;
                if port.read(t, number(switch)) {
                    seen2.lock().unwrap().get_or_insert(ticks_to_ns(t, 64_000_000));
                }
            }
            Ok(())
        }),
    ];
    let world = TestWorld { position: 100 };
    let mut sim = Sim::new(
        boards,
        vec![Box::new(Motor(motor)), Box::new(Switch(switch))],
        Box::new(world),
        Speed::Free,
    );
    sim.run(40 * MS, MS, |_, _| true);
    let closes = 100 * 250_000;
    // Looks are every 10 us; the one at exactly the step's time may go either way
    let t = seen.lock().unwrap().unwrap();
    assert!((closes..=closes + 10_000).contains(&t), "closed at {closes}, seen at {t}");
}

#[test]
fn a_waiting_loop_lets_the_others_run() {
    let log: Log<(Ns, Drive)> = Log::default();
    let b = pin(1, 'B', 2);
    let boards = vec![
        // Never sleeps: looks at the clock and a pin, as a busy loop does
        board("busy", 64_000_000, |port| {
            for t in 0.. {
                port.run_to(t * 100)?;
                port.read(t * 100, 3);
            }
            Ok(())
        }),
        board("b", 64_000_000, blinker(number(b), 6400)),
    ];
    let devices: Vec<Box<dyn Device>> = vec![Box::new(Probe { pin: b, log: log.clone() })];
    let mut sim = Sim::new(boards, devices, Box::new(TestWorld::default()), Speed::Free);
    sim.run(5 * MS, MS, |_, _| true);
    assert_eq!(log.lock().unwrap().len(), 50);
}

/// Answers 20 us after its pin is pulled low, by itself.
struct Echo {
    ask: Pin,
    due: Option<Ns>,
    log: Log<Ns>,
}

impl Device for Echo {
    fn name(&self) -> &str {
        "echo"
    }
    fn pins(&self) -> Vec<Pin> {
        vec![self.ask]
    }
    fn on_pin(&mut self, t: Ns, _: Pin, drive: Drive, _: &mut dyn World) {
        if drive == Drive::Low {
            self.due = Some(t + 20_000);
        }
    }
    fn next_event(&self) -> Option<Ns> {
        self.due
    }
    fn on_event(&mut self, t: Ns, _: &mut dyn World) {
        assert_eq!(self.due.take(), Some(t));
        self.log.lock().unwrap().push(t);
    }
}

#[test]
fn a_device_event_cuts_a_boards_turn_short() {
    let ask = pin(0, 'A', 0);
    let log: Log<Ns> = Log::default();
    let events = log.clone();
    let boards = vec![board("a", 1_000_000_000, move |port| {
        port.run_to(1000)?;
        port.drive(1000, number(ask), Drive::Low);
        // The board could have run far ahead, but now something is due at 21000
        assert_eq!(port.limit(), 21_000);
        assert!(events.lock().unwrap().is_empty());
        port.run_to(21_001)?;
        assert_eq!(*events.lock().unwrap(), [21_000]);
        port.sleep(u64::MAX / 2)?;
        Ok(())
    })];
    let echo = Echo { ask, due: None, log: log.clone() };
    let mut sim =
        Sim::new(boards, vec![Box::new(echo)], Box::new(TestWorld::default()), Speed::Free);
    sim.run(MS, MS, |_, _| true);
    assert_eq!(*log.lock().unwrap(), [21_000]);
}

#[test]
fn a_reset_starts_the_clock_and_releases_the_pins() {
    let p = pin(0, 'C', 3);
    let log: Log<(Ns, Drive)> = Log::default();
    let starts = Arc::new(AtomicU32::new(0));
    let count = starts.clone();
    let boards = vec![board("a", 1_000_000_000, move |port| {
        count.fetch_add(1, Ordering::Relaxed);
        port.run_to(1000)?;
        port.drive(1000, number(p), Drive::High);
        port.sleep(2000)?;
        Ok(()) // reset
    })];
    let devices: Vec<Box<dyn Device>> = vec![Box::new(Probe { pin: p, log: log.clone() })];
    let mut sim = Sim::new(boards, devices, Box::new(TestWorld::default()), Speed::Free);
    sim.run(8 * MS, MS, |_, _| true);
    assert_eq!(starts.load(Ordering::Relaxed), 2);
    let floating = Drive::Input(Pull::None);
    assert_eq!(
        *log.lock().unwrap(),
        [
            (1000, Drive::High),
            (2000, floating),
            (5 * MS + 2000 + 1000, Drive::High),
            (5 * MS + 2000 + 2000, floating),
        ]
    );
}

#[test]
fn input_wakes_a_sleeping_board() {
    let link = TestLink::new(Wire::USB);
    let host = link.clone();
    let got: Log<(u64, u8)> = Log::default();
    let log = got.clone();
    let boards = vec![with_link("a", 1_000_000_000, link, move |port| {
        loop {
            let t = port.sleep(u64::MAX / 2)?;
            assert_eq!(port.take_pending(), abi::IRQ_RX);
            let mut b = [0];
            while port.receive(&mut b) > 0 {
                log.lock().unwrap().push((t, b[0]));
            }
        }
    })];
    let speed = Speed::Real(1.0);
    let mut sim = Sim::new(boards, vec![], Box::new(TestWorld::default()), speed);
    sim.run(30 * MS, 10 * MS, |t, _| {
        let n = (t / (10 * MS)) as u8;
        host.to_board.lock().unwrap().push_back(Packet::Bytes(vec![n]));
        true
    });
    let got = got.lock().unwrap();
    // Each arrives at the very time it was sent, however late the PC noticed
    assert_eq!(*got, [(10 * MS, 1), (20 * MS, 2)]);
}

/// Klipper allows for the time CAN frames take, so they must take exactly that.
#[test]
fn can_frames_take_time_on_the_wire() {
    let link = TestLink::new(Wire::can(1_000_000));
    let host = link.clone();
    let got: Log<(u64, u8)> = Log::default();
    let sent: Log<u64> = Log::default();
    let (got2, sent2) = (got.clone(), sent.clone());
    let frame = |n| abi::CanFrame { id: 0x108, len: 8, data: [n; 8] };
    let boards = vec![with_link("a", 1_000_000_000, link, move |port| {
        for _ in 0..3 {
            let t = port.sleep(u64::MAX / 2)?;
            got2.lock().unwrap().push((t, port.receive_can().unwrap().data[0]));
        }
        let mut t = port.sleep(u64::MAX / 2)?;
        assert_eq!(port.take_pending(), abi::IRQ_RX);
        // The chip holds three; the fourth waits until the first has gone
        for n in 0..5 {
            while !port.send_can(&frame(n)) {
                t = port.sleep(u64::MAX / 2)?;
                assert_eq!(port.take_pending(), abi::IRQ_TX_READY);
            }
            sent2.lock().unwrap().push(t);
        }
        port.sleep(u64::MAX / 2)?;
        Ok(())
    })];
    for n in 0..3 {
        host.to_board.lock().unwrap().push_back(Packet::Frame(frame(n)));
    }
    let mut sim = Sim::new(boards, vec![], Box::new(TestWorld::default()), Speed::Free);
    let mut out = vec![];
    sim.run(5 * MS, 1000, |t, _| {
        out.extend(host.from_board.lock().unwrap().drain(..).map(|_| t));
        if t == 2 * MS {
            host.to_board.lock().unwrap().push_back(Packet::Frame(frame(9)));
        }
        true
    });
    // 8 bytes and 47 other bits at 1 us each; the last 4 are the gap to the next frame
    let us = 1000;
    assert_eq!(*got.lock().unwrap(), [(107 * us, 0), (218 * us, 1), (329 * us, 2)]);
    let start = 2 * MS + 107 * us;
    let sent = sent.lock().unwrap();
    assert_eq!(*sent, [start, start, start, start + 107 * us, start + 218 * us]);
    let arrived: Vec<u64> = (0..5).map(|n| start + (107 + 111 * n) * us).collect();
    assert_eq!(out, arrived);
}

/// A stall in the middle of a run: simulated time must not jump, so nothing the firmware
/// scheduled is ever late by its own clock. Up to 250 ms is made up for.
#[test]
fn a_stall_pauses_simulated_time() {
    let boards = vec![board("a", 1_000_000_000, blinker(1, 100_000))];
    let speed = Speed::Real(1.0);
    let mut sim = Sim::new(boards, vec![], Box::new(TestWorld::default()), speed);
    let mut stalled = false;
    sim.run(100 * MS, 10 * MS, |t, _| {
        if t >= 50 * MS && !stalled {
            stalled = true;
            std::thread::sleep(Duration::from_millis(600));
        }
        true
    });
    let s = sim.stats();
    assert_eq!(s.now, 100 * MS);
    assert!(s.pace.longest >= 340 * MS, "{s:?}");
    assert!(s.real >= Duration::from_millis(640), "{s:?}");
}
