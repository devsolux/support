use crate::{
    audio::{AudioResampler, Capture, SAMPLE_RATE, Segmenter, rms},
    core::AppCore,
    domain::Settings,
    error::{AppError, AppResult},
};
use serde::Serialize;
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender},
    },
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordingPhase {
    Idle,
    Starting,
    Recording,
    Finalizing,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordingSnapshot {
    pub revision: u64,
    pub phase: RecordingPhase,
    pub session_id: Option<String>,
    pub note_id: Option<String>,
    pub level: f32,
    pub elapsed_ms: u64,
    pub error: Option<AppError>,
}

impl RecordingSnapshot {
    pub fn is_active(&self) -> bool {
        self.phase != RecordingPhase::Idle
    }
}

#[derive(Clone)]
struct Controls {
    stop: Arc<AtomicBool>,
    abort: Arc<AtomicBool>,
}

struct RecordingState {
    snapshot: RecordingSnapshot,
    controls: Option<Controls>,
}

pub struct Recorder {
    state: Mutex<RecordingState>,
}

impl Recorder {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(RecordingState {
                snapshot: RecordingSnapshot {
                    revision: 0,
                    phase: RecordingPhase::Idle,
                    session_id: None,
                    note_id: None,
                    level: 0.0,
                    elapsed_ms: 0,
                    error: None,
                },
                controls: None,
            }),
        }
    }

    pub fn snapshot(&self) -> RecordingSnapshot {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot
            .clone()
    }

    fn publish(&self, app: &tauri::AppHandle, update: impl FnOnce(&mut RecordingSnapshot)) {
        let snapshot = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            update(&mut state.snapshot);
            state.snapshot.revision = state.snapshot.revision.saturating_add(1);
            state.snapshot.clone()
        };
        let _ = app.emit_to("main", "support:recording", snapshot);
    }

    pub fn stop(&self, abort: bool) {
        if let Ok(state) = self.state.lock()
            && let Some(controls) = &state.controls
        {
            if abort {
                controls.abort.store(true, Ordering::Release);
            }
            controls.stop.store(true, Ordering::Release);
        }
    }

    pub fn start(
        core: Arc<AppCore>,
        app: tauri::AppHandle,
        note_id: Option<String>,
    ) -> AppResult<RecordingSnapshot> {
        let gate = core.operations.lock().map_err(AppError::internal)?;
        if core.quitting.load(Ordering::Acquire)
            || core.model_busy.load(Ordering::Acquire)
            || core.recorder.snapshot().is_active()
        {
            return Err(AppError::new(
                "busy",
                "Wait for the current speech operation to finish.",
            ));
        }
        let settings = core.settings()?;
        let model_id = settings.model_id.as_deref().ok_or_else(|| {
            AppError::new(
                "speech_model_required",
                "Import and select a local speech model in Settings.",
            )
        })?;
        let model = core
            .with_store(|store| {
                Ok(store
                    .models()?
                    .into_iter()
                    .find(|model| model.id == model_id))
            })?
            .ok_or_else(|| {
                AppError::new("speech_model_required", "Select an installed speech model.")
            })?;
        if (!model.multilingual && settings.speech_language != "en")
            || (settings.speech_language != "multi"
                && whisper_rs::get_lang_id(&settings.speech_language).is_none())
        {
            return Err(AppError::new(
                "unsupported_language",
                "The selected speech model does not support this language. Select a compatible language or multilingual model.",
            ));
        }
        if let Some(id) = note_id.as_deref()
            && core.note_is_busy(id)
        {
            return Err(AppError::new(
                "busy",
                "This note is already being processed.",
            ));
        }
        let created_here = note_id.is_none();
        let (note, prior_warning) = core.with_store(|store| {
            let mut note = match note_id {
                Some(ref id) => store.note(id)?,
                None => store.create_note()?,
            };
            let prior_warning = note.warning.clone();
            note.warning = Some("recording_interrupted".into());
            let revision = note.revision;
            Ok((store.update_note(note, revision)?, prior_warning))
        })?;
        let controls = Controls {
            stop: Arc::new(AtomicBool::new(false)),
            abort: Arc::new(AtomicBool::new(false)),
        };
        {
            let mut state = core.recorder.state.lock().map_err(AppError::internal)?;
            state.controls = Some(controls.clone());
        }
        core.recorder.publish(&app, |snapshot| {
            snapshot.phase = RecordingPhase::Starting;
            snapshot.session_id = Some(uuid::Uuid::new_v4().to_string());
            snapshot.note_id = Some(note.id.clone());
            snapshot.error = None;
            snapshot.level = 0.0;
            snapshot.elapsed_ms = 0;
        });
        let _ = app.emit_to("main", "support:note", &note);
        let snapshot = core.recorder.snapshot();
        drop(gate);
        let worker_core = core.clone();
        let worker_app = app.clone();
        let note_for_worker = note.clone();
        let rollback_warning = prior_warning.clone();
        let spawn = std::thread::Builder::new().name("support-capture".into()).spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(||
                run_session(&worker_core, &worker_app, &note_for_worker.id, &settings, &controls)
            )).unwrap_or_else(|_| Err(AppError::new("transcription_failed", "Speech processing stopped unexpectedly. Completed text is still saved.")));
            let mut error = result.err();
            let captured = worker_core.recorder.snapshot().phase != RecordingPhase::Starting;
            if controls.abort.load(Ordering::Acquire) && error.is_none() {
                error = Some(AppError::new("recording_cancelled", "Recording was cancelled. Completed text is saved; unprocessed audio was discarded."));
            }
            let final_note = worker_core.with_store(|store| {
                let mut note = store.note(&note_for_worker.id)?;
                if created_here && note.text.is_empty() && note.ai_text.is_empty() && !keeps_blank_note(captured, error.as_ref()) {
                    store.delete_note(&note.id)?;
                    return Ok(None);
                }
                note.warning = closing_warning(captured, error.as_ref(), prior_warning);
                let revision = note.revision;
                store.update_note(note, revision).map(Some)
            });
            match final_note {
                Ok(Some(note)) => {
                    if captured && error.is_none() && settings.auto_copy && !note.text.is_empty()
                        && worker_app.clipboard().write_text(&note.text).is_err() {
                            error = Some(AppError::new("clipboard", "The text was saved, but it could not be copied to the clipboard."));
                        }
                    let _ = worker_app.emit_to("main", "support:note", &note);
                }
                Ok(None) => {
                    let _ = worker_app.emit_to("main", "support:note-deleted", note_for_worker.id.clone());
                }
                Err(storage_error) => error = Some(storage_error),
            }
            if let Ok(mut state) = worker_core.recorder.state.lock() { state.controls = None; }
            worker_core.recorder.publish(&worker_app, |snapshot| {
                snapshot.phase = RecordingPhase::Idle; snapshot.level = 0.0; snapshot.error = error;
            });
        });
        if spawn.is_err() {
            if let Ok(mut state) = core.recorder.state.lock() {
                state.controls = None;
            }
            // Nothing was recorded: undo the interruption marker or the blank note.
            let rollback = core.with_store(|store| {
                if created_here {
                    return store.delete_note(&note.id).map(|_| None);
                }
                let mut current = store.note(&note.id)?;
                current.warning = rollback_warning;
                let revision = current.revision;
                store.update_note(current, revision).map(Some)
            });
            match rollback {
                Ok(Some(current)) => {
                    let _ = app.emit_to("main", "support:note", &current);
                }
                Ok(None) => {
                    let _ = app.emit_to("main", "support:note-deleted", note.id.clone());
                }
                Err(_) => (),
            }
            let error = AppError::new(
                "transcription_failed",
                "The speech worker could not be started.",
            );
            core.recorder.publish(&app, |snapshot| {
                snapshot.phase = RecordingPhase::Idle;
                snapshot.error = Some(error.clone());
            });
            return Err(error);
        }
        Ok(snapshot)
    }
}

// A start that failed or was stopped before the microphone opened must not leave a blank note behind.
fn keeps_blank_note(captured: bool, error: Option<&AppError>) -> bool {
    captured && error.is_none()
}

// A session that never opened the microphone lost no speech, so it must not mark the note.
fn closing_warning(
    captured: bool,
    error: Option<&AppError>,
    prior: Option<String>,
) -> Option<String> {
    error
        .filter(|_| captured)
        .map(|error| error.code.to_owned())
        .or(prior)
}

fn send_segment(sender: &SyncSender<Vec<f32>>, segment: Vec<f32>) -> AppResult<()> {
    sender.try_send(segment).map_err(|error| match error {
        mpsc::TrySendError::Full(_) => AppError::new("audio_backpressure", "The speech model could not keep up. Capture stopped; a gap may exist. Try a smaller model."),
        mpsc::TrySendError::Disconnected(_) => AppError::new("transcription_failed", "The speech worker stopped. Completed text is still saved."),
    })
}

fn run_session(
    core: &Arc<AppCore>,
    app: &tauri::AppHandle,
    note_id: &str,
    settings: &Settings,
    controls: &Controls,
) -> AppResult<()> {
    let id = settings
        .model_id
        .as_deref()
        .ok_or_else(|| AppError::new("speech_model_required", "Select a speech model."))?;
    let path = crate::models::verified_model_path(&core.root, id)?;
    let mut parameters = WhisperContextParameters::default();
    parameters.use_gpu(false);
    let context = WhisperContext::new_with_params(path, parameters).map_err(|_| {
        AppError::new(
            "invalid_model",
            "The local speech model could not be loaded. Reimport it or select a smaller model.",
        )
    })?;
    if controls.stop.load(Ordering::Acquire) {
        return Ok(());
    }
    let mut capture = Capture::start(settings.audio_device.as_deref())?;
    let mut resampler = AudioResampler::new(capture.sample_rate)?;
    let mut splitter = Segmenter::new(settings.speech_threshold);
    let (sender, receiver) = mpsc::sync_channel(4);
    let worker_core = core.clone();
    let worker_app = app.clone();
    let worker_note = note_id.to_owned();
    let language = settings.speech_language.clone();
    let worker_controls = controls.clone();
    let worker = std::thread::Builder::new()
        .name("support-speech".into())
        .spawn(move || {
            let result = transcribe(
                context,
                receiver,
                &worker_core,
                &worker_app,
                &worker_note,
                &language,
                &worker_controls,
            );
            if result.is_err() {
                worker_controls.stop.store(true, Ordering::Release);
            }
            result
        })
        .map_err(AppError::internal)?;
    let started = Instant::now();
    core.recorder
        .publish(app, |snapshot| snapshot.phase = RecordingPhase::Recording);
    let mut last_level = Instant::now();
    let mut last_data = Instant::now();
    let mut last_received = 0_u64;
    let mut failure = None;
    let mut raw = Vec::with_capacity(8192);
    while !controls.stop.load(Ordering::Acquire) {
        if capture.failed.load(Ordering::Relaxed) {
            failure = Some(AppError::new(
                "microphone",
                "The microphone disconnected. Completed text is saved.",
            ));
            break;
        }
        if capture.overflow.load(Ordering::Relaxed) {
            failure = Some(AppError::new(
                "audio_overflow",
                "Microphone samples were lost. Capture stopped to prevent an incomplete transcript being presented as complete.",
            ));
            break;
        }
        let received = capture.received.load(Ordering::Relaxed);
        if received != last_received {
            last_received = received;
            last_data = Instant::now();
        }
        if last_data.elapsed() > Duration::from_secs(5) {
            failure = Some(AppError::new(
                "microphone",
                "The microphone stopped delivering audio.",
            ));
            break;
        }
        if started.elapsed() >= Duration::from_secs(600) {
            failure = Some(AppError::new(
                "recording_limit",
                "The ten-minute capture limit was reached. Start another recording to continue.",
            ));
            break;
        }
        raw.clear();
        while raw.len() < 8192 {
            match capture.samples.pop() {
                Ok(sample) => raw.push(sample),
                Err(_) => break,
            }
        }
        if !raw.is_empty() {
            match resampler.push(&raw) {
                Ok(samples) => {
                    for segment in splitter.push(&samples) {
                        if let Err(error) = send_segment(&sender, segment) {
                            failure = Some(error);
                            break;
                        }
                    }
                    if last_level.elapsed() >= Duration::from_millis(80) {
                        core.recorder.publish(app, |snapshot| {
                            snapshot.level = (rms(&samples) * 6.0).clamp(0.0, 1.0);
                            snapshot.elapsed_ms = started.elapsed().as_millis() as u64;
                        });
                        last_level = Instant::now();
                    }
                }
                Err(error) => failure = Some(error),
            }
        }
        if failure.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    // Stop the native stream before draining its final samples.
    capture.stop();
    core.recorder.publish(app, |snapshot| {
        snapshot.phase = RecordingPhase::Finalizing;
        snapshot.level = 0.0;
    });
    if !controls.abort.load(Ordering::Acquire) {
        let tail = (|| -> AppResult<()> {
            raw.clear();
            while let Ok(sample) = capture.samples.pop() {
                raw.push(sample);
            }
            let mut samples = resampler.push(&raw)?;
            samples.extend(resampler.finish()?);
            let mut segments = splitter.push(&samples);
            segments.extend(splitter.finish());
            // The microphone is closed now, so waiting for the bounded queue is safe.
            for segment in segments {
                sender.send(segment).map_err(|_| {
                    AppError::new("transcription_failed", "Final speech processing stopped.")
                })?;
            }
            Ok(())
        })();
        if failure.is_none() {
            failure = tail.err();
        }
    }
    drop(sender);
    let inference = worker.join().map_err(|_| {
        AppError::new(
            "transcription_failed",
            "The speech worker stopped unexpectedly.",
        )
    })?;
    inference?;
    match failure {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn transcribe(
    context: WhisperContext,
    receiver: Receiver<Vec<f32>>,
    core: &AppCore,
    app: &tauri::AppHandle,
    note_id: &str,
    language: &str,
    controls: &Controls,
) -> AppResult<()> {
    let mut state = context.create_state().map_err(|_| {
        AppError::new(
            "transcription_failed",
            "The speech model could not create a processing session.",
        )
    })?;
    for mut samples in receiver {
        if controls.abort.load(Ordering::Acquire) {
            break;
        }
        // Whisper expects enough context even for a short final utterance.
        if samples.len() < SAMPLE_RATE {
            samples.resize(SAMPLE_RATE, 0.0);
        }
        let mut parameters = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        parameters.set_language(if language == "multi" {
            None
        } else {
            Some(language)
        });
        parameters.set_translate(false);
        parameters.set_no_context(true);
        parameters.set_no_timestamps(true);
        parameters.set_print_progress(false);
        parameters.set_print_realtime(false);
        parameters.set_print_special(false);
        parameters.set_print_timestamps(false);
        parameters.set_suppress_blank(true);
        parameters.set_suppress_nst(true);
        parameters.set_n_threads(
            std::thread::available_parallelism()
                .map(|n| n.get().clamp(1, 8) as i32)
                .unwrap_or(2),
        );
        let abort = controls.abort.clone();
        let started = Instant::now();
        parameters.set_abort_callback_safe(move || {
            abort.load(Ordering::Acquire) || started.elapsed() > Duration::from_secs(90)
        });
        let result = state.full(parameters, &samples);
        // Drop the volatile payload immediately after inference; it is never serialized.
        drop(samples);
        if controls.abort.load(Ordering::Acquire) {
            break;
        }
        result.map_err(|_| {
            AppError::new(
                "transcription_failed",
                "Speech processing failed or exceeded its time limit. Try a smaller model.",
            )
        })?;
        let mut text = String::new();
        for segment in state.as_iter() {
            // A segment boundary can split a multibyte character; keep the session going.
            let piece = segment.to_str_lossy().map_err(|_| {
                AppError::new(
                    "transcription_failed",
                    "The speech model returned invalid text.",
                )
            })?;
            text.push_str(&piece);
        }
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let note = core.with_store(|store| {
            let mut note = store.note(note_id)?;
            if !note.text.is_empty() {
                note.text.push('\n');
            }
            note.text.push_str(text);
            note.ai_text.clear();
            note.ai_source = None;
            let revision = note.revision;
            store.update_note(note, revision)
        })?;
        let _ = app.emit_to("main", "support:note", &note);
    }
    Ok(())
}

pub fn toggle_from_desktop(app: &tauri::AppHandle) {
    let core = app.state::<Arc<AppCore>>().inner().clone();
    if core.recorder.snapshot().is_active() {
        core.recorder.stop(false);
        return;
    }
    match Recorder::start(core.clone(), app.clone(), None) {
        Ok(_) => {}
        Err(error) => {
            core.recorder
                .publish(app, |snapshot| snapshot.error = Some(error));
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recorder_starts_idle() {
        let recorder = Recorder::new();
        assert!(!recorder.snapshot().is_active());
        recorder.stop(false);
        assert!(!recorder.snapshot().is_active());
    }
    #[test]
    fn only_a_session_that_captured_audio_marks_its_note() {
        let error = AppError::new("microphone", "Synthetic failure.");
        let prior = || Some("audio_overflow".to_owned());
        assert_eq!(closing_warning(false, Some(&error), None), None);
        assert_eq!(closing_warning(false, Some(&error), prior()), prior());
        assert_eq!(
            closing_warning(true, Some(&error), prior()).as_deref(),
            Some("microphone")
        );
        assert_eq!(closing_warning(true, None, prior()), prior());
    }
    #[test]
    fn only_a_completed_recording_keeps_a_blank_note() {
        let error = AppError::new("microphone", "Synthetic failure.");
        assert!(keeps_blank_note(true, None));
        // Stopped while the speech model was still loading.
        assert!(!keeps_blank_note(false, None));
        assert!(!keeps_blank_note(false, Some(&error)));
        assert!(!keeps_blank_note(true, Some(&error)));
    }
    #[test]
    fn full_queue_returns_explicit_backpressure() {
        let (sender, _receiver) = mpsc::sync_channel(1);
        send_segment(&sender, vec![0.0; 320]).unwrap();
        assert_eq!(
            send_segment(&sender, vec![0.0; 320]).unwrap_err().code,
            "audio_backpressure"
        );
    }
}
