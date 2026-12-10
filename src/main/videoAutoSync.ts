import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { readdir, rename, unlink } from 'fs/promises'
import { dirname, join } from 'path'

const SAMPLE_RATE = 4000
const FRAME_SAMPLES = 40 // 10ms per envelope frame (100 Hz envelope)
const FRAME_MS = 10

function resolveFfmpegBinary(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const raw = require('ffmpeg-static') as string
    if (raw) {
      const unpacked = raw.replace('app.asar', 'app.asar.unpacked')
      if (existsSync(unpacked)) return unpacked
      if (existsSync(raw)) return raw
    }
  } catch {
    // Fall back to system ffmpeg
  }
  return 'ffmpeg'
}

/**
 * Decode up to `maxSeconds` of media audio into mono 16-bit signed PCM at 4000 Hz.
 */
function decodeMonoPcm(filePath: string, maxSeconds: number): Promise<Int16Array> {
  const ffmpegBin = resolveFfmpegBinary()
  return new Promise((resolve, reject) => {
    const args = [
      '-nostdin',
      '-v',
      'error',
      '-i',
      filePath,
      '-t',
      String(maxSeconds),
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(SAMPLE_RATE),
      '-f',
      's16le',
      'pipe:1'
    ]
    const proc = spawn(ffmpegBin, args)
    const chunks: Buffer[] = []
    let stderr = ''

    proc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    proc.on('error', (err) => reject(err))
    proc.on('close', (code) => {
      if (code !== 0 && chunks.length === 0) {
        reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`))
        return
      }
      const buf = Buffer.concat(chunks)
      const sampleCount = Math.floor(buf.byteLength / 2)
      const pcm = new Int16Array(sampleCount)
      for (let i = 0; i < sampleCount; i++) {
        pcm[i] = buf.readInt16LE(i * 2)
      }
      resolve(pcm)
    })
  })
}

function probeMediaDurationMs(filePath: string): Promise<number> {
  const ffmpegBin = resolveFfmpegBinary()
  return new Promise((resolve) => {
    const proc = spawn(ffmpegBin, ['-nostdin', '-i', filePath])
    let stderr = ''
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
    })
    proc.on('error', () => resolve(0))
    proc.on('close', () => {
      const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
      if (!m) {
        resolve(0)
        return
      }
      const hours = parseInt(m[1], 10)
      const mins = parseInt(m[2], 10)
      const secs = parseFloat(m[3])
      resolve(Math.round((hours * 3600 + mins * 60 + secs) * 1000))
    })
  })
}

/**
 * Compute a 100 Hz (10ms) blended onset + log-energy feature envelope from mono PCM.
 * Combining half-wave rectified onset flux with local mean-subtracted log-RMS works
 * reliably on both studio music videos and live concert recordings (with crowd noise).
 */
export function computeSyncEnvelope(pcm: Int16Array): Float32Array {
  const numFrames = Math.floor(pcm.length / FRAME_SAMPLES)
  if (numFrames <= 2) return new Float32Array(0)

  const logRms = new Float32Array(numFrames)
  for (let f = 0; f < numFrames; f++) {
    let sumSq = 0
    const base = f * FRAME_SAMPLES
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const s = pcm[base + i] / 32768
      sumSq += s * s
    }
    const rms = Math.sqrt(sumSq / FRAME_SAMPLES)
    logRms[f] = Math.log10(1e-4 + rms)
  }

  // Subtract a 2-second moving average from logRms so crowd roar / volume drift cancels out,
  // and blend with positive onset flux (drum/guitar transient attacks).
  const env = new Float32Array(numFrames)
  const halfWin = 100 // 1.0s each side = 2.0s window
  let runningSum = 0
  let count = 0
  for (let i = 0; i < Math.min(numFrames, halfWin); i++) {
    runningSum += logRms[i]
    count++
  }

  for (let f = 0; f < numFrames; f++) {
    const addIdx = f + halfWin
    if (addIdx < numFrames) {
      runningSum += logRms[addIdx]
      count++
    }
    const remIdx = f - halfWin - 1
    if (remIdx >= 0) {
      runningSum -= logRms[remIdx]
      count--
    }
    const localMean = count > 0 ? runningSum / count : logRms[f]
    const highpassEnergy = logRms[f] - localMean
    const prev = f > 0 ? logRms[f - 1] : logRms[f]
    const onset = Math.max(0, logRms[f] - prev)
    env[f] = highpassEnergy * 0.5 + onset * 2.0
  }

  // Light 3-frame (30ms) triangle smoothing so coarse lag steps never step over narrow drum transients
  // and slight live-band micro-timing jitter still correlates strongly
  const smoothed = new Float32Array(numFrames)
  for (let i = 0; i < numFrames; i++) {
    const prev = i > 0 ? env[i - 1] : env[i]
    const next = i + 1 < numFrames ? env[i + 1] : env[i]
    smoothed[i] = 0.25 * prev + 0.5 * env[i] + 0.25 * next
  }

  // Zero-mean, unit-variance normalization
  let mean = 0
  for (let i = 0; i < numFrames; i++) mean += smoothed[i]
  mean /= numFrames
  let varSum = 0
  for (let i = 0; i < numFrames; i++) {
    smoothed[i] -= mean
    varSum += smoothed[i] * smoothed[i]
  }
  const std = Math.sqrt(varSum / numFrames) || 1
  for (let i = 0; i < numFrames; i++) {
    smoothed[i] /= std
  }
  return smoothed
}

/**
 * Estimate `videoLeadMs`: how many milliseconds into the video the song's `t = 0` occurs.
 * - `videoLeadMs > 0` (e.g. +14000): video has a 14s intro before the song begins (`sourceStartMs = 14000, startMs = 0`).
 * - `videoLeadMs < 0` (e.g. -2000): song audio starts 2s before the video begins (`startMs = 2000, sourceStartMs = 0`).
 */
export function estimateVideoLeadMs(
  songEnv: Float32Array,
  videoEnv: Float32Array,
  minLagMs = -60_000,
  maxLagMs = 150_000
): { videoLeadMs: number; confidence: number } {
  if (songEnv.length < 100 || videoEnv.length < 100) {
    return { videoLeadMs: 0, confidence: 0 }
  }

  const minLagFrames = Math.floor(minLagMs / FRAME_MS)
  const maxLagFrames = Math.ceil(maxLagMs / FRAME_MS)
  const minOverlap = Math.min(1500, Math.floor(Math.min(songEnv.length, videoEnv.length) * 0.4))

  const scoreAtLag = (lag: number, stride: number): number => {
    // video[t + lag] vs song[t]
    const tStart = Math.max(0, -lag)
    const tEnd = Math.min(songEnv.length, videoEnv.length - lag)
    const overlap = tEnd - tStart
    if (overlap < minOverlap) return -Infinity

    let dot = 0
    let normS = 0
    let normV = 0
    for (let t = tStart; t < tEnd; t += stride) {
      const s = songEnv[t]
      const v = videoEnv[t + lag]
      dot += s * v
      normS += s * s
      normV += v * v
    }
    const denom = Math.sqrt(normS * normV)
    if (denom <= 1e-9) return -Infinity
    // Slight preference for longer overlap when correlation is tied
    const overlapWeight = Math.min(1, overlap / 4000)
    return (dot / denom) * (0.85 + 0.15 * overlapWeight)
  }

  // Stage 1: coarse search every 2 frames (20ms)
  const coarseCandidates: Array<{ lag: number; score: number }> = []
  for (let lag = minLagFrames; lag <= maxLagFrames; lag += 2) {
    const score = scoreAtLag(lag, 1)
    if (score > -Infinity) {
      coarseCandidates.push({ lag, score })
    }
  }
  coarseCandidates.sort((a, b) => b.score - a.score)
  const topSeeds = coarseCandidates.slice(0, 8)

  // Stage 2: fine 1-frame (10ms) refinement around top 8 coarse peaks
  let bestLag = 0
  let bestScore = -Infinity
  let secondBestScore = -Infinity

  const visited = new Set<number>()
  for (const seed of topSeeds) {
    for (let lag = seed.lag - 6; lag <= seed.lag + 6; lag++) {
      if (visited.has(lag)) continue
      visited.add(lag)
      const score = scoreAtLag(lag, 1)
      if (score > bestScore) {
        if (Math.abs(lag - bestLag) > 25) {
          secondBestScore = bestScore
        }
        bestScore = score
        bestLag = lag
      } else if (Math.abs(lag - bestLag) > 25 && score > secondBestScore) {
        secondBestScore = score
      }
    }
  }

  const margin = secondBestScore > -Infinity ? Math.max(0, bestScore - secondBestScore) : bestScore
  const confidence = Math.max(0, Math.min(1, bestScore * 1.2 + margin * 1.5))

  return {
    videoLeadMs: bestLag * FRAME_MS,
    confidence: Number(confidence.toFixed(3))
  }
}

async function findSongAudioFiles(songDir: string): Promise<string[]> {
  const entries = await readdir(songDir)
  const audioExts = ['.ogg', '.opus', '.mp3', '.wav', '.flac']
  const preferredOrder = ['song', 'guitar', 'drums', 'vocals', 'bass', 'keys', 'rhythm']

  const audioFiles = entries.filter((name) => {
    const lower = name.toLowerCase()
    if (lower.startsWith('preview.')) return false
    return audioExts.some((ext) => lower.endsWith(ext))
  })

  audioFiles.sort((a, b) => {
    const stemA = a.toLowerCase().replace(/\.[^.]+$/, '')
    const stemB = b.toLowerCase().replace(/\.[^.]+$/, '')
    const idxA = preferredOrder.indexOf(stemA)
    const idxB = preferredOrder.indexOf(stemB)
    return (idxA === -1 ? 99 : idxA) - (idxB === -1 ? 99 : idxB)
  })

  return audioFiles.map((name) => join(songDir, name))
}

export async function autoSyncVideoToSong(
  songDir: string,
  videoPath: string
): Promise<{
  success: boolean
  videoLeadMs?: number
  confidence?: number
  videoDurationMs?: number
  error?: string
}> {
  try {
    if (!existsSync(videoPath)) {
      return { success: false, error: 'Video file not found.' }
    }
    const audioFiles = await findSongAudioFiles(songDir)
    if (audioFiles.length === 0) {
      return {
        success: false,
        error: 'No song audio files (.ogg/.mp3/.wav) found to sync against.'
      }
    }

    // Mix up to 3 primary stems (e.g. song.ogg, or guitar+drums+vocals) so the song
    // envelope captures full-band transients for matching live videos.
    const stemsToMix = audioFiles.slice(0, 3)
    const [videoPcm, videoDurationMs, ...stemPcms] = await Promise.all([
      decodeMonoPcm(videoPath, 240),
      probeMediaDurationMs(videoPath),
      ...stemsToMix.map((f) => decodeMonoPcm(f, 120))
    ])

    if (videoPcm.length < SAMPLE_RATE * 2) {
      return {
        success: false,
        error: 'The video has no audible audio track to auto-sync (it may already be muted).'
      }
    }

    const maxStemLen = Math.max(...stemPcms.map((p) => p.length))
    const mixedSongPcm = new Int16Array(maxStemLen)
    const stemScale = 1 / Math.max(1, stemPcms.length)
    for (const stem of stemPcms) {
      for (let i = 0; i < stem.length; i++) {
        const next = mixedSongPcm[i] + Math.round(stem[i] * stemScale)
        mixedSongPcm[i] = Math.max(-32768, Math.min(32767, next))
      }
    }

    const songEnv = computeSyncEnvelope(mixedSongPcm)
    const videoEnv = computeSyncEnvelope(videoPcm)
    const { videoLeadMs, confidence } = estimateVideoLeadMs(songEnv, videoEnv)

    return {
      success: true,
      videoLeadMs,
      confidence,
      videoDurationMs
    }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export interface BakeVideoClipSpec {
  startMs: number
  sourceStartMs: number
  durationMs: number
}

function probeVideoDimensionsAndFps(
  filePath: string
): Promise<{ width: number; height: number; fps: number }> {
  const ffmpegBin = resolveFfmpegBinary()
  return new Promise((resolve) => {
    const proc = spawn(ffmpegBin, ['-nostdin', '-i', filePath])
    let stderr = ''
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
    })
    proc.on('error', () => resolve({ width: 1280, height: 720, fps: 30 }))
    proc.on('close', () => {
      const dimMatch = stderr.match(/Stream #[^\n]*Video:[^\n]*?\b(\d{2,5})x(\d{2,5})\b/)
      const fpsMatch = stderr.match(/\b(\d+(?:\.\d+)?)\s*fps\b/)
      const width = dimMatch ? parseInt(dimMatch[1], 10) : 1280
      const height = dimMatch ? parseInt(dimMatch[2], 10) : 720
      const fps = fpsMatch ? Math.min(60, Math.max(15, Math.round(parseFloat(fpsMatch[1])))) : 30
      resolve({ width, height, fps })
    })
  })
}

/**
 * Strips the audio track (`-an`) and bakes single-clip trims or multi-clip cuts/gaps
 * directly into the song's `video.mp4` file atomically.
 * - Single contiguous clip: fast stream-copy (`-c:v copy`, ~0.3s, zero re-encode).
 * - Multi-clip cuts / black gaps: stitches trimmed segments + black gap fillers via `concat`.
 */
export async function bakeSyncedMutedVideo(
  videoPath: string,
  videoLeadMs: number,
  clips?: BakeVideoClipSpec[]
): Promise<{
  success: boolean
  videoDurationMs?: number
  residualStartMs?: number
  error?: string
}> {
  try {
    if (!existsSync(videoPath)) {
      return { success: false, error: 'Video file does not exist.' }
    }
    const ffmpegBin = resolveFfmpegBinary()
    const tempOut = join(dirname(videoPath), `.video_baked_${Date.now()}.mp4`)

    const sortedClips =
      clips && clips.length > 0
        ? [...clips].filter((c) => c.durationMs > 20).sort((a, b) => a.startMs - b.startMs)
        : null

    let residualStartMs = 0

    if (!sortedClips || sortedClips.length <= 1) {
      const single = sortedClips?.[0]
      const trimLeadSec = single
        ? Math.max(0, single.sourceStartMs) / 1000
        : videoLeadMs > 0
          ? videoLeadMs / 1000
          : 0
      const durSec = single && single.durationMs > 0 ? single.durationMs / 1000 : 0
      residualStartMs = single
        ? Math.max(0, Math.round(single.startMs))
        : videoLeadMs < 0
          ? -videoLeadMs
          : 0

      await new Promise<void>((resolve, reject) => {
        const args = [
          '-nostdin',
          '-v',
          'error',
          ...(trimLeadSec > 0 ? ['-ss', trimLeadSec.toFixed(3)] : []),
          '-i',
          videoPath,
          ...(durSec > 0 ? ['-t', durSec.toFixed(3)] : []),
          '-c:v',
          'copy',
          '-an',
          '-movflags',
          '+faststart',
          '-y',
          tempOut
        ]
        const proc = spawn(ffmpegBin, args)
        let stderr = ''
        proc.stderr.on('data', (d: Buffer) => {
          stderr += d.toString()
        })
        proc.on('error', (err) => reject(err))
        proc.on('close', (code) => {
          if (code !== 0) reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`))
          else resolve()
        })
      })
    } else {
      // Multi-clip edit: stitch all trimmed clips + any intermediate black gaps starting from sortedClips[0].startMs
      const { width, height, fps } = await probeVideoDimensionsAndFps(videoPath)
      residualStartMs = Math.max(0, Math.round(sortedClips[0].startMs))
      let cursorMs = residualStartMs
      const filterParts: string[] = []
      const concatInputs: string[] = []
      let segIdx = 0

      for (const clip of sortedClips) {
        const gapMs = clip.startMs - cursorMs
        if (gapMs >= 40) {
          const gapSec = (gapMs / 1000).toFixed(3)
          const label = `v${segIdx++}`
          filterParts.push(
            `color=c=black:s=${width}x${height}:r=${fps}:d=${gapSec},setsar=1[${label}]`
          )
          concatInputs.push(`[${label}]`)
        }
        const srcStart = Math.max(0, clip.sourceStartMs / 1000).toFixed(3)
        const srcEnd = Math.max(0.05, (clip.sourceStartMs + clip.durationMs) / 1000).toFixed(3)
        const label = `v${segIdx++}`
        filterParts.push(
          `[0:v]trim=start=${srcStart}:end=${srcEnd},setpts=PTS-STARTPTS,scale=${width}:${height},fps=${fps},setsar=1[${label}]`
        )
        concatInputs.push(`[${label}]`)
        cursorMs = Math.max(cursorMs, clip.startMs + clip.durationMs)
      }

      filterParts.push(`${concatInputs.join('')}concat=n=${segIdx}:v=1:a=0[outv]`)

      await new Promise<void>((resolve, reject) => {
        const args = [
          '-nostdin',
          '-v',
          'error',
          '-i',
          videoPath,
          '-filter_complex',
          filterParts.join(';'),
          '-map',
          '[outv]',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-an',
          '-movflags',
          '+faststart',
          '-y',
          tempOut
        ]
        const proc = spawn(ffmpegBin, args)
        let stderr = ''
        proc.stderr.on('data', (d: Buffer) => {
          stderr += d.toString()
        })
        proc.on('error', (err) => reject(err))
        proc.on('close', (code) => {
          if (code !== 0) reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`))
          else resolve()
        })
      })
    }

    await rename(tempOut, videoPath).catch(async (err) => {
      try {
        if (existsSync(tempOut)) await unlink(tempOut)
      } catch {
        /* noop */
      }
      throw err
    })

    const videoDurationMs = await probeMediaDurationMs(videoPath)
    return { success: true, videoDurationMs, residualStartMs }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) }
  }
}
