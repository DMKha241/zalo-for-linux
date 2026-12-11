pub mod ctc;
mod detection;
pub mod geometry;
use crate::{
    config::Config,
    image as pixels,
    ipc::schema,
    platform::{self, Cpu},
    runtime::{Runtime, Session},
    vault::Vault,
};
use anyhow::{ensure, Context, Result};
use image::{imageops, RgbImage};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Instant};
pub struct Engine {
    cfg: Config,
    cpu: Cpu,
    runtime: Arc<Runtime>,
    vault: Vault,
}
impl Engine {
    pub fn new(dir: &Path, cfg: Config, cpu: Cpu) -> Result<Self> {
        let runtime = Runtime::load(dir)?;
        let vault = Vault::open(dir)?;
        Ok(Self {
            cfg,
            cpu,
            runtime,
            vault,
        })
    }
    /// Loads exactly the one model a stage needs. The session is dropped at the
    /// end of the stage, so no model stays resident between requests.
    fn session(&self, id: usize, label: &str) -> Result<Session> {
        let model = self.vault.decrypt(id)?;
        self.runtime.session(&model, &self.cfg, label)
    }
    fn dictionary(&self) -> Result<Vec<String>> {
        let bytes = self.vault.decrypt(2)?;
        let text = std::str::from_utf8(&bytes)
            .context("dictionary is not valid UTF-8 (check key/nonce convention)")?;
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        let words: Vec<_> = text
            .lines()
            .map(|s| s.trim_end_matches('\r').to_string())
            .collect();
        ensure!(
            !words.is_empty() && words.len() < 100_000 && words.iter().all(|s| !s.is_empty()),
            "invalid dictionary labels"
        );
        Ok(words)
    }
    pub fn recognize(&self, source: &RgbImage) -> Result<Value> {
        let started = Instant::now();
        let before = platform::resources();
        self.recognize_inner(source, before, started)
    }
    #[allow(
        clippy::cast_precision_loss,
        clippy::too_many_lines,
        reason = "metrics/percent precision below 2^52 is irrelevant; single protocol pipeline, splitting hurts readability"
    )]
    fn recognize_inner(
        &self,
        source: &RgbImage,
        before: platform::Resources,
        started: Instant,
    ) -> Result<Value> {
        ensure!(source.width() > 0 && source.height() > 0, "empty image");
        let init_started = Instant::now();
        let mut detector = self.session(0, "detector")?;
        let init_ms = init_started.elapsed().as_secs_f64() * 1000.;
        let source_width = source.width();
        let source_height = source.height();
        let mut stages = json!({});
        let t = Instant::now();
        let capped = pixels::cap(source, self.cfg.max_pixel_size);
        stages["capResizeMicros"] = json!(t.elapsed().as_micros());
        let det_started = Instant::now();
        let t = Instant::now();
        let expected = detector.input_shape();
        let aligned = pixels::detection(capped.as_ref());
        let width = if expected[3] > 0 {
            expected[3] as u32
        } else {
            aligned.width()
        };
        let height = if expected[2] > 0 {
            expected[2] as u32
        } else {
            aligned.height()
        };
        let resized = if aligned.width() == width && aligned.height() == height {
            aligned
        } else {
            imageops::resize(
                capped.as_ref(),
                width,
                height,
                imageops::FilterType::Triangle,
            )
        };
        stages["detResizeMicros"] = json!(t.elapsed().as_micros());
        let t = Instant::now();
        let input = pixels::tensor(&resized, true);
        stages["detNormalizeMicros"] = json!(t.elapsed().as_micros());
        let t = Instant::now();
        let (det_infer_us, det_post_us, detected) = {
            let mut infer_us = 0;
            let mut post_us = 0;
            let detected = detector.run_with(
                &[
                    1,
                    3,
                    i64::from(resized.height()),
                    i64::from(resized.width()),
                ],
                &input,
                None,
                |shape, data| {
                    infer_us = t.elapsed().as_micros();
                    ensure!(
                        shape.len() == 4
                            && shape[0] == 1
                            && shape[1] == 1
                            && shape[2] > 0
                            && shape[3] > 0,
                        "detector expected [1,1,H,W] output"
                    );
                    let t = Instant::now();
                    let detected = detection::postprocess(
                        data,
                        shape[3] as usize,
                        shape[2] as usize,
                        source_width,
                        source_height,
                    )?;
                    post_us = t.elapsed().as_micros();
                    Ok(detected)
                },
            )?;
            (infer_us, post_us, detected)
        };
        stages["detInferMicros"] = json!(det_infer_us);
        stages["detPostprocessMicros"] = json!(det_post_us);
        // The detector stage is over: release its session and every input copy
        // before the recognizer model is loaded.
        drop(detector);
        drop(input);
        drop(resized);
        drop(capped);
        let detection_ms = det_started.elapsed().as_secs_f64() * 1000.;
        let t = Instant::now();
        let cropped = detected
            .iter()
            .map(|d| pixels::crop(source, d.quad))
            .collect::<Result<Vec<_>>>()?;
        let (mut crops, reading_quads): (Vec<_>, Vec<_>) = cropped.into_iter().unzip();
        stages["cropMicros"] = json!(t.elapsed().as_micros());
        let orientation_started = Instant::now();
        let mut flips = vec![false; crops.len()];
        if self.cfg.orientation && !crops.is_empty() {
            let probe = crops.len().min(self.cfg.orientation_probe);
            let mut classifier = self.session(3, "classifier")?;
            let expected = classifier.input_shape();
            ensure!(
                expected[0] < 0 || expected[0] == 1,
                "classifier must support batch size 1"
            );
            let width = if expected[3] > 0 {
                expected[3] as u32
            } else {
                160
            };
            let height = if expected[2] > 0 {
                expected[2] as u32
            } else {
                80
            };
            for i in 0..probe {
                let one = [&crops[i]];
                let (shape, data, _) = pixels::batch(&one, height, Some(width));
                let output = classifier.run(&shape, &data)?;
                ensure!(
                    output.shape == [1, 2] && output.data.len() == 2,
                    "classifier expected [N,2] output"
                );
                let row = &output.data;
                let sum = row[0] + row[1];
                let p = if row.iter().all(|v| (0.0..=1.0).contains(v)) && (sum - 1.).abs() < 0.01 {
                    row[1]
                } else {
                    1. / (1. + (row[0] - row[1]).exp())
                };
                flips[i] = p >= self.cfg.orientation_threshold;
            }
            // Probing assumes uniform document orientation only when a strict majority agrees.
            if flips[..probe].iter().filter(|&&f| f).count() * 2 > probe {
                flips.fill(true);
            }
            for (image, &flip) in crops.iter_mut().zip(&flips) {
                if flip {
                    *image = imageops::rotate180(image);
                }
            }
        }
        let orientation_ms = orientation_started.elapsed().as_secs_f64() * 1000.;
        stages["clsMicros"] = json!(orientation_started.elapsed().as_micros());
        stages["clsFlippedCount"] = json!(flips.iter().filter(|&&f| f).count());
        let rec_started = Instant::now();
        let mut order: Vec<_> = (0..crops.len()).collect();
        order.sort_by_key(|&i| u64::from(crops[i].width()) * 48 / u64::from(crops[i].height()));
        let mut decoded: Vec<Option<ctc::Decoded>> = (0..crops.len()).map(|_| None).collect();
        let mut pre_us = 0;
        let mut infer_us = 0;
        let mut decode_us = 0;
        // An image with no detected lines never pays for the recognizer model.
        let mut recognizer = if crops.is_empty() {
            None
        } else {
            Some(self.session(1, "recognizer")?)
        };
        let dictionary = if crops.is_empty() {
            Vec::new()
        } else {
            self.dictionary()?
        };
        let (fixed_batch, fixed_width) = recognizer.as_ref().map_or((None, None), |r| {
            let expected = r.input_shape();
            (
                (expected[0] > 0).then(|| expected[0] as usize),
                (expected[3] > 0).then(|| expected[3] as u32),
            )
        });
        let batch_size = fixed_batch.unwrap_or(8);
        ensure!(batch_size <= 16, "recognizer fixed batch size exceeds 16");
        for indices in order.chunks(batch_size) {
            let t = Instant::now();
            let mut images: Vec<&RgbImage> = indices.iter().map(|&i| &crops[i]).collect();
            if let Some(n) = fixed_batch {
                while images.len() < n {
                    let last = *images.last().expect("batch is never empty");
                    images.push(last);
                }
            }
            let (shape, data, widths) = pixels::batch(&images, 48, fixed_width);
            pre_us += t.elapsed().as_micros();
            let t = Instant::now();
            let recognizer = recognizer.as_mut().expect("crops imply recognizer");
            let has_segments = recognizer.has_segments();
            let batch = images.len();
            let (run_us, decode_took, items) = {
                let mut run_us = 0;
                let mut decode_took = 0;
                let items =
                    recognizer.run_with(&shape, &data, Some(&widths), |out_shape, out_data| {
                        run_us = t.elapsed().as_micros();
                        let t = Instant::now();
                        if has_segments {
                            ensure!(
                                out_shape
                                    == [
                                        i64::try_from(batch).expect("batch size is capped at 16"),
                                        shape[3] / 8,
                                        i64::try_from(dictionary.len() + 1)
                                            .expect("dictionary size is validated at load")
                                    ],
                                "seg recognizer expected [N,W/8,dictionary+blank] output"
                            );
                        }
                        let items = ctc::decode_batch(
                            out_data,
                            out_shape,
                            batch,
                            &widths,
                            shape[3] as u32,
                            &dictionary,
                        )?;
                        decode_took = t.elapsed().as_micros();
                        Ok(items)
                    })?;
                (run_us, decode_took, items)
            };
            infer_us += run_us;
            decode_us += decode_took;
            for (&index, item) in indices.iter().zip(items) {
                decoded[index] = Some(item);
            }
        }
        drop(recognizer);
        drop(dictionary);
        stages["recPreprocessMicros"] = json!(pre_us);
        stages["recInferMicros"] = json!(infer_us);
        stages["recDecodeMicros"] = json!(decode_us);
        stages["recPipelineWallMicros"] = json!(rec_started.elapsed().as_micros());
        stages["recBatchCount"] = json!(order.len().div_ceil(batch_size));
        stages["recBatchItems"] = json!(order.len());
        let recognition_ms = rec_started.elapsed().as_secs_f64() * 1000.;
        let mut lines = Vec::new();
        for (i, (det, decoded)) in detected.into_iter().zip(decoded).enumerate() {
            let Some(decoded) = decoded else {
                continue;
            };
            if decoded.text.is_empty()
                || !ctc::keep_line(
                    self.cfg.score_filter,
                    det.score,
                    decoded.score,
                    self.cfg.det_min,
                    self.cfg.rec_min,
                    self.cfg.rec_keep,
                )
            {
                continue;
            }
            // After a 180-degree crop rotation, the reading edges are reversed in source space.
            let q = reading_quads[i];
            let word_base = if flips[i] {
                [q[2], q[3], q[0], q[1]]
            } else {
                q
            };
            let words = ctc::words(&decoded)
                .into_iter()
                .map(|word| schema::Word::from_decoded(word, word_base))
                .collect();
            lines.push(schema::Line {
                text: decoded.text,
                scores: schema::Scores {
                    detection: det.score,
                    recognition: decoded.score,
                },
                quad: det.quad.into(),
                words,
            });
        }
        let mut meta = json!({"sourceWidth":source_width,"sourceHeight":source_height,"physicalCores":self.cpu.physical,"logicalCores":self.cpu.logical,"parallelBudget":self.cfg.parallel_budget,"runtimeInitMs":init_ms,"detectionMs":detection_ms,"orientationMs":orientation_ms,"recognitionMs":recognition_ms});
        if self.cfg.benchmark_profile {
            meta["stages"] = stages;
        }
        if self.cfg.benchmark_resources {
            let after = platform::resources();
            let wall = started.elapsed().as_micros().max(1) as f64;
            meta["resources"] = json!({"cpuCorePercent":after.cpu_micros.saturating_sub(before.cpu_micros)
                        as f64/wall*100.,"peakRssKiB":after.peak_rss_kib});
        }
        let angle = if !flips.is_empty() && flips.iter().filter(|&&f| f).count() * 2 > flips.len() {
            180
        } else {
            0
        };
        Ok(
            json!({"ok":true,"result":{"engineId":"zocr-onnx","textAngleDegrees":angle,"lines":lines,"meta":meta}}),
        )
    }
}
