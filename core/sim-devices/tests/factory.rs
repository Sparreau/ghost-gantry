mod common;

use common::pin;
use sim_devices::{build_device, parse_pin, Params, Pins};
use sim_types::{BoardId, Device, Pin};

fn board(name: &str) -> Option<BoardId> {
    match name {
        "octopus" => Some(BoardId(0)),
        "ebb" => Some(BoardId(1)),
        _ => None,
    }
}

/// How `simd` can turn a build file's table into a device.
fn from_table(table: &toml::Table) -> Result<Box<dyn Device>, String> {
    let text = |key: &str| table[key].as_str().unwrap();
    let pins = table["pins"].as_table().unwrap();
    let pins = pins
        .iter()
        .map(|(role, pin)| Ok((role.clone(), parse_pin(pin.as_str().unwrap(), board)?)))
        .collect::<Result<Pins, String>>()?;
    let params: Params = match table.get("params") {
        Some(params) => serde_json::from_value(serde_json::to_value(params).unwrap()).unwrap(),
        None => Params::new(),
    };
    build_device(text("type"), text("name"), &pins, &params)
}

#[test]
fn every_device_builds_and_no_pin_is_used_twice() {
    let file: toml::Table = include_str!("devices.toml").parse().unwrap();
    let mut used: Vec<Pin> = vec![];
    let mut names: Vec<String> = vec![];
    for table in file["devices"].as_array().unwrap() {
        let device = from_table(table.as_table().unwrap()).unwrap();
        for pin in device.pins() {
            assert!(
                !used.contains(&pin),
                "{}: {pin:?} used twice",
                device.name()
            );
            used.push(pin);
        }
        // Nothing happens until the firmware does something.
        assert_eq!(device.next_event(), None);
        if let Some(status) = device.status_json() {
            serde_json::from_str::<serde_json::Value>(&status).unwrap();
        }
        assert!(!names.contains(&device.name().into()));
        names.push(device.name().into());
    }
    assert_eq!(names.len(), 35);
}

fn error(kind: &str, pins: &[(&str, &str)], params: &str) -> String {
    let pins = pins
        .iter()
        .map(|&(role, name)| (role.into(), pin(name)))
        .collect();
    let params: Params = serde_json::from_str(params).unwrap();
    let built = build_device(kind, "thing", &pins, &params);
    built.err().expect("should be refused")
}

#[test]
fn mistakes_in_a_build_file_are_named() {
    let heater = [("pwm", "PA3")];
    let spare_pin = [("pwm", "PA3"), ("tach", "PA4")];
    let signal = [("signal", "PG6")];
    for (kind, pins, params, expected) in [
        ("heatr", &heater[..], "{}", "unknown device type \"heatr\""),
        ("heater", &[], r#"{"heater": 0}"#, "pin \"pwm\" is missing"),
        ("heater", &heater, "{}", "param \"heater\" is missing"),
        (
            "heater",
            &heater,
            r#"{"heater": -1}"#,
            "\"heater\" must be a whole number",
        ),
        (
            "heater",
            &heater,
            r#"{"heater": 0, "duty": 1}"#,
            "unknown param \"duty\"",
        ),
        (
            "heater",
            &spare_pin,
            r#"{"heater": 0}"#,
            "unknown pin \"tach\"",
        ),
        (
            "switch",
            &signal,
            r#"{"switch": 0, "contact": "open"}"#,
            "\"contact\" must be one of nc, no",
        ),
        (
            "thermistor",
            &[("adc", "PF3")],
            r#"{"sensor": 0, "pullup_resistor": 0}"#,
            "\"pullup_resistor\" must be a number from 1",
        ),
        (
            "neopixel",
            &[("data", "PD3")],
            r#"{"count": 3, "color_order": "GRB,RGB"}"#,
            "one for each LED",
        ),
        (
            "mcu_temperature",
            &[("adc", "PA0")],
            r#"{"sensor": 0, "chip": "stm32g0b1xx"}"#,
            "ADC_TEMPERATURE",
        ),
    ] {
        let error = error(kind, pins, params);
        assert!(
            error.contains(expected),
            "{error:?} should say {expected:?}"
        );
        assert!(
            error.starts_with("thing"),
            "{error:?} should name the device"
        );
    }
}

#[test]
fn every_axis_map_klipper_takes_is_accepted_and_bad_ones_are_not() {
    let pins: Pins = [
        ("cs", "PB12"),
        ("sclk", "PB10"),
        ("mosi", "PB11"),
        ("miso", "PB2"),
    ]
    .map(|(role, name)| (role.into(), pin(name)))
    .into();
    let builds = |map: &str| {
        let params = serde_json::json!({ "axes_map": map });
        build_device("adxl345", "thing", &pins, params.as_object().unwrap()).is_ok()
    };
    assert!(builds("x,y,z") && builds("z,-y,x") && builds("-y, x, -z"));
    assert!(!builds("x,y") && !builds("x,x,z") && !builds("x,y,w"));
}

#[test]
fn pins_are_read_as_printer_cfg_writes_them() {
    let at = |board, port, num| {
        let board = BoardId(board);
        Ok(Pin { board, port, num })
    };
    assert_eq!(parse_pin("octopus:PG6", board), at(0, 6, 6));
    assert_eq!(parse_pin(" ebb: PB12", board), at(1, 1, 12));
    for bad in [
        "PG6",
        "toaster:PG6",
        "ebb:PG16",
        "ebb:P6",
        "ebb:PG",
        "ebb:gpio6",
        "!ebb:PG6",
        "",
    ] {
        assert!(parse_pin(bad, board).is_err(), "{bad}");
    }
}
