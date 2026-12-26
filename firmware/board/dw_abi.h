#ifndef __DW_ABI_H
#define __DW_ABI_H
// The interface between a firmware library and the simulator that loads it.
// `core/sim-boards/src/abi.rs` is the same thing in Rust: change both, and the version.

#include <stdint.h>

#define DW_ABI_VERSION 1

// Clocks here are 64-bit counts of the board's own clock since it last started.

struct dw_can_frame {
    uint32_t id; // Bit 30: remote request. Bit 31: 29-bit id
    uint32_t len;
    uint8_t data[8];
};

// Written by the simulator, read by the firmware. Only the thread holding the baton touches it.
struct dw_shared {
    uint64_t limit;    // The board may run up to this clock without asking
    uint32_t pending;  // DW_IRQ_* flags waiting to be handled
};

enum { DW_IRQ_RX = 1 << 0, DW_IRQ_TX_READY = 1 << 1 };

enum { DW_DRIVE_LOW, DW_DRIVE_HIGH, DW_INPUT, DW_INPUT_PULL_UP, DW_INPUT_PULL_DOWN };

// What the simulator does for the firmware. `ctx` is passed back as is.
struct dw_host {
    uint32_t abi;
    void *ctx;
    struct dw_shared *shared;
    uint8_t uid[12]; // The chip's unique id: USB serial number, and the CAN uuid is its hash
    // Wait until everything else has reached `clock`. Sets shared->limit to at least `clock`.
    // Returns nonzero if the simulator is closing.
    int32_t (*run_to)(void *ctx, uint64_t clock);
    // Sleep until `wake`, or until something is pending. Sets *now. Nonzero: closing.
    int32_t (*sleep)(void *ctx, uint64_t wake, uint64_t *now);
    void (*pin_drive)(void *ctx, uint64_t clock, uint32_t pin, uint32_t drive);
    uint32_t (*pin_read)(void *ctx, uint64_t clock, uint32_t pin);
    uint32_t (*adc_read)(void *ctx, uint64_t clock, uint32_t pin, uint32_t max);
    void (*pwm)(void *ctx, uint64_t clock, uint32_t pin, float duty);
    // Return the bytes accepted or read; -1 if it must wait
    int32_t (*usb_tx)(void *ctx, const uint8_t *data, uint32_t len);
    int32_t (*usb_rx)(void *ctx, uint8_t *data, uint32_t max);
    int32_t (*can_tx)(void *ctx, const struct dw_can_frame *frame);
    int32_t (*can_rx)(void *ctx, struct dw_can_frame *frame); // 1 if it read a frame
    // `debug_read` of a chip address. Never touches this process's memory
    uint32_t (*chip_read)(void *ctx, uint32_t addr, uint32_t size);
    void (*log)(void *ctx, const char *text);
};

struct dw_firmware_info {
    uint32_t abi;
    uint32_t clock_hz;
    const char *mcu;
    const char *link; // "usb" or "can"
};

// Why dw_firmware_run() came back
enum { DW_EXIT_CLOSED = 1, DW_EXIT_RESET = 2, DW_EXIT_BOOTLOADER = 3 };

// The library exports:
//   const struct dw_firmware_info dw_firmware_info;
//   int32_t dw_firmware_run(const struct dw_host *host);
// To restart the board, load the library again: that's what gives it clean memory.

#endif // dw_abi.h
