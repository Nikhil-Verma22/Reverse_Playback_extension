# Stage 5 Initial Zoom-Out Review Report

Reviewer: `egm-zoom-out` (fresh Goldfish context)  
Target: `docs/designs/negative-playback.md` (v1)  
Verdict: **FAIL** — 6 Blockers, 9 Majors, 5 Nits.

## Summary of Findings & v2 Resolutions

### Blockers

1. **Unconditional `MAIN`-world patching & cloning on disabled/DRM sites** -> Resolved in v2: kill-switch `vsc-reverse-disable` from `content-bridge.js` when disabled/`reverseEnabled === false`/abort, immediate clone stop on DRM (`setMediaKeys`/`encrypted`/`encv`/`enca`), explicit `ArrayBufferView` slicing.
2. **Contradictory transport topology & lazy 32 MB history gap** -> Resolved in v2: single extension-origin iframe transport (`reverse-host.html`, 1x1 `opacity: 0.001` non-`display: none`), direct `MAIN <-> Worker` `MessagePort` (no double-hop through `ISOLATED`), explicit lazy-start 32 MiB pre-handshake contract.
3. **`URL.revokeObjectURL`, `srcObject = MediaSource`, and `Symbol.for` registry** -> Resolved in v2: retain `blobUrl -> sourceId` marked `revoked: true` (bounded LRU 16), wrap `HTMLMediaElement.prototype.srcObject` setter, document compressed-bytes non-secret boundary.
4. **Live `SpeedArbitration` timers during reverse** -> Resolved in v2: mandatory `syncReverseMode(video)` clearing `fightTimer`, `temporaryReleaseTimers`, `pendingWrites`, `echoTransactions`, `temporaryOverride`; guard `armFightTimer`, `completeTemporaryOverride`, `handleSeeking`, `handleSeek`.
5. **`AudioContext` autoplay & `video.volume`** -> Resolved in v2: same-origin `AudioContext` inside `reverse-host.html`, `GainNode` synced to `video.volume`, gesture-triggered `resume()` with wall-clock fallback.
6. **4K downsample throughput, `stride`/`visibleRect`, 10-bit HDR, async `VideoDecoder` errors** -> Resolved in v2: honor `PlaneLayout[]` (`offset`, `stride`) + even-aligned `visibleRect`, handle 10-bit (`P010`/`I420P10`) via bit-shift downscale, Tier 2 fallback on exotic formats and async `VideoDecoder` `error` events.

### Majors

- Phased delivery explicitly defined (M1 Core + Tier 2, M2A MSE Tap + SegmentStore + Demuxer, M2B Worker + WebGL2 + Audio + Benchmark).
- `MAIN`-world `requestAnimationFrame` drives Worker presentation ticks (avoids hidden-iframe `rAF` throttling).
- `use_dynamic_url: true` enabled in `web_accessible_resources`; `reverse-host.js` validates `event.source === window.parent`, `event.origin`, and handshake `nonce`.
- `SegmentStore` handles partial byte-stream reassembly and pins `mediabunny@1.66.8`.
- `SeekFallback` checks `video.currentTime < prevPlayhead` after `fastSeek()` and uses a generation token.
- Single `Space`/`KeyK` handler in `EventManager`, `setMark`/`jumpToMark` delegated, live `reverseEnabled -> false` exits reverse, `video.play()` rejections caught.
- `eslint.config.js`, MPL-2.0 `MEDIABUNNY-LICENSE`, `.draggable` `min-width`, `popup.{js,css}`, and `position: absolute` overlay + canvas replacement per Worker session all specified.
