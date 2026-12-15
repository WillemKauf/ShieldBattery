import { urlPath } from './urls'
import { SbUserId } from './users/sb-user-id'

/** The most people that can watch a replay together. */
export const MAX_REPLAY_WATCH_MEMBERS = 8

/** How a replay being watched together is playing. */
export interface ReplayWatchPlayback {
  /** The frame the replay is at. */
  frame: number
  paused: boolean
  /** The game's speed ladder position, as its replay speed command carries it. */
  speedIndex: number
  /** The replay speed multiplier, as its replay speed command carries it. */
  multiplier: number
}

/**
 * Something that changed how the replay plays, as one watcher made it. Everyone else's replay is
 * made to match: a `seek` moves it to `frame`, while a `change` (play, pause, speed) only moves it
 * if it has drifted from `frame`.
 */
export interface ReplayWatchPlaybackChange extends ReplayWatchPlayback {
  kind: 'change' | 'seek'
}

/** A group of users watching the replay of one ShieldBattery game together. */
export interface ReplayWatchSession {
  id: string
  /** The game whose replay is watched. */
  gameId: string
  /** The user who started the session; it ends when they leave it. */
  hostId: SbUserId
  members: SbUserId[]
  /** How the replay was last said to play. */
  playback: ReplayWatchPlayback
}

export type ReplayWatchEvent =
  | {
      type: 'session'
      session: ReplayWatchSession
    }
  | {
      type: 'playback'
      from: SbUserId
      change: ReplayWatchPlaybackChange
    }
  | {
      /** Where the host's replay is, sent regularly so everyone else's can follow it. */
      type: 'position'
      playback: ReplayWatchPlayback
    }
  | {
      type: 'ended'
      sessionId: string
    }

export function getReplayWatchPath(sessionId: string): string {
  return urlPath`/replay-watch/${sessionId}`
}

export interface CreateReplayWatchRequest {
  gameId: string
}

export interface ReplayWatchSessionResponse {
  session: ReplayWatchSession
}

export interface InviteToReplayWatchRequest {
  targetId: SbUserId
}

export interface ReplayWatchPlaybackRequest {
  change: ReplayWatchPlaybackChange
}

export interface ReplayWatchPositionRequest {
  playback: ReplayWatchPlayback
}

export enum ReplayWatchErrorCode {
  NotFound = 'notFound',
  NotAMember = 'notAMember',
  NotTheHost = 'notTheHost',
  Full = 'full',
  NoReplay = 'noReplay',
  NotAcceptingInvites = 'notAcceptingInvites',
}
