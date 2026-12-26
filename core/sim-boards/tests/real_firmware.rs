//! The real compiled Klipper firmware, with the test playing a very small Klipper host.
//! Needs `bash firmware/build.sh` first.

mod common;

use common::*;
use sim_boards::link::{Packet, TestLink, Wire};
use sim_boards::*;
use std::path::PathBuf;
use std::time::Instant;

const MS: u64 = 1_000_000;

fn library(name: &str) -> Library {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../firmware/out");
    Library::open(&dir.join(name)).unwrap_or_else(|e| panic!("{e}: run firmware/build.sh"))
}

fn crc16(data: &[u8]) -> u16 {
    data.iter().fold(0xffff, |crc: u16, &b| {
        let mut d = b ^ crc as u8;
        d ^= d << 4;
        ((d as u16) << 8 | crc >> 8) ^ (d >> 4) as u16 ^ (d as u16) << 3
    })
}

/// A message block as Klipper's serial protocol frames it.
fn block(seq: u8, body: &[u8]) -> Vec<u8> {
    let mut m = vec![body.len() as u8 + 5, 0x10 | seq & 0xf];
    m.extend(body);
    let crc = crc16(&m);
    m.extend([(crc >> 8) as u8, crc as u8, 0x7e]);
    m
}

fn octopus(name: &str, link: &TestLink) -> BoardSpec {
    let fw = library("v0.14.0-stm32f446xx.so");
    assert_eq!((fw.mcu(), fw.clock_hz(), fw.link()), ("stm32f446xx", 180_000_000, "usb"));
    BoardSpec {
        name: name.into(),
        firmware: Box::new(fw),
        uid: [0; 12],
        link: Box::new(link.clone()),
        chip_celsius: 40.0,
    }
}

/// Two boards with the same build must not share memory: each answers its own host.
#[test]
fn boards_send_their_dictionaries() {
    let links = [TestLink::new(Wire::USB), TestLink::new(Wire::USB)];
    let boards = links.iter().map(|l| octopus("octopus", l)).collect();
    let mut sim = Sim::new(boards, vec![], Box::new(TestWorld::default()), Speed::Free);
    for (n, link) in links.iter().enumerate() {
        // identify offset=<n> count=40
        let ask = Packet::Bytes(block(0, &[1, n as u8, 40]));
        link.to_board.lock().unwrap().push_back(ask);
    }
    let start = Instant::now();
    sim.run(1000 * MS, MS, |_, _| true);
    println!("1 s simulated in {:?}, {:?}", start.elapsed(), sim.stats());
    for (n, link) in links.iter().enumerate() {
        let mut got: Vec<u8> = vec![];
        for packet in link.from_board.lock().unwrap().iter() {
            let Packet::Bytes(bytes) = packet else { panic!("{packet:?}") };
            got.extend(bytes);
        }
        // identify_response offset=<n> data=<40 bytes>
        assert!(got.windows(3).any(|w| w == [0, n as u8, 40]), "{n}: {got:02x?}");
    }
}
