import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SeekFallback } from '../../../src/reverse/seek-fallback.js';

function createSeekableVideo(initialTime = 10, duration = 60) {
  const listeners = new Map();
  let currentTime = initialTime;
  const video = {
    duration,
    paused: false,
    muted: false,
    playbackRate: 1.0,
    pause: vi.fn(() => {
      video.paused = true;
    }),
    play: vi.fn(() => {
      video.paused = false;
    }),
    addEventListener: vi.fn((type, fn) => {
      if (!listeners.has(type)) {
        listeners.set(type, new Set());
      }
      listeners.get(type).add(fn);
    }),
    removeEventListener: vi.fn((type, fn) => {
      listeners.get(type)?.delete(fn);
    }),
    dispatchSeeked: () => {
      const set = listeners.get('seeked');
      if (!set) {
        return;
      }
      for (const fn of [...set]) {
        set.delete(fn);
        fn({ type: 'seeked' });
      }
    },
    fastSeek: vi.fn((t) => {
      currentTime = t;
    }),
  };

  Object.defineProperty(video, 'currentTime', {
    get: () => currentTime,
    set: (v) => {
      currentTime = v;
    },
    configurable: true,
  });

  return video;
}

describe('SeekFallback (Tier 2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('issues single-flight seeked-gated backward steps and stops cleanly at 00:00', async () => {
    const video = createSeekableVideo(0.5, 60);
    const onReachStart = vi.fn();
    const times = [];

    const fallback = new SeekFallback(video, {
      onTimeUpdate: (t) => times.push(t),
      onReachStart,
    });

    fallback.start(-2.0, 0.5);
    expect(video.pause).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(16);
    expect(video.currentTime).toBeLessThan(0.5);
    expect(fallback.inFlight).toBe(true);

    // No overlapping seek issued until seeked fires
    const firstTarget = video.currentTime;
    await vi.advanceTimersByTimeAsync(200);
    expect(video.currentTime).toBe(firstTarget);

    video.dispatchSeeked();
    // Advance long enough for subsequent steps to hit 0
    for (let i = 0; i < 30 && fallback.running; i++) {
      await vi.advanceTimersByTimeAsync(50);
      video.dispatchSeeked();
    }

    expect(fallback.getPlayheadSec()).toBe(0);
    expect(onReachStart).toHaveBeenCalledTimes(1);
    expect(video.playbackRate).toBe(1.0); // Never writes negative playbackRate
  });

  it('uses fastSeek() at <= -4x and falls back to exact seek when stuck on same keyframe', async () => {
    const video = createSeekableVideo(20, 60);
    // Simulate keyframe snapping back to 20s on fastSeek
    video.fastSeek = vi.fn(() => {
      video.currentTime = 20;
    });

    const fallback = new SeekFallback(video);
    fallback.start(-4.0, 20);

    await vi.advanceTimersByTimeAsync(16);
    expect(video.fastSeek).toHaveBeenCalledTimes(1);

    // Trigger seeked while still at 20 -> triggers exact fallback seek < 20
    video.dispatchSeeked();
    expect(video.currentTime).toBeLessThan(20);
    fallback.stop();
  });

  it('recovers via watchdog timeout when seeked never fires', async () => {
    const video = createSeekableVideo(10, 60);
    const fallback = new SeekFallback(video);
    fallback.start(-1.0, 10);

    await vi.advanceTimersByTimeAsync(16);
    const first = video.currentTime;
    expect(first).toBeLessThan(10);

    // Do not fire seeked; watchdog (2000ms) advances anyway when readyState >= 3
    await vi.advanceTimersByTimeAsync(2050);
    expect(fallback.getPlayheadSec()).toBeCloseTo(first, 3);
    fallback.stop();
  });

  it('pauses on visibility hidden and cancels pending timers', async () => {
    const video = createSeekableVideo(10, 60);
    const fallback = new SeekFallback(video);
    fallback.start(-1.0, 10);

    fallback.handleVisibilityChange(true);
    const before = video.currentTime;
    await vi.advanceTimersByTimeAsync(2000);
    expect(video.currentTime).toBe(before);

    fallback.handleVisibilityChange(false);
    await vi.advanceTimersByTimeAsync(16);
    expect(video.currentTime).toBeLessThan(before);
    fallback.stop();
  });
});
