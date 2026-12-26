//! The interface to a firmware library: `firmware/board/dw_abi.h` in Rust. Change both together.

use std::ffi::{c_char, c_void};

pub const ABI_VERSION: u32 = 1;

pub const IRQ_RX: u32 = 1 << 0;
pub const IRQ_TX_READY: u32 = 1 << 1;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CanFrame {
    pub id: u32,
    pub len: u32,
    pub data: [u8; 8],
}

#[repr(C)]
#[derive(Debug, Default)]
pub struct Shared {
    pub limit: u64,
    pub pending: u32,
}

#[repr(C)]
pub struct Host {
    pub abi: u32,
    pub ctx: *mut c_void,
    pub shared: *mut Shared,
    pub uid: [u8; 12],
    pub run_to: extern "C" fn(*mut c_void, u64) -> i32,
    pub sleep: extern "C" fn(*mut c_void, u64, *mut u64) -> i32,
    pub pin_drive: extern "C" fn(*mut c_void, u64, u32, u32),
    pub pin_read: extern "C" fn(*mut c_void, u64, u32) -> u32,
    pub adc_read: extern "C" fn(*mut c_void, u64, u32, u32) -> u32,
    pub pwm: extern "C" fn(*mut c_void, u64, u32, f32),
    pub usb_tx: extern "C" fn(*mut c_void, *const u8, u32) -> i32,
    pub usb_rx: extern "C" fn(*mut c_void, *mut u8, u32) -> i32,
    pub can_tx: extern "C" fn(*mut c_void, *const CanFrame) -> i32,
    pub can_rx: extern "C" fn(*mut c_void, *mut CanFrame) -> i32,
    pub chip_read: extern "C" fn(*mut c_void, u32, u32) -> u32,
    pub log: extern "C" fn(*mut c_void, *const c_char),
}

#[repr(C)]
pub struct FirmwareInfo {
    pub abi: u32,
    pub clock_hz: u32,
    pub mcu: *const c_char,
    pub link: *const c_char,
}

pub type RunFn = unsafe extern "C" fn(*const Host) -> i32;

pub const EXIT_CLOSED: i32 = 1;
pub const EXIT_RESET: i32 = 2;
pub const EXIT_BOOTLOADER: i32 = 3;
