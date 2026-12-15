import { memo, useEffect } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import styled from 'styled-components'
import { getErrorStack } from '../../common/errors'
import { SbUserId } from '../../common/users/sb-user-id'
import { openSimpleDialog } from '../dialogs/action-creators'
import { TransInterpolation } from '../i18n/i18next'
import { MaterialIcon } from '../icons/material/material-icon'
import logger from '../logging/logger'
import { TextButton } from '../material/button'
import { markNotificationsRead } from '../notifications/action-creators'
import { ActionableNotification } from '../notifications/notifications'
import { useAppDispatch, useAppSelector } from '../redux-hooks'
import { styledWithAttrs } from '../styles/styled-with-attrs'
import { titleSmall } from '../styles/typography'
import { getBatchUserInfo } from '../users/action-creators'
import { joinReplayWatch } from './replay-watch'

const ColoredIcon = styledWithAttrs(MaterialIcon, { icon: 'live_tv', size: 36 })`
  flex-shrink: 0;
  color: var(--color-blue80);
`

const Username = styled.span`
  ${titleSmall};
`

export interface ReplayWatchInviteNotificationUiProps {
  from: SbUserId
  sessionId: string
  notificationId: string
  showDivider: boolean
  read: boolean
  ref?: React.Ref<HTMLDivElement>
}

export const ReplayWatchInviteNotificationUi = memo(function ReplayWatchInviteNotificationUi({
  from,
  sessionId,
  notificationId,
  showDivider,
  read,
  ref,
}: ReplayWatchInviteNotificationUiProps) {
  const { t } = useTranslation()
  const dispatch = useAppDispatch()
  const username = useAppSelector(s => s.users.byId.get(from)?.name)

  useEffect(() => {
    dispatch(getBatchUserInfo(from))
  }, [from, dispatch])

  return (
    <ActionableNotification
      ref={ref}
      showDivider={showDivider}
      read={read}
      icon={<ColoredIcon />}
      text={
        <span>
          <Trans t={t} i18nKey='replays.watchTogether.inviteNotification'>
            <Username>{{ user: username ?? '' } as TransInterpolation}</Username> invited you to
            watch a replay together.
          </Trans>
        </span>
      }
      actions={[
        <TextButton
          key='decline'
          label={t('common.actions.decline', 'Decline')}
          onClick={() => {
            dispatch(markNotificationsRead([notificationId]))
          }}
        />,
        <TextButton
          key='accept'
          label={t('common.actions.accept', 'Accept')}
          onClick={() => {
            dispatch(markNotificationsRead([notificationId]))
            dispatch(
              joinReplayWatch(sessionId, {
                onSuccess: () => {},
                onError: err => {
                  logger.error(`Error joining replay watch: ${getErrorStack(err)}`)
                  dispatch(
                    openSimpleDialog(
                      t('replays.watchTogether.joinErrorTitle', "Couldn't join"),
                      t(
                        'replays.watchTogether.joinErrorBody',
                        'The replay could not be joined. The host may have stopped watching it.',
                      ),
                    ),
                  )
                },
              }),
            )
          }}
        />,
      ]}
    />
  )
})
