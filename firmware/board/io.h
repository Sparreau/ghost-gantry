#ifndef __WORKSHOP_IO_H
#define __WORKSHOP_IO_H
// Memory access. The same as Klipper's generic/io.h, except in debugcmds.c (built with
// DW_CHIP_MEMORY), where addresses are the chip's: the host reads factory calibration values
// from fixed addresses, which would crash this process.

#include <stdint.h> // uint32_t
#include "compiler.h" // barrier

#ifdef DW_CHIP_MEMORY

uint32_t dw_chip_read(const void *addr, uint32_t size);
void dw_chip_write(void *addr, uint32_t size, uint32_t val);

static inline void writel(void *addr, uint32_t val) { dw_chip_write(addr, 4, val); }
static inline void writew(void *addr, uint16_t val) { dw_chip_write(addr, 2, val); }
static inline void writeb(void *addr, uint8_t val) { dw_chip_write(addr, 1, val); }
static inline uint32_t readl(const void *addr) { return dw_chip_read(addr, 4); }
static inline uint16_t readw(const void *addr) { return dw_chip_read(addr, 2); }
static inline uint8_t readb(const void *addr) { return dw_chip_read(addr, 1); }

#else

static inline void writel(void *addr, uint32_t val) {
    barrier();
    *(volatile uint32_t *)addr = val;
}
static inline void writew(void *addr, uint16_t val) {
    barrier();
    *(volatile uint16_t *)addr = val;
}
static inline void writeb(void *addr, uint8_t val) {
    barrier();
    *(volatile uint8_t *)addr = val;
}
static inline uint32_t readl(const void *addr) {
    uint32_t val = *(volatile const uint32_t *)addr;
    barrier();
    return val;
}
static inline uint16_t readw(const void *addr) {
    uint16_t val = *(volatile const uint16_t *)addr;
    barrier();
    return val;
}
static inline uint8_t readb(const void *addr) {
    uint8_t val = *(volatile const uint8_t *)addr;
    barrier();
    return val;
}

#endif
#endif // io.h
