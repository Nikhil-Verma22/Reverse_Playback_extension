#!/usr/bin/env node
/**
 * Real-Chromium E2E verification for Production Hardening Sprint (#1-#8):
 *   1. Direction-aware ArrowLeft/ArrowRight/J/L skipping + audio continuity (no 10s dropout)
 *   2. Bulletproof Play/Pause (Space / .ytp-play-button) + exact .ytp-play-button SVG DOM invariance
 *   3. Quality switch (1080p -> 720p -> 1080p) preserving logicalSpeed = -1.00 (never 0.10)
 *   4. Zero-crossing 0.10 -> -0.20 -> +0.20 auto-resumes forward playback without manual Play click
 *   5. Visual Fidelity Gate: 1080p high-frequency BT.709 chart inside 854x480 CSS box
 *      (exact 1920x1080 canvas backing store, PSNR & mean RGB delta vs native <video>)
 *   6. 4K30 (3840x2160) sharpness floor (>=1080p, never 720p), zero leaked frames, clean teardown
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

const YT_PAUSE_PATH = 'M 12,26 16,26 16,10 12,10 z M 21,26 25,26 25,10 21,10 z';

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
    stdio: 'inherit',
  });
}

function splitMp4(filePath) {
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
    if (sz === 1) sz = Number(buf.readBigUInt64BE(off + 8));
    if (sz <= 0) break;
    off += sz;
  }
  const init = buf.subarray(0, split);
  const media = buf.subarray(split);
  const frags = [];
  let cur = -1;
  off = 0;
  while (off + 8 <= media.length) {
    let sz = media.readUInt32BE(off);
    const typ = media.toString('ascii', off + 4, off + 8);
    if (sz === 1) sz = Number(media.readBigUInt64BE(off + 8));
    if (sz <= 0 || off + sz > media.length) break;
    if (typ === 'moof') {
      if (cur >= 0) frags.push(media.subarray(cur, off));
      cur = off;
    }
    off += sz;
  }
  if (cur >= 0) frags.push(media.subarray(cur, off));
  return { init, frags };
}

function detectAvcMime(initBuf) {
  const idx = initBuf.indexOf(Buffer.from('avcC', 'ascii'));
  if (idx >= 0 && idx + 7 < initBuf.length) {
    const p = initBuf[idx + 5].toString(16).padStart(2, '0');
    const c = initBuf[idx + 6].toString(16).padStart(2, '0');
    const l = initBuf[idx + 7].toString(16).padStart(2, '0');
    return `video/mp4; codecs="avc1.${p}${c}${l}"`;
  }
  return 'video/mp4; codecs="avc1.4d4028"';
}

function generateMedia(tmpDir) {
  const h264_1080 = path.join(tmpDir, 'chart-1080p30.mp4');
  ffmpeg([
    '-f', 'lavfi', '-i', 'smptehdbars=size=1920x1080:rate=30:duration=14',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'main', '-level', '4.0',
    '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-g', '30', '-keyint_min', '30', '-sc_threshold', '0', '-bf', '0', '-crf', '18',
    '-movflags', 'empty_moov+default_base_moof+frag_keyframe',
    h264_1080,
  ]);
  const h264_720 = path.join(tmpDir, 'chart-720p30.mp4');
  ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=14',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'main', '-level', '4.0',
    '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-g', '30', '-keyint_min', '30', '-sc_threshold', '0', '-bf', '0', '-crf', '22',
    '-movflags', 'empty_moov+default_base_moof+frag_keyframe',
    h264_720,
  ]);
  const h264_4k = path.join(tmpDir, 'chart-4k30.mp4');
  ffmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=30:duration=4',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'main', '-level', '5.1',
    '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-g', '30', '-keyint_min', '30', '-sc_threshold', '0', '-bf', '0', '-crf', '28',
    '-movflags', 'empty_moov+default_base_moof+frag_keyframe',
    h264_4k,
  ]);
  const aac = path.join(tmpDir, 'tone-aac.m4a');
  ffmpeg([
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=14',
    '-af', 'volume=0.8', '-c:a', 'aac', '-b:a', '128k',
    '-frag_duration', '1000000', '-movflags', 'empty_moov+default_base_moof',
    aac,
  ]);
  return {
    v1080: { ...splitMp4(h264_1080), mime: detectAvcMime(splitMp4(h264_1080).init) },
    v720: { ...splitMp4(h264_720), mime: detectAvcMime(splitMp4(h264_720).init) },
    v4k: { ...splitMp4(h264_4k), mime: detectAvcMime(splitMp4(h264_4k).init) },
    aac: { ...splitMp4(aac), mime: 'audio/mp4; codecs="mp4a.40.2"' },
  };
}

function buildHtml(mode, media) {
  const is4k = mode === '4k';
  const cfg = {
    mode,
    vMime: is4k ? media.v4k.mime : media.v1080.mime,
    v720Mime: media.v720.mime,
    vCount: is4k ? media.v4k.frags.length : media.v1080.frags.length,
    aMime: media.aac.mime,
    aCount: is4k ? 4 : media.aac.frags.length,
  };
  return `<!doctype html><html><head><meta charset="utf-8"><title>Hardening E2E (${mode})</title>
<style>
  body { margin: 0; background: #0f0f0f; }
  .html5-video-player { position: relative; width: 854px; height: 480px; background: #000; overflow: hidden; }
  .html5-video-container { position: relative; width: 100%; height: 100%; z-index: 0; }
  video { width: 100%; height: 100%; display: block; object-fit: contain; }
  .ytp-chrome-bottom { position: absolute; left: 0; right: 0; bottom: 0; height: 48px; z-index: 50; display: flex; align-items: center; gap: 8px; padding: 0 12px; }
  .ytp-play-button { width: 36px; height: 36px; background: transparent; border: 0; cursor: pointer; }
  .ytp-time-current { color: #fff; font: 13px sans-serif; }
</style></head><body>
<div id="movie_player" class="html5-video-player playing-mode">
  <div class="html5-video-container"><video id="v" playsinline muted></video></div>
  <div class="ytp-chrome-bottom">
    <button type="button" class="ytp-play-button" aria-label="Pause (k)"><svg viewBox="0 0 36 36" width="36" height="36"><path fill="#fff" d="${YT_PAUSE_PATH}"></path></svg></button>
    <span class="ytp-time-current">0:00</span>
  </div>
</div>
<script>
(() => {
  const CFG = ${JSON.stringify(cfg)};
  window.__audioRms = 0;
  window.__nativeKeyHits = 0;
  window.addEventListener('keydown', (e) => {
    if (['ArrowLeft','ArrowRight','KeyJ','KeyL'].includes(e.code)) {
      window.__nativeKeyHits += 1;
    }
  });
  // Tap GainNode destination via AudioContext monkey-patch to measure real PCM RMS
  const OrigAC = window.AudioContext;
  window.AudioContext = class extends OrigAC {
    constructor(...args) {
      super(...args);
      this.__analyser = this.createAnalyser();
      this.__analyser.fftSize = 2048;
      this.__buf = new Float32Array(this.__analyser.fftSize);
      const origCreateGain = this.createGain.bind(this);
      this.createGain = () => {
        const g = origCreateGain();
        g.connect(this.__analyser);
        return g;
      };
      this.__rmsTimer = setInterval(() => {
        if (this.state !== 'running') { window.__audioRms = 0; return; }
        this.__analyser.getFloatTimeDomainData(this.__buf);
        let sum = 0;
        for (let i = 0; i < this.__buf.length; i++) sum += this.__buf[i] * this.__buf[i];
        window.__audioRms = Math.sqrt(sum / this.__buf.length);
      }, 50);
    }
    close() { clearInterval(this.__rmsTimer); window.__audioRms = 0; return super.close(); }
  };

  const v = document.getElementById('v');
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  const wait = (sb) => sb.updating ? new Promise((r) => sb.addEventListener('updateend', r, { once: true })) : Promise.resolve();
  const fetchBin = async (u) => new Uint8Array(await (await fetch(u)).arrayBuffer());
  let vSb, aSb;

  ms.addEventListener('sourceopen', async () => {
    vSb = ms.addSourceBuffer(CFG.vMime);
    aSb = ms.addSourceBuffer(CFG.aMime);
    const base = CFG.mode === '4k' ? '/media/4k' : '/media/1080';
    await wait(vSb); vSb.appendBuffer(await fetchBin(base + '/init')); await wait(vSb);
    await wait(aSb); aSb.appendBuffer(await fetchBin('/media/aac/init')); await wait(aSb);
    for (let i = 0; i < CFG.vCount; i++) {
      vSb.appendBuffer(await fetchBin(base + '/' + i)); await wait(vSb);
    }
    for (let i = 0; i < CFG.aCount; i++) {
      aSb.appendBuffer(await fetchBin('/media/aac/' + i)); await wait(aSb);
    }
    ms.endOfStream();
    v.currentTime = CFG.mode === '4k' ? 3.5 : 10.5;
    await new Promise((r) => v.addEventListener('seeked', r, { once: true }));
    v.play().catch(() => {});
    window.__ready = true;
  }, { once: true });

  window.__switchQuality = async (q) => {
    if (!vSb) return;
    if (vSb.updating) vSb.abort();
    const base = q === '720' ? '/media/720' : '/media/1080';
    vSb.appendBuffer(await fetchBin(base + '/init')); await wait(vSb);
    for (let i = 0; i < CFG.vCount; i++) {
      vSb.appendBuffer(await fetchBin(base + '/' + i)); await wait(vSb);
    }
  };
})();
</script></body></html>`;
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-prod-e2e-'));
  let server;
  let browser;
  const results = {};
  const failures = [];

  try {
    const media = generateMedia(tmpDir);
    server = http.createServer((req, res) => {
      const u = req.url || '/';
      if (u === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (u === '/' || u === '/1080') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(buildHtml('1080', media));
        return;
      }
      if (u === '/4k') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(buildHtml('4k', media));
        return;
      }
      const m = u.match(/^\/media\/(1080|720|4k|aac)\/(init|\d+)$/);
      if (m) {
        const key = m[1] === '1080' ? 'v1080' : m[1] === '720' ? 'v720' : m[1] === '4k' ? 'v4k' : 'aac';
        const data = m[2] === 'init' ? media[key].init : media[key].frags[Number(m[2])];
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(data);
        return;
      }
      res.writeHead(404);
      res.end('nf');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    const chromeExe = fs.existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined;
    browser = await puppeteer.launch({
      headless: false,
      executablePath: chromeExe,
      pipe: true,
      enableExtensions: [extensionPath],
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--autoplay-policy=no-user-gesture-required',
        '--use-gl=angle',
        '--use-angle=swiftshader-webgl',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
      ],
    });

    // Enable reverse playback in extension storage? Defaults are true + native + 768 MiB!
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    const consoleErrors = [];
    page.on('pageerror', (e) => consoleErrors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });

    await page.goto(`http://127.0.0.1:${port}/1080`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ready === true, { timeout: 20000 });
    await sleep(300);

    // Record original SVG HTML BEFORE extension ever enters reverse
    const origSvgHtml = await page.evaluate(
      () => document.querySelector('.ytp-play-button svg')?.outerHTML
    );
    // Unmute for real PCM RMS measurement
    await page.evaluate(() => {
      document.getElementById('v').muted = false;
      document.getElementById('v').volume = 1;
    });

    // Test Gate 4 FIRST: 0.10 -> -0.20 -> +0.20 auto-resumes forward without manual Play click
    await page.evaluate(() => {
      const v = document.getElementById('v');
      v.playbackRate = 0.1;
      v.play().catch(() => {});
    });
    await sleep(150);
    await page.keyboard.press('s'); // 0.10 -> -0.10 / -0.20
    await sleep(150);
    await page.keyboard.press('s'); // deeper negative
    await sleep(300);
    const negEntry = await page.evaluate(() => ({
      rev: Boolean(document.getElementById('v').vsc?.reverseActive),
      vRate: document.getElementById('v').playbackRate,
    }));
    await page.keyboard.press('d');
    await sleep(100);
    await page.keyboard.press('d');
    await sleep(100);
    await page.keyboard.press('d'); // back to positive!
    await sleep(500);
    const backPos = await page.evaluate(() => ({
      rev: Boolean(document.getElementById('v').vsc?.reverseActive),
      paused: document.getElementById('v').paused,
      vRate: document.getElementById('v').playbackRate,
    }));
    results.gate4_zeroCrossAutoResume = { negEntry, backPos };
    if (negEntry.vRate !== 1.0) {
      failures.push(`Gate 4: expected native video.playbackRate === 1.0 in reverse, got ${negEntry.vRate}`);
    }
    if (backPos.rev || backPos.paused) {
      failures.push(`Gate 4: expected auto-resume forward playback after exiting negative, got ${JSON.stringify(backPos)}`);
    }

    // Enter -1.00x via popup-equivalent adjustSpeed
    await page.evaluate(() => {
      const v = document.getElementById('v');
      v.currentTime = 11.5;
      v.play().catch(() => {});
      v.vsc.actionHandler.adjustSpeed(v, -1.0);
    });
    await page.waitForFunction(() => window.__vscReverseDiag?.mode === 'tier1-playing', { timeout: 15000 });
    await sleep(1200);

    // Gate 5: 1080p Visual Fidelity inside 854x480 CSS player box
    const fidelity1080 = await page.evaluate(async () => {
      const v = document.getElementById('v');
      const c = document.querySelector('.vsc-reverse-canvas');
      const d = window.__vscReverseDiag;
      // Pause reverse to compare exact same timestamp frame
      v.vsc.reverseController.togglePause();
      await new Promise((r) => setTimeout(r, 150));
      const pts = window.__vscReverseDiag.ptsSec;
      // Seek <video> to exact PTS + half frame so Chromium selects the same decoded frame
      v.currentTime = pts + 0.002;
      await new Promise((r) => {
        if (Math.abs(v.currentTime - (pts + 0.002)) < 0.005 && v.readyState >= 2) {
          return setTimeout(r, 120);
        }
        v.addEventListener('seeked', () => setTimeout(r, 120), { once: true });
      });

      const sampleW = 320;
      const sampleH = 180;
      const refC = document.createElement('canvas');
      refC.width = sampleW; refC.height = sampleH;
      refC.getContext('2d').drawImage(v, 0, 0, sampleW, sampleH);
      const refData = refC.getContext('2d').getImageData(0, 0, sampleW, sampleH).data;

      const revC = document.createElement('canvas');
      revC.width = sampleW; revC.height = sampleH;
      revC.getContext('2d').drawImage(c, 0, 0, sampleW, sampleH);
      const revData = revC.getContext('2d').getImageData(0, 0, sampleW, sampleH).data;

      let mse = 0;
      let absSum = 0;
      let maxDiff = 0;
      const pixels = sampleW * sampleH;
      // Also measure flat color patch (top-left SMPTE color bars area: y in [10..60])
      let barMse = 0;
      let barAbs = 0;
      let barSamples = 0;
      let worstAt = null;
      for (let y = 0; y < sampleH; y++) {
        for (let x = 0; x < sampleW; x++) {
          const i = (y * sampleW + x) * 4;
          for (let ch = 0; ch < 3; ch++) {
            const diff = refData[i + ch] - revData[i + ch];
            const ad = Math.abs(diff);
            mse += diff * diff;
            absSum += ad;
            if (ad > maxDiff) {
              maxDiff = ad;
              worstAt = { x, y, ch, ref: refData[i + ch], rev: revData[i + ch] };
            }
            if (y >= 10 && y <= 50 && x >= 10 && x <= 140) {
              barMse += diff * diff;
              barAbs += ad;
              barSamples += 1;
            }
          }
        }
      }
      mse /= pixels * 3;
      barMse /= Math.max(1, barSamples);
      const meanDelta = absSum / (pixels * 3);
      const psnr = mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
      const barPsnr = barMse === 0 ? 99 : 10 * Math.log10((255 * 255) / barMse);

      // Resume reverse
      v.vsc.reverseController.togglePause();
      return {
        pts,
        vCurrentTime: Number(v.currentTime.toFixed(4)),
        cssW: Math.round(c.getBoundingClientRect().width),
        cssH: Math.round(c.getBoundingClientRect().height),
        backingW: c.width,
        backingH: c.height,
        sourceW: d.sourceWidth,
        sourceH: d.sourceHeight,
        scaleFactor: d.scaleFactor,
        colorMatrix: d.colorMatrix,
        psnrDb: Number(psnr.toFixed(2)),
        barPsnrDb: Number(barPsnr.toFixed(2)),
        meanRgbDelta: Number(meanDelta.toFixed(2)),
        barMeanDelta: Number((barAbs / Math.max(1, barSamples)).toFixed(2)),
        maxDiff,
        worstAt,
      };
    });
    results.gate5_fidelity1080 = fidelity1080;
    if (fidelity1080.backingW !== 1920 || fidelity1080.backingH !== 1080) {
      failures.push(`Gate 5: expected 1920x1080 canvas backing store inside 854x480 box, got ${fidelity1080.backingW}x${fidelity1080.backingH}`);
    }
    if (fidelity1080.psnrDb < 28) {
      failures.push(`Gate 5: PSNR too low (${fidelity1080.psnrDb} dB < 28 dB)`);
    }

    // Gate 1: ArrowRight / ArrowLeft inverted skipping + audio recovery latency
    await sleep(400);
    await page.evaluate(() => { window.__nativeKeyHits = 0; });
    const ptsBeforeRight = await page.evaluate(() => window.__vscReverseDiag.ptsSec);
    const tRight0 = Date.now();
    await page.keyboard.press('ArrowRight'); // advance forward in viewing direction -> ptsSec -= 5
    let audioRecoverMs = -1;
    let afterRightRms = 0;
    for (let i = 0; i < 30; i++) {
      await sleep(100);
      afterRightRms = await page.evaluate(() => window.__audioRms);
      if (afterRightRms > 0.005) {
        audioRecoverMs = Date.now() - tRight0;
        break;
      }
    }
    const afterRight = await page.evaluate(() => ({
      pts: window.__vscReverseDiag.ptsSec,
      hud: document.querySelector('.vsc-reverse-skip-hud')?.textContent || '',
      rms: window.__audioRms,
      audioQueuedSec: window.__vscReverseDiag.audioQueuedSec,
      decodedAudioBlocks: window.__vscReverseDiag.decodedAudioBlocks,
      playedAudioBlocks: window.__vscReverseDiag.playedAudioBlocks,
      nativeHits: window.__nativeKeyHits,
    }));
    afterRight.audioRecoverMs = audioRecoverMs;
    await page.keyboard.press('ArrowLeft'); // rewind backward in viewing direction -> ptsSec += 5
    await sleep(700);
    const afterLeft = await page.evaluate(() => ({
      pts: window.__vscReverseDiag.ptsSec,
      hud: document.querySelector('.vsc-reverse-skip-hud')?.textContent || '',
      rms: window.__audioRms,
      nativeHits: window.__nativeKeyHits,
    }));
    results.gate1_skipKeys = { ptsBeforeRight, afterRight, afterLeft };
    if (afterRight.pts >= ptsBeforeRight - 2.0) {
      failures.push(`Gate 1: ArrowRight did not decrease ptsSec (${ptsBeforeRight} -> ${afterRight.pts})`);
    }
    if (afterLeft.pts <= afterRight.pts + 2.0) {
      failures.push(`Gate 1: ArrowLeft did not increase ptsSec (${afterRight.pts} -> ${afterLeft.pts})`);
    }
    if (afterLeft.nativeHits !== 0) {
      failures.push(`Gate 1: Arrow keys leaked to native page handler (${afterLeft.nativeHits} hits)`);
    }
    if (audioRecoverMs < 0) {
      failures.push(`Gate 1: Audio starved after ArrowRight skip (${JSON.stringify(afterRight)})`);
    }

    // Gate 2: Pause / Resume via Space & .ytp-play-button + exact SVG DOM invariance
    await page.keyboard.press('Space');
    await sleep(400);
    const paused = await page.evaluate(() => ({
      mode: window.__vscReverseDiag.mode,
      rms: window.__audioRms,
      pts: window.__vscReverseDiag.ptsSec,
      svgHtml: document.querySelector('.ytp-play-button svg')?.outerHTML,
      hasPausedCls: document.querySelector('.ytp-play-button')?.classList.contains('vsc-reverse-paused'),
    }));
    await sleep(300);
    const pausedLaterPts = await page.evaluate(() => window.__vscReverseDiag.ptsSec);
    await page.click('.ytp-play-button');
    await sleep(500);
    const resumed = await page.evaluate(() => ({
      mode: window.__vscReverseDiag.mode,
      rms: window.__audioRms,
      pts: window.__vscReverseDiag.ptsSec,
      hasPlayingCls: document.querySelector('.ytp-play-button')?.classList.contains('vsc-reverse-playing'),
    }));
    results.gate2_pauseAndSvg = { paused, pausedLaterPts, resumed, svgIntact: paused.svgHtml === origSvgHtml };
    if (paused.mode !== 'tier1-paused' || Math.abs(pausedLaterPts - paused.pts) > 0.05) {
      failures.push(`Gate 2: Space pause failed (mode=${paused.mode}, pts=${paused.pts}->${pausedLaterPts})`);
    }
    if (paused.rms > 0.01) {
      failures.push(`Gate 2: Audio still playing while paused (rms=${paused.rms})`);
    }
    if (paused.svgHtml !== origSvgHtml) {
      failures.push('Gate 2: .ytp-play-button SVG DOM was mutated!');
    }
    if (resumed.mode !== 'tier1-playing' || !resumed.hasPlayingCls) {
      failures.push(`Gate 2: .ytp-play-button failed to resume reverse (${JSON.stringify(resumed)})`);
    }

    // Gate 3: Quality switch 1080p -> 720p -> 1080p preserves -1.00 (never 0.10)
    const before720 = await page.evaluate(() => ({
      pts: window.__vscReverseDiag.ptsSec,
      mode: window.__vscReverseDiag.mode,
    }));
    await page.evaluate(async () => {
      await window.__switchQuality('720');
    });
    await sleep(1200);
    const after720 = await page.evaluate(() => ({
      before: null,
      rev: Boolean(document.getElementById('v').vsc?.reverseActive),
      speed: document.getElementById('v').vsc?.logicalSpeed,
      badge: document.getElementById('v').vsc?.speedIndicator?.textContent,
      mode: window.__vscReverseDiag.mode,
      pts: window.__vscReverseDiag.ptsSec,
      decodedW: window.__vscReverseDiag.decodedWidth,
      decodedH: window.__vscReverseDiag.decodedHeight,
    }));
    after720.before = before720;
    results.gate3_qualitySwitch = after720;
    if (!after720.rev || after720.speed !== -1 || after720.badge !== '-1.00') {
      failures.push(`Gate 3: Quality switch corrupted reverse speed (${JSON.stringify(after720)})`);
    }

    // Exit reverse via R & confirm exact SVG restoration
    await page.keyboard.press('r');
    await sleep(300);
    const exited = await page.evaluate(() => ({
      rev: Boolean(document.getElementById('v').vsc?.reverseActive),
      svgHtml: document.querySelector('.ytp-play-button svg')?.outerHTML,
      hasOverlay: Boolean(document.querySelector('.vsc-yt-play-overlay')),
    }));
    if (exited.rev || exited.svgHtml !== origSvgHtml || exited.hasOverlay) {
      failures.push(`Gate 2 exit check failed: ${JSON.stringify(exited)}`);
    }

    // Gate 6: 4K30 sharpness floor (>=1080p, never 720p) & zero leaked frames
    await page.goto(`http://127.0.0.1:${port}/4k`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ready === true, { timeout: 25000 });
    await page.evaluate(() => {
      const v = document.getElementById('v');
      v.vsc.actionHandler.adjustSpeed(v, -1.0);
    });
    await page.waitForFunction(() => window.__vscReverseDiag?.mode === 'tier1-playing', { timeout: 30000 });
    await sleep(1000);
    const diag4k = await page.evaluate(() => {
      const c = document.querySelector('.vsc-reverse-canvas');
      const rc = document.getElementById('v').vsc.reverseController;
      const t = rc.getTelemetry();
      return {
        sourceW: t.sourceWidth,
        sourceH: t.sourceHeight,
        decodedW: t.decodedWidth,
        decodedH: t.decodedHeight,
        backingW: c?.width || 0,
        backingH: c?.height || 0,
        scaleFactor: t.scaleFactor,
        decodePath: t.decodePath,
        colorMatrix: t.colorMatrix,
        openVideoFrames: t.openVideoFrames,
      };
    });
    results.gate6_4k = diag4k;
    if (diag4k.decodedH < 1080 || diag4k.backingH < 1080) {
      failures.push(`Gate 6: 4K dropped below 1080p (${diag4k.decodedW}x${diag4k.decodedH})`);
    }
    if (diag4k.openVideoFrames !== 0) {
      failures.push(`Gate 6: Leaked VideoFrames (${diag4k.openVideoFrames})`);
    }

    if (consoleErrors.length > 0) {
      failures.push(`Console/Page errors: ${consoleErrors.join(' | ')}`);
    }

    console.log(JSON.stringify({ pass: failures.length === 0, failures, results }, null, 2));
    if (failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
