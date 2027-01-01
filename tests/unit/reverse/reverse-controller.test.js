import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  installChromeMock,
  cleanupChromeMock,
  resetMockStorage,
} from '../../helpers/chrome-mock.js';
import { createMockVideo, createMockDOM } from '../../helpers/test-utils.js';
import { REVERSE_MODES, FALLBACK_REASONS } from '../../../src/reverse/constants.js';

describe('ReverseController & VSC integration (Milestone 1)', () => {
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
    document.querySelectorAll('video, audio').forEach((el) => el.remove());
    mockDOM?.cleanup();
  });

  function setupVideoController(config, videoOverrides = {}) {
    const eventManager = new window.VSC.EventManager(config, null);
    const actionHandler = new window.VSC.ActionHandler(config, eventManager);
    eventManager.actionHandler = actionHandler;
    const video = createMockVideo({
      playbackRate: 1.0,
      currentTime: 25,
      duration: 120,
      paused: false,
      muted: false,
      ...videoOverrides,
    });
    mockDOM.container.appendChild(video);
    const vc = new window.VSC.VideoController(video, mockDOM.container, config, actionHandler);
    return { video, vc, eventManager, actionHandler };
  }

  it('never writes negative playbackRate or persists negative lastSpeed', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    config.settings.rememberSpeed = true;
    config.settings.lastSpeed = 1.25;

    const { video, vc, actionHandler } = setupVideoController(config);
    actionHandler.adjustSpeed(video, -1.5);

    expect(vc.reverseActive).toBe(true);
    expect(vc.logicalSpeed).toBe(-1.5);
    expect(video.playbackRate).toBe(1.0); // Reset cleanly to 1.0 so YouTube never holds 0.10/stale rate
    expect(config.settings.lastSpeed).toBe(1.25); // Authority untouched
    expect(video.muted).toBe(true);
    expect(vc.speedIndicator.textContent).toBe('-1.50');
    expect(vc.shadowController.classList.contains('vsc-reverse')).toBe(true);
    expect(vc.reverseController.getMode()).toBe(REVERSE_MODES.TIER2_PLAYING);

    // Returning via reset remembers -1.5 in memory only and restores native state
    actionHandler.resetSpeed(video, 1.0, 1.8);
    expect(vc.reverseActive).toBe(false);
    expect(vc.logicalSpeed).toBe(1.0);
    expect(vc.speedBeforeReset).toBe(-1.5);
    expect(video.muted).toBe(false);
    expect(video.playbackRate).toBe(1.0);
    expect(vc.shadowController.classList.contains('vsc-reverse')).toBe(false);
    expect(config.settings.lastSpeed).toBe(1.0);
  });

  it('handles lightweight zero-stop mode without muting or starting Tier 2', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    config.settings.reverseZeroStop = true;

    const { video, vc, actionHandler } = setupVideoController(config, {
      playbackRate: 0.1,
      muted: false,
      paused: false,
    });

    actionHandler.runAction('slower', 0.1);
    expect(vc.reverseActive).toBe(true);
    expect(vc.logicalSpeed).toBe(0);
    expect(vc.reverseController.getMode()).toBe(REVERSE_MODES.ZERO_STOP);
    expect(video.muted).toBe(false);
    expect(video.paused).toBe(true);
    expect(vc.shadowController.classList.contains('vsc-reverse-paused')).toBe(true);
  });

  it('routes DRM media directly to Tier 2 with reason drm', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    window.__vscMseTap = {
      isDisabled: () => false,
      hasDrm: () => true,
      getSourceIdForVideo: () => 'src-1',
    };

    const { video, vc, actionHandler } = setupVideoController(config);
    actionHandler.adjustSpeed(video, -1.0);
    expect(vc.reverseController.getTelemetry().fallbackReason).toBe(FALLBACK_REASONS.DRM);
    expect(vc.reverseController.getMode()).toBe(REVERSE_MODES.TIER2_PLAYING);
  });

  it('delegates Space/KeyK pause toggle, Z/X seek, M/J mark-jump, and mute cleanly', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { video, vc, eventManager, actionHandler } = setupVideoController(config, {
      currentTime: 30,
      muted: false,
    });

    actionHandler.adjustSpeed(video, -1.0);
    expect(vc.reverseController.isPaused()).toBe(false);

    // Space toggles reverse pause via EventManager (skips repeat)
    const evt = {
      code: 'Space',
      key: ' ',
      keyCode: 32,
      target: document.body,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      repeat: false,
      isComposing: false,
      timeStamp: 1000,
      preventDefault: vi.fn(),
      stopImmediatePropagation: vi.fn(),
    };
    eventManager.handleKeydown(evt);
    expect(vc.reverseController.isPaused()).toBe(true);
    expect(evt.preventDefault).toHaveBeenCalled();
    expect(evt.stopImmediatePropagation).toHaveBeenCalled();

    // Mark/jump read & seek active reverse playhead (Z/X invert by default in negative mode)
    actionHandler.setMark(video);
    expect(vc.mark).toBeCloseTo(30, 1);

    actionHandler.seek(video, -5);
    expect(vc.reverseController.getPlayheadSec()).toBeCloseTo(35, 1);

    actionHandler.jumpToMark(video);
    expect(vc.reverseController.getPlayheadSec()).toBeCloseTo(30, 1);

    // Mute toggles saved restore value while staying muted during reverse
    actionHandler.muted(video);
    expect(video.muted).toBe(true);
    actionHandler.resetSpeed(video, 1.0);
    expect(video.muted).toBe(true);
  });

  it('keeps <audio> elements strictly positive and skips reverse engine', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const eventManager = new window.VSC.EventManager(config, null);
    const actionHandler = new window.VSC.ActionHandler(config, eventManager);
    const audio = createMockVideo({ playbackRate: 1.0 });
    Object.defineProperty(audio, 'tagName', { value: 'AUDIO', configurable: true });
    mockDOM.container.appendChild(audio);
    const vc = new window.VSC.VideoController(audio, mockDOM.container, config, actionHandler);

    actionHandler.adjustSpeed(audio, -1.0);
    expect(vc.reverseActive).toBe(false);
    expect(audio.playbackRate).toBe(0.07);
  });

  it('cleans up reverse session on handleNavigation() and clears timers in SpeedArbitration', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { video, vc, eventManager, actionHandler } = setupVideoController(config);
    actionHandler.adjustSpeed(video, -1.0);
    expect(vc.reverseActive).toBe(true);
    expect(eventManager.arbitration.lifecycleTarget(video)).toBeNull();

    vc.reverseController.handleNavigation();
    expect(vc.reverseActive).toBe(false);
    expect(video.muted).toBe(false);
    expect(vc.shadowController.classList.contains('vsc-reverse')).toBe(false);
  });
});
