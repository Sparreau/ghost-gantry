#ifndef __WORKSHOP_BOARD_H
#define __WORKSHOP_BOARD_H
// Shared inside the virtual board. Klipper's code doesn't include this.

#include "dw_abi.h" // struct dw_host

#ifndef likely
#define likely(x) __builtin_expect(!!(x), 1)
#define unlikely(x) __builtin_expect(!!(x), 0)
#endif

extern const struct dw_host *dw_host;

// main.c
void dw_exit(int32_t why) __attribute__((noreturn));

// timer.c
void dw_time_start(void);
uint64_t dw_begin_pin_op(void);
void dw_end_pin_op(void);
void dw_wait_ticks(uint32_t ticks);

// usb.c or can.c
void dw_comm_irq(uint32_t pending);

// chip_*.c: tables from Klipper's own src/stm32
int dw_pin_valid(uint32_t pin);
int dw_adc_channel(uint32_t pin);  // -1 if it isn't an ADC pin
int dw_adc_unit(int channel);
struct dw_pwm_pin { uint32_t timer, clock_div, max; };
extern const uint32_t dw_pwm_max;
int dw_pwm_lookup(uint32_t pin, struct dw_pwm_pin *info);
struct dw_spi_bus { uint8_t miso, mosi, sck; uint32_t rate; };
int dw_spi_lookup(uint32_t bus, uint32_t rate, struct dw_spi_bus *info);

#endif // board.h
