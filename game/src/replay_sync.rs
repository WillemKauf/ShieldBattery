//! Watching a replay together with others: every watcher plays their own copy of the replay, and
//! the app keeps them playing alike.
//!
//! Each copy reports what its viewer does to playback (play, pause, speed, seek) and, every few
//! seconds, where it is; the app relays those to the other watchers. What the app relays back is a
//! target to match: the same pause and speed, and a frame close enough to it. A copy that has
//! drifted further than a moment of playback from the target seeks to it.
//!
//! None of this runs until the app sends the first target, so a replay watched alone reports
//! nothing.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use byteorder::{ByteOrder, LittleEndian};
use parking_lot::Mutex;

use crate::app_messages::{ReplayPlaybackKind, ReplayPlaybackReport, ReplaySyncTarget};
use crate::bw::{Bw, commands};
use crate::bw_scr::BwScr;
use crate::bw_scr::replay_playback::{PlaybackState, ReplayCommand};
use crate::game_thread::{self, GameThreadMessage};

/// How often the replay reports where it is.
const POSITION_INTERVAL: Duration = Duration::from_secs(2);

/// How far a replay may be from the target, in frames at the normal speed, before it seeks to it:
/// about a second and a half of playback.
const DRIFT_FRAMES: u32 = 36;

static ENABLED: AtomicBool = AtomicBool::new(false);
static TARGET: Mutex<Option<ReplaySyncTarget>> = Mutex::new(None);
static LAST_POSITION: Mutex<Option<Instant>> = Mutex::new(None);

/// Takes the playback the other watchers have as the one to match.
pub fn set_target(target: ReplaySyncTarget) {
    ENABLED.store(true, Ordering::Relaxed);
    *TARGET.lock() = Some(target);
}

/// Matches playback to the latest target and reports where the replay is when it's time to.
/// Runs on the game thread once per drawn frame of a replay.
pub unsafe fn on_frame(bw: &BwScr) {
    unsafe {
        if !ENABLED.load(Ordering::Relaxed) {
            return;
        }
        let game = bw.game();
        if game.is_null() {
            return;
        }
        let frame = (*game).frame_count;
        let state = bw.replay_playback_state();

        let mut target_slot = TARGET.lock();
        if let Some(target) = *target_slot {
            if state.seek_pending {
                // Matched once the seek in flight lands; the target waits until then.
            } else {
                if target.paused != state.paused
                    || target.speed_index != state.speed_index
                    || target.multiplier != state.multiplier
                {
                    bw.send_replay_command(ReplayCommand::Speed {
                        speed_index: target.speed_index,
                        multiplier: target.multiplier,
                        paused: target.paused,
                    });
                }
                let drift = frame.abs_diff(target.frame);
                let allowed = match target.kind {
                    ReplayPlaybackKind::Seek => 1,
                    _ => DRIFT_FRAMES.saturating_mul(target.multiplier.max(1)),
                };
                if drift > allowed {
                    bw.send_replay_command(ReplayCommand::Seek {
                        frame: target.frame,
                    });
                }
                *target_slot = None;
            }
        }
        drop(target_slot);

        let mut last = LAST_POSITION.lock();
        if last.is_none_or(|at| at.elapsed() >= POSITION_INTERVAL) {
            *last = Some(Instant::now());
            report(ReplayPlaybackKind::Position, frame, &state);
        }
    }
}

/// Reports a live playback command the replay is running: whatever its viewer did to playback,
/// or what matching the target did, which the app tells apart.
pub unsafe fn note_command(bw: &BwScr, command: &[u8]) {
    unsafe {
        if !ENABLED.load(Ordering::Relaxed) {
            return;
        }
        let game = bw.game();
        if game.is_null() {
            return;
        }
        match command {
            [commands::id::REPLAY_SPEED, paused, rest @ ..] if rest.len() == 8 => {
                let state = PlaybackState {
                    paused: *paused != 0,
                    speed_index: LittleEndian::read_u32(&rest[..4]),
                    multiplier: LittleEndian::read_u32(&rest[4..]),
                    seek_pending: false,
                };
                report(ReplayPlaybackKind::Change, (*game).frame_count, &state);
            }
            [commands::id::REPLAY_SEEK, rest @ ..] if rest.len() == 4 => {
                note_seek(bw, LittleEndian::read_u32(rest));
            }
            _ => (),
        }
    }
}

/// Reports a seek to `frame` the replay is carrying out.
pub fn note_seek(bw: &BwScr, frame: u32) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let state = bw.replay_playback_state();
    report(ReplayPlaybackKind::Seek, frame, &state);
}

fn report(kind: ReplayPlaybackKind, frame: u32, state: &PlaybackState) {
    game_thread::send_game_msg_to_async(GameThreadMessage::ReplayPlayback(ReplayPlaybackReport {
        kind,
        frame,
        paused: state.paused,
        speed_index: state.speed_index,
        multiplier: state.multiplier,
    }));
}
