import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  installChromeMock,
  cleanupChromeMock,
  resetMockStorage,
} from '../../helpers/chrome-mock.js';
import { createMockVideo, createMockDOM } from '../../helpers/test-utils.js';
import {
  formatMediaTime,
  REVERSE_DEFAULTS,
  REVERSE_MODES,
} from '../../../src/reverse/constants.js';
import { SegmentStore } from '../../../src/reverse/segment-store.js';
import { ReverseWorkerEngine } from '../../../src/reverse/gop-worker.js';
import { SeekFallback } from '../../../src/reverse/seek-fallback.js';
import { YouTubeUiSync } from '../../../src/reverse/youtube-ui-sync.js';

function makeBox(type, payloadBytes) {
  const size = 8 + payloadBytes.byteLength;
  const out = new Uint8Array(size);
  out[0] = (size >>> 24) & 0xff;
  out[1] = (size >>> 16) & 0xff;
  out[2] = (size >>> 8) & 0xff;
  out[3] = size & 0xff;
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(payloadBytes, 8);
  return out;
}

class MockEncodedVideoChunk {
  constructor(init) {
    Object.assign(this, init);
  }
}

class MockEncodedAudioChunk {
  constructor(init) {
    Object.assign(this, init);
  }
}

function createMockFrame(tsUs) {
  return {
    timestamp: tsUs,
    duration: 33333,
    format: 'NV12',
    codedWidth: 4,
    codedHeight: 4,
    visibleRect: { x: 0, y: 0, width: 4, height: 4 },
    colorSpace: { matrix: 'bt709', fullRange: false },
    allocationSize: () => 24,
    copyTo: async (dst) => {
      dst.fill(tsUs & 0xff);
      return [
        { offset: 0, stride: 4 },
        { offset: 16, stride: 4 },
      ];
    },
    close: vi.fn(),
  };
}

describe('Live YouTube/Brave Regression Suite (Bugs 1-5)', () => {
  let mockDOM;

  beforeEach(() => {
    installChromeMock();
    resetMockStorage();
    mockDOM = createMockDOM();
    delete window.__vscMseTap;
    delete window.__vscReverseDiag;
  });

  afterEach(() => {
    cleanupChromeMock();
    delete window.__vscMseTap;
    delete window.__vscReverseDiag;
    vi.useRealTimers();
    mockDOM?.cleanup();
  });

  // --- BUG 1 ---
  it('Bug 1: SegmentStore discards aborted partial bytes, removes tracks, and supersedes overlapping initId', () => {
    const store = new SegmentStore();
    store.registerTrack({ sourceId: 'ms-1', trackId: 'v1', kind: 'video', mimeType: 'video/mp4' });

    const init1 = makeBox('moov', new Uint8Array([1, 2, 3, 4]));
    const seg1 = makeBox('mdat', new Uint8Array([10, 11, 12]));
    const partial = makeBox('mdat', new Uint8Array([99, 98, 97, 96])).subarray(0, 6);

    store.appendSegment({ sourceId: 'ms-1', trackId: 'v1', kind: 'video', bytes: init1 });
    const em1 = store.appendSegment({
      sourceId: 'ms-1',
      trackId: 'v1',
      kind: 'video',
      bytes: seg1,
    });
    store.setSegmentRange(em1[0].segSeq, 0, 2);

    // Partial box aborted mid-append must not corrupt the next init segment.
    store.appendSegment({ sourceId: 'ms-1', trackId: 'v1', kind: 'video', bytes: partial });
    store.discardPending('v1');

    const init2 = makeBox('moov', new Uint8Array([5, 6, 7, 8]));
    const res = store.appendSegment({
      sourceId: 'ms-1',
      trackId: 'v1',
      kind: 'video',
      bytes: init2,
    });
    expect(res.some((r) => r.isInitMarker && r.initChanged)).toBe(true);

    const seg2 = makeBox('mdat', new Uint8Array([20, 21, 22]));
    const em2 = store.appendSegment({
      sourceId: 'ms-1',
      trackId: 'v1',
      kind: 'video',
      bytes: seg2,
    });
    store.setSegmentRange(em2[0].segSeq, 0, 2);

    // Overlapping older initId segment is superseded so qualities never interleave.
    const remaining = store.getSegmentsForTrack('ms-1', 'video');
    expect(remaining.length).toBe(1);
    expect(remaining[0].segSeq).toBe(em2[0].segSeq);

    store.removeTrack('v1');
    expect(store.getSegmentsForTrack('ms-1', 'video').length).toBe(0);
  });

  it('Bug 1: Worker closes old VideoDecoder without flush() on quality switch and emits quality-switch-start/ready', async () => {
    const events = [];
    let flushCalls = 0;
    let closeCalls = 0;

    class SwitchDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this.state = 'configured';
        this.decodeQueueSize = 0;
        this._pending = [];
      }
      configure() {}
      decode(chunk) {
        this._pending.push(chunk.timestamp);
      }
      async flush() {
        flushCalls += 1;
        for (const ts of this._pending) {
          this._output(createMockFrame(ts));
        }
        this._pending = [];
      }
      close() {
        closeCalls += 1;
        this.state = 'closed';
      }
    }

    const engine = new ReverseWorkerEngine({
      postMain: (m) => events.push(m),
      VideoDecoderCtor: SwitchDecoder,
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
      createRenderer: () => ({
        init: () => true,
        resize: () => {},
        renderFrame: () => {},
        destroy: () => {},
      }),
    });

    engine.sourceId = 'ms-1';
    engine.initialized = true;
    engine.renderer = engine.createRenderer();
    engine.demuxer.initCache.set('init-1', {
      initId: 'init-1',
      videoConfig: { codec: 'avc1.640028', codedWidth: 4, codedHeight: 4 },
    });
    engine.demuxer.initCache.set('init-2', {
      initId: 'init-2',
      videoConfig: { codec: 'avc1.4d401f', codedWidth: 4, codedHeight: 4 },
    });
    engine.gops = [
      {
        gopId: 'g1',
        initId: 'init-1',
        segSeqs: [],
        startPtsUs: 0,
        endPtsUs: 100000,
        chunks: [
          {
            type: 'key',
            timestampUs: 0,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 1,
          },
        ],
      },
    ];

    await engine._startFromPlayhead(0);
    const flushesBeforeSwitch = flushCalls;
    engine._beginQualitySwitch('init-2');

    expect(closeCalls).toBe(1);
    expect(flushCalls).toBe(flushesBeforeSwitch); // Must NOT call flush() on switch cancel
    expect(events.some((e) => e.type === 'quality-switch-start' && e.initId === 'init-2')).toBe(
      true
    );
    expect(engine.qualitySwitching).toBe(true);

    engine.gops = [
      {
        gopId: 'g2',
        initId: 'init-2',
        segSeqs: [],
        startPtsUs: 0,
        endPtsUs: 100000,
        chunks: [
          {
            type: 'key',
            timestampUs: 0,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-2',
            segSeq: 2,
          },
        ],
      },
    ];
    await engine._startFromPlayhead(0, { fromQualitySwitch: true });
    expect(engine.qualitySwitching).toBe(false);
    expect(events.some((e) => e.type === 'quality-switch-ready')).toBe(true);
    engine.destroy();
  });

  it('Bug 1: Exiting reverse snaps resumePos into buffered range and triggers forward recovery when stuck', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    vi.useFakeTimers();

    const video = createMockVideo({
      playbackRate: 1.0,
      currentTime: 50,
      duration: 100,
      paused: false,
      readyState: 2,
    });
    Object.defineProperty(video, 'buffered', {
      value: {
        length: 1,
        start: () => 55,
        end: () => 70,
      },
      configurable: true,
    });
    video.play = vi.fn(() => Promise.resolve());
    mockDOM.container.appendChild(video);

    const eventManager = new window.VSC.EventManager(config, null);
    const actionHandler = new window.VSC.ActionHandler(config, eventManager);
    eventManager.actionHandler = actionHandler;
    new window.VSC.VideoController(video, mockDOM.container, config, actionHandler);

    actionHandler.adjustSpeed(video, -1.0);
    video.vsc.reverseController.playheadSec = 50; // Fell into removed gap [0..55]
    actionHandler.resetSpeed(video, 1.0);

    // Snapped safely into [55, 70] instead of deadlocking at unbuffered 50
    expect(video.currentTime).toBe(55);
    expect(video.play).toHaveBeenCalledTimes(1);

    // Simulate video still stuck at readyState=2 after exiting reverse
    Object.defineProperty(video, 'paused', { value: false, configurable: true });
    Object.defineProperty(video, 'readyState', { value: 2, configurable: true });
    vi.advanceTimersByTime(REVERSE_DEFAULTS.forwardRecoveryTimeoutMs + 50);
    expect(video.play).toHaveBeenCalledTimes(2);
    expect(video.currentTime).toBeCloseTo(55.05, 2);
  });

  // --- BUG 2 ---
  it('Bug 2: ReverseController strictly serializes backward fetch nudges and avoids aborting slow downloads', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    vi.useFakeTimers();
    const video = createMockVideo({ currentTime: 40, duration: 120, readyState: 2 });
    let seeks = 0;
    const origDesc = Object.getOwnPropertyDescriptor(video, 'currentTime');
    let curVal = 40;
    Object.defineProperty(video, 'currentTime', {
      get: () => (origDesc?.get ? origDesc.get.call(video) : curVal),
      set: (v) => {
        seeks += 1;
        curVal = v;
      },
      configurable: true,
    });
    mockDOM.container.appendChild(video);
    const eventManager = new window.VSC.EventManager(config, null);
    const actionHandler = new window.VSC.ActionHandler(config, eventManager);
    eventManager.actionHandler = actionHandler;
    const vc = new window.VSC.VideoController(video, mockDOM.container, config, actionHandler);
    const rc = new window.VSC.ReverseController(video, vc, config);
    rc.mode = REVERSE_MODES.TIER1_PLAYING;

    rc._handleNeedEarlierHistory(12, 20);
    expect(seeks).toBe(1);
    expect(rc.pendingNudge).toBe(true);

    // Even past cooldown, must NOT issue a second nudge while first is in flight
    vi.advanceTimersByTime(REVERSE_DEFAULTS.nudgeCooldownMs + 500);
    rc._handleNeedEarlierHistory(12, 20);
    expect(seeks).toBe(1);

    // Settling via seeked clears pendingNudge cleanly
    video.dispatchEvent({ type: 'seeked' });
    expect(rc.pendingNudge).toBe(false);
    rc.destroy();
  });

  it('Bug 2: SeekFallback holds playhead steady on starvation timeout and auto-resumes on canplay', () => {
    vi.useFakeTimers();
    const video = createMockVideo({ currentTime: 10, duration: 60, readyState: 1 });
    const bufEvents = [];
    const fb = new SeekFallback(video, {
      onBufferingChange: (b) => bufEvents.push(b),
    });

    fb.start(-1.0, 10);
    vi.advanceTimersByTime(REVERSE_DEFAULTS.seekWatchdogMs + 100);
    expect(fb.buffering).toBe(true);
    expect(fb.getPlayheadSec()).toBe(10); // Did NOT drift while starved
    expect(bufEvents).toContain(true);

    Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
    video.dispatchEvent({ type: 'canplay' });
    expect(fb.buffering).toBe(false);
    expect(bufEvents[bufEvents.length - 1]).toBe(false);
    fb.stop();
  });

  it('Bug 2: Worker emits buffering=true on GOP starvation and wakes prefetch when new segments arrive', async () => {
    const events = [];
    class StarveDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this.state = 'configured';
        this.decodeQueueSize = 0;
        this._pending = [];
      }
      configure() {}
      decode(chunk) {
        this._pending.push(chunk.timestamp);
      }
      async flush() {
        for (const ts of this._pending) {
          this._output(createMockFrame(ts));
        }
        this._pending = [];
      }
      close() {
        this.state = 'closed';
      }
    }

    const engine = new ReverseWorkerEngine({
      postMain: (m) => events.push(m),
      VideoDecoderCtor: StarveDecoder,
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
      createRenderer: () => ({
        init: () => true,
        resize: () => {},
        renderFrame: () => {},
        destroy: () => {},
      }),
    });
    engine.sourceId = 'ms-1';
    engine.initialized = true;
    engine.renderer = engine.createRenderer();
    engine.demuxer.initCache.set('init-1', {
      initId: 'init-1',
      videoConfig: { codec: 'avc1.4d401f', codedWidth: 4, codedHeight: 4 },
    });
    engine.gops = [
      {
        gopId: 'g2',
        initId: 'init-1',
        segSeqs: [],
        startPtsUs: 2000000,
        endPtsUs: 2033333,
        chunks: [
          {
            type: 'key',
            timestampUs: 2000000,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 2,
          },
        ],
      },
    ];
    engine.store.segments.set(2, {
      segSeq: 2,
      sourceId: 'ms-1',
      kind: 'video',
      startSec: 2.0,
      endSec: 2.04,
    });

    await engine._startFromPlayhead(2.0);
    const fakeNow = engine.baseWallMs + 50;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    try {
      engine.handleTick(fakeNow);
      expect(engine.buffering).toBe(true);
      expect(events.some((e) => e.type === 'buffering' && e.buffering === true)).toBe(true);

      // Earlier segment arrives after network recovery
      engine.gops.unshift({
        gopId: 'g1',
        initId: 'init-1',
        segSeqs: [],
        startPtsUs: 1000000,
        endPtsUs: 2000000,
        chunks: [
          {
            type: 'key',
            timestampUs: 1000000,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 1,
          },
        ],
      });
      engine.store.segments.set(1, {
        segSeq: 1,
        sourceId: 'ms-1',
        kind: 'video',
        startSec: 1.0,
        endSec: 1.04,
      });
      await engine._prefetchPreviousGop(0, engine.generation);
      expect(engine.buffering).toBe(false);
      expect(events.some((e) => e.type === 'buffering' && e.buffering === false)).toBe(true);

      // EOS arriving while an earlier segment is still demuxing must NOT prematurely emit reach-start
      engine.standbySlot = null;
      engine.activeFrameIdx = 0;
      engine.basePtsSec = 2.0;
      engine.videoEos = true;
      engine.demuxPendingCount = 1;
      engine.gops = [engine.gops[1]];
      engine.handleTick(engine.baseWallMs + 100);
      expect(events.some((e) => e.type === 'reach-start')).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
    engine.destroy();
  });

  // --- BUG 3 ---
  it('Bug 3: Worker emits stitched reversed planar audio-block over mainPort for top-level AudioContext playback', async () => {
    const mainEvents = [];
    class MockAudioDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this.state = 'configured';
        this._pending = [];
      }
      configure() {}
      decode(chunk) {
        this._pending.push(chunk.timestamp);
      }
      async flush() {
        for (const ts of this._pending) {
          this._output({
            timestamp: ts,
            sampleRate: 48000,
            numberOfChannels: 2,
            numberOfFrames: 2,
            copyTo: (dest, opts) => {
              const offset = opts.planeIndex * 100;
              dest[0] = ts + offset + 1;
              dest[1] = ts + offset + 2;
            },
            close: vi.fn(),
          });
        }
        this._pending = [];
      }
      close() {
        this.state = 'closed';
      }
    }

    const engine = new ReverseWorkerEngine({
      postMain: (m) => mainEvents.push(m),
      AudioDecoderCtor: MockAudioDecoder,
      EncodedAudioChunkCtor: MockEncodedAudioChunk,
    });
    engine.sourceId = 'ms-1';
    engine._rate = -1.0;
    engine.audioEnabled = true;
    engine.store.registerTrack({
      sourceId: 'ms-1',
      trackId: 'a1',
      kind: 'audio',
      mimeType: 'audio/webm; codecs="opus"',
    });
    engine.store.segments.set(1, {
      segSeq: 1,
      sourceId: 'ms-1',
      trackId: 'a1',
      kind: 'audio',
      initId: 'init-op',
      startSec: 0,
      endSec: 1,
    });
    engine.demuxer.initCache.set('init-op', {
      initId: 'init-op',
      audioConfig: { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 },
    });
    engine.audioChunksBySeg.set(1, [
      {
        type: 'key',
        timestampUs: 0,
        durationUs: 1000,
        data: new Uint8Array(1),
        initId: 'init-op',
        segSeq: 1,
      },
      {
        type: 'key',
        timestampUs: 1000,
        durationUs: 1000,
        data: new Uint8Array(1),
        initId: 'init-op',
        segSeq: 1,
      },
    ]);
    engine.audioNextTargetUs = 2000;
    engine.playheadSec = 0.002;

    await engine._pumpAudioBatch();
    const blk = mainEvents.find((m) => m.type === 'audio-block');
    expect(blk).toBeDefined();
    expect(blk.numberOfChannels).toBe(2);
    expect(blk.numberOfFrames).toBe(4);
    expect(blk.startMediaTimeUs).toBe(0);
    expect(blk.endMediaTimeUs).toBe(2000);
    // Newest chunk (synthTs=1000) reversed first, then oldest chunk (synthTs=0) reversed
    expect(Array.from(blk.channels[0])).toEqual([1002, 1001, 2, 1]);
    expect(Array.from(blk.channels[1])).toEqual([1102, 1101, 102, 101]);
    expect(engine.getStats().audioTrackCaptured).toBe(true);
    expect(engine.getStats().audioCodec).toBe('opus');
    expect(engine.getStats().decodedAudioBlocks).toBe(1);
    engine.destroy();
  });

  it('Bug 3: ReverseController plays audio-block on top-level AudioContext, syncs gain/mute, and populates __vscReverseDiag', async () => {
    const scheduled = [];
    const createdGain = { gain: { value: 1 }, connect: vi.fn() };
    class FakeAudioContext {
      constructor() {
        this.state = 'suspended';
        this.currentTime = 0;
        this.destination = {};
      }
      createGain() {
        return createdGain;
      }
      createBuffer(ch, frames, sr) {
        const data = Array.from({ length: ch }, () => new Float32Array(frames));
        return {
          duration: frames / sr,
          copyToChannel: (src, idx) => data[idx].set(src),
          _data: data,
        };
      }
      createBufferSource() {
        const node = {
          buffer: null,
          playbackRate: { setValueAtTime: vi.fn() },
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn((when) =>
            scheduled.push({ when, rate: node.playbackRate.setValueAtTime.mock.calls[0]?.[0] })
          ),
          stop: vi.fn(),
        };
        return node;
      }
      resume() {
        this.state = 'running';
        return Promise.resolve();
      }
      close() {
        this.state = 'closed';
        return Promise.resolve();
      }
    }

    const origAudioCtx = window.AudioContext;
    const origTap = window.__vscMseTap;
    const origVideoDecoder = window.VideoDecoder;
    const origOffscreen = window.OffscreenCanvas;
    window.AudioContext = FakeAudioContext;
    window.VideoDecoder = class {};
    window.OffscreenCanvas = class {};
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
      Object.defineProperty(video, 'volume', { value: 0.75, configurable: true });
      mockDOM.container.appendChild(video);

      const eventManager = new window.VSC.EventManager(config, null);
      const actionHandler = new window.VSC.ActionHandler(config, eventManager);
      eventManager.actionHandler = actionHandler;
      const vc = new window.VSC.VideoController(video, mockDOM.container, config, actionHandler);
      const rc = new window.VSC.ReverseController(video, vc, config);

      rc.setSpeed(-1.5);
      expect(rc._audioCtx.state).toBe('running'); // Resumed synchronously on user gesture
      expect(createdGain.gain.value).toBe(0.75);

      rc._onWorkerMessage({
        type: 'audio-block',
        epoch: 0,
        seq: 0,
        startMediaTimeUs: 9600000,
        endMediaTimeUs: 10000000,
        sampleRate: 48000,
        numberOfChannels: 1,
        numberOfFrames: 19200,
        channels: [new Float32Array(19200).fill(0.5)],
      });

      expect(scheduled.length).toBe(1);
      expect(scheduled[0].rate).toBe(1.5);
      expect(window.__vscReverseDiag.playedAudioBlocks).toBe(1);
      expect(window.__vscReverseDiag.audioContextState).toBe('running');

      // Upcoming reverse lookahead block BELOW playheadSec (e.g. 1.0s earlier) MUST schedule
      rc._onWorkerMessage({
        type: 'audio-block',
        epoch: 0,
        seq: 1,
        startMediaTimeUs: 8600000,
        endMediaTimeUs: 9000000,
        sampleRate: 48000,
        numberOfChannels: 1,
        numberOfFrames: 19200,
        channels: [new Float32Array(19200).fill(0.5)],
      });
      expect(scheduled.length).toBe(2);

      // Stale block ABOVE playheadSec (already passed in reverse) MUST be dropped
      rc._onWorkerMessage({
        type: 'audio-block',
        epoch: 0,
        seq: 2,
        startMediaTimeUs: 11000000,
        endMediaTimeUs: 11400000,
        sampleRate: 48000,
        numberOfChannels: 1,
        numberOfFrames: 19200,
        channels: [new Float32Array(19200).fill(0.5)],
      });
      expect(scheduled.length).toBe(2);

      rc.toggleUserMute();
      expect(createdGain.gain.value).toBe(0);

      rc.deactivate();
    } finally {
      window.AudioContext = origAudioCtx;
      window.__vscMseTap = origTap;
      window.VideoDecoder = origVideoDecoder;
      window.OffscreenCanvas = origOffscreen;
    }
  });

  // --- BUG 4 & BUG 5 ---
  it('Bugs 4 & 5: YouTubeUiSync formats H:MM:SS, updates scrubber, mirrors play/pause button, intercepts clicks, and restores DOM', () => {
    expect(formatMediaTime(10235)).toBe('2:50:35');
    expect(formatMediaTime(125)).toBe('2:05');
    expect(formatMediaTime(0)).toBe('0:00');

    const player = document.createElement('div');
    player.className = 'html5-video-player paused-mode';
    player.innerHTML = `
      <div class="html5-video-container"><video id="ytv"></video></div>
      <div class="ytp-pause-overlay" style="display:block"></div>
      <div class="ytp-progress-bar" style="width:200px"><div class="ytp-play-progress"></div><div class="ytp-scrubber-container"></div></div>
      <button class="ytp-play-button" aria-label="Play (k)" title="Play (k)"><svg><path d="M 12,26 18.5,22 18.5,14 12,10 z"></path></svg></button>
      <button class="ytp-settings-button"></button>
      <span class="ytp-time-current">2:50:35</span>
    `;
    document.body.appendChild(player);

    const video = player.querySelector('#ytv');
    Object.defineProperty(video, 'duration', { value: 10800, configurable: true });
    const bar = player.querySelector('.ytp-progress-bar');
    bar.getBoundingClientRect = () => ({ left: 100, width: 200, top: 0, height: 10 });
    Object.defineProperty(bar, 'clientWidth', { value: 200, configurable: true });

    const onTogglePause = vi.fn();
    const onSeek = vi.fn();
    const sync = new YouTubeUiSync(video, { onTogglePause, onSeek });
    expect(sync.isYouTube()).toBe(true);

    sync.attach();
    sync.sync(10200, true, true);

    expect(player.querySelector('.ytp-time-current').textContent).toBe('2:50:00');
    expect(player.querySelector('.ytp-play-progress').style.transform).toContain('scaleX(');
    expect(player.querySelector('.ytp-scrubber-container').style.transform).toContain(
      'translateX('
    );
    expect(player.classList.contains('vsc-reverse-active')).toBe(true);
    expect(player.querySelector('.ytp-play-button').classList.contains('vsc-reverse-playing')).toBe(
      true
    );
    expect(player.querySelector('.ytp-pause-overlay').style.display).toBe('block'); // never mutated inline!

    // Clicking play/pause button toggles reverse instead of waking native playback
    player
      .querySelector('.ytp-play-button')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    // Clicking settings button is NOT intercepted
    player
      .querySelector('.ytp-settings-button')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    // Clicking progress bar midpoint seeks to 5400s
    bar.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 200 }));
    expect(onSeek).toHaveBeenCalledWith(5400);

    // Restoring puts YouTube DOM right back
    sync.restore();
    expect(player.querySelector('.ytp-time-current').textContent).toBe('2:50:35');
    expect(player.querySelector('.ytp-play-button').getAttribute('aria-label')).toBe('Play (k)');
    expect(player.querySelector('.ytp-pause-overlay').style.display).toBe('block');
    expect(player.classList.contains('paused-mode')).toBe(true);
    player.remove();
  });
});
