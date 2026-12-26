//! A chain of WS2812-style LEDs on one data pin.
//!
//! The timing follows the notes in Klipper's `neopixel.c`: a high pulse under 500 ns is a 0 and
//! one over 650 ns is a 1.

use crate::wire::level;
use serde_json::json;
use sim_types::{Device, Drive, Ns, Pin, World};

/// Between the longest 0 and the shortest 1.
const ONE_PULSE: Ns = 575;
/// The chain shows its new colors once the line has been low this long. Datasheets ask for 50 us;
/// real parts settle after about 9, which is why Klipper gives up on a message with a gap over 4.
const LATCH: Ns = 9_000;

pub struct Neopixel {
    name: String,
    pin: Pin,
    /// For each LED, the color (0-3 for R, G, B, W) of each byte it takes, in wire order.
    orders: Vec<Vec<usize>>,
    total_bits: usize,
    line: bool,
    rise: Ns,
    fall: Ns,
    received: Vec<u8>,
    bits: usize,
    colors: Vec<[u8; 4]>,
}

impl Neopixel {
    /// `orders` holds the wire order of each real LED, such as `GRBW`.
    pub fn new(name: &str, pin: Pin, orders: &[String]) -> Result<Self, String> {
        let orders = orders
            .iter()
            .map(|order| {
                let colors: Option<Vec<_>> = order.chars().map(|c| "RGBW".find(c)).collect();
                let mut sorted = colors.clone().unwrap_or_default();
                sorted.sort_unstable();
                match colors {
                    Some(colors) if sorted == [0, 1, 2] || sorted == [0, 1, 2, 3] => Ok(colors),
                    _ => Err(format!("{name}: bad color order {order:?}")),
                }
            })
            .collect::<Result<Vec<_>, _>>()?;
        let total_bits = orders.iter().map(Vec::len).sum::<usize>() * 8;
        Ok(Neopixel {
            name: name.into(),
            pin,
            total_bits,
            line: false,
            rise: 0,
            fall: 0,
            received: vec![0; total_bits / 8],
            bits: 0,
            colors: vec![[0; 4]; orders.len()],
            orders,
        })
    }

    /// Red, green, blue and white of each LED.
    pub fn colors(&self) -> &[[u8; 4]] {
        &self.colors
    }

    fn latch(&mut self) {
        let mut start = 0;
        for (color, order) in self.colors.iter_mut().zip(&self.orders) {
            let end = start + order.len();
            // An LED that didn't get all its bits keeps its color.
            if end * 8 > self.bits {
                break;
            }
            for (&channel, &value) in order.iter().zip(&self.received[start..end]) {
                color[channel] = value;
            }
            start = end;
        }
        self.bits = 0;
    }
}

impl Device for Neopixel {
    fn name(&self) -> &str {
        &self.name
    }

    fn pins(&self) -> Vec<Pin> {
        vec![self.pin]
    }

    fn on_pin(&mut self, t: Ns, pin: Pin, drive: Drive, _w: &mut dyn World) {
        let line = level(drive, false);
        if pin != self.pin || line == self.line {
            return;
        }
        self.line = line;
        if line {
            self.rise = t;
            return;
        }
        self.fall = t;
        // Bits past the last LED fall off the end of the chain.
        if self.bits < self.total_bits {
            let byte = &mut self.received[self.bits / 8];
            *byte = *byte << 1 | (t - self.rise >= ONE_PULSE) as u8;
            self.bits += 1;
        }
    }

    fn next_event(&self) -> Option<Ns> {
        (self.bits > 0 && !self.line).then_some(self.fall + LATCH)
    }

    fn on_event(&mut self, t: Ns, _w: &mut dyn World) {
        if self.next_event().is_some_and(|at| at <= t) {
            self.latch();
        }
    }

    /// A list of `[r, g, b, w]`, 0 to 255.
    fn status_json(&self) -> Option<String> {
        Some(json!(self.colors).to_string())
    }
}
