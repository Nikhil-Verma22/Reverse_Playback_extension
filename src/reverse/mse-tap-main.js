/**
 * MAIN-world document_start MSE & DRM tap.
 *
 * Zero external dependencies, zero DOM mutations, zero chrome.* calls.
 * Captures compressed init + media segments passed to SourceBuffer.appendBuffer()
 * into a 32 MiB pre-handshake ring buffer (or streams zero-copy over a direct
 * MessagePort once ReverseController attaches).
 *
 * Immediately stops cloning and clears buffers on:
 *   - vsc-reverse-disable kill-switch from content-bridge.js
 *   - DRM signals (setMediaKeys(nonNull), existing video.mediaKeys, encrypted event)
 */

(function () {
  if (typeof window === 'undefined' || window.__vscMseTap) {
    return;
  }

  const CHANNEL = 'vsc-reverse';
  const PRE_HANDSHAKE_MAX_BYTES = 32 * 1024 * 1024;
  const PRE_HANDSHAKE_INIT_MAX_BYTES = 8 * 1024 * 1024;
  const MAX_URL_MAPPINGS = 16;

  let disabled = false;
  let nextSourceId = 1;
  let nextTrackId = 1;
  let nextSeq = 1;

  // MediaSource instance -> sourceId
  const mediaSourceIds = new WeakMap();
  // blob: URL -> { sourceId, revoked, lastUsed } (LRU capped at MAX_URL_MAPPINGS)
  const blobUrlToSource = new Map();
  // HTMLMediaElement -> sourceId (for video.srcObject = mediaSource)
  const elementSourceIds = new WeakMap();
  // HTMLMediaElement -> boolean (DRM detected)
  const drmElements = new WeakMap();
  // sourceId -> { sourceId, tracks: Map, port, queue, mediaBytes, initBytes, hasDrm, sawVideoInit, eos }
  const sources = new Map();
  // SourceBuffer -> { sourceId, trackId, kind, mimeType }
  const sourceBufferMeta = new WeakMap();

  function looksLikeInitSegment(bytes) {
    if (!bytes || bytes.byteLength < 8) {
      return false;
    }
    // WebM / MKV EBML header ID: 0x1A 0x45 0xDF 0xA3
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return true;
    }
    // ISOBMFF walk up to 8 top-level boxes looking for 'moov'
    let off = 0;
    for (let i = 0; i < 8 && off + 8 <= bytes.byteLength; i++) {
      let size =
        ((bytes[off] << 24) >>> 0) +
        (bytes[off + 1] << 16) +
        (bytes[off + 2] << 8) +
        bytes[off + 3];
      const type = String.fromCharCode(
        bytes[off + 4],
        bytes[off + 5],
        bytes[off + 6],
        bytes[off + 7]
      );
      if (type === 'moov') {
        return true;
      }
      if (type === 'moof') {
        return false;
      }
      if (size === 1) {
        if (off + 16 > bytes.byteLength) {
          return false;
        }
        const hi =
          ((bytes[off + 8] << 24) >>> 0) +
          (bytes[off + 9] << 16) +
          (bytes[off + 10] << 8) +
          bytes[off + 11];
        const lo =
          ((bytes[off + 12] << 24) >>> 0) +
          (bytes[off + 13] << 16) +
          (bytes[off + 14] << 8) +
          bytes[off + 15];
        size = hi * 4294967296 + lo;
      } else if (size === 0) {
        return false;
      }
      if (size < 8) {
        return false;
      }
      off += size;
    }
    return false;
  }

  function getOrCreateSourceId(ms) {
    let id = mediaSourceIds.get(ms);
    if (!id) {
      id = `ms-${nextSourceId++}`;
      mediaSourceIds.set(ms, id);
      sources.set(id, {
        sourceId: id,
        tracks: new Map(),
        port: null,
        queue: [],
        mediaBytes: 0,
        initBytes: 0,
        hasDrm: false,
        sawVideoInit: false,
        eos: false,
      });
    }
    return id;
  }

  function rememberBlobUrl(url, sourceId) {
    if (blobUrlToSource.size >= MAX_URL_MAPPINGS) {
      const oldestKey = blobUrlToSource.keys().next().value;
      if (oldestKey !== undefined) {
        blobUrlToSource.delete(oldestKey);
      }
    }
    blobUrlToSource.set(url, { sourceId, revoked: false, lastUsed: Date.now() });
  }

  function clearSourceBuffers(state) {
    state.queue.length = 0;
    state.mediaBytes = 0;
    state.initBytes = 0;
  }

  function clearAllBuffers() {
    for (const state of sources.values()) {
      clearSourceBuffers(state);
    }
  }

  function evictPreHandshake(state) {
    while (state.mediaBytes + state.initBytes > PRE_HANDSHAKE_MAX_BYTES && state.queue.length > 0) {
      const idx = state.queue.findIndex((item) => !item.isInit);
      if (idx === -1) {
        break;
      }
      const [removed] = state.queue.splice(idx, 1);
      state.mediaBytes -= removed.bytes.byteLength;
    }
    while (state.initBytes > PRE_HANDSHAKE_INIT_MAX_BYTES && state.queue.length > 0) {
      const idx = state.queue.findIndex((item) => item.isInit);
      if (idx === -1) {
        break;
      }
      const [removed] = state.queue.splice(idx, 1);
      state.initBytes -= removed.bytes.byteLength;
    }
  }

  function sendOrQueue(state, entry) {
    // Always retain compressed segments in the bounded 32 MiB ring buffer so
    // exiting reverse (+1x) and re-entering (-1x) replays init + recent GOPs
    // seamlessly into the next Tier 1 Worker without degrading to Tier 2.
    if (entry.type === 'append' && entry.bytes) {
      if (entry.isInit) {
        state.initBytes += entry.bytes.byteLength;
      } else {
        state.mediaBytes += entry.bytes.byteLength;
      }
      state.queue.push(entry);
      evictPreHandshake(state);
    }

    if (state.port) {
      try {
        if (entry.bytes) {
          const copy = entry.bytes.slice();
          state.port.postMessage(
            {
              type: 'append',
              sourceId: state.sourceId,
              trackId: entry.trackId,
              kind: entry.kind,
              mimeType: entry.mimeType,
              mode: entry.mode,
              timestampOffset: entry.timestampOffset,
              seq: entry.seq,
              bytes: copy.buffer,
            },
            [copy.buffer]
          );
        } else {
          state.port.postMessage(entry);
        }
      } catch {
        // Port closed or detached — fall back to dropping live send.
        state.port = null;
      }
    }
  }

  function cloneAppendBuffer(data) {
    if (data instanceof ArrayBuffer) {
      return new Uint8Array(data).slice();
    }
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    }
    return null;
  }

  function markElementDrm(el) {
    if (!el) {
      return;
    }
    drmElements.set(el, true);
    const sourceId = resolveSourceId(el);
    if (sourceId) {
      const state = sources.get(sourceId);
      if (state) {
        state.hasDrm = true;
        clearSourceBuffers(state);
        if (state.port) {
          try {
            state.port.postMessage({ type: 'drm', sourceId });
          } catch {
            state.port = null;
          }
        }
      }
    }
  }

  function resolveSourceId(video) {
    if (!video) {
      return null;
    }
    const direct = elementSourceIds.get(video);
    if (direct && sources.has(direct)) {
      return direct;
    }
    const src = video.currentSrc || video.src || '';
    if (src && blobUrlToSource.has(src)) {
      const mapping = blobUrlToSource.get(src);
      mapping.lastUsed = Date.now();
      return mapping.sourceId;
    }
    return null;
  }

  function isMediaSourceLike(obj) {
    if (!obj || typeof obj !== 'object') {
      return false;
    }
    if (typeof MediaSource !== 'undefined' && obj instanceof MediaSource) {
      return true;
    }
    if (
      typeof globalThis.ManagedMediaSource !== 'undefined' &&
      obj instanceof globalThis.ManagedMediaSource
    ) {
      return true;
    }
    return false;
  }

  function installHooks() {
    // 1. URL.createObjectURL / URL.revokeObjectURL
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const origCreate = URL.createObjectURL;
      URL.createObjectURL = function (obj) {
        const url = origCreate.apply(this, arguments);
        if (!disabled && isMediaSourceLike(obj) && typeof url === 'string') {
          rememberBlobUrl(url, getOrCreateSourceId(obj));
        }
        return url;
      };
    }

    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      const origRevoke = URL.revokeObjectURL;
      URL.revokeObjectURL = function (url) {
        // Retain revoked mapping so late reverse activation can still match video.currentSrc.
        const entry = blobUrlToSource.get(url);
        if (entry) {
          entry.revoked = true;
        }
        return origRevoke.apply(this, arguments);
      };
    }

    // 2. HTMLMediaElement.prototype.srcObject setter (Chrome 123+ srcObject = MediaSource)
    if (typeof HTMLMediaElement !== 'undefined') {
      const srcObjDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
      if (srcObjDesc && typeof srcObjDesc.set === 'function') {
        Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
          configurable: true,
          enumerable: srcObjDesc.enumerable,
          get: srcObjDesc.get,
          set: function (val) {
            if (!disabled && isMediaSourceLike(val)) {
              elementSourceIds.set(this, getOrCreateSourceId(val));
            } else if (val === null) {
              elementSourceIds.delete(this);
            }
            srcObjDesc.set.call(this, val);
          },
        });
      }

      // 3. HTMLMediaElement.prototype.setMediaKeys (DRM detection)
      if (typeof HTMLMediaElement.prototype.setMediaKeys === 'function') {
        const origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;
        HTMLMediaElement.prototype.setMediaKeys = function (keys) {
          if (keys !== null && keys !== undefined) {
            markElementDrm(this);
          } else {
            drmElements.delete(this);
          }
          return origSetMediaKeys.apply(this, arguments);
        };
      }
    }

    // 4. DOM 'encrypted' event capture (catches EME before setMediaKeys resolves)
    document.addEventListener(
      'encrypted',
      (event) => {
        if (event.target && event.target.tagName === 'VIDEO') {
          markElementDrm(event.target);
        }
      },
      true
    );

    // 5. MediaSource / ManagedMediaSource addSourceBuffer & endOfStream
    const msProtos = [];
    if (typeof MediaSource !== 'undefined' && MediaSource.prototype) {
      msProtos.push(MediaSource.prototype);
    }
    if (
      typeof globalThis.ManagedMediaSource !== 'undefined' &&
      globalThis.ManagedMediaSource.prototype
    ) {
      msProtos.push(globalThis.ManagedMediaSource.prototype);
    }

    for (const proto of msProtos) {
      if (typeof proto.addSourceBuffer === 'function') {
        const origAdd = proto.addSourceBuffer;
        proto.addSourceBuffer = function (mimeType) {
          const sb = origAdd.apply(this, arguments);
          if (!disabled) {
            const sourceId = getOrCreateSourceId(this);
            const state = sources.get(sourceId);
            const trackId = `tr-${nextTrackId++}`;
            const kind = /^audio\//i.test(String(mimeType)) ? 'audio' : 'video';
            const trackMeta = { sourceId, trackId, kind, mimeType: String(mimeType || '') };
            sourceBufferMeta.set(sb, trackMeta);
            if (state) {
              state.tracks.set(trackId, trackMeta);
              if (state.port) {
                try {
                  state.port.postMessage({
                    type: 'register-track',
                    sourceId,
                    trackId,
                    kind,
                    mimeType: trackMeta.mimeType,
                  });
                } catch {
                  state.port = null;
                }
              }
            }
          }
          return sb;
        };
      }

      if (typeof proto.endOfStream === 'function') {
        const origEos = proto.endOfStream;
        proto.endOfStream = function () {
          const id = mediaSourceIds.get(this);
          const state = id ? sources.get(id) : null;
          if (state) {
            state.eos = true;
            if (state.port) {
              try {
                state.port.postMessage({ type: 'eos', sourceId: id });
              } catch {
                state.port = null;
              }
            }
          }
          return origEos.apply(this, arguments);
        };
      }
    }

    // 6. SourceBuffer.prototype.appendBuffer
    if (
      typeof SourceBuffer !== 'undefined' &&
      typeof SourceBuffer.prototype.appendBuffer === 'function'
    ) {
      const origAppend = SourceBuffer.prototype.appendBuffer;
      SourceBuffer.prototype.appendBuffer = function (data) {
        if (!disabled) {
          const meta = sourceBufferMeta.get(this);
          if (meta) {
            const state = sources.get(meta.sourceId);
            if (state && !state.hasDrm) {
              const bytes = cloneAppendBuffer(data);
              if (bytes && bytes.byteLength > 0) {
                const isInit = looksLikeInitSegment(bytes);
                if (isInit && meta.kind === 'video') {
                  state.sawVideoInit = true;
                }
                sendOrQueue(state, {
                  type: 'append',
                  sourceId: meta.sourceId,
                  trackId: meta.trackId,
                  kind: meta.kind,
                  mimeType: meta.mimeType,
                  mode: this.mode || 'segments',
                  timestampOffset: Number.isFinite(this.timestampOffset) ? this.timestampOffset : 0,
                  seq: nextSeq++,
                  isInit,
                  bytes,
                });
              }
            }
          }
        }
        return origAppend.apply(this, arguments);
      };
    }

    // 7. Kill-switch listener from ISOLATED content bridge
    window.addEventListener('message', (event) => {
      if (event.source !== window) {
        return;
      }
      const msg = event.data;
      if (!msg || msg.channel !== CHANNEL) {
        return;
      }
      if (msg.type === 'vsc-reverse-disable') {
        disabled = true;
        clearAllBuffers();
      } else if (msg.type === 'vsc-reverse-enable') {
        disabled = false;
      }
    });
  }

  installHooks();

  const api = {
    isDisabled: () => disabled,
    hasDrm: (video) => Boolean(video?.mediaKeys || drmElements.get(video)),
    getSourceIdForVideo: (video) => resolveSourceId(video),
    attachPort: (sourceId, port) => {
      const state = sources.get(sourceId);
      if (!state || disabled || state.hasDrm) {
        return { attached: false, hasVideoInit: false };
      }
      state.port = port;

      // Replay registered tracks
      for (const track of state.tracks.values()) {
        port.postMessage({
          type: 'register-track',
          sourceId,
          trackId: track.trackId,
          kind: track.kind,
          mimeType: track.mimeType,
        });
      }

      // Replay cached init + recent segments send-only while keeping the ring
      // buffer intact for subsequent -1x <-> +1x re-entries.
      for (const entry of state.queue) {
        const copy = entry.bytes.slice();
        port.postMessage(
          {
            type: 'append',
            sourceId,
            trackId: entry.trackId,
            kind: entry.kind,
            mimeType: entry.mimeType,
            mode: entry.mode,
            timestampOffset: entry.timestampOffset,
            seq: entry.seq,
            bytes: copy.buffer,
          },
          [copy.buffer]
        );
      }

      if (state.eos) {
        port.postMessage({ type: 'eos', sourceId });
      }

      return { attached: true, hasVideoInit: state.sawVideoInit };
    },
    detachPort: (sourceId) => {
      const state = sources.get(sourceId);
      if (state) {
        state.port = null;
      }
    },
  };

  Object.defineProperty(window, '__vscMseTap', {
    value: Object.freeze(api),
    enumerable: false,
    writable: false,
    configurable: true,
  });
})();
