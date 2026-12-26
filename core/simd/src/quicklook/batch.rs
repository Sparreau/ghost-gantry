//! Reads what Klipper's batch mode wrote for one board: the bytes the board would have been sent.
//! They hold no times, and clocks of only 32 bits; `dw_quicklook.py` adds the full clock at every
//! flush.

use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::Read;
use std::path::PathBuf;

/// Klipper's message blocks are this long, in bytes.
const BLOCK: std::ops::RangeInclusive<usize> = 5..=64;
const SYNC: u8 = 0x7e;
const MARK: &[u8] = b"DW";
/// How far before the latest time mark a step may be, in seconds. They're sorted by when they start,
/// so none should be, and one this much earlier has a clock that went around.
const EARLY_S: f64 = 0.1;
const READ: usize = 1 << 18;

/// A file that another program is still writing.
pub struct Tail {
    path: PathBuf,
    file: Option<File>,
    pub read: u64,
}

impl Tail {
    pub fn new(path: PathBuf) -> Tail {
        Tail { path, file: None, read: 0 }
    }

    /// Adds what's new. Says whether there was anything.
    pub fn more(&mut self, out: &mut Vec<u8>) -> Result<bool, String> {
        let at = |e: std::io::Error| format!("{}: {e}", self.path.display());
        let file = match &mut self.file {
            Some(file) => file,
            None if !self.path.exists() => return Ok(false),
            none => none.insert(File::open(&self.path).map_err(at)?),
        };
        let n = file.take(READ as u64).read_to_end(out).map_err(at)?;
        self.read += n as u64;
        Ok(n > 0)
    }
}

#[derive(Clone, Copy)]
enum Message {
    Step,
    Dir,
    Reset,
    Ping,
    Other,
}

/// What a board's messages mean, from its firmware.
pub struct Dictionary {
    pub hz: f64,
    /// By message number: what it is, and whether each argument is a string.
    messages: HashMap<i32, (Message, Vec<bool>)>,
}

impl Dictionary {
    pub fn parse(text: &str) -> Result<Dictionary, String> {
        let all: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
        let hz = &all["config"]["CLOCK_FREQ"];
        let hz = hz.as_f64().filter(|hz| *hz > 0.0).ok_or("it has no CLOCK_FREQ")?;
        let commands = all["commands"].as_object().ok_or("it has no commands")?;
        let mut messages = HashMap::new();
        for (format, number) in commands {
            let mut words = format.split(' ');
            let message = match words.next().unwrap_or_default() {
                "queue_step" => Message::Step,
                "set_next_step_dir" => Message::Dir,
                "reset_step_clock" => Message::Reset,
                "debug_ping" => Message::Ping,
                _ => Message::Other,
            };
            let strings = words.map(|w| w.ends_with('s')).collect();
            let number = number.as_i64().ok_or("a command without a number")?;
            messages.insert(number as i32, (message, strings));
        }
        Ok(Dictionary { hz, messages })
    }
}

/// One `queue_step`: `count` steps, the first at `clock`, then `interval` later, which grows by
/// `add` each time.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Run {
    clock: u64,
    interval: i64,
    add: i64,
    count: u32,
    dir: bool,
}

#[derive(Default)]
pub struct Stepper {
    runs: VecDeque<Run>,
    /// The latest step sent, and the direction pin's level for the next.
    clock: u64,
    dir: bool,
}

impl Stepper {
    /// The next step's clock and direction.
    #[inline]
    pub fn peek(&self) -> Option<(u64, bool)> {
        self.runs.front().map(|r| (r.clock, r.dir))
    }

    #[inline]
    pub fn pop(&mut self) {
        let Some(r) = self.runs.front_mut() else {
            return;
        };
        r.count -= 1;
        if r.count == 0 {
            self.runs.pop_front();
            return;
        }
        r.interval += r.add;
        r.clock = r.clock.wrapping_add_signed(r.interval);
    }
}

pub struct Board {
    pub dictionary: Dictionary,
    tail: Tail,
    bytes: Vec<u8>,
    /// By Klipper's number for it. Only those in `watch`.
    steppers: Vec<Option<Stepper>>,
    /// Every step up to here has been read, and none after this is earlier.
    mark: u64,
    finished: bool,
    /// Steps whose clock had gone around since the one before.
    pub lifted: u64,
}

impl Board {
    pub fn new(dictionary: Dictionary, path: PathBuf) -> Board {
        Board {
            dictionary,
            tail: Tail::new(path),
            bytes: Vec::new(),
            steppers: Vec::new(),
            mark: 0,
            finished: false,
            lifted: 0,
        }
    }

    pub fn watch(&mut self, oid: usize) {
        if self.steppers.len() <= oid {
            self.steppers.resize_with(oid + 1, || None);
        }
        self.steppers[oid] = Some(Stepper::default());
    }

    #[inline]
    pub fn stepper(&mut self, oid: usize) -> &mut Stepper {
        self.steppers[oid].as_mut().expect("it's watched")
    }

    /// Up to when all the steps are here, in seconds.
    pub fn until(&self) -> f64 {
        if self.finished { f64::INFINITY } else { self.mark as f64 / self.dictionary.hz }
    }

    /// Klipper has stopped writing, and all of it has been read.
    pub fn finish(&mut self) -> Result<(), String> {
        self.finished = true;
        match self.bytes.len() {
            0 => Ok(()),
            n => Err(format!("{}: it ends with {n} odd bytes", self.tail.path.display())),
        }
    }

    /// Reads on. Says whether there was anything new.
    pub fn read(&mut self) -> Result<bool, String> {
        let from = self.tail.read - self.bytes.len() as u64;
        let mut bytes = std::mem::take(&mut self.bytes);
        let more = self.tail.more(&mut bytes)?;
        let used = self
            .blocks(&bytes)
            .map_err(|(at, e)| format!("{}, byte {}: {e}", self.tail.path.display(), from + at))?;
        bytes.drain(..used);
        self.bytes = bytes;
        Ok(more)
    }

    /// Takes in every whole block. Returns how many bytes that was.
    fn blocks(&mut self, bytes: &[u8]) -> Result<usize, (u64, String)> {
        let mut at = 0;
        while let Some(&len) = bytes.get(at) {
            let len = len as usize;
            if !BLOCK.contains(&len) {
                return Err((at as u64, "not a message block".into()));
            }
            let Some(block) = bytes.get(at..at + len) else {
                break;
            };
            if block[len - 1] != SYNC {
                return Err((at as u64, "a message block doesn't end where it should".into()));
            }
            self.block(&block[2..len - 3]).map_err(|e| (at as u64, e))?;
            at += len;
        }
        Ok(at)
    }

    fn block(&mut self, mut rest: &[u8]) -> Result<(), String> {
        while !rest.is_empty() {
            let number = int(&mut rest)?;
            let (message, strings) = self
                .dictionary
                .messages
                .get(&number)
                .ok_or_else(|| format!("message {number} isn't in the dictionary"))?;
            let message = *message;
            let (mut ints, mut n, mut text) = ([0i32; 4], 0, &[][..]);
            for is_string in strings {
                if *is_string {
                    text = string(&mut rest)?;
                } else {
                    let v = int(&mut rest)?;
                    if n < ints.len() {
                        ints[n] = v;
                        n += 1;
                    }
                }
            }
            self.message(message, ints, text);
        }
        Ok(())
    }

    fn message(&mut self, message: Message, [oid, a, b, c]: [i32; 4], text: &[u8]) {
        if let Message::Ping = message {
            if let Some(clock) = text.strip_prefix(MARK).and_then(|c| c.try_into().ok()) {
                self.mark = self.mark.max(u64::from_le_bytes(clock));
            }
            return;
        }
        let Some(Some(s)) = self.steppers.get_mut(oid as usize) else {
            return;
        };
        match message {
            Message::Dir => s.dir = a != 0,
            Message::Reset => s.clock = a as u32 as u64,
            Message::Step if b as u16 > 0 => {
                let mut run = Run {
                    clock: s.clock + a as u32 as u64,
                    interval: a as u32 as i64,
                    add: c as i16 as i64,
                    count: b as u16 as u32,
                    dir: s.dir,
                };
                // After a long rest, only the lowest 32 bits of the first step's clock were sent
                let earliest = self.mark.saturating_sub((EARLY_S * self.dictionary.hz) as u64);
                if run.clock < earliest {
                    run.clock += (earliest - run.clock).div_ceil(1 << 32) << 32;
                    self.lifted += 1;
                }
                let n = run.count as i64;
                let last = run.interval * (n - 1) + run.add * (n * (n - 1) / 2);
                s.clock = run.clock.wrapping_add_signed(last);
                s.runs.push_back(run);
            }
            _ => {}
        }
    }
}

/// Klipper's variable-length number.
#[inline]
fn int(rest: &mut &[u8]) -> Result<i32, String> {
    let mut next = || {
        let (&b, more) = rest.split_first().ok_or("a message is cut off")?;
        *rest = more;
        Ok::<u8, String>(b)
    };
    let mut b = next()?;
    let mut v = (b & 0x7f) as u32;
    if b & 0x60 == 0x60 {
        v |= !0x1f;
    }
    while b & 0x80 != 0 {
        b = next()?;
        v = v << 7 | (b & 0x7f) as u32;
    }
    Ok(v as i32)
}

fn string<'a>(rest: &mut &'a [u8]) -> Result<&'a [u8], String> {
    let (&len, more) = rest.split_first().ok_or("a message is cut off")?;
    let (text, more) = more.split_at_checked(len as usize).ok_or("a message is cut off")?;
    *rest = more;
    Ok(text)
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub const DICTIONARY: &str = r#"{"config": {"CLOCK_FREQ": 1000000}, "commands": {
        "queue_step oid=%c interval=%u count=%hu add=%hi": 5,
        "set_next_step_dir oid=%c dir=%c": 6,
        "reset_step_clock oid=%c clock=%u": 7,
        "debug_ping data=%*s": 130,
        "spi_send oid=%c data=%*s": 9}}"#;

    /// As Klipper does it: chelper/msgblock.c.
    fn put(out: &mut Vec<u8>, v: i32) {
        for (shift, most) in [(28, 26), (21, 19), (14, 12), (7, 5)] {
            if !(-(1i64 << most)..3i64 << most).contains(&(v as i64)) {
                out.push((v >> shift) as u8 & 0x7f | 0x80);
            }
        }
        out.push(v as u8 & 0x7f);
    }

    fn put_all(out: &mut Vec<u8>, all: &[i32]) {
        all.iter().for_each(|v| put(out, *v));
    }

    pub enum M {
        Step(u8, u32, u16, i16),
        Dir(u8, bool),
        Reset(u8),
        Mark(u64),
        Spi(u8, Vec<u8>),
    }

    pub fn block(messages: &[M]) -> Vec<u8> {
        let mut body = Vec::new();
        for m in messages {
            match m {
                M::Step(oid, interval, count, add) => {
                    let rest = [*interval as i32, *count as i32, *add as i32];
                    put_all(&mut body, &[5, *oid as i32]);
                    put_all(&mut body, &rest);
                }
                M::Dir(oid, dir) => put_all(&mut body, &[6, *oid as i32, *dir as i32]),
                M::Reset(oid) => put_all(&mut body, &[7, *oid as i32, 0]),
                M::Mark(clock) => {
                    put(&mut body, 130);
                    body.push(10);
                    body.extend(b"DW");
                    body.extend(clock.to_le_bytes());
                }
                M::Spi(oid, data) => {
                    put_all(&mut body, &[9, *oid as i32]);
                    body.push(data.len() as u8);
                    body.extend(data);
                }
            }
        }
        let mut out = vec![body.len() as u8 + 5, 0x10];
        out.extend(body);
        out.extend([0, 0, SYNC]);
        out
    }

    fn board() -> Board {
        let mut b = Board::new(Dictionary::parse(DICTIONARY).unwrap(), "nowhere".into());
        b.watch(1);
        b.watch(4);
        b
    }

    fn steps(b: &mut Board, oid: usize) -> Vec<(u64, bool)> {
        std::iter::from_fn(|| {
            let step = b.stepper(oid).peek()?;
            b.stepper(oid).pop();
            Some(step)
        })
        .collect()
    }

    #[test]
    fn numbers_survive_the_round_trip() {
        for v in [0, 1, 95, 96, -32, -33, 12287, 12288, -4096, -4097, 1 << 20, i32::MAX, i32::MIN, -1]
        {
            let mut out = Vec::new();
            put(&mut out, v);
            assert_eq!(int(&mut &out[..]), Ok(v), "{out:x?}");
        }
    }

    #[test]
    fn steps_come_out_when_the_board_would_make_them() {
        let mut b = board();
        let mut bytes = block(&[M::Dir(1, true), M::Step(1, 1000, 3, -10), M::Spi(4, vec![5; 9])]);
        bytes.extend(block(&[M::Dir(1, false), M::Step(1, 500, 1, 0), M::Step(4, 70_000, 2, 0)]));
        bytes.extend(block(&[M::Step(9, 1, 1, 0)])); // nobody asked for this one
        let half = &bytes[..bytes.len() - 3];
        let used = b.blocks(half).unwrap();
        assert!(used < half.len());
        assert_eq!(b.blocks(&bytes[used..]), Ok(bytes.len() - used));
        let one = [(1000, true), (1990, true), (2970, true), (3470, false)];
        assert_eq!(steps(&mut b, 1), one);
        assert_eq!(steps(&mut b, 4), [(70_000, false), (140_000, false)]);
    }

    /// Klipper resets a stepper's clock after homing, and sends only the lowest 32 bits of a step
    /// after a rest of any length.
    #[test]
    fn a_clock_that_went_around_is_put_right() {
        let mut b = board();
        let round = 1u64 << 32;
        let late = 3 * round + 5_000;
        let mut bytes = block(&[M::Step(1, 1000, 2, 0), M::Mark(3 * round), M::Reset(1)]);
        bytes.extend(block(&[M::Step(1, late as u32, 1, 0), M::Step(1, 100, 2, 0)]));
        // This one rested for longer than a round, without a reset
        let from = 2 * round + 10;
        bytes.extend(block(&[M::Mark(late + 200), M::Mark(6 * round + 900)]));
        bytes.extend(block(&[M::Step(4, from as u32, 1, 0)]));
        b.blocks(&bytes).unwrap();
        assert_eq!(steps(&mut b, 1).map_clock(), [1000, 2000, late, late + 100, late + 200]);
        // 0.1 s before the mark still counts as after it
        assert_eq!(steps(&mut b, 4).map_clock(), [6 * round + 10]);
        assert_eq!(b.lifted, 2);
        assert_eq!(b.until(), (6 * round + 900) as f64 / 1e6);
    }

    trait Clocks {
        fn map_clock(self) -> Vec<u64>;
    }
    impl Clocks for Vec<(u64, bool)> {
        fn map_clock(self) -> Vec<u64> {
            self.into_iter().map(|s| s.0).collect()
        }
    }

    #[test]
    fn anything_else_is_refused() {
        assert!(board().blocks(b"G28\nG1 X10\n").is_err());
        let mut odd = block(&[M::Dir(1, true)]);
        odd[2] = 77;
        assert!(board().blocks(&odd).unwrap_err().1.contains("77"));
    }
}
