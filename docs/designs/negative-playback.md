# Video Speed Controller: Negative Playback Engine (v2)

- **Author:** nikhilverma22 (autonomous Antigravity implementation)
- **Status:** Approved (post-Goldfish Rounds 1 & 2 remediation)
- **Date:** 2026-12-29

---

## Overview

This specification adds negative-speed (reverse) playback to `igrigorik/videospeed` (v0.12.0+, Chrome Manifest V3 >= 123). Video Speed Controller (VSC) extends its logical playback range to `[-16.0, -0.07] U [0.07, 16.0]` (plus an optional `0.00` pause stop) on `<video>` elements without ever assigning a negative value to `HTMLMediaElement.playbackRate` or persisting a negative speed to `chrome.storage`.

Existing VSC architecture summary (for context): `content-bridge.js` runs at `document_start` in `ISOLATED` world (holding `chrome.storage` access and enforcing the settings trust boundary defined in `docs/settings-trust-boundary.md`), sending only projected `PREFERENCES` to `inject.js` (bundled from `src/entries/inject-entry.js`, running at `document_idle` in `MAIN` world). Per media element, `VideoController` attaches a shadow DOM `#controller` badge (`speedIndicator`). `EventManager` handles shortcuts and filters extension-issued `playbackRate` writes via `SpeedArbitration`'s write-token echo queue and `SpeedArbiter` (a pure state machine modeled in `specs/SpeedArbiter.tla`). ESLint's `no-restricted-syntax` rule forbids direct assignments to `.playbackRate` outside `src/site-handlers/**` and `.lastSpeed` outside `src/core/settings.js`.

Playback uses two tiers:

1.  **Tier 1 (Primary MSE Engine):** A `document_start` `MAIN`-world tap (`mse-tap-main.js`) captures compressed Media Source Extensions (MSE) init and media segments (gated by the extension kill-switch and DRM checks), with `try/catch`-hardened wrappers including `removeSourceBuffer`, `SourceBuffer.abort()`, and `SourceBuffer.remove()`. On entering negative speed, `content-bridge.js` spawns an extension-origin hidden host iframe (`reverse-host.html`, `1x1px`, `opacity: 0.001`) that launches `gop-worker.js` using relative dynamic-origin URLs (`new URL('gop-worker.js', location.href)`). The Worker runs `SegmentStore` (150 MiB rolling ring buffer), demuxes fMP4 (H.264/AV1 + AAC) and WebM (VP9/AV1 + Opus) via `mediabunny@1.66.8` (including embedded audio extraction on muxed video segments when no separate audio `SourceBuffer` exists), decodes GOPs forward in a double-buffered ping-pong WebCodecs loop (`prefer-software` probe with default fallback) into pooled NV12/I420 memory (strictly evicting `VideoFrame`s before storing), sorts decoded frames by presentation timestamp (PTS), draws YUV-to-RGB via WebGL2 onto a Worker-owned `OffscreenCanvas`, transfers `ImageBitmap` frames to a `bitmaprenderer` overlay `<canvas>` driven by `MAIN`-world `requestAnimationFrame` ticks, and optionally plays reversed audio between `-0.25x` and `-2.0x` on a top-level page `AudioContext` (unlocked synchronously inside the user's hotkey/click gesture for Chrome and Brave compatibility). `YouTubeUiSync` mirrors timestamp, scrubber progress, play/pause button icon/aria state, and suppresses `.ytp-pause-overlay` while reversing.
2.  **Tier 2 (Universal Fallback Engine):** `SeekFallback` pauses and mutes the native `<video>` and runs single-flight `seeked`-gated backward `currentTime` steps scaled by elapsed wall-clock time (`fastSeek()` at speeds `<= -4x` with stuck-keyframe detection) with a starvation buffering watchdog (`2000 ms`) that pauses clock drift and auto-resumes on `canplay`/`seeked`. It activates automatically whenever DRM/Widevine, progressive non-MSE media, missing init segments, unsupported codecs/pixel formats, memory-budget overflow below `480p`, Worker/decoder errors, or blocked iframes prevent Tier 1.

## The Problem

1.  **Browser limitation:** Chromium rejects negative `HTMLMediaElement.playbackRate` values (throwing `NotSupportedError` or clamping). Upstream VSC enforces a positive floor of `0.07x` (`SPEED_LIMITS.MIN`).
2.  **Inter-frame decoding cost:** YouTube and HTML5 MSE streams use inter-frame codecs (H.264, VP9, AV1) with GOP intervals of 2–5 seconds. Naive backward `currentTime` seeking re-decodes from the preceding keyframe on every step (~4–20 FPS).
3.  **Hardware decoder surface exhaustion:** Chromium's hardware decoder exposes roughly 10 output GPU surfaces at 4K (several reserved as reference frames, matching `mpv`'s `--hwdec-extra-frames` constraints). Retaining raw `VideoFrame` instances across a 60–120 frame GOP stalls decoding (~7 FPS or deadlock).
4.  **Memory ceiling (binary MiB):** At `1.5 B/px` (NV12/I420), a 2-second 1080p30 GOP (60 frames) takes ~178 MiB (~356 MiB double-buffered), a 2-second 1080p60 GOP (120 frames) takes ~356 MiB (~712 MiB double-buffered), and a 2-second 4K30 GOP (60 frames) takes ~712 MiB (~1,424 MiB double-buffered; RGBA at `4 B/px` would be ~3,797 MiB).
5.  **Page security, media edge cases, and arbitration:** YouTube enforces strict CSP/Trusted Types (blocking `blob:` Workers and cross-origin `AudioWorklet.addModule()`), calls `URL.revokeObjectURL()` early, splits MSE byte streams mid-box, serves 10-bit HDR (`P010`/`I420P10`/BT.2020) and padded strides (`1920x1088`), evicts old ranges from its own `SourceBuffer`, switches ABR codecs/resolutions mid-stream, and reuses `<video>` elements across SPA navigation (`yt-navigate-finish` / Shorts).

## Goals

- Support logical playback speeds from `-16.0x` to `+16.0x` on `<video>` elements, crossing zero symmetrically (default skip, e.g. `+0.25 -> -0.25`, `+0.10 -> -0.10`, `+0.50 - 0.45 -> -0.07`) with optional `reverseZeroStop` pausing at `0.00`.
- Keep `video.playbackRate` strictly `>= 0.07` (never writing negative rates) and keep `chrome.storage` `lastSpeed` strictly positive.
- Keep `<audio>` elements strictly positive (`[0.07, 16.0]`) without attaching canvas overlays.
- Achieve `>= 55 FPS` continuous reverse presentation on synthetic multi-GOP 1080p60 fMP4 (H.264) and WebM (VP9) streams, and `>= 28 FPS` on 4K30 streams (using automatic NV12 resolution scaling under the configured budget) in real Google Chrome with hardware acceleration.
- Maintain zero leaked `VideoFrame` instances (`openVideoFrames === 0` after drain/destroy) and bounded heap/GPU memory across 30+ seconds of continuous reverse playback, rapid `-1x <-> +1x` switching, and SPA navigation.
- Handle B-frame PTS ordering, `visibleRect`/`PlaneLayout` stride packing, 10-bit YUV down-conversion (to 8-bit NV12/I420), ABR codec/resolution switching, and high-speed (`<= -4x`) keyframe-only stepping in Tier 1.
- Provide optional reversed audio (`-0.25x` to `-2.0x`) synced to `video.volume` and mute via a top-level `AudioContext` + `GainNode` in `ReverseController` receiving stitched planar `Float32` PCM blocks (~200–500 ms) from `gop-worker.js`, ensuring autoplay unlock on Chrome and Brave.
- Handle live YouTube quality switches (`SourceBuffer.abort()` / wide `remove()` / changed `initId` / `emptied` / `loadstart`) without deadlocking reverse or forward playback (including buffered `resumePos` snapping and forward recovery on exit).
- Handle network drops / buffer starvation cleanly with strict single-flight backward fetch nudges, buffering badge indicator (`⋯`), frozen clock progression, and automatic resume when segments arrive (guarding against premature `endOfStream` jumps while segments remain queued in demux/decode).
- Mirror YouTube's visible timestamp (`.ytp-time-current`, `H:MM:SS` for `>= 3600s`), progress bar/scrubber, play/pause button state, and pause overlay cleanly while reversing, and intercept player play/pause and scrubber interactions.
- Expose live structured diagnostics via `window.__vscReverseDiag` (`tier`, `mode`, `audioTrackCaptured`, `audioCodec`, `audioError`, `audioContextState`, `decodedAudioBlocks`, `playedAudioBlocks`, `videoCodec`, `bufferedRange`, `stallState`, `ptsSec`, `qualitySwitching`, `pendingNudge`).
- Fall back automatically to Tier 2 on DRM (`MediaKeys`/`setMediaKeys`/`encrypted`/`encv`/`enca`), non-MSE media, missing init segments, unsupported codecs/pixel formats, iframe/CSP blocks, `VideoDecoder` errors, `webglcontextlost`, or GOP memory overflow below `480p`.
- Emit zero console or CSP errors in Chrome during extension load and playback.

## Non-Goals

- Bypassing, intercepting, or decrypting EME/Widevine DRM streams.
- Persisting negative playback speeds across tab reloads or browser restarts.
- Providing reversed audio outside `[-2.0x, -0.25x]` or inside Tier 2 fallback mode.
- Porting C source code from `mpv`.
- Modifying `src/core/arbiter.js` or `specs/SpeedArbiter.tla` (reverse ownership is handled cleanly in `SpeedArbitration`, `VideoController`, `ActionHandler`, and `EventManager`).
- Supporting native `<video controls>` bottom-bar occlusion avoidance beyond documenting that the overlay matches `<video>` bounds (custom players like YouTube place controls in sibling overlays above the canvas).

## Open Questions

- **Empirical hardware verification (Phase 2B benchmark):** Record actual Intel Arc 4K30 H.264/VP9 hardware decode + JS planar downscale frame time and verify `use_dynamic_url: true` compatibility with `reverse-host.html` iframe loading in Chrome 123+. If `use_dynamic_url: true` prevents iframe loads in the installed Chrome build, switch `web_accessible_resources` accordingly and document the exact Chrome behavior.

## Critical User Journeys (CUJs)

### CUJ 1: Entering Reverse Playback (Tier 1)

- **Given**: A user opens a non-DRM MSE `<video>` (e.g., YouTube 1080p60 or 4K30) with VSC enabled (`reverseEnabled: true`).
- **When**: The user presses `S` (default step `0.10`) across zero or clicks a negative popup preset (`-1`).
- **Then**: Native `<video>` pauses and mutes (preserving original `muted` state in memory), `SpeedArbitration` clears pending fight/override timers, badge displays `-1.00` with reverse indicator (`◀` in `#ff8a65`), a fresh `<canvas>` overlay tracks `<video>` bounds, Tier 1 decodes backward at `>= 55 FPS` (1080p60) or `>= 28 FPS` (4K30 auto-scaled), and optional reversed audio plays when `-2.0 <= speed <= -0.25`.

### CUJ 2: Returning to Forward Playback or Pressing Reset (`R`)

- **Given**: Reverse playback is active at `-1.50x`.
- **When**: The user presses `R` (reset to `1.00x`, remembering `-1.50` in memory-only `video.vsc.speedBeforeReset`) or presses `D` across zero.
- **Then**: Decoding and audio stop cleanly, the Worker/iframe/WebGL2 context/top-level `AudioContext`/overlay `<canvas>` tear down (while `mse-tap-main.js` keeps its bounded 32 MiB compressed replay buffer for instant `-1x <-> +1x` re-entry), `YouTubeUiSync.restore()` restores original YouTube DOM controls/overlay, `video.muted` restores, `video.currentTime` snaps safely into the nearest `video.buffered` range if `resumePos` lies in a quality-switch gap, `SpeedArbitration` executes normal `USER_SET` at the positive rate, `video.play()?.catch(() => {})` resumes if `wasPlaying` is `true`, and `scheduleForwardRecovery()` triggers a single gentle recovery nudge + `play()` if `<video>` remains stuck at `readyState < 3` after `1200 ms`.

### CUJ 3: Reversing Past Buffered Segment History

- **Given**: Tier 1 reverse playback approaches within `6.0s` of `earliestBufferedSec` (while `playhead > 0.1s`).
- **When**: `gop-worker.js` emits `need-earlier-history`.
- **Then**: `ReverseController` enforces strict single-flight serialization (`pendingNudge = true` cleared on `seeked`, significant `earliestBufferedSec` drop, or `12000 ms` timeout; cooldown `>= 2500 ms`; `lastNudgeAt` initialized to `-Infinity`), never aborting an in-flight download on a tight timer, and silently seeks the muted, paused native `<video>.currentTime` to `Math.max(0, earliestBufferedSec - 8.0)`. `VideoController.handleSeeking`/`handleSeek` ignore the synthetic event. Newly fetched segments flow through `mse-tap-main.js` into `SegmentStore`. If `3` consecutive nudges at `readyState >= 3` produce zero decrease in `earliestBufferedSec`, Tier 1 deterministically hands off `playhead` to Tier 2 (`reason: 'history-exhausted'`). While starved (`readyState < 3` or missing earlier GOP), both Tier 1 and Tier 2 freeze clock progression, display `.vsc-reverse-buffering` (`⋯` in `#ffd54f`) on the VSC badge, and automatically resume once new segments arrive in `SegmentStore` or `canplay`/`seeked` fires.

### CUJ 4: Play/Pause, Seek, Mark/Jump, Zero Stop, Tab Hidden, Live Disable, SPA Navigation

- **Given**: Reverse playback is active.
- **When**:
  - `Space` or `KeyK` pressed (not typing, not `event.repeat`, not on `BUTTON`/`A`/`SELECT`/`SUMMARY`/`[role="button"]`, not overridden by a user VSC binding): toggles reverse play/pause in `EventManager.handleKeydown` without waking native `<video>.play()` or showing YouTube's pause dimmer mismatch.
  - `Z` (rewind 10s) / `X` (advance 10s): seeks relative to the active reverse playhead and re-syncs Worker GOP buffer / `SeekFallback`.
  - `M` (`mark`) / `J` (`jump`): reads/seeks using `reverseController.getPlayheadSec()` / `reverseController.seekTo(target)` rather than hidden `<video>.currentTime`.
  - Playhead reaches `00:00`: halts cleanly at `0.00s` (no CPU/decoder spin), updating badge to paused indicator.
  - `document.hidden` becomes `true`: pauses decode/audio/watchdog immediately; closes `VideoDecoder` after a 5000 ms hidden grace period to release global Chromium hardware decoder slots; resumes on visibility only if not user-paused.
  - `reverseEnabled` changes to `false` live via `VSC_STORAGE_CHANGED`: active reverse sessions exit cleanly (restoring `muted`, seeking to `resumePos`, setting `video.playbackRate = 1.0` via `writeRate` if previously playing or leaving native `<video>` paused if user-paused, **without** calling `persistAuthority` or mutating `speedBeforeReset`). `vsc-reverse-disable` clears `mse-tap-main.js`'s pre-handshake queue and pauses cloning; if `reverseEnabled` flips back to `true`, `vsc-reverse-enable` re-enables cloning live without reload.
  - `yt-navigate-finish`, `emptied`, `loadstart`, `pagehide` (when `!event.persisted`), or `VideoController.remove()`: tears down Worker, iframe, WebGL2 context, `AudioContext`, overlay `<canvas>`, and buffers immediately, restoring `muted` and resetting `reverseActive = false`.
- **Then**: Zero leaked timers, `VideoFrame`s, audio nodes, or stale reverse overlays remain.

### CUJ 5: Automatic Tier 2 Fallback

- **Given**: DRM (`video.mediaKeys`, `setMediaKeys(nonNull)`, DOM `encrypted`, or CENC `encv`/`enca`), non-MSE progressive `<video>`, missing init segment, unsupported codec/pixel format, `VideoDecoder` error, unrecovered `webglcontextlost`, `reverse-host.html` iframe blocked, or `480p` exceeding `hardCapBytes`.
- **When**: Speed is negative.
- **Then**: `ReverseController` destroys/closes any failed Tier 1 session (removing the overlay `<canvas>` so no frozen black box remains and closing its top-level `AudioContext`), hands current `playhead` to `SeekFallback`, pauses/mutes native `<video>`, steps backward gated on `seeked` (2000 ms watchdog), uses `fastSeek()` when `speed <= -4x` (falling back to exact `currentTime` if `fastSeek` fails to move strictly backward), and stops cleanly at `00:00`.

### CUJ 6: Mid-Stream ABR Codec/Resolution Switch

- **Given**: Player switches representation mid-playback (e.g., 1080p VP9 -> 4K AV1).
- **When**: Reverse playback crosses from GOP `N` (`initId = 2`) into GOP `N-1` (`initId = 1`), or YouTube triggers a live quality switch (`SourceBuffer.abort()`, wide `SourceBuffer.remove()`, changed `initId`, or same-`sourceId` `emptied`/`loadstart`).
- **Then**: `SegmentStore` discards aborted partial bytes (`discardPending`), supersedes older overlapping non-pinned segments across differing `initId`s so qualities never interleave, and keeps pinned `initId` entries alive while referenced. On a live init change, `gop-worker.js` emits `quality-switch-start`, closes the old `VideoDecoder` **without** awaiting `flush()` (preventing deadlocks on aborted switches), suspends reverse-fetch nudges, reconfigures for the new init, and emits `quality-switch-ready` once new segments decode (with a `4000 ms` resume guard on `canplay`). Falling back cleanly to Tier 2 if `nextConfig` is unsupported.

## Technical Plan (Architecture)

### High-Level Data Flow

```text
[MAIN world - document_start]                        [ISOLATED world - bridge]
src/reverse/mse-tap-main.js                          src/entries/content-bridge.js + worker-host.js
  - wraps MediaSource/ManagedMediaSource/SourceBuf     - gates on bridgeActive && reverseEnabled
  - wraps removeSourceBuffer, abort, remove (try/catch)- sends vsc-reverse-disable kill-switch if off
  - wraps URL.createObjectURL/revoke + srcObject       - mounts 1x1 opacity:0.001 reverse-host.html iframe
  - wraps setMediaKeys + listens for 'encrypted'       - sends trusted prefs (budget/audio) to iframe
  - pre-handshake buffer (<= 32 MiB, init <= 8 MiB)    - sends trusted init/close only
         |                                                       |
         | direct MessagePort (mainPort)                         v
         | (zero-copy ArrayBuffer + ImageBitmap + PCM) [chrome-extension:// origin iframe]
         |                                            src/reverse/reverse-host.html + reverse-host.js
[MAIN world - document_idle]                            - spawns new Worker(new URL('gop-worker.js', location.href))
src/core/action-handler.js                              - transfers mainPort <-> MAIN, controlPort <-> Worker
  -> src/reverse/reverse-controller.js                           |
     - logicalSpeed in [-16, -0.07] U {0} U [0.07, 16]           |
     - top-level AudioContext + GainNode (user-gesture unlocked) |
     - YouTubeUiSync (time, scrubber, play/pause btn, overlay)   v
     - window.__vscReverseDiag diagnostics            [Dedicated Worker: src/reverse/gop-worker.js]
     - bitmaprenderer <canvas> overlay                  - SegmentStore (150 MiB, partial EBML/ISOBMFF reassembly)
     - single-flight nudges & quality-switch pauses     - mediabunny Demuxer (MP4/WebM + embedded audio fallback)
     - fallback -> src/reverse/seek-fallback.js         - VideoDecoder (prefer-software, gen guard, direct copyTo)
                                                        - Nv12BufferPool (512 MiB soft / 896-900 MiB hard)
                                                        - YuvRenderer (WebGL2 OffscreenCanvas -> ImageBitmap)
                                                        - AudioDecoder (16+2 preroll -> planar audio-block PCM)
```

### Protocol & Interface Contracts

#### `REVERSE_MODES` (`src/reverse/constants.js`)

```text
'inactive' | 'zero-stop' | 'tier1-starting' | 'tier1-playing' | 'tier1-paused'
| 'tier2-playing' | 'tier2-paused' | 'at-start'
```

#### Fallback `reason` union

```text
'drm' | 'non-mse' | 'no-init-segment' | 'no-parseable-segment'
| 'unsupported-codec' | 'unsupported-pixel-format' | 'decoder-error'
| 'worker-unavailable' | 'iframe-blocked' | 'webgl-unavailable'
| 'webgl-context-lost' | 'memory-budget-exceeded' | 'audio-element'
| 'history-exhausted'
```

#### Cross-World Messages

1.  **`MAIN` (`content-bridge` <-> `mse-tap-main` / `ReverseController`) via `window.postMessage` (validated `event.source === window`):**
    - `{ channel: 'vsc-reverse', type: 'vsc-reverse-disable' }` — from `ISOLATED` bridge when disabled/`about:`/`reverseEnabled === false`/`TEARDOWN`; clears queue and pauses cloning.
    - `{ channel: 'vsc-reverse', type: 'vsc-reverse-enable' }` — from `ISOLATED` bridge when `reverseEnabled` turns back `true` live.
    - `{ channel: 'vsc-reverse', type: 'vsc-reverse-request-session', requestId, sourceId }` — sent by `ReverseController`.
    - `{ channel: 'vsc-reverse', type: 'vsc-reverse-session-ready', requestId, port }` (transfers `[mainPort]`) — sent by `worker-host.js`.
    - `{ channel: 'vsc-reverse', type: 'vsc-reverse-session-unavailable', requestId, reason, detail? }` — sent by `worker-host.js` (including `'evicted'` when a second video claims the frame's single Worker).
    - `{ channel: 'vsc-reverse', type: 'vsc-reverse-destroy-session', requestId }` — tears down iframe/Worker.
2.  **`worker-host.js` <-> `reverse-host.js` (`iframe.contentWindow.postMessage`, validated `event.source`, extension `origin` when available, and `crypto.randomUUID()` `nonce`):**
    - Host bootstrap (parent -> iframe, `targetOrigin: extOrigin`): `{ channel: 'vsc-reverse-host', type: 'init', nonce, memoryBudgetMB, audioEnabled }`.
    - Host ready (iframe -> parent): `{ channel: 'vsc-reverse-host', type: 'ready', nonce, mainPort }` (transfers `[mainPort]`; late ports received after teardown are immediately closed).
    - Host control (parent -> iframe): `{ channel: 'vsc-reverse-host', type: 'close', nonce }`.
    - Host error (iframe -> parent): `{ channel: 'vsc-reverse-host', type: 'error', nonce, reason, detail }`.
3.  **`reverse-host.js` <-> `gop-worker.js` via dedicated `controlPort`:**
    - `{ type: 'bootstrap', mainPort, controlPort, audioPort: null, memoryBudgetMB, audioEnabled }` (live runtime uses top-level `AudioContext` in `ReverseController`; `attachAudioPort()` remains available for legacy worklet tests).
4.  **`ReverseController` / `mse-tap-main` <-> `gop-worker.js` via `mainPort` (`ReverseController` is the sole `mainPort.onmessage` owner; `mse-tap-main.js` is send-only):**
    - Inbound (tap / controller -> worker):
      - `{ type: 'register-track', sourceId, trackId, kind: 'video'|'audio', mimeType }`
      - `{ type: 'append', sourceId, trackId, kind, mimeType, mode: 'segments'|'sequence', timestampOffset, seq, initChanged, bytes: ArrayBuffer }` (forwarded only after native `appendBuffer()` succeeds; transfers `[bytes]`)
      - `{ type: 'change-type', sourceId, trackId, kind, mimeType }` (from `SourceBuffer.prototype.changeType` hook)
      - `{ type: 'audio-anchor', epoch, mediaTimeSec, contextTime, effectiveRate, starved }` (throttled ~60 ms from top-level `AudioContext` schedule table)
      - `{ type: 'history-exhausted' }`, `{ type: 'set-audio-enabled', enabled }`
      - `{ type: 'sb-abort', sourceId, trackId, kind }`
      - `{ type: 'sb-remove', sourceId, trackId, kind, start, end }`
      - `{ type: 'track-removed', sourceId, trackId, kind }`
      - `{ type: 'eos', sourceId }`
      - `{ type: 'drm', sourceId }`
    - Inbound (controller -> worker):
      - `{ type: 'init', sourceId, startTimeSec, speed, canvas: null, viewportW, viewportH, dpr, videoFit }` (Worker creates its own `OffscreenCanvas` for `ImageBitmap` transfer)
      - `{ type: 'tick', nowMs }` (Worker samples Worker-local `performance.now()`)
      - `{ type: 'set-speed', speed }`
      - `{ type: 'pause' }` / `{ type: 'resume' }` / `{ type: 'pause-for-switch' }` / `{ type: 'resume-after-switch' }` / `{ type: 'seek', timeSec }`
      - `{ type: 'resize', viewportW, viewportH, dpr, videoFit }`
      - `{ type: 'tab-hidden', hidden }`
      - `{ type: 'destroy' }`
      - `{ type: 'get-stats', reqId }`
    - Outbound (worker -> controller):
      - `{ type: 'ready', ptsSec, codec, width, height, scaleFactor }` (emitted once the first GOP is decoded and painted)
      - `{ type: 'quality-switch-start', initId, ptsSec }` / `{ type: 'quality-switch-ready', ptsSec, codec, width, height, scaleFactor }`
      - `{ type: 'buffering', buffering, ptsSec }`
      - `{ type: 'frame', bitmap, ptsSec }` (transfers `[bitmap]` `ImageBitmap` to `bitmaprenderer` `<canvas>`)
      - `{ type: 'audio-flush', epoch, mediaTimeUs }` / `{ type: 'audio-block', epoch, seq, startMediaTimeUs, endMediaTimeUs, durationSec, sampleRate, numberOfChannels, numberOfFrames, channels }` (transfers planar `Float32Array` buffers)
      - `{ type: 'fallback', reason, ptsSec }`
      - `{ type: 'need-earlier-history', targetTimeSec, earliestBufferedSec }`
      - `{ type: 'reach-start', ptsSec: 0 }`
      - `{ type: 'telemetry', stats, reqId? }` (`{ activeTier, fps, ptsSec, bufferEarliest, bufferLatest, compressedBytes, nv12Bytes, scaleFactor, openVideoFrames, closedVideoFrames, leakedVideoFrames, drops, stalls, buffering, qualitySwitching, tickCount, avgCopyMs, avgRenderMs, maxTickGapMs, codec, videoCodec, audioTrackCaptured, audioCodec, audioError, decodedAudioBlocks, gopCount }`)
5.  **`gop-worker.js` <-> `ReverseAudioSinkProcessor` (`reverse-audio-worklet.js`) via `audioPort` (uses `this.rate`, NOT `this.playbackRate`, to satisfy ESLint single-write rule):**
    - Inbound: `{ type: 'connect', port }` (transfers `[port]`), `{ type: 'push', epoch, sequence, headMediaTimeUs, direction: -1, sampleRate, numberOfChannels, numberOfFrames, samples: Float32Array }` (transfers `[samples.buffer]`), `{ type: 'flush', epoch, mediaTimeUs }`, `{ type: 'rate', epoch, rate }`, `{ type: 'close' }`.
    - Outbound: `{ type: 'status', epoch, mediaTimeUs, contextTime, effectiveRate, bufferedDuration, lastConsumedSequence, starved }`.

#### `mse-tap-main.js` Internal Registry (`window.__vscMseTap`, non-enumerable — stores ONLY compressed page-origin bytes already passed to `appendBuffer`, zero secrets):

- `isDisabled(): boolean`
- `hasDrm(video: HTMLMediaElement): boolean`
- `getSourceIdForVideo(video: HTMLMediaElement): string | null`
- `attachPort(sourceId: string, port: MessagePort): { attached: boolean, hasVideoInit: boolean, hasAudioInit: boolean }` (replays buffered tracks/segments for `sourceId` send-only while keeping the 32 MiB ring buffer warm across detach/re-attach)
- `getTrackSummary(sourceId: string): { tracks: Array<{kind, mimeType}>, hasVideoInit: boolean, hasAudioInit: boolean }`
- `detachPort(sourceId: string): void`

### Key Subsystems & Exact Algorithms

#### 1. `computeLogicalTargetSpeed(current, value, options)` (`src/reverse/constants.js`)

```js
// options: { relative = false, reverseEnabled = true, reverseZeroStop = false }
const MIN_MAG = 0.07,
  MAX_MAG = 16.0;
const round2 = (n) => {
  const r = Number(n.toFixed(2));
  return Object.is(r, -0) || Math.abs(r) < 0.005 ? 0 : r;
};
if (!reverseEnabled) {
  let base = current;
  if (relative && base < 0.1) base = 0.0;
  let target = relative ? base + value : value;
  if (relative && ((base > 1.0 && target < 1.0) || (base < 1.0 && target > 1.0))) target = 1.0;
  return round2(Math.min(MAX_MAG, Math.max(MIN_MAG, target)));
}
if (!relative) {
  if (Math.abs(value) < 0.005) return reverseZeroStop ? 0 : MIN_MAG;
  if (value > 0) return round2(Math.min(MAX_MAG, Math.max(MIN_MAG, value)));
  return round2(Math.max(-MAX_MAG, Math.min(-MIN_MAG, value)));
}
// Relative mode:
const base = current >= 0 && current < 0.1 && value > 0 ? 0.0 : current;
let target = base + value;
// Symmetric ±1.0 snap (only if not crossing 0 simultaneously)
if (base > 1.0 && target < 1.0 && target > 0) target = 1.0;
else if (base < 1.0 && base > 0 && target > 1.0) target = 1.0;
else if (base < -1.0 && target > -1.0 && target < 0) target = -1.0;
else if (base > -1.0 && base < 0 && target < -1.0) target = -1.0;
// Zero crossing:
if (base > 0 && target < MIN_MAG) {
  if (reverseZeroStop) return 0;
  if (Math.abs(target) < 0.005)
    return round2(Math.max(-MAX_MAG, -Math.max(MIN_MAG, Math.abs(value))));
  return round2(Math.max(-MAX_MAG, target <= -MIN_MAG ? target : -MIN_MAG));
}
if (base < 0 && target > -MIN_MAG) {
  if (reverseZeroStop) return 0;
  if (Math.abs(target) < 0.005)
    return round2(Math.min(MAX_MAG, Math.max(MIN_MAG, Math.abs(value))));
  return round2(Math.min(MAX_MAG, target >= MIN_MAG ? target : MIN_MAG));
}
if (base === 0) {
  if (value === 0) return 0;
  const mag = Math.min(MAX_MAG, Math.max(MIN_MAG, Math.abs(value)));
  return round2(value > 0 ? mag : -mag);
}
return round2(Math.min(MAX_MAG, Math.max(-MAX_MAG, target)));
```

Note how `0.25 - 0.25 -> -0.25`, `0.10 - 0.10 -> -0.10`, `0.07 - 0.10 -> -0.07`, `0.50 - 0.45 -> -0.07`, `0.05 + 0.10 -> 0.10`, `-0.25 + 0.25 -> 0.25`, and `reverseEnabled: false` matches upstream 100%.

#### 2. `readMemoryBudgetMB(value)` & `readQualityMode(value)` (`src/utils/runtime-settings.js`)

```js
const n = readNumber(value);
return n === undefined ? undefined : Math.min(1536, Math.max(128, Math.round(n)));
```

`reverseQualityMode` defaults to `'native'` (`'native' | 'low-ram'`), `reverseMemoryBudgetMB` defaults to `768` (`[128, 1536]`), `reverseInvertSeekKeys` defaults to `true`, and `reverseDebugHud` defaults to `false`.

#### 3. `SegmentStore` (`src/reverse/segment-store.js`)

- Handles ISOBMFF extended 64-bit size (`size === 1`) and EOF box (`size === 0`), splitting `ftyp`/`moov` init from `moof` media using `.slice()`.
- Handles WebM EBML header (`0x1A45DFA3`) + `Info` + `Tracks` splitting from `Cluster` (`0x1F43B675`) using `.slice()`, reading finite EBML Cluster VINT sizes (`readEbmlVint`) to buffer split Clusters across `appendBuffer()` calls.
- Per-`trackId` pending byte-reassembly buffer holds trailing incomplete boxes/clusters across `appendBuffer()` calls until a complete box/cluster arrives (`discardPending(trackId)` drops aborted partial bytes on `SourceBuffer.abort()`).
- Deduplicates byte-identical init segments per `trackId` (reuses existing `initId`), and emits `{ initChanged: true, initId, prevInitId, trackId, kind, isInitMarker: true }` when a track's active init changes.
- `setSegmentRange(segSeq, startSec, endSec)` updates segment bounds after demux; duplicate/superseded overlapping non-pinned segments replace older bytes (including across differing `initId`s so qualities never interleave in `buildGops()`).
- `removeTrack(trackId)` drops unpinned segments of a removed `SourceBuffer` while preserving pinned GOPs until unpinned.
- `pinSegments(segSeqs)` / `unpinSegments(segSeqs)` protect `slotA`, `slotB`, and in-flight decodes.
- **Eviction (`evictToBudget(activeTimeSec)`):**
  1. Evict non-pinned segments with `startSec !== null && startSec > activeTimeSec` sorted by `startSec` **descending** (furthest future first).
  2. If still over `maxCompressedBytes` (adaptive: `48 MiB` for `<= 1080p`, `160 MiB` for `> 1080p` / 4K), evict non-pinned segments with `endSec === null || endSec <= activeTimeSec` sorted by `(startSec ?? -Infinity)` **ascending** (oldest past first), skipping any segment covering `activeTimeSec`.
  3. Decrement `initId` ref-counts; remove/dispose unused `initId` entries only when `refCount === 0`.
- Ignores `SourceBuffer.remove()`.

#### 4. `Demuxer` (`src/reverse/demuxer.js`, wrapping `mediabunny@1.66.8`)

- Detects CENC encryption (`encv`, `enca`, `sinf` inside `moov` or WebM `ContentEncryption` `0x5035`) -> `{ ok: false, reason: 'drm' }`.
- **MP4 / fMP4:** caches `initInput = new Input({ source: new BufferSource(initBytes), formats: [MP4] })`, demuxes each segment with `new Input({ source: new BufferSource(mediaBytes), formats: [MP4], initInput })`.
- **WebM:** streams `[initBytes, clusterBytes]` logically via zero-copy `CustomSource` into `new Input({ source, formats: [WEBM] })` (does NOT pass `initInput`, because `mediabunny`'s `WebMInputFormat` requires EBML header bytes at offset 0).
- Always calls `input.dispose()` in `finally` and on `initId` eviction.
- Handles `packet.duration === null || 0` via neighbor PTS delta fallback (default `1/30 s` video, `21.333 ms` audio).
- Clones `config.description` `Uint8Array` slices before caching `videoConfig`/`audioConfig` so downstream transfers never detach/corrupt cached `OpusHead`/`avcC`/`esds` descriptors.
- When `includeEmbeddedAudio` is true on a muxed `video` segment (no separate `audio` `SourceBuffer`), extracts embedded audio packets best-effort without failing video demux.
- Applies `timestampOffsetSec` when `mode === 'sequence'` or container PTS needs offsetting.
- **Cross-segment GOP assembly (`buildGops(chunks)`):** demuxes each segment once into `EncodedChunkRecord[]`, stitches consecutive `segSeq` records sharing the same `initId`, splits at every `type === 'key'`, and discards orphan leading delta frames before the first keyframe.

#### 5. `Nv12BufferPool` & `gop-worker.js`

- **Memory math (binary MiB):** `softCapBytes = memoryBudgetMB * 1024 * 1024` (default `768 MiB`), `hardCapBytes = Math.min(1536 * 1024 * 1024, Math.round(softCapBytes * 2))` (default `1536 MiB`).
- `computeTargetDimensions(codedW, codedH, gopFrames, viewportW, viewportH, dpr, softCapBytes, hardCapBytes, qualityMode)`:
  - Unconditional `scale = 1.0` for all streams `<= 1080p` regardless of player CSS height, and native `1440p` / `4K30` whenever within `hardCapBytes`.
  - In `'native'` mode (default), floors downscaling at `1080p` (never drops 4K to 720p unless even `1080p` exceeds `hardCapBytes`).
  - Uses area/box-filter averaging (never raw point-sampling) for 2x, 3x, general, `P010`, and `I420P10` downscales.
- **Smart zero-readback GPU blit + `sw-nv12` fallback:**
  - For `> 1080p` on non-software WebGL renderers (`!isSoftwareGl`), tries `hardwareAcceleration: 'prefer-hardware'` and blits `VideoFrame` directly on-GPU to preserve native 2K/4K sharpness with synchronous `frame.close()`. Automatically falls back to decoupled `prefer-software` NV12 on SwiftShader/llvmpipe or allocation/decoder error.
- **Entry, seeking, and prefetch:**
  - Immediate `<video>` `createImageBitmap` snapshot on Tier 1 entry + tail-slice `[keyframe..targetUs + 250ms]` decode to avoid entry stalls.
  - Monotonic `seekEpoch` filters stale in-flight `ready`/`frame`/`audio-flush` messages; pause-freeze guards keep `playheadSec` locked while `userPaused || TIER1_PAUSED`.
  - Adaptive decode yield cadence (2/4/8 frames) and proactive 2–3 GOP prefetch lookahead (`prefetchLead4KSec = 8.0s`).
- **Surface pool guard & `VideoFrame` hygiene:**
  - Every `VideoDecoder.output(frame)` increments `openVideoFrames` at entry inside `try/catch/finally`. If `generation !== activeGeneration`, calls `frame.close()` immediately.
  - Omits `opts.format` on `frame.copyTo()` for native YUV planar reads (`NV12`, `I420`, `I420P10`/`P010` — detecting exact 10-bit `frame.format` prefix). Uses even-aligned `rect` from `frame.visibleRect` and reads returned `PlaneLayout[]` (`offset`, `stride`) to pack tightly into pooled `width * height * 1.5` buffers.
  - **`SegmentStore` API & adaptive `48 MiB` / `160 MiB` budget** (shared across video + audio tracks):
  - `registerTrack({ sourceId, trackId, kind, mimeType })`
  - `appendSegment({ sourceId, trackId, kind, mimeType, mode, timestampOffset, seq, bytes }) -> Array<{ segSeq, trackId, kind, initId, bytes, timestampOffset, mode }>`
  - `setSegmentRange(segSeq, startSec, endSec)`
  - `pinSegments(segSeqs)` / `unpinSegments(segSeqs)`
  - `evictToBudget(activeTimeSec)`
  - `getInitEntry(initId)` / `getSegmentsForTrack(sourceId, kind)` / `getCoverage(sourceId, kind)` / `getStats()` / `clearSource(sourceId)` / `clear()`
- **`EncodedChunkRecord` schema:** `{ type: 'key'|'delta', timestampUs: number, durationUs: number, data: Uint8Array, initId: string, segSeq: number }`.
- **Serialized downscale queue** (concurrency 1) when downscaling through the reused scratch buffer (12.4 MiB for 8-bit 4K, 24.9 MiB for 10-bit 4K — no concurrent scratch race!). 10-bit conversion uses distinct shifts: **`I420P10` (LSB-aligned `0..1023`) shifts `>> 2`; `P010` (MSB-aligned bits `6..15`) shifts `>> 8`** into 8-bit `NV12`/`I420`. Each pooled frame stores `{ timestampUs, durationUs, width, height, format, matrix: 'bt709'|'bt601'|'bt2020', fullRange: boolean, buffer }`. Unsupported formats (`I420A`, `NV12A`, `I444`, `null`, etc.) emit `fallback` (`reason: 'unsupported-pixel-format'`).
  - Decouples `decodeQueueSize <= 8` (preventing DPB reorder deadlock) from `copyQueue`; closes `frame` in `.finally()` (and synchronously in `catch` if `copyTo()` throws before returning a Promise).
  - High-speed mode (`speed <= -4x`): feeds **keyframe-only** chunks (`chunk.type === 'key'`) to `VideoDecoder`, avoiding 960 FPS decode storms at `-16x`.
  - Hidden tab grace: pauses immediately on `tab-hidden: true`, closes `VideoDecoder` after 5000 ms to free system-wide Chromium hardware decoder sessions, and recreates/re-decodes cleanly on `tab-hidden: false`.
  - Any `VideoDecoder` `error` callback emits `{ type: 'fallback', reason: 'decoder-error', ptsSec }`.
- **Presentation pacing:** Driven by `{ type: 'tick', nowMs }` from `MAIN`-world `rAF` (with `setTimeout(16)` fallback if needed in tests). Uses audio clock anchor linear extrapolation only when `!starved && effectiveRate !== 0 && nowMs - lastAnchorAt < 250`; otherwise uses wall clock (`basePtsSec - (nowMs - baseWallMs) / 1000 * Math.abs(speed)`), rebasing cleanly on rate changes, seeks, pause/resume, and buffer stalls.

#### 6. `YuvRenderer` (`src/reverse/yuv-renderer.js`)

- GLSL ES 3.00 shaders (`precision highp float;`) for `NV12` (`R8` + `RG8`) and `I420` (`R8` + `R8` + `R8`), plus `RGBA` fallback if needed for small test frames. Supports BT.709 (default `>= 720p`), BT.601 (default `< 720p`), and BT.2020-ncl matrix uniforms + full/limited range uniforms.
- `uChromaShift` set to `(0.0, 0.0)` to avoid edge halos under `GL_LINEAR` filtering at sharp vertical transitions.
- Pre-allocated textures updated with `gl.texSubImage2D` (handling `UNPACK_ALIGNMENT = 1`); overlay `<canvas>` backing store stays locked to decoded native frame dimensions while CSS layout tracks the `<video>` rect.
- `webglcontextlost` marks lost and schedules a 1000 ms recovery timeout -> emits `webgl-context-lost` fallback if not restored.
- Exposes `isSoftwareGl` via `WEBGL_debug_renderer_info` to select GPU blit vs `sw-nv12`.

#### 7. Reversed Audio (Top-Level `AudioContext` in `ReverseController` + `gop-worker.js`)

- Active in Tier 1 when `reverseAudioEnabled === true` and `-2.0 <= speed <= -0.25` (legacy `reverse-audio-worklet.js` remains built on disk and supported via explicit `attachAudioPort()`, but live playback defaults to `useMainAudio = true`).
- `ReverseController._ensureTopLevelAudio()` creates/resumes the top-level page `AudioContext` + `GainNode` synchronously inside the user's hotkey/click handler (`setSpeed()` / `togglePause()`), guaranteeing autoplay unlock across Chrome and Brave. `GainNode.gain.value` tracks `video.volume` and `savedMuted` live (ignoring the synthetic `video.muted = true` used to silence native `<video>`).
- `gop-worker.js` decodes both separate `audio/` `SourceBuffer`s (YouTube WebM Opus `itag 251` including negative pre-skip timestamps, and fMP4 AAC `itag 140`) and embedded audio tracks inside muxed `video/` segments when no separate audio track exists. It caches `AudioDecoder.isConfigSupported()` per `initId`, deduplicates/sorts packets ascending, feeds 16-frame forward batches + 2 discarded preroll frames (Opus 48/10, AAC 32/3) with synthetic monotonic timestamps, copies via `f32-planar` (falling back to interleaved `f32` de-interleaving if needed), reverses each channel plane, applies 3 ms cosine crossfade ramps at GOP swaps / stitch breaks / flush, clears `audioMetaQueue` in `finally`, stitches `[newest..oldest]` into one contiguous planar `Float32Array[]` `audio-block` (~200–400 ms), and transfers zero-copy over `mainPort`.
- **300 ms audio starvation watchdog:** if `audioQueuedSec < 0.15s` for `> 300 ms` while video is actively reversing in audio speed bounds, re-anchors audio across a widened `4.0s` segment window (`[ptsSec - 4s, ptsSec + 0.5s]`) and re-primes `AudioDecoder`.
- `ReverseController._scheduleAudioBlock()` drops stale blocks whose `startMediaTimeUs / 1e6 > playheadSec + 0.5` (preserving upcoming reverse lookahead blocks **below** `playheadSec`), tracks `seekEpoch` on `audio-flush` / `audio-block`, schedules gapless `AudioBufferSourceNode`s using `node.playbackRate.setValueAtTime(absRate, ctx.currentTime)`, and flushes active nodes on seek, pause, buffering, quality switch, or `audio-flush` epoch bump.

#### 7b. YouTube Player UI Sync (`src/reverse/youtube-ui-sync.js`)

- Detects `.html5-video-player` ancestor; mirrors `.ytp-time-current` (`formatMediaTime()` supporting `H:MM:SS` for 3h+ videos and `M:SS`), `.ytp-play-progress` (`scaleX`), and `.ytp-scrubber-container` (`translateX`) at ~8 Hz (`125 ms`) from live `ptsSec` without hammering `video.currentTime`.
- **Non-destructive Play/Pause indicator:** NEVER mutates YouTube's internal `.ytp-play-button` `<svg>`/`<path>` DOM children or native `aria-label`/`title`. Injects scoped `<style id="vsc-yt-reverse-ui-style">` and a pointer-transparent `.vsc-yt-play-overlay` toggled strictly via `.vsc-reverse-playing` / `.vsc-reverse-paused`, and hides `.ytp-pause-overlay` / `.ytp-bezel` via `.vsc-reverse-active` CSS rules.
- `window` capture-phase click/pointer handlers intercept `.ytp-play-button`, single-clicks on the video/canvas surface (`event.detail < 2` so dblclick fullscreen passes through), and `.ytp-progress-bar` clicks/drags while leaving settings/quality/volume/mute/captions/fullscreen/next/prev/endscreen/ad-skip/inputs/VSC badge untouched.
- Cleans up all listeners (including `pointercancel` and `blur`), removes `.vsc-yt-play-overlay` and scoped classes, and restores saved timestamp/transform styles in `restore()`.

#### 8. `SeekFallback` (Tier 2, `src/reverse/seek-fallback.js`)

- Generation token (`this.gen++`) invalidates stale `seeked` / watchdog callbacks on `stop()`, `pause()`, `seekTo()`, or `handleVisibilityChange(true)`.
- Uses `video.fastSeek(nextTime)` at `speed <= -4x`; after `seeked`, if `video.currentTime >= prevPlayhead - 0.001` (stuck on same keyframe), retries with exact `video.currentTime = Math.max(0, prevPlayhead - Math.max(0.5, Math.abs(speed) * dtSec))`.
- Always updates `playhead = video.currentTime` after `seeked` when moving strictly backward, clamps `dtSec <= 0.25`, stops cleanly at `00:00`.
- `seekWatchdogMs = 2000`: when the watchdog fires while `video.readyState < 3`, holds `playheadSec` steady (no clock drift), emits `onBufferingChange(true)`, and waits for `canplay`/`seeked` to auto-resume cleanly.

## Alternatives Considered

- **Native `video.playbackRate < 0`:** Rejected by Chromium Blink pipeline (`NotSupportedError` / clamped).
- **Tier 2 `currentTime` seeking only:** Rejected by author — fails 1080p60 / 4K30 throughput target (~4–20 FPS). Retained as universal fallback.
- **Caching raw `VideoFrame` objects across a GOP:** Rejected by author — exhausts Chromium's ~10-surface hardware decoder pool at 4K.
- **RGBA frame pool (4 B/px):** Rejected by author — ~3,797 MiB double-buffered at 4K30 risks OOM crashes.
- **`blob:` Worker / `ISOLATED`-world `AudioWorklet.addModule()`:** Rejected by design critic — emits CSP console errors on YouTube and triggers cross-origin rejection in Chromium.
- **`chrome.offscreen` document:** Rejected — `chrome.runtime` messaging cannot transfer `OffscreenCanvas` or zero-copy `ArrayBuffer` `MessagePort`s directly from the tab.
- **Custom fMP4/WebM demuxers from scratch:** Rejected by author — `mediabunny@1.66.8` (MPL-2.0, zero-dep TS) handles both ISOBMFF and Matroska/WebM cleanly.
- **Porting `mpv` C code to WASM:** Rejected by author — GPLv2+/LGPL incompatibility and unnecessary WASM bloat.

## Risks & Mitigations

| Risk                                                                  | Mitigation                                                                                                                                                                  |
| :-------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Global Chromium hardware `VideoDecoder` session limit (4–16 tabs)     | Max 1 active Tier 1 Worker per tab; close `VideoDecoder` after 5s hidden grace period; fallback to Tier 2 on `decoder-error`.                                               |
| Multi-tab RAM stacking (each active Worker <= 160 MiB + 768–1536 MiB) | Lazy Worker spawn (only on negative speed); explicit teardown on SPA nav/`pagehide`; user-configurable `reverseMemoryBudgetMB` (128–1536 MiB) and `'low-ram'` quality mode. |
| YouTube `frame-src` blocking `chrome-extension://` iframe             | 1500 ms ready timeout emits `iframe-blocked` -> clean Tier 2 fallback, zero hang.                                                                                           |
| `use_dynamic_url: true` quirk with extension iframes                  | Verified explicitly in Chrome E2E test; fallback config documented if incompatible.                                                                                         |
| MPL-2.0 notice requirement for `mediabunny`                           | Copy `node_modules/mediabunny/LICENSE` into `dist/MEDIABUNNY-LICENSE` in `scripts/build.mjs`.                                                                               |
| Anti-tamper / prototype patch detection                               | Passive hook only (zero network/DOM mutation); immediately stops cloning on `vsc-reverse-disable` kill-switch.                                                              |

## Non-Functional Requirements

- **Security & Privacy:** No `chrome.*` APIs in `MAIN` world; `reverse-host.html` has zero `chrome.storage` access; `reverseMemoryBudgetMB`, `reverseQualityMode`, `reverseInvertSeekKeys`, `reverseDebugHud`, and `reverseAudioEnabled` flow solely from `ISOLATED` world to page/host; `use_dynamic_url: true` prevents static extension fingerprinting.
- **Rollout & Rollback:** `reverseEnabled = false` exits any active reverse session live via `VSC_STORAGE_CHANGED` and restores upstream `[0.07, 16]` behavior.

### Additional Resources

- `igrigorik/videospeed` (`docs/speed-arbitration.md`, `docs/settings-trust-boundary.md`, `specs/SpeedArbiter.tla`)
- Read-only `_refs/`: `mediabunny`, `baby-video`, `webcodecs-scroll-sync`, `FrameSync`, `mpv` (docs only)

---

## Detailed Implementation Plan

Organized into 4 buildable, testable milestones.

### Phase 1 (Milestone 1): Core Negative Speeds, Arbitration Guards, UI & Tier 2 Fallback

#### 1. `src/reverse/constants.js` (Create)

Pure ES module exporting `LOGICAL_SPEED_LIMITS`, `REVERSE_DEFAULTS`, `REVERSE_MODES`, `FALLBACK_REASONS`, `MESSAGE_CHANNELS`, and `computeLogicalTargetSpeed(current, value, options)`.

#### 2. `src/utils/runtime-settings.js` (Modify)

Keep `SPEED_LIMITS`, `normalizeSpeed()`, and `normalizeRememberedSpeed()` strictly positive. Add `readMemoryBudgetMB()` and `readQualityMode()` plus 7 reverse runtime entries in `PREFERENCES`: `reverseEnabled` (`true`), `reverseZeroStop` (`false`), `reverseAudioEnabled` (`true`), `reverseInvertSeekKeys` (`true`), `reverseQualityMode` (`'native'`), `reverseMemoryBudgetMB` (`768`, `[128, 1536]`), `reverseDebugHud` (`false`).

#### 3. `src/utils/constants.js` (Modify)

Import/expose `LOGICAL_SPEED_LIMITS`, `REVERSE_DEFAULTS`, `computeLogicalTargetSpeed` on `window.VSC.Constants`.

#### 4. `src/core/speed-arbitration.js` (Modify)

Add mandatory `syncReverseMode(video)` (clears `fightTimer`, `temporaryReleaseTimers`, `pendingWrites`, `echoTransactions`, `temporaryOverride`). Return `null` in `lifecycleTarget(video)` when `video.vsc?.reverseActive === true`. Guard `armFightTimer` and `completeTemporaryOverride` callbacks against `video.vsc?.reverseActive`.

#### 5. `src/utils/event-manager.js` (Modify)

In `handleRateChange`, return early when `video.vsc?.reverseActive === true` (and guard when `logicalSpeed < 0`). Intercept `ArrowLeft`/`ArrowRight` (±5s), `KeyJ`/`KeyL` (±10s, routing `KeyJ` ahead of VSC's default `jump` binding when no marker is set), and plain `Space`/`KeyK` in `window` capture phase with `preventDefault()` + `stopImmediatePropagation()` when negative playback is active; invert skip direction when `reverseInvertSeekKeys !== false`.

#### 6. `src/core/video-controller.js` (Modify)

Assign `this.shadowController = window.VSC.ShadowDOMManager.getController(shadow)`. Initialize `this.logicalSpeed = this.video.playbackRate`, `this.reverseActive = false`, `this.reverseController = null`. Add `activateReverse(speed)` and `deactivateReverse(nextPositiveSpeed)` (returns `{ resumePos, wasPlaying }`). Guard `applyLifecycleSpeed` (including when `logicalSpeed < 0`), `handleSeeking`, and `handleSeek` when `this.reverseActive === true`. Call `this.reverseController?.handleNavigation()` on `handleEmptied`/`handleMediaInit` and `this.reverseController?.destroy()` in `remove()`.

#### 7. `src/core/action-handler.js` (Modify)

Use `const currentSpeed = video.vsc.reverseActive ? video.vsc.logicalSpeed : video.playbackRate;` in `_adjustSpeedInternal` and `resetSpeed`. Compute `targetSpeed` via `computeLogicalTargetSpeed` with `reverseEnabled: video.tagName === 'VIDEO' && Boolean(this.config.settings.reverseEnabled)`. On crossing into negative speed, reset native `video.playbackRate = 1.0` via write-token (`suppressEchoPropagation: true`) before pausing native `<video>`. On exit back to positive, restore `video.muted`, set `video.playbackRate = targetSpeed`, sync `video.currentTime = resumePos`, and call `video.play()` (with `canplay` retry if `readyState < 3`) when `!userPaused && wasPlayingBeforeReverse`. Invert `seek()` (`Z`/`X`) when `logicalSpeed < 0 && reverseInvertSeekKeys !== false`.

#### 8. `src/content/inject.js` (Modify)

Split controlled vs uncontrolled clamping in `VSC_SET_SPEED` / `VSC_ADJUST_SPEED` (uncontrolled stays `[0.07, 16]`; controlled passes finite values to `adjustSpeed`). Bind `yt-navigate-finish` on `window` inside `initializeDocument` (removed in `teardown()`) calling `video.vsc?.reverseController?.handleNavigation()`. Subscribe to `VSC_STORAGE_CHANGED` so `reverseEnabled === false` exits any active reverse session cleanly. Note: `src/utils/messages.js` requires no edits.

#### 9. `src/ui/shadow-dom.js` (Modify)

Style `#controller.vsc-reverse .draggable` (`#ff8a65`, `font-weight: 600`) with `◀ ` prefix and a subtle pulsing dot only while `.vsc-reverse-buffering` is active.

#### 10. `src/ui/options/options.html` & `src/ui/options/options.js` (Modify)

Add a "Reverse Playback" `<section>` inside `#panel-settings` with IDs matching preference keys: `reverseEnabled`, `reverseZeroStop`, `reverseAudioEnabled`, `reverseInvertSeekKeys`, `reverseQualityMode` (`native` / `low-ram`), `reverseMemoryBudgetMB` (`128–1536`, default `768`), and `reverseDebugHud`. Validate `reverseMemoryBudgetMB` in `validate()`, save, load, and restore defaults cleanly.

#### 11. `src/ui/popup/popup.html`, `src/ui/popup/popup.js`, `src/ui/popup/popup.css` (Modify)

Add a `<div id="reverse-presets" class="preset-grid reverse-presets">` row reusing `.preset-btn` for `data-speed="-0.5"`, `"-1"`, `"-1.5"`, `"-2"` styled in `popup.css`, toggled with `.hide` when `storage.reverseEnabled === false`.

#### 12. `src/reverse/seek-fallback.js` (Create)

Tier 2 `SeekFallback` class with generation-token cancellation, `fastSeek()` at `<= -4x` with stuck-keyframe fallback, `playhead` sync, `1500 ms` watchdog (cleared on hidden), `00:00` stop, and mute/visibility management.

#### 13. `src/reverse/reverse-controller.js` (Create — M1 Tier 2 skeleton, completed in M2B)

Per-video controller exposing `setSpeed`, `togglePause`, `isPaused`, `getMode`, `seekRelative`, `seekTo`, `getPlayheadSec`, `toggleUserMute`, `handleNavigation`, `destroy`, `getTelemetry`. In M1 routes directly to `SeekFallback` (with lightweight `zero-stop` state at `0.00`); in M2B adds Tier 1 Worker/canvas/nudge coordination.

#### 14. `src/entries/inject-entry.js` & `tests/helpers/module-loader.js` (Modify)

Load `src/reverse/constants.js`, `src/reverse/seek-fallback.js`, and `src/reverse/reverse-controller.js` before `src/core/video-controller.js` in both bundle and Vitest helper.

#### 15. `docs/settings-trust-boundary.md` & M1 Test Updates (Modify / Create)

- Update `docs/settings-trust-boundary.md` (13 runtime preferences).
- Update `PREFERENCE_KEYS` in `tests/unit/utils/runtime-settings.test.js`, `RUNTIME_SETTINGS_KEYS` in `tests/unit/content/content-bridge.test.js` and `tests/e2e/settings-boundary.e2e.js`, and `RUNTIME_KEYS` in `tests/unit/core/settings-runtime.test.js`.
- Update `tests/unit/core/action-handler.test.js` lines `124–126` (`slower(0.1)` from `0.07`) and `811–812` (absolute `adjustSpeed(video, -1.0)`), keeping `832–834` (`< 0.1 -> 0.0`) passing unchanged.
- Create `tests/unit/reverse/constants.test.js`, `tests/unit/reverse/seek-fallback.test.js`, `tests/unit/reverse/reverse-controller.test.js`.
- **Checkpoint 1:** `npm test`, `npm run lint`, and `npm run build` green; commit Milestone 1.

---

### Phase 2 (Milestone 2A): MSE Tap, `SegmentStore`, and `mediabunny` Demuxer

#### 16. `package.json` & `scripts/build.mjs` & `manifest.json` & `eslint.config.js` (Modify)

- `package.json`: `mediabunny@1.66.8` already installed; add `"bench:reverse": "npm run build && node tests/e2e/reverse-benchmark.js"`.
- `manifest.json`: add `content_scripts` entry `{ matches: ["http://*/*", "https://*/*", "file:///*"], all_frames: true, match_about_blank: true, exclude_matches: ["https://hangouts.google.com/*", "https://meet.google.com/*"], js: ["mse-tap-main.js"], run_at: "document_start", world: "MAIN" }` (no `css`) and `web_accessible_resources: [{ resources: ["gop-worker.js", "reverse-audio-worklet.js", "reverse-host.html", "reverse-host.js"], matches: ["http://*/*", "https://*/*", "file:///*"], use_dynamic_url: true }]`.
- `scripts/build.mjs`: add entry points (`mse-tap-main`, `gop-worker`, `reverse-audio-worklet`, `reverse-host`), copy `src/reverse/reverse-host.html` and `node_modules/mediabunny/LICENSE` -> `dist/MEDIABUNNY-LICENSE` in `copyStaticFiles()`.
- `eslint.config.js`: add `globals.worker` override for `src/reverse/gop-worker.js` and explicit readonly AudioWorklet globals (`AudioWorkletProcessor`, `registerProcessor`, `sampleRate`, `currentTime`) for `src/reverse/reverse-audio-worklet.js`.

#### 17. `src/reverse/mse-tap-main.js` (Create)

`document_start` `MAIN`-world hook wrapping `URL.createObjectURL`/`revokeObjectURL` (retaining revoked entries marked `revoked: true`, LRU 16), `HTMLMediaElement.prototype.srcObject`, `MediaSource`/`ManagedMediaSource` `addSourceBuffer` + `endOfStream`, `SourceBuffer` `appendBuffer` (with `ArrayBufferView` slicing + `mode`/`timestampOffset`) + `remove` + `abort`, `HTMLMediaElement.prototype.setMediaKeys`, and `encrypted` listener. Handles `vsc-reverse-disable` kill-switch, 32 MiB pre-handshake ring buffer (init <= 8 MiB), and exposes `window.__vscMseTap` (non-enumerable).

#### 18. `src/reverse/segment-store.js` (Create)

Pure ES module implementing init/media detection & `.slice()` splitting (ISOBMFF extended/EOF sizes & WebM EBML/Cluster), per-`trackId` partial-box reassembly, duplicate init reuse, `setSegmentRange`, `pinSegments`/`unpinSegments`, `initId` ref-counting, ahead-first then oldest-behind eviction (150 MiB), and ignoring `SourceBuffer.remove()`.

#### 19. `src/reverse/demuxer.js` (Create)

Pure ES module wrapping `mediabunny@1.66.8`: MP4 `initInput`, WebM zero-copy `CustomSource([initBytes, clusterBytes])`, CENC DRM detection, `input.dispose()`, `timestampOffset` / `duration === null` fallback, cross-segment `EncodedChunkRecord[]` stitching, orphan leading delta drop, and graceful `{ ok: false, reason }`.

#### 20. Milestone 2A Unit Tests (Create)

- `tests/unit/reverse/segment-store.test.js`
- `tests/unit/reverse/demuxer.test.js` (loads committed tiny fixtures `tests/fixtures/reverse/sample-h264-init.mp4`, `tests/fixtures/reverse/sample-h264-seg1.m4s`, `tests/fixtures/reverse/sample-vp9-init.webm`, `tests/fixtures/reverse/sample-vp9-cluster1.webm` generated once via `ffmpeg` so zero tests ever skip!).
- **Checkpoint 2A:** `npm test` and `npm run lint` green.

---

### Phase 3 (Milestone 2B): Ping-Pong GOP Worker, WebGL2 YUV Renderer, Reversed Audio & Full Tier 1 Wiring

#### 21. `src/reverse/nv12-pool.js` (Create)

Pure ES module: `computeTargetDimensions(...)` (binary MiB, 1080p60 native under `hardCapBytes`, 4K30 scaled under `softCapBytes`, `480p` floor with `memory-budget-exceeded`), `Nv12BufferPool`, `packFramePlanes()` (`visibleRect` + `PlaneLayout` stride + 10-bit `>> 2`), and planar `downsampleNV12` / `downsampleI420`.

#### 22. `src/reverse/yuv-renderer.js` (Create)

WebGL2 GLSL ES 3.00 renderer (`NV12`, `I420`, `RGBA` fallback; BT.601/709/2020-ncl; full/limited range; `UNPACK_ALIGNMENT = 1`; `webglcontextlost`/restore; `destroy()`).

#### 23. `src/reverse/reverse-audio-worklet.js` (Create)

`AudioWorkletProcessor` (`'vsc-reverse-audio-sink'`), zero allocations in `process()`, linear interpolation, `return true` on starvation, status anchors every 2048 frames.

#### 24. `src/reverse/gop-worker.js` (Create)

Dedicated Worker combining `SegmentStore`, `Demuxer`, `VideoDecoder` (`generation` guard, `decodeQueueSize <= 8`, serialized downscale copy queue, `try/catch/finally` `frame.close()` including sync `copyTo()` throws, keyframe-only mode at `<= -4x`, hidden-tab 5s decoder close), double-buffered Ping-Pong `slotA`/`slotB` with deterministic content-based `gopId`, gap-aware history scan, B-frame PTS sort, ABR reconfigure, `YuvRenderer` on `OffscreenCanvas`, `AudioDecoder` batch reversal (codec-aware batch/preroll: Opus 48/10, AAC 32/3, 16-frame startup block, 3 ms raised-cosine fade ramps, dynamic `_activeAudioBatchEpoch`), `tick`-driven pacing with extrapolated audio-clock anchor, `need-earlier-history`, and telemetry.

#### 25. `src/reverse/reverse-host.html`, `src/reverse/reverse-host.js`, `src/reverse/worker-host.js` (Create) & `src/entries/content-bridge.js` (Modify)

Same-origin extension iframe host mounted under `document.body ?? document.documentElement` (`1x1px`, `opacity: 0.001`, `allow="autoplay"`), `extOrigin` + `crypto.randomUUID()` `nonce` validation, `bridgeActive && reverseEnabled` gating (early kill-switch on `about:` and disabled sites), direct `TEARDOWN` / `pagehide` (`!event.persisted`) cleanup, max 1 active Worker per frame (evicted sessions notified cleanly via `SESSION_UNAVAILABLE`), 1500 ms `iframe-blocked` fallback.

#### 26. `src/reverse/reverse-controller.js` & `src/reverse/flight-recorder.js`

- **Strict Finite State Machine (`REVERSE_FSM_STATES`):** `IDLE_FORWARD` | `ENTERING` | `PLAYING` | `PAUSED` | `SEEKING` | `BUFFERING` | `QUALITY_SWITCHING` | `TIER2_PLAYING` | `TIER2_PAUSED` | `RECOVERING`. Every transition flows through `transition(nextState, reason, meta)` validating `FSM_ALLOWED_TRANSITIONS`, updating derived legacy `mode`, bumping monotonic `epoch`, recording `stateEnteredAt` + last `100` transitions in `window.__vscReverseDiag.history`, and emitting `fsm_transition` logs.
- **Self-healing Worker & Stuck-State Watchdog:** `1000 ms` watchdog (`ENTERING > 2.5s`, `SEEKING > 3.0s`, `QUALITY_SWITCHING > 5.0s`, `BUFFERING > 1.5s` with coverage, `PLAYING` stall `> 2.5s`), `ping`/`pong` heartbeat (`2s` interval / `3s` timeout), `worker.onerror`/`onmessageerror` forwarding from `reverse-host.js` + `worker-host.js`, and automatic Worker respawn (`maxWorkerRespawns = 3`) before falling back to `TIER2_PLAYING`. Syncs `seekEpoch` into `handleInit()`, resets `_audioEpoch = 0` on `_teardownTier1Session()`, and accepts incoming `MessagePort`s during `ENTERING`/`SEEKING`/`RECOVERING`/non-zero-stop `PAUSED`.
- **Singleton `AudioContext`, Echo Immunity & Invariant Guard:** One `AudioContext` per controller suspended on exit / Tier 2 and closed only on permanent `destroy()`. `engineActionDepth` + `_writingMuted` isolate `pause()`/`muted` self-echoes; `GainNode` always runs `cancelScheduledValues(now)` + `setValueAtTime(target, now)`; behind-clock `_nextAudioPlayTime < ctx.currentTime` re-anchors to `ctx.currentTime + 0.04`. Capture-phase `<video>` `play` invariant guard immediately pauses forward playback whenever `logicalSpeed < 0` and logs `invariant_violation`.
- **Flight-Recorder `.jsonl` Logger (`src/reverse/flight-recorder.js`):** Interactive top-right Debug HUD (`● Rec` / `■ Stop & Save`, `⚑ Mark`, elapsed timer, event count; `mousedown` `preventDefault()` + `blur()` so buttons never steal keyboard focus; excluded in `YouTubeUiSync`). Zero-overhead O(1) short-circuit when idle, 50,000-entry capped ring buffer preserving `session_header`/`anomaly`/`error`/`fsm_transition`/`user_marker`, privacy redaction for editable elements, decoupled from Worker/WebGL, and exposed on `window.__vscReverseRecorder`.

#### 27. Milestone 2B Tests (Create)

- `tests/unit/reverse/nv12-pool.test.js`
- `tests/unit/reverse/gop-scheduler.test.js` (mocked `VideoDecoder`/`AudioDecoder` verifying Ping-Pong swap, B-frame PTS sort, `openVideoFrames === 0`, sync `copyTo` throw hygiene, ABR switch, keyframe-only `<= -4x`, and preroll discard + synthetic TS remap).
- **Checkpoint 2B:** `npm test`, `npm run lint`, and `npm run build` green.

---

### Phase 4: Real-Chrome Benchmarks & EGM Drift Audit

#### 28. `tests/e2e/reverse-benchmark.js` (Create)

Launches real Google Chrome **WITHOUT `--disable-gpu`** (loading `dist/`):

- Generates synthetic multi-GOP fMP4 (H.264 + AAC, with B-frames) and WebM (VP9 + Opus) streams via `ffmpeg` at 1080p60 and 4K30 (plus an ABR switch stream and progressive MP4).
- Verifies: (a) zero console/CSP errors, (b) monotonic backward PTS progression, (c) `>= 55 FPS` on 1080p60 and `>= 28 FPS` on 4K30 (auto-scaled within budget), (d) `openVideoFrames === 0` and bounded JS heap across 30+s continuous reverse and rapid `-1x <-> +1x` toggles, (e) clean `00:00` stop, `visibilitychange` pause, ABR switch recovery, `yt-navigate-finish` teardown, and Tier 2 fallback for non-MSE & simulated DRM (`setMediaKeys`).
- Runs EGM drift audit comparing `docs/designs/negative-playback.md` against shipped code and writes `docs/designs/2026-12-29_DRIFT_REPORT.md`.

### Verification Plan

- `npm test` (Vitest 5 + jsdom 31): 100% pass, zero skips.
- `npm run lint` (ESLint 10): 0 errors.
- `npm run build`: clean `dist/` with zero `_refs/` leakage and `MEDIABUNNY-LICENSE` present.
- `npm run bench:reverse`: all Chrome hardware benchmarks & fallback/leak gates green.
- EGM drift report: zero unresolved drift.

---

_Drafted with EGM_
