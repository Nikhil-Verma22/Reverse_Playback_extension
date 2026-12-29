import { describe, it, expect, vi } from 'vitest';
import { ReverseWorkerEngine } from '../../../src/reverse/gop-worker.js';

function createMockVideoFrame(tsUs, opts = {}) {
  let closed = false;
  return {
    timestamp: tsUs,
    duration: 33333,
    format: opts.format ?? 'NV12',
    codedWidth: 4,
    codedHeight: 4,
    visibleRect: { x: 0, y: 0, width: 4, height: 4 },
    colorSpace: { matrix: 'bt709', fullRange: false },
    allocationSize: () => 24,
    copyTo: async (dst) => {
      if (opts.throwSync) {
        throw new Error('sync copyTo error');
      }
      dst.fill(tsUs & 0xff);
      return [
        { offset: 0, stride: 4 },
        { offset: 16, stride: 4 },
      ];
    },
    close: vi.fn(() => {
      closed = true;
    }),
    isClosed: () => closed,
  };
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

describe('ReverseWorkerEngine (Ping-Pong GOP & Hygiene)', () => {
  it('sorts B-frame outputs by PTS descending during backward presentation and closes all VideoFrames', async () => {
    const renderedPts = [];
    const mainEvents = [];
    const createdFrames = [];
    let decodedCount = 0;

    class MockVideoDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this.state = 'unconfigured';
        this.decodeQueueSize = 0;
        this._pending = [];
      }
      configure() {
        this.state = 'configured';
      }
      decode(chunk) {
        decodedCount += 1;
        this._pending.push(chunk.timestamp);
      }
      async flush() {
        // Emit in out-of-order decode sequence mimicking B-frames
        for (const ts of this._pending) {
          const frame = createMockVideoFrame(ts);
          createdFrames.push(frame);
          this._output(frame);
        }
        this._pending = [];
      }
      close() {
        this.state = 'closed';
      }
    }

    const engine = new ReverseWorkerEngine({
      postMain: (m) => mainEvents.push(m),
      VideoDecoderCtor: MockVideoDecoder,
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
      createRenderer: () => ({
        init: () => true,
        resize: () => {},
        renderFrame: (f) => renderedPts.push(f.timestampUs),
        destroy: () => {},
      }),
    });

    engine.demuxer.initCache.set('init-1', {
      initId: 'init-1',
      format: 'mp4',
      videoConfig: { codec: 'avc1.4d401f', codedWidth: 4, codedHeight: 4 },
    });
    engine.sourceId = 'ms-1';
    engine.initialized = true;
    engine.renderer = engine.createRenderer();
    engine.gops = [
      {
        gopId: 'gop-1',
        initId: 'init-1',
        segSeqs: [1],
        startPtsUs: 0,
        endPtsUs: 99999,
        chunks: [
          {
            type: 'key',
            timestampUs: 0,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 1,
          },
          {
            type: 'delta',
            timestampUs: 66666,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 1,
          },
          {
            type: 'delta',
            timestampUs: 33333,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 1,
          },
        ],
      },
      {
        gopId: 'gop-2',
        initId: 'init-1',
        segSeqs: [2],
        startPtsUs: 100000,
        endPtsUs: 199999,
        chunks: [
          {
            type: 'key',
            timestampUs: 100000,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 2,
          },
          {
            type: 'delta',
            timestampUs: 166666,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 2,
          },
          {
            type: 'delta',
            timestampUs: 133333,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 2,
          },
        ],
      },
    ];

    await engine._startFromPlayhead(0.17);
    // Allow standby GOP prefetch to settle
    await new Promise((r) => setTimeout(r, 20));

    expect(decodedCount).toBe(6);
    expect(renderedPts[0]).toBe(166666);

    // Drive Worker-local wall clock backward across both GOPs
    let fakeNow = engine.baseWallMs;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    try {
      for (let t = 34; t <= 220; t += 34) {
        fakeNow = engine.baseWallMs + t;
        engine.handleTick(fakeNow);
      }
    } finally {
      nowSpy.mockRestore();
    }

    // Strictly monotonic non-increasing PTS across GOP swap!
    for (let i = 1; i < renderedPts.length; i++) {
      expect(renderedPts[i]).toBeLessThanOrEqual(renderedPts[i - 1]);
    }
    expect(renderedPts.some((p) => p < 100000)).toBe(true); // Swapped to GOP 1!

    // Zero leaked VideoFrames
    expect(createdFrames.every((f) => f.isClosed())).toBe(true);
    expect(engine.getStats().openVideoFrames).toBe(0);
    expect(engine.getStats().closedVideoFrames).toBe(6);

    engine.destroy();
  });

  it('closes VideoFrame cleanly even when copyTo throws synchronously', async () => {
    const frame = createMockVideoFrame(1000, { throwSync: true });
    class ThrowDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this.state = 'configured';
        this.decodeQueueSize = 0;
      }
      configure() {}
      decode() {}
      async flush() {
        this._output(frame);
      }
      close() {
        this.state = 'closed';
      }
    }

    const engine = new ReverseWorkerEngine({
      VideoDecoderCtor: ThrowDecoder,
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
      createRenderer: () => ({
        init: () => true,
        resize: () => {},
        renderFrame: () => {},
        destroy: () => {},
      }),
    });
    engine.demuxer.initCache.set('init-1', {
      initId: 'init-1',
      videoConfig: { codec: 'avc1.4d401f', codedWidth: 4, codedHeight: 4 },
    });
    engine.gops = [
      {
        gopId: 'g1',
        initId: 'init-1',
        segSeqs: [],
        startPtsUs: 0,
        endPtsUs: 10000,
        chunks: [
          {
            type: 'key',
            timestampUs: 0,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 0,
          },
        ],
      },
    ];

    await engine._decodeGop(engine.gops[0], engine.generation);
    expect(frame.isClosed()).toBe(true);
    expect(engine.getStats().openVideoFrames).toBe(0);
    engine.destroy();
  });

  it('uses keyframe-only decoding at speed <= -4x', async () => {
    const fedTypes = [];
    class KeyOnlyDecoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor({ output }) {
        this._output = output;
        this.state = 'configured';
        this.decodeQueueSize = 0;
      }
      configure() {}
      decode(chunk) {
        fedTypes.push(chunk.type);
      }
      async flush() {}
      close() {
        this.state = 'closed';
      }
    }

    const engine = new ReverseWorkerEngine({
      VideoDecoderCtor: KeyOnlyDecoder,
      EncodedVideoChunkCtor: MockEncodedVideoChunk,
    });
    engine._rate = -4.0;
    engine.demuxer.initCache.set('init-1', {
      initId: 'init-1',
      videoConfig: { codec: 'vp09.00.10.08', codedWidth: 4, codedHeight: 4 },
    });

    await engine._decodeGop(
      {
        gopId: 'g1',
        initId: 'init-1',
        segSeqs: [],
        chunks: [
          {
            type: 'key',
            timestampUs: 0,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 0,
          },
          {
            type: 'delta',
            timestampUs: 33333,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 0,
          },
          {
            type: 'delta',
            timestampUs: 66666,
            durationUs: 33333,
            data: new Uint8Array(1),
            initId: 'init-1',
            segSeq: 0,
          },
        ],
      },
      engine.generation
    );

    expect(fedTypes).toEqual(['key']);
    engine.destroy();
  });

  it('remaps synthetic monotonic audio timestamps, discards preroll, and reverses f32-planar samples', async () => {
    const sentToWorklet = [];
    const seenSynthTimestamps = [];

    class MockAudioDecoder {
      constructor({ output }) {
        this._output = output;
        this.state = 'configured';
        this._pending = [];
      }
      configure() {}
      decode(chunk) {
        seenSynthTimestamps.push(chunk.timestamp);
        this._pending.push(chunk.timestamp);
      }
      async flush() {
        for (const ts of this._pending) {
          this._output({
            timestamp: ts,
            sampleRate: 48000,
            numberOfChannels: 1,
            numberOfFrames: 3,
            copyTo: (dest) => {
              dest[0] = ts + 1;
              dest[1] = ts + 2;
              dest[2] = ts + 3;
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
      AudioDecoderCtor: MockAudioDecoder,
      EncodedAudioChunkCtor: MockEncodedAudioChunk,
    });
    engine.sourceId = 'ms-1';
    engine._rate = -1.0;
    engine.audioEnabled = true;
    engine.audioPort = {
      postMessage: (m) => sentToWorklet.push(m),
      close: () => {},
    };
    engine.store.registerTrack({
      sourceId: 'ms-1',
      trackId: 'a1',
      kind: 'audio',
      mimeType: 'audio/mp4',
    });
    // Bypass box parser for pure audio scheduler test
    engine.store.segments.set(1, {
      segSeq: 1,
      sourceId: 'ms-1',
      trackId: 'a1',
      kind: 'audio',
      initId: 'init-a',
      startSec: 0,
      endSec: 1,
    });
    engine.demuxer.initCache.set('init-a', {
      initId: 'init-a',
      audioConfig: { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 1 },
    });
    engine.audioChunksBySeg.set(1, [
      {
        type: 'key',
        timestampUs: 0,
        durationUs: 1000,
        data: new Uint8Array(1),
        initId: 'init-a',
        segSeq: 1,
      },
      {
        type: 'key',
        timestampUs: 1000,
        durationUs: 1000,
        data: new Uint8Array(1),
        initId: 'init-a',
        segSeq: 1,
      },
      {
        type: 'key',
        timestampUs: 2000,
        durationUs: 1000,
        data: new Uint8Array(1),
        initId: 'init-a',
        segSeq: 1,
      },
    ]);
    engine.audioNextTargetUs = 3000;

    await engine._pumpAudioBatch();

    // Synthetic timestamps strictly increasing (0, 1000, 2000)
    expect(seenSynthTimestamps).toEqual([0, 1000, 2000]);
    // Pushed in reverse order with reversed samples!
    expect(sentToWorklet.length).toBe(3);
    expect(sentToWorklet[0].headMediaTimeUs).toBe(3000);
    expect(sentToWorklet[0].direction).toBe(-1);
    expect(Array.from(sentToWorklet[0].samples)).toEqual([2003, 2002, 2001]);
    expect(sentToWorklet[2].headMediaTimeUs).toBe(1000);
    engine.destroy();
  });
});
