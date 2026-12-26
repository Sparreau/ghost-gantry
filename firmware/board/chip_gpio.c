#include "chip.h"
#define gpio_out_setup stm32_gpio_out_setup
#define gpio_out_reset stm32_gpio_out_reset
#define gpio_out_toggle_noirq stm32_gpio_out_toggle_noirq
#define gpio_out_toggle stm32_gpio_out_toggle
#define gpio_out_write stm32_gpio_out_write
#define gpio_in_setup stm32_gpio_in_setup
#define gpio_in_reset stm32_gpio_in_reset
#define gpio_in_read stm32_gpio_in_read
#include "../stm32/gpio.c"

int
dw_pin_valid(uint32_t pin)
{
    uint32_t port = GPIO2PORT(pin);
    return port < ARRAY_SIZE(digital_regs) && digital_regs[port];
}
