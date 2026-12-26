//! The notes `firmware/quicklook/dw_quicklook.py` writes beside Klipper's batch output, one JSON
//! list per line. Times are Klipper's print times, in seconds.

use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub enum Note {
    /// A board that drives steppers: Klipper's name for it, its serial port and its CAN id.
    Board { name: String, serial: Option<String>, uuid: Option<String> },
    Stepper { board: String, oid: usize, step_pin: String, microsteps: u16, amps: Option<f32> },
    /// The printer has a filament changer, and it's left out.
    Changer,
    Ready,
    /// Everything up to here has been written.
    Until(f64),
    End(f64),
    /// Something at a time.
    At(f64, What),
    /// A stretch that isn't tested, and why, in words for the user.
    Skip { from: f64, to: f64, what: String, text: String },
}

#[derive(Clone, Debug, PartialEq)]
pub enum What {
    /// Klipper believes the nozzle is here.
    Place([f64; 3]),
    /// Between these two is a homing or probing move, which goes nowhere.
    Drop,
    Keep,
    /// What Klipper pretends to do from here on, or up to here, says nothing about the printer.
    Untested(bool),
    /// The toolhead has done the file up to this byte.
    File(u64),
    Layer(u64),
    Heat { heater: String, c: f64 },
    PartFan(f32),
    Tool(u8),
    /// Klipper refused a command, by this byte of the file.
    Refused { at: u64, text: String },
}

pub fn parse(line: &str) -> Result<Note, String> {
    let bad = || format!("a note that makes no sense: {line}");
    let note: Vec<Value> = serde_json::from_str(line).map_err(|_| bad())?;
    let [kind, rest @ ..] = &note[..] else {
        return Err(bad());
    };
    read(kind.as_str().unwrap_or_default(), rest).ok_or_else(bad)
}

fn read(kind: &str, v: &[Value]) -> Option<Note> {
    let text = |i: usize| v.get(i)?.as_str().map(str::to_string);
    let number = |i: usize| v.get(i)?.as_f64().filter(|n| n.is_finite());
    let whole = |i: usize| v.get(i)?.as_u64();
    let at = |what: What| Some(Note::At(number(0)?, what));
    match kind {
        "board" => Some(Note::Board { name: text(0)?, serial: text(1), uuid: text(2) }),
        "stepper" => Some(Note::Stepper {
            board: text(0)?,
            oid: whole(1)? as usize,
            step_pin: text(2)?,
            microsteps: whole(3)?.try_into().ok()?,
            amps: number(4).map(|a| a as f32),
        }),
        "changer" => Some(Note::Changer),
        "ready" => Some(Note::Ready),
        "until" => Some(Note::Until(number(0)?)),
        "end" => Some(Note::End(number(0)?)),
        "skip" => {
            Some(Note::Skip { from: number(0)?, to: number(1)?, what: text(2)?, text: text(3)? })
        }
        "at" => at(What::Place([number(1)?, number(2)?, number(3)?])),
        "drop" => at(What::Drop),
        "keep" => at(What::Keep),
        "untested" => at(What::Untested(v.get(1)?.as_bool()?)),
        "file" => at(What::File(whole(1)?)),
        "layer" => at(What::Layer(whole(1)?)),
        "heat" => at(What::Heat { heater: text(1)?, c: number(2)? }),
        "fan" => at(What::PartFan(number(1)? as f32)),
        "tool" => at(What::Tool(whole(1)?.try_into().ok()?)),
        "refused" => at(What::Refused { at: whole(1)?, text: text(2)? }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_are_read() {
        let board = Note::Board { name: "toolhead".into(), serial: None, uuid: Some("ab12".into()) };
        assert_eq!(parse(r#"["board", "toolhead", null, "ab12"]"#), Ok(board));
        assert_eq!(parse(r#"["until", 2]"#), Ok(Note::Until(2.0)));
        let place = Note::At(1.5, What::Place([1.0, 2.0, -0.5]));
        assert_eq!(parse(r#"["at", 1.5, 1, 2.0, -0.5]"#), Ok(place));
        let heat = Note::At(3.0, What::Heat { heater: "extruder".into(), c: 245.0 });
        assert_eq!(parse(r#"["heat", 3.0, "extruder", 245]"#), Ok(heat));
    }

    #[test]
    fn anything_else_is_refused() {
        for bad in ["", "[]", "{}", r#"["at", 1, 2]"#, r#"["tool", 1, 300]"#, r#"["what"]"#] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
}
