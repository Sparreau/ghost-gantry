// Peripheral clock speeds, and the crystal pins it reports to the host as reserved
#include "chip.h"
#define bootloader_request stm32_bootloader_request
#if CONFIG_MACH_STM32F4 || CONFIG_MACH_STM32F2
 #include "../stm32/stm32f4.c"
#elif CONFIG_MACH_STM32G0
 #include "../stm32/stm32g0.c"
#else
 #error "Add this chip's clock file here, then compare its dictionary (firmware/check_dict.sh)"
#endif
