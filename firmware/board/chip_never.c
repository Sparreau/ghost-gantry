// What the unused functions in Klipper's src/stm32 files refer to. If one of these ever runs,
// real register code was called by mistake.

#include "chip.h"
#include "../stm32/internal.h" // gpio_peripheral
#include <stdlib.h> // abort

static void __attribute__((noreturn))
never(const char *name)
{
    dw_host->log(dw_host->ctx, name);
    abort();
}

void gpio_peripheral(uint32_t gpio, uint32_t mode, int pullup) { never(__func__); }
void enable_pclock(uint32_t periph_base) { never(__func__); }
int is_enabled_pclock(uint32_t periph_base) { never(__func__); }
void dfu_reboot(void) { never(__func__); }
void dfu_reboot_check(void) { never(__func__); }
void try_request_canboot(void) { never(__func__); }
void SystemInit(void) { never(__func__); }
uint32_t SystemCoreClock;
const void * const VectorTable[1];
