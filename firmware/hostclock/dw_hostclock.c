// Puts Klipper's host on the simulator's clock.
//
// Klipper follows its boards' clocks with CLOCK_MONOTONIC_RAW and nothing else. Two things would
// go wrong if it read Linux's:
// - When the simulator stalls, its boards pause. Klipper would think their clocks had slowed,
//   correct each board at a different moment, and until both are right homing with two boards
//   fails: "Communication timeout during homing".
// - When Klipper stalls, the boards would carry on without it, and the same timeout trips. Or
//   its steps come too late: "Timer too close".
//
// So here that clock is simulated time, and simulated time waits for Klipper. While any of
// Klipper's threads is working, time stands still, however long the work takes. Time only passes
// when they're all waiting, and `simd` wakes each one when the time it waits for has come. That
// also makes Klipper's idea of each board's clock exact.
//
// One exception: a thread that keeps looking at the clock without waiting gets to see it move, or
// it would look forever. Klipper's flush timer does that: woken exactly on time, it may find by
// rounding that there's still a hundredth of a nanosecond to go, and asks to be called again now.
//
// Load it into Klipper's process only: LD_PRELOAD=dw_hostclock.so python klippy.py ...
// It uses the page `simd` makes at $DW_CLOCK (default /run/dw/clock), and the pipes beside it.
// With no page it changes nothing. With one it can't use it ends Klipper: on Linux's clock a run
// would look fine and measure nothing. core/sim-boards/src/host_clock.rs is the other half: change
// both together.

#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#define MAGIC 0x37304b434c435744ull // "DWCLCK07"
#define MS 1000000ll
#define SECOND (1000 * MS)
// If simd is gone, time goes on after this long, so Klipper can notice and say so
#define GIVE_UP (10 * SECOND)
// `simd` wakes a thread when its time comes. This much later it wakes anyway, in case simd is gone
#define FALLBACK (100 * MS)
// Boards take two threads each, and in newer versions of Klipper each motor takes one
#define THREADS 128
#define MAX_FDS 256
// How often to look for a good page, every 50 ms: this one may be left from before an update, and
// `simd` about to write its own
#define PAGE_TRIES 100
// How often a thread may see the same time before it has to let some pass
#define SAME_POLLS 3
#define SAME_READS 10000
#define A_MOMENT 1000ll

// `until` for a thread that's working. Any other value but 0 is the time it waits for
#define WORKING 1

struct thread {
    _Atomic int64_t until; // 0: no thread
    _Atomic int32_t kicks; // Wake-ups written to its pipe that it hasn't read
    _Atomic int32_t polls; // It waits in poll(), so a kick wakes it. One that sleeps reads it later
};

struct page {
    _Atomic uint64_t magic;
    _Atomic int64_t now;
    _Atomic int32_t user;  // Process id of the Klipper that reads this
    int32_t unused;
    _Atomic int64_t read;  // Bytes its serial threads have read from the boards
    _Atomic int64_t changes; // Goes up after each change to a thread's part, so `simd` can tell
                             // whether they changed while it looked at them one by one
    struct thread threads[THREADS];
};

// `simd` and Klipper each lock one byte of the page's file for as long as they live
enum { KLIPPER_LIVES, SIMD_LIVES };

static struct page *page;
static int page_fd = -1;
static const char *page_path;
static pthread_once_t once = PTHREAD_ONCE_INIT;
static pthread_key_t slot_key;
// The pipe that wakes each thread that polls, by its inode
static _Atomic uint64_t kick_pipe[THREADS];
// What each thread that waits for messages is waiting on
static _Atomic(pthread_cond_t *) waits_on[THREADS];
static _Atomic int pipes_made;

static __thread int slot = -1;
static __thread int wake_fd = -1;
static __thread int pipes_seen;
static __thread int64_t time_read;
static __thread int same_polls, same_reads;

static void let_time_pass(void);

static int
is_main_thread(void)
{
    return gettid() == getpid();
}

// Not in programs that Klipper forks
static int
in_use(void)
{
    return page && atomic_load(&page->user) == getpid();
}

static void
set_until(int i, int64_t until)
{
    atomic_store(&page->threads[i].until, until);
    atomic_fetch_add(&page->changes, 1);
}

// Never below zero: the first kicks may come before a thread's pipe is known, and aren't counted
static void
count_kicks(int i, int n)
{
    _Atomic int32_t *kicks = &page->threads[i].kicks;
    int32_t was = atomic_load(kicks);
    while (!atomic_compare_exchange_weak(kicks, &was, was + n > 0 ? was + n : 0))
        ;
    atomic_fetch_add(&page->changes, 1);
}

static void
thread_ended(void *arg)
{
    int i = (int)(intptr_t)arg - 1;
    if (wake_fd >= 0)
        close(wake_fd);
    atomic_store(&kick_pipe[i], 0);
    atomic_store(&waits_on[i], NULL);
    set_until(i, 0);
}

static struct page *
map_page(int fd)
{
    struct stat st;
    if (fstat(fd, &st) || st.st_size < (off_t)sizeof(struct page))
        return NULL;
    struct page *p = mmap(NULL, sizeof(*p), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    return p == MAP_FAILED ? NULL : p;
}

// Done when the process first reads that clock, so programs that Klipper starts, which also get
// this library, leave the page alone
static void
open_page(void)
{
    const char *path = getenv("DW_CLOCK");
    page_path = path ? path : "/run/dw/clock";
    int fd = open(page_path, O_RDWR | O_CLOEXEC);
    if (fd < 0 && (errno == ENOENT || errno == ENOTDIR))
        return;
    struct page *p = NULL;
    for (int i = 0; i < PAGE_TRIES; i++) {
        if (fd < 0)
            fd = open(page_path, O_RDWR | O_CLOEXEC);
        if (fd >= 0 && !p)
            p = map_page(fd);
        if (p && atomic_load(&p->magic) == MAGIC)
            break;
        syscall(SYS_nanosleep, &(struct timespec){ 0, 50 * MS }, NULL);
    }
    if (!p || atomic_load(&p->magic) != MAGIC || pthread_key_create(&slot_key, thread_ended)) {
        if (p)
            fprintf(stderr, "dw_hostclock: %s is from another version of simd, so Klipper stops "
                    "here. Build both from the same commit.\n", page_path);
        else
            fprintf(stderr, "dw_hostclock: %s can't be used, so Klipper stops here.\n", page_path);
        _exit(1);
    }
    struct flock lock = { .l_type = F_RDLCK, .l_whence = SEEK_SET,
                          .l_start = KLIPPER_LIVES, .l_len = 1 };
    if (fcntl(fd, F_OFD_SETLK, &lock))
        perror("dw_hostclock: lock");
    // An earlier Klipper may have been killed in the middle of something
    for (int i = 0; i < THREADS; i++)
        atomic_store(&p->threads[i].until, 0);
    atomic_store(&p->user, getpid());
    page_fd = fd;
    page = p;
}

static int
simd_lives(void)
{
    struct flock lock = { .l_type = F_WRLCK, .l_whence = SEEK_SET,
                          .l_start = SIMD_LIVES, .l_len = 1 };
    return !fcntl(page_fd, F_OFD_GETLK, &lock) && lock.l_type != F_UNLCK;
}

int
clock_gettime(clockid_t id, struct timespec *ts)
{
    static _Atomic int64_t last_now, changed, latest;
    int ret = syscall(SYS_clock_gettime, id, ts);
    if (id != CLOCK_MONOTONIC_RAW || ret)
        return ret;
    pthread_once(&once, open_page);
    if (!page)
        return ret;
    int64_t real = ts->tv_sec * SECOND + ts->tv_nsec;
    int64_t t = atomic_load(&page->now);
    if (atomic_exchange(&last_now, t) != t)
        atomic_store(&changed, real);
    int64_t stopped = real - atomic_load(&changed);
    if (stopped > GIVE_UP) {
        if (simd_lives())
            atomic_store(&changed, real);
        else
            t += stopped - GIVE_UP;
    }
    // Never backwards, in any thread
    int64_t seen = atomic_load(&latest);
    while (t > seen && !atomic_compare_exchange_weak(&latest, &seen, t))
        ;
    if (t < seen)
        t = seen;
    if (t != time_read) {
        same_polls = same_reads = 0;
    } else if (slot >= 0 && ++same_reads >= SAME_READS && in_use()) {
        same_reads = 0;
        let_time_pass();
        return clock_gettime(id, ts);
    }
    time_read = t;
    ts->tv_sec = t / SECOND;
    ts->tv_nsec = t % SECOND;
    return 0;
}

static uint64_t
pipe_id(int fd)
{
    struct stat st;
    return !fstat(fd, &st) && S_ISFIFO(st.st_mode) ? st.st_ino : 0;
}

static void
claim_slot(void)
{
    static _Atomic int warned;
    for (int i = 0; i < THREADS; i++) {
        int64_t unused = 0;
        if (!atomic_compare_exchange_strong(&page->threads[i].until, &unused, WORKING))
            continue;
        slot = i;
        // An earlier thread may have ended without reading its last kick
        atomic_store(&page->threads[i].polls, 0);
        atomic_store(&page->threads[i].kicks, 0);
        pthread_setspecific(slot_key, (void *)(intptr_t)(i + 1));
        return;
    }
    if (!atomic_exchange(&warned, 1))
        fprintf(stderr, "dw_hostclock: more than %d threads, so time won't wait for all of "
                "them\n", THREADS);
}

// Klipper wakes a thread that polls by writing a byte to a pipe, the first one it polls
static void
find_kick_pipe(struct pollfd *fds, nfds_t nfds)
{
    uint64_t id = 0;
    for (nfds_t n = 0; n < nfds && !id; n++)
        id = pipe_id(fds[n].fd);
    // Nobody will read what's left in the old one
    if (atomic_exchange(&kick_pipe[slot], id) != id)
        atomic_store(&page->threads[slot].kicks, 0);
}

static void
open_wake_pipe(void)
{
    char path[512];
    snprintf(path, sizeof(path), "%s.wake/%d", page_path, slot);
    wake_fd = open(path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (wake_fd < 0)
        fprintf(stderr, "dw_hostclock: %s: %s, so the simulator will be slow\n", path,
                strerror(errno));
}

// Wait for a descriptor or until simulated time `until`, and work again from then on
static int
wait_until(struct pollfd *fds, nfds_t nfds, int64_t until)
{
    struct pollfd all[MAX_FDS];
    memcpy(all, fds, nfds * sizeof(*fds));
    all[nfds] = (struct pollfd){ .fd = wake_fd, .events = POLLIN };
    atomic_store(&page->threads[slot].polls, nfds > 0);
    set_until(slot, until);
    int64_t ns = until == INT64_MAX ? 0 : until - time_read + FALLBACK;
    struct timespec ts = { ns / SECOND, ns % SECOND };
    int ret = ppoll(all, nfds + 1, until == INT64_MAX ? NULL : &ts, NULL);
    int err = errno;
    set_until(slot, WORKING);
    atomic_store(&page->threads[slot].polls, 0);
    for (nfds_t n = 0; n < nfds; n++)
        fds[n].revents = ret > 0 ? all[n].revents : 0;
    if (ret > 0 && all[nfds].revents) {
        char buf[64];
        while (syscall(SYS_read, wake_fd, buf, sizeof(buf)) == sizeof(buf))
            ;
        ret--;
    }
    errno = err;
    return ret;
}

static void
let_time_pass(void)
{
    if (wake_fd >= 0)
        wait_until(NULL, 0, time_read + A_MOMENT);
}

// Klipper's main thread and its serial threads do all their work between two calls to poll()
int
poll(struct pollfd *fds, nfds_t nfds, int timeout)
{
    int64_t ns = timeout * MS;
    if (!in_use() || nfds >= MAX_FDS) {
        struct timespec ts = { ns / SECOND, ns % SECOND };
        return ppoll(fds, nfds, timeout < 0 ? NULL : &ts, NULL);
    }
    if (slot < 0) {
        claim_slot();
        if (slot >= 0) {
            open_wake_pipe();
            pipes_seen = -1;
        }
    }
    int made = atomic_load(&pipes_made);
    if (slot >= 0 && pipes_seen != made) {
        find_kick_pipe(fds, nfds);
        pipes_seen = made;
    }
    // Only looking: that's part of its work, unless it's all that it does
    if (timeout == 0 && slot >= 0 && ++same_polls > SAME_POLLS)
        return wait_until(fds, nfds, time_read + A_MOMENT);
    if (timeout == 0 || slot < 0) {
        struct timespec ts = { ns / SECOND, ns % SECOND };
        return ppoll(fds, nfds, timeout < 0 ? NULL : &ts, NULL);
    }
    // `time_read` is the time Klipper worked `timeout` out from
    return wait_until(fds, nfds, timeout < 0 ? INT64_MAX : time_read + ns);
}

// A thread that sleeps isn't working, so time goes on: some add-ons call time.sleep() to let a
// sensor settle. Returns 0 if this thread isn't followed
static int
sleep_here(int64_t ns)
{
    if (slot < 0 || wake_fd < 0 || !in_use())
        return 0;
    int64_t until = atomic_load(&page->now) + ns;
    for (int64_t now; (now = atomic_load(&page->now)) < until && in_use();) {
        time_read = now;
        // After this the time didn't come, and `simd` is gone
        if (wait_until(NULL, 0, until) < 0 || (atomic_load(&page->now) == now && !simd_lives()))
            break;
    }
    return 1;
}

// Python's time.sleep(), up to version 3.10
int
select(int nfds, fd_set *in, fd_set *out, fd_set *err, struct timeval *timeout)
{
    if (!nfds && timeout && sleep_here(timeout->tv_sec * SECOND + timeout->tv_usec * 1000))
        return 0;
#ifdef SYS_select
    return syscall(SYS_select, nfds, in, out, err, timeout);
#else // arm64 has only this one. As select() does in Linux, it leaves the time that was left
    struct timespec ts = { 0 };
    if (timeout)
        ts = (struct timespec){ timeout->tv_sec + timeout->tv_usec / 1000000, timeout->tv_usec % 1000000 * 1000 };
    int ret = syscall(SYS_pselect6, nfds, in, out, err, timeout ? &ts : NULL, NULL);
    if (timeout)
        *timeout = (struct timeval){ ts.tv_sec, ts.tv_nsec / 1000 };
    return ret;
#endif
}

// And from version 3.11
int
clock_nanosleep(clockid_t id, int flags, const struct timespec *time, struct timespec *left)
{
    int64_t ns = time->tv_sec * SECOND + time->tv_nsec;
    if (flags & TIMER_ABSTIME) {
        struct timespec now;
        syscall(SYS_clock_gettime, id, &now);
        ns -= now.tv_sec * SECOND + now.tv_nsec;
    }
    if (sleep_here(ns))
        return 0;
    return syscall(SYS_clock_nanosleep, id, flags, time, left) ? errno : 0;
}

ssize_t
read(int fd, void *buf, size_t count)
{
    ssize_t n = syscall(SYS_read, fd, buf, count);
    if (n > 0 && slot >= 0 && in_use()) {
        int err = errno;
        uint64_t kicks = atomic_load(&kick_pipe[slot]);
        if (kicks && pipe_id(fd) == kicks)
            count_kicks(slot, -n);
        else if (kicks && !is_main_thread())
            atomic_fetch_add(&page->read, n);
        errno = err;
    }
    return n;
}

ssize_t
write(int fd, const void *buf, size_t count)
{
    int kicked = -1;
    if (count == 1 && in_use()) {
        uint64_t id = pipe_id(fd);
        for (int i = 0; id && i < THREADS; i++)
            if (atomic_load(&kick_pipe[i]) == id)
                kicked = i;
    }
    if (kicked >= 0)
        count_kicks(kicked, 1);
    ssize_t n = syscall(SYS_write, fd, buf, count);
    if (kicked >= 0 && n != 1)
        count_kicks(kicked, -1);
    return n;
}

// A new pipe may be one that wakes a thread: Klipper's main thread makes one at each restart
int
pipe2(int fds[2], int flags)
{
    int ret = syscall(SYS_pipe2, fds, flags);
    atomic_fetch_add(&pipes_made, 1);
    return ret;
}

int
pipe(int fds[2])
{
    return pipe2(fds, 0);
}

// Python uses condition variables too, for its own purposes
static int
from_klipper(void *caller)
{
    static __thread void *last;
    static __thread int answer;
    if (caller != last) {
        Dl_info info;
        answer = dladdr(caller, &info) && info.dli_fname && strstr(info.dli_fname, "c_helper");
        last = caller;
    }
    return answer;
}

// On x86 there are two, and the first has another structure, from before 2002. arm64 has one, with
// another version
#define REAL(name) ({ static void *f; \
    f ? f : (f = dlvsym(RTLD_NEXT, name, "GLIBC_2.3.2") ?: dlsym(RTLD_NEXT, name)); })

// Each board has a second thread, which waits here for messages and handles them in Python
int
pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *lock)
{
    int (*real)(pthread_cond_t *, pthread_mutex_t *) = REAL("pthread_cond_wait");
    int track = in_use() && !is_main_thread() && from_klipper(__builtin_return_address(0));
    if (track && slot < 0)
        claim_slot();
    if (!track || slot < 0)
        return real(cond, lock);
    atomic_store(&waits_on[slot], cond);
    set_until(slot, INT64_MAX);
    int ret = real(cond, lock);
    atomic_store(&waits_on[slot], NULL);
    set_until(slot, WORKING);
    return ret;
}

int
pthread_cond_signal(pthread_cond_t *cond)
{
    int (*real)(pthread_cond_t *) = REAL("pthread_cond_signal");
    // A serial thread has a message for its other half, which counts as working from now on.
    // Klipper holds the lock here, so that thread is waiting
    if (slot >= 0 && atomic_load(&kick_pipe[slot]) && !is_main_thread() && in_use())
        for (int i = 0; i < THREADS; i++)
            if (atomic_load(&waits_on[i]) == cond)
                set_until(i, WORKING);
    return real(cond);
}
