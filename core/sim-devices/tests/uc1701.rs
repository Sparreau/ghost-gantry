mod common;

use common::klipper::SoftSpi;
use common::{pin, unhex, vectors, Bench};
use sim_devices::{SpiPins, Uc1701, Uc1701Pins};
use sim_types::Drive;

/// A Mini12864.
fn bench() -> (Bench<Uc1701>, SoftSpi) {
    let spi = SpiPins {
        cs: pin("PE9"),
        sclk: pin("PA5"),
        mosi: pin("PA7"),
        miso: Some(pin("PA6")),
    };
    let pins = Uc1701Pins {
        spi,
        a0: pin("PE10"),
        reset: Some(pin("PE12")),
    };
    let mut b = Bench::new(Uc1701::new("display", pins), 180_000_000);
    let soft = SoftSpi {
        cs: spi.cs,
        sclk: spi.sclk,
        mosi: spi.mosi,
        miso: pin("PA6"),
        mode: 0,
    }
    .config(&mut b);
    b.drive(pins.a0, Drive::Low);
    b.drive(pins.reset.unwrap(), Drive::Low);
    b.advance(100_000_000);
    b.write(pins.reset.unwrap(), true);
    (b, soft)
}

/// Plays what Klipper's display code sends for four lines of text.
fn show_text() -> (Bench<Uc1701>, SoftSpi) {
    let (mut b, spi) = bench();
    for message in vectors()["display"]["sent"].as_array().unwrap() {
        b.write(pin("PE10"), message[0].as_bool().unwrap());
        spi.transfer(&mut b, &unhex(&message[1]));
    }
    (b, spi)
}

fn text(picture: &[u8]) -> String {
    let row = |row: &[u8]| -> String { row.iter().map(|b| format!("{b:08b}")).collect() };
    picture
        .chunks(16)
        .map(|r| row(r).replace('0', ".") + "\n")
        .collect()
}

#[test]
fn text_sent_by_klipper_shows_upright_and_unmirrored() {
    let (b, _) = show_text();
    let expected = unhex(&vectors()["display"]["picture"]);
    let shown = b.device.picture();
    assert!(shown == expected, "shown:\n{}", text(&shown));
    assert_eq!(b.device.contrast(), 63);
    assert_eq!(b.status()["pixels"], vectors()["display"]["picture"]);
}

#[test]
fn display_commands_change_what_shows() {
    let (mut b, spi) = show_text();
    let normal = b.device.picture();
    let command = |b: &mut Bench<Uc1701>, bytes: &[u8]| {
        b.write(pin("PE10"), false);
        spi.transfer(b, bytes);
        b.device.picture()
    };
    let inverse: Vec<u8> = normal.iter().map(|b| !b).collect();
    assert_eq!(command(&mut b, &[0xA7]), inverse);
    assert_eq!(command(&mut b, &[0xA6, 0xA5]), [0xFF; 1024]);
    assert_eq!(command(&mut b, &[0xA4, 0xAE]), [0; 1024]);
    assert_eq!(command(&mut b, &[0xAF]), normal);
    // The start line scrolls the picture up.
    assert_eq!(command(&mut b, &[0x40 | 16])[..768], normal[256..]);
}

#[test]
fn a_reset_blanks_the_screen_until_klipper_sets_it_up_again() {
    let (mut b, _) = show_text();
    b.write(pin("PE12"), false);
    b.write(pin("PE12"), true);
    assert_eq!(b.device.picture(), [0; 1024]);
}

#[test]
fn bytes_for_another_chip_on_the_bus_are_ignored() {
    let (mut b, spi) = show_text();
    let before = b.device.picture();
    let other = SoftSpi {
        cs: pin("PA4"), // the display board's SD card
        ..spi
    };
    b.write(pin("PE10"), false);
    b.drive(pin("PA4"), Drive::High);
    other.transfer(&mut b, &[0xAE, 0xA7]);
    assert_eq!(b.device.picture(), before);
}
