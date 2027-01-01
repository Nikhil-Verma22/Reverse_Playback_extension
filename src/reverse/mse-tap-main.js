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
  const PRE_HANDSHAKE_MAX_BYTES_1080P = 48 * 1024 * 1024;
  const PRE_HANDSHAKE_MAX_BYTES_4K = 160 * 1024 * 1024;
  const PRE_HANDSHAKE_INIT_MAX_BYTES = 8 * 1024 * 1024;
  const MAX_URL_MAPPINGS = 16;
  let preHandshakeMaxBytes = PRE_HANDSHAKE_MAX_BYTES_1080P;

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

  function bytesEqual(a, b) {
    if (!a || !b || a.byteLength !== b.byteLength) {
      return false;
    }
    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    return true;
  }

  function evictDetachedSources() {
    let detachedCount = 0;
    for (const s of sources.values()) {
      if (!s.port) {
        detachedCount += 1;
      }
    }
    if (detachedCount <= 4) {
      return;
    }
    for (const [id, s] of [...sources]) {
      if (detachedCount <= 4) {
        break;
      }
      if (!s.port) {
        clearSourceBuffers(s);
        sources.delete(id);
        for (const [url, rec] of [...blobUrlToSource]) {
          if (rec.sourceId === id) {
            blobUrlToSource.delete(url);
          }
        }
        detachedCount -= 1;
      }
    }
  }

  function getOrCreateSourceId(ms) {
    let id = mediaSourceIds.get(ms);
    if (!id) {
      id = `ms-${nextSourceId++}`;
      mediaSourceIds.set(ms, id);
      sources.set(id, {
        sourceId: id,
        tracks: new Map(),
        lastInitByTrack: new Map(),
        port: null,
        queue: [],
        mediaBytes: 0,
        initBytes: 0,
        hasDrm: false,
        sawVideoInit: false,
        sawAudioInit: false,
        eos: false,
      });
      evictDetachedSources();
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
    state.lastInitByTrack.clear();
    state.mediaBytes = 0;
    state.initBytes = 0;
    state.sawVideoInit = false;
    state.sawAudioInit = false;
  }

  function recomputeInitFlags(state) {
    let hasV = false;
    let hasA = false;
    for (const entry of state.queue) {
      if (entry.isInit) {
        if (entry.kind === 'video') {
          hasV = true;
        } else if (entry.kind === 'audio') {
          hasA = true;
        }
      }
    }
    state.sawVideoInit = hasV;
    state.sawAudioInit = hasA;
  }

  function removeTrackFromQueue(state, trackId) {
    for (let i = state.queue.length - 1; i >= 0; i--) {
      const item = state.queue[i];
      if (item.trackId === trackId) {
        if (item.isInit) {
          state.initBytes -= item.bytes.byteLength;
        } else {
          state.mediaBytes -= item.bytes.byteLength;
        }
        state.queue.splice(i, 1);
      }
    }
    state.lastInitByTrack.delete(trackId);
    state.tracks.delete(trackId);
    recomputeInitFlags(state);
  }

  function postToPort(state, message, transfer) {
    if (!state?.port) {
      return;
    }
    try {
      if (transfer && transfer.length > 0) {
        state.port.postMessage(message, transfer);
      } else {
        state.port.postMessage(message);
      }
    } catch {
      state.port = null;
    }
  }

  function clearAllBuffers() {
    for (const state of sources.values()) {
      clearSourceBuffers(state);
    }
  }

  function evictPreHandshake(state) {
    while (state.mediaBytes + state.initBytes > preHandshakeMaxBytes && state.queue.length > 0) {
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
      if (
        !entry.isInit &&
        entry.kind === 'video' &&
        entry.bytes.byteLength >= 2 * 1024 * 1024 &&
        preHandshakeMaxBytes < PRE_HANDSHAKE_MAX_BYTES_4K
      ) {
        preHandshakeMaxBytes = PRE_HANDSHAKE_MAX_BYTES_4K;
      }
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
              initChanged: Boolean(entry.initChanged),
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
        try {
          if (!disabled && isMediaSourceLike(obj) && typeof url === 'string') {
            rememberBlobUrl(url, getOrCreateSourceId(obj));
          }
        } catch {
          // Never interfere with page object URL creation.
        }
        return url;
      };
    }

    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      const origRevoke = URL.revokeObjectURL;
      URL.revokeObjectURL = function (url) {
        try {
          // Retain revoked mapping so late reverse activation can still match video.currentSrc.
          const entry = blobUrlToSource.get(url);
          if (entry) {
            entry.revoked = true;
          }
        } catch {
          // Never interfere with page revokeObjectURL.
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
            try {
              if (!disabled && isMediaSourceLike(val)) {
                elementSourceIds.set(this, getOrCreateSourceId(val));
              } else if (val === null) {
                elementSourceIds.delete(this);
              }
            } catch {
              // Never break native srcObject assignment.
            }
            srcObjDesc.set.call(this, val);
          },
        });
      }

      // 3. HTMLMediaElement.prototype.setMediaKeys (DRM detection)
      if (typeof HTMLMediaElement.prototype.setMediaKeys === 'function') {
        const origSetMediaKeys = HTMLMediaElement.prototype.setMediaKeys;
        HTMLMediaElement.prototype.setMediaKeys = function (keys) {
          try {
            if (keys !== null && keys !== undefined) {
              markElementDrm(this);
            } else {
              drmElements.delete(this);
            }
          } catch {
            // Never interfere with EME calls.
          }
          return origSetMediaKeys.apply(this, arguments);
        };
      }
    }

    // 4. DOM 'encrypted' event capture (catches EME before setMediaKeys resolves)
    document.addEventListener(
      'encrypted',
      (event) => {
        try {
          if (event.target && event.target.tagName === 'VIDEO') {
            markElementDrm(event.target);
          }
        } catch {
          // ignore
        }
      },
      true
    );

    // 5. MediaSource / ManagedMediaSource addSourceBuffer, removeSourceBuffer & endOfStream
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
          try {
            if (!disabled && sb) {
              const sourceId = getOrCreateSourceId(this);
              const state = sources.get(sourceId);
              const trackId = `tr-${nextTrackId++}`;
              const kind = /^audio\//i.test(String(mimeType)) ? 'audio' : 'video';
              const trackMeta = { sourceId, trackId, kind, mimeType: String(mimeType || '') };
              sourceBufferMeta.set(sb, trackMeta);
              if (state) {
                state.tracks.set(trackId, trackMeta);
                postToPort(state, {
                  type: 'register-track',
                  sourceId,
                  trackId,
                  kind,
                  mimeType: trackMeta.mimeType,
                });
              }
            }
          } catch {
            // Never corrupt MediaSource.addSourceBuffer return value or state.
          }
          return sb;
        };
      }

      if (typeof proto.removeSourceBuffer === 'function') {
        const origRemoveSb = proto.removeSourceBuffer;
        proto.removeSourceBuffer = function (sb) {
          try {
            const meta = sb ? sourceBufferMeta.get(sb) : null;
            if (meta) {
              const state = sources.get(meta.sourceId);
              if (state) {
                removeTrackFromQueue(state, meta.trackId);
                postToPort(state, {
                  type: 'track-removed',
                  sourceId: meta.sourceId,
                  trackId: meta.trackId,
                  kind: meta.kind,
                });
              }
              sourceBufferMeta.delete(sb);
            }
          } catch {
            // Never block native removeSourceBuffer.
          }
          return origRemoveSb.apply(this, arguments);
        };
      }

      if (typeof proto.endOfStream === 'function') {
        const origEos = proto.endOfStream;
        proto.endOfStream = function () {
          try {
            const id = mediaSourceIds.get(this);
            const state = id ? sources.get(id) : null;
            if (state) {
              state.eos = true;
              postToPort(state, { type: 'eos', sourceId: id });
            }
          } catch {
            // Never block native endOfStream.
          }
          return origEos.apply(this, arguments);
        };
      }
    }

    // 6. SourceBuffer.prototype.appendBuffer / abort / remove
    if (typeof SourceBuffer !== 'undefined') {
      if (typeof SourceBuffer.prototype.appendBuffer === 'function') {
        const origAppend = SourceBuffer.prototype.appendBuffer;
        SourceBuffer.prototype.appendBuffer = function (data) {
          let pendingCapture = null;
          try {
            if (!disabled) {
              const meta = sourceBufferMeta.get(this);
              if (meta) {
                const state = sources.get(meta.sourceId);
                if (state && !state.hasDrm) {
                  const bytes = cloneAppendBuffer(data);
                  if (bytes && bytes.byteLength > 0) {
                    pendingCapture = {
                      meta,
                      state,
                      bytes,
                      mode: this.mode || 'segments',
                      timestampOffset: Number.isFinite(this.timestampOffset)
                        ? this.timestampOffset
                        : 0,
                    };
                  }
                }
              }
            }
          } catch {
            pendingCapture = null;
          }
          const result = origAppend.apply(this, arguments);
          if (pendingCapture) {
            try {
              const { meta, state, bytes, mode, timestampOffset } = pendingCapture;
              const isInit = looksLikeInitSegment(bytes);
              let initChanged = false;
              if (isInit) {
                const prevInit = state.lastInitByTrack.get(meta.trackId);
                initChanged = Boolean(prevInit && !bytesEqual(prevInit, bytes));
                state.lastInitByTrack.set(meta.trackId, bytes);
                if (meta.kind === 'video') {
                  state.sawVideoInit = true;
                } else {
                  state.sawAudioInit = true;
                }
              }
              sendOrQueue(state, {
                type: 'append',
                sourceId: meta.sourceId,
                trackId: meta.trackId,
                kind: meta.kind,
                mimeType: meta.mimeType,
                mode,
                timestampOffset,
                seq: nextSeq++,
                isInit,
                initChanged,
                bytes,
              });
            } catch {
              // Never swallow or break YouTube's appendBuffer() return semantics.
            }
          }
          return result;
        };
      }

      if (typeof SourceBuffer.prototype.changeType === 'function') {
        const origChangeType = SourceBuffer.prototype.changeType;
        SourceBuffer.prototype.changeType = function (type) {
          const result = origChangeType.apply(this, arguments);
          try {
            if (!disabled && typeof type === 'string' && type) {
              const meta = sourceBufferMeta.get(this);
              const state = meta ? sources.get(meta.sourceId) : null;
              if (meta && state && !state.hasDrm) {
                meta.mimeType = type;
                const track = state.tracks.get(meta.trackId);
                if (track) {
                  track.mimeType = type;
                }
                state.lastInitByTrack.delete(meta.trackId);
                postToPort(state, {
                  type: 'change-type',
                  sourceId: meta.sourceId,
                  trackId: meta.trackId,
                  kind: meta.kind,
                  mimeType: type,
                });
              }
            }
          } catch {
            // Never interfere with SourceBuffer.changeType().
          }
          return result;
        };
      }

      if (typeof SourceBuffer.prototype.abort === 'function') {
        const origAbort = SourceBuffer.prototype.abort;
        SourceBuffer.prototype.abort = function () {
          try {
            if (!disabled) {
              const meta = sourceBufferMeta.get(this);
              const state = meta ? sources.get(meta.sourceId) : null;
              if (meta && state && !state.hasDrm) {
                postToPort(state, {
                  type: 'sb-abort',
                  sourceId: meta.sourceId,
                  trackId: meta.trackId,
                  kind: meta.kind,
                });
              }
            }
          } catch {
            // Never interfere with SourceBuffer.abort().
          }
          return origAbort.apply(this, arguments);
        };
      }

      if (typeof SourceBuffer.prototype.remove === 'function') {
        const origRemove = SourceBuffer.prototype.remove;
        SourceBuffer.prototype.remove = function (start, end) {
          try {
            if (!disabled) {
              const meta = sourceBufferMeta.get(this);
              const state = meta ? sources.get(meta.sourceId) : null;
              if (meta && state && !state.hasDrm && Number.isFinite(start)) {
                const safeEnd = Number.isFinite(end) ? end : start;
                if (safeEnd - start >= 1.0) {
                  postToPort(state, {
                    type: 'sb-remove',
                    sourceId: meta.sourceId,
                    trackId: meta.trackId,
                    kind: meta.kind,
                    start,
                    end: safeEnd,
                  });
                }
              }
            }
          } catch {
            // Never interfere with SourceBuffer.remove().
          }
          return origRemove.apply(this, arguments);
        };
      }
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
        return { attached: false, hasVideoInit: false, hasAudioInit: false };
      }
      state.port = port;

      try {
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
              initChanged: Boolean(entry.initChanged),
              bytes: copy.buffer,
            },
            [copy.buffer]
          );
        }

        if (state.eos) {
          port.postMessage({ type: 'eos', sourceId });
        }
      } catch {
        state.port = null;
        return { attached: false, hasVideoInit: false, hasAudioInit: false };
      }

      return {
        attached: true,
        hasVideoInit: state.sawVideoInit,
        hasAudioInit: state.sawAudioInit,
      };
    },
    getTrackSummary: (sourceId) => {
      const state = sources.get(sourceId);
      if (!state) {
        return { tracks: [], hasVideoInit: false, hasAudioInit: false };
      }
      return {
        tracks: [...state.tracks.values()].map((t) => ({ kind: t.kind, mimeType: t.mimeType })),
        hasVideoInit: state.sawVideoInit,
        hasAudioInit: state.sawAudioInit,
      };
    },
    detachPort: (sourceId) => {
      const state = sources.get(sourceId);
      if (state) {
        state.port = null;
      }
    },
    setHighResBudget: (isHighRes) => {
      preHandshakeMaxBytes = isHighRes ? PRE_HANDSHAKE_MAX_BYTES_4K : PRE_HANDSHAKE_MAX_BYTES_1080P;
    },
    getPreHandshakeMaxBytes: () => preHandshakeMaxBytes,
  };

  Object.defineProperty(window, '__vscMseTap', {
    value: Object.freeze(api),
    enumerable: false,
    writable: false,
    configurable: true,
  });
})();
