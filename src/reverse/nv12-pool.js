/**
 * Pooled NV12/I420 planar frame buffer manager & native-sharpness scaling math.
 *
 * Strictly stores 1.5 B/px planar YUV (never 4 B/px RGBA) to keep double-
 * buffered 2s GOPs crisp within budget:
 *   - <=1080p: ALWAYS scale = 1.0 (never crushed down to non-fullscreen CSS box!)
 *   - 1440p (2K): native 1.0x under default 768 MiB soft / 1536 MiB hard caps
 *   - 4K30 (60 frames): native 1.0x when budget permits; never drops to 720p
 *     in 'native' quality mode unless even 1080p violates the hard cap.
 *
 * Downscaling strictly uses area/box-filter averaging (never point-sampling)
 * to preserve razor-sharp edges without aliasing.
 *
 * Distinct 10-bit shifts:
 *   - I420P10 (LSB-aligned 0..1023) -> >> 2
 *   - P010 (MSB-aligned bits 6..15) -> >> 8
 */

const evenDown = (n) => Math.max(2, Math.floor(n / 2) * 2);

/**
 * Compute target even-aligned render dimensions honoring native sharpness & MiB caps.
 *
 * @param {number} codedW
 * @param {number} codedH
 * @param {number} gopFrames
 * @param {number} viewportW
 * @param {number} viewportH
 * @param {number} dpr
 * @param {number} softCapBytes
 * @param {number} hardCapBytes
 * @param {'native'|'saver'} [qualityMode='native']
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
  hardCapBytes,
  qualityMode = 'native'
) {
  const srcW = evenDown(codedW);
  const srcH = evenDown(codedH);
  const frames = Math.max(1, Math.round(gopFrames));
  const twoGopBytes = (w, h) => 2 * frames * Math.ceil(w * h * 1.5);
  const rawTwoGop = twoGopBytes(srcW, srcH);

  // Rule 1: Unconditional 100% native resolution for all streams <= 1080p
  // (never cap to a non-fullscreen CSS box height like 540px!)
  if (srcH <= 1080 && rawTwoGop <= hardCapBytes) {
    return {
      ok: true,
      width: srcW,
      height: srcH,
      scale: 1,
      gopBytes: Math.ceil(rawTwoGop / 2),
    };
  }

  // Rule 2: Preserve native 1440p (2K) and 4K whenever within hard cap in native mode.
  if (qualityMode !== 'saver' && rawTwoGop <= hardCapBytes) {
    return {
      ok: true,
      width: srcW,
      height: srcH,
      scale: 1,
      gopBytes: Math.ceil(rawTwoGop / 2),
    };
  }

  const aspect = srcW / srcH;

  // In 'native' mode, never cap by non-fullscreen CSS player height and never
  // drop 2K/4K below 1080p unless even 1080p violates the hard memory cap.
  let candidates;
  if (qualityMode === 'saver') {
    const saverMaxH =
      viewportH > 0 && dpr > 0 ? Math.min(srcH, Math.max(480, evenDown(viewportH * dpr))) : srcH;
    candidates = [
      ...new Set(
        [saverMaxH, 1080, 720, 480].filter((h) => h <= saverMaxH && h <= srcH).map(evenDown)
      ),
    ].sort((a, b) => b - a);
  } else {
    candidates = [...new Set([srcH, 1440, 1080].filter((h) => h <= srcH).map(evenDown))].sort(
      (a, b) => b - a
    );
  }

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

  // Next retry against hardCapBytes while keeping the sharpest floor (>=1080p in native mode)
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

  // Emergency low-cap fallback below 1080p (only when user sets very tight budget like 128 MiB)
  const emergency = [720, 480].filter((h) => h < srcH).map(evenDown);
  for (const h of emergency) {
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

/**
 * Normalize WebCodecs VideoColorSpace matrix to shader key.
 * When matrix is omitted, defaults to BT.709 for HD/2K/4K (>=720p) and BT.601 for SD.
 * @param {string|null|undefined} matrix
 * @param {number} [height=1080]
 * @returns {'bt709'|'bt601'|'bt2020'}
 */
export function normalizeColorMatrix(matrix, height = 1080) {
  if (!matrix) {
    return Number.isFinite(height) && height < 720 ? 'bt601' : 'bt709';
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
 * Downscale a single 8-bit plane using area/box-filter averaging (never point-sampling).
 */
function boxDownscalePlane8(
  srcBytes,
  srcOffset,
  srcStride,
  srcPW,
  srcPH,
  dstBytes,
  dstOffset,
  dstPW,
  dstPH
) {
  const is2x = srcPW === dstPW * 2 && srcPH === dstPH * 2;
  const is3x = srcPW === dstPW * 3 && srcPH === dstPH * 3;

  if (is2x) {
    for (let y = 0; y < dstPH; y++) {
      const r0 = srcOffset + (y << 1) * srcStride;
      const r1 = r0 + srcStride;
      const dRow = dstOffset + y * dstPW;
      for (let x = 0; x < dstPW; x++) {
        const sx = x << 1;
        dstBytes[dRow + x] =
          (srcBytes[r0 + sx] +
            srcBytes[r0 + sx + 1] +
            srcBytes[r1 + sx] +
            srcBytes[r1 + sx + 1] +
            2) >>
          2;
      }
    }
    return;
  }

  if (is3x) {
    for (let y = 0; y < dstPH; y++) {
      const r0 = srcOffset + y * 3 * srcStride;
      const r1 = r0 + srcStride;
      const r2 = r1 + srcStride;
      const dRow = dstOffset + y * dstPW;
      for (let x = 0; x < dstPW; x++) {
        const sx = x * 3;
        const sum =
          srcBytes[r0 + sx] +
          srcBytes[r0 + sx + 1] +
          srcBytes[r0 + sx + 2] +
          srcBytes[r1 + sx] +
          srcBytes[r1 + sx + 1] +
          srcBytes[r1 + sx + 2] +
          srcBytes[r2 + sx] +
          srcBytes[r2 + sx + 1] +
          srcBytes[r2 + sx + 2];
        dstBytes[dRow + x] = Math.round(sum / 9);
      }
    }
    return;
  }

  // General integer box average [sy0..sy1) x [sx0..sx1)
  const xStarts = new Uint32Array(dstPW);
  const xEnds = new Uint32Array(dstPW);
  for (let x = 0; x < dstPW; x++) {
    xStarts[x] = Math.floor((x * srcPW) / dstPW);
    xEnds[x] = Math.max(xStarts[x] + 1, Math.min(srcPW, Math.floor(((x + 1) * srcPW) / dstPW)));
  }

  for (let y = 0; y < dstPH; y++) {
    const sy0 = Math.floor((y * srcPH) / dstPH);
    const sy1 = Math.max(sy0 + 1, Math.min(srcPH, Math.floor(((y + 1) * srcPH) / dstPH)));
    const yCount = sy1 - sy0;
    const dRow = dstOffset + y * dstPW;
    for (let x = 0; x < dstPW; x++) {
      const sx0 = xStarts[x];
      const sx1 = xEnds[x];
      const count = yCount * (sx1 - sx0);
      let sum = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const sRow = srcOffset + sy * srcStride;
        for (let sx = sx0; sx < sx1; sx++) {
          sum += srcBytes[sRow + sx];
        }
      }
      dstBytes[dRow + x] = ((sum + (count >> 1)) / count) | 0;
    }
  }
}

/**
 * Downscale an interleaved 8-bit UV plane using area/box-filter averaging.
 */
function boxDownscaleUvInterleaved8(
  srcBytes,
  uvOff,
  uvStride,
  srcPairs,
  srcChromaH,
  dstBytes,
  dstUvOff,
  dstPairs,
  dstChromaH
) {
  const is2x = srcPairs === dstPairs * 2 && srcChromaH === dstChromaH * 2;
  if (is2x) {
    for (let y = 0; y < dstChromaH; y++) {
      const r0 = uvOff + (y << 1) * uvStride;
      const r1 = r0 + uvStride;
      const dRow = dstUvOff + y * (dstPairs << 1);
      for (let x = 0; x < dstPairs; x++) {
        const si = x << 2;
        const di = dRow + (x << 1);
        dstBytes[di] =
          (srcBytes[r0 + si] +
            srcBytes[r0 + si + 2] +
            srcBytes[r1 + si] +
            srcBytes[r1 + si + 2] +
            2) >>
          2;
        dstBytes[di + 1] =
          (srcBytes[r0 + si + 1] +
            srcBytes[r0 + si + 3] +
            srcBytes[r1 + si + 1] +
            srcBytes[r1 + si + 3] +
            2) >>
          2;
      }
    }
    return;
  }

  for (let y = 0; y < dstChromaH; y++) {
    const sy0 = Math.floor((y * srcChromaH) / dstChromaH);
    const sy1 = Math.max(
      sy0 + 1,
      Math.min(srcChromaH, Math.floor(((y + 1) * srcChromaH) / dstChromaH))
    );
    const dRow = dstUvOff + y * (dstPairs << 1);
    for (let x = 0; x < dstPairs; x++) {
      const sx0 = Math.floor((x * srcPairs) / dstPairs);
      const sx1 = Math.max(
        sx0 + 1,
        Math.min(srcPairs, Math.floor(((x + 1) * srcPairs) / dstPairs))
      );
      let sumU = 0;
      let sumV = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const sRow = uvOff + sy * uvStride;
        for (let sx = sx0; sx < sx1; sx++) {
          const si = sRow + (sx << 1);
          sumU += srcBytes[si];
          sumV += srcBytes[si + 1];
          count += 1;
        }
      }
      const di = dRow + (x << 1);
      dstBytes[di] = ((sumU + (count >> 1)) / count) | 0;
      dstBytes[di + 1] = ((sumV + (count >> 1)) / count) | 0;
    }
  }
}

/**
 * Pack + optionally box-downsample a copied VideoFrame plane buffer (respecting
 * PlaneLayout offset & stride and converting 10-bit formats cleanly) into a
 * tightly packed 8-bit NV12 or I420 destination Uint8Array.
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

    if (sameSize) {
      for (let y = 0; y < dH; y++) {
        dstBytes.set(srcBytes.subarray(yOff + y * yStride, yOff + y * yStride + dW), y * dW);
      }
      const ch = dH >> 1;
      for (let y = 0; y < ch; y++) {
        dstBytes.set(
          srcBytes.subarray(uvOff + y * uvStride, uvOff + y * uvStride + dW),
          dstUvOff + y * dW
        );
      }
      return 'NV12';
    }

    boxDownscalePlane8(srcBytes, yOff, yStride, sW, sH, dstBytes, 0, dW, dH);
    boxDownscaleUvInterleaved8(
      srcBytes,
      uvOff,
      uvStride,
      sW >> 1,
      sH >> 1,
      dstBytes,
      dstUvOff,
      dW >> 1,
      dH >> 1
    );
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
      const sy0 = sameSize ? y : Math.floor((y * sH) / dH);
      const sy1 = sameSize
        ? y + 1
        : Math.max(sy0 + 1, Math.min(sH, Math.floor(((y + 1) * sH) / dH)));
      const dstRow = y * dW;
      for (let x = 0; x < dW; x++) {
        const sx0 = sameSize ? x : Math.floor((x * sW) / dW);
        const sx1 = sameSize
          ? x + 1
          : Math.max(sx0 + 1, Math.min(sW, Math.floor(((x + 1) * sW) / dW)));
        let sum = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const srcRow = yOff + sy * yStride;
          for (let sx = sx0; sx < sx1; sx++) {
            const bi = srcRow + (sx << 1);
            const val = srcBytes[bi] | (srcBytes[bi + 1] << 8);
            sum += (val >>> 8) & 0xff;
            count += 1;
          }
        }
        dstBytes[dstRow + x] = ((sum + (count >> 1)) / count) | 0;
      }
    }

    const dstChromaH = dH >> 1;
    const srcChromaH = sH >> 1;
    const dstPairs = dW >> 1;
    const srcPairs = sW >> 1;
    for (let y = 0; y < dstChromaH; y++) {
      const sy0 = sameSize ? y : Math.floor((y * srcChromaH) / dstChromaH);
      const sy1 = sameSize
        ? y + 1
        : Math.max(sy0 + 1, Math.min(srcChromaH, Math.floor(((y + 1) * srcChromaH) / dstChromaH)));
      const dstRow = dstUvOff + y * dW;
      for (let x = 0; x < dstPairs; x++) {
        const sx0 = sameSize ? x : Math.floor((x * srcPairs) / dstPairs);
        const sx1 = sameSize
          ? x + 1
          : Math.max(sx0 + 1, Math.min(srcPairs, Math.floor(((x + 1) * srcPairs) / dstPairs)));
        let sumU = 0;
        let sumV = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const srcRow = uvOff + sy * uvStride;
          for (let sx = sx0; sx < sx1; sx++) {
            const si = srcRow + (sx << 2);
            sumU += ((srcBytes[si] | (srcBytes[si + 1] << 8)) >>> 8) & 0xff;
            sumV += ((srcBytes[si + 2] | (srcBytes[si + 3] << 8)) >>> 8) & 0xff;
            count += 1;
          }
        }
        const di = dstRow + (x << 1);
        dstBytes[di] = ((sumU + (count >> 1)) / count) | 0;
        dstBytes[di + 1] = ((sumV + (count >> 1)) / count) | 0;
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
    if (!is10Bit && srcPW === dstPW && srcPH === dstPH) {
      if (srcStride === dstPW) {
        dstBytes.set(srcBytes.subarray(srcOffset, srcOffset + dstPW * dstPH), dstOffset);
      } else {
        for (let y = 0; y < dstPH; y++) {
          const sRow = srcOffset + y * srcStride;
          dstBytes.set(srcBytes.subarray(sRow, sRow + dstPW), dstOffset + y * dstPW);
        }
      }
      return;
    }

    if (!is10Bit) {
      boxDownscalePlane8(
        srcBytes,
        srcOffset,
        srcStride,
        srcPW,
        srcPH,
        dstBytes,
        dstOffset,
        dstPW,
        dstPH
      );
      return;
    }

    // I420P10 with box-filter averaging when downscaling
    for (let y = 0; y < dstPH; y++) {
      const sy0 = srcPH === dstPH ? y : Math.floor((y * srcPH) / dstPH);
      const sy1 =
        srcPH === dstPH
          ? y + 1
          : Math.max(sy0 + 1, Math.min(srcPH, Math.floor(((y + 1) * srcPH) / dstPH)));
      const dRow = dstOffset + y * dstPW;
      for (let x = 0; x < dstPW; x++) {
        const sx0 = srcPW === dstPW ? x : Math.floor((x * srcPW) / dstPW);
        const sx1 =
          srcPW === dstPW
            ? x + 1
            : Math.max(sx0 + 1, Math.min(srcPW, Math.floor(((x + 1) * srcPW) / dstPW)));
        let sum = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const sRow = srcOffset + sy * srcStride;
          for (let sx = sx0; sx < sx1; sx++) {
            const bi = sRow + (sx << 1);
            const val = srcBytes[bi] | (srcBytes[bi + 1] << 8);
            sum += Math.min(255, val >>> 2);
            count += 1;
          }
        }
        dstBytes[dRow + x] = ((sum + (count >> 1)) / count) | 0;
      }
    }
  };

  copyPlane(yOff, yStride, sW, sH, 0, dW, dH);
  copyPlane(uOff, uStride, srcChromaW, srcChromaH, dstUOff, dstChromaW, dstChromaH);
  copyPlane(vOff, vStride, srcChromaW, srcChromaH, dstVOff, dstChromaW, dstChromaH);
  return 'I420';
}
