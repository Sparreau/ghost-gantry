//! How simulated time follows real time: at the same speed, never jumping ahead. If the program
//! or Klipper stalls, simulated time stops too, runs faster for a moment to make up for a little of
//! it, then carries on at normal speed. Klipper's host reads the same clock (`host_clock.rs`), so
//! it can't tell.

use crate::host_clock::real_ns;
use sim_types::Ns;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Speed {
    /// This many times real time: normally 1. Klipper follows if it reads the shared clock.
    Real(f64),
    /// As fast as possible, for tests with no real Klipper host.
    Free,
}

/// Simulated time moves at most this much before every board has caught up.
const MAX_STEP: Ns = 5_000_000;
/// Being late by less than this is made up for; the rest of a longer delay is a pause. Klipper
/// often works for some tens of milliseconds, and time stands still meanwhile.
const CATCH_UP: Ns = 250_000_000;
/// The longest sleep: less than that, or sleeping would look like a stall. This is also the
/// largest step in the time Klipper's host sees, when the PC keeps up.
const MAX_SLEEP: Duration = Duration::from_millis(1);

#[derive(Clone, Copy, Debug, Default)]
pub struct PaceStats {
    /// Times simulated time was paused, the total and the longest.
    pub pauses: u64,
    pub paused: Ns,
    pub longest: Ns,
}

pub struct Pace {
    speed: Speed,
    /// Real time when simulated time was 0, had there been no pauses.
    start: i64,
    /// What pauses have taken off simulated time.
    offset: i64,
    pub stats: PaceStats,
}

impl Pace {
    pub fn new(speed: Speed) -> Pace {
        Pace { speed, start: real_ns(), offset: 0, stats: PaceStats::default() }
    }

    /// Anchor the new slope at the current virtual instant. Elapsed wall time, including
    /// an inspection pause, must never be replayed at the new rate.
    pub fn rebase(&mut self, now: Ns, speed: Speed) {
        self.speed = speed;
        self.offset = now as i64 - self.scaled(real_ns() - self.start);
    }

    /// Everything up to simulated time `now` is done, and the next thing happens at `due`.
    /// Returns the time that everything may now run up to.
    pub fn allow(&mut self, now: Ns, due: Ns) -> Ns {
        self.allow_at(real_ns() - self.start, now, due)
    }

    fn allow_at(&mut self, elapsed: i64, now: Ns, due: Ns) -> Ns {
        if self.speed == Speed::Free {
            return due.max(now).saturating_add(1_000_000);
        }
        let target = self.target(elapsed);
        let pause = target.saturating_sub(now + CATCH_UP);
        if pause > 0 {
            self.offset -= pause as i64;
            self.stats.pauses += 1;
            self.stats.paused += pause;
            self.stats.longest = self.stats.longest.max(pause);
        }
        now.max((target - pause).min(now + MAX_STEP))
    }

    /// Whether simulated time is late, so there's no time to sleep.
    pub fn is_late(&self, now: Ns) -> bool {
        self.speed != Speed::Free && self.target(real_ns() - self.start) > now + MAX_STEP
    }

    fn target(&self, elapsed: i64) -> Ns {
        (self.scaled(elapsed) + self.offset).max(0) as Ns
    }

    fn scaled(&self, elapsed: i64) -> i64 {
        match self.speed {
            Speed::Real(speed) if speed != 1.0 => (elapsed as f64 * speed) as i64,
            _ => elapsed,
        }
    }

    /// Real time to sleep before simulated time `t`.
    pub fn sleep_until(&self, t: Ns) -> Duration {
        let Speed::Real(speed) = self.speed else { return Duration::ZERO };
        let now = self.scaled(real_ns() - self.start) + self.offset;
        let wait = (t.min(i64::MAX as Ns) as i64 - now).max(0);
        Duration::from_nanos((wait as f64 / speed) as u64).min(MAX_SLEEP.div_f64(speed.max(1.0)))
    }

    pub fn elapsed(&self) -> Duration {
        Duration::from_nanos((real_ns() - self.start) as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Ns = 1_000_000;

    #[test]
    fn follows_real_time_and_pauses_for_a_stall() {
        let mut p = Pace::new(Speed::Real(1.0));
        let mut now = 0;
        let mut allow = |real_ms: i64| {
            now = p.allow_at(real_ms * 1_000_000, now, 0);
            (now / MS, p.stats.pauses, p.stats.paused / MS)
        };
        assert_eq!(allow(2), (2, 0, 0));
        // A little late: caught up
        assert_eq!(allow(6), (6, 0, 0));
        // The program stops for 500 ms: 250 ms are made up for, in small steps, the rest is a pause
        assert_eq!(allow(506), (11, 1, 250));
        assert_eq!(allow(506), (16, 1, 250));
        for _ in 0..60 {
            allow(507);
        }
        // Afterwards time runs at normal speed from there
        assert_eq!(allow(507), (257, 1, 250));
        assert_eq!(allow(511), (261, 1, 250));
    }
}
