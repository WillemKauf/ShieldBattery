import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'
import { getGameDurationString } from '../../common/games/games'
import { ReplayLibraryPlayer } from '../../common/replays-library'
import { CommonDialogProps } from '../dialogs/common-dialog-props'
import { TextButton } from '../material/button'
import { Dialog } from '../material/dialog'
import { RadioButton, RadioGroup } from '../material/radio'
import { Slider } from '../material/slider'
import { useAppDispatch } from '../redux-hooks'
import { bodyMedium } from '../styles/typography'
import { takeControlOfReplay } from './action-creators'

/** Replay frames per second of game time, as the replay library counts a replay's duration. */
const FRAMES_PER_SECOND = 24

const StyledDialog = styled(Dialog)`
  max-width: 480px;
`

const Content = styled.div`
  display: flex;
  flex-direction: column;
  gap: 24px;
`

const Explanation = styled.div`
  ${bodyMedium};
  color: var(--theme-on-surface-variant);
`

export interface TakeControlDialogProps extends CommonDialogProps {
  path: string
  /** The ShieldBattery game the replay records. */
  sbGameId: string
  durationFrames: number
  players: ReadonlyArray<ReplayLibraryPlayer>
}

/**
 * Asks which of a replay's players to take control of, and from when, then starts a game in that
 * state.
 */
export function TakeControlDialog({
  onCancel,
  close,
  path,
  sbGameId,
  durationFrames,
  players,
}: TakeControlDialogProps) {
  const { t } = useTranslation()
  const dispatch = useAppDispatch()
  const humans = players.filter(player => !player.isComputer && player.sbUserId !== undefined)
  const [playerSlot, setPlayerSlot] = useState(humans[0]?.slot ?? 0)
  // Taking control at the very end would leave nothing to play, so the last second is excluded.
  const maxSeconds = Math.max(1, Math.floor(durationFrames / FRAMES_PER_SECOND) - 1)
  const [seconds, setSeconds] = useState(Math.floor(maxSeconds / 2))

  const start = () => {
    const sbUserId = humans.find(player => player.slot === playerSlot)?.sbUserId
    close()
    if (sbUserId === undefined) {
      return
    }
    dispatch(
      takeControlOfReplay({
        path,
        sbGameId,
        playerSlot,
        sbUserId,
        frame: Math.max(1, seconds * FRAMES_PER_SECOND),
      }),
    )
  }

  const buttons = [
    <TextButton label={t('common.actions.cancel', 'Cancel')} key='cancel' onClick={onCancel} />,
    <TextButton
      label={t('replays.takeControl.start', 'Start game')}
      key='start'
      testName='take-control-start-button'
      onClick={start}
      disabled={humans.length === 0}
    />,
  ]

  return (
    <StyledDialog
      title={t('replays.takeControl.title', 'Take control')}
      buttons={buttons}
      onCancel={onCancel}>
      <Content>
        <Explanation>
          {t(
            'replays.takeControl.explanation',
            'Starts a game in the state the replay shows at the chosen time, with you playing ' +
              'the player you choose. Players no one takes over stand idle, and computers keep ' +
              'playing. The game doesn’t count for results or rankings.',
          )}
        </Explanation>
        <RadioGroup
          label={t('replays.takeControl.playerLabel', 'Player')}
          value={playerSlot}
          dense={true}
          onChange={event => setPlayerSlot(Number(event.target.value))}>
          {humans.map(player => (
            <RadioButton
              key={player.slot}
              value={player.slot}
              label={player.name}
              testName={`take-control-player-${player.slot}`}
            />
          ))}
        </RadioGroup>
        <Slider
          label={t('replays.takeControl.timeLabel', 'Take control at')}
          min={1}
          max={maxSeconds}
          step={1}
          value={seconds}
          onChange={setSeconds}
          formatValue={value => getGameDurationString(value * 1000)}
        />
      </Content>
    </StyledDialog>
  )
}
