/**
 * ISOLATED-world Worker host manager (`content-bridge.js`).
 *
 * Mounts at most 1 hidden extension-origin `reverse-host.html` iframe per frame
 * (1x1px, opacity: 0.001, NOT display: none) so Worker + AudioWorklet execute
 * under extension CSP with zero page CSP/Trusted Types console errors.
 *
 * Strictly gated by `isActive() && getPreferences().reverseEnabled`.
 * Sends trusted `memoryBudgetMB` and `audioEnabled` solely from ISOLATED world.
 */

import {
  BRIDGE_MESSAGE_TYPES,
  FALLBACK_REASONS,
  MESSAGE_CHANNELS,
  REVERSE_DEFAULTS,
} from './constants.js';

export function createWorkerHost({ isActive, getPreferences }) {
  let activeSession = null;

  function destroySession(requestId) {
    if (!activeSession) {
      return;
    }
    if (requestId && activeSession.requestId !== requestId) {
      return;
    }
    const s = activeSession;
    activeSession = null;
    if (s.readyTimer !== null) {
      clearTimeout(s.readyTimer);
    }
    try {
      s.iframe.contentWindow?.postMessage(
        { channel: MESSAGE_CHANNELS.HOST_IFRAME, type: 'close', nonce: s.nonce },
        '*'
      );
    } catch {
      // ignore detached iframe
    }
    s.iframe.remove();
  }

  function postToMain(payload, transfer = []) {
    window.postMessage({ channel: MESSAGE_CHANNELS.MAIN_BRIDGE, ...payload }, '*', transfer);
  }

  function handleRequestSession(requestId) {
    const prefs = getPreferences();
    if (!isActive() || !prefs.reverseEnabled) {
      postToMain({
        type: BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE,
        requestId,
        reason: FALLBACK_REASONS.WORKER_UNAVAILABLE,
      });
      return;
    }

    // Enforce max 1 active Tier 1 Worker per frame (demote prior session cleanly)
    destroySession();

    const mount = document.body || document.documentElement;
    if (!mount) {
      postToMain({
        type: BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE,
        requestId,
        reason: FALLBACK_REASONS.IFRAME_BLOCKED,
      });
      return;
    }

    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    const iframe = document.createElement('iframe');
    iframe.src = chrome.runtime.getURL('reverse-host.html');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('allow', 'autoplay');
    iframe.style.cssText =
      'position:fixed;bottom:0;right:0;width:1px;height:1px;opacity:0.001;border:0;padding:0;margin:0;pointer-events:none;z-index:-1;';

    const session = {
      requestId,
      nonce,
      iframe,
      ready: false,
      readyTimer: null,
    };
    activeSession = session;

    session.readyTimer = setTimeout(() => {
      if (activeSession === session && !session.ready) {
        destroySession(requestId);
        postToMain({
          type: BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE,
          requestId,
          reason: FALLBACK_REASONS.IFRAME_BLOCKED,
        });
      }
    }, REVERSE_DEFAULTS.iframeReadyTimeoutMs);

    iframe.addEventListener(
      'load',
      () => {
        if (activeSession !== session) {
          return;
        }
        try {
          iframe.contentWindow?.postMessage(
            {
              channel: MESSAGE_CHANNELS.HOST_IFRAME,
              type: 'init',
              nonce,
              memoryBudgetMB: prefs.reverseMemoryBudgetMB,
              audioEnabled: prefs.reverseAudioEnabled,
            },
            '*'
          );
        } catch {
          destroySession(requestId);
          postToMain({
            type: BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE,
            requestId,
            reason: FALLBACK_REASONS.IFRAME_BLOCKED,
          });
        }
      },
      { once: true }
    );

    iframe.addEventListener(
      'error',
      () => {
        if (activeSession === session) {
          destroySession(requestId);
          postToMain({
            type: BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE,
            requestId,
            reason: FALLBACK_REASONS.IFRAME_BLOCKED,
          });
        }
      },
      { once: true }
    );

    mount.appendChild(iframe);
  }

  function onMessage(event) {
    const data = event.data;
    if (!data || typeof data !== 'object') {
      return;
    }

    // Messages from reverse-host.html iframe
    if (
      activeSession &&
      event.source === activeSession.iframe.contentWindow &&
      data.channel === MESSAGE_CHANNELS.HOST_IFRAME &&
      data.nonce === activeSession.nonce
    ) {
      if (data.type === 'ready' && data.mainPort) {
        activeSession.ready = true;
        if (activeSession.readyTimer !== null) {
          clearTimeout(activeSession.readyTimer);
          activeSession.readyTimer = null;
        }
        postToMain(
          {
            type: BRIDGE_MESSAGE_TYPES.SESSION_READY,
            requestId: activeSession.requestId,
            port: data.mainPort,
          },
          [data.mainPort]
        );
      } else if (data.type === 'error') {
        const reqId = activeSession.requestId;
        destroySession(reqId);
        postToMain({
          type: BRIDGE_MESSAGE_TYPES.SESSION_UNAVAILABLE,
          requestId: reqId,
          reason: data.reason || FALLBACK_REASONS.WORKER_UNAVAILABLE,
          detail: data.detail,
        });
      }
      return;
    }

    // Messages from MAIN world (ReverseController)
    if (event.source !== window || data.channel !== MESSAGE_CHANNELS.MAIN_BRIDGE) {
      return;
    }

    switch (data.type) {
      case BRIDGE_MESSAGE_TYPES.REQUEST_SESSION:
        if (typeof data.requestId === 'string') {
          handleRequestSession(data.requestId);
        }
        break;
      case BRIDGE_MESSAGE_TYPES.AUDIO_VOLUME:
        if (activeSession && activeSession.requestId === data.requestId) {
          activeSession.iframe.contentWindow?.postMessage(
            {
              channel: MESSAGE_CHANNELS.HOST_IFRAME,
              type: 'volume',
              nonce: activeSession.nonce,
              volume: data.volume,
              muted: data.muted,
            },
            '*'
          );
        }
        break;
      case BRIDGE_MESSAGE_TYPES.RESUME_AUDIO:
        if (activeSession && activeSession.requestId === data.requestId) {
          activeSession.iframe.contentWindow?.postMessage(
            {
              channel: MESSAGE_CHANNELS.HOST_IFRAME,
              type: 'resume-audio',
              nonce: activeSession.nonce,
            },
            '*'
          );
        }
        break;
      case BRIDGE_MESSAGE_TYPES.DESTROY_SESSION:
        destroySession(data.requestId);
        break;
    }
  }

  function onPageHide(event) {
    if (!event.persisted) {
      destroySession();
    }
  }

  window.addEventListener('message', onMessage);
  window.addEventListener('pagehide', onPageHide);

  return {
    sendKillSwitch: (disabled) => {
      if (disabled) {
        destroySession();
      }
      postToMain({
        type: disabled ? BRIDGE_MESSAGE_TYPES.DISABLE : BRIDGE_MESSAGE_TYPES.ENABLE,
      });
    },
    destroyAll: () => {
      destroySession();
    },
    dispose: () => {
      destroySession();
      window.removeEventListener('message', onMessage);
      window.removeEventListener('pagehide', onPageHide);
    },
  };
}
