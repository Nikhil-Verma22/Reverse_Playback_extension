import { describe, it, expect } from 'vitest';
import {
  Nv12BufferPool,
  computeTargetDimensions,
  packFramePlanes,
} from '../../../src/reverse/nv12-pool.js';

const MiB = 1024 * 1024;

describe('Nv12BufferPool & computeTargetDimensions', () => {
  it('keeps 1080p30 and 1080p60 native under 512 MiB soft / 896 MiB hard caps', () => {
    const soft = 512 * MiB;
    const hard = Math.round(soft * 1.75);

    const p30 = computeTargetDimensions(1920, 1080, 60, 1920, 1080, 1, soft, hard);
    expect(p30.ok).toBe(true);
    expect(p30.width).toBe(1920);
    expect(p30.height).toBe(1080);
    expect(p30.scale).toBe(1);

    const p60 = computeTargetDimensions(1920, 1080, 120, 1920, 1080, 1, soft, hard);
    expect(p60.ok).toBe(true);
    expect(p60.width).toBe(1920);
    expect(p60.height).toBe(1080);
    expect(p60.scale).toBe(1);
  });

  it('auto-scales 4K30 cleanly under budget with even-aligned dimensions (never below 1080p in native mode)', () => {
    const soft = 512 * MiB;
    const hard = Math.round(soft * 1.75);

    const k4 = computeTargetDimensions(3840, 2160, 60, 854, 480, 1, soft, hard, 'native');
    expect(k4.ok).toBe(true);
    expect(k4.height).toBeGreaterThanOrEqual(1080);
    expect(k4.width % 2).toBe(0);
    expect(k4.height % 2).toBe(0);
    expect(2 * k4.gopBytes).toBeLessThanOrEqual(hard);
  });

  it('keeps 4K30 100% native under default 768 MiB soft / 1536 MiB hard caps', () => {
    const soft = 768 * MiB;
    const hard = 1536 * MiB;
    const k4 = computeTargetDimensions(3840, 2160, 60, 854, 480, 1, soft, hard, 'native');
    expect(k4.ok).toBe(true);
    expect(k4.width).toBe(3840);
    expect(k4.height).toBe(2160);
    expect(k4.scale).toBe(1);
  });

  it('keeps 1080p unconditionally native even inside a small 540px CSS player box', () => {
    const soft = 768 * MiB;
    const hard = 1536 * MiB;
    const p1080 = computeTargetDimensions(1920, 1080, 60, 960, 540, 1, soft, hard, 'native');
    expect(p1080.ok).toBe(true);
    expect(p1080.width).toBe(1920);
    expect(p1080.height).toBe(1080);
    expect(p1080.scale).toBe(1);
  });

  it('returns memory-budget-exceeded when even 480p violates hardCapBytes', () => {
    const res = computeTargetDimensions(1920, 1080, 600, 1280, 720, 1, 128 * MiB, 224 * MiB);
    expect(res).toEqual({ ok: false, reason: 'memory-budget-exceeded' });
  });

  it('reuses released buffers without increasing allocatedBytes', () => {
    const pool = new Nv12BufferPool();
    const b1 = pool.acquire(1024);
    expect(pool.getAllocatedBytes()).toBe(1024);
    pool.release(b1);
    const b2 = pool.acquire(1024);
    expect(b2).toBe(b1);
    expect(pool.getAllocatedBytes()).toBe(1024);
    pool.clear();
    expect(pool.getAllocatedBytes()).toBe(0);
  });

  it('packs padded-stride NV12 and downscales cleanly', () => {
    // 4x4 NV12 with stride 8
    const src = new Uint8Array(8 * 4 + 8 * 2);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        src[y * 8 + x] = 10 + y * 10 + x;
      }
    }
    for (let y = 0; y < 2; y++) {
      src[32 + y * 8 + 0] = 100;
      src[32 + y * 8 + 1] = 200;
      src[32 + y * 8 + 2] = 110;
      src[32 + y * 8 + 3] = 210;
    }

    const dst = new Uint8Array(Math.ceil(4 * 4 * 1.5));
    const fmt = packFramePlanes(
      src,
      'NV12',
      4,
      4,
      [
        { offset: 0, stride: 8 },
        { offset: 32, stride: 8 },
      ],
      dst,
      4,
      4
    );
    expect(fmt).toBe('NV12');
    expect(dst[0]).toBe(10);
    expect(dst[4]).toBe(20); // row 1 stripped padding
    expect(dst[16]).toBe(100);
    expect(dst[17]).toBe(200);
  });

  it('converts P010 (MSB >> 8) and I420P10 (LSB >> 2) with distinct shifts', () => {
    // P010: 2x2 sample value 0x8040 -> >> 8 === 0x80 (128)
    const p010 = new Uint8Array(2 * 2 * 2 + 4);
    for (let i = 0; i < 4; i++) {
      p010[i * 2] = 0x40;
      p010[i * 2 + 1] = 0x80;
    }
    p010[8] = 0x00;
    p010[9] = 0x40; // U -> 0x40
    p010[10] = 0x00;
    p010[11] = 0xc0; // V -> 0xc0
    const dstP010 = new Uint8Array(6);
    expect(
      packFramePlanes(
        p010,
        'P010',
        2,
        2,
        [
          { offset: 0, stride: 4 },
          { offset: 8, stride: 4 },
        ],
        dstP010,
        2,
        2
      )
    ).toBe('NV12');
    expect(dstP010[0]).toBe(0x80);
    expect(dstP010[4]).toBe(0x40);
    expect(dstP010[5]).toBe(0xc0);

    // I420P10: 2x2 sample value 512 (0x0200) -> >> 2 === 128
    const i420p10 = new Uint8Array(8 + 2 + 2);
    for (let i = 0; i < 4; i++) {
      i420p10[i * 2] = 0x00;
      i420p10[i * 2 + 1] = 0x02;
    }
    i420p10[8] = 0x00;
    i420p10[9] = 0x01; // U = 256 >> 2 = 64
    i420p10[10] = 0x00;
    i420p10[11] = 0x03; // V = 768 >> 2 = 192
    const dstI420 = new Uint8Array(6);
    expect(
      packFramePlanes(
        i420p10,
        'I420P10',
        2,
        2,
        [
          { offset: 0, stride: 4 },
          { offset: 8, stride: 2 },
          { offset: 10, stride: 2 },
        ],
        dstI420,
        2,
        2
      )
    ).toBe('I420');
    expect(dstI420[0]).toBe(128);
    expect(dstI420[4]).toBe(64);
    expect(dstI420[5]).toBe(192);
  });
});
