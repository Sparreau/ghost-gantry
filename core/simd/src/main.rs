//! The simulator program: every board, device and the machine of one printer, on one clock.

mod build_file;
mod cable;
mod line_types;
mod machine;
mod moonraker;
mod quicklook;
mod server;
mod state;
mod stub_machine;

use build_file::BuildFile;
use moonraker::Moonraker;
use sim_boards::{HostClock, Sim, Speed, Stats};
use sim_machine::config::Drives;
use sim_types::{Ns, World};
use state::{About, Publisher, FRAME_NS};
use std::net::{SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::AtomicBool;
use std::sync::mpsc::channel;
use std::sync::Arc;

const USAGE: &str = "\
Usage: simd [options] <build.toml>
       simd quicklook [options] <build.toml> <result.dwql>: see src/quicklook/mod.rs
  --firmware DIR    where firmware/build.sh's libraries are (default /firmware)
  --clock FILE      where to publish simulated time for Klipper (default /run/dw/clock); CAN buses
                    go in the same folder, such as /run/dw/can0
  --speed N         run at N times real time; Klipper must have firmware/hostclock loaded
  --listen ADDRESS  where browsers connect (default 0.0.0.0:28200: this runs in a container,
                    whose port may only be published at 127.0.0.1)
  --moonraker ADDR  the simulated host's Moonraker, for targets, print progress and the stop
                    button (default 127.0.0.1:7125; only this computer is allowed), or none
  --catalog DIR     the parts catalog, for swapping parts (default /catalog)
  --parts DIR       where this printer's parts.toml and what-if/ are (default /parts)
  --stub-machine    use the bare stand-in machine; for testing the boards only
  --seconds N       stop after N simulated seconds
  --report N        print timing every N simulated seconds (default 60)";

struct Args {
    build: PathBuf,
    firmware: PathBuf,
    clock: PathBuf,
    speed: f64,
    listen: SocketAddr,
    moonraker: Option<SocketAddr>,
    catalog: PathBuf,
    parts: PathBuf,
    stub_machine: bool,
    seconds: Option<u64>,
    report: u64,
}

fn parse_args() -> Result<Args, String> {
    let mut args = std::env::args().skip(1);
    let mut build = None;
    let mut out = Args {
        build: PathBuf::new(),
        firmware: "/firmware".into(),
        clock: "/run/dw/clock".into(),
        speed: 1.0,
        listen: ([0, 0, 0, 0], 28200).into(),
        moonraker: Some(([127, 0, 0, 1], 7125).into()),
        catalog: "/catalog".into(),
        parts: "/parts".into(),
        stub_machine: false,
        seconds: None,
        report: 60,
    };
    while let Some(arg) = args.next() {
        let mut value = || args.next().ok_or(format!("{arg} needs a value"));
        let number = |s: String| s.parse().map_err(|_| format!("{arg}: not a number: {s}"));
        match arg.as_str() {
            "--firmware" => out.firmware = value()?.into(),
            "--clock" => out.clock = value()?.into(),
            "--speed" => {
                let speed = value()?.parse().ok().filter(|s| (0.01..=100.0).contains(s));
                out.speed = speed.ok_or("--speed must be from 0.01 to 100")?
            }
            "--listen" => {
                let a = value()?;
                out.listen = a.parse().map_err(|_| format!("{a}: not like 127.0.0.1:28200"))?
            }
            "--moonraker" => {
                let a = value()?;
                out.moonraker =
                    if a == "none" { None } else { Some(moonraker::parse_address(&a)?) }
            }
            "--catalog" => out.catalog = value()?.into(),
            "--parts" => out.parts = value()?.into(),
            "--stub-machine" => out.stub_machine = true,
            "--seconds" => out.seconds = Some(number(value()?)?),
            "--report" => out.report = number(value()?)?.max(1),
            _ if arg.starts_with('-') || build.is_some() => return Err(format!("unknown: {arg}")),
            _ => build = Some(arg.into()),
        }
    }
    out.build = build.ok_or("which build file?")?;
    Ok(out)
}

fn start(args: &Args) -> Result<(BuildFile, Sim, Option<Publisher>), String> {
    let at = |p: &Path, e: &dyn std::fmt::Display| format!("{}: {e}", p.display());
    let text = std::fs::read_to_string(&args.build).map_err(|e| at(&args.build, &e))?;
    let build = BuildFile::parse(&text).map_err(|e| at(&args.build, &e))?;
    let machine = if args.stub_machine {
        None
    } else {
        let machine = sim_machine::Machine::from_build_file(&text);
        Some(machine::Shared::new(machine.map_err(|e| at(&args.build, &e))?))
    };
    let world: Box<dyn World + Send> = match &machine {
        Some(machine) => Box::new(machine.clone()),
        None => Box::new(stub_machine::StubMachine::new()),
    };
    let clock = HostClock::create(&args.clock).map_err(|e| at(&args.clock, &e))?;
    let can_dir = args.clock.parent().unwrap_or(Path::new("."));
    let cable = machine.as_ref().and_then(|m| cable(&build, m));
    let boards = build.boards(&args.firmware, can_dir, cable)?;
    let mut sim = Sim::new(boards, build.devices()?, world, Speed::Real(args.speed));
    sim.share_clock(clock);
    let publisher = machine.map(|m| publish(args, &build, &mut sim, m)).transpose()?;
    Ok((build, sim, publisher))
}

/// The toolhead board's CAN cable, if it has one: the machine's fault `can_dropout` breaks it.
fn cable<'a>(build: &'a BuildFile, machine: &machine::Shared) -> Option<(&'a str, Arc<AtomicBool>)> {
    let mut machine = machine.lock();
    let mut motors = machine.config().motors.iter();
    let extruder = motors.find(|m| m.drives == Drives::Extruder)?;
    let board = build.toolhead_on_can(&extruder.name)?;
    let broken = Arc::new(AtomicBool::new(false));
    machine.set_can_cable(broken.clone());
    Some((board, broken))
}

/// Starts the browser's server.
fn publish(
    args: &Args,
    build: &BuildFile,
    sim: &mut Sim,
    machine: machine::Shared,
) -> Result<Publisher, String> {
    let folder = args.build.parent().and_then(Path::file_name).unwrap_or_default();
    let parts = sim_machine::Parts::load(&args.catalog, &args.parts, machine.lock().config());
    let parts = parts.inspect_err(|e| eprintln!("simd: parts can't be swapped: {e}")).ok();
    let about = About {
        printer: build.printer.name.clone(),
        build: folder.to_string_lossy().into_owned(),
        structure: build.printer.structure.clone(),
        leds: build.devices_of("neopixel"),
        displays: build.devices_of("uc1701"),
        beepers: build.devices_of("beeper"),
        drivers: build.devices_of("tmc2209"),
        parts,
    };
    let heaters = machine.lock().names().heaters;
    let (moonraker, lines) = args.moonraker.map(|a| Moonraker::follow(a, heaters)).unzip();
    let (send, commands) = channel();
    let publisher = sim.with_bus(|t, bus| {
        let mut p = Publisher::new(machine, bus, about, moonraker, commands)?;
        if let Some(lines) = lines {
            p.follow_file(lines);
        }
        p.rate = args.speed;
        p.publish(t, bus); // so the first page to connect finds a frame
        Ok::<_, std::io::Error>(p)
    });
    let publisher = publisher.map_err(|e| e.to_string())?;
    let listener =
        TcpListener::bind(args.listen).map_err(|e| format!("{}: {e}", args.listen))?;
    server::serve(listener, publisher.hub.clone(), send);
    Ok(publisher)
}

const SECOND: Ns = 1_000_000_000;

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("quicklook") {
        return match quicklook::main(std::env::args().skip(2)) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("quicklook: {e}");
                ExitCode::FAILURE
            }
        };
    }
    let args = match parse_args() {
        Ok(args) => args,
        Err(e) => {
            eprintln!("simd: {e}\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    let (build, mut sim, mut publisher) = match start(&args) {
        Ok(started) => started,
        Err(e) => {
            eprintln!("simd: {e}");
            return ExitCode::FAILURE;
        }
    };
    eprintln!("simd: {} is running", build.printer.name);
    let end = args.seconds.map_or(Ns::MAX, |s| s * SECOND);
    let mut before = sim.stats();
    let mut rate = args.speed;
    let mut shutdown: Option<std::thread::JoinHandle<Result<(), String>>> = None;
    let mut expected_wall = 0.0;
    let mut last_time = before.now;
    let mut report_at = args.report * SECOND;
    while before.now < end {
        sim.run(report_at.min(end), FRAME_NS, |t, bus| {
            if shutdown.as_ref().is_some_and(|job| job.is_finished()) {
                return false;
            }
            if let Some(p) = &mut publisher {
                p.publish(t, bus);
                return p.rate == rate && !p.paused && !p.fail;
            }
            true
        });
        if shutdown.as_ref().is_some_and(|job| job.is_finished()) {
            let result = shutdown.take().unwrap().join();
            if !matches!(result, Ok(Ok(()))) {
                eprintln!("simd: failed to stop Klipper, ending simulation: {result:?}");
                return ExitCode::FAILURE;
            }
        }
        let s = sim.stats();
        expected_wall += (s.now - last_time) as f64 * 1e-9 / rate;
        last_time = s.now;
        if s.now >= report_at || s.now >= end {
            report(&before, &s, expected_wall);
            report_at = s.now.saturating_add(args.report * SECOND);
            before = s;
        }
        if let Some(p) = &mut publisher {
            let paused = p.paused;
            let start = std::time::Instant::now();
            while p.paused {
                std::thread::sleep(std::time::Duration::from_millis(10));
                sim.with_bus(|t, bus| p.commands_at(t, bus));
            }
            if paused {
                expected_wall += start.elapsed().as_secs_f64();
            }
            if p.fail {
                p.fail = false;
                eprintln!("simd: simulation failed on collision");
                let Some(host) = p.hub.moonraker.clone() else { return ExitCode::FAILURE };
                // Klipper must see time advance while it handles the shutdown.
                if shutdown.is_none() {
                    shutdown = Some(std::thread::spawn(move || host.emergency_stop()));
                }
            }
            if paused || rate != p.rate {
                rate = p.rate;
                sim.set_rate(rate);
            }
        }
    }
    ExitCode::SUCCESS
}

fn report(before: &Stats, s: &Stats, expected_wall: f64) {
    let ms = |now: Ns, before: Ns| (now - before) as f64 * 1e-6;
    let real = (s.real - before.real).as_secs_f64() * 1e3;
    let (w, b) = (&s.work, &before.work);
    let (active, klipper) = (ms(w.active, b.active), ms(w.klipper, b.klipper));
    eprintln!(
        "simd: {:.0} s simulated, {:.3} s behind real time | busy {:.1}%, headroom {:.1}x, \
         waiting for Klipper {:.1}% | {} pauses: {:.1} ms working, {:.1} ms woken late, \
         {:.1} ms for Klipper, longest ever {:.1} ms",
        s.now as f64 * 1e-9,
        s.real.as_secs_f64() - expected_wall,
        100.0 * active / real,
        // They take turns, so both count
        ms(s.now, before.now) / (active + klipper),
        100.0 * klipper / real,
        s.pace.pauses - before.pace.pauses,
        ms(w.paused_active, b.paused_active),
        ms(w.paused_late, b.paused_late),
        ms(w.paused_klipper, b.paused_klipper),
        s.pace.longest as f64 * 1e-6,
    );
}
