# Stage 7 Hostile Design Critic Report

Reviewer: `egm-design` (fresh Goldfish context)  
Target: `docs/designs/negative-playback.md` (v1)  
Findings: 5 Blockers, 5 Majors, 7 Nits.

## Key Discrepancies & v2 Resolutions

1. **No `blob:` Worker or cross-origin `AudioWorklet.addModule()` in `ISOLATED` world** -> Both `gop-worker.js` and `AudioContext`+`AudioWorklet` run same-origin inside `reverse-host.html` (`1x1px`, `opacity: 0.001`), with 1500 ms `frame-src` block fallback to Tier 2 and `MAIN`-world `rAF` tick forwarding.
2. **Scratch buffer race, invalid `copyTo({ format })` YUV conversion, `visibleRect`/`PlaneLayout`, 10-bit/BT.2020, DPB deadlock, late `generation` frames** -> Serialized downscale, no `opts.format` on native YUV reads, even-aligned `visibleRect`, `PlaneLayout` stride packing, 10-bit bit-shift down to 8-bit, BT.2020-ncl shader branch, `try/finally` close on sync throws, `generation` counter, `decodeQueueSize <= 8`.
3. **Eviction thrash, missing `pin`/`unpin`, `.subarray()` leak, `revokeObjectURL` deletion** -> Fixed ahead-first eviction, explicit ref-counting, mandatory `.slice()`, retained `revoked: true` entries.
4. **WebM bare Clusters, mid-box splits, `elst`/negative PTS, `duration === null`, `Input.dispose()`, `srcObject`, `encrypted`/CENC** -> Per-`trackId` byte reassembly, WebM `[init, cluster]` stream, `Input.dispose()`, `srcObject` setter wrap, `encrypted` + `encv`/`enca` -> Tier 2.
5. **Disabled-site capture, `bridgeActive`, `use_dynamic_url`, trusted-world preferences** -> `vsc-reverse-disable` kill-switch, `bridgeActive && reverseEnabled` gating, `use_dynamic_url: true`, budget/audio flags injected solely from `ISOLATED` world, dedicated `## Risks & Mitigations` section.
6. **`KeyM` is `mark` (not `muted`), `event.repeat`, `<button>` focus, `<audio>` exclusion, `GainNode` volume sync, `controls` bar note, hardware decoder session release on hidden tab** -> All incorporated in v2.
