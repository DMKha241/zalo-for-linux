pub mod container;
pub mod key;
use aes_gcm::{
    aead::{AeadInOut, KeyInit, Nonce},
    Aes256Gcm,
};
use anyhow::{Context, Result};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::{fs, io::Read, os::unix::fs::FileExt, path::Path};
use zeroize::Zeroizing;

pub struct Vault {
    file: fs::File,
    header: Vec<u8>,
    index: container::Container,
    prk: Zeroizing<[u8; 32]>,
}
impl Vault {
    /// Opens the vault header and derives the key; model bodies are read by
    /// [`Vault::decrypt`] on demand, so an idle process holds no model bytes.
    pub fn open(binary_dir: &Path) -> Result<Self> {
        let seed = read_key(binary_dir, "seed_key")?;
        let text_digest = read_key(binary_dir, "text_digest_key")?;
        let path = binary_dir.join("zocr/models.zmdl");
        let file = fs::File::open(&path)
            .context("model vault not found: zocr/models.zmdl alongside binary")?;
        let total = file.metadata()?.len();
        anyhow::ensure!(total <= 268_435_456, "model vault exceeds 256 MiB");
        anyhow::ensure!(total >= 140, "model vault entry table is truncated");
        let mut header = vec![0u8; 140];
        file.read_exact_at(&mut header, 0)?;
        let index = container::Container::parse_with_total(&header, total as usize)?;
        let prk = hmac_sha256(&index.salt, &[&*seed, &*text_digest]);
        Ok(Self {
            file,
            header,
            index,
            prk,
        })
    }

    pub fn decrypt(&self, id: usize) -> Result<Zeroizing<Vec<u8>>> {
        let entry = self.index.entries.get(id).context("unknown model id")?;
        let key = hmac_sha256(&*self.prk, &[b"zocr-model-v1", &[id as u8, 1]]);
        let mut ciphertext = Zeroizing::new(vec![0u8; entry.range.len()]);
        self.file
            .read_exact_at(&mut ciphertext, entry.range.start as u64)
            .context("model vault is shorter than its entry table")?;
        let split = ciphertext.len() - 16;
        // Move the ciphertext buffer into the plaintext buffer instead of
        // copying the whole model; only the 16-byte tag is detached.
        let tag: [u8; 16] =
            <[u8; 16]>::try_from(&ciphertext[split..]).context("invalid AES-GCM tag length")?;
        ciphertext.truncate(split);
        let mut data = ciphertext;
        let cipher = Aes256Gcm::new_from_slice(&*key)
            .map_err(|_| anyhow::anyhow!("invalid AES-256-GCM key length"))?;
        // Authenticate the complete header/index and the trailing 16-byte tag.
        let aad = &self.header[..24 + 29 * self.index.entries.len()];
        let nonce: &Nonce<Aes256Gcm> = (&entry.nonce).into();
        cipher
            .decrypt_inout_detached(nonce, aad, data.as_mut_slice().into(), &tag.into())
            .map_err(|_| anyhow::anyhow!("authentication verification failed for entry {id}"))?;
        Ok(data)
    }
}
fn read_key(binary_dir: &Path, filename: &str) -> Result<Zeroizing<[u8; 32]>> {
    let text = Zeroizing::new(
        read_limited(&binary_dir.join(filename), 4096)
            .with_context(|| format!("unable to read {filename} alongside binary"))?,
    );
    let text =
        std::str::from_utf8(&text).with_context(|| format!("{filename} must be UTF-8 hex text"))?;
    Ok(Zeroizing::new(
        key::parse(text).with_context(|| format!("invalid {filename}"))?,
    ))
}
fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> Zeroizing<[u8; 32]> {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key).expect("HMAC-SHA256 accepts keys of any length");
    for part in parts {
        mac.update(part);
    }
    Zeroizing::new(mac.finalize().into_bytes().into())
}

fn read_limited(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    anyhow::ensure!(
        file.metadata()?.len() <= limit as u64,
        "file exceeds size limit: {}",
        path.display()
    );
    let mut data = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut data)?;
    anyhow::ensure!(
        data.len() <= limit,
        "file exceeds size limit: {}",
        path.display()
    );
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_reads_bundled_vault_header_and_decrypts_entries() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../app/native/ocr");
        if !dir.join("zocr/models.zmdl").is_file() {
            eprintln!("skipping: bundled OCR assets absent");
            return;
        }
        let vault = Vault::open(&dir).expect("opens a header-only read");
        vault.decrypt(0).expect("first model decrypts");
        vault.decrypt(1).expect("recognizer model decrypts");
        vault.decrypt(2).expect("dictionary decrypts");
        vault.decrypt(3).expect("classifier model decrypts");
    }
}
