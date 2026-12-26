// Only for the bus names and pins it reports to the host
#include "chip.h"
#define sdio_setup stm32_sdio_setup
#define sdio_send_cmd stm32_sdio_send_cmd
#define sdio_send_command stm32_sdio_send_command
#define sdio_prepare_data_transfer stm32_sdio_prepare_data_transfer
#define sdio_read_data stm32_sdio_read_data
#define sdio_write_data stm32_sdio_write_data
#define sdio_set_speed stm32_sdio_set_speed
#include "../stm32/sdio.c"
