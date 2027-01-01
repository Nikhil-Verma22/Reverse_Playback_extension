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
  MESSAGE_CHANNELS,
  REVERSE_DEFAULTS,
  REVERSE_MODES,
} from './constants.js';
import { SeekFallback } from './seek-fallback.js';
import { YouTubeUiSync } from './youtube-ui-sync.js';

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

    this.mode = REVERSE_MODES.INACTIVE;
    this.speed = 1.0;
    this.playheadSec = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    this.savedMuted = Boolean(video.muted);
    this.wasPlayingBeforeReverse = false;
    this.userPaused = false;
    this.buffering = false;
    this.qualitySwitching = false;
    this.fallbackReason = null;
    this.pendingNudge = false;

    // Tier 2 fallback engine
    this.seekFallback = new SeekFallback(video, {
      onTimeUpdate: (t) => {
        this.playheadSec = t;
        this.uiSync?.sync(t, !this.userPaused && !this.buffering);
      },
      onReachStart: () => {
        this.playheadSec = 0;
        this.mode = REVERSE_MODES.AT_START;
        this.userPaused = true;
        this.buffering = false;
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

    // Top-level AudioContext state (created/resumed synchronously on user gesture)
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
    this.tier1Ready = false;
    this.tier1Stats = null;
    this._windowMessageHandler = null;
    this._volumeChangeHandler = null;
    this._fullscreenHandler = null;
    this._resizeHandler = null;
    this._visibilityAttached = false;
    this._visibilityHandler = () => this._onVisibilityChange();

    this._destroyed = false;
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
    try {
      this.video.pause?.();
    } catch {
      // ignore
    }
  }

  _writeNativeMuted(muted) {
    this._writingMuted = true;
    try {
      this.video.muted = Boolean(muted);
    } finally {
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
    const enteringFromInactive = this.mode === REVERSE_MODES.INACTIVE;
    if (enteringFromInactive) {
      this.playheadSec = Number.isFinite(this.video.currentTime)
        ? Math.max(0, this.video.currentTime)
        : 0;
      this.wasPlayingBeforeReverse =
        (!this.video.paused || this.enginePausedNative) && !this.userPaused;
      this.savedMuted = Boolean(this.video.muted);
      this.userPaused = false;
      this.activeVideoKey = this._getVideoKey();
      this._attachVisibilityListener();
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
      this.mode = REVERSE_MODES.ZERO_STOP;
      this.buffering = false;
      this.uiSync?.sync(this.playheadSec, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    // Create/resume top-level AudioContext synchronously inside the user's
    // hotkey/click handler so Chrome and Brave autoplay policies unlock audio.
    if (this._wantsReverseAudio(targetSpeed)) {
      this._ensureTopLevelAudio();
      if (!enteringFromInactive && Math.abs(Math.abs(targetSpeed) - Math.abs(prevSpeed)) > 0.001) {
        this._flushTopLevelAudio();
      }
    } else {
      this._flushTopLevelAudio();
    }

    // Leaving zero-stop or entering negative playback: ensure muted & paused natively.
    this._writeNativeMuted(true);
    this._pauseNativeVideo();
    this.uiSync?.attach();
    this.uiSync?.sync(this.playheadSec, !this.userPaused, true);

    if (this.mode === REVERSE_MODES.TIER1_PLAYING || this.mode === REVERSE_MODES.TIER1_PAUSED) {
      this.mainPort?.postMessage({ type: 'set-speed', speed: targetSpeed });
      if (this.mode === REVERSE_MODES.TIER1_PAUSED && !this.userPaused && this.playheadSec > 0) {
        this.mode = REVERSE_MODES.TIER1_PLAYING;
        this.mainPort?.postMessage({ type: 'resume' });
        this._startTier1Raf();
      }
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER2_PLAYING || this.mode === REVERSE_MODES.TIER2_PAUSED) {
      this.seekFallback.setSpeed(targetSpeed);
      if (this.mode === REVERSE_MODES.TIER2_PAUSED && !this.userPaused && this.playheadSec > 0) {
        this.mode = REVERSE_MODES.TIER2_PLAYING;
        this.seekFallback.resume();
      }
      this._syncBadge();
      this._updateDiag();
      return;
    }

    // Starting from INACTIVE, ZERO_STOP, or AT_START
    if (this.playheadSec <= 0) {
      this.mode = REVERSE_MODES.AT_START;
      this.userPaused = true;
      this.uiSync?.sync(0, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.mainPort || this.sessionRequestId) {
      this._teardownTier1Session();
    }
    this.userPaused = false;
    this._startPreferredTier(targetSpeed);
    this._syncBadge();
    this._updateDiag();
  }

  /**
   * Exit reverse playback and return control to native positive playback.
   * @returns {{resumePos: number|null, wasPlaying: boolean}}
   */
  deactivate() {
    const resumePos = Number.isFinite(this.playheadSec) ? this.playheadSec : null;
    const wasPlaying =
      this.wasPlayingBeforeReverse && !this.userPaused && this.mode !== REVERSE_MODES.AT_START;
    const wasMuted = this.savedMuted;

    this.seekFallback.stop();
    this._hideTier1OverlayAndPause();
    this._closeTopLevelAudio();
    this._clearSwitchWait();
    this._clearSourceSwapWait();
    this._removeHudElements();
    this.uiSync?.restore();
    this._detachVisibilityListener();

    this._writeNativeMuted(wasMuted);
    this.mode = REVERSE_MODES.INACTIVE;
    this.speed = 1.0;
    this.userPaused = false;
    this.enginePausedNative = false;
    this.buffering = false;
    this.qualitySwitching = false;
    this._savedQualitySwitch = null;
    this.activeVideoKey = null;
    this.pendingNudge = false;
    this._awaitingAudioFlush = false;
    this._updateDiag();

    return { resumePos, wasPlaying };
  }

  /**
   * Toggle play/pause while in reverse or zero-stop mode.
   */
  togglePause() {
    if (this.mode === REVERSE_MODES.INACTIVE) {
      return;
    }
    if (this.mode === REVERSE_MODES.AT_START || this.mode === REVERSE_MODES.ZERO_STOP) {
      return;
    }

    if (this.mode === REVERSE_MODES.TIER1_STARTING) {
      this.userPaused = !this.userPaused;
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

    if (this.mode === REVERSE_MODES.TIER1_PLAYING) {
      this.userPaused = true;
      this.mode = REVERSE_MODES.TIER1_PAUSED;
      this._stopTier1Loop();
      this._flushTopLevelAudio();
      this.mainPort?.postMessage({ type: 'pause' });
      this._syncVideoCurrentTime(this.playheadSec);
      this._showPauseBezel(true);
      this.uiSync?.sync(this.playheadSec, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER1_PAUSED) {
      this.userPaused = false;
      this.mode = REVERSE_MODES.TIER1_PLAYING;
      if (this._wantsReverseAudio(this.speed)) {
        this._ensureTopLevelAudio();
      }
      this.mainPort?.postMessage({ type: 'resume' });
      this._startTier1Raf();
      this._showPauseBezel(false);
      this.uiSync?.sync(this.playheadSec, true, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER2_PLAYING) {
      this.userPaused = true;
      this.mode = REVERSE_MODES.TIER2_PAUSED;
      this.seekFallback.pause();
      this._syncVideoCurrentTime(this.playheadSec);
      this._showPauseBezel(true);
      this.uiSync?.sync(this.playheadSec, false, true);
      this._syncBadge();
      this._updateDiag();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER2_PAUSED) {
      this.userPaused = false;
      this.mode = REVERSE_MODES.TIER2_PLAYING;
      this.seekFallback.resume();
      this._showPauseBezel(false);
      this.uiSync?.sync(this.playheadSec, true, true);
      this._syncBadge();
      this._updateDiag();
    }
  }

  isPaused() {
    return (
      this.mode === REVERSE_MODES.ZERO_STOP ||
      this.mode === REVERSE_MODES.AT_START ||
      this.mode === REVERSE_MODES.TIER1_PAUSED ||
      this.mode === REVERSE_MODES.TIER2_PAUSED
    );
  }

  isBuffering() {
    return Boolean(this.buffering || this.qualitySwitching);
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

    if (this.mode === REVERSE_MODES.ZERO_STOP) {
      try {
        this.video.currentTime = clamped;
      } catch {
        // ignore mock/unloaded seek errors
      }
      return;
    }

    if (
      this.mode === REVERSE_MODES.TIER1_PLAYING ||
      this.mode === REVERSE_MODES.TIER1_PAUSED ||
      this.mode === REVERSE_MODES.TIER1_STARTING
    ) {
      this._clearNudgeState();
      this._flushTopLevelAudio();
      this._awaitingAudioFlush = true;
      this.mainPort?.postMessage({ type: 'seek', timeSec: clamped, seekEpoch: mySeekEpoch });
      this.uiSync?.sync(clamped, !this.userPaused && clamped > 0, true);
      if (clamped <= 0) {
        this.mode = REVERSE_MODES.AT_START;
        this.userPaused = true;
        this._stopTier1Loop();
        this._syncVideoCurrentTime(0);
        this._syncBadge();
      }
      this._updateDiag();
      return;
    }

    if (this.mode === REVERSE_MODES.AT_START && clamped > 0 && this.speed < 0) {
      if (this.mainPort || this.sessionRequestId) {
        this._teardownTier1Session();
      }
      this.userPaused = false;
      this._startPreferredTier(this.speed);
      this._syncBadge();
      return;
    }

    this.seekFallback.seekTo(clamped);
    if (clamped > 0 && this.mode === REVERSE_MODES.TIER2_PAUSED && !this.userPaused) {
      this.mode = REVERSE_MODES.TIER2_PLAYING;
    }
    this._syncBadge();
  }

  /**
   * Toggle the user's intended mute state (restored when exiting reverse).
   */
  toggleUserMute() {
    this.savedMuted = !this.savedMuted;
    if (this.mode === REVERSE_MODES.ZERO_STOP) {
      this.video.muted = this.savedMuted;
      return;
    }
    this._syncTopLevelAudioGain();
    this._updateDiag();
  }

  /**
   * Handle `emptied` / `loadstart`: distinguish a mid-stream MediaSource quality
   * reset on the same sourceId (pause & resume cleanly) from a full navigation.
   */
  handleMediaReset() {
    if (this.mode === REVERSE_MODES.INACTIVE) {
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
    this._syncBadge();
    this._updateDiag();

    this._clearSourceSwapWait();
    const attemptResume = () => {
      if (this._destroyed || this.mode === REVERSE_MODES.INACTIVE || !this._savedQualitySwitch) {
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
        if (saved && !this._destroyed && this.mode !== REVERSE_MODES.INACTIVE) {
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
    const wasActive = this.mode !== REVERSE_MODES.INACTIVE;
    const savedMuted = this.savedMuted;
    this._teardownTier1Session();
    this._closeTopLevelAudio();
    this._clearSwitchWait();
    this._clearSourceSwapWait();
    this._removeHudElements();
    this.seekFallback.stop();
    this.uiSync?.restore();
    this._detachVisibilityListener();

    this.mode = REVERSE_MODES.INACTIVE;
    this.speed = 1.0;
    this.userPaused = false;
    this.enginePausedNative = false;
    this.buffering = false;
    this.qualitySwitching = false;
    this._savedQualitySwitch = null;
    this.activeVideoKey = null;
    this.pendingNudge = false;
    this.fallbackReason = null;
    this.sourceWidth = 0;
    this.sourceHeight = 0;
    this.decodedWidth = 0;
    this.decodedHeight = 0;
    this.colorMatrix = null;
    this.decodePath = null;

    if (wasActive) {
      this.video.muted = savedMuted;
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
        this._audioCtx = new AudioCtx();
        this._gainNode = this._audioCtx.createGain();
        this._gainNode.connect(this._audioCtx.destination);
      }
      this._syncTopLevelAudioGain();
      if (this._audioCtx.state === 'suspended') {
        const res = this._audioCtx.resume?.();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      }
    } catch (err) {
      this.audioError = String(err?.message || err);
    }
  }

  _syncTopLevelAudioGain() {
    if (!this._gainNode) {
      return;
    }
    const vol = Number.isFinite(this.video.volume)
      ? Math.max(0, Math.min(1, this.video.volume))
      : 1;
    this._gainNode.gain.value = this.savedMuted ? 0 : vol;
  }

  _flushTopLevelAudio(nextEpoch = null) {
    if (Number.isFinite(nextEpoch)) {
      this._audioEpoch = nextEpoch;
    }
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
    this._fadeNextAudioBlock = true;
  }

  _closeTopLevelAudio() {
    this._flushTopLevelAudio();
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
        msg.seekEpoch === this._seekEpoch &&
        msg.epoch > this._audioEpoch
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
      this._flushTopLevelAudio(msg.epoch);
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

    if (!this._audioCtx || !this._gainNode) {
      this._ensureTopLevelAudio();
    }
    const ctx = this._audioCtx;
    const gain = this._gainNode;
    if (!ctx || !gain) {
      return;
    }
    if (ctx.state === 'suspended') {
      ctx.resume?.().catch?.(() => {});
      return;
    }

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
      const startAt = Math.max(ctx.currentTime + 0.015, this._nextAudioPlayTime);
      const wallDur = buf.duration / absRate;
      node.start(startAt);
      this._nextAudioPlayTime = startAt + wallDur;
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
    this.mode = REVERSE_MODES.TIER1_STARTING;
    this.tier1Ready = false;

    const reqId = `vsc-rev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.sessionRequestId = reqId;

    if (this._sessionReadyTimer !== null) {
      clearTimeout(this._sessionReadyTimer);
    }
    this._sessionReadyTimer = setTimeout(() => {
      this._sessionReadyTimer = null;
      if (
        !this._destroyed &&
        this.mode === REVERSE_MODES.TIER1_STARTING &&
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
        this._onTier1PortReady(data.port);
      } else if (data.type === BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE) {
        if (this._sessionReadyTimer !== null) {
          clearTimeout(this._sessionReadyTimer);
          this._sessionReadyTimer = null;
        }
        this._teardownTier1Session();
        this._enterTier2(this.speed, data.reason || FALLBACK_REASONS.WORKER_UNAVAILABLE);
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
    // Suppress unused variable warning for speed (read from this.speed on port ready)
    void speed;
  }

  _onTier1PortReady(port) {
    if (this._destroyed || this.mode !== REVERSE_MODES.TIER1_STARTING) {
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
      canvas: null,
      viewportW,
      viewportH,
      dpr,
      videoFit,
    });

    // Sync current volume/mute on top-level AudioContext GainNode
    this._syncTopLevelAudioGain();

    this._attachOverlayObservers();
    if (!document.hidden) {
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
    switch (msg.type) {
      case 'ready':
        if (Number.isFinite(msg.seekEpoch) && msg.seekEpoch < this._seekEpoch) {
          return;
        }
        this.tier1Ready = true;
        this.buffering = false;
        this.qualitySwitching = false;
        this._clearSwitchWait();
        if (
          Number.isFinite(msg.ptsSec) &&
          !this.userPaused &&
          this.mode !== REVERSE_MODES.TIER1_PAUSED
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
        if (this.mode === REVERSE_MODES.TIER1_STARTING) {
          this.mode = this.userPaused ? REVERSE_MODES.TIER1_PAUSED : REVERSE_MODES.TIER1_PLAYING;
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
        this._flushTopLevelAudio();
        this._stopTier1Loop();
        this._syncBadge();
        this._updateDiag();
        this._scheduleSwitchResumeWait();
        break;

      case 'quality-switch-ready':
        this._clearSwitchWait();
        this.qualitySwitching = false;
        this.buffering = false;
        if (
          Number.isFinite(msg.ptsSec) &&
          !this.userPaused &&
          this.mode !== REVERSE_MODES.TIER1_PAUSED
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
        if (!this.userPaused && this.mode !== REVERSE_MODES.AT_START) {
          this.mode = REVERSE_MODES.TIER1_PLAYING;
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
            this._flushTopLevelAudio();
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
        this._flushTopLevelAudio(msg.epoch);
        break;

      case 'audio-block':
        this.decodedAudioBlocks += 1;
        if (Number.isFinite(msg.epoch) && msg.sampleRate) {
          this._scheduleAudioBlock(msg);
        }
        break;

      case 'frame':
        if (Number.isFinite(msg.seekEpoch) && msg.seekEpoch < this._seekEpoch) {
          msg.bitmap?.close?.();
          return;
        }
        if (this.userPaused || this.mode === REVERSE_MODES.TIER1_PAUSED) {
          msg.bitmap?.close?.();
          return;
        }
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
        if (Number.isFinite(msg.ptsSec)) {
          this.playheadSec = msg.ptsSec;
          this.uiSync?.sync(msg.ptsSec, !this.userPaused && !this.qualitySwitching);
        }
        break;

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
            this.mode !== REVERSE_MODES.TIER1_PAUSED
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
        this.mode = REVERSE_MODES.AT_START;
        this.userPaused = true;
        this.buffering = false;
        this._clearNudgeState(true);
        this._flushTopLevelAudio();
        if (this.tier1Stats) {
          this.tier1Stats.ptsSec = stopPts;
        }
        this._stopTier1Loop();
        this._syncVideoCurrentTime(stopPts);
        this.uiSync?.sync(stopPts, false, true);
        this._syncBadge();
        this._updateDiag();
        break;
      }

      case 'fallback': {
        const pts = Number.isFinite(msg.ptsSec) ? msg.ptsSec : this.playheadSec;
        const reason = msg.reason || FALLBACK_REASONS.DECODER_ERROR;
        this._teardownTier1Session();
        this.playheadSec = pts;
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

  _enterTier2(speed, reason) {
    this._closeTopLevelAudio();
    this.fallbackReason = reason;
    this.mode = REVERSE_MODES.TIER2_PLAYING;
    this._writeNativeMuted(true);
    this.video.pause?.();
    this.seekFallback.start(speed, this.playheadSec);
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
            self._syncTopLevelAudioGain();
            self._updateDiag();
            protoDesc.set.call(this, true);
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
      this._syncTopLevelAudioGain();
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
      if (
        this._destroyed ||
        !this.mainPort ||
        (this.mode !== REVERSE_MODES.TIER1_PLAYING && this.mode !== REVERSE_MODES.TIER1_STARTING)
      ) {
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
    const show =
      Boolean(this.config?.settings?.reverseDebugHud) && this.mode !== REVERSE_MODES.INACTIVE;
    if (!show) {
      if (this._debugHudEl) {
        this._debugHudEl.remove?.();
        this._debugHudEl = null;
      }
      return;
    }
    const parent = this._ensureOverlayParent();
    const doc = this.video?.ownerDocument;
    if (!parent || !doc) {
      return;
    }
    if (!this._debugHudEl) {
      const el = doc.createElement('div');
      el.className = 'vsc-reverse-debug-hud';
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText =
        'position:absolute;top:10px;right:10px;padding:4px 8px;border-radius:4px;background:rgba(0,0,0,0.72);color:#e0f2f1;font:11px/1.35 ui-monospace,Consolas,monospace;pointer-events:none;z-index:9999998;white-space:pre;';
      parent.appendChild(el);
      this._debugHudEl = el;
    }
    const dec = `${telemetry.decodedWidth || 0}×${telemetry.decodedHeight || 0}`;
    const src = `${telemetry.sourceWidth || 0}×${telemetry.sourceHeight || 0}`;
    const scale = Number(telemetry.scaleFactor || 1).toFixed(2);
    const aq = Number(telemetry.audioQueuedSec || 0).toFixed(2);
    this._debugHudEl.textContent =
      `T${telemetry.activeTier} ${telemetry.decodePath || 'n/a'} | ${dec} / ${src} (${scale}x)\n` +
      `${telemetry.colorMatrix || 'bt709'} | ${telemetry.fps || 0} fps | aq ${aq}s | ${telemetry.stallState}`;
  }

  _removeHudElements() {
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
    if (this._debugHudEl) {
      this._debugHudEl.remove?.();
      this._debugHudEl = null;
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
