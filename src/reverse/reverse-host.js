/**
 * Extension-origin hidden iframe host (`reverse-host.html`).
 *
 * Runs inside chrome-extension:// origin so BOTH `new Worker(gop-worker.js)`
 * AND `AudioContext.audioWorklet.addModule(reverse-audio-worklet.js)` bypass
 * YouTube's strict CSP and Trusted Types with zero console errors.
 *
 * Security boundary: zero chrome.storage access, validates event.source ===
 * window.parent and the per-session nonce on every message (safe on file:///).
 */

(function () {
  const CHANNEL = 'vsc-reverse-host';
  let sessionNonce = null;
  let worker = null;
  let controlPort = null;
  let audioCtx = null;
  let gainNode = null;
  let workletNode = null;
  let currentVolume = 1.0;
  let currentMuted = false;

  async function initAudio(sampleRate, numberOfChannels) {
    try {
      if (workletNode) {
        workletNode.disconnect();
        workletNode = null;
      }
      if (audioCtx && audioCtx.sampleRate !== sampleRate) {
        await audioCtx.close().catch(() => {});
        audioCtx = null;
        gainNode = null;
      }
      if (!audioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
          controlPort?.postMessage({ type: 'audio-state', state: 'failed' });
          return;
        }
        audioCtx = new AudioCtx({ sampleRate });
        gainNode = audioCtx.createGain();
        gainNode.gain.value = currentMuted ? 0 : currentVolume;
        gainNode.connect(audioCtx.destination);
        await audioCtx.audioWorklet.addModule(
          new URL('reverse-audio-worklet.js', location.href).href
        );
      }

      workletNode = new AudioWorkletNode(audioCtx, 'vsc-reverse-audio-sink', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [Math.min(2, Math.max(1, numberOfChannels))],
      });
      workletNode.connect(gainNode);

      const channel = new MessageChannel();
      workletNode.port.postMessage({ type: 'connect', port: channel.port1 }, [channel.port1]);
      controlPort?.postMessage({ type: 'audio-port', audioPort: channel.port2 }, [channel.port2]);
      controlPort?.postMessage({ type: 'audio-state', state: audioCtx.state });

      audioCtx.onstatechange = () => {
        if (audioCtx) {
          controlPort?.postMessage({ type: 'audio-state', state: audioCtx.state });
        }
      };
    } catch {
      controlPort?.postMessage({ type: 'audio-state', state: 'failed' });
    }
  }

  function cleanup() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
    if (controlPort) {
      try {
        controlPort.close();
      } catch {
        // ignore
      }
      controlPort = null;
    }
    if (workletNode) {
      try {
        workletNode.port.postMessage({ type: 'close' });
        workletNode.disconnect();
      } catch {
        // ignore
      }
      workletNode = null;
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
      gainNode = null;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) {
      return;
    }
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL) {
      return;
    }

    if (msg.type === 'init' && !worker) {
      sessionNonce = msg.nonce;
      try {
        const workerUrl = new URL('gop-worker.js', location.href).href;
        worker = new Worker(workerUrl);
      } catch (err) {
        window.parent.postMessage(
          {
            channel: CHANNEL,
            type: 'error',
            nonce: sessionNonce,
            reason: 'worker-unavailable',
            detail: String(err?.message || err),
          },
          '*'
        );
        return;
      }

      const mainChannel = new MessageChannel();
      const ctrlChannel = new MessageChannel();
      controlPort = ctrlChannel.port1;
      controlPort.onmessage = (e) => {
        const d = e.data;
        if (d && d.type === 'audio-init') {
          initAudio(d.sampleRate, d.numberOfChannels);
        }
      };

      worker.onerror = (err) => {
        window.parent.postMessage(
          {
            channel: CHANNEL,
            type: 'error',
            nonce: sessionNonce,
            reason: 'worker-unavailable',
            detail: String(err?.message || 'worker error'),
          },
          '*'
        );
      };

      worker.postMessage(
        {
          type: 'bootstrap',
          mainPort: mainChannel.port1,
          controlPort: ctrlChannel.port2,
          audioPort: null,
          memoryBudgetMB: msg.memoryBudgetMB,
          audioEnabled: Boolean(msg.audioEnabled),
        },
        [mainChannel.port1, ctrlChannel.port2]
      );

      window.parent.postMessage(
        {
          channel: CHANNEL,
          type: 'ready',
          nonce: sessionNonce,
          mainPort: mainChannel.port2,
        },
        '*',
        [mainChannel.port2]
      );
      return;
    }

    if (!sessionNonce || msg.nonce !== sessionNonce) {
      return;
    }

    if (msg.type === 'volume') {
      currentVolume = Number.isFinite(msg.volume) ? Math.max(0, Math.min(1, msg.volume)) : 1;
      currentMuted = Boolean(msg.muted);
      if (gainNode) {
        gainNode.gain.value = currentMuted ? 0 : currentVolume;
      }
    } else if (msg.type === 'resume-audio') {
      if (audioCtx && audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
    } else if (msg.type === 'close') {
      cleanup();
    }
  });

  window.addEventListener('pagehide', cleanup);
})();
