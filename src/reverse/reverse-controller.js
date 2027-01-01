/**
 * ReverseController — per-video coordinator for negative playback speeds.
 *
 * Milestone 1 implements the full state machine, zero-stop mode, mute/play/seek
 * coordination, visibilitychange handling, SPA navigation teardown, and Tier 2
 * SeekFallback integration. Milestone 2B adds Tier 1 WebCodecs/OffscreenCanvas
 * session coordination via window.__vscMseTap and worker-host.js without
 * changing this public contract.
 */

import {
  BRIDGE_MESSAGE_TYPES,
  FALLBACK_REASONS,
  FSM_ALLOWED_TRANSITIONS,
  MESSAGE_CHANNELS,
  REVERSE_DEFAULTS,
  REVERSE_FSM_STATES,
  REVERSE_MODES,
} from './constants.js';
import { FlightRecorder } from './flight-recorder.js';
import { SeekFallback } from './seek-fallback.js';
import { YouTubeUiSync } from './youtube-ui-sync.js';

const NATIVE_VIDEO_EVENTS = Object.freeze([
  'play',
  'pause',
  'playing',
  'waiting',
  'stalled',
  'seeking',
  'seeked',
  'ratechange',
  'volumechange',
  'emptied',
  'loadstart',
  'loadedmetadata',
  'canplay',
  'resize',
  'error',
]);

export class ReverseController {
  /**
   * @param {HTMLVideoElement} video
   * @param {Object} videoController - Owning VSC VideoController
   * @param {Object} config - VideoSpeedConfig
   */
  constructor(video, videoController, config) {
    this.video = video;
    this.videoController = videoController;
    this.config = config;

    // Single-source-of-truth Finite State Machine (FSM)
    this.fsmState = REVERSE_FSM_STATES.IDLE_FORWARD;
    this.epoch = 0;
    this.stateEnteredAt = performance.now();
    this._fsmHistory = [];
    this._isZeroStop = false;
    this._isAtStart = false;
    this.desiredPlaying = false;

    this.mode = REVERSE_MODES.INACTIVE;
    this.speed = 1.0;
    this.playheadSec = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    this.savedMuted = Boolean(video.muted);
    this.userVolume = Number.isFinite(video.volume) ? Math.max(0, Math.min(1, video.volume)) : 1;
    this.engineMutedNative = false;
    this.wasPlayingBeforeReverse = false;
    this.userPaused = false;
    this.enginePausedNative = false;
    this.engineActionDepth = 0;
    this._lastEngineActionAt = -Infinity;
    this.buffering = false;
    this.qualitySwitching = false;
    this.fallbackReason = null;
    this.pendingNudge = false;

    // Seek & recovery coordination
    this._seekEpoch = 0;
    this._seekCoalesceTimer = null;
    this._workerRespawns = 0;
    this._lastFramePresentedAt = 0;
    this._lastHeartbeatSentAt = 0;
    this._lastHeartbeatAckAt = 0;
    this._pingSeq = 0;
    this._watchdogTimer = null;
    this._audioSilenceSinceMs = 0;
    this._pendingAudioBlock = null;
    this._hudTickTimer = null;
    this._videoEventHandler = null;
    this._invariantPlayHandler = null;

    // Flight-Recorder JSONL diagnostic logger (decoupled from Worker/WebGL)
    this.recorder = new FlightRecorder({
      getSnapshot: () => this._buildRecorderSnapshot(),
      onChange: () => this._refreshDebugHudButtons(),
    });
    if (typeof window !== 'undefined') {
      window.__vscReverseRecorder = {
        start: (meta) => this.recorder.start(meta),
        stop: (opts) => this.recorder.stop(opts),
        mark: (note) => this.recorder.mark(note),
        exportJsonl: () => this.recorder.exportJsonl(),
        getStats: () => this.recorder.getStats(),
        isRecording: () => this.recorder.isRecording(),
        log: (cat, ev, data, epoch, state) => this.recorder.log(cat, ev, data, epoch, state),
      };
    }

    // Tier 2 fallback engine
    this.seekFallback = new SeekFallback(video, {
      onTimeUpdate: (t) => {
        this.playheadSec = t;
        this._lastFramePresentedAt = performance.now();
        this.uiSync?.sync(t, !this.userPaused && !this.buffering);
      },
      onReachStart: () => {
        this.playheadSec = 0;
        this._isAtStart = true;
        this.userPaused = true;
        this.desiredPlaying = false;
        this.buffering = false;
        this.transition(REVERSE_FSM_STATES.TIER2_PAUSED, 'tier2_reach_start');
        this.uiSync?.sync(0, false, true);
        this._syncBadge();
        this._updateDiag();
      },
      onBufferingChange: (isBuf) => {
        this.buffering = Boolean(isBuf);
        this._syncBadge();
        this._updateDiag();
      },
    });

    // YouTube player UI sync (timestamp, scrubber, play/pause button, pause overlay)
    this.uiSync = new YouTubeUiSync(video, {
      onTogglePause: () => this.togglePause(),
      onSeek: (targetSec) => this.seekTo(targetSec),
    });

    // Singleton top-level AudioContext state (never churned across enter/exit!)
    this._audioCtx = null;
    this._gainNode = null;
    this._audioEpoch = 0;
    this._audioSources = new Set();
    this._audioSchedule = [];
    this._awaitingAudioFlush = false;
    this._fadeNextAudioBlock = true;
    this._lastAudioAnchorSentAt = 0;
    this._writingMuted = false;
    this._nextAudioPlayTime = 0;
    this.audioTrackCaptured = false;
    this.audioCodec = null;
    this.audioError = null;
    this.decodedAudioBlocks = 0;
    this.playedAudioBlocks = 0;

    // Tier 1 state
    this.sessionRequestId = null;
    this._sessionReadyTimer = null;
    this.sourceId = null;
    this.mainPort = null;
    this.overlayCanvas = null;
    this._bitmapCtx = null;
    this.resizeObserver = null;
    this.rafId = null;
    this.lastNudgeAt = -Infinity;
    this.noProgressNudges = 0;
    this.lastEarliestBufferedSec = Infinity;
    this.nudgeTimeoutTimer = null;
    this._nudgeSeekHandler = null;
    this._switchResumeTimer = null;
    this._switchCanPlayHandler = null;
    this._sourceSwapRetryTimer = null;
    this._sourceSwapCanPlayHandler = null;
    this._savedQualitySwitch = null;
    this.activeVideoKey = null;
    this.tier1Ready = false;
    this.tier1Stats = null;
    this._windowMessageHandler = null;
    this._volumeChangeHandler = null;
    this._fullscreenHandler = null;
    this._resizeHandler = null;
    this._visibilityAttached = false;
    this._visibilityHandler = () => this._onVisibilityChange();
    this.sourceWidth = 0;
    this.sourceHeight = 0;
    this.decodedWidth = 0;
    this.decodedHeight = 0;
    this.colorMatrix = null;
    this.decodePath = null;

    this._destroyed = false;
    this._attachVideoTelemetryListeners();
    this._updateDebugHud(this.getTelemetry());
  }

  /**
   * Single FSM transition entrypoint. Validates edges, updates derived `mode`,
   * bumps monotonic `epoch`, records transition history, and logs to recorder.
   * @param {string} nextState
   * @param {string} reason
   * @param {Object} [meta]
   * @returns {boolean}
   */
  transition(nextState, reason = '', meta = {}) {
    const prev = this.fsmState;
    const allowed = FSM_ALLOWED_TRANSITIONS[prev];
    if (allowed && !allowed.includes(nextState)) {
      this.recorder?.log('anomaly', 'fsm_illegal_transition', {
        from: prev,
        to: nextState,
        reason,
      });
    }

    // Exit invariants when leaving active PLAYING or IDLE_FORWARD
    if (prev === REVERSE_FSM_STATES.PLAYING && nextState !== REVERSE_FSM_STATES.PLAYING) {
      if (nextState !== REVERSE_FSM_STATES.SEEKING) {
        this._audioSilenceSinceMs = 0;
      }
      if (
        nextState === REVERSE_FSM_STATES.PAUSED ||
        nextState === REVERSE_FSM_STATES.IDLE_FORWARD ||
        nextState === REVERSE_FSM_STATES.QUALITY_SWITCHING
      ) {
        this._flushTopLevelAudio();
      }
    }

    this.fsmState = nextState;
    this.epoch += 1;
    this.stateEnteredAt = performance.now();
    this.mode = this._deriveLegacyMode(nextState);

    if (nextState === REVERSE_FSM_STATES.IDLE_FORWARD) {
      this._stopWatchdog();
      this._isZeroStop = false;
      this._isAtStart = false;
    } else if (
      nextState !== REVERSE_FSM_STATES.PAUSED &&
      nextState !== REVERSE_FSM_STATES.TIER2_PAUSED
    ) {
      this._startWatchdog();
    }

    const entry = {
      from: prev,
      to: nextState,
      reason,
      epoch: this.epoch,
      tMs: Number(this.stateEnteredAt.toFixed(1)),
      logicalSpeed: this.speed,
      ptsSec: Number((this.playheadSec || 0).toFixed(3)),
    };
    this._fsmHistory.push(entry);
    if (this._fsmHistory.length > REVERSE_DEFAULTS.fsmHistoryLimit) {
      this._fsmHistory.shift();
    }

    this.recorder?.log(
      'fsm_transition',
      reason || nextState,
      {
        from: prev,
        to: nextState,
        reason,
        logicalSpeed: this.speed,
        ptsSec: Number((this.playheadSec || 0).toFixed(3)),
        videoCurrentTime: Number((this.video?.currentTime ?? 0).toFixed(3)),
        videoPaused: Boolean(this.video?.paused),
        userPaused: this.userPaused,
        engineMutedNative: this.engineMutedNative,
        userMuted: this.savedMuted,
        userVolume: this.userVolume,
        ...meta,
      },
      this.epoch,
      nextState
    );

    return true;
  }

  _deriveLegacyMode(state) {
    if (this._isZeroStop && state === REVERSE_FSM_STATES.PAUSED) {
      return REVERSE_MODES.ZERO_STOP;
    }
    if (
      this._isAtStart &&
      (state === REVERSE_FSM_STATES.PAUSED || state === REVERSE_FSM_STATES.TIER2_PAUSED)
    ) {
      return REVERSE_MODES.AT_START;
    }
    switch (state) {
      case REVERSE_FSM_STATES.IDLE_FORWARD:
        return REVERSE_MODES.INACTIVE;
      case REVERSE_FSM_STATES.ENTERING:
      case REVERSE_FSM_STATES.RECOVERING:
        return REVERSE_MODES.TIER1_STARTING;
      case REVERSE_FSM_STATES.PLAYING:
      case REVERSE_FSM_STATES.SEEKING:
      case REVERSE_FSM_STATES.BUFFERING:
      case REVERSE_FSM_STATES.QUALITY_SWITCHING:
        return this.userPaused ? REVERSE_MODES.TIER1_PAUSED : REVERSE_MODES.TIER1_PLAYING;
      case REVERSE_FSM_STATES.PAUSED:
        return REVERSE_MODES.TIER1_PAUSED;
      case REVERSE_FSM_STATES.TIER2_PLAYING:
        return REVERSE_MODES.TIER2_PLAYING;
      case REVERSE_FSM_STATES.TIER2_PAUSED:
        return REVERSE_MODES.TIER2_PAUSED;
      default:
        return REVERSE_MODES.INACTIVE;
    }
  }

  _buildRecorderSnapshot() {
    const t = this.getTelemetry();
    const audioSec = this._getAudioQueuedSec();
    const v = this.video || {};
    return {
      extensionVersion: '0.12.0',
      epoch: this.epoch,
      state: this.fsmState,
      logicalSpeed: this.speed,
      ptsSec: this.playheadSec,
      userPaused: this.userPaused,
      engineMutedNative: this.engineMutedNative,
      userMuted: this.savedMuted,
      userVolume: this.userVolume,
      settings: {
        reverseEnabled: this.config?.settings?.reverseEnabled,
        reverseZeroStop: this.config?.settings?.reverseZeroStop,
        reverseAudioEnabled: this.config?.settings?.reverseAudioEnabled,
        reverseInvertSeekKeys: this.config?.settings?.reverseInvertSeekKeys,
        reverseQualityMode: this.config?.settings?.reverseQualityMode,
        reverseMemoryBudgetMB: this.config?.settings?.reverseMemoryBudgetMB,
        reverseDebugHud: this.config?.settings?.reverseDebugHud,
      },
      video: {
        src: v.currentSrc || v.src || null,
        duration: Number.isFinite(v.duration) ? v.duration : null,
        currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
        videoWidth: v.videoWidth || 0,
        videoHeight: v.videoHeight || 0,
        playbackRate: v.playbackRate ?? 1,
        paused: Boolean(v.paused),
        muted: Boolean(v.muted),
        volume: Number.isFinite(v.volume) ? v.volume : 1,
        readyState: v.readyState ?? 0,
        bufferedRanges: t.bufferedRange,
      },
      audio: {
        ctxState: this._audioCtx?.state || 'closed',
        gainValue: this._gainNode?.gain?.value ?? 0,
        queuedSec: audioSec,
        userMuted: this.savedMuted,
        userVolume: this.userVolume,
        engineMutedNative: this.engineMutedNative,
        avDriftMs: 0,
      },
      telemetry: t,
    };
  }

  _attachVideoTelemetryListeners() {
    if (!this.video?.addEventListener || this._videoEventHandler) {
      return;
    }
    this._videoEventHandler = (event) => {
      if (!this.recorder?.isRecording()) {
        return;
      }
      const causedByEngine =
        this.engineActionDepth > 0 ||
        this._writingMuted ||
        performance.now() - this._lastEngineActionAt < 50;
      const v = this.video;
      const bufferedRanges = [];
      try {
        const b = v.buffered;
        if (b?.length) {
          for (let i = 0; i < b.length; i++) {
            bufferedRanges.push([Number(b.start(i).toFixed(2)), Number(b.end(i).toFixed(2))]);
          }
        }
      } catch {
        // ignore
      }
      this.recorder.log('video_event', event.type, {
        causedByEngine,
        currentTime: Number((v.currentTime ?? 0).toFixed(3)),
        playbackRate: v.playbackRate ?? 1,
        paused: Boolean(v.paused),
        muted: Boolean(v.muted),
        volume: Number((v.volume ?? 1).toFixed(3)),
        readyState: v.readyState ?? 0,
        bufferedRanges,
      });
    };
    for (const ev of NATIVE_VIDEO_EVENTS) {
      this.video.addEventListener(ev, this._videoEventHandler, true);
    }

    // HARD INVARIANT GUARD: native <video> can NEVER play forward while logicalSpeed < 0!
    this._invariantPlayHandler = () => {
      if (
        this._destroyed ||
        this.engineActionDepth > 0 ||
        this.fsmState === REVERSE_FSM_STATES.IDLE_FORWARD ||
        this.speed >= 0
      ) {
        return;
      }
      this._pauseNativeVideo();
      this.recorder?.log('anomaly', 'invariant_violation', {
        detail: 'native video play() fired while logicalSpeed < 0',
        logicalSpeed: this.speed,
        fsmState: this.fsmState,
        videoCurrentTime: Number((this.video?.currentTime ?? 0).toFixed(3)),
      });
      if (this.fsmState === REVERSE_FSM_STATES.PAUSED && this._isAtStart) {
        return;
      }
      if (!this.userPaused && this.playheadSec > 0 && !this.mainPort) {
        this._triggerRecovery('invariant_play_without_port');
      }
    };
    this.video.addEventListener('play', this._invariantPlayHandler, true);
  }

  _detachVideoTelemetryListeners() {
    if (this._videoEventHandler && this.video?.removeEventListener) {
      for (const ev of NATIVE_VIDEO_EVENTS) {
        this.video.removeEventListener(ev, this._videoEventHandler, true);
      }
    }
    this._videoEventHandler = null;
    if (this._invariantPlayHandler && this.video?.removeEventListener) {
      this.video.removeEventListener('play', this._invariantPlayHandler, true);
    }
    this._invariantPlayHandler = null;
  }

  _getVideoKey() {
    try {
      const loc = typeof window !== 'undefined' ? window.location : null;
      if (!loc) {
        return '';
      }
      const sp = new URLSearchParams(loc.search || '');
      const v = sp.get('v');
      if (v) {
        return `${loc.origin}${loc.pathname}?v=${v}`;
      }
      return `${loc.origin}${loc.pathname}${loc.search}`;
    } catch {
      return '';
    }
  }

  _pauseNativeVideo() {
    this.enginePausedNative = true;
    this.engineActionDepth += 1;
    this._lastEngineActionAt = performance.now();
    try {
      this.video.pause?.();
    } catch {
      // ignore
    } finally {
      this.engineActionDepth = Math.max(0, this.engineActionDepth - 1);
    }
  }

  _writeNativeMuted(muted) {
    this._writingMuted = true;
    this.engineMutedNative = Boolean(muted);
    this.engineActionDepth += 1;
    this._lastEngineActionAt = performance.now();
    try {
      this.video.muted = Boolean(muted);
    } finally {
      this.engineActionDepth = Math.max(0, this.engineActionDepth - 1);
      this._writingMuted = false;
    }
  }

  /**
   * Enter or update negative / zero-stop playback.
   * @param {number} targetSpeed - Speed <= 0
   */
  setSpeed(targetSpeed) {
    if (this._destroyed) {
      return;
    }

    const prevSpeed = this.speed;
    const enteringFromInactive = this.fsmState === REVERSE_FSM_STATES.IDLE_FORWARD;
    if (enteringFromInactive) {
      this.playheadSec = Number.isFinite(this.video.currentTime)
        ? Math.max(0, this.video.currentTime)
        : 0;
      this.wasPlayingBeforeReverse =
        (!this.video.paused || this.enginePausedNative) && !this.userPaused;
      this.savedMuted = Boolean(this.video.muted);
      this.userVolume = Number.isFinite(this.video.volume)
        ? Math.max(0, Math.min(1, this.video.volume))
        : 1;
      this.userPaused = false;
      this.desiredPlaying = targetSpeed < 0;
      this._isZeroStop = false;
      this._isAtStart = false;
      this._workerRespawns = 0;
      this.activeVideoKey = this._getVideoKey();
      this._attachVisibilityListener();
      this._installMutedInterceptor();
    }

    this.speed = targetSpeed;

    // Lightweight zero-stop: pause native video without muting or spawning Worker/canvas.
    if (targetSpeed === 0) {
      this.seekFallback.stop();
      this._stopTier1Loop();
      this._flushTopLevelAudio();
      if (this.mainPort) {
        this.mainPort.postMessage({ type: 'pause' });
      }
      this._pauseNativeVideo();
      this._isZeroStop = true;
      this.desiredPlaying = false;
      this.buffering = false;
      this.transition(REVERSE_FSM_STATES.PAUSED, 'zero_stop');
      this.uiSync?.sync(this.playheadSec, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    this._isZeroStop = false;
    // Create/resume singleton top-level AudioContext synchronously inside user gesture.
    if (this._wantsReverseAudio(targetSpeed)) {
      this._ensureTopLevelAudio();
      if (!enteringFromInactive && Math.abs(Math.abs(targetSpeed) - Math.abs(prevSpeed)) > 0.001) {
        this._flushTopLevelAudio();
      }
    } else {
      this._flushTopLevelAudio();
    }

    // Leaving zero-stop or entering negative playback: ensure muted & paused natively.
    this._installMutedInterceptor();
    this._writeNativeMuted(true);
    this._pauseNativeVideo();
    this._syncTopLevelAudioGain('set_speed');
    this.uiSync?.attach();
    this.uiSync?.sync(this.playheadSec, !this.userPaused, true);

    if (
      this.fsmState === REVERSE_FSM_STATES.PLAYING ||
      this.fsmState === REVERSE_FSM_STATES.PAUSED ||
      this.fsmState === REVERSE_FSM_STATES.SEEKING ||
      this.fsmState === REVERSE_FSM_STATES.BUFFERING
    ) {
      if (this.mainPort) {
        this.mainPort.postMessage({ type: 'set-speed', speed: targetSpeed });
        if (
          this.fsmState === REVERSE_FSM_STATES.PAUSED &&
          !this.userPaused &&
          this.playheadSec > 0
        ) {
          this.desiredPlaying = true;
          this.transition(REVERSE_FSM_STATES.PLAYING, 'speed_resume');
          this.mainPort.postMessage({ type: 'resume' });
          this._startTier1Raf();
        }
        this._syncBadge();
        this._updateDiag();
        return;
      }
    }

    if (
      this.fsmState === REVERSE_FSM_STATES.TIER2_PLAYING ||
      this.fsmState === REVERSE_FSM_STATES.TIER2_PAUSED
    ) {
      this.seekFallback.setSpeed(targetSpeed);
      if (
        this.fsmState === REVERSE_FSM_STATES.TIER2_PAUSED &&
        !this.userPaused &&
        this.playheadSec > 0
      ) {
        this.desiredPlaying = true;
        this.transition(REVERSE_FSM_STATES.TIER2_PLAYING, 'tier2_speed_resume');
        this.seekFallback.resume();
      }
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.playheadSec <= 0) {
      this._isAtStart = true;
      this.userPaused = true;
      this.desiredPlaying = false;
      this.transition(REVERSE_FSM_STATES.PAUSED, 'enter_at_start');
      this.uiSync?.sync(0, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.mainPort || this.sessionRequestId) {
      this._teardownTier1Session();
    }
    this._isAtStart = false;
    this.userPaused = false;
    this.desiredPlaying = true;
    this._startPreferredTier(targetSpeed);
    this._syncBadge();
    this._updateDiag();
  }

  /**
   * Exit reverse playback and return control to native positive playback.
   * Suspends (never leaks/closes) the singleton AudioContext so rapid toggles
   * never hit Chromium's per-document AudioContext limit.
   * @returns {{resumePos: number|null, wasPlaying: boolean}}
   */
  deactivate() {
    const resumePos = Number.isFinite(this.playheadSec) ? this.playheadSec : null;
    const wasPlaying =
      this.wasPlayingBeforeReverse &&
      !this.userPaused &&
      this.mode !== REVERSE_MODES.AT_START &&
      !this._isAtStart;
    const wasMuted = this.savedMuted;

    this.seekFallback.stop();
    this._hideTier1OverlayAndPause();
    this._suspendTopLevelAudio();
    this._clearSwitchWait();
    this._clearSourceSwapWait();
    this._removeMutedInterceptor();
    this._removeHudElements({ keepDebugIfRecording: true });
    this.uiSync?.restore();
    this._detachVisibilityListener();

    this.speed = 1.0;
    this.userPaused = false;
    this.desiredPlaying = false;
    this.enginePausedNative = false;
    this.buffering = false;
    this.qualitySwitching = false;
    this._savedQualitySwitch = null;
    this.activeVideoKey = null;
    this.pendingNudge = false;
    this._awaitingAudioFlush = false;
    this._pendingAudioBlock = null;
    this.transition(REVERSE_FSM_STATES.IDLE_FORWARD, 'deactivate');

    this._writeNativeMuted(wasMuted);
    this.engineMutedNative = false;
    this._updateDiag();

    return { resumePos, wasPlaying };
  }

  /**
   * Toggle play/pause while in reverse or zero-stop mode.
   */
  togglePause() {
    if (this.fsmState === REVERSE_FSM_STATES.IDLE_FORWARD) {
      return;
    }
    if (this._isAtStart || this._isZeroStop) {
      return;
    }

    if (
      this.fsmState === REVERSE_FSM_STATES.ENTERING ||
      this.fsmState === REVERSE_FSM_STATES.RECOVERING
    ) {
      this.userPaused = !this.userPaused;
      this.desiredPlaying = !this.userPaused;
      if (this.userPaused) {
        this._flushTopLevelAudio();
        this.mainPort?.postMessage({ type: 'pause' });
      } else {
        if (this._wantsReverseAudio(this.speed)) {
          this._ensureTopLevelAudio();
        }
        this.mainPort?.postMessage({ type: 'resume' });
      }
      this._showPauseBezel(this.userPaused);
      this.uiSync?.sync(this.playheadSec, !this.userPaused, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (
      this.fsmState === REVERSE_FSM_STATES.PLAYING ||
      this.fsmState === REVERSE_FSM_STATES.SEEKING ||
      this.fsmState === REVERSE_FSM_STATES.BUFFERING ||
      this.fsmState === REVERSE_FSM_STATES.QUALITY_SWITCHING
    ) {
      this.userPaused = true;
      this.desiredPlaying = false;
      this._stopTier1Loop();
      this._flushTopLevelAudio();
      this.mainPort?.postMessage({ type: 'pause' });
      this.transition(REVERSE_FSM_STATES.PAUSED, 'user_pause');
      this._syncVideoCurrentTime(this.playheadSec);
      this._showPauseBezel(true);
      this.uiSync?.sync(this.playheadSec, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.fsmState === REVERSE_FSM_STATES.PAUSED && this.mainPort) {
      this.userPaused = false;
      this.desiredPlaying = true;
      if (this._wantsReverseAudio(this.speed)) {
        this._ensureTopLevelAudio();
      }
      this.transition(REVERSE_FSM_STATES.PLAYING, 'user_resume');
      this._lastFramePresentedAt = performance.now();
      this.mainPort.postMessage({ type: 'resume' });
      this._startTier1Raf();
      this._showPauseBezel(false);
      this.uiSync?.sync(this.playheadSec, true, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.fsmState === REVERSE_FSM_STATES.TIER2_PLAYING) {
      this.userPaused = true;
      this.desiredPlaying = false;
      this.seekFallback.pause();
      this.transition(REVERSE_FSM_STATES.TIER2_PAUSED, 'tier2_user_pause');
      this._syncVideoCurrentTime(this.playheadSec);
      this._showPauseBezel(true);
      this.uiSync?.sync(this.playheadSec, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.fsmState === REVERSE_FSM_STATES.TIER2_PAUSED) {
      this.userPaused = false;
      this.desiredPlaying = true;
      this.transition(REVERSE_FSM_STATES.TIER2_PLAYING, 'tier2_user_resume');
      this._lastFramePresentedAt = performance.now();
      this.seekFallback.resume();
      this._showPauseBezel(false);
      this.uiSync?.sync(this.playheadSec, true, true);
      this._syncBadge();
      this._updateDiag();
    }
  }

  isPaused() {
    return (
      this._isZeroStop ||
      this._isAtStart ||
      this.fsmState === REVERSE_FSM_STATES.PAUSED ||
      this.fsmState === REVERSE_FSM_STATES.TIER2_PAUSED
    );
  }

  isBuffering() {
    return Boolean(
      this.buffering ||
      this.qualitySwitching ||
      this.fsmState === REVERSE_FSM_STATES.BUFFERING ||
      this.fsmState === REVERSE_FSM_STATES.QUALITY_SWITCHING
    );
  }

  getMode() {
    return this.mode;
  }

  getPlayheadSec() {
    return this.playheadSec;
  }

  /**
   * Seek relative to active reverse playhead (Arrow/J/L/Z/X shortcuts).
   * @param {number} deltaSec
   * @param {string} [hudLabel]
   */
  seekRelative(deltaSec, hudLabel = null) {
    this.seekTo(this.playheadSec + deltaSec, hudLabel);
  }

  /**
   * Seek to an absolute time in seconds while reverse-active.
   * Implements latest-wins monotonic `seekEpoch` cancellation and coalescing
   * so rapid Arrow/J/L presses never trigger competing prefetch nudges or
   * accidentally fall through to Tier 2 seeking while Tier 1 owns the video.
   * @param {number} targetSec
   * @param {string} [hudLabel]
   */
  seekTo(targetSec, hudLabel = null) {
    const duration = Number.isFinite(this.video.duration) ? this.video.duration : Infinity;
    const clamped = Math.max(0, Math.min(duration, targetSec));
    this.playheadSec = clamped;
    this._seekEpoch += 1;
    const mySeekEpoch = this._seekEpoch;

    if (hudLabel) {
      this._showSkipHud(hudLabel);
    }

    if (this._isZeroStop) {
      this._syncVideoCurrentTime(clamped);
      return;
    }

    const tier1Owned =
      this.mainPort ||
      this.fsmState === REVERSE_FSM_STATES.ENTERING ||
      this.fsmState === REVERSE_FSM_STATES.PLAYING ||
      this.fsmState === REVERSE_FSM_STATES.PAUSED ||
      this.fsmState === REVERSE_FSM_STATES.SEEKING ||
      this.fsmState === REVERSE_FSM_STATES.BUFFERING ||
      this.fsmState === REVERSE_FSM_STATES.QUALITY_SWITCHING ||
      this.fsmState === REVERSE_FSM_STATES.RECOVERING;

    if (tier1Owned && !this._isAtStart) {
      this._clearNudgeState(false);
      this._flushTopLevelAudio();
      this._awaitingAudioFlush = true;
      if (this._wantsReverseAudio(this.speed)) {
        this._ensureTopLevelAudio();
      }
      if (clamped <= 0) {
        this._isAtStart = true;
        this.userPaused = true;
        this.desiredPlaying = false;
        this._stopTier1Loop();
        this.transition(REVERSE_FSM_STATES.PAUSED, 'seek_to_start', { seekEpoch: mySeekEpoch });
        this._syncVideoCurrentTime(0);
        this.uiSync?.sync(0, false, true);
        this._syncBadge();
        this._updateDiag();
        return;
      }
      this._isAtStart = false;
      this.transition(REVERSE_FSM_STATES.SEEKING, 'seek', {
        targetSec: Number(clamped.toFixed(3)),
        seekEpoch: mySeekEpoch,
      });
      this.mainPort?.postMessage({ type: 'seek', timeSec: clamped, seekEpoch: mySeekEpoch });
      if (!this.userPaused && !document.hidden && this.rafId === null) {
        this._startTier1Raf();
      }
      this.uiSync?.sync(clamped, !this.userPaused, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this._isAtStart && clamped > 0 && this.speed < 0) {
      this._isAtStart = false;
      if (this.mainPort || this.sessionRequestId) {
        this._teardownTier1Session();
      }
      this.userPaused = false;
      this.desiredPlaying = true;
      this._startPreferredTier(this.speed);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    // Tier 2 seek fallback
    this.seekFallback.seekTo(clamped);
    if (clamped > 0 && this.fsmState === REVERSE_FSM_STATES.TIER2_PAUSED && !this.userPaused) {
      this.transition(REVERSE_FSM_STATES.TIER2_PLAYING, 'tier2_seek_resume');
    }
    this._syncBadge();
    this._updateDiag();
  }

  /**
   * Toggle the user's intended mute state (restored when exiting reverse).
   */
  toggleUserMute() {
    this.savedMuted = !this.savedMuted;
    if (this._isZeroStop) {
      this._writeNativeMuted(this.savedMuted);
      return;
    }
    this._syncTopLevelAudioGain('user_mute_toggle');
    this._updateDiag();
  }

  /**
   * Handle `emptied` / `loadstart`: distinguish a mid-stream MediaSource quality
   * reset on the same sourceId (pause & resume cleanly) from a full navigation.
   */
  handleMediaReset() {
    if (this.fsmState === REVERSE_FSM_STATES.IDLE_FORWARD) {
      return;
    }
    const currentVideoKey = this._getVideoKey();
    if (this.activeVideoKey && currentVideoKey && currentVideoKey !== this.activeVideoKey) {
      this.handleNavigation();
      return;
    }
    const tap = typeof window !== 'undefined' ? window.__vscMseTap : null;
    const currentSourceId = tap?.getSourceIdForVideo?.(this.video) || null;
    if (this.sourceId && currentSourceId === this.sourceId && this.mainPort) {
      this._enterQualitySwitchPause();
      return;
    }
    // Same YouTube video URL/ID with a MediaSource swap or track reload (quality change):
    // preserve negative logicalSpeed and auto-resume instead of resetting to 0.10!
    if (
      this.speed < 0 &&
      this.activeVideoKey &&
      currentVideoKey &&
      currentVideoKey === this.activeVideoKey
    ) {
      this._enterSourceSwapQualitySwitch();
      return;
    }
    this.handleNavigation();
  }

  _enterSourceSwapQualitySwitch() {
    this._savedQualitySwitch = {
      targetSpeed: this.speed,
      resumePts: this.playheadSec,
      wasPaused: this.userPaused,
    };
    this.qualitySwitching = true;
    this.buffering = true;
    this._teardownTier1Session();
    this._flushTopLevelAudio();
    this.qualitySwitching = true;
    this.buffering = true;
    this.transition(REVERSE_FSM_STATES.QUALITY_SWITCHING, 'source_swap_quality_switch');
    this._syncBadge();
    this._updateDiag();

    this._clearSourceSwapWait();
    const attemptResume = () => {
      if (
        this._destroyed ||
        this.fsmState === REVERSE_FSM_STATES.IDLE_FORWARD ||
        !this._savedQualitySwitch
      ) {
        return;
      }
      const tap = typeof window !== 'undefined' ? window.__vscMseTap : null;
      const newSourceId = tap?.getSourceIdForVideo?.(this.video) || null;
      const readyState = this.video.readyState ?? 0;
      if (newSourceId && readyState >= 2) {
        const saved = this._savedQualitySwitch;
        this._savedQualitySwitch = null;
        this._clearSourceSwapWait();
        this.playheadSec = saved.resumePts;
        this.speed = saved.targetSpeed;
        this.userPaused = saved.wasPaused;
        this.desiredPlaying = !saved.wasPaused;
        this.qualitySwitching = false;
        this.buffering = false;
        this._startPreferredTier(saved.targetSpeed);
        this._syncBadge();
        this._updateDiag();
      }
    };
    const onCanPlay = () => attemptResume();
    this._sourceSwapCanPlayHandler = onCanPlay;
    this.video.addEventListener?.('canplay', onCanPlay);
    this.video.addEventListener?.('loadeddata', onCanPlay);
    let ticks = 0;
    this._sourceSwapRetryTimer = setInterval(() => {
      ticks += 1;
      attemptResume();
      if (ticks >= 40) {
        const saved = this._savedQualitySwitch;
        this._savedQualitySwitch = null;
        this._clearSourceSwapWait();
        this.qualitySwitching = false;
        this.buffering = false;
        if (saved && !this._destroyed && this.fsmState !== REVERSE_FSM_STATES.IDLE_FORWARD) {
          this._startPreferredTier(saved.targetSpeed);
        }
        this._syncBadge();
        this._updateDiag();
      }
    }, 100);
  }

  _clearSourceSwapWait() {
    if (this._sourceSwapRetryTimer !== null) {
      clearInterval(this._sourceSwapRetryTimer);
      this._sourceSwapRetryTimer = null;
    }
    if (this._sourceSwapCanPlayHandler) {
      this.video.removeEventListener?.('canplay', this._sourceSwapCanPlayHandler);
      this.video.removeEventListener?.('loadeddata', this._sourceSwapCanPlayHandler);
      this._sourceSwapCanPlayHandler = null;
    }
  }

  /**
   * Reset & tear down reverse session on SPA navigation / media swap.
   */
  handleNavigation() {
    const wasActive = this.fsmState !== REVERSE_FSM_STATES.IDLE_FORWARD;
    const savedMuted = this.savedMuted;
    this._teardownTier1Session();
    this._suspendTopLevelAudio();
    this._clearSwitchWait();
    this._clearSourceSwapWait();
    this._removeMutedInterceptor();
    this._removeHudElements({ keepDebugIfRecording: true });
    this.seekFallback.stop();
    this.uiSync?.restore();
    this._detachVisibilityListener();

    this.speed = 1.0;
    this.userPaused = false;
    this.desiredPlaying = false;
    this.enginePausedNative = false;
    this.buffering = false;
    this.qualitySwitching = false;
    this._savedQualitySwitch = null;
    this.activeVideoKey = null;
    this.pendingNudge = false;
    this._pendingAudioBlock = null;
    this.fallbackReason = null;
    this.sourceWidth = 0;
    this.sourceHeight = 0;
    this.decodedWidth = 0;
    this.decodedHeight = 0;
    this.colorMatrix = null;
    this.decodePath = null;
    this.transition(REVERSE_FSM_STATES.IDLE_FORWARD, 'navigation');

    if (wasActive) {
      this._writeNativeMuted(savedMuted);
      this.engineMutedNative = false;
    }

    if (this.videoController) {
      this.videoController.reverseActive = false;
      this.videoController.logicalSpeed = this.video.playbackRate;
      this.videoController.actionHandler?.syncIndicator?.(this.video, this.video.playbackRate);
    }
    this._updateDiag();
  }

  /**
   * Permanent cleanup on controller removal / extension teardown.
   */
  destroy() {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.handleNavigation();
    this._destroyTopLevelAudio();
    this._detachVideoTelemetryListeners();
    this.recorder?.destroy();
    this._removeHudElements({ keepDebugIfRecording: false });
  }

  getTelemetry() {
    const bufferedRange = [];
    try {
      const b = this.video.buffered;
      if (b && b.length > 0) {
        for (let i = 0; i < b.length; i++) {
          bufferedRange.push([Number(b.start(i).toFixed(2)), Number(b.end(i).toFixed(2))]);
        }
      }
    } catch {
      // ignore mock/unloaded buffered errors
    }
    const base = {
      mode: this.mode,
      activeTier: this.mode.startsWith('tier1') ? 1 : this.mode.startsWith('tier2') ? 2 : 0,
      speed: this.speed,
      ptsSec: this.playheadSec,
      fallbackReason: this.fallbackReason,
      pendingNudge: this.pendingNudge,
      buffering: this.buffering,
      qualitySwitching: this.qualitySwitching,
      stallState: this.qualitySwitching ? 'quality-switch' : this.buffering ? 'buffering' : 'ok',
      bufferedRange,
      openVideoFrames: 0,
      closedVideoFrames: 0,
      leakedVideoFrames: 0,
      fps: 0,
      compressedBytes: 0,
      nv12Bytes: 0,
      scaleFactor: 1,
      sourceWidth: this.sourceWidth,
      sourceHeight: this.sourceHeight,
      decodedWidth: this.decodedWidth,
      decodedHeight: this.decodedHeight,
      colorMatrix: this.colorMatrix,
      decodePath: this.decodePath,
      audioQueuedSec: Number(this._getAudioQueuedSec().toFixed(3)),
      drops: 0,
      stalls: 0,
      codec: null,
      videoCodec: null,
      audioTrackCaptured: this.audioTrackCaptured,
      audioCodec: this.audioCodec,
      audioError: this.audioError,
      audioContextState: this._audioCtx?.state || 'closed',
      decodedAudioBlocks: this.decodedAudioBlocks,
      playedAudioBlocks: this.playedAudioBlocks,
      gopCount: 0,
    };
    return this.tier1Stats
      ? {
          ...base,
          ...this.tier1Stats,
          mode: this.mode,
          ptsSec: this.playheadSec,
          fallbackReason: this.fallbackReason,
          pendingNudge: this.pendingNudge,
          buffering: this.buffering || Boolean(this.tier1Stats.buffering),
          qualitySwitching: this.qualitySwitching || Boolean(this.tier1Stats.qualitySwitching),
          stallState:
            this.qualitySwitching || this.tier1Stats.qualitySwitching
              ? 'quality-switch'
              : this.buffering || this.tier1Stats.buffering
                ? 'buffering'
                : 'ok',
          bufferedRange,
          sourceWidth: this.tier1Stats.sourceWidth || this.sourceWidth,
          sourceHeight: this.tier1Stats.sourceHeight || this.sourceHeight,
          decodedWidth: this.tier1Stats.decodedWidth || this.decodedWidth,
          decodedHeight: this.tier1Stats.decodedHeight || this.decodedHeight,
          colorMatrix: this.tier1Stats.colorMatrix || this.colorMatrix,
          decodePath: this.tier1Stats.decodePath || this.decodePath,
          audioQueuedSec: Number(this._getAudioQueuedSec().toFixed(3)),
          audioContextState: this._audioCtx?.state || 'closed',
          playedAudioBlocks: this.playedAudioBlocks,
          audioTrackCaptured:
            this.audioTrackCaptured || Boolean(this.tier1Stats.audioTrackCaptured),
          audioCodec: this.tier1Stats.audioCodec || this.audioCodec,
          decodedAudioBlocks: this.tier1Stats.decodedAudioBlocks ?? this.decodedAudioBlocks,
        }
      : base;
  }

  _updateDiag() {
    if (typeof window === 'undefined') {
      return;
    }
    const t = this.getTelemetry();
    window.__vscReverseDiag = {
      tier: t.activeTier,
      mode: t.mode,
      fsmState: this.fsmState,
      epoch: this.epoch,
      stateEnteredAt: Number(this.stateEnteredAt.toFixed(1)),
      speed: t.speed,
      audioTrackCaptured: t.audioTrackCaptured,
      audioCodec: t.audioCodec,
      audioError: t.audioError,
      audioContextState: t.audioContextState,
      audioQueuedSec: t.audioQueuedSec,
      decodedAudioBlocks: t.decodedAudioBlocks,
      playedAudioBlocks: t.playedAudioBlocks,
      videoCodec: t.videoCodec || t.codec,
      sourceWidth: t.sourceWidth,
      sourceHeight: t.sourceHeight,
      decodedWidth: t.decodedWidth,
      decodedHeight: t.decodedHeight,
      scaleFactor: t.scaleFactor,
      colorMatrix: t.colorMatrix,
      decodePath: t.decodePath,
      bufferedRange: t.bufferedRange,
      stallState: t.stallState,
      ptsSec: Number(t.ptsSec.toFixed(3)),
      qualitySwitching: t.qualitySwitching,
      pendingNudge: t.pendingNudge,
      fps: t.fps,
      openVideoFrames: t.openVideoFrames ?? 0,
      openAudioData: t.openAudioData ?? 0,
      workerRespawns: this._workerRespawns,
      history: this._fsmHistory.slice(),
    };
    this._updateDebugHud(t);
  }

  _wantsReverseAudio(speed = this.speed) {
    return (
      Boolean(this.config?.settings?.reverseAudioEnabled) &&
      speed >= REVERSE_DEFAULTS.audioMinSpeed &&
      speed <= REVERSE_DEFAULTS.audioMaxSpeed
    );
  }

  _ensureTopLevelAudio() {
    try {
      const AudioCtx =
        typeof window !== 'undefined' ? window.AudioContext || window.webkitAudioContext : null;
      if (!AudioCtx) {
        return;
      }
      if (!this._audioCtx || this._audioCtx.state === 'closed') {
        const ctx = new AudioCtx();
        this._audioCtx = ctx;
        this._gainNode = ctx.createGain();
        this._gainNode.connect(ctx.destination);
        if (typeof ctx.addEventListener === 'function') {
          ctx.addEventListener('statechange', () => {
            this.recorder?.log('audio_event', 'ctx_state_change', {
              state: ctx.state,
              currentTime: Number((ctx.currentTime ?? 0).toFixed(3)),
            });
            if (ctx.state === 'running' && this._pendingAudioBlock) {
              const pending = this._pendingAudioBlock;
              this._pendingAudioBlock = null;
              this._scheduleAudioBlock(pending);
            }
          });
        }
      }
      this._syncTopLevelAudioGain('ensure_audio');
      if (this._audioCtx.state === 'suspended') {
        const res = this._audioCtx.resume?.();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      }
    } catch (err) {
      this.audioError = String(err?.message || err);
      this.recorder?.log('audio_event', 'audio_decode_error', { error: this.audioError });
    }
  }

  _syncTopLevelAudioGain(reason = 'sync') {
    if (!this._gainNode) {
      return;
    }
    const vol = Number.isFinite(this.userVolume)
      ? Math.max(0, Math.min(1, this.userVolume))
      : Number.isFinite(this.video.volume)
        ? Math.max(0, Math.min(1, this.video.volume))
        : 1;
    const target = this.savedMuted ? 0 : vol;
    const param = this._gainNode.gain;
    const now = this._audioCtx?.currentTime ?? 0;
    try {
      if (typeof param.cancelScheduledValues === 'function') {
        param.cancelScheduledValues(now);
      }
      if (typeof param.setValueAtTime === 'function') {
        param.setValueAtTime(target, now);
      } else {
        param.value = target;
      }
    } catch {
      param.value = target;
    }
    this.recorder?.log('audio_event', 'gain_change', {
      gain: target,
      userVolume: this.userVolume,
      userMuted: this.savedMuted,
      engineMutedNative: this.engineMutedNative,
      reason,
    });
  }

  _flushTopLevelAudio(nextEpoch = null, reason = 'flush') {
    if (Number.isFinite(nextEpoch)) {
      this._audioEpoch = nextEpoch;
    }
    const stoppedNodes = this._audioSources.size;
    for (const src of this._audioSources) {
      src.onended = null;
      try {
        src.stop();
        src.disconnect();
      } catch {
        // ignore already stopped
      }
    }
    this._audioSources.clear();
    this._audioSchedule = [];
    this._nextAudioPlayTime = 0;
    this._pendingAudioBlock = null;
    this._fadeNextAudioBlock = true;
    this._audioSilenceSinceMs = 0;
    if (stoppedNodes > 0 || Number.isFinite(nextEpoch)) {
      this.recorder?.log('audio_event', 'audio_flush', { reason, stoppedNodes, nextEpoch });
    }
  }

  /**
   * Suspend the singleton AudioContext on reverse exit / Tier 2 fallback so
   * repeated enter/exit toggles NEVER exhaust Chromium's AudioContext limit.
   */
  _suspendTopLevelAudio() {
    this._flushTopLevelAudio(null, 'suspend');
    if (this._audioCtx && this._audioCtx.state === 'running') {
      try {
        const p = this._audioCtx.suspend?.();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {});
        }
      } catch {
        // ignore
      }
    }
  }

  /**
   * Permanently close the AudioContext on controller destroy / teardown.
   */
  _destroyTopLevelAudio() {
    this._flushTopLevelAudio(null, 'destroy');
    if (this._audioCtx) {
      try {
        const p = this._audioCtx.close?.();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {});
        }
      } catch {
        // ignore
      }
      this._audioCtx = null;
      this._gainNode = null;
    }
  }

  _closeTopLevelAudio() {
    this._suspendTopLevelAudio();
  }

  _getAudioQueuedSec() {
    const ctx = this._audioCtx;
    if (!ctx || ctx.state !== 'running' || this._audioSchedule.length === 0) {
      return 0;
    }
    const t = ctx.currentTime;
    while (this._audioSchedule.length > 0 && this._audioSchedule[0].endCtxTime < t - 0.05) {
      this._audioSchedule.shift();
    }
    const last = this._audioSchedule[this._audioSchedule.length - 1];
    return last ? Math.max(0, last.endCtxTime - t) : 0;
  }

  _getCurrentAudioAnchor() {
    const ctx = this._audioCtx;
    if (!ctx || ctx.state !== 'running') {
      return null;
    }
    const t = ctx.currentTime;
    const queuedSec = this._getAudioQueuedSec();
    const entry = this._audioSchedule.find((e) => t >= e.startCtxTime && t <= e.endCtxTime);
    if (!entry) {
      return {
        epoch: this._audioEpoch,
        mediaTimeSec: this.playheadSec,
        contextTime: t,
        effectiveRate: 0,
        starved: true,
        audioQueuedSec: queuedSec,
      };
    }
    const elapsedCtx = t - entry.startCtxTime;
    const mediaSec = entry.endMediaTimeUs / 1e6 - elapsedCtx * entry.rate;
    return {
      epoch: entry.epoch,
      mediaTimeSec: Math.max(0, mediaSec),
      contextTime: t,
      effectiveRate: -entry.rate,
      starved: false,
      audioQueuedSec: queuedSec,
    };
  }

  _scheduleAudioBlock(msg) {
    if (
      !this._wantsReverseAudio(this.speed) ||
      this.userPaused ||
      this.buffering ||
      this.qualitySwitching ||
      !msg?.channels?.length
    ) {
      return;
    }
    if (Number.isFinite(msg.seekEpoch) && msg.seekEpoch < this._seekEpoch) {
      return;
    }
    if (this._awaitingAudioFlush) {
      if (
        Number.isFinite(msg.seekEpoch) &&
        msg.seekEpoch >= this._seekEpoch &&
        msg.epoch >= this._audioEpoch
      ) {
        this._awaitingAudioFlush = false;
      } else {
        return;
      }
    }
    if (msg.epoch < this._audioEpoch) {
      return;
    }
    if (msg.epoch > this._audioEpoch) {
      this._flushTopLevelAudio(msg.epoch, 'epoch_advance');
    }
    const scaledAheadSec = Math.max(
      REVERSE_DEFAULTS.audioBlockAheadSec,
      0.9 * Math.abs(this.speed)
    );
    // Discard stale blocks outside the active reverse playhead window (both ahead and behind).
    if (
      Number.isFinite(msg.startMediaTimeUs) &&
      msg.startMediaTimeUs / 1e6 > this.playheadSec + 0.5
    ) {
      return;
    }
    if (
      Number.isFinite(msg.endMediaTimeUs) &&
      msg.endMediaTimeUs / 1e6 < this.playheadSec - scaledAheadSec - 0.5
    ) {
      return;
    }

    if (!this._audioCtx || !this._gainNode || this._audioCtx.state === 'closed') {
      this._ensureTopLevelAudio();
    }
    const ctx = this._audioCtx;
    const gain = this._gainNode;
    if (!ctx || !gain) {
      return;
    }
    if (ctx.state === 'suspended') {
      // Save latest block so statechange('running') plays it immediately instead of dropping it!
      this._pendingAudioBlock = msg;
      ctx.resume?.().catch?.(() => {});
      return;
    }

    this._syncTopLevelAudioGain('schedule_block');

    try {
      const chCount = msg.numberOfChannels;
      const frameCount = msg.numberOfFrames;
      const buf = ctx.createBuffer(chCount, frameCount, msg.sampleRate);
      const fadeSamples = this._fadeNextAudioBlock
        ? Math.min(Math.round((msg.sampleRate * 3) / 1000), Math.floor(frameCount / 2))
        : 0;
      for (let ch = 0; ch < chCount; ch++) {
        const srcData = msg.channels[ch];
        if (srcData instanceof Float32Array) {
          if (fadeSamples > 0) {
            const copy = new Float32Array(srcData);
            for (let i = 0; i < fadeSamples; i++) {
              copy[i] *= 0.5 * (1 - Math.cos((Math.PI * i) / fadeSamples));
            }
            buf.copyToChannel(copy, ch);
          } else {
            buf.copyToChannel(srcData, ch);
          }
        }
      }
      this._fadeNextAudioBlock = false;

      const node = ctx.createBufferSource();
      node.buffer = buf;
      const absRate = Math.max(0.25, Math.min(2.0, Math.abs(this.speed)));
      if (node.playbackRate?.setValueAtTime) {
        node.playbackRate.setValueAtTime(absRate, ctx.currentTime);
      }
      node.connect(gain);

      // Behind-clock recovery: if _nextAudioPlayTime fell behind ctx.currentTime,
      // re-anchor forward so Web Audio never silently drops buffers in the past!
      let startAt;
      if (this._nextAudioPlayTime < ctx.currentTime) {
        startAt = ctx.currentTime + 0.04;
        if (this._nextAudioPlayTime > 0) {
          this.recorder?.log('audio_event', 'audio_reanchor', {
            ptsSec: Number(this.playheadSec.toFixed(3)),
            ctxTime: Number(ctx.currentTime.toFixed(3)),
            prevNextStartTime: Number(this._nextAudioPlayTime.toFixed(3)),
            nextStartTime: Number(startAt.toFixed(3)),
          });
        }
      } else {
        startAt = Math.max(ctx.currentTime + 0.015, this._nextAudioPlayTime);
      }
      const wallDur = buf.duration / absRate;
      node.start(startAt);
      this._nextAudioPlayTime = startAt + wallDur;
      this._audioSilenceSinceMs = 0;
      if (Number.isFinite(msg.endMediaTimeUs)) {
        this._audioSchedule.push({
          epoch: msg.epoch,
          startCtxTime: startAt,
          endCtxTime: startAt + wallDur,
          startMediaTimeUs: msg.startMediaTimeUs ?? msg.endMediaTimeUs - buf.duration * 1e6,
          endMediaTimeUs: msg.endMediaTimeUs,
          rate: absRate,
        });
      }
      this._audioSources.add(node);
      this.playedAudioBlocks += 1;
      node.onended = () => {
        this._audioSources.delete(node);
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      };
      this._updateDiag();
    } catch (err) {
      this.audioError = String(err?.message || err);
      this.recorder?.log('audio_event', 'audio_decode_error', { error: this.audioError });
    }
  }

  _syncVideoCurrentTime(targetSec) {
    if (!Number.isFinite(targetSec)) {
      return;
    }
    try {
      this.video.currentTime = Math.max(0, targetSec);
    } catch {
      // ignore unloaded/mock seek errors
    }
  }

  _enterQualitySwitchPause() {
    this.qualitySwitching = true;
    this.buffering = true;
    this._clearNudgeState(true);
    this._flushTopLevelAudio();
    this._stopTier1Loop();
    this.mainPort?.postMessage({ type: 'pause-for-switch' });
    this._syncBadge();
    this._updateDiag();
    this._scheduleSwitchResumeWait();
  }

  _scheduleSwitchResumeWait() {
    this._clearSwitchWait();
    const finish = () => {
      this._clearSwitchWait();
      if (
        this._destroyed ||
        this.mode === REVERSE_MODES.INACTIVE ||
        this.userPaused ||
        !this.mainPort
      ) {
        return;
      }
      this.qualitySwitching = false;
      this.buffering = false;
      this.mainPort.postMessage({ type: 'resume-after-switch' });
      this._startTier1Raf();
      this._syncBadge();
      this._updateDiag();
    };
    if ((this.video.readyState ?? 4) < 3) {
      const onCanPlay = () => {
        if ((this.video.readyState ?? 0) >= 3) {
          finish();
        }
      };
      this._switchCanPlayHandler = onCanPlay;
      this.video.addEventListener?.('canplay', onCanPlay);
    }
    // Always arm timeout even when readyState >= 3 so rejected init appends never freeze qs=true.
    this._switchResumeTimer = setTimeout(finish, REVERSE_DEFAULTS.qualitySwitchResumeTimeoutMs);
  }

  _clearSwitchWait() {
    if (this._switchResumeTimer !== null) {
      clearTimeout(this._switchResumeTimer);
      this._switchResumeTimer = null;
    }
    if (this._switchCanPlayHandler) {
      this.video.removeEventListener?.('canplay', this._switchCanPlayHandler);
      this._switchCanPlayHandler = null;
    }
  }

  /**
   * Select Tier 1 (if MSE tap + sourceId + non-DRM available) else Tier 2.
   * @param {number} speed
   * @private
   */
  _startPreferredTier(speed) {
    const tap = typeof window !== 'undefined' ? window.__vscMseTap : null;
    if (!tap || tap.isDisabled?.()) {
      this._enterTier2(speed, FALLBACK_REASONS.WORKER_UNAVAILABLE);
      return;
    }

    if (this.video.mediaKeys || tap.hasDrm?.(this.video)) {
      this._enterTier2(speed, FALLBACK_REASONS.DRM);
      return;
    }

    const sourceId = tap.getSourceIdForVideo?.(this.video);
    if (!sourceId) {
      this._enterTier2(speed, FALLBACK_REASONS.NON_MSE);
      return;
    }

    if (typeof VideoDecoder === 'undefined' || typeof OffscreenCanvas === 'undefined') {
      this._enterTier2(speed, FALLBACK_REASONS.UNSUPPORTED_CODEC);
      return;
    }

    this._startTier1Session(sourceId, speed);
  }

  _startTier1Session(sourceId, speed) {
    this.sourceId = sourceId;
    this.fallbackReason = null;
    this.tier1Ready = false;
    this._lastHeartbeatAckAt = performance.now();
    this._lastHeartbeatSentAt = performance.now();
    this._lastFramePresentedAt = performance.now();
    this.transition(REVERSE_FSM_STATES.ENTERING, 'start_tier1', { sourceId, speed });
    this.recorder?.log('worker_event', 'worker_spawn', { sourceId, speed });

    const reqId = `vsc-rev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.sessionRequestId = reqId;

    if (this._sessionReadyTimer !== null) {
      clearTimeout(this._sessionReadyTimer);
    }
    this._sessionReadyTimer = setTimeout(() => {
      this._sessionReadyTimer = null;
      if (
        !this._destroyed &&
        this.fsmState === REVERSE_FSM_STATES.ENTERING &&
        this.sessionRequestId === reqId &&
        !this.mainPort
      ) {
        this._teardownTier1Session();
        this._enterTier2(this.speed, FALLBACK_REASONS.WORKER_UNAVAILABLE);
      }
    }, REVERSE_DEFAULTS.iframeReadyTimeoutMs * 2);

    if (this._windowMessageHandler) {
      window.removeEventListener('message', this._windowMessageHandler);
    }
    this._windowMessageHandler = (event) => {
      if (event.source !== window) {
        return;
      }
      const data = event.data;
      if (
        !data ||
        data.channel !== MESSAGE_CHANNELS.MAIN_BRIDGE ||
        data.requestId !== this.sessionRequestId
      ) {
        return;
      }
      if (data.type === BRIDGE_MESSAGE_TYPES.SESSION_READY && data.port) {
        if (this._sessionReadyTimer !== null) {
          clearTimeout(this._sessionReadyTimer);
          this._sessionReadyTimer = null;
        }
        this._lastHeartbeatAckAt = performance.now();
        this._onTier1PortReady(data.port);
      } else if (data.type === BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE) {
        if (this._sessionReadyTimer !== null) {
          clearTimeout(this._sessionReadyTimer);
          this._sessionReadyTimer = null;
        }
        this._teardownTier1Session();
        this._enterTier2(this.speed, data.reason || FALLBACK_REASONS.WORKER_UNAVAILABLE);
      } else if (data.type === BRIDGE_MESSAGE_TYPES.WORKER_ERROR) {
        this.recorder?.log('worker_event', 'worker_error', {
          reason: data.reason,
          detail: data.detail,
        });
        this._triggerRecovery('worker_crash');
      }
    };
    window.addEventListener('message', this._windowMessageHandler);

    window.postMessage(
      {
        channel: MESSAGE_CHANNELS.MAIN_BRIDGE,
        type: BRIDGE_MESSAGE_TYPES.REQUEST_SESSION,
        requestId: reqId,
        sourceId,
      },
      '*'
    );
    void speed;
  }

  _onTier1PortReady(port) {
    const waitingForPort =
      !this.mainPort &&
      (this.fsmState === REVERSE_FSM_STATES.ENTERING ||
        this.fsmState === REVERSE_FSM_STATES.SEEKING ||
        this.fsmState === REVERSE_FSM_STATES.RECOVERING ||
        (this.fsmState === REVERSE_FSM_STATES.PAUSED && !this._isZeroStop && !this._isAtStart));
    if (this._destroyed || !waitingForPort) {
      try {
        port.postMessage({ type: 'destroy' });
        port.close();
      } catch {
        // ignore closed port
      }
      return;
    }

    const tap = window.__vscMseTap;
    if (!tap) {
      port.close();
      this._enterTier2(this.speed, FALLBACK_REASONS.WORKER_UNAVAILABLE);
      return;
    }

    this.mainPort = port;
    // Sole onmessage owner (mse-tap-main.js is send-only)
    port.onmessage = (event) => this._onWorkerMessage(event.data);
    port.start?.();

    const attachResult = tap.attachPort(this.sourceId, port);
    if (!attachResult.attached || !attachResult.hasVideoInit) {
      this._teardownTier1Session();
      this._enterTier2(this.speed, FALLBACK_REASONS.NO_INIT_SEGMENT);
      return;
    }

    const canvas = this._createOverlayCanvas();
    const bitmapCtx = canvas?.getContext?.('bitmaprenderer') || null;
    if (!canvas || !bitmapCtx) {
      this._teardownTier1Session();
      this._enterTier2(this.speed, FALLBACK_REASONS.WEBGL_UNAVAILABLE);
      return;
    }

    const rect = this._syncOverlayGeometry();
    const dpr = window.devicePixelRatio || 1;
    const viewportW = Math.max(1, Math.round(rect.width));
    const viewportH = Math.max(1, Math.round(rect.height));
    const nativeW = this.video.videoWidth || 0;
    const nativeH = this.video.videoHeight || 0;
    canvas.width = nativeW > 0 ? nativeW : Math.max(1, Math.round(viewportW * dpr));
    canvas.height = nativeH > 0 ? nativeH : Math.max(1, Math.round(viewportH * dpr));
    this._bitmapCtx = bitmapCtx;
    // Instant snapshot of current native <video> frame (eliminates black flash on entry)
    if (
      nativeW > 0 &&
      nativeH > 0 &&
      (this.video.readyState ?? 0) >= 2 &&
      typeof createImageBitmap === 'function'
    ) {
      createImageBitmap(this.video)
        .then((snap) => {
          if (this._bitmapCtx && !this.tier1Ready && !this._destroyed) {
            this._bitmapCtx.transferFromImageBitmap(snap);
          } else {
            snap.close?.();
          }
        })
        .catch(() => {});
    }
    const videoFit = getComputedStyle(this.video).objectFit || 'contain';

    port.postMessage({
      type: 'init',
      sourceId: this.sourceId,
      startTimeSec: this.playheadSec,
      speed: this.speed,
      seekEpoch: this._seekEpoch,
      canvas: null,
      viewportW,
      viewportH,
      dpr,
      videoFit,
    });
    if (this.userPaused || !this.desiredPlaying) {
      port.postMessage({ type: 'pause' });
    }

    // Sync current volume/mute on top-level AudioContext GainNode
    this._syncTopLevelAudioGain('port_ready');

    this._attachOverlayObservers();
    if (!document.hidden && !this.userPaused) {
      this._startTier1Raf();
    }
    this._updateDiag();
  }

  _syncOverlayBackingSize(width, height) {
    if (!this.overlayCanvas || !Number.isFinite(width) || !Number.isFinite(height)) {
      return;
    }
    const w = Math.max(2, Math.round(width));
    const h = Math.max(2, Math.round(height));
    if (this.overlayCanvas.width !== w || this.overlayCanvas.height !== h) {
      this.overlayCanvas.width = w;
      this.overlayCanvas.height = h;
    }
  }

  _onWorkerMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }
    this._lastHeartbeatAckAt = performance.now();
    switch (msg.type) {
      case 'pong':
        if (Number.isFinite(msg.openVideoFrames) && this.tier1Stats) {
          this.tier1Stats.openVideoFrames = msg.openVideoFrames;
        }
        if (Number.isFinite(msg.openAudioData) && this.tier1Stats) {
          this.tier1Stats.openAudioData = msg.openAudioData;
        }
        break;

      case 'ready':
        if (Number.isFinite(msg.seekEpoch) && msg.seekEpoch < this._seekEpoch) {
          return;
        }
        this.tier1Ready = true;
        this.buffering = false;
        this.qualitySwitching = false;
        this._clearSwitchWait();
        this._lastFramePresentedAt = performance.now();
        if (
          Number.isFinite(msg.ptsSec) &&
          !this.userPaused &&
          this.fsmState !== REVERSE_FSM_STATES.PAUSED
        ) {
          this.playheadSec = msg.ptsSec;
        }
        if (msg.decodedWidth || msg.width) {
          this.decodedWidth = msg.decodedWidth || msg.width;
        }
        if (msg.decodedHeight || msg.height) {
          this.decodedHeight = msg.decodedHeight || msg.height;
        }
        if (msg.sourceWidth) {
          this.sourceWidth = msg.sourceWidth;
        }
        if (msg.sourceHeight) {
          this.sourceHeight = msg.sourceHeight;
        }
        if (msg.colorMatrix) {
          this.colorMatrix = msg.colorMatrix;
        }
        if (msg.decodePath) {
          this.decodePath = msg.decodePath;
        }
        if (this.decodedWidth > 0 && this.decodedHeight > 0) {
          this._syncOverlayBackingSize(this.decodedWidth, this.decodedHeight);
        }
        this.recorder?.log('worker_event', 'worker_ready', {
          ptsSec: Number((this.playheadSec || 0).toFixed(3)),
          decodedW: this.decodedWidth,
          decodedH: this.decodedHeight,
          colorMatrix: this.colorMatrix,
          decodePath: this.decodePath,
        });
        if (
          this.fsmState === REVERSE_FSM_STATES.ENTERING ||
          this.fsmState === REVERSE_FSM_STATES.SEEKING ||
          this.fsmState === REVERSE_FSM_STATES.BUFFERING ||
          this.fsmState === REVERSE_FSM_STATES.RECOVERING
        ) {
          const wantPlay = this.desiredPlaying && !this.userPaused;
          this.transition(
            wantPlay ? REVERSE_FSM_STATES.PLAYING : REVERSE_FSM_STATES.PAUSED,
            'worker_ready'
          );
          if (wantPlay) {
            this.mainPort?.postMessage({ type: 'resume' });
          }
        }
        if (!this.userPaused && !document.hidden && this.rafId === null) {
          this._startTier1Raf();
        }
        this.uiSync?.sync(this.playheadSec, !this.userPaused, true);
        this._syncBadge();
        this._updateDiag();
        break;

      case 'quality-switch-start':
        this.qualitySwitching = true;
        this.buffering = true;
        this._clearNudgeState(true);
        this._flushTopLevelAudio(null, 'quality_switch_start');
        this._stopTier1Loop();
        this.transition(REVERSE_FSM_STATES.QUALITY_SWITCHING, 'worker_quality_switch_start');
        this.recorder?.log('worker_event', 'abr_reconfig', { phase: 'start' });
        this._syncBadge();
        this._updateDiag();
        this._scheduleSwitchResumeWait();
        break;

      case 'quality-switch-ready':
        this._clearSwitchWait();
        this.qualitySwitching = false;
        this.buffering = false;
        this._lastFramePresentedAt = performance.now();
        if (
          Number.isFinite(msg.ptsSec) &&
          !this.userPaused &&
          this.fsmState !== REVERSE_FSM_STATES.PAUSED
        ) {
          this.playheadSec = msg.ptsSec;
        }
        if (msg.decodedWidth || msg.width) {
          this.decodedWidth = msg.decodedWidth || msg.width;
        }
        if (msg.decodedHeight || msg.height) {
          this.decodedHeight = msg.decodedHeight || msg.height;
        }
        if (msg.sourceWidth) {
          this.sourceWidth = msg.sourceWidth;
        }
        if (msg.sourceHeight) {
          this.sourceHeight = msg.sourceHeight;
        }
        if (msg.colorMatrix) {
          this.colorMatrix = msg.colorMatrix;
        }
        if (msg.decodePath) {
          this.decodePath = msg.decodePath;
        }
        if (this.decodedWidth > 0 && this.decodedHeight > 0) {
          this._syncOverlayBackingSize(this.decodedWidth, this.decodedHeight);
        }
        this.recorder?.log('worker_event', 'abr_reconfig', {
          phase: 'ready',
          decodedW: this.decodedWidth,
          decodedH: this.decodedHeight,
        });
        if (!this.userPaused && !this._isAtStart) {
          this.transition(REVERSE_FSM_STATES.PLAYING, 'quality_switch_ready');
          if (!document.hidden) {
            this._startTier1Raf();
          }
        }
        this.uiSync?.sync(this.playheadSec, !this.userPaused, true);
        this._syncBadge();
        this._updateDiag();
        break;

      case 'buffering': {
        const nextBuf = Boolean(msg.buffering);
        if (this.buffering !== nextBuf) {
          this.buffering = nextBuf;
          if (nextBuf) {
            this._flushTopLevelAudio(null, 'buffering');
            this.recorder?.log('worker_event', 'gop_starvation', {
              ptsSec: Number((this.playheadSec || 0).toFixed(3)),
            });
            if (!this.userPaused && this.fsmState === REVERSE_FSM_STATES.PLAYING) {
              this.transition(REVERSE_FSM_STATES.BUFFERING, 'worker_buffering');
            }
          } else if (!this.userPaused && this.fsmState === REVERSE_FSM_STATES.BUFFERING) {
            this._lastFramePresentedAt = performance.now();
            this.transition(REVERSE_FSM_STATES.PLAYING, 'worker_buffering_end');
          }
          this._syncBadge();
          this._updateDiag();
        }
        break;
      }

      case 'audio-flush':
        if (Number.isFinite(msg.seekEpoch) && msg.seekEpoch < this._seekEpoch) {
          return;
        }
        this._awaitingAudioFlush = false;
        this._flushTopLevelAudio(msg.epoch, 'worker_audio_flush');
        break;

      case 'audio-block':
        this.decodedAudioBlocks += 1;
        if (Number.isFinite(msg.epoch) && msg.sampleRate) {
          this._scheduleAudioBlock(msg);
        }
        break;

      case 'frame': {
        if (Number.isFinite(msg.seekEpoch) && msg.seekEpoch < this._seekEpoch) {
          msg.bitmap?.close?.();
          return;
        }
        if (this.userPaused || this.fsmState === REVERSE_FSM_STATES.PAUSED) {
          msg.bitmap?.close?.();
          return;
        }
        const nowFrame = performance.now();
        if (
          this.fsmState === REVERSE_FSM_STATES.PLAYING &&
          this._lastFramePresentedAt > 0 &&
          nowFrame - this._lastFramePresentedAt > 150
        ) {
          this.recorder?.log('anomaly', 'frame_stall', {
            gapMs: Number((nowFrame - this._lastFramePresentedAt).toFixed(1)),
            ptsSec: Number((msg.ptsSec ?? this.playheadSec).toFixed(3)),
          });
        }
        this._lastFramePresentedAt = nowFrame;
        if (msg.width > 0 && msg.height > 0) {
          this.decodedWidth = msg.width;
          this.decodedHeight = msg.height;
          this._syncOverlayBackingSize(msg.width, msg.height);
        }
        if (msg.bitmap) {
          if (this._bitmapCtx) {
            this._bitmapCtx.transferFromImageBitmap(msg.bitmap);
          } else {
            msg.bitmap.close?.();
          }
        }
        if (
          this.fsmState === REVERSE_FSM_STATES.ENTERING ||
          this.fsmState === REVERSE_FSM_STATES.SEEKING ||
          this.fsmState === REVERSE_FSM_STATES.BUFFERING
        ) {
          if (this.desiredPlaying && !this.userPaused) {
            this.transition(REVERSE_FSM_STATES.PLAYING, 'first_frame');
          }
        }
        if (Number.isFinite(msg.ptsSec)) {
          this.playheadSec = msg.ptsSec;
          this.uiSync?.sync(msg.ptsSec, !this.userPaused && !this.qualitySwitching);
        }
        break;
      }

      case 'telemetry':
        if (msg.stats) {
          this.tier1Stats = msg.stats;
          if (msg.stats.audioTrackCaptured) {
            this.audioTrackCaptured = true;
          }
          if (msg.stats.audioCodec) {
            this.audioCodec = msg.stats.audioCodec;
          }
          if (msg.stats.audioError) {
            this.audioError = msg.stats.audioError;
          }
          if (
            Number.isFinite(msg.stats.ptsSec) &&
            !this.userPaused &&
            this.fsmState !== REVERSE_FSM_STATES.PAUSED
          ) {
            this.playheadSec = msg.stats.ptsSec;
          }
          if (
            this.pendingNudge &&
            Number.isFinite(msg.stats.bufferEarliest) &&
            msg.stats.bufferEarliest < this.lastEarliestBufferedSec - 0.1
          ) {
            this._clearNudgeState(false);
          }
          this._updateDiag();
        }
        break;

      case 'need-earlier-history':
        this._handleNeedEarlierHistory(msg.targetTimeSec, msg.earliestBufferedSec);
        break;

      case 'reach-start': {
        const stopPts = Number.isFinite(msg.ptsSec) ? Math.max(0, msg.ptsSec) : 0;
        this.playheadSec = stopPts;
        this._isAtStart = true;
        this.userPaused = true;
        this.desiredPlaying = false;
        this.buffering = false;
        this._clearNudgeState(true);
        this._flushTopLevelAudio(null, 'reach_start');
        if (this.tier1Stats) {
          this.tier1Stats.ptsSec = stopPts;
        }
        this._stopTier1Loop();
        this.transition(REVERSE_FSM_STATES.PAUSED, 'reach_start');
        this.recorder?.log('worker_event', 'reach_start', { ptsSec: stopPts });
        this._syncVideoCurrentTime(stopPts);
        this.uiSync?.sync(stopPts, false, true);
        this._syncBadge();
        this._updateDiag();
        break;
      }

      case 'fallback': {
        const pts = Number.isFinite(msg.ptsSec) ? msg.ptsSec : this.playheadSec;
        const reason = msg.reason || FALLBACK_REASONS.DECODER_ERROR;
        this.playheadSec = pts;
        this.recorder?.log('worker_event', reason, { detail: msg.detail || null, ptsSec: pts });
        const recoverable =
          reason === FALLBACK_REASONS.WEBGL_CONTEXT_LOST ||
          reason === FALLBACK_REASONS.DECODER_ERROR;
        if (
          recoverable &&
          this._workerRespawns < REVERSE_DEFAULTS.maxWorkerRespawns &&
          this.fsmState !== REVERSE_FSM_STATES.IDLE_FORWARD
        ) {
          this._triggerRecovery(reason);
          break;
        }
        this._teardownTier1Session();
        this._enterTier2(this.speed, reason);
        break;
      }
    }
  }

  _getSeekableStartSec() {
    try {
      const sk = this.video.seekable;
      if (sk && sk.length > 0) {
        const s = sk.start(0);
        if (Number.isFinite(s) && s >= 0) {
          return s;
        }
      }
    } catch {
      // ignore
    }
    return 0;
  }

  _handleNeedEarlierHistory(targetTimeSec, earliestBufferedSec) {
    if (
      this.qualitySwitching ||
      (this.mode !== REVERSE_MODES.TIER1_PLAYING && this.mode !== REVERSE_MODES.TIER1_STARTING)
    ) {
      return;
    }
    if (!Number.isFinite(earliestBufferedSec) || earliestBufferedSec <= 0.1) {
      return;
    }

    const seekableStart = this._getSeekableStartSec();
    if (earliestBufferedSec <= seekableStart + 0.15) {
      this.mainPort?.postMessage({ type: 'history-exhausted' });
      return;
    }

    // Strict single-flight serialization: never issue a second currentTime seek
    // while an earlier backward fetch nudge is still in flight (aborts downloads).
    if (this.pendingNudge) {
      return;
    }

    const now = performance.now();
    if (now - this.lastNudgeAt < REVERSE_DEFAULTS.nudgeCooldownMs) {
      return;
    }

    if (earliestBufferedSec < this.lastEarliestBufferedSec - 0.1) {
      this.noProgressNudges = 0;
    } else if (this.lastEarliestBufferedSec !== Infinity && (this.video.readyState ?? 4) >= 3) {
      this.noProgressNudges += 1;
    }

    if (this.noProgressNudges >= REVERSE_DEFAULTS.maxNoProgressNudges) {
      const pts = this.playheadSec;
      this._teardownTier1Session();
      this.playheadSec = pts;
      this._enterTier2(this.speed, FALLBACK_REASONS.HISTORY_EXHAUSTED);
      return;
    }

    this.lastEarliestBufferedSec = earliestBufferedSec;
    this.lastNudgeAt = now;

    const nudgeTo = Math.max(
      seekableStart,
      Number.isFinite(targetTimeSec)
        ? targetTimeSec
        : earliestBufferedSec - REVERSE_DEFAULTS.nudgeStepSec
    );

    if (Math.abs((this.video.currentTime ?? 0) - nudgeTo) < 0.01) {
      this.pendingNudge = false;
      this._updateDiag();
      return;
    }

    this.pendingNudge = true;

    const onSeekSettled = () => {
      if (this._nudgeSeekHandler) {
        this.video.removeEventListener?.('seeked', this._nudgeSeekHandler);
        this._nudgeSeekHandler = null;
      }
      if (this.nudgeTimeoutTimer !== null) {
        clearTimeout(this.nudgeTimeoutTimer);
        this.nudgeTimeoutTimer = null;
      }
      this.pendingNudge = false;
      this._updateDiag();
    };
    this._nudgeSeekHandler = onSeekSettled;
    this.video.addEventListener?.('seeked', onSeekSettled, { once: true });

    try {
      this.video.currentTime = nudgeTo;
    } catch {
      this._clearNudgeState(false);
      return;
    }

    if (this.nudgeTimeoutTimer !== null) {
      clearTimeout(this.nudgeTimeoutTimer);
    }
    this.nudgeTimeoutTimer = setTimeout(() => {
      this.nudgeTimeoutTimer = null;
      if (!this.pendingNudge) {
        return;
      }
      if (this._nudgeSeekHandler) {
        this.video.removeEventListener?.('seeked', this._nudgeSeekHandler);
        this._nudgeSeekHandler = null;
      }
      this.pendingNudge = false;
      if ((this.video.readyState ?? 4) >= 3) {
        this.noProgressNudges += 1;
        if (this.noProgressNudges >= REVERSE_DEFAULTS.maxNoProgressNudges) {
          const pts = this.playheadSec;
          this._teardownTier1Session();
          this.playheadSec = pts;
          this._enterTier2(this.speed, FALLBACK_REASONS.HISTORY_EXHAUSTED);
        }
      }
      this._updateDiag();
    }, REVERSE_DEFAULTS.nudgeTimeoutMs);
    this._updateDiag();
  }

  _clearNudgeState(resetHistory = false) {
    this.pendingNudge = false;
    this.noProgressNudges = 0;
    if (resetHistory) {
      this.lastEarliestBufferedSec = Infinity;
      this.lastNudgeAt = -Infinity;
    }
    if (this._nudgeSeekHandler) {
      this.video.removeEventListener?.('seeked', this._nudgeSeekHandler);
      this._nudgeSeekHandler = null;
    }
    if (this.nudgeTimeoutTimer !== null) {
      clearTimeout(this.nudgeTimeoutTimer);
      this.nudgeTimeoutTimer = null;
    }
  }

  _startWatchdog() {
    if (this._watchdogTimer !== null || this._destroyed) {
      return;
    }
    this._watchdogTimer = setInterval(
      () => this._runWatchdogTick(),
      REVERSE_DEFAULTS.watchdogIntervalMs
    );
  }

  _stopWatchdog() {
    if (this._watchdogTimer !== null) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  _runWatchdogTick() {
    if (
      this._destroyed ||
      this.fsmState === REVERSE_FSM_STATES.IDLE_FORWARD ||
      this.fsmState === REVERSE_FSM_STATES.PAUSED ||
      this.fsmState === REVERSE_FSM_STATES.TIER2_PAUSED
    ) {
      this._stopWatchdog();
      return;
    }
    const now = performance.now();
    const ageMs = now - this.stateEnteredAt;
    const hidden = typeof document !== 'undefined' && Boolean(document.hidden);

    // Send periodic ping heartbeat to Tier 1 worker
    if (this.mainPort && now - this._lastHeartbeatSentAt >= REVERSE_DEFAULTS.heartbeatIntervalMs) {
      this._lastHeartbeatSentAt = now;
      this._pingSeq += 1;
      try {
        this.mainPort.postMessage({ type: 'ping', pingId: this._pingSeq });
      } catch {
        this._triggerRecovery('port_post_failed');
        return;
      }
    }

    // Heartbeat timeout -> self-healing respawn
    if (
      this.mainPort &&
      !hidden &&
      this._lastHeartbeatAckAt > 0 &&
      now - this._lastHeartbeatAckAt > REVERSE_DEFAULTS.heartbeatTimeoutMs &&
      this.fsmState !== REVERSE_FSM_STATES.QUALITY_SWITCHING
    ) {
      this.recorder?.log('worker_event', 'heartbeat_timeout', {
        sinceAckMs: Number((now - this._lastHeartbeatAckAt).toFixed(0)),
        fsmState: this.fsmState,
      });
      this._triggerRecovery('heartbeat_timeout');
      return;
    }

    // Universal stuck-state watchdog
    if (this.fsmState === REVERSE_FSM_STATES.ENTERING && ageMs > REVERSE_DEFAULTS.entryWatchdogMs) {
      this.recorder?.log('anomaly', 'watchdog_entry_timeout', { ageMs: Math.round(ageMs) });
      if (this.mainPort) {
        if (
          Number.isFinite(this.tier1Stats?.bufferEarliest) &&
          this.tier1Stats.bufferEarliest > this.playheadSec + 0.1
        ) {
          this._handleNeedEarlierHistory(
            Math.max(0, this.playheadSec - 2),
            this.tier1Stats.bufferEarliest
          );
        }
        if (ageMs > REVERSE_DEFAULTS.entryWatchdogMs * 1.6) {
          this._triggerRecovery('entry_timeout');
        }
      } else {
        this._teardownTier1Session();
        this._enterTier2(this.speed, FALLBACK_REASONS.WORKER_UNAVAILABLE);
      }
      return;
    }

    if (
      this.fsmState === REVERSE_FSM_STATES.SEEKING &&
      ageMs > REVERSE_DEFAULTS.seekStateWatchdogMs
    ) {
      this.recorder?.log('anomaly', 'watchdog_seek_timeout', { ageMs: Math.round(ageMs) });
      this._triggerRecovery('seek_timeout');
      return;
    }

    if (
      this.fsmState === REVERSE_FSM_STATES.QUALITY_SWITCHING &&
      ageMs > REVERSE_DEFAULTS.qualitySwitchWatchdogMs
    ) {
      this.recorder?.log('anomaly', 'watchdog_quality_switch_timeout', {
        ageMs: Math.round(ageMs),
        readyState: this.video?.readyState ?? 0,
      });
      this.qualitySwitching = false;
      this.buffering = false;
      if (this.mainPort) {
        this.mainPort.postMessage({ type: 'resume-after-switch' });
        this.transition(REVERSE_FSM_STATES.PLAYING, 'watchdog_quality_resume');
        if (!hidden && !this.userPaused) {
          this._startTier1Raf();
        }
      } else {
        this._triggerRecovery('quality_switch_timeout');
      }
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (
      this.fsmState === REVERSE_FSM_STATES.BUFFERING &&
      ageMs > REVERSE_DEFAULTS.bufferingKickMs
    ) {
      const covStart = this.tier1Stats?.bufferEarliest;
      const covEnd = this.tier1Stats?.bufferLatest;
      if (
        this.mainPort &&
        Number.isFinite(covStart) &&
        Number.isFinite(covEnd) &&
        this.playheadSec >= covStart &&
        this.playheadSec <= covEnd
      ) {
        this.recorder?.log('anomaly', 'watchdog_buffering_rekick', { ageMs: Math.round(ageMs) });
        this.mainPort.postMessage({ type: 'resume' });
        this.stateEnteredAt = now;
      }
      return;
    }

    if (
      this.fsmState === REVERSE_FSM_STATES.PLAYING &&
      !hidden &&
      !this.userPaused &&
      this._lastFramePresentedAt > 0 &&
      now - this._lastFramePresentedAt > REVERSE_DEFAULTS.playingStallMs
    ) {
      this.recorder?.log('anomaly', 'watchdog_playing_stall', {
        stallMs: Math.round(now - this._lastFramePresentedAt),
      });
      this._triggerRecovery('playing_stall');
      return;
    }

    // Audio silence anomaly watchdog
    if (
      this.fsmState === REVERSE_FSM_STATES.PLAYING &&
      !hidden &&
      !this.userPaused &&
      !this.savedMuted &&
      this.userVolume > 0.01 &&
      this._wantsReverseAudio(this.speed)
    ) {
      const q = this._getAudioQueuedSec();
      if (q < 0.01) {
        if (this._audioSilenceSinceMs === 0) {
          this._audioSilenceSinceMs = now;
        } else if (now - this._audioSilenceSinceMs > REVERSE_DEFAULTS.audioSilenceAnomalyMs) {
          this.recorder?.log('audio_event', 'audio_silence_anomaly', {
            silenceMs: Math.round(now - this._audioSilenceSinceMs),
            ctxState: this._audioCtx?.state || 'closed',
            gainValue: this._gainNode?.gain?.value ?? 0,
          });
          this._audioSilenceSinceMs = now;
          this._ensureTopLevelAudio();
          this.mainPort?.postMessage({ type: 'resume' });
        }
      } else {
        this._audioSilenceSinceMs = 0;
      }
    }
  }

  _triggerRecovery(reason) {
    if (this._destroyed || this.fsmState === REVERSE_FSM_STATES.IDLE_FORWARD) {
      return;
    }
    const resumeSpeed = this.speed < 0 ? this.speed : -1.0;
    const resumePts = this.playheadSec;
    this._workerRespawns += 1;
    this.recorder?.log('worker_event', 'worker_respawn', {
      reason,
      attempt: this._workerRespawns,
      maxRespawns: REVERSE_DEFAULTS.maxWorkerRespawns,
      ptsSec: Number((resumePts || 0).toFixed(3)),
    });

    this.transition(REVERSE_FSM_STATES.RECOVERING, `recover_${reason}`, {
      attempt: this._workerRespawns,
    });
    this._teardownTier1Session();
    this.playheadSec = resumePts;
    this.speed = resumeSpeed;

    if (this._workerRespawns > REVERSE_DEFAULTS.maxWorkerRespawns) {
      this._enterTier2(resumeSpeed, FALLBACK_REASONS.DECODER_ERROR);
      return;
    }

    const tap = typeof window !== 'undefined' ? window.__vscMseTap : null;
    const sourceId = tap?.getSourceIdForVideo?.(this.video) || null;
    if (sourceId && !this.video.mediaKeys && !tap?.hasDrm?.(this.video)) {
      this.desiredPlaying = !this.userPaused;
      this._startTier1Session(sourceId, resumeSpeed);
    } else {
      this._enterTier2(resumeSpeed, FALLBACK_REASONS.WORKER_UNAVAILABLE);
    }
    this._syncBadge();
    this._updateDiag();
  }

  _enterTier2(speed, reason) {
    this._suspendTopLevelAudio();
    this.fallbackReason = reason;
    this.transition(REVERSE_FSM_STATES.TIER2_PLAYING, `enter_tier2_${reason}`, { reason });
    this._writeNativeMuted(true);
    this._pauseNativeVideo();
    this.seekFallback.start(speed, this.playheadSec);
    this._lastFramePresentedAt = performance.now();
    this._syncBadge();
    this._updateDiag();
  }

  _createOverlayCanvas() {
    this._removeOverlayCanvas();
    const parent = this.video.parentElement || this.video.parentNode;
    if (!parent || typeof parent.appendChild !== 'function') {
      return null;
    }
    const canvas = this.video.ownerDocument.createElement('canvas');
    canvas.className = 'vsc-reverse-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const videoZ = getComputedStyle(this.video).zIndex;
    const zIndex = videoZ && videoZ !== 'auto' ? videoZ : 'auto';
    canvas.style.cssText = `position:absolute;pointer-events:none;background:#000;margin:0;padding:0;border:0;z-index:${zIndex};`;

    // Insert immediately after <video> so sibling player controls, captions, and <vsc-controller> stay on top.
    if (this.video.nextSibling) {
      parent.insertBefore(canvas, this.video.nextSibling);
    } else {
      parent.appendChild(canvas);
    }
    this.overlayCanvas = canvas;
    return canvas;
  }

  _syncOverlayGeometry() {
    const parent = this.video.parentElement || this.video.parentNode;
    if (!this.overlayCanvas || !parent) {
      return { width: this.video.clientWidth || 640, height: this.video.clientHeight || 360 };
    }
    const videoRect = this.video.getBoundingClientRect();
    const offsetParent =
      this.overlayCanvas.offsetParent || this.video.parentElement || parent.host || null;
    let top = 0;
    let left = 0;
    if (offsetParent && typeof offsetParent.getBoundingClientRect === 'function') {
      const parentRect = offsetParent.getBoundingClientRect();
      top =
        videoRect.top -
        parentRect.top -
        (offsetParent.clientTop || 0) +
        (offsetParent.scrollTop || 0);
      left =
        videoRect.left -
        parentRect.left -
        (offsetParent.clientLeft || 0) +
        (offsetParent.scrollLeft || 0);
    }
    const width = Math.max(0, videoRect.width);
    const height = Math.max(0, videoRect.height);

    this.overlayCanvas.style.top = `${top}px`;
    this.overlayCanvas.style.left = `${left}px`;
    this.overlayCanvas.style.width = `${width}px`;
    this.overlayCanvas.style.height = `${height}px`;

    const videoStyle = getComputedStyle(this.video);
    this.overlayCanvas.style.borderRadius = videoStyle.borderRadius;
    this.overlayCanvas.style.clipPath = videoStyle.clipPath;

    return { width, height };
  }

  _installMutedInterceptor() {
    if (this._mutedIntercepted || typeof HTMLMediaElement === 'undefined') {
      return;
    }
    const protoDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');
    const ownDesc = Object.getOwnPropertyDescriptor(this.video, 'muted');
    if (!protoDesc?.set || !protoDesc?.get || (ownDesc && !ownDesc.configurable)) {
      return;
    }
    this._savedMutedOwnDesc = ownDesc || null;
    const self = this;
    try {
      Object.defineProperty(this.video, 'muted', {
        configurable: true,
        enumerable: protoDesc.enumerable ?? true,
        get() {
          return protoDesc.get.call(this);
        },
        set(val) {
          if (!self._writingMuted) {
            self.savedMuted = Boolean(val);
            self._syncTopLevelAudioGain('muted_interceptor');
            self._updateDiag();
            self._writingMuted = true;
            self.engineActionDepth += 1;
            self._lastEngineActionAt = performance.now();
            try {
              protoDesc.set.call(this, true);
            } finally {
              self.engineActionDepth = Math.max(0, self.engineActionDepth - 1);
              self._writingMuted = false;
            }
            return;
          }
          protoDesc.set.call(this, Boolean(val));
        },
      });
      this._mutedIntercepted = true;
    } catch {
      this._mutedIntercepted = false;
    }
  }

  _removeMutedInterceptor() {
    if (!this._mutedIntercepted) {
      return;
    }
    this._mutedIntercepted = false;
    try {
      if (this._savedMutedOwnDesc) {
        Object.defineProperty(this.video, 'muted', this._savedMutedOwnDesc);
      } else {
        delete this.video.muted;
      }
    } catch {
      // ignore
    }
    this._savedMutedOwnDesc = null;
  }

  _attachOverlayObservers() {
    this._detachOverlayObservers();
    const sendResize = () => {
      if (!this.overlayCanvas || !this.mainPort) {
        return;
      }
      const rect = this._syncOverlayGeometry();
      const dpr = window.devicePixelRatio || 1;
      const viewportW = Math.max(1, Math.round(rect.width));
      const viewportH = Math.max(1, Math.round(rect.height));
      if (this.decodedWidth > 0 && this.decodedHeight > 0) {
        this._syncOverlayBackingSize(this.decodedWidth, this.decodedHeight);
      } else {
        const pxW = Math.max(1, Math.round(viewportW * dpr));
        const pxH = Math.max(1, Math.round(viewportH * dpr));
        if (this.overlayCanvas.width !== pxW || this.overlayCanvas.height !== pxH) {
          this.overlayCanvas.width = pxW;
          this.overlayCanvas.height = pxH;
        }
      }
      const videoFit = getComputedStyle(this.video).objectFit || 'contain';
      this.mainPort.postMessage({
        type: 'resize',
        viewportW,
        viewportH,
        dpr,
        videoFit,
      });
    };

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(sendResize);
      this.resizeObserver.observe(this.video);
      if (this.video.parentElement) {
        this.resizeObserver.observe(this.video.parentElement);
      }
    }
    this._resizeHandler = sendResize;
    this._fullscreenHandler = sendResize;
    this._volumeChangeHandler = () => {
      if (this._writingMuted || this.engineActionDepth > 0) {
        return;
      }
      if (Number.isFinite(this.video.volume)) {
        this.userVolume = Math.max(0, Math.min(1, this.video.volume));
      }
      this._syncTopLevelAudioGain('volumechange');
      this._updateDiag();
    };
    this._installMutedInterceptor();
    window.addEventListener('resize', this._resizeHandler, { passive: true });
    document.addEventListener('fullscreenchange', this._fullscreenHandler);
    this.video.addEventListener('volumechange', this._volumeChangeHandler);
  }

  _detachOverlayObservers() {
    this._removeMutedInterceptor();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this._resizeHandler) {
      window.removeEventListener('resize', this._resizeHandler);
      this._resizeHandler = null;
    }
    if (this._fullscreenHandler) {
      document.removeEventListener('fullscreenchange', this._fullscreenHandler);
      this._fullscreenHandler = null;
    }
    if (this._volumeChangeHandler) {
      this.video.removeEventListener('volumechange', this._volumeChangeHandler);
      this._volumeChangeHandler = null;
    }
  }

  _removeOverlayCanvas() {
    this._bitmapCtx = null;
    if (this.overlayCanvas) {
      this.overlayCanvas.remove();
      this.overlayCanvas = null;
    }
  }

  _startTier1Raf() {
    this._stopTier1Loop();
    const tick = (nowMs) => {
      const alive =
        !this._destroyed &&
        Boolean(this.mainPort) &&
        !this.userPaused &&
        (this.fsmState === REVERSE_FSM_STATES.PLAYING ||
          this.fsmState === REVERSE_FSM_STATES.ENTERING ||
          this.fsmState === REVERSE_FSM_STATES.SEEKING ||
          this.fsmState === REVERSE_FSM_STATES.BUFFERING ||
          this.fsmState === REVERSE_FSM_STATES.RECOVERING);
      if (!alive) {
        this.rafId = null;
        return;
      }
      if (nowMs - this._lastAudioAnchorSentAt >= 60) {
        const anchor = this._getCurrentAudioAnchor();
        if (anchor) {
          this.mainPort.postMessage({ type: 'audio-anchor', ...anchor });
          this._lastAudioAnchorSentAt = nowMs;
        }
      }
      if (nowMs - this._lastHeartbeatSentAt >= REVERSE_DEFAULTS.heartbeatIntervalMs) {
        this._lastHeartbeatSentAt = nowMs;
        this._pingSeq += 1;
        this.mainPort.postMessage({ type: 'ping', pingId: this._pingSeq });
      }
      this.mainPort.postMessage({ type: 'tick', nowMs });
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _stopTier1Loop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _hideTier1OverlayAndPause() {
    this._teardownTier1Session();
  }

  _teardownTier1Session() {
    this._stopTier1Loop();
    this._clearNudgeState(true);
    this._clearSwitchWait();
    if (this._sessionReadyTimer !== null) {
      clearTimeout(this._sessionReadyTimer);
      this._sessionReadyTimer = null;
    }
    this._flushTopLevelAudio();
    this._detachOverlayObservers();
    this._removeOverlayCanvas();
    this.tier1Stats = null;
    this.qualitySwitching = false;
    this._awaitingAudioFlush = false;
    this._audioEpoch = 0;

    if (this._windowMessageHandler) {
      window.removeEventListener('message', this._windowMessageHandler);
      this._windowMessageHandler = null;
    }

    if (this.sourceId && typeof window !== 'undefined' && window.__vscMseTap?.detachPort) {
      window.__vscMseTap.detachPort(this.sourceId);
    }

    if (this.mainPort) {
      try {
        this.mainPort.postMessage({ type: 'destroy' });
        this.mainPort.close();
      } catch {
        // ignore closed port
      }
      this.mainPort = null;
    }

    if (this.sessionRequestId) {
      window.postMessage(
        {
          channel: MESSAGE_CHANNELS.MAIN_BRIDGE,
          type: BRIDGE_MESSAGE_TYPES.DESTROY_SESSION,
          requestId: this.sessionRequestId,
        },
        '*'
      );
      this.sessionRequestId = null;
    }
    this.sourceId = null;
    this.tier1Ready = false;
  }

  _attachVisibilityListener() {
    if (this._visibilityAttached) {
      return;
    }
    this._visibilityAttached = true;
    document.addEventListener('visibilitychange', this._visibilityHandler);
  }

  _detachVisibilityListener() {
    if (!this._visibilityAttached) {
      return;
    }
    this._visibilityAttached = false;
    document.removeEventListener('visibilitychange', this._visibilityHandler);
  }

  _onVisibilityChange() {
    const hidden = Boolean(document.hidden);
    if (this.mode === REVERSE_MODES.TIER2_PLAYING || this.mode === REVERSE_MODES.TIER2_PAUSED) {
      this.seekFallback.handleVisibilityChange(hidden);
    }
    if (this.mainPort) {
      this.mainPort.postMessage({ type: 'tab-hidden', hidden });
      if (hidden) {
        this._stopTier1Loop();
      } else if (
        (this.mode === REVERSE_MODES.TIER1_PLAYING || this.mode === REVERSE_MODES.TIER1_STARTING) &&
        !this.userPaused
      ) {
        this._startTier1Raf();
      }
    }
  }

  _ensureOverlayParent() {
    return this.video.parentElement || this.video.parentNode || null;
  }

  _showSkipHud(label) {
    const parent = this._ensureOverlayParent();
    const doc = this.video?.ownerDocument;
    if (!parent || !doc || !label) {
      return;
    }
    if (!this._hudEl) {
      const el = doc.createElement('div');
      el.className = 'vsc-reverse-skip-hud';
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText =
        'position:absolute;top:16%;left:50%;transform:translateX(-50%);padding:6px 14px;border-radius:999px;background:rgba(15,15,15,0.78);color:#ffab91;font:600 14px/1.2 system-ui,-apple-system,sans-serif;letter-spacing:0.02em;pointer-events:none;z-index:9999998;backdrop-filter:blur(4px);box-shadow:0 2px 10px rgba(0,0,0,0.4);transition:opacity 180ms ease;';
      parent.appendChild(el);
      this._hudEl = el;
    }
    this._hudEl.textContent = label;
    this._hudEl.style.opacity = '1';
    if (this._hudTimer !== null) {
      clearTimeout(this._hudTimer);
    }
    this._hudTimer = setTimeout(() => {
      this._hudTimer = null;
      if (this._hudEl) {
        this._hudEl.style.opacity = '0';
      }
    }, 650);
  }

  _showPauseBezel(paused) {
    const parent = this._ensureOverlayParent();
    const doc = this.video?.ownerDocument;
    if (!parent || !doc) {
      return;
    }
    if (!this._bezelEl) {
      const el = doc.createElement('div');
      el.className = 'vsc-reverse-pause-bezel';
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText =
        'position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:56px;height:56px;border-radius:50%;background:rgba(15,15,15,0.62);color:#fff;font:600 22px/56px system-ui,sans-serif;text-align:center;pointer-events:none;z-index:9999997;transition:opacity 220ms ease;';
      parent.appendChild(el);
      this._bezelEl = el;
    }
    this._bezelEl.textContent = paused ? '❚❚' : '◀';
    this._bezelEl.style.opacity = '0.92';
    if (this._bezelTimer !== null) {
      clearTimeout(this._bezelTimer);
    }
    this._bezelTimer = setTimeout(() => {
      this._bezelTimer = null;
      if (this._bezelEl) {
        this._bezelEl.style.opacity = '0';
      }
    }, 450);
  }

  _updateDebugHud(telemetry) {
    const recording = Boolean(this.recorder?.isRecording());
    const show =
      Boolean(this.config?.settings?.reverseDebugHud) &&
      (this.fsmState !== REVERSE_FSM_STATES.IDLE_FORWARD || recording);
    if (!show) {
      if (this._hudTickTimer !== null) {
        clearInterval(this._hudTickTimer);
        this._hudTickTimer = null;
      }
      if (this._debugHudEl) {
        this._debugHudEl.remove?.();
        this._debugHudEl = null;
        this._debugHudTextEl = null;
        this._debugHudRecBtn = null;
        this._debugHudMarkBtn = null;
        this._debugHudMetaEl = null;
      }
      return;
    }
    const parent = this._ensureOverlayParent();
    const doc = this.video?.ownerDocument;
    if (!parent || !doc) {
      return;
    }
    if (!this._debugHudEl) {
      const styleId = 'vsc-reverse-debug-hud-style';
      if (doc.head && !doc.getElementById?.(styleId)) {
        const st = doc.createElement('style');
        st.id = styleId;
        st.textContent =
          '@keyframes vscRecPulse{0%,100%{opacity:1}50%{opacity:.35}}' +
          '.vsc-rec-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#ff5252;margin-right:4px;vertical-align:middle;animation:vscRecPulse 1s infinite;}';
        doc.head.appendChild(st);
      }
      const el = doc.createElement('div');
      el.className = 'vsc-reverse-debug-hud';
      el.style.cssText =
        'position:absolute;top:10px;right:10px;padding:6px 8px;border-radius:6px;background:rgba(0,0,0,0.78);color:#e0f2f1;font:11px/1.35 ui-monospace,Consolas,monospace;pointer-events:none;z-index:9999998;display:flex;flex-direction:column;gap:4px;border:1px solid rgba(255,255,255,0.12);';

      const textEl = doc.createElement('div');
      textEl.style.cssText = 'white-space:pre;pointer-events:none;';
      el.appendChild(textEl);

      const bar = doc.createElement('div');
      bar.style.cssText =
        'display:flex;align-items:center;gap:6px;pointer-events:none;margin-top:2px;';

      const recBtn = doc.createElement('button');
      recBtn.type = 'button';
      recBtn.className = 'vsc-debug-rec-btn';
      recBtn.style.cssText =
        'pointer-events:auto;cursor:pointer;border:1px solid rgba(255,255,255,0.22);background:rgba(30,30,30,0.92);color:#fff;font:600 10px/1 system-ui,sans-serif;padding:4px 7px;border-radius:4px;';
      recBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      recBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        if (this.recorder.isRecording()) {
          this.recorder.stop({ download: true });
        } else {
          this.recorder.start();
        }
        recBtn.blur?.();
        this._refreshDebugHudButtons();
      });

      const markBtn = doc.createElement('button');
      markBtn.type = 'button';
      markBtn.className = 'vsc-debug-mark-btn';
      markBtn.textContent = '⚑ Mark';
      markBtn.style.cssText =
        'pointer-events:auto;cursor:pointer;border:1px solid rgba(255,202,40,0.45);background:rgba(48,38,10,0.92);color:#ffe082;font:600 10px/1 system-ui,sans-serif;padding:4px 7px;border-radius:4px;display:none;';
      markBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      markBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        this.recorder.mark('user_hud_button');
        markBtn.blur?.();
        this._refreshDebugHudButtons();
      });

      const metaEl = doc.createElement('span');
      metaEl.style.cssText =
        'pointer-events:none;color:#b2dfdb;font:10px/1 ui-monospace,Consolas,monospace;';

      bar.appendChild(recBtn);
      bar.appendChild(markBtn);
      bar.appendChild(metaEl);
      el.appendChild(bar);
      parent.appendChild(el);

      this._debugHudEl = el;
      this._debugHudTextEl = textEl;
      this._debugHudRecBtn = recBtn;
      this._debugHudMarkBtn = markBtn;
      this._debugHudMetaEl = metaEl;
    }

    const dec = `${telemetry.decodedWidth || 0}×${telemetry.decodedHeight || 0}`;
    const src = `${telemetry.sourceWidth || 0}×${telemetry.sourceHeight || 0}`;
    const scale = Number(telemetry.scaleFactor || 1).toFixed(2);
    const aq = Number(telemetry.audioQueuedSec || 0).toFixed(2);
    this._debugHudTextEl.textContent =
      `[${this.fsmState}] T${telemetry.activeTier} ${telemetry.decodePath || 'n/a'} | ${dec} / ${src} (${scale}x)\n` +
      `${telemetry.colorMatrix || 'bt709'} | ${telemetry.fps || 0} fps | aq ${aq}s | ${telemetry.stallState}`;
    this._refreshDebugHudButtons();
  }

  _refreshDebugHudButtons() {
    const recording = Boolean(this.recorder?.isRecording());
    if (recording && this._hudTickTimer === null) {
      this._hudTickTimer = setInterval(() => this._refreshDebugHudButtons(), 250);
    } else if (!recording && this._hudTickTimer !== null) {
      clearInterval(this._hudTickTimer);
      this._hudTickTimer = null;
    }
    if (!this._debugHudRecBtn) {
      if (recording && this.config?.settings?.reverseDebugHud) {
        this._updateDebugHud(this.getTelemetry());
      }
      return;
    }
    if (recording) {
      const stats = this.recorder.getStats();
      const secs = Math.floor(stats.elapsedMs / 1000);
      const mm = String(Math.floor(secs / 60)).padStart(2, '0');
      const ss = String(secs % 60).padStart(2, '0');
      this._debugHudRecBtn.innerHTML = '<span class="vsc-rec-dot"></span>■ Stop &amp; Save';
      if (this._debugHudMarkBtn) {
        this._debugHudMarkBtn.style.display = 'inline-block';
      }
      if (this._debugHudMetaEl) {
        this._debugHudMetaEl.textContent = `${mm}:${ss} · ${stats.eventCount}`;
      }
    } else {
      this._debugHudRecBtn.textContent = '● Rec';
      if (this._debugHudMarkBtn) {
        this._debugHudMarkBtn.style.display = 'none';
      }
      if (this._debugHudMetaEl) {
        this._debugHudMetaEl.textContent = '';
      }
    }
  }

  _removeHudElements({ keepDebugIfRecording = false } = {}) {
    if (this._hudTimer !== null) {
      clearTimeout(this._hudTimer);
      this._hudTimer = null;
    }
    if (this._hudEl) {
      this._hudEl.remove?.();
      this._hudEl = null;
    }
    if (this._bezelTimer !== null) {
      clearTimeout(this._bezelTimer);
      this._bezelTimer = null;
    }
    if (this._bezelEl) {
      this._bezelEl.remove?.();
      this._bezelEl = null;
    }
    if (keepDebugIfRecording && this.recorder?.isRecording()) {
      return;
    }
    if (this._hudTickTimer !== null) {
      clearInterval(this._hudTickTimer);
      this._hudTickTimer = null;
    }
    if (this._debugHudEl) {
      this._debugHudEl.remove?.();
      this._debugHudEl = null;
      this._debugHudTextEl = null;
      this._debugHudRecBtn = null;
      this._debugHudMarkBtn = null;
      this._debugHudMetaEl = null;
    }
  }

  _syncBadge() {
    this.videoController?.actionHandler?.syncIndicator?.(this.video, this.speed);
  }
}

if (typeof window !== 'undefined') {
  window.VSC = window.VSC || {};
  window.VSC.ReverseController = ReverseController;
}
