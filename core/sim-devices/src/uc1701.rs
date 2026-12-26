//! The Mini12864's screen: a UC1701 controller on SPI (mode 0) with 128 x 64 dots.
//!
//! Commands as sent by Klipper's `uc1701.py`, the rest from the UC1701 datasheet.

use crate::wire::{level, SpiEvent, SpiPins, SpiSlave};
use serde_json::json;
use sim_types::{Device, Drive, Ns, Pin, World};

pub const WIDTH: usize = 128;
pub const HEIGHT: usize = 64;
/// The controller has room for a wider screen than the one attached.
const COLUMNS: usize = 132;
const PAGES: usize = 8;

#[derive(Clone, Copy, Debug)]
pub struct Uc1701Pins {
    pub spi: SpiPins,
    /// High for picture data, low for commands.
    pub a0: Pin,
    pub reset: Option<Pin>,
}

/// Settings a reset puts back. The picture memory survives one.
#[derive(Clone, Copy)]
struct Settings {
    page: usize,
    column: usize,
    start_line: usize,
    contrast: u8,
    on: bool,
    inverse: bool,
    all_on: bool,
    mirror_x: bool,
    flip_y: bool,
    /// First byte of a two-byte command.
    pending: Option<u8>,
}

impl Settings {
    const RESET: Settings = Settings {
        page: 0,
        column: 0,
        start_line: 0,
        contrast: 32,
        on: false,
        inverse: false,
        all_on: false,
        mirror_x: false,
        flip_y: false,
        pending: None,
    };
}

pub struct Uc1701 {
    name: String,
    pins: Uc1701Pins,
    spi: SpiSlave,
    a0: bool,
    in_reset: bool,
    settings: Settings,
    memory: [[u8; COLUMNS]; PAGES],
}

impl Uc1701 {
    pub fn new(name: &str, pins: Uc1701Pins) -> Self {
        Uc1701 {
            name: name.into(),
            pins,
            spi: SpiSlave::new(pins.spi),
            a0: false,
            in_reset: false,
            settings: Settings::RESET,
            memory: [[0; COLUMNS]; PAGES],
        }
    }

    /// Whether a dot is dark, as seen on the Mini12864. `x` from the left, `y` from the top.
    pub fn pixel(&self, x: usize, y: usize) -> bool {
        let s = &self.settings;
        if !s.on {
            return false;
        }
        if s.all_on {
            return true;
        }
        let column = if s.mirror_x { COLUMNS - 1 - x } else { x };
        // On this module the picture is upright with the row order reversed (command 0xC8).
        let row = if s.flip_y { y } else { HEIGHT - 1 - y };
        let line = (row + s.start_line) % HEIGHT;
        (self.memory[line / 8][column] >> (line % 8) & 1 != 0) != s.inverse
    }

    /// The picture as 64 rows of 16 bytes, leftmost dot in the highest bit.
    pub fn picture(&self) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(WIDTH * HEIGHT / 8);
        for y in 0..HEIGHT {
            for x in (0..WIDTH).step_by(8) {
                bytes.push((0..8).fold(0, |byte, i| byte << 1 | self.pixel(x + i, y) as u8));
            }
        }
        bytes
    }

    pub fn contrast(&self) -> u8 {
        self.settings.contrast
    }

    fn data(&mut self, byte: u8) {
        let s = &mut self.settings;
        // Pages past the eighth hold icons this screen doesn't have.
        if s.page < PAGES && s.column < COLUMNS {
            self.memory[s.page][s.column] = byte;
            s.column += 1;
        }
    }

    fn command(&mut self, byte: u8) {
        let s = &mut self.settings;
        if let Some(first) = s.pending.take() {
            if first == 0x81 {
                s.contrast = byte & 0x3F;
            }
            return;
        }
        match byte {
            0x00..=0x0F => s.column = s.column & 0xF0 | byte as usize,
            0x10..=0x1F => s.column = s.column & 0x0F | (byte as usize & 0x0F) << 4,
            0x40..=0x7F => s.start_line = byte as usize & 0x3F,
            // Contrast, static indicator, booster ratio and two test registers take a second byte.
            0x81 | 0xAC | 0xAD | 0xF8 | 0xFA | 0xFB => s.pending = Some(byte),
            0xA0 | 0xA1 => s.mirror_x = byte & 1 != 0,
            0xA4 | 0xA5 => s.all_on = byte & 1 != 0,
            0xA6 | 0xA7 => s.inverse = byte & 1 != 0,
            0xAE | 0xAF => s.on = byte & 1 != 0,
            0xB0..=0xBF => s.page = byte as usize & 0x0F,
            0xC0..=0xCF => s.flip_y = byte & 8 != 0,
            0xE2 => *s = Settings::RESET,
            _ => {} // power, bias and voltage settings change nothing you can see
        }
    }
}

impl Device for Uc1701 {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        let mut pins = self.pins.spi.list();
        pins.push(self.pins.a0);
        pins.extend(self.pins.reset);
        pins
    }

    fn on_pin(&mut self, _t: Ns, pin: Pin, drive: Drive, _w: &mut dyn World) {
        if pin == self.pins.a0 {
            self.a0 = level(drive, self.a0);
        } else if Some(pin) == self.pins.reset {
            self.in_reset = !level(drive, true);
            if self.in_reset {
                self.settings = Settings::RESET;
            }
        } else if let Some(SpiEvent::Byte(byte)) = self.spi.on_pin(pin, drive) {
            match (self.in_reset, self.a0) {
                (true, _) => {}
                (false, true) => self.data(byte),
                (false, false) => self.command(byte),
            }
        }
    }

    fn status_json(&self) -> Option<String> {
        let pixels: String = self.picture().iter().map(|b| format!("{b:02x}")).collect();
        Some(
            json!({
                "width": WIDTH,
                "height": HEIGHT,
                "on": self.settings.on,
                "contrast": self.settings.contrast,
                "pixels": pixels,
            })
            .to_string(),
        )
    }
}
