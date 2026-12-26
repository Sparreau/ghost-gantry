//! What a real chip carries from the factory: its unique id and its temperature calibration.

/// Klipper's CAN uuid is a hash of the chip id (`fasthash64`). The hash can be run backwards, so
/// this finds a chip id that gives the wanted uuid, and Klipper's own code does the rest.
pub fn uid_for_can_uuid(uuid: [u8; 6]) -> [u8; 12] {
    const TAIL: [u8; 4] = *b"SIM0";
    let mut want = [0u8; 8];
    want[..6].copy_from_slice(&uuid);
    let start = HASH_SEED ^ 12u64.wrapping_mul(HASH_M);
    let inverse = odd_inverse(HASH_M);
    let after_tail = unmix(u64::from_le_bytes(want)).wrapping_mul(inverse);
    let after_head = (after_tail ^ mix(u32::from_le_bytes(TAIL) as u64)).wrapping_mul(inverse);
    let head = unmix(after_head ^ start);
    let mut uid = [0; 12];
    uid[..8].copy_from_slice(&head.to_le_bytes());
    uid[8..].copy_from_slice(&TAIL);
    uid
}

/// The chip id in a USB path such as `usb-Klipper_stm32f446xx_AA0102030405060708090A0B-if00`.
pub fn uid_from_serial_path(path: &str) -> Option<[u8; 12]> {
    let hex = path.rsplit('_').next()?.split('-').next()?;
    let mut uid = [0; 12];
    if hex.len() != 24 || !hex.is_ascii() {
        return None;
    }
    for (i, byte) in uid.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(uid)
}

/// `c0ffee240001` to bytes, in the order Klipper sends them.
pub fn parse_can_uuid(text: &str) -> Option<[u8; 6]> {
    let value = u64::from_str_radix(text, 16).ok()?;
    if text.len() != 12 {
        return None;
    }
    value.to_be_bytes()[2..].try_into().ok()
}

const HASH_SEED: u64 = 0xA16231A7;
const HASH_M: u64 = 0x880355f21e6d1965;
const MIX_M: u64 = 0x2127599bf4325c37;

fn mix(mut h: u64) -> u64 {
    h ^= h >> 23;
    h = h.wrapping_mul(MIX_M);
    h ^ (h >> 47)
}

fn unmix(mut h: u64) -> u64 {
    h ^= h >> 47;
    h = h.wrapping_mul(odd_inverse(MIX_M));
    h ^ (h >> 23) ^ (h >> 46)
}

/// `x` such that `n * x == 1` in 64-bit arithmetic, for odd `n`.
fn odd_inverse(n: u64) -> u64 {
    let mut x = n;
    for _ in 0..6 {
        x = x.wrapping_mul(2u64.wrapping_sub(n.wrapping_mul(x)));
    }
    x
}

/// The temperature sensor inside the chip, as its data sheet describes it.
struct Thermometer {
    /// Address, temperature and ADC reading of the two factory calibration points.
    points: [(u32, f32, u16); 2],
    /// Supply voltage during calibration over the board's 3.3 V.
    scale: f32,
    uid_addr: u32,
}

const F4: Thermometer = Thermometer {
    points: [(0x1FFF7A2C, 30.0, 959), (0x1FFF7A2E, 110.0, 1207)],
    scale: 1.0,
    uid_addr: 0x1FFF7A10,
};
const G0: Thermometer = Thermometer {
    points: [(0x1FFF75A8, 30.0, 1037), (0x1FFF75CA, 130.0, 1379)],
    scale: 3.0 / 3.3,
    uid_addr: 0x1FFF7590,
};

fn thermometer(mcu: &str) -> Option<&'static Thermometer> {
    match mcu {
        m if m.starts_with("stm32f4") => Some(&F4),
        m if m.starts_with("stm32g0") => Some(&G0),
        _ => None,
    }
}

/// ADC reading, 0 to 1, of the chip's own temperature sensor.
pub fn temperature_adc(mcu: &str, celsius: f32) -> f32 {
    let Some(t) = thermometer(mcu) else { return 0.0 };
    let [(_, t1, a1), (_, t2, a2)] = t.points;
    let raw = a1 as f32 + (celsius - t1) * (a2 - a1) as f32 / (t2 - t1);
    raw * t.scale / 4095.0
}

/// `debug_read`: factory data is known, everything else reads as `None`.
pub fn read_memory(mcu: &str, uid: &[u8; 12], addr: u32, size: u32) -> Option<u32> {
    let t = thermometer(mcu)?;
    let mut value = 0;
    for i in 0..size {
        let a = addr.wrapping_add(i);
        let byte = t
            .points
            .iter()
            .find(|p| (p.0..p.0 + 2).contains(&a))
            .map(|p| p.2.to_le_bytes()[(a - p.0) as usize])
            .or_else(|| uid.get(a.wrapping_sub(t.uid_addr) as usize).copied())?;
        value |= (byte as u32) << (8 * i);
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Klipper's lib/fast-hash for 12 bytes.
    fn klipper_uuid(uid: &[u8; 12]) -> [u8; 6] {
        let mut h = HASH_SEED ^ 12u64.wrapping_mul(HASH_M);
        h = (h ^ mix(u64::from_le_bytes(uid[..8].try_into().unwrap()))).wrapping_mul(HASH_M);
        h = (h ^ mix(u32::from_le_bytes(uid[8..].try_into().unwrap()) as u64)).wrapping_mul(HASH_M);
        mix(h).to_le_bytes()[..6].try_into().unwrap()
    }

    #[test]
    fn finds_a_chip_id_for_any_uuid() {
        for text in ["c0ffee240001", "000000000000", "ffffffffffff", "0123456789ab"] {
            let uuid = parse_can_uuid(text).unwrap();
            assert_eq!(klipper_uuid(&uid_for_can_uuid(uuid)), uuid, "{text}");
        }
    }

    #[test]
    fn reads_the_chip_id_from_a_serial_path() {
        let path = "/dev/serial/by-id/usb-Klipper_stm32f446xx_AA0102030405060708090A0B-if00";
        let uid = uid_from_serial_path(path).unwrap();
        assert_eq!(uid[..4], [0xAA, 0x01, 0x02, 0x03]);
        assert_eq!(uid_from_serial_path("/dev/ttyUSB0"), None);
    }

    #[test]
    fn temperature_matches_klippers_formula() {
        // extras/temperature_mcu.py, config_stm32f4 and config_stm32g0
        for (mcu, scale, lo, hi, span) in [
            ("stm32f446xx", 1.0, 0x1FFF7A2C, 0x1FFF7A2E, 80.0),
            ("stm32g0b1xx", 3.0 / 3.3, 0x1FFF75A8, 0x1FFF75CA, 100.0),
        ] {
            let cal = |a| read_memory(mcu, &[0; 12], a, 2).unwrap() as f32 * scale / 4095.0;
            let slope = span / (cal(hi) - cal(lo));
            let base = 30.0 - cal(lo) * slope;
            let t = base + temperature_adc(mcu, 42.0) * slope;
            assert!((t - 42.0).abs() < 0.01, "{mcu}: {t}");
        }
        assert_eq!(read_memory("stm32f446xx", &[0; 12], 0x2000_0000, 4), None);
    }
}
