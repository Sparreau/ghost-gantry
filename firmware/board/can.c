// CAN controller for Klipper's generic/canserial.c.

#include <string.h> // memcpy
#include "autoconf.h" // CONFIG_CANBUS_FREQUENCY
#include "board.h" // dw_host
#include "generic/canbus.h" // canbus_process_data
#include "generic/canserial.h" // canserial_set_uuid
#include "sched.h" // DECL_INIT

int
canhw_send(struct canbus_msg *msg)
{
    struct dw_can_frame f = { .id = msg->id, .len = CANMSG_DATA_LEN(msg) };
    memcpy(f.data, msg->data, sizeof(f.data));
    return dw_host->can_tx(dw_host->ctx, &f);
}

// canserial.c drops frames that aren't for this board, so no filter is needed
void
canhw_set_filter(uint32_t id)
{
}

// The simulated wires never spoil a frame
void
canhw_get_status(struct canbus_status *status)
{
    status->bus_state = CANBUS_STATE_ACTIVE;
}

void
dw_comm_irq(uint32_t pending)
{
    if (pending & DW_IRQ_RX) {
        struct dw_can_frame f;
        while (dw_host->can_rx(dw_host->ctx, &f) > 0) {
            struct canbus_msg msg = { .id = f.id, .dlc = f.len };
            memcpy(msg.data, f.data, sizeof(msg.data));
            canbus_process_data(&msg);
        }
    }
    if (pending & DW_IRQ_TX_READY)
        canbus_notify_tx();
}

void
can_init(void)
{
    canserial_set_uuid((void*)dw_host->uid, sizeof(dw_host->uid));
}
DECL_INIT(can_init);
