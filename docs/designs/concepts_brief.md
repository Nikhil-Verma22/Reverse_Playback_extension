# Video Speed Controller: Negative Playback Engine (Concepts Brief)

- **Author:** nikhilverma22 (with Antigravity autonomous agent)
- **Date:** 2026-12-29

## Overview

Chromium rejects negative values for `HTMLMediaElement.playbackRate`, and inter-frame codecs (H.264, VP9, AV1) store deltas against prior keyframes spaced 2–5 seconds apart. Naive backward seeking resets the decoder on every step, stalling at single-digit frame rates. This design adds negative playback speeds (`-16.0x` to `-0.07x`) to `igrigorik/videospeed` using a two-tier architecture:

1. **Tier 1 (Primary, MSE / YouTube):** A `MAIN`-world `document_start` hook captures compressed init and media segments into a 150 MB Worker ring buffer. A dedicated Worker demuxes segments with `mediabunny`, decodes GOPs forward in a double-buffered ping-pong loop via WebCodecs `VideoDecoder`, evicts frames into pooled NV12/I420 memory (never holding raw `VideoFrame` objects across a GOP), renders YUV-to-RGB via WebGL2 on an `OffscreenCanvas` overlay, and optionally plays reversed audio through an `AudioWorklet` between `-0.25x` and `-2.0x`.
2. **Tier 2 (Universal Fallback):** A `seeked`-gated stepping engine pauses and mutes the native `<video>` element and issues single backward seeks scaled by elapsed `performance.now()`, using `fastSeek()` at speeds `<= -4x`. It activates automatically for DRM/Widevine media, progressive MP4/WebM files, tabs opened before the hook attached, missing init segments, unsupported codecs, or blocked Workers.

## Analysis

### Contradictions & Resolved Design Choices

1. **Hardware surface pool exhaustion vs. GOP-level reversal:** Chromium's hardware video decoder allocates only ~10 GPU surfaces at 4K. Buffering raw `VideoFrame` objects across a 60–120 frame GOP stalls the decoder (~7 FPS or deadlock). Fix: initiate `frame.copyTo()` into pooled NV12/I420 buffers immediately in `VideoDecoder.output`, bound concurrent in-flight outputs via backpressure (`<= 4`), and call `frame.close()` synchronously in `.finally()`.
2. **4K30 memory footprint vs. locked 30 FPS:** A 2-second 4K30 GOP is ~1,991 MB in RGBA, ~746 MB in NV12, and ~1,492 MB double-buffered. Fix: store NV12/I420 only (1.5 B/px), enforce configurable soft/hard ceilings (default 512 MB soft / 900 MB hard), allow full native 1080p60 when `2 * gopBytes <= 900 MB` on 8 GB+ hosts, and automatically downscale >1080p streams (4K -> 1440p/1080p or viewport height * DPR) via a single reused 4K scratch buffer and CPU planar downsample before storing into the pool.
3. **YouTube CSP / Trusted Types vs. off-thread Worker & AudioWorklet:** Page-world scripts on YouTube cannot read `chrome.runtime.getURL`, cannot construct cross-origin Workers, and hit Trusted Types on `blob:` URLs. Fix: launch `gop-worker.js` and `reverse-audio-worklet.js` from the `ISOLATED` content bridge (backed by `web_accessible_resources` in `manifest.json`) using extension-origin URLs / `Blob` fallback and transferring a `MessageChannel` port plus `OffscreenCanvas` to the Worker. If Worker launch is blocked by CSP, fall back directly to Tier 2.
4. **Upstream VSC single-write & speed-arbitration invariants vs. negative speeds:** Upstream VSC enforces single-write discipline via ESLint (`no-restricted-syntax` on `playbackRate`/`lastSpeed`), keeps `SPEED_LIMITS.MIN = 0.07` for Chromium's hardware register, and maintains a TLA+-verified `SpeedArbitration` echo filter. Fix: keep `SPEED_LIMITS` strictly positive for native `video.playbackRate` and `chrome.storage` persistence; store negative speed in logical controller state (`logicalSpeed`) and guard `SpeedArbitration` / `VideoController.applyLifecycleSpeed` while `reverseActive` is true so negative values are never written to `video.playbackRate`.
5. **YouTube rolling SourceBuffer eviction vs. reverse history:** YouTube calls `SourceBuffer.remove()` to drop segments behind the playhead. Mirroring `remove()` would destroy reverse history. Fix: ignore `SourceBuffer.remove()` in the rolling 150 MB ring buffer (evicting only by our byte cap or source/SPA teardown), and when reverse playback approaches the earliest cached timestamp, nudge the muted/paused native `<video>.currentTime` backward 6–10 seconds to trigger YouTube's DASH fetcher to append earlier segments.
6. **AudioDecoder forward-timestamp drift in reverse:** Per `baby-video` findings, `AudioDecoder` ignores backward `EncodedAudioChunk.timestamp` values and sums durations instead. Fix: decode small batches (16 chunks) forward with preroll using monotonically increasing synthetic timestamps, remap decoded `AudioData` back to original timestamps, reverse planar `Float32Array` channels, and push batches backward to `AudioWorklet`.

## Goals vs. Non-Goals

- **In-Scope Goals:**
  - Negative logical speeds from `-16.0x` to `-0.07x` (symmetric crossing at zero, optional zero-stop).
  - Tier 1 MSE hook + rolling 150 MB ring buffer + `mediabunny` fMP4/WebM demux + Ping-Pong GOP `VideoDecoder` + WebGL2 NV12/I420 `OffscreenCanvas` overlay.
  - Target throughput: `>= 55 FPS` at 1080p60 and `>= 28 FPS` at 4K30 (with auto-scaling under memory caps), zero leaked `VideoFrame` instances.
  - Optional reversed audio (`-0.25x` to `-2.0x`) via `AudioWorklet`.
  - Tier 2 `seeked`-gated universal fallback (`fastSeek()` at `<= -4x`) for DRM, non-MSE, missing init segments, unsupported codecs, and blocked Workers.
  - Clean YouTube integration (`Space`/`K`, `R`, `Z`/`X`, `00:00` stop, `visibilitychange`, `yt-navigate-finish` / Shorts teardown, fullscreen/theater/miniplayer canvas tracking).
- **Out-of-Scope Non-Goals:**
  - Decrypting or bypassing Widevine/EME DRM streams.
  - Persisting negative playback speeds across browser tab reloads (`lastSpeed` in `chrome.storage` stays strictly positive).
  - Reversed audio outside `[-2.0x, -0.25x]` or in Tier 2 fallback mode.
  - Modifying upstream `specs/SpeedArbiter.tla` state transitions (reverse ownership bypasses native writes cleanly at the adapter layer).
  - Porting C code from `mpv`.

## Alternatives Weighed

- **Native `video.playbackRate < 0`:** Rejected — unsupported in Chromium; throws `NotSupportedError` or clamps.
- **Naive `currentTime` stepping only:** Rejected as primary engine — forces per-frame keyframe re-decode (~4–20 FPS). Retained only as Tier 2 universal fallback.
- **Caching raw `VideoFrame` objects across a GOP:** Rejected — exhausts Chromium's ~10-surface hardware decoder pool at 4K, causing stalls or deadlock.
- **RGBA frame pool (4 B/px):** Rejected — 1080p60 double-buffered needs ~1,990 MB and 4K30 needs ~3,982 MB; NV12/I420 uses 1.5 B/px (2.67x smaller).
- **Writing a custom fMP4 + WebM demuxer from scratch:** Rejected — `mediabunny` (MPL-2.0, zero-dep TS) supports both ISOBMFF and Matroska/WebM with built-in `InputOptions.initInput` for fragmented MSE segments.
- **Porting `mpv` C reversal code to WASM:** Rejected — GPLv2+/LGPL licensing incompatibility and unnecessary WASM binary bloat compared to hardware WebCodecs.
- **Always running `AudioContext` + `AudioWorklet` in `MAIN` world:** Rejected — fails under YouTube's Trusted Types / strict CSP policies; hosted via `ISOLATED` world / extension-origin resources instead.

## Key Decisions & Staging for Next Steps

- Milestone 1 ships negative-speed VSC integration, settings boundary additions, badge styling, arbitration guards, YouTube/SPA sync, and Tier 2 `seeked`-gated fallback with unit tests green.
- Milestone 2A adds `mse-tap-main.js`, `segment-store.js`, `demuxer.js` (`mediabunny`), and the reverse-fetch `<video>` nudge bridge.
- Milestone 2B adds `nv12-pool.js`, `yuv-renderer.js`, `gop-worker.js`, `reverse-audio-worklet.js`, `worker-host.js`, `reverse-controller.js`, real Chrome benchmarks (1080p60 & 4K30), leak verification, and EGM drift report.
