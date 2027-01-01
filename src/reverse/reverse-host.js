/**
 * Extension-origin hidden iframe host (`reverse-host.html`).
 *
 * Runs inside chrome-extension:// origin solely so `new Worker(gop-worker.js)`
 * bypasses YouTube's strict CSP and Trusted Types with zero console errors.
 *
 * Audio playback intentionally runs on a top-level page `AudioContext` in
 * `ReverseController` (created/resumed synchronously on user hotkey/click) so
 * Chrome and Brave autoplay policies never leave audio suspended inside a
 * cross-origin iframe.
 *
 * Security boundary: zero chrome.storage access, validates event.source ===
 * window.parent and the per-session nonce on every message (safe on file:///).
 */

(function () {
  const CHANNEL = 'vsc-reverse-host';
  let sessionNonce = null;
  let worker = null;
  let controlPort = null;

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

      const reportFatal = (detail) => {
        window.parent.postMessage(
          {
            channel: CHANNEL,
            type: 'error',
            nonce: sessionNonce,
            reason: 'worker-unavailable',
            detail: String(detail || 'worker error'),
          },
          '*'
        );
      };

      worker.onerror = (err) => {
        reportFatal(err?.message || 'worker error');
      };
      worker.onmessageerror = () => {
        reportFatal('worker message deserialization error');
      };

      worker.postMessage(
        {
          type: 'bootstrap',
          mainPort: mainChannel.port1,
          controlPort: ctrlChannel.port2,
          audioPort: null,
          memoryBudgetMB: msg.memoryBudgetMB,
          audioEnabled: Boolean(msg.audioEnabled),
          qualityMode: msg.qualityMode === 'saver' ? 'saver' : 'native',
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

    if (msg.type === 'close') {
      cleanup();
    }
  });

  window.addEventListener('pagehide', cleanup);
})();
