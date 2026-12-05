/**
 * Renders every contribution registered for one slot, in registration order.
 *
 * The host owns the built-in contributions' lifecycle: the first host to mount
 * installs them, the last to unmount disposes them. That is the same
 * effect-owned contract the registry itself follows, and it is why hiding the
 * sidebar (which unmounts this component) leaves no contribution and no DOM
 * behind.
 *
 * Contributions get `slotProps` only. The store is never passed down, so a
 * plugin cannot reach into app state through a slot.
 */

import { useEffect, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react'
import {
  getSlotSnapshot,
  subscribeSlots,
  type SlotName,
  type SlotProps,
} from '../core/slots'
import { acquireBuiltinSlots } from '../core/slot-providers'

export interface SlotHostProps {
  name: SlotName
  /** Controlled props forwarded to every contribution. */
  slotProps?: SlotProps
  /** Optional fallback rendered when the slot has no contributions. */
  fallback?: ReactNode
  className?: string
  style?: CSSProperties
}

export default function SlotHost({ name, slotProps, fallback = null, className, style }: SlotHostProps) {
  // Effect-owned install: runs after mount, returns the disposer that removes
  // the built-ins. StrictMode may mount/unmount/remount; the refcounted
  // installer tolerates that.
  useEffect(() => acquireBuiltinSlots(), [])

  const contributions = useSyncExternalStore(
    subscribeSlots,
    () => getSlotSnapshot(name),
    () => getSlotSnapshot(name),
  )

  if (contributions.length === 0) return <>{fallback}</>

  return (
    <div
      className={className}
      data-slot={name}
      data-slot-count={contributions.length}
      style={{
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        // A slot is a stacked column; margins belong to the contributions.
        gap: 2,
        ...style,
      }}
    >
      {contributions.map((contribution) => {
        const Contribution = contribution.component
        return (
          <div key={contribution.id} data-slot-contribution={contribution.id} style={{ display: 'contents' }}>
            <Contribution {...slotProps} />
          </div>
        )
      })}
    </div>
  )
}
