// Zero-overhead transient state for Clone Hero-style live fret press & hit-flame feedback
// on the 3D highway while recording or armed.
import type { DrumLane, GuitarLane, Instrument } from '../types'

export interface LiveHitEvent {
  id: string
  instrument: Instrument
  laneIndex: number
}

const heldLaneIndices = new Set<number>()
let liveHitCounter = 0
const pendingHits: LiveHitEvent[] = []
const listeners = new Set<() => void>()

function notify(): void {
  for (const cb of listeners) cb()
}

export function laneToIndex(lane: GuitarLane | DrumLane, instrument: Instrument): number {
  if (instrument === 'drums') {
    switch (lane) {
      case 'kick':
        return -1
      case 'snare':
        return 0
      case 'yellowTom':
      case 'yellowCymbal':
        return 1
      case 'blueTom':
      case 'blueCymbal':
        return 2
      case 'greenTom':
      case 'greenCymbal':
        return 3
      default:
        return -1
    }
  }
  switch (lane) {
    case 'green':
      return 0
    case 'red':
      return 1
    case 'yellow':
      return 2
    case 'blue':
      return 3
    case 'orange':
      return 4
    default:
      return -1
  }
}

export function setLiveLaneHeld(laneIndex: number, held: boolean): void {
  if (laneIndex < 0) return
  const changed = held ? !heldLaneIndices.has(laneIndex) : heldLaneIndices.has(laneIndex)
  if (!changed) return
  if (held) heldLaneIndices.add(laneIndex)
  else heldLaneIndices.delete(laneIndex)
  notify()
}

export function clearLiveHeldLanes(): void {
  if (heldLaneIndices.size === 0 && pendingHits.length === 0) return
  heldLaneIndices.clear()
  pendingHits.length = 0
  notify()
}

export function getLiveHeldLanes(): ReadonlySet<number> {
  return heldLaneIndices
}

export function pushLiveNoteHit(instrument: Instrument, lane: GuitarLane | DrumLane): void {
  const laneIndex = laneToIndex(lane, instrument)
  pendingHits.push({
    id: `live-hit-${++liveHitCounter}`,
    instrument,
    laneIndex
  })
  notify()
}

export function drainLiveNoteHits(): LiveHitEvent[] {
  if (pendingHits.length === 0) return []
  return pendingHits.splice(0, pendingHits.length)
}

export function subscribeLiveInput(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
