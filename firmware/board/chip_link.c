// Only for the pins it reports to the host as reserved for USB or CAN
#include "chip.h"
#include "board/armcm_boot.h" // armcm_enable_irq
#undef armcm_enable_irq
#define armcm_enable_irq(FUNC, NUM, PRIORITY)
#define canhw_send stm32_canhw_send
#define canhw_set_filter stm32_canhw_set_filter
#define canhw_get_status stm32_canhw_get_status
#define can_init stm32_can_init
#define usb_init stm32_usb_init
#define usb_read_bulk_out stm32_usb_read_bulk_out
#define usb_send_bulk_in stm32_usb_send_bulk_in
#define usb_read_ep0 stm32_usb_read_ep0
#define usb_read_ep0_setup stm32_usb_read_ep0_setup
#define usb_send_ep0 stm32_usb_send_ep0
#define usb_stall_ep0 stm32_usb_stall_ep0
#define usb_set_address stm32_usb_set_address
#define usb_set_configure stm32_usb_set_configure
#if CONFIG_CANSERIAL && CONFIG_HAVE_STM32_FDCANBUS
 #include "../stm32/fdcan.c"
#elif CONFIG_CANSERIAL
 #include "../stm32/can.c"
#elif CONFIG_USBSERIAL && CONFIG_HAVE_STM32_USBOTG
 #include "../stm32/usbotg.c"
#elif CONFIG_USBSERIAL
 #include "../stm32/usbfs.c"
#else
 #error "The virtual board supports USB and CAN firmware only"
#endif
