import { app, shell, BrowserWindow, ipcMain, dialog, protocol, net, Menu, screen, session } from 'electron'
import { join, resolve, basename } from 'path'
import { readdir, readFile, writeFile, stat, rename, copyFile, unlink, mkdir, open } from 'fs/promises'
import { existsSync, readFileSync } from 'fs'
import { execFile, spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import { autoUpdater, type UpdateDownloadedEvent } from 'electron-updater'
import icon from '../../resources/icon.png?asset'
import ffmpeg from 'fluent-ffmpeg'
import { cancelAutoChart, getStrumRequirementsPath, killAllRunningJobs, openStrumLogsFolder, resolvePythonCommand, runAutoChart } from './strumIntegration/runner'
import { ensureBootstrappedPython, getRuntimeStatus, isBootstrapTarget } from './strumIntegration/runtimeBootstrap'
import { ensureFreshYtDlp, isYtDlpBlockedError } from './strumIntegration/ytDlpRefresh'
import { fitBoundsToDisplays, loadWindowState, saveWindowState } from './windowState'
import { packSng } from './sngPacker'
import { packRb3con } from './conPacker'
import { exportChartFolder } from './chartExporter'
import { autoSyncVideoToSong, bakeSyncedMutedVideo } from './videoAutoSync'
import { importSng } from './import/sngImporter'
import { importCon } from './import/conImporter'
import {
  ImportCancelledError,
  PartialImportError,
  type ImportConflictPolicy,
  type ImportConflictResolver
} from './import/importPath'
import {
  buildMusicBrainzQuery,
  mergeMetadataResults,
  parseMusicBrainzSearchResponse,
  parseTheAudioDbSearchResponse,
  type MetadataArtwork,
  type SongMetadataSearchRequest,
  type SongMetadataSearchResult
} from '../shared/songMetadata'
import { parseIniFile, serializeIniFile } from '../shared/iniFile'
import { createApplicationMenuTemplate } from './applicationMenu'
import { chromiumSwitchesFor } from './chromiumSwitches'

// Point fluent-ffmpeg at the bundled static binary
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ffmpegPath = require('ffmpeg-static') as string
  ffmpeg.setFfmpegPath(ffmpegPath)
} catch {
  console.warn('[FFmpeg] ffmpeg-static not found — export will use system ffmpeg if available')
}

// Chromium switches (autoplay policy, Windows driver post-processing
// workaround for issue #80 — see chromiumSwitches.ts for the reasoning).
for (const chromiumSwitch of chromiumSwitchesFor(process.platform)) {
  if (chromiumSwitch.value === undefined) app.commandLine.appendSwitch(chromiumSwitch.name)
  else app.commandLine.appendSwitch(chromiumSwitch.name, chromiumSwitch.value)
}

// Enforce a single running OCTAVE instance. Without this, NSIS auto-update
// fails with "two running versions" because the installer refuses to replace
// the binary while another copy is open. The second launch focuses the
// existing window instead.
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
}

// Make sure orphan Python workers are terminated before the app exits so the
// auto-updater installer can take over without "another instance is running"
// errors.
app.on('before-quit', () => {
  try {
    killAllRunningJobs()
  } catch (error) {
    console.warn('[Quit] Failed to terminate STRUM workers:', error)
  }
})

// Track the currently opened project folder for path validation
let allowedProjectPath: string | null = null

type UpdaterState = {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'
  version?: string
  percent?: number
  message?: string
}

const RELEASES_URL = 'https://github.com/opria123/octave/releases/latest'
const RENDERER_CSP = [
  "default-src 'self'",
  is.dev
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'"
    : "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' song-file: https: http: blob:",
  "connect-src 'self' song-file: https: http: blob:"
].join('; ')
const metadataSearchCache = new Map<
  string,
  { expiresAt: number; results: SongMetadataSearchResult[] }
>()
let lastMusicBrainzRequestAt = 0

function broadcastUpdaterState(payload: UpdaterState): void {
  const windows = BrowserWindow.getAllWindows()
  for (const win of windows) {
    win.webContents.send('updater:status', payload)
  }
}

function getMainWindow(): BrowserWindow | undefined {
  return BrowserWindow.getAllWindows()[0]
}

// --- Update channel (stable vs. beta/pre-release) -----------------------
// The renderer owns the user-facing toggle, but the main process needs the
// preference at startup (before the window finishes loading) to decide whether
// to offer pre-release builds. We mirror the flag to a tiny JSON file in
// userData so the very first checkForUpdates() picks the correct channel.
function getUpdateChannelFile(): string {
  return join(app.getPath('userData'), 'update-channel.json')
}

function readBetaChannelPref(): boolean {
  try {
    const parsed = JSON.parse(readFileSync(getUpdateChannelFile(), 'utf-8')) as {
      betaChannel?: boolean
    }
    return parsed.betaChannel === true
  } catch {
    return false
  }
}

async function writeBetaChannelPref(enabled: boolean): Promise<void> {
  try {
    await writeFile(getUpdateChannelFile(), JSON.stringify({ betaChannel: enabled }), 'utf-8')
  } catch (error) {
    console.warn('[Updater] Failed to persist update channel preference:', error)
  }
}

async function isMacAutoInstallSupported(): Promise<boolean> {
  if (process.platform !== 'darwin') return true

  const appBundlePath = resolve(process.execPath, '../..')

  return new Promise((resolveSupport) => {
    execFile('codesign', ['-dv', '--verbose=4', appBundlePath], (error, _stdout, stderr) => {
      if (error) {
        console.warn('[Updater] Could not inspect macOS signature. Assuming manual update flow.', error)
        resolveSupport(false)
        return
      }

      const details = String(stderr ?? '')
      const isAdHoc = details.includes('Signature=adhoc')
      const hasAuthority = /Authority=/i.test(details)
      resolveSupport(!isAdHoc && hasAuthority)
    })
  })
}

async function handleMacCustomInstall(downloadedFile: string, version: string): Promise<void> {
  const win = getMainWindow()
  if (!win) return

  const { response } = await dialog.showMessageBox(win, {
    type: 'info',
    title: 'Update Ready',
    message: `OCTAVE v${version} is ready to install`,
    detail: 'The app will close and restart to apply the update. You may be prompted for your administrator password.',
    buttons: ['Restart Now', 'Later'],
    defaultId: 0,
    cancelId: 1
  })

  if (response !== 0) return

  const currentAppBundle = resolve(process.execPath, '../../..')  // /Applications/OCTAVE.app
  const tempDir = join(app.getPath('temp'), 'octave-update-' + version + '-' + Date.now())
  const scriptPath = join(app.getPath('temp'), 'octave-update-' + Date.now() + '.sh')

  const lines = [
    '#!/bin/bash',
    'sleep 2',
    '',
    "TEMP_DIR='" + tempDir + "'",
    "DOWNLOADED='" + downloadedFile + "'",
    "CURRENT_APP='" + currentAppBundle + "'",
    "SELF='" + scriptPath + "'",
    '',
    'mkdir -p "$TEMP_DIR"',
    'unzip -q -o "$DOWNLOADED" -d "$TEMP_DIR"',
    '',
    'NEW_APP=$(find "$TEMP_DIR" -maxdepth 2 -name "*.app" -type d | head -1)',
    'if [ -z "$NEW_APP" ]; then',
    '  open "$CURRENT_APP"',
    '  rm -rf "$TEMP_DIR"',
    '  rm -f "$SELF"',
    '  exit 1',
    'fi',
    '',
    '# Replace app bundle — try directly first, fall back to admin prompt',
    'if rm -rf "$CURRENT_APP" 2>/dev/null && cp -R "$NEW_APP" "$CURRENT_APP" 2>/dev/null; then',
    '  true',
    'else',
    '  osascript -e "do shell script \\"rm -rf \'$CURRENT_APP\' && cp -R \'$NEW_APP\' \'$CURRENT_APP\'\\" with administrator privileges" 2>/dev/null || true',
    'fi',
    '',
    '# Clear Gatekeeper quarantine flag',
    'xattr -dr com.apple.quarantine "$CURRENT_APP" 2>/dev/null || true',
    '# Re-sign with ad-hoc identity so macOS will launch the updated binary',
    'codesign --force --deep --sign - "$CURRENT_APP" 2>/dev/null || true',
    '',
    'open "$CURRENT_APP"',
    '',
    'rm -rf "$TEMP_DIR"',
    'rm -f "$SELF"',
    ''
  ]

  await writeFile(scriptPath, lines.join('\n'), { mode: 0o755 })

  const child = spawn('bash', [scriptPath], { detached: true, stdio: 'ignore' })
  child.unref()

  app.quit()
}

/** Validate that a path is within the allowed project folder */
function isPathAllowed(targetPath: string): boolean {
  if (!allowedProjectPath) return true // No project opened yet — allow (dialog-gated)
  const resolved = resolve(targetPath)
  // Ensure the path is exactly or a child of the allowed folder (not just a prefix match)
  return resolved === allowedProjectPath || resolved.startsWith(allowedProjectPath + '/') || resolved.startsWith(allowedProjectPath + '\\')
}

const WINDOW_MIN = { width: 1024, height: 600 }
const WINDOW_DEFAULT = { width: 1400, height: 900 }

function createWindow(): void {
  // Restore the last window size / position / maximized state (issue #73).
  const windowStateFile = join(app.getPath('userData'), 'window-state.json')
  const savedWindowState = loadWindowState(windowStateFile)
  const initialBounds = fitBoundsToDisplays(
    savedWindowState,
    screen.getAllDisplays().map((display) => display.workArea),
    WINDOW_DEFAULT,
    WINDOW_MIN
  )

  // Create the browser window.
  const mainWindow = new BrowserWindow({
    ...initialBounds,
    minWidth: WINDOW_MIN.width,
    minHeight: WINDOW_MIN.height,
    show: false,
    autoHideMenuBar: false,
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false, // Required for preload Node.js APIs
      contextIsolation: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.setMenuBarVisibility(true)
    if (savedWindowState?.isMaximized) mainWindow.maximize()
    mainWindow.show()
  })

  // Persist window geometry. getNormalBounds() reports the un-maximized
  // rectangle so a maximized window restores to its previous size when the
  // user un-maximizes it later.
  const persistWindowState = (): void => {
    if (mainWindow.isDestroyed()) return
    saveWindowState(windowStateFile, {
      ...mainWindow.getNormalBounds(),
      isMaximized: mainWindow.isMaximized()
    })
  }
  let windowStateTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleWindowStateSave = (): void => {
    if (windowStateTimer) clearTimeout(windowStateTimer)
    windowStateTimer = setTimeout(persistWindowState, 400)
  }
  mainWindow.on('resize', scheduleWindowStateSave)
  mainWindow.on('move', scheduleWindowStateSave)
  mainWindow.on('close', () => {
    if (windowStateTimer) clearTimeout(windowStateTimer)
    persistWindowState()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function sendMenuCommand(command: string, payload?: unknown): void {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  if (!win) return
  win.webContents.send('menu:command', { command, payload })
}

function createApplicationMenu(): void {
  const template = createApplicationMenuTemplate({
    version: app.getVersion(),
    sendCommand: sendMenuCommand,
    openExternal: (url) => {
      void shell.openExternal(url)
    }
  })

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

// Register custom protocol scheme for streaming local audio files
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'song-file',
    // corsEnabled + the Access-Control-Allow-Origin header in the handler are
    // required for fetch() from the file:// renderer origin: Chromium in
    // Electron >= 39.3 blocks cross-origin fetches to custom schemes that are
    // not CORS-enabled (stems stopped loading after the 39.8 upgrade, #34).
    privileges: { stream: true, supportFetchAPI: true, corsEnabled: true }
  }
])

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.opria123.octave')

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const responseHeaders = details.responseHeaders ?? {}
    responseHeaders['Content-Security-Policy'] = [RENDERER_CSP]
    callback({ responseHeaders })
  })

  // Register protocol handler: song-file://<encoded-path>
  // Only allows access to files within the currently opened project folder
  protocol.handle('song-file', (request) => {
    const raw = request.url.replace('song-file://', '')
    const filePath = decodeURIComponent(raw)
    const resolved = resolve(filePath)

    // Validate: only allow access to files within a known project folder
    if (allowedProjectPath && !resolved.startsWith(allowedProjectPath)) {
      console.error('[song-file] Blocked access outside project folder:', resolved)
      return new Response('Forbidden', { status: 403 })
    }

    const normalized = resolved.replace(/\\/g, '/')
    // On macOS/Linux paths start with /, so file:// + /path = file:///path (correct)
    // On Windows we need file:/// + C:/path
    const fileUrl = normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`
    return net.fetch(fileUrl).then((response) => {
      // The renderer's file:// origin makes every song-file fetch cross-origin,
      // so the response must carry an explicit CORS grant (see
      // registerSchemesAsPrivileged above).
      const headers = new Headers(response.headers)
      headers.set('Access-Control-Allow-Origin', '*')
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
      })
    })
  })

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  // The renderer owns the persisted panel layout; mirror it into the native
  // View menu checkboxes (issue #73).
  ipcMain.on('menu:sync-view-panels', (_event, state: unknown) => {
    const menu = Menu.getApplicationMenu()
    if (!menu || !state || typeof state !== 'object') return
    for (const [panel, visible] of Object.entries(state as Record<string, unknown>)) {
      if (typeof visible !== 'boolean') continue
      const item = menu.getMenuItemById(`view-panel-${panel}`)
      if (item) item.checked = visible
    }
  })

  createWindow()
  createApplicationMenu()

  // Check for updates after window is ready (skip in dev)
  if (!is.dev) {
    let macAutoInstallSupported = true
    if (process.platform === 'darwin') {
      void isMacAutoInstallSupported().then((supported) => {
        macAutoInstallSupported = supported
        if (!supported) {
          console.warn('[Updater] macOS auto-install disabled: app is unsigned/ad-hoc signed.')
        }
      })
    }

    autoUpdater.autoDownload = false
    // Honor the persisted update channel: when the user has opted into the
    // beta channel, electron-updater will also surface GitHub releases that are
    // marked as "pre-release". Stable users never see them.
    autoUpdater.allowPrerelease = readBetaChannelPref()
    autoUpdater.on('checking-for-update', () => {
      console.log('[Updater] Checking for updates...')
      broadcastUpdaterState({ state: 'checking' })
    })
    autoUpdater.on('update-not-available', () => {
      console.log('[Updater] No updates available.')
      const win = getMainWindow()
      win?.setProgressBar(-1)
      broadcastUpdaterState({ state: 'not-available' })
    })
    autoUpdater.on('update-available', (info) => {
      const win = getMainWindow()
      if (!win) return
      broadcastUpdaterState({ state: 'available', version: info.version })
      dialog
        .showMessageBox(win, {
          type: 'info',
          title: 'Update Available',
          message: `A new version (v${info.version}) is available.`,
          detail: 'Would you like to download and install it now?',
          buttons: ['Update', 'Later'],
          defaultId: 0,
          cancelId: 1
        })
        .then(({ response }) => {
          if (response === 0) {
            win.setProgressBar(0)
            broadcastUpdaterState({ state: 'downloading', version: info.version, percent: 0 })
            autoUpdater.downloadUpdate().catch((error) => {
              console.error('[Updater] downloadUpdate failed:', error)
            })
          }
        })
    })
    autoUpdater.on('download-progress', (progress) => {
      const win = getMainWindow()
      const clamped = Math.max(0, Math.min(100, progress.percent))
      if (win) {
        win.setProgressBar(clamped / 100)
      }
      broadcastUpdaterState({
        state: 'downloading',
        percent: clamped,
        message: `${Math.round(clamped)}%`
      })
    })
    autoUpdater.on('update-downloaded', (event: UpdateDownloadedEvent) => {
      const win = getMainWindow()
      if (!win) return
      win.setProgressBar(-1)
      broadcastUpdaterState({ state: 'downloaded', percent: 100 })

      if (process.platform === 'darwin' && !macAutoInstallSupported) {
        void handleMacCustomInstall(event.downloadedFile, event.version)
        return
      }

      dialog
        .showMessageBox(win, {
          type: 'info',
          title: 'Update Ready',
          message: 'Update downloaded. The app will restart to apply it.',
          buttons: ['Restart Now', 'Later'],
          defaultId: 0,
          cancelId: 1
        })
        .then(({ response }) => {
          if (response === 0) {
            // Tear down Python workers BEFORE quitAndInstall so the NSIS
            // installer doesn't see lingering child processes that block the
            // "OCTAVE cannot be closed" check.
            try {
              killAllRunningJobs()
            } catch (error) {
              console.warn('[Updater] Failed to terminate STRUM workers before install:', error)
            }
            // isSilent=true, isForceRunAfter=true — closes & relaunches.
            autoUpdater.quitAndInstall(true, true)
          }
        })
    })
    autoUpdater.on('error', (error) => {
      console.error('[Updater] Failed:', error)
      const win = getMainWindow()
      win?.setProgressBar(-1)

      const rawMessage = String(error instanceof Error ? error.message : error)
      const isMacSignatureFailure =
        process.platform === 'darwin'
        && /code signature|did not pass validation|code requirement/i.test(rawMessage)

      broadcastUpdaterState({
        state: 'error',
        message: isMacSignatureFailure
          ? 'macOS update install failed: code-signature validation. Use manual DMG install.'
          : rawMessage
      })

      if (!win) return
      void dialog.showMessageBox(win, {
        type: 'warning',
        title: isMacSignatureFailure ? 'Update Install Failed' : 'Update Check Failed',
        message: isMacSignatureFailure
          ? 'macOS could not validate the downloaded app update.'
          : 'Could not check for updates.',
        detail: isMacSignatureFailure
          ? `${rawMessage}\n\nThis happens with unsigned or ad-hoc signed builds. Please install the latest DMG manually from:\n${RELEASES_URL}`
          : rawMessage
      })
    })
    autoUpdater.checkForUpdates().catch((error) => {
      console.error('[Updater] checkForUpdates failed:', error)
    })
  }

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.

// ============================================
// IPC Handlers for Chart Editor
// ============================================

// Update channel preference (stable vs. beta/pre-release)
ipcMain.handle('updater:getChannel', () => ({ betaChannel: readBetaChannelPref() }))

ipcMain.handle('updater:setChannel', async (_event, betaEnabled: boolean) => {
  const enabled = betaEnabled === true
  await writeBetaChannelPref(enabled)
  autoUpdater.allowPrerelease = enabled
  // Re-check immediately so opting in/out takes effect without a restart.
  if (!is.dev) {
    try {
      await autoUpdater.checkForUpdates()
    } catch (error) {
      console.error('[Updater] Re-check after channel switch failed:', error)
    }
  }
  return { ok: true, betaChannel: enabled }
})

// Open folder dialog
ipcMain.handle('dialog:openFolder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Select Songs Folder'
  })

  if (result.canceled || result.filePaths.length === 0) {
    return null
  }

  // Track the opened project folder for path validation
  allowedProjectPath = resolve(result.filePaths[0])
  return result.filePaths[0]
})

// Import song package dialog
ipcMain.handle('dialog:importSongPackage', async () => {
  let targetLibrary = allowedProjectPath

  if (!targetLibrary) {
    // No library folder is open yet - ask to open one
    const libChoiceResult = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Select Library Folder', 'Cancel'],
      defaultId: 0,
      title: 'No Library Folder Open',
      message:
        'A song library folder must be open to import packages. Would you like to select a song library folder now?'
    })

    if (libChoiceResult.response === 1) {
      return null
    }

    const libResult = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: 'Select Songs Folder'
    })

    if (libResult.canceled || libResult.filePaths.length === 0) {
      return null
    }

    targetLibrary = resolve(libResult.filePaths[0])
    allowedProjectPath = targetLibrary
  }

  // Select the package file to import
  const fileResult = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    title: 'Select Song Package Files (.sng or rb3con)',
    filters: [
      { name: 'Song Packages', extensions: ['sng', 'con', 'live', 'rb3con'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  })

  if (fileResult.canceled || fileResult.filePaths.length === 0) {
    // If they just opened the library but cancelled the file selection,
    // we should still return the library so it gets loaded in the explorer!
    return targetLibrary
  }

  const failures: Array<{ filePath: string; error: string }> = []
  let importedCount = 0
  let skippedCount = 0
  let cancelled = false
  let conflictPolicy: ImportConflictPolicy | null = null

  const resolveConflict: ImportConflictResolver = async (destinationPath) => {
    if (conflictPolicy) return conflictPolicy

    const conflictResult = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Skip', 'Create New', 'Overwrite', 'Cancel'],
      defaultId: 1,
      cancelId: 3,
      title: 'Song Already Exists',
      message: `A song folder named “${basename(destinationPath)}” already exists.`,
      detail: 'Choose how to handle this and all other conflicts in the current import operation.'
    })
    conflictPolicy = (['skip', 'create-new', 'overwrite', 'cancel'] as const)[
      conflictResult.response
    ]
    return conflictPolicy
  }

  // Import sequentially to keep disk and memory pressure bounded for large packages.
  for (const selectedPath of fileResult.filePaths) {
    try {
      const fileHandle = await open(selectedPath, 'r')
      const magicBuffer = Buffer.alloc(6)
      try {
        await fileHandle.read(magicBuffer, 0, 6, 0)
      } finally {
        await fileHandle.close()
      }

      const magic6 = magicBuffer.toString('ascii')
      const magic4 = magicBuffer.subarray(0, 4).toString('ascii')
      let importedSongs = 0
      if (magic6 === 'SNGPKG') {
        importedSongs = (await importSng(selectedPath, targetLibrary, resolveConflict)) ? 1 : 0
      } else if (magic4 === 'CON ' || magic4 === 'LIVE' || magic4 === 'PIRS') {
        importedSongs = (await importCon(selectedPath, targetLibrary, resolveConflict)).length
      } else {
        throw new Error('Unrecognized package header')
      }
      if (importedSongs > 0) importedCount += 1
      else skippedCount += 1
    } catch (error) {
      const partialDirs =
        error instanceof ImportCancelledError || error instanceof PartialImportError
          ? error.importedDirs
          : []
      if (partialDirs.length > 0) importedCount += 1
      if (error instanceof ImportCancelledError) {
        cancelled = true
        break
      }
      const message = error instanceof Error ? error.message : String(error)
      failures.push({ filePath: selectedPath, error: message })
      console.error(`Failed to import package file ${selectedPath}:`, error)
    }
  }

  const failureDetails = failures
    .map(({ filePath, error }) => `• ${filePath.split(/[\\/]/).pop()}: ${error}`)
    .join('\n')
  await dialog.showMessageBox({
    type: failures.length === 0 ? 'info' : importedCount > 0 ? 'warning' : 'error',
    title: cancelled
      ? 'Import Cancelled'
      : failures.length === 0
        ? 'Import Complete'
        : 'Import Completed with Errors',
    message: `${importedCount} package${importedCount === 1 ? '' : 's'} imported${skippedCount ? `; ${skippedCount} skipped` : ''}.`,
    ...(failureDetails ? { detail: failureDetails } : {})
  })

  return targetLibrary
})

// Open audio file dialog
ipcMain.handle('dialog:openAudio', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    title: 'Select Audio File',
    filters: [
      { name: 'Audio Files', extensions: ['ogg', 'mp3', 'opus', 'wav'] }
    ]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

ipcMain.handle('dialog:openAudioFiles', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile', 'multiSelections'],
    title: 'Select Audio Files',
    filters: [
      { name: 'Audio Files', extensions: ['ogg', 'mp3', 'opus', 'wav', 'flac'] }
    ]
  })
  if (result.canceled || result.filePaths.length === 0) return []
  return result.filePaths
})

ipcMain.handle('dialog:openAudioFolder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Select Audio Input Folder'
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

ipcMain.handle('dialog:openOutputFolder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Select Auto-Chart Output Folder'
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

// Reveal file in OS file explorer
ipcMain.handle('dialog:showItemInFolder', async (_event, filePath: string) => {
  try {
    const resolvedPath = resolve(filePath)
    
    // Validate path exists and is a file
    const fStat = await stat(resolvedPath)
    if (!fStat.isFile()) {
      return false
    }

    // Safety check: must be a .sng export or belong to the active project folder
    const isSng = resolvedPath.toLowerCase().endsWith('.sng')
    const isProjectFile = allowedProjectPath && (resolvedPath === allowedProjectPath || resolvedPath.startsWith(allowedProjectPath + '/') || resolvedPath.startsWith(allowedProjectPath + '\\'))
    
    if (!isSng && !isProjectFile) {
      console.warn('[Security] Refusing to reveal path outside allowed boundaries:', resolvedPath)
      return false
    }

    shell.showItemInFolder(resolvedPath)
    return true
  } catch (error) {
    console.error('Error showing item in folder:', error)
    return false
  }
})

ipcMain.handle('strum:getDefaultOutputFolder', async () => {
  const defaultOutputFolder = join(app.getPath('documents'), 'OCTAVE', 'Auto-Chart Output')
  await mkdir(defaultOutputFolder, { recursive: true })
  return defaultOutputFolder
})

ipcMain.handle('strum:start', async (_event, options: {
  outputDir: string
  files: string[]
  folders: string[]
  stemFolders?: string[]
  stemSongs?: Array<{ name?: string; stems: Record<string, string>; extras?: string[] }>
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
  tempoMap?: Array<{ timeSec: number; bpm: number }>
  manualBpm?: number
}) => {
  const runId = randomUUID()

  void runAutoChart({
    runId,
    outputDir: options.outputDir,
    files: options.files,
    folders: options.folders,
    stemFolders: options.stemFolders ?? [],
    stemSongs: options.stemSongs ?? [],
    urls: options.urls,
    includeKeys: options.includeKeys,
    disableOnlineLookup: options.disableOnlineLookup,
    skipHarmonies: options.skipHarmonies,
    keepStems: options.keepStems,
    starPower: options.starPower,
    snapDrums: options.snapDrums,
    snapDrumsDivision: options.snapDrumsDivision,
    snapDrumsWindowMs: options.snapDrumsWindowMs,
    autoTempo: options.autoTempo,
    autoTempoDrift: options.autoTempoDrift,
    autoTempoSnap: options.autoTempoSnap,
    enabledTracks: options.enabledTracks,
    tempoMap: options.tempoMap,
    manualBpm: options.manualBpm
  })
    .then((result) => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('strum:complete', { runId, ...result })
      }
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send('strum:error', {
          runId,
          message,
          requirementsPath: getStrumRequirementsPath()
        })
      }
    })

  return { runId }
})

ipcMain.handle('strum:cancel', async (_event, runId: string) => {
  return await cancelAutoChart(runId)
})

ipcMain.handle('runtime:status', async () => {
  if (!isBootstrapTarget()) {
    // In dev we use the system / configured Python — runtime is always "ready"
    // from the renderer's POV.
    return {
      managed: false,
      ready: true,
      installing: false,
      pythonPath: '',
      pythonBuildTag: '',
      pythonVersion: '',
      isUpgrade: false
    }
  }
  const status = getRuntimeStatus(getStrumRequirementsPath())
  return { managed: true, ...status }
})

ipcMain.handle('runtime:bootstrap', async () => {
  if (!isBootstrapTarget()) {
    return { ok: true, skipped: true }
  }
  try {
    await ensureBootstrappedPython(getStrumRequirementsPath(), 'runtime-setup')
    return { ok: true, skipped: false }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send('strum:error', {
        runId: 'runtime-setup',
        message,
        requirementsPath: getStrumRequirementsPath()
      })
    }
    return { ok: false, message }
  }
})

ipcMain.handle('strum:openLogs', async () => {
  await openStrumLogsFolder()
})

// Open lyric/subtitle file dialog (.lrc/.srt/.ttml)
ipcMain.handle('dialog:openLyricsFile', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    title: 'Select Lyric File',
    filters: [
      { name: 'Lyric Files', extensions: ['lrc', 'srt', 'ttml'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  })

  if (result.canceled || result.filePaths.length === 0) return null

  const filePath = result.filePaths[0]
  try {
    const content = await readFile(filePath, 'utf-8')
    return { filePath, content }
  } catch (error) {
    console.error('Error reading lyric file:', error)
    return null
  }
})

// Scan folder for song directories (folders containing song.ini)
ipcMain.handle('folder:scan', async (_event, folderPath: string) => {
  const songs: Array<{ id: string; path: string; name: string; addedAt: number }> = []

  try {
    // Check if the opened folder itself is a song (contains song.ini)
    const selfIniPath = join(folderPath, 'song.ini')
    try {
      await stat(selfIniPath)
      const folderStat = await stat(folderPath)
      const folderName = folderPath.split(/[\\/]/).pop() || 'song'
      songs.push({
        id: folderName,
        path: folderPath,
        name: folderName,
        addedAt: folderStat.birthtimeMs || folderStat.ctimeMs
      })
    } catch {
      // Not a song folder itself — scan children
    }

    // Also scan child directories for songs
    const entries = await readdir(folderPath, { withFileTypes: true })

    for (const entry of entries) {
      if (entry.isDirectory()) {
        const songPath = join(folderPath, entry.name)
        const iniPath = join(songPath, 'song.ini')

        try {
          await stat(iniPath)
          const folderStat = await stat(songPath)
          songs.push({
            id: entry.name,
            path: songPath,
            name: entry.name,
            addedAt: folderStat.birthtimeMs || folderStat.ctimeMs
          })
        } catch {
          // No song.ini, skip this folder
        }
      }
    }
  } catch (error) {
    console.error('Error scanning folder:', error)
    throw error
  }

  // Only establish the security boundary after a successful scan. This lets a
  // failed saved-folder scan fall back to a valid folder without leaving paths
  // pinned to the missing or inaccessible location.
  if (!allowedProjectPath) {
    allowedProjectPath = resolve(folderPath)
  }

  return songs
})

// Create a new song folder with a default song.ini
ipcMain.handle('song:createFolder', async (_event, parentPath: string, folderName: string, audioSourcePath?: string) => {
  if (!isPathAllowed(parentPath)) return null
  // Sanitize folder name
  const safeName = folderName.replace(/[<>:"/\\|?*]/g, '_').trim()
  if (!safeName) return null
  const songPath = join(parentPath, safeName)
  try {
    await mkdir(songPath, { recursive: true })
    // Write a minimal song.ini
    const ini = `[song]\nname = ${safeName}\nartist = Unknown Artist\ncharter = OCTAVE\n`
    await writeFile(join(songPath, 'song.ini'), ini, 'utf-8')
    // Copy audio file into song folder if provided
    if (audioSourcePath) {
      const audioName = basename(audioSourcePath)
      await copyFile(audioSourcePath, join(songPath, audioName))
    }
    // Update allowed path to include this new folder
    allowedProjectPath = resolve(parentPath)
    return { id: safeName, path: songPath, name: safeName }
  } catch (error) {
    console.error('Error creating song folder:', error)
    return null
  }
})

// Delete a song folder (moves to OS trash)
ipcMain.handle('song:deleteFolder', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return false
  try {
    await shell.trashItem(resolve(songPath))
    return true
  } catch (error) {
    console.error('Error deleting song folder:', error)
    return false
  }
})

// Read song.ini file
ipcMain.handle('song:readIni', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const iniPath = join(songPath, 'song.ini')

  try {
    const content = await readFile(iniPath, 'utf-8')
    return parseIniFile(content)
  } catch (error) {
    console.error('Error reading song.ini:', error)
    return null
  }
})

// Write song.ini file
ipcMain.handle('song:writeIni', async (_event, songPath: string, metadata: Record<string, unknown>) => {
  if (!isPathAllowed(songPath)) return false
  const iniPath = join(songPath, 'song.ini')

  try {
    const content = serializeIniFile(metadata)
    await writeFile(iniPath, content, 'utf-8')
    return true
  } catch (error) {
    console.error('Error writing song.ini:', error)
    return false
  }
})

ipcMain.handle('song:searchMetadata', async (_event, rawRequest: SongMetadataSearchRequest) => {
  const requestedArtist = rawRequest.artist.trim()
  const request = {
    artist: /^unknown(?: artist)?$/i.test(requestedArtist)
      ? ''
      : requestedArtist.slice(0, 120),
    title: rawRequest.title.trim().slice(0, 160),
    durationMs: rawRequest.durationMs
  }
  if (!request.title) return []
  const cacheKey = `${request.artist}\n${request.title}\n${request.durationMs ?? ''}`.toLocaleLowerCase()
  const cached = metadataSearchCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.results

  const musicBrainzRequest = async (): Promise<SongMetadataSearchResult[]> => {
    // MusicBrainz asks clients to stay at or below one request per second.
    // Reserve the slot before sleeping so overlapping searches queue behind
    // each other instead of firing together.
    const slot = Math.max(Date.now(), lastMusicBrainzRequestAt + 1000)
    lastMusicBrainzRequestAt = slot
    const waitMs = slot - Date.now()
    if (waitMs > 0) await new Promise((resolveWait) => setTimeout(resolveWait, waitMs))
    const params = new URLSearchParams({
      query: buildMusicBrainzQuery(request),
      fmt: 'json',
      limit: '15'
    })
    const response = await net.fetch(`https://musicbrainz.org/ws/2/recording/?${params}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': `OCTAVE/${app.getVersion()} (https://github.com/opria123/octave)`
      }
    })
    if (!response.ok) throw new Error(`MusicBrainz search failed (${response.status}).`)
    return parseMusicBrainzSearchResponse(await response.json(), request)
  }

  const theAudioDbRequest = async (): Promise<SongMetadataSearchResult[]> => {
    if (!request.artist) return []
    const params = new URLSearchParams({ s: request.artist, t: request.title })
    const response = await net.fetch(
      `https://www.theaudiodb.com/api/v1/json/123/searchtrack.php?${params}`
    )
    if (!response.ok) throw new Error(`TheAudioDB search failed (${response.status}).`)
    return parseTheAudioDbSearchResponse(await response.json(), request)
  }

  const providerResults = await Promise.allSettled([musicBrainzRequest(), theAudioDbRequest()])
  const successful = providerResults.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : []
  )
  if (successful.length === 0) throw new Error('All metadata providers failed.')
  const results = mergeMetadataResults(...successful)
  metadataSearchCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60_000, results })
  return results
})

ipcMain.handle('song:fetchMetadataArtwork', async (_event, artwork: MetadataArtwork) => {
  let artworkUrl: string
  if (artwork.source === 'cover-art-archive') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(artwork.releaseGroupId)) {
      return null
    }
    artworkUrl = `https://coverartarchive.org/release-group/${artwork.releaseGroupId}/front-500`
  } else {
    const url = new URL(artwork.url)
    if (url.protocol !== 'https:' || !['theaudiodb.com', 'www.theaudiodb.com', 'r2.theaudiodb.com'].includes(url.hostname)) {
      return null
    }
    artworkUrl = url.toString()
  }

  const response = await net.fetch(artworkUrl, {
    headers: { 'User-Agent': `OCTAVE/${app.getVersion()} (https://github.com/opria123/octave)` }
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`Cover Art Archive lookup failed (${response.status}).`)
  const contentType = response.headers.get('content-type')?.split(';')[0]
  if (contentType !== 'image/jpeg' && contentType !== 'image/png') return null
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > 10 * 1024 * 1024) throw new Error('Album artwork is too large to import.')
  return `data:${contentType};base64,${buffer.toString('base64')}`
})

// Read notes.mid file (also returns chart format info)
ipcMain.handle('song:readMidi', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const midiPath = join(songPath, 'notes.mid')
  const chartPath = join(songPath, 'notes.chart')

  try {
    const buffer = await readFile(midiPath)
    // Verify it's a real MIDI file (starts with "MThd")
    if (buffer.length >= 4 && buffer[0] === 0x4D && buffer[1] === 0x54 && buffer[2] === 0x68 && buffer[3] === 0x64) {
      return { type: 'midi', data: buffer.toString('base64') }
    }
    console.warn('notes.mid exists but is not a valid MIDI file:', midiPath)
    return null
  } catch {
    // notes.mid not found — try notes.chart
    try {
      const chartBuffer = await readFile(chartPath, 'utf-8')
      console.log('Loading notes.chart:', chartPath)
      return { type: 'chart', data: chartBuffer }
    } catch {
      // Neither file found
      return null
    }
  }
})

// Write notes.mid file — with backup + validation + atomic write
const MAX_BACKUPS = 3

ipcMain.handle('song:writeMidi', async (_event, songPath: string, midiBase64: string) => {
  if (!isPathAllowed(songPath)) return false
  const midiPath = join(songPath, 'notes.mid')
  const tempPath = join(songPath, 'notes.mid.tmp')

  try {
    const buffer = Buffer.from(midiBase64, 'base64')

    // 1. Validate: must be a real MIDI file (MThd header) with meaningful content
    if (buffer.length < 14) {
      console.error('Refusing to write notes.mid — file too small:', buffer.length, 'bytes')
      return false
    }
    if (buffer[0] !== 0x4D || buffer[1] !== 0x54 || buffer[2] !== 0x68 || buffer[3] !== 0x64) {
      console.error('Refusing to write notes.mid — invalid MIDI header')
      return false
    }
    // A header-only MIDI with no tracks is ~14-22 bytes; require at least some track data
    if (buffer.length < 50) {
      console.error('Refusing to write notes.mid — no track data, only', buffer.length, 'bytes')
      return false
    }

    // 2. Backup: rotate existing file before overwriting (keep last N backups)
    if (existsSync(midiPath)) {
      try {
        // Rotate backups: .bak3 → delete, .bak2 → .bak3, .bak1 → .bak2, current → .bak1
        for (let i = MAX_BACKUPS; i >= 1; i--) {
          const older = join(songPath, `notes.mid.bak${i}`)
          if (i === MAX_BACKUPS) {
            if (existsSync(older)) await unlink(older)
          } else {
            const newer = join(songPath, `notes.mid.bak${i + 1}`)
            if (existsSync(older)) await rename(older, newer)
          }
        }
        await copyFile(midiPath, join(songPath, 'notes.mid.bak1'))
      } catch (backupErr) {
        console.warn('Backup rotation failed (continuing save):', backupErr)
      }
    }

    // 3. Atomic write: write to temp file, then rename over original
    await writeFile(tempPath, buffer)
    await rename(tempPath, midiPath)

    return true
  } catch (error) {
    console.error('Error writing notes.mid:', error)
    // Clean up temp file if it exists
    try { if (existsSync(tempPath)) await unlink(tempPath) } catch { /* ignore */ }
    return false
  }
})

// Write notes.chart file — with backup + atomic write
ipcMain.handle('song:writeChart', async (_event, songPath: string, chartText: string) => {
  if (!isPathAllowed(songPath)) return false
  const chartPath = join(songPath, 'notes.chart')
  const tempPath = join(songPath, 'notes.chart.tmp')

  try {
    if (!chartText || chartText.length < 20) {
      console.error('Refusing to write notes.chart — content too small:', chartText?.length)
      return false
    }

    // Backup: rotate existing file before overwriting
    if (existsSync(chartPath)) {
      try {
        for (let i = MAX_BACKUPS; i >= 1; i--) {
          const older = join(songPath, `notes.chart.bak${i}`)
          if (i === MAX_BACKUPS) {
            if (existsSync(older)) await unlink(older)
          } else {
            const newer = join(songPath, `notes.chart.bak${i + 1}`)
            if (existsSync(older)) await rename(older, newer)
          }
        }
        await copyFile(chartPath, join(songPath, 'notes.chart.bak1'))
      } catch (backupErr) {
        console.warn('Chart backup rotation failed (continuing save):', backupErr)
      }
    }

    // Atomic write: write to temp file, then rename
    await writeFile(tempPath, chartText, 'utf-8')
    await rename(tempPath, chartPath)

    return true
  } catch (error) {
    console.error('Error writing notes.chart:', error)
    try { if (existsSync(tempPath)) await unlink(tempPath) } catch { /* ignore */ }
    return false
  }
})

// Export song to .sng package
ipcMain.handle('song:exportSng', async (_event, songPath: string, metadata: Record<string, unknown>, outputPath: string) => {
  if (!isPathAllowed(songPath)) {
    return { success: false, error: 'Path to song directory not allowed' }
  }

  const resolvedOutput = resolve(outputPath)
  if (!resolvedOutput.toLowerCase().endsWith('.sng')) {
    return { success: false, error: 'Output path must end with .sng extension' }
  }

  const parentDir = resolve(resolvedOutput, '..')
  try {
    const parentStat = await stat(parentDir)
    if (!parentStat.isDirectory()) {
      return { success: false, error: 'Output directory does not exist' }
    }
  } catch {
    return { success: false, error: 'Output directory does not exist or is inaccessible' }
  }

  try {
    await packSng(songPath, metadata as Record<string, string | number | boolean>, resolvedOutput)
    return { success: true }
  } catch (error) {
    console.error('Error packing SNG:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
})

// Export song to .con (Rock Band 3 STFS) package
ipcMain.handle(
  'song:exportCon',
  async (_event, songPath: string, metadata: Record<string, unknown>, outputPath: string) => {
    if (!isPathAllowed(songPath)) {
      return { success: false, error: 'Path to song directory not allowed' }
    }

    const resolvedOutput = resolve(outputPath)
    const parentDir = resolve(resolvedOutput, '..')
    try {
      const parentStat = await stat(parentDir)
      if (!parentStat.isDirectory()) {
        return { success: false, error: 'Output directory does not exist' }
      }
    } catch {
      return { success: false, error: 'Output directory does not exist or is inaccessible' }
    }

    try {
      await packRb3con(
        songPath,
        metadata as Record<string, string | number | boolean>,
        resolvedOutput
      )
      return { success: true }
    } catch (error) {
      console.error('Error packing CON:', error)
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
)

// Export song to a Clone Hero .chart song folder (issue #77)
ipcMain.handle(
  'song:exportChart',
  async (
    _event,
    songPath: string,
    metadata: Record<string, unknown>,
    chartText: string,
    outputPath: string
  ) => {
    if (!isPathAllowed(songPath)) {
      return { success: false, error: 'Path to song directory not allowed' }
    }

    const resolvedOutput = resolve(outputPath)
    const parentDir = resolve(resolvedOutput, '..')
    try {
      const parentStat = await stat(parentDir)
      if (!parentStat.isDirectory()) {
        return { success: false, error: 'Output directory does not exist' }
      }
    } catch {
      return { success: false, error: 'Output directory does not exist or is inaccessible' }
    }

    try {
      await exportChartFolder(songPath, metadata, chartText, resolvedOutput)
      return { success: true }
    } catch (error) {
      console.error('Error exporting .chart folder:', error)
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
)

// Check if anything (file or folder) exists at a path
ipcMain.handle('fs:pathExists', async (_event, targetPath: string) => {
  try {
    await stat(resolve(targetPath))
    return true
  } catch {
    return false
  }
})

// Check if a file exists
ipcMain.handle('fs:fileExists', async (_event, filePath: string) => {
  try {
    const resolvedPath = resolve(filePath)
    const s = await stat(resolvedPath)
    return s.isFile()
  } catch {
    return false
  }
})

// Read video.json (video sync/clip data)
ipcMain.handle('video:readJson', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const jsonPath = join(songPath, 'video.json')
  try {
    const content = await readFile(jsonPath, 'utf-8')
    return JSON.parse(content)
  } catch {
    return null
  }
})

// Write video.json (video sync/clip data)
ipcMain.handle('video:writeJson', async (_event, songPath: string, data: unknown) => {
  if (!isPathAllowed(songPath)) return false
  const jsonPath = join(songPath, 'video.json')
  try {
    await writeFile(jsonPath, JSON.stringify(data, null, 2), 'utf-8')
    return true
  } catch (error) {
    console.error('Error writing video.json:', error)
    return false
  }
})

// Read audio.json (audio sync/clip data)
ipcMain.handle('audio:readJson', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const jsonPath = join(songPath, 'audio.json')
  try {
    const content = await readFile(jsonPath, 'utf-8')
    return JSON.parse(content)
  } catch {
    return null
  }
})

// Write audio.json (audio sync/clip data)
ipcMain.handle('audio:writeJson', async (_event, songPath: string, data: unknown) => {
  if (!isPathAllowed(songPath)) return false
  const jsonPath = join(songPath, 'audio.json')
  try {
    await writeFile(jsonPath, JSON.stringify(data, null, 2), 'utf-8')
    return true
  } catch (error) {
    console.error('Error writing audio.json:', error)
    return false
  }
})

// Read venue.json (venue track data)
ipcMain.handle('venue:readJson', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const jsonPath = join(songPath, 'venue.json')
  try {
    const content = await readFile(jsonPath, 'utf-8')
    return JSON.parse(content)
  } catch {
    return null
  }
})

// Write venue.json (venue track data)
ipcMain.handle('venue:writeJson', async (_event, songPath: string, data: unknown) => {
  if (!isPathAllowed(songPath)) return false
  const jsonPath = join(songPath, 'venue.json')
  try {
    await writeFile(jsonPath, JSON.stringify(data, null, 2), 'utf-8')
    return true
  } catch (error) {
    console.error('Error writing venue.json:', error)
    return false
  }
})

// Read album art (album.png, album.jpg, or album.jpeg)
ipcMain.handle('song:readAlbumArt', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const extensions = ['png', 'jpg', 'jpeg']

  for (const ext of extensions) {
    const artPath = join(songPath, `album.${ext}`)
    try {
      const buffer = await readFile(artPath)
      const mimeType = ext === 'png' ? 'image/png' : 'image/jpeg'
      return `data:${mimeType};base64,${buffer.toString('base64')}`
    } catch {
      // Try next extension
    }
  }

  return null
})

// Write album art
ipcMain.handle('song:writeAlbumArt', async (_event, songPath: string, dataUrl: string) => {
  if (!isPathAllowed(songPath)) return false
  try {
    // Parse data URL
    const matches = dataUrl.match(/^data:image\/(png|jpeg|jpg);base64,(.+)$/)
    if (!matches) return false

    const ext = matches[1] === 'jpeg' ? 'jpg' : matches[1]
    const base64Data = matches[2]
    const buffer = Buffer.from(base64Data, 'base64')

    const artPath = join(songPath, `album.${ext}`)
    await writeFile(artPath, buffer)
    await Promise.allSettled(
      ['png', 'jpg', 'jpeg']
        .filter((candidate) => candidate !== ext)
        .map((candidate) => unlink(join(songPath, `album.${candidate}`)))
    )
    return true
  } catch (error) {
    console.error('Error writing album art:', error)
    return false
  }
})

// Import an audio file into an existing song folder
ipcMain.handle('song:importAudio', async (_event, songPath: string, audioSourcePath: string) => {
  if (!isPathAllowed(songPath)) return null
  try {
    const filename = basename(audioSourcePath)
    const destPath = join(songPath, filename)
    // Only copy if source isn't already in the song folder
    const srcDir = audioSourcePath.substring(0, audioSourcePath.lastIndexOf(basename(audioSourcePath)) - 1)
    if (srcDir !== songPath) {
      await copyFile(audioSourcePath, destPath)
    }
    return { filePath: destPath, filename }
  } catch (error) {
    console.error('Error importing audio:', error)
    return null
  }
})

// Read audio files - returns audio stems found in the song folder.
// `song.{ogg,opus,mp3,wav}` is always included alongside the per-instrument
// stems: in the CH/YARG convention song.ogg is the backing/catch-all track
// (the Demucs "other" stem in auto-charted songs) and the games mix it with
// every stem at playback, so the editor does the same (issue #45). Legacy
// OCTAVE exports wrote a silent song.ogg next to the stems — mixing that in
// is harmless.
ipcMain.handle('song:readAudio', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const audioExtensions = ['.ogg', '.mp3', '.opus', '.wav']
  const results: { filePath: string; filename: string }[] = []

  try {
    const entries = await readdir(songPath)
    for (const entry of entries) {
      const lastDot = entry.lastIndexOf('.')
      if (lastDot < 0) continue
      const ext = entry.substring(lastDot).toLowerCase()
      if (!audioExtensions.includes(ext)) continue
      const audioPath = join(songPath, entry)
      try {
        await stat(audioPath)
      } catch {
        continue
      }
      results.push({ filePath: audioPath, filename: entry })
    }
  } catch {
    // Folder not readable
  }

  return results.length > 0 ? results : null
})

// ============================================
// Video Import IPC Handlers
// ============================================

// Open video file dialog
ipcMain.handle('dialog:openVideo', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    title: 'Import Video',
    filters: [
      { name: 'Video Files', extensions: ['mp4', 'webm', 'mkv', 'avi', 'mov', 'wmv', 'flv'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

// Copy video into song folder so it's portable
ipcMain.handle('video:import', async (_event, songPath: string, videoSourcePath: string) => {
  if (!isPathAllowed(songPath)) return null
  try {
    const ext = videoSourcePath.substring(videoSourcePath.lastIndexOf('.')).toLowerCase()
    const destFilename = `video${ext}`
    const destPath = join(songPath, destFilename)
    // Only copy if source isn't already in the song folder
    const srcDir = resolve(videoSourcePath, '..')
    if (srcDir !== resolve(songPath)) {
      await copyFile(videoSourcePath, destPath)
    }
    return { filePath: destPath, filename: destFilename }
  } catch (error) {
    console.error('Error importing video:', error)
    return null
  }
})

// Scan song folder for existing video files
ipcMain.handle('video:scan', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const videoExtensions = ['.mp4', '.webm', '.mkv', '.avi', '.mov', '.wmv', '.flv']
  try {
    const entries = await readdir(songPath)
    for (const entry of entries) {
      const ext = entry.substring(entry.lastIndexOf('.')).toLowerCase()
      if (videoExtensions.includes(ext)) {
        const videoPath = join(songPath, entry)
        try {
          await stat(videoPath)
          return { filePath: videoPath, filename: entry }
        } catch { /* skip */ }
      }
    }
  } catch { /* folder not readable */ }
  return null
})

// Re-encode a downloaded video into a VP8/.webm container. YARG's Unity video
// player on Linux ONLY decodes VP8-in-webm; H.264/VP9/AV1 all produce a black
// screen with audio. YouTube never serves VP8, so on Linux we must transcode
// after download. Returns the path to the new .webm (and removes the source).
function transcodeVideoToVp8Webm(inputPath: string, songPath: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const outPath = join(songPath, 'video.webm')
    ffmpeg(inputPath)
      .videoCodec('libvpx')
      .audioCodec('libopus')
      // yuv420p 8-bit + capped bitrate keeps it inside Unity's VP8 decoder.
      .outputOptions(['-pix_fmt', 'yuv420p', '-b:v', '3M', '-deadline', 'good', '-cpu-used', '2', '-b:a', '128k'])
      .on('end', () => {
        // Drop the source file so YARG doesn't pick the undecodable one.
        if (resolve(inputPath) !== resolve(outPath)) {
          unlink(inputPath).catch(() => { /* best-effort cleanup */ })
        }
        resolvePromise(outPath)
      })
      .on('error', (err) => rejectPromise(err))
      .save(outPath)
  })
}

// Download video from URL (YouTube, etc.) using yt-dlp
ipcMain.handle('video:download-url', async (event, songPath: string, url: string) => {
  if (!isPathAllowed(songPath)) return { success: false, error: 'Invalid path' }
  // Validate URL scheme — only allow http(s)
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { success: false, error: 'Only HTTP/HTTPS URLs are allowed' }
    }
  } catch {
    return { success: false, error: 'Invalid URL' }
  }
  const isLinux = process.platform === 'linux'
  const outputTemplate = join(songPath, 'video.%(ext)s')
  // Prefer H.264 (avc1) 8-bit and explicitly avoid AV1/VP9, which YARG's Unity
  // VideoPlayer can't decode (black screen, audio still plays). Capping at
  // 1080p keeps us inside YouTube's H.264 availability (4K is AV1/VP9 only) and
  // also matches YARG's recommended background resolution. On Linux the file is
  // transcoded to VP8/webm afterwards regardless of what's downloaded here.
  const ytDlpArgs = [
    '-f',
    'bestvideo[vcodec^=avc1][height<=1080]+bestaudio[ext=m4a]/best[vcodec^=avc1][height<=1080]/bestvideo[ext=mp4][height<=1080]+bestaudio/best[ext=mp4]/best',
    '--merge-output-format', 'mp4',
    '-o', outputTemplate,
    '--no-playlist',
    '--progress',
    '--newline',
    url
  ]

  // Resolve the same Python the auto-charter uses (bundled runtime in
  // packaged builds, .venv/system Python in dev) so we can invoke yt_dlp
  // as a module instead of relying on a `yt-dlp` CLI on PATH — the
  // packaged app doesn't ship one and most users don't have it either.
  let pythonCmd: { command: string; baseArgs: string[] }
  try {
    pythonCmd = await resolvePythonCommand()
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
  const args = [...pythonCmd.baseArgs, '-m', 'yt_dlp', ...ytDlpArgs]

  // YouTube breaks stale yt-dlp builds every few weeks (HTTP 403 on the
  // media URL). Do a throttled in-place upgrade first, and if the download is
  // still rejected, force a refresh and retry once with the newer build.
  await ensureFreshYtDlp(pythonCmd)

  const attemptDownload = (): Promise<{ success: boolean; filePath?: string; error?: string }> => new Promise((resolvePromise) => {
    console.log('[yt-dlp] Starting download:', url)
    const proc = execFile(pythonCmd.command, args, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        console.error('[yt-dlp] Error:', error.message)
        console.error('[yt-dlp] stderr:', stderr)
        resolvePromise({ success: false, error: error.message })
        return
      }
      console.log('[yt-dlp] Done:', stdout.slice(-200))
      // Locate the downloaded file, then (on Linux) transcode it to VP8/webm so
      // YARG can actually decode it.
      const finalize = async (downloadedPath: string): Promise<void> => {
        if (!isLinux) {
          resolvePromise({ success: true, filePath: downloadedPath })
          return
        }
        try {
          event.sender.send('video:download-progress', 99)
          const webmPath = await transcodeVideoToVp8Webm(downloadedPath, songPath)
          resolvePromise({ success: true, filePath: webmPath })
        } catch (err) {
          console.error('[yt-dlp] Linux VP8 transcode failed:', err)
          resolvePromise({
            success: false,
            error: `Video downloaded but could not be converted for Linux playback: ${err instanceof Error ? err.message : String(err)}`
          })
        }
      }
      // Find the output file (video.mp4 or similar)
      const expectedPath = join(songPath, 'video.mp4')
      if (existsSync(expectedPath)) {
        void finalize(expectedPath)
      } else {
        // Look for any video.* file
        readdir(songPath).then((entries) => {
          const videoFile = entries.find((e) => e.startsWith('video.') && !e.endsWith('.part'))
          if (videoFile) {
            void finalize(join(songPath, videoFile))
          } else {
            resolvePromise({ success: false, error: 'Download completed but output file not found' })
          }
        }).catch(() => resolvePromise({ success: false, error: 'Could not read output directory' }))
      }
    })

    // Forward progress to renderer
    if (proc.stderr) {
      proc.stderr.on('data', (data: Buffer) => {
        const line = data.toString()
        const match = line.match(/(\d+\.?\d*)%/)
        if (match) {
          const percent = parseFloat(match[1])
          event.sender.send('video:download-progress', percent)
        }
      })
    }
    if (proc.stdout) {
      proc.stdout.on('data', (data: Buffer) => {
        const line = data.toString()
        const match = line.match(/(\d+\.?\d*)%/)
        if (match) {
          const percent = parseFloat(match[1])
          event.sender.send('video:download-progress', percent)
        }
      })
    }
  })

  let result = await attemptDownload()
  if (!result.success && result.error && isYtDlpBlockedError(result.error)) {
    const refresh = await ensureFreshYtDlp(pythonCmd, { force: true })
    if (refresh.changed) {
      console.log(`[yt-dlp] Download rejected; retrying with yt-dlp ${refresh.version}`)
      event.sender.send('video:download-progress', 0)
      result = await attemptDownload()
    } else {
      const versionNote = refresh.version ? ` (yt-dlp ${refresh.version})` : ''
      result = {
        ...result,
        error: `${result.error}\n\nyt-dlp is already the newest available build${versionNote}. `
          + 'YouTube may have changed something upstream has not fixed yet — try again later.'
      }
    }
  }
  return result
})

// Auto-sync a video file's audio envelope to the song's audio stems
ipcMain.handle('video:auto-sync', async (_event, songPath: string, videoPath: string) => {
  if (!isPathAllowed(songPath) || !isPathAllowed(videoPath)) {
    return { success: false, error: 'Invalid path' }
  }
  return autoSyncVideoToSong(songPath, videoPath)
})

// Strip video audio (-an) and bake single/multi-clip cuts & sync trims directly into video.mp4
ipcMain.handle(
  'video:bake-muted',
  async (
    _event,
    songPath: string,
    videoPath: string,
    videoLeadMs: number,
    clips?: Array<{ startMs: number; sourceStartMs: number; durationMs: number }>
  ) => {
    if (!isPathAllowed(songPath) || !isPathAllowed(videoPath)) {
      return { success: false, error: 'Invalid path' }
    }
    return bakeSyncedMutedVideo(videoPath, Number(videoLeadMs) || 0, clips)
  }
)

// Get audio waveform data - returns peak amplitude samples for visualization
ipcMain.handle('audio:waveform', async (_event, songPath: string) => {
  if (!isPathAllowed(songPath)) return null
  const audioExtensions = ['.ogg', '.mp3', '.opus', '.wav']
  try {
    const entries = await readdir(songPath)
    // Find the first audio file (preferring song.ogg or similar)
    let audioFile: string | null = null
    for (const entry of entries) {
      const ext = entry.substring(entry.lastIndexOf('.')).toLowerCase()
      if (audioExtensions.includes(ext)) {
        audioFile = join(songPath, entry)
        break
      }
    }
    if (!audioFile) return null
    // Return the file path so renderer can process it via Web Audio API
    return { filePath: audioFile }
  } catch {
    return null
  }
})

// ============================================
// Video Export IPC Handlers
// ============================================

// Open save dialog for export
ipcMain.handle('dialog:saveVideo', async () => {
  const result = await dialog.showSaveDialog({
    title: 'Export Video',
    defaultPath: 'chart-export.mp4',
    filters: [
      { name: 'MP4 Video', extensions: ['mp4'] },
      { name: 'WebM Video', extensions: ['webm'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  })
  if (result.canceled || !result.filePath) return null
  return result.filePath
})

// Export video with audio overlay
ipcMain.handle('video:export', async (event, options: {
  videoPath: string
  audioPath: string
  outputPath: string
  offsetMs: number
  trimStartMs: number
  trimEndMs: number
}) => {
  const { videoPath, audioPath, outputPath, offsetMs, trimStartMs, trimEndMs } = options
  const win = BrowserWindow.fromWebContents(event.sender)

  return new Promise<{ success: boolean; error?: string }>((promiseResolve) => {
    const trimStartSec = trimStartMs / 1000
    const offsetSec = offsetMs / 1000
    const absVideoPath = resolve(videoPath)
    const absAudioPath = resolve(audioPath)

    let cmd = ffmpeg()
      .input(absVideoPath)
      .inputOptions(trimStartSec > 0 ? [`-ss ${trimStartSec}`] : [])

    if (trimEndMs > 0) {
      const durationSec = (trimEndMs - trimStartMs) / 1000
      cmd = cmd.inputOptions([`-t ${durationSec}`])
    }

    // Add audio with offset
    cmd = cmd.input(absAudioPath)
    if (offsetSec !== 0) {
      cmd = cmd.inputOptions([`-itsoffset ${-offsetSec}`])
    }

    cmd
      .outputOptions([
        '-c:v', 'libx264',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-shortest',
        '-y' // overwrite
      ])
      .output(resolve(outputPath))
      .on('progress', (progress) => {
        if (win && progress.percent) {
          win.webContents.send('video:export-progress', Math.round(progress.percent))
        }
      })
      .on('end', () => {
        promiseResolve({ success: true })
      })
      .on('error', (err: Error) => {
        console.error('[FFmpeg] Export error:', err.message)
        promiseResolve({ success: false, error: err.message })
      })
      .run()
  })
})
