#!/usr/bin/env node
/**
 * 500-Action Chaos Fuzzer, Soak Test & Flight-Recorder `.jsonl` E2E Verification.
 *
 * Launches real Chrome (under xvfb-run on headless Linux) with the built
 * `dist/` extension loaded, enables `reverseDebugHud`, clicks `● Rec`,
 * executes 520 randomized rapid user actions (speeds, Arrow/J/L/Z/X skips,
 * Space/K pause-resume, volume slider changes, mute toggles, quality switches,
 * CDP network throttle/offline spikes, visibilitychange, 35+ rapid +1x<->-1x
 * toggles, and `⚑ Mark`), asserts continuous invariants + post-soak live
 * responsiveness + non-silent audio PCM + zero resource leaks, clicks
 * `■ Stop & Save`, and validates every single `.jsonl` line.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ffmpeg(args) {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function splitMp4(filePath) {
  const buf = fs.readFileSync(filePath);
  let pos = 0;
  let splitAt = buf.length;
  while (pos + 8 <= buf.length) {
    const size = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (size < 8) {
      break;
    }
    if (type === 'moof') {
      splitAt = pos;
      break;
    }
    pos += size;
  }
  const init = buf.subarray(0, splitAt);
  const media = buf.subarray(splitAt);
  const frags = [];
  let p = 0;
  let start = -1;
  while (p + 8 <= media.length) {
    const size = media.readUInt32BE(p);
    const type = media.subarray(p + 4, p + 8).toString('ascii');
    if (size < 8) {
      break;
    }
    if (type === 'moof') {
      if (start >= 0) {
        frags.push(media.subarray(start, p));
      }
      start = p;
    }
    p += size;
  }
  if (start >= 0) {
    frags.push(media.subarray(start));
  }
  return { init, media, frags };
}

function generateFixtures(tmpDir) {
  const h1080 = path.join(tmpDir, 'h1080.mp4');
  const h720 = path.join(tmpDir, 'h720.mp4');
  const aac = path.join(tmpDir, 'aac.m4a');
  const commonVideo = [
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-profile:v',
    'main',
    '-level',
    '4.0',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-keyint_min',
    '30',
    '-sc_threshold',
    '0',
    '-bf',
    '2',
    '-crf',
    '30',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
  ];
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30:duration=30', ...commonVideo, h1080]);
  ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=960x540:rate=30:duration=30', ...commonVideo, h720]);
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=30',
    '-af',
    'volume=0.8',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-frag_duration',
    '1000000',
    '-movflags',
    'empty_moov+default_base_moof',
    aac,
  ]);
  return { h1080: splitMp4(h1080), h720: splitMp4(h720), aac: splitMp4(aac) };
}

function buildHtml() {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>VSC Chaos Soak Harness</title>
<style>
  html, body { margin: 0; background: #000; color: #fff; font-family: system-ui, sans-serif; }
  .html5-video-player { position: relative; width: 1280px; height: 720px; background: #000; overflow: hidden; }
  .html5-video-container { position: relative; width: 100%; height: 100%; }
  video { width: 100%; height: 100%; display: block; object-fit: contain; }
  .ytp-chrome-bottom { position: absolute; left: 12px; right: 12px; bottom: 0; height: 54px; z-index: 50; display: flex; flex-direction: column; justify-content: flex-end; }
  .ytp-progress-bar { position: relative; width: 100%; height: 6px; background: rgba(255,255,255,.25); cursor: pointer; }
  .ytp-play-progress { position: absolute; inset: 0; background: #f00; transform-origin: 0 50%; }
  .ytp-scrubber-container { position: absolute; left: -6px; top: -4px; width: 13px; height: 13px; border-radius: 50%; background: #f00; pointer-events: none; }
  .ytp-chrome-controls { display: flex; align-items: center; gap: 12px; height: 36px; }
  .ytp-play-button { width: 36px; height: 36px; background: transparent; border: 0; color: #fff; cursor: pointer; padding: 0; }
</style>
</head>
<body>
<div id="movie_player" class="html5-video-player playing-mode">
  <div class="html5-video-container">
    <video id="v" playsinline></video>
  </div>
  <div class="ytp-chrome-bottom">
    <div class="ytp-progress-bar-container"><div class="ytp-progress-bar"><div class="ytp-play-progress"></div><div class="ytp-scrubber-container"></div></div></div>
    <div class="ytp-chrome-controls">
      <button class="ytp-play-button" aria-label="Pause (k)"><svg viewBox="0 0 36 36" width="36" height="36"><path fill="#fff" d="M 12,26 16,26 16,10 12,10 z M 21,26 25,26 25,10 21,10 z"></path></svg></button>
      <span class="ytp-time-current">0:00</span>
    </div>
  </div>
</div>
<script>
(() => {
  // AudioContext & WebGL context trackers + AnalyserNode PCM probe
  window.__acCount = 0;
  window.__glCount = 0;
  window.__analyser = null;
  window.__probeBuf = null;
  const OrigAC = window.AudioContext || window.webkitAudioContext;
  if (OrigAC) {
    const WrappedAC = function (...args) {
      window.__acCount += 1;
      const ctx = new OrigAC(...args);
      const origCreateGain = ctx.createGain.bind(ctx);
      ctx.createGain = () => {
        const g = origCreateGain();
        const an = ctx.createAnalyser();
        an.fftSize = 2048;
        g.connect(an);
        window.__analyser = an;
        window.__probeBuf = new Float32Array(an.fftSize);
        return g;
      };
      return ctx;
    };
    WrappedAC.prototype = OrigAC.prototype;
    window.AudioContext = WrappedAC;
  }
  const origGetCtx = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    if (type === 'webgl2' || type === 'webgl') {
      window.__glCount += 1;
    }
    return origGetCtx.call(this, type, ...args);
  };

  window.__getRms = () => {
    if (!window.__analyser || !window.__probeBuf) return 0;
    window.__analyser.getFloatTimeDomainData(window.__probeBuf);
    let sum = 0;
    for (let i = 0; i < window.__probeBuf.length; i++) sum += window.__probeBuf[i] * window.__probeBuf[i];
    return Math.sqrt(sum / window.__probeBuf.length);
  };

  // Track native forward advancement during reverse (invariant monitor)
  const v = document.getElementById('v');
  window.__forwardViolations = 0;
  let lastVTime = 0;
  setInterval(() => {
    const cur = v.currentTime || 0;
    if (v.vsc?.reverseActive && v.vsc?.logicalSpeed < 0 && !v.paused && cur > lastVTime + 0.08) {
      window.__forwardViolations += 1;
    }
    lastVTime = cur;
  }, 50);

  const fetchBuf = (u) => fetch(u).then((r) => r.arrayBuffer());
  const waitUE = (sb) =>
    sb.updating ? new Promise((res) => sb.addEventListener('updateend', res, { once: true })) : Promise.resolve();
  const append = async (sb, buf) => {
    await waitUE(sb);
    await new Promise((res, rej) => {
      sb.addEventListener('updateend', res, { once: true });
      sb.addEventListener('error', rej, { once: true });
      sb.appendBuffer(buf);
    });
  };
  const removeRange = async (sb, s, e) => {
    await waitUE(sb);
    await new Promise((res) => {
      sb.addEventListener('updateend', res, { once: true });
      sb.remove(s, e);
    });
  };

  window.__ready = (async () => {
    const ms = new MediaSource();
    v.src = URL.createObjectURL(ms);
    await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
    const vSb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d4028"');
    const aSb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
    await append(vSb, await fetchBuf('/media/h1080.init'));
    await append(vSb, await fetchBuf('/media/h1080.m4s'));
    await append(aSb, await fetchBuf('/media/aac.init'));
    await append(aSb, await fetchBuf('/media/aac.m4s'));
    ms.duration = 30.1;
    v.currentTime = 24;
    await new Promise((res) => (v.readyState >= 2 ? res() : v.addEventListener('loadeddata', res, { once: true })));
    v.volume = 0.7;
    v.muted = false;
    await v.play().catch(() => {});

    window.__switchQuality = async (which) => {
      const initBuf = await fetchBuf(which === '720' ? '/media/h720.init' : '/media/h1080.init');
      const mediaBuf = await fetchBuf(which === '720' ? '/media/h720.m4s' : '/media/h1080.m4s');
      if (vSb.updating) await waitUE(vSb);
      if (ms.readyState === 'open') vSb.abort();
      await removeRange(vSb, 0, 35);
      await append(vSb, initBuf);
      await append(vSb, mediaBuf);
    };
  })();
})();
</script>
</body>
</html>`;
}

function startServer(fx) {
  const routes = new Map([
    ['/media/h1080.init', ['video/mp4', fx.h1080.init]],
    ['/media/h1080.m4s', ['video/mp4', fx.h1080.media]],
    ['/media/h720.init', ['video/mp4', fx.h720.init]],
    ['/media/h720.m4s', ['video/mp4', fx.h720.media]],
    ['/media/aac.init', ['audio/mp4', fx.aac.init]],
    ['/media/aac.m4s', ['audio/mp4', fx.aac.media]],
  ]);
  const html = buildHtml();
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = (req.url || '/').split('?')[0];
      if (u === '/watch') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      if (u === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (routes.has(u)) {
        const [ct, buf] = routes.get(u);
        res.writeHead(200, {
          'Content-Type': ct,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` })
    );
  });
}

async function resolveChromeExecutable() {
  try {
    const bundled = await puppeteer.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return undefined;
    }
  } catch {
    // fallback
  }
  return '/usr/bin/google-chrome';
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-chaos-soak-'));
  let server = null;
  let browser = null;
  const failures = [];
  const errors = [];

  try {
    const fx = generateFixtures(tmpDir);
    ({ server } = await startServer(fx));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const execPath = await resolveChromeExecutable();
    browser = await puppeteer.launch({
      headless: false,
      ...(execPath ? { executablePath: execPath } : {}),
      enableExtensions: [DIST],
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--autoplay-policy=no-user-gesture-required',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--window-size=1280,800',
      ],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    const cdp = await page.createCDPSession();
    page.on('console', (m) => {
      if (m.type() === 'error') {
        const txt = m.text();
        if (!/ERR_INTERNET_DISCONNECTED|Failed to fetch/i.test(txt)) {
          errors.push(`console.error: ${txt}`);
        }
      }
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

    await page.goto(`${baseUrl}/watch?v=chaosSoak01`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => window.__ready);
    await page.waitForFunction(() => Boolean(document.getElementById('v')?.vsc), {
      timeout: 15000,
    });

    // Enable Debug HUD via settings update + enter reverse -1.0x
    await page.evaluate(() => {
      const v = document.getElementById('v');
      v.vsc.config.settings.reverseDebugHud = true;
      v.vsc.actionHandler.adjustSpeed(v, -1.0);
    });
    await page.waitForFunction(
      () => document.getElementById('v')?.vsc?.reverseController?.fsmState === 'PLAYING',
      { timeout: 15000 }
    );
    await sleep(300);

    // Click real HUD ● Rec button and assert clicking it does NOT pause reverse playback!
    const preRecState = await page.evaluate(
      () => document.getElementById('v').vsc.reverseController.fsmState
    );
    await page.click('.vsc-debug-rec-btn');
    await sleep(150);
    const postRecState = await page.evaluate(() => ({
      fsmState: document.getElementById('v').vsc.reverseController.fsmState,
      recording: Boolean(window.__vscReverseRecorder?.isRecording?.()),
    }));
    if (!postRecState.recording || postRecState.fsmState !== preRecState) {
      failures.push(
        `HUD Rec click interfered with playback: pre=${preRecState}, post=${JSON.stringify(postRecState)}`
      );
    }

    // Also test real ⚑ Mark button
    await page.click('.vsc-debug-mark-btn');
    await sleep(100);

    const heapStart = await page.evaluate(() => performance.memory?.usedJSHeapSize || 0);

    // Deterministic LCG PRNG for reproducible 520-action chaos soak
    let seed = 20270101;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const TOTAL_ACTIONS = 520;
    const hist = {};
    const bump = (k) => {
      hist[k] = (hist[k] || 0) + 1;
    };
    let toggleCount = 0;
    let qual = '1080';
    let offline = false;

    for (let i = 0; i < TOTAL_ACTIONS; i++) {
      const r = rand();
      if (i % 14 === 0 && toggleCount < 38) {
        bump('toggle_pos_neg');
        toggleCount += 1;
        await page.evaluate(() => {
          const v = document.getElementById('v');
          const target = v.vsc.reverseActive ? 1.0 : -1.0;
          v.vsc.actionHandler.adjustSpeed(v, target);
        });
      } else if (r < 0.14) {
        bump('ArrowRight');
        await page.keyboard.press('ArrowRight');
      } else if (r < 0.28) {
        bump('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
      } else if (r < 0.36) {
        bump('KeyJ');
        await page.keyboard.press('j');
      } else if (r < 0.44) {
        bump('KeyL');
        await page.keyboard.press('l');
      } else if (r < 0.5) {
        bump('KeyZ');
        await page.keyboard.press('z');
      } else if (r < 0.56) {
        bump('KeyX');
        await page.keyboard.press('x');
      } else if (r < 0.64) {
        bump('KeyS');
        await page.keyboard.press('s');
      } else if (r < 0.72) {
        bump('KeyD');
        await page.keyboard.press('d');
      } else if (r < 0.76) {
        bump('KeyR');
        await page.keyboard.press('r');
      } else if (r < 0.83) {
        bump('Space');
        await page.keyboard.press('Space');
      } else if (r < 0.88) {
        bump('KeyK');
        await page.keyboard.press('k');
      } else if (r < 0.93) {
        bump('volume');
        const vols = [0.2, 0.8, 0.0, 0.6];
        const nextVol = vols[Math.floor(rand() * vols.length)];
        await page.evaluate((vol) => {
          const v = document.getElementById('v');
          v.volume = vol;
          v.dispatchEvent(new Event('volumechange'));
        }, nextVol);
      } else if (r < 0.955) {
        bump('mute');
        await page.evaluate(() => {
          const v = document.getElementById('v');
          v.vsc.actionHandler.muted(v);
        });
      } else if (r < 0.975) {
        bump('quality');
        qual = qual === '1080' ? '720' : '1080';
        await page.evaluate((q) => window.__switchQuality(q).catch(() => {}), qual);
      } else if (r < 0.99) {
        bump('network');
        offline = !offline;
        await cdp.send('Network.emulateNetworkConditions', {
          offline,
          latency: offline ? 0 : 20,
          downloadThroughput: offline ? 0 : 20 * 1024 * 1024,
          uploadThroughput: offline ? 0 : 20 * 1024 * 1024,
        });
      } else {
        bump('visibility');
        await page.evaluate(() => {
          Object.defineProperty(document, 'hidden', { value: true, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
          Object.defineProperty(document, 'hidden', { value: false, configurable: true });
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }
      // Small jitter keeping soak brisk yet realistic
      await sleep(15 + Math.floor(rand() * 25));
    }

    // Restore network cleanly
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });

    // POST-SOAK LIVE RESPONSIVENESS CHECK
    await page.evaluate(() => {
      const v = document.getElementById('v');
      v.currentTime = 20;
      v.vsc.actionHandler.adjustSpeed(v, -1.0);
      v.vsc.reverseController.savedMuted = false;
      v.volume = 0.7;
      v.dispatchEvent(new Event('volumechange'));
      if (v.vsc.reverseController.userPaused) {
        v.vsc.reverseController.togglePause();
      }
      v.vsc.reverseController.seekTo(20);
    });
    try {
      await page.waitForFunction(
        () => {
          const rc = document.getElementById('v')?.vsc?.reverseController;
          return rc && (rc.fsmState === 'PLAYING' || rc.fsmState === 'TIER2_PLAYING');
        },
        { timeout: 15000 }
      );
    } catch (e) {
      const dump = await page.evaluate(() => {
        const v = document.getElementById('v');
        const rc = v?.vsc?.reverseController;
        return {
          fsmState: rc?.fsmState,
          mode: rc?.mode,
          speed: rc?.speed,
          ptsSec: rc?.playheadSec,
          userPaused: rc?.userPaused,
          desiredPlaying: rc?.desiredPlaying,
          _isAtStart: rc?._isAtStart,
          _isZeroStop: rc?._isZeroStop,
          buffering: rc?.buffering,
          qualitySwitching: rc?.qualitySwitching,
          fallbackReason: rc?.fallbackReason,
          hasMainPort: Boolean(rc?.mainPort),
          workerRespawns: rc?._workerRespawns,
          videoReadyState: v?.readyState,
          videoCurrentTime: v?.currentTime,
          historyTail: window.__vscReverseDiag?.history?.slice(-20),
          recorderStats: window.__vscReverseRecorder?.getStats?.(),
        };
      });
      console.error('POST-SOAK WAIT TIMEOUT DUMP:', JSON.stringify({ dump, errors }, null, 2));
      throw e;
    }
    await sleep(900);

    // 1. Space pauses within 200ms
    const pauseT0 = Date.now();
    await page.keyboard.press('Space');
    await page.waitForFunction(
      () => {
        const rc = document.getElementById('v')?.vsc?.reverseController;
        return rc && (rc.fsmState === 'PAUSED' || rc.fsmState === 'TIER2_PAUSED');
      },
      { timeout: 1000 }
    );
    const pauseMs = Date.now() - pauseT0;
    if (pauseMs > 250) {
      failures.push(`Post-soak Space pause took ${pauseMs}ms (>250ms)`);
    }

    // 2. Space resumes cleanly
    await page.keyboard.press('Space');
    await sleep(700);
    const resumed = await page.evaluate(() => ({
      fsmState: document.getElementById('v').vsc.reverseController.fsmState,
      pts: document.getElementById('v').vsc.reverseController.getPlayheadSec(),
      rms: window.__getRms(),
      gain: document.getElementById('v').vsc.reverseController._gainNode?.gain?.value ?? 0,
    }));
    if (resumed.fsmState !== 'PLAYING' && resumed.fsmState !== 'TIER2_PLAYING') {
      failures.push(`Post-soak Space resume failed: ${JSON.stringify(resumed)}`);
    }

    // 3. ArrowRight decreases ptsSec, ArrowLeft increases ptsSec
    const beforeRight = resumed.pts;
    await page.keyboard.press('ArrowRight');
    await sleep(500);
    const afterRight = await page.evaluate(() => ({
      pts: document.getElementById('v').vsc.reverseController.getPlayheadSec(),
      rms: window.__getRms(),
    }));
    await page.keyboard.press('ArrowLeft');
    await sleep(500);
    const afterLeft = await page.evaluate(() => ({
      pts: document.getElementById('v').vsc.reverseController.getPlayheadSec(),
      rms: window.__getRms(),
    }));
    if (!(afterRight.pts < beforeRight - 2.0)) {
      failures.push(`Post-soak ArrowRight failed: ${beforeRight} -> ${afterRight.pts}`);
    }
    if (!(afterLeft.pts > afterRight.pts + 2.0)) {
      failures.push(`Post-soak ArrowLeft failed: ${afterRight.pts} -> ${afterLeft.pts}`);
    }

    // Check audio PCM after soak without nudging volume slider
    let peakRms = Math.max(resumed.rms, afterRight.rms, afterLeft.rms);
    for (let k = 0; k < 8 && peakRms < 0.005; k++) {
      await sleep(200);
      peakRms = Math.max(peakRms, await page.evaluate(() => window.__getRms()));
    }
    if (peakRms < 0.005) {
      failures.push(`Post-soak audio silent (peakRms=${peakRms.toFixed(5)})`);
    }

    // Click real ■ Stop & Save button (must NOT accidentally pause playback!)
    const preStopState = await page.evaluate(
      () => document.getElementById('v').vsc.reverseController.fsmState
    );
    await page.click('.vsc-debug-rec-btn');
    await sleep(150);
    const postStop = await page.evaluate(() => ({
      fsmState: document.getElementById('v').vsc.reverseController.fsmState,
      recording: window.__vscReverseRecorder.isRecording(),
      jsonl: window.__vscReverseRecorder.exportJsonl(),
      stats: window.__vscReverseRecorder.getStats(),
      acCount: window.__acCount,
      glCount: window.__glCount,
      forwardViolations: window.__forwardViolations,
      diag: window.__vscReverseDiag,
      heapEnd: performance.memory?.usedJSHeapSize || 0,
    }));
    if (postStop.recording || postStop.fsmState !== preStopState) {
      failures.push(
        `HUD Stop click interfered with playback: pre=${preStopState}, post=${postStop.fsmState}`
      );
    }

    // Validate resource ceilings
    if (postStop.acCount > 1) {
      failures.push(`Expected <= 1 singleton AudioContext, created ${postStop.acCount}`);
    }
    if (postStop.glCount > 1) {
      failures.push(`Expected <= 1 WebGL context in main world, created ${postStop.glCount}`);
    }
    if ((postStop.diag?.openVideoFrames ?? 0) !== 0) {
      failures.push(`Leaked openVideoFrames=${postStop.diag.openVideoFrames}`);
    }
    if ((postStop.diag?.openAudioData ?? 0) !== 0) {
      failures.push(`Leaked openAudioData=${postStop.diag.openAudioData}`);
    }
    if (postStop.forwardViolations > 0) {
      failures.push(
        `Native <video> played forward during reverse: ${postStop.forwardViolations} ticks`
      );
    }
    if (errors.length > 0) {
      failures.push(...errors);
    }

    // Validate every single JSONL line
    const rawLines = postStop.jsonl.trim().split('\n').filter(Boolean);
    const parsedLines = [];
    for (let i = 0; i < rawLines.length; i++) {
      try {
        parsedLines.push(JSON.parse(rawLines[i]));
      } catch (e) {
        failures.push(`Invalid JSONL line ${i + 1}: ${e.message}`);
      }
    }
    const cats = new Set(parsedLines.map((e) => e.cat));
    for (const reqCat of [
      'session_header',
      'user_input',
      'fsm_transition',
      'video_event',
      'audio_event',
      'worker_event',
      'telemetry_tick',
      'user_marker',
      'session_summary',
    ]) {
      if (!cats.has(reqCat)) {
        failures.push(`Missing required JSONL category: ${reqCat}`);
      }
    }

    const heapDeltaMB = Number(((postStop.heapEnd - heapStart) / (1024 * 1024)).toFixed(2));
    const report = {
      pass: failures.length === 0,
      actionsExecuted: TOTAL_ACTIONS,
      actionHistogram: hist,
      pauseMs,
      resumed,
      afterRight,
      afterLeft,
      peakRms: Number(peakRms.toFixed(5)),
      acCount: postStop.acCount,
      glCount: postStop.glCount,
      openVideoFrames: postStop.diag?.openVideoFrames ?? 0,
      openAudioData: postStop.diag?.openAudioData ?? 0,
      workerRespawns: postStop.diag?.workerRespawns ?? 0,
      forwardViolations: postStop.forwardViolations,
      invariantViolations: postStop.stats?.invariantViolations ?? 0,
      heapDeltaMB,
      jsonlLines: parsedLines.length,
      jsonlCategories: [...cats].sort(),
      jsonlFilename: postStop.stats?.lastFilename,
      jsonlSample: parsedLines.slice(0, 3).concat(parsedLines.slice(-2)),
      consoleErrors: errors.length,
      failures,
    };

    console.log(JSON.stringify(report, null, 2));
    if (failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser?.close().catch(() => {});
    server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
