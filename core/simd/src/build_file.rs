//! Reads `printers/<name>/build.toml` and makes the boards and devices it lists.

use crate::cable::Cable;
use serde::Deserialize;
use sim_boards::link::{Link, Pty};
use sim_boards::{chip, BoardSpec, CanBus, Library};
use sim_devices::{build_device, parse_pin, Params, Pins};
use sim_types::{BoardId, Device, Id};
use std::collections::btree_map::{BTreeMap, Entry};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

#[derive(Deserialize)]
pub struct BuildFile {
    pub printer: Printer,
    pub boards: toml::map::Map<String, toml::Value>,
    #[serde(default)]
    pub devices: Vec<DeviceTable>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Printer {
    /// Shown to people. Always starts with `SIM`.
    pub name: String,
    /// Where the config came from: a path in this repo. For people only.
    #[serde(rename = "config", default)]
    _config: String,
    /// Which of the catalog's frames the browser's model uses.
    pub structure: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BoardTable {
    /// `<commit>-<chip>`: a library from `firmware/build.sh`.
    firmware: String,
    /// USB boards: the `serial:` path in `printer.cfg`. It carries the chip's id.
    serial: Option<PathBuf>,
    /// USB boards: more places to link the serial port.
    #[serde(default)]
    links: Vec<PathBuf>,
    /// CAN boards: the interface, and `canbus_uuid` in `printer.cfg`.
    can: Option<String>,
    canbus_uuid: Option<String>,
    /// CAN boards: bits per second, as the firmware was built for.
    #[serde(default = "default_bitrate")]
    bitrate: u32,
    #[serde(default = "default_chip_celsius")]
    chip_celsius: f32,
}

fn default_chip_celsius() -> f32 {
    42.0
}

fn default_bitrate() -> u32 {
    1_000_000
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DeviceTable {
    r#type: String,
    name: String,
    pins: BTreeMap<String, String>,
    #[serde(default)]
    params: Params,
}

impl BuildFile {
    pub fn parse(text: &str) -> Result<BuildFile, String> {
        let file: BuildFile = toml::from_str(text).map_err(|e| e.to_string())?;
        if !file.printer.name.starts_with("SIM ") {
            return Err(format!("printer name {:?} must start with \"SIM \"", file.printer.name));
        }
        Ok(file)
    }

    /// Board `n` in the file is `BoardId(n)`.
    pub fn board_id(&self, name: &str) -> Option<BoardId> {
        self.boards.keys().position(|k| k == name).map(|i| BoardId(i as u8))
    }

    /// The motor whose driver gets its steps on this pin, such as `PF13`, of the board with this
    /// serial port or CAN id. Its number is the machine's, as `[machine]` lists them.
    pub fn motor_at(&self, serial: Option<&str>, uuid: Option<&str>, pin: &str) -> Option<Id> {
        let is_it = |table: &toml::Value| {
            let text = |key: &str| table.get(key).and_then(toml::Value::as_str);
            let is = |key: &str, v: Option<&str>| v.is_some() && text(key) == v;
            let linked = table.get("links").and_then(|l| l.as_array()).is_some_and(|links| {
                links.iter().any(|l| serial.is_some() && l.as_str() == serial)
            });
            linked || is("serial", serial) || is("canbus_uuid", uuid)
        };
        let (board, _) = self.boards.iter().find(|(_, table)| is_it(table))?;
        let pin = format!("{board}:{pin}");
        let driver = self.devices.iter().find(|d| d.pins.get("step") == Some(&pin))?;
        driver.params.get("motor")?.as_u64()?.try_into().ok()
    }

    /// Names of the devices of one type, in order.
    pub fn devices_of(&self, r#type: &str) -> Vec<String> {
        self.devices.iter().filter(|d| d.r#type == r#type).map(|d| d.name.clone()).collect()
    }

    pub fn devices(&self) -> Result<Vec<Box<dyn Device>>, String> {
        self.devices
            .iter()
            .map(|d| {
                let pins = d
                    .pins
                    .iter()
                    .map(|(role, pin)| Ok((role.clone(), parse_pin(pin, |b| self.board_id(b))?)))
                    .collect::<Result<Pins, String>>()
                    .map_err(|e| format!("{}: {e}", d.name))?;
                build_device(&d.r#type, &d.name, &pins, &d.params)
            })
            .collect()
    }

    /// The board that drives the extruder's motor, if it's on a CAN cable.
    pub fn toolhead_on_can(&self, extruder: &str) -> Option<&str> {
        let device = self.devices.iter().find(|d| d.name == extruder)?;
        let (board, _) = device.pins.values().next()?.split_once(':')?;
        self.boards.get(board)?.get("can").map(|_| board)
    }

    /// `can_dir`: where the CAN buses' sockets go, each named as its interface is.
    /// `cable`: the board whose cable can lose contact, and when it does.
    pub fn boards(
        &self,
        firmware_dir: &Path,
        can_dir: &Path,
        cable: Option<(&str, Arc<AtomicBool>)>,
    ) -> Result<Vec<BoardSpec>, String> {
        let mut buses = Buses { dir: can_dir, open: BTreeMap::new() };
        self.boards
            .iter()
            .map(|(name, table)| {
                let table: BoardTable =
                    table.clone().try_into().map_err(|e| format!("boards.{name}: {e}"))?;
                let board = table.open(name, firmware_dir, &mut buses);
                let mut board = board.map_err(|e| format!("boards.{name}: {e}"))?;
                if let Some((_, broken)) = cable.as_ref().filter(|c| c.0 == name.as_str()) {
                    board.link = Box::new(Cable::new(board.link, broken.clone()));
                }
                Ok(board)
            })
            .collect()
    }
}

struct Buses<'a> {
    dir: &'a Path,
    open: BTreeMap<String, CanBus>,
}

impl Buses<'_> {
    fn link(&mut self, interface: String, bitrate: u32) -> std::io::Result<Box<dyn Link>> {
        let bus = match self.open.entry(interface) {
            Entry::Occupied(e) => e.into_mut(),
            Entry::Vacant(e) => {
                let bus = CanBus::open(&self.dir.join(e.key()))?;
                e.insert(bus)
            }
        };
        Ok(bus.link(bitrate))
    }
}

impl BoardTable {
    fn open(self, name: &str, firmware_dir: &Path, buses: &mut Buses) -> Result<BoardSpec, String> {
        let firmware = Library::open(&firmware_dir.join(format!("{}.so", self.firmware)))?;
        let (uid, link): (_, Box<dyn Link>) = match firmware.link() {
            "usb" => {
                let serial = self.serial.ok_or("a USB board needs `serial`")?;
                let uid = chip::uid_from_serial_path(&serial.to_string_lossy())
                    .ok_or("`serial` must end with the chip's id, as Klipper's USB names do")?;
                let links: Vec<PathBuf> = std::iter::once(serial).chain(self.links).collect();
                let pty = Pty::open(&links).map_err(|e| e.to_string())?;
                (uid, Box::new(pty))
            }
            "can" => {
                let interface = self.can.ok_or("a CAN board needs `can`, such as \"can0\"")?;
                let uuid = self.canbus_uuid.ok_or("a CAN board needs `canbus_uuid`")?;
                let uuid = chip::parse_can_uuid(&uuid).ok_or("`canbus_uuid` must be 12 hex digits")?;
                let link = buses.link(interface, self.bitrate).map_err(|e| e.to_string())?;
                (chip::uid_for_can_uuid(uuid), link)
            }
            other => return Err(format!("the firmware uses a link this program doesn't: {other}")),
        };
        Ok(BoardSpec {
            name: name.into(),
            firmware: Box::new(firmware),
            uid,
            link,
            chip_celsius: self.chip_celsius,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sim_devices::{chip_calibration, Chip};

    fn modded() -> BuildFile {
        BuildFile::parse(include_str!("../../../tests/fixtures/modded/build.toml")).unwrap()
    }

    #[test]
    fn a_printer_has_both_boards_and_every_device() {
        let build = modded();
        assert_eq!(build.board_id("octopus"), Some(BoardId(0)));
        assert_eq!(build.board_id("ebb"), Some(BoardId(1)));
        assert_eq!(build.devices().unwrap().len(), 35);
        assert_eq!(build.toolhead_on_can("extruder"), Some("ebb"));
        assert_eq!(build.toolhead_on_can("stepper_x"), None);
        for table in build.boards.values() {
            table.clone().try_into::<BoardTable>().unwrap();
        }
    }

    /// Every printer in `printers/` that has a build file.
    #[test]
    fn every_printer_loads() {
        let printers = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../printers");
        let mut names = Vec::new();
        for folder in std::fs::read_dir(printers).unwrap() {
            let path = folder.unwrap().path().join("build.toml");
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let shown = path.display();
            let build = BuildFile::parse(&text).unwrap_or_else(|e| panic!("{shown}: {e}"));
            build.devices().unwrap_or_else(|e| panic!("{shown}: {e}"));
            for (name, table) in &build.boards {
                let table: Result<BoardTable, _> = table.clone().try_into();
                table.unwrap_or_else(|e| panic!("{shown}: boards.{name}: {e}"));
            }
            let machine = sim_machine::Machine::from_build_file(&text);
            let parts = machine.unwrap_or_else(|e| panic!("{shown}: {e}")).names();
            for d in &build.devices {
                let params = serde_json::to_value(&d.params).unwrap();
                for (key, list, same) in [
                    ("motor", &parts.motors, true),
                    ("fan", &parts.fans, true),
                    ("heater", &parts.heaters, false),
                    ("sensor", &parts.sensors, false),
                    ("switch", &parts.switches, false),
                ] {
                    let Some(id) = params[key].as_u64() else { continue };
                    let part = list.get(id as usize);
                    let part = part.unwrap_or_else(|| panic!("{shown}: {}: no {key} {id}", d.name));
                    assert!(!same || *part == d.name, "{shown}: {} is {key} {part}", d.name);
                }
            }
            names.push(build.printer.name);
        }
        assert!(names.contains(&"SIM voron-24".to_string()), "{names:?}");
    }

    /// Devices point at the machine's parts by number, so a changed order would go unnoticed.
    #[test]
    fn devices_match_the_machine() {
        let text = include_str!("../../../tests/fixtures/modded/build.toml");
        let machine = sim_machine::Machine::from_build_file(text).unwrap();
        let names = machine.names();
        let mut used = BTreeMap::new();
        for d in &modded().devices {
            let params = serde_json::to_value(&d.params).unwrap();
            for (key, list) in [
                ("motor", &names.motors),
                ("heater", &names.heaters),
                ("sensor", &names.sensors),
                ("fan", &names.fans),
                ("switch", &names.switches),
            ] {
                if let Some(id) = params[key].as_u64() {
                    let part = list.get(id as usize).unwrap_or_else(|| panic!("{}: {id}", d.name));
                    used.insert(d.name.clone(), part.clone());
                }
            }
        }
        for motor in &names.motors {
            assert_eq!(used.get(motor), Some(motor));
        }
        for fan in &names.fans {
            assert_eq!(used.get(fan), Some(fan));
        }
        let others = [
            ("extruder_heater", "extruder"),
            ("bed_heater", "heater_bed"),
            ("extruder_thermistor", "extruder"),
            ("bed_thermistor", "heater_bed"),
            ("frame_thermistor", "frame"),
            ("toolhead_thermistor", "toolhead"),
            ("octopus_temperature", "mcu_temp"),
            ("ebb_temperature", "ebb_temp"),
            ("endstop_x", "x_endstop"),
            ("endstop_y", "y_endstop"),
            ("probe", "tap"),
            ("pre_sensor", "pre_sensor"),
            ("post_sensor", "post_sensor"),
        ];
        for (device, part) in others {
            assert_eq!(used[device], part, "{device}");
        }
        assert_eq!(used.len(), names.motors.len() + names.fans.len() + others.len());
    }

    #[test]
    fn a_real_printers_name_is_refused() {
        let text = "[printer]\nname = \"voron-24\"\n[boards]\n";
        assert!(BuildFile::parse(text).err().unwrap().contains("must start with"));
    }

    /// The boards and the devices each hold the chips' factory temperature calibration.
    #[test]
    fn boards_and_devices_agree_on_calibration() {
        for mcu in ["stm32f446xx", "stm32g0b1xx"] {
            for (addr, value) in chip_calibration(Chip::from_name(mcu).unwrap()) {
                let read = chip::read_memory(mcu, &[0; 12], addr, 2);
                assert_eq!(read, Some(value as u32), "{mcu} {addr:#x}");
            }
        }
    }
}
