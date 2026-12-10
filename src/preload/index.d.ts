import { ElectronAPI } from '@electron-toolkit/preload'
import type { MetadataArtwork, SongMetadataSearchRequest, SongMetadataSearchResult } from '../shared/songMetadata'

interface ChartEditorAPI {
  // Dialog APIs
  openFolder: () => Promise<string | null>
  importSongPackage: () => Promise<string | null>

  // Folder APIs
  scanFolder: (folderPath: string) => Promise<Array<{ id: string; path: string; name: string; addedAt: number }>>

  // Dialog APIs
  openAudioDialog: () => Promise<string | null>
  openAudioFilesDialog: () => Promise<string[]>
  openAudioFolderDialog: () => Promise<string | null>
  openOutputFolderDialog: () => Promise<string | null>
  showItemInFolder: (filePath: string) => Promise<boolean>
  getDefaultAutoChartOutputDir: () => Promise<string>
  openLyricsFileDialog: () => Promise<{ filePath: string; content: string } | null>

  // Song APIs
  createSongFolder: (parentPath: string, folderName: string, audioPath?: string) => Promise<{ id: string; path: string; name: string } | null>
  deleteSongFolder: (songPath: string) => Promise<boolean>
  readSongIni: (songPath: string) => Promise<Record<string, string | number> | null>
  writeSongIni: (songPath: string, metadata: Record<string, unknown>) => Promise<boolean>
  searchSongMetadata: (request: SongMetadataSearchRequest) => Promise<SongMetadataSearchResult[]>
  fetchMetadataArtwork: (artwork: MetadataArtwork) => Promise<string | null>
  readSongMidi: (songPath: string) => Promise<{ type: 'midi' | 'chart'; data: string } | null>
  writeSongMidi: (songPath: string, midiBase64: string) => Promise<boolean>
  writeSongChart: (songPath: string, chartText: string) => Promise<boolean>
  exportSng: (
    songPath: string,
    metadata: Record<string, unknown>,
    outputPath: string
  ) => Promise<{ success: boolean; error?: string }>
  exportCon: (
    songPath: string,
    metadata: Record<string, unknown>,
    outputPath: string
  ) => Promise<{ success: boolean; error?: string }>
  exportChart: (
    songPath: string,
    metadata: Record<string, unknown>,
    chartText: string,
    outputPath: string
  ) => Promise<{ success: boolean; error?: string }>
  fileExists: (filePath: string) => Promise<boolean>
  pathExists: (targetPath: string) => Promise<boolean>

  // Album art APIs
  readAlbumArt: (songPath: string) => Promise<string | null>
  writeAlbumArt: (songPath: string, dataUrl: string) => Promise<boolean>

  // Audio APIs
  importAudio: (songPath: string, audioSourcePath: string) => Promise<{ filePath: string; filename: string } | null>
  readAudio: (songPath: string) => Promise<{ filePath: string; filename: string }[] | null>
  readAudioJson: (songPath: string) => Promise<Record<string, unknown> | null>
  writeAudioJson: (songPath: string, data: unknown) => Promise<boolean>
  readVenueJson: (songPath: string) => Promise<Record<string, unknown> | null>
  writeVenueJson: (songPath: string, data: unknown) => Promise<boolean>

  // Video APIs
  openVideoDialog: () => Promise<string | null>
  importVideo: (songPath: string, videoSourcePath: string) => Promise<{ filePath: string; filename: string } | null>
  scanVideo: (songPath: string) => Promise<{ filePath: string; filename: string } | null>
  readVideoJson: (songPath: string) => Promise<Record<string, unknown> | null>
  writeVideoJson: (songPath: string, data: unknown) => Promise<boolean>
  downloadVideoUrl: (songPath: string, url: string) => Promise<{ success: boolean; filePath?: string; error?: string }>
  autoSyncVideo: (songPath: string, videoPath: string) => Promise<{
    success: boolean; videoLeadMs?: number; confidence?: number; videoDurationMs?: number; error?: string
  }>
  bakeSyncedMutedVideo: (
    songPath: string,
    videoPath: string,
    videoLeadMs: number,
    clips?: Array<{ startMs: number; sourceStartMs: number; durationMs: number }>
  ) => Promise<{
    success: boolean; videoDurationMs?: number; residualStartMs?: number; error?: string
  }>
  onDownloadProgress: (callback: (percent: number) => void) => () => void
  getWaveformSource: (songPath: string) => Promise<{ filePath: string } | null>

  // Export APIs
  saveVideoDialog: () => Promise<string | null>
  exportVideo: (options: {
    videoPath: string; audioPath: string; outputPath: string
    offsetMs: number; trimStartMs: number; trimEndMs: number
  }) => Promise<{ success: boolean; error?: string }>
  onExportProgress: (callback: (percent: number) => void) => () => void

  // STRUM auto-chart APIs
  startAutoChart: (options: {
    outputDir: string
    files: string[]
    folders: string[]
    stemFolders?: string[]
    stemSongs?: Array<{
      name?: string
      stems: Partial<Record<'drums' | 'bass' | 'vocals' | 'other' | 'guitar' | 'piano' | 'vocalsHarm2' | 'vocalsHarm3' | 'crowd', string>>
      extras?: string[]
    }>
    urls: string[]
    includeKeys?: boolean
    disableOnlineLookup?: boolean
    skipHarmonies?: boolean
    keepStems?: boolean
    starPower?: boolean
    snapDrums?: boolean
    snapDrumsDivision?: number
    snapDrumsWindowMs?: number
    autoTempo?: boolean
    autoTempoDrift?: boolean
    autoTempoSnap?: boolean
    enabledTracks?: {
      drums?: boolean
      guitar?: boolean
      bass?: boolean
      vocals?: boolean
      harmonies?: boolean
      keys?: boolean
      proKeys?: boolean
    }
    /**
     * Optional user-supplied tempo map. If provided, the first event
     * (sorted by timeSec) overrides STRUM's auto-detected BPM and the
     * full list is written to notes.mid; note ticks are retimed so
     * real-world note positions stay aligned with the audio.
     */
    tempoMap?: Array<{ timeSec: number; bpm: number }>
    /** Single global BPM hint (the user's authoritative Manual BPM). */
    manualBpm?: number
  }) => Promise<{ runId: string }>
  cancelAutoChart: (runId: string) => Promise<boolean>
  onAutoChartProgress: (callback: (event: {
    runId: string
    stage: string
    message: string
    percent?: number
    currentItem?: string
  }) => void) => () => void
  onAutoChartComplete: (callback: (event: {
    runId: string
    success: boolean
    outputDir: string
    songFolders: string[]
    errors: string[]
    urlSongFolders?: Array<{ url: string; songFolder: string }>
  }) => void) => () => void
  onAutoChartError: (callback: (event: {
    runId: string
    message: string
    requirementsPath?: string
  }) => void) => () => void

  // Bootstrapped Python runtime (managed in userData on packaged builds)
  getRuntimeStatus: () => Promise<{
    managed: boolean
    ready: boolean
    installing: boolean
    pythonPath: string
    pythonBuildTag: string
    pythonVersion: string
    isUpgrade: boolean
  }>
  bootstrapRuntime: () => Promise<{ ok: boolean; skipped?: boolean; message?: string }>

  // App update channel (stable vs. beta/pre-release)
  getUpdateChannel: () => Promise<{ betaChannel: boolean }>
  setUpdateChannel: (betaEnabled: boolean) => Promise<{ ok: boolean; betaChannel: boolean }>

  // App updater events
  onUpdaterStatus: (callback: (status: {
    state: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'
    version?: string
    percent?: number
    message?: string
  }) => void) => () => void

  // App menu events
  syncViewPanels: (state: Record<string, boolean>) => void
  onMenuCommand: (callback: (command: string, payload?: unknown) => void) => () => void
}

declare global {
  interface Window {
    electron: ElectronAPI
    api: ChartEditorAPI
  }
}
