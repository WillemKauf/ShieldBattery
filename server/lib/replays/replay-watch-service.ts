import { nanoid } from 'nanoid'
import { singleton } from 'tsyringe'
import { NotificationType } from '../../../common/notifications'
import {
  getReplayWatchPath,
  MAX_REPLAY_WATCH_MEMBERS,
  ReplayWatchErrorCode,
  ReplayWatchEvent,
  ReplayWatchPlayback,
  ReplayWatchPlaybackChange,
  ReplayWatchSession,
} from '../../../common/replay-watch'
import { SbUserId } from '../../../common/users/sb-user-id'
import { CodedError } from '../errors/coded-error'
import logger from '../logging/logger'
import NotificationService from '../notifications/notification-service'
import { UserSocketsManager } from '../websockets/socket-groups'
import { TypedPublisher } from '../websockets/typed-publisher'

export class ReplayWatchServiceError extends CodedError<ReplayWatchErrorCode> {}

/** How a replay starts playing: at its first frame, at the speed it was recorded at. */
const START_PLAYBACK: ReplayWatchPlayback = {
  frame: 0,
  paused: false,
  speedIndex: 6,
  multiplier: 1,
}

/**
 * Groups of users watching one game's replay together. The server only relays how the replay
 * plays: every member's client plays its own copy of the replay and follows the playback changes
 * any member makes, and the host's regular position reports keep everyone's copy at the same frame.
 *
 * Sessions are held in memory. They last only as long as their members' connections, so nothing
 * about them is worth keeping across a server restart.
 */
@singleton()
export class ReplayWatchService {
  private sessions = new Map<string, ReplayWatchSession>()

  constructor(
    private userSockets: UserSocketsManager,
    private publisher: TypedPublisher<ReplayWatchEvent>,
    private notificationService: NotificationService,
  ) {
    this.userSockets.on('userQuit', userId => {
      for (const session of this.sessionsOf(userId)) {
        this.leave(session.id, userId)
      }
    })
  }

  /** Starts a session for `gameId` with `hostId` in it, leaving any session they were in. */
  create(hostId: SbUserId, gameId: string): ReplayWatchSession {
    for (const session of this.sessionsOf(hostId)) {
      this.leave(session.id, hostId)
    }
    const session: ReplayWatchSession = {
      id: nanoid(),
      gameId,
      hostId,
      members: [hostId],
      playback: START_PLAYBACK,
    }
    this.sessions.set(session.id, session)
    this.subscribe(session, hostId)
    return session
  }

  get(sessionId: string): ReplayWatchSession {
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new ReplayWatchServiceError(ReplayWatchErrorCode.NotFound, 'session not found')
    }
    return session
  }

  /** The session `userId` is in, if it's one watching `gameId`'s replay. */
  isWatching(gameId: string, userId: SbUserId | undefined): boolean {
    return (
      userId !== undefined && this.sessionsOf(userId).some(session => session.gameId === gameId)
    )
  }

  getForMember(sessionId: string, userId: SbUserId): ReplayWatchSession {
    const session = this.get(sessionId)
    if (!session.members.includes(userId)) {
      throw new ReplayWatchServiceError(ReplayWatchErrorCode.NotAMember, 'not in this session')
    }
    return session
  }

  join(sessionId: string, userId: SbUserId): ReplayWatchSession {
    const session = this.get(sessionId)
    if (session.members.includes(userId)) {
      return session
    }
    if (session.members.length >= MAX_REPLAY_WATCH_MEMBERS) {
      throw new ReplayWatchServiceError(ReplayWatchErrorCode.Full, 'session is full')
    }
    for (const other of this.sessionsOf(userId)) {
      this.leave(other.id, userId)
    }
    const updated = { ...session, members: [...session.members, userId] }
    this.sessions.set(session.id, updated)
    this.subscribe(updated, userId)
    this.publishSession(updated)
    return updated
  }

  /** Takes `userId` out of the session, ending it if they're its host. */
  leave(sessionId: string, userId: SbUserId) {
    const session = this.sessions.get(sessionId)
    if (!session?.members.includes(userId)) {
      return
    }
    if (session.hostId === userId) {
      this.end(session)
      return
    }
    const updated = { ...session, members: session.members.filter(id => id !== userId) }
    this.sessions.set(session.id, updated)
    this.userSockets.getById(userId)?.unsubscribe(getReplayWatchPath(session.id))
    this.publishSession(updated)
  }

  /** Relays a playback change one member made to everyone in the session. */
  changePlayback(sessionId: string, userId: SbUserId, change: ReplayWatchPlaybackChange) {
    const session = this.getForMember(sessionId, userId)
    const { kind: _, ...playback } = change
    this.sessions.set(session.id, { ...session, playback })
    this.publisher.publish(getReplayWatchPath(session.id), {
      type: 'playback',
      from: userId,
      change,
    })
  }

  /** Relays where the host's replay is, for everyone else's to follow. */
  reportPosition(sessionId: string, userId: SbUserId, playback: ReplayWatchPlayback) {
    const session = this.getForMember(sessionId, userId)
    if (session.hostId !== userId) {
      throw new ReplayWatchServiceError(ReplayWatchErrorCode.NotTheHost, 'not the host')
    }
    this.sessions.set(session.id, { ...session, playback })
    this.publisher.publish(getReplayWatchPath(session.id), { type: 'position', playback })
  }

  private end(session: ReplayWatchSession) {
    this.sessions.delete(session.id)
    const path = getReplayWatchPath(session.id)
    this.publisher.publish(path, { type: 'ended', sessionId: session.id })
    for (const member of session.members) {
      this.userSockets.getById(member)?.unsubscribe(path)
    }
    // An invite to a session that's over can't be accepted.
    this.notificationService
      .clearAllMatching({ type: NotificationType.ReplayWatchInvite, sessionId: session.id })
      .catch(err => logger.error({ err }, 'error clearing invites for an ended replay session'))
  }

  private sessionsOf(userId: SbUserId): ReplayWatchSession[] {
    return Array.from(this.sessions.values()).filter(s => s.members.includes(userId))
  }

  private subscribe(session: ReplayWatchSession, userId: SbUserId) {
    this.userSockets
      .getById(userId)
      ?.subscribe<ReplayWatchEvent>(getReplayWatchPath(session.id), () => ({
        type: 'session',
        session: this.sessions.get(session.id) ?? session,
      }))
  }

  private publishSession(session: ReplayWatchSession) {
    this.publisher.publish(getReplayWatchPath(session.id), { type: 'session', session })
  }
}
