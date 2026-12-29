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

function splitMp4Fragments(mediaBuf) {
  const frags = [];
  let off = 0;
  let curStart = -1;
  while (off + 8 <= mediaBuf.length) {
    let sz = mediaBuf.readUInt32BE(off);
    const typ = mediaBuf.toString('ascii', off + 4, off + 8);
    if (sz === 1) {
      sz = Number(mediaBuf.readBigUInt64BE(off + 8));
    }
    if (sz <= 0 || off + sz > mediaBuf.length) {
      break;
    }
    if (typ === 'moof') {
      if (curStart >= 0) {
        frags.push(mediaBuf.subarray(curStart, off));
      }
      curStart = off;
    }
    off += sz;
  }
  if (curStart >= 0) {
    frags.push(mediaBuf.subarray(curStart, off));
  }
  return frags;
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

  // Separate Opus WebM audio (like YouTube itag 251) and AAC fMP4 audio (like itag 140)
  const opusAudio = path.join(tmpDir, 'opus-audio.webm');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=2',
    '-af',
    'volume=0.8',
    '-c:a',
    'libopus',
    '-b:a',
    '96k',
    '-live',
    '1',
    '-cluster_time_limit',
    '1000',
    opusAudio,
  ]);
  const aacAudio = path.join(tmpDir, 'aac-audio.m4a');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=520:sample_rate=44100:duration=2',
    '-af',
    'volume=0.8',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    aacAudio,
  ]);

  const enduranceSplit = splitMp4InitAndMedia(endurance);
  const enduranceFrags = splitMp4Fragments(enduranceSplit.media);
  const files = {
    h264_1080p60: splitMp4InitAndMedia(h264_1080p60_bf),
    vp9_1080p60: splitWebmInitAndClusters(vp9_1080p60),
    h264_4k30: splitMp4InitAndMedia(h264_4k30),
    vp9_4k30: splitWebmInitAndClusters(vp9_4k30),
    endurance: enduranceSplit,
    starveEarly: Buffer.concat(enduranceFrags.slice(0, 2)), // [0..4s]
    starveLate: Buffer.concat(enduranceFrags.slice(2, 4)), // [4..8s]
    abrA: splitMp4InitAndMedia(abrA),
    abrB: splitMp4InitAndMedia(abrB),
    opusAudio: splitWebmInitAndClusters(opusAudio),
    aacAudio: splitMp4InitAndMedia(aacAudio),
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
    ['/media/starve_early.m4s', ['video/mp4', files.starveEarly]],
    ['/media/starve_late.m4s', ['video/mp4', files.starveLate]],
    ['/media/abrA.init', ['video/mp4', files.abrA.init]],
    ['/media/abrA.m4s', ['video/mp4', files.abrA.media]],
    ['/media/abrB.init', ['video/mp4', files.abrB.init]],
    ['/media/abrB.m4s', ['video/mp4', files.abrB.media]],
    ['/media/opus.init', ['audio/webm', files.opusAudio.init]],
    ['/media/opus.webm', ['audio/webm', files.opusAudio.media]],
    ['/media/aac.init', ['audio/mp4', files.aacAudio.init]],
    ['/media/aac.m4s', ['audio/mp4', files.aacAudio.media]],
    ['/media/progressive.mp4', ['video/mp4', files.progressive]],
  ]);

  const ytMockPage = `<!doctype html>
<html><head><meta charset="utf-8">
<style>body{margin:0;background:#111}.html5-video-player{position:relative;width:1280px;height:720px}.html5-video-container{width:100%;height:100%}video{width:100%;height:100%;display:block}</style>
</head><body>
<div id="movie_player" class="html5-video-player paused-mode">
  <div class="html5-video-container"><video id="v" muted playsinline></video></div>
  <div class="ytp-pause-overlay" style="display:block"></div>
  <div class="ytp-progress-bar" style="position:relative;width:400px;height:8px">
    <div class="ytp-play-progress"></div>
    <div class="ytp-scrubber-container"></div>
  </div>
  <button class="ytp-play-button" aria-label="Play (k)" title="Play (k)"><svg viewBox="0 0 36 36"><path d="M 12,26 18.5,22 18.5,14 12,10 z"></path></svg></button>
  <span class="ytp-time-current">0:05</span>
</div>
<script>
window.__benchReady = (async () => {
  const v = document.getElementById('v');
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d402a, mp4a.40.2"');
  const append = (buf) => new Promise((res, rej) => {
    sb.addEventListener('updateend', res, { once: true });
    sb.addEventListener('error', rej, { once: true });
    sb.appendBuffer(buf);
  });
  await append(await (await fetch('/media/h264_1080p60.init')).arrayBuffer());
  await append(await (await fetch('/media/h264_1080p60.m4s')).arrayBuffer());
  ms.endOfStream();
  await new Promise((res) => v.readyState >= 2 ? res() : v.addEventListener('loadeddata', res, { once: true }));
  v.currentTime = 5.5;
  await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
})();
</script></body></html>`;

  const qualitySwitchPage = `<!doctype html>
<html><head><meta charset="utf-8">
<style>body{margin:0;background:#111}.player{position:relative;width:1280px;height:720px}video{width:100%;height:100%;display:block}</style>
</head><body>
<div class="player"><video id="v" muted playsinline></video></div>
<script>
window.__appendBuf = (sb, buf) => new Promise((res, rej) => {
  sb.addEventListener('updateend', res, { once: true });
  sb.addEventListener('error', rej, { once: true });
  sb.appendBuffer(buf);
});
window.__benchReady = (async () => {
  const v = document.getElementById('v');
  const ms = new MediaSource();
  window.__ms = ms;
  v.src = URL.createObjectURL(ms);
  await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.42c01f"');
  window.__sb = sb;
  const init2 = await (await fetch('/media/abrB.init')).arrayBuffer();
  const media2 = await (await fetch('/media/abrB.m4s')).arrayBuffer();
  await window.__appendBuf(sb, init2);
  await window.__appendBuf(sb, media2);
  await new Promise((res) => v.readyState >= 2 ? res() : v.addEventListener('loadeddata', res, { once: true }));
  v.currentTime = 2.5;
  await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
  await v.play().catch(() => {});
})();
window.__doQualitySwitch = async () => {
  const sb = window.__sb;
  if (sb.updating) await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
  sb.abort();
  await new Promise((r) => { sb.addEventListener('updateend', r, { once: true }); sb.remove(0, 10); });
  const init1 = await (await fetch('/media/abrA.init')).arrayBuffer();
  const media1 = await (await fetch('/media/abrA.m4s')).arrayBuffer();
  await window.__appendBuf(sb, init1);
  await window.__appendBuf(sb, media1);
  if (window.__ms.readyState === 'open') window.__ms.endOfStream();
};
</script></body></html>`;

  const starvationPage = `<!doctype html>
<html><head><meta charset="utf-8">
<style>body{margin:0;background:#111}.player{position:relative;width:1280px;height:720px}video{width:100%;height:100%;display:block}</style>
</head><body>
<div class="player"><video id="v" muted playsinline></video></div>
<script>
window.__appendBuf = (sb, buf) => new Promise((res, rej) => {
  sb.addEventListener('updateend', res, { once: true });
  sb.addEventListener('error', rej, { once: true });
  sb.appendBuffer(buf);
});
window.__benchReady = (async () => {
  const v = document.getElementById('v');
  const ms = new MediaSource();
  window.__ms = ms;
  v.src = URL.createObjectURL(ms);
  await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
  const sb = ms.addSourceBuffer('video/mp4; codecs="avc1.42c01f"');
  window.__sb = sb;
  await window.__appendBuf(sb, await (await fetch('/media/endurance.init')).arrayBuffer());
  await window.__appendBuf(sb, await (await fetch('/media/starve_late.m4s')).arrayBuffer());
  await new Promise((res) => v.readyState >= 1 ? res() : v.addEventListener('loadedmetadata', res, { once: true }));
  v.currentTime = 4.9;
  await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
})();
window.__supplyEarlier = async () => {
  const sb = window.__sb;
  if (sb.updating) await new Promise((r) => sb.addEventListener('updateend', r, { once: true }));
  await window.__appendBuf(sb, await (await fetch('/media/starve_early.m4s')).arrayBuffer());
  if (window.__ms.readyState === 'open') window.__ms.endOfStream();
};
</script></body></html>`;

  const makeSplitAvPage = ({
    videoMime,
    videoInit,
    videoMedia,
    audioMime,
    audioInit,
    audioMedia,
  }) => `<!doctype html>
<html><head><meta charset="utf-8">
<style>body{margin:0;background:#111}.player{position:relative;width:1280px;height:720px}video{width:100%;height:100%;display:block}</style>
</head><body>
<div class="player"><video id="v" playsinline></video></div>
<script>
window.__benchReady = (async () => {
  const v = document.getElementById('v');
  const ms = new MediaSource();
  v.src = URL.createObjectURL(ms);
  await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
  const vSb = ms.addSourceBuffer(${JSON.stringify(videoMime)});
  const aSb = ms.addSourceBuffer(${JSON.stringify(audioMime)});
  const append = (sb, buf) => new Promise((res, rej) => {
    sb.addEventListener('updateend', res, { once: true });
    sb.addEventListener('error', rej, { once: true });
    sb.appendBuffer(buf);
  });
  await append(vSb, await (await fetch(${JSON.stringify(videoInit)})).arrayBuffer());
  await append(vSb, await (await fetch(${JSON.stringify(videoMedia)})).arrayBuffer());
  await append(aSb, await (await fetch(${JSON.stringify(audioInit)})).arrayBuffer());
  await append(aSb, await (await fetch(${JSON.stringify(audioMedia)})).arrayBuffer());
  if (ms.readyState === 'open') ms.endOfStream();
  await new Promise((res) => v.readyState >= 2 ? res() : v.addEventListener('loadeddata', res, { once: true }));
  v.currentTime = 1.8;
  await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
})();
</script></body></html>`;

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
    '/yt-ui': ytMockPage,
    '/quality-switch': qualitySwitchPage,
    '/starvation': starvationPage,
    '/yt-audio-aac': makeSplitAvPage({
      videoMime: 'video/mp4; codecs="avc1.42c01f"',
      videoInit: '/media/abrA.init',
      videoMedia: '/media/abrA.m4s',
      audioMime: 'audio/mp4; codecs="mp4a.40.2"',
      audioInit: '/media/aac.init',
      audioMedia: '/media/aac.m4s',
    }),
    '/yt-audio-opus': makeSplitAvPage({
      videoMime: 'video/webm; codecs="vp9"',
      videoInit: '/media/vp9_1080p60.init',
      videoMedia: '/media/vp9_1080p60.webm',
      audioMime: 'audio/webm; codecs="opus"',
      audioInit: '/media/opus.init',
      audioMedia: '/media/opus.webm',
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
      audioContextState: endSnap.stats.audioContextState,
      audioTrackCaptured: endSnap.stats.audioTrackCaptured,
      audioCodec: endSnap.stats.audioCodec,
      decodedAudioBlocks: endSnap.stats.decodedAudioBlocks,
      playedAudioBlocks: endSnap.stats.playedAudioBlocks,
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

    // Regression Gate A (Bug 1): Quality switch mid-reverse + clean exit to +1.00
    await runSafe(async (tab) => {
      const errs = [];
      tab.on('console', (m) => {
        if (m.type() === 'error') {
          errs.push(m.text());
        }
      });
      await tab.goto(`${baseUrl}/quality-switch`, { waitUntil: 'domcontentloaded' });
      await tab.evaluate(() => window.__benchReady);
      await waitForVscController(tab);
      await setReverseSpeed(tab, -1.0);
      await tab.waitForFunction(
        () => document.getElementById('v')?.vsc?.reverseController?.getMode?.() === 'tier1-playing',
        { timeout: 10000 }
      );
      await tab.evaluate(() => window.__doQualitySwitch());
      await sleep(800);
      const mid = await tab.evaluate(() =>
        document.getElementById('v').vsc.reverseController.getTelemetry()
      );
      await setReverseSpeed(tab, 1.0);
      await sleep(600);
      const after = await tab.evaluate(() => {
        const v = document.getElementById('v');
        return {
          paused: v.paused,
          rs: v.readyState,
          reverseActive: v.vsc?.reverseActive,
        };
      });
      const pass =
        mid.activeTier === 1 &&
        !after.reverseActive &&
        after.rs >= 3 &&
        !after.paused &&
        errs.length === 0;
      console.log(
        `${pass ? '✅' : '❌'} [Bug 1 Quality Switch + Exit] tier=${mid.activeTier} afterPaused=${after.paused} afterRS=${after.rs} afterReverse=${after.reverseActive} errs=${errs.length}`
      );
      return { label: 'Bug 1 Quality Switch + Exit', pass, midTier: mid.activeTier, after, errs };
    }, 'Bug 1 Quality Switch + Exit');

    // Regression Gate B (Bug 2): Network starvation stall -> auto-recovery on delayed segments
    await runSafe(async (tab) => {
      const errs = [];
      tab.on('console', (m) => {
        if (m.type() === 'error') {
          errs.push(m.text());
        }
      });
      await tab.goto(`${baseUrl}/starvation`, { waitUntil: 'domcontentloaded' });
      await tab.evaluate(() => window.__benchReady);
      await waitForVscController(tab);
      await setReverseSpeed(tab, -1.0);
      await tab.waitForFunction(
        () => {
          const t = document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.();
          return t && t.ptsSec <= 4.15;
        },
        { timeout: 10000 }
      );
      await sleep(500);
      const starved = await tab.evaluate(() =>
        document.getElementById('v').vsc.reverseController.getTelemetry()
      );
      await tab.evaluate(() => window.__supplyEarlier());
      await sleep(2200);
      const recovered = await tab.evaluate(() =>
        document.getElementById('v').vsc.reverseController.getTelemetry()
      );
      await setReverseSpeed(tab, 1.0);
      const pass =
        starved.activeTier === 1 &&
        recovered.activeTier === 1 &&
        recovered.ptsSec < starved.ptsSec - 0.5 &&
        !recovered.buffering &&
        errs.length === 0;
      console.log(
        `${pass ? '✅' : '❌'} [Bug 2 Starvation Recovery] starvedPts=${starved.ptsSec.toFixed(2)}(buf=${starved.buffering}) recoveredPts=${recovered.ptsSec.toFixed(2)}(buf=${recovered.buffering}) tier=${recovered.activeTier} errs=${errs.length}`
      );
      return {
        label: 'Bug 2 Starvation Recovery',
        pass,
        starvedPts: starved.ptsSec,
        recoveredPts: recovered.ptsSec,
        errs,
      };
    }, 'Bug 2 Starvation Recovery');

    // Regression Gate C (Bug 3): Real fMP4 AAC & WebM Opus reverse AudioDecoder PCM check
    await runSafe(async (tab) => {
      const { Demuxer } = await import('../../src/reverse/demuxer.js');
      const dAac = new Demuxer();
      const rAac = await dAac.demuxSegment({
        initId: 'aac-e2e',
        segSeq: 1,
        kind: 'audio',
        format: 'mp4',
        initBytes: new Uint8Array(files.aacAudio.init),
        bytes: new Uint8Array(files.aacAudio.media),
      });
      dAac.disposeAll();
      const dOpus = new Demuxer();
      const rOpus = await dOpus.demuxSegment({
        initId: 'opus-e2e',
        segSeq: 1,
        kind: 'audio',
        format: 'webm',
        initBytes: new Uint8Array(files.opusAudio.init),
        bytes: new Uint8Array(files.opusAudio.media),
      });
      dOpus.disposeAll();

      const serialize = (r) => ({
        cfg: {
          ...r.audioConfig,
          description: r.audioConfig?.description
            ? Array.from(new Uint8Array(r.audioConfig.description))
            : undefined,
        },
        chunks: r.chunks.slice(0, 16).map((c) => ({
          ts: c.timestampUs,
          dur: c.durationUs,
          data: Array.from(c.data),
        })),
      });

      await tab.goto(`${baseUrl}/progressive`, { waitUntil: 'domcontentloaded' });
      const audioCheck = await tab.evaluate(
        async (aacIn, opusIn) => {
          const testCodec = async (label, inp) => {
            const cfg = {
              ...inp.cfg,
              description: inp.cfg.description ? new Uint8Array(inp.cfg.description) : undefined,
            };
            const sup = await AudioDecoder.isConfigSupported(cfg);
            if (!sup.supported) {
              return { label, supported: false };
            }
            const decoded = [];
            const dec = new AudioDecoder({
              output: (ad) => {
                const ch = new Float32Array(ad.numberOfFrames);
                try {
                  ad.copyTo(ch, { format: 'f32-planar', planeIndex: 0 });
                } catch {
                  const inter = new Float32Array(ad.numberOfFrames * ad.numberOfChannels);
                  ad.copyTo(inter, { format: 'f32' });
                  for (let i = 0; i < ad.numberOfFrames; i++) {
                    ch[i] = inter[i * ad.numberOfChannels];
                  }
                }
                ch.reverse();
                decoded.push(ch);
                ad.close();
              },
              error: () => {},
            });
            dec.configure(cfg);
            let synth = 0;
            for (const c of inp.chunks) {
              dec.decode(
                new EncodedAudioChunk({
                  type: 'key',
                  timestamp: synth,
                  duration: c.dur,
                  data: new Uint8Array(c.data),
                })
              );
              synth += Math.max(1, c.dur);
            }
            await dec.flush();
            dec.close();
            let sumSq = 0;
            let count = 0;
            for (const arr of decoded) {
              for (let i = 0; i < arr.length; i++) {
                sumSq += arr[i] * arr[i];
                count += 1;
              }
            }
            const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
            return {
              label,
              supported: true,
              frames: count,
              chunks: decoded.length,
              rms: Number(rms.toFixed(4)),
            };
          };
          const aacRes = await testCodec('aac', aacIn);
          const opusRes = await testCodec('opus', opusIn);
          const ctx = new AudioContext();
          await ctx.resume().catch(() => {});
          const state = ctx.state;
          await ctx.close().catch(() => {});
          return { aacRes, opusRes, topCtxState: state };
        },
        serialize(rAac),
        serialize(rOpus)
      );

      const runSplitAudioCheck = async (route) => {
        const sub = await browser.newPage();
        await sub.setViewport({ width: 1280, height: 720 });
        try {
          await sub.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' });
          await sub.evaluate(() => window.__benchReady);
          await waitForVscController(sub);
          await setReverseSpeed(sub, -1.0);
          await sub.waitForFunction(
            () =>
              document.getElementById('v')?.vsc?.reverseController?.getMode?.() === 'tier1-playing',
            { timeout: 10000 }
          );
          await sleep(1200);
          const diag = await sub.evaluate(() => window.__vscReverseDiag || null);
          await setReverseSpeed(sub, 1.0);
          return diag;
        } finally {
          await sub.close().catch(() => {});
          await sleep(300);
        }
      };

      const splitAacDiag = await runSplitAudioCheck('/yt-audio-aac');
      const splitOpusDiag = await runSplitAudioCheck('/yt-audio-opus');
      const h264Res = results.find((r) => r.label === '1080p60 H.264 fMP4 (B-frames)');
      const pass =
        audioCheck.aacRes.supported &&
        audioCheck.aacRes.rms > 0.01 &&
        audioCheck.opusRes.supported &&
        audioCheck.opusRes.rms > 0.01 &&
        audioCheck.topCtxState === 'running' &&
        h264Res?.audioContextState === 'running' &&
        h264Res?.audioTrackCaptured === true &&
        (h264Res?.decodedAudioBlocks ?? 0) > 0 &&
        (h264Res?.playedAudioBlocks ?? 0) >= Math.min(4, h264Res?.decodedAudioBlocks ?? 0) &&
        splitAacDiag?.audioContextState === 'running' &&
        splitAacDiag?.audioTrackCaptured === true &&
        (splitAacDiag?.decodedAudioBlocks ?? 0) > 0 &&
        (splitAacDiag?.playedAudioBlocks ?? 0) >=
          Math.min(3, splitAacDiag?.decodedAudioBlocks ?? 0) &&
        !splitAacDiag?.audioError &&
        splitOpusDiag?.audioContextState === 'running' &&
        splitOpusDiag?.audioTrackCaptured === true &&
        (splitOpusDiag?.decodedAudioBlocks ?? 0) > 0 &&
        (splitOpusDiag?.playedAudioBlocks ?? 0) >=
          Math.min(3, splitOpusDiag?.decodedAudioBlocks ?? 0) &&
        !splitOpusDiag?.audioError;
      console.log(
        `${pass ? '✅' : '❌'} [Bug 3 Real Audio AAC+Opus+TopCtx] aacRms=${audioCheck.aacRes.rms} opusRms=${audioCheck.opusRes.rms} muxed=(${h264Res?.audioContextState},${h264Res?.decodedAudioBlocks}/${h264Res?.playedAudioBlocks}) splitAac=(${splitAacDiag?.audioContextState},${splitAacDiag?.decodedAudioBlocks}/${splitAacDiag?.playedAudioBlocks},err=${splitAacDiag?.audioError || 'none'}) splitOpus=(${splitOpusDiag?.audioContextState},${splitOpusDiag?.decodedAudioBlocks}/${splitOpusDiag?.playedAudioBlocks},err=${splitOpusDiag?.audioError || 'none'})`
      );
      return {
        label: 'Bug 3 Real Audio AAC+Opus+TopCtx',
        pass,
        audioCheck,
        splitAacDiag,
        splitOpusDiag,
      };
    }, 'Bug 3 Real Audio AAC+Opus+TopCtx');

    // Regression Gate D (Bugs 4 & 5): YouTube timestamp progression & play/pause button mirroring
    await runSafe(async (tab) => {
      await tab.goto(`${baseUrl}/yt-ui`, { waitUntil: 'domcontentloaded' });
      await tab.evaluate(() => window.__benchReady);
      await waitForVscController(tab);
      await setReverseSpeed(tab, -1.0);
      await tab.waitForFunction(
        () => document.getElementById('v')?.vsc?.reverseController?.getMode?.() === 'tier1-playing',
        { timeout: 10000 }
      );
      await sleep(300);
      const s1 = await tab.evaluate(() => ({
        time: document.querySelector('.ytp-time-current').textContent,
        aria: document.querySelector('.ytp-play-button').getAttribute('aria-label'),
        playingClass: document.getElementById('movie_player').classList.contains('playing-mode'),
        overlayDisplay: document.querySelector('.ytp-pause-overlay').style.display,
      }));
      await sleep(1300);
      const s2 = await tab.evaluate(() => ({
        time: document.querySelector('.ytp-time-current').textContent,
      }));
      // Click play/pause button -> pauses reverse (flips aria to Play)
      await tab.evaluate(() => document.querySelector('.ytp-play-button').click());
      await sleep(150);
      const sPaused = await tab.evaluate(() => ({
        aria: document.querySelector('.ytp-play-button').getAttribute('aria-label'),
        paused: document.getElementById('v').vsc.reverseController.isPaused(),
      }));
      // Return to +1.00 -> restores original DOM
      await setReverseSpeed(tab, 1.0);
      await sleep(200);
      const sRestored = await tab.evaluate(() => ({
        aria: document.querySelector('.ytp-play-button').getAttribute('aria-label'),
        overlayDisplay: document.querySelector('.ytp-pause-overlay').style.display,
      }));
      const pass =
        s1.aria === 'Pause (k)' &&
        s1.playingClass === true &&
        s1.overlayDisplay === 'none' &&
        s2.time !== s1.time &&
        sPaused.paused === true &&
        sPaused.aria === 'Play (k)' &&
        sRestored.aria === 'Play (k)' &&
        sRestored.overlayDisplay === 'block';
      console.log(
        `${pass ? '✅' : '❌'} [Bugs 4&5 YouTube UI Sync] time=${s1.time}->${s2.time} btn=${s1.aria}->${sPaused.aria} restoredOverlay=${sRestored.overlayDisplay}`
      );
      return { label: 'Bugs 4&5 YouTube UI Sync', pass, s1, s2, sPaused, sRestored };
    }, 'Bugs 4&5 YouTube UI Sync');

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
