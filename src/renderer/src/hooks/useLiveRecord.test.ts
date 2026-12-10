import { describe, it, expect } from 'vitest'
import {
  computeLiveRecordTick,
  computeSustainThresholdMs,
  findNotesInOverwriteRange,
  LiveRecordEngine,
  mapActionToLane
} from './useLiveRecord'
import type { DrumLane, GuitarLane, Note, NoteFlags, TempoEvent } from '../types'

interface RecordedNote {
  id: string
  lane: GuitarLane | DrumLane
  tick: number
  duration: number
  flags?: NoteFlags
}

function createHarness(config: {
  mode: 'direct' | 'strum'
  liveHopos?: boolean
  includeOpenHopos?: boolean
  strumless?: boolean
  instrument?: 'guitar' | 'drums'
}): {
  engine: LiveRecordEngine
  notes: RecordedNote[]
  setTick: (tick: number) => void
} {
  let currentTick = 0
  let nextId = 1
  const notes: RecordedNote[] = []

  const engine = new LiveRecordEngine(
    {
      mode: config.mode,
      liveHopos: config.liveHopos ?? false,
      includeOpenHopos: config.includeOpenHopos ?? false,
      strumless: config.strumless ?? false
    },
    {
      getTick: () => currentTick,
      getBpm: () => 120,
      getInstrument: () => config.instrument ?? 'guitar',
      addNote: (lane, tick, flags) => {
        const id = `n-${nextId++}`
        notes.push({ id, lane, tick, duration: 0, flags })
        return id
      },
      updateNoteDuration: (noteId, duration) => {
        const found = notes.find((n) => n.id === noteId)
        if (found) found.duration = duration
      }
    }
  )

  return {
    engine,
    notes,
    setTick: (tick: number) => {
      currentTick = tick
    }
  }
}

describe('computeLiveRecordTick', () => {
  const tempo120: TempoEvent[] = [{ tick: 0, bpm: 120 }]

  it('subtracts audioOffsetMs and snaps to the grid', () => {
    // At 120 BPM, 1 beat = 0.5s = 480 ticks.
    // playbackTimeSec = 1.05s, audioOffsetMs = 50ms -> effectiveSec = 1.0s = 960 ticks.
    const tick = computeLiveRecordTick({
      playbackTimeSec: 1.05,
      audioOffsetMs: 50,
      tempoEvents: tempo120,
      snapDivision: 4,
      fallbackTick: 0
    })
    expect(tick).toBe(960)
  })

  it('falls back to fallbackTick when playbackTimeSec is null', () => {
    const tick = computeLiveRecordTick({
      playbackTimeSec: null,
      audioOffsetMs: 50,
      tempoEvents: tempo120,
      snapDivision: 4,
      fallbackTick: 490
    })
    // Grid spacing for 1/4 beat (16th) is 120 ticks -> 490 snaps to 480
    expect(tick).toBe(480)
  })
})

describe('mapActionToLane', () => {
  it('maps drum actions to DrumLane and guitar actions to GuitarLane', () => {
    expect(mapActionToLane('open', 'drums')).toBe('kick')
    expect(mapActionToLane('red', 'drums')).toBe('snare')
    expect(mapActionToLane('green', 'guitar')).toBe('green')
    expect(mapActionToLane('open', 'guitar')).toBe('open')
  })
})

describe('LiveRecordEngine', () => {
  it('records note-on and sustain duration in direct mode', () => {
    const { engine, notes, setTick } = createHarness({ mode: 'direct' })
    setTick(480)
    engine.onActionDown('green')
    setTick(960)
    engine.onActionUp('green')

    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ lane: 'green', tick: 480, duration: 480 })
  })

  it('primes chords and fires simultaneously on strum, and fires open note with no frets', () => {
    const { engine, notes, setTick } = createHarness({ mode: 'strum' })

    // Open note when zero frets held
    setTick(0)
    engine.onActionDown('strumDown')
    setTick(240)
    engine.onActionUp('strumDown')
    expect(notes[0]).toMatchObject({ lane: 'open', tick: 0, duration: 240 })

    // Chord (green + red)
    setTick(480)
    engine.onActionDown('green')
    engine.onActionDown('red')
    engine.onActionDown('strumUp')
    setTick(720)
    engine.onActionUp('green')
    engine.onActionUp('red')

    expect(notes).toHaveLength(3)
    expect(notes[1]).toMatchObject({ lane: 'green', tick: 480, duration: 240 })
    expect(notes[2]).toMatchObject({ lane: 'red', tick: 480, duration: 240 })
  })

  it('supports Live HOPOs (hammer-on, pull-off, trim previous sustain)', () => {
    const { engine, notes, setTick } = createHarness({ mode: 'strum', liveHopos: true })

    setTick(0)
    engine.onActionDown('green')
    engine.onActionDown('strumDown')

    // Hammer-on to red at tick 240
    setTick(240)
    engine.onActionDown('red')

    // Pull-off back to green at tick 480
    setTick(480)
    engine.onActionUp('red')

    // Release green at tick 720
    setTick(720)
    engine.onActionUp('green')

    expect(notes).toHaveLength(3)
    expect(notes[0]).toMatchObject({ lane: 'green', tick: 0, duration: 240 })
    expect(notes[1]).toMatchObject({
      lane: 'red',
      tick: 240,
      duration: 240,
      flags: { isHOPO: true }
    })
    expect(notes[2]).toMatchObject({
      lane: 'green',
      tick: 480,
      duration: 240,
      flags: { isHOPO: true }
    })
  })

  it('supports Include Open HOPOs and auto-resets chain after inactivity timeout', () => {
    const { engine, notes, setTick } = createHarness({
      mode: 'strum',
      liveHopos: true,
      includeOpenHopos: true
    })

    setTick(0)
    engine.onActionDown('green')
    engine.onActionDown('strumDown')

    // Release last fret -> forced-HOPO open note
    setTick(240)
    engine.onActionUp('green')

    // Fret press after open note -> forced HOPO
    setTick(480)
    engine.onActionDown('red')

    // Wait > 1.5 beats (720 ticks) -> chain should expire, no HOPO on yellow press
    setTick(1440)
    engine.onActionDown('yellow')

    expect(notes).toHaveLength(3)
    expect(notes[1]).toMatchObject({ lane: 'open', tick: 240, flags: { isHOPO: true } })
    expect(notes[2]).toMatchObject({ lane: 'red', tick: 480, flags: { isHOPO: true } })
  })

  it('sets flags.isTap when strumless is enabled', () => {
    const { engine, notes, setTick } = createHarness({ mode: 'direct', strumless: true })
    setTick(480)
    engine.onActionDown('blue')
    expect(notes[0].flags?.isTap).toBe(true)
  })
})

describe('Milestone 5 — dedup, sustain threshold, sustain trimming', () => {
  it('computes sustain threshold as max(150ms, one grid step in ms)', () => {
    // 120 BPM, 1/4 beat (16th) at 1x = 125ms -> clamped to 150ms
    expect(computeSustainThresholdMs(120, 4, 1)).toBe(150)
    // 120 BPM, 1/4 beat at 0.5x = 250ms -> 250ms
    expect(computeSustainThresholdMs(120, 4, 0.5)).toBe(250)
    // 120 BPM, 1/1 beat (quarter) at 1x = 500ms -> 500ms
    expect(computeSustainThresholdMs(120, 1, 1)).toBe(500)
  })

  it('ignores duplicate notes on the same lane and tick during overdub', () => {
    const notes: RecordedNote[] = [{ id: 'existing', lane: 'green', tick: 480, duration: 0 }]
    const engine = new LiveRecordEngine(
      { mode: 'direct', liveHopos: false, includeOpenHopos: false, strumless: false },
      {
        getTick: () => 480,
        getBpm: () => 120,
        getInstrument: () => 'guitar',
        findDuplicateNote: (lane, tick) => notes.some((n) => n.lane === lane && n.tick === tick),
        addNote: (lane, tick, flags) => {
          const id = `new-${notes.length}`
          notes.push({ id, lane, tick, duration: 0, flags })
          return id
        },
        updateNoteDuration: () => {}
      }
    )

    engine.onActionDown('green') // duplicate at 480 -> ignored
    engine.onActionDown('red') // different lane at 480 -> merged
    expect(notes).toHaveLength(2)
    expect(notes[1].lane).toBe('red')
  })

  it('enforces wall-clock sustain threshold and trims overlapping sustains', () => {
    let tick = 0
    let clockMs = 1000
    const notes: RecordedNote[] = [{ id: 'old', lane: 'green', tick: 0, duration: 960 }]

    const engine = new LiveRecordEngine(
      { mode: 'direct', liveHopos: false, includeOpenHopos: false, strumless: false },
      {
        getTick: () => tick,
        getBpm: () => 120,
        getInstrument: () => 'guitar',
        getGridTicks: () => 120,
        getSustainThresholdMs: () => 150,
        nowMs: () => clockMs,
        trimOverlappingSustains: (lane, newNoteTick, gridTicks) => {
          for (const n of notes) {
            if (
              n.lane === lane &&
              n.duration > 0 &&
              n.tick < newNoteTick &&
              n.tick + n.duration >= newNoteTick
            ) {
              n.duration = Math.max(0, newNoteTick - gridTicks - n.tick)
            }
          }
        },
        addNote: (lane, t, flags) => {
          const id = `n-${notes.length}`
          notes.push({ id, lane, tick: t, duration: 0, flags })
          return id
        },
        updateNoteDuration: (id, duration) => {
          const found = notes.find((n) => n.id === id)
          if (found) found.duration = duration
        }
      }
    )

    // New green note at tick 480 should trim old sustain (0..960) to 480 - 120 = 360
    tick = 480
    clockMs = 1000
    engine.onActionDown('green')
    expect(notes[0].duration).toBe(360)

    // Short release (80ms < 150ms threshold) -> stays duration 0 (strum)
    tick = 600
    clockMs = 1080
    engine.onActionUp('green')
    expect(notes[1].duration).toBe(0)

    // Long hold (250ms >= 150ms threshold) -> writes sustain duration
    tick = 960
    clockMs = 2000
    engine.onActionDown('red')
    tick = 1440
    clockMs = 2250
    engine.onActionUp('red')
    expect(notes[2].duration).toBe(480)
  })

  it('finds pre-existing notes in overwrite sweep range while sparing newly recorded notes', () => {
    const notes: Note[] = [
      {
        id: 'before',
        tick: 240,
        duration: 0,
        instrument: 'guitar',
        difficulty: 'expert',
        lane: 'green',
        velocity: 100
      },
      {
        id: 'in-range-old',
        tick: 480,
        duration: 0,
        instrument: 'guitar',
        difficulty: 'expert',
        lane: 'red',
        velocity: 100
      },
      {
        id: 'in-range-new',
        tick: 600,
        duration: 0,
        instrument: 'guitar',
        difficulty: 'expert',
        lane: 'yellow',
        velocity: 100
      },
      {
        id: 'other-inst',
        tick: 600,
        duration: 0,
        instrument: 'drums',
        difficulty: 'expert',
        lane: 'kick',
        velocity: 100
      },
      {
        id: 'other-diff',
        tick: 600,
        duration: 0,
        instrument: 'guitar',
        difficulty: 'hard',
        lane: 'blue',
        velocity: 100
      },
      {
        id: 'after',
        tick: 960,
        duration: 0,
        instrument: 'guitar',
        difficulty: 'expert',
        lane: 'orange',
        velocity: 100
      }
    ]

    const toDelete = findNotesInOverwriteRange(
      notes,
      'guitar',
      'expert',
      480,
      720,
      new Set(['in-range-new'])
    )

    expect(toDelete).toEqual(['in-range-old'])
  })
})
