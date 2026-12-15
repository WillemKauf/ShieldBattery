import { atom } from 'jotai'
import { getErrorStack } from '../../common/errors'
import { GetGameResponse } from '../../common/games/games'
import { TypedIpcRenderer } from '../../common/ipc'
import {
  CreateReplayWatchRequest,
  InviteToReplayWatchRequest,
  ReplayWatchPlayback,
  ReplayWatchPlaybackChange,
  ReplayWatchPlaybackRequest,
  ReplayWatchPositionRequest,
  ReplayWatchSession,
  ReplayWatchSessionResponse,
} from '../../common/replay-watch'
import { apiUrl } from '../../common/urls'
import { SbUserId } from '../../common/users/sb-user-id'
import { openSimpleDialog } from '../dialogs/action-creators'
import { ThunkAction } from '../dispatch-registry'
import i18n from '../i18n/i18next'
import { jotaiStore } from '../jotai-store'
import logger from '../logging/logger'
import { abortableThunk, RequestHandlingSpec } from '../network/abortable-thunk'
import { encodeBodyAsParams, fetchJson } from '../network/fetch'
import { externalShowSnackbar } from '../snackbars/snackbar-controller-registry'
import { ensureReplayCached, startReplay } from './action-creators'

const ipcRenderer = new TypedIpcRenderer()

/** The replay the user is watching together with others. */
export interface ActiveReplayWatch {
  session: ReplayWatchSession
  /** The game ID of the user's copy of the replay, once it has been launched. */
  replayGameId?: string
}

export const replayWatchAtom = atom<ActiveReplayWatch | undefined>(undefined)

/**
 * The playback last given to the user's own replay to match. Its game reports what it does to
 * match as it would any change the viewer makes, so a report that only repeats this isn't shared.
 */
let lastApplied: { target: ReplayWatchPlaybackChange; at: number } | undefined

/** How long after a target is applied a report repeating it is taken as the replay matching it. */
const ECHO_WINDOW_MS = 4000

/** Starts watching `gameId`'s replay together, with the user as host, and launches the replay. */
export function startReplayWatch(gameId: string, spec: RequestHandlingSpec<void>): ThunkAction {
  return abortableThunk(spec, async dispatch => {
    await leaveReplayWatch()
    const { session } = await fetchJson<ReplayWatchSessionResponse>(apiUrl`replay-watch`, {
      method: 'POST',
      body: encodeBodyAsParams<CreateReplayWatchRequest>({ gameId }),
      signal: spec.signal,
    })
    jotaiStore.set(replayWatchAtom, { session })
    await launchSessionReplay(dispatch, session, spec.signal)
  })
}

/**
 * Starts watching `gameId`'s replay together, telling the user how to invite people once it's
 * started and why it didn't if it couldn't.
 */
export function watchReplayTogether(gameId: string): ThunkAction {
  return dispatch => {
    dispatch(
      startReplayWatch(gameId, {
        onSuccess: () => {
          externalShowSnackbar(
            i18n.t(
              'replays.watchTogether.started',
              'Watching together. Right-click someone to invite them.',
            ),
          )
        },
        onError: err => {
          logger.error(`Error starting to watch replay together: ${getErrorStack(err)}`)
          dispatch(
            openSimpleDialog(
              i18n.t('replays.watchTogether.startErrorTitle', "Couldn't watch together"),
              i18n.t(
                'replays.watchTogether.startErrorBody',
                "This game's replay couldn't be shared. Please try again later.",
              ),
            ),
          )
        },
      }),
    )
  }
}

/** Joins a session the user was invited to and launches its replay where the session has it. */
export function joinReplayWatch(sessionId: string, spec: RequestHandlingSpec<void>): ThunkAction {
  return abortableThunk(spec, async dispatch => {
    if (jotaiStore.get(replayWatchAtom)?.session.id !== sessionId) {
      await leaveReplayWatch()
    }
    const { session } = await fetchJson<ReplayWatchSessionResponse>(
      apiUrl`replay-watch/${sessionId}/join`,
      { method: 'POST', signal: spec.signal },
    )
    jotaiStore.set(replayWatchAtom, { session })
    await launchSessionReplay(dispatch, session, spec.signal)
  })
}

export function inviteToReplayWatch(
  targetId: SbUserId,
  spec: RequestHandlingSpec<void>,
): ThunkAction {
  return abortableThunk(spec, async () => {
    const watch = jotaiStore.get(replayWatchAtom)
    if (!watch) {
      return
    }
    await fetchJson<void>(apiUrl`replay-watch/${watch.session.id}/invite`, {
      method: 'POST',
      body: encodeBodyAsParams<InviteToReplayWatchRequest>({ targetId }),
      signal: spec.signal,
    })
  })
}

/** Leaves the session the user is in, if any. Leaving a session the user hosts ends it. */
export async function leaveReplayWatch(): Promise<void> {
  const watch = jotaiStore.get(replayWatchAtom)
  if (!watch) {
    return
  }
  jotaiStore.set(replayWatchAtom, undefined)
  lastApplied = undefined
  try {
    await fetchJson<void>(apiUrl`replay-watch/${watch.session.id}/leave`, { method: 'POST' })
  } catch (err) {
    logger.error(`Error leaving replay watch session ${watch.session.id}: ${getErrorStack(err)}`)
  }
}

async function launchSessionReplay(
  dispatch: Parameters<ThunkAction>[0],
  session: ReplayWatchSession,
  signal?: AbortSignal,
) {
  const response = await fetchJson<GetGameResponse>(apiUrl`games/${session.gameId}`, { signal })
  dispatch({ type: '@games/getGameRecord', payload: response })
  if (!response.replay) {
    throw new Error(`Game ${session.gameId} has no replay available`)
  }
  const path = await ensureReplayCached(response.replay, signal)
  if (!path) {
    throw new Error(`Couldn't download the replay of game ${session.gameId}`)
  }
  dispatch(
    startReplay({
      path,
      name: `Replay ${session.gameId}`,
      startFrame: session.playback.frame > 0 ? session.playback.frame : undefined,
      onStarted: replayGameId => {
        const watch = jotaiStore.get(replayWatchAtom)
        if (watch?.session.id === session.id) {
          jotaiStore.set(replayWatchAtom, { ...watch, replayGameId })
        }
      },
    }),
  )
}

/** Has the user's copy of the replay play as `target` says. */
export function applyToReplay(target: ReplayWatchPlaybackChange) {
  const gameId = jotaiStore.get(replayWatchAtom)?.replayGameId
  if (!gameId) {
    return
  }
  lastApplied = { target, at: Date.now() }
  ipcRenderer.invoke('activeGameReplaySync', gameId, target)?.catch(err => {
    logger.error(`Error syncing replay ${gameId}: ${err}`)
  })
}

function samePlayState(a: ReplayWatchPlayback, b: ReplayWatchPlayback) {
  return a.paused === b.paused && a.speedIndex === b.speedIndex && a.multiplier === b.multiplier
}

/**
 * Whether a change the user's replay reported is it matching the last target it was given, rather
 * than something the viewer did.
 */
function isEcho(change: ReplayWatchPlaybackChange): boolean {
  if (!lastApplied || Date.now() - lastApplied.at > ECHO_WINDOW_MS) {
    return false
  }
  const { target } = lastApplied
  return change.kind === 'seek'
    ? Math.abs(change.frame - target.frame) <= 1
    : samePlayState(change, target)
}

/** Shares a playback change the user's replay reported with the rest of the session. */
export function shareReplayChange(change: ReplayWatchPlaybackChange) {
  const watch = jotaiStore.get(replayWatchAtom)
  if (!watch || isEcho(change)) {
    return
  }
  if (change.kind === 'change' && samePlayState(change, watch.session.playback)) {
    return
  }
  const { kind: _, ...playback } = change
  jotaiStore.set(replayWatchAtom, { ...watch, session: { ...watch.session, playback } })
  fetchJson<void>(apiUrl`replay-watch/${watch.session.id}/playback`, {
    method: 'POST',
    body: JSON.stringify({ change } satisfies ReplayWatchPlaybackRequest),
  }).catch(err => logger.error(`Error sharing replay playback: ${err}`))
}

/** Shares where the host's replay is, for everyone else's to follow. */
export function sharePosition(playback: ReplayWatchPlayback) {
  const watch = jotaiStore.get(replayWatchAtom)
  if (!watch) {
    return
  }
  fetchJson<void>(apiUrl`replay-watch/${watch.session.id}/position`, {
    method: 'POST',
    body: JSON.stringify({ playback } satisfies ReplayWatchPositionRequest),
  }).catch(err => logger.error(`Error sharing replay position: ${err}`))
}
