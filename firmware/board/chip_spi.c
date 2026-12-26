#include "chip.h"
#define spi_setup stm32_spi_setup
#define spi_prepare stm32_spi_prepare
#define spi_transfer stm32_spi_transfer
#include "../stm32/spi.c"

int
dw_spi_lookup(uint32_t bus, uint32_t rate, struct dw_spi_bus *info)
{
    if (bus >= ARRAY_SIZE(spi_bus))
        return 0;
    info->miso = spi_bus[bus].miso_pin;
    info->mosi = spi_bus[bus].mosi_pin;
    info->sck = spi_bus[bus].sck_pin;
    // The chip can only halve its clock, as in stm32/spi.c
    uint32_t pclk = get_pclock_frequency((uint32_t)(size_t)spi_bus[bus].spi), div = 0;
    while ((pclk >> (div + 1)) > rate && div < 7)
        div++;
    info->rate = pclk >> (div + 1);
    return 1;
}
