#![forbid(unsafe_code)]

#[cfg(not(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
)))]
compile_error!("zocr-host supports Linux x86_64 and aarch64 only");
mod config;
mod engine;
mod image;
mod ipc;
mod platform;
mod runtime;
mod vault;
mod worker;
use anyhow::{bail, Context, Result};
use std::{path::PathBuf, sync::atomic::Ordering};
fn main() {
    if let Err(error) = run() {
        eprintln!("[zocr-host] FATAL: {error:#}");
        std::process::exit(1);
    }
}
fn run() -> Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() == 1 && (args[0] == "--help" || args[0] == "-h") {
        eprintln!("zocr-host [--socket-dir DIR]\nBinary IPC on stdin/stdout. Requires ZOCR_AUTH_TOKEN.\nPlace seed_key and text_digest_key (64 hex characters each), libonnxruntime.so and zocr/models.zmdl beside binary.");
        return Ok(());
    }
    if args.len() == 1 && args[0] == "--worker" {
        let dir = std::env::current_exe()?
            .parent()
            .context("binary has no parent directory")?
            .to_path_buf();
        return worker::run(&dir);
    }
    let socket_dir = if args.is_empty() {
        std::env::var_os("XDG_RUNTIME_DIR").map_or_else(|| PathBuf::from("/tmp"), PathBuf::from)
    } else if args.len() == 2 && args[0] == "--socket-dir" {
        PathBuf::from(&args[1])
    } else {
        bail!("usage: zocr-host [--socket-dir DIR]");
    };
    let stop = platform::lifecycle()?;
    if stop.load(Ordering::Relaxed) {
        return Ok(());
    }
    // Restrict socket permissions from creation, including the bind/chmod interval.
    rustix::process::umask(rustix::fs::Mode::from_bits_truncate(0o077));
    let cpu = platform::Cpu::discover()?;
    let cfg = config::Config::from_env(cpu.physical)?;
    platform::Cpu::gate(cfg.skip_cpu_gate)?;
    cpu.apply_affinity(&cfg.affinity)?;
    let dir = std::env::current_exe()?
        .parent()
        .context("binary has no parent directory")?
        .to_path_buf();
    let _ = engine::Engine::new(&dir, cfg.clone(), cpu.clone())?;
    // The host itself never loads ONNX Runtime or a model: each request runs in
    // a short-lived worker child, so an idle host stays well under 5 MiB.
    ipc::run(&cfg, &stop, &socket_dir, &dir)
}
