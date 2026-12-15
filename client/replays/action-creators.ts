import { nanoid } from 'nanoid'
import { getErrorStack } from '../../common/errors'
import { GameSource } from '../../common/games/configuration'
import { MapPoint, PlayerInfo } from '../../common/games/game-launch-config'
import { GameType } from '../../common/games/game-type'
import { GameReplayInfo } from '../../common/games/games'
import { GetGameResponse } from '../../common/games/games'
import { InGameTakeControlRequest, ReplaySaveOrganize, TypedIpcRenderer } from '../../common/ipc'
import { SlotType } from '../../common/lobbies/slot'
import { filterColorCodes, MapInfoJson } from '../../common/maps'
import { keepsReplaysAlongsideGames } from '../../common/settings/local-settings'
import { apiUrl } from '../../common/urls'
import { SbUser, SelfUserJson } from '../../common/users/sb-user'
import { makeSbUserId, SbUserId } from '../../common/users/sb-user-id'
import { isInParticipatingGame } from '../active-game/game-client-reducer'
import { openDialog, openSimpleDialog } from '../dialogs/action-creators'
import { DialogType } from '../dialogs/dialog-type'
import { ThunkAction } from '../dispatch-registry'
import { watchedReplayAtom } from '../games/game-atoms'
import { readSpoilerFree } from '../games/spoiler-free-setting'
import i18n from '../i18n/i18next'
import { jotaiStore } from '../jotai-store'
import logger from '../logging/logger'
import { abortableThunk, RequestHandlingSpec } from '../network/abortable-thunk'
import { fetchJson, fetchRaw } from '../network/fetch'
import { makeServerUrl } from '../network/server-url'
import { ensureRelationshipsLoaded } from '../social/action-creators'
import { healthChecked } from '../starcraft/health-checked'

const ipcRenderer = new TypedIpcRenderer()

async function setGameConfig(
  replay: { name: string; path: string; startFrame?: number },
  user?: SelfUserJson,
  blockedUsers: SbUserId[] = [],
) {
  const player: PlayerInfo = {
    type: SlotType.Human,
    typeId: 6,
    id: nanoid(),
    teamId: 0,
    userId: user?.id ?? makeSbUserId(0),
  }
  const slots = [player]

  const header = (await ipcRenderer.invoke('replayParseMetadata', replay.path))?.headerData

  const localUser: SbUser = {
    id: user?.id ?? makeSbUserId(0),
    name: user?.name ?? 'ShieldBattery User',
    created: user?.created ?? 0,
  }

  const gameId = await ipcRenderer.invoke('activeGameSetConfig', {
    localUser,
    blockedUsers,
    serverConfig: {
      serverUrl: makeServerUrl(''),
    },
    setup: {
      gameId: nanoid(),
      name: replay.name,
      map: {
        isReplay: true,
        path: replay.path,
        startFrame: replay.startFrame,
        spoilerFree: readSpoilerFree(user?.id ?? 0),
      },
      gameType: GameType.Melee,
      gameSubType: 0,
      slots,
      host: player,
      users: [localUser],
      seed: header?.startTime ?? 0,
    },
    language: i18n.language,
  })
  if (gameId) {
    jotaiStore.set(watchedReplayAtom, {
      gameId,
      mapName: header ? filterColorCodes(header.mapName) : undefined,
    })
  }
  return gameId
}

export function startReplay({
  path,
  name = 'Replay',
  startFrame,
  onStarted,
}: {
  path: string
  name?: string
  /** The frame to seek the replay to as soon as it starts, if not its beginning. */
  startFrame?: number
  /** Called with the replay's game ID once it's been handed to the app to launch. */
  onStarted?: (gameId: string) => void
}): ThunkAction {
  return healthChecked((dispatch, getState) => {
    const { gameClient, settings } = getState()
    if (isInParticipatingGame(gameClient) && !keepsReplaysAlongsideGames(settings.local)) {
      // Only one game runs at a time unless replays are kept alongside other games, and a replay
      // never closes a game the user takes part in.
      dispatch(
        openSimpleDialog(
          i18n.t('replays.loading.inGameTitle', "Can't start replay"),
          settings.local.launchThroughBattleNet
            ? i18n.t(
                'replays.loading.inGameBattleNetBody',
                "Replays can't be started while you're in a game, because games that launch " +
                  'through Battle.net can only run one copy of StarCraft at a time.',
              )
            : i18n.t(
                'replays.loading.inGameBody',
                "Replays can't be started while you're in a game. To watch replays while other " +
                  'games run, turn on "Allow replays to run alongside other games" in the ' +
                  'StarCraft game settings.',
              ),
        ),
      )
      return
    }

    // Relationship state (the block list) resets on reconnect, so ensure it's loaded before reading
    // it — otherwise a replay launched right after a reconnect would hide nothing. Consistent with
    // the game-launch path in active-game/socket-handlers.ts.
    dispatch(
      ensureRelationshipsLoaded(() => {
        const {
          auth: { self },
          relationships,
        } = getState()

        // TODO(2Pac): Use the game loader on the server to register watching a replay, so we can
        // show to other people (like their friends) when a user is watching a replay.
        const blockedUsers = Array.from(relationships.blocks.keys())
        setGameConfig({ path, name, startFrame }, self?.user, blockedUsers).then(
          gameId => {
            if (gameId) {
              onStarted?.(gameId)
              dispatch(openDialog({ type: DialogType.ReplayLoad, initData: { gameId } }))
            }
          },
          err => {
            logger.error(`Error starting replay file [${path}]: ${err?.stack ?? err}`)
            dispatch(
              openSimpleDialog(
                i18n.t('replays.loading.initFailureTitle', 'Error loading replay'),
                i18n.t(
                  'replays.loading.initFailureBody',
                  'The selected replay could not be loaded. It may either be corrupt, or was ' +
                    'created by a version of StarCraft newer than is currently supported.',
                ),
              ),
            )
          },
        )
      }),
    )
  })
}

export function showReplayInfo(filePath: string) {
  return openDialog({ type: DialogType.ReplayInfo, initData: { filePath } })
}

/**
 * Downloads a replay from the server (if not already cached) and starts watching it, from
 * `startFrame` if given.
 */
export function watchReplayFromUrl(
  replayInfo: Omit<GameReplayInfo, 'filename'>,
  gameId: string,
  spec: RequestHandlingSpec,
  startFrame?: number,
): ThunkAction {
  return abortableThunk(spec, async dispatch => {
    const replayPath = await ensureReplayCached(replayInfo, spec.signal)
    if (replayPath) {
      dispatch(startReplay({ path: replayPath, name: `Replay ${gameId}`, startFrame }))
    }
  })
}

/**
 * Returns the path of a server-stored replay in the local replay cache, downloading it into the
 * cache first if it isn't already there.
 */
export async function ensureReplayCached(
  replayInfo: Pick<GameReplayInfo, 'id' | 'url' | 'hash'>,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const cachedPath = await ipcRenderer.invoke('replayStoreGetPath', replayInfo.id, replayInfo.hash)
  if (cachedPath) {
    return cachedPath
  }

  const response = await fetchRaw(replayInfo.url, {
    signal,
    credentials: 'same-origin',
    headers: { Accept: '*/*' },
  })
  if (!response.ok) {
    throw new Error(`Failed to download replay: ${response.status} ${response.statusText}`)
  }
  const data = await response.arrayBuffer()

  return await ipcRenderer.invoke('replayStoreStoreReplay', replayInfo.id, replayInfo.hash, data)
}

/**
 * A destination from the "Save replay" menu. Every destination downloads the replay identically
 * (or reuses what's already indexed/on disk); only the logical organization differs.
 */
export type SaveReplayDestination =
  | { kind: 'library' }
  | { kind: 'bookmarks' }
  | { kind: 'playlist'; playlistId: number; playlistName: string }

/** Result of `saveReplayToLibrary`, rich enough for a caller to build a snackbar and an Undo. */
export interface SaveReplayResult {
  /** True if this game's replay was already present in the local library (indexed or on disk). */
  alreadySaved: boolean
  /** The destination this call saved/organized into. */
  destination: SaveReplayDestination
  /**
   * Whether `destination`'s bookmark/playlist flag actually took effect. Always `true` for
   * `library` (being saved/already-in-the-library is all that destination asks for); for
   * `bookmarks`/`playlist` this can be `false` if the file couldn't be indexed in time to apply it.
   */
  organized: boolean
  /**
   * Reverses this call's effect, when doing so is safe and meaningful: deletes the file for a
   * fresh save (never for a file that already existed on disk before this call), or un-applies the
   * bookmark/playlist flag when the destination newly added one to an already-saved replay.
   * Omitted when there's nothing sensible to undo (picking `library` on an already-saved replay,
   * or a destination whose flag the replay already had -- undoing there would strip state the user
   * had before this call).
   */
  undo?: () => Promise<void>
}

/**
 * Downloads a replay from the server (if not already indexed locally) and saves it into the
 * watched replay library folder, so the local replay library picks it up -- then applies
 * `destination`'s organization (bookmark it, or file it into a playlist). Unlike
 * `watchReplayFromUrl`, this writes into the user-visible watched folder rather than the per-id
 * cache used for playback.
 *
 * When the replay is already indexed, no download/save happens at all: `library` is a no-op
 * (it's already there), while `bookmarks`/`playlist` apply their flag directly via the existing
 * replay's id.
 */
export function saveReplayToLibrary(
  replayInfo: GameReplayInfo,
  destination: SaveReplayDestination,
  spec: RequestHandlingSpec<SaveReplayResult>,
): ThunkAction {
  return abortableThunk(spec, async () => {
    const existingId = await ipcRenderer.invoke('replayLibraryFindByGameId', replayInfo.gameId)
    if (existingId !== undefined) {
      if (destination.kind === 'library') {
        return { alreadySaved: true, destination, organized: true }
      } else if (destination.kind === 'bookmarks') {
        // Only offer undo when the call actually set the flag -- un-bookmarking after a save that
        // was a no-op (the replay was already bookmarked) would strip state the user had before.
        const changed = await ipcRenderer.invoke('replayLibrarySetBookmarked', [existingId], true)
        return {
          alreadySaved: true,
          destination,
          organized: true,
          undo: changed?.length
            ? async () => {
                await ipcRenderer.invoke('replayLibrarySetBookmarked', [existingId], false)
              }
            : undefined,
        }
      } else {
        const added = await ipcRenderer.invoke(
          'replayLibraryAddToPlaylist',
          destination.playlistId,
          [existingId],
        )
        return {
          alreadySaved: true,
          destination,
          organized: true,
          undo: added?.length
            ? async () => {
                await ipcRenderer.invoke(
                  'replayLibraryRemoveFromPlaylist',
                  destination.playlistId,
                  [existingId],
                )
              }
            : undefined,
        }
      }
    }

    const response = await fetchRaw(replayInfo.url, {
      signal: spec.signal,
      credentials: 'same-origin',
      headers: { Accept: '*/*' },
    })
    if (!response.ok) {
      throw new Error(`Failed to download replay: ${response.status} ${response.statusText}`)
    }
    const data = await response.arrayBuffer()

    let organize: ReplaySaveOrganize | undefined
    if (destination.kind === 'bookmarks') {
      organize = { bookmark: true }
    } else if (destination.kind === 'playlist') {
      organize = { playlistId: destination.playlistId }
    }

    const saveResult = await ipcRenderer.invoke(
      'replayLibrarySaveReplay',
      replayInfo.gameId,
      replayInfo.filename,
      replayInfo.hash,
      data,
      organize,
    )
    if (!saveResult) {
      throw new Error('Failed to save replay')
    }

    // The file can already exist on disk while its game id isn't indexed yet (the watcher hasn't
    // caught up, or the index was reset) -- surface that as "already saved" rather than a fresh
    // save, and never delete it on undo (it wasn't this call that created it).
    const {
      path: savedPath,
      alreadyExists,
      replayId,
      organized: flagsApplied,
      organizeChanged,
    } = saveResult
    const organized = destination.kind === 'library' ? true : flagsApplied

    let undo: (() => Promise<void>) | undefined
    if (!alreadyExists) {
      undo = async () => {
        await ipcRenderer.invoke('replayLibraryRemoveSavedReplay', savedPath, replayInfo.hash)
      }
    } else if (organized && organizeChanged && replayId !== undefined) {
      if (destination.kind === 'bookmarks') {
        undo = async () => {
          await ipcRenderer.invoke('replayLibrarySetBookmarked', [replayId], false)
        }
      } else if (destination.kind === 'playlist') {
        const playlistId = destination.playlistId
        undo = async () => {
          await ipcRenderer.invoke('replayLibraryRemoveFromPlaylist', playlistId, [replayId])
        }
      }
    }

    return { alreadySaved: alreadyExists, destination, organized, undo }
  })
}

/** What a game that takes control of a replay starts from. */
export interface TakeControlOfReplayRequest {
  /** The replay file's path. */
  path: string
  /** The ShieldBattery game the replay records, which holds its map and settings. */
  sbGameId: string
  /** The slot of the replay's player the user plays. */
  playerSlot: number
  /** The account that played that player in the original game. */
  sbUserId: SbUserId
  /** The first frame the user plays live. */
  frame: number
  /** The map point to center the view on once the user plays live, if not their start location. */
  lookAt?: MapPoint
}

/**
 * Starts a solo game in the state a replay shows at `frame`, with the user playing one of the
 * replay's players and the others standing idle. The game never reaches the server, so nothing
 * about it counts for results or rankings.
 */
export function takeControlOfReplay(request: TakeControlOfReplayRequest): ThunkAction {
  return healthChecked((dispatch, getState) => {
    const {
      gameClient,
      auth: { self },
      games,
      maps,
    } = getState()
    if (isInParticipatingGame(gameClient)) {
      dispatch(
        openSimpleDialog(
          i18n.t('replays.takeControl.inGameTitle', "Can't take control"),
          i18n.t(
            'replays.takeControl.inGameBody',
            "A replay can't be taken control of while you're in a game.",
          ),
        ),
      )
      return
    }
    if (!self) {
      return
    }

    const localUser: SbUser = {
      id: self.user.id,
      name: self.user.name,
      created: self.user.created,
    }
    const game = games.byId.get(request.sbGameId)
    const map = game ? maps.byId.get(game.mapId) : undefined
    if (!game || !map) {
      return
    }
    // The slots are laid out as the original game's lobby had them (its record keeps their order
    // and the races picked), with the user in the player they take over. BW starts the game from
    // this layout, so it has to be the original's for the game to start like the original did.
    // The game then seats the players no one takes over as the humans they were.
    const slots: PlayerInfo[] = game.config.teams.flatMap((team, teamId) =>
      team.map(player =>
        !player.isComputer && player.id === request.sbUserId
          ? {
              id: nanoid(),
              type: SlotType.Human,
              typeId: 6,
              userId: localUser.id,
              race: player.race,
              teamId,
            }
          : {
              id: nanoid(),
              type: SlotType.Computer,
              typeId: 0,
              race: player.race,
              teamId,
            },
      ),
    )
    const host = slots.find(slot => slot.userId === localUser.id)
    if (!host) {
      return
    }
    const { config } = game
    const extra =
      config.gameSource === GameSource.Lobby ? (config.gameSourceExtra ?? undefined) : undefined

    ipcRenderer
      .invoke('activeGameSetConfig', {
        localUser,
        // Nobody else is in the game to chat.
        blockedUsers: [],
        serverConfig: {
          serverUrl: makeServerUrl(''),
        },
        setup: {
          // A UUID, like a server-made game's, so the game's replay records it with the players.
          gameId: crypto.randomUUID(),
          name: i18n.t('replays.takeControl.gameName', 'Replay take-over'),
          map: map as MapInfoJson,
          gameType: config.gameType,
          gameSubType: config.gameSubType,
          slots,
          host,
          users: [localUser],
          useLegacyLimits: extra?.useLegacyLimits,
          starcraftCompatibleReplays: extra?.starcraftCompatibleReplays,
          // The game seeds itself with the replay's seed.
          seed: 0,
          replayPrefix: {
            path: request.path,
            frame: request.frame,
            playerId: request.playerSlot,
            lookAt: request.lookAt,
          },
        },
        language: i18n.language,
      })
      ?.then(
        gameId => {
          if (gameId) {
            dispatch(openDialog({ type: DialogType.ReplayLoad, initData: { gameId } }))
          }
        },
        err => {
          logger.error(`Error taking control of replay [${request.path}]: ${err?.stack ?? err}`)
          dispatch(
            openSimpleDialog(
              i18n.t('replays.takeControl.failureTitle', 'Error taking control'),
              i18n.t(
                'replays.takeControl.failureBody',
                "The game couldn't be started from this replay.",
              ),
            ),
          )
        },
      )
  })
}

/**
 * Starts a game in place of the replay `replayGameId` the user is watching, from where they asked
 * to take control of one of its players in game. The replay is closed as the game starts.
 */
export function takeControlFromWatchedReplay(
  replayGameId: string,
  request: InGameTakeControlRequest,
): ThunkAction {
  return (dispatch, getState) => {
    const fail = (err?: unknown) => {
      logger.error(
        `Error taking control of watched replay [${request.path}]: ` +
          (err ? getErrorStack(err) : 'not a ShieldBattery game'),
      )
      dispatch(
        openSimpleDialog(
          i18n.t('replays.takeControl.failureTitle', 'Error taking control'),
          i18n.t(
            'replays.takeControl.failureBody',
            "The game couldn't be started from this replay.",
          ),
        ),
      )
    }

    Promise.resolve(ipcRenderer.invoke('replayParseMetadata', request.path))
      .then(async metadata => {
        const sbGameId = metadata?.shieldBatteryData?.gameId
        const userId = metadata?.shieldBatteryData?.userIds[request.playerId]
        if (!sbGameId || !userId) {
          fail()
          return
        }
        // The game's record holds the map and lobby the new game is set up from, and a replay
        // started from its file rather than its game page may not have loaded it.
        if (!getState().games.byId.has(sbGameId)) {
          dispatch({
            type: '@games/getGameRecord',
            payload: await fetchJson<GetGameResponse>(apiUrl`games/${sbGameId}`),
          })
        }
        // One StarCraft runs at a time for many players, so the replay goes before the game starts.
        await ipcRenderer.invoke('activeGameClearConfig', replayGameId)
        dispatch(
          takeControlOfReplay({
            path: request.path,
            sbGameId,
            playerSlot: request.playerId,
            sbUserId: makeSbUserId(userId),
            frame: request.frame,
            lookAt: request.lookAt,
          }),
        )
      })
      .catch(fail)
  }
}
