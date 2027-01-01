/**
 * YouTube player UI mirroring for Tier 1 / Tier 2 reverse playback.
 *
 * Scoped strictly to YouTube players (`.html5-video-player` / `#movie_player`).
 * Mirrors:
 *   1. Timestamp (`.ytp-time-current`) using H:MM:SS for long videos (e.g., 3h+)
 *      and M:SS otherwise, throttled to ~8 Hz while actively playing.
 *   2. Scrubber progress (`.ytp-play-progress` scaleX & `.ytp-scrubber-container`
 *      translateX) plus capture-phase click/drag seeking routed to reverse engine.
 *   3. NON-DESTRUCTIVE Play/Pause button indicator: NEVER mutates YouTube's
 *      internal `.ytp-play-button` `<svg>` / `<path>` DOM children or native
 *      attributes. Instead overlays a pointer-transparent icon toggled strictly
 *      via scoped classes (`vsc-reverse-playing` / `vsc-reverse-paused`), and
 *      removes every class/element cleanly on `restore()` so stock YouTube UI
 *      is 100% untouched.
 *   4. Intercepts `.ytp-play-button` and single-click video surface events in
 *      `window` capture phase so clicking always toggles reverse play/pause
 *      without waking native forward playback or flashing YouTube's bezel.
 */

import { REVERSE_DEFAULTS, formatMediaTime } from './constants.js';

const STYLE_ID = 'vsc-yt-reverse-ui-style';
const OVERLAY_CLASS = 'vsc-yt-play-overlay';
const PAUSE_SVG =
  '<svg viewBox="0 0 36 36" width="100%" height="100%" aria-hidden="true"><path fill="#fff" d="M 12,26 16,26 16,10 12,10 z M 21,26 25,26 25,10 21,10 z"></path></svg>';
const PLAY_SVG =
  '<svg viewBox="0 0 36 36" width="100%" height="100%" aria-hidden="true"><path fill="#fff" d="M 12,26 18.5,22 18.5,14 12,10 z M 18.5,22 25,18 25,18 18.5,14 z"></path></svg>';

const UI_CSS = `
.ytp-play-button.vsc-reverse-playing,
.ytp-play-button.vsc-reverse-paused {
  position: relative !important;
}
.ytp-play-button.vsc-reverse-playing > svg,
.ytp-play-button.vsc-reverse-paused > svg {
  opacity: 0 !important;
}
.ytp-play-button .${OVERLAY_CLASS} {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.ytp-play-button.vsc-reverse-playing .${OVERLAY_CLASS} .vsc-icon-play,
.ytp-play-button.vsc-reverse-paused .${OVERLAY_CLASS} .vsc-icon-pause {
  display: none;
}
.vsc-reverse-active .ytp-pause-overlay-container,
.vsc-reverse-active .ytp-pause-overlay {
  display: none !important;
}
.vsc-reverse-active .ytp-bezel {
  display: none !important;
}
`;

function findYouTubePlayer(video) {
  if (!video || typeof video.closest !== 'function') {
    return null;
  }
  const el = video.closest('.html5-video-player') || video.closest('#movie_player');
  if (!el) {
    return null;
  }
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
    this._playOverlay = null;
    this._styleEl = null;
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

  _ensureStyle() {
    const doc = this.video?.ownerDocument;
    if (!doc || !doc.head) {
      return;
    }
    let style = doc.getElementById?.(STYLE_ID);
    if (!style) {
      style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = UI_CSS;
      doc.head.appendChild(style);
    }
    this._styleEl = style;
  }

  _ensurePlayOverlay(playBtn) {
    if (!playBtn || this._playOverlay) {
      return;
    }
    const existing = playBtn.querySelector?.(`.${OVERLAY_CLASS}`);
    if (existing) {
      this._playOverlay = existing;
      return;
    }
    const doc = this.video?.ownerDocument;
    if (!doc) {
      return;
    }
    const overlay = doc.createElement('span');
    overlay.className = OVERLAY_CLASS;
    overlay.setAttribute('aria-hidden', 'true');

    const pauseSpan = doc.createElement('span');
    pauseSpan.className = 'vsc-icon-pause';
    pauseSpan.style.cssText = 'display:inline-flex;width:100%;height:100%;';
    pauseSpan.innerHTML = PAUSE_SVG;

    const playSpan = doc.createElement('span');
    playSpan.className = 'vsc-icon-play';
    playSpan.style.cssText = 'display:inline-flex;width:100%;height:100%;';
    playSpan.innerHTML = PLAY_SVG;

    overlay.appendChild(pauseSpan);
    overlay.appendChild(playSpan);
    playBtn.appendChild(overlay);
    this._playOverlay = overlay;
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

    this._saved = {
      timeEl,
      timeText: timeEl ? timeEl.textContent : null,
      progressEl,
      progressTransform: progressEl ? progressEl.style.transform : '',
      scrubberEl,
      scrubberTransform: scrubberEl ? scrubberEl.style.transform : '',
      barEl,
      playBtn,
    };

    this._ensureStyle();
    this._ensurePlayOverlay(playBtn);
    p.classList?.add('vsc-reverse-active');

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

    const isInsidePlayer = (target) =>
      target && (target === p || (typeof p.contains === 'function' && p.contains(target)));

    this._onClick = (event) => {
      if (!this.active) {
        return;
      }
      const target = event.target;
      if (!target || typeof target.closest !== 'function' || !isInsidePlayer(target)) {
        return;
      }
      // Never intercept settings menu, quality selector, volume, captions, end-screen, ads, fullscreen, inputs, Debug HUD, or our controller.
      const recorder = typeof window !== 'undefined' ? window.__vscReverseRecorder : null;
      if (target.closest('.vsc-reverse-debug-hud')) {
        return;
      }
      if (
        target.closest(
          '.ytp-settings-menu, .ytp-popup, .ytp-settings-button, .ytp-mute-button, .ytp-volume-panel, .ytp-fullscreen-button, .ytp-subtitles-button, .ytp-size-button, .ytp-miniplayer-button, .ytp-next-button, .ytp-prev-button, .ytp-ce-element, .ytp-cards-teaser, .ytp-ad-skip-button, .ytp-endscreen-content, .ytp-chrome-bottom a, .ytp-autonav-toggle-button, input, textarea, [contenteditable="true"], vsc-controller'
        )
      ) {
        if (recorder?.isRecording?.()) {
          const hit = target.closest(
            '.ytp-mute-button, .ytp-volume-panel, .ytp-settings-button, .ytp-menuitem, .ytp-fullscreen-button, .ytp-subtitles-button, .ytp-size-button'
          );
          if (hit) {
            recorder.log('user_input', 'ui_click', {
              targetSelector: hit.className || hit.tagName,
              button: event.button,
              logicalSpeedBefore: this.video?.vsc?.logicalSpeed ?? this.video?.playbackRate ?? 1,
              ptsBefore: this.video?.vsc?.reverseController?.getPlayheadSec?.() ?? 0,
              videoTimeBefore: this.video?.currentTime ?? 0,
            });
          }
        }
        return;
      }
      if (target.closest('.ytp-play-button')) {
        event.preventDefault();
        event.stopImmediatePropagation();
        recorder?.log?.('user_input', 'ui_click', {
          targetSelector: '.ytp-play-button',
          button: event.button,
          logicalSpeedBefore: this.video?.vsc?.logicalSpeed ?? this.video?.playbackRate ?? 1,
          ptsBefore: this.video?.vsc?.reverseController?.getPlayheadSec?.() ?? 0,
          videoTimeBefore: this.video?.currentTime ?? 0,
        });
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
        recorder?.log?.('user_input', 'ui_click', {
          targetSelector: '.ytp-progress-bar',
          button: event.button,
          logicalSpeedBefore: this.video?.vsc?.logicalSpeed ?? this.video?.playbackRate ?? 1,
          ptsBefore: this.video?.vsc?.reverseController?.getPlayheadSec?.() ?? 0,
          videoTimeBefore: this.video?.currentTime ?? 0,
        });
        seekFromEvent(event, false);
        return;
      }
      // Allow double-click fullscreen to pass through undisturbed.
      if (event.detail >= 2) {
        return;
      }
      if (
        target === this.video ||
        target.classList?.contains('vsc-reverse-canvas') ||
        target.closest('.html5-video-container')
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        recorder?.log?.('user_input', 'ui_click', {
          targetSelector: target.classList?.contains('vsc-reverse-canvas')
            ? '.vsc-reverse-canvas'
            : '.html5-video-container',
          button: event.button,
          logicalSpeedBefore: this.video?.vsc?.logicalSpeed ?? this.video?.playbackRate ?? 1,
          ptsBefore: this.video?.vsc?.reverseController?.getPlayheadSec?.() ?? 0,
          videoTimeBefore: this.video?.currentTime ?? 0,
        });
        this.onTogglePause?.();
      }
    };

    this._onPointerDown = (event) => {
      if (!this.active || event.button !== 0) {
        return;
      }
      const target = event.target;
      if (
        isInsidePlayer(target) &&
        target?.closest?.('.ytp-progress-bar, .ytp-progress-bar-container')
      ) {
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

    // Use window capture phase so our handlers fire BEFORE YouTube's own player listeners.
    window.addEventListener('click', this._onClick, true);
    window.addEventListener('pointerdown', this._onPointerDown, true);
    window.addEventListener('pointermove', this._onPointerMove, true);
    window.addEventListener('pointerup', this._onPointerUp, true);
    window.addEventListener('pointercancel', this._onPointerCancel, true);
    window.addEventListener('blur', this._onWindowBlur);
  }

  /**
   * Update timestamp, scrubber, and non-destructive play/pause overlay state.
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

    // Non-destructive class toggle on .ytp-play-button — NEVER touch SVG paths or native attrs!
    if (s.playBtn?.classList) {
      s.playBtn.classList.toggle('vsc-reverse-playing', Boolean(isPlayingReverse));
      s.playBtn.classList.toggle('vsc-reverse-paused', !isPlayingReverse);
    }
  }

  restore() {
    if (!this.active) {
      return;
    }
    this.active = false;
    this.draggingScrubber = false;
    this._suppressNextBarClick = false;
    this._lastSeekSec = NaN;

    if (this._onClick) {
      window.removeEventListener('click', this._onClick, true);
    }
    if (this._onPointerDown) {
      window.removeEventListener('pointerdown', this._onPointerDown, true);
    }
    if (this._onPointerMove) {
      window.removeEventListener('pointermove', this._onPointerMove, true);
    }
    if (this._onPointerUp) {
      window.removeEventListener('pointerup', this._onPointerUp, true);
    }
    if (this._onPointerCancel) {
      window.removeEventListener('pointercancel', this._onPointerCancel, true);
    }
    if (this._onWindowBlur) {
      window.removeEventListener('blur', this._onWindowBlur);
    }
    this._onClick = null;
    this._onPointerDown = null;
    this._onPointerMove = null;
    this._onPointerUp = null;
    this._onPointerCancel = null;
    this._onWindowBlur = null;

    if (this._playOverlay) {
      this._playOverlay.remove?.();
      this._playOverlay = null;
    }

    const s = this._saved;
    this._saved = null;
    if (!s || !this.player) {
      return;
    }

    this.player.classList?.remove('vsc-reverse-active');
    if (s.playBtn?.classList) {
      s.playBtn.classList.remove('vsc-reverse-playing', 'vsc-reverse-paused');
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
  }
}

if (typeof window !== 'undefined') {
  window.VSC = window.VSC || {};
  window.VSC.YouTubeUiSync = YouTubeUiSync;
}
