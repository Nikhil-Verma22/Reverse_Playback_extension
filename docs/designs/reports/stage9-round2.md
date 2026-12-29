# Stage 9 Implementation Readiness Report (Round 2)

Reviewer: `egm-implementation-readiness` (fresh Goldfish context)  
Target: `docs/designs/negative-playback.md` (v2)  
Verdict: **FAIL** -> **1 Blocker, 7 Majors, 3 Nits — all resolved directly in v3 below.**

## Resolutions Applied in v3

1. **Bootstrap & control-port contracts**: Separated `controlPort` (`reverse-host.js <-> gop-worker.js`) from `mainPort` (`MAIN <-> gop-worker.js`), added `vsc-reverse-resume-audio`, declared `ReverseController` the sole `mainPort.onmessage` owner (`mse-tap-main.js` send-only), dropped unused `videoSrc`, specified exact `audioPort` schemas (`connect`, `push`, `flush`, `rate`, `close`, `status`) and `hasVideoInit: false` fallback to Tier 2.
2. **Tier 1 edge-of-history**: Deterministic handoff to Tier 2 (`reason: 'history-exhausted'`) after 2 no-progress nudges or 3000 ms timeout.
3. **Live `reverseEnabled === false` exit semantics**: Exits active reverse cleanly restoring `muted`, seeking to `resumePos`, setting `video.playbackRate = 1.0` via `writeRate` (or leaving paused at native rate if user-paused) WITHOUT calling `persistAuthority` or modifying `speedBeforeReset`. `vsc-reverse-disable` pauses cloning and drops pre-handshake bytes; `vsc-reverse-enable` allows live re-enable without reload.
4. **`ReverseController.isPaused()` / `getMode()` & lightweight `zero-stop`**: Explicitly specified (`zero-stop` pauses native `<video>`, keeps `muted` unchanged until negative speed or preserves `savedMuted`, spawns no Worker/canvas).
5. **`manifest.json` required MV3 fields**: Explicitly lists `matches`, `all_frames: true`, `match_about_blank: true`, and `exclude_matches` for both `mse-tap-main.js` and `web_accessible_resources`.
6. **10-bit shift distinction**: `I420P10` (`0..1023`, LSB-aligned) uses `>> 2`; `P010` (bits `6..15`, MSB-aligned) uses `>> 8`.
7. **`Demuxer` / `EncodedChunkRecord` & `SegmentStore` signatures**: Defined exact fields and shared 150 MiB cap across video + audio.
8. **Exact fixture filenames & `reverse-host.html` mount/origin**: `tests/fixtures/reverse/sample-h264.mp4` + `sample-webm-vp9.webm` (generated once via `ffmpeg`), mounted under `document.body ?? document.documentElement`, `allow="autoplay"`, `event.source === window.parent && nonce` validation (handles `file:///` `origin: 'null'`).
9. **Nits**: `RUNTIME_KEYS` in `settings-runtime.test.js`, `this.rate` (not `this.playbackRate`) in `reverse-audio-worklet.js`/`gop-worker.js` for ESLint, skip `observeUnhandledKey` + modifier/keyOrigin guards in `EventManager`, `reverseEnabled: video.tagName === 'VIDEO' && ...`, `#panel-settings` section, `#reverse-presets` wrapper in popup, exact drift report path `docs/designs/2026-12-29_DRIFT_REPORT.md`.
