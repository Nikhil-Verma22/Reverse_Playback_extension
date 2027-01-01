import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockDOM, createMockVideo } from '../../helpers/test-utils.js';
import { ReverseWorkerEngine } from '../../../src/reverse/gop-worker.js';
import { SegmentStore } from '../../../src/reverse/segment-store.js';
import { YouTubeUiSync } from '../../../src/reverse/youtube-ui-sync.js';
import { REVERSE_DEFAULTS, REVERSE_MODES } from '../../../src/reverse/constants.js';
import { loadCoreModules } from '../../helpers/module-loader.js';

describe('Phase 2 Hardening Regressions', () => {
  it('uses codec-aware preroll (10 frames for Opus) and keeps decoding audio after epoch flush/seek', async () => {
    const events = [];
    let audioDecoderCount = 0;

    class FakeEncodedAudioChunk {
      constructor(init) {
        Object.assign(this, init);
      }
    }

    class FakeAudioDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        audioDecoderCount += 1;
        this.output = output;
        this.state = 'unconfigured';
        this.pending = [];
      }
      configure() {
        this.state = 'configured';
      }
      decode(chunk) {
        this.pending.push(chunk);
      }
      async flush() {
        for (const chunk of this.pending) {
          this.output({
            numberOfChannels: 1,
            numberOfFrames: 64,
            sampleRate: 48000,
            copyTo(dst) {
              for (let i = 0; i < dst.length; i++) {
                dst[i] = 0.25;
              }
            },
            close() {},
          });
          void chunk;
        }
        this.pending = [];
      }
      close() {
        this.state = 'closed';
      }
    }

    const engine = new ReverseWorkerEngine({
      postMain: (msg) => events.push(msg),
      AudioDecoderCtor: FakeAudioDecoder,
      EncodedAudioChunkCtor: FakeEncodedAudioChunk,
      useMainAudio: true,
    });
    engine.sourceId = 'ms-1';
    engine.initialized = true;
    engine.paused = false;
    engine._rate = -1.0;
    engine.playheadSec = 2.4;
    engine.audioNextTargetUs = 2400000;
    engine.demuxer.initCache.set('a-init-1', {
      initId: 'a-init-1',
      audioConfig: { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 },
    });
    engine.store.segments.set(1, {
      segSeq: 1,
      sourceId: 'ms-1',
      trackId: 't-a',
      kind: 'audio',
      initId: 'a-init-1',
      startSec: 0,
      endSec: 2.4,
      pinCount: 0,
    });
    const chunks = [];
    for (let i = 0; i < 120; i++) {
      chunks.push({
        type: 'key',
        timestampUs: i * 20000,
        durationUs: 20000,
        data: new Uint8Array(4),
        initId: 'a-init-1',
        segSeq: 1,
      });
    }
    engine.audioChunksBySeg.set(1, chunks);

    expect(REVERSE_DEFAULTS.audioPrerollFramesOpus).toBe(10);

    await engine._pumpAudioBatch();
    expect(events.filter((e) => e.type === 'audio-block')).toHaveLength(1);
    expect(audioDecoderCount).toBe(1);

    // Simulate seek/pause/speed-change bumping audioEpoch while reusing the SAME AudioDecoder
    engine.handleSeek(2.0);
    await engine._pumpAudioBatch();
    expect(audioDecoderCount).toBe(1);
    expect(events.filter((e) => e.type === 'audio-block')).toHaveLength(2);
    expect(engine.decodedAudioBlocks).toBe(2);

    // Simulate pause + resume resetting audioNextTargetUs cleanly
    engine.handlePause();
    expect(engine.audioNextTargetUs).toBe(2000000);
    engine.handleResume();
    await engine._pumpAudioBatch();
    expect(events.filter((e) => e.type === 'audio-block').length).toBeGreaterThanOrEqual(3);

    engine.destroy();
  });

  it('catches synchronous frame.copyTo() throws without leaking openVideoFrames', () => {
    const engine = new ReverseWorkerEngine({ postMain: () => {} });
    engine.targetDims = { width: 16, height: 16, scale: 1 };
    const ctx = {
      gen: engine.generation,
      targetW: 16,
      targetH: 16,
      frames: [],
      pendingCopies: new Set(),
      copyChain: Promise.resolve(),
    };
    engine._activeDecodeContext = ctx;

    let closed = false;
    const throwingFrame = {
      format: 'NV12',
      codedWidth: 16,
      codedHeight: 16,
      visibleRect: { x: 0, y: 0, width: 16, height: 16 },
      timestamp: 100000,
      duration: 33333,
      colorSpace: { matrix: 'bt709', fullRange: false },
      allocationSize: () => 16 * 16 * 1.5,
      copyTo: () => {
        throw new Error('sync copyTo failure');
      },
      close: () => {
        closed = true;
      },
    };

    engine._onDecoderOutput(throwingFrame);
    expect(closed).toBe(true);
    expect(engine.openVideoFrames).toBe(0);
    expect(engine.closedVideoFrames).toBe(1);
    engine.destroy();
  });

  it('supersedes partially overlapping cross-initId segments in SegmentStore', () => {
    const store = new SegmentStore();
    store.registerTrack({ sourceId: 'ms-1', trackId: 't-v', kind: 'video', mimeType: 'video/mp4' });
    const initA = new Uint8Array([
      0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76,
    ]);
    const initB = new Uint8Array([
      0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 9, 0x6d, 0x6f, 0x6f, 0x76, 1,
    ]);
    const segPayload = new Uint8Array([
      0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66, 0, 0, 0, 8, 0x6d, 0x64, 0x61, 0x74,
    ]);

    const [s1] = store.appendSegment({
      sourceId: 'ms-1',
      trackId: 't-v',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: new Uint8Array([...initA, ...segPayload]),
    });
    store.setSegmentRange(s1.segSeq, 0, 2.0);

    const emittedB = store.appendSegment({
      sourceId: 'ms-1',
      trackId: 't-v',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: new Uint8Array([...initB, ...segPayload]),
    });
    const mediaB = emittedB.find((e) => !e.isInitMarker);
    // Shorter 1.0s segment partially overlapping the older 2.0s segment must supersede it
    store.setSegmentRange(mediaB.segSeq, 0, 1.0);
    expect(store.segments.has(s1.segSeq)).toBe(false);
    expect(store.segments.has(mediaB.segSeq)).toBe(true);
  });

  it('YouTubeUiSync uses non-destructive overlay classes (never mutates YouTube SVG DOM) and deduplicates bar click seek', () => {
    const player = document.createElement('div');
    player.className = 'html5-video-player playing-mode';
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 100, configurable: true });
    const bar = document.createElement('div');
    bar.className = 'ytp-progress-bar';
    bar.getBoundingClientRect = () => ({ left: 0, width: 100, top: 0, height: 10 });
    const btn = document.createElement('button');
    btn.className = 'ytp-play-button';
    btn.setAttribute('aria-label', 'Pause (k)');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    const pauseD = 'M 12,26 16,26 16,10 12,10 z M 21,26 25,26 25,10 21,10 z';
    pathEl.setAttribute('d', pauseD);
    svg.appendChild(pathEl);
    btn.appendChild(svg);
    player.append(video, bar, btn);
    document.body.appendChild(player);

    const originalSvgHtml = svg.outerHTML;
    const onSeek = vi.fn();
    const ui = new YouTubeUiSync(video, { onSeek, onTogglePause: vi.fn() });
    ui.attach();
    ui.sync(50, false, true);
    expect(btn.classList.contains('vsc-reverse-paused')).toBe(true);
    expect(btn.classList.contains('vsc-reverse-playing')).toBe(false);
    // YouTube's internal SVG & attributes must remain 100% untouched!
    expect(pathEl.getAttribute('d')).toBe(pauseD);
    expect(svg.outerHTML).toBe(originalSvgHtml);
    expect(btn.getAttribute('aria-label')).toBe('Pause (k)');

    // pointerdown -> pointerup -> click at same position should fire exactly 1 seek
    bar.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 25 }));
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 25 }));
    bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 25 }));
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(25);

    ui.restore();
    expect(btn.classList.contains('vsc-reverse-paused')).toBe(false);
    expect(btn.classList.contains('vsc-reverse-playing')).toBe(false);
    expect(btn.querySelector('.vsc-yt-play-overlay')).toBeNull();
    expect(svg.outerHTML).toBe(originalSvgHtml);
    player.remove();
  });

  describe('ReverseController Tier 2 fallback cleanup', () => {
    let mockDOM;
    beforeEach(async () => {
      mockDOM = createMockDOM();
      await loadCoreModules();
    });

    it('suspends singleton AudioContext on Tier 2 entry, closes on destroy, and refreshes __vscReverseDiag immediately', async () => {
      const closeSpy = vi.fn(() => Promise.resolve());
      const suspendSpy = vi.fn(() => Promise.resolve());
      const origAudioCtx = window.AudioContext;
      const origTap = window.__vscMseTap;
      window.AudioContext = class {
        constructor() {
          this.state = 'running';
          this.currentTime = 0;
        }
        createGain() {
          return {
            gain: { value: 1, cancelScheduledValues: vi.fn(), setValueAtTime: vi.fn() },
            connect: vi.fn(),
          };
        }
        resume() {
          this.state = 'running';
          return Promise.resolve();
        }
        suspend() {
          this.state = 'suspended';
          return suspendSpy();
        }
        close() {
          this.state = 'closed';
          return closeSpy();
        }
      };
      window.__vscMseTap = {
        isDisabled: () => false,
        hasDrm: () => false,
        getSourceIdForVideo: () => 'ms-1',
      };
      try {
        const config = window.VSC.videoSpeedConfig;
        await config.load();
        config.settings.reverseAudioEnabled = true;
        const video = createMockVideo({ currentTime: 10, duration: 60, muted: false });
        mockDOM.container.appendChild(video);
        const eventManager = new window.VSC.EventManager(config, null);
        const actionHandler = new window.VSC.ActionHandler(config, eventManager);
        eventManager.actionHandler = actionHandler;
        const vc = new window.VSC.VideoController(video, mockDOM.container, config, actionHandler);
        const rc = new window.VSC.ReverseController(video, vc, config);

        rc._ensureTopLevelAudio();
        rc._enterTier2(-1.0, 'drm');
        expect(suspendSpy).toHaveBeenCalledTimes(1);
        expect(closeSpy).toHaveBeenCalledTimes(0);
        expect(rc.getMode()).toBe(REVERSE_MODES.TIER2_PLAYING);
        expect(window.__vscReverseDiag.tier).toBe(2);
        expect(window.__vscReverseDiag.mode).toBe(REVERSE_MODES.TIER2_PLAYING);
        expect(window.__vscReverseDiag.audioContextState).toBe('suspended');
        rc.deactivate();
        expect(closeSpy).toHaveBeenCalledTimes(0);
        rc.destroy();
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        window.AudioContext = origAudioCtx;
        window.__vscMseTap = origTap;
      }
    });
  });
});
