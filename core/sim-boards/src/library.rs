//! Real Klipper firmware: a library made by `firmware/build.sh`.

use crate::abi::{self, CanFrame, FirmwareInfo, Host, RunFn};
use crate::port::{BoardPort, Exit, Firmware};
use sim_types::{Drive, Pull};
use std::ffi::{c_char, c_void, CStr, CString};
use std::fs::File;
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd};
use std::path::Path;

/// The library's bytes. Each start loads a new private copy, so the firmware's memory is as
/// clean as after power-on, and two boards can use the same build.
pub struct Library {
    bytes: Vec<u8>,
    mcu: String,
    link: String,
    clock_hz: u64,
}

impl Library {
    pub fn open(path: &Path) -> Result<Library, String> {
        let bytes = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let copy = Copy::load(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
        // SAFETY: `load` checked the version, so this has the layout in dw_abi.h
        let (mcu, link, clock_hz) = unsafe {
            let info = &*copy.info;
            let text = |p| CStr::from_ptr(p).to_string_lossy().into_owned();
            (text(info.mcu), text(info.link), info.clock_hz as u64)
        };
        drop(copy);
        Ok(Library { bytes, mcu, link, clock_hz })
    }

    /// `usb` or `can`.
    pub fn link(&self) -> &str {
        &self.link
    }
}

impl Firmware for Library {
    fn mcu(&self) -> &str {
        &self.mcu
    }

    fn clock_hz(&self) -> u64 {
        self.clock_hz
    }

    fn run(&mut self, port: &BoardPort) -> Exit {
        let copy = match Copy::load(&self.bytes) {
            Ok(copy) => copy,
            Err(e) => return Exit::Failed(e),
        };
        let host = Host {
            abi: abi::ABI_VERSION,
            ctx: (&raw const *port).cast_mut().cast(),
            shared: port.shared(),
            uid: port.uid(),
            run_to,
            sleep,
            pin_drive,
            pin_read,
            adc_read,
            pwm,
            usb_tx,
            usb_rx,
            can_tx,
            can_rx,
            chip_read,
            log,
        };
        // SAFETY: `host` and `port` outlive the call. The firmware leaves by jumping back to its
        // own entry point, never across a Rust frame.
        match unsafe { (copy.run)(&host) } {
            abi::EXIT_CLOSED => Exit::Closed,
            abi::EXIT_RESET => Exit::Reset,
            abi::EXIT_BOOTLOADER => Exit::Bootloader,
            code => Exit::Failed(format!("its main function returned {code}")),
        }
    }
}

struct Copy {
    /// The loader tells libraries apart by path, and this one's path is its open file. Closing
    /// it early would give the next copy the same path, and so this copy's memory.
    _file: File,
    handle: *mut c_void,
    info: *const FirmwareInfo,
    run: RunFn,
}

impl Copy {
    fn load(bytes: &[u8]) -> Result<Copy, String> {
        // SAFETY: a file in memory has its own identity, so the loader can't mix up two copies.
        // The symbols are checked, then the version, before anything else is used.
        unsafe {
            let fd = libc::memfd_create(c"gg-firmware".as_ptr(), libc::MFD_CLOEXEC);
            if fd < 0 {
                return Err(format!("memfd: {}", std::io::Error::last_os_error()));
            }
            let mut file = File::from_raw_fd(fd);
            file.write_all(bytes).map_err(|e| e.to_string())?;
            let path = CString::new(format!("/proc/self/fd/{}", file.as_raw_fd())).unwrap();
            let handle = libc::dlopen(path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            if handle.is_null() {
                return Err(CStr::from_ptr(libc::dlerror()).to_string_lossy().into_owned());
            }
            let info = libc::dlsym(handle, c"dw_firmware_info".as_ptr()) as *const FirmwareInfo;
            let run = libc::dlsym(handle, c"dw_firmware_run".as_ptr());
            if info.is_null() || run.is_null() || (*info).abi != abi::ABI_VERSION {
                libc::dlclose(handle);
                return Err("not a firmware library for this version of simd".into());
            }
            Ok(Copy { _file: file, handle, info, run: std::mem::transmute::<*mut c_void, RunFn>(run) })
        }
    }
}

impl Drop for Copy {
    fn drop(&mut self) {
        // SAFETY: nothing in the library is running or kept once its owner is done
        unsafe { libc::dlclose(self.handle) };
    }
}

/// The port behind a callback's `ctx`.
///
/// # Safety
/// `ctx` must be the one from `Library::run`, during that call.
unsafe fn port<'a>(ctx: *mut c_void) -> &'a BoardPort {
    unsafe { &*ctx.cast() }
}

extern "C" fn run_to(ctx: *mut c_void, clock: u64) -> i32 {
    // SAFETY: here and below, the firmware passes back what `run` gave it
    unsafe { port(ctx) }.run_to(clock).is_err() as i32
}

extern "C" fn sleep(ctx: *mut c_void, wake: u64, now: *mut u64) -> i32 {
    match unsafe { port(ctx) }.sleep(wake) {
        Ok(clock) => {
            unsafe { *now = clock };
            0
        }
        Err(_) => 1,
    }
}

extern "C" fn pin_drive(ctx: *mut c_void, clock: u64, pin: u32, drive: u32) {
    let drive = match drive {
        0 => Drive::Low,
        1 => Drive::High,
        2 => Drive::Input(Pull::None),
        3 => Drive::Input(Pull::Up),
        _ => Drive::Input(Pull::Down),
    };
    unsafe { port(ctx) }.drive(clock, pin, drive);
}

extern "C" fn pin_read(ctx: *mut c_void, clock: u64, pin: u32) -> u32 {
    unsafe { port(ctx) }.read(clock, pin) as u32
}

extern "C" fn adc_read(ctx: *mut c_void, clock: u64, pin: u32, max: u32) -> u32 {
    (unsafe { port(ctx) }.read_adc(clock, pin) * max as f32).round() as u32
}

extern "C" fn pwm(ctx: *mut c_void, clock: u64, pin: u32, duty: f32) {
    unsafe { port(ctx) }.pwm(clock, pin, duty);
}

extern "C" fn usb_tx(ctx: *mut c_void, data: *const u8, len: u32) -> i32 {
    let data = unsafe { std::slice::from_raw_parts(data, len as usize) };
    if unsafe { port(ctx) }.send(data) {
        len as i32
    } else {
        -1
    }
}

extern "C" fn usb_rx(ctx: *mut c_void, data: *mut u8, max: u32) -> i32 {
    let data = unsafe { std::slice::from_raw_parts_mut(data, max as usize) };
    match unsafe { port(ctx) }.receive(data) {
        0 => -1,
        n => n as i32,
    }
}

extern "C" fn can_tx(ctx: *mut c_void, frame: *const CanFrame) -> i32 {
    let frame = unsafe { &*frame };
    if unsafe { port(ctx) }.send_can(frame) {
        frame.len as i32
    } else {
        -1
    }
}

extern "C" fn can_rx(ctx: *mut c_void, frame: *mut CanFrame) -> i32 {
    match unsafe { port(ctx) }.receive_can() {
        Some(f) => {
            unsafe { *frame = f };
            1
        }
        None => 0,
    }
}

extern "C" fn chip_read(ctx: *mut c_void, addr: u32, size: u32) -> u32 {
    unsafe { port(ctx) }.read_chip(addr, size)
}

extern "C" fn log(ctx: *mut c_void, text: *const c_char) {
    unsafe { port(ctx) }.log(&unsafe { CStr::from_ptr(text) }.to_string_lossy());
}
