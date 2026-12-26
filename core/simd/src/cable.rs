//! The CAN cable to the toolhead, which can lose contact. Then nothing gets through either way: the
//! board carries on by itself, and it's up to Klipper and the board's own firmware to notice, as on
//! a real printer.

use sim_boards::link::{Link, Packet, Wire};
use std::os::fd::RawFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub struct Cable {
    link: Box<dyn Link>,
    broken: Arc<AtomicBool>,
}

impl Cable {
    pub fn new(link: Box<dyn Link>, broken: Arc<AtomicBool>) -> Cable {
        Cable { link, broken }
    }

    fn is_broken(&self) -> bool {
        self.broken.load(Ordering::Relaxed)
    }
}

impl Link for Cable {
    fn fd(&self) -> Option<RawFd> {
        self.link.fd()
    }
    fn receive(&mut self) -> Option<Packet> {
        while let Some(packet) = self.link.receive() {
            if !self.is_broken() {
                return Some(packet);
            }
        }
        None
    }
    /// A real controller would go on repeating its latest few messages until someone hears them.
    /// Here they're lost, and Klipper's own protocol asks again.
    fn send(&mut self, packet: &mut Packet) -> usize {
        if self.is_broken() {
            return 0;
        }
        self.link.send(packet)
    }
    fn wire(&self) -> Wire {
        self.link.wire()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sim_boards::abi::CanFrame;
    use sim_boards::link::TestLink;

    #[test]
    fn nothing_gets_through_a_broken_cable_either_way() {
        let host = TestLink::new(Wire::can(1_000_000));
        let broken = Arc::new(AtomicBool::new(false));
        let mut cable = Cable::new(Box::new(host.clone()), broken.clone());
        let packet = |n: u8| Packet::Frame(CanFrame { id: 0x101, len: 1, data: [n; 8] });
        let mut exchange = |n: u8| {
            host.to_board.lock().unwrap().push_back(packet(n));
            cable.send(&mut packet(n));
            let sent = std::mem::take(&mut *host.from_board.lock().unwrap());
            (cable.receive(), sent)
        };
        assert_eq!(exchange(1), (Some(packet(1)), vec![packet(1)]));
        broken.store(true, Ordering::Relaxed);
        assert_eq!(exchange(2), (None, vec![]));
        broken.store(false, Ordering::Relaxed);
        // What was said meanwhile is lost.
        assert_eq!(exchange(3), (Some(packet(3)), vec![packet(3)]));
    }
}
