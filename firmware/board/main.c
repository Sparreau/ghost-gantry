// Entry points of the firmware library, reset, memory pool and chip memory.

#include <setjmp.h> // setjmp
#include <stdio.h> // snprintf
#include "autoconf.h" // CONFIG_MCU
#include "board.h" // dw_host
#include "board/misc.h" // dynmem_start
#include "command.h" // DECL_COMMAND_FLAGS
#include "sched.h" // sched_main

DECL_CONSTANT_STR("MCU", CONFIG_MCU);

const struct dw_host *dw_host;
static jmp_buf exit_jmp;

const struct dw_firmware_info dw_firmware_info __visible = {
    .abi = DW_ABI_VERSION,
    .clock_hz = CONFIG_CLOCK_FREQ,
    .mcu = CONFIG_MCU,
    .link = CONFIG_CANSERIAL ? "can" : "usb",
};

int32_t __visible
dw_firmware_run(const struct dw_host *host)
{
    if (host->abi != DW_ABI_VERSION || dw_host)
        return -1;
    dw_host = host;
    int32_t why = setjmp(exit_jmp);
    if (why)
        return why;
    dw_time_start();
    sched_main();
    return -1;
}

// Leave the firmware for good. Everything it was doing is dropped, as when power is cut
void
dw_exit(int32_t why)
{
    longjmp(exit_jmp, why);
}

void
command_reset(uint32_t *args)
{
    dw_exit(DW_EXIT_RESET);
}
DECL_COMMAND_FLAGS(command_reset, HF_IN_SHUTDOWN, "reset");

void
bootloader_request(void)
{
    dw_exit(DW_EXIT_BOOTLOADER);
}


/****************************************************************
 * Memory
 ****************************************************************/

// The chip's RAM, doubled because pointers here are twice as wide. As on the real chips, that
// leaves room for Klipper's maximum of 1024 queued moves.
static char dynmem_pool[CONFIG_RAM_SIZE * 2] __aligned(16);

void *
dynmem_start(void)
{
    return dynmem_pool;
}

void *
dynmem_end(void)
{
    return &dynmem_pool[sizeof(dynmem_pool)];
}

// command.c turns pointers into 32-bit offsets from this. It must be below every buffer in this
// library and within 4 GiB of it: 512 MiB below does both.
void *
console_receive_buffer(void)
{
    return (void*)((size_t)dynmem_pool - 0x20000000);
}

// In debugcmds.c the offsets are chip addresses (see io.h)
uint32_t
dw_chip_read(const void *ptr, uint32_t size)
{
    uint32_t addr = (const char*)ptr - (const char*)console_receive_buffer();
    return dw_host->chip_read(dw_host->ctx, addr, size);
}

void
dw_chip_write(void *ptr, uint32_t size, uint32_t val)
{
    char buf[64];
    uint32_t addr = (char*)ptr - (char*)console_receive_buffer();
    snprintf(buf, sizeof(buf), "ignored a write of %u to chip address 0x%x", val, addr);
    dw_host->log(dw_host->ctx, buf);
}
