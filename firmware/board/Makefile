# Build rules for the virtual board. firmware/build.sh copies this folder to src/workshop and
# runs make with CONFIG_BOARD_DIRECTORY=workshop. The rest of the Klipper configuration is the
# real chip's, so Klipper's code takes the same options as in the real firmware.

dirs-y += src/workshop src/generic lib/fast-hash

MCU_UPPER := $(shell echo $(CONFIG_MCU) | tr a-z A-Z | tr X x)
CFLAGS-$(CONFIG_MACH_STM32F2) += -Ilib/stm32f2/include
CFLAGS-$(CONFIG_MACH_STM32F4) += -Ilib/stm32f4/include
CFLAGS-$(CONFIG_MACH_STM32G0) += -Ilib/stm32g0/include
CFLAGS += $(CFLAGS-y) -D$(MCU_UPPER) -Ilib/cmsis-core -Ilib/fast-hash -fPIC
# Klipper's STM32 files keep addresses in 32-bit integers. Those functions are never called.
CFLAGS += -Wno-pointer-to-int-cast -Wno-int-to-pointer-cast -Wno-overflow
# Klipper changed what these return in 2024
CFLAGS += -DDW_I2C_RET=$(if $(shell grep -l "^int i2c_write" src/stm32/gpio.h),int,void)
CFLAGS_klipper.elf += -shared -Wl,-Bsymbolic -Wl,-z,defs

$(OUT)src/debugcmds.o: CFLAGS += -DDW_CHIP_MEMORY

src-y += workshop/main.c workshop/timer.c workshop/gpio.c workshop/bus.c
src-y += workshop/chip_gpio.c workshop/chip_adc.c workshop/chip_spi.c workshop/chip_i2c.c
src-y += workshop/chip_link.c workshop/chip_clock.c workshop/chip_never.c
src-$(CONFIG_HAVE_GPIO_HARD_PWM) += workshop/chip_pwm.c
src-$(CONFIG_HAVE_GPIO_SDIO) += workshop/chip_sdio.c
src-y += generic/crc16_ccitt.c
src-$(CONFIG_USBSERIAL) += workshop/usb.c generic/usb_cdc.c
src-$(CONFIG_CANSERIAL) += workshop/can.c generic/canserial.c generic/canbus.c
src-$(CONFIG_CANSERIAL) += ../lib/fast-hash/fasthash.c
