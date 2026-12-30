/**
 * Tier 2 Universal Fallback — seeked-gated backward stepping engine.
 *
 * Used whenever Tier 1 WebCodecs MSE reverse playback cannot run (DRM/Widevine,
 * non-MSE progressive MP4/WebM, missing init segments, unsupported codecs or
 * pixel formats, CSP-blocked iframes/Workers, decoder errors, or memory caps).
 *
 * Never assigns video.playbackRate < 0. Uses a monotonic generation token to
 * cancel stale seeked/watchdog callbacks across stop/pause/seek/visibility.
 */

import { REVERSE_DEFAULTS } from './constants.js';

export class SeekFallback {
  /**
   * @param {HTMLVideoElement} video
   * @param {Object} [callbacks]
   * @param {(playheadSec: number) => void} [callbacks.onTimeUpdate]
   * @param {() => void} [callbacks.onReachStart]
   */
  constructor(video, callbacks = {}) {
    this.video = video;
    this.onTimeUpdate = callbacks.onTimeUpdate || null;
    this.onReachStart = callbacks.onReachStart || null;
    this.onBufferingChange = callbacks.onBufferingChange || null;

    this.speed = -1.0;
    this.playheadSec = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
    this.running = false;
    this.paused = false;
    this.hiddenPaused = false;
    this.buffering = false;
    this.inFlight = false;
    this.gen = 0;

    this._lastStepAt = 0;
    this._watchdogTimer = null;
    this._seekedHandler = null;
    this._canPlayHandler = null;
    this._stepTimer = null;
  }

  /**
   * Start backward stepping from the given media time (seconds).
   * Caller is responsible for pausing & muting the native <video> element.
   * @param {number} speed - Negative speed (e.g., -1.0, -4.0)
   * @param {number} [startTimeSec]
   */
  start(speed, startTimeSec) {
    this.speed = speed;
    if (Number.isFinite(startTimeSec)) {
      this.playheadSec = Math.max(0, startTimeSec);
    } else if (Number.isFinite(this.video.currentTime)) {
      this.playheadSec = Math.max(0, this.video.currentTime);
    }

    this.paused = false;
    this.hiddenPaused = typeof document !== 'undefined' && document.hidden === true;
    this.running = true;
    this.video.pause?.();

    if (this.playheadSec <= 0) {
      this.running = false;
      this.paused = true;
      this.onReachStart?.();
      return;
    }

    if (!this.hiddenPaused) {
      this._lastStepAt = performance.now();
      this._scheduleNextStep(0);
    }
  }

  /**
   * Update reverse speed dynamically while active.
   * @param {number} speed
   */
  setSpeed(speed) {
    this.speed = speed;
    if (this.running && !this.paused && !this.hiddenPaused && !this.inFlight) {
      this._cancelPending();
      this._lastStepAt = performance.now();
      this._scheduleNextStep(0);
    }
  }

  pause() {
    if (this.paused) {
      return;
    }
    this.paused = true;
    this._cancelPending();
  }

  resume() {
    if (!this.running || !this.paused) {
      return;
    }
    if (this.playheadSec <= 0) {
      this.onReachStart?.();
      return;
    }
    this.paused = false;
    if (!this.hiddenPaused) {
      this._lastStepAt = performance.now();
      this._scheduleNextStep(0);
    }
  }

  /**
   * Jump to a specific playhead time (seconds).
   * @param {number} timeSec
   */
  seekTo(timeSec) {
    const duration = Number.isFinite(this.video.duration) ? this.video.duration : Infinity;
    const clamped = Math.max(0, Math.min(duration, timeSec));
    this.playheadSec = clamped;
    this._cancelPending();
    this._assignCurrentTime(clamped, false);
    this.onTimeUpdate?.(clamped);

    if (clamped <= 0) {
      this.running = false;
      this.paused = true;
      this.onReachStart?.();
      return;
    }

    if (this.running && !this.paused && !this.hiddenPaused) {
      this._lastStepAt = performance.now();
      this._scheduleNextStep(16);
    }
  }

  handleVisibilityChange(hidden) {
    this.hiddenPaused = Boolean(hidden);
    if (this.hiddenPaused) {
      this._cancelPending();
    } else if (this.running && !this.paused && !this.inFlight) {
      this._lastStepAt = performance.now();
      this._scheduleNextStep(0);
    }
  }

  stop() {
    this.running = false;
    this.paused = false;
    this.hiddenPaused = false;
    this._cancelPending();
  }

  getPlayheadSec() {
    return this.playheadSec;
  }

  _setBuffering(active) {
    const next = Boolean(active);
    if (this.buffering !== next) {
      this.buffering = next;
      this.onBufferingChange?.(next);
    }
  }

  _cancelPending() {
    this.gen += 1;
    this.inFlight = false;
    if (this._stepTimer !== null) {
      clearTimeout(this._stepTimer);
      this._stepTimer = null;
    }
    if (this._watchdogTimer !== null) {
      clearTimeout(this._watchdogTimer);
      this._watchdogTimer = null;
    }
    if (this._seekedHandler) {
      this.video.removeEventListener('seeked', this._seekedHandler);
      this._seekedHandler = null;
    }
    if (this._canPlayHandler) {
      this.video.removeEventListener('canplay', this._canPlayHandler);
      this._canPlayHandler = null;
    }
    this._setBuffering(false);
  }

  _scheduleNextStep(delayMs) {
    if (!this.running || this.paused || this.hiddenPaused || this.inFlight) {
      return;
    }
    if (this._stepTimer !== null) {
      clearTimeout(this._stepTimer);
    }
    const myGen = this.gen;
    this._stepTimer = setTimeout(() => {
      this._stepTimer = null;
      if (myGen !== this.gen || !this.running || this.paused || this.hiddenPaused) {
        return;
      }
      this._issueStep(myGen);
    }, delayMs);
  }

  _issueStep(myGen, overrideTargetSec = null, forceExactSeek = false) {
    if (myGen !== this.gen || !this.running || this.paused || this.hiddenPaused) {
      return;
    }

    const now = performance.now();
    const dtSec = Math.min(0.25, Math.max(0.016, (now - this._lastStepAt) / 1000));
    this._lastStepAt = now;

    const prevPlayhead = this.playheadSec;
    const step = Math.abs(this.speed) * dtSec;
    const nextTime =
      overrideTargetSec !== null
        ? Math.max(0, overrideTargetSec)
        : Math.max(0, prevPlayhead - step);

    if (nextTime <= 0 && prevPlayhead <= 0) {
      this.running = false;
      this.paused = true;
      this.onReachStart?.();
      return;
    }

    const useFastSeek =
      !forceExactSeek &&
      this.speed <= REVERSE_DEFAULTS.fastSeekThreshold &&
      typeof this.video.fastSeek === 'function';

    this.inFlight = true;
    const finish = (timedOut) => {
      if (myGen !== this.gen) {
        return;
      }
      this.inFlight = false;
      if (this._watchdogTimer !== null) {
        clearTimeout(this._watchdogTimer);
        this._watchdogTimer = null;
      }
      if (this._seekedHandler) {
        this.video.removeEventListener('seeked', this._seekedHandler);
        this._seekedHandler = null;
      }

      if (!this.running || this.paused || this.hiddenPaused) {
        return;
      }

      // On network starvation (seeked watchdog fired while readyState < 3), hold
      // playhead steady instead of drifting backward, surface buffering UI, and
      // resume automatically as soon as canplay/seeked fires.
      const readyState = Number.isFinite(this.video.readyState) ? this.video.readyState : 4;
      if (timedOut && readyState < 3) {
        this._setBuffering(true);
        const onRecover = () => {
          if (myGen !== this.gen) {
            return;
          }
          if (this._canPlayHandler) {
            this.video.removeEventListener('canplay', this._canPlayHandler);
            this._canPlayHandler = null;
          }
          if (this._seekedHandler) {
            this.video.removeEventListener('seeked', this._seekedHandler);
            this._seekedHandler = null;
          }
          this._setBuffering(false);
          if (this.running && !this.paused && !this.hiddenPaused) {
            this._lastStepAt = performance.now();
            this._scheduleNextStep(0);
          }
        };
        this._canPlayHandler = onRecover;
        this._seekedHandler = onRecover;
        this.video.addEventListener('canplay', onRecover, { once: true });
        this.video.addEventListener('seeked', onRecover, { once: true });
        return;
      }

      this._setBuffering(false);

      const actualTime = Number.isFinite(this.video.currentTime)
        ? Math.max(0, this.video.currentTime)
        : nextTime;

      // Guard against fastSeek() snapping back to the same or later keyframe
      if (!timedOut && useFastSeek && nextTime > 0 && actualTime >= prevPlayhead - 0.001) {
        const fallbackTarget = Math.max(0, prevPlayhead - Math.max(0.5, step));
        this._issueStep(myGen, fallbackTarget, true);
        return;
      }

      this.playheadSec = timedOut ? nextTime : Math.min(prevPlayhead, actualTime);
      this.onTimeUpdate?.(this.playheadSec);

      if (this.playheadSec <= 0.001 || nextTime <= 0) {
        this.playheadSec = 0;
        this.onTimeUpdate?.(0);
        this.running = false;
        this.paused = true;
        this.onReachStart?.();
        return;
      }

      this._scheduleNextStep(0);
    };

    this._seekedHandler = () => finish(false);
    this.video.addEventListener('seeked', this._seekedHandler, { once: true });

    this._watchdogTimer = setTimeout(() => {
      finish(true);
    }, REVERSE_DEFAULTS.seekWatchdogMs);

    this._assignCurrentTime(nextTime, useFastSeek);
  }

  _assignCurrentTime(timeSec, useFastSeek) {
    try {
      if (useFastSeek && typeof this.video.fastSeek === 'function') {
        this.video.fastSeek(timeSec);
      } else {
        this.video.currentTime = timeSec;
      }
    } catch {
      // Some media mocks or unloaded elements throw on fastSeek; retry exact seek once.
      if (useFastSeek) {
        try {
          this.video.currentTime = timeSec;
        } catch {
          // Watchdog handles recovery cleanly.
        }
      }
    }
  }
}

if (typeof window !== 'undefined') {
  window.VSC = window.VSC || {};
  window.VSC.SeekFallback = SeekFallback;
}
