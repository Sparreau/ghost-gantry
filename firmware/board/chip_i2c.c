// Only for the bus names and pins it reports to the host
#include "chip.h"
#define i2c_setup stm32_i2c_setup
#define i2c_write stm32_i2c_write
#define i2c_read stm32_i2c_read
#if CONFIG_MACH_STM32F1 || CONFIG_MACH_STM32F2 || CONFIG_MACH_STM32F4
 #include "../stm32/i2c.c"
#else
 #include "../stm32/stm32f0_i2c.c"
#endif
