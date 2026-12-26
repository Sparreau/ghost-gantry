// The board's clock, timer and interrupts, driven by the simulator.
//
// Code takes no time to run here, except that reading the clock or touching a pin moves the
// clock on a little, so loops that wait for the clock end. Interrupts are taken at the points
// where the firmware looks at the clock, touches a pin, sleeps or enables interrupts.
//
// Only pins connect a board to the rest of the machine, so a board waits for everything else
// to catch up when it touches a pin, and when it sleeps. Reading the clock lets it run a little
// ahead, which saves a change of thread for each turn of a waiting loop.

#include "autoconf.h" // CONFIG_CLOCK_FREQ
#include "board.h" // dw_host
#include "board/irq.h" // irq_disable
#include "board/misc.h" // timer_from_us
#include "command.h" // DECL_CONSTANT
#include "sched.h" // sched_timer_dispatch

DECL_CONSTANT("CLOCK_FREQ", CONFIG_CLOCK_FREQ);

// Cost of a clock read or pin change outside a timer callback: about 25 ns
#define OP_TICKS (CONFIG_CLOCK_FREQ / 40000000)

static uint64_t now, wake;
static uint8_t irqs_off, in_irq;


/****************************************************************
 * Time and interrupts
 ****************************************************************/

// How far ahead the clock may run without touching a pin
#define MAX_AHEAD timer_from_us(20)

// Let everything else catch up with this board
static void
sync(void)
{
    if (unlikely(now > dw_host->shared->limit))
        if (dw_host->run_to(dw_host->ctx, now))
            dw_exit(DW_EXIT_CLOSED);
}

// Move the clock forward to `t`
static void
advance_to(uint64_t t)
{
    now = t;
    if (unlikely(t > dw_host->shared->limit + MAX_AHEAD))
        sync();
}

static void
dispatch_timers(void)
{
    in_irq = irqs_off = 1;
    do {
        // Each callback sees the exact time it was scheduled for
        if (wake > now)
            advance_to(wake);
        uint32_t next = sched_timer_dispatch();
        int32_t diff = next - (uint32_t)now;
        if (unlikely(diff < (int32_t)(-timer_from_us(1000))))
            try_shutdown("Rescheduled timer in the past");
        wake = now + diff;
    } while (wake <= now);
    in_irq = irqs_off = 0;
}

// Handle everything due up to `end`
static void
service_irqs(uint64_t end)
{
    for (;;) {
        uint32_t pending = dw_host->shared->pending;
        if (unlikely(pending)) {
            dw_host->shared->pending = 0;
            in_irq = irqs_off = 1;
            dw_comm_irq(pending);
            in_irq = irqs_off = 0;
        }
        if (likely(wake > end))
            return;
        dispatch_timers();
    }
}

// Let `ticks` pass, taking any interrupts that fall due
void
dw_wait_ticks(uint32_t ticks)
{
    uint64_t end = now + ticks;
    if (!irqs_off)
        service_irqs(end);
    if (end > now)
        advance_to(end);
}

// Around a pin change or read. Inside a timer callback pins take no time, so steps are stamped
// with exactly the time they were scheduled for.
uint64_t
dw_begin_pin_op(void)
{
    if (!irqs_off)
        service_irqs(now);
    sync();
    return now;
}

void
dw_end_pin_op(void)
{
    if (!in_irq)
        dw_wait_ticks(OP_TICKS);
}

void
irq_disable(void)
{
    irqs_off = 1;
}

void
irq_enable(void)
{
    if (in_irq)
        return;
    irqs_off = 0;
    service_irqs(now);
}

irqstatus_t
irq_save(void)
{
    irqstatus_t flag = irqs_off;
    irqs_off = 1;
    return flag;
}

void
irq_restore(irqstatus_t flag)
{
    if (!flag)
        irq_enable();
}

// Called with interrupts off. Sleeps until one happens, and handles it
void
irq_wait(void)
{
    if (!dw_host->shared->pending && wake > now) {
        uint64_t woke = wake;
        if (wake > dw_host->shared->limit && dw_host->sleep(dw_host->ctx, wake, &woke))
            dw_exit(DW_EXIT_CLOSED);
        // Something may have arrived while this board was running ahead
        if (woke > now)
            now = woke;
    }
    irq_enable();
    irq_disable();
}

void
irq_poll(void)
{
    if (!irqs_off)
        service_irqs(now);
}

// A shutdown jumps out of whatever was running, including a timer callback
void
clear_active_irq(void)
{
    in_irq = 0;
}
DECL_SHUTDOWN(clear_active_irq);


/****************************************************************
 * Klipper's timer functions
 ****************************************************************/

uint32_t
timer_from_us(uint32_t us)
{
    return us * (CONFIG_CLOCK_FREQ / 1000000);
}

uint8_t
timer_is_before(uint32_t time1, uint32_t time2)
{
    return (int32_t)(time1 - time2) < 0;
}

uint32_t
timer_read_time(void)
{
    if (in_irq)
        advance_to(now + 1);
    else
        dw_wait_ticks(OP_TICKS);
    return now;
}

// Run the timers as soon as possible
void
timer_kick(void)
{
    wake = now;
}

void
udelay(uint32_t usecs)
{
    dw_wait_ticks(timer_from_us(usecs));
}

void
timer_init(void)
{
    timer_kick();
}
DECL_INIT(timer_init);

void
dw_time_start(void)
{
    irqs_off = 1;
}
