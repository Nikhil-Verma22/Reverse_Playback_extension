import { describe, it, expect, vi } from 'vitest';
import { SegmentStore } from '../../../src/reverse/segment-store.js';

function makeBox(type, payloadBytes) {
  const size = 8 + payloadBytes.byteLength;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, false);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(payloadBytes, 8);
  return out;
}

function concat(...arrays) {
  const total = arrays.reduce((s, a) => s + a.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.byteLength;
  }
  return out;
}

describe('SegmentStore', () => {
  it('splits combined fMP4 ftyp+moov+moof+mdat into isolated init and media copies', () => {
    const store = new SegmentStore();
    const ftyp = makeBox('ftyp', new Uint8Array([1, 2, 3, 4]));
    const moov = makeBox('moov', new Uint8Array([5, 6, 7, 8]));
    const moof = makeBox('moof', new Uint8Array([9, 10]));
    const mdat = makeBox('mdat', new Uint8Array([11, 12, 13, 14]));
    const combined = concat(ftyp, moov, moof, mdat);

    const emitted = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4; codecs="avc1.4d401f"',
      bytes: combined,
    });

    expect(emitted).toHaveLength(1);
    const init = store.getInitEntry(emitted[0].initId);
    expect(init.bytes.byteLength).toBe(ftyp.byteLength + moov.byteLength);
    // Owned copy via .slice() — does NOT share backing ArrayBuffer with combined
    expect(init.bytes.buffer.byteLength).toBe(init.bytes.byteLength);
    expect(emitted[0].bytes.byteLength).toBe(moof.byteLength + mdat.byteLength);
  });

  it('reassembles mid-box split ISOBMFF appends across multiple calls', () => {
    const store = new SegmentStore();
    const init = concat(makeBox('ftyp', new Uint8Array(4)), makeBox('moov', new Uint8Array(4)));
    store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: init,
    });

    const seg = concat(makeBox('moof', new Uint8Array(6)), makeBox('mdat', new Uint8Array(20)));
    const half = Math.floor(seg.byteLength / 2);

    const e1 = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: seg.subarray(0, half),
    });
    expect(e1).toHaveLength(0);

    const e2 = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: seg.subarray(half),
    });
    expect(e2).toHaveLength(1);
    expect(e2[0].bytes.byteLength).toBe(seg.byteLength);
  });

  it('splits WebM EBML init header from Cluster payload using .slice()', () => {
    const store = new SegmentStore();
    const initPart = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x16, 0x54, 0xae, 0x6b, 0x03,
    ]);
    const cluster = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x83, 0x09, 0x08, 0x07]);
    const emitted = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/webm; codecs="vp9"',
      bytes: concat(initPart, cluster),
    });

    expect(emitted).toHaveLength(1);
    const init = store.getInitEntry(emitted[0].initId);
    expect(init.bytes.byteLength).toBe(initPart.byteLength);
    expect(init.bytes.buffer.byteLength).toBe(initPart.byteLength);
    expect(emitted[0].bytes.byteLength).toBe(cluster.byteLength);
  });

  it('sniffs WebM magic bytes before stale MP4 mimeType after SourceBuffer.changeType()', () => {
    const store = new SegmentStore();
    store.registerTrack({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4; codecs="avc1.4d4028"',
    });
    const initPart = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x16, 0x54, 0xae, 0x6b, 0x03,
    ]);
    const cluster = new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 0x83, 0x09, 0x08, 0x07]);
    const emitted = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4; codecs="avc1.4d4028"',
      bytes: concat(initPart, cluster),
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0].format).toBe('webm');
  });

  it('reuses identical initId, respects pins, and evicts furthest ahead before oldest behind', () => {
    const onDisposeInit = vi.fn();
    const store = new SegmentStore({ maxCompressedBytes: 120, onDisposeInit });
    const init = concat(makeBox('ftyp', new Uint8Array(2)), makeBox('moov', new Uint8Array(2)));
    const mkMedia = (fill) =>
      concat(makeBox('moof', new Uint8Array(4)), makeBox('mdat', new Uint8Array(24).fill(fill)));

    // 4 segments (~40B each = 160B media + 20B init = 180B > 120B)
    const [s1] = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: concat(init, mkMedia(1)),
    });
    store.setSegmentRange(s1.segSeq, 0, 2);

    const [s2] = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: concat(init, mkMedia(2)),
    });
    store.setSegmentRange(s2.segSeq, 2, 4);

    // Byte-identical init reused!
    expect(s2.initId).toBe(s1.initId);

    const [s3] = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: mkMedia(3),
    });
    store.setSegmentRange(s3.segSeq, 4, 6);

    const [s4] = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: mkMedia(4),
    });
    store.setSegmentRange(s4.segSeq, 6, 8);

    // Pin s1; activeTimeSec = 3.0 -> s4 (6..8) is furthest ahead and must evict first!
    store.pinSegments([s1.segSeq]);
    const evicted = store.evictToBudget(3.0);
    expect(evicted).toBeGreaterThanOrEqual(2);
    expect(store.segments.has(s4.segSeq)).toBe(false);
    expect(store.segments.has(s1.segSeq)).toBe(true);
    expect(store.segments.has(s2.segSeq)).toBe(true);
    store.unpinSegments([s1.segSeq]);
    expect(onDisposeInit).not.toHaveBeenCalled();
  });

  it('deduplicates overlapping re-fetched segments with identical initId', () => {
    const store = new SegmentStore();
    const init = concat(makeBox('ftyp', new Uint8Array(2)), makeBox('moov', new Uint8Array(2)));
    const m = concat(makeBox('moof', new Uint8Array(2)), makeBox('mdat', new Uint8Array(10)));

    const [s1] = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: concat(init, m),
    });
    store.setSegmentRange(s1.segSeq, 10, 12);

    const [s2] = store.appendSegment({
      sourceId: 's1',
      trackId: 't1',
      kind: 'video',
      mimeType: 'video/mp4',
      bytes: m,
    });
    store.setSegmentRange(s2.segSeq, 10, 12);

    expect(store.segments.has(s1.segSeq)).toBe(false);
    expect(store.segments.has(s2.segSeq)).toBe(true);
  });
});
