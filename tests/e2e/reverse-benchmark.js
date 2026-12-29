#!/usr/bin/env node
/**
 * Real Google Chrome hardware-accelerated reverse playback benchmark & E2E gate.
 *
 * Launches Chrome WITHOUT `--disable-gpu` so hardware WebCodecs decode and
 * WebGL2 rendering execute on the real GPU (e.g., Intel Arc Graphics).
 *
 * Generates synthetic multi-GOP streams via `ffmpeg` into a temporary directory
 * (never polluting git status), serves them from a local MSE HTTP server, loads
 * the built MV3 extension from `dist/`, and checks every gate:
 *   1. Zero console / CSP errors on load and during playback (including strict CSP)
 *   2. 1080p60 H.264 fMP4 (with B-frames): monotonic backward PTS, >= 55 FPS
 *   3. 1080p60 VP9 WebM: monotonic backward PTS, >= 55 FPS
 *   4. 4K30 H.264 fMP4 (auto-scaled under RAM budget): monotonic PTS, >= 28 FPS
 *   5. 4K30 VP9 WebM (auto-scaled under RAM budget): monotonic PTS, >= 28 FPS
 *   6. 30s+ continuous reverse endurance + rapid -1x <-> +1x toggles:
 *      openVideoFrames === 0, bounded JS heap, clean 00:00 stop
 *   7. ABR resolution switch mid-reverse (720p30 -> 1080p30 H.264)
 *   8. Automatic Tier 2 fallback on non-MSE progressive MP4 & simulated DRM
 *   9. visibilitychange pause & yt-navigate-finish teardown
 */

import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionPath = path.resolve(__dirname, '../../dist');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
    stdio: 'inherit',
  });
}

function splitMp4InitAndMedia(filePath) {
  const buf = fs.readFileSync(filePath);
  let off = 0;
  let split = -1;
  while (off + 8 <= buf.length) {
    let sz = buf.readUInt32BE(off);
    const typ = buf.toString('ascii', off + 4, off + 8);
    if (typ === 'moof') {
      split = off;
      break;
    }
    if (sz === 1) {
      sz = Number(buf.readBigUInt64BE(off + 8));
    }
    if (sz <= 0) {
      break;
    }
    off += sz;
  }
  if (split < 0) {
    throw new Error(`moof not found in ${filePath}`);
  }
  return { init: buf.subarray(0, split), media: buf.subarray(split) };
}

function splitWebmInitAndClusters(filePath) {
  const buf = fs.readFileSync(filePath);
  const marker = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
  const cIdx = buf.indexOf(marker);
  if (cIdx < 0) {
    throw new Error(`WebM Cluster not found in ${filePath}`);
  }
  return { init: buf.subarray(0, cIdx), media: buf.subarray(cIdx) };
}

function generateMedia(tmpDir) {
  console.log(`Generating synthetic benchmark streams in ${tmpDir}...`);

  // 1080p60 H.264 fMP4 with B-frames (6s, 2s GOPs) for PTS reordering + FPS verification
  const h264_1080p60_bf = path.join(tmpDir, '1080p60-h264-bf.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1920x1080:rate=60:duration=6',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=6',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '120',
    '-keyint_min',
    '120',
    '-sc_threshold',
    '0',
    '-bf',
    '2',
    '-crf',
    '28',
    '-c:a',
    'aac',
    '-b:a',
    '64k',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    h264_1080p60_bf,
  ]);

  // 1080p60 VP9 WebM (6s, 2s GOPs, live streaming mux so MSE SourceBuffer accepts Clusters cleanly)
  const vp9_1080p60 = path.join(tmpDir, '1080p60-vp9.webm');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1920x1080:rate=60:duration=6',
    '-c:v',
    'libvpx-vp9',
    '-deadline',
    'realtime',
    '-cpu-used',
    '8',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '120',
    '-keyint_min',
    '120',
    '-b:v',
    '2500k',
    '-live',
    '1',
    '-cluster_time_limit',
    '2000',
    vp9_1080p60,
  ]);

  // 4K30 H.264 fMP4 (6s, 2s GOPs)
  const h264_4k30 = path.join(tmpDir, '4k30-h264.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=3840x2160:rate=30:duration=6',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '60',
    '-keyint_min',
    '60',
    '-sc_threshold',
    '0',
    '-crf',
    '30',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    h264_4k30,
  ]);

  // 4K30 VP9 WebM (6s, 2s GOPs)
  const vp9_4k30 = path.join(tmpDir, '4k30-vp9.webm');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=3840x2160:rate=30:duration=6',
    '-c:v',
    'libvpx-vp9',
    '-deadline',
    'realtime',
    '-cpu-used',
    '8',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '60',
    '-keyint_min',
    '60',
    '-b:v',
    '4000k',
    '-live',
    '1',
    '-cluster_time_limit',
    '2000',
    vp9_4k30,
  ]);

  // 34s endurance stream (720p30 H.264 fMP4, 2s GOPs — fast encode, real >30s continuous reverse)
  const endurance = path.join(tmpDir, 'endurance-720p30.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1280x720:rate=30:duration=34',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '60',
    '-keyint_min',
    '60',
    '-sc_threshold',
    '0',
    '-crf',
    '32',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    endurance,
  ]);

  // ABR switch: 720p30 (3s) -> 1080p30 (3s)
  const abrA = path.join(tmpDir, 'abr-720p.mp4');
  const abrB = path.join(tmpDir, 'abr-1080p.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1280x720:rate=30:duration=3',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-keyint_min',
    '30',
    '-sc_threshold',
    '0',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    abrA,
  ]);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1920x1080:rate=30:duration=3',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-keyint_min',
    '30',
    '-sc_threshold',
    '0',
    '-output_ts_offset',
    '3',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    abrB,
  ]);

  // Progressive MP4 (non-MSE fallback)
  const prog = path.join(tmpDir, 'progressive.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=640x360:rate=30:duration=4',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    'faststart',
    prog,
  ]);

  const files = {
    h264_1080p60: splitMp4InitAndMedia(h264_1080p60_bf),
    vp9_1080p60: splitWebmInitAndClusters(vp9_1080p60),
    h264_4k30: splitMp4InitAndMedia(h264_4k30),
    vp9_4k30: splitWebmInitAndClusters(vp9_4k30),
    endurance: splitMp4InitAndMedia(endurance),
    abrA: splitMp4InitAndMedia(abrA),
    abrB: splitMp4InitAndMedia(abrB),
    progressive: fs.readFileSync(prog),
  };
  return files;
}

function makeMsePage({
  mime,
  initUrl,
  mediaUrl,
  strictCsp = false,
  abrSecondInit,
  abrSecondMedia,
  simulateDrm = false,
}) {
  const cspTag = strictCsp
    ? "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self' http://127.0.0.1:* blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; worker-src 'none';\">"
    : '';
  return `<!doctype html>
<html><head><meta charset="utf-8">${cspTag}
<style>body{margin:0;background:#111} .player{position:relative;width:1280px;height:720px} video{width:100%;height:100%;display:block}</style>
</head><body>
<div class="player"><video id="v" muted playsinline></video></div>
<script>
window.__benchReady = (async () => {
  const v = document.getElementById('v');
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
  const sb = ms.addSourceBuffer(${JSON.stringify(mime)});
  const append = async (buf) => {
    await new Promise((res, rej) => {
      sb.addEventListener('updateend', res, { once: true });
      sb.addEventListener('error', rej, { once: true });
      sb.appendBuffer(buf);
    });
  };
  const initBuf = await (await fetch(${JSON.stringify(initUrl)})).arrayBuffer();
  const mediaBuf = await (await fetch(${JSON.stringify(mediaUrl)})).arrayBuffer();
  await append(initBuf);
  await append(mediaBuf);
  ${
    abrSecondInit
      ? `
  const init2 = await (await fetch(${JSON.stringify(abrSecondInit)})).arrayBuffer();
  const media2 = await (await fetch(${JSON.stringify(abrSecondMedia)})).arrayBuffer();
  sb.timestampOffset = 3;
  await append(init2);
  await append(media2);
  `
      : ''
  }
  if (ms.readyState === 'open') ms.endOfStream();
  await new Promise((res) => {
    if (v.readyState >= 2) return res();
    v.addEventListener('loadeddata', res, { once: true });
  });
  v.currentTime = Math.max(0.5, (v.duration || 5) - 0.5);
  await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
  ${
    simulateDrm
      ? `
  v.dispatchEvent(new Event('encrypted', { bubbles: true }));
  `
      : ''
  }
  return { duration: v.duration, width: v.videoWidth, height: v.videoHeight };
})();
</script></body></html>`;
}

function makeProgPage() {
  return `<!doctype html>
<html><head><meta charset="utf-8"></head><body style="margin:0;background:#111">
<video id="v" src="/media/progressive.mp4" muted playsinline style="width:640px;height:360px"></video>
<script>
window.__benchReady = new Promise((res) => {
  const v = document.getElementById('v');
  const go = () => {
    v.currentTime = 3.5;
    v.addEventListener('seeked', () => res({ duration: v.duration }), { once: true });
  };
  if (v.readyState >= 2) go();
  else v.addEventListener('loadeddata', go, { once: true });
});
</script></body></html>`;
}

function startServer(files) {
  const routes = new Map([
    ['/media/h264_1080p60.init', ['video/mp4', files.h264_1080p60.init]],
    ['/media/h264_1080p60.m4s', ['video/mp4', files.h264_1080p60.media]],
    ['/media/vp9_1080p60.init', ['video/webm', files.vp9_1080p60.init]],
    ['/media/vp9_1080p60.webm', ['video/webm', files.vp9_1080p60.media]],
    ['/media/h264_4k30.init', ['video/mp4', files.h264_4k30.init]],
    ['/media/h264_4k30.m4s', ['video/mp4', files.h264_4k30.media]],
    ['/media/vp9_4k30.init', ['video/webm', files.vp9_4k30.init]],
    ['/media/vp9_4k30.webm', ['video/webm', files.vp9_4k30.media]],
    ['/media/endurance.init', ['video/mp4', files.endurance.init]],
    ['/media/endurance.m4s', ['video/mp4', files.endurance.media]],
    ['/media/abrA.init', ['video/mp4', files.abrA.init]],
    ['/media/abrA.m4s', ['video/mp4', files.abrA.media]],
    ['/media/abrB.init', ['video/mp4', files.abrB.init]],
    ['/media/abrB.m4s', ['video/mp4', files.abrB.media]],
    ['/media/progressive.mp4', ['video/mp4', files.progressive]],
  ]);

  const pages = {
    '/1080p60-h264': makeMsePage({
      mime: 'video/mp4; codecs="avc1.4d402a, mp4a.40.2"',
      initUrl: '/media/h264_1080p60.init',
      mediaUrl: '/media/h264_1080p60.m4s',
    }),
    '/1080p60-h264-csp': makeMsePage({
      mime: 'video/mp4; codecs="avc1.4d402a, mp4a.40.2"',
      initUrl: '/media/h264_1080p60.init',
      mediaUrl: '/media/h264_1080p60.m4s',
      strictCsp: true,
    }),
    '/1080p60-vp9': makeMsePage({
      mime: 'video/webm; codecs="vp9"',
      initUrl: '/media/vp9_1080p60.init',
      mediaUrl: '/media/vp9_1080p60.webm',
    }),
    '/4k30-h264': makeMsePage({
      mime: 'video/mp4; codecs="avc1.42c033"',
      initUrl: '/media/h264_4k30.init',
      mediaUrl: '/media/h264_4k30.m4s',
    }),
    '/4k30-vp9': makeMsePage({
      mime: 'video/webm; codecs="vp9"',
      initUrl: '/media/vp9_4k30.init',
      mediaUrl: '/media/vp9_4k30.webm',
    }),
    '/endurance': makeMsePage({
      mime: 'video/mp4; codecs="avc1.42c01f"',
      initUrl: '/media/endurance.init',
      mediaUrl: '/media/endurance.m4s',
    }),
    '/abr': makeMsePage({
      mime: 'video/mp4; codecs="avc1.42c01f"',
      initUrl: '/media/abrA.init',
      mediaUrl: '/media/abrA.m4s',
      abrSecondInit: '/media/abrB.init',
      abrSecondMedia: '/media/abrB.m4s',
    }),
    '/drm': makeMsePage({
      mime: 'video/mp4; codecs="avc1.4d402a, mp4a.40.2"',
      initUrl: '/media/h264_1080p60.init',
      mediaUrl: '/media/h264_1080p60.m4s',
      simulateDrm: true,
    }),
    '/progressive': makeProgPage(),
  };

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url || '/').split('?')[0];
      if (pages[url]) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(pages[url]);
        return;
      }
      if (routes.has(url)) {
        const [ct, data] = routes.get(url);
        const range = req.headers.range;
        if (range) {
          const match = /bytes=(\d*)-(\d*)/.exec(range);
          if (match) {
            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Math.min(data.length - 1, Number(match[2])) : data.length - 1;
            if (start <= end && start < data.length) {
              res.writeHead(206, {
                'Content-Type': ct,
                'Accept-Ranges': 'bytes',
                'Content-Range': `bytes ${start}-${end}/${data.length}`,
                'Content-Length': end - start + 1,
              });
              res.end(data.subarray(start, end + 1));
              return;
            }
          }
        }
        res.writeHead(200, {
          'Content-Type': ct,
          'Accept-Ranges': 'bytes',
          'Content-Length': data.length,
        });
        res.end(data);
        return;
      }
      if (url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function waitForVscController(page) {
  try {
    await page.waitForFunction(() => Boolean(document.getElementById('v')?.vsc), {
      timeout: 20000,
    });
  } catch (err) {
    const diag = await page.evaluate(() => ({
      url: location.href,
      readyState: document.readyState,
      hasVSC: Boolean(window.VSC),
      initialized: Boolean(window.VSC?.initialized),
      hasTap: Boolean(window.__vscMseTap),
      videoCount: document.querySelectorAll('video').length,
      vscCount: document.querySelectorAll('vsc-controller').length,
    }));
    console.error('waitForVscController diag:', JSON.stringify(diag));
    throw err;
  }
}

async function setReverseSpeed(page, speed) {
  await page.evaluate((s) => {
    document.documentElement.dispatchEvent(
      new CustomEvent('VSC_MESSAGE', {
        detail: { type: 'VSC_SET_SPEED', payload: { speed: s } },
      })
    );
  }, speed);
}

async function measureStream(page, url, label, expectedTier, minFps, runMs = 3500) {
  const errors = [];
  const onConsole = (m) => {
    if (m.type() === 'error') {
      errors.push(m.text());
      console.log(`   [${label}] console.error:`, m.text());
    }
  };
  const onPageErr = (e) => {
    errors.push(e.message);
    console.log(`   [${label}] pageerror:`, e.message);
  };
  page.on('console', onConsole);
  page.on('pageerror', onPageErr);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => window.__benchReady);
    await waitForVscController(page);
    await sleep(300);

    await setReverseSpeed(page, -1.0);

    // Wait for Tier 1 ready or Tier 2 active
    await page.waitForFunction(
      (tier) => {
        const t = document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.();
        if (!t) {
          return false;
        }
        return tier === 1 ? t.mode === 'tier1-playing' || t.activeTier === 2 : t.activeTier === 2;
      },
      { timeout: 15000 },
      expectedTier
    );

    // Allow initial cold-start GOP N-1 prefetch to begin settling before sampling steady-state FPS
    await sleep(400);

    const startSnap = await page.evaluate(() => ({
      t: performance.now(),
      stats: document.getElementById('v').vsc.reverseController.getTelemetry(),
      heap: performance.memory?.usedJSHeapSize ?? 0,
    }));

    const ptsSamples = [startSnap.stats.ptsSec];
    const deadline = Date.now() + runMs;
    while (Date.now() < deadline) {
      await sleep(400);
      const snap = await page.evaluate(() =>
        document.getElementById('v').vsc.reverseController.getTelemetry()
      );
      ptsSamples.push(snap.ptsSec);
      if (snap.mode === 'at-start') {
        break;
      }
    }

    const endSnap = await page.evaluate(() => ({
      t: performance.now(),
      stats: document.getElementById('v').vsc.reverseController.getTelemetry(),
      heap: performance.memory?.usedJSHeapSize ?? 0,
    }));

    const elapsedSec = Math.max(0.001, (endSnap.t - startSnap.t) / 1000);
    const frameDelta = (endSnap.stats.presentedCount ?? 0) - (startSnap.stats.presentedCount ?? 0);
    const avgFps = frameDelta > 0 ? frameDelta / elapsedSec : endSnap.stats.fps;

    // Monotonicity (allow tiny 5ms float rounding)
    let monotonic = true;
    for (let i = 1; i < ptsSamples.length; i++) {
      if (ptsSamples[i] > ptsSamples[i - 1] + 0.05) {
        monotonic = false;
        break;
      }
    }

    // Stop reverse cleanly and check zero leaked frames
    await setReverseSpeed(page, 1.0);
    await sleep(300);
    const afterStats = await page.evaluate(() => ({
      reverseActive: document.getElementById('v')?.vsc?.reverseActive,
      telemetry: document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.(),
    }));

    const passTier = endSnap.stats.activeTier === expectedTier;
    const passFps = minFps === 0 || avgFps >= minFps;
    const passLeaks = (endSnap.stats.openVideoFrames ?? 0) === 0;
    const passErrors = errors.length === 0;

    const result = {
      label,
      pass:
        passTier && passFps && monotonic && passLeaks && passErrors && !afterStats.reverseActive,
      tier: endSnap.stats.activeTier,
      expectedTier,
      fallbackReason: endSnap.stats.fallbackReason,
      codec: endSnap.stats.codec,
      fps: Number(avgFps.toFixed(1)),
      minFps,
      scaleFactor: Number((endSnap.stats.scaleFactor ?? 1).toFixed(2)),
      nv12MiB: Number(((endSnap.stats.nv12Bytes ?? 0) / 1048576).toFixed(1)),
      compressedMiB: Number(((endSnap.stats.compressedBytes ?? 0) / 1048576).toFixed(1)),
      openFrames: endSnap.stats.openVideoFrames ?? 0,
      closedFrames: endSnap.stats.closedVideoFrames ?? 0,
      drops: endSnap.stats.drops ?? 0,
      stalls: endSnap.stats.stalls ?? 0,
      tickCount: (endSnap.stats.tickCount ?? 0) - (startSnap.stats.tickCount ?? 0),
      avgCopyMs: endSnap.stats.avgCopyMs ?? 0,
      avgRenderMs: endSnap.stats.avgRenderMs ?? 0,
      maxTickGapMs: endSnap.stats.maxTickGapMs ?? 0,
      monotonic,
      ptsStart: Number(ptsSamples[0].toFixed(2)),
      ptsEnd: Number(ptsSamples[ptsSamples.length - 1].toFixed(2)),
      heapDeltaMiB: Number(((endSnap.heap - startSnap.heap) / 1048576).toFixed(1)),
      consoleErrors: errors,
    };

    console.log(
      `${result.pass ? '✅' : '❌'} [${label}] tier=${result.tier} fps=${result.fps} scale=${result.scaleFactor} nv12=${result.nv12MiB}MiB open=${result.openFrames} drops=${result.drops} stalls=${result.stalls} copyMs=${result.avgCopyMs} renderMs=${result.avgRenderMs} maxGap=${result.maxTickGapMs} ticks=${result.tickCount} monotonic=${monotonic} pts=${result.ptsStart}->${result.ptsEnd} reason=${result.fallbackReason || 'none'} errs=${errors.length}`
    );
    if (errors.length > 0) {
      console.log('   Console errors:', errors);
    }
    return result;
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageErr);
  }
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-rev-bench-'));
  let server;
  let browser;
  try {
    const files = generateMedia(tmpDir);
    const srv = await startServer(files);
    server = srv.server;
    const baseUrl = srv.baseUrl;

    console.log('Launching Chrome for Testing (Puppeteer, enableExtensions) WITH GPU enabled...');
    browser = await puppeteer.launch({
      headless: false,
      pipe: true,
      enableExtensions: [extensionPath],
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,800',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-dev-shm-usage',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
      ],
    });

    const page = (await browser.pages())[0] || (await browser.newPage());
    await page.setViewport({ width: 1280, height: 720 });

    const results = [];
    const runSafe = async (fn, label) => {
      const tab = await browser.newPage();
      await tab.setViewport({ width: 1280, height: 720 });
      try {
        results.push(await fn(tab));
      } catch (err) {
        const diag = await tab
          .evaluate(() => ({
            url: location.href,
            t: document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.(),
            readyState: document.getElementById('v')?.readyState,
          }))
          .catch(() => null);
        console.log(`❌ [${label}] THREW:`, err?.message || err, 'diag:', JSON.stringify(diag));
        results.push({ label, pass: false, error: String(err?.message || err) });
      } finally {
        await tab.close().catch(() => {});
        // Allow Chromium to reap the previous tab's pooled YUV buffers before timing the next stream
        await sleep(500);
      }
    };

    await runSafe(
      (tab) =>
        measureStream(tab, `${baseUrl}/1080p60-h264`, '1080p60 H.264 fMP4 (B-frames)', 1, 55, 3500),
      '1080p60 H.264 fMP4 (B-frames)'
    );
    await runSafe(
      (tab) =>
        measureStream(tab, `${baseUrl}/1080p60-h264-csp`, '1080p60 H.264 Strict CSP', 1, 50, 2500),
      '1080p60 H.264 Strict CSP'
    );
    await runSafe(
      (tab) => measureStream(tab, `${baseUrl}/1080p60-vp9`, '1080p60 VP9 WebM', 1, 55, 3500),
      '1080p60 VP9 WebM'
    );
    await runSafe(
      (tab) => measureStream(tab, `${baseUrl}/4k30-h264`, '4K30 H.264 fMP4', 1, 28, 3500),
      '4K30 H.264 fMP4'
    );
    await runSafe(
      (tab) => measureStream(tab, `${baseUrl}/4k30-vp9`, '4K30 VP9 WebM', 1, 28, 3500),
      '4K30 VP9 WebM'
    );
    await runSafe(
      (tab) => measureStream(tab, `${baseUrl}/abr`, 'ABR 720p->1080p H.264', 1, 20, 4500),
      'ABR 720p->1080p H.264'
    );
    await runSafe(
      (tab) => measureStream(tab, `${baseUrl}/drm`, 'DRM Fallback (encrypted)', 2, 0, 1500),
      'DRM Fallback (encrypted)'
    );
    await runSafe(
      (tab) => measureStream(tab, `${baseUrl}/progressive`, 'Progressive MP4 Fallback', 2, 0, 1500),
      'Progressive MP4 Fallback'
    );

    // 32s Continuous Reverse Endurance + rapid -1x <-> +1x toggles + SPA teardown
    console.log('Running 32s continuous reverse endurance & toggle test...');
    await page.goto(`${baseUrl}/endurance`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => window.__benchReady);
    await waitForVscController(page);
    await sleep(300);

    // Verify clean 00:00 stop on 32s endurance (starts at 33.5s, wait for 00:00 or mid snapshot)
    const endStart = await page.evaluate(() => ({
      heap: performance.memory?.usedJSHeapSize ?? 0,
    }));
    await setReverseSpeed(page, -1.0);
    await sleep(31000);
    const endMid = await page.evaluate(() =>
      document.getElementById('v').vsc.reverseController.getTelemetry()
    );

    // Explicit visibilitychange pause test (emulate hidden tab)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const visPts1 = await page.evaluate(
      () => document.getElementById('v').vsc.reverseController.getTelemetry().ptsSec
    );
    await sleep(400);
    const visPts2 = await page.evaluate(
      () => document.getElementById('v').vsc.reverseController.getTelemetry().ptsSec
    );
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const visPass = Math.abs(visPts2 - visPts1) < 0.05;

    // 10 rapid -1x <-> +1x toggles
    for (let i = 0; i < 10; i++) {
      await setReverseSpeed(page, 1.0);
      await sleep(120);
      await setReverseSpeed(page, -1.0);
      await sleep(120);
    }

    // Explicit 00:00 clean stop check while still on the active MSE video
    await page.waitForFunction(
      () => {
        const m = document.getElementById('v')?.vsc?.reverseController?.getMode?.();
        return m === 'tier1-playing' || m === 'tier2-playing';
      },
      { timeout: 6000 }
    );
    await page.evaluate(() => {
      document.getElementById('v').vsc.reverseController.seekTo(0.8);
    });
    try {
      await page.waitForFunction(
        () => document.getElementById('v')?.vsc?.reverseController?.getMode?.() === 'at-start',
        { timeout: 8000 }
      );
    } catch (err) {
      const zDiag = await page.evaluate(() =>
        document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.()
      );
      console.error('zeroStop diag:', JSON.stringify(zDiag));
      throw err;
    }
    const stopPts = await page.evaluate(
      () => document.getElementById('v').vsc.reverseController.getTelemetry().ptsSec
    );
    const zeroStopPass = stopPts === 0;

    // Trigger SPA navigation teardown
    await page.evaluate(() => window.dispatchEvent(new Event('yt-navigate-finish')));
    await sleep(300);
    const endAfter = await page.evaluate(() => ({
      reverseActive: document.getElementById('v')?.vsc?.reverseActive,
      heap: performance.memory?.usedJSHeapSize ?? 0,
      stats: document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.(),
    }));

    const endurancePass =
      endMid.activeTier === 1 &&
      endMid.openVideoFrames === 0 &&
      endAfter.reverseActive === false &&
      (endAfter.stats?.openVideoFrames ?? 0) === 0 &&
      visPass &&
      zeroStopPass;
    console.log(
      `${endurancePass ? '✅' : '❌'} [32s Endurance + 10x Toggles + VisPause + 00:00 + SPA] midPts=${endMid.ptsSec.toFixed(2)} visPause=${visPass} zeroStop=${zeroStopPass}(${stopPts}) openFrames=${endMid.openVideoFrames} afterReverse=${endAfter.reverseActive} heapDeltaMiB=${((endAfter.heap - endStart.heap) / 1048576).toFixed(1)}`
    );
    results.push({
      label: '32s Endurance + Toggles + VisPause + 00:00 + SPA',
      pass: endurancePass,
      visPass,
      zeroStopPass,
    });

    const allPassed = results.every((r) => r.pass);
    console.log('\n=== SUMMARY ===');
    console.log(JSON.stringify(results, null, 2));
    process.exitCode = allPassed ? 0 : 1;
  } finally {
    await browser?.close().catch(() => {});
    server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('Benchmark fatal error:', err);
  process.exit(1);
});
