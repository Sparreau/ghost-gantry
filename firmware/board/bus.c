// Hardware SPI, played out bit by bit on its pins so devices see the same signals as with
// software SPI. Hardware I2C and SDIO are refused: no printer in the fleet uses them yet.

#include "autoconf.h" // CONFIG_CLOCK_FREQ
#include "board.h" // dw_spi_lookup
#include "board/gpio.h" // spi_setup
#include "command.h" // shutdown
#include "sched.h" // sched_shutdown
#if CONFIG_HAVE_GPIO_SDIO
#include "board/sdio.h" // sdio_setup
#endif

static struct {
    struct gpio_out mosi, sck;
    struct gpio_in miso;
    uint8_t ready;
} spi_pins[16];

struct spi_config
spi_setup(uint32_t bus, uint8_t mode, uint32_t rate)
{
    struct dw_spi_bus info;
    if (bus >= ARRAY_SIZE(spi_pins) || !dw_spi_lookup(bus, rate, &info))
        shutdown("Invalid spi bus");
    if (!spi_pins[bus].ready) {
        spi_pins[bus].miso = gpio_in_setup(info.miso, 1);
        spi_pins[bus].mosi = gpio_out_setup(info.mosi, 0);
        spi_pins[bus].sck = gpio_out_setup(info.sck, 0);
        spi_pins[bus].ready = 1;
    }
    uint32_t half_bit = CONFIG_CLOCK_FREQ / info.rate / 2;
    return (struct spi_config){ .spi = (void*)(size_t)bus, .spi_cr1 = half_bit << 2 | mode };
}

void
spi_prepare(struct spi_config config)
{
    uint32_t bus = (size_t)config.spi;
    gpio_out_write(spi_pins[bus].sck, config.spi_cr1 & 0x02);
}

void
spi_transfer(struct spi_config config, uint8_t receive_data, uint8_t len, uint8_t *data)
{
    uint32_t bus = (size_t)config.spi, idle = !!(config.spi_cr1 & 0x02);
    uint32_t late = config.spi_cr1 & 0x01, half_bit = config.spi_cr1 >> 2;
    struct gpio_out mosi = spi_pins[bus].mosi, sck = spi_pins[bus].sck;
    struct gpio_in miso = spi_pins[bus].miso;
    for (; len--; data++) {
        uint8_t out = *data, in = 0;
        for (int i = 0; i < 8; i++, out <<= 1) {
            // The first clock edge samples in modes 0 and 2, the second in modes 1 and 3
            if (late)
                gpio_out_write(sck, !idle);
            gpio_out_write(mosi, out & 0x80);
            dw_wait_ticks(half_bit);
            gpio_out_write(sck, late ? idle : !idle);
            in = in << 1 | gpio_in_read(miso);
            dw_wait_ticks(half_bit);
            if (!late)
                gpio_out_write(sck, idle);
        }
        if (receive_data)
            *data = in;
    }
}

struct i2c_config
i2c_setup(uint32_t bus, uint32_t rate, uint8_t addr)
{
    shutdown("Hardware i2c is not simulated");
}
DW_I2C_RET
i2c_write(struct i2c_config config, uint8_t write_len, uint8_t *write)
{
    shutdown("Hardware i2c is not simulated");
}
DW_I2C_RET
i2c_read(struct i2c_config config, uint8_t reg_len, uint8_t *reg
         , uint8_t read_len, uint8_t *read)
{
    shutdown("Hardware i2c is not simulated");
}

#if CONFIG_HAVE_GPIO_SDIO
struct sdio_config
sdio_setup(uint32_t bus)
{
    shutdown("Hardware sdio is not simulated");
}
uint8_t
sdio_send_command(struct sdio_config c, uint8_t cmd, uint32_t argument, uint8_t wait
                  , uint8_t *response_data, uint8_t *response_data_len)
{
    shutdown("Hardware sdio is not simulated");
}
uint8_t
sdio_prepare_data_transfer(struct sdio_config c, uint8_t read, uint32_t numblocks
                           , uint32_t blocksize, uint32_t timeout)
{
    shutdown("Hardware sdio is not simulated");
}
uint8_t
sdio_read_data(struct sdio_config c, uint8_t *data, uint32_t numblocks, uint32_t blocksize)
{
    shutdown("Hardware sdio is not simulated");
}
uint8_t
sdio_write_data(struct sdio_config c, uint8_t *data, uint32_t numblocks, uint32_t blocksize)
{
    shutdown("Hardware sdio is not simulated");
}
void
sdio_set_speed(struct sdio_config c, uint32_t speed)
{
}
#endif
