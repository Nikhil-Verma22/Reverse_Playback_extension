import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  installChromeMock,
  cleanupChromeMock,
  resetMockStorage,
} from '../../helpers/chrome-mock.js';
import { createMockVideo, createMockDOM } from '../../helpers/test-utils.js';
import {
  computeTargetDimensions,
  normalizeColorMatrix,
  packFramePlanes,
} from '../../../src/reverse/nv12-pool.js';
import { matrixKeyToUniform } from '../../../src/reverse/yuv-renderer.js';
import { YouTubeUiSync } from '../../../src/reverse/youtube-ui-sync.js';
import { ReverseWorkerEngine } from '../../../src/reverse/gop-worker.js';
import { REVERSE_MODES, formatMediaTime } from '../../../src/reverse/constants.js';

function makeKeyEvent(code, overrides = {}) {
  return {
    code,
    key: overrides.key ?? code,
    keyCode: overrides.keyCode ?? 0,
    target: overrides.target ?? document.body,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    repeat: false,
    isComposing: false,
    timeStamp: Math.random() * 100000,
    preventDefault: vi.fn(),
    stopImmediatePropagation: vi.fn(),
    composedPath: () => [overrides.target ?? document.body],
    ...overrides,
  };
}

describe('Production Hardening Suite (#1-#8)', () => {
  let mockDOM;

  beforeEach(() => {
    installChromeMock();
    resetMockStorage();
    mockDOM = createMockDOM();
    delete window.__vscMseTap;
    if (window.VSC?.stateManager) {
      window.VSC.stateManager.controllers.clear();
    }
    window.VSC?.siteHandlerManager?.initialize(document);
  });

  afterEach(() => {
    cleanupChromeMock();
    delete window.__vscMseTap;
    if (window.VSC?.stateManager) {
      window.VSC.stateManager.controllers.clear();
    }
    document.querySelectorAll('video, audio, .html5-video-player').forEach((el) => el.remove());
    mockDOM?.cleanup();
  });

  function setupController(config, videoOverrides = {}) {
    const eventManager = new window.VSC.EventManager(config, null);
    const actionHandler = new window.VSC.ActionHandler(config, eventManager);
    eventManager.actionHandler = actionHandler;
    const video = createMockVideo({
      playbackRate: 1.0,
      currentTime: 50,
      duration: 200,
      paused: false,
      muted: false,
      ...videoOverrides,
    });
    mockDOM.container.appendChild(video);
    const vc = new window.VSC.VideoController(video, mockDOM.container, config, actionHandler);
    return { video, vc, eventManager, actionHandler };
  }

  it('#1 intercepts ArrowLeft/ArrowRight/J/L with inverted viewing direction and skips editable inputs', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    config.settings.reverseInvertSeekKeys = true;

    const { video, vc, eventManager, actionHandler } = setupController(config, { currentTime: 50 });
    actionHandler.adjustSpeed(video, -1.0);
    expect(vc.reverseController.getPlayheadSec()).toBe(50);

    // ArrowRight advances forward in viewing direction -> ptsSec decreases by 5 (50 -> 45)
    const rightEvt = makeKeyEvent('ArrowRight');
    eventManager.handleKeydown(rightEvt);
    expect(vc.reverseController.getPlayheadSec()).toBe(45);
    expect(rightEvt.preventDefault).toHaveBeenCalled();
    expect(rightEvt.stopImmediatePropagation).toHaveBeenCalled();

    // ArrowLeft rewinds backward in viewing direction -> ptsSec increases by 5 (45 -> 50)
    const leftEvt = makeKeyEvent('ArrowLeft');
    eventManager.handleKeydown(leftEvt);
    expect(vc.reverseController.getPlayheadSec()).toBe(50);
    expect(leftEvt.preventDefault).toHaveBeenCalled();
    expect(leftEvt.stopImmediatePropagation).toHaveBeenCalled();

    // KeyL = -10s ptsSec, KeyJ = +10s ptsSec
    eventManager.handleKeydown(makeKeyEvent('KeyL'));
    expect(vc.reverseController.getPlayheadSec()).toBe(40);
    eventManager.handleKeydown(makeKeyEvent('KeyJ'));
    expect(vc.reverseController.getPlayheadSec()).toBe(50);

    // VSC Z/X respect reverseInvertSeekKeys setting
    actionHandler.seek(video, 10); // X advance -> -10 in negative mode
    expect(vc.reverseController.getPlayheadSec()).toBe(40);
    config.settings.reverseInvertSeekKeys = false;
    actionHandler.seek(video, 10); // non-inverted -> +10
    expect(vc.reverseController.getPlayheadSec()).toBe(50);

    // Editable input bypasses interception completely
    const input = document.createElement('input');
    input.type = 'text';
    document.body.appendChild(input);
    const inputEvt = makeKeyEvent('ArrowRight', { target: input });
    eventManager.handleKeydown(inputEvt);
    expect(inputEvt.preventDefault).not.toHaveBeenCalled();
    expect(vc.reverseController.getPlayheadSec()).toBe(50);
    input.remove();
  });

  it('#2 preserves exact .ytp-play-button SVG DOM across 10 reverse enter/exit cycles', async () => {
    const player = document.createElement('div');
    player.className = 'html5-video-player playing-mode';
    const video = document.createElement('video');
    Object.defineProperty(video, 'duration', { value: 120, configurable: true });
    const btn = document.createElement('button');
    btn.className = 'ytp-play-button';
    btn.setAttribute('aria-label', 'Pause (k)');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    pathEl.setAttribute('d', 'M 12,26 16,26 16,10 12,10 z M 21,26 25,26 25,10 21,10 z');
    svg.appendChild(pathEl);
    btn.appendChild(svg);
    player.append(video, btn);
    document.body.appendChild(player);

    const originalSvg = svg.outerHTML;
    const originalChildCount = btn.children.length;
    const ui = new YouTubeUiSync(video, { onTogglePause: vi.fn(), onSeek: vi.fn() });

    for (let i = 0; i < 10; i++) {
      ui.attach();
      ui.sync(100 - i, true, true);
      expect(btn.classList.contains('vsc-reverse-playing')).toBe(true);
      expect(svg.outerHTML).toBe(originalSvg);
      ui.sync(100 - i, false, true);
      expect(btn.classList.contains('vsc-reverse-paused')).toBe(true);
      expect(svg.outerHTML).toBe(originalSvg);
      ui.restore();
      expect(btn.classList.contains('vsc-reverse-playing')).toBe(false);
      expect(btn.classList.contains('vsc-reverse-paused')).toBe(false);
      expect(btn.children.length).toBe(originalChildCount);
      expect(svg.outerHTML).toBe(originalSvg);
      expect(btn.getAttribute('aria-label')).toBe('Pause (k)');
    }
    player.remove();
  });

  it('#3 & #4 preserves negative logicalSpeed on quality switch & auto-resumes forward on 0.10 -> -ve -> +ve', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    config.settings.reverseZeroStop = false;

    const { video, vc, eventManager, actionHandler } = setupController(config, {
      playbackRate: 0.1,
      paused: false,
      currentTime: 40,
    });
    const playSpy = vi.spyOn(video, 'play').mockResolvedValue(undefined);

    // Step 0.10 -> -0.10 -> native playbackRate resets cleanly to 1.0 (not 0.10!)
    actionHandler.adjustSpeed(video, -0.2, { relative: true });
    expect(vc.reverseActive).toBe(true);
    expect(vc.logicalSpeed).toBe(-0.1);
    expect(video.playbackRate).toBe(1.0);
    expect(vc.reverseController.enginePausedNative).toBe(true);

    // Simulate external YouTube ratechange to 0.10 while reversing: must be ignored!
    eventManager.handleRateChange({
      target: video,
      composedPath: () => [video],
      timeStamp: 1000,
      stopImmediatePropagation: vi.fn(),
    });
    expect(vc.logicalSpeed).toBe(-0.1);
    expect(vc.reverseActive).toBe(true);

    // Step back from -0.10 -> +0.20: must auto-call video.play() without manual Play click!
    actionHandler.adjustSpeed(video, 0.3, { relative: true });
    expect(vc.reverseActive).toBe(false);
    expect(vc.logicalSpeed).toBe(0.2);
    expect(playSpy).toHaveBeenCalled();

    // Quality switch mid-reverse on same video URL/ID must preserve logicalSpeed = -1.00
    actionHandler.adjustSpeed(video, -1.0);
    expect(vc.logicalSpeed).toBe(-1.0);
    const savedKey = vc.reverseController.activeVideoKey;
    vc.reverseController.activeVideoKey = savedKey || 'https://www.youtube.com/watch?v=test';
    vi.spyOn(vc.reverseController, '_getVideoKey').mockReturnValue(
      vc.reverseController.activeVideoKey
    );
    vc.reverseController.handleMediaReset();
    expect(vc.reverseActive).toBe(true);
    expect(vc.logicalSpeed).toBe(-1.0);
    expect(vc.speedIndicator.textContent).toBe('-1.00');
    expect(vc.reverseController.qualitySwitching).toBe(true);

    vc.reverseController.deactivate();
  });

  it('#5 audio watchdog re-anchors audioNextTargetUs after >300ms starvation', async () => {
    const engine = new ReverseWorkerEngine({ postMain: () => {}, useMainAudio: true });
    engine.initialized = true;
    engine.paused = false;
    engine._rate = -1.0;
    engine.playheadSec = 10.0;
    engine.audioNextTargetUs = 2.0 * 1e6; // drifted 8s behind (starved!)
    engine.audioEpoch = 1;

    engine.handleAudioAnchor({ epoch: 1, starved: true, audioQueuedSec: 0, mediaTimeSec: 10.0 });
    expect(engine.audioQueuedSec).toBe(0);

    engine._checkAudioWatchdog(1000);
    expect(engine.audioNextTargetUs).toBe(2000000);
    engine._checkAudioWatchdog(1350);
    expect(engine.audioNextTargetUs).toBeCloseTo(10.05 * 1e6, -1);
    expect(engine._audioFirstBlockAfterFlush).toBe(true);
    engine.destroy();
  });

  it('#6 uses area/box-filter averaging (not point-sampling) on 2x & 3x downscales and selects exact BT.709/BT.601 matrices', () => {
    // 4x4 luma checkerboard (255, 0, 255, 0) -> 2x2 box average MUST be 128, NOT 255 point-sample!
    const src = new Uint8Array(4 * 4 + 8);
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        src[y * 4 + x] = (x + y) % 2 === 0 ? 255 : 0;
      }
    }
    src.fill(128, 16);
    const dst = new Uint8Array(Math.ceil(2 * 2 * 1.5));
    packFramePlanes(
      src,
      'NV12',
      4,
      4,
      [
        { offset: 0, stride: 4 },
        { offset: 16, stride: 4 },
      ],
      dst,
      2,
      2
    );
    expect(dst[0]).toBe(128);
    expect(dst[1]).toBe(128);
    expect(dst[2]).toBe(128);
    expect(dst[3]).toBe(128);

    // Resolution-aware color matrix fallback & uniform mapping
    expect(normalizeColorMatrix(null, 1080)).toBe('bt709');
    expect(normalizeColorMatrix(undefined, 2160)).toBe('bt709');
    expect(normalizeColorMatrix(null, 480)).toBe('bt601');
    expect(normalizeColorMatrix('smpte170m', 1080)).toBe('bt601');
    expect(normalizeColorMatrix('bt2020-ncl', 2160)).toBe('bt2020');
    expect(matrixKeyToUniform('bt709')).toBe(0);
    expect(matrixKeyToUniform('bt601')).toBe(1);
    expect(matrixKeyToUniform('bt2020')).toBe(2);

    // Never crush 1080p down to a 540px CSS box in native mode
    const MiB = 1024 * 1024;
    const d1080 = computeTargetDimensions(
      1920,
      1080,
      60,
      960,
      540,
      1,
      768 * MiB,
      1536 * MiB,
      'native'
    );
    expect(d1080).toMatchObject({ ok: true, width: 1920, height: 1080, scale: 1 });
  });

  it('#7 selects prefer-hardware zero-readback GPU path for 4K on real GPU and falls back to prefer-software on software GL', async () => {
    const configs = [];
    class FakeVideoDecoder {
      static async isConfigSupported(cfg) {
        configs.push(cfg.hardwareAcceleration);
        return { supported: true };
      }
      constructor() {
        this.state = 'unconfigured';
      }
      configure() {
        this.state = 'configured';
      }
      close() {
        this.state = 'closed';
      }
    }

    const gpuEngine = new ReverseWorkerEngine({
      postMain: () => {},
      VideoDecoderCtor: FakeVideoDecoder,
    });
    gpuEngine.useBitmapTransfer = true;
    gpuEngine.qualityMode = 'native';
    gpuEngine.memoryBudgetMB = 768;
    gpuEngine.renderer = { isSoftwareGl: false, destroy: () => {} };
    gpuEngine.demuxer.initCache.set('init-4k', {
      videoConfig: { codec: 'vp09.00.51.08', codedWidth: 3840, codedHeight: 2160 },
    });
    const origOffscreen = globalThis.OffscreenCanvas;
    globalThis.OffscreenCanvas = class {};
    try {
      await gpuEngine._ensureVideoDecoder('init-4k', 60);
      expect(configs[0]).toBe('prefer-hardware');
      expect(gpuEngine.decodePath).toBe('gpu-zero-readback');
      expect(gpuEngine.store.maxCompressedBytes).toBe(160 * 1024 * 1024);

      configs.length = 0;
      const swEngine = new ReverseWorkerEngine({
        postMain: () => {},
        VideoDecoderCtor: FakeVideoDecoder,
      });
      swEngine.useBitmapTransfer = true;
      swEngine.qualityMode = 'native';
      swEngine.memoryBudgetMB = 768;
      swEngine.renderer = { isSoftwareGl: true, destroy: () => {} };
      swEngine.demuxer.initCache.set('init-4k', {
        videoConfig: { codec: 'vp09.00.51.08', codedWidth: 3840, codedHeight: 2160 },
      });
      await swEngine._ensureVideoDecoder('init-4k', 60);
      expect(configs[0]).toBe('prefer-software');
      expect(swEngine.decodePath).toBe('sw-nv12');
      swEngine.destroy();
    } finally {
      globalThis.OffscreenCanvas = origOffscreen;
      gpuEngine.destroy();
    }
  });

  it('#8 formats 3h+ timestamps accurately as HH:MM:SS and drops stale seekEpoch messages', async () => {
    expect(formatMediaTime(9923)).toBe('2:45:23');
    expect(formatMediaTime(10805)).toBe('3:00:05');

    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { vc } = setupController(config, { currentTime: 60 });
    const rc = new window.VSC.ReverseController(vc.video, vc, config);
    rc.mode = REVERSE_MODES.TIER1_PLAYING;
    rc._seekEpoch = 5;
    let closed = false;
    rc._onWorkerMessage({
      type: 'frame',
      seekEpoch: 4,
      ptsSec: 12,
      bitmap: {
        close: () => {
          closed = true;
        },
      },
    });
    expect(closed).toBe(true);
    expect(rc.getPlayheadSec()).not.toBe(12);
    rc.destroy();
  });

  it('#3 handleMediaReset tears down on URL/video-ID change even when sourceId matches', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { vc } = setupController(config, { currentTime: 10 });
    const rc = new window.VSC.ReverseController(vc.video, vc, config);
    rc.mode = REVERSE_MODES.TIER1_PLAYING;
    rc.speed = -1.0;
    rc.sourceId = 'src-1';
    rc.mainPort = { postMessage: () => {}, close: () => {} };
    rc.activeVideoKey = `${window.location.origin}${window.location.pathname}?v=old-id`;
    const origTap = window.__vscMseTap;
    window.__vscMseTap = { getSourceIdForVideo: () => 'src-1' };
    const origUrl = window.location.href;
    window.history.pushState({}, '', `${window.location.pathname}?v=new-id`);
    try {
      rc.handleMediaReset();
      expect(rc.getMode()).toBe(REVERSE_MODES.INACTIVE);
      expect(rc.speed).toBe(1.0);
    } finally {
      window.history.pushState({}, '', origUrl);
      window.__vscMseTap = origTap;
      rc.destroy();
    }
  });
});
