// USB endpoints for Klipper's generic/usb_cdc.c. The simulator is the USB host: it has already
// done the setup a PC would do, so only the two data endpoints are used.

#include "autoconf.h" // CONFIG_USB_SERIAL_NUMBER_CHIPID
#include "board.h" // dw_host
#include "generic/usb_cdc.h" // usb_notify_bulk_in
#include "generic/usbstd.h" // struct usb_string_descriptor
#include "sched.h" // DECL_INIT

int_fast8_t
usb_read_bulk_out(void *data, uint_fast8_t max_len)
{
    return dw_host->usb_rx(dw_host->ctx, data, max_len);
}

int_fast8_t
usb_send_bulk_in(void *data, uint_fast8_t len)
{
    return dw_host->usb_tx(dw_host->ctx, data, len);
}

void
dw_comm_irq(uint32_t pending)
{
    if (pending & DW_IRQ_RX)
        usb_notify_bulk_out();
    if (pending & DW_IRQ_TX_READY)
        usb_notify_bulk_in();
}

int_fast8_t usb_read_ep0(void *data, uint_fast8_t max_len) { return -1; }
int_fast8_t usb_read_ep0_setup(void *data, uint_fast8_t max_len) { return -1; }
int_fast8_t usb_send_ep0(const void *data, uint_fast8_t len) { return -1; }
void usb_stall_ep0(void) { }
void usb_set_address(uint_fast8_t addr) { }
void usb_set_configure(void) { }

static struct {
    struct usb_string_descriptor desc;
    uint16_t data[24];
} serial_number;

struct usb_string_descriptor *
usbserial_get_serialid(void)
{
    return &serial_number.desc;
}

void
usb_init(void)
{
    usb_fill_serial(&serial_number.desc, ARRAY_SIZE(serial_number.data)
                    , (void*)dw_host->uid);
    usb_notify_bulk_in();
    usb_notify_bulk_out();
}
DECL_INIT(usb_init);
