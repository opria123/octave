import { useEffect, useRef } from 'react'
import { getSongStore, useSettingsStore } from '../stores'
import * as audioService from '../services/audioService'
import { secondsToTick } from '../services/audioService'
import {
  clearLiveHeldLanes,
  laneToIndex,
  pushLiveNoteHit,
  setLiveLaneHeld
} from '../services/liveInputFeedback'
import { gridTicksForDivision, snapTickToGrid } from '../utils/snapToGrid'
import {
  DEFAULT_RECORDING_BINDINGS,
  isGamepadBindingActive,
  type RecordingAction,
  type RecordingBinding,
  type RecordingBindings
} from '../utils/recordingBindings'
import {
  TICKS_PER_BEAT,
  type DrumLane,
  type GuitarLane,
  type Instrument,
  type Note,
  type NoteFlags,
  type TempoEvent
} from '../types'

export type LiveRecordMode = 'direct' | 'strum'

export interface UseLiveRecordOptions {
  songId: string | null
  isRecording: boolean
  isArmed?: boolean
  overwrite?: boolean
  mode?: LiveRecordMode
  liveHopos?: boolean
  includeOpenHopos?: boolean
  strumless?: boolean
}

type FretAction = 'green' | 'red' | 'yellow' | 'blue' | 'orange'
const FRET_ORDER: FretAction[] = ['green', 'red', 'yellow', 'blue', 'orange']

function isFretAction(action: RecordingAction): action is FretAction {
  return FRET_ORDER.includes(action as FretAction)
}

function fretIndex(action: FretAction): number {
  return FRET_ORDER.indexOf(action)
}

export function mapActionToLane(
  action: 'open' | FretAction,
  instrument: Instrument
): GuitarLane | DrumLane {
  if (instrument === 'drums') {
    switch (action) {
      case 'open':
        return 'kick'
      case 'red':
        return 'snare'
      case 'yellow':
        return 'yellowTom'
      case 'blue':
        return 'blueTom'
      case 'green':
        return 'greenTom'
      case 'orange':
        return 'greenCymbal'
    }
  }
  return action
}

/**
 * Compute the quantized tick for an incoming live-record event.
 * Uses AudioContext playback time minus `audioOffsetMs` when audio is playing,
 * falling back to `fallbackTick` when no audio is loaded.
 */
export function computeLiveRecordTick(params: {
  playbackTimeSec: number | null
  audioOffsetMs: number
  tempoEvents: TempoEvent[]
  snapDivision: number
  fallbackTick: number
}): number {
  const { playbackTimeSec, audioOffsetMs, tempoEvents, snapDivision, fallbackTick } = params
  const rawTick =
    playbackTimeSec !== null
      ? secondsToTick(Math.max(0, playbackTimeSec - audioOffsetMs / 1000), tempoEvents)
      : fallbackTick
  const gridTicks = gridTicksForDivision(snapDivision)
  return Math.max(0, snapTickToGrid(rawTick, gridTicks))
}

/**
 * Find IDs of pre-existing notes on the active instrument + difficulty that fall
 * inside the playhead's forward sweep `[fromTick, toTick]`, excluding notes
 * freshly recorded during the current pass.
 */
export function findNotesInOverwriteRange(
  notes: Note[],
  instrument: Instrument,
  difficulty: string,
  fromTick: number,
  toTick: number,
  recordedIds: ReadonlySet<string>
): string[] {
  if (toTick < fromTick) return []
  const ids: string[] = []
  for (const n of notes) {
    if (
      !recordedIds.has(n.id) &&
      n.instrument === instrument &&
      n.difficulty === difficulty &&
      n.tick >= fromTick &&
      n.tick <= toTick
    ) {
      ids.push(n.id)
    }
  }
  return ids
}

/**
 * Minimum wall-clock hold duration (ms) required to turn a recorded hit into a sustain.
 * `max(150ms, one grid step in ms at current tempo/speed)`.
 */
export function computeSustainThresholdMs(
  bpm: number,
  snapDivision: number,
  speed: number
): number {
  const gridTicks = gridTicksForDivision(snapDivision)
  const safeBpm = Math.max(1, bpm)
  const safeSpeed = Math.max(0.25, speed)
  const gridStepMs = ((gridTicks / TICKS_PER_BEAT) * (60_000 / safeBpm)) / safeSpeed
  return Math.max(150, gridStepMs)
}

interface ActiveSustainedNote {
  noteId: string
  lane: GuitarLane | DrumLane
  startTick: number
  startTimeMs: number
}

export interface LiveRecordEngineCallbacks {
  getTick: () => number
  getBpm: () => number
  getInstrument: () => Instrument
  getGridTicks?: () => number
  getSustainThresholdMs?: () => number
  nowMs?: () => number
  findDuplicateNote?: (lane: GuitarLane | DrumLane, tick: number) => boolean
  trimOverlappingSustains?: (
    lane: GuitarLane | DrumLane,
    newNoteTick: number,
    gridTicks: number
  ) => void
  addNote: (lane: GuitarLane | DrumLane, tick: number, flags?: NoteFlags) => string | null
  updateNoteDuration: (noteId: string, duration: number) => void
}

export interface LiveRecordEngineConfig {
  mode: LiveRecordMode
  liveHopos: boolean
  includeOpenHopos: boolean
  strumless: boolean
}

/**
 * Pure state machine for live recording (Direct/Tap/Drum, Strum, Open notes,
 * Live HOPOs, Open HOPOs, and Strumless). Decoupled from DOM/React for easy unit testing.
 */
export class LiveRecordEngine {
  private heldFrets = new Set<FretAction>()
  private activeSustains = new Map<string, ActiveSustainedNote>()
  private hopoChainActive = false
  private lastChainLane: 'open' | FretAction | null = null
  private lastChainTick = 0
  private config: LiveRecordEngineConfig
  private callbacks: LiveRecordEngineCallbacks

  constructor(config: LiveRecordEngineConfig, callbacks: LiveRecordEngineCallbacks) {
    this.config = config
    this.callbacks = callbacks
  }

  updateConfig(config: LiveRecordEngineConfig): void {
    this.config = config
  }

  reset(): void {
    this.heldFrets.clear()
    this.activeSustains.clear()
    this.resetHopoChain()
  }

  private resetHopoChain(): void {
    this.hopoChainActive = false
    this.lastChainLane = null
  }

  private isChainExpired(currentTick: number): boolean {
    // 1.5 beats inactivity timeout for open-HOPO chain auto-reset
    const maxGapTicks = Math.round(TICKS_PER_BEAT * 1.5)
    return currentTick - this.lastChainTick > maxGapTicks
  }

  private buildFlags(isHOPO = false): NoteFlags | undefined {
    const flags: NoteFlags = {}
    if (isHOPO) flags.isHOPO = true
    if (this.config.strumless) flags.isTap = true
    return Object.keys(flags).length > 0 ? flags : undefined
  }

  private emitNote(
    action: 'open' | FretAction,
    tick: number,
    isHOPO = false
  ): ActiveSustainedNote | null {
    const lane = mapActionToLane(action, this.callbacks.getInstrument())
    // Non-destructive overdub dedup: ignore if an identical note already exists at this tick
    if (this.callbacks.findDuplicateNote?.(lane, tick)) {
      return null
    }
    // Trim any existing same-lane sustain that overlaps this new note
    const gridTicks = this.callbacks.getGridTicks?.() ?? gridTicksForDivision(4)
    this.callbacks.trimOverlappingSustains?.(lane, tick, gridTicks)

    const noteId = this.callbacks.addNote(lane, tick, this.buildFlags(isHOPO))
    if (!noteId) return null
    const nowMs = this.callbacks.nowMs?.() ?? performance.now()
    const entry: ActiveSustainedNote = { noteId, lane, startTick: tick, startTimeMs: nowMs }
    this.activeSustains.set(action, entry)
    return entry
  }

  private endSustain(action: 'open' | FretAction, endTick: number): void {
    const active = this.activeSustains.get(action)
    if (!active) return
    const nowMs = this.callbacks.nowMs?.() ?? performance.now()
    const thresholdMs = this.callbacks.getSustainThresholdMs?.() ?? 0
    const heldMs = nowMs - active.startTimeMs
    const duration = heldMs >= thresholdMs ? Math.max(0, endTick - active.startTick) : 0
    if (duration > 0) {
      this.callbacks.updateNoteDuration(active.noteId, duration)
    }
    this.activeSustains.delete(action)
  }

  private endAllSustains(endTick: number): void {
    const nowMs = this.callbacks.nowMs?.() ?? performance.now()
    const thresholdMs = this.callbacks.getSustainThresholdMs?.() ?? 0
    for (const [action, active] of this.activeSustains.entries()) {
      const heldMs = nowMs - active.startTimeMs
      const duration = heldMs >= thresholdMs ? Math.max(0, endTick - active.startTick) : 0
      if (duration > 0) {
        this.callbacks.updateNoteDuration(active.noteId, duration)
      }
      this.activeSustains.delete(action)
    }
  }

  private highestHeldFret(): FretAction | null {
    let highest: FretAction | null = null
    for (const f of this.heldFrets) {
      if (!highest || fretIndex(f) > fretIndex(highest)) {
        highest = f
      }
    }
    return highest
  }

  onActionDown(action: RecordingAction): void {
    const tick = this.callbacks.getTick()

    if (this.config.mode === 'direct') {
      if (action === 'strumUp' || action === 'strumDown') return
      if (isFretAction(action)) this.heldFrets.add(action)
      this.emitNote(action, tick, false)
      return
    }

    // Strum mode
    if (action === 'strumUp' || action === 'strumDown') {
      this.endAllSustains(tick)
      const frets = Array.from(this.heldFrets)
      if (frets.length === 0) {
        // Open note strum
        this.emitNote('open', tick, false)
        this.hopoChainActive = this.config.liveHopos && this.config.includeOpenHopos
        this.lastChainLane = 'open'
        this.lastChainTick = tick
      } else {
        for (const f of frets) {
          this.emitNote(f, tick, false)
        }
        // Single-note strum starts a HOPO chain; chords do not
        if (this.config.liveHopos && frets.length === 1) {
          this.hopoChainActive = true
          this.lastChainLane = frets[0]
          this.lastChainTick = tick
        } else {
          this.resetHopoChain()
        }
      }
      return
    }

    if (action === 'open') {
      // In strum mode, if any fret is held, ignore a stray 'open' trigger (e.g. if user bound open to strum bar)
      if (this.heldFrets.size > 0) return
      this.endAllSustains(tick)
      this.emitNote('open', tick, false)
      return
    }

    // Fret press in strum mode
    const prevHighest = this.highestHeldFret()
    this.heldFrets.add(action)

    if (this.config.liveHopos && this.hopoChainActive) {
      if (this.config.includeOpenHopos && this.isChainExpired(tick)) {
        this.resetHopoChain()
        return
      }

      const isAfterOpen = this.lastChainLane === 'open' && this.config.includeOpenHopos
      const isHigherFret =
        this.lastChainLane !== null &&
        this.lastChainLane !== 'open' &&
        fretIndex(action) > fretIndex(this.lastChainLane) &&
        (!prevHighest || fretIndex(action) > fretIndex(prevHighest))

      if (isAfterOpen || isHigherFret) {
        // Trim previous sustain in chain
        if (this.lastChainLane) {
          this.endSustain(this.lastChainLane, tick)
        }
        this.emitNote(action, tick, true)
        this.lastChainLane = action
        this.lastChainTick = tick
      }
    }
  }

  onActionUp(action: RecordingAction): void {
    const tick = this.callbacks.getTick()

    if (this.config.mode === 'direct') {
      if (action === 'strumUp' || action === 'strumDown') return
      if (isFretAction(action)) this.heldFrets.delete(action)
      this.endSustain(action, tick)
      return
    }

    // Strum mode
    if (action === 'strumUp' || action === 'strumDown') {
      // Releasing strum bar ends open sustain if no frets held
      if (this.activeSustains.has('open')) {
        this.endSustain('open', tick)
      }
      return
    }

    if (action === 'open') {
      this.endSustain('open', tick)
      return
    }

    // Fret release in strum mode
    this.heldFrets.delete(action)
    this.endSustain(action, tick)

    if (this.config.liveHopos && this.hopoChainActive) {
      if (this.config.includeOpenHopos && this.isChainExpired(tick)) {
        this.resetHopoChain()
        return
      }

      const nextHighest = this.highestHeldFret()
      if (
        nextHighest &&
        this.lastChainLane === action &&
        fretIndex(nextHighest) < fretIndex(action)
      ) {
        // Pull-off to held lower fret
        this.emitNote(nextHighest, tick, true)
        this.lastChainLane = nextHighest
        this.lastChainTick = tick
      } else if (!nextHighest) {
        if (this.config.includeOpenHopos && this.lastChainLane === action) {
          // Release of last fret in active chain → forced-HOPO open note
          this.emitNote('open', tick, true)
          this.lastChainLane = 'open'
          this.lastChainTick = tick
        } else {
          this.resetHopoChain()
        }
      }
    }
  }
}

function findActionsForBinding(
  bindings: RecordingBindings,
  predicate: (binding: RecordingBinding) => boolean
): RecordingAction[] {
  const matches: RecordingAction[] = []
  for (const [action, binding] of Object.entries(bindings) as Array<
    [RecordingAction, RecordingBinding]
  >) {
    if (predicate(binding)) matches.push(action)
  }
  return matches
}

function resolveRecordingInstrument(visibleInstruments: Set<Instrument>): Instrument {
  if (visibleInstruments.size === 1) return Array.from(visibleInstruments)[0]
  if (visibleInstruments.has('guitar')) return 'guitar'
  if (visibleInstruments.has('bass')) return 'bass'
  if (visibleInstruments.has('drums')) return 'drums'
  return Array.from(visibleInstruments)[0] ?? 'guitar'
}

export function useLiveRecord(options: UseLiveRecordOptions): void {
  const {
    songId,
    isRecording,
    isArmed = false,
    overwrite = false,
    mode,
    liveHopos = false,
    includeOpenHopos = false,
    strumless = false
  } = options

  const audioOffsetMs = useSettingsStore((s) => s.audioOffsetMs)
  const recordingBindings = useSettingsStore((s) => s.recordingBindings)

  const engineRef = useRef<LiveRecordEngine | null>(null)

  useEffect(() => {
    const active = (isRecording || isArmed) && Boolean(songId)
    if (!active || !songId) {
      engineRef.current?.reset()
      engineRef.current = null
      clearLiveHeldLanes()
      return
    }

    const bindings: RecordingBindings = {
      ...DEFAULT_RECORDING_BINDINGS,
      ...recordingBindings
    }

    // Single-undo batching: pause zundo history only while actively recording
    const songStoreForPass = getSongStore(songId)
    if (isRecording) {
      songStoreForPass?.temporal.getState().pause()
    }

    // Track notes added during this pass so overwrite sweep never erases freshly recorded notes
    const recordedNoteIds = new Set<string>()
    let lastSweptTick = songStoreForPass?.getState().currentTick ?? 0

    // In Overwrite mode, subscribe to playhead ticks and erase pre-existing notes swept over
    let unsubscribeOverwrite: (() => void) | null = null
    if (isRecording && overwrite && songStoreForPass) {
      unsubscribeOverwrite = songStoreForPass.subscribe((state) => {
        const currTick = state.currentTick
        if (currTick <= lastSweptTick) return
        const instrument =
          state.visibleInstruments.size > 0 ? Array.from(state.visibleInstruments)[0] : 'guitar'
        const toDelete = findNotesInOverwriteRange(
          state.song.notes,
          instrument,
          state.activeDifficulty,
          lastSweptTick,
          currTick,
          recordedNoteIds
        )
        lastSweptTick = currTick
        for (const id of toDelete) {
          state.deleteNote(id)
        }
      })
    }

    const activeInstrument = songStoreForPass
      ? resolveRecordingInstrument(songStoreForPass.getState().visibleInstruments)
      : 'guitar'
    const effectiveMode: LiveRecordMode =
      mode ?? (activeInstrument === 'guitar' || activeInstrument === 'bass' ? 'strum' : 'direct')

    const engine = new LiveRecordEngine(
      { mode: effectiveMode, liveHopos, includeOpenHopos, strumless },
      {
        getTick: () => {
          const store = getSongStore(songId)
          if (!store) return 0
          const state = store.getState()
          const playbackTimeSec = audioService.getPlaybackTime(songId)
          return computeLiveRecordTick({
            playbackTimeSec,
            audioOffsetMs,
            tempoEvents: state.song.tempoEvents,
            snapDivision: state.snapDivision,
            fallbackTick: state.currentTick
          })
        },
        getBpm: () => {
          const store = getSongStore(songId)
          if (!store) return 120
          return store.getState().song.tempoEvents[0]?.bpm ?? 120
        },
        getInstrument: () => {
          const store = getSongStore(songId)
          return store ? resolveRecordingInstrument(store.getState().visibleInstruments) : 'guitar'
        },
        getGridTicks: () => {
          const store = getSongStore(songId)
          return gridTicksForDivision(store?.getState().snapDivision ?? 4)
        },
        getSustainThresholdMs: () => {
          const store = getSongStore(songId)
          const state = store?.getState()
          const bpm = state?.song.tempoEvents[0]?.bpm ?? 120
          const snapDivision = state?.snapDivision ?? 4
          const speed = useSettingsStore.getState().highwaySpeed || 1.0
          return computeSustainThresholdMs(bpm, snapDivision, speed)
        },
        findDuplicateNote: (lane, tick) => {
          const store = getSongStore(songId)
          if (!store) return false
          const state = store.getState()
          const instrument = resolveRecordingInstrument(state.visibleInstruments)
          return state.song.notes.some(
            (n) =>
              n.instrument === instrument &&
              n.difficulty === state.activeDifficulty &&
              n.lane === lane &&
              n.tick === tick
          )
        },
        trimOverlappingSustains: (lane, newNoteTick, gridTicks) => {
          const store = getSongStore(songId)
          if (!store) return
          const state = store.getState()
          const instrument = resolveRecordingInstrument(state.visibleInstruments)
          for (const n of state.song.notes) {
            if (
              n.instrument === instrument &&
              n.difficulty === state.activeDifficulty &&
              n.lane === lane &&
              n.duration > 0 &&
              n.tick < newNoteTick &&
              n.tick + n.duration >= newNoteTick
            ) {
              const trimmedDuration = Math.max(0, newNoteTick - gridTicks - n.tick)
              state.updateNote(n.id, { duration: trimmedDuration })
            }
          }
        },
        addNote: (lane, tick, flags) => {
          const store = getSongStore(songId)
          if (!store) return null
          const state = store.getState()
          const instrument = resolveRecordingInstrument(state.visibleInstruments)
          const noteData: Omit<Note, 'id'> = {
            tick,
            duration: 0,
            instrument,
            difficulty: state.activeDifficulty,
            lane,
            velocity: 100,
            ...(flags ? { flags } : {})
          }
          state.addNote(noteData)
          pushLiveNoteHit(instrument, lane)
          const notes = store.getState().song.notes
          const newId = notes[notes.length - 1]?.id ?? null
          if (newId) recordedNoteIds.add(newId)
          return newId
        },
        updateNoteDuration: (noteId, duration) => {
          const store = getSongStore(songId)
          store?.getState().updateNote(noteId, { duration })
        }
      }
    )

    engineRef.current = engine

    const handleLiveActionDown = (action: RecordingAction): void => {
      if (action !== 'strumUp' && action !== 'strumDown') {
        const inst = songStoreForPass
          ? resolveRecordingInstrument(songStoreForPass.getState().visibleInstruments)
          : 'guitar'
        const lane = mapActionToLane(action, inst)
        setLiveLaneHeld(laneToIndex(lane, inst), true)
      }
      if (isRecording) {
        engine.onActionDown(action)
      }
    }

    const handleLiveActionUp = (action: RecordingAction): void => {
      if (action !== 'strumUp' && action !== 'strumDown') {
        const inst = songStoreForPass
          ? resolveRecordingInstrument(songStoreForPass.getState().visibleInstruments)
          : 'guitar'
        const lane = mapActionToLane(action, inst)
        setLiveLaneHeld(laneToIndex(lane, inst), false)
      }
      if (isRecording) {
        engine.onActionUp(action)
      }
    }

    // 1. Capture-phase keyboard listener (isolates mapped keys from useKeyboardShortcuts)
    const onKeyDown = (e: KeyboardEvent): void => {
      const actions = findActionsForBinding(
        bindings,
        (b) => b?.type === 'keyboard' && b.code === e.code
      )
      if (actions.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      if (e.repeat) return
      for (const action of actions) {
        handleLiveActionDown(action)
      }
    }

    const onKeyUp = (e: KeyboardEvent): void => {
      const actions = findActionsForBinding(
        bindings,
        (b) => b?.type === 'keyboard' && b.code === e.code
      )
      if (actions.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      for (const action of actions) {
        handleLiveActionUp(action)
      }
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)

    // 2. Gamepad RAF polling
    const prevGamepadPressed = new Set<string>()
    let rafId = 0
    const pollGamepads = (): void => {
      const pads = navigator.getGamepads ? navigator.getGamepads() : []
      const currentPressed = new Set<string>()

      for (const pad of pads) {
        if (!pad) continue
        for (const [action, binding] of Object.entries(bindings) as Array<
          [RecordingAction, RecordingBinding]
        >) {
          if (!binding || binding.type !== 'gamepad') continue
          const isDown = isGamepadBindingActive(pad, binding)
          if (isDown) currentPressed.add(action)
        }
      }

      for (const action of currentPressed) {
        if (!prevGamepadPressed.has(action)) {
          handleLiveActionDown(action as RecordingAction)
        }
      }
      for (const action of prevGamepadPressed) {
        if (!currentPressed.has(action)) {
          handleLiveActionUp(action as RecordingAction)
        }
      }

      prevGamepadPressed.clear()
      for (const action of currentPressed) prevGamepadPressed.add(action)
      rafId = window.requestAnimationFrame(pollGamepads)
    }
    rafId = window.requestAnimationFrame(pollGamepads)

    // 3. Web MIDI listener
    let cancelled = false
    const attachedInputs: MIDIInput[] = []
    if (typeof navigator.requestMIDIAccess === 'function') {
      navigator
        .requestMIDIAccess()
        .then((access) => {
          if (cancelled) return
          for (const input of access.inputs.values()) {
            input.onmidimessage = (event: MIDIMessageEvent) => {
              if (!event.data || event.data.length < 3) return
              const [status, note, velocity] = event.data
              const msgType = status & 0xf0
              const actions = findActionsForBinding(
                bindings,
                (b) => b?.type === 'midi' && b.noteNumber === note
              )
              if (actions.length === 0) return

              if (msgType === 0x90 && velocity > 0) {
                for (const action of actions) handleLiveActionDown(action)
              } else if (msgType === 0x80 || (msgType === 0x90 && velocity === 0)) {
                for (const action of actions) handleLiveActionUp(action)
              }
            }
            attachedInputs.push(input)
          }
        })
        .catch(() => {
          // Web MIDI unavailable
        })
    }

    return () => {
      cancelled = true
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.cancelAnimationFrame(rafId)
      for (const input of attachedInputs) {
        input.onmidimessage = null
      }
      unsubscribeOverwrite?.()
      engine.reset()
      engineRef.current = null
      clearLiveHeldLanes()
      // Resume zundo history so the entire recording pass is one undo entry
      if (isRecording) {
        songStoreForPass?.temporal.getState().resume()
      }
    }
  }, [
    songId,
    isRecording,
    isArmed,
    overwrite,
    mode,
    liveHopos,
    includeOpenHopos,
    strumless,
    audioOffsetMs,
    recordingBindings
  ])
}
