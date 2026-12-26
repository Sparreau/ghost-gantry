mod common;

use common::klipper::Buttons;
use common::{pin, Bench};
use sim_devices::*;
use sim_types::{Device, Drive, Pull};

const OCTOPUS: u64 = 180_000_000;

fn switch(wiring: SwitchWiring) -> Bench<Switch> {
    Bench::new(Switch::new("endstop", pin("PG6"), 0, wiring), OCTOPUS)
}

/// The levels with the switch free and triggered.
fn levels(b: &mut Bench<Switch>, pull: Pull) -> (bool, bool) {
    b.drive(pin("PG6"), Drive::Input(pull));
    b.world.triggered = false;
    let free = b.read(pin("PG6"));
    b.world.triggered = true;
    (free, b.read(pin("PG6")))
}

#[test]
fn bare_contacts_work_with_every_wiring_and_pull() {
    let contacts = |contact, to_supply, board_pull| SwitchWiring::Contacts {
        contact,
        to_supply,
        board_pull,
    };
    use Contact::*;
    // X and Y endstops: `endstop_pin: PG6`, no pull and not inverted, so triggered is high.
    let mut usual = switch(contacts(NormallyClosed, false, Some(true)));
    assert_eq!(levels(&mut usual, Pull::None), (false, true));
    // `^PG6` with no resistor on the board.
    let mut b = switch(contacts(NormallyClosed, false, None));
    assert_eq!(levels(&mut b, Pull::Up), (false, true));
    // `^!PG6`: closes to ground when triggered.
    let mut b = switch(contacts(NormallyOpen, false, None));
    assert_eq!(levels(&mut b, Pull::Up), (true, false));
    // `~PG6`: closes to supply when triggered.
    let mut b = switch(contacts(NormallyOpen, true, None));
    assert_eq!(levels(&mut b, Pull::Down), (false, true));
}

#[test]
fn a_powered_sensor_ignores_pulls() {
    for high in [true, false] {
        let mut b = switch(SwitchWiring::Powered {
            high_when_triggered: high,
        });
        for pull in [Pull::None, Pull::Up, Pull::Down] {
            assert_eq!(levels(&mut b, pull), (!high, high));
        }
    }
}

#[test]
fn a_broken_endstop_wire_reads_as_triggered_on_red() {
    let mut b = switch(SwitchWiring::Contacts {
        contact: Contact::NormallyClosed,
        to_supply: false,
        board_pull: Some(true),
    });
    b.control(r#"{"fault": "open"}"#);
    assert_eq!(levels(&mut b, Pull::None), (true, true));
    b.control(r#"{"fault": "stuck_off"}"#);
    assert_eq!(levels(&mut b, Pull::None), (false, false));
}

/// `HalfStepRotaryEncoder.ENCODER_STATES` from `buttons.py`, for `encoder_steps_per_detent: 2`.
const HALF_STEP: [[u8; 4]; 6] = [
    [0x3, 0x2, 0x1, 0x0],
    [0x3 | 0x20, 0x0, 0x1, 0x0],
    [0x3 | 0x10, 0x2, 0x0, 0x0],
    [0x3, 0x5, 0x4, 0x0],
    [0x3, 0x3, 0x4, 0x10],
    [0x3, 0x5, 0x3, 0x20],
];

/// A display's knob: `encoder_pins: ^EXP2_3, ^EXP2_5`.
#[test]
fn klipper_counts_every_click_of_the_knob() {
    let (a, bb) = (pin("PB1"), pin("PB2"));
    let mut b = Bench::new(Encoder::new("knob", a, bb, 2, 6_000_000), OCTOPUS);
    let mut buttons = Buttons::config(&mut b, &[(a, false), (bb, false)]);
    let mut state = 0u8;
    let mut turn = |b: &mut Bench<Encoder>, clicks: i64| {
        b.control(&format!(r#"{{"turn": {clicks}}}"#));
        let (mut clockwise, mut counter) = (0, 0);
        for report in buttons.run(b, 1_000_000_000) {
            state = HALF_STEP[state as usize & 0xF][report as usize & 3];
            match state & 0x30 {
                0x10 => clockwise += 1,
                0x20 => counter += 1,
                _ => {}
            }
        }
        (clockwise, counter)
    };
    // The first report settles the starting state.
    assert_eq!(turn(&mut b, 0), (0, 0));
    assert_eq!(turn(&mut b, 5), (5, 0));
    assert_eq!(turn(&mut b, -3), (0, 3));
    assert_eq!(turn(&mut b, 1), (1, 0));
    assert_eq!(turn(&mut b, -7), (0, 7));
}

/// `click_pin: ^!EXP1_2`.
#[test]
fn klipper_sees_the_knob_pressed_and_let_go() {
    let click = pin("PE7");
    let mut b = Bench::new(Button::new("click", click), OCTOPUS);
    let mut buttons = Buttons::config(&mut b, &[(click, true)]);
    // At rest it matches the state Klipper starts from, so there is nothing to report.
    assert!(buttons.run(&mut b, 50_000_000).is_empty());
    b.control(r#"{"click_ms": 100}"#);
    assert_eq!(buttons.run(&mut b, 300_000_000), [1, 0]);
    b.control(r#"{"pressed": true}"#);
    assert_eq!(buttons.run(&mut b, 300_000_000), [1]);
    assert!(b.device.control(0, "{}", &mut b.world).is_err());
}
