// Pins, ADC and hardware PWM, passed on to the simulator with the time of each change.

#include "autoconf.h" // CONFIG_CLOCK_FREQ
#include "board.h" // dw_host
#include "board/gpio.h" // struct gpio_out
#include "board/misc.h" // timer_from_us
#include "command.h" // shutdown
#include "sched.h" // sched_shutdown

#define PIN_COUNT (16 * 16)
#define PIN_PTR(pin) ((void*)(size_t)(pin))
#define PIN_OF(g) ((uint32_t)(size_t)(g).regs)

enum { NOT_OUTPUT = 2 };

// Output level of each pin, or NOT_OUTPUT
static uint8_t level[PIN_COUNT];

static void
drive(uint32_t pin, uint32_t how)
{
    uint64_t t = dw_begin_pin_op();
    dw_host->pin_drive(dw_host->ctx, t, pin, how);
    dw_end_pin_op();
}


/****************************************************************
 * Digital pins
 ****************************************************************/

struct gpio_out
gpio_out_setup(uint32_t pin, uint32_t val)
{
    if (!dw_pin_valid(pin))
        shutdown("Not an output pin");
    struct gpio_out g = { .regs = PIN_PTR(pin) };
    gpio_out_reset(g, val);
    return g;
}

void
gpio_out_reset(struct gpio_out g, uint32_t val)
{
    uint32_t pin = PIN_OF(g);
    level[pin] = !!val;
    drive(pin, val ? DW_DRIVE_HIGH : DW_DRIVE_LOW);
}

void
gpio_out_write(struct gpio_out g, uint32_t val)
{
    uint32_t pin = PIN_OF(g);
    val = !!val;
    if (level[pin] == val)
        return;
    if (level[pin] == NOT_OUTPUT)
        // The pin is an input for now, so this only sets what it will drive later. Klipper
        // always resets a pin to make it an output again, which sets the level too.
        return;
    level[pin] = val;
    drive(pin, val ? DW_DRIVE_HIGH : DW_DRIVE_LOW);
}

void
gpio_out_toggle_noirq(struct gpio_out g)
{
    gpio_out_write(g, !level[PIN_OF(g)]);
}

void
gpio_out_toggle(struct gpio_out g)
{
    gpio_out_toggle_noirq(g);
}

struct gpio_in
gpio_in_setup(uint32_t pin, int32_t pull_up)
{
    if (!dw_pin_valid(pin))
        shutdown("Not a valid input pin");
    struct gpio_in g = { .regs = PIN_PTR(pin) };
    gpio_in_reset(g, pull_up);
    return g;
}

void
gpio_in_reset(struct gpio_in g, int32_t pull_up)
{
    uint32_t pin = PIN_OF(g);
    level[pin] = NOT_OUTPUT;
    drive(pin, pull_up > 0 ? DW_INPUT_PULL_UP
          : pull_up < 0 ? DW_INPUT_PULL_DOWN : DW_INPUT);
}

uint8_t
gpio_in_read(struct gpio_in g)
{
    uint64_t t = dw_begin_pin_op();
    uint8_t val = !!dw_host->pin_read(dw_host->ctx, t, PIN_OF(g));
    dw_end_pin_op();
    return val;
}


/****************************************************************
 * ADC: one conversion at a time in each unit, as on the chip
 ****************************************************************/

// How long Klipper waits before it looks for a result (stm32/adc.c, stm32/stm32f0_adc.c)
#define ADC_WAIT_US (CONFIG_MACH_STM32G0 || CONFIG_MACH_STM32F0 ? 10 : 20)

static struct {
    uint32_t pin;
    uint16_t value;
    uint8_t busy;
} adc_unit[2];

struct gpio_adc
gpio_adc_setup(uint32_t pin)
{
    int chan = dw_adc_channel(pin);
    if (chan < 0)
        shutdown("Not a valid ADC pin");
    if (dw_pin_valid(pin)) {
        level[pin] = NOT_OUTPUT;
        drive(pin, DW_INPUT);
    }
    return (struct gpio_adc){ .adc = PIN_PTR(dw_adc_unit(chan)), .chan = pin };
}

uint32_t
gpio_adc_sample(struct gpio_adc g)
{
    typeof(&adc_unit[0]) u = &adc_unit[(size_t)g.adc];
    if (u->busy) {
        if (u->pin == g.chan)
            return 0;
        return timer_from_us(ADC_WAIT_US);
    }
    uint64_t t = dw_begin_pin_op();
    u->pin = g.chan;
    u->value = dw_host->adc_read(dw_host->ctx, t, g.chan, 4095);
    u->busy = 1;
    return timer_from_us(ADC_WAIT_US);
}

uint16_t
gpio_adc_read(struct gpio_adc g)
{
    typeof(&adc_unit[0]) u = &adc_unit[(size_t)g.adc];
    u->busy = 0;
    return u->value;
}

void
gpio_adc_cancel_sample(struct gpio_adc g)
{
    typeof(&adc_unit[0]) u = &adc_unit[(size_t)g.adc];
    if (u->busy && u->pin == g.chan)
        u->busy = 0;
}


/****************************************************************
 * Hardware PWM
 ****************************************************************/

struct gpio_pwm
gpio_pwm_setup(uint8_t pin, uint32_t cycle_time, uint32_t val)
{
    static struct { uint32_t timer, prescaler, ticks; } timers[24];
    struct dw_pwm_pin info;
    if (!dw_pwm_lookup(pin, &info))
        shutdown("Not a valid PWM pin");
    // The same sums as stm32/hard_pwm.c
    uint32_t pcycle_time = cycle_time / info.clock_div;
    uint32_t ticks = pcycle_time, prescaler = 1, shift = 0;
    while (ticks > UINT16_MAX) {
        shift += 1;
        ticks = (pcycle_time + (1 << (shift-1))) >> shift;
        prescaler = 1 << shift;
    }
    if (prescaler > UINT16_MAX + 1) {
        prescaler = UINT16_MAX + 1;
        ticks = UINT16_MAX;
    }
    if (ticks < 2)
        ticks = 2;
    int i;
    for (i = 0; i < ARRAY_SIZE(timers); i++) {
        if (!timers[i].timer) {
            timers[i].timer = info.timer;
            timers[i].prescaler = prescaler;
            timers[i].ticks = ticks;
        }
        if (timers[i].timer == info.timer)
            break;
    }
    if (timers[i].prescaler != prescaler)
        shutdown("PWM already programmed at different speed");
    if (timers[i].ticks != ticks)
        shutdown("PWM already programmed with different pulse duration");
    struct gpio_pwm g = { .reg = PIN_PTR(pin), .hwpwm_ticks = ticks };
    level[pin] = NOT_OUTPUT;
    gpio_pwm_write(g, val);
    return g;
}

void
gpio_pwm_write(struct gpio_pwm g, uint32_t val)
{
    uint64_t t = dw_begin_pin_op();
    // Rounded to whole timer ticks, as the chip does
    uint32_t r = DIV_ROUND_CLOSEST(val * g.hwpwm_ticks, dw_pwm_max);
    float duty = r >= g.hwpwm_ticks ? 1.f : (float)r / g.hwpwm_ticks;
    dw_host->pwm(dw_host->ctx, t, (uint32_t)(size_t)g.reg, duty);
    dw_end_pin_op();
}
