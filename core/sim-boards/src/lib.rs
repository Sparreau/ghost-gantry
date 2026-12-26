//! Runs every board's firmware, the devices and the machine on one simulated clock.
//! See README.md for how to use it and what it promises.

pub mod abi;
mod baton;
pub mod bus;
mod can_bus;
pub mod chip;
pub mod host_clock;
pub mod library;
pub mod link;
pub mod pace;
pub mod port;
mod sim;

pub use bus::Bus;
pub use can_bus::CanBus;
pub use host_clock::HostClock;
pub use library::Library;
pub use pace::Speed;
pub use port::{BoardPort, Exit, Firmware};
pub use sim::{BoardSpec, Closed, Sim, Stats, Work};
