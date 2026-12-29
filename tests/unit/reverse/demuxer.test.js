import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Demuxer } from '../../../src/reverse/demuxer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.resolve(__dirname, '../../fixtures/reverse');

function readFixture(name) {
  return new Uint8Array(fs.readFileSync(path.join(fixtureDir, name)));
}

describe('Demuxer (mediabunny@1.66.8)', () => {
  it('demuxes real H.264 fMP4 initInput + B-frame segment and groups GOPs in decode order', async () => {
    const demuxer = new Demuxer();
    const initBytes = readFixture('sample-h264-init.mp4');
    const segBytes = readFixture('sample-h264-seg1.m4s');

    const res = await demuxer.demuxSegment({
      initId: 'init-h264',
      segSeq: 1,
      kind: 'video',
      format: 'mp4',
      initBytes,
      bytes: segBytes,
    });

    expect(res.ok).toBe(true);
    expect(res.videoConfig?.codec).toMatch(/^avc1\./);
    expect(res.chunks.length).toBe(60);

    // Verify B-frame PTS reordering exists in decode order
    const hasOutOfOrderPts = res.chunks.some(
      (c, i) => i > 0 && c.timestampUs < res.chunks[i - 1].timestampUs
    );
    expect(hasOutOfOrderPts).toBe(true);

    const gops = demuxer.buildGops(res.chunks);
    expect(gops.length).toBe(2);
    expect(gops[0].chunks[0].type).toBe('key');
    expect(gops[1].chunks[0].type).toBe('key');

    demuxer.disposeAll();
  });

  it('demuxes real WebM VP9 init + bare Cluster via zero-copy CustomSource', async () => {
    const demuxer = new Demuxer();
    const initBytes = readFixture('sample-vp9-init.webm');
    const clusterBytes = readFixture('sample-vp9-cluster1.webm');

    const res = await demuxer.demuxSegment({
      initId: 'init-vp9',
      segSeq: 2,
      kind: 'video',
      format: 'webm',
      initBytes,
      bytes: clusterBytes,
    });

    expect(res.ok).toBe(true);
    expect(res.videoConfig?.codec).toMatch(/^vp0?9/);
    expect(res.chunks.length).toBe(60);

    const gops = demuxer.buildGops(res.chunks);
    expect(gops.length).toBe(2);
    demuxer.disposeAll();
  });

  it('drops orphan leading delta frames and splits GOPs cleanly across ABR initId switches', () => {
    const demuxer = new Demuxer();
    const gops = demuxer.buildGops([
      {
        type: 'delta',
        timestampUs: 33000,
        durationUs: 33000,
        data: new Uint8Array(1),
        initId: 'a',
        segSeq: 1,
      },
      {
        type: 'key',
        timestampUs: 66000,
        durationUs: 33000,
        data: new Uint8Array(1),
        initId: 'a',
        segSeq: 1,
      },
      {
        type: 'delta',
        timestampUs: 99000,
        durationUs: 33000,
        data: new Uint8Array(1),
        initId: 'a',
        segSeq: 2,
      },
      // ABR switch with a stray delta (must drop until next key)
      {
        type: 'delta',
        timestampUs: 132000,
        durationUs: 33000,
        data: new Uint8Array(1),
        initId: 'b',
        segSeq: 3,
      },
      {
        type: 'key',
        timestampUs: 165000,
        durationUs: 33000,
        data: new Uint8Array(1),
        initId: 'b',
        segSeq: 3,
      },
    ]);

    expect(gops).toHaveLength(2);
    expect(gops[0].initId).toBe('a');
    expect(gops[0].chunks).toHaveLength(2);
    expect(gops[0].segSeqs).toEqual([1, 2]);
    expect(gops[1].initId).toBe('b');
    expect(gops[1].chunks).toHaveLength(1);
  });

  it('rejects CENC encrypted init segments with reason drm', async () => {
    const demuxer = new Demuxer();
    const encInit = new Uint8Array([
      0x00, 0x00, 0x00, 0x10, 0x6d, 0x6f, 0x6f, 0x76, 0x65, 0x6e, 0x63, 0x76, 0, 0, 0, 0,
    ]);
    const res = await demuxer.parseInit({
      initId: 'enc-1',
      format: 'mp4',
      kind: 'video',
      bytes: encInit,
    });
    expect(res).toEqual({ ok: false, reason: 'drm' });
  });

  it('returns graceful error on malformed media segment', async () => {
    const demuxer = new Demuxer();
    const initBytes = readFixture('sample-h264-init.mp4');
    const res = await demuxer.demuxSegment({
      initId: 'init-bad',
      segSeq: 9,
      kind: 'video',
      format: 'mp4',
      initBytes,
      bytes: new Uint8Array([1, 2, 3, 4]),
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('no-parseable-segment');
    demuxer.disposeAll();
  });
});
