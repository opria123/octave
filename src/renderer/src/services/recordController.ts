// Live recording transport controller: 1-bar count-in, punch-in, and stop-in-place.
import * as audioService from './audioService'
import * as playbackController from './playbackController'
import { getSongStore, useSettingsStore, useUIStore } from '../stores'
import type { TempoEvent } from '../types'

let countInTimers: number[] = []
let countInActive = false

export function getBpmAtTick(tick: number, tempoEvents: TempoEvent[]): number {
  if (!tempoEvents || tempoEvents.length === 0) return 120
  let bpm = tempoEvents[0].bpm
  for (const ev of tempoEvents) {
    if (ev.tick <= tick) {
      bpm = ev.bpm
    } else {
      break
    }
  }
  return bpm > 0 ? bpm : 120
}

export function cancelCountIn(): void {
  for (const id of countInTimers) {
    window.clearTimeout(id)
  }
  countInTimers = []
  countInActive = false
}

export function isCountInActive(): boolean {
  return countInActive
}

/**
 * Plays a 1-bar (4-beat) count-in at the current tempo event's BPM scaled by
 * `highwaySpeed`, then punches in recording at `store.currentTick` and starts playback.
 */
export async function startCountInAndRecord(songId: string): Promise<void> {
  cancelCountIn()
  const store = getSongStore(songId)
  if (!store) return

  const state = store.getState()
  const bpm = getBpmAtTick(state.currentTick, state.song.tempoEvents)
  const speed = Math.max(0.25, useSettingsStore.getState().highwaySpeed || 1.0)
  const beatMs = 60_000 / bpm / speed

  await audioService.init()
  countInActive = true

  return new Promise<void>((resolve) => {
    for (let i = 0; i < 4; i++) {
      const id = window.setTimeout(
        () => {
          if (!countInActive) return
          audioService.playMetronomeClick(i === 0)
        },
        Math.round(i * beatMs)
      )
      countInTimers.push(id)
    }

    const startId = window.setTimeout(
      async () => {
        const wasActive = countInActive
        cancelCountIn()
        if (!wasActive || useUIStore.getState().recordingState !== 'armed') {
          resolve()
          return
        }
        useUIStore.getState().setRecordingState('recording')
        if (!store.getState().isPlaying) {
          await playbackController.togglePlayback(songId)
        }
        resolve()
      },
      Math.round(4 * beatMs)
    )

    countInTimers.push(startId)
  })
}

/**
 * Stops recording (or cancels an in-progress count-in) and pauses playback
 * in-place so the playhead stays where recording ended.
 */
export async function stopRecording(songId: string): Promise<void> {
  cancelCountIn()
  useUIStore.getState().setRecordingState('idle')
  const store = getSongStore(songId)
  if (store?.getState().isPlaying) {
    await playbackController.togglePlayback(songId)
  }
}
