import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  installChromeMock,
  cleanupChromeMock,
  resetMockStorage,
} from '../../helpers/chrome-mock.js';
import { createMockVideo, createMockDOM } from '../../helpers/test-utils.js';
import {
  FALLBACK_REASONS,
  REVERSE_DEFAULTS,
  REVERSE_FSM_STATES,
} from '../../../src/reverse/constants.js';
import { FlightRecorder, isEditableElement } from '../../../src/reverse/flight-recorder.js';

describe('FSM, Audio Self-Echo, Invariant Guard & Flight-Recorder', () => {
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
    vi.restoreAllMocks();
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
    const video = createMockVideo({
      currentTime: 25,
      duration: 120,
      playbackRate: 1.0,
      paused: false,
      muted: false,
      volume: 0.75,
      readyState: 4,
      ...videoOverrides,
    });
    const wrapper = document.createElement('div');
    wrapper.className = 'html5-video-player';
    wrapper.appendChild(video);
    mockDOM.container.appendChild(wrapper);
    const em = new window.VSC.EventManager(config, null);
    const ah = new window.VSC.ActionHandler(config, em);
    em.actionHandler = ah;
    const vc = new window.VSC.VideoController(video, wrapper, config, ah, false, em);
    const rc = new window.VSC.ReverseController(video, vc, config);
    vc.reverseController = rc;
    return { video, vc, rc, ah, em };
  }

  function makeFakeAudioContext() {
    const created = [];
    class FakeAudioCtx {
      constructor() {
        this.state = 'running';
        this.currentTime = 1.0;
        this.destination = {};
        this.gainWrites = [];
        this.cancelCalls = 0;
        this.suspendCalls = 0;
        this.closeCalls = 0;
        this.resumeCalls = 0;
        this.startedAt = [];
        this._listeners = new Map();
        created.push(this);
      }
      createGain() {
        const ctx = this;
        return {
          connect: () => {},
          gain: {
            value: 1,
            cancelScheduledValues: () => {
              ctx.cancelCalls += 1;
            },
            setValueAtTime: (v, t) => {
              ctx.gainWrites.push({ v, t });
              this._lastGain = v;
            },
          },
        };
      }
      createBuffer(ch, frames, sr) {
        return {
          numberOfChannels: ch,
          length: frames,
          sampleRate: sr,
          duration: frames / sr,
          copyToChannel: () => {},
        };
      }
      createBufferSource() {
        const ctx = this;
        return {
          buffer: null,
          playbackRate: { setValueAtTime: () => {} },
          connect: () => {},
          disconnect: () => {},
          start: (at) => ctx.startedAt.push(at),
          stop: () => {},
          onended: null,
        };
      }
      addEventListener(type, fn) {
        this._listeners.set(type, fn);
      }
      resume() {
        this.resumeCalls += 1;
        this.state = 'running';
        this._listeners.get('statechange')?.();
        return Promise.resolve();
      }
      suspend() {
        this.suspendCalls += 1;
        this.state = 'suspended';
        return Promise.resolve();
      }
      close() {
        this.closeCalls += 1;
        this.state = 'closed';
        return Promise.resolve();
      }
    }
    return { FakeAudioCtx, created };
  }

  it('tracks strict FSM transitions, monotonic epoch, and caps diag.history at 100 entries', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { vc } = setupController(config);
    const rc = vc.reverseController;

    expect(rc.fsmState).toBe(REVERSE_FSM_STATES.IDLE_FORWARD);
    let prevEpoch = rc.epoch;
    for (let i = 0; i < 60; i++) {
      rc.transition(REVERSE_FSM_STATES.ENTERING, `enter_${i}`);
      expect(rc.epoch).toBeGreaterThan(prevEpoch);
      prevEpoch = rc.epoch;
      rc.transition(REVERSE_FSM_STATES.PLAYING, `play_${i}`);
      expect(rc.epoch).toBeGreaterThan(prevEpoch);
      prevEpoch = rc.epoch;
    }
    rc._updateDiag();
    expect(window.__vscReverseDiag.fsmState).toBe(REVERSE_FSM_STATES.PLAYING);
    expect(window.__vscReverseDiag.history.length).toBe(REVERSE_DEFAULTS.fsmHistoryLimit);
    expect(window.__vscReverseDiag.history[0].reason).toBe('enter_10');
    rc.destroy();
  });

  it('prevents self-echo on engine pause() and preserves userMuted/userVolume during reverse', async () => {
    const { FakeAudioCtx, created } = makeFakeAudioContext();
    const origAC = window.AudioContext;
    window.AudioContext = FakeAudioCtx;
    try {
      const config = window.VSC.videoSpeedConfig;
      await config.load();
      const { vc, video } = setupController(config, { muted: false, volume: 0.6, paused: false });
      const rc = vc.reverseController;
      rc.recorder.start();

      // Stub port so Tier 1 starts synchronously without real iframe
      rc.setSpeed(-1.0);
      expect(rc.enginePausedNative).toBe(true);
      expect(rc.engineMutedNative).toBe(true);
      expect(rc.savedMuted).toBe(false);
      expect(rc.userVolume).toBeCloseTo(0.6, 5);
      expect(rc.userPaused).toBe(false);
      expect(rc.desiredPlaying).toBe(true);

      // Simulate native pause event triggered by our own pause()
      video.dispatchEvent({ type: 'pause' });
      expect(rc.userPaused).toBe(false);

      // Simulate volumechange event caused by our own engineMutedNative write -> must NOT zero gain
      rc._writeNativeMuted(true);
      video.dispatchEvent({ type: 'volumechange' });
      const ctx = created[0];
      expect(ctx.cancelCalls).toBeGreaterThan(0);
      expect(ctx.gainWrites[ctx.gainWrites.length - 1].v).toBeCloseTo(0.6, 5);

      const { jsonl } = rc.recorder.stop({ download: false });
      const parsed = jsonl
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const pauseEv = parsed.find((e) => e.cat === 'video_event' && e.ev === 'pause');
      expect(pauseEv?.data?.causedByEngine).toBe(true);
      rc.destroy();
    } finally {
      window.AudioContext = origAC;
    }
  });

  it('reuses a single singleton AudioContext across 20 enter/exit cycles and re-anchors behind-clock audio', async () => {
    const { FakeAudioCtx, created } = makeFakeAudioContext();
    const origAC = window.AudioContext;
    window.AudioContext = FakeAudioCtx;
    try {
      const config = window.VSC.videoSpeedConfig;
      await config.load();
      const { vc } = setupController(config, { currentTime: 30, volume: 0.8 });
      const rc = vc.reverseController;

      for (let i = 0; i < 20; i++) {
        rc.setSpeed(-1.0);
        rc.deactivate();
      }
      expect(created.length).toBe(1);
      expect(created[0].closeCalls).toBe(0);
      expect(created[0].suspendCalls).toBeGreaterThan(0);

      // Re-enter and test behind-clock recovery + _awaitingAudioFlush clearing on matching seekEpoch
      rc.setSpeed(-1.0);
      const ctx = created[0];
      ctx.state = 'running';
      ctx.currentTime = 10.0;
      rc._nextAudioPlayTime = 2.0; // stale in the past!
      rc._seekEpoch = 3;
      rc._audioEpoch = 5;
      rc._awaitingAudioFlush = true;
      rc.userPaused = false;
      rc.buffering = false;
      rc.qualitySwitching = false;
      rc.playheadSec = 20;
      rc._scheduleAudioBlock({
        epoch: 5,
        seekEpoch: 3,
        sampleRate: 48000,
        numberOfChannels: 2,
        numberOfFrames: 4800,
        startMediaTimeUs: 19_900_000,
        endMediaTimeUs: 20_000_000,
        channels: [new Float32Array(4800), new Float32Array(4800)],
      });
      expect(rc._awaitingAudioFlush).toBe(false);
      expect(ctx.startedAt.length).toBe(1);
      expect(ctx.startedAt[0]).toBeCloseTo(10.04, 2);

      // Permanent destroy closes the singleton AudioContext exactly once
      rc.destroy();
      expect(created[0].closeCalls).toBe(1);
    } finally {
      window.AudioContext = origAC;
    }
  });

  it('coalesces 10 rapid ArrowRight skips with monotonic seekEpoch and never falls through to Tier 2', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { vc } = setupController(config, { currentTime: 80, duration: 120 });
    const rc = vc.reverseController;
    const posted = [];
    rc.mainPort = { postMessage: (m) => posted.push(m), close: () => {} };
    rc.speed = -1.0;
    rc.playheadSec = 80;
    rc.transition(REVERSE_FSM_STATES.PLAYING, 'test_play');

    const fallbackSpy = vi.spyOn(rc.seekFallback, 'seekTo');
    for (let i = 0; i < 10; i++) {
      rc.seekRelative(-5, '▶ +5s');
    }
    expect(rc.getPlayheadSec()).toBe(30);
    expect(rc._seekEpoch).toBe(10);
    expect(fallbackSpy).not.toHaveBeenCalled();
    const seeks = posted.filter((m) => m.type === 'seek');
    expect(seeks.length).toBe(10);
    expect(seeks[seeks.length - 1]).toMatchObject({ timeSec: 30, seekEpoch: 10 });
    rc.destroy();
  });

  it('hard play invariant guard blocks native forward play() while logicalSpeed < 0 and logs invariant_violation', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { vc, video } = setupController(config, { currentTime: 40, paused: false });
    const rc = vc.reverseController;
    rc.recorder.start();
    rc.speed = -1.0;
    rc.transition(REVERSE_FSM_STATES.PLAYING, 'test_play');

    const pauseSpy = vi.spyOn(video, 'pause');
    video.dispatchEvent({ type: 'play' });
    expect(pauseSpy).toHaveBeenCalled();

    const { jsonl, stats } = rc.recorder.stop({ download: false });
    expect(stats.invariantViolations).toBe(1);
    const lines = jsonl
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.some((e) => e.cat === 'anomaly' && e.ev === 'invariant_violation')).toBe(true);
    rc.destroy();
  });

  it('auto-recovers on recoverable worker errors up to maxWorkerRespawns then falls back cleanly to Tier 2', async () => {
    const config = window.VSC.videoSpeedConfig;
    await config.load();
    const { vc } = setupController(config, { currentTime: 20 });
    const rc = vc.reverseController;
    rc.speed = -1.0;
    rc.transition(REVERSE_FSM_STATES.PLAYING, 'test_play');

    const origTap = window.__vscMseTap;
    window.__vscMseTap = {
      getSourceIdForVideo: () => 'src-1',
      hasDrm: () => false,
      isDisabled: () => false,
    };
    const origVD = globalThis.VideoDecoder;
    const origOC = globalThis.OffscreenCanvas;
    globalThis.VideoDecoder = class {};
    globalThis.OffscreenCanvas = class {};

    try {
      for (let i = 0; i < REVERSE_DEFAULTS.maxWorkerRespawns; i++) {
        rc._onWorkerMessage({ type: 'fallback', reason: FALLBACK_REASONS.WEBGL_CONTEXT_LOST });
        expect(rc.fsmState).toBe(REVERSE_FSM_STATES.ENTERING);
      }
      // Next fatal error exceeds maxWorkerRespawns -> clean Tier 2 fallback!
      rc._onWorkerMessage({ type: 'fallback', reason: FALLBACK_REASONS.DECODER_ERROR });
      expect(rc.fsmState).toBe(REVERSE_FSM_STATES.TIER2_PLAYING);
      expect(rc.fallbackReason).toBe(FALLBACK_REASONS.DECODER_ERROR);
    } finally {
      window.__vscMseTap = origTap;
      globalThis.VideoDecoder = origVD;
      globalThis.OffscreenCanvas = origOC;
      rc.destroy();
    }
  });

  it('FlightRecorder: O(1) idle no-op, valid JSONL schema, privacy guard, and ring-buffer cap preservation', () => {
    const rec = new FlightRecorder({
      maxEntries: 25,
      getSnapshot: () => ({
        epoch: 3,
        state: 'PLAYING',
        logicalSpeed: -1,
        ptsSec: 12.5,
        video: { currentTime: 12.5, paused: true, volume: 0.7 },
        audio: { ctxState: 'running', gainValue: 0.7, queuedSec: 1.1 },
        telemetry: { fps: 30, openVideoFrames: 0, openAudioData: 0, compressedBytes: 1048576 },
      }),
    });

    // O(1) no-op when inactive
    rec.log('user_input', 'keydown', { key: 's' });
    expect(rec.getStats().totalLogged).toBe(0);

    rec.start();
    rec.log('anomaly', 'important_bug', { detail: 'must survive eviction' });
    rec.mark('user noticed glitch');
    rec.log('fsm_transition', 'test_edge', { from: 'ENTERING', to: 'PLAYING' });
    for (let i = 0; i < 40; i++) {
      rec.log('mse_event', 'segment_buffered', { i });
    }
    const { jsonl, stats } = rec.stop({ download: false });
    expect(stats.droppedEvents).toBeGreaterThan(0);

    const parsed = jsonl
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    for (const line of parsed) {
      expect(line).toHaveProperty('seq');
      expect(line).toHaveProperty('tMs');
      expect(line).toHaveProperty('iso');
      expect(line).toHaveProperty('cat');
      expect(line).toHaveProperty('ev');
      expect(line).toHaveProperty('epoch');
      expect(line).toHaveProperty('state');
      expect(line).toHaveProperty('data');
    }
    expect(parsed[0].cat).toBe('session_header');
    expect(parsed[parsed.length - 1].cat).toBe('session_summary');
    expect(parsed.some((e) => e.cat === 'anomaly' && e.ev === 'important_bug')).toBe(true);
    expect(parsed.some((e) => e.cat === 'user_marker')).toBe(true);
    expect(parsed.some((e) => e.cat === 'fsm_transition')).toBe(true);

    // Privacy guard helper
    const input = document.createElement('input');
    const div = document.createElement('div');
    expect(isEditableElement(input)).toBe(true);
    expect(isEditableElement(div)).toBe(false);
    rec.destroy();
  });
});
