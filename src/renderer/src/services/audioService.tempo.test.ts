import { describe, it, expect } from 'vitest'
import { tickToSeconds, secondsToTick, secondsToTickFloat } from './audioService'
import type { TempoEvent } from '../types'

describe('cached tempo lookup (audioService)', () => {
  it('converts ticks and seconds accurately across multiple tempo changes', () => {
    const tempos: TempoEvent[] = [
      { tick: 0, bpm: 120 }, // 0..960 ticks = 2 beats = 1.0s
      { tick: 960, bpm: 60 }, // 960..1440 ticks = 1 beat = 1.0s (total 2.0s)
      { tick: 1440, bpm: 240 } // 1440..2400 ticks = 2 beats = 0.5s (total 2.5s)
    ]

    expect(tickToSeconds(0, tempos)).toBe(0)
    expect(tickToSeconds(480, tempos)).toBeCloseTo(0.5, 6)
    expect(tickToSeconds(960, tempos)).toBeCloseTo(1.0, 6)
    expect(tickToSeconds(1440, tempos)).toBeCloseTo(2.0, 6)
    expect(tickToSeconds(2400, tempos)).toBeCloseTo(2.5, 6)

    expect(secondsToTick(0, tempos)).toBe(0)
    expect(secondsToTick(0.5, tempos)).toBe(480)
    expect(secondsToTick(1.0, tempos)).toBe(960)
    expect(secondsToTick(2.0, tempos)).toBe(1440)
    expect(secondsToTick(2.5, tempos)).toBe(2400)
    expect(secondsToTickFloat(0.25, tempos)).toBeCloseTo(240, 6)
  })

  it('handles empty tempo lists, non-zero first tick, and non-positive values safely', () => {
    expect(tickToSeconds(480, [])).toBeCloseTo(0.5, 6)
    expect(secondsToTick(0.5, [])).toBe(480)
    expect(tickToSeconds(-100, [])).toBe(0)
    expect(secondsToTick(-1, [])).toBe(0)

    const delayed: TempoEvent[] = [{ tick: 480, bpm: 150 }]
    expect(tickToSeconds(480, delayed)).toBeCloseTo(0.4, 6)
    expect(secondsToTick(0.4, delayed)).toBe(480)
  })

  it('round-trips accurately on large tempo maps (1,000+ changes)', () => {
    const tempos: TempoEvent[] = []
    for (let i = 0; i < 1200; i++) {
      tempos.push({ tick: i * 480, bpm: 90 + (i % 60) })
    }
    const targetTick = 987 * 480 + 240
    const sec = tickToSeconds(targetTick, tempos)
    expect(secondsToTick(sec, tempos)).toBe(targetTick)
  })
})
