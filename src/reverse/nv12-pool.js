/**
 * Pooled NV12/I420 planar frame buffer manager & 4K memory ceiling math.
 *
 * Strictly stores 1.5 B/px planar YUV (never 4 B/px RGBA) to keep double-
 * buffered 2s GOPs within budget:
 *   - 1080p30 (60 frames): ~178 MiB/GOP, ~356 MiB ping-pong (native 1080p)
 *   - 1080p60 (120 frames): ~356 MiB/GOP, ~712 MiB ping-pong (native <= 900 MiB)
 *   - 4K30 (60 frames): ~712 MiB/GOP, ~1424 MiB ping-pong -> scales down cleanly
 *
 * Also handles even-aligned visibleRect, padded PlaneLayout strides, and
 * distinct 10-bit shifts:
 *   - I420P10 (LSB-aligned 0..1023) -> >> 2
 *   - P010 (MSB-aligned bits 6..15) -> >> 8
 */

const evenDown = (n) => Math.max(2, Math.floor(n / 2) * 2);

/**
 * Compute target even-aligned render dimensions honoring soft/hard MiB caps.
 *
 * @returns {{ok: true, width: number, height: number, scale: number, gopBytes: number} | {ok: false, reason: 'memory-budget-exceeded'}}
 */
export function computeTargetDimensions(
  codedW,
  codedH,
  gopFrames,
  viewportW,
  viewportH,
  dpr,
  softCapBytes,
  hardCapBytes
) {
  const srcW = evenDown(codedW);
  const srcH = evenDown(codedH);
  const frames = Math.max(1, Math.round(gopFrames));
  const twoGopBytes = (w, h) => 2 * frames * Math.ceil(w * h * 1.5);

  const rawTwoGop = twoGopBytes(srcW, srcH);
  if (srcH <= 1080 && rawTwoGop <= hardCapBytes) {
    return {
      ok: true,
      width: srcW,
      height: srcH,
      scale: 1,
      gopBytes: Math.ceil(rawTwoGop / 2),
    };
  }

  const aspect = srcW / srcH;
  const maxCandidateH =
    viewportH > 0 && dpr > 0 ? Math.min(srcH, Math.max(480, evenDown(viewportH * dpr))) : srcH;

  const candidates = [
    ...new Set(
      [maxCandidateH, 1440, 1080, 720, 480].filter((h) => h <= maxCandidateH).map(evenDown)
    ),
  ].sort((a, b) => b - a);

  // First try fitting inside softCapBytes
  for (const h of candidates) {
    const w = evenDown(Math.round(h * aspect));
    const bytes = twoGopBytes(w, h);
    if (bytes <= softCapBytes) {
      return {
        ok: true,
        width: w,
        height: h,
        scale: h / srcH,
        gopBytes: Math.ceil(bytes / 2),
      };
    }
  }

  // Next retry against hardCapBytes down to 480p
  for (const h of candidates) {
    const w = evenDown(Math.round(h * aspect));
    const bytes = twoGopBytes(w, h);
    if (bytes <= hardCapBytes) {
      return {
        ok: true,
        width: w,
        height: h,
        scale: h / srcH,
        gopBytes: Math.ceil(bytes / 2),
      };
    }
  }

  return { ok: false, reason: 'memory-budget-exceeded' };
}

/**
 * Simple size-keyed ArrayBuffer free-list pool minimizing GC churn in ping-pong loops.
 */
export class Nv12BufferPool {
  constructor() {
    this._freeLists = new Map();
    this._allocatedBytes = 0;
  }

  acquire(byteLength) {
    const list = this._freeLists.get(byteLength);
    if (list && list.length > 0) {
      return list.pop();
    }
    this._allocatedBytes += byteLength;
    return new ArrayBuffer(byteLength);
  }

  release(buffer) {
    if (!buffer) {
      return;
    }
    const len = buffer.byteLength;
    let list = this._freeLists.get(len);
    if (!list) {
      list = [];
      this._freeLists.set(len, list);
    }
    list.push(buffer);
  }

  clear() {
    this._freeLists.clear();
    this._allocatedBytes = 0;
  }

  getAllocatedBytes() {
    return this._allocatedBytes;
  }
}

export function isSupportedYuvFormat(format) {
  return format === 'NV12' || format === 'I420' || format === 'I420P10' || format === 'P010';
}

export function normalizeColorMatrix(matrix) {
  if (!matrix) {
    return 'bt709';
  }
  if (matrix.startsWith('bt2020')) {
    return 'bt2020';
  }
  if (matrix.startsWith('smpte170m') || matrix === 'bt470bg') {
    return 'bt601';
  }
  return 'bt709';
}

/**
 * Pack + optionally downsample a copied VideoFrame plane buffer (respecting
 * PlaneLayout offset & stride and converting 10-bit formats cleanly) into a
 * tightly packed 8-bit NV12 or I420 destination Uint8Array.
 *
 * Output format:
 *   - 'NV12' or 'P010' -> tightly packed 'NV12' (Y: W*H, UV: W*H/2)
 *   - 'I420' or 'I420P10' -> tightly packed 'I420' (Y: W*H, U: W*H/4, V: W*H/4)
 */
export function packFramePlanes(srcBytes, format, srcW, srcH, layouts, dstBytes, dstW, dstH) {
  const sW = evenDown(srcW);
  const sH = evenDown(srcH);
  const dW = evenDown(dstW);
  const dH = evenDown(dstH);
  const sameSize = sW === dW && sH === dH;

  if (format === 'NV12') {
    const yOff = layouts[0].offset;
    const yStride = layouts[0].stride;
    const uvOff = layouts[1].offset;
    const uvStride = layouts[1].stride;
    const dstUvOff = dW * dH;

    if (sameSize && yStride === dW && uvStride === dW) {
      dstBytes.set(srcBytes.subarray(yOff, yOff + dW * dH), 0);
      dstBytes.set(srcBytes.subarray(uvOff, uvOff + (dW * dH) / 2), dstUvOff);
      return 'NV12';
    }

    // Y plane
    const yXMap = sameSize ? null : new Uint32Array(dW);
    if (yXMap) {
      for (let x = 0; x < dW; x++) {
        yXMap[x] = Math.min(sW - 1, Math.floor((x * sW) / dW));
      }
    }
    const is2x = sW === dW * 2 && sH === dH * 2;
    for (let y = 0; y < dH; y++) {
      const sy = sameSize ? y : is2x ? y << 1 : Math.min(sH - 1, Math.floor((y * sH) / dH));
      const srcRow = yOff + sy * yStride;
      const dstRow = y * dW;
      if (sameSize) {
        dstBytes.set(srcBytes.subarray(srcRow, srcRow + dW), dstRow);
      } else if (is2x) {
        for (let x = 0; x < dW; x++) {
          dstBytes[dstRow + x] = srcBytes[srcRow + (x << 1)];
        }
      } else {
        for (let x = 0; x < dW; x++) {
          dstBytes[dstRow + x] = srcBytes[srcRow + yXMap[x]];
        }
      }
    }

    // Interleaved UV plane (half height, full byte width = 2 * W/2)
    const dstChromaH = dH >> 1;
    const srcChromaH = sH >> 1;
    const dstPairs = dW >> 1;
    const srcPairs = sW >> 1;
    const uvXMap = sameSize || is2x ? null : new Uint32Array(dstPairs);
    if (uvXMap) {
      for (let x = 0; x < dstPairs; x++) {
        uvXMap[x] = Math.min(srcPairs - 1, Math.floor((x * srcPairs) / dstPairs)) << 1;
      }
    }
    for (let y = 0; y < dstChromaH; y++) {
      const sy = sameSize
        ? y
        : is2x
          ? y << 1
          : Math.min(srcChromaH - 1, Math.floor((y * srcChromaH) / dstChromaH));
      const srcRow = uvOff + sy * uvStride;
      const dstRow = dstUvOff + y * dW;
      if (sameSize) {
        dstBytes.set(srcBytes.subarray(srcRow, srcRow + dW), dstRow);
      } else if (is2x) {
        for (let x = 0; x < dstPairs; x++) {
          const si = srcRow + (x << 2);
          const di = dstRow + (x << 1);
          dstBytes[di] = srcBytes[si];
          dstBytes[di + 1] = srcBytes[si + 1];
        }
      } else {
        for (let x = 0; x < dstPairs; x++) {
          const si = srcRow + uvXMap[x];
          const di = dstRow + (x << 1);
          dstBytes[di] = srcBytes[si];
          dstBytes[di + 1] = srcBytes[si + 1];
        }
      }
    }
    return 'NV12';
  }

  if (format === 'P010') {
    // P010: 16-bit LE samples, MSB-aligned in bits 6..15 -> >> 8 yields 8-bit
    const yOff = layouts[0].offset;
    const yStride = layouts[0].stride;
    const uvOff = layouts[1].offset;
    const uvStride = layouts[1].stride;
    const dstUvOff = dW * dH;

    for (let y = 0; y < dH; y++) {
      const sy = sameSize ? y : Math.min(sH - 1, Math.floor((y * sH) / dH));
      const srcRow = yOff + sy * yStride;
      const dstRow = y * dW;
      for (let x = 0; x < dW; x++) {
        const sx = sameSize ? x : Math.min(sW - 1, Math.floor((x * sW) / dW));
        const bi = srcRow + (sx << 1);
        const val = srcBytes[bi] | (srcBytes[bi + 1] << 8);
        dstBytes[dstRow + x] = (val >>> 8) & 0xff;
      }
    }

    const dstChromaH = dH >> 1;
    const srcChromaH = sH >> 1;
    const dstPairs = dW >> 1;
    const srcPairs = sW >> 1;
    for (let y = 0; y < dstChromaH; y++) {
      const sy = sameSize ? y : Math.min(srcChromaH - 1, Math.floor((y * srcChromaH) / dstChromaH));
      const srcRow = uvOff + sy * uvStride;
      const dstRow = dstUvOff + y * dW;
      for (let x = 0; x < dstPairs; x++) {
        const sx = sameSize ? x : Math.min(srcPairs - 1, Math.floor((x * srcPairs) / dstPairs));
        const si = srcRow + (sx << 2); // 4 bytes per UV pair in P010
        const di = dstRow + (x << 1);
        const uVal = srcBytes[si] | (srcBytes[si + 1] << 8);
        const vVal = srcBytes[si + 2] | (srcBytes[si + 3] << 8);
        dstBytes[di] = (uVal >>> 8) & 0xff;
        dstBytes[di + 1] = (vVal >>> 8) & 0xff;
      }
    }
    return 'NV12';
  }

  // I420 or I420P10
  const is10Bit = format === 'I420P10'; // LSB-aligned 0..1023 -> >> 2 yields 8-bit
  const yOff = layouts[0].offset;
  const yStride = layouts[0].stride;
  const uOff = layouts[1].offset;
  const uStride = layouts[1].stride;
  const vOff = layouts[2].offset;
  const vStride = layouts[2].stride;

  const dstUOff = dW * dH;
  const dstChromaW = dW >> 1;
  const dstChromaH = dH >> 1;
  const srcChromaW = sW >> 1;
  const srcChromaH = sH >> 1;
  const dstVOff = dstUOff + dstChromaW * dstChromaH;

  const copyPlane = (srcOffset, srcStride, srcPW, srcPH, dstOffset, dstPW, dstPH) => {
    const is2x = srcPW === dstPW * 2 && srcPH === dstPH * 2;
    const is3x = srcPW === dstPW * 3 && srcPH === dstPH * 3;
    const xMap = !is2x && !is3x && srcPW !== dstPW ? new Uint32Array(dstPW) : null;
    if (xMap) {
      for (let x = 0; x < dstPW; x++) {
        xMap[x] = Math.min(srcPW - 1, Math.floor((x * srcPW) / dstPW));
      }
    }
    for (let y = 0; y < dstPH; y++) {
      const sy =
        srcPH === dstPH
          ? y
          : is2x
            ? y << 1
            : is3x
              ? y * 3
              : Math.min(srcPH - 1, Math.floor((y * srcPH) / dstPH));
      const sRow = srcOffset + sy * srcStride;
      const dRow = dstOffset + y * dstPW;
      if (!is10Bit && srcPW === dstPW) {
        dstBytes.set(srcBytes.subarray(sRow, sRow + dstPW), dRow);
      } else if (!is10Bit && is2x) {
        const canPack32 =
          (dstPW & 3) === 0 &&
          ((dstBytes.byteOffset + dRow) & 3) === 0 &&
          ((srcBytes.byteOffset + sRow) & 3) === 0 &&
          dRow >= 0 &&
          sRow >= 0;
        if (canPack32) {
          const dst32 = new Uint32Array(dstBytes.buffer, dstBytes.byteOffset + dRow, dstPW >> 2);
          const src32 = new Uint32Array(srcBytes.buffer, srcBytes.byteOffset + sRow, dstPW >> 1);
          for (let di = 0, si = 0; di < dst32.length; di++, si += 2) {
            const w0 = src32[si];
            const w1 = src32[si + 1];
            dst32[di] =
              (w0 & 0xff) |
              ((w0 >>> 8) & 0xff00) |
              ((w1 << 16) & 0xff0000) |
              ((w1 << 8) & 0xff000000);
          }
        } else {
          for (let x = 0; x < dstPW; x++) {
            dstBytes[dRow + x] = srcBytes[sRow + (x << 1)];
          }
        }
      } else if (!is10Bit && is3x) {
        const canPack32 =
          (dstPW & 3) === 0 && ((dstBytes.byteOffset + dRow) & 3) === 0 && dRow >= 0;
        if (canPack32) {
          const dst32 = new Uint32Array(dstBytes.buffer, dstBytes.byteOffset + dRow, dstPW >> 2);
          let si = sRow;
          for (let di = 0; di < dst32.length; di++, si += 12) {
            dst32[di] =
              srcBytes[si] |
              (srcBytes[si + 3] << 8) |
              (srcBytes[si + 6] << 16) |
              (srcBytes[si + 9] << 24);
          }
        } else {
          for (let x = 0; x < dstPW; x++) {
            dstBytes[dRow + x] = srcBytes[sRow + x * 3];
          }
        }
      } else {
        for (let x = 0; x < dstPW; x++) {
          const sx = srcPW === dstPW ? x : is2x ? x << 1 : is3x ? x * 3 : xMap[x];
          if (is10Bit) {
            const bi = sRow + (sx << 1);
            const val = srcBytes[bi] | (srcBytes[bi + 1] << 8);
            dstBytes[dRow + x] = Math.min(255, val >>> 2);
          } else {
            dstBytes[dRow + x] = srcBytes[sRow + sx];
          }
        }
      }
    }
  };

  copyPlane(yOff, yStride, sW, sH, 0, dW, dH);
  copyPlane(uOff, uStride, srcChromaW, srcChromaH, dstUOff, dstChromaW, dstChromaH);
  copyPlane(vOff, vStride, srcChromaW, srcChromaH, dstVOff, dstChromaW, dstChromaH);
  return 'I420';
}
