//! WebSocket `/state` on port 28200: docs/architecture.md, "State for the browser". Each page
//! gets its own thread, so a slow one can't hold up the simulation or another page.

use crate::state::{Answer, Command, Hub, Moment};
use serde_json::{json, Map, Value};
use sim_types::Ns;
use std::io::ErrorKind;
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{channel, Sender};
use std::sync::Arc;
use std::time::Duration;
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::StatusCode;
use tungstenite::{Error, Message, WebSocket};

/// How long to listen to the page before looking for something new to send it.
const LISTEN: Duration = Duration::from_millis(4);
/// A page that hasn't taken anything in for this long is gone.
const GONE: Duration = Duration::from_secs(20);
const ANSWER: Duration = Duration::from_secs(10);
const BEAD_MAGIC: u32 = 0x4441_4542; // "BEAD"
/// With the header, just under 1 MB.
const BEADS_PER_MESSAGE: usize = 32_000;
/// Left out of a frame when they're as they were in the one before. `mixes` and `changer` come from
/// machines with a filament changer.
const ONLY_CHANGES: [&str; 15] = [
    "temps", "targets", "fans", "leds", "displays", "tools", "print", "plate", "mixes", "changer",
    "simulation", "pace", "faults", "drivers", "tones",
];

pub fn serve(listener: TcpListener, hub: Arc<Hub>, commands: Sender<Command>) {
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (hub, commands) = (hub.clone(), commands.clone());
            std::thread::spawn(move || {
                if let Err(e) = Page::meet(stream, hub, commands).and_then(Page::run) {
                    if !is_goodbye(&e) {
                        eprintln!("simd: lost a page: {e}");
                    }
                }
            });
        }
    });
}

/// Closed tabs and refused connections, which are nothing to report.
fn is_goodbye(e: &Error) -> bool {
    use tungstenite::error::ProtocolError::{ResetWithoutClosingHandshake, SendAfterClosing};
    match e {
        Error::Io(e) => {
            matches!(e.kind(), ErrorKind::ConnectionReset | ErrorKind::BrokenPipe | ErrorKind::ConnectionAborted)
        }
        Error::Protocol(ResetWithoutClosingHandshake | SendAfterClosing) => true,
        Error::ConnectionClosed | Error::AlreadyClosed | Error::Http(_) => true,
        _ => false,
    }
}

/// A page on another site must not be able to drive the simulator through someone's browser.
/// Programs that aren't browsers send no origin.
fn allowed(origin: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    let Some(host) = origin.strip_prefix("http://").or(origin.strip_prefix("https://")) else {
        return false;
    };
    ["127.0.0.1", "localhost", "[::1]"].iter().any(|own| {
        host.strip_prefix(own).is_some_and(|rest| {
            rest.is_empty()
                || rest.strip_prefix(':').is_some_and(|p| p.parse::<u16>().is_ok())
        })
    })
}

#[allow(clippy::result_large_err)] // tungstenite's own type
fn check(request: &Request, response: Response) -> Result<Response, ErrorResponse> {
    let refuse = |status: StatusCode| {
        let mut r = ErrorResponse::new(None);
        *r.status_mut() = status;
        Err(r)
    };
    let origin = request.headers().get("origin").map(|o| o.to_str().unwrap_or("?"));
    if request.uri().path() != "/state" {
        return refuse(StatusCode::NOT_FOUND);
    }
    if !allowed(origin) {
        return refuse(StatusCode::FORBIDDEN);
    }
    Ok(response)
}

struct Page {
    socket: WebSocket<TcpStream>,
    hub: Arc<Hub>,
    commands: Sender<Command>,
    hz: f64,
    track: bool,
    /// The last frame's time, and the earliest time for the next.
    sent: Option<Ns>,
    next: Ns,
    last: Map<String, Value>,
    /// Plate, and the next bead to send. `None` until the page asks.
    beads: Option<(u32, usize)>,
}

impl Page {
    fn meet(stream: TcpStream, hub: Arc<Hub>, commands: Sender<Command>) -> Result<Page, Error> {
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(GONE))?;
        stream.set_write_timeout(Some(GONE))?;
        let mut socket = tungstenite::accept_hdr(stream, check).map_err(|e| match e {
            tungstenite::HandshakeError::Failure(e) => e,
            _ => Error::ConnectionClosed,
        })?;
        socket.get_ref().set_read_timeout(Some(LISTEN))?;
        socket.send(Message::text(hub.hello().to_string()))?;
        let last = Map::new();
        Ok(Page { socket, hub, commands, hz: 60.0, track: true, sent: None, next: 0, last, beads: None })
    }

    fn run(mut self) -> Result<(), Error> {
        loop {
            match self.socket.read() {
                Ok(Message::Text(text)) => self.hear(&text)?,
                Ok(_) => {}
                Err(Error::Io(e))
                    if matches!(
                        e.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) => {}
                Err(e) => return Err(e),
            }
            self.send_news()?;
        }
    }

    /// A signal, such as the one that lets a stopped program go on, only interrupts it.
    fn send(&mut self, message: Message) -> Result<(), Error> {
        let mut result = self.socket.send(message);
        while matches!(&result, Err(Error::Io(e)) if e.kind() == ErrorKind::Interrupted) {
            result = self.socket.flush();
        }
        result
    }

    fn hear(&mut self, text: &str) -> Result<(), Error> {
        let Ok(m) = serde_json::from_str::<Value>(text) else {
            eprintln!("simd: a page sent something that isn't JSON");
            return Ok(());
        };
        if let Some(from) = m["beads_from"].as_u64() {
            let plate = self.hub.after(None).last().map_or(0, |m| m.snapshot.pose.plate);
            let same = m["plate"].as_u64().is_none_or(|p| p == plate as u64);
            self.beads = Some((plate, if same { from as usize } else { 0 }));
        } else if let Some(t) = m["frames_from"].as_f64() {
            let frames = self.history((t.max(0.0) * 1e9).round() as Ns);
            let message = json!({"type": "history", "frames": frames});
            self.send(Message::text(message.to_string()))?;
        } else if m["rate"].is_object() {
            self.hz = m["rate"]["hz"].as_f64().unwrap_or(60.0).clamp(1.0, 60.0);
            self.track = m["rate"]["track"].as_bool().unwrap_or(true);
        } else if m["do"].is_string() {
            let id = m["id"].clone();
            let answer = self.carry_out(m);
            let mut reply = json!({"type": "reply", "id": id, "ok": answer.is_ok()});
            match answer {
                Ok(more) => reply.as_object_mut().expect("just made").extend(more),
                Err(e) => reply["error"] = e.into(),
            }
            self.send(Message::text(reply.to_string()))?;
        }
        Ok(())
    }

    fn carry_out(&self, message: Value) -> Answer {
        if message["do"] == "stop"
            && !self.hub.after(None).last().is_some_and(|m| m.simulation["paused"] == true) {
            let klipper = self.hub.moonraker.as_ref();
            klipper.ok_or("The simulator isn't connected to Klipper.")?.emergency_stop()?;
            return Ok(Map::new());
        }
        let (reply, answer) = channel();
        self.commands
            .send(Command { message, reply })
            .map_err(|_| "The simulator is closing.")?;
        answer
            .recv_timeout(ANSWER)
            .map_err(|_| "The simulator is paused. It will do this when it goes on.")?
    }

    /// The first frame is whole; the others leave out what hasn't changed.
    fn history(&self, t: Ns) -> Vec<Value> {
        let mut last = Map::new();
        let moments = self.hub.history_after(t);
        moments.iter().map(|m| only_changes(m.frame(&self.hub.names), &mut last)).collect()
    }

    fn send_news(&mut self) -> Result<(), Error> {
        let news = self.hub.after(self.sent);
        let Some(newest) = news.last() else { return Ok(()) };
        if newest.t() < self.next && newest.simulation["paused"] != true {
            return Ok(());
        }
        // Beads first, so a page always has every bead that a frame counts
        self.send_beads(newest)?;
        let mut frame = newest.frame(&self.hub.names);
        if self.track {
            if let Some(track) = track(&news, self.sent.is_some(), &self.hub.names) {
                frame.insert("track".into(), track);
            }
        }
        let frame = only_changes(frame, &mut self.last);
        self.send(Message::text(frame.to_string()))?;
        self.sent = Some(newest.t());
        // At the full rate every frame goes out. Slower rates keep their beat, but never queue up.
        if self.hz < 60.0 {
            let gap = (1e9 / self.hz) as Ns;
            self.next = (self.next + gap).max(newest.t().saturating_sub(gap));
        } else {
            self.next = 0;
        }
        Ok(())
    }

    fn send_beads(&mut self, moment: &Moment) -> Result<(), Error> {
        let (Some((mut plate, mut next)), Some(beads)) = (self.beads, &moment.beads) else {
            return Ok(());
        };
        if plate != beads.plate {
            (plate, next) = (beads.plate, 0);
        }
        while next < beads.len() {
            let count = (beads.len() - next).min(BEADS_PER_MESSAGE);
            let mut bytes = Vec::with_capacity(16 + count * 32);
            for word in [BEAD_MAGIC, plate, next as u32, count as u32] {
                bytes.extend_from_slice(&word.to_le_bytes());
            }
            next = beads.write_bytes(next, count, &mut bytes);
            self.send(Message::binary(bytes))?;
        }
        self.beads = Some((plate, next));
        Ok(())
    }
}

/// The positions since the last frame, from every moment in between. A page that has had no frame
/// yet gets only the newest moment's.
fn track(news: &[Arc<Moment>], connected: bool, names: &sim_machine::Names) -> Option<Value> {
    let from = if connected { 0 } else { news.len() - 1 };
    let mut all = news.last()?.snapshot.clone();
    all.track = news[from..].iter().flat_map(|m| m.snapshot.track.iter().cloned()).collect();
    all.frame(names, true).remove("track")
}

fn only_changes(mut frame: Map<String, Value>, last: &mut Map<String, Value>) -> Value {
    for key in ONLY_CHANGES {
        match frame.get(key) {
            Some(new) if last.get(key) == Some(new) => {
                frame.remove(key);
            }
            Some(new) => {
                last.insert(key.into(), new.clone());
            }
            None => {}
        }
    }
    Value::Object(frame)
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_this_computers_pages_are_allowed() {
        for good in ["http://127.0.0.1:5173", "https://localhost", "http://[::1]:28201"] {
            assert!(allowed(Some(good)), "{good}");
        }
        for bad in ["http://evil.example", "http://127.0.0.1.evil.example", "http://localhost:x",
            "http://localhostess", "null", "file://"]
        {
            assert!(!allowed(Some(bad)), "{bad}");
        }
        assert!(allowed(None));
    }

    #[test]
    fn unchanged_parts_are_left_out() {
        let frame = |c: f64| json!({"t": 1, "temps": {"bed": c}}).as_object().unwrap().clone();
        let mut last = Map::new();
        assert_eq!(only_changes(frame(20.0), &mut last), json!({"t": 1, "temps": {"bed": 20.0}}));
        assert_eq!(only_changes(frame(20.0), &mut last), json!({"t": 1}));
        assert_eq!(only_changes(frame(21.0), &mut last), json!({"t": 1, "temps": {"bed": 21.0}}));
    }
}
