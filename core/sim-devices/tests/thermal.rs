mod common;

use common::{pin, vectors, Bench};
use sim_devices::*;
use sim_types::{BoardId, Device};

fn thermistor() -> Bench<Thermistor> {
    let curve = ThermistorCurve::named("Generic 3950").unwrap();
    let device = Thermistor::new("bed", pin("PF3"), 0, curve, 4700.0, 0.0, 0.0);
    Bench::new(device, 180_000_000)
}

fn adc<D: Device + ?Sized>(b: &mut Bench<D>, celsius: f32) -> f64 {
    b.world.celsius = celsius;
    let pin = b.device.pins()[0];
    b.device.read_adc(b.t, pin, &mut b.world).unwrap() as f64
}

#[test]
fn a_thermistor_reads_what_klippers_own_curve_expects() {
    let mut b = thermistor();
    for row in vectors()["thermistor"].as_array().unwrap() {
        let (celsius, expected) = (row[0].as_f64().unwrap(), row[1].as_f64().unwrap());
        let got = adc(&mut b, celsius as f32);
        assert!((got - expected).abs() < 1e-6, "{celsius}: {got} {expected}");
    }
}

/// `calc_temp` from `thermistor.py`, on a 12-bit reading averaged over 8 samples.
#[test]
fn klipper_reads_the_same_temperature_back() {
    // Coefficients as `setup_coefficients` works them out, for Generic 3950.
    let ln = |r: f64| r.ln();
    let inv = |t: f64| 1.0 / (t + 273.15);
    let (l1, l2, l3) = (ln(1e5), ln(1770.0), ln(230.0));
    let (i12, i13) = (inv(25.0) - inv(150.0), inv(25.0) - inv(250.0));
    let (l12, l13) = (l1 - l2, l1 - l3);
    let (c12, c13) = (l1.powi(3) - l2.powi(3), l1.powi(3) - l3.powi(3));
    let c3 = (i12 - i13 * l12 / l13) / (c12 - c13 * l12 / l13);
    let c2 = (i12 - c3 * c12) / l12;
    let c1 = inv(25.0) - c2 * l1 - c3 * l1.powi(3);
    let mut b = thermistor();
    for celsius in (15..=280).step_by(5) {
        let counts = (adc(&mut b, celsius as f32) * 4095.0).round();
        let value = counts / 4095.0;
        let l = (4700.0 * value / (1.0 - value)).ln();
        let read = 1.0 / (c1 + c2 * l + c3 * l.powi(3)) - 273.15;
        // One step of the converter is worth about half a degree at the ends.
        assert!(
            (read - celsius as f64).abs() < 0.6,
            "{celsius} read as {read}"
        );
    }
}

#[test]
fn broken_and_shorted_wires_read_as_the_ends_of_the_range() {
    let mut b = thermistor();
    b.control(r#"{"fault": "open"}"#);
    assert_eq!(adc(&mut b, 25.0), 1.0);
    b.control(r#"{"fault": "shorted"}"#);
    assert_eq!(adc(&mut b, 25.0), 0.0);
    b.control(r#"{"fault": "none"}"#);
    assert!((adc(&mut b, 25.0) - 0.9551).abs() < 1e-4);
}

#[test]
fn the_chips_own_sensors_read_right_through_klippers_formula() {
    for (name, chip) in [("stm32f4", "stm32f446xx"), ("stm32g0", "stm32g0b1xx")] {
        let klipper = &vectors()["mcu_temperature"][name];
        let chip = Chip::from_name(chip).unwrap();
        // Klipper asks for exactly the words we export.
        let asked: Vec<u32> = klipper["addresses"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a.as_u64().unwrap() as u32)
            .collect();
        assert_eq!(asked, chip_calibration(chip).map(|(address, _)| address));

        let device = McuTemperature::new("mcu", BoardId(0), 0, chip);
        let mut b = Bench::new(device, 180_000_000);
        let (base, slope) = (
            klipper["base"].as_f64().unwrap(),
            klipper["slope"].as_f64().unwrap(),
        );
        for celsius in [0.0, 25.0, 45.0, 80.0, 100.0] {
            let read = base + adc(&mut b, celsius) * slope;
            assert!(
                (read - celsius as f64).abs() < 0.01,
                "{name} {celsius}: {read}"
            );
        }
    }
}

#[test]
fn the_internal_sensor_is_on_klippers_pin_number() {
    let pin = mcu_temperature_pin(BoardId(2));
    assert_eq!(pin.port as u16 * 16 + pin.num as u16, 0xFE);
    assert_eq!(
        parse_pin("ebb:ADC_TEMPERATURE", |_| Some(BoardId(2))),
        Ok(pin)
    );
}
