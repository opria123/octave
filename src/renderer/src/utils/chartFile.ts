import type { SongData } from '../types'
import { serializeChartFile } from './midiParser'

/**
 * Lossless 480 PPQ resolution for exported .chart files (Clone Hero & YARG natively
 * support 480 PPQ, avoiding the *0.4 rounding jitter of downscaling to 192 PPQ).
 */
export const CHART_EXPORT_RESOLUTION = 480

/** Serializes the live editor state of a song into notes.chart text. */
export function serializeSongToChartText(song: SongData): string {
  return serializeChartFile(
    song.notes,
    song.tempoEvents,
    song.timeSignatures,
    song.starPowerPhrases,
    song.vocalNotes,
    song.vocalPhrases,
    song.soloSections,
    song.songSections,
    song.metadata as Record<string, unknown>,
    CHART_EXPORT_RESOLUTION,
    song.laneMarkers,
    song.venueTrack
  )
}
