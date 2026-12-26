//! Publishes simulated time to Klipper's host, which reads it instead of Linux's clock, and holds
//! it while Klipper works. `firmware/hostclock/dw_hostclock.c` is the other half and says why:
//! change both together.

use sim_types::Ns;
use std::ffi::CString;
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, AtomicI64, AtomicU64, Ordering};
use std::time::{Duration, Instant};

const MAGIC: u64 = u64::from_le_bytes(*b"DWCLCK07");
const THREADS: usize = 128;
/// `until` for a thread that's working. Any other value but 0 is the time it waits for.
const WORKING: i64 = 1;

/// One of Klipper's threads.
#[repr(C)]
struct Thread {
    /// 0: no thread.
    until: AtomicI64,
    /// Wake-ups written to its pipe that it hasn't read.
    kicks: AtomicI32,
    /// It waits in `poll()`, so a kick wakes it. One that sleeps reads its kicks later.
    polls: AtomicI32,
}

/// Everything but `now` is written by Klipper's half.
#[repr(C)]
struct Page {
    magic: AtomicU64,
    now: AtomicI64,
    /// Klipper's process id, once it has opened this.
    user: AtomicI32,
    unused: i32,
    /// Bytes from the boards that Klipper has read.
    read: AtomicI64,
    /// Goes up after each change to a thread.
    changes: AtomicI64,
    threads: [Thread; THREADS],
}

const PAGE_SIZE: usize = 4096;
const _: () = assert!(std::mem::size_of::<Page>() <= PAGE_SIZE);

/// `simd` and Klipper each lock one byte of the page's file for as long as they live.
const KLIPPER_LIVES: libc::off_t = 0;
const SIMD_LIVES: libc::off_t = 1;

/// How long a thread takes to notice that its time has come. Time goes on this far meanwhile. It
/// doesn't add up: once awake, a thread stops the clock until it has done its work.
const WAKING: i64 = 2_000_000;
/// How long to wait before deciding that Klipper has thrown bytes away, as it does with the first
/// few when it opens a serial port, or has closed the port. All its threads are waiting then.
/// Also how long to wait for a wake-up between them that never comes.
const UNREAD_FOR: Duration = Duration::from_secs(1);
/// How often to see whether Klipper still lives, and when to say that it's taking long.
const CHECK_EVERY: Duration = Duration::from_millis(100);
const SAY_AFTER: Duration = Duration::from_secs(5);

pub struct HostClock {
    page: *mut Page,
    file: File,
    /// Klipper's time when simulated time is 0. Linux's clock then, so that Klipper's time only
    /// goes up, even if the simulator is started again.
    start: i64,
    /// Bytes handed to Klipper since the start, and how many of them it will never read.
    handed: i64,
    lost: i64,
    /// Klipper isn't reading: how much it had read when it stopped. While it restarts, the boards
    /// go on talking to nobody.
    deaf: Option<i64>,
    /// For each thread, a pipe that wakes it, and the last time it was woken for.
    wake: Vec<(File, i64)>,
}

// SAFETY: the page is only touched with atomic operations
unsafe impl Send for HostClock {}

/// Linux's CLOCK_MONOTONIC_RAW in nanoseconds: the clock Klipper reads.
pub fn real_ns() -> i64 {
    // SAFETY: writes to a local structure
    let t = unsafe {
        let mut t: libc::timespec = std::mem::zeroed();
        libc::clock_gettime(libc::CLOCK_MONOTONIC_RAW, &mut t);
        t
    };
    t.tv_sec * 1_000_000_000 + t.tv_nsec
}

fn lock_at(kind: libc::c_int, byte: libc::off_t) -> libc::flock {
    // SAFETY: a plain structure
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = kind as libc::c_short;
    lock.l_whence = libc::SEEK_SET as libc::c_short;
    (lock.l_start, lock.l_len) = (byte, 1);
    lock
}

fn wake_pipe(path: &Path) -> io::Result<File> {
    let name = CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: a valid string. Fails if it's there already, which is fine
    unsafe { libc::mkfifo(name.as_ptr(), 0o666) };
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o666))?;
    // Open for both, so that it can be opened before Klipper and never breaks after it
    let flags = libc::O_NONBLOCK;
    std::fs::OpenOptions::new().read(true).write(true).custom_flags(flags).open(path)
}

impl HostClock {
    /// Create the page. Klipper opens it when it starts, so do this before linking serial ports.
    pub fn create(path: &Path) -> io::Result<HostClock> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let pipes = PathBuf::from(format!("{}.wake", path.display()));
        std::fs::create_dir_all(&pipes)?;
        let wake = (0..THREADS)
            .map(|i| Ok((wake_pipe(&pipes.join(i.to_string()))?, 0)))
            .collect::<io::Result<_>>()?;
        // Keep an old page: Klipper may still have it open
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        file.set_len(PAGE_SIZE as u64)?;
        let lock = lock_at(libc::F_RDLCK, SIMD_LIVES);
        // SAFETY: a shared mapping of a file at least this long, checked before use
        let page = unsafe {
            libc::fcntl(file.as_raw_fd(), libc::F_OFD_SETLK, &lock);
            let access = libc::PROT_READ | libc::PROT_WRITE;
            let fd = file.as_raw_fd();
            libc::mmap(std::ptr::null_mut(), PAGE_SIZE, access, libc::MAP_SHARED, fd, 0)
        };
        if page == libc::MAP_FAILED {
            return Err(io::Error::last_os_error());
        }
        // Klipper may run as another user
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o666))?;
        let page = page.cast();
        let clock = HostClock { page, file, start: real_ns(), handed: 0, lost: 0, deaf: None, wake };
        let page = clock.page();
        page.user.store(0, Ordering::SeqCst);
        page.read.store(0, Ordering::SeqCst);
        clock.set(0);
        Ok(clock)
    }

    fn page(&self) -> &Page {
        // SAFETY: mapped until `drop`
        unsafe { &*self.page }
    }

    fn set(&self, now: Ns) {
        self.page().now.store(self.start + now as i64, Ordering::SeqCst);
        self.page().magic.store(MAGIC, Ordering::SeqCst);
    }

    /// Move Klipper's clock to `now`, and wake the threads that were waiting for that.
    pub fn publish(&mut self, now: Ns) {
        self.set(now);
        self.wake_threads();
    }

    fn wake_threads(&mut self) {
        // SAFETY: as in `page`, which would borrow `wake` too
        let page = unsafe { &*self.page };
        let now = page.now.load(Ordering::SeqCst);
        for (thread, (pipe, woken)) in page.threads.iter().zip(&mut self.wake) {
            let until = thread.until.load(Ordering::SeqCst);
            if until > WORKING && until <= now && until != *woken {
                *woken = until;
                // A full pipe wakes it too
                let _ = pipe.write(&[0]);
            }
        }
    }

    /// When simulated time must next stop for one of Klipper's threads: to wake it, or to wait
    /// until it's awake.
    pub fn next_stop(&self) -> Ns {
        // One that died leaves its last times behind
        if !self.in_use() {
            return Ns::MAX;
        }
        let page = self.page();
        let now = page.now.load(Ordering::SeqCst);
        let stop = page.threads.iter().filter_map(|t| match t.until.load(Ordering::SeqCst) {
            0 | WORKING => None,
            until if until > now => Some(until),
            until => Some(until.saturating_add(WAKING)),
        });
        stop.min().map_or(Ns::MAX, |stop| (stop - self.start).max(0) as Ns)
    }

    /// Whether a Klipper has loaded the other half.
    pub fn in_use(&self) -> bool {
        self.page().user.load(Ordering::SeqCst) != 0
    }

    fn klipper_lives(&self) -> bool {
        let mut lock = lock_at(libc::F_WRLCK, KLIPPER_LIVES);
        // SAFETY: only fills in `lock`
        let failed = unsafe { libc::fcntl(self.file.as_raw_fd(), libc::F_OFD_GETLK, &mut lock) };
        failed != 0 || lock.l_type != libc::F_UNLCK as libc::c_short
    }

    /// The boards have given Klipper this many more bytes to read.
    pub fn handed_out(&mut self, bytes: usize) {
        self.handed += bytes as i64;
    }

    /// Wait until Klipper has done everything it had to do by now, however long that takes.
    pub fn wait_for_klipper(&mut self) {
        if !self.in_use() {
            self.lost = self.handed;
            return;
        }
        // Waits are added up from the sleeps, none counting for more than a millisecond. If the
        // PC stops for a while, Klipper couldn't do anything then either
        let (mut waited, mut ignored) = (Duration::ZERO, (0, Duration::ZERO));
        let (mut check_at, mut told) = (CHECK_EVERY, false);
        for n in 0.. {
            self.wake_threads();
            let behind = self.behind();
            if behind == Behind::No {
                break;
            }
            if n < 200 {
                std::hint::spin_loop();
                continue;
            }
            let start = Instant::now();
            std::thread::sleep(Duration::from_micros(20));
            let slept = start.elapsed().min(Duration::from_millis(1));
            waited += slept;
            // How long the same bytes have been left unread, or a kick, while no thread was working
            let unread = self.unread();
            if ignored.0 != unread {
                ignored = (unread, Duration::ZERO);
            } else if behind != Behind::Working {
                ignored.1 += slept;
            }
            if ignored.1 > UNREAD_FOR && behind == Behind::Kicked {
                eprintln!("simd: one of Klipper's threads never got its wake-up, so time goes on");
                self.page().threads.iter().for_each(|t| t.kicks.store(0, Ordering::SeqCst));
                ignored.1 = Duration::ZERO;
            } else if ignored.1 > UNREAD_FOR {
                let bytes = unread - self.lost;
                eprintln!("simd: Klipper left {bytes} bytes unread, as it does on (re)connecting");
                self.lost = unread;
                self.deaf = Some(self.page().read.load(Ordering::SeqCst));
            }
            if waited > check_at {
                check_at += CHECK_EVERY;
                if !self.klipper_lives() {
                    eprintln!("simd: Klipper has stopped, so time goes on without it");
                    self.page().user.store(0, Ordering::SeqCst);
                    return;
                }
                if waited > SAY_AFTER && !told {
                    told = true;
                    eprintln!("simd: Klipper has been busy for {SAY_AFTER:?}; time waits for it");
                }
            }
        }
        if told {
            eprintln!("simd: Klipper is done, after {:.0} s", waited.as_secs_f64());
        }
    }

    fn unread(&self) -> i64 {
        self.handed - self.page().read.load(Ordering::SeqCst)
    }

    fn behind(&mut self) -> Behind {
        let unread = self.unread();
        self.deaf = self.deaf.filter(|&read| read == self.page().read.load(Ordering::SeqCst));
        // What seemed lost may still turn up
        self.lost = if self.deaf.is_some() { unread } else { self.lost.min(unread) };
        let page = self.page();
        let changes = page.changes.load(Ordering::SeqCst);
        let now = page.now.load(Ordering::SeqCst);
        let mut kicked = false;
        for thread in &page.threads {
            match thread.until.load(Ordering::SeqCst) {
                0 => continue,
                WORKING => return Behind::Working,
                until if until.saturating_add(WAKING) <= now => return Behind::Working,
                _ => {}
            }
            kicked |= thread.polls.load(Ordering::SeqCst) != 0 && thread.kicks.load(Ordering::SeqCst) > 0;
        }
        if kicked {
            Behind::Kicked
        } else if unread > self.lost {
            Behind::Unread
        } else if page.changes.load(Ordering::SeqCst) != changes {
            // One may have woken another between the looks at the two
            Behind::Working
        } else {
            Behind::No
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Behind {
    No,
    /// Every thread is waiting, but bytes from the boards haven't been read.
    Unread,
    /// Every thread is waiting, but one has been sent a wake-up.
    Kicked,
    /// A thread has something to do.
    Working,
}

impl Drop for HostClock {
    fn drop(&mut self) {
        // SAFETY: `create` mapped it
        unsafe { libc::munmap(self.page.cast(), PAGE_SIZE) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread::sleep;

    const MS: Ns = 1_000_000;

    /// A clock with a stand-in for Klipper's half: its page and the lock that says it lives.
    fn clock(name: &str) -> (HostClock, &'static Page, File) {
        let dir = std::env::temp_dir().join(format!("gg-clock-{name}-{}", std::process::id()));
        let clock = HostClock::create(&dir.join("clock")).unwrap();
        // SAFETY: each test keeps the clock, and so the mapping, until its last use of the page
        let page: &'static Page = unsafe { &*clock.page };
        page.user.store(1, Ordering::SeqCst);
        let file = File::options().read(true).write(true).open(dir.join("clock")).unwrap();
        let lock = lock_at(libc::F_RDLCK, KLIPPER_LIVES);
        // SAFETY: a valid file and structure
        assert_eq!(unsafe { libc::fcntl(file.as_raw_fd(), libc::F_OFD_SETLK, &lock) }, 0);
        (clock, page, file)
    }

    fn time(f: impl FnOnce()) -> Duration {
        let start = Instant::now();
        f();
        start.elapsed()
    }

    #[test]
    fn time_stands_still_while_a_thread_works() {
        let (mut clock, page, _lives) = clock("works");
        page.threads[3].until.store(WORKING, Ordering::SeqCst);
        std::thread::scope(|s| {
            s.spawn(|| {
                sleep(Duration::from_millis(700));
                page.threads[3].until.store(i64::MAX, Ordering::SeqCst);
            });
            assert!(time(|| clock.wait_for_klipper()) >= Duration::from_millis(690));
        });
        assert_eq!(clock.next_stop(), i64::MAX as Ns - clock.start as Ns);
        assert!(time(|| clock.wait_for_klipper()) < Duration::from_millis(50));
    }

    #[test]
    fn a_thread_is_woken_at_its_time_and_waited_for() {
        let (mut clock, page, _lives) = clock("woken");
        let at = |t: Ns| clock.start + t as i64;
        let (due, much_later) = (at(10 * MS), at(900 * MS));
        page.threads[5].until.store(due, Ordering::SeqCst);
        assert_eq!(clock.next_stop(), 10 * MS);
        let mut pipe = clock.wake[5].0.try_clone().unwrap();
        let mut woken = move || io::Read::read(&mut pipe, &mut [0; 8]).is_ok();
        clock.publish(9 * MS);
        assert!(!woken());
        clock.publish(10 * MS);
        assert!(woken());
        // It gets a moment to wake up
        assert_eq!(clock.next_stop(), 12 * MS);
        assert!(time(|| clock.wait_for_klipper()) < Duration::from_millis(50));
        // Then time waits
        clock.publish(12 * MS);
        std::thread::scope(|s| {
            s.spawn(|| {
                sleep(Duration::from_millis(300));
                page.threads[5].until.store(much_later, Ordering::SeqCst);
            });
            assert!(time(|| clock.wait_for_klipper()) >= Duration::from_millis(290));
        });
        assert_eq!(clock.next_stop(), 900 * MS);
    }

    #[test]
    fn time_goes_on_without_a_klipper_that_died() {
        let (mut clock, page, lives) = clock("died");
        page.threads[0].until.store(WORKING, Ordering::SeqCst);
        page.threads[1].until.store(clock.start + 1, Ordering::SeqCst);
        drop(lives);
        assert!(time(|| clock.wait_for_klipper()) < Duration::from_secs(2));
        assert!(!clock.in_use());
        assert_eq!(clock.next_stop(), Ns::MAX);
    }

    /// Klipper's main thread sleeps outside `poll()` while it resets the boards, and reads its pipe
    /// only afterwards. Time once waited for that, and the sleep for time.
    #[test]
    fn a_kick_counts_only_for_a_thread_that_polls() {
        let (mut clock, page, _lives) = clock("kicks");
        let thread = &page.threads[0];
        thread.until.store(clock.start + 15 * MS as i64, Ordering::SeqCst);
        thread.kicks.store(1, Ordering::SeqCst);
        assert!(time(|| clock.wait_for_klipper()) < UNREAD_FOR / 2);
        thread.polls.store(1, Ordering::SeqCst);
        std::thread::scope(|s| {
            s.spawn(|| {
                sleep(Duration::from_millis(300));
                thread.kicks.store(0, Ordering::SeqCst);
            });
            assert!(time(|| clock.wait_for_klipper()) >= Duration::from_millis(290));
        });
        // One that never arrives doesn't stop time for good
        thread.kicks.store(1, Ordering::SeqCst);
        assert!(time(|| clock.wait_for_klipper()) >= UNREAD_FOR);
        assert!(time(|| clock.wait_for_klipper()) < UNREAD_FOR / 2);
    }

    /// Klipper's threads wake now and then for other reasons. That doesn't mean they're reading.
    #[test]
    fn bytes_that_klipper_throws_away_are_forgotten() {
        let (mut clock, page, _lives) = clock("lost");
        page.threads[0].until.store(i64::MAX, Ordering::SeqCst);
        clock.handed_out(5);
        let done = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|s| {
            s.spawn(|| {
                while !done.load(Ordering::SeqCst) {
                    sleep(Duration::from_millis(100));
                    page.threads[0].until.store(WORKING, Ordering::SeqCst);
                    sleep(Duration::from_millis(1));
                    page.threads[0].until.store(i64::MAX, Ordering::SeqCst);
                }
            });
            let waited = time(|| clock.wait_for_klipper());
            done.store(true, Ordering::SeqCst);
            assert!(waited >= UNREAD_FOR && waited < 20 * UNREAD_FOR, "{waited:?}");
        });
        assert_eq!(clock.lost, 5);
        // It isn't reading, so there's no point in waiting for the next ones
        clock.handed_out(8);
        assert!(time(|| clock.wait_for_klipper()) < UNREAD_FOR / 2);
        // It reads again
        page.read.fetch_add(3, Ordering::SeqCst);
        clock.handed_out(4);
        assert!(time(|| clock.wait_for_klipper()) >= UNREAD_FOR);
    }
}
