import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type { MetadataArtwork, SongMetadataSearchRequest, SongMetadataSearchResult } from '../shared/songMetadata'

// Custom APIs for renderer
const api = {
  // Dialog APIs
  openFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:openFolder'),

  importSongPackage: (): Promise<string | null> =>
    ipcRenderer.invoke('dialog:importSongPackage'),

  // Folder APIs
  scanFolder: (folderPath: string): Promise<Array<{ id: string; path: string; name: string; addedAt: number }>> =>
    ipcRenderer.invoke('folder:scan', folderPath),

  // Dialog APIs
  openAudioDialog: (): Promise<string | null> =>
    ipcRenderer.invoke('dialog:openAudio'),

  openAudioFilesDialog: (): Promise<string[]> =>
    ipcRenderer.invoke('dialog:openAudioFiles'),

  openAudioFolderDialog: (): Promise<string | null> =>
    ipcRenderer.invoke('dialog:openAudioFolder'),

  openOutputFolderDialog: (): Promise<string | null> =>
    ipcRenderer.invoke('dialog:openOutputFolder'),

  showItemInFolder: (filePath: string): Promise<boolean> =>
    ipcRenderer.invoke('dialog:showItemInFolder', filePath),

  getDefaultAutoChartOutputDir: (): Promise<string> =>
    ipcRenderer.invoke('strum:getDefaultOutputFolder'),

  openLyricsFileDialog: (): Promise<{ filePath: string; content: string } | null> =>
    ipcRenderer.invoke('dialog:openLyricsFile'),

  // Song APIs
  createSongFolder: (parentPath: string, folderName: string, audioPath?: string): Promise<{ id: string; path: string; name: string } | null> =>
    ipcRenderer.invoke('song:createFolder', parentPath, folderName, audioPath),

  deleteSongFolder: (songPath: string): Promise<boolean> =>
    ipcRenderer.invoke('song:deleteFolder', songPath),

  importAudio: (songPath: string, audioSourcePath: string): Promise<{ filePath: string; filename: string } | null> =>
    ipcRenderer.invoke('song:importAudio', songPath, audioSourcePath),

  readSongIni: (songPath: string): Promise<Record<string, string | number> | null> =>
    ipcRenderer.invoke('song:readIni', songPath),

  writeSongIni: (songPath: string, metadata: Record<string, unknown>): Promise<boolean> =>
    ipcRenderer.invoke('song:writeIni', songPath, metadata),

  searchSongMetadata: (request: SongMetadataSearchRequest): Promise<SongMetadataSearchResult[]> =>
    ipcRenderer.invoke('song:searchMetadata', request),

  fetchMetadataArtwork: (artwork: MetadataArtwork): Promise<string | null> =>
    ipcRenderer.invoke('song:fetchMetadataArtwork', artwork),

  readSongMidi: (songPath: string): Promise<{ type: 'midi' | 'chart'; data: string } | null> =>
    ipcRenderer.invoke('song:readMidi', songPath),

  writeSongMidi: (songPath: string, midiBase64: string): Promise<boolean> =>
    ipcRenderer.invoke('song:writeMidi', songPath, midiBase64),

  writeSongChart: (songPath: string, chartText: string): Promise<boolean> =>
    ipcRenderer.invoke('song:writeChart', songPath, chartText),

  exportSng: (
    songPath: string,
    metadata: Record<string, unknown>,
    outputPath: string
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('song:exportSng', songPath, metadata, outputPath),

  exportCon: (
    songPath: string,
    metadata: Record<string, unknown>,
    outputPath: string
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('song:exportCon', songPath, metadata, outputPath),

  exportChart: (
    songPath: string,
    metadata: Record<string, unknown>,
    chartText: string,
    outputPath: string
  ): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('song:exportChart', songPath, metadata, chartText, outputPath),

  fileExists: (filePath: string): Promise<boolean> =>
    ipcRenderer.invoke('fs:fileExists', filePath),

  pathExists: (targetPath: string): Promise<boolean> =>
    ipcRenderer.invoke('fs:pathExists', targetPath),

  // Album art APIs
  readAlbumArt: (songPath: string): Promise<string | null> =>
    ipcRenderer.invoke('song:readAlbumArt', songPath),

  writeAlbumArt: (songPath: string, dataUrl: string): Promise<boolean> =>
    ipcRenderer.invoke('song:writeAlbumArt', songPath, dataUrl),

  // Audio APIs
  readAudio: (songPath: string): Promise<{ filePath: string; filename: string }[] | null> =>
    ipcRenderer.invoke('song:readAudio', songPath),

  readAudioJson: (songPath: string): Promise<Record<string, unknown> | null> =>
    ipcRenderer.invoke('audio:readJson', songPath),

  writeAudioJson: (songPath: string, data: unknown): Promise<boolean> =>
    ipcRenderer.invoke('audio:writeJson', songPath, data),

  readVenueJson: (songPath: string): Promise<Record<string, unknown> | null> =>
    ipcRenderer.invoke('venue:readJson', songPath),

  writeVenueJson: (songPath: string, data: unknown): Promise<boolean> =>
    ipcRenderer.invoke('venue:writeJson', songPath, data),

  // Video APIs
  openVideoDialog: (): Promise<string | null> =>
    ipcRenderer.invoke('dialog:openVideo'),

  importVideo: (songPath: string, videoSourcePath: string): Promise<{ filePath: string; filename: string } | null> =>
    ipcRenderer.invoke('video:import', songPath, videoSourcePath),

  scanVideo: (songPath: string): Promise<{ filePath: string; filename: string } | null> =>
    ipcRenderer.invoke('video:scan', songPath),

  readVideoJson: (songPath: string): Promise<Record<string, unknown> | null> =>
    ipcRenderer.invoke('video:readJson', songPath),

  writeVideoJson: (songPath: string, data: unknown): Promise<boolean> =>
    ipcRenderer.invoke('video:writeJson', songPath, data),

  downloadVideoUrl: (songPath: string, url: string): Promise<{ success: boolean; filePath?: string; error?: string }> =>
    ipcRenderer.invoke('video:download-url', songPath, url),

  autoSyncVideo: (songPath: string, videoPath: string): Promise<{
    success: boolean; videoLeadMs?: number; confidence?: number; videoDurationMs?: number; error?: string
  }> =>
    ipcRenderer.invoke('video:auto-sync', songPath, videoPath),

  bakeSyncedMutedVideo: (
    songPath: string,
    videoPath: string,
    videoLeadMs: number,
    clips?: Array<{ startMs: number; sourceStartMs: number; durationMs: number }>
  ): Promise<{
    success: boolean; videoDurationMs?: number; residualStartMs?: number; error?: string
  }> =>
    ipcRenderer.invoke('video:bake-muted', songPath, videoPath, videoLeadMs, clips),

  onDownloadProgress: (callback: (percent: number) => void): (() => void) => {
    const handler = (_event: unknown, percent: number): void => callback(percent)
    ipcRenderer.on('video:download-progress', handler)
    return () => ipcRenderer.removeListener('video:download-progress', handler)
  },

  getWaveformSource: (songPath: string): Promise<{ filePath: string } | null> =>
    ipcRenderer.invoke('audio:waveform', songPath),

  // Export APIs
  saveVideoDialog: (): Promise<string | null> =>
    ipcRenderer.invoke('dialog:saveVideo'),

  exportVideo: (options: {
    videoPath: string; audioPath: string; outputPath: string
    offsetMs: number; trimStartMs: number; trimEndMs: number
  }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('video:export', options),

  onExportProgress: (callback: (percent: number) => void): (() => void) => {
    const handler = (_event: unknown, percent: number): void => callback(percent)
    ipcRenderer.on('video:export-progress', handler)
    return () => ipcRenderer.removeListener('video:export-progress', handler)
  },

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
  }): Promise<{ runId: string }> =>
    ipcRenderer.invoke('strum:start', options),

  cancelAutoChart: (runId: string): Promise<boolean> =>
    ipcRenderer.invoke('strum:cancel', runId),

  onAutoChartProgress: (callback: (event: {
    runId: string
    stage: string
    message: string
    percent?: number
    currentItem?: string
  }) => void): (() => void) => {
    const handler = (_event: unknown, payload: {
      runId: string
      stage: string
      message: string
      percent?: number
      currentItem?: string
    }): void => callback(payload)
    ipcRenderer.on('strum:progress', handler)
    return () => ipcRenderer.removeListener('strum:progress', handler)
  },

  onAutoChartComplete: (callback: (event: {
    runId: string
    success: boolean
    outputDir: string
    songFolders: string[]
    errors: string[]
    urlSongFolders?: Array<{ url: string; songFolder: string }>
  }) => void): (() => void) => {
    const handler = (_event: unknown, payload: {
      runId: string
      success: boolean
      outputDir: string
      songFolders: string[]
      errors: string[]
      urlSongFolders?: Array<{ url: string; songFolder: string }>
    }): void => callback(payload)
    ipcRenderer.on('strum:complete', handler)
    return () => ipcRenderer.removeListener('strum:complete', handler)
  },

  onAutoChartError: (callback: (event: {
    runId: string
    message: string
    requirementsPath?: string
  }) => void): (() => void) => {
    const handler = (_event: unknown, payload: {
      runId: string
      message: string
      requirementsPath?: string
    }): void => callback(payload)
    ipcRenderer.on('strum:error', handler)
    return () => ipcRenderer.removeListener('strum:error', handler)
  },

  getRuntimeStatus: (): Promise<{
    managed: boolean
    ready: boolean
    installing: boolean
    pythonPath: string
    pythonBuildTag: string
    pythonVersion: string
    isUpgrade: boolean
  }> => ipcRenderer.invoke('runtime:status'),

  bootstrapRuntime: (): Promise<{ ok: boolean; skipped?: boolean; message?: string }> =>
    ipcRenderer.invoke('runtime:bootstrap'),

  // App update channel (stable vs. beta/pre-release)
  getUpdateChannel: (): Promise<{ betaChannel: boolean }> =>
    ipcRenderer.invoke('updater:getChannel'),

  setUpdateChannel: (betaEnabled: boolean): Promise<{ ok: boolean; betaChannel: boolean }> =>
    ipcRenderer.invoke('updater:setChannel', betaEnabled),

  // App updater events
  onUpdaterStatus: (callback: (status: {
    state: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'
    version?: string
    percent?: number
    message?: string
  }) => void): (() => void) => {
    const handler = (_event: unknown, status: {
      state: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'
      version?: string
      percent?: number
      message?: string
    }): void => callback(status)
    ipcRenderer.on('updater:status', handler)
    return () => ipcRenderer.removeListener('updater:status', handler)
  },

  // Tell the main process which View-menu panels are currently shown so the
  // native checkboxes match the restored layout.
  syncViewPanels: (state: Record<string, boolean>): void => {
    ipcRenderer.send('menu:sync-view-panels', state)
  },

  // App menu command events
  onMenuCommand: (callback: (command: string, payload?: unknown) => void): (() => void) => {
    const handler = (_event: unknown, data: { command: string; payload?: unknown }): void => {
      callback(data.command, data.payload)
    }
    ipcRenderer.on('menu:command', handler)
    return () => ipcRenderer.removeListener('menu:command', handler)
  }
}

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.api = api
}
