mod common;

use common::klipper::neopixel_send;
use common::{pin, unhex, vectors, Bench};
use sim_devices::Neopixel;
use sim_types::{Device, Drive};

fn chain(order: &str, count: usize, hz: u64) -> Bench<Neopixel> {
    let orders = vec![order.to_string(); count];
    let mut b = Bench::new(Neopixel::new("leds", pin("PD3"), &orders).unwrap(), hz);
    b.drive(pin("PD3"), Drive::Low);
    b
}

fn settle(b: &mut Bench<Neopixel>) {
    b.advance(1_000_000);
}

/// A Stealthburner's LEDs (GRBW) and a display's (RGB), from the bytes Klipper sends.
#[test]
fn both_of_reds_chains_show_the_colors_klipper_set() {
    for (chain_index, real_leds, hz) in [(0, 3, 64_000_000), (1, 3, 180_000_000)] {
        let v = &vectors()["neopixel"][chain_index];
        let colors: Vec<[u8; 4]> = serde_json::from_value(v["colors"].clone()).unwrap();
        let data = unhex(&v["data"]);
        // How finely the firmware's waiting loop sees time pass.
        for loop_ticks in [1, 5, 12] {
            let mut b = chain(v["order"].as_str().unwrap(), real_leds, hz);
            assert!(neopixel_send(&mut b, pin("PD3"), &data, loop_ticks, |_| 0));
            settle(&mut b);
            assert_eq!(
                b.device.colors(),
                &colors[..real_leds],
                "loop of {loop_ticks} ticks"
            );
            assert_eq!(b.status(), serde_json::json!(colors[..real_leds]));
        }
    }
}

#[test]
fn a_second_update_starts_from_the_first_led() {
    let mut b = chain("GRB", 2, 64_000_000);
    assert!(neopixel_send(
        &mut b,
        pin("PD3"),
        &[1, 2, 3, 4, 5, 6],
        4,
        |_| 0
    ));
    assert!(neopixel_send(&mut b, pin("PD3"), &[7, 8, 9], 4, |_| 0));
    settle(&mut b);
    assert_eq!(b.device.colors(), [[8, 7, 9, 0], [5, 4, 6, 0]]);
}

/// An interrupt in the middle: Klipper reports a failure and sends it all again.
#[test]
fn an_interrupted_update_is_put_right_by_the_retry() {
    let mut b = chain("GRB", 2, 64_000_000);
    let data = [10, 20, 30, 40, 50, 60];
    let late = |index| if index == 4 { 20_000 } else { 0 };
    assert!(!neopixel_send(&mut b, pin("PD3"), &data, 4, late));
    assert!(neopixel_send(&mut b, pin("PD3"), &data, 4, |_| 0));
    settle(&mut b);
    assert_eq!(b.device.colors(), [[20, 10, 30, 0], [50, 40, 60, 0]]);
}

#[test]
fn a_short_interrupt_does_no_harm() {
    let mut b = chain("GRB", 2, 64_000_000);
    let late = |index| if index == 3 { 2_000 } else { 0 };
    assert!(neopixel_send(
        &mut b,
        pin("PD3"),
        &[1, 2, 3, 4, 5, 6],
        4,
        late
    ));
    settle(&mut b);
    assert_eq!(b.device.colors(), [[2, 1, 3, 0], [5, 4, 6, 0]]);
    assert_eq!(b.device.next_event(), None);
}

#[test]
fn bad_color_orders_are_refused() {
    for order in ["", "GR", "GRX", "GGB", "RGBWW"] {
        assert!(Neopixel::new("leds", pin("PD3"), &[order.into()]).is_err());
    }
}
