use crate::error::{AppError, AppResult};
use cpal::{
    FromSample, I24, Sample, SampleFormat, SizedSample,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use rtrb::{Consumer, Producer, RingBuffer};
use rubato::{
    Async, FixedAsync, Resampler, SincInterpolationParameters, SincInterpolationType,
    WindowFunction, audioadapter_buffers::direct::InterleavedSlice,
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU64, Ordering},
};

pub const SAMPLE_RATE: usize = 16_000;
pub const FRAME_SAMPLES: usize = 320;
const MAX_SEGMENT_SAMPLES: usize = SAMPLE_RATE * 15;
const SILENCE_SAMPLES: usize = SAMPLE_RATE * 7 / 10;
const PRE_ROLL_SAMPLES: usize = SAMPLE_RATE / 5;

pub fn input_devices() -> AppResult<Vec<String>> {
    let host = cpal::default_host();
    let mut devices: Vec<_> = host
        .input_devices()
        .map_err(|_| audio_error())?
        .filter_map(|device| device_name(&device))
        .collect();
    devices.sort();
    devices.dedup();
    Ok(devices)
}

// `description().name()` is the string `name()` returned on CoreAudio and WASAPI, so saved
// selections keep matching. `Device::to_string()` panics when the description lookup fails.
fn device_name(device: &cpal::Device) -> Option<String> {
    device
        .description()
        .ok()
        .map(|description| description.name().to_owned())
}

fn audio_error() -> AppError {
    AppError::new(
        "microphone",
        "The microphone is unavailable. Check the selected device and system microphone permission.",
    )
}

pub struct Capture {
    pub samples: Consumer<f32>,
    pub sample_rate: u32,
    pub overflow: Arc<AtomicBool>,
    pub failed: Arc<AtomicBool>,
    pub received: Arc<AtomicU64>,
    stream: Option<cpal::Stream>,
}

impl Capture {
    pub fn start(selected: Option<&str>) -> AppResult<Self> {
        let host = cpal::default_host();
        let device = if let Some(name) = selected {
            host.input_devices()
                .map_err(|_| audio_error())?
                .find(|device| device_name(device).as_deref() == Some(name))
                .ok_or_else(audio_error)?
        } else {
            host.default_input_device().ok_or_else(audio_error)?
        };
        let supported = device.default_input_config().map_err(|_| audio_error())?;
        let sample_rate = supported.sample_rate();
        if !(8_000..=192_000).contains(&sample_rate)
            || supported.channels() == 0
            || supported.channels() > 32
        {
            return Err(AppError::new(
                "audio_format",
                "The microphone format is not supported.",
            ));
        }
        // Two seconds of mono samples bound callback memory without locks or allocation.
        let (producer, samples) = RingBuffer::new(sample_rate as usize * 2);
        let overflow = Arc::new(AtomicBool::new(false));
        let failed = Arc::new(AtomicBool::new(false));
        let received = Arc::new(AtomicU64::new(0));
        let configuration = supported.config();
        let stream = match supported.sample_format() {
            SampleFormat::F32 => stream::<f32>(
                &device,
                &configuration,
                producer,
                overflow.clone(),
                failed.clone(),
                received.clone(),
            )?,
            SampleFormat::I16 => stream::<i16>(
                &device,
                &configuration,
                producer,
                overflow.clone(),
                failed.clone(),
                received.clone(),
            )?,
            SampleFormat::U16 => stream::<u16>(
                &device,
                &configuration,
                producer,
                overflow.clone(),
                failed.clone(),
                received.clone(),
            )?,
            SampleFormat::I24 => stream::<I24>(
                &device,
                &configuration,
                producer,
                overflow.clone(),
                failed.clone(),
                received.clone(),
            )?,
            SampleFormat::I32 => stream::<i32>(
                &device,
                &configuration,
                producer,
                overflow.clone(),
                failed.clone(),
                received.clone(),
            )?,
            SampleFormat::F64 => stream::<f64>(
                &device,
                &configuration,
                producer,
                overflow.clone(),
                failed.clone(),
                received.clone(),
            )?,
            _ => {
                return Err(AppError::new(
                    "audio_format",
                    "The microphone sample format is not supported.",
                ));
            }
        };
        stream.play().map_err(|_| audio_error())?;
        Ok(Self {
            samples,
            sample_rate,
            overflow,
            failed,
            received,
            stream: Some(stream),
        })
    }

    pub fn stop(&mut self) {
        self.stream.take();
    }
}

fn stream<T>(
    device: &cpal::Device,
    configuration: &cpal::StreamConfig,
    mut producer: Producer<f32>,
    overflow: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    received: Arc<AtomicU64>,
) -> AppResult<cpal::Stream>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = configuration.channels as usize;
    device
        .build_input_stream(
            *configuration,
            move |input: &[T], _: &cpal::InputCallbackInfo| {
                for frame in input.chunks_exact(channels) {
                    let mono = frame
                        .iter()
                        .map(|value| f32::from_sample(*value))
                        .sum::<f32>()
                        / channels as f32;
                    let mono = if mono.is_finite() {
                        mono.clamp(-1.0, 1.0)
                    } else {
                        0.0
                    };
                    if producer.push(mono).is_err() {
                        overflow.store(true, Ordering::Relaxed);
                    }
                }
                received.fetch_add((input.len() / channels) as u64, Ordering::Relaxed);
            },
            move |error: cpal::Error| {
                // cpal 0.18 also reports recoverable glitches here; only a lost stream is fatal.
                if !matches!(
                    error.kind(),
                    cpal::ErrorKind::Xrun
                        | cpal::ErrorKind::RealtimeDenied
                        | cpal::ErrorKind::DeviceChanged
                ) {
                    failed.store(true, Ordering::Relaxed);
                }
            },
            None,
        )
        .map_err(|_| audio_error())
}

pub struct AudioResampler {
    engine: Option<Async<f32>>,
    pending: Vec<f32>,
    delay_remaining: usize,
    input_rate: usize,
    received: usize,
    delivered: usize,
}

impl AudioResampler {
    pub fn new(input_rate: u32) -> AppResult<Self> {
        if !(8_000..=192_000).contains(&input_rate) {
            return Err(audio_error());
        }
        let engine = if input_rate as usize == SAMPLE_RATE {
            None
        } else {
            Some(
                Async::<f32>::new_sinc(
                    SAMPLE_RATE as f64 / input_rate as f64,
                    1.0,
                    &SincInterpolationParameters {
                        sinc_len: 128,
                        f_cutoff: Some(0.95),
                        interpolation: SincInterpolationType::Linear,
                        oversampling_factor: 128,
                        window: WindowFunction::BlackmanHarris2,
                    },
                    1024,
                    1,
                    FixedAsync::Input,
                )
                .map_err(AppError::internal)?,
            )
        };
        let delay_remaining = engine.as_ref().map(Resampler::output_delay).unwrap_or(0);
        Ok(Self {
            engine,
            pending: Vec::with_capacity(2048),
            delay_remaining,
            input_rate: input_rate as usize,
            received: 0,
            delivered: 0,
        })
    }

    pub fn push(&mut self, samples: &[f32]) -> AppResult<Vec<f32>> {
        self.received += samples.len();
        if self.engine.is_none() {
            self.delivered += samples.len();
            return Ok(samples.to_vec());
        }
        self.pending.extend_from_slice(samples);
        self.process_blocks()
    }

    fn process_blocks(&mut self) -> AppResult<Vec<f32>> {
        let mut result = Vec::new();
        let Some(engine) = self.engine.as_mut() else {
            return Ok(result);
        };
        while self.pending.len() >= engine.input_frames_next() {
            let frames = engine.input_frames_next();
            let input = InterleavedSlice::new(&self.pending[..frames], 1, frames)
                .map_err(AppError::internal)?;
            let output = engine
                .process(&input, None)
                .map_err(AppError::internal)?
                .take_data();
            self.pending.drain(..frames);
            let skip = self.delay_remaining.min(output.len());
            self.delay_remaining -= skip;
            result.extend_from_slice(&output[skip..]);
        }
        self.delivered += result.len();
        Ok(result)
    }

    pub fn finish(&mut self) -> AppResult<Vec<f32>> {
        if self.engine.is_none() {
            return Ok(Vec::new());
        }
        let expected = self.received * SAMPLE_RATE / self.input_rate;
        let remaining = expected.saturating_sub(self.delivered);
        if remaining == 0 {
            return Ok(Vec::new());
        }
        // Flush filter delay with zeros, then trim to the original source duration.
        self.pending.resize(self.pending.len() + 4096, 0.0);
        let mut output = self.process_blocks()?;
        output.truncate(remaining);
        Ok(output)
    }
}

/// Splits speech at sustained silence and caps uninterrupted utterance memory.
pub struct Segmenter {
    threshold: f32,
    pre_roll: std::collections::VecDeque<f32>,
    utterance: Vec<f32>,
    frame: Vec<f32>,
    silence: usize,
    speech: usize,
}

impl Segmenter {
    pub fn new(threshold: f32) -> Self {
        Self {
            threshold,
            pre_roll: std::collections::VecDeque::with_capacity(PRE_ROLL_SAMPLES),
            utterance: Vec::new(),
            frame: Vec::with_capacity(FRAME_SAMPLES),
            silence: 0,
            speech: 0,
        }
    }

    pub fn push(&mut self, samples: &[f32]) -> Vec<Vec<f32>> {
        let mut ready = Vec::new();
        for sample in samples {
            self.frame.push(*sample);
            if self.frame.len() == FRAME_SAMPLES
                && let Some(segment) = self.process_frame()
            {
                ready.push(segment);
            }
        }
        ready
    }

    fn process_frame(&mut self) -> Option<Vec<f32>> {
        let voiced = rms(&self.frame) >= self.threshold;
        if self.utterance.is_empty() && !voiced {
            for sample in self.frame.drain(..) {
                if self.pre_roll.len() == PRE_ROLL_SAMPLES {
                    self.pre_roll.pop_front();
                }
                self.pre_roll.push_back(sample);
            }
            return None;
        }
        if self.utterance.is_empty() {
            self.utterance.extend(self.pre_roll.drain(..));
        }
        if voiced {
            self.speech += self.frame.len();
            self.silence = 0;
        } else {
            self.silence += self.frame.len();
        }
        self.utterance.append(&mut self.frame);
        if self.silence >= SILENCE_SAMPLES || self.utterance.len() >= MAX_SEGMENT_SAMPLES {
            let enough_speech = self.speech >= SAMPLE_RATE / 10;
            self.speech = 0;
            self.silence = 0;
            let segment = std::mem::take(&mut self.utterance);
            if enough_speech {
                return Some(segment);
            }
        }
        None
    }

    pub fn finish(&mut self) -> Vec<Vec<f32>> {
        let mut ready = Vec::new();
        if !self.frame.is_empty() {
            self.frame.resize(FRAME_SAMPLES, 0.0);
            if let Some(segment) = self.process_frame() {
                ready.push(segment);
            }
        }
        if self.speech >= SAMPLE_RATE / 10 && !self.utterance.is_empty() {
            ready.push(std::mem::take(&mut self.utterance));
        }
        self.speech = 0;
        self.silence = 0;
        self.utterance.clear();
        self.pre_roll.clear();
        ready
    }
}

pub fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32).sqrt()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn silence_does_not_create_a_transcript_job() {
        let mut splitter = Segmenter::new(0.01);
        assert!(splitter.push(&vec![0.0; SAMPLE_RATE * 30]).is_empty());
        assert!(splitter.finish().is_empty());
    }
    #[test]
    fn tail_speech_is_flushed() {
        let mut splitter = Segmenter::new(0.01);
        assert!(splitter.push(&vec![0.1; SAMPLE_RATE]).is_empty());
        assert_eq!(splitter.finish().len(), 1);
        assert!(splitter.finish().is_empty());
    }
    #[test]
    fn long_speech_has_bounded_segments() {
        let mut splitter = Segmenter::new(0.01);
        let segments = splitter.push(&vec![0.1; SAMPLE_RATE * 60]);
        assert_eq!(segments.len(), 4);
        assert!(
            segments
                .iter()
                .all(|segment| segment.len() <= MAX_SEGMENT_SAMPLES)
        );
    }
    #[test]
    fn silence_finalizes_an_utterance() {
        let mut splitter = Segmenter::new(0.01);
        splitter.push(&vec![0.1; SAMPLE_RATE]);
        assert_eq!(splitter.push(&vec![0.0; SAMPLE_RATE]).len(), 1);
    }
    #[test]
    fn unity_rate_preserves_samples() {
        let mut resampler = AudioResampler::new(16_000).unwrap();
        let input = vec![0.3; 321];
        assert_eq!(resampler.push(&input).unwrap(), input);
        assert!(resampler.finish().unwrap().is_empty());
    }
    #[test]
    fn resampling_preserves_duration_and_finite_samples() {
        for rate in [8_000, 44_100, 48_000, 96_000] {
            let mut resampler = AudioResampler::new(rate).unwrap();
            let input: Vec<_> = (0..rate)
                .map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / rate as f32).sin() * 0.1)
                .collect();
            let mut output = Vec::new();
            for chunk in input.chunks(733) {
                output.extend(resampler.push(chunk).unwrap());
            }
            output.extend(resampler.finish().unwrap());
            assert_eq!(output.len(), SAMPLE_RATE);
            assert!(output.iter().all(|value| value.is_finite()));
        }
    }
    #[test]
    fn zero_rate_is_rejected() {
        assert!(AudioResampler::new(0).is_err());
    }
}
