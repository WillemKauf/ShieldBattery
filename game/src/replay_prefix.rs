//! Taking control of a replay: starts a live game in the state a replay shows at a chosen frame, by
//! initializing it with the replay's seed and player table and running the replay's recorded
//! commands for every frame before that one. BW is deterministic, so a game initialized like the
//! replay's and given the same commands reproduces it frame for frame; from the chosen frame on,
//! the local user plays the player they took over, and the other players stand idle.
//!
//! Only a solo game (no other users) can take control: the players the local user doesn't take
//! over are seated as humans with no one behind them, which no network session could carry.
//!
//! The prefix is simulated as fast as the game can step, a time budget at a time, with the game
//! drawing in between. The local player's own commands, other than the turn's sync, are dropped
//! until the prefix ends, so input during it doesn't change the game the replay is reproduced into.

use std::borrow::Cow;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use crate::app_messages::{MapPoint, ReplayPrefixSetup};
use crate::bw::commands;
use crate::bw::players::StormPlayerId;
use crate::bw::{self, Bw};
use crate::bw_scr::BwScr;
use crate::game_thread;
use crate::replay::{self, SbatReplayData};
use crate::replay_file::{self, ReplayFile};

/// Time spent simulating the prefix per call of the game's logic step, before the game loop draws
/// and handles input again.
const FAST_FORWARD_BUDGET: Duration = Duration::from_millis(100);

/// The storm id of the local user in a solo game.
const LOCAL_STORM_ID: u32 = 0;

struct Prefix {
    file: ReplayFile,
    /// The first frame the live game plays on its own.
    end_frame: u32,
    /// The live storm id each of the replay's storm ids is seated at, indexed by the replay's.
    storm_ids: [u32; bw::MAX_STORM_PLAYERS],
    /// The replay's ShieldBattery section, for a replay of a ShieldBattery game.
    shieldbattery: Option<SbatReplayData>,
    /// Where to center the view once the game is live.
    look_at: Option<MapPoint>,
}

static PREFIX: OnceLock<Option<Prefix>> = OnceLock::new();
/// How far into the replay's command data the prefix has run.
static POSITION: AtomicUsize = AtomicUsize::new(0);
/// Set while the prefix's commands are being run, which tells them apart from the local player's.
static RUNNING_COMMANDS: AtomicBool = AtomicBool::new(false);
static LOGGED_PLAYERS: AtomicBool = AtomicBool::new(false);
static FINISHED: AtomicBool = AtomicBool::new(false);

/// Reads the replay a game's setup takes control of. Called once per game process, before the
/// game is initialized.
pub fn configure(setup: Option<&ReplayPrefixSetup>) -> Result<(), String> {
    let prefix = setup.map(load).transpose()?;
    if PREFIX.set(prefix).is_err() {
        return Err("a replay prefix was already configured".into());
    }
    Ok(())
}

fn load(setup: &ReplayPrefixSetup) -> Result<Prefix, String> {
    let data = std::fs::read(&setup.path)
        .map_err(|e| format!("can't read replay {:?}: {e}", setup.path))?;
    let file =
        replay_file::read(&data).map_err(|e| format!("can't read replay {:?}: {e}", setup.path))?;
    let storm_ids = seat_storm_ids(&file.players(), setup.player_id)?;
    let shieldbattery = match file.shieldbattery.as_deref() {
        Some(data) => Some(
            replay::parse_shieldbattery_data(data)
                .ok_or("the replay's ShieldBattery section can't be read")?,
        ),
        None => None,
    };
    info!(
        "Replay prefix: {:?} runs to frame {}, player {} takes control, seed {:#x}, {} command \
         bytes",
        setup.path,
        setup.frame,
        setup.player_id,
        file.seed(),
        file.commands.len(),
    );
    Ok(Prefix {
        file,
        end_frame: setup.frame,
        storm_ids,
        shieldbattery,
        look_at: setup.look_at,
    })
}

/// Maps the replay's storm ids to the live game's: the player taken over gets the local storm id,
/// and whoever held that in the replay gets theirs. Everyone else keeps their own.
fn seat_storm_ids(
    players: &[bw::Player],
    player_id: u8,
) -> Result<[u32; bw::MAX_STORM_PLAYERS], String> {
    let player = players
        .get(player_id as usize)
        .filter(|player| player.player_type == bw::PLAYER_TYPE_HUMAN)
        .ok_or_else(|| format!("player {player_id} isn't a human player of the replay"))?;
    let taken_over = player.storm_id;
    if taken_over >= bw::MAX_STORM_PLAYERS as u32 {
        return Err(format!(
            "player {player_id} has no storm id in the replay ({taken_over})"
        ));
    }
    let mut storm_ids = [0; bw::MAX_STORM_PLAYERS];
    for (replay, live) in storm_ids.iter_mut().enumerate() {
        let replay = replay as u32;
        *live = if replay == taken_over {
            LOCAL_STORM_ID
        } else if replay == LOCAL_STORM_ID {
            taken_over
        } else {
            replay
        };
    }
    Ok(storm_ids)
}

fn prefix() -> Option<&'static Prefix> {
    if game_thread::is_replay() {
        return None;
    }
    PREFIX.get().and_then(|prefix| prefix.as_ref())
}

/// Whether this game takes control of a replay.
pub fn is_active() -> bool {
    prefix().is_some()
}

/// The colors the replay this game takes control of showed its players in, so that the game shows
/// them the same.
pub fn colors() -> Option<&'static bw::RgbColors> {
    prefix().and_then(|prefix| prefix.file.colors.as_ref())
}

/// The ShieldBattery section of the replay this game takes control of, which says which game logic
/// fixes the game has to play with to reproduce it.
pub fn shieldbattery_data() -> Option<&'static SbatReplayData> {
    prefix().and_then(|prefix| prefix.shieldbattery.as_ref())
}

/// The seed to initialize the game with: the replay's when taking control of one, otherwise
/// `seed`.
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

/// Seats the replay's human players no one takes over in the player table the game's setup laid
/// out. Has to run before BW builds its storm id maps from the table.
///
/// The setup lays the table out as the original game's lobby had it, before BW started the game
/// from it (resolving random races, naming computers), with the local user in the player they take
/// over and the other players as lobby computers. BW keeps each player in its slot as it starts the
/// game, so slot `i` of the table is player `i` of the replay. Only the replay's other humans
/// differ: they are seated as humans with the storm ids their commands are run as, so they aren't
/// computers that would play on their own.
pub unsafe fn seat_players(bw: &BwScr) {
    unsafe {
        let Some(prefix) = prefix() else {
            return;
        };
        let players = bw.players();
        for (i, recorded) in prefix.file.players().iter().enumerate() {
            if recorded.player_type != bw::PLAYER_TYPE_HUMAN {
                continue;
            }
            let Some(&storm_id) = prefix.storm_ids.get(recorded.storm_id as usize) else {
                continue;
            };
            let player = &mut *players.add(i);
            if storm_id == LOCAL_STORM_ID {
                if player.storm_id != LOCAL_STORM_ID {
                    warn!(
                        "Replay prefix: the local user is seated in slot {i} with storm id {}",
                        player.storm_id as i32
                    );
                }
                continue;
            }
            player.player_type = bw::PLAYER_TYPE_HUMAN;
            player.storm_id = storm_id;
            bw.set_player_name(i as u8, &player_name(recorded));
        }
    }
}

/// Whether the coming logic step is part of the prefix and isn't its last, so the step after it
/// can follow right away rather than at game speed.
pub unsafe fn fast_forwarding(bw: &BwScr) -> bool {
    unsafe {
        let Some(prefix) = prefix() else {
            return false;
        };
        let game = bw.game();
        !game.is_null() && (*game).frame_count.saturating_add(1) < prefix.end_frame
    }
}

/// Runs `step` for as long as the prefix is fast-forwarding, up to the time budget, keeping the
/// game loop's pacing where it was so it doesn't wait out the frames simulated here. `ret` is what
/// the step the game loop asked for returned.
pub unsafe fn fast_forward(bw: &BwScr, mut step: impl FnMut() -> usize, mut ret: usize) -> usize {
    unsafe {
        if !fast_forwarding(bw) {
            return ret;
        }
        let paced_tick = bw.rollback_next_game_step_tick();
        let deadline = Instant::now() + FAST_FORWARD_BUDGET;
        while fast_forwarding(bw) && Instant::now() < deadline {
            ret = step();
        }
        bw.rollback_set_next_game_step_tick(paced_tick);
        ret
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
                if let Some(point) = prefix.look_at {
                    bw.center_screen(&bw::Point {
                        x: point.x as i16,
                        y: point.y as i16,
                    });
                }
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
                if command.first() == Some(&commands::id::CHAT) {
                    // Chat changes nothing in the game, and what was said before the take-over
                    // isn't said in this game.
                    continue;
                }
                if command.first() == Some(&commands::id::LEAVE_GAME) {
                    // The player left the original game here. They stay in this one, idle like
                    // every player no one takes over.
                    info!(
                        "Replay prefix: skipping storm player {}'s leave at {frame}",
                        storm_player.0
                    );
                    continue;
                }
                let storm_player = prefix
                    .storm_ids
                    .get(usize::from(storm_player.0))
                    .map_or(storm_player, |&live| StormPlayerId(live as u8));
                bw.run_recorded_commands(command, storm_player, 0);
            }
        }
        RUNNING_COMMANDS.store(false, Ordering::Relaxed);
        POSITION.store(prefix.file.commands.len() - data.len(), Ordering::Relaxed);
    }
}

/// The commands `process_game_commands` is to run from `commands`, which a live game's turn
/// handed it: all of them, unless the prefix is still running and they aren't its own, in which
/// case only the sync and no-op commands that keep the turn valid, and chat, which changes nothing
/// in the game (the game's own notice for the replay it records is chat sent as it starts).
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
            Some(&commands::id::SYNC) | Some(&commands::id::NOP) | Some(&commands::id::CHAT)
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
        let live_players = bw.players();
        for (i, recorded) in file.players().iter().enumerate() {
            let live = &*live_players.add(i);
            info!(
                "Replay prefix: slot {i}: replay {}, live {}",
                describe(recorded),
                describe(live),
            );
        }
    }
}

fn player_name(player: &bw::Player) -> String {
    let length = player
        .name
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(player.name.len());
    String::from_utf8_lossy(&player.name[..length]).into_owned()
}

fn describe(player: &bw::Player) -> String {
    format!(
        "id {} storm {} type {} race {} team {} {:?}",
        player.id,
        player.storm_id as i32,
        player.player_type,
        player.race,
        player.team,
        player_name(player),
    )
}

#[cfg(test)]
mod test {
    use super::*;

    fn player(storm_id: u32, player_type: u8) -> bw::Player {
        bw::Player {
            id: 0,
            storm_id,
            player_type,
            race: 0,
            team: 0,
            name: [0; 25],
        }
    }

    #[test]
    fn seats_the_taken_over_player_at_the_local_storm_id() {
        let mut players = [player(u32::MAX, 0); 12];
        players[0] = player(0, bw::PLAYER_TYPE_HUMAN);
        players[1] = player(1, bw::PLAYER_TYPE_HUMAN);
        players[2] = player(u32::MAX, bw::PLAYER_TYPE_COMPUTER);
        let storm_ids = seat_storm_ids(&players, 1).unwrap();
        assert_eq!(&storm_ids[..3], &[1, 0, 2]);
        let storm_ids = seat_storm_ids(&players, 0).unwrap();
        assert_eq!(&storm_ids[..3], &[0, 1, 2]);
    }

    #[test]
    fn refuses_players_who_arent_human() {
        let mut players = [player(u32::MAX, 0); 12];
        players[0] = player(0, bw::PLAYER_TYPE_HUMAN);
        players[2] = player(u32::MAX, bw::PLAYER_TYPE_COMPUTER);
        assert!(seat_storm_ids(&players, 2).is_err());
        assert!(seat_storm_ids(&players, 5).is_err());
        assert!(seat_storm_ids(&players, 40).is_err());
    }
}
