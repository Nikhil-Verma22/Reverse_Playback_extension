# Stage 6 Comprehension Review Report

Reviewer: `egm-comprehension` (fresh Goldfish context, document-only)  
Target: `docs/designs/negative-playback.md` (v1)  
Findings: 7 Blockers, 11 Majors, 4 Nits.

## Key Discrepancies & v2 Resolutions

1. **Conflicting handshake names & missing protocol schemas** -> Unified to `vsc-reverse-request-session` / `vsc-reverse-session-ready` / `vsc-reverse-disable` with full Protocol & Interface Contracts table.
2. **Lazy vs eager 32 MiB / 150 MiB lifecycle contradiction** -> Explicitly lazy Worker start (32 MiB pre-handshake cap + `need-earlier-history` nudges for earlier history; zero idle-tab Worker RAM).
3. **Single scratch buffer race across 4 concurrent `copyTo()` calls** -> Serialized downscale `copyTo()` (concurrency 1) while allowing `decodeQueueSize <= 8` so DPB never deadlocks.
4. **Inverted `SegmentStore` eviction order & missing timestamp extraction/pinning** -> Fixed order: evict furthest ahead (`startSec > activeTimeSec`, descending) first, then oldest behind (`startSec` ascending), respecting explicit `pinSegments`/`unpinSegments` and `initId` ref-counts. `startSec`/`endSec` populated via `setSegmentRange()` after demux.
5. **Contradictory WebM Cluster splitting** -> Aligned with `mediabunny@1.66.8`: MP4 uses `initInput`, WebM streams `[initBytes, clusterBytes]` via zero-copy `CustomSource`.
6. **Negative `resetSpeed` memory vs storage persistence** -> Clarified `video.vsc.speedBeforeReset` is strictly in-memory per controller; `chrome.storage` `lastSpeed` remains strictly positive.
7. **Reversed audio preroll, priming, `f32-planar`, and clock anchor rules** -> Explicitly discards 2 preroll outputs by synthetic timestamp, mandates `{ format: 'f32-planar' }`, defines `headMediaTime` in microseconds, defines clock-anchor hysteresis (`!starved && effectiveRate !== 0 && nowMs - lastAnchorAt < 250`).
8. **Binary `MiB` units, `-0` normalization, badge selector alignment, `computeLogicalTargetSpeed` pseudocode, `audio` element exclusion, and `ffmpeg` fixture docs** -> All standardized and resolved in v2.
