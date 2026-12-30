/**
 * Mediabunny demuxer adapter for MSE fMP4 (H.264/AV1 + AAC) and WebM (VP9/AV1 + Opus).
 *
 * Key verified API rules (mediabunny@1.66.8):
 *   - MP4/fMP4 uses `new Input({ source, formats: [MP4], initInput })`.
 *   - WebM does NOT support `initInput`; streams `[initBytes, clusterBytes]`
 *     via a zero-copy `CustomSource`.
 *   - Always calls `input.dispose()` in `finally` and on init eviction.
 *   - Rejects CENC encrypted boxes (`encv`, `enca`, `sinf`, WebM `0x5035`).
 */

import { Input, BufferSource, CustomSource, MP4, WEBM, EncodedPacketSink } from 'mediabunny';

const ISOBMFF_CONTAINER_TYPES = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'edts',
  'dinf',
  'udta',
  'mvex',
  'moof',
  'traf',
  'stsd',
  'sinf',
  'schi',
  'encv',
  'enca',
]);

function readFourCC(bytes, off) {
  return String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
}

function readUint32BE(bytes, off) {
  return (
    ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0
  );
}

function hasMp4Encryption(bytes, start = 0, end = bytes.byteLength) {
  let off = start;
  while (off + 8 <= end) {
    let size = readUint32BE(bytes, off);
    const type = readFourCC(bytes, off + 4);
    let headerLen = 8;
    if (size === 1) {
      if (off + 16 > end) {
        break;
      }
      const hi = readUint32BE(bytes, off + 8);
      const lo = readUint32BE(bytes, off + 12);
      size = hi * 0x100000000 + lo;
      headerLen = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < headerLen || off + size > end) {
      break;
    }
    if (type === 'encv' || type === 'enca' || type === 'sinf') {
      return true;
    }
    if (type === 'stsd') {
      if (
        off + headerLen + 8 <= off + size &&
        hasMp4Encryption(bytes, off + headerLen + 8, off + size)
      ) {
        return true;
      }
    } else if (ISOBMFF_CONTAINER_TYPES.has(type)) {
      if (hasMp4Encryption(bytes, off + headerLen, off + size)) {
        return true;
      }
    }
    off += size;
  }
  return false;
}

function readEbmlId(bytes, off, end) {
  if (off >= end) {
    return null;
  }
  const first = bytes[off];
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 4 || off + len > end) {
    return null;
  }
  let id = 0;
  for (let i = 0; i < len; i++) {
    id = id * 256 + bytes[off + i];
  }
  return { id, len };
}

function readEbmlSize(bytes, off, end) {
  if (off >= end) {
    return null;
  }
  const first = bytes[off];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 8 || off + len > end) {
    return null;
  }
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < len; i++) {
    value = value * 256 + bytes[off + i];
    if (bytes[off + i] !== 0xff) {
      allOnes = false;
    }
  }
  return { value: allOnes ? -1 : value, len };
}

// EBML master containers leading to ContentEncryption (0x5035):
// Segment (0x18538067), Tracks (0x1654AE6B), TrackEntry (0xAE),
// ContentEncodings (0x6D80), ContentEncoding (0x6240)
const WEBM_DRM_CONTAINERS = new Set([0x18538067, 0x1654ae6b, 0xae, 0x6d80, 0x6240]);

function hasWebmEncryption(bytes, start = 0, end = bytes.byteLength) {
  let off = start;
  while (off < end) {
    const idInfo = readEbmlId(bytes, off, end);
    if (!idInfo) {
      break;
    }
    const sizeInfo = readEbmlSize(bytes, off + idInfo.len, end);
    if (!sizeInfo) {
      break;
    }
    const dataStart = off + idInfo.len + sizeInfo.len;
    const dataEnd = sizeInfo.value < 0 ? end : Math.min(end, dataStart + sizeInfo.value);
    if (idInfo.id === 0x5035) {
      return true;
    }
    if (WEBM_DRM_CONTAINERS.has(idInfo.id)) {
      if (hasWebmEncryption(bytes, dataStart, dataEnd)) {
        return true;
      }
    }
    if (sizeInfo.value < 0 || dataEnd <= off) {
      break;
    }
    off = dataEnd;
  }
  return false;
}

/**
 * Create a zero-copy CustomSource logically concatenating initBytes + clusterBytes.
 */
function createConcatSource(initBytes, clusterBytes) {
  const initLen = initBytes.byteLength;
  const totalLen = initLen + clusterBytes.byteLength;
  return new CustomSource({
    getSize: () => totalLen,
    read: (start, end) => {
      if (end <= initLen) {
        return initBytes.subarray(start, end);
      }
      if (start >= initLen) {
        return clusterBytes.subarray(start - initLen, end - initLen);
      }
      const out = new Uint8Array(end - start);
      const firstLen = initLen - start;
      out.set(initBytes.subarray(start, initLen), 0);
      out.set(clusterBytes.subarray(0, end - initLen), firstLen);
      return out;
    },
  });
}

export class Demuxer {
  constructor() {
    // initId -> { initId, format, initBytes, initInput, videoConfig, audioConfig }
    this.initCache = new Map();
  }

  /**
   * Parse and cache an init segment (MP4 `ftyp+moov` or WebM `EBML..Tracks`).
   * @returns {Promise<{ok: true, entry: Object} | {ok: false, reason: string}>}
   */
  async parseInit({ initId, format, kind, bytes }) {
    const cached = this.initCache.get(initId);
    if (cached) {
      return { ok: true, entry: cached };
    }

    if (format === 'mp4') {
      if (hasMp4Encryption(bytes)) {
        return { ok: false, reason: 'drm' };
      }
    } else if (hasWebmEncryption(bytes)) {
      return { ok: false, reason: 'drm' };
    }

    try {
      let videoConfig = null;
      let audioConfig = null;
      let initInput = null;

      if (format === 'mp4') {
        initInput = new Input({ source: new BufferSource(bytes), formats: [MP4] });
        if (kind === 'video' || !kind) {
          const vt = await initInput.getPrimaryVideoTrack();
          if (vt) {
            videoConfig = await vt.getDecoderConfig();
          }
        }
        if (kind === 'audio' || !kind) {
          const at = await initInput.getPrimaryAudioTrack();
          if (at) {
            audioConfig = await at.getDecoderConfig();
          }
        }
      } else {
        // WebM init header alone may contain tracks; defer track config extraction to first cluster if needed.
        const probe = new Input({ source: new BufferSource(bytes), formats: [WEBM] });
        try {
          const vt = await probe.getPrimaryVideoTrack();
          if (vt) {
            videoConfig = await vt.getDecoderConfig();
          }
          const at = await probe.getPrimaryAudioTrack();
          if (at) {
            audioConfig = await at.getDecoderConfig();
          }
        } catch {
          // Will extract decoderConfig from combined [initBytes, clusterBytes] on first segment
        } finally {
          probe.dispose();
        }
      }

      const entry = {
        initId,
        format,
        initBytes: bytes,
        initInput,
        videoConfig,
        audioConfig,
      };
      this.initCache.set(initId, entry);
      return { ok: true, entry };
    } catch {
      return { ok: false, reason: 'no-parseable-segment' };
    }
  }

  /**
   * Demux one media segment into decode-ordered EncodedChunkRecord[].
   * @returns {Promise<{ok: true, chunks: Array, startSec: number, endSec: number, videoConfig: Object|null, audioConfig: Object|null} | {ok: false, reason: string}>}
   */
  async demuxSegment({
    initId,
    segSeq,
    kind,
    format,
    initBytes,
    bytes,
    timestampOffset = 0,
    mode = 'segments',
    includeEmbeddedAudio = false,
  }) {
    const initRes = await this.parseInit({ initId, format, kind, bytes: initBytes });
    if (!initRes.ok) {
      return initRes;
    }
    const initEntry = initRes.entry;

    let input = null;
    try {
      if (format === 'mp4') {
        input = new Input({
          source: new BufferSource(bytes),
          formats: [MP4],
          initInput: initEntry.initInput,
        });
      } else {
        input = new Input({
          source: createConcatSource(initEntry.initBytes, bytes),
          formats: [WEBM],
        });
      }

      const track =
        kind === 'audio' ? await input.getPrimaryAudioTrack() : await input.getPrimaryVideoTrack();
      if (!track) {
        return { ok: false, reason: 'no-parseable-segment' };
      }

      const config = await track.getDecoderConfig();
      if (config) {
        // Clone description bytes so downstream VideoDecoder/AudioDecoder transfer
        // or mutation can never detach or corrupt the cached init config.
        const clonedConfig = config.description
          ? {
              ...config,
              description: new Uint8Array(
                config.description instanceof ArrayBuffer
                  ? config.description
                  : new Uint8Array(
                      config.description.buffer,
                      config.description.byteOffset,
                      config.description.byteLength
                    )
              ).slice(),
            }
          : { ...config };
        if (kind === 'audio') {
          initEntry.audioConfig = clonedConfig;
        } else if (kind === 'video') {
          initEntry.videoConfig = clonedConfig;
        }
      }

      const sink = new EncodedPacketSink(track);
      const rawPackets = [];
      for await (const packet of sink.packets()) {
        rawPackets.push({
          type: packet.type === 'key' ? 'key' : 'delta',
          timestampSec: packet.timestamp,
          durationSec: packet.duration,
          data: packet.data instanceof Uint8Array ? packet.data : new Uint8Array(packet.data),
        });
      }

      if (rawPackets.length === 0) {
        return { ok: false, reason: 'no-parseable-segment' };
      }

      const offsetUs =
        mode === 'sequence' || timestampOffset !== 0 ? Math.round(timestampOffset * 1e6) : 0;
      const chunks = [];
      let minPtsUs = Infinity;
      let maxEndPtsUs = -Infinity;

      for (let i = 0; i < rawPackets.length; i++) {
        const p = rawPackets[i];
        const tsUs = Math.round(p.timestampSec * 1e6) + offsetUs;
        let durUs =
          Number.isFinite(p.durationSec) && p.durationSec > 0 ? Math.round(p.durationSec * 1e6) : 0;
        if (durUs === 0) {
          if (i + 1 < rawPackets.length) {
            const delta = Math.abs(
              Math.round(rawPackets[i + 1].timestampSec * 1e6) - Math.round(p.timestampSec * 1e6)
            );
            durUs = delta > 0 ? delta : 33333;
          } else {
            durUs = 33333;
          }
        }
        if (tsUs < minPtsUs) {
          minPtsUs = tsUs;
        }
        if (tsUs + durUs > maxEndPtsUs) {
          maxEndPtsUs = tsUs + durUs;
        }
        chunks.push({
          type: p.type,
          timestampUs: tsUs,
          durationUs: durUs,
          data: p.data,
          initId,
          segSeq,
        });
      }

      let embeddedAudioChunks = null;
      if (includeEmbeddedAudio && kind === 'video') {
        try {
          const at = await input.getPrimaryAudioTrack();
          if (at) {
            const aCfg = await at.getDecoderConfig();
            if (aCfg) {
              initEntry.audioConfig = aCfg.description
                ? {
                    ...aCfg,
                    description: new Uint8Array(
                      aCfg.description instanceof ArrayBuffer
                        ? aCfg.description
                        : new Uint8Array(
                            aCfg.description.buffer,
                            aCfg.description.byteOffset,
                            aCfg.description.byteLength
                          )
                    ).slice(),
                  }
                : { ...aCfg };
            }
            const aSink = new EncodedPacketSink(at);
            const rawAudio = [];
            for await (const pkt of aSink.packets()) {
              rawAudio.push({
                type: 'key',
                timestampSec: pkt.timestamp,
                durationSec: pkt.duration,
                data: pkt.data instanceof Uint8Array ? pkt.data : new Uint8Array(pkt.data),
              });
            }
            if (rawAudio.length > 0) {
              const fallbackDurUs = /opus/i.test(initEntry.audioConfig?.codec || '')
                ? 20000
                : initEntry.audioConfig?.sampleRate
                  ? Math.round((1024 / initEntry.audioConfig.sampleRate) * 1e6)
                  : 21333;
              embeddedAudioChunks = [];
              for (let i = 0; i < rawAudio.length; i++) {
                const p = rawAudio[i];
                const tsUs = Math.round(p.timestampSec * 1e6) + offsetUs;
                let durUs =
                  Number.isFinite(p.durationSec) && p.durationSec > 0
                    ? Math.round(p.durationSec * 1e6)
                    : 0;
                if (durUs === 0) {
                  if (i + 1 < rawAudio.length) {
                    const delta = Math.abs(
                      Math.round(rawAudio[i + 1].timestampSec * 1e6) -
                        Math.round(p.timestampSec * 1e6)
                    );
                    durUs = delta > 0 ? delta : fallbackDurUs;
                  } else {
                    durUs = fallbackDurUs;
                  }
                }
                embeddedAudioChunks.push({
                  type: 'key',
                  timestampUs: tsUs,
                  durationUs: durUs,
                  data: p.data,
                  initId,
                  segSeq,
                });
              }
            }
          }
        } catch {
          // Embedded audio extraction is best-effort and must never fail video demux.
        }
      }

      return {
        ok: true,
        chunks,
        startSec: minPtsUs / 1e6,
        endSec: maxEndPtsUs / 1e6,
        videoConfig: initEntry.videoConfig,
        audioConfig: initEntry.audioConfig,
        embeddedAudioChunks,
      };
    } catch {
      return { ok: false, reason: 'no-parseable-segment' };
    } finally {
      input?.dispose?.();
    }
  }

  /**
   * Group decode-ordered EncodedChunkRecord[] into GOPs keyed by keyframes.
   * Discards orphan leading delta frames before the first keyframe so
   * VideoDecoder.decode() never throws DataError.
   */
  buildGops(chunks) {
    const gops = [];
    let current = null;

    for (const chunk of chunks) {
      if (chunk.type === 'key' || (current && chunk.initId !== current.initId)) {
        if (chunk.type !== 'key') {
          // Flush completed GOP before dropping stray cross-init delta frame.
          if (current) {
            gops.push(current);
          }
          current = null;
          continue;
        }
        if (current) {
          gops.push(current);
        }
        current = {
          gopId: `${chunk.initId}:${chunk.segSeq}:${chunk.timestampUs}`,
          initId: chunk.initId,
          segSeqs: new Set([chunk.segSeq]),
          startPtsUs: chunk.timestampUs,
          endPtsUs: chunk.timestampUs + chunk.durationUs,
          chunks: [chunk],
        };
      } else if (current) {
        current.chunks.push(chunk);
        current.segSeqs.add(chunk.segSeq);
        if (chunk.timestampUs < current.startPtsUs) {
          current.startPtsUs = chunk.timestampUs;
        }
        const end = chunk.timestampUs + chunk.durationUs;
        if (end > current.endPtsUs) {
          current.endPtsUs = end;
        }
      }
      // else: orphan leading delta frame before first keyframe -> drop silently
    }

    if (current) {
      gops.push(current);
    }
    return gops.map((g) => ({ ...g, segSeqs: [...g.segSeqs] }));
  }

  disposeInit(initId) {
    const entry = this.initCache.get(initId);
    if (!entry) {
      return;
    }
    entry.initInput?.dispose?.();
    this.initCache.delete(initId);
  }

  disposeAll() {
    for (const initId of [...this.initCache.keys()]) {
      this.disposeInit(initId);
    }
  }
}
