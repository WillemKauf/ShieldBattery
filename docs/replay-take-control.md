# Taking control of a game from a replay

Design notes and a work plan for letting players jump from a replay into a live game at any frame,
as StarCraft II allows: watch a replay (alone or together), pause at a moment, and play on from
there with each person controlling a player of their choice.

This document is a handoff. It records what has been established by reading the code, what has
not been tested yet, and the first experiment to run. Read the repo's `AGENTS.md` and
`game/AGENTS.md` before working on it.

## Status

- Phase 0's DLL side is written: `game/src/replay_file.rs` reads a `.rep` file, and
  `game/src/replay_prefix.rs` runs a replay's commands as the prefix of a live game.
- **Phase 0 passed once** (x64 debug DLL, Challenger, Terran human against a Zerg computer). The
  recorded game ran 2356 frames with selections, right-click orders, a stop and SCV training
  between frames 429 and 2172. A live game prefixed to frame 2000 logged the same `Sync probe:`
  lines as the replay at every probe frame from 0 to 1920; at 2160 they differed only because the
  original's SCV training at frame 2134 came after the prefix. The player tables matched slot for
  slot. The local player's automatic commands during the prefix (two 82-byte blocks) were dropped.
  Not covered yet: longer games, x86, players who leave during the prefix, and more than one human.
- The replay file layout below was checked against 51 SC:R replays (32 of them ShieldBattery
  games): every one parses to its last byte with it.
- **Phase 1 works end to end** (x64 debug DLL, the same Challenger replay). The replay inspector's
  menu has "Take control…", whose dialog picks a human player and a time. Starting it launches a
  live game that fast-forwards through the replay's commands to that frame (1152 frames took about
  0.4 s) and hands the player over. Its `Sync probe:` lines matched the replay's at every probe
  frame from 0 to 1200, and an SCV ordered after the handover trained. How it fits together:
  - The client launches the game locally through `activeGameSetConfig`, like a replay, with
    `setup.replayPrefix` (`path`, `frame`, `playerId`). The server never hears of it: there's no
    game record, no status report (`ReportedGameStatus.isLocalOnly`), no result and no replay
    upload, so it can't count for rankings or match history.
  - The client lays the slots out in the original lobby's order from its game record, with the
    user in the slot taken over and everyone else as lobby computers; BW starts the game from that
    layout like the original did, so random races and computer names come out the same. The DLL
    then seats the replay's other humans back as humans (with no client, so they idle) and swaps
    storm ids so the user is storm id 0.
  - While the prefix runs, the game uses the replay's logic version and disabled fixes from its
    Sbat section, and writes them to its own replay.
  - Not covered yet: taking over a player whose storm id isn't 0 (needs a replay with two humans
    and its game record locally), replays of games played on another machine's database, and
    leaves in the prefix (skipped, so the leaver stays in and idles).
- **Taking control from inside a replay works** (same replay). In a ShieldBattery replay the game
  menu (F10) has a "Play as <name> from here" button for each of its human players. The overlay
  sends `/game/takeControl` with the frame the replay is at; the app adds the replay's path and
  passes it to the client (`activeGameTakeControl`), which loads the game record if it has to,
  closes the replay and starts the take-control game at that frame. Its probes matched the
  replay's at every probe frame up to the takeover at 2356.
- **The game looks like the replay did when it goes live.** It shows the colors the replay
  recorded (its `CCLR` section) rather than drawing its own, its view opens centered where the
  replay's was when taken over from the game menu, and the replay's chat isn't re-run. Its game id
  is a UUID, so its own replay gets a ShieldBattery section. Probes still matched up to a takeover
  at 1955.
- **Phase 2 works end to end** (two dev clients, the same Challenger replay, a private lobby game
  the second user wasn't in). "Watch together" in the replay inspector's menu and in a game's
  context menu starts a session and the host's replay; "Invite to watch replay" in a user's context
  menu sends an invite notification, and accepting it downloads and starts the replay where the
  session is. A seek back, a pause and a resume made in either copy reached the other (both stopped
  at 0:38 with identical stats, then played on within a second of each other), and closing the
  host's replay ended the session and told the other watcher. How it fits together:
  - The server keeps sessions in memory (`server/lib/replays/replay-watch-service.ts`) and relays
    playback over `/replay-watch/:sessionId` (`common/replay-watch.ts`). Being a member grants
    access to the game's replay, so a private game's replay can be shared with whoever is invited.
  - Each copy reports what its viewer does to playback, and the host's copy reports where it is
    every two seconds (`game/src/replay_sync.rs`, `/game/replayPlayback`). The client shares
    changes and the host's position (`client/replays/replay-watch.ts`); what comes back from the
    others is sent to the game (`replaySync`), which matches pause and speed and seeks when it has
    drifted more than about 1.5 s of playback, or to the exact frame for a seek.
  - Not covered yet: choosing the session's frame to take control from together (phase 3), and
    joining a session from anywhere but the invite.
- Next step: [phase 3](#phases), multiplayer take-control.

## Phases

0. **Determinism experiment** (debug-only, DLL only): prove a fresh live game, initialized like the
   original and fed the replay's commands for frames `0..N`, reaches the exact state the replay
   shows at frame `N`. Everything else depends on this.
1. **Solo take-control**: from a replay of a ShieldBattery game, take over one player at the current
   frame and play on against computers. No networking.
2. **Synchronized watching**: several people watch the same replay in step (play, pause, seek,
   speed shared through the server). Useful alone, and it provides the session, the invite flow
   and the agreed frame that multiplayer take-control needs.
3. **Multiplayer take-control**: from a synchronized session, everyone launches one networked game
   that fast-forwards to the agreed frame, each person controlling the player they chose.

Phase 2 can start in parallel with phase 0, but the order of 1 and 3 depends on phase 0's result.

## Findings

### The approach: re-simulate, don't transfer state

A rollback snapshot (`game/src/rollback/snapshot.rs`) can't be sent from one process to another:
the ranges it copies hold heap pointers that are only valid in the process that took them ("no
pointer rewriting" in `game/src/rollback/mod.rs`). BW is deterministic, so instead every client
starts a new live game with the original game's initialization and locally simulates frames
`0..N` with the replay's recorded commands. All clients reach the same state without exchanging
any of it.

### The seed is already controlled by ShieldBattery

- The server picks every game's seed (`generateSeed` in `server/lib/games/game-loader.ts`) and
  stores it on the game's config (`seed` in `common/games/configuration.ts`).
- The DLL receives it in its setup (`seed` in `game/src/app_messages.rs`) and forces it into the
  game at start: `do_lobby_game_init(seed)` in `game/src/bw_scr.rs`, called from the `StartGame`
  handler in `game/src/game_thread.rs`.
- `log_unseeded_replay_recording` in `game/src/game_thread.rs` warns when a saved replay's header
  doesn't carry the setup's seed.
- The `rng_seed` global is already resolved through samase_scarf (`game/src/bw_scr/init.rs`), so
  no new binary analysis is needed for the seed.

### The rest of the initialization is built by the DLL

`setup_slots` in `game/src/game_state.rs` writes BW's player table directly from the server's
setup: slot order, race (random races are resolved by BW from the seed), team, player type and
storm id. The server keeps the original game's config, so for a ShieldBattery game the original
initialization can be recreated exactly. Player names don't affect the simulation.

### Live games and their replays already agree frame for frame

- `game/src/rollback/desync_evidence.rs` relies on it: confirmed live state "plain replay playback
  reproduces frame for frame".
- `step_game_logic_hook` in `game/src/bw_scr.rs` logs a `Sync probe:` line every 240 frames
  (`SYNC_PROBE_INTERVAL`) in live games and replay playback alike, in one format, so a live
  game's log and its replay's log can be diffed directly. The probe holds RNG words, resources,
  the trigger timer and the component state hashes (`game/src/rollback/state_hash.rs`).
- That is the check for phase 0: diff the probe lines of the prefixed live game against the
  original replay's.

### Running recorded commands is already implemented

- Replay playback reads the command stream in `step_replay_commands` (`game/src/game_thread.rs`),
  a reimplementation of BW's replay command step. The stream is a sequence of
  `u32 frame, u8 length, { u8 storm_player, u8 cmd[] }[length]` blocks; a frame with many
  commands can span several blocks with the same frame number. `replay_next_frame` and
  `next_command` parse it, using `game_command_lengths`.
- Each command runs through `process_replay_commands(command, storm_player)` in
  `game/src/bw_scr.rs`, which sets `command_user`/`unique_command_user` for that player, enables
  the RNG and calls BW's `process_game_commands` with `1` (already recorded) as its third
  argument. It also restores the trigger pass a leave forces.
- `process_injected_game_command` (same file) is the variant for commands made during a live game;
  its third argument `0` makes BW append the command to the replay being recorded. Use `0` for the
  prefix commands so the new game's own replay contains them.

### Turns and steps in netcode v2

Every simulation step takes exactly one turn from every slot still in the game, so a slot's k-th
turn is used by step k on every client (`game/src/netcode_v2/input_table.rs`). A turn's payload is a
list of game commands. A replay records commands by the frame they ran on, so the commands the
replay has for frame k are what that player's turn for step k must hold.

### Replay files are not readable from Rust yet

- The DLL only parses ShieldBattery's own replay section (`parse_shieldbattery_data` in
  `game/src/replay.rs`). In a live game BW has no replay loaded, so the DLL must read the `.rep`
  file itself.
- The app parses replays with `@shieldbattery/broodrep`, a WASM package
  (`app/replay-library/replay-parser.ts`). It isn't on crates.io, and its exports
  (0.6.0) only return commands parsed into objects, not the raw command bytes BW needs to run them
  again, so the game crate decodes the file itself (`game/src/replay_file.rs`).
- SC:R replays (`seRS`) are a series of sections, each a `u32` checksum, a `u32` chunk count and
  chunks of `u32` length plus data. A chunk holds up to `0x2000` bytes of the section's data and is
  zlib-compressed when that made it shorter, stored raw otherwise; so a chunk shorter than the data
  it should hold is compressed. In order: the replay id section (`seRS`); a raw `u32` holding the
  file offset of the first named section; the header (`bw::ReplayHeader` in `game/src/bw.rs`,
  `0x279` bytes); a 4-byte section with the command data's length, then the command data; the same
  for the map; the players' names (`0x300` bytes); then named sections to the end of the file, each
  a `u32` id, a `u32` length and that many bytes. Most named sections (`SKIN`, `LMTS`, `BFIX`,
  `CCLR`, `GCFG`) hold a section as above; ShieldBattery's `Sbat` holds its data raw. Pre-1.18
  replays use PKWare implode instead of zlib and are left unsupported.
- The header's `save_data_command[1..5]` holds the seed (see `log_unseeded_replay_recording`), and
  `players` holds the slot table with storm ids, which maps the stream's `storm_player` bytes to
  slots.

## Phase 0: the determinism experiment

Goal: a fresh live game, prefixed with a replay's commands for frames `0..N`, logs the same
`Sync probe:` lines as the replay for every probe frame up to `N`.

Use a ShieldBattery game with **one human against computers** (melee, non-UMS map). Such a game
has no network session, so no netcode changes are needed.

1. **Get a replay.** Play a short game against one or two computers (`verify-app` skill:
   `sb-app.mjs lobby <N> --computers 1 --start`), issue some commands, leave after a few minutes.
   Keep its replay and note the lobby setup exactly (map, slot order, races, computers).
2. **Record the reference.** Play that replay to past frame `N` and keep its game log's
   `Sync probe:` lines (`%APPDATA%\ShieldBattery-Local\logs\game-<session>.0.log`).
3. **Add a debug-only prefix mode to the DLL** (behind `#[cfg(debug_assertions)]` and an environment
   variable, for example `SB_REPLAY_PREFIX=<path to .rep>` and `SB_REPLAY_PREFIX_FRAME=<N>`):
   - Read the replay file, decode the header and the command stream.
   - Use the replay header's seed in place of the setup's seed in `do_lobby_game_init`.
   - After `setup_slots`, log the live player table next to the header's `players`, so any
     mismatch in slot order, race, type or team shows up at once.
   - For each step while the frame is below `N`, run that frame's recorded commands through BW's
     command processor (same mechanics as `process_replay_commands`, third argument `0`), mapping
     the replay's storm ids to the live game's through the slot tables. Ignore the local player's
     live input during the prefix. Where in the step the commands must run is the main thing to
     get right: they have to run where BW processes turns, before the logic step, matching
     `step_replay_commands`. Check where that hook sits relative to `step_game_logic_hook`.
   - Running the prefix at normal game speed is fine for this experiment; fast-forwarding comes
     later.
4. **Launch the same lobby setup** with the environment variables set and the debug DLL
   (`node game/gates.mjs --only build`), and let it run past `N`.
5. **Diff the probes.** Every `Sync probe:` line up to frame `N` must match the replay's exactly.
   After `N` the game is live, so later lines are expected to differ once the player acts.

If they match, phase 1 is mostly UI and plumbing. If they don't, the first differing component in
the probe (`rng`, resources, `trigger_timer`, or a hash component) shows where to look. The
`write_requested_unit_table` debug hooks in `desync_evidence.rs` can dump full unit tables at a
frame on both sides for a closer diff.

## Known risks and open questions

- **Command order within a frame.** BW runs players' turns in storm-id order. If new humans sit in
  different storm slots than the original players, two commands of the same frame can run in a
  different order. Either seat people in the original slots or run the prefix frames in the
  replay's recorded order (which the experiment does).
- **Netcode starting at step N** (phase 3). Relays and the input table count turns from 0. Each
  client can map relay turn `t` to step `N + t`, since every client applies the same offset. Hash
  reports, the rollback engine's first snapshot and pacing all need to start from `N`.
- **Players nobody takes over.** After `N` their slots have no client. Something must send them
  empty turns, or they leave at `N`. Leaving changes the game (a melee player who leaves is
  defeated), so idle is the safer default. Computers that were computers stay computers.
- **Replays of other games.** Only ShieldBattery games have a stored config. Others would need
  their initialization rebuilt from the replay header.
- **UMS maps** are out of scope: triggers can change state outside what the snapshot and hash
  cover, and replay seeking already refuses them.
- **Rankings.** Games started from a replay must not count for ranking, MMR or match history
  results. Solo take-control games never reach the server; networked ones (phase 3) will need their
  own game source/type there.
- **Fast-forward speed.** Long games need the prefix to run without rendering; `game/src/replay_seek.rs`
  shows how replay seeking batches BW's own fast-forward within a time budget.

## Working conventions for this branch

- Follow `AGENTS.md` and `game/AGENTS.md`: build with `game\build.bat` or `node game/gates.mjs`,
  keep both architectures working, never add binary analysis to this repo, and keep comments free
  of references to documents like this one.
- Commit messages: one short imperative subject line ending with a period, a short body only when
  needed, and no `Co-Authored-By` or other AI attribution trailers.
- Push to the fork at `github.com/WillemKauf/ShieldBattery`, not to `ShieldBattery/ShieldBattery`.
