#ifndef __WORKSHOP_CHIP_H
#define __WORKSHOP_CHIP_H
// The chip_*.c files each include one of Klipper's own src/stm32 files, to use its pin and bus
// tables and the constants it reports to the host. Its functions, which drive real registers,
// are renamed where they'd clash and are left out of the library because nothing calls them.
// Never call one: registers don't exist here.

#include "autoconf.h" // CONFIG_MACH_STM32F4
#include "board.h" // dw_pin_valid
#include "command.h" // DECL_CONSTANT
#include "compiler.h" // ARRAY_SIZE
#include "sched.h" // DECL_INIT

// Stand-ins for lib/cmsis-core/cmsis_gcc.h, which is ARM assembly
#define __CMSIS_GCC_H
#define __STATIC_INLINE static inline
#define __STATIC_FORCEINLINE static inline
#define __NO_RETURN __attribute__((noreturn))
#define __PACKED_STRUCT struct __attribute__((packed, aligned(1)))
#define __COMPILER_BARRIER() barrier()
#define __RESTRICT __restrict
#define __DMB() barrier()
#define __DSB() barrier()
#define __ISB() barrier()
#define __NOP() barrier()

#undef DECL_INIT
#define DECL_INIT(FUNC)

#endif // chip.h
