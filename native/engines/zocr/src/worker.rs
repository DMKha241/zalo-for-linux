//! One OCR request runs in a short-lived child process: the parent host stays
//! under 5 MiB (no ONNX Runtime, no models), and the child loads only the
//! models a request needs, then exits and releases everything.
use crate::{
    config::Config,
    engine::Engine,
    image::{self, InputTimings},
    ipc::{self, protocol::RawHeader},
    platform::Cpu,
};
use anyhow::{bail, ensure, Context, Result};
use std::{
    io::{Read, Write},
    path::Path,
    process::{Command, Stdio},
};

pub const MODE_PATH: u8 = 1;
pub const MODE_RAW: u8 = 2;

/// Runs one request in a child process and returns its JSON response bytes.
pub fn request(dir: &Path, body: &[u8]) -> Result<Vec<u8>> {
    let exe = std::env::current_exe().context("unable to resolve host binary")?;
    let mut child = Command::new(exe)
        .arg("--worker")
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("unable to start OCR worker")?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(body)
            .context("unable to send OCR request")?;
    }
    let output = child.wait_with_output().context("OCR worker failed")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("OCR worker exited");
        bail!("{detail}");
    }
    ensure!(!output.stdout.is_empty(), "OCR worker returned no result");
    Ok(output.stdout)
}

/// Child entry point: reads the request from stdin, writes JSON to stdout.
pub fn run(dir: &Path) -> Result<()> {
    rustix::process::set_parent_process_death_signal(Some(rustix::process::Signal::TERM))
        .map_err(|_| anyhow::anyhow!("PR_SET_PDEATHSIG failed for worker"))?;
    let mut body = Vec::new();
    std::io::stdin().read_to_end(&mut body)?;
    ensure!(!body.is_empty(), "empty worker request");
    let cpu = Cpu::discover()?;
    let cfg = Config::from_env(cpu.physical)?;
    cpu.apply_affinity(&cfg.affinity)?;
    let engine = Engine::new(dir, cfg.clone(), cpu)?;
    let (image, timings) = match body[0] {
        MODE_PATH => {
            let (path, _hint) = ipc::protocol::image_request(&body[1..])?;
            image::read_profiled(Path::new(path))?
        }
        MODE_RAW => {
            ensure!(body.len() >= 28, "truncated raw worker request");
            let header: &[u8; 27] = body[1..28]
                .try_into()
                .map_err(|_| anyhow::anyhow!("truncated raw header"))?;
            let header = RawHeader::parse(header)?;
            let image = image::raw(&header, &body[28..])?;
            let zero = InputTimings {
                read_micros: 0,
                decode_micros: 0,
                color_micros: 0,
            };
            (image, zero)
        }
        mode => bail!("unsupported worker request mode {mode}"),
    };
    let mut value = engine.recognize(&image)?;
    ipc::input_profile(&mut value, cfg.benchmark_profile, &timings);
    serde_json::to_writer(std::io::stdout(), &value)?;
    Ok(())
}
