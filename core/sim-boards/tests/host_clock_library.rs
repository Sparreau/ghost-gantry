//! The C half of the clock, loaded into a small program: when it uses `simd`'s page, and when it
//! refuses to go on.

use sim_boards::HostClock;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const PROGRAM: &str = r#"
#include <stdio.h>
#include <time.h>
int main(void) {
    struct timespec a, b;
    clock_gettime(CLOCK_MONOTONIC_RAW, &a);
    nanosleep(&(struct timespec){ 0, 20000000 }, NULL);
    clock_gettime(CLOCK_MONOTONIC_RAW, &b);
    puts(a.tv_sec == b.tv_sec && a.tv_nsec == b.tv_nsec ? "simulated" : "Linux's");
}
"#;

struct Case {
    dir: PathBuf,
}

impl Case {
    fn new(name: &str) -> Case {
        let dir = std::env::temp_dir().join(format!("gg-hostclock-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("program.c"), PROGRAM).unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../firmware/hostclock/dw_hostclock.c");
        let cc = |args: &[&str], from: &Path, to: &str| {
            let made = Command::new("cc").args(args).arg("-o").arg(dir.join(to)).arg(from).status();
            assert!(made.unwrap().success());
        };
        cc(&["-O2", "-Wall", "-Werror", "-shared", "-fPIC", "-ldl", "-lpthread"], &source, "clock.so");
        cc(&[], &dir.join("program.c"), "program");
        Case { dir }
    }

    fn page(&self) -> PathBuf {
        self.dir.join("page")
    }

    fn run(&self) -> Output {
        Command::new(self.dir.join("program"))
            .env("LD_PRELOAD", self.dir.join("clock.so"))
            .env("DW_CLOCK", self.page())
            .output()
            .unwrap()
    }

    fn says(&self, clock: &str) {
        let out = self.run();
        assert!(out.status.success(), "{out:?}");
        assert_eq!(String::from_utf8(out.stdout).unwrap().trim(), clock);
    }

    fn refuses(&self, why: &str) {
        let out = self.run();
        assert_eq!(out.status.code(), Some(1), "{out:?}");
        assert!(out.stdout.is_empty(), "it went on: {out:?}");
        assert!(String::from_utf8(out.stderr).unwrap().contains(why));
    }
}

#[test]
fn time_is_simulated_with_a_page_and_linuxs_without() {
    let case = Case::new("page");
    case.says("Linux's");
    let _clock = HostClock::create(&case.page()).unwrap();
    case.says("simulated");
}

#[test]
fn a_page_of_another_version_ends_the_program() {
    let case = Case::new("version");
    let mut page = vec![0; 4096];
    page[..8].copy_from_slice(b"DWCLCK06");
    std::fs::write(case.page(), page).unwrap();
    case.refuses("is from another version of simd");
}

#[test]
fn a_page_that_cant_be_mapped_ends_the_program() {
    let case = Case::new("short");
    std::fs::write(case.page(), b"").unwrap();
    case.refuses("can't be used");
    std::fs::remove_file(case.page()).unwrap();
    std::fs::create_dir(case.page()).unwrap();
    case.refuses("can't be used");
}

/// After an update the old page is still there when Klipper starts, until `simd` writes its own.
#[test]
fn an_old_page_may_be_replaced_in_time() {
    let case = Case::new("late");
    std::fs::write(case.page(), b"DWCLCK06").unwrap();
    std::thread::scope(|s| {
        let clock = s.spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(1));
            HostClock::create(&case.page()).unwrap()
        });
        case.says("simulated");
        clock.join().unwrap();
    });
}
