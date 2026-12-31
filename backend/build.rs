use std::{env, fs::File, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=archive.py");
    println!("cargo:rerun-if-changed=../src/main/remote-helper");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("helper.pyz");
    let status = Command::new("python3")
        .arg("archive.py")
        .stdout(File::create(output).unwrap())
        .status()
        .expect("Python 3 is required to package the remote helper");
    assert!(status.success(), "Could not package the remote helper");
}
