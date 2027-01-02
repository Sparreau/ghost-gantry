//! The result's file, and what the page can read while it's being made. Both are described under
//! "Quick look" in `docs/architecture.md`.

use super::timeline::Row;
use serde_json::{json, Map, Value};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

const MAGIC: &[u8; 8] = b"DWQUICK1";
/// Every array starts at a multiple of this, so a typed array can be laid over the file.
const ALIGN: usize = 8;

struct Array {
    name: &'static str,
    kind: &'static str,
    /// Bytes of one item.
    size: usize,
    count: u64,
    file: BufWriter<File>,
}

/// The arrays as they grow, each in its own file in a folder beside the result.
pub struct Output {
    to: PathBuf,
    folder: PathBuf,
    arrays: Vec<Array>,
}

const BEADS: usize = 0;
const ARRAYS: [(&str, &str, usize); 8] = [
    ("beads", "bead", sim_machine::BEAD_BYTES),
    ("t", "f64", 8),
    ("extruder", "f64", 8),
    ("file", "u32", 4),
    ("beads_done", "u32", 4),
    ("x", "f32", 4),
    ("y", "f32", 4),
    ("z", "f32", 4),
];

impl Output {
    /// `to` is `<name>.dwql`. Whatever an earlier run left of the same name goes, except its
    /// result, which stays until this one is done.
    pub fn create(to: &Path) -> Result<Output, String> {
        let folder = to.with_extension("part");
        if folder.exists() {
            fs::remove_dir_all(&folder).map_err(|e| at(&folder, e))?;
        }
        fs::create_dir_all(&folder).map_err(|e| at(&folder, e))?;
        let array = |(name, kind, size)| {
            let path = folder.join(name);
            let file = File::create(&path).map_err(|e| at(&path, e))?;
            Ok(Array { name, kind, size, count: 0, file: BufWriter::with_capacity(1 << 18, file) })
        };
        let arrays = ARRAYS.into_iter().map(array).collect::<Result<_, String>>()?;
        Ok(Output { to: to.into(), folder, arrays })
    }

    fn put(&mut self, i: usize, bytes: &[u8]) -> Result<(), String> {
        let a = &mut self.arrays[i];
        a.count += (bytes.len() / a.size) as u64;
        a.file.write_all(bytes).map_err(|e| at(&self.folder.join(a.name), e))
    }

    pub fn beads(&mut self, bytes: &[u8]) -> Result<(), String> {
        self.put(BEADS, bytes)
    }

    pub fn row(&mut self, r: &Row) -> Result<(), String> {
        self.put(1, &r.t.to_le_bytes())?;
        self.put(2, &r.at[3].to_le_bytes())?;
        self.put(3, &r.file.to_le_bytes())?;
        self.put(4, &r.beads.to_le_bytes())?;
        for (i, &coordinate) in r.at[..3].iter().enumerate() {
            self.put(5 + i, &(coordinate as f32).to_le_bytes())?;
        }
        Ok(())
    }

    /// Lets the page see everything so far. `about` is what the header will be, as far as it's known.
    pub fn show(&mut self, mut about: Map<String, Value>) -> Result<(), String> {
        for a in &mut self.arrays {
            a.file.flush().map_err(|e| at(&self.folder.join(a.name), e))?;
        }
        let list = self.arrays.iter().map(|a| {
            json!({"name": a.name, "type": a.kind, "file": a.name, "length": a.count})
        });
        about.insert("arrays".into(), list.collect());
        self.replace(&self.folder.join("progress.json"), |f| {
            f.write_all(Value::Object(about).to_string().as_bytes())
        })
    }

    /// Leaves nothing, for a print that didn't come to an end.
    pub fn discard(self) {
        drop(self.arrays);
        // The next run would clear it away too
        let _ = fs::remove_dir_all(&self.folder);
    }

    /// Puts the arrays and their header into one file, and removes the folder.
    pub fn finish(mut self, header: Map<String, Value>) -> Result<(), String> {
        for a in &mut self.arrays {
            a.file.flush().map_err(|e| at(&self.folder.join(a.name), e))?;
        }
        let sizes: Vec<u64> = self.arrays.iter().map(|a| a.count * a.size as u64).collect();
        let (head, offsets) = self.head(header, &sizes);
        self.replace(&self.to, |out| {
            out.write_all(&head)?;
            let mut end = head.len() as u64;
            for (a, (offset, size)) in self.arrays.iter().zip(offsets.iter().zip(&sizes)) {
                out.write_all(&[0; ALIGN][..(offset - end) as usize])?;
                let copied = std::io::copy(&mut File::open(self.folder.join(a.name))?, out)?;
                if copied != *size {
                    return Err(std::io::Error::other(format!("{} is the wrong size", a.name)));
                }
                end = offset + size;
            }
            Ok(())
        })?;
        fs::remove_dir_all(&self.folder).map_err(|e| at(&self.folder, e))
    }

    /// Everything before the first array, and where each one starts.
    fn head(&self, mut header: Map<String, Value>, sizes: &[u64]) -> (Vec<u8>, Vec<u64>) {
        let mut listed = |from: u64| {
            let mut end = from;
            let mut offsets = Vec::new();
            for size in sizes {
                offsets.push(end.next_multiple_of(ALIGN as u64));
                end = offsets[offsets.len() - 1] + size;
            }
            let list = self.arrays.iter().zip(&offsets).map(|(a, offset)| {
                json!({"name": a.name, "type": a.kind, "offset": offset, "length": a.count})
            });
            header.insert("arrays".into(), list.collect());
            (Value::Object(header.clone()).to_string().into_bytes(), offsets)
        };
        // The offsets are in the header they depend on. Writing them can only make it a little
        // longer than with the smallest ones, and spaces fill the rest.
        let before = MAGIC.len() + 4;
        let room = listed(0).0.len() + 20 * sizes.len();
        let from = (before + room).next_multiple_of(ALIGN);
        let (mut text, offsets) = listed(from as u64);
        text.resize(from - before, b' ');
        let mut head = MAGIC.to_vec();
        head.extend((text.len() as u32).to_le_bytes());
        head.extend(text);
        (head, offsets)
    }

    /// Writes a file under another name first, so nobody ever reads half of it.
    fn replace(
        &self,
        path: &Path,
        write: impl FnOnce(&mut BufWriter<File>) -> std::io::Result<()>,
    ) -> Result<(), String> {
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        name.push(".tmp");
        let part = path.with_file_name(name);
        let all = || {
            let mut file = BufWriter::with_capacity(1 << 20, File::create(&part)?);
            write(&mut file)?;
            file.into_inner()?.sync_all()?;
            fs::rename(&part, path)
        };
        all().map_err(|e| at(path, e))
    }
}

fn at(path: &Path, e: impl std::fmt::Display) -> String {
    format!("{}: {e}", path.display())
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The header, and each array's bytes, as a page would find them.
    pub fn read(path: &Path) -> (Value, impl Fn(&str) -> Vec<u8>) {
        let bytes = fs::read(path).unwrap();
        assert_eq!(&bytes[..8], MAGIC);
        let len = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
        assert_eq!((12 + len) % ALIGN, 0);
        let header: Value = serde_json::from_slice(&bytes[12..12 + len]).unwrap();
        let arrays = header["arrays"].clone();
        let array = move |name: &str| {
            let a = arrays.as_array().unwrap().iter().find(|a| a["name"] == name).unwrap();
            let size = ARRAYS.iter().find(|a| a.0 == name).unwrap().2;
            let from = a["offset"].as_u64().unwrap() as usize;
            assert_eq!(from % ALIGN, 0);
            bytes[from..from + size * a["length"].as_u64().unwrap() as usize].to_vec()
        };
        (header, array)
    }

    pub fn folder(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("gg-quicklook-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn the_file_holds_what_was_put_in_and_the_folder_goes() {
        let dir = folder("output");
        let to = dir.join("a_print.dwql");
        fs::write(&to, "an earlier result").unwrap();
        let mut out = Output::create(&to).unwrap();
        let beads: Vec<u8> = (0..96).collect();
        out.beads(&beads).unwrap();
        for i in 0..5 {
            let (t, k) = (i as f64 * 0.5, i as f64);
            out.row(&Row { t, file: i, beads: i / 2, at: [k, -k, 0.2, 10.0 * k] }).unwrap();
        }
        let about = Map::from_iter([("done".to_string(), json!(false))]);
        out.show(about).unwrap();
        assert_eq!(fs::read(&to).unwrap(), b"an earlier result");
        let progress = fs::read(dir.join("a_print.part/progress.json")).unwrap();
        let progress: Value = serde_json::from_slice(&progress).unwrap();
        assert_eq!(progress["arrays"][0]["length"], 3);
        assert_eq!(fs::metadata(dir.join("a_print.part/t")).unwrap().len(), 40);

        let words = "\u{b0}C and \"quotes\"";
        out.finish(Map::from_iter([("notes".to_string(), json!([words]))])).unwrap();
        let (header, array) = read(&to);
        assert_eq!(header["notes"][0], words);
        assert_eq!(array("beads"), beads);
        let t: Vec<f64> =
            array("t").as_chunks::<8>().0.iter().map(|b| f64::from_le_bytes(*b)).collect();
        assert_eq!(t, [0.0, 0.5, 1.0, 1.5, 2.0]);
        assert_eq!(array("y")[4..8], (-1.0f32).to_le_bytes());
        assert_eq!(array("extruder")[32..], 40f64.to_le_bytes());
        let left: Vec<_> = fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["a_print.dwql"]);
        fs::remove_dir_all(dir).unwrap();
    }
}
