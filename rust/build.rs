fn main() {
    compile_ws();
    // Node provides the ABI symbols at module load time.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-undefined,dynamic_lookup");
    }
}

// Compile a small adapter against the public platform zlib headers. No
// compression state or JS pointers cross the boundary between calls.
fn compile_ws() {
    println!("cargo:rerun-if-changed=src/inflate.c");
    println!("cargo:rerun-if-env-changed=CC");
    let file = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("ws_inflate.o");
    let compiler = std::env::var_os("CC").unwrap_or_else(|| "cc".into());
    let mut cmd = std::process::Command::new(compiler);
    let status = cmd
        .args([
            "-O3",
            "-fPIC",
            "-std=c11",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-c",
            "src/inflate.c",
            "-o",
        ])
        .arg(&file)
        .status()
        .expect("C compiler required for zlib");
    assert!(status.success());
    println!("cargo:rustc-link-arg={}", file.display());
    println!("cargo:rustc-link-arg=-lz");
}
