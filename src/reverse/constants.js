/**
 * Shared constants, message identifiers, and logical speed math for negative
 * (reverse) playback. Pure ES module with zero DOM/chrome.* dependencies so it
 * is shared safely across MAIN world, ISOLATED bridge, Workers, and Vitest.
 */

export const LOGICAL_SPEED_LIMITS = Object.freeze({
  MIN: -16,
  MAX: 16,
  MIN_MAG: 0.07, // Matches Chromium native video positive floor
});

export const REVERSE_DEFAULTS = Object.freeze({
  compressedBudgetBytes: 150 * 1024 * 1024, // 150 MiB shared ring buffer (video + audio)
  compressedBudgetBytes1080p: 48 * 1024 * 1024, // 48 MiB adaptive budget for <=1080p
  compressedBudgetBytes4K: 160 * 1024 * 1024, // 160 MiB adaptive budget for >1080p / 4K
  preHandshakeBytes: 48 * 1024 * 1024, // 48 MiB pre-session MSE tap buffer (scales up to 160 MiB for 4K)
  preHandshakeBytes4K: 160 * 1024 * 1024,
  preHandshakeInitBytes: 8 * 1024 * 1024, // 8 MiB cap on retained init segments pre-handshake
  softMemoryMB: 768, // Default NV12 soft budget (MiB) — keeps 1080p & 2K native
  hardMemoryCapMB: 1536, // Absolute NV12 ceiling (MiB) — allows 4K30 native on 8-16 GB machines
  minMemoryMB: 128,
  maxMemoryMB: 1536,
  audioMinSpeed: -2.0,
  audioMaxSpeed: -0.25,
  audioWatchdogMinQueuedSec: 0.15,
  audioWatchdogStallMs: 300,
  prefetchLeadSec: 6.0,
  prefetchLead4KSec: 8.0,
  nudgeStepSec: 8.0,
  nudgeCooldownMs: 2500,
  nudgeTimeoutMs: 12000,
  maxNoProgressNudges: 3,
  qualitySwitchResumeTimeoutMs: 4000,
  forwardRecoveryTimeoutMs: 1200,
  uiSyncIntervalMs: 125,
  audioBlockAheadSec: 1.2,
  seekWatchdogMs: 2000,
  fastSeekThreshold: -4.0,
  maxDecodeQueueSize: 8,
  hiddenDecoderCloseMs: 5000,
  reverseAudioBatchFrames: 16,
  audioBatchFramesOpus: 48,
  audioBatchFramesAac: 32,
  audioPrerollFrames: 2,
  audioPrerollFramesOpus: 10,
  audioPrerollFramesAac: 3,
  audioFadeSamplesMs: 3,
  audioAnchorIntervalFrames: 2048,
  audioClockStaleMs: 250,
  iframeReadyTimeoutMs: 1500,
  webglRestoreTimeoutMs: 1000,
  maxSourceUrlMappings: 16,
  maxDetachedSources: 4,
  maxPendingTrackBytes: 16 * 1024 * 1024,
  entryWatchdogMs: 2500,
  seekStateWatchdogMs: 3000,
  qualitySwitchWatchdogMs: 5000,
  bufferingKickMs: 1500,
  playingStallMs: 2500,
  watchdogIntervalMs: 1000,
  heartbeatIntervalMs: 2000,
  heartbeatTimeoutMs: 3000,
  maxWorkerRespawns: 3,
  audioSilenceAnomalyMs: 250,
  fsmHistoryLimit: 100,
});

export const REVERSE_FSM_STATES = Object.freeze({
  IDLE_FORWARD: 'IDLE_FORWARD',
  ENTERING: 'ENTERING',
  PLAYING: 'PLAYING',
  PAUSED: 'PAUSED',
  SEEKING: 'SEEKING',
  BUFFERING: 'BUFFERING',
  QUALITY_SWITCHING: 'QUALITY_SWITCHING',
  TIER2_PLAYING: 'TIER2_PLAYING',
  TIER2_PAUSED: 'TIER2_PAUSED',
  RECOVERING: 'RECOVERING',
});

export const FSM_ALLOWED_TRANSITIONS = Object.freeze({
  IDLE_FORWARD: Object.freeze([
    'IDLE_FORWARD',
    'ENTERING',
    'PAUSED',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
  ]),
  ENTERING: Object.freeze([
    'IDLE_FORWARD',
    'PLAYING',
    'PAUSED',
    'SEEKING',
    'BUFFERING',
    'QUALITY_SWITCHING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'RECOVERING',
  ]),
  PLAYING: Object.freeze([
    'IDLE_FORWARD',
    'PLAYING',
    'PAUSED',
    'SEEKING',
    'BUFFERING',
    'QUALITY_SWITCHING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'RECOVERING',
  ]),
  PAUSED: Object.freeze([
    'IDLE_FORWARD',
    'ENTERING',
    'PLAYING',
    'PAUSED',
    'SEEKING',
    'QUALITY_SWITCHING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'RECOVERING',
  ]),
  SEEKING: Object.freeze([
    'IDLE_FORWARD',
    'PLAYING',
    'PAUSED',
    'SEEKING',
    'BUFFERING',
    'QUALITY_SWITCHING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'RECOVERING',
  ]),
  BUFFERING: Object.freeze([
    'IDLE_FORWARD',
    'PLAYING',
    'PAUSED',
    'SEEKING',
    'BUFFERING',
    'QUALITY_SWITCHING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'RECOVERING',
  ]),
  QUALITY_SWITCHING: Object.freeze([
    'IDLE_FORWARD',
    'ENTERING',
    'PLAYING',
    'PAUSED',
    'SEEKING',
    'BUFFERING',
    'QUALITY_SWITCHING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'RECOVERING',
  ]),
  TIER2_PLAYING: Object.freeze([
    'IDLE_FORWARD',
    'ENTERING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'SEEKING',
    'BUFFERING',
    'PAUSED',
    'RECOVERING',
  ]),
  TIER2_PAUSED: Object.freeze([
    'IDLE_FORWARD',
    'ENTERING',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'SEEKING',
    'PAUSED',
    'RECOVERING',
  ]),
  RECOVERING: Object.freeze([
    'IDLE_FORWARD',
    'ENTERING',
    'PLAYING',
    'PAUSED',
    'TIER2_PLAYING',
    'TIER2_PAUSED',
    'RECOVERING',
  ]),
});

export const REVERSE_MODES = Object.freeze({
  INACTIVE: 'inactive',
  ZERO_STOP: 'zero-stop',
  TIER1_STARTING: 'tier1-starting',
  TIER1_PLAYING: 'tier1-playing',
  TIER1_PAUSED: 'tier1-paused',
  TIER2_PLAYING: 'tier2-playing',
  TIER2_PAUSED: 'tier2-paused',
  AT_START: 'at-start',
});

export const FALLBACK_REASONS = Object.freeze({
  DRM: 'drm',
  NON_MSE: 'non-mse',
  NO_INIT_SEGMENT: 'no-init-segment',
  NO_PARSEABLE_SEGMENT: 'no-parseable-segment',
  UNSUPPORTED_CODEC: 'unsupported-codec',
  UNSUPPORTED_PIXEL_FORMAT: 'unsupported-pixel-format',
  DECODER_ERROR: 'decoder-error',
  WORKER_UNAVAILABLE: 'worker-unavailable',
  IFRAME_BLOCKED: 'iframe-blocked',
  WEBGL_UNAVAILABLE: 'webgl-unavailable',
  WEBGL_CONTEXT_LOST: 'webgl-context-lost',
  MEMORY_BUDGET_EXCEEDED: 'memory-budget-exceeded',
  AUDIO_ELEMENT: 'audio-element',
  HISTORY_EXHAUSTED: 'history-exhausted',
});

export const MESSAGE_CHANNELS = Object.freeze({
  MAIN_BRIDGE: 'vsc-reverse',
  HOST_IFRAME: 'vsc-reverse-host',
});

export const BRIDGE_MESSAGE_TYPES = Object.freeze({
  DISABLE: 'vsc-reverse-disable',
  ENABLE: 'vsc-reverse-enable',
  REQUEST_SESSION: 'vsc-reverse-request-session',
  SESSION_READY: 'vsc-reverse-session-ready',
  SESSION_UNAVAILABLE: 'vsc-reverse-session-unavailable',
  AUDIO_VOLUME: 'vsc-reverse-audio-volume',
  RESUME_AUDIO: 'vsc-reverse-resume-audio',
  DESTROY_SESSION: 'vsc-reverse-destroy-session',
  WORKER_ERROR: 'vsc-reverse-worker-error',
});

function round2(n) {
  const r = Number(n.toFixed(2));
  return Object.is(r, -0) || Math.abs(r) < 0.005 ? 0 : r;
}

/**
 * Compute the next logical playback speed supporting negative speeds,
 * symmetric +/-1.0 snapping, and zero crossing (skip or zero-stop).
 *
 * When `reverseEnabled` is false, matches upstream VSC [0.07, 16] behavior.
 *
 * @param {number} current - Current logical speed (or native playbackRate)
 * @param {number} value - Target speed (absolute) or delta (relative)
 * @param {Object} [options]
 * @param {boolean} [options.relative=false]
 * @param {boolean} [options.reverseEnabled=true]
 * @param {boolean} [options.reverseZeroStop=false]
 * @returns {number}
 */
export function computeLogicalTargetSpeed(
  current,
  value,
  { relative = false, reverseEnabled = true, reverseZeroStop = false } = {}
) {
  const { MIN: minLogical, MAX: maxLogical, MIN_MAG: minMag } = LOGICAL_SPEED_LIMITS;

  if (!reverseEnabled) {
    let base = current;
    if (relative && base < 0.1) {
      base = 0.0;
    }
    let target = relative ? base + value : value;
    if (relative && ((base > 1.0 && target < 1.0) || (base < 1.0 && target > 1.0))) {
      target = 1.0;
    }
    return round2(Math.min(maxLogical, Math.max(minMag, target)));
  }

  if (!relative) {
    if (Math.abs(value) < 0.005) {
      return reverseZeroStop ? 0 : minMag;
    }
    if (value > 0) {
      return round2(Math.min(maxLogical, Math.max(minMag, value)));
    }
    return round2(Math.max(minLogical, Math.min(-minMag, value)));
  }

  // Preserve upstream relative upward base behavior for very low positive rates
  const base = current >= 0 && current < 0.1 && value > 0 ? 0.0 : current;
  let target = base + value;

  // Symmetric +/-1.0 snap when crossing +/-1.0 without crossing 0 simultaneously
  if (base > 1.0 && target < 1.0 && target > 0) {
    target = 1.0;
  } else if (base < 1.0 && base > 0 && target > 1.0) {
    target = 1.0;
  } else if (base < -1.0 && target > -1.0 && target < 0) {
    target = -1.0;
  } else if (base > -1.0 && base < 0 && target < -1.0) {
    target = -1.0;
  }

  if (base > 0 && target < minMag) {
    if (reverseZeroStop) {
      return 0;
    }
    if (Math.abs(target) < 0.005) {
      return round2(Math.max(minLogical, -Math.max(minMag, Math.abs(value))));
    }
    return round2(Math.max(minLogical, target <= -minMag ? target : -minMag));
  }

  if (base < 0 && target > -minMag) {
    if (reverseZeroStop) {
      return 0;
    }
    if (Math.abs(target) < 0.005) {
      return round2(Math.min(maxLogical, Math.max(minMag, Math.abs(value))));
    }
    return round2(Math.min(maxLogical, target >= minMag ? target : minMag));
  }

  if (base === 0) {
    if (value === 0) {
      return 0;
    }
    const mag = Math.min(maxLogical, Math.max(minMag, Math.abs(value)));
    return round2(value > 0 ? mag : -mag);
  }

  return round2(Math.min(maxLogical, Math.max(minLogical, target)));
}

/**
 * Format media seconds matching YouTube's timestamp convention (`M:SS` or `H:MM:SS`).
 * @param {number} seconds
 * @returns {string}
 */
export function formatMediaTime(seconds) {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const ss = String(secs).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${ss}`;
  }
  return `${mins}:${ss}`;
}

if (typeof window !== 'undefined') {
  window.VSC = window.VSC || {};
  window.VSC.ReverseConstants = {
    LOGICAL_SPEED_LIMITS,
    REVERSE_DEFAULTS,
    REVERSE_MODES,
    FALLBACK_REASONS,
    MESSAGE_CHANNELS,
    BRIDGE_MESSAGE_TYPES,
    computeLogicalTargetSpeed,
    formatMediaTime,
  };
}
