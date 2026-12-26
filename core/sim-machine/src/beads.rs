//! Laid plastic. One thread adds beads; any number of others read them without holding it up.

use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};

/// Bytes of one bead in the browser's stream.
pub const BEAD_BYTES: usize = 32;
const WORDS: usize = BEAD_BYTES / 4;
const CHUNK: usize = 8192;

/// The machine itself can only tell `BRIDGE`, `PURGE` and `STRING`. `simd` finds out the others.
pub mod kind {
    pub const UNKNOWN: u8 = 0;
    pub const OUTER_WALL: u8 = 1;
    pub const INNER_WALL: u8 = 2;
    pub const SOLID_FILL: u8 = 3;
    pub const SPARSE_FILL: u8 = 4;
    pub const SUPPORT: u8 = 5;
    pub const BRIDGE: u8 = 6;
    pub const SKIRT: u8 = 7;
    pub const PURGE: u8 = 8;
    pub const STRING: u8 = 9;
    pub const TOP_SURFACE: u8 = 10;
    pub const OVERHANG_WALL: u8 = 11;
}

/// One bead: `x y z` are the center of its top edge at each end. A purge blob has both ends in
/// the same place.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Bead {
    pub start: [f32; 3],
    pub end: [f32; 3],
    pub width_um: u16,
    pub height_um: u16,
    pub temp_c10: u16,
    pub tool: u8,
    pub kind: u8,
}

/// Cross-section of a squeezed bead: a rectangle with half-round sides.
pub fn section_mm2(width: f64, height: f64) -> f64 {
    let h = height.min(width);
    (width - h) * h + std::f64::consts::FRAC_PI_4 * h * h
}

impl Bead {
    pub fn length_mm(&self) -> f64 {
        let d = |i: usize| (self.end[i] - self.start[i]) as f64;
        (d(0) * d(0) + d(1) * d(1) + d(2) * d(2)).sqrt()
    }

    /// Plastic in the bead. Ends are square, so touching beads don't count twice; a blob is a
    /// short upright cylinder.
    pub fn volume_mm3(&self) -> f64 {
        let (w, h) = (self.width_um as f64 * 1e-3, self.height_um as f64 * 1e-3);
        if self.start == self.end {
            return std::f64::consts::FRAC_PI_4 * w * w * h;
        }
        section_mm2(w, h) * self.length_mm()
    }

    fn words(&self) -> [u32; WORDS] {
        [
            self.start[0].to_bits(),
            self.start[1].to_bits(),
            self.start[2].to_bits(),
            self.end[0].to_bits(),
            self.end[1].to_bits(),
            self.end[2].to_bits(),
            self.width_um as u32 | (self.height_um as u32) << 16,
            self.temp_c10 as u32 | (self.tool as u32) << 16 | (self.kind as u32) << 24,
        ]
    }

    fn from_words(w: [u32; WORDS]) -> Self {
        Self {
            start: [f32::from_bits(w[0]), f32::from_bits(w[1]), f32::from_bits(w[2])],
            end: [f32::from_bits(w[3]), f32::from_bits(w[4]), f32::from_bits(w[5])],
            width_um: w[6] as u16,
            height_um: (w[6] >> 16) as u16,
            temp_c10: w[7] as u16,
            tool: (w[7] >> 16) as u8,
            kind: (w[7] >> 24) as u8,
        }
    }

    /// The little-endian record described in `docs/architecture.md`.
    pub fn to_bytes(&self) -> [u8; BEAD_BYTES] {
        let mut out = [0; BEAD_BYTES];
        for (o, w) in out.as_chunks_mut::<4>().0.iter_mut().zip(self.words()) {
            o.copy_from_slice(&w.to_le_bytes());
        }
        out
    }
}

struct Chunk(Box<[AtomicU32]>);

impl Chunk {
    fn new() -> Self {
        Self((0..CHUNK * WORDS).map(|_| AtomicU32::new(0)).collect())
    }
    fn get(&self, i: usize) -> [u32; WORDS] {
        std::array::from_fn(|k| self.0[i * WORDS + k].load(Ordering::Relaxed))
    }
}

/// Everything on one plate. Clearing the bed starts a new one.
struct Plate {
    number: u32,
    len: AtomicUsize,
    chunks: RwLock<Vec<Arc<Chunk>>>,
}

impl Plate {
    fn new(number: u32) -> Arc<Self> {
        Arc::new(Self { number, len: AtomicUsize::new(0), chunks: RwLock::new(Vec::new()) })
    }
}

/// The writing end. Owned by the machine.
pub struct BeadStore {
    shared: Arc<RwLock<Arc<Plate>>>,
    plate: Arc<Plate>,
    /// The plate's chunks once more, so that the machine needs no lock to read its own beads.
    chunks: Vec<Arc<Chunk>>,
}

/// The reading end: clone it and hand it to another thread.
#[derive(Clone)]
pub struct BeadReader(Arc<RwLock<Arc<Plate>>>);

/// Beads laid up to one moment. Cheap to make; stays valid if the plate is cleared.
pub struct BeadSnapshot {
    /// Goes up when the plate is cleared, and bead numbers start again from zero.
    pub plate: u32,
    len: usize,
    chunks: Vec<Arc<Chunk>>,
}

impl BeadStore {
    pub fn new() -> Self {
        let plate = Plate::new(0);
        Self { shared: Arc::new(RwLock::new(plate.clone())), plate, chunks: Vec::new() }
    }

    pub fn reader(&self) -> BeadReader {
        BeadReader(self.shared.clone())
    }

    pub fn len(&self) -> usize {
        self.plate.len.load(Ordering::Relaxed)
    }

    pub fn plate(&self) -> u32 {
        self.plate.number
    }

    pub fn push(&mut self, bead: Bead) {
        let n = self.len();
        if n.is_multiple_of(CHUNK) {
            let chunk = Arc::new(Chunk::new());
            self.plate.chunks.write().unwrap().push(chunk.clone());
            self.chunks.push(chunk);
        }
        let chunk = &self.chunks[n / CHUNK];
        let at = (n % CHUNK) * WORDS;
        for (k, w) in bead.words().into_iter().enumerate() {
            chunk.0[at + k].store(w, Ordering::Relaxed);
        }
        // Readers load this first, so they never see a half-written bead.
        self.plate.len.store(n + 1, Ordering::Release);
    }

    pub fn get(&self, i: usize) -> Option<Bead> {
        (i < self.len()).then(|| Bead::from_words(self.chunks[i / CHUNK].get(i % CHUNK)))
    }

    /// Changes what a bead is part of. Do it before anyone reads the bead.
    pub fn set_kind(&mut self, i: usize, kind: u8) {
        assert!(i < self.len(), "there is no bead {i}");
        let word = &self.chunks[i / CHUNK].0[(i % CHUNK) * WORDS + WORDS - 1];
        let rest = word.load(Ordering::Relaxed) & 0x00ff_ffff;
        word.store(rest | (kind as u32) << 24, Ordering::Relaxed);
    }

    pub fn clear(&mut self) {
        self.plate = Plate::new(self.plate.number + 1);
        self.chunks.clear();
        *self.shared.write().unwrap() = self.plate.clone();
    }
}

impl BeadReader {
    pub fn snapshot(&self) -> BeadSnapshot {
        let plate = self.0.read().unwrap().clone();
        let len = plate.len.load(Ordering::Acquire);
        let chunks = plate.chunks.read().unwrap().clone();
        BeadSnapshot { plate: plate.number, len, chunks }
    }
}

impl BeadSnapshot {
    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn get(&self, i: usize) -> Option<Bead> {
        (i < self.len).then(|| Bead::from_words(self.chunks[i / CHUNK].get(i % CHUNK)))
    }

    pub fn iter(&self) -> impl Iterator<Item = Bead> + '_ {
        (0..self.len).map(move |i| Bead::from_words(self.chunks[i / CHUNK].get(i % CHUNK)))
    }

    /// Appends the stream's bytes for up to `max` beads from number `from` on. Returns the
    /// number to ask for next.
    pub fn write_bytes(&self, from: usize, max: usize, out: &mut Vec<u8>) -> usize {
        let from = from.min(self.len);
        let to = from.saturating_add(max).min(self.len);
        out.reserve((to - from) * BEAD_BYTES);
        for i in from..to {
            for w in self.chunks[i / CHUNK].get(i % CHUNK) {
                out.extend_from_slice(&w.to_le_bytes());
            }
        }
        to
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bead(i: usize) -> Bead {
        Bead {
            start: [i as f32, 1.5, 0.2],
            end: [i as f32 + 1.0, 2.5, 0.2],
            width_um: 450,
            height_um: 200,
            temp_c10: 2450,
            tool: 3,
            kind: 9,
        }
    }

    #[test]
    fn record_matches_the_architecture() {
        let b = bead(7).to_bytes();
        let f = |i: usize| f32::from_le_bytes(b[i..i + 4].try_into().unwrap());
        let u = |i: usize| u16::from_le_bytes(b[i..i + 2].try_into().unwrap());
        assert_eq!([f(0), f(4), f(8)], [7.0, 1.5, 0.2]);
        assert_eq!([f(12), f(16), f(20)], [8.0, 2.5, 0.2]);
        assert_eq!([u(24), u(26), u(28)], [450, 200, 2450]);
        assert_eq!([b[30], b[31]], [3, 9]);
    }

    #[test]
    fn only_the_kind_changes() {
        let mut store = BeadStore::new();
        for i in 0..CHUNK + 3 {
            store.push(bead(i));
        }
        store.set_kind(CHUNK + 1, 2);
        let s = store.reader().snapshot();
        for i in [0, 1, CHUNK, CHUNK + 1, CHUNK + 2] {
            let kind = if i == CHUNK + 1 { 2 } else { 9 };
            assert_eq!(s.get(i), Some(Bead { kind, ..bead(i) }));
        }
    }

    #[test]
    fn a_reader_on_another_thread_sees_only_whole_beads() {
        let mut store = BeadStore::new();
        let reader = store.reader();
        const N: usize = 100_000;
        let t = std::thread::spawn(move || {
            let mut seen = 0;
            while seen < N {
                let s = reader.snapshot();
                assert!(s.len() >= seen);
                for i in seen..s.len() {
                    assert_eq!(s.get(i).unwrap(), bead(i));
                }
                seen = s.len();
            }
        });
        for i in 0..N {
            store.push(bead(i));
        }
        t.join().unwrap();
    }

    #[test]
    fn a_snapshot_of_a_big_print_is_cheap() {
        let mut store = BeadStore::new();
        for i in 0..1_000_000 {
            store.push(bead(i));
        }
        let clock = std::time::Instant::now();
        for _ in 0..100 {
            assert_eq!(store.reader().snapshot().len(), 1_000_000);
        }
        let each = clock.elapsed() / 100;
        println!("a snapshot of a million beads takes {each:?}");
        assert!(each.as_millis() < 2);
    }

    #[test]
    fn clearing_starts_a_new_plate_and_keeps_old_snapshots() {
        let mut store = BeadStore::new();
        let reader = store.reader();
        for i in 0..10 {
            store.push(bead(i));
        }
        let old = reader.snapshot();
        store.clear();
        store.push(bead(99));
        let new = reader.snapshot();
        assert_eq!((old.plate, old.len(), old.get(9)), (0, 10, Some(bead(9))));
        assert_eq!((new.plate, new.len(), new.get(0)), (1, 1, Some(bead(99))));
        let mut bytes = Vec::new();
        assert_eq!(old.write_bytes(8, 100, &mut bytes), 10);
        assert_eq!(bytes.len(), 2 * BEAD_BYTES);
        assert_eq!(bytes[32..], bead(9).to_bytes());
    }
}
