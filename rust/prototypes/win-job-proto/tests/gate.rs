#![cfg(all(windows, target_arch = "x86_64"))]

use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};

#[test]
fn stale_registration_cannot_release_the_target() {
    let mut owner = Command::new(env!("CARGO_BIN_EXE_win-job-proto"))
        .args([&std::env::var("ComSpec").unwrap(), "/d", "/c", "echo ran"])
        .creation_flags(0x0800_0000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(owner.stdout.take().unwrap());
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    let fields: Vec<_> = line.split_whitespace().collect();
    assert_eq!(fields.first(), Some(&"ready"));
    let born = fields[2].parse::<u64>().unwrap();
    writeln!(
        owner.stdin.take().unwrap(),
        "allow {} {} 0",
        fields[1],
        born + 1
    )
    .unwrap();
    line.clear();
    output.read_to_string(&mut line).unwrap();
    assert!(owner.wait().unwrap().success());
    assert!(line.starts_with("done rejected 1 confirmed "), "{line}");
}
