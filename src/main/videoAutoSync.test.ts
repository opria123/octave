import { describe, expect, it } from 'vitest'
import { computeSyncEnvelope, estimateVideoLeadMs } from './videoAutoSync'

function synthesizeRhythmPcm(
  durationSec: number,
  leadSilenceSec: number,
  addNoise = false
): Int16Array {
  const sampleRate = 4000
  const totalSamples = Math.floor((durationSec + Math.max(0, leadSilenceSec)) * sampleRate)
  const pcm = new Int16Array(totalSamples)
  const leadSamples = Math.floor(Math.max(0, leadSilenceSec) * sampleRate)

  // Deterministic pseudo-random rhythmic burst pattern (non-periodic intervals so lag is unique)
  const hitTimesSec = [
    0.2, 0.75, 1.1, 1.85, 2.3, 3.15, 3.6, 4.4, 5.05, 6.2, 6.55, 7.4, 8.3, 9.1, 10.25, 11.6, 12.1,
    13.45, 14.8, 16.0
  ]
  let seed = 12345
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0xffffffff - 0.5
  }

  if (addNoise) {
    // Simulate live concert crowd noise across the entire recording
    for (let i = 0; i < totalSamples; i++) {
      pcm[i] = Math.round(rand() * 3500)
    }
  }

  for (const hitSec of hitTimesSec) {
    const start = leadSamples + Math.floor(hitSec * sampleRate)
    for (let k = 0; k < 600 && start + k < totalSamples; k++) {
      const decay = Math.exp(-k / 150)
      const wave = Math.sin(k * 0.45) * 22000 * decay
      pcm[start + k] = Math.max(-32768, Math.min(32767, pcm[start + k] + Math.round(wave)))
    }
  }

  return pcm
}

describe('videoAutoSync cross-correlation', () => {
  it('detects positive video lead (e.g. 8.5s live crowd intro before song starts)', () => {
    const songPcm = synthesizeRhythmPcm(20, 0, false)
    const liveVideoPcm = synthesizeRhythmPcm(20, 8.5, true)

    const songEnv = computeSyncEnvelope(songPcm)
    const videoEnv = computeSyncEnvelope(liveVideoPcm)
    const { videoLeadMs, confidence } = estimateVideoLeadMs(songEnv, videoEnv)

    expect(Math.abs(videoLeadMs - 8500)).toBeLessThanOrEqual(30)
    expect(confidence).toBeGreaterThan(0.3)
  })

  it('detects negative video lead (song audio has 2.4s intro before video starts)', () => {
    const songPcm = synthesizeRhythmPcm(20, 2.4, false)
    const liveVideoPcm = synthesizeRhythmPcm(20, 0, true)

    const songEnv = computeSyncEnvelope(songPcm)
    const videoEnv = computeSyncEnvelope(liveVideoPcm)
    const { videoLeadMs } = estimateVideoLeadMs(songEnv, videoEnv)

    expect(Math.abs(videoLeadMs - -2400)).toBeLessThanOrEqual(30)
  })
})
