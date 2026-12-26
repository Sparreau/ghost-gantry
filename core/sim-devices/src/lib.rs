//! The electronic parts wired to a printer's boards. Each one hears pin changes from the firmware
//! and answers as the real chip would, bit by bit. What's physically true (temperatures, switch
//! positions, acceleration) comes from the `World`.
//!
//! `README.md` lists every type with its pins and params. Build them with [`build_device`].

mod adxl345;
mod aht20;
mod factory;
mod neopixel;
mod power;
mod slider;
mod switches;
mod thermal;
mod tmc2209;
mod uc1701;
mod wire;

pub use adxl345::Adxl345;
pub use aht20::Aht20;
pub use factory::{build_device, parse_pin, Params, Pins};
pub use neopixel::Neopixel;
pub use power::{Beeper, Fan, Heater, Light};
pub use slider::Slider;
pub use switches::{Button, Contact, Encoder, Switch, SwitchWiring};
pub use thermal::{
    chip_calibration, mcu_temperature_pin, Chip, McuTemperature, Thermistor, ThermistorCurve,
    STM32F4_TS_CAL_110, STM32F4_TS_CAL_30, STM32G0_TS_CAL_130, STM32G0_TS_CAL_30,
};
pub use tmc2209::{Tmc2209, Tmc2209Pins};
pub use uc1701::{Uc1701, Uc1701Pins};
pub use wire::SpiPins;
