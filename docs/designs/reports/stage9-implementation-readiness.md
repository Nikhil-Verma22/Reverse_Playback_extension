# Stage 9 Implementation Readiness Report (Round 1)

Reviewer: `egm-implementation-readiness` (fresh Goldfish context)  
Target: `docs/designs/negative-playback.md` (v1)  
Verdict: **FAIL** — 7 Blockers, 9 Majors, 3 Nits.

## Key Discrepancies & v2 Resolutions

- **B1 (`mediabunny` WebM `initInput`)**: MP4 uses `initInput`; WebM uses `[initBytes, clusterBytes]` `CustomSource` + `input.dispose()`.
- **B2 (Stale `logicalSpeed` cache)**: `currentSpeed = video.vsc.reverseActive ? video.vsc.logicalSpeed : video.playbackRate`; preserves `< 0.1 -> 0.0` upward step rule.
- **B3 (Missing files)**: Added `tests/helpers/module-loader.js`, `tests/unit/content/content-bridge.test.js`, `tests/unit/core/settings-runtime.test.js`, `tests/e2e/settings-boundary.e2e.js`, `docs/settings-trust-boundary.md`, `src/ui/popup/popup.{js,css}`, `eslint.config.js`, and exact `action-handler.test.js` lines (`124-126`, `811-812`). Mock `video.vsc` compatibility guarded.
- **B4 (`eslint.config.js`)**: Verified `globals.audioworklet` does NOT exist in `globals@17.15.0` (explicit readonly list used) and `globals.worker` DOES exist.
- **B5 (Duplicate `Space`/`KeyK`)**: Single interception inside `EventManager.handleKeydown` `else` branch.
- **B6 (Missing contracts)**: Added full `Protocol & Interface Contracts` section in v2.
- **B7 (Method shapes)**: `deactivateReverse` returns `{ resumePos, wasPlaying }`; `toggleUserMute()`; lightweight `0.00` zero-stop; explicit `handleNavigation()`.
- **M1-M9 & N1-N3**: Exact `computeLogicalTargetSpeed` and `readMemoryBudgetMB` pseudocode, `bridgeActive` gating + direct `TEARDOWN`, `ArrayBufferView` slicing, `setMark`/`jumpToMark`, mandatory `syncReverseMode`, `options.js` IDs/validation, `mediabunny@1.66.8` pinned, `480p` floor + Tier 2 fallback, incremental 4-phase milestones, `reverse-benchmark.js` launched WITHOUT `--disable-gpu`, badge CSS alignment.
