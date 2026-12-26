#include "chip.h"
#define gpio_adc_setup stm32_gpio_adc_setup
#define gpio_adc_sample stm32_gpio_adc_sample
#define gpio_adc_read stm32_gpio_adc_read
#define gpio_adc_cancel_sample stm32_gpio_adc_cancel_sample
#if CONFIG_MACH_STM32G0 || CONFIG_MACH_STM32F0
 #include "../stm32/stm32f0_adc.c"
#else
 #include "../stm32/adc.c"
#endif

int
dw_adc_channel(uint32_t pin)
{
    int chan;
    for (chan = 0; chan < ARRAY_SIZE(adc_pins); chan++)
        if (adc_pins[chan] == pin)
            return chan;
    return -1;
}

int
dw_adc_unit(int channel)
{
    // Some F4 channels exist only on a second ADC
    return (CONFIG_MACH_STM32F4x5 || CONFIG_MACH_STM32F446) && channel >= 19;
}
