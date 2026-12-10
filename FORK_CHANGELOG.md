# Fork Changelog — Live Recording, Calibration, Video Auto-Sync & Editor Polish

This branch (`feat/live-record`) builds on upstream `opria123/octave` (`beta`) with a complete **Live Controller/MIDI/Keyboard Recording** system, **Audio/Video Calibration**, **YouTube Video Auto-Sync & Non-Linear Cutting**, **Locked Music + Chart Timeline Shifting**, **60–120 FPS Highway Rendering**, and **Clone Hero `.chart` Export Fixes**.

All unit tests (**25 test suites / 161 tests**) and `npm run typecheck` + `electron-vite build` pass cleanly.

---

## ✨ New Features

### 1. Live Chart Recording (Keyboard, Gamepad / Guitar Controllers, Web MIDI)

- **Transport Controls (`Toolbar.tsx`, `Toolbar.css`, `recordController.ts`):**
  - **Record (`●`)** arm/record button in the playback transport with red armed/recording state on both the toolbar and the 3D `<Strikeline />`.
  - **1-bar (4-beat) metronome count-in** scaled automatically by `highwaySpeed` (`0.25x`–`3.0x`) for slow-practice recording, punching in seamlessly at `currentTick` and stopping in place without resetting the playhead.
  - **`DUB` / `OVR` (Overdub vs. Overwrite) mode toggle:** Overdub merges new notes non-destructively (deduplicating identical lane+tick hits); Overwrite erases pre-existing notes on the active instrument/difficulty swept over by the playhead while sparing newly recorded notes in the current pass.
  - **`STRUM` / `DIRECT` input mode toggle:** Strum mode primes chords on fret presses and fires on Strum Up/Down (automatically emitting Open notes when strumming with zero frets held); Direct mode records notes immediately on fret/pad press without strumming.
- **Recording Engine (`useLiveRecord.ts`, `useLiveRecord.test.ts`):**
  - Sample-accurate Web Audio clock timebase (`audioService.getPlaybackTime(songId) - audioOffsetMs / 1000`) with tempo-map-aware grid quantization.
  - Supports **Live HOPOs** (hammer-ons, pull-offs, previous sustain trimming), **Open HOPOs** (with 1.5-beat inactivity reset), and **Strumless / Tap** flags.
  - Wall-clock sustain threshold (`max(150 ms, 1 grid step)`), automatic trimming of overlapping same-lane sustains, capture-phase shortcut isolation, and **single-undo batching** via `zundo` (`temporal.pause()` / `resume()`) so `Cmd+Z` / `Ctrl+Z` reverts an entire recording pass at once.
- **Clone Hero–Style Live Visual Feedback (`liveInputFeedback.ts`, `AnimatedHighwayScene.tsx`, `Strikeline.tsx`):**
  - Pressing controller/keyboard/MIDI frets physically depresses and illuminates the 3D fret pads on the strikeline in real time (both while **Armed** for warm-up/testing and while **Recording**).
  - Strumming/recording notes spawns immediate **3D Hit Bursts** on the strikeline.

### 2. Audio/Video Calibration & Controller Binding Modal (`CalibrationModal.tsx`, `CalibrationModal.css`, `recordingBindings.ts`)

- **Calibration Tab:**
  - **24-tap Audio + Input Latency Test** (120 BPM Web Audio oscillator metronome clicks, accepting Space/Enter, mapped keys, Gamepad buttons/strums, and Web MIDI pads) + manual `+/- 5 ms` controls (`audioOffsetMs`).
  - **24-tap Video Latency Test** featuring a **Clone Hero–style 3D-tilted mini highway** with scrolling beat/measure bars and strikeline hit flash + manual `+/- 5 ms` controls (`videoOffsetMs`).
- **Controls / Keybinds Tab:**
  - Click-to-bind (`Listening…`) for Keyboard, Gamepad buttons/axes, and Web MIDI note-on, plus per-action **Clear** and **Reset to Defaults**.
  - **Resting-baseline snapshot** on Gamepad polling so non-zero resting HAT/D-pad axes (e.g., `Axis 9` on macOS USB Wii guitar adapters like Elecom `JC-W01U`) never auto-trigger on bind.
  - **3-Step Strum Bar Calibration Wizard (`Center → Strum Up → Strum Down`)** + 65 ms release-bounce debounce for HAT/microswitch guitar strum bars.
  - **Live Controller Monitor** displaying connected controller ID, active button indices, and live axis values (`A0..An`) in real time.

### 3. YouTube Video Auto-Sync, Waveform Cutting & Mute/Bake MP4 (`videoAutoSync.ts`, `VideoEditor.tsx`, `ChartPreview.tsx`)

- **Automatic Audio-to-Video Sync (`video:auto-sync`):**
  - Downloads YouTube / remote video URLs into `<songFolder>/video.mp4` via `yt-dlp` and automatically aligns the video's audio track against the song's audio stems using a crowd-noise-tolerant **onset + highpass log-RMS cross-correlation** engine (handles up to 2.5 minutes of live concert intro/crowd cheering).
- **Interactive Sync Fine-Tuning & Audio Monitor:**
  - **`⚡ Auto-Sync`** button, **`-100ms` / `-20ms` / `ms` input / `+20ms` / `+100ms`** nudge controls, and a **`🔇 Video Muted` / `🔊 Hear Video`** toggle to briefly audition the live video audio against the song audio while dialing in phase-lock.
- **Visual Waveform & Non-Linear Video Cutting (`VideoTrack`):**
  - Renders the **video's own decoded audio waveform** inside each video clip directly beneath the song's audio waveform for peak-to-peak visual alignment.
  - **Draggable Left & Right Trim Handles** on every video clip.
  - **Slip-drag past `0.0s`:** dragging a video clip left past `0.0s` smoothly trims into `sourceStartMs` instead of hitting a wall at `0.0s`.
  - New toolbar cut actions alongside the existing `Split`: **`Trim Start`**, **`Trim End`**, and **`Close Gaps`**.
- **Video Timeline & Preview Ergonomics (`VideoEditor.tsx`, `ChartPreview.tsx`, `venuePlayback.ts`):**
  - **Clickable / Scrubbable Time Bar:** clicking or dragging on the Video timeline ruler moves the playhead immediately.
  - **Horizontal Timeline Scrollbar:** added a dedicated horizontal scrollbar at the bottom of the Video editor.
  - **`Hide Chart` / `Show Chart` Toggle:** temporarily hides the 3D highway overlay in-app for unobstructed visual video syncing without modifying or hiding anything in exported charts.
  - **Right-Click Venue Event Deletion & Always-Visible Resize Handles:** right-clicking any lighting/post-FX/stage/camera/performer event on the timeline deletes it, and duration resize handles are always visible on resizable lanes.
  - **Working `fade_in` / `fade_out` Post-Processing Effects:** implemented black fade-in/fade-out overlay interpolation in `resolveVenueVisualState` and `ChartPreview.tsx` with draggable duration on the `Post FX` lane.
- **Mute & Bake MP4 (`video:bake-muted`):**
  - Strips the video's audio track (`-an`) and bakes single-clip intro/outro trims (via instant `-c:v copy` stream-copy) or multi-clip cuts & black gaps (via `ffmpeg` `trim` + `concat`) directly into `video.mp4` for Clone Hero / YARG.

### 4. Music & Mapped Notes Locked Sync (`songStore.ts`, `VideoEditor.tsx`)

- **`🔗 Notes Locked` mode (on by default):** moving any music clip on the Video timeline shifts **all music stems AND every charted element** (notes, vocal notes, vocal phrases, star power, solos, song sections, lane markers, venue cues, and tempo/time-signature changes after tick 0) in exact lockstep with **0.000 ms drift** across multi-tempo maps and single-step Undo.
- Automatically seeds default audio clips onto the Video timeline when a song opens so the music waveform is always visible and draggable.

### 5. Editor Workflow Improvements (`songStore.ts`, `useKeyboardShortcuts.ts`, `MidiEditor.tsx`, `HighwayEditLayer.tsx`)

- **Cross-Song & Cross-Difficulty Copy / Paste + Paste in Place (`Cmd+Shift+V` / `Ctrl+Shift+V`):**
  - Note and vocal clipboards are now shared across all open songs in the app.
  - `pasteNotes` and `pasteNotesInPlace` (`Cmd+Shift+V` / `Ctrl+Shift+V`) target the currently active difficulty (`activeDifficulty`) with automatic duplicate-note skipping, making it effortless to copy notes from one difficulty (or song) and paste them in place on another.
- **Right-Click Note Deletion & Direct Note Dragging:**
  - Right-clicking a note while in **Select** or **Pencil (`place`)** mode deletes the note directly in both the **3D Highway** and **2D MIDI Editor** without switching tools.
  - Clicking and dragging any note in **Select** or **Pencil (`place`)** mode in the **2D MIDI Editor** immediately moves it (and any other selected notes) without requiring a prior selection click.

---

## 🐛 Bug Fixes & Performance Improvements

### 1. Fixed Corrupt `.chart` Exports & Clone Hero Tempo-Change Jitter (`midiParser.ts`, `chartFile.ts`, `Toolbar.tsx`)

- **Sorted & Deduplicated `[SyncTrack]` and `[Events]` (`midiParser.ts`):** Upstream `serializeChartFile` emitted `[SyncTrack]` (`timeSignatures` followed by `tempoEvents`) and `[Events]` (`vocalPhrases`, `vocalNotes`, `songSections`, `venueTrack`) without sorting by tick, without deduplicating same-tick `TS`/`B` entries, and without guarding `Math.log2(ts.denominator)` against zero/invalid values — causing Clone Hero's scanner to reject exported `.chart` folders as corrupt. Both sections are now strictly sorted by tick, include valid tick-0 `TS`/`BPM` fallbacks, deduplicate same-tick `TS`/`B` events, and prune redundant consecutive identical-BPM `B` events.
- **Sanitized `.chart` Strings & Non-Negative Ticks (`midiParser.ts`):** Clamped all serialized ticks to `>= 0` and sanitized quotes/newlines in `[Song]` metadata and `[Events]` text so they cannot break `.chart` syntax.
- **Lossless `480 PPQ` `.chart` Resolution & 3-Decimal Milli-BPM Precision (`chartFile.ts`, `Toolbar.tsx`, `midiParser.ts`):**
  - Upstream `.chart` save/export downscaled internal `480 PPQ` ticks to `192 PPQ` (`Math.round(tick * 0.4)`), shifting tempo event ticks and collapsing nearby tempo events onto the same tick. Upgraded `.chart` save/export resolution to **`480` PPQ** (natively supported by Clone Hero & YARG).
  - Upstream `parseMidiBase64` truncated MIDI tempos to 2 decimal places (`* 100 / 100`) instead of `.chart`'s 3-decimal milli-BPM (`* 1000 / 1000`), causing cumulative timing drift across live-tempo-mapped songs.

### 2. Fixed Cross-Difficulty Paste & Music-Timeline Desync (`songStore.ts`, `VideoEditor.tsx`)

- **Pasting onto Active Difficulty (`songStore.ts`):** Upstream `pasteNotes` preserved `noteData.difficulty` from the copied notes instead of `state.activeDifficulty`, so copying notes on one difficulty (e.g., Expert), switching to another difficulty (e.g., Easy), and pasting silently placed notes back onto the source difficulty.
- **Keeping Mapped Notes Synced When Moving Music (`VideoEditor.tsx`, `songStore.ts`):** Upstream `handleMoveAudioClip` shifted only the dragged `AudioClip.startMs`, leaving sibling stems and all charted notes/tempos behind at `0 ms`. Moving music on the Video timeline now shifts all stems and mapped chart elements in lockstep by default (`🔗 Notes Locked`).

---

## ⚡ Performance Improvements (Verified Against Upstream `beta`)

- **`O(log N)` Cached Tempo Lookup (`audioService.ts`, `playbackController.ts`):** Replaced the `O(N)` linear scan of `tempoEvents` (and removed the duplicate linear copy in `playbackController.ts`) with a `WeakMap`-cached cumulative segment table using binary search (`O(log N)`) plus unrounded floating-point sub-ticks (`secondsToTickFloat`), eliminating CPU spikes on live-tempo-mapped songs with 1,000+ tempo changes.
- **Native 60–120 FPS 3D Highway Scrolling (`AnimatedHighwayScene.tsx`):** Upstream highway rendering only updated on the 30 FPS (`33 ms`) store tick throttle. `AnimatedHighwayScene` now interpolates sub-frame positions inside `useFrame` directly from `audioService.getPlaybackTime(songId)` (plus `videoOffsetMs`), unlocking full 60–120 Hz display smoothness without extra 2D DOM re-renders.

---

## 🧪 Added Unit Tests

- `src/renderer/src/hooks/useLiveRecord.test.ts` — 12 tests covering audio-offset/grid quantization, drum/guitar lane mapping, Direct mode, Strum/chord/auto-Open mode, Live HOPOs, Open HOPOs + inactivity timeout, Strumless taps, overdub deduplication, wall-clock sustain threshold, overlapping sustain trimming, and Overwrite playhead-sweep filtering.
- `src/main/videoAutoSync.test.ts` — Cross-correlation tests verifying positive and negative video lead detection under simulated live concert crowd noise.
- `src/renderer/src/stores/songStore.audioSync.test.ts` — Verifies zero-drift lockstep shifting of multi-stem audio clips and charted notes across multi-tempo maps and reversible round-trip drags.
