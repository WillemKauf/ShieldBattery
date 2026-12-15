import { RouterContext } from '@koa/router'
import httpErrors from 'http-errors'
import Joi from 'joi'
import { assertUnreachable } from '../../../common/assert-unreachable'
import { NotificationType } from '../../../common/notifications'
import {
  CreateReplayWatchRequest,
  InviteToReplayWatchRequest,
  ReplayWatchErrorCode,
  ReplayWatchPlayback,
  ReplayWatchPlaybackRequest,
  ReplayWatchPositionRequest,
  ReplayWatchSessionResponse,
} from '../../../common/replay-watch'
import { SbUserId } from '../../../common/users/sb-user-id'
import { makeErrorConverterMiddleware } from '../errors/coded-error'
import { asHttpError, HttpErrorWithPayload } from '../errors/error-with-payload'
import { getGameRecord } from '../games/game-models'
import { httpApi, httpBeforeAll } from '../http/http-api'
import { httpBefore, httpPost } from '../http/route-decorators'
import logger from '../logging/logger'
import NotificationService from '../notifications/notification-service'
import ensureLoggedIn from '../session/ensure-logged-in'
import { AccountSettingsService } from '../settings/account-settings-service'
import createThrottle from '../throttle/create-throttle'
import throttleMiddleware, { throttleByUser } from '../throttle/middleware'
import { isAccountDeleted } from '../users/account-deletion-models'
import { findUserById } from '../users/user-model'
import { UserRelationshipService } from '../users/user-relationship-service'
import { validateRequest } from '../validation/joi-validator'
import { canUserAccessReplay } from './replay-access'
import { getBestReplayForGame } from './replay-models'
import { ReplayWatchService, ReplayWatchServiceError } from './replay-watch-service'

const sessionThrottle = createThrottle('replaywatch', {
  rate: 20,
  burst: 40,
  window: 60000,
})

const inviteThrottle = createThrottle('replaywatch/invite', {
  rate: 5,
  burst: 20,
  window: 60000,
})

/** Playback changes come in bursts (a run of seeks) and positions every couple of seconds. */
const playbackThrottle = createThrottle('replaywatch/playback', {
  rate: 120,
  burst: 240,
  window: 60000,
})

function convertReplayWatchServiceError(err: unknown) {
  if (!(err instanceof ReplayWatchServiceError)) {
    throw err
  }

  switch (err.code) {
    case ReplayWatchErrorCode.NotFound:
      throw asHttpError(404, err)
    case ReplayWatchErrorCode.NotAMember:
    case ReplayWatchErrorCode.NotTheHost:
      throw asHttpError(403, err)
    case ReplayWatchErrorCode.Full:
    case ReplayWatchErrorCode.NoReplay:
    case ReplayWatchErrorCode.NotAcceptingInvites:
      throw asHttpError(409, err)
    default:
      return assertUnreachable(err.code)
  }
}

const sessionIdParams = Joi.object<{ sessionId: string }>({
  sessionId: Joi.string().required(),
})

const playbackSchema = {
  frame: Joi.number().integer().min(0).required(),
  paused: Joi.boolean().required(),
  speedIndex: Joi.number().integer().min(0).max(255).required(),
  multiplier: Joi.number().integer().min(1).max(64).required(),
}

/**
 * Watching a game's replay together: starting a session, inviting people to it, joining and
 * leaving it, and relaying how its replay plays to everyone in it.
 */
@httpApi('/replay-watch')
@httpBeforeAll(ensureLoggedIn, makeErrorConverterMiddleware(convertReplayWatchServiceError))
export class ReplayWatchApi {
  constructor(
    private replayWatchService: ReplayWatchService,
    private notificationService: NotificationService,
    private accountSettingsService: AccountSettingsService,
    private userRelationshipService: UserRelationshipService,
  ) {}

  @httpPost('/')
  @httpBefore(throttleMiddleware(sessionThrottle, throttleByUser))
  async createSession(ctx: RouterContext): Promise<ReplayWatchSessionResponse> {
    const { body } = validateRequest(ctx, {
      body: Joi.object<CreateReplayWatchRequest>({
        gameId: Joi.string().required(),
      }),
    })

    const userId = ctx.session!.user.id
    const game = await getGameRecord(body.gameId)
    if (!game || !canUserAccessReplay(game, userId)) {
      throw new httpErrors.NotFound('game not found')
    }
    if (!(await getBestReplayForGame(game.id))) {
      throw new HttpErrorWithPayload(409, 'game has no replay', {
        code: ReplayWatchErrorCode.NoReplay,
      })
    }

    return { session: this.replayWatchService.create(userId, game.id) }
  }

  /**
   * Invites a user to the session. Any member can invite; the invite arrives as a notification.
   * Joining gives the invitee access to the game's replay for as long as they're in the session,
   * which every member already had.
   */
  @httpPost('/:sessionId/invite')
  @httpBefore(throttleMiddleware(inviteThrottle, throttleByUser))
  async invite(ctx: RouterContext): Promise<void> {
    const { params, body } = validateRequest(ctx, {
      params: sessionIdParams,
      body: Joi.object<InviteToReplayWatchRequest>({
        targetId: Joi.number().min(1).required(),
      }),
    })

    const userId = ctx.session!.user.id
    const session = this.replayWatchService.getForMember(params.sessionId, userId)
    const targetId = body.targetId as SbUserId
    if (targetId === userId) {
      throw new httpErrors.BadRequest("Can't invite yourself")
    }
    const target = await findUserById(targetId)
    // A deleted account can never sign in to accept, so it's treated as gone.
    if (!target || (await isAccountDeleted(target.id))) {
      throw new httpErrors.NotFound('Target user not found')
    }

    const targetSettings = await this.accountSettingsService.getSettings(target.id)
    const invitesAllowed =
      targetSettings.allowInvitesFrom === 'all' ||
      (targetSettings.allowInvitesFrom === 'friends' &&
        (await this.userRelationshipService.areFriends(userId, target.id)))
    if (!invitesAllowed) {
      throw new HttpErrorWithPayload(409, 'User is not accepting invites', {
        code: ReplayWatchErrorCode.NotAcceptingInvites,
      })
    }
    if (session.members.includes(target.id)) {
      return
    }

    // As with lobby invites, a repeat invite and a blocked one end here silently, so neither looks
    // any different from a delivered one to the inviter.
    const existingInvites = await this.notificationService.retrieveNotifications({
      userId: target.id,
      data: { type: NotificationType.ReplayWatchInvite, sessionId: session.id },
      limit: 1,
    })
    if (existingInvites.length) {
      return
    }
    const [inviterBlockedByTarget, targetBlockedByInviter] = await Promise.all([
      this.userRelationshipService.isUserBlockedBy(userId, target.id),
      this.userRelationshipService.isUserBlockedBy(target.id, userId),
    ])
    if (inviterBlockedByTarget || targetBlockedByInviter) {
      return
    }

    await this.notificationService.addNotification({
      userId: target.id,
      data: {
        type: NotificationType.ReplayWatchInvite,
        from: userId,
        sessionId: session.id,
        gameId: session.gameId,
      },
    })
  }

  @httpPost('/:sessionId/join')
  @httpBefore(throttleMiddleware(sessionThrottle, throttleByUser))
  async join(ctx: RouterContext): Promise<ReplayWatchSessionResponse> {
    const { params } = validateRequest(ctx, { params: sessionIdParams })

    const userId = ctx.session!.user.id
    const session = this.replayWatchService.join(params.sessionId, userId)

    this.notificationService
      .clearFirstMatching({
        userId,
        data: { type: NotificationType.ReplayWatchInvite, sessionId: session.id },
      })
      .catch(err => logger.error({ err }, 'error clearing the invite for a joined replay session'))

    return { session }
  }

  @httpPost('/:sessionId/leave')
  @httpBefore(throttleMiddleware(sessionThrottle, throttleByUser))
  async leave(ctx: RouterContext): Promise<void> {
    const { params } = validateRequest(ctx, { params: sessionIdParams })
    this.replayWatchService.leave(params.sessionId, ctx.session!.user.id)
  }

  @httpPost('/:sessionId/playback')
  @httpBefore(throttleMiddleware(playbackThrottle, throttleByUser))
  async changePlayback(ctx: RouterContext): Promise<void> {
    const { params, body } = validateRequest(ctx, {
      params: sessionIdParams,
      body: Joi.object<ReplayWatchPlaybackRequest>({
        change: Joi.object({
          ...playbackSchema,
          kind: Joi.string().valid('change', 'seek').required(),
        }).required(),
      }),
    })
    this.replayWatchService.changePlayback(params.sessionId, ctx.session!.user.id, body.change)
  }

  @httpPost('/:sessionId/position')
  @httpBefore(throttleMiddleware(playbackThrottle, throttleByUser))
  async reportPosition(ctx: RouterContext): Promise<void> {
    const { params, body } = validateRequest(ctx, {
      params: sessionIdParams,
      body: Joi.object<ReplayWatchPositionRequest>({
        playback: Joi.object<ReplayWatchPlayback>(playbackSchema).required(),
      }),
    })
    this.replayWatchService.reportPosition(params.sessionId, ctx.session!.user.id, body.playback)
  }
}
