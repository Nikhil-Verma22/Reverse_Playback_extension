#!/usr/bin/env node
/**
 * Live YouTube probe & deterministic local YouTube-replica MSE torture suite
 * for negative (reverse) playback.
 *
 * Flags:
 *   --live       Explicitly attempt the live YouTube probe first (default behavior).
 *   --skip-live  Skip the live YouTube probe and run only the local torture suite.
 *
 * Exits non-zero if any local torture scenario fails (or if live YouTube plays
 * normally and fails a correctness assertion). If YouTube serves a datacenter
 * bot check, CAPTCHA, or login wall, probing stops immediately without retrying
 * and reports the live section as blocked.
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

const args = new Set(process.argv.slice(2));
const RUN_LIVE = !args.has('--skip-live');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const YT_PAUSE_PATH = 'M 12,26 16,26 16,10 12,10 z M 21,26 25,26 25,10 21,10 z';

function ffmpeg(ffArgs) {
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...ffArgs], {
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

function splitWebmInitAndClusters(filePath) {
  const buf = fs.readFileSync(filePath);
  const marker = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
  const cIdx = buf.indexOf(marker);
  if (cIdx < 0) {
    throw new Error(`WebM Cluster not found in ${filePath}`);
  }
  const clusters = [];
  let cur = cIdx;
  while (cur < buf.length) {
    const next = buf.indexOf(marker, cur + 4);
    if (next < 0) {
      clusters.push(buf.subarray(cur));
      break;
    }
    clusters.push(buf.subarray(cur, next));
    cur = next;
  }
  return { init: buf.subarray(0, cIdx), media: buf.subarray(cIdx), clusters };
}

function detectAv1Mime(initBuf) {
  const idx = initBuf.indexOf(Buffer.from('av1C', 'ascii'));
  if (idx >= 0 && idx + 7 < initBuf.length) {
    const b1 = initBuf[idx + 5];
    const b2 = initBuf[idx + 6];
    const profile = (b1 >> 5) & 0x07;
    const level = b1 & 0x1f;
    const tier = (b2 & 0x80) !== 0 ? 'H' : 'M';
    const highBitdepth = (b2 & 0x40) !== 0;
    const twelveBit = (b2 & 0x20) !== 0;
    const bitDepth = highBitdepth ? (twelveBit ? '12' : '10') : '08';
    const lvlStr = String(level).padStart(2, '0');
    return `video/mp4; codecs="av01.${profile}.${lvlStr}${tier}.${bitDepth}"`;
  }
  return 'video/mp4; codecs="av01.0.08M.08"';
}

function detectAvcMime(initBuf) {
  const idx = initBuf.indexOf(Buffer.from('avcC', 'ascii'));
  if (idx >= 0 && idx + 7 < initBuf.length) {
    const profile = initBuf[idx + 5].toString(16).padStart(2, '0');
    const compat = initBuf[idx + 6].toString(16).padStart(2, '0');
    const level = initBuf[idx + 7].toString(16).padStart(2, '0');
    return `video/mp4; codecs="avc1.${profile}${compat}${level}"`;
  }
  return 'video/mp4; codecs="avc1.42c028"';
}

function generateFixtures(tmpDir) {
  const t0 = Date.now();
  console.log(`Generating MSE torture fixtures in ${tmpDir}...`);

  // 1. 1080p30 H.264 fMP4 (12s, 1s GOPs, B-frames)
  const h264_1080 = path.join(tmpDir, 'h264-1080p30.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1920x1080:rate=30:duration=12',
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
    h264_1080,
  ]);

  // 2. 720p30 H.264 fMP4 (12s, 1s GOPs, matching main profile for same-SB resolution switch)
  const h264_720 = path.join(tmpDir, 'h264-720p30.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1280x720:rate=30:duration=12',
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
    h264_720,
  ]);

  // 3. Separate AAC fMP4 audio (12s, 48kHz, fragmented ~1s)
  const aac = path.join(tmpDir, 'aac-audio.m4a');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=12',
    '-af',
    'volume=0.7',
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

  // 4. 720p30 VP9 WebM (6s, 1s GOPs) + Opus WebM (6s)
  const vp9 = path.join(tmpDir, 'vp9-720p30.webm');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1280x720:rate=30:duration=6',
    '-c:v',
    'libvpx-vp9',
    '-deadline',
    'realtime',
    '-cpu-used',
    '8',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-keyint_min',
    '30',
    '-b:v',
    '1500k',
    '-live',
    '1',
    '-cluster_time_limit',
    '1000',
    vp9,
  ]);

  const opus = path.join(tmpDir, 'opus-audio.webm');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=520:sample_rate=48000:duration=6',
    '-af',
    'volume=0.7',
    '-c:a',
    'libopus',
    '-b:a',
    '96k',
    '-live',
    '1',
    '-cluster_time_limit',
    '1000',
    opus,
  ]);

  // 5. 1080p30 AV1 fMP4 (4s, 1s GOPs, fast SVT-AV1 preset 12)
  const av1 = path.join(tmpDir, 'av1-1080p30.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=1920x1080:rate=30:duration=4',
    '-c:v',
    'libsvtav1',
    '-preset',
    '12',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '30',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    av1,
  ]);

  // 6. High-bitrate 60s CBR fMP4 (~114 MiB via nal-hrd filler) so 48 MiB pre-handshake
  //    ring buffer definitely evicts early history and forces >= 4 backward prefetch cycles.
  const exhaust = path.join(tmpDir, 'exhaust-cbr.mp4');
  ffmpeg([
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=320x180:rate=30:duration=60',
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
    '-b:v',
    '16M',
    '-minrate',
    '16M',
    '-maxrate',
    '16M',
    '-bufsize',
    '16M',
    '-x264-params',
    'nal-hrd=cbr:filler=1',
    '-movflags',
    'empty_moov+default_base_moof+frag_keyframe',
    exhaust,
  ]);

  const h264_1080Split = splitMp4InitAndMedia(h264_1080);
  const h264_720Split = splitMp4InitAndMedia(h264_720);
  const aacSplit = splitMp4InitAndMedia(aac);
  const vp9Split = splitWebmInitAndClusters(vp9);
  const opusSplit = splitWebmInitAndClusters(opus);
  const av1Split = splitMp4InitAndMedia(av1);
  const exhaustSplit = splitMp4InitAndMedia(exhaust);

  const fixtures = {
    h264_1080: {
      ...h264_1080Split,
      frags: splitMp4Fragments(h264_1080Split.media),
      mime: detectAvcMime(h264_1080Split.init),
    },
    h264_720: {
      ...h264_720Split,
      frags: splitMp4Fragments(h264_720Split.media),
      mime: detectAvcMime(h264_720Split.init),
    },
    aac: {
      ...aacSplit,
      frags: splitMp4Fragments(aacSplit.media),
      mime: 'audio/mp4; codecs="mp4a.40.2"',
    },
    vp9: {
      ...vp9Split,
      mime: 'video/webm; codecs="vp9"',
    },
    opus: {
      ...opusSplit,
      mime: 'audio/webm; codecs="opus"',
    },
    av1: {
      ...av1Split,
      frags: splitMp4Fragments(av1Split.media),
      mime: detectAv1Mime(av1Split.init),
    },
    exhaust: {
      ...exhaustSplit,
      frags: splitMp4Fragments(exhaustSplit.media),
      mime: detectAvcMime(exhaustSplit.init),
    },
  };

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(
    `Fixtures ready in ${elapsed}s | h264_1080=${fixtures.h264_1080.frags.length} frags (${fixtures.h264_1080.mime}) | h264_720=${fixtures.h264_720.frags.length} frags (${fixtures.h264_720.mime}) | vp9=${fixtures.vp9.clusters.length} clusters | av1=${fixtures.av1.frags.length} frags (${fixtures.av1.mime}) | aac=${fixtures.aac.frags.length} frags | exhaust=${fixtures.exhaust.frags.length} frags (${(fixtures.exhaust.media.length / 1048576).toFixed(1)} MiB)`
  );
  return fixtures;
}

function buildYouTubeReplicaHtml(fixtures, mode) {
  const cfg = {
    mode,
    h264_1080Mime: fixtures.h264_1080.mime,
    h264_720Mime: fixtures.h264_720.mime,
    h264_1080Count: fixtures.h264_1080.frags.length,
    h264_720Count: fixtures.h264_720.frags.length,
    aacMime: fixtures.aac.mime,
    aacCount: fixtures.aac.frags.length,
    vp9Mime: fixtures.vp9.mime,
    opusMime: fixtures.opus.mime,
    av1Mime: fixtures.av1.mime,
    exhaustMime: fixtures.exhaust.mime,
    exhaustCount: fixtures.exhaust.frags.length,
  };

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>YouTube Replica (${mode})</title>
<style>
  body { margin: 0; background: #0f0f0f; color: #fff; font-family: sans-serif; }
  .html5-video-player {
    position: relative;
    width: 1280px;
    height: 720px;
    overflow: hidden;
    background: #000;
  }
  .html5-video-container {
    position: relative;
    width: 100%;
    height: 100%;
    z-index: 0;
  }
  video {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: contain;
  }
  .ytp-pause-overlay {
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.25);
    z-index: 15;
    pointer-events: none;
    display: block;
  }
  .ytp-caption-window-container {
    position: absolute;
    left: 50%;
    bottom: 92px;
    transform: translateX(-50%);
    z-index: 40;
    padding: 6px 14px;
    background: rgba(8, 8, 8, 0.8);
    color: #fff;
    font-size: 16px;
    cursor: pointer;
  }
  .ytp-settings-menu {
    position: absolute;
    right: 24px;
    bottom: 66px;
    z-index: 60;
    background: rgba(28, 28, 28, 0.95);
    border-radius: 8px;
    padding: 8px;
    width: 180px;
  }
  .ytp-menuitem {
    display: block;
    width: 100%;
    text-align: left;
    background: transparent;
    color: #fff;
    border: 0;
    padding: 8px 10px;
    cursor: pointer;
  }
  .ytp-chrome-bottom {
    position: absolute;
    left: 12px;
    right: 12px;
    bottom: 0;
    height: 54px;
    z-index: 50;
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.85));
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    padding-bottom: 6px;
  }
  .ytp-progress-bar-container {
    position: relative;
    width: 100%;
    height: 16px;
    cursor: pointer;
    display: flex;
    align-items: center;
  }
  .ytp-progress-bar {
    position: relative;
    width: 100%;
    height: 5px;
    background: rgba(255, 255, 255, 0.25);
  }
  .ytp-play-progress {
    position: absolute;
    inset: 0;
    background: #f00;
    transform-origin: 0 50%;
    transform: scaleX(0);
  }
  .ytp-scrubber-container {
    position: absolute;
    left: -6px;
    top: -4px;
    width: 13px;
    height: 13px;
    border-radius: 50%;
    background: #f00;
    transform: translateX(0px);
    pointer-events: none;
  }
  .ytp-chrome-controls {
    display: flex;
    align-items: center;
    gap: 12px;
    height: 36px;
  }
  .ytp-play-button {
    width: 36px;
    height: 36px;
    background: transparent;
    border: 0;
    color: #fff;
    cursor: pointer;
    padding: 0;
  }
  .ytp-time-display {
    font-size: 13px;
    user-select: none;
  }
</style>
</head>
<body>
<div id="movie_player" class="html5-video-player playing-mode">
  <div class="html5-video-container">
    <video id="v" playsinline></video>
  </div>
  <div class="ytp-pause-overlay" style="display:block"></div>
  <div class="ytp-caption-window-container" id="caption-box">Sample Caption Line</div>
  <div class="ytp-settings-menu" id="settings-menu">
    <button type="button" class="ytp-menuitem" id="settings-item-1080">1080p HD</button>
    <button type="button" class="ytp-menuitem" id="settings-item-720">720p</button>
  </div>
  <div class="ytp-chrome-bottom">
    <div class="ytp-progress-bar-container">
      <div class="ytp-progress-bar">
        <div class="ytp-play-progress"></div>
        <div class="ytp-scrubber-container"></div>
      </div>
    </div>
    <div class="ytp-chrome-controls">
      <button type="button" class="ytp-play-button" aria-label="Pause (k)" title="Pause (k)" data-title-no-tooltip="Pause (k)">
        <svg viewBox="0 0 36 36" width="36" height="36"><path fill="#fff" d="${YT_PAUSE_PATH}"></path></svg>
      </button>
      <div class="ytp-time-display">
        <span class="ytp-time-current">0:00</span>
        <span> / </span>
        <span class="ytp-time-duration">0:12</span>
      </div>
    </div>
  </div>
</div>
<script>
(() => {
  const CFG = ${JSON.stringify(cfg)};
  const v = document.getElementById('v');
  window.__settingsClicks = 0;
  window.__captionClicks = 0;
  document.getElementById('settings-item-1080').addEventListener('click', () => {
    window.__settingsClicks += 1;
  });
  document.getElementById('caption-box').addEventListener('click', () => {
    window.__captionClicks += 1;
  });

  // Track currentTime seeks made externally (for single-flight nudge verification)
  window.__seekLog = [];
  window.__inFlightSeeks = 0;
  window.__maxConcurrentSeeks = 0;
  const origDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  Object.defineProperty(v, 'currentTime', {
    configurable: true,
    enumerable: true,
    get() {
      return origDesc.get.call(this);
    },
    set(val) {
      const entry = { ts: performance.now(), to: val, from: origDesc.get.call(this), settled: false };
      window.__seekLog.push(entry);
      if (this.seeking) {
        window.__inFlightSeeks += 1;
      } else {
        window.__inFlightSeeks = 1;
      }
      if (window.__inFlightSeeks > window.__maxConcurrentSeeks) {
        window.__maxConcurrentSeeks = window.__inFlightSeeks;
      }
      const onSeeked = () => {
        entry.settled = true;
        window.__inFlightSeeks = Math.max(0, window.__inFlightSeeks - 1);
      };
      this.addEventListener('seeked', onSeeked, { once: true });
      return origDesc.set.call(this, val);
    },
  });

  const waitUpdateEnd = (sb) =>
    sb.updating
      ? new Promise((res, rej) => {
          sb.addEventListener('updateend', res, { once: true });
          sb.addEventListener('error', rej, { once: true });
        })
      : Promise.resolve();

  const append = async (sb, buf) => {
    await waitUpdateEnd(sb);
    await new Promise((res, rej) => {
      sb.addEventListener('updateend', res, { once: true });
      sb.addEventListener('error', rej, { once: true });
      sb.appendBuffer(buf);
    });
  };

  const removeRange = async (sb, start, end) => {
    await waitUpdateEnd(sb);
    await new Promise((res, rej) => {
      sb.addEventListener('updateend', res, { once: true });
      sb.addEventListener('error', rej, { once: true });
      sb.remove(start, end);
    });
  };

  const fetchBuf = async (url) => {
    const r = await fetch(url);
    if (!r.ok) {
      throw new Error('HTTP ' + r.status + ' for ' + url);
    }
    return r.arrayBuffer();
  };

  window.__mseState = {
    ms: null,
    vSb: null,
    aSb: null,
    loadedVideoSecs: new Set(),
    loadedAudioSecs: new Set(),
    totalVideoBytesAppended: 0,
    prefetchFetchCount: 0,
    fetchErrors: 0,
    pendingRangeFetch: false,
  };

  async function initYtReplica() {
    const ms = new MediaSource();
    window.__mseState.ms = ms;
    v.src = URL.createObjectURL(ms);
    await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
    const vSb = ms.addSourceBuffer(CFG.h264_1080Mime);
    const aSb = ms.addSourceBuffer(CFG.aacMime);
    window.__mseState.vSb = vSb;
    window.__mseState.aSb = aSb;

    const vInit = await fetchBuf('/media/h264_1080.init');
    const aInit = await fetchBuf('/media/aac.init');
    await append(vSb, vInit);
    await append(aSb, aInit);
    window.__mseState.totalVideoBytesAppended += vInit.byteLength;

    for (let i = 0; i < CFG.h264_1080Count; i++) {
      const b = await fetchBuf('/seg/h264_1080/' + i + '.m4s');
      await append(vSb, b);
      window.__mseState.loadedVideoSecs.add(i);
      window.__mseState.totalVideoBytesAppended += b.byteLength;
    }
    for (let i = 0; i < CFG.aacCount; i++) {
      const b = await fetchBuf('/seg/aac/' + i + '.m4s');
      await append(aSb, b);
      window.__mseState.loadedAudioSecs.add(i);
    }
    if (CFG.mode !== 'switch' && ms.readyState === 'open') {
      ms.endOfStream();
    }
    await new Promise((res) =>
      v.readyState >= 2 ? res() : v.addEventListener('loadeddata', res, { once: true })
    );
    origDesc.set.call(v, 10.5);
    await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
    v.muted = false;
    v.volume = 0.8;
    await v.play().catch(() => {});
  }

  async function initNetworkChaos() {
    const ms = new MediaSource();
    window.__mseState.ms = ms;
    v.src = URL.createObjectURL(ms);
    await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
    ms.duration = CFG.h264_1080Count;
    const vSb = ms.addSourceBuffer(CFG.h264_1080Mime);
    const aSb = ms.addSourceBuffer(CFG.aacMime);
    window.__mseState.vSb = vSb;
    window.__mseState.aSb = aSb;

    await append(vSb, await fetchBuf('/media/h264_1080.init'));
    await append(aSb, await fetchBuf('/media/aac.init'));

    // Initially buffer only [8..12s] so entering reverse at 11.5s immediately needs earlier segments
    for (let i = 8; i < CFG.h264_1080Count; i++) {
      await append(vSb, await fetchBuf('/seg/h264_1080/' + i + '.m4s'));
      window.__mseState.loadedVideoSecs.add(i);
    }
    for (let i = 8; i < CFG.aacCount; i++) {
      await append(aSb, await fetchBuf('/seg/aac/' + i + '.m4s'));
      window.__mseState.loadedAudioSecs.add(i);
    }
    await new Promise((res) =>
      v.readyState >= 1 ? res() : v.addEventListener('loadedmetadata', res, { once: true })
    );
    origDesc.set.call(v, 11.2);
    await new Promise((res) => {
      let needSeeked = v.seeking;
      let needData = v.readyState < 2;
      const done = () => {
        if (!needSeeked && !needData) {
          res();
        }
      };
      if (needSeeked) {
        v.addEventListener(
          'seeked',
          () => {
            needSeeked = false;
            done();
          },
          { once: true }
        );
      }
      if (needData) {
        v.addEventListener(
          'loadeddata',
          () => {
            needData = false;
            done();
          },
          { once: true }
        );
      }
      done();
    });
    v.muted = true;
    await v.play().catch(() => {});

    let activeFetch = null;
    const fetchAround = async (targetSec) => {
      if (activeFetch) {
        return activeFetch;
      }
      const start = Math.max(0, Math.floor(targetSec));
      const end = Math.min(CFG.h264_1080Count - 1, start + 3);
      activeFetch = (async () => {
        window.__mseState.pendingRangeFetch = true;
        try {
          for (let i = start; i <= end; i++) {
            if (!window.__mseState.loadedVideoSecs.has(i)) {
              const b = await fetchBuf('/seg/h264_1080/' + i + '.m4s');
              await append(vSb, b);
              window.__mseState.loadedVideoSecs.add(i);
              window.__mseState.prefetchFetchCount += 1;
            }
            if (i < CFG.aacCount && !window.__mseState.loadedAudioSecs.has(i)) {
              const ab = await fetchBuf('/seg/aac/' + i + '.m4s');
              await append(aSb, ab);
              window.__mseState.loadedAudioSecs.add(i);
            }
          }
          if (window.__mseState.loadedVideoSecs.size >= CFG.h264_1080Count && ms.readyState === 'open') {
            ms.endOfStream();
          }
        } catch {
          window.__mseState.fetchErrors += 1;
        } finally {
          window.__mseState.pendingRangeFetch = false;
          activeFetch = null;
        }
      })();
      return activeFetch;
    };

    v.addEventListener('seeking', () => {
      fetchAround(origDesc.get.call(v));
    });
    window.__retryNetworkFetch = async () => {
      // Simulate YouTube ABR retry once network returns
      for (let i = Math.floor(origDesc.get.call(v)); i < CFG.h264_1080Count; i++) {
        if (i >= 0 && !window.__mseState.loadedVideoSecs.has(i)) {
          await fetchAround(i);
        }
      }
      for (let i = 7; i >= 0; i--) {
        if (!window.__mseState.loadedVideoSecs.has(i)) {
          await fetchAround(Math.max(0, i - 2));
        }
      }
    };
  }

  async function initHistoryExhaustion() {
    const ms = new MediaSource();
    window.__mseState.ms = ms;
    v.src = URL.createObjectURL(ms);
    await new Promise((res) => ms.addEventListener('sourceopen', res, { once: true }));
    ms.duration = CFG.exhaustCount;
    const vSb = ms.addSourceBuffer(CFG.exhaustMime);
    window.__mseState.vSb = vSb;

    const initBuf = await fetchBuf('/media/exhaust.init');
    await append(vSb, initBuf);
    window.__mseState.totalVideoBytesAppended += initBuf.byteLength;

    // Stream all 48s (~90 MiB) forward while evicting old ranges from SourceBuffer
    // so mse-tap-main.js's 32 MiB pre-handshake ring buffer definitely evicts early history!
    for (let i = 0; i < CFG.exhaustCount; i++) {
      const b = await fetchBuf('/seg/exhaust/' + i + '.m4s');
      await append(vSb, b);
      window.__mseState.totalVideoBytesAppended += b.byteLength;
      if (i > 12 && i % 4 === 0) {
        await removeRange(vSb, 0, i - 10);
      }
    }
    const sbLoaded = new Set();
    for (let i = Math.max(0, CFG.exhaustCount - 11); i < CFG.exhaustCount; i++) {
      sbLoaded.add(i);
    }
    window.__mseState.loadedVideoSecs = sbLoaded;

    await new Promise((res) =>
      v.readyState >= 2 ? res() : v.addEventListener('loadeddata', res, { once: true })
    );
    origDesc.set.call(v, CFG.exhaustCount - 0.5);
    await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
    v.muted = true;
    await v.play().catch(() => {});

    let fetching = false;
    window.__exhaustPrefetchCycles = [];
    v.addEventListener('seeking', async () => {
      if (fetching) {
        return;
      }
      const target = Math.max(0, Math.floor(origDesc.get.call(v)));
      const end = Math.min(CFG.exhaustCount - 1, target + 7);
      let needAny = false;
      for (let i = target; i <= end; i++) {
        if (!window.__mseState.loadedVideoSecs.has(i)) {
          needAny = true;
          break;
        }
      }
      if (!needAny) {
        return;
      }
      fetching = true;
      window.__exhaustPrefetchCycles.push({ target, end, ts: performance.now() });
      try {
        for (let i = target; i <= end; i++) {
          if (!window.__mseState.loadedVideoSecs.has(i)) {
            const b = await fetchBuf('/seg/exhaust/' + i + '.m4s');
            await append(vSb, b);
            window.__mseState.loadedVideoSecs.add(i);
          }
        }
        if (window.__mseState.loadedVideoSecs.has(0) && ms.readyState === 'open') {
          ms.endOfStream();
        }
      } finally {
        fetching = false;
      }
    });
  }

  // Quality/codec switch helpers exposed on window
  window.__switchResolutionH264 = async (which) => {
    const sb = window.__mseState.vSb;
    const ms = window.__mseState.ms;
    if (sb.updating) {
      await waitUpdateEnd(sb);
    }
    if (ms.readyState === 'open') {
      sb.abort();
    }
    await removeRange(sb, 0, 30);
    const prefix = which === '720' ? 'h264_720' : 'h264_1080';
    await append(sb, await fetchBuf('/media/' + prefix + '.init'));
    await append(sb, await fetchBuf('/media/' + prefix + '.m4s'));
  };

  window.__switchCodecChangeType = async (codec) => {
    const sb = window.__mseState.vSb;
    const ms = window.__mseState.ms;
    if (typeof sb.changeType !== 'function') {
      return { supported: false };
    }
    const targetMime =
      codec === 'vp9' ? CFG.vp9Mime : codec === 'av1' ? CFG.av1Mime : CFG.h264_1080Mime;
    const initUrl =
      codec === 'vp9'
        ? '/media/vp9.init'
        : codec === 'av1'
          ? '/media/av1.init'
          : '/media/h264_1080.init';
    const mediaUrl =
      codec === 'vp9'
        ? '/media/vp9.webm'
        : codec === 'av1'
          ? '/media/av1.m4s'
          : '/media/h264_1080.m4s';
    if (sb.updating) {
      await waitUpdateEnd(sb);
    }
    if (ms.readyState === 'open') {
      sb.abort();
    }
    await removeRange(sb, 0, 30);
    sb.changeType(targetMime);
    await append(sb, await fetchBuf(initUrl));
    await append(sb, await fetchBuf(mediaUrl));
    return { supported: true };
  };

  window.__switchCodecReplaceSb = async (codec) => {
    const ms = window.__mseState.ms;
    const oldSb = window.__mseState.vSb;
    if (oldSb) {
      if (oldSb.updating) {
        await waitUpdateEnd(oldSb);
      }
      if (ms.readyState === 'open') {
        oldSb.abort();
      }
      ms.removeSourceBuffer(oldSb);
    }
    const targetMime =
      codec === 'vp9' ? CFG.vp9Mime : codec === 'av1' ? CFG.av1Mime : CFG.h264_1080Mime;
    const initUrl =
      codec === 'vp9'
        ? '/media/vp9.init'
        : codec === 'av1'
          ? '/media/av1.init'
          : '/media/h264_1080.init';
    const mediaUrl =
      codec === 'vp9'
        ? '/media/vp9.webm'
        : codec === 'av1'
          ? '/media/av1.m4s'
          : '/media/h264_1080.m4s';
    const newSb = ms.addSourceBuffer(targetMime);
    window.__mseState.vSb = newSb;
    await append(newSb, await fetchBuf(initUrl));
    await append(newSb, await fetchBuf(mediaUrl));
  };

  window.__replaceMediaSource = async () => {
    const ms2 = new MediaSource();
    window.__mseState.ms = ms2;
    v.src = URL.createObjectURL(ms2);
    await new Promise((res) => ms2.addEventListener('sourceopen', res, { once: true }));
    const vSb = ms2.addSourceBuffer(CFG.h264_720Mime);
    const aSb = ms2.addSourceBuffer(CFG.aacMime);
    window.__mseState.vSb = vSb;
    window.__mseState.aSb = aSb;
    await append(vSb, await fetchBuf('/media/h264_720.init'));
    await append(vSb, await fetchBuf('/media/h264_720.m4s'));
    await append(aSb, await fetchBuf('/media/aac.init'));
    await append(aSb, await fetchBuf('/media/aac.m4s'));
    if (ms2.readyState === 'open') {
      ms2.duration = 12.1;
    }
    await new Promise((res) =>
      v.readyState >= 2 ? res() : v.addEventListener('loadeddata', res, { once: true })
    );
    origDesc.set.call(v, 9.5);
    await new Promise((res) => v.addEventListener('seeked', res, { once: true }));
  };

  window.__tortureDone = false;
  window.__tortureReady = (
    CFG.mode === 'network-chaos'
      ? initNetworkChaos()
      : CFG.mode === 'exhaust'
        ? initHistoryExhaustion()
        : initYtReplica()
  ).then((res) => {
    window.__tortureDone = true;
    return res;
  });
})();
</script>
</body>
</html>`;
}

function startServer(fixtures) {
  const staticRoutes = new Map([
    ['/media/h264_1080.init', ['video/mp4', fixtures.h264_1080.init]],
    ['/media/h264_1080.m4s', ['video/mp4', fixtures.h264_1080.media]],
    ['/media/h264_720.init', ['video/mp4', fixtures.h264_720.init]],
    ['/media/h264_720.m4s', ['video/mp4', fixtures.h264_720.media]],
    ['/media/aac.init', ['audio/mp4', fixtures.aac.init]],
    ['/media/aac.m4s', ['audio/mp4', fixtures.aac.media]],
    ['/media/vp9.init', ['video/webm', fixtures.vp9.init]],
    ['/media/vp9.webm', ['video/webm', fixtures.vp9.media]],
    ['/media/opus.init', ['audio/webm', fixtures.opus.init]],
    ['/media/opus.webm', ['audio/webm', fixtures.opus.media]],
    ['/media/av1.init', ['video/mp4', fixtures.av1.init]],
    ['/media/av1.m4s', ['video/mp4', fixtures.av1.media]],
    ['/media/exhaust.init', ['video/mp4', fixtures.exhaust.init]],
  ]);

  const pages = new Map([
    ['/yt-replica', buildYouTubeReplicaHtml(fixtures, 'yt-replica')],
    ['/network-chaos', buildYouTubeReplicaHtml(fixtures, 'network-chaos')],
    ['/quality-codec-switch', buildYouTubeReplicaHtml(fixtures, 'switch')],
    ['/history-exhaustion', buildYouTubeReplicaHtml(fixtures, 'exhaust')],
  ]);

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url || '/').split('?')[0];
      if (pages.has(url)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(pages.get(url));
        return;
      }
      if (staticRoutes.has(url)) {
        const [ct, buf] = staticRoutes.get(url);
        res.writeHead(200, {
          'Content-Type': ct,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }
      const segMatch = /^\/seg\/(h264_1080|h264_720|aac|exhaust)\/(\d+)\.m4s$/.exec(url);
      if (segMatch) {
        const key = segMatch[1];
        const idx = Number(segMatch[2]);
        const frag = fixtures[key]?.frags?.[idx];
        if (!frag) {
          res.writeHead(404);
          res.end('segment not found');
          return;
        }
        const ct = key === 'aac' ? 'audio/mp4' : 'video/mp4';
        res.writeHead(200, {
          'Content-Type': ct,
          'Content-Length': frag.length,
          'Cache-Control': 'no-store',
        });
        res.end(frag);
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

async function resolveChromeExecutable() {
  try {
    const bundled = await puppeteer.executablePath();
    if (bundled && fs.existsSync(bundled)) {
      return undefined;
    }
  } catch {
    // Fallback to system google-chrome
  }
  return '/usr/bin/google-chrome';
}

async function waitForVscController(page, selector = '#v') {
  await page.waitForFunction(
    (sel) => Boolean(document.querySelector(sel)?.vsc),
    { timeout: 20000 },
    selector
  );
}

async function setSpeed(page, speed) {
  await page.evaluate((s) => {
    document.documentElement.dispatchEvent(
      new CustomEvent('VSC_MESSAGE', {
        detail: { type: 'VSC_SET_SPEED', payload: { speed: s } },
      })
    );
  }, speed);
}

function attachErrorCollectors(page, errors, { ignoreOfflineNetErrors = false } = {}) {
  const onConsole = (msg) => {
    if (msg.type() !== 'error') {
      return;
    }
    const text = msg.text();
    if (
      ignoreOfflineNetErrors &&
      /ERR_INTERNET_DISCONNECTED|Failed to load resource.*ERR_INTERNET_DISCONNECTED|Failed to fetch/i.test(
        text
      )
    ) {
      return;
    }
    errors.push(`console.error: ${text}`);
  };
  const onPageError = (err) => {
    errors.push(`pageerror: ${err.message}`);
  };
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  return () => {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
  };
}

async function getSnapshot(page) {
  return page.evaluate(() => {
    const v = document.getElementById('v');
    const rc = v?.vsc?.reverseController || null;
    const t = rc?.getTelemetry?.() || null;
    const shadowCtrl = v?.vsc?.div?.shadowRoot?.querySelector('#controller') || null;
    const playBtn = document.querySelector('.ytp-play-button');
    const playPath = playBtn?.querySelector('svg path');
    const progressEl = document.querySelector('.ytp-play-progress');
    const scrubberEl = document.querySelector('.ytp-scrubber-container');
    const timeEl = document.querySelector('.ytp-time-current');
    const pauseOverlay = document.querySelector('.ytp-pause-overlay');
    const player = document.getElementById('movie_player');
    return {
      reverseActive: Boolean(v?.vsc?.reverseActive),
      logicalSpeed: v?.vsc?.logicalSpeed ?? null,
      videoPaused: Boolean(v?.paused),
      videoRate: v?.playbackRate ?? null,
      videoCurrentTime: v?.currentTime ?? null,
      videoReadyState: v?.readyState ?? null,
      diag: window.__vscReverseDiag || null,
      telemetry: t,
      audioSourcesSize: rc?._audioSources?.size ?? 0,
      audioCtxState: rc?._audioCtx?.state ?? 'closed',
      canvasCount: document.querySelectorAll('.vsc-reverse-canvas').length,
      hasBufferingClass: Boolean(shadowCtrl?.classList?.contains('vsc-reverse-buffering')),
      hasReverseClass: Boolean(shadowCtrl?.classList?.contains('vsc-reverse')),
      hasPausedClass: Boolean(shadowCtrl?.classList?.contains('vsc-reverse-paused')),
      dataVscReverse: shadowCtrl?.getAttribute('data-vsc-reverse') ?? null,
      ytTimeText: timeEl?.textContent ?? null,
      ytProgressTransform: progressEl?.style?.transform ?? '',
      ytScrubberTransform: scrubberEl?.style?.transform ?? '',
      ytPlayAria: playBtn?.getAttribute('aria-label') ?? null,
      ytPlayTitle: playBtn?.getAttribute('title') ?? null,
      ytPlayPathD: playPath?.getAttribute('d') ?? null,
      ytPauseOverlayDisplay: pauseOverlay ? getComputedStyle(pauseOverlay).display : '',
      ytPlayingMode: Boolean(player?.classList?.contains('playing-mode')),
      ytPausedMode: Boolean(player?.classList?.contains('paused-mode')),
      seekLogLen: window.__seekLog?.length ?? 0,
      maxConcurrentSeeks: window.__maxConcurrentSeeks ?? 0,
    };
  });
}

async function waitForTier1(page, timeoutMs = 15000) {
  await page.waitForFunction(
    () => {
      const m = document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.()?.mode;
      return m === 'tier1-playing' || m === 'tier2-playing';
    },
    { timeout: timeoutMs }
  );
}

// ---------------------------------------------------------------------------
// 1. Live YouTube Probe
// ---------------------------------------------------------------------------
async function runLiveYouTubeProbe(browser) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const errors = [];
  const detach = attachErrorCollectors(page, errors);
  const details = { status: 'UNKNOWN', checks: {} };

  try {
    const url = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ'; // Big Buck Bunny (Blender open movie)
    console.log(`\n[LIVE-YT] Navigating to ${url}...`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);

    // Dismiss cookie/consent banner if present (never bypass login/CAPTCHA/bot check).
    const consentDismissed = await page.evaluate(() => {
      const btns = Array.from(document.querySelectorAll('button, ytd-button-renderer button'));
      for (const b of btns) {
        const txt = (b.innerText || b.getAttribute('aria-label') || '').trim();
        if (/^(Reject all|Accept all|I agree)$/i.test(txt)) {
          b.click();
          return txt;
        }
      }
      return null;
    });
    if (consentDismissed) {
      console.log(`[LIVE-YT] Dismissed cookie consent dialog via "${consentDismissed}"`);
      await sleep(2500);
    }

    // Immediately detect bot-check / CAPTCHA / login wall
    const gate = await page.evaluate(() => {
      const href = location.href;
      const bodyText = (document.body?.innerText || '').slice(0, 8000);
      const playerErr = (
        document.querySelector('.yt-player-error-message-renderer, #error-screen')?.innerText || ''
      ).trim();
      const combined = `${playerErr}\n${bodyText}`;
      const patterns = [
        /Sign in to confirm you.?re not a bot/i,
        /confirm you.?re not a bot/i,
        /not a robot/i,
        /unusual traffic/i,
        /captcha/i,
        /verify it.?s you/i,
      ];
      const matched = patterns.find((p) => p.test(combined));
      const loginRedirect = /accounts\.google\.com/i.test(href);
      const video = document.querySelector('video');
      return {
        href,
        title: document.title,
        loginRedirect,
        matched: matched ? matched.toString() : null,
        playerErr: playerErr.slice(0, 300),
        hasVideo: Boolean(video),
        readyState: video?.readyState ?? -1,
        duration: video?.duration ?? 0,
        src: (video?.currentSrc || video?.src || '').slice(0, 120),
      };
    });

    if (gate.loginRedirect || gate.matched) {
      details.status = 'BLOCKED_BOT_CHECK';
      details.gate = gate;
      console.log(
        `[LIVE-YT] BLOCKED by datacenter bot check / login wall (matched=${gate.matched || 'login-redirect'}, playerErr=${JSON.stringify(gate.playerErr)}). Stopping YouTube probing immediately.`
      );
      return details;
    }

    // Give player time to buffer real MSE media (no retries against bot-check).
    await sleep(4000);
    const readyCheck = await page.evaluate(() => {
      const v = document.querySelector('video');
      const errText = (
        document.querySelector('.yt-player-error-message-renderer, #error-screen')?.innerText || ''
      ).trim();
      return {
        readyState: v?.readyState ?? -1,
        duration: v?.duration ?? 0,
        currentTime: v?.currentTime ?? 0,
        paused: v?.paused ?? true,
        errText: errText.slice(0, 300),
        hasVsc: Boolean(v?.vsc),
        hasTap: Boolean(window.__vscMseTap),
      };
    });
    if (/confirm you.?re not a bot|sign in to confirm/i.test(readyCheck.errText)) {
      details.status = 'BLOCKED_BOT_CHECK';
      details.gate = readyCheck;
      console.log(
        `[LIVE-YT] BLOCKED by datacenter bot check after load: ${JSON.stringify(readyCheck.errText)}`
      );
      return details;
    }
    if (readyCheck.readyState < 2 || !readyCheck.duration) {
      details.status = 'UNPLAYABLE_IN_VM';
      details.readyCheck = readyCheck;
      console.log(`[LIVE-YT] Video not playable in VM: ${JSON.stringify(readyCheck)}`);
      return details;
    }

    // Video is genuinely playing! Run full live YouTube matrix.
    console.log(`[LIVE-YT] Video loaded! duration=${readyCheck.duration.toFixed(1)}s`);
    await page.evaluate(() => {
      const v = document.querySelector('video');
      if (v) {
        v.muted = false;
        v.currentTime = Math.min(25, Math.max(8, v.duration * 0.2));
        v.play().catch(() => {});
      }
    });
    await sleep(2500);

    // Step down via real S key to negative speed, then test -1.0, -1.5, -2.0
    for (let i = 0; i < 20; i++) {
      await page.keyboard.press('s');
      await sleep(60);
    }
    await sleep(1500);
    const diagS = await page.evaluate(() => window.__vscReverseDiag || null);
    details.checks.sKeyEnter = diagS;

    for (const spd of [-1.0, -1.5, -2.0]) {
      await setSpeed(page, spd);
      const pts = [];
      for (let i = 0; i < 4; i++) {
        await sleep(500);
        pts.push(await page.evaluate(() => window.__vscReverseDiag?.ptsSec ?? null));
      }
      const diag = await page.evaluate(() => window.__vscReverseDiag || null);
      details.checks[`speed_${spd}`] = { diag, pts };
    }

    // Pause/resume via .ytp-play-button
    await setSpeed(page, -1.0);
    await sleep(500);
    const beforePause = await page.evaluate(() => ({
      aria: document.querySelector('.ytp-play-button')?.getAttribute('aria-label'),
      mode: window.__vscReverseDiag?.mode,
    }));
    await page.click('.ytp-play-button');
    await sleep(300);
    const afterPause = await page.evaluate(() => ({
      aria: document.querySelector('.ytp-play-button')?.getAttribute('aria-label'),
      mode: window.__vscReverseDiag?.mode,
      videoPaused: document.querySelector('video')?.paused,
    }));
    await page.click('.ytp-play-button');
    await sleep(300);
    const afterResume = await page.evaluate(() => ({
      aria: document.querySelector('.ytp-play-button')?.getAttribute('aria-label'),
      mode: window.__vscReverseDiag?.mode,
      videoPaused: document.querySelector('video')?.paused,
    }));
    details.checks.playButtonToggle = { beforePause, afterPause, afterResume };

    // Progress bar click jump
    const barRect = await page.evaluate(() => {
      const r = document.querySelector('.ytp-progress-bar')?.getBoundingClientRect();
      return r ? { x: r.x, y: r.y, width: r.width, height: r.height } : null;
    });
    if (barRect && barRect.width > 0) {
      await page.mouse.click(barRect.x + barRect.width * 0.15, barRect.y + barRect.height / 2);
      await sleep(500);
      details.checks.progressBarJump = await page.evaluate(() => window.__vscReverseDiag || null);
    }

    // Theater toggle ('t') & resize alignment
    await page.keyboard.press('t');
    await sleep(400);
    details.checks.theaterAlignment = await page.evaluate(() => {
      const v = document.querySelector('video')?.getBoundingClientRect();
      const c = document.querySelector('.vsc-reverse-canvas')?.getBoundingClientRect();
      return { videoRect: v, canvasRect: c };
    });

    // Reset via R
    await page.keyboard.press('r');
    await sleep(500);
    details.checks.resetR = await page.evaluate(() => ({
      reverseActive: Boolean(document.querySelector('video')?.vsc?.reverseActive),
      diag: window.__vscReverseDiag || null,
    }));

    // Related video navigation teardown check
    const navFired = await page.evaluate(async () => {
      window.dispatchEvent(new Event('yt-navigate-finish'));
      return Boolean(document.querySelector('video')?.vsc?.reverseActive);
    });
    details.checks.navigateTeardown = { reverseActiveAfterNav: navFired };

    details.errors = errors;
    details.status = errors.length === 0 ? 'LIVE_PASS' : 'LIVE_FAIL';
    return details;
  } catch (err) {
    details.status = 'LIVE_ERROR';
    details.error = err.message;
    details.errors = errors;
    return details;
  } finally {
    detach();
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Scenario A: YouTube UI Sync & Hit-Testing
// ---------------------------------------------------------------------------
async function scenarioYtUiSync(browser, baseUrl) {
  const name = 'A. YouTube UI Sync & Hit-Testing';
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const errors = [];
  const detach = attachErrorCollectors(page, errors);
  const failures = [];
  const metrics = {};

  try {
    await page.goto(`${baseUrl}/yt-replica`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => window.__tortureReady);
    await waitForVscController(page);
    await sleep(300);

    const beforeEnter = await getSnapshot(page);
    metrics.beforeEnter = {
      videoPaused: beforeEnter.videoPaused,
      ytPlayAria: beforeEnter.ytPlayAria,
      ytPlayingMode: beforeEnter.ytPlayingMode,
      ytPlayPathD: beforeEnter.ytPlayPathD,
    };

    // Enter -1.0x while video is actively PLAYING forward
    await setSpeed(page, -1.0);
    await waitForTier1(page);
    await sleep(250);

    const snap0 = await getSnapshot(page);
    metrics.enterMode = snap0.telemetry?.mode;
    metrics.codec = snap0.telemetry?.codec;
    metrics.audioCaptured = snap0.telemetry?.audioTrackCaptured;
    metrics.audioCtxState = snap0.audioCtxState;
    metrics.ytPlayAriaWhileReversing = snap0.ytPlayAria;
    metrics.ytPlayPathWhileReversing = snap0.ytPlayPathD;
    metrics.pauseOverlayDisplay = snap0.ytPauseOverlayDisplay;

    if (snap0.ytPlayAria !== 'Pause (k)') {
      failures.push(
        `Expected play button aria-label "Pause (k)" while reversing, got "${snap0.ytPlayAria}"`
      );
    }
    if (snap0.ytPauseOverlayDisplay !== 'none') {
      failures.push(
        `Expected .ytp-pause-overlay display:none while reversing, got "${snap0.ytPauseOverlayDisplay}"`
      );
    }
    if (!snap0.videoPaused) {
      failures.push('Expected native <video> to be paused while reversing');
    }

    // Track backward timestamp/progress/scrubber movement over 2.4s
    const samples = [];
    for (let i = 0; i < 6; i++) {
      await sleep(400);
      samples.push(await getSnapshot(page));
    }
    const ptsList = samples.map((s) => Number((s.telemetry?.ptsSec ?? 0).toFixed(2)));
    const scaleXs = samples.map((s) => {
      const m = /scaleX\(([^)]+)\)/.exec(s.ytProgressTransform);
      return m ? Number(m[1]) : null;
    });
    const transXs = samples.map((s) => {
      const m = /translateX\(([^)px]+)px\)/.exec(s.ytScrubberTransform);
      return m ? Number(m[1]) : null;
    });
    const timeTexts = samples.map((s) => s.ytTimeText);
    metrics.ptsList = ptsList;
    metrics.scaleXs = scaleXs;
    metrics.transXs = transXs;
    metrics.timeTexts = timeTexts;
    metrics.playedAudioBlocks = samples[samples.length - 1].telemetry?.playedAudioBlocks ?? 0;

    if (ptsList[ptsList.length - 1] >= ptsList[0] - 0.1) {
      failures.push(`PTS did not progress backward: ${ptsList.join(' -> ')}`);
    }
    if (scaleXs.some((x) => x === null) || scaleXs[scaleXs.length - 1] >= scaleXs[0]) {
      failures.push(`.ytp-play-progress scaleX did not move backward: ${JSON.stringify(scaleXs)}`);
    }
    if (transXs.some((x) => x === null) || transXs[transXs.length - 1] >= transXs[0]) {
      failures.push(
        `.ytp-scrubber-container translateX did not move backward: ${JSON.stringify(transXs)}`
      );
    }
    if (new Set(timeTexts).size < 2) {
      failures.push(`.ytp-time-current did not update backward: ${JSON.stringify(timeTexts)}`);
    }

    // Hit-testing: ensure .vsc-reverse-canvas does NOT occlude YouTube UI overlays
    const hitTests = await page.evaluate(() => {
      const check = (sel) => {
        const el = document.querySelector(sel);
        if (!el) {
          return { sel, missing: true };
        }
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const occludedByCanvas = Boolean(hit?.classList?.contains('vsc-reverse-canvas'));
        const insideTarget = Boolean(hit && (hit === el || el.contains(hit)));
        return {
          sel,
          hitTag: hit?.tagName,
          hitClass: hit?.className,
          occludedByCanvas,
          insideTarget,
        };
      };
      return [
        check('.ytp-chrome-bottom'),
        check('.ytp-settings-menu'),
        check('#settings-item-1080'),
        check('.ytp-caption-window-container'),
      ];
    });
    metrics.hitTests = hitTests;
    for (const h of hitTests) {
      if (h.occludedByCanvas || !h.insideTarget) {
        failures.push(`Hit-test failed for ${h.sel}: ${JSON.stringify(h)}`);
      }
    }

    // Actually click settings menu item and caption box to verify pointer events work
    await page.click('#settings-item-1080');
    await page.click('#caption-box');
    const clickCounts = await page.evaluate(() => ({
      settings: window.__settingsClicks,
      caption: window.__captionClicks,
      mode: document.getElementById('v')?.vsc?.reverseController?.getMode?.(),
    }));
    metrics.clickCounts = clickCounts;
    if (clickCounts.settings < 1) {
      failures.push(`Settings menu click was swallowed! count=${clickCounts.settings}`);
    }

    // Click .ytp-play-button to PAUSE reverse (entered while playing forward!)
    await page.click('.ytp-play-button');
    await sleep(300);
    const pausedSnap = await getSnapshot(page);
    metrics.pausedSnap = {
      mode: pausedSnap.telemetry?.mode,
      videoPaused: pausedSnap.videoPaused,
      ytPlayAria: pausedSnap.ytPlayAria,
      ytPlayPathD: pausedSnap.ytPlayPathD,
      ytPausedMode: pausedSnap.ytPausedMode,
    };
    if (pausedSnap.telemetry?.mode !== 'tier1-paused') {
      failures.push(
        `Clicking .ytp-play-button did not pause reverse: mode=${pausedSnap.telemetry?.mode}`
      );
    }
    if (!pausedSnap.videoPaused) {
      failures.push('Clicking .ytp-play-button woke forward <video> playback!');
    }
    const playBtnState = await page.evaluate(() => {
      const btn = document.querySelector('.ytp-play-button');
      return {
        hasPausedClass: btn?.classList.contains('vsc-reverse-paused') ?? false,
        hasPlayingClass: btn?.classList.contains('vsc-reverse-playing') ?? false,
        hasOverlay: Boolean(btn?.querySelector('.vsc-yt-play-overlay')),
        pathD: btn?.querySelector('svg path')?.getAttribute('d') ?? null,
      };
    });
    metrics.pausedSnap.playBtnState = playBtnState;
    if (!playBtnState.hasPausedClass || playBtnState.hasPlayingClass || !playBtnState.hasOverlay) {
      failures.push(
        `Expected non-destructive .vsc-reverse-paused overlay when paused, got ${JSON.stringify(playBtnState)}`
      );
    }
    if (playBtnState.pathD !== YT_PAUSE_PATH) {
      failures.push(
        `BUG: .ytp-play-button SVG <path> was mutated! Expected original "${YT_PAUSE_PATH}", got "${playBtnState.pathD}"`
      );
    }

    // Click .ytp-play-button again to RESUME reverse (NOT forward!)
    await page.click('.ytp-play-button');
    await sleep(300);
    const resumedSnap = await getSnapshot(page);
    metrics.resumedSnap = {
      mode: resumedSnap.telemetry?.mode,
      videoPaused: resumedSnap.videoPaused,
      ytPlayAria: resumedSnap.ytPlayAria,
      ytPlayingMode: resumedSnap.ytPlayingMode,
    };
    if (resumedSnap.telemetry?.mode !== 'tier1-playing') {
      failures.push(
        `Second click on .ytp-play-button did not resume reverse: mode=${resumedSnap.telemetry?.mode}`
      );
    }
    if (!resumedSnap.videoPaused) {
      failures.push('Resuming reverse via .ytp-play-button woke forward <video> playback!');
    }

    // Click & drag progress bar
    const barRect = await page.evaluate(() => {
      const r = document.querySelector('.ytp-progress-bar').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
    const seekLogBeforeClick = (await getSnapshot(page)).seekLogLen;
    await page.mouse.click(barRect.x + barRect.width * 0.25, barRect.y + barRect.height / 2);
    await sleep(600);
    const afterClickSnap = await getSnapshot(page);
    metrics.afterBarClickPts = Number((afterClickSnap.telemetry?.ptsSec ?? -1).toFixed(2));
    metrics.barClickSeekEvents = afterClickSnap.seekLogLen - seekLogBeforeClick;
    if (Math.abs(afterClickSnap.telemetry?.ptsSec - 3.0) > 1.5) {
      failures.push(
        `Progress bar click to 25% (~3.0s) landed at ${afterClickSnap.telemetry?.ptsSec?.toFixed(2)}s`
      );
    }

    // Drag from 25% to 75%
    await page.mouse.move(barRect.x + barRect.width * 0.25, barRect.y + barRect.height / 2);
    await page.mouse.down();
    await page.mouse.move(barRect.x + barRect.width * 0.75, barRect.y + barRect.height / 2, {
      steps: 6,
    });
    await page.mouse.up();
    await sleep(600);
    const afterDragSnap = await getSnapshot(page);
    metrics.afterBarDragPts = Number((afterDragSnap.telemetry?.ptsSec ?? -1).toFixed(2));
    if (Math.abs(afterDragSnap.telemetry?.ptsSec - 9.0) > 2.0) {
      failures.push(
        `Progress bar drag to 75% (~9.0s) landed at ${afterDragSnap.telemetry?.ptsSec?.toFixed(2)}s`
      );
    }

    // Press R to exit to +1.0x
    await page.keyboard.press('r');
    await sleep(400);
    const exitSnap = await getSnapshot(page);
    metrics.exitSnap = {
      reverseActive: exitSnap.reverseActive,
      videoRate: exitSnap.videoRate,
      videoPaused: exitSnap.videoPaused,
      canvasCount: exitSnap.canvasCount,
      audioCtxState: exitSnap.audioCtxState,
      audioSourcesSize: exitSnap.audioSourcesSize,
      ytTimeText: exitSnap.ytTimeText,
    };
    if (exitSnap.reverseActive || exitSnap.canvasCount !== 0) {
      failures.push(
        `Clean exit via R failed: reverseActive=${exitSnap.reverseActive}, canvasCount=${exitSnap.canvasCount}`
      );
    }
    if (
      (exitSnap.audioCtxState !== 'closed' && exitSnap.audioCtxState !== 'suspended') ||
      exitSnap.audioSourcesSize !== 0
    ) {
      failures.push(
        `Ghost audio after R exit: state=${exitSnap.audioCtxState}, sources=${exitSnap.audioSourcesSize}`
      );
    }
    if (errors.length > 0) {
      failures.push(...errors);
    }

    return { name, pass: failures.length === 0, failures, metrics };
  } finally {
    detach();
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Scenario B: Network Chaos (CDP throttling + offline stall + recovery)
// ---------------------------------------------------------------------------
async function scenarioNetworkChaos(browser, baseUrl) {
  const name = 'B. Network Chaos (400kbps + 5s offline + 20Mbps recovery)';
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const errors = [];
  const detach = attachErrorCollectors(page, errors, { ignoreOfflineNetErrors: true });
  const failures = [];
  const metrics = {};
  const cdp = await page.createCDPSession();

  try {
    await page.goto(`${baseUrl}/network-chaos`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => window.__tortureReady);
    await waitForVscController(page);
    await sleep(250);

    // Start at -1.0x with buffered [8..12s]
    await setSpeed(page, -1.0);
    await waitForTier1(page);

    // Throttle to 400 kbps (50000 B/s)
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 150,
      downloadThroughput: 50000,
      uploadThroughput: 50000,
    });
    await sleep(400);

    // Immediately drop offline for 5s before earlier [0..7s] finishes fetching
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });

    let sawBuffering = false;
    let sawBufferingBadge = false;
    let maxPendingInFlight = 0;
    let nudgeCountWhileOffline = 0;
    const offlinePtsSamples = [];

    const offlineStart = Date.now();
    let prevPending = false;
    while (Date.now() - offlineStart < 5200) {
      const s = await getSnapshot(page);
      if (s.telemetry?.buffering || s.telemetry?.stallState === 'buffering') {
        sawBuffering = true;
      }
      if (s.hasBufferingClass) {
        sawBufferingBadge = true;
      }
      if (s.telemetry?.pendingNudge && !prevPending) {
        nudgeCountWhileOffline += 1;
      }
      prevPending = Boolean(s.telemetry?.pendingNudge);
      maxPendingInFlight = Math.max(maxPendingInFlight, s.maxConcurrentSeeks);
      offlinePtsSamples.push({
        t: Date.now() - offlineStart,
        pts: s.telemetry?.ptsSec ?? 0,
        buffering: Boolean(s.telemetry?.buffering),
        pendingNudge: Boolean(s.telemetry?.pendingNudge),
      });
      await sleep(200);
    }

    // Check PTS did NOT drift within each contiguous buffering stall window
    let maxOfflineDrift = 0;
    let curRunBase = null;
    for (const s of offlinePtsSamples) {
      if (s.buffering) {
        if (curRunBase === null) {
          curRunBase = s.pts;
        } else {
          maxOfflineDrift = Math.max(maxOfflineDrift, Math.abs(s.pts - curRunBase));
        }
      } else {
        curRunBase = null;
      }
    }
    const bufferingSamples = offlinePtsSamples.filter((x) => x.buffering);

    const beforeRestoreSnap = await getSnapshot(page);
    metrics.sawBuffering = sawBuffering;
    metrics.sawBufferingBadge = sawBufferingBadge;
    metrics.maxConcurrentSeeks = maxPendingInFlight;
    metrics.nudgeTransitionsOffline = nudgeCountWhileOffline;
    metrics.bufferingSampleCount = bufferingSamples.length;
    metrics.maxOfflineDriftSec = Number(maxOfflineDrift.toFixed(3));
    metrics.ptsAtRestore = Number((beforeRestoreSnap.telemetry?.ptsSec ?? -1).toFixed(2));
    metrics.offlineLastPts = offlinePtsSamples.slice(-3).map((x) => Number(x.pts.toFixed(2)));

    if (!sawBuffering) {
      failures.push('Expected buffering === true during 5s offline stall');
    }
    if (!sawBufferingBadge) {
      failures.push('Expected .vsc-reverse-buffering class during offline stall');
    }
    if (maxPendingInFlight > 1) {
      failures.push(
        `Expected <= 1 concurrent in-flight prefetch nudge, observed ${maxPendingInFlight}`
      );
    }
    if (maxOfflineDrift > 0.15) {
      failures.push(
        `PTS drifted by ${maxOfflineDrift.toFixed(3)}s during offline buffering stall!`
      );
    }

    // Restore 20 Mbps and let retry finish fetching missing earlier segments
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 20,
      downloadThroughput: 2500000,
      uploadThroughput: 2500000,
    });
    await page.evaluate(() => window.__retryNetworkFetch?.());

    // Wait up to 10s for auto-resume (PTS decreases further without reload)
    const ptsBeforeRecovery = beforeRestoreSnap.telemetry?.ptsSec ?? 0;
    let recovered = false;
    let ptsAfterRecovery = ptsBeforeRecovery;
    const recStart = Date.now();
    while (Date.now() - recStart < 10000) {
      await sleep(350);
      const s = await getSnapshot(page);
      const cur = s.telemetry?.ptsSec ?? ptsBeforeRecovery;
      if (cur < ptsBeforeRecovery - 0.5 || s.telemetry?.mode === 'at-start') {
        recovered = true;
        ptsAfterRecovery = cur;
        break;
      }
      if (!s.telemetry?.buffering && cur < ptsBeforeRecovery - 0.2) {
        recovered = true;
        ptsAfterRecovery = cur;
        break;
      }
    }
    metrics.recovered = recovered;
    metrics.ptsAfterRecovery = Number(ptsAfterRecovery.toFixed(2));
    if (!recovered) {
      const endStuck = await getSnapshot(page);
      metrics.stuckState = {
        mode: endStuck.telemetry?.mode,
        buffering: endStuck.telemetry?.buffering,
        pendingNudge: endStuck.telemetry?.pendingNudge,
        bufferedRange: endStuck.telemetry?.bufferedRange,
      };
      failures.push(
        `Did not auto-resume after network restored from ${ptsBeforeRecovery.toFixed(2)}s`
      );
    }

    // Exit cleanly via R
    await page.keyboard.press('r');
    await sleep(400);
    const afterR = await getSnapshot(page);
    metrics.afterR = {
      reverseActive: afterR.reverseActive,
      videoRate: afterR.videoRate,
      canvasCount: afterR.canvasCount,
    };
    if (afterR.reverseActive || afterR.videoRate !== 1 || afterR.canvasCount !== 0) {
      failures.push(`Clean R exit failed after network chaos: ${JSON.stringify(metrics.afterR)}`);
    }
    if (errors.length > 0) {
      failures.push(...errors);
    }

    return { name, pass: failures.length === 0, failures, metrics };
  } finally {
    await cdp
      .send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      })
      .catch(() => {});
    await cdp.detach().catch(() => {});
    detach();
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Scenario C: Mid-Reverse Quality & Codec Switches
// ---------------------------------------------------------------------------
async function scenarioQualityCodecSwitch(browser, baseUrl) {
  const name = 'C. Mid-Reverse Quality & Codec Switches (H.264/VP9/AV1 + MediaSource)';
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const errors = [];
  const detach = attachErrorCollectors(page, errors);
  const failures = [];
  const metrics = {};

  const checkSwitch = async (
    label,
    triggerFn,
    { expectReenter = false, expectCodecPrefix = null } = {}
  ) => {
    await sleep(250);
    const pre = await getSnapshot(page);
    const prePts = pre.telemetry?.ptsSec ?? 0;
    const preCodec = pre.telemetry?.codec;
    const result = await page.evaluate(triggerFn);
    if (result && result.supported === false) {
      metrics[label] = { skipped: 'changeType unsupported' };
      return;
    }

    if (expectReenter) {
      // Sprint #3 contract: same-URL MediaSource swap (quality switch) preserves negative
      // logicalSpeed and auto-resumes in Tier 1 without resetting to +0.10 or requiring manual re-entry.
      let autoResumed = false;
      let post = null;
      const swapDeadline = Date.now() + 8000;
      while (Date.now() < swapDeadline) {
        await sleep(300);
        const s = await getSnapshot(page);
        post = s;
        if (
          s.reverseActive &&
          s.logicalSpeed === -1 &&
          s.telemetry?.activeTier === 1 &&
          s.telemetry?.mode === 'tier1-playing' &&
          !s.telemetry?.qualitySwitching &&
          !s.telemetry?.buffering
        ) {
          autoResumed = true;
          break;
        }
      }
      metrics[label] = {
        reverseActiveAfterSwap: post?.reverseActive,
        logicalSpeedAfterSwap: post?.logicalSpeed,
        canvasCountAfterSwap: post?.canvasCount,
        autoResumed,
        reenterMode: post?.telemetry?.mode,
        reenterPts: Number((post?.telemetry?.ptsSec ?? -1).toFixed(2)),
      };
      if (!autoResumed || post?.telemetry?.activeTier !== 1) {
        failures.push(
          `[${label}] Same-URL MediaSource replace did not preserve -1.0x and auto-resume in Tier 1: ${JSON.stringify(metrics[label])}`
        );
      }
      return;
    }

    // Wait up to 8s for switch to finish and reverse to progress (matching target codec if specified)
    let resumed = false;
    let finalSnap = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(300);
      const s = await getSnapshot(page);
      finalSnap = s;
      const codecOk =
        !expectCodecPrefix || String(s.telemetry?.codec || '').startsWith(expectCodecPrefix);
      if (
        s.telemetry?.mode === 'tier1-playing' &&
        !s.telemetry?.qualitySwitching &&
        !s.telemetry?.buffering &&
        s.telemetry?.ptsSec < prePts - 0.15 &&
        codecOk
      ) {
        resumed = true;
        break;
      }
      if (s.telemetry?.mode === 'at-start') {
        resumed = true;
        break;
      }
    }
    metrics[label] = {
      preCodec,
      postCodec: finalSnap?.telemetry?.codec,
      mode: finalSnap?.telemetry?.mode,
      tier: finalSnap?.telemetry?.activeTier,
      qualitySwitching: finalSnap?.telemetry?.qualitySwitching,
      buffering: finalSnap?.telemetry?.buffering,
      prePts: Number(prePts.toFixed(2)),
      postPts: Number((finalSnap?.telemetry?.ptsSec ?? -1).toFixed(2)),
      resumed,
    };
    if (!resumed || finalSnap?.telemetry?.activeTier !== 1) {
      failures.push(
        `[${label}] Failed to recover cleanly in Tier 1: ${JSON.stringify(metrics[label])}`
      );
    }
    if (
      expectCodecPrefix &&
      !String(finalSnap?.telemetry?.codec || '').startsWith(expectCodecPrefix)
    ) {
      failures.push(
        `[${label}] Expected codec starting with ${expectCodecPrefix}, got ${finalSnap?.telemetry?.codec}`
      );
    }
  };

  try {
    await page.goto(`${baseUrl}/quality-codec-switch`, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
    await page.evaluate(() => window.__tortureReady);
    await waitForVscController(page);

    // 1. Same-container resolution switch: 1080p H.264 -> 720p H.264 -> 1080p H.264
    await setSpeed(page, -1.0);
    await waitForTier1(page);
    await sleep(600);
    await checkSwitch('res_1080_to_720_h264', () => window.__switchResolutionH264('720'), {
      expectCodecPrefix: 'avc1',
    });
    await checkSwitch('res_720_to_1080_h264', () => window.__switchResolutionH264('1080'), {
      expectCodecPrefix: 'avc1',
    });

    // 2. Codec switch via changeType(): H.264 -> VP9 -> AV1 -> H.264
    await page.evaluate(() => {
      const v = document.getElementById('v');
      v.vsc?.reverseController?.seekTo(5.0);
    });
    await sleep(500);
    await checkSwitch('changeType_h264_to_vp9', () => window.__switchCodecChangeType('vp9'), {
      expectCodecPrefix: 'vp09',
    });
    await page.evaluate(() => document.getElementById('v').vsc?.reverseController?.seekTo(3.5));
    await sleep(500);
    await checkSwitch('changeType_vp9_to_av1', () => window.__switchCodecChangeType('av1'), {
      expectCodecPrefix: 'av01',
    });
    await page.evaluate(() => document.getElementById('v').vsc?.reverseController?.seekTo(3.0));
    await sleep(500);
    await checkSwitch('changeType_av1_to_h264', () => window.__switchCodecChangeType('h264'), {
      expectCodecPrefix: 'avc1',
    });

    // 3. Full MediaSource replacement mid-reverse on same URL (preserves -1.0x & auto-resumes)
    // (Chromium rejects addSourceBuffer for a second video track on a MediaSource
    // once the first SourceBuffer has initialized, even after removeSourceBuffer.)
    await checkSwitch('full_mediasource_replace', () => window.__replaceMediaSource(), {
      expectReenter: true,
    });

    // 4. SPA URL change + MediaSource reset MUST tear down old session cleanly
    await page.evaluate(() => {
      history.pushState({}, '', '/quality-codec-switch?v=other-video-id');
      document.getElementById('v')?.vsc?.reverseController?.handleMediaReset?.();
    });
    await sleep(300);
    const navExitSnap = await getSnapshot(page);
    metrics.spaUrlChangeTeardown = {
      reverseActive: navExitSnap.reverseActive,
      canvasCount: navExitSnap.canvasCount,
      audioCtxState: navExitSnap.audioCtxState,
    };
    if (navExitSnap.reverseActive || navExitSnap.canvasCount !== 0) {
      failures.push(
        `SPA URL-change teardown failed: ${JSON.stringify(metrics.spaUrlChangeTeardown)}`
      );
    }

    // Re-enter briefly and verify clean exit with R
    await setSpeed(page, -1.0);
    await waitForTier1(page);
    await sleep(300);
    await page.keyboard.press('r');
    await sleep(400);
    const exitSnap = await getSnapshot(page);
    metrics.exitSnap = {
      reverseActive: exitSnap.reverseActive,
      videoRate: exitSnap.videoRate,
      canvasCount: exitSnap.canvasCount,
    };
    if (exitSnap.reverseActive || exitSnap.canvasCount !== 0) {
      failures.push(`Clean exit via R failed after switches: ${JSON.stringify(metrics.exitSnap)}`);
    }
    if (errors.length > 0) {
      failures.push(...errors);
    }

    return { name, pass: failures.length === 0, failures, metrics };
  } finally {
    detach();
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Scenario D: Unbuffered History Exhaustion (>48 MiB ring buffer, 4+ cycles)
// ---------------------------------------------------------------------------
async function scenarioHistoryExhaustion(browser, baseUrl) {
  const name = 'D. Unbuffered History Exhaustion (>48 MiB, 4+ prefetch cycles to 00:00)';
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const errors = [];
  const detach = attachErrorCollectors(page, errors);
  const failures = [];
  const metrics = {};

  try {
    await page.goto(`${baseUrl}/history-exhaustion`, {
      waitUntil: 'domcontentloaded',
      timeout: 25000,
    });
    await page.waitForFunction(() => Boolean(window.__tortureDone), { timeout: 60000 });
    await waitForVscController(page);

    const bytesAppended = await page.evaluate(() => window.__mseState.totalVideoBytesAppended);
    metrics.totalAppendedMiB = Number((bytesAppended / 1048576).toFixed(1));
    if (bytesAppended < 36 * 1024 * 1024) {
      failures.push(
        `Expected >= 36 MiB streamed pre-handshake, got ${metrics.totalAppendedMiB} MiB`
      );
    }

    // Reverse at -4.0x (keyframe stepping across 48s finishes quickly while forcing backward prefetch)
    await setSpeed(page, -4.0);
    await waitForTier1(page);

    const initEarliest = await page.evaluate(
      () => document.getElementById('v')?.vsc?.reverseController?.getTelemetry?.()?.bufferEarliest
    );
    metrics.initialBufferEarliestSec = Number((initEarliest ?? -1).toFixed(2));

    let reachedStart = false;
    const deadline = Date.now() + 50000;
    let lastSnap = null;
    while (Date.now() < deadline) {
      await sleep(500);
      lastSnap = await getSnapshot(page);
      if (lastSnap.telemetry?.mode === 'at-start') {
        reachedStart = true;
        break;
      }
      if (lastSnap.telemetry?.activeTier === 2) {
        break;
      }
    }

    const cycles = await page.evaluate(() => window.__exhaustPrefetchCycles || []);
    metrics.prefetchCycleCount = cycles.length;
    metrics.prefetchTargets = cycles.map((c) => c.target);
    metrics.finalMode = lastSnap?.telemetry?.mode;
    metrics.finalTier = lastSnap?.telemetry?.activeTier;
    metrics.finalPts = Number((lastSnap?.telemetry?.ptsSec ?? -1).toFixed(2));
    metrics.fallbackReason = lastSnap?.telemetry?.fallbackReason;
    metrics.maxConcurrentSeeks = lastSnap?.maxConcurrentSeeks ?? 0;

    if (!reachedStart || lastSnap?.telemetry?.ptsSec > 0.05) {
      failures.push(
        `Did not reach 00:00 cleanly: mode=${metrics.finalMode}, tier=${metrics.finalTier}, pts=${metrics.finalPts}, reason=${metrics.fallbackReason}`
      );
    }
    if (cycles.length < 4) {
      failures.push(
        `Expected >= 4 backward prefetch cycles, got ${cycles.length} (${JSON.stringify(metrics.prefetchTargets)})`
      );
    }
    if (metrics.maxConcurrentSeeks > 1) {
      failures.push(`Exceeded single-flight prefetch nudge limit: ${metrics.maxConcurrentSeeks}`);
    }
    if (errors.length > 0) {
      failures.push(...errors);
    }

    await page.keyboard.press('r');
    await sleep(300);
    return { name, pass: failures.length === 0, failures, metrics };
  } finally {
    detach();
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Scenario E: Chaos Fuzzer (65 rapid randomized actions)
// ---------------------------------------------------------------------------
async function scenarioChaosFuzzer(browser, baseUrl) {
  const name = 'E. Chaos Fuzzer (65 randomized actions)';
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  const errors = [];
  const detach = attachErrorCollectors(page, errors);
  const failures = [];
  const metrics = { seed: 20261230, actionsExecuted: 0, actionHistogram: {} };

  // Deterministic LCG PRNG
  let seed = 20261230;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  try {
    await page.goto(`${baseUrl}/yt-replica`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.evaluate(() => window.__tortureReady);
    await waitForVscController(page);

    const barRect = await page.evaluate(() => {
      const r = document.querySelector('.ytp-progress-bar').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });

    const bump = (k) => {
      metrics.actionHistogram[k] = (metrics.actionHistogram[k] || 0) + 1;
    };

    // Start reverse briefly so fuzzer begins in the thick of it
    await setSpeed(page, -1.0);
    await waitForTier1(page);

    const TOTAL_ACTIONS = 65;
    let hidden = false;
    let qual = '1080';

    for (let i = 0; i < TOTAL_ACTIONS; i++) {
      const r = rand();
      if (r < 0.14) {
        bump('S');
        await page.keyboard.press('s');
      } else if (r < 0.28) {
        bump('D');
        await page.keyboard.press('d');
      } else if (r < 0.36) {
        bump('R');
        await page.keyboard.press('r');
      } else if (r < 0.44) {
        bump('Space');
        await page.keyboard.press('Space');
      } else if (r < 0.52) {
        bump('K');
        await page.keyboard.press('k');
      } else if (r < 0.6) {
        bump('Z');
        await page.keyboard.press('z');
      } else if (r < 0.68) {
        bump('X');
        await page.keyboard.press('x');
      } else if (r < 0.78) {
        bump('scrubber');
        const frac = 0.05 + rand() * 0.9;
        await page.mouse.click(barRect.x + barRect.width * frac, barRect.y + barRect.height / 2);
      } else if (r < 0.84) {
        bump('quality');
        qual = qual === '1080' ? '720' : '1080';
        await page.evaluate((q) => window.__switchResolutionH264(q), qual).catch(() => {});
      } else if (r < 0.9) {
        bump('visibility');
        hidden = !hidden;
        await page.evaluate((h) => {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
          document.dispatchEvent(new Event('visibilitychange'));
        }, hidden);
      } else {
        bump('toggle_neg_pos');
        const target = rand() < 0.5 ? -1.0 : 1.0;
        await setSpeed(page, target);
      }
      metrics.actionsExecuted += 1;
      await sleep(30 + Math.floor(rand() * 90));
    }

    // Ensure tab is visible again before final exit check
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    // Reset via R (if already positive and R toggles to fast 1.8, still clean positive state!)
    await setSpeed(page, -1.0);
    await sleep(250);
    await page.keyboard.press('r');
    await sleep(700);

    const endSnap = await getSnapshot(page);
    metrics.finalState = {
      reverseActive: endSnap.reverseActive,
      mode: endSnap.telemetry?.mode,
      videoRate: endSnap.videoRate,
      canvasCount: endSnap.canvasCount,
      openVideoFrames: endSnap.telemetry?.openVideoFrames ?? 0,
      audioCtxState: endSnap.audioCtxState,
      audioSourcesSize: endSnap.audioSourcesSize,
      errorCount: errors.length,
    };

    if (endSnap.reverseActive || endSnap.telemetry?.mode !== 'inactive') {
      failures.push(`Dirty final mode after R: ${JSON.stringify(metrics.finalState)}`);
    }
    if (endSnap.canvasCount !== 0) {
      failures.push(`Leaked overlay canvas after R: count=${endSnap.canvasCount}`);
    }
    if ((endSnap.telemetry?.openVideoFrames ?? 0) !== 0) {
      failures.push(`Leaked VideoFrames: ${endSnap.telemetry?.openVideoFrames}`);
    }
    if (
      (endSnap.audioCtxState !== 'closed' && endSnap.audioCtxState !== 'suspended') ||
      endSnap.audioSourcesSize !== 0
    ) {
      failures.push(
        `Ghost audio after chaos fuzzer: state=${endSnap.audioCtxState}, sources=${endSnap.audioSourcesSize}`
      );
    }
    if (!(endSnap.videoRate > 0)) {
      failures.push(`Expected positive playbackRate after R, got ${endSnap.videoRate}`);
    }
    if (errors.length > 0) {
      failures.push(...errors);
    }

    return { name, pass: failures.length === 0, failures, metrics };
  } finally {
    detach();
    await page.close();
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsc-rev-torture-'));
  let server;
  let browser;
  let exitCode = 0;

  try {
    const executablePath = await resolveChromeExecutable();
    const launchOpts = {
      headless: false,
      pipe: true,
      enableExtensions: [extensionPath],
      args: [
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1280,800',
        '--disable-dev-shm-usage',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--autoplay-policy=no-user-gesture-required',
      ],
    };
    if (executablePath) {
      launchOpts.executablePath = executablePath;
    }

    console.log(
      `Launching Chrome (${executablePath || 'Puppeteer bundled'}) with extension ${extensionPath}...`
    );
    browser = await puppeteer.launch(launchOpts);

    // 1. Live YouTube Probe FIRST (when enabled)
    let liveResult = null;
    if (RUN_LIVE) {
      liveResult = await runLiveYouTubeProbe(browser);
      console.log('[LIVE-YT] Result:', JSON.stringify(liveResult, null, 2));
      if (liveResult.status === 'LIVE_FAIL' || liveResult.status === 'LIVE_ERROR') {
        exitCode = 1;
      }
    } else {
      console.log('[LIVE-YT] Skipped via --skip-live');
    }

    // 2. Local deterministic YouTube-replica MSE torture suite
    const fixtures = generateFixtures(tmpDir);
    const srv = await startServer(fixtures);
    server = srv.server;
    const baseUrl = srv.baseUrl;

    const results = [];
    const scenarios = [
      ['A. YouTube UI Sync & Hit-Testing', () => scenarioYtUiSync(browser, baseUrl)],
      [
        'B. Network Chaos (400kbps + 5s offline + 20Mbps recovery)',
        () => scenarioNetworkChaos(browser, baseUrl),
      ],
      [
        'C. Mid-Reverse Quality & Codec Switches (H.264/VP9/AV1 + MediaSource)',
        () => scenarioQualityCodecSwitch(browser, baseUrl),
      ],
      [
        'D. Unbuffered History Exhaustion (>32 MiB, 4+ prefetch cycles to 00:00)',
        () => scenarioHistoryExhaustion(browser, baseUrl),
      ],
      ['E. Chaos Fuzzer (65 randomized actions)', () => scenarioChaosFuzzer(browser, baseUrl)],
    ];

    for (const [label, runScenario] of scenarios) {
      let res;
      try {
        res = await runScenario();
      } catch (err) {
        res = { name: label, pass: false, failures: [err.stack || err.message], metrics: {} };
      }
      results.push(res);
      const icon = res.pass ? 'PASS' : 'FAIL';
      console.log(`\n[${icon}] ${res.name}`);
      console.log('  metrics:', JSON.stringify(res.metrics));
      if (res.failures.length > 0) {
        exitCode = 1;
        for (const f of res.failures) {
          console.log(`  FAILURE: ${f}`);
        }
      }
    }

    console.log('\n=== SUMMARY ===');
    if (liveResult) {
      console.log(`Live YouTube: ${liveResult.status}`);
    }
    for (const r of results) {
      console.log(`${r.pass ? 'PASS' : 'FAIL'} - ${r.name} (${r.failures.length} failures)`);
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (server) {
      await new Promise((res) => server.close(res));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
