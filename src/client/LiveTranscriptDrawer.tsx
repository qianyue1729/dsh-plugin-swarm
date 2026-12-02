/**
 * Slide-over Live Member Execution & Chain-of-Thought Drawer (`v0.4.0`):
 *  - Wraps `<ModelExecutionStream />` so narrow DSH sidebar mode and graph/overview click-throughs
 *    render the exact same collapsible CoT, paired tool call cards, streaming KaTeX output,
 *    approval gate, and direct steering composer as the main-stage Workbench!
 */
import type { ReactNode } from 'react'
import type { SwarmMember, SwarmTranscriptEvent } from '../shared/types.ts'
import { ModelExecutionStream } from './ModelExecutionStream.tsx'

export interface LiveTranscriptDrawerProps {
  swarmId: string
  member: SwarmMember
  liveEvents: SwarmTranscriptEvent[]
  onClose: () => void
  onOpenSwitchModal: () => void
  onRespawn: () => void
  onJumpToChannel?: (channel: string) => void
  onRefreshSnapshot: () => Promise<void>
}

export function LiveTranscriptDrawer({
  swarmId,
  member,
  liveEvents,
  onClose,
  onOpenSwitchModal,
  onRespawn,
  onJumpToChannel,
  onRefreshSnapshot,
}: LiveTranscriptDrawerProps): ReactNode {
  return (
    <div className="dsh-swarm-drawer-backdrop" onClick={onClose}>
      <div
        className="dsh-swarm-drawer"
        onClick={(e) => e.stopPropagation()}
        data-testid="dsh-swarm-transcript-drawer"
      >
        <ModelExecutionStream
          swarmId={swarmId}
          member={member}
          liveEvents={liveEvents}
          onClose={onClose}
          onOpenSwitchModal={onOpenSwitchModal}
          onRespawn={onRespawn}
          onJumpToChannel={
            onJumpToChannel
              ? (ch) => {
                  onClose()
                  onJumpToChannel(ch)
                }
              : undefined
          }
          onRefreshSnapshot={onRefreshSnapshot}
        />
      </div>
    </div>
  )
}
