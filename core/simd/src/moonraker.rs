//! What only Klipper knows: target temperatures, and what's printing. Asked of the Moonraker
//! beside this program, never of another computer.

use crate::line_types::{Follower, Job, News};
use serde_json::{json, Map, Value};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const EVERY: Duration = Duration::from_millis(250);
const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Klipper {
    pub targets: Map<String, Value>,
    pub print: Option<Value>,
    /// `printer.cfg` as Klipper read it: sections of options, all text. None until it's ready.
    pub settings: Option<Arc<Value>>,
    /// Start of the status request. A stalled poll mustn't grant permission to change parts.
    checked: Option<Instant>,
}

impl Klipper {
    pub fn confirmed_idle(&self) -> bool {
        self.settings.is_some()
            && self.checked.is_some_and(|t| t.elapsed() <= EVERY * 4) // GUESS: allow three missed polls
            && matches!(
                self.print.as_ref().and_then(|p| p["state"].as_str()),
                Some("standby" | "complete" | "cancelled" | "error")
            )
    }

    /// Also while a print is paused.
    pub fn is_printing(&self) -> bool {
        let state = self.print.as_ref().and_then(|p| p["state"].as_str());
        matches!(state, Some("printing" | "paused"))
    }
}

#[derive(Clone)]
pub struct Moonraker {
    address: SocketAddr,
    latest: Arc<Mutex<Arc<Klipper>>>,
}

/// A real printer's Moonraker must never be reachable from here, so only this computer will do.
pub fn parse_address(text: &str) -> Result<SocketAddr, String> {
    let address: SocketAddr =
        text.parse().map_err(|_| format!("{text}: not an address like 127.0.0.1:7125"))?;
    if !address.ip().is_loopback() {
        return Err(format!("{text}: only this computer's own Moonraker (127.0.0.1) is allowed"));
    }
    Ok(address)
}

impl Moonraker {
    /// Also reads the file being printed, and passes on its lines.
    pub fn follow(address: SocketAddr, heaters: Vec<String>) -> (Moonraker, Receiver<News>) {
        let me = Moonraker { address, latest: Default::default() };
        let (address, latest) = (me.address, me.latest.clone());
        let ask: Vec<String> = heaters.iter().map(|h| format!("&{h}=target")).collect();
        let path = format!(
            "/printer/objects/query?webhooks&print_stats&display_status=message\
             &virtual_sdcard=progress,file_position,file_size{}",
            ask.concat()
        );
        let (news, lines) = channel();
        std::thread::spawn(move || {
            let mut settings = None;
            let mut follower = Follower::new();
            loop {
                // Nobody answers until Moonraker and Klipper have started
                let checked = Instant::now();
                let answer = request(address, "GET", &path).unwrap_or_default();
                let status = &answer["result"]["status"];
                // Klipper reads its config once each time it starts
                if status["webhooks"]["state"] != "ready" {
                    settings = None;
                } else if settings.is_none() {
                    settings = read_settings(address);
                }
                let mut klipper =
                    if status.is_object() { read(status, &heaters) } else { Klipper::default() };
                klipper.checked = Some(checked);
                klipper.settings = settings.clone();
                *latest.lock().unwrap() = Arc::new(klipper);
                // The other end only goes away when the program ends
                follow_file(address, &mut follower, &job(status), &mut |n| drop(news.send(n)));
                std::thread::sleep(EVERY);
            }
        });
        (me, lines)
    }

    pub fn latest(&self) -> Arc<Klipper> {
        self.latest.lock().unwrap().clone()
    }

    pub fn emergency_stop(&self) -> Result<(), String> {
        request(self.address, "POST", "/printer/emergency_stop")
            .map(drop)
            .map_err(|e| format!("Klipper couldn't be told to stop: {e}"))
    }
}

fn job(status: &Value) -> Job {
    let (stats, sd) = (&status["print_stats"], &status["virtual_sdcard"]);
    let file = stats["filename"].as_str().unwrap_or_default().trim_start_matches('/');
    Job {
        file: file.into(),
        size: sd["file_size"].as_u64().unwrap_or(0),
        position: sd["file_position"].as_u64().unwrap_or(0),
        active: !file.is_empty() && (stats["state"] == "printing" || stats["state"] == "paused"),
    }
}

fn follow_file(address: SocketAddr, f: &mut Follower, job: &Job, tell: &mut impl FnMut(News)) {
    f.update(job, tell);
    let name: String = job.file.bytes().map(url_byte).collect();
    while let Some((from, to)) = f.wanted(job) {
        let range = format!("Range: bytes={from}-{}\r\n", to - 1);
        match fetch(address, "GET", &format!("/server/files/gcodes/{name}"), &range) {
            Ok(bytes) if bytes.len() as u64 == to - from => f.read(&bytes, tell),
            // Asked again at the next poll. Without the file, beads just have no line types
            _ => return,
        }
    }
}

fn url_byte(b: u8) -> String {
    match b {
        b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'/' => (b as char).into(),
        _ => format!("%{b:02X}"),
    }
}

fn read_settings(address: SocketAddr) -> Option<Arc<Value>> {
    let mut answer = request(address, "GET", "/printer/objects/query?configfile=config").ok()?;
    let config = answer["result"]["status"]["configfile"]["config"].take();
    config.is_object().then(|| Arc::new(config))
}

fn read(status: &Value, heaters: &[String]) -> Klipper {
    let target = |h: &String| status[h]["target"].as_f64().map(|t| (h.clone(), json!(t)));
    let stats = &status["print_stats"];
    // Until Klipper is ready it has no print, but it can say what's wrong
    let ready = status["webhooks"]["state"] == "ready";
    let print = if ready && stats.is_object() {
        let shown = [&stats["message"], &status["display_status"]["message"]];
        let message = shown.into_iter().filter_map(Value::as_str).find(|m| !m.is_empty());
        json!({
            "state": stats["state"],
            "file": stats["filename"].as_str().unwrap_or_default(),
            "progress": status["virtual_sdcard"]["progress"].as_f64().unwrap_or(0.0),
            "message": message.unwrap_or_default(),
        })
    } else {
        let hooks = &status["webhooks"];
        json!({
            "state": hooks["state"].as_str().unwrap_or("startup"),
            "message": hooks["state_message"].as_str().unwrap_or_default(),
        })
    };
    let targets = heaters.iter().filter_map(target).collect();
    Klipper { targets, print: Some(print), settings: None, checked: None }
}

fn request(address: SocketAddr, method: &str, path: &str) -> Result<Value, String> {
    serde_json::from_slice(&fetch(address, method, path, "")?).map_err(|e| e.to_string())
}

/// One HTTP request, with any more header lines it needs. Returns the body.
fn fetch(address: SocketAddr, method: &str, path: &str, more: &str) -> Result<Vec<u8>, String> {
    let text = |e: std::io::Error| e.to_string();
    let mut s = TcpStream::connect_timeout(&address, TIMEOUT).map_err(text)?;
    s.set_read_timeout(Some(TIMEOUT)).map_err(text)?;
    s.set_write_timeout(Some(TIMEOUT)).map_err(text)?;
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {address}\r\nContent-Length: 0\r\n\
         Connection: close\r\n{more}\r\n"
    );
    s.write_all(head.as_bytes()).map_err(text)?;
    let mut answer = Vec::new();
    s.read_to_end(&mut answer).map_err(text)?;
    let end = answer.windows(4).position(|w| w == b"\r\n\r\n").ok_or("the answer made no sense")?;
    let body = answer.split_off(end + 4);
    let head = String::from_utf8_lossy(&answer);
    let status = head.split(' ').nth(1).unwrap_or_default();
    // 206: a part of a file, as asked
    if status != "200" && status != "206" {
        return Err(format!("Moonraker answered {status}"));
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn only_this_computer_is_allowed() {
        assert!(parse_address("127.0.0.1:7125").is_ok());
        for other in ["192.0.2.7:7125", "0.0.0.0:7125", "printer.example:7125"] {
            assert!(parse_address(other).is_err(), "{other}");
        }
    }

    #[test]
    fn reads_targets_and_the_print() {
        let status = json!({
            "webhooks": {"state": "ready"}, "extruder": {"target": 245.0},
            "print_stats": {"state": "printing", "filename": "cube.gcode", "message": ""},
            "virtual_sdcard": {"progress": 0.25}, "display_status": {"message": "Layer 3"},
        });
        let k = read(&status, &["extruder".into(), "heater_bed".into()]);
        assert_eq!(json!(k.targets), json!({"extruder": 245.0}));
        let print = json!({"state": "printing", "file": "cube.gcode", "progress": 0.25,
                           "message": "Layer 3"});
        assert_eq!(k.print, Some(print));
        assert!(k.is_printing());

        let down = json!({"webhooks": {"state": "shutdown", "state_message": "why"}});
        assert!(!read(&down, &[]).is_printing());
        let print = read(&down, &[]).print.unwrap();
        assert_eq!(print, json!({"state": "shutdown", "message": "why"}));
    }

    #[test]
    fn disruptive_changes_require_a_recent_idle_answer() {
        let mut k = Klipper {
            settings: Some(Arc::new(json!({}))),
            checked: Some(Instant::now()),
            ..Klipper::default()
        };
        assert!(!k.confirmed_idle());
        k.print = Some(json!({"state": "paused"}));
        assert!(!k.confirmed_idle());
        k.print = Some(json!({"state": "standby"}));
        assert!(k.confirmed_idle());
        k.checked = Some(Instant::now() - EVERY * 8);
        assert!(!k.confirmed_idle());
        assert!(!Klipper::default().confirmed_idle());
    }

    /// A stand-in for Moonraker that gives each of these answers once.
    fn answers(all: Vec<Value>) -> SocketAddr {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = server.local_addr().unwrap();
        std::thread::spawn(move || {
            for answer in all {
                let (mut s, _) = server.accept().unwrap();
                let _ = s.read(&mut [0; 1024]).unwrap();
                let body = json!({"result": {"status": answer}}).to_string();
                let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len());
                s.write_all((head + &body).as_bytes()).unwrap();
            }
        });
        address
    }

    #[test]
    fn reads_the_settings_when_klipper_is_ready_and_drops_them_when_it_isnt() {
        let state = |s: &str| json!({"webhooks": {"state": s}, "print_stats": {"state": "standby"}});
        let config = json!({"configfile": {"config": {"extruder": {"gear_ratio": "9:1"}}}});
        let all = vec![state("startup"), state("ready"), config, state("ready"), state("shutdown")];
        let (m, _lines) = Moonraker::follow(answers(all), vec![]);
        let mut seen = Vec::new();
        for _ in 0..200 {
            let k = m.latest();
            let got = k.settings.as_ref().map(|s| s["extruder"]["gear_ratio"].clone());
            if k.print.is_some() && seen.last() != Some(&got) {
                seen.push(got);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(seen, [None, Some(json!("9:1")), None]);
    }

    #[test]
    fn reads_the_file_that_is_printing_in_pieces() {
        let file: Vec<u8> = "G1 X1 E1\n".bytes().cycle().take(100_000).collect();
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = server.local_addr().unwrap();
        let served = file.clone();
        std::thread::spawn(move || {
            for s in server.incoming() {
                let mut s = s.unwrap();
                let mut got = [0; 1024];
                let n = s.read(&mut got).unwrap();
                let got = String::from_utf8_lossy(&got[..n]).into_owned();
                assert!(got.starts_with("GET /server/files/gcodes/a%20b/c%231.gcode HTTP/1.1\r\n"));
                let range = got.split_once("Range: bytes=").unwrap().1.lines().next().unwrap();
                let (from, last) = range.split_once('-').unwrap();
                let part = &served[from.parse().unwrap()..=last.parse().unwrap()];
                let head = format!("HTTP/1.1 206 Partial\r\nContent-Length: {}\r\n\r\n", part.len());
                s.write_all(&[head.as_bytes(), part].concat()).unwrap();
            }
        });
        let status = |state: &str, position: u64| {
            json!({
                "print_stats": {"state": state, "filename": "/a b/c#1.gcode"},
                "virtual_sdcard": {"file_position": position, "file_size": 100_000},
            })
        };
        let mut follower = Follower::new();
        let mut lines = |state: &str, position: u64| {
            let mut lines = 0;
            let mut tell = |n| match n {
                News::Lines(l) => lines += l.len(),
                _ => (),
            };
            follow_file(address, &mut follower, &job(&status(state, position)), &mut tell);
            lines
        };
        assert_eq!(lines("standby", 0), 0);
        // The file's moves all go to the same place, so only the first feeds plastic
        assert_eq!((lines("printing", 0), lines("printing", 90_000), lines("complete", 0)), (1, 0, 0));
    }

    #[test]
    fn asks_over_http() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = server.local_addr().unwrap();
        let served = std::thread::spawn(move || {
            let (mut s, _) = server.accept().unwrap();
            let mut got = [0; 1024];
            let n = s.read(&mut got).unwrap();
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}").unwrap();
            String::from_utf8_lossy(&got[..n]).into_owned()
        });
        assert_eq!(request(address, "GET", "/x?y").unwrap(), json!({"ok": true}));
        assert!(served.join().unwrap().starts_with("GET /x?y HTTP/1.1\r\n"));
    }
}
