import { RouteInfo } from 'nydus-client'
import { ReplayWatchEvent } from '../../common/replay-watch'
import { dispatch } from '../dispatch-registry'
import i18n from '../i18n/i18next'
import { jotaiStore } from '../jotai-store'
import { SocketHandlerParams } from '../network/socket-handler'
import { externalShowSnackbar } from '../snackbars/snackbar-controller-registry'
import {
  applyToReplay,
  leaveReplayWatch,
  replayWatchAtom,
  sharePosition,
  shareReplayChange,
} from './replay-watch'

/**
 * Connects the replay the user watches together with others to the rest of the session: what the
 * session says goes to the replay, and what the user does to the replay goes to the session.
 */
export default function replayWatchHandlers({ siteSocket, ipcRenderer }: SocketHandlerParams) {
  siteSocket.registerRoute(
    '/replay-watch/:sessionId',
    (route: RouteInfo, event: ReplayWatchEvent) => {
      const watch = jotaiStore.get(replayWatchAtom)
      if (!watch || watch.session.id !== route.params.sessionId) {
        return
      }

      dispatch((_, getState) => {
        const selfId = getState().auth.self?.user.id
        const isHost = watch.session.hostId === selfId
        switch (event.type) {
          case 'session':
            jotaiStore.set(replayWatchAtom, { ...watch, session: event.session })
            break
          case 'playback':
            jotaiStore.set(replayWatchAtom, {
              ...watch,
              session: { ...watch.session, playback: event.change },
            })
            if (event.from !== selfId) {
              applyToReplay(event.change)
            }
            break
          case 'position':
            jotaiStore.set(replayWatchAtom, {
              ...watch,
              session: { ...watch.session, playback: event.playback },
            })
            if (!isHost) {
              applyToReplay({ ...event.playback, kind: 'change' })
            }
            break
          case 'ended':
            jotaiStore.set(replayWatchAtom, undefined)
            if (!isHost) {
              externalShowSnackbar(
                i18n.t('replays.watchTogether.ended', 'The host stopped watching the replay.'),
              )
            }
            break
          default:
            event satisfies never
        }
      })
    },
  )

  ipcRenderer.on('activeGameReplayPlayback', (_, gameId, report) => {
    const watch = jotaiStore.get(replayWatchAtom)
    if (!watch?.replayGameId || watch.replayGameId !== gameId) {
      return
    }
    const { kind, ...playback } = report
    if (kind === 'position') {
      dispatch((_, getState) => {
        if (watch.session.hostId === getState().auth.self?.user.id) {
          sharePosition(playback)
        }
      })
    } else {
      shareReplayChange({ ...playback, kind })
    }
  })

  ipcRenderer.on('activeGameStatus', (_, status) => {
    const watch = jotaiStore.get(replayWatchAtom)
    if (watch?.replayGameId !== status.id) {
      return
    }
    if (status.state === 'playing') {
      // The game can only be told how to play once it's running; this also starts it reporting.
      applyToReplay({ ...watch.session.playback, kind: 'change' })
    } else if (
      status.state === 'unknown' ||
      status.state === 'finished' ||
      status.state === 'error'
    ) {
      // Closing the replay is how a watcher leaves.
      leaveReplayWatch().catch(() => {})
    }
  })
}
