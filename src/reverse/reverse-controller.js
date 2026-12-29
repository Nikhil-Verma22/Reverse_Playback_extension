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
    this.fallbackReason = null;
    this.pendingNudge = false;

    // Tier 2 fallback engine
    this.seekFallback = new SeekFallback(video, {
      onTimeUpdate: (t) => {
        this.playheadSec = t;
      },
      onReachStart: () => {
        this.playheadSec = 0;
        this.mode = REVERSE_MODES.AT_START;
        this.userPaused = true;
        this._syncBadge();
      },
    });

    // Tier 1 state (wired in Milestone 2B)
    this.sessionRequestId = null;
    this.sourceId = null;
    this.mainPort = null;
    this.overlayCanvas = null;
    this._bitmapCtx = null;
    this.resizeObserver = null;
    this.rafId = null;
    this.lastNudgeAt = 0;
    this.noProgressNudges = 0;
    this.lastEarliestBufferedSec = Infinity;
    this.nudgeTimeoutTimer = null;
    this.tier1Ready = false;
    this.tier1Stats = null;
    this._windowMessageHandler = null;
    this._volumeChangeHandler = null;
    this._fullscreenHandler = null;
    this._resizeHandler = null;
    this._visibilityHandler = () => this._onVisibilityChange();

    this._destroyed = false;
  }

  /**
   * Enter or update negative / zero-stop playback.
   * @param {number} targetSpeed - Speed <= 0
   */
  setSpeed(targetSpeed) {
    if (this._destroyed) {
      return;
    }

    const enteringFromInactive = this.mode === REVERSE_MODES.INACTIVE;
    if (enteringFromInactive) {
      this.playheadSec = Number.isFinite(this.video.currentTime)
        ? Math.max(0, this.video.currentTime)
        : 0;
      this.wasPlayingBeforeReverse = !this.video.paused;
      this.savedMuted = Boolean(this.video.muted);
      this.userPaused = false;
      this._attachVisibilityListener();
    }

    this.speed = targetSpeed;

    // Lightweight zero-stop: pause native video without muting or spawning Worker/canvas.
    if (targetSpeed === 0) {
      this.seekFallback.stop();
      this._stopTier1Loop();
      if (this.mainPort) {
        this.mainPort.postMessage({ type: 'pause' });
      }
      this.video.pause?.();
      this.mode = REVERSE_MODES.ZERO_STOP;
      this._syncBadge();
      return;
    }

    // Leaving zero-stop or entering negative playback: ensure muted & paused natively.
    this.video.muted = true;
    this.video.pause?.();

    if (this.mode === REVERSE_MODES.TIER1_PLAYING || this.mode === REVERSE_MODES.TIER1_PAUSED) {
      this.mainPort?.postMessage({ type: 'set-speed', speed: targetSpeed });
      if (this.mode === REVERSE_MODES.TIER1_PAUSED && !this.userPaused && this.playheadSec > 0) {
        this.mode = REVERSE_MODES.TIER1_PLAYING;
        this.mainPort?.postMessage({ type: 'resume' });
        this._startTier1Raf();
      }
      this._syncBadge();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER2_PLAYING || this.mode === REVERSE_MODES.TIER2_PAUSED) {
      this.seekFallback.setSpeed(targetSpeed);
      if (this.mode === REVERSE_MODES.TIER2_PAUSED && !this.userPaused && this.playheadSec > 0) {
        this.mode = REVERSE_MODES.TIER2_PLAYING;
        this.seekFallback.resume();
      }
      this._syncBadge();
      return;
    }

    // Starting from INACTIVE, ZERO_STOP, or AT_START
    if (this.playheadSec <= 0) {
      this.mode = REVERSE_MODES.AT_START;
      this.userPaused = true;
      this._syncBadge();
      return;
    }

    this.userPaused = false;
    this._startPreferredTier(targetSpeed);
    this._syncBadge();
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
    this._detachVisibilityListener();

    this.video.muted = wasMuted;
    this.mode = REVERSE_MODES.INACTIVE;
    this.speed = 1.0;
    this.userPaused = false;
    this.pendingNudge = false;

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

    if (this.mode === REVERSE_MODES.TIER1_PLAYING) {
      this.userPaused = true;
      this.mode = REVERSE_MODES.TIER1_PAUSED;
      this._stopTier1Loop();
      this.mainPort?.postMessage({ type: 'pause' });
      this._syncBadge();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER1_PAUSED) {
      this.userPaused = false;
      this.mode = REVERSE_MODES.TIER1_PLAYING;
      this.mainPort?.postMessage({ type: 'resume' });
      this._startTier1Raf();
      this._syncBadge();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER2_PLAYING) {
      this.userPaused = true;
      this.mode = REVERSE_MODES.TIER2_PAUSED;
      this.seekFallback.pause();
      this._syncBadge();
      return;
    }

    if (this.mode === REVERSE_MODES.TIER2_PAUSED) {
      this.userPaused = false;
      this.mode = REVERSE_MODES.TIER2_PLAYING;
      this.seekFallback.resume();
      this._syncBadge();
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

  getMode() {
    return this.mode;
  }

  getPlayheadSec() {
    return this.playheadSec;
  }

  /**
   * Seek relative to active reverse playhead (Z/X shortcuts).
   * @param {number} deltaSec
   */
  seekRelative(deltaSec) {
    this.seekTo(this.playheadSec + deltaSec);
  }

  /**
   * Seek to an absolute time in seconds while reverse-active.
   * @param {number} targetSec
   */
  seekTo(targetSec) {
    const duration = Number.isFinite(this.video.duration) ? this.video.duration : Infinity;
    const clamped = Math.max(0, Math.min(duration, targetSec));
    this.playheadSec = clamped;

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
      this.mainPort?.postMessage({ type: 'seek', timeSec: clamped });
      if (clamped <= 0) {
        this.mode = REVERSE_MODES.AT_START;
        this.userPaused = true;
        this._stopTier1Loop();
        this._syncBadge();
      }
      return;
    }

    if (this.mode === REVERSE_MODES.AT_START && clamped > 0 && this.speed < 0) {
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
    if (this.sessionRequestId) {
      window.postMessage(
        {
          channel: MESSAGE_CHANNELS.MAIN_BRIDGE,
          type: BRIDGE_MESSAGE_TYPES.AUDIO_VOLUME,
          requestId: this.sessionRequestId,
          volume: this.video.volume ?? 1,
          muted: this.savedMuted,
        },
        '*'
      );
    }
  }

  /**
   * Reset & tear down reverse session on SPA navigation / media swap.
   */
  handleNavigation() {
    const wasActive = this.mode !== REVERSE_MODES.INACTIVE;
    const savedMuted = this.savedMuted;
    this._teardownTier1Session();
    this.seekFallback.stop();
    this._detachVisibilityListener();

    this.mode = REVERSE_MODES.INACTIVE;
    this.speed = 1.0;
    this.userPaused = false;
    this.pendingNudge = false;
    this.fallbackReason = null;

    if (wasActive) {
      this.video.muted = savedMuted;
    }

    if (this.videoController) {
      this.videoController.reverseActive = false;
      this.videoController.logicalSpeed = this.video.playbackRate;
      this.videoController.actionHandler?.syncIndicator?.(this.video, this.video.playbackRate);
    }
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
    const base = {
      mode: this.mode,
      activeTier: this.mode.startsWith('tier1') ? 1 : this.mode.startsWith('tier2') ? 2 : 0,
      speed: this.speed,
      ptsSec: this.playheadSec,
      fallbackReason: this.fallbackReason,
      pendingNudge: this.pendingNudge,
      openVideoFrames: 0,
      closedVideoFrames: 0,
      leakedVideoFrames: 0,
      fps: 0,
      compressedBytes: 0,
      nv12Bytes: 0,
      scaleFactor: 1,
      drops: 0,
      stalls: 0,
      codec: null,
      gopCount: 0,
    };
    return this.tier1Stats
      ? { ...base, ...this.tier1Stats, mode: this.mode, fallbackReason: this.fallbackReason }
      : base;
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
        this._onTier1PortReady(data.port);
      } else if (data.type === BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE) {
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
    // Notify audio resume gesture opportunity
    window.postMessage(
      {
        channel: MESSAGE_CHANNELS.MAIN_BRIDGE,
        type: BRIDGE_MESSAGE_TYPES.RESUME_AUDIO,
        requestId: reqId,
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
    canvas.width = Math.max(1, Math.round(viewportW * dpr));
    canvas.height = Math.max(1, Math.round(viewportH * dpr));
    this._bitmapCtx = bitmapCtx;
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

    // Sync current volume/mute to audio host
    window.postMessage(
      {
        channel: MESSAGE_CHANNELS.MAIN_BRIDGE,
        type: BRIDGE_MESSAGE_TYPES.AUDIO_VOLUME,
        requestId: this.sessionRequestId,
        volume: this.video.volume ?? 1,
        muted: this.savedMuted,
      },
      '*'
    );

    this._attachOverlayObservers();
    this._startTier1Raf();
  }

  _onWorkerMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return;
    }
    switch (msg.type) {
      case 'ready':
        this.tier1Ready = true;
        if (Number.isFinite(msg.ptsSec)) {
          this.playheadSec = msg.ptsSec;
        }
        if (this.mode === REVERSE_MODES.TIER1_STARTING) {
          this.mode = this.userPaused ? REVERSE_MODES.TIER1_PAUSED : REVERSE_MODES.TIER1_PLAYING;
          this._syncBadge();
        }
        break;

      case 'frame':
        if (msg.bitmap) {
          if (this._bitmapCtx) {
            this._bitmapCtx.transferFromImageBitmap(msg.bitmap);
          } else {
            msg.bitmap.close?.();
          }
        }
        if (Number.isFinite(msg.ptsSec)) {
          this.playheadSec = msg.ptsSec;
        }
        break;

      case 'telemetry':
        if (msg.stats) {
          this.tier1Stats = msg.stats;
          if (Number.isFinite(msg.stats.ptsSec)) {
            this.playheadSec = msg.stats.ptsSec;
          }
          if (
            this.pendingNudge &&
            Number.isFinite(msg.stats.bufferEarliest) &&
            msg.stats.bufferEarliest < this.lastEarliestBufferedSec - 0.1
          ) {
            this._clearNudgeState();
          }
        }
        break;

      case 'need-earlier-history':
        this._handleNeedEarlierHistory(msg.targetTimeSec, msg.earliestBufferedSec);
        break;

      case 'reach-start':
        this.playheadSec = 0;
        this.mode = REVERSE_MODES.AT_START;
        this.userPaused = true;
        if (this.tier1Stats) {
          this.tier1Stats.ptsSec = 0;
        }
        this._stopTier1Loop();
        this._syncBadge();
        break;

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

  _handleNeedEarlierHistory(targetTimeSec, earliestBufferedSec) {
    if (this.mode !== REVERSE_MODES.TIER1_PLAYING && this.mode !== REVERSE_MODES.TIER1_STARTING) {
      return;
    }
    if (!Number.isFinite(earliestBufferedSec) || earliestBufferedSec <= 0.1) {
      return;
    }

    const now = performance.now();
    if (now - this.lastNudgeAt < REVERSE_DEFAULTS.nudgeCooldownMs) {
      return;
    }

    if (this.pendingNudge) {
      return;
    }

    if (earliestBufferedSec < this.lastEarliestBufferedSec - 0.1) {
      this.noProgressNudges = 0;
    } else if (this.lastEarliestBufferedSec !== Infinity) {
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
    this.pendingNudge = true;

    const nudgeTo = Math.max(
      0,
      Number.isFinite(targetTimeSec)
        ? targetTimeSec
        : earliestBufferedSec - REVERSE_DEFAULTS.nudgeStepSec
    );
    try {
      this.video.currentTime = nudgeTo;
    } catch {
      this._clearNudgeState();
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
      this.pendingNudge = false;
      this.noProgressNudges += 1;
      if (this.noProgressNudges >= REVERSE_DEFAULTS.maxNoProgressNudges) {
        const pts = this.playheadSec;
        this._teardownTier1Session();
        this.playheadSec = pts;
        this._enterTier2(this.speed, FALLBACK_REASONS.HISTORY_EXHAUSTED);
      }
    }, REVERSE_DEFAULTS.nudgeTimeoutMs);
  }

  _clearNudgeState() {
    this.pendingNudge = false;
    this.noProgressNudges = 0;
    if (this.nudgeTimeoutTimer !== null) {
      clearTimeout(this.nudgeTimeoutTimer);
      this.nudgeTimeoutTimer = null;
    }
  }

  _enterTier2(speed, reason) {
    this.fallbackReason = reason;
    this.mode = REVERSE_MODES.TIER2_PLAYING;
    this.video.muted = true;
    this.video.pause?.();
    this.seekFallback.start(speed, this.playheadSec);
    this._syncBadge();
  }

  _createOverlayCanvas() {
    this._removeOverlayCanvas();
    const parent = this.video.parentElement;
    if (!parent) {
      return null;
    }
    const canvas = this.video.ownerDocument.createElement('canvas');
    canvas.className = 'vsc-reverse-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText =
      'position:absolute;pointer-events:none;background:#000;margin:0;padding:0;border:0;z-index:1;';

    // Insert immediately after <video> so sibling player controls and <vsc-controller> stay on top.
    if (this.video.nextSibling) {
      parent.insertBefore(canvas, this.video.nextSibling);
    } else {
      parent.appendChild(canvas);
    }
    this.overlayCanvas = canvas;
    return canvas;
  }

  _syncOverlayGeometry() {
    if (!this.overlayCanvas || !this.video.parentElement) {
      return { width: this.video.clientWidth || 640, height: this.video.clientHeight || 360 };
    }
    const videoRect = this.video.getBoundingClientRect();
    const offsetParent = this.overlayCanvas.offsetParent || this.video.parentElement;
    const parentRect = offsetParent.getBoundingClientRect();

    const top = videoRect.top - parentRect.top;
    const left = videoRect.left - parentRect.left;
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
      const pxW = Math.max(1, Math.round(viewportW * dpr));
      const pxH = Math.max(1, Math.round(viewportH * dpr));
      if (this.overlayCanvas.width !== pxW || this.overlayCanvas.height !== pxH) {
        this.overlayCanvas.width = pxW;
        this.overlayCanvas.height = pxH;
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
      if (this.sessionRequestId) {
        window.postMessage(
          {
            channel: MESSAGE_CHANNELS.MAIN_BRIDGE,
            type: BRIDGE_MESSAGE_TYPES.AUDIO_VOLUME,
            requestId: this.sessionRequestId,
            volume: this.video.volume ?? 1,
            muted: this.savedMuted,
          },
          '*'
        );
      }
    };
    window.addEventListener('resize', this._resizeHandler, { passive: true });
    document.addEventListener('fullscreenchange', this._fullscreenHandler);
    this.video.addEventListener('volumechange', this._volumeChangeHandler);
  }

  _detachOverlayObservers() {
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
    // Pause and tear down the Worker/canvas cleanly on exit to forward playback;
    // fresh canvas + ImageBitmap context are created on re-entry.
    this._teardownTier1Session();
  }

  _teardownTier1Session() {
    this._stopTier1Loop();
    this._clearNudgeState();
    this._detachOverlayObservers();
    this._removeOverlayCanvas();
    this.tier1Stats = null;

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
    document.addEventListener('visibilitychange', this._visibilityHandler);
  }

  _detachVisibilityListener() {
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
      } else if (this.mode === REVERSE_MODES.TIER1_PLAYING && !this.userPaused) {
        this._startTier1Raf();
      }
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
