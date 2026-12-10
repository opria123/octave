// Per-song store with scoped undo/redo
import { create, StateCreator } from 'zustand'
import { temporal, TemporalState } from 'zundo'
import { v4 as uuidv4 } from 'uuid'
import {
  gridTicksForDivision,
  snapEntriesToGrid,
  SNAP_TO_GRID_TOLERANCE_FRACTION
} from '../utils/snapToGrid'
import {
  generateFromExpert as reduceFromExpert,
  type GenerateFromExpertOptions,
  type GenerateFromExpertResult
} from '../utils/difficultyReduction'
import type {
  SongData,
  SongEditorState,
  Note,
  Instrument,
  Difficulty,
  SongMetadata,
  AudioSync,
  VideoSync,
  VenueTrackData,
  TempoEvent,
  TimeSignature,
  StarPowerPhrase,
  SoloSection,
  LaneMarker,
  VocalNote,
  VocalPhrase,
  HarmonyPart,
  SongSection
} from '../types'

/** What `generateFromExpert` produced, minus the notes themselves (already applied). */
export type GenerateFromExpertSummary = Omit<GenerateFromExpertResult, 'notes'>

// Song store state interface
interface SongStoreState extends SongEditorState {
  // Clipboard (not in undo history)
  clipboard: Omit<Note, 'id'>[]
  clipboardOriginTick: number | null
  vocalClipboard: Omit<VocalNote, 'id'>[]

  // Note actions
  addNote: (note: Omit<Note, 'id'>) => void
  updateNote: (noteId: string, updates: Partial<Note>) => void
  deleteNote: (noteId: string) => void
  deleteSelectedNotes: () => void
  swapLanes: (instrument: Instrument, laneA: string, laneB: string, difficulty?: Difficulty | 'all') => void
  snapNotesToGrid: (division?: number, toleranceTicks?: number) => void
  generateFromExpert: (options?: GenerateFromExpertOptions) => GenerateFromExpertSummary

  // Selection actions
  selectNote: (noteId: string, addToSelection?: boolean) => void
  selectNotes: (noteIds: string[]) => void
  clearSelection: () => void
  selectAllInRange: (startTick: number, endTick: number, instrument?: Instrument) => void
  selectStarPowerPhrase: (id: string | null) => void

  // Clipboard actions
  copySelectedNotes: () => void
  pasteNotes: () => void
  pasteNotesInPlace: () => void
  copySelectedVocalNotes: () => void
  pasteVocalNotes: () => void

  // Playback actions
  setCurrentTick: (tick: number) => void
  setIsPlaying: (isPlaying: boolean) => void
  togglePlayback: () => void

  // View actions
  setZoomLevel: (zoom: number) => void
  toggleInstrumentVisibility: (instrument: Instrument) => void
  setActiveDifficulty: (difficulty: Difficulty) => void
  setSnapDivision: (division: number) => void

  // Metadata actions
  updateMetadata: (updates: Partial<SongMetadata>) => void
  updateVideoSync: (updates: Partial<VideoSync>) => void
  updateAudioSync: (updates: Partial<AudioSync>) => void
  moveAudioClipWithChartSync: (clipId: string, newStartMs: number, lockChartNotes?: boolean) => void
  updateVenueTrack: (updates: Partial<VenueTrackData>) => void

  // Tempo/time signature actions
  addTempoEvent: (event: Omit<TempoEvent, 'tick'> & { tick: number }) => void
  updateTempoEvent: (tick: number, bpm: number) => void
  moveTempoEvent: (oldTick: number, newTick: number, bpm: number) => void
  deleteTempoEvent: (tick: number) => void
  addTimeSignature: (event: TimeSignature) => void
  updateTimeSignature: (tick: number, updates: Partial<TimeSignature>) => void
  deleteTimeSignature: (tick: number) => void

  // Star Power phrase actions
  addStarPowerPhrase: (phrase: Omit<StarPowerPhrase, 'id'>) => void
  updateStarPowerPhrase: (id: string, updates: Partial<StarPowerPhrase>) => void
  deleteStarPowerPhrase: (id: string) => void
  createStarPowerFromSelection: () => void

  // Solo section actions
  addSoloSection: (section: Omit<SoloSection, 'id'>) => void
  updateSoloSection: (id: string, updates: Partial<SoloSection>) => void
  deleteSoloSection: (id: string) => void
  selectSoloSection: (id: string | null) => void
  createSoloFromSelection: () => void

  // Song section actions
  addSongSection: (section: Omit<SongSection, 'id'>) => void
  updateSongSection: (id: string, updates: Partial<SongSection>) => void
  moveSongSection: (id: string, newTick: number) => void
  deleteSongSection: (id: string) => void

  // Lane marker actions (drum roll, trill, tremolo, BRE, disco flip)
  addLaneMarker: (marker: Omit<LaneMarker, 'id'>) => void
  updateLaneMarker: (id: string, updates: Partial<LaneMarker>) => void
  deleteLaneMarker: (id: string) => void

  // Vocal note actions
  addVocalNote: (note: Omit<VocalNote, 'id'>) => void
  updateVocalNote: (id: string, updates: Partial<VocalNote>) => void
  deleteVocalNote: (id: string) => void
  deleteSelectedVocalNotes: () => void

  // Vocal phrase actions
  addVocalPhrase: (phrase: Omit<VocalPhrase, 'id'>) => void
  updateVocalPhrase: (id: string, updates: Partial<VocalPhrase>) => void
  deleteVocalPhrase: (id: string) => void

  // Vocal selection actions
  selectVocalNote: (id: string, addToSelection?: boolean) => void
  selectVocalNotes: (ids: string[]) => void
  clearVocalSelection: () => void
  selectVocalPhrase: (id: string | null) => void
  setActiveHarmonyPart: (part: HarmonyPart) => void
  selectAllVocalInRange: (startTick: number, endTick: number) => void
  deleteHarmonyPartNotes: (part: HarmonyPart) => void

  // Song data actions
  loadSong: (song: SongData) => void
  markClean: () => void
}

// Create default empty song
const createDefaultSong = (id: string, folderPath: string): SongData => ({
  id,
  folderPath,
  metadata: {
    name: 'Untitled Song',
    artist: 'Unknown Artist'
  },
  notes: [],
  vocalNotes: [],
  vocalPhrases: [],
  starPowerPhrases: [],
  soloSections: [],
  laneMarkers: [],
  songSections: [],
  tempoEvents: [{ tick: 0, bpm: 120 }],
  timeSignatures: [{ tick: 0, numerator: 4, denominator: 4 }],
  videoSync: {
    clips: [],
    offsetMs: 0,
    trimStartMs: 0,
    trimEndMs: 0
  },
  audioSync: {
    clips: []
  },
  venueTrack: {
    autoGenerated: false,
    lighting: [],
    postProcessing: [],
    stage: [],
    performer: [],
    cameraCuts: []
  },
  sourceFormat: 'midi'
})

const ALL_INSTRUMENTS: Instrument[] = ['drums', 'guitar', 'bass', 'vocals', 'keys', 'proKeys', 'proGuitar', 'proBass']

// Derive which instruments should be visible: only ones the song actually has notes for.
// Falls back to all instruments when the song is empty (e.g. brand-new untitled song).
const deriveVisibleInstruments = (song: SongData): Set<Instrument> => {
  const charted = new Set<Instrument>()
  for (const note of song.notes) charted.add(note.instrument)
  if (song.vocalNotes.length > 0) charted.add('vocals')
  if (charted.size === 0) return new Set(ALL_INSTRUMENTS)
  return charted
}

// Create default editor state
const createDefaultEditorState = (song: SongData): SongEditorState => ({
  song,
  selectedNoteIds: [],
  selectedSpId: null,
  selectedSoloId: null,
  selectedVocalNoteIds: [],
  selectedVocalPhraseId: null,
  activeHarmonyPart: 0,
  currentTick: 0,
  zoomLevel: 1.0,
  isPlaying: false,
  isDirty: false,
  visibleInstruments: deriveVisibleInstruments(song),
  activeDifficulty: 'expert',
  snapDivision: 4
})

// Shared clipboard across all open song stores so users can copy/paste between open songs
let sharedNoteClipboard: Omit<Note, 'id'>[] = []
let sharedNoteClipboardOriginTick: number | null = null
let sharedVocalClipboard: Omit<VocalNote, 'id'>[] = []

export function hasSharedVocalClipboard(): boolean {
  return sharedVocalClipboard.length > 0
}

/**
 * Pure helper: shifts audio clips and every charted element (notes, vocals,
 * phrases, sections, markers, venue events, and tempo/TS changes after tick 0)
 * in exact lockstep so moving the music on the timeline never desyncs mapped notes.
 */
export function applyLockedAudioChartShift(
  song: SongData,
  clipId: string,
  requestedNewStartMs: number
): SongData | null {
  const clips = song.audioSync.clips
  const target = clips.find((c) => c.id === clipId)
  if (!target) return null

  const bpm0 = song.tempoEvents[0]?.bpm && song.tempoEvents[0].bpm > 0 ? song.tempoEvents[0].bpm : 120
  const ticksPerSec = (bpm0 * 480) / 60
  const requestedDeltaMs = Math.round(requestedNewStartMs) - target.startMs
  if (requestedDeltaMs === 0) return null

  let deltaTicks = Math.round((requestedDeltaMs / 1000) * ticksPerSec)
  if (deltaTicks === 0) return null

  // Prevent dragging left past t = 0 on audio or crushing earliest notes/tempos below tick 0
  if (deltaTicks < 0) {
    const minAudioStartMs = Math.min(...clips.map((c) => c.startMs))
    const minTicksFromAudio = -Math.floor((minAudioStartMs / 1000) * ticksPerSec)
    let minChartTick = Infinity
    for (const n of song.notes) if (n.tick < minChartTick) minChartTick = n.tick
    for (const vn of song.vocalNotes) if (vn.tick < minChartTick) minChartTick = vn.tick
    for (let i = 1; i < song.tempoEvents.length; i++) {
      if (song.tempoEvents[i].tick < minChartTick) minChartTick = song.tempoEvents[i].tick
    }
    const minTicksFromChart = minChartTick < Infinity ? -minChartTick : -Infinity
    deltaTicks = Math.max(deltaTicks, minTicksFromAudio, minTicksFromChart)
    if (deltaTicks === 0) return null
  }

  // Exact ms matching deltaTicks at bpm0 so audio & notes have 0.000ms cumulative drift
  const exactDeltaMs = Math.round((deltaTicks / ticksPerSec) * 1000)
  const shiftTick = (t: number): number => Math.max(0, t + deltaTicks)

  const shiftedTempos: TempoEvent[] =
    song.tempoEvents.length === 0
      ? [{ tick: 0, bpm: bpm0 }]
      : song.tempoEvents.map((te, idx) =>
          idx === 0 && te.tick === 0 ? te : { ...te, tick: shiftTick(te.tick) }
        )

  const shiftedTimeSigs: TimeSignature[] = song.timeSignatures.map((ts, idx) =>
    idx === 0 && ts.tick === 0 ? ts : { ...ts, tick: shiftTick(ts.tick) }
  )

  return {
    ...song,
    audioSync: {
      ...song.audioSync,
      clips: clips.map((c) => ({ ...c, startMs: Math.max(0, c.startMs + exactDeltaMs) }))
    },
    tempoEvents: shiftedTempos,
    timeSignatures: shiftedTimeSigs,
    notes: song.notes.map((n) => ({ ...n, tick: shiftTick(n.tick) })),
    vocalNotes: song.vocalNotes.map((vn) => ({ ...vn, tick: shiftTick(vn.tick) })),
    vocalPhrases: song.vocalPhrases.map((vp) => ({ ...vp, tick: shiftTick(vp.tick) })),
    starPowerPhrases: song.starPowerPhrases.map((sp) => ({ ...sp, tick: shiftTick(sp.tick) })),
    soloSections: song.soloSections.map((s) => ({ ...s, tick: shiftTick(s.tick) })),
    songSections: song.songSections.map((sec) => ({ ...sec, tick: shiftTick(sec.tick) })),
    laneMarkers: song.laneMarkers.map((lm) => ({ ...lm, tick: shiftTick(lm.tick) })),
    venueTrack: {
      ...song.venueTrack,
      lighting: song.venueTrack.lighting.map((e) => ({ ...e, tick: shiftTick(e.tick) })),
      postProcessing: song.venueTrack.postProcessing.map((e) => ({ ...e, tick: shiftTick(e.tick) })),
      stage: song.venueTrack.stage.map((e) => ({ ...e, tick: shiftTick(e.tick) })),
      cameraCuts: song.venueTrack.cameraCuts.map((e) => ({ ...e, tick: shiftTick(e.tick) })),
      performer: song.venueTrack.performer.map((e) => ({ ...e, tick: shiftTick(e.tick) }))
    }
  }
}

// Store creator function
const createSongStoreSlice: StateCreator<SongStoreState> = (set, get) => {
  const defaultSong = createDefaultSong('default', '')
  const defaultState = createDefaultEditorState(defaultSong)

  return {
    ...defaultState,
    clipboard: [],
    clipboardOriginTick: null,
    vocalClipboard: [],

    // Note actions
    addNote: (noteData) =>
      set((state) => {
        const note: Note = { ...noteData, id: uuidv4() }
        return {
          song: {
            ...state.song,
            notes: [...state.song.notes, note]
          },
          isDirty: true
        }
      }),

    updateNote: (noteId, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          notes: state.song.notes.map((note) =>
            note.id === noteId ? { ...note, ...updates } : note
          )
        },
        isDirty: true
      })),

    deleteNote: (noteId) =>
      set((state) => ({
        song: {
          ...state.song,
          notes: state.song.notes.filter((note) => note.id !== noteId)
        },
        selectedNoteIds: state.selectedNoteIds.filter((id) => id !== noteId),
        isDirty: true
      })),

    deleteSelectedNotes: () =>
      set((state) => {
        const selectedSet = new Set(state.selectedNoteIds)
        return {
          song: {
            ...state.song,
            notes: state.song.notes.filter((note) => !selectedSet.has(note.id))
          },
          selectedNoteIds: [],
          isDirty: true
        }
      }),

    swapLanes: (instrument, laneA, laneB, difficulty = 'all') =>
      set((state) => {
        if (laneA === laneB) return {}
        return {
          song: {
            ...state.song,
            notes: state.song.notes.map((note) => {
              if (note.instrument !== instrument) return note
              if (difficulty !== 'all' && note.difficulty !== difficulty) return note
              if (note.lane === laneA) return { ...note, lane: laneB as typeof note.lane }
              if (note.lane === laneB) return { ...note, lane: laneA as typeof note.lane }
              return note
            })
          },
          isDirty: true
        }
      }),

    // Derive Hard / Medium / Easy from the Expert chart, replacing whatever was
    // on those difficulties for the instruments involved. The reduction rules
    // are a port of the ones STRUM runs during Auto-Chart (see
    // utils/difficultyReduction.ts) so a hand-authored chart ends up with the
    // same shape of lower difficulties an auto-charted one gets.
    //
    // Destructive by design: callers must confirm with the user first, because
    // any hand-tweaked Hard/Medium/Easy work for the targeted instruments is
    // discarded. It lands as one entry in the undo history, so Ctrl+Z restores
    // the previous difficulties in full.
    generateFromExpert: (options = {}) => {
      const state = get()
      const result = reduceFromExpert(state.song.notes, state.song.tempoEvents, options)
      const { notes, ...summary } = result

      set({
        song: { ...state.song, notes },
        // Selected ids may point at notes that were just replaced.
        selectedNoteIds: [],
        isDirty: true
      })

      return summary
    },

    // Snap notes to the nearest grid line for the given division (defaults to the
    // active snap division). When notes are selected, only those are snapped;
    // otherwise every note in the song is snapped. Vocal notes are snapped too so
    // the whole chart lines up to the beat grid. Snapping is purely tick-based and
    // therefore tempo-independent: a note at tick T moves to the nearest multiple
    // of (480 / division) ticks. Sustained notes keep their end aligned to the
    // grid as well so durations stay clean.
    //
    // Two behaviours (issue #22) keep snapping non-destructive:
    //   1. Tolerance — a note is only moved when it already lies within
    //      `toleranceTicks` of a grid line, so correctly-placed finer-subdivision
    //      notes (syncopation, fills) are left untouched instead of being dragged
    //      onto a coarser beat. Defaults to a fraction of the grid spacing.
    //   2. De-duplication — notes that collapse onto the same
    //      instrument|difficulty|lane|tick (or vocal part|tick) are merged,
    //      keeping the longest sustain, so snapping never silently stacks notes
    //      on top of each other (which the validator flags and which makes notes
    //      "disappear" in game).
    snapNotesToGrid: (division, toleranceTicks) =>
      set((state) => {
        const div = division ?? state.snapDivision
        if (!div || div <= 0) return {}
        const gridTicks = gridTicksForDivision(div)
        const tolerance = toleranceTicks ?? gridTicks * SNAP_TO_GRID_TOLERANCE_FRACTION

        const selectedNotes = new Set(state.selectedNoteIds)
        const selectedVocals = new Set(state.selectedVocalNoteIds)
        const hasSelection = selectedNotes.size > 0 || selectedVocals.size > 0

        const noteResult = snapEntriesToGrid(state.song.notes, {
          gridTicks,
          toleranceTicks: tolerance,
          isEligible: (n) => !hasSelection || selectedNotes.has(n.id),
          keyOf: (n) => `${n.instrument}|${n.difficulty}|${n.lane}|${n.tick}`
        })

        const vocalResult = snapEntriesToGrid(state.song.vocalNotes, {
          gridTicks,
          toleranceTicks: tolerance,
          isEligible: (n) => !hasSelection || selectedVocals.has(n.id),
          keyOf: (n) => `${n.harmonyPart}|${n.tick}`
        })

        if (!noteResult.changed && !vocalResult.changed) return {}

        // Preserve the tick-sorted invariant after snapping.
        const notes = [...noteResult.entries].sort((a, b) => a.tick - b.tick)
        const vocalNotes = [...vocalResult.entries].sort((a, b) => a.tick - b.tick)

        return {
          song: { ...state.song, notes, vocalNotes },
          isDirty: true
        }
      }),

    // Selection actions
    selectNote: (noteId, addToSelection = false) =>
      set((state) => ({
        selectedNoteIds: addToSelection
          ? state.selectedNoteIds.includes(noteId)
            ? state.selectedNoteIds.filter((id) => id !== noteId)
            : [...state.selectedNoteIds, noteId]
          : [noteId],
        selectedSpId: null
      })),

    selectNotes: (noteIds) => set({ selectedNoteIds: noteIds, selectedSpId: null }),

    clearSelection: () => set({ selectedNoteIds: [], selectedSpId: null }),

    selectStarPowerPhrase: (id) => set({ selectedSpId: id, selectedNoteIds: [] }),

    selectAllInRange: (startTick, endTick, instrument) =>
      set((state) => {
        const noteIds = state.song.notes
          .filter(
            (note) =>
              note.tick >= startTick &&
              note.tick <= endTick &&
              note.difficulty === state.activeDifficulty &&
              (!instrument || note.instrument === instrument)
          )
          .map((note) => note.id)
        return { selectedNoteIds: noteIds }
      }),

    // Clipboard actions (shared across all open songs)
    copySelectedNotes: () =>
      set((state) => {
        const selectedSet = new Set(state.selectedNoteIds)
        const selected = state.song.notes.filter((n) => selectedSet.has(n.id))
        if (selected.length === 0) return {}
        // Store notes relative to the earliest selected note's tick
        const minTick = Math.min(...selected.map((n) => n.tick))
        const clipboard = selected.map(({ id: _id, ...rest }) => ({
          ...rest,
          tick: rest.tick - minTick
        }))
        sharedNoteClipboard = clipboard
        sharedNoteClipboardOriginTick = minTick
        sharedVocalClipboard = []
        return { clipboard, clipboardOriginTick: minTick, vocalClipboard: [] }
      }),

    pasteNotes: () =>
      set((state) => {
        const source = sharedNoteClipboard.length > 0 ? sharedNoteClipboard : state.clipboard
        if (source.length === 0) return {}
        // Snap currentTick to the active snap grid
        const snapTicks = 480 / state.snapDivision
        const snappedTick = Math.round(state.currentTick / snapTicks) * snapTicks
        const newNotes: Note[] = source.map((noteData) => ({
          ...noteData,
          difficulty: state.activeDifficulty,
          tick: noteData.tick + snappedTick,
          id: uuidv4()
        }))
        return {
          song: {
            ...state.song,
            notes: [...state.song.notes, ...newNotes]
          },
          selectedNoteIds: newNotes.map((n) => n.id),
          isDirty: true
        }
      }),

    pasteNotesInPlace: () =>
      set((state) => {
        const source = sharedNoteClipboard.length > 0 ? sharedNoteClipboard : state.clipboard
        if (source.length === 0) return {}
        const originTick = sharedNoteClipboardOriginTick ?? state.clipboardOriginTick ?? 0
        const existingKeys = new Set(
          state.song.notes.map((n) => `${n.instrument}|${n.difficulty}|${n.lane}|${n.tick}`)
        )
        const newNotes: Note[] = []
        for (const noteData of source) {
          const tick = noteData.tick + originTick
          const key = `${noteData.instrument}|${state.activeDifficulty}|${noteData.lane}|${tick}`
          if (existingKeys.has(key)) continue
          existingKeys.add(key)
          newNotes.push({
            ...noteData,
            difficulty: state.activeDifficulty,
            tick,
            id: uuidv4()
          })
        }
        if (newNotes.length === 0) return {}
        return {
          song: {
            ...state.song,
            notes: [...state.song.notes, ...newNotes]
          },
          selectedNoteIds: newNotes.map((n) => n.id),
          isDirty: true
        }
      }),

    copySelectedVocalNotes: () =>
      set((state) => {
        const selectedSet = new Set(state.selectedVocalNoteIds)
        const selected = state.song.vocalNotes.filter((n) => selectedSet.has(n.id))
        if (selected.length === 0) return {}
        const minTick = Math.min(...selected.map((n) => n.tick))
        const vocalClipboard = selected.map(({ id: _id, ...rest }) => ({
          ...rest,
          tick: rest.tick - minTick
        }))
        sharedVocalClipboard = vocalClipboard
        sharedNoteClipboard = []
        sharedNoteClipboardOriginTick = null
        return { vocalClipboard, clipboard: [], clipboardOriginTick: null }
      }),

    pasteVocalNotes: () =>
      set((state) => {
        const source = sharedVocalClipboard.length > 0 ? sharedVocalClipboard : state.vocalClipboard
        if (source.length === 0) return {}
        const snapTicks = 480 / state.snapDivision
        const snappedTick = Math.round(state.currentTick / snapTicks) * snapTicks
        const newNotes: VocalNote[] = source.map((noteData) => ({
          ...noteData,
          tick: noteData.tick + snappedTick,
          id: uuidv4()
        }))
        return {
          song: {
            ...state.song,
            vocalNotes: [...state.song.vocalNotes, ...newNotes].sort((a, b) => a.tick - b.tick)
          },
          selectedVocalNoteIds: newNotes.map((n) => n.id),
          isDirty: true
        }
      }),

    // Playback actions
    setCurrentTick: (tick) => set((state) => {
      // Clamp to [0, maxTick]. Max = last note/vocal end + buffer, or song_length from metadata
      const noteMax = state.song.notes.reduce(
        (max, n) => Math.max(max, n.tick + n.duration), 0
      )
      const vocalMax = state.song.vocalNotes.reduce(
        (max, n) => Math.max(max, n.tick + n.duration), 0
      )
      const bufferTicks = 9600
      // Use song_length from metadata (in ms) to estimate ticks at average tempo
      // Use a generous minimum of 600 seconds (~10 min) worth of ticks to avoid cutting off songs
      const avgBpm = state.song.tempoEvents.length > 0 ? state.song.tempoEvents[0].bpm : 120
      const songLengthMs = state.song.metadata.song_length
      const songLengthTicks = songLengthMs
        ? (songLengthMs / 1000) * (avgBpm / 60) * 480
        : 0
      const tenMinTicks = 600 * (avgBpm / 60) * 480 // 10-minute fallback
      const maxTick = Math.max(tenMinTicks, noteMax + bufferTicks, vocalMax + bufferTicks, songLengthTicks + bufferTicks)
      return { currentTick: Math.max(0, Math.min(tick, maxTick)) }
    }),

    setIsPlaying: (isPlaying) => set({ isPlaying }),

    togglePlayback: () => set((state) => ({ isPlaying: !state.isPlaying })),

    // View actions
    setZoomLevel: (zoom) => set({ zoomLevel: Math.max(0.1, Math.min(10, zoom)) }),

    toggleInstrumentVisibility: (instrument) =>
      set((state) => {
        const newVisible = new Set(state.visibleInstruments)
        if (newVisible.has(instrument)) {
          newVisible.delete(instrument)
        } else {
          newVisible.add(instrument)
        }
        return { visibleInstruments: newVisible }
      }),

    setActiveDifficulty: (difficulty) => set({ activeDifficulty: difficulty }),

    setSnapDivision: (division) => set({ snapDivision: division }),

    // Metadata actions
    updateMetadata: (updates) =>
      set((state) => ({
        song: {
          ...state.song,
          metadata: { ...state.song.metadata, ...updates }
        },
        isDirty: true
      })),

    updateVideoSync: (updates) =>
      set((state) => ({
        song: {
          ...state.song,
          videoSync: { ...state.song.videoSync, ...updates }
        },
        isDirty: true
      })),

    updateAudioSync: (updates) =>
      set((state) => ({
        song: {
          ...state.song,
          audioSync: { ...state.song.audioSync, ...updates }
        },
        isDirty: true
      })),

    moveAudioClipWithChartSync: (clipId, newStartMs, lockChartNotes = true) =>
      set((state) => {
        if (!lockChartNotes) {
          return {
            song: {
              ...state.song,
              audioSync: {
                ...state.song.audioSync,
                clips: state.song.audioSync.clips.map((clip) =>
                  clip.id === clipId ? { ...clip, startMs: Math.max(0, Math.round(newStartMs)) } : clip
                )
              }
            },
            isDirty: true
          }
        }
        const shifted = applyLockedAudioChartShift(state.song, clipId, newStartMs)
        if (!shifted) return {}
        return { song: shifted, isDirty: true }
      }),

    updateVenueTrack: (updates) =>
      set((state) => ({
        song: {
          ...state.song,
          venueTrack: { ...state.song.venueTrack, ...updates }
        },
        isDirty: true
      })),

    // Tempo actions
    addTempoEvent: (event) =>
      set((state) => {
        const existingIndex = state.song.tempoEvents.findIndex((e) => e.tick === event.tick)
        const newEvents =
          existingIndex >= 0
            ? state.song.tempoEvents.map((e, i) => (i === existingIndex ? event : e))
            : [...state.song.tempoEvents, event].sort((a, b) => a.tick - b.tick)
        return {
          song: { ...state.song, tempoEvents: newEvents },
          isDirty: true
        }
      }),

    updateTempoEvent: (tick, bpm) =>
      set((state) => {
        const oldEvents = state.song.tempoEvents
        const target = oldEvents.find((e) => e.tick === tick)
        if (!target || target.bpm === bpm) return state

        // Rescale every tick-positioned item so its absolute audio time is
        // preserved across the BPM change. Without this, auto-chart's common
        // half-tempo error (188 BPM detected for a 94 BPM song) leaves notes
        // misaligned after the user corrects the BPM. Standard DAW behaviour:
        // tempo edits keep notes locked to audio time, not to beat numbers.
        const TPB = 480
        const tickToTime = (t: number, events: TempoEvent[]): number => {
          let sec = 0, prev = 0
          let curBpm = events[0]?.bpm ?? 120
          for (const ev of events) {
            if (ev.tick >= t) break
            sec += (ev.tick - prev) / ((TPB * curBpm) / 60)
            prev = ev.tick
            curBpm = ev.bpm
          }
          sec += (t - prev) / ((TPB * curBpm) / 60)
          return sec
        }
        const timeToTick = (sec: number, events: TempoEvent[]): number => {
          let acc = 0, prev = 0
          let curBpm = events[0]?.bpm ?? 120
          for (const ev of events) {
            const segSec = (ev.tick - prev) / ((TPB * curBpm) / 60)
            if (acc + segSec >= sec) break
            acc += segSec
            prev = ev.tick
            curBpm = ev.bpm
          }
          return Math.round(prev + (sec - acc) * ((TPB * curBpm) / 60))
        }

        // Build the new tempo map first, preserving every other event's
        // absolute time (rescale ticks of subsequent events).
        const newEvents: TempoEvent[] = []
        for (const ev of oldEvents) {
          if (ev.tick === tick) {
            newEvents.push({ ...ev, bpm })
            continue
          }
          if (ev.tick > tick) {
            const t = tickToTime(ev.tick, oldEvents)
            // Provisional newEvents includes the changed bpm + already-mapped
            // earlier events; we re-map ev.tick under that partial map.
            const partial = newEvents
              .concat([{ tick: ev.tick, bpm: ev.bpm }])
              .sort((a, b) => a.tick - b.tick)
            newEvents.push({ ...ev, tick: timeToTick(t, partial) })
          } else {
            newEvents.push(ev)
          }
        }
        newEvents.sort((a, b) => a.tick - b.tick)

        const remap = (t: number): number => timeToTick(tickToTime(t, oldEvents), newEvents)
        const remapDur = (t: number, d: number): number =>
          Math.max(0, remap(t + d) - remap(t))

        const song = state.song
        return {
          song: {
            ...song,
            tempoEvents: newEvents,
            notes: song.notes.map((n) => ({ ...n, tick: remap(n.tick), duration: remapDur(n.tick, n.duration) })),
            vocalNotes: song.vocalNotes.map((n) => ({ ...n, tick: remap(n.tick), duration: remapDur(n.tick, n.duration) })),
            vocalPhrases: song.vocalPhrases.map((p) => ({ ...p, tick: remap(p.tick), duration: remapDur(p.tick, p.duration) })),
            starPowerPhrases: song.starPowerPhrases.map((p) => ({ ...p, tick: remap(p.tick), duration: remapDur(p.tick, p.duration) })),
            soloSections: song.soloSections.map((s) => ({ ...s, tick: remap(s.tick), duration: remapDur(s.tick, s.duration) })),
            laneMarkers: song.laneMarkers.map((m) => ({ ...m, tick: remap(m.tick), duration: remapDur(m.tick, m.duration) })),
            songSections: song.songSections.map((s) => ({ ...s, tick: remap(s.tick) })),
            timeSignatures: song.timeSignatures.map((ts) =>
              ts.tick === 0 ? ts : { ...ts, tick: remap(ts.tick) }
            )
          },
          isDirty: true
        }
      }),

    moveTempoEvent: (oldTick, newTick, bpm) =>
      set((state) => {
        if (oldTick === 0) return state // Can't move the initial tempo event
        const without = state.song.tempoEvents.filter((e) => e.tick !== oldTick)
        const existingIdx = without.findIndex((e) => e.tick === newTick)
        const updated =
          existingIdx >= 0
            ? without.map((e, i) => (i === existingIdx ? { tick: newTick, bpm } : e))
            : [...without, { tick: newTick, bpm }].sort((a, b) => a.tick - b.tick)
        return { song: { ...state.song, tempoEvents: updated }, isDirty: true }
      }),

    deleteTempoEvent: (tick) =>
      set((state) => ({
        song: {
          ...state.song,
          tempoEvents:
            tick === 0
              ? state.song.tempoEvents // Can't delete initial tempo
              : state.song.tempoEvents.filter((e) => e.tick !== tick)
        },
        isDirty: true
      })),

    // Time signature actions
    addTimeSignature: (event) =>
      set((state) => {
        const existingIndex = state.song.timeSignatures.findIndex(
          (e) => e.tick === event.tick
        )
        const newEvents =
          existingIndex >= 0
            ? state.song.timeSignatures.map((e, i) => (i === existingIndex ? event : e))
            : [...state.song.timeSignatures, event].sort((a, b) => a.tick - b.tick)
        return {
          song: { ...state.song, timeSignatures: newEvents },
          isDirty: true
        }
      }),

    updateTimeSignature: (tick, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          timeSignatures: state.song.timeSignatures.map((e) =>
            e.tick === tick ? { ...e, ...updates } : e
          )
        },
        isDirty: true
      })),

    deleteTimeSignature: (tick) =>
      set((state) => ({
        song: {
          ...state.song,
          timeSignatures:
            tick === 0
              ? state.song.timeSignatures // Can't delete initial time sig
              : state.song.timeSignatures.filter((e) => e.tick !== tick)
        },
        isDirty: true
      })),

    // Star Power phrase actions
    addStarPowerPhrase: (phraseData) =>
      set((state) => {
        const phrase: StarPowerPhrase = { ...phraseData, id: uuidv4() }
        return {
          song: {
            ...state.song,
            starPowerPhrases: [...state.song.starPowerPhrases, phrase].sort((a, b) => a.tick - b.tick)
          },
          isDirty: true
        }
      }),

    updateStarPowerPhrase: (id, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          starPowerPhrases: state.song.starPowerPhrases
            .map((sp) => (sp.id === id ? { ...sp, ...updates } : sp))
            .sort((a, b) => a.tick - b.tick)
        },
        isDirty: true
      })),

    deleteStarPowerPhrase: (id) =>
      set((state) => ({
        song: {
          ...state.song,
          starPowerPhrases: state.song.starPowerPhrases.filter((sp) => sp.id !== id)
        },
        isDirty: true
      })),

    createStarPowerFromSelection: () =>
      set((state) => {
        const selectedSet = new Set(state.selectedNoteIds)
        const selected = state.song.notes.filter((n) => selectedSet.has(n.id))
        if (selected.length === 0) return {}
        const instrument = selected[0].instrument
        const sameInstrument = selected.filter((n) => n.instrument === instrument)
        if (sameInstrument.length === 0) return {}
        const minTick = Math.min(...sameInstrument.map((n) => n.tick))
        const maxTick = Math.max(...sameInstrument.map((n) => n.tick + n.duration))
        const phrase: StarPowerPhrase = {
          id: uuidv4(),
          tick: minTick,
          duration: maxTick - minTick || 480, // Min 1 beat if zero-length
          instrument
        }
        return {
          song: {
            ...state.song,
            starPowerPhrases: [...state.song.starPowerPhrases, phrase].sort((a, b) => a.tick - b.tick)
          },
          isDirty: true
        }
      }),

    // Solo section actions
    addSoloSection: (sectionData) =>
      set((state) => {
        const section: SoloSection = { ...sectionData, id: uuidv4() }
        return {
          song: {
            ...state.song,
            soloSections: [...state.song.soloSections, section].sort((a, b) => a.tick - b.tick)
          },
          isDirty: true
        }
      }),

    updateSoloSection: (id, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          soloSections: state.song.soloSections
            .map((s) => (s.id === id ? { ...s, ...updates } : s))
            .sort((a, b) => a.tick - b.tick)
        },
        isDirty: true
      })),

    deleteSoloSection: (id) =>
      set((state) => ({
        song: {
          ...state.song,
          soloSections: state.song.soloSections.filter((s) => s.id !== id)
        },
        selectedSoloId: state.selectedSoloId === id ? null : state.selectedSoloId,
        isDirty: true
      })),

    selectSoloSection: (id) => set({ selectedSoloId: id, selectedNoteIds: [] }),

    createSoloFromSelection: () =>
      set((state) => {
        const selectedSet = new Set(state.selectedNoteIds)
        const selected = state.song.notes.filter((n) => selectedSet.has(n.id))
        if (selected.length === 0) return {}
        const instrument = selected[0].instrument
        const sameInstrument = selected.filter((n) => n.instrument === instrument)
        if (sameInstrument.length === 0) return {}
        const minTick = Math.min(...sameInstrument.map((n) => n.tick))
        const maxTick = Math.max(...sameInstrument.map((n) => n.tick + n.duration))
        const section: SoloSection = {
          id: uuidv4(),
          tick: minTick,
          duration: maxTick - minTick || 480,
          instrument
        }
        return {
          song: {
            ...state.song,
            soloSections: [...state.song.soloSections, section].sort((a, b) => a.tick - b.tick)
          },
          isDirty: true
        }
      }),

    // Song section actions
    addSongSection: (sectionData) =>
      set((state) => {
        const section: SongSection = { ...sectionData, id: uuidv4() }
        const existingIdx = state.song.songSections.findIndex((s) => s.tick === section.tick)
        const newSections =
          existingIdx >= 0
            ? state.song.songSections.map((s, i) => (i === existingIdx ? section : s))
            : [...state.song.songSections, section].sort((a, b) => a.tick - b.tick)
        return {
          song: {
            ...state.song,
            songSections: newSections
          },
          isDirty: true
        }
      }),

    updateSongSection: (id, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          songSections: state.song.songSections
            .map((s) => (s.id === id ? { ...s, ...updates } : s))
            .sort((a, b) => a.tick - b.tick)
        },
        isDirty: true
      })),

    moveSongSection: (id, newTick) =>
      set((state) => ({
        song: {
          ...state.song,
          songSections: state.song.songSections
            .map((s) => (s.id === id ? { ...s, tick: Math.max(0, newTick) } : s))
            .sort((a, b) => a.tick - b.tick)
        },
        isDirty: true
      })),

    deleteSongSection: (id) =>
      set((state) => ({
        song: {
          ...state.song,
          songSections: state.song.songSections.filter((s) => s.id !== id)
        },
        isDirty: true
      })),

    // Lane marker actions
    addLaneMarker: (markerData) =>
      set((state) => {
        const marker: LaneMarker = { ...markerData, id: uuidv4() }
        return {
          song: {
            ...state.song,
            laneMarkers: [...state.song.laneMarkers, marker].sort((a, b) => a.tick - b.tick)
          },
          isDirty: true
        }
      }),

    updateLaneMarker: (id, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          laneMarkers: state.song.laneMarkers.map((m) => m.id === id ? { ...m, ...updates } : m)
            .sort((a, b) => a.tick - b.tick)
        },
        isDirty: true
      })),

    deleteLaneMarker: (id) =>
      set((state) => ({
        song: {
          ...state.song,
          laneMarkers: state.song.laneMarkers.filter((m) => m.id !== id)
        },
        isDirty: true
      })),

    // Vocal note actions
    addVocalNote: (noteData) =>
      set((state) => {
        const note: VocalNote = { ...noteData, id: uuidv4() }
        return {
          song: {
            ...state.song,
            vocalNotes: [...state.song.vocalNotes, note].sort((a, b) => a.tick - b.tick)
          },
          isDirty: true
        }
      }),

    updateVocalNote: (id, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          vocalNotes: state.song.vocalNotes.map((n) => (n.id === id ? { ...n, ...updates } : n))
        },
        isDirty: true
      })),

    deleteVocalNote: (id) =>
      set((state) => ({
        song: {
          ...state.song,
          vocalNotes: state.song.vocalNotes.filter((n) => n.id !== id)
        },
        selectedVocalNoteIds: state.selectedVocalNoteIds.filter((nid) => nid !== id),
        isDirty: true
      })),

    deleteSelectedVocalNotes: () =>
      set((state) => {
        const selectedSet = new Set(state.selectedVocalNoteIds)
        return {
          song: {
            ...state.song,
            vocalNotes: state.song.vocalNotes.filter((n) => !selectedSet.has(n.id))
          },
          selectedVocalNoteIds: [],
          isDirty: true
        }
      }),

    // Vocal phrase actions
    addVocalPhrase: (phraseData) =>
      set((state) => {
        const phrase: VocalPhrase = { ...phraseData, id: uuidv4() }
        return {
          song: {
            ...state.song,
            vocalPhrases: [...state.song.vocalPhrases, phrase].sort((a, b) => a.tick - b.tick)
          },
          isDirty: true
        }
      }),

    updateVocalPhrase: (id, updates) =>
      set((state) => ({
        song: {
          ...state.song,
          vocalPhrases: state.song.vocalPhrases.map((p) => (p.id === id ? { ...p, ...updates } : p))
        },
        isDirty: true
      })),

    deleteVocalPhrase: (id) =>
      set((state) => ({
        song: {
          ...state.song,
          vocalPhrases: state.song.vocalPhrases.filter((p) => p.id !== id)
        },
        selectedVocalPhraseId: state.selectedVocalPhraseId === id ? null : state.selectedVocalPhraseId,
        isDirty: true
      })),

    // Vocal selection actions
    selectVocalNote: (id, addToSelection) =>
      set((state) => ({
        selectedVocalNoteIds: addToSelection
          ? state.selectedVocalNoteIds.includes(id)
            ? state.selectedVocalNoteIds.filter((nid) => nid !== id)
            : [...state.selectedVocalNoteIds, id]
          : [id]
      })),

    selectVocalNotes: (ids) =>
      set({ selectedVocalNoteIds: ids }),

    clearVocalSelection: () =>
      set({ selectedVocalNoteIds: [], selectedVocalPhraseId: null }),

    selectVocalPhrase: (id) =>
      set({ selectedVocalPhraseId: id }),

    setActiveHarmonyPart: (part) =>
      set({ activeHarmonyPart: part }),

    selectAllVocalInRange: (startTick, endTick) =>
      set((state) => {
        const ids = state.song.vocalNotes
          .filter(
            (n) =>
              n.harmonyPart === state.activeHarmonyPart &&
              n.tick >= startTick &&
              n.tick <= endTick
          )
          .map((n) => n.id)
        return { selectedVocalNoteIds: ids }
      }),

    deleteHarmonyPartNotes: (part) =>
      set((state) => {
        const removedIds = new Set(
          state.song.vocalNotes.filter((n) => n.harmonyPart === part).map((n) => n.id)
        )
        return {
          song: {
            ...state.song,
            vocalNotes: state.song.vocalNotes.filter((n) => n.harmonyPart !== part),
            vocalPhrases: state.song.vocalPhrases.filter((p) => p.harmonyPart !== part)
          },
          selectedVocalNoteIds: state.selectedVocalNoteIds.filter((id) => !removedIds.has(id)),
          activeHarmonyPart: part === state.activeHarmonyPart ? 0 as HarmonyPart : state.activeHarmonyPart,
          isDirty: true
        }
      }),

    // Song data actions
    loadSong: (song) =>
      set((state) => ({
        ...createDefaultEditorState(song),
        snapDivision: state.snapDivision,
        song
      })),

    markClean: () => set({ isDirty: false })
  }
}

// Type for song store with temporal (undo/redo)
export type SongStore = SongStoreState & {
  temporal: TemporalState<SongStoreState>
}

// Song store registry - maintains one store per song
const songStoreRegistry = new Map<string, ReturnType<typeof createSongStore>>()

// Create a new song store with temporal middleware
function createSongStore(_songId: string) {
  return create<SongStoreState>()(
    temporal(createSongStoreSlice, {
      // Only track state changes that should be undoable
      partialize: (state) => ({
        song: state.song
      }),
      // Limit history size
      limit: 100,
      // Equality check to avoid duplicate history entries
      // Reference equality works because Zustand uses immutable updates
      equality: (pastState, currentState) =>
        pastState.song === currentState.song
    })
  )
}

// Get or create a song store for a given song ID
export function getSongStore(songId: string) {
  let store = songStoreRegistry.get(songId)
  if (!store) {
    store = createSongStore(songId)
    songStoreRegistry.set(songId, store)
  }
  return store
}

// Remove a song store from the registry
export function removeSongStore(songId: string) {
  songStoreRegistry.delete(songId)
}

// Get all registered song store IDs
export function getRegisteredSongIds(): string[] {
  return Array.from(songStoreRegistry.keys())
}

// Hook to use the active song's store
export function useActiveSongStore() {
  // This will be implemented with a context provider
  // For now, return a default store getter
  return getSongStore('default')
}
