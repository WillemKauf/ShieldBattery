//! Debug-only replay prefix: starts a live game in the state a replay shows at a chosen frame, by
//! initializing it with the replay's seed and running the replay's recorded commands for every frame
//! before that one. BW is deterministic, so a game initialized like the replay's and given the same
//! commands reproduces it frame for frame; from the chosen frame on, the game is played live.
//!
//! Set `SB_REPLAY_PREFIX` to the path of a `.rep` file and `SB_REPLAY_PREFIX_FRAME` to the frame
//! the live game takes over at. The lobby must be set up like the replay's game (map, slots, races,
//! computers) for the commands to mean the same thing: the player tables are logged at the first
//! step for comparing. Replay playback ignores both variables.
//!
//! The local player's own commands, other than the turn's sync, are dropped until the prefix ends,
//! so input during it doesn't change the game the replay is reproduced into.

use std::borrow::Cow;
use std::ffi::OsString;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use crate::bw::commands;
use crate::bw::{self, Bw};
use crate::bw_scr::BwScr;
use crate::game_thread;
use crate::replay_file::{self, ReplayFile};

const PATH_VARIABLE: &str = "SB_REPLAY_PREFIX";
const FRAME_VARIABLE: &str = "SB_REPLAY_PREFIX_FRAME";

struct Prefix {
    file: ReplayFile,
    /// The first frame the live game plays on its own.
    end_frame: u32,
}

static PREFIX: OnceLock<Option<Prefix>> = OnceLock::new();
/// How far into the replay's command data the prefix has run.
static POSITION: AtomicUsize = AtomicUsize::new(0);
/// Set while the prefix's commands are being run, which tells them apart from the local player's.
static RUNNING_COMMANDS: AtomicBool = AtomicBool::new(false);
static LOGGED_PLAYERS: AtomicBool = AtomicBool::new(false);
static FINISHED: AtomicBool = AtomicBool::new(false);

fn prefix() -> Option<&'static Prefix> {
    if game_thread::is_replay() {
        return None;
    }
    PREFIX.get_or_init(load).as_ref()
}

fn load() -> Option<Prefix> {
    let path = std::env::var_os(PATH_VARIABLE)?;
    let end_frame = match std::env::var(FRAME_VARIABLE).ok().map(|x| x.parse::<u32>()) {
        Some(Ok(frame)) => frame,
        _ => {
            error!("Replay prefix: {PATH_VARIABLE} is set but {FRAME_VARIABLE} isn't a frame");
            return None;
        }
    };
    match read(&path) {
        Ok(file) => {
            info!(
                "Replay prefix: {path:?} runs to frame {end_frame}, seed {:#x}, {} command bytes",
                file.seed(),
                file.commands.len(),
            );
            Some(Prefix { file, end_frame })
        }
        Err(e) => {
            error!("Replay prefix: can't read {path:?}: {e}");
            None
        }
    }
}

fn read(path: &OsString) -> Result<ReplayFile, String> {
    let data = std::fs::read(path).map_err(|e| e.to_string())?;
    replay_file::read(&data).map_err(|e| e.to_string())
}

/// The seed to initialize the game with: the replay's while a prefix is set, otherwise `seed`.
pub fn seed(seed: u32) -> u32 {
    match prefix() {
        Some(prefix) => {
            let replay_seed = prefix.file.seed();
            info!("Replay prefix: seeding the game with {replay_seed:#x} in place of {seed:#x}");
            replay_seed
        }
        None => seed,
    }
}

/// Runs the replay's commands for the frame the coming logic step simulates, at the point of the
/// step where replay playback runs them: before the game logic, and before the sync probe reads
/// the frame's state.
pub unsafe fn before_logic_step(bw: &BwScr) {
    unsafe {
        let Some(prefix) = prefix() else {
            return;
        };
        let game = bw.game();
        if game.is_null() {
            return;
        }
        if !LOGGED_PLAYERS.swap(true, Ordering::Relaxed) {
            log_players(bw, &prefix.file);
        }
        let frame = (*game).frame_count;
        if frame >= prefix.end_frame {
            if !FINISHED.swap(true, Ordering::Relaxed) {
                info!("Replay prefix: reached frame {frame}, the game is live from here");
            }
            return;
        }
        let command_lengths = bw.game_command_lengths();
        let start = POSITION.load(Ordering::Relaxed);
        let mut data = prefix.file.commands.get(start..).unwrap_or(&[]);
        RUNNING_COMMANDS.store(true, Ordering::Relaxed);
        while let Some((mut frame_data, rest)) = game_thread::replay_next_frame(data) {
            if frame_data.frame > frame {
                break;
            }
            data = rest;
            while let Some((storm_player, command)) = frame_data.next_command(command_lengths) {
                bw.run_recorded_commands(command, storm_player, 0);
            }
        }
        RUNNING_COMMANDS.store(false, Ordering::Relaxed);
        POSITION.store(prefix.file.commands.len() - data.len(), Ordering::Relaxed);
    }
}

/// The commands `process_game_commands` is to run from `commands`, which a live game's turn
/// handed it: all of them, unless the prefix is still running and they aren't its own, in which
/// case only the sync and no-op commands that keep the turn valid.
pub fn live_commands<'a>(
    commands: Cow<'a, [u8]>,
    are_recorded_replay_commands: u32,
    command_lengths: &[u32],
) -> Cow<'a, [u8]> {
    if are_recorded_replay_commands != 0
        || RUNNING_COMMANDS.load(Ordering::Relaxed)
        || FINISHED.load(Ordering::Relaxed)
        || prefix().is_none()
    {
        return commands;
    }
    let keeps_turn_valid = |command: &[u8]| {
        matches!(
            command.first(),
            Some(&commands::id::SYNC) | Some(&commands::id::NOP)
        )
    };
    if commands::iter_commands(&commands, command_lengths).all(keeps_turn_valid) {
        return commands;
    }
    let kept = commands::iter_commands(&commands, command_lengths)
        .filter(|command| keeps_turn_valid(command))
        .flatten()
        .copied()
        .collect::<Vec<u8>>();
    debug!(
        "Replay prefix: dropped {} bytes of live commands",
        commands.len() - kept.len()
    );
    Cow::Owned(kept)
}

unsafe fn log_players(bw: &BwScr, file: &ReplayFile) {
    unsafe {
        let header = file.header();
        let replay_players = header.players;
        let live_players = bw.players();
        for (i, recorded) in replay_players.iter().enumerate() {
            let live = &*live_players.add(i);
            info!(
                "Replay prefix: slot {i}: replay {}, live {}",
                describe(recorded),
                describe(live),
            );
        }
        let storm_ids = replay_players
            .iter()
            .map(|player| player.storm_id)
            .filter(|&id| id < bw::MAX_STORM_PLAYERS as u32)
            .collect::<Vec<_>>();
        for storm_id in storm_ids {
            let in_live = (0..12).any(|i| (*live_players.add(i)).storm_id == storm_id);
            if !in_live {
                warn!(
                    "Replay prefix: the replay's storm player {storm_id} has no slot in this game; \
                     its commands will be skipped"
                );
            }
        }
    }
}

fn describe(player: &bw::Player) -> String {
    let name_length = player
        .name
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(player.name.len());
    format!(
        "id {} storm {} type {} race {} team {} {:?}",
        player.id,
        player.storm_id as i32,
        player.player_type,
        player.race,
        player.team,
        String::from_utf8_lossy(&player.name[..name_length]),
    )
}
