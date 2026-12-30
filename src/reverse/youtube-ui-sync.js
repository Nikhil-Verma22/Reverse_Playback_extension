/**
 * YouTube player UI mirroring for Tier 1 / Tier 2 reverse playback.
 *
 * Scoped strictly to YouTube players (`.html5-video-player` / `#movie_player`).
 * Mirrors:
 *   1. Timestamp (`.ytp-time-current`) using H:MM:SS for long videos (e.g., 3h+)
 *      and M:SS otherwise, throttled to ~8 Hz while actively playing.
 *   2. Scrubber progress (`.ytp-play-progress` scaleX & `.ytp-scrubber-container`
 *      translateX) plus capture-phase click/drag seeking routed to reverse engine.
 *   3. Play/Pause button (`.ytp-play-button` SVG path + aria-label/title +
 *      player `.playing-mode`/`.paused-mode` classes) and hides `.ytp-pause-overlay`,
 *      intercepting clicks on the button and video surface so they toggle reverse
 *      play/pause cleanly without waking native forward playback.
 *
 * Saves every mutated inline style, attribute, text, SVG path, and class flag
 * and restores them cleanly on `restore()`.
 */

import { REVERSE_DEFAULTS, formatMediaTime } from './constants.js';

const PAUSE_ICON_PATH = 'M 12,26 16,26 16,10 12,10 z M 21,26 25,26 25,10 21,10 z';
const PLAY_ICON_PATH = 'M 12,26 18.5,22 18.5,14 12,10 z M 18.5,22 25,18 25,18 18.5,14 z';

function findYouTubePlayer(video) {
  if (!video || typeof video.closest !== 'function') {
    return null;
  }
  const el = video.closest('.html5-video-player') || video.closest('#movie_player');
  if (!el) {
    return null;
  }
  // Confirm YouTube chrome elements exist before touching DOM state.
  if (
    el.querySelector?.('.ytp-time-current') ||
    el.querySelector?.('.ytp-play-button') ||
    el.querySelector?.('.ytp-progress-bar')
  ) {
    return el;
  }
  return null;
}

export class YouTubeUiSync {
  /**
   * @param {HTMLVideoElement} video
   * @param {Object} callbacks
   * @param {() => void} callbacks.onTogglePause
   * @param {(targetSec: number) => void} callbacks.onSeek
   */
  constructor(video, callbacks = {}) {
    this.video = video;
    this.onTogglePause = callbacks.onTogglePause || null;
    this.onSeek = callbacks.onSeek || null;

    this.player = findYouTubePlayer(video);
    this.active = false;
    this.draggingScrubber = false;
    this._suppressNextBarClick = false;
    this._lastSeekSec = NaN;
    this.lastUiSyncAt = 0;

    this._saved = null;
    this._onClick = null;
    this._onPointerDown = null;
    this._onPointerMove = null;
    this._onPointerUp = null;
    this._onPointerCancel = null;
    this._onWindowBlur = null;
  }

  isYouTube() {
    return Boolean(this.player);
  }

  attach() {
    if (!this.player || this.active) {
      return;
    }
    this.active = true;
    const p = this.player;
    const timeEl = p.querySelector?.('.ytp-time-current') || null;
    const progressEl = p.querySelector?.('.ytp-play-progress') || null;
    const scrubberEl = p.querySelector?.('.ytp-scrubber-container') || null;
    const barEl =
      p.querySelector?.('.ytp-progress-bar') ||
      p.querySelector?.('.ytp-progress-bar-container') ||
      null;
    const playBtn = p.querySelector?.('.ytp-play-button') || null;
    const playPath = playBtn?.querySelector?.('svg path') || null;
    const pauseOverlay =
      p.querySelector?.('.ytp-pause-overlay-container') ||
      p.querySelector?.('.ytp-pause-overlay') ||
      null;

    this._saved = {
      timeEl,
      timeText: timeEl ? timeEl.textContent : null,
      progressEl,
      progressTransform: progressEl ? progressEl.style.transform : '',
      scrubberEl,
      scrubberTransform: scrubberEl ? scrubberEl.style.transform : '',
      barEl,
      playBtn,
      ariaLabel: playBtn ? playBtn.getAttribute('aria-label') : null,
      title: playBtn ? playBtn.getAttribute('title') : null,
      dataTitle: playBtn ? playBtn.getAttribute('data-title-no-tooltip') : null,
      playPath,
      pathD: playPath ? playPath.getAttribute('d') : null,
      pauseOverlay,
      pauseOverlayDisplay: pauseOverlay ? pauseOverlay.style.display : '',
      hadPlayingMode: p.classList?.contains('playing-mode') ?? false,
      hadPausedMode: p.classList?.contains('paused-mode') ?? false,
    };

    const seekFromEvent = (event, dedupe = false) => {
      const targetBar = this._saved?.barEl;
      if (!targetBar || typeof targetBar.getBoundingClientRect !== 'function') {
        return;
      }
      const duration = Number.isFinite(this.video.duration) ? this.video.duration : 0;
      if (duration <= 0) {
        return;
      }
      const rect = targetBar.getBoundingClientRect();
      if (!rect.width) {
        return;
      }
      const frac = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const targetSec = frac * duration;
      if (
        dedupe &&
        Number.isFinite(this._lastSeekSec) &&
        Math.abs(targetSec - this._lastSeekSec) < 0.01
      ) {
        return;
      }
      this._lastSeekSec = targetSec;
      this.sync(targetSec, true, true);
      this.onSeek?.(targetSec);
    };

    this._onClick = (event) => {
      if (!this.active) {
        return;
      }
      const target = event.target;
      if (!target || typeof target.closest !== 'function') {
        return;
      }
      // Never intercept settings menu, quality selector, volume, captions, end-screen, ads, or fullscreen.
      if (
        target.closest(
          '.ytp-settings-menu, .ytp-popup, .ytp-settings-button, .ytp-mute-button, .ytp-volume-panel, .ytp-fullscreen-button, .ytp-subtitles-button, .ytp-size-button, .ytp-miniplayer-button, .ytp-next-button, .ytp-prev-button, .ytp-ce-element, .ytp-cards-teaser, .ytp-ad-skip-button, .ytp-endscreen-content, vsc-controller'
        )
      ) {
        return;
      }
      if (target.closest('.ytp-play-button')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.onTogglePause?.();
        return;
      }
      if (target.closest('.ytp-progress-bar, .ytp-progress-bar-container')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (this._suppressNextBarClick) {
          this._suppressNextBarClick = false;
          return;
        }
        seekFromEvent(event, false);
        return;
      }
      if (
        target === this.video ||
        target.classList?.contains('vsc-reverse-canvas') ||
        target.closest('.html5-video-container')
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.onTogglePause?.();
      }
    };

    this._onPointerDown = (event) => {
      if (!this.active || event.button !== 0) {
        return;
      }
      const target = event.target;
      if (target?.closest?.('.ytp-progress-bar, .ytp-progress-bar-container')) {
        this.draggingScrubber = true;
        this._suppressNextBarClick = true;
        this._lastSeekSec = NaN;
        event.preventDefault();
        event.stopImmediatePropagation();
        seekFromEvent(event, false);
      }
    };

    this._onPointerMove = (event) => {
      if (!this.active || !this.draggingScrubber) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      seekFromEvent(event, true);
    };

    this._onPointerUp = (event) => {
      if (!this.draggingScrubber) {
        return;
      }
      this.draggingScrubber = false;
      event.preventDefault();
      event.stopImmediatePropagation();
      seekFromEvent(event, true);
    };

    this._onPointerCancel = () => {
      this.draggingScrubber = false;
      this._suppressNextBarClick = false;
    };

    this._onWindowBlur = () => {
      this.draggingScrubber = false;
      this._suppressNextBarClick = false;
    };

    p.addEventListener('click', this._onClick, true);
    p.addEventListener('pointerdown', this._onPointerDown, true);
    window.addEventListener('pointermove', this._onPointerMove, true);
    window.addEventListener('pointerup', this._onPointerUp, true);
    window.addEventListener('pointercancel', this._onPointerCancel, true);
    window.addEventListener('blur', this._onWindowBlur);
  }

  /**
   * Update timestamp, scrubber, and play/pause state from live reverse playback.
   * @param {number} ptsSec
   * @param {boolean} isPlayingReverse - True when actively reversing (not user-paused / at-start)
   * @param {boolean} [force=false] - Bypass ~8 Hz throttle (used on pause/seek/enter/reach-start)
   */
  sync(ptsSec, isPlayingReverse, force = false) {
    if (!this.active || !this._saved) {
      return;
    }
    const now = performance.now();
    if (!force && now - this.lastUiSyncAt < REVERSE_DEFAULTS.uiSyncIntervalMs) {
      return;
    }
    this.lastUiSyncAt = now;

    const s = this._saved;
    if (s.timeEl) {
      const formatted = formatMediaTime(ptsSec);
      if (s.timeEl.textContent !== formatted) {
        s.timeEl.textContent = formatted;
      }
    }

    const duration = Number.isFinite(this.video.duration) ? this.video.duration : 0;
    if (duration > 0) {
      const frac = Math.max(0, Math.min(1, ptsSec / duration));
      if (s.progressEl) {
        s.progressEl.style.transform = `scaleX(${frac})`;
      }
      if (s.scrubberEl && s.barEl) {
        const barW = s.barEl.clientWidth || s.barEl.getBoundingClientRect?.().width || 0;
        if (barW > 0) {
          s.scrubberEl.style.transform = `translateX(${(frac * barW).toFixed(1)}px)`;
        }
      }
    }

    if (s.pauseOverlay) {
      s.pauseOverlay.style.display = 'none';
    }

    if (this.player?.classList) {
      this.player.classList.toggle('playing-mode', isPlayingReverse);
      this.player.classList.toggle('paused-mode', !isPlayingReverse);
    }

    if (s.playBtn) {
      const label = isPlayingReverse ? 'Pause (k)' : 'Play (k)';
      if (s.playBtn.getAttribute('aria-label') !== label) {
        s.playBtn.setAttribute('aria-label', label);
      }
      if (s.playBtn.getAttribute('title') !== label) {
        s.playBtn.setAttribute('title', label);
      }
      if (s.playBtn.hasAttribute?.('data-title-no-tooltip')) {
        s.playBtn.setAttribute('data-title-no-tooltip', label);
      }
      if (s.playPath) {
        const targetD = isPlayingReverse ? PAUSE_ICON_PATH : PLAY_ICON_PATH;
        if (s.playPath.getAttribute('d') !== targetD) {
          s.playPath.setAttribute('d', targetD);
        }
      }
    }
  }

  restore() {
    if (!this.active) {
      return;
    }
    this.active = false;
    this.draggingScrubber = false;

    if (this.player) {
      if (this._onClick) {
        this.player.removeEventListener('click', this._onClick, true);
      }
      if (this._onPointerDown) {
        this.player.removeEventListener('pointerdown', this._onPointerDown, true);
      }
    }
    if (this._onPointerMove) {
      window.removeEventListener('pointermove', this._onPointerMove, true);
    }
    if (this._onPointerUp) {
      window.removeEventListener('pointerup', this._onPointerUp, true);
    }
    this._onClick = null;
    this._onPointerDown = null;
    this._onPointerMove = null;
    this._onPointerUp = null;

    const s = this._saved;
    this._saved = null;
    if (!s || !this.player) {
      return;
    }

    if (s.timeEl && s.timeText !== null) {
      s.timeEl.textContent = s.timeText;
    }
    if (s.progressEl) {
      s.progressEl.style.transform = s.progressTransform;
    }
    if (s.scrubberEl) {
      s.scrubberEl.style.transform = s.scrubberTransform;
    }
    if (s.pauseOverlay) {
      s.pauseOverlay.style.display = s.pauseOverlayDisplay;
    }
    if (this.player.classList) {
      this.player.classList.toggle('playing-mode', s.hadPlayingMode);
      this.player.classList.toggle('paused-mode', s.hadPausedMode);
    }
    if (s.playBtn) {
      if (s.ariaLabel === null) {
        s.playBtn.removeAttribute('aria-label');
      } else {
        s.playBtn.setAttribute('aria-label', s.ariaLabel);
      }
      if (s.title === null) {
        s.playBtn.removeAttribute('title');
      } else {
        s.playBtn.setAttribute('title', s.title);
      }
      if (s.dataTitle !== null) {
        s.playBtn.setAttribute('data-title-no-tooltip', s.dataTitle);
      }
      if (s.playPath && s.pathD !== null) {
        s.playPath.setAttribute('d', s.pathD);
      }
    }
  }
}

if (typeof window !== 'undefined') {
  window.VSC = window.VSC || {};
  window.VSC.YouTubeUiSync = YouTubeUiSync;
}
