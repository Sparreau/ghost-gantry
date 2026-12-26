//! Passing the turn between threads. Exactly one thread runs at a time; the rest wait here.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::thread::{self, Thread};

/// Checks before sleeping. Turns often come back within microseconds, and waking a sleeping
/// thread costs more than that.
const SPINS: u32 = 300;

#[derive(Default)]
pub struct Baton {
    given: AtomicBool,
    thread: OnceLock<Thread>,
}

impl Baton {
    /// Call on the thread that will wait.
    pub fn claim(&self) {
        let owner = self.thread.get_or_init(thread::current);
        assert_eq!(owner.id(), thread::current().id(), "a baton has one owner");
    }

    pub fn give(&self) {
        // Sequentially consistent, as is `wait`: either this sees the owner, or the owner's
        // first look sees the baton
        self.given.swap(true, Ordering::SeqCst);
        if let Some(t) = self.thread.get() {
            t.unpark();
        }
    }

    pub fn wait(&self) {
        for _ in 0..SPINS {
            if self.given.swap(false, Ordering::SeqCst) {
                return;
            }
            std::hint::spin_loop();
        }
        while !self.given.swap(false, Ordering::SeqCst) {
            thread::park();
        }
    }
}
