#include "chip.h"
#define gpio_pwm_setup stm32_gpio_pwm_setup
#define gpio_pwm_write stm32_gpio_pwm_write
#include "../stm32/hard_pwm.c"

const uint32_t dw_pwm_max = MAX_PWM;

int
dw_pwm_lookup(uint32_t pin, struct dw_pwm_pin *info)
{
    int i;
    for (i = 0; i < ARRAY_SIZE(pwm_regs); i++) {
        if (pwm_regs[i].pin != pin)
            continue;
        info->timer = (uint32_t)(size_t)pwm_regs[i].timer;
        info->clock_div = CONFIG_CLOCK_FREQ / get_pclock_frequency(info->timer);
        if (info->clock_div > 1)
            info->clock_div /= 2; // Timers run at twice the peripheral clock
        info->max = MAX_PWM;
        return 1;
    }
    return 0;
}
