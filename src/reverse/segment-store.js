/**
 * Rolling compressed MSE segment ring buffer (pure ES module).
 *
 * Key invariants:
 *   - Shared 150 MiB default budget across video + audio tracks.
 *   - Splits ISOBMFF (ftyp+moov vs moof/mdat) and WebM (EBML..Tracks vs Cluster)
 *     using .slice() so init entries never retain large media ArrayBuffers.
 *   - Handles mid-box / mid-Cluster byte-stream appends via per-trackId reassembly.
 *   - Deduplicates byte-identical init segments per trackId.
 *   - Evicts strictly furthest ahead of activeTimeSec first, then oldest behind,
 *     respecting explicit pinSegments()/unpinSegments() and initId ref-counts.
 *   - Ignores SourceBuffer.remove() so YouTube eviction never wipes reverse history.
 */

import { REVERSE_DEFAULTS } from './constants.js';

function concatBytes(a, b) {
  if (!a || a.byteLength === 0) {
    return b;
  }
  if (!b || b.byteLength === 0) {
    return a;
  }
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function readU32BE(bytes, off) {
  return (
    ((bytes[off] << 24) >>> 0) + (bytes[off + 1] << 16) + (bytes[off + 2] << 8) + bytes[off + 3]
  );
}

function readU64BE(bytes, off) {
  return readU32BE(bytes, off) * 4294967296 + readU32BE(bytes, off + 4);
}

function readBoxHeader(bytes, off) {
  if (off + 8 > bytes.byteLength) {
    return null;
  }
  let size = readU32BE(bytes, off);
  const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
  let headerSize = 8;
  if (size === 1) {
    if (off + 16 > bytes.byteLength) {
      return null;
    }
    size = readU64BE(bytes, off + 8);
    headerSize = 16;
  } else if (size === 0) {
    size = bytes.byteLength - off;
  }
  if (size < headerSize) {
    return { type, size: -1, headerSize };
  }
  return { type, size, headerSize };
}

function findSequence(bytes, seq, startFrom = 0) {
  outer: for (let i = startFrom; i <= bytes.byteLength - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (bytes[i + j] !== seq[j]) {
        continue outer;
      }
    }
    return i;
  }
  return -1;
}

const WEBM_EBML_ID = [0x1a, 0x45, 0xdf, 0xa3];
const WEBM_CLUSTER_ID = [0x1f, 0x43, 0xb6, 0x75];

/**
 * Parse complete ISOBMFF boxes from a track byte stream, splitting init
 * segments (containing `moov`) from media segments (`moof`+`mdat` pairs),
 * and returning any incomplete trailing bytes for reassembly.
 */
function parseIsobmffStream(buffer) {
  const parts = [];
  let off = 0;
  let pendingInitStart = -1;
  let pendingMediaStart = -1;
  let sawMoofInMedia = false;

  while (off < buffer.byteLength) {
    const hdr = readBoxHeader(buffer, off);
    if (!hdr) {
      break;
    }
    if (hdr.size < 0) {
      // Corrupt box — emit nothing and drop remainder
      return { parts, remainder: null };
    }
    if (off + hdr.size > buffer.byteLength) {
      // Incomplete box — retain from current group start (or off)
      break;
    }

    const boxEnd = off + hdr.size;
    if (hdr.type === 'ftyp') {
      if (pendingMediaStart >= 0 && sawMoofInMedia) {
        parts.push({ isInit: false, bytes: buffer.slice(pendingMediaStart, off) });
        pendingMediaStart = -1;
        sawMoofInMedia = false;
      }
      pendingInitStart = off;
    } else if (hdr.type === 'moov') {
      const initStart = pendingInitStart >= 0 ? pendingInitStart : off;
      parts.push({ isInit: true, bytes: buffer.slice(initStart, boxEnd) });
      pendingInitStart = -1;
    } else if (
      hdr.type === 'styp' ||
      hdr.type === 'sidx' ||
      hdr.type === 'emsg' ||
      hdr.type === 'prft'
    ) {
      if (pendingMediaStart < 0) {
        pendingMediaStart = off;
      } else if (sawMoofInMedia) {
        parts.push({ isInit: false, bytes: buffer.slice(pendingMediaStart, off) });
        pendingMediaStart = off;
        sawMoofInMedia = false;
      }
    } else if (hdr.type === 'moof') {
      if (pendingMediaStart < 0) {
        pendingMediaStart = off;
      } else if (sawMoofInMedia) {
        parts.push({ isInit: false, bytes: buffer.slice(pendingMediaStart, off) });
        pendingMediaStart = off;
      }
      sawMoofInMedia = true;
    } else if (hdr.type === 'mdat') {
      if (pendingMediaStart < 0) {
        pendingMediaStart = off;
      }
      parts.push({ isInit: false, bytes: buffer.slice(pendingMediaStart, boxEnd) });
      pendingMediaStart = -1;
      sawMoofInMedia = false;
    }
    off = boxEnd;
  }

  let remStart = off;
  if (pendingInitStart >= 0) {
    remStart = Math.min(remStart, pendingInitStart);
  }
  if (pendingMediaStart >= 0) {
    remStart = Math.min(remStart, pendingMediaStart);
  }

  const remainder = remStart < buffer.byteLength ? buffer.slice(remStart) : null;
  return { parts, remainder };
}

/**
 * Read an EBML variable-size integer (VINT) representing an element payload size.
 * Returns `{ length, value }` or `null` if incomplete. `value === -1` denotes unknown size.
 */
function readEbmlVint(bytes, off) {
  if (off >= bytes.byteLength) {
    return null;
  }
  const first = bytes[off];
  if (first === 0) {
    return null;
  }
  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0 && length <= 8) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || off + length > bytes.byteLength) {
    return null;
  }
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < length; i++) {
    const b = bytes[off + i];
    if (b !== 0xff) {
      allOnes = false;
    }
    value = value * 256 + b;
  }
  return { length, value: allOnes ? -1 : value };
}

/**
 * Split WebM EBML init header (EBML + Segment + Info + Tracks) from Cluster
 * payloads (starting at 0x1F 0x43 0xB6 0x75). Always slices owned copies and
 * retains incomplete finite-size Clusters across split appendBuffer() calls.
 */
function parseWebmStream(buffer) {
  const parts = [];
  const ebmlIdx = findSequence(buffer, WEBM_EBML_ID, 0);
  const firstClusterIdx = findSequence(buffer, WEBM_CLUSTER_ID, ebmlIdx >= 0 ? ebmlIdx : 0);

  if (ebmlIdx === 0) {
    if (firstClusterIdx < 0) {
      // Wait for Cluster marker or treat as init header if Tracks present
      const hasTracks = findSequence(buffer, [0x16, 0x54, 0xae, 0x6b], 0) >= 0;
      if (hasTracks) {
        parts.push({ isInit: true, bytes: buffer.slice(0) });
        return { parts, remainder: null };
      }
      return { parts, remainder: buffer.slice(0) };
    }
    parts.push({ isInit: true, bytes: buffer.slice(0, firstClusterIdx) });
  }

  let clusterStart = firstClusterIdx >= 0 ? firstClusterIdx : ebmlIdx < 0 ? 0 : -1;
  let remainder = null;
  if (clusterStart >= 0 && buffer.byteLength > clusterStart) {
    while (clusterStart < buffer.byteLength) {
      if (buffer.byteLength - clusterStart < 4) {
        remainder = buffer.slice(clusterStart);
        break;
      }
      // Check finite EBML Cluster size FIRST so payload bytes matching 0x1F43B675 never split valid Clusters.
      const sizeVint = readEbmlVint(buffer, clusterStart + 4);
      if (sizeVint && sizeVint.value >= 0) {
        const expectedEnd = clusterStart + 4 + sizeVint.length + sizeVint.value;
        if (expectedEnd > buffer.byteLength) {
          remainder = buffer.slice(clusterStart);
          break;
        }
        parts.push({ isInit: false, bytes: buffer.slice(clusterStart, expectedEnd) });
        if (expectedEnd >= buffer.byteLength) {
          break;
        }
        clusterStart = expectedEnd;
        continue;
      }
      if (!sizeVint && buffer.byteLength - clusterStart < 12) {
        remainder = buffer.slice(clusterStart);
        break;
      }
      const nextIdx = findSequence(buffer, WEBM_CLUSTER_ID, clusterStart + 4);
      if (nextIdx >= 0) {
        parts.push({ isInit: false, bytes: buffer.slice(clusterStart, nextIdx) });
        clusterStart = nextIdx;
        continue;
      }
      parts.push({ isInit: false, bytes: buffer.slice(clusterStart) });
      break;
    }
  }

  return { parts, remainder };
}

function isIsobmffMagic(bytes) {
  if (!bytes || bytes.byteLength < 8) {
    return false;
  }
  const t = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return (
    t === 'ftyp' || t === 'moov' || t === 'moof' || t === 'styp' || t === 'sidx' || t === 'emsg'
  );
}

function detectFormat(mimeType, bytes) {
  if (bytes && bytes.byteLength >= 4) {
    if (findSequence(bytes.subarray(0, 4), WEBM_EBML_ID) === 0) {
      return 'webm';
    }
    if (findSequence(bytes.subarray(0, 4), WEBM_CLUSTER_ID) === 0) {
      return 'webm';
    }
    if (isIsobmffMagic(bytes)) {
      return 'mp4';
    }
  }
  if (/webm/i.test(mimeType || '')) {
    return 'webm';
  }
  if (/mp4/i.test(mimeType || '')) {
    return 'mp4';
  }
  return 'mp4';
}

export class SegmentStore {
  /**
   * @param {Object} [options]
   * @param {number} [options.maxCompressedBytes]
   * @param {(initEntry: Object) => void} [options.onDisposeInit]
   */
  constructor(options = {}) {
    this.maxCompressedBytes = options.maxCompressedBytes ?? REVERSE_DEFAULTS.compressedBudgetBytes;
    this.onDisposeInit = options.onDisposeInit || null;

    this._nextInitNum = 1;
    this._nextSegSeq = 1;

    // trackId -> { sourceId, trackId, kind, mimeType, format, pendingBytes, activeInitId }
    this.tracks = new Map();
    // initId -> { initId, sourceId, trackId, kind, mimeType, format, bytes, refCount }
    this.inits = new Map();
    // segSeq -> segment record
    this.segments = new Map();
    // trackKey (`${sourceId}:${kind}`) -> number[] (segSeqs)
    this.totalBytes = 0;
  }

  registerTrack({ sourceId, trackId, kind, mimeType }) {
    if (!this.tracks.has(trackId)) {
      this.tracks.set(trackId, {
        sourceId,
        trackId,
        kind: kind || (/^audio\//i.test(mimeType || '') ? 'audio' : 'video'),
        mimeType: mimeType || '',
        format: detectFormat(mimeType, null),
        pendingBytes: null,
        activeInitId: null,
      });
    }
  }

  /**
   * Handle SourceBuffer.changeType(mimeType) cleanly (e.g., MP4 <-> WebM switch).
   */
  changeTrackType(trackId, mimeType) {
    const track = this.tracks.get(trackId);
    if (!track || !mimeType) {
      return;
    }
    const nextFormat = detectFormat(mimeType, null);
    track.mimeType = mimeType;
    if (nextFormat !== track.format) {
      track.pendingBytes = null;
      track.format = nextFormat;
    }
  }

  /**
   * Append raw MSE bytes for a track. Returns newly materialized media segments.
   */
  appendSegment({
    sourceId,
    trackId,
    kind,
    mimeType,
    mode = 'segments',
    timestampOffset = 0,
    bytes,
  }) {
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (raw.byteLength === 0) {
      return [];
    }

    if (!this.tracks.has(trackId)) {
      this.registerTrack({ sourceId, trackId, kind, mimeType });
    }
    const track = this.tracks.get(trackId);
    if (mimeType && mimeType !== track.mimeType) {
      const nextHintFormat = detectFormat(mimeType, null);
      if (nextHintFormat !== track.format) {
        track.pendingBytes = null;
      }
      track.mimeType = mimeType;
    }

    const rawFormat = detectFormat(track.mimeType, raw);
    const basePending = rawFormat !== track.format ? null : track.pendingBytes;
    const merged = concatBytes(basePending, raw);
    const format = detectFormat(track.mimeType, merged);
    track.format = format;

    const { parts, remainder } =
      format === 'webm' ? parseWebmStream(merged) : parseIsobmffStream(merged);
    const maxPending = REVERSE_DEFAULTS.maxPendingTrackBytes || 16 * 1024 * 1024;
    track.pendingBytes = remainder && remainder.byteLength <= maxPending ? remainder : null;

    const emitted = [];
    for (const part of parts) {
      if (part.isInit) {
        const prevInitId = track.activeInitId;
        const initId = this._storeOrReuseInit(track, part.bytes);
        track.activeInitId = initId;
        if (prevInitId && prevInitId !== initId) {
          this._pruneUnusedInits();
          emitted.push({
            initChanged: true,
            initId,
            prevInitId,
            trackId: track.trackId,
            kind: track.kind,
            isInitMarker: true,
          });
        }
      } else {
        if (!track.activeInitId) {
          // Cannot associate media segment without an init segment.
          continue;
        }
        const initEntry = this.inits.get(track.activeInitId);
        if (!initEntry) {
          continue;
        }
        const segSeq = this._nextSegSeq++;
        const seg = {
          segSeq,
          sourceId: track.sourceId,
          trackId: track.trackId,
          kind: track.kind,
          format,
          initId: initEntry.initId,
          mode,
          timestampOffset,
          startSec: null,
          endSec: null,
          byteLength: part.bytes.byteLength,
          bytes: part.bytes,
          pinCount: 0,
        };
        initEntry.refCount += 1;
        this.segments.set(segSeq, seg);
        this.totalBytes += seg.byteLength;
        emitted.push(seg);
      }
    }

    return emitted;
  }

  _storeOrReuseInit(track, bytes) {
    for (const existing of this.inits.values()) {
      if (existing.trackId === track.trackId && bytesEqual(existing.bytes, bytes)) {
        return existing.initId;
      }
    }
    const initId = `init-${this._nextInitNum++}`;
    const entry = {
      initId,
      sourceId: track.sourceId,
      trackId: track.trackId,
      kind: track.kind,
      mimeType: track.mimeType,
      format: track.format,
      bytes,
      refCount: 0,
    };
    this.inits.set(initId, entry);
    this.totalBytes += bytes.byteLength;
    return initId;
  }

  /**
   * Drop any half-appended incomplete bytes for a track after SourceBuffer.abort().
   */
  discardPending(trackId) {
    const track = this.tracks.get(trackId);
    if (track) {
      track.pendingBytes = null;
    }
  }

  /**
   * Remove a detached SourceBuffer track while leaving any currently pinned GOPs
   * intact until unpinned.
   */
  removeTrack(trackId) {
    const track = this.tracks.get(trackId);
    if (!track) {
      return;
    }
    this.tracks.delete(trackId);
    for (const [segSeq, seg] of [...this.segments]) {
      if (seg.trackId === trackId && seg.pinCount === 0) {
        this._deleteSegment(segSeq);
      }
    }
    this._pruneUnusedInits();
  }

  _pruneUnusedInits() {
    const activeInits = new Set();
    for (const track of this.tracks.values()) {
      if (track.activeInitId) {
        activeInits.add(track.activeInitId);
      }
    }
    for (const [initId, entry] of [...this.inits]) {
      if (entry.refCount <= 0 && !activeInits.has(initId)) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.bytes.byteLength);
        this.inits.delete(initId);
        this.onDisposeInit?.(entry);
      }
    }
  }

  /**
   * Populate demuxed timestamp bounds and deduplicate overlapping re-fetches
   * (including across quality-switch initId changes so old and new qualities
   * never interleave in buildGops()).
   */
  setSegmentRange(segSeq, startSec, endSec) {
    const seg = this.segments.get(segSeq);
    if (!seg) {
      return;
    }
    seg.startSec = startSec;
    seg.endSec = endSec;

    // Remove older non-pinned duplicate/superseded segment covering the same window
    for (const [otherSeq, other] of this.segments) {
      if (
        otherSeq === segSeq ||
        other.pinCount !== 0 ||
        other.sourceId !== seg.sourceId ||
        other.kind !== seg.kind ||
        other.startSec === null ||
        other.endSec === null
      ) {
        continue;
      }
      const sameInitDup =
        other.initId === seg.initId &&
        Math.abs(other.startSec - startSec) < 0.05 &&
        Math.abs(other.endSec - endSec) < 0.05;
      const overlapSec = Math.min(other.endSec, endSec) - Math.max(other.startSec, startSec);
      const newerInitOverlap =
        other.initId !== seg.initId && otherSeq < segSeq && overlapSec > 0.05;
      if (sameInitDup || newerInitOverlap) {
        this._deleteSegment(otherSeq);
      }
    }
  }

  pinSegments(segSeqs) {
    for (const seq of segSeqs) {
      const seg = this.segments.get(seq);
      if (seg) {
        seg.pinCount += 1;
      }
    }
  }

  unpinSegments(segSeqs) {
    for (const seq of segSeqs) {
      const seg = this.segments.get(seq);
      if (seg && seg.pinCount > 0) {
        seg.pinCount -= 1;
      }
    }
  }

  /**
   * Evict non-pinned segments when exceeding maxCompressedBytes:
   *   1. Furthest ahead of activeTimeSec first (startSec > activeTimeSec, desc).
   *   2. Oldest behind activeTimeSec (startSec asc), never dropping active seg.
   */
  evictToBudget(activeTimeSec = 0) {
    if (this.totalBytes <= this.maxCompressedBytes) {
      return 0;
    }

    let evicted = 0;
    const candidates = [...this.segments.values()].filter((s) => s.pinCount === 0);

    const ahead = candidates
      .filter((s) => s.startSec !== null && s.startSec > activeTimeSec)
      .sort((a, b) => b.startSec - a.startSec);

    for (const seg of ahead) {
      if (this.totalBytes <= this.maxCompressedBytes) {
        return evicted;
      }
      this._deleteSegment(seg.segSeq);
      evicted += 1;
    }

    const behind = candidates
      .filter(
        (s) =>
          (s.endSec === null || s.endSec <= activeTimeSec) &&
          !(
            s.startSec !== null &&
            s.endSec !== null &&
            s.startSec <= activeTimeSec &&
            activeTimeSec <= s.endSec
          )
      )
      .sort((a, b) => (a.startSec ?? -Infinity) - (b.startSec ?? -Infinity));

    for (const seg of behind) {
      if (this.totalBytes <= this.maxCompressedBytes) {
        return evicted;
      }
      if (this.segments.has(seg.segSeq)) {
        this._deleteSegment(seg.segSeq);
        evicted += 1;
      }
    }

    return evicted;
  }

  _deleteSegment(segSeq) {
    const seg = this.segments.get(segSeq);
    if (!seg) {
      return;
    }
    this.segments.delete(segSeq);
    this.totalBytes -= seg.byteLength;

    const init = this.inits.get(seg.initId);
    if (init) {
      init.refCount -= 1;
      const track = this.tracks.get(init.trackId);
      if (init.refCount <= 0 && track?.activeInitId !== init.initId) {
        this.inits.delete(init.initId);
        this.totalBytes -= init.bytes.byteLength;
        this.onDisposeInit?.(init);
      }
    }
  }

  getInitEntry(initId) {
    return this.inits.get(initId) || null;
  }

  getSegmentsForTrack(sourceId, kind) {
    const list = [];
    for (const seg of this.segments.values()) {
      if (seg.sourceId === sourceId && seg.kind === kind) {
        list.push(seg);
      }
    }
    return list.sort((a, b) => (a.startSec ?? a.segSeq) - (b.startSec ?? b.segSeq));
  }

  getCoverage(sourceId, kind) {
    const segs = this.getSegmentsForTrack(sourceId, kind).filter(
      (s) => s.startSec !== null && s.endSec !== null
    );
    if (segs.length === 0) {
      return { earliest: Infinity, latest: -Infinity, count: 0 };
    }
    let earliest = Infinity;
    let latest = -Infinity;
    for (const s of segs) {
      if (s.startSec < earliest) {
        earliest = s.startSec;
      }
      if (s.endSec > latest) {
        latest = s.endSec;
      }
    }
    return { earliest, latest, count: segs.length };
  }

  getStats() {
    return {
      compressedBytes: this.totalBytes,
      segmentCount: this.segments.size,
      initCount: this.inits.size,
    };
  }

  clearSource(sourceId) {
    for (const [segSeq, seg] of [...this.segments]) {
      if (seg.sourceId === sourceId) {
        this._deleteSegment(segSeq);
      }
    }
    for (const [initId, init] of [...this.inits]) {
      if (init.sourceId === sourceId) {
        this.inits.delete(initId);
        this.totalBytes -= init.bytes.byteLength;
        this.onDisposeInit?.(init);
      }
    }
    for (const [trackId, track] of [...this.tracks]) {
      if (track.sourceId === sourceId) {
        this.tracks.delete(trackId);
      }
    }
  }

  clear() {
    for (const init of this.inits.values()) {
      this.onDisposeInit?.(init);
    }
    this.segments.clear();
    this.inits.clear();
    this.tracks.clear();
    this.totalBytes = 0;
  }
}
