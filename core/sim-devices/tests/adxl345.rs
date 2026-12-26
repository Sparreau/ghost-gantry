mod common;

use common::klipper::SoftSpi;
use common::{pin, Bench};
use sim_devices::{build_device, Params, Pins};
use sim_types::{Device, Ns};

const EBB: u64 = 64_000_000;
/// `SCALE_XY` and `SCALE_Z` from Klipper's `adxl345.py`, in mm/s^2 a count.
const FREEFALL_ACCEL: f64 = 9.80665 * 1000.0;
const SCALE_XY: f64 = 0.003774 * FREEFALL_ACCEL;
const SCALE_Z: f64 = 0.003906 * FREEFALL_ACCEL;

type AnyBench = Bench<dyn Device>;

/// An EBB SB2209's accelerometer, wired and mounted as usual.
fn bench(params: &str) -> (AnyBench, SoftSpi) {
    let pins: Pins = [
        ("cs", "PB12"),
        ("sclk", "PB10"),
        ("mosi", "PB11"),
        ("miso", "PB2"),
    ]
    .map(|(role, name)| (role.to_string(), pin(name)))
    .into();
    let params: Params = serde_json::from_str(params).unwrap();
    let device = build_device("adxl345", "adxl345", &pins, &params).unwrap();
    let mut b = Bench::boxed(device, EBB);
    let spi = SoftSpi {
        cs: pin("PB12"),
        sclk: pin("PB10"),
        mosi: pin("PB11"),
        miso: pin("PB2"),
        mode: 3,
    }
    .config(&mut b);
    (b, spi)
}

fn read_reg(b: &mut AnyBench, spi: &SoftSpi, reg: u8) -> u8 {
    spi.transfer(b, &[reg | 0x80, 0])[1]
}

fn set_reg(b: &mut AnyBench, spi: &SoftSpi, reg: u8, value: u8) {
    spi.transfer(b, &[reg, value]);
    assert_eq!(read_reg(b, spi, reg), value, "register {reg:#x}");
}

/// `_start_measurements` from `adxl345.py`.
fn start(b: &mut AnyBench, spi: &SoftSpi, rate_code: u8) {
    assert_eq!(read_reg(b, spi, 0x00), 0xE5);
    set_reg(b, spi, 0x2D, 0x00);
    set_reg(b, spi, 0x31, 0x0B);
    set_reg(b, spi, 0x38, 0x00);
    set_reg(b, spi, 0x2C, rate_code);
    set_reg(b, spi, 0x38, 0x90);
    set_reg(b, spi, 0x2D, 0x08);
}

/// `adxl_query` from `sensor_adxl345.c`. Returns the packed sample and the FIFO count.
fn query(b: &mut AnyBench, spi: &SoftSpi) -> ([u8; 5], u8) {
    let msg = spi.transfer(b, &[0x32 | 0x80 | 0x40, 0, 0, 0, 0, 0, 0, 0, 0]);
    let fifo_status = msg[8] & !0x80;
    for high in [msg[2], msg[4], msg[6]] {
        assert!(
            high & 0xF0 == 0 || high & 0xF0 == 0xF0,
            "bad high byte {high:#x}"
        );
    }
    assert_eq!(msg[7], 0x90, "SET_FIFO_CTL");
    assert!(fifo_status <= 32);
    let d = [
        msg[1],
        msg[3],
        msg[5],
        (msg[2] & 0x1F) | (msg[6] << 5),
        (msg[4] & 0x1F) | ((msg[6] << 2) & 0x60),
    ];
    (d, fifo_status)
}

/// `_convert_samples` from `adxl345.py`, with `axes_map: z,-y,x`. Returns mm/s^2.
fn convert([xlow, ylow, zlow, xzhigh, yzhigh]: [u8; 5]) -> [f64; 3] {
    assert_eq!(yzhigh & 0x80, 0);
    let [xlow, ylow, zlow] = [xlow, ylow, zlow].map(i32::from);
    let (xzhigh, yzhigh) = (xzhigh as i32, yzhigh as i32);
    let rx = (xlow | ((xzhigh & 0x1f) << 8)) - ((xzhigh & 0x10) << 9);
    let ry = (ylow | ((yzhigh & 0x1f) << 8)) - ((yzhigh & 0x10) << 9);
    let rz = (zlow | ((xzhigh & 0xe0) << 3) | ((yzhigh & 0xe0) << 6)) - ((yzhigh & 0x40) << 7);
    [
        rz as f64 * SCALE_Z,
        ry as f64 * -SCALE_XY,
        rx as f64 * SCALE_XY,
    ]
}

/// `adxl345_event` and `adxl345_task`: checks every four samples' time and empties the buffer.
fn collect(b: &mut AnyBench, spi: &SoftSpi, ns: Ns, rate: u64) -> Vec<[f64; 3]> {
    let end = b.t + ns;
    let mut samples = vec![];
    while b.t < end {
        b.advance(4_000_000_000 / rate);
        loop {
            let (sample, fifo_status) = query(b, spi);
            samples.push(convert(sample));
            if fifo_status <= 1 {
                break;
            }
        }
    }
    samples
}

const MAP: &str = r#"{"axes_map": "z,-y,x", "noise": 0.0}"#;

#[test]
fn klipper_reads_each_axis_with_the_right_sign_and_scale() {
    let (mut b, spi) = bench(MAP);
    b.world.accel = Some(|_| [2.0, -3.5, 9.80665]);
    start(&mut b, &spi, 0xF);
    b.advance(2_000_000);
    let samples = collect(&mut b, &spi, 50_000_000, 3200);
    for sample in &samples[1..] {
        for (got, want) in sample.iter().zip([2000.0, -3500.0, 9806.65]) {
            // Half a count either way.
            assert!((got - want).abs() <= SCALE_Z / 2.0 + 0.1, "{got} {want}");
        }
    }
}

#[test]
fn the_full_range_reads_back_and_clips_at_16_g() {
    let (mut b, spi) = bench(MAP);
    b.world.accel = Some(|t| [if t < 20_000_000 { -140.0 } else { 500.0 }, 0.0, 0.0]);
    start(&mut b, &spi, 0xF);
    b.advance_to(10_000_000);
    let low = collect(&mut b, &spi, 1_000_000, 3200)[0][0];
    assert!((low + 140_000.0).abs() < 25.0, "{low}");
    b.advance_to(40_000_000);
    let high = collect(&mut b, &spi, 20_000_000, 3200).pop().unwrap()[0];
    assert!((high - 4095.0 * SCALE_Z).abs() < 1e-6);
}

#[test]
fn samples_come_at_the_set_rate_and_none_are_lost() {
    for (code, rate) in [(0xF, 3200), (0xE, 1600), (0xD, 800)] {
        let (mut b, spi) = bench(MAP);
        // X counts up one part in a thousand of a g each sample's time, so gaps would show.
        b.world.accel = Some(|t| [(t as f64 * 1e-9 * 20.0) as f32, 0.0, 0.0]);
        start(&mut b, &spi, code);
        b.advance(3_000_000);
        let samples = collect(&mut b, &spi, 1_000_000_000, rate);
        let taken = samples.len() as i64;
        assert!((taken - rate as i64).abs() <= 8, "{taken} at {rate}");
        let step = 20_000.0 / rate as f64;
        for pair in samples[1..].windows(2) {
            let change = pair[1][0] - pair[0][0];
            assert!((change - step).abs() < 1.1 * SCALE_Z, "{change} {step}");
        }
    }
}

/// `query_adxl345_status`: Klipper times the samples by how many are waiting.
#[test]
fn the_buffer_count_follows_the_clock() {
    let (mut b, spi) = bench(MAP);
    start(&mut b, &spi, 0xF);
    b.advance(10_000_000);
    while query(&mut b, &spi).1 > 1 {}
    let start_count = read_reg(&mut b, &spi, 0x39) as i64;
    b.advance(5_000_000); // 16 samples
    let count = read_reg(&mut b, &spi, 0x39) as i64;
    assert!((15..=17).contains(&(count - start_count)));
    // Left alone it fills up and drops the oldest.
    b.advance(100_000_000);
    assert_eq!(read_reg(&mut b, &spi, 0x39), 32);
}

#[test]
fn stopping_ends_the_samples() {
    let (mut b, spi) = bench(MAP);
    assert_eq!(b.device.next_event(), None);
    start(&mut b, &spi, 0xF);
    assert!(b.device.next_event().is_some());
    set_reg(&mut b, &spi, 0x2D, 0x00);
    assert_eq!(b.device.next_event(), None);
}

#[test]
fn noise_matches_the_real_part_and_repeats() {
    let run = || {
        let (mut b, spi) = bench(r#"{"axes_map": "z,-y,x"}"#);
        start(&mut b, &spi, 0xF);
        b.advance(3_000_000);
        collect(&mut b, &spi, 1_000_000_000, 3200)
    };
    let samples = run();
    for (axis, scale, counts) in [(0, SCALE_Z, 1.1), (1, SCALE_XY, 0.75), (2, SCALE_XY, 0.75)] {
        let n = samples.len() as f64;
        let mean = samples.iter().map(|s| s[axis]).sum::<f64>() / n;
        let rms = (samples
            .iter()
            .map(|s| (s[axis] - mean).powi(2))
            .sum::<f64>()
            / n)
            .sqrt();
        // The datasheet's figure at 100 Hz, times the square root of 32.
        let expected = counts * 32f64.sqrt() * scale;
        assert!(
            (rms / expected - 1.0).abs() < 0.1,
            "axis {axis}: {rms} {expected}"
        );
    }
    assert_eq!(samples, run());
}

#[test]
fn the_chip_lets_go_of_the_bus_when_not_selected() {
    let (mut b, _) = bench(MAP);
    let miso = pin("PB2");
    assert_eq!(b.device.read_pin(0, miso, &mut b.world), None);
    b.write(pin("PB12"), false);
    assert!(b.device.read_pin(0, miso, &mut b.world).is_some());
}
