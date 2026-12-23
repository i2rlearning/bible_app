/*
 * Project file: js/app-shell.js
 * Purpose: Manages the shared application shell, service-worker registration,
 * backend health checks, reconnect recovery, and app-wide connectivity state.
 */

"use strict";

window.AppShell = (() => {
  const HEALTH_URL = "/api/health";
  const RECONNECT_RELOAD_KEY = "appShellReconnectReloadAttempted";
  const CONTROL_RECOVERY_KEY = "appShellControlRecoveryAttempted";
  const CONTROL_WAIT_MS = 1400;
  const STARTUP_PROBE_DELAY_MS = 300;
  const EXPECTED_RELEASE = "phase6-1-20261223-auth-recovery";
  const initialController = navigator.serviceWorker?.controller || null;
  let shellReady = false;
  let startupAttempt = null;
  let retryStartup = false;
  window.setTimeout(() => {
    const notice = document.getElementById("app-shell-readiness");
    if (!shellReady && notice) notice.textContent = "Editing is temporarily unavailable. Check your connection and try again.";
  }, CONTROL_WAIT_MS * 2);

  function setShellReady(value) {
    if (shellReady === value) return;
    shellReady = value;
    const studyApp = document.getElementById("study-app");
    if (studyApp) studyApp.inert = !value;
    const notice = document.getElementById("app-shell-readiness");
    if (notice) notice.hidden = value;
    window.dispatchEvent(new CustomEvent("app-shell-readiness-changed", { detail: { ready: value } }));
  }

  function queryWorker(worker, type, extra = {}) {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      const timeout = window.setTimeout(() => { channel.port1.close(); resolve(null); }, CONTROL_WAIT_MS);
      channel.port1.onmessage = ({ data }) => {
        window.clearTimeout(timeout);
        channel.port1.close();
        resolve(data);
      };
      try { worker.postMessage({ type, ...extra }, [channel.port2]); }
      catch (_error) { window.clearTimeout(timeout); channel.port1.close(); resolve(null); }
    });
  }

  function mayNavigateDuringStartup() {
    return !shellReady && window.__appShellStartupInteraction?.observed === false;
  }

  let registrationPromise = null;
  let probePromise = null;
  let controlRecoveryTimer = null;

  const degradedReasons = new Set();
  const serviceFailures = new Set();

  const state = {
    browserOnline:
      typeof navigator === "undefined"
        ? true
        : navigator.onLine !== false,
    appReachable: null,
    lastVerifiedAt: 0,
    lastReason: "startup"
  };

  if (state.browserOnline === false) {
    degradedReasons.add("offline-start");
  }

  if (
    canRegister() &&
    "serviceWorker" in navigator &&
    navigator.serviceWorker.controller
  ) {
    try {
      sessionStorage.removeItem(
        CONTROL_RECOVERY_KEY
      );
    } catch (_error) {
      // Recovery bookkeeping is optional.
    }
  }

  function canRegister() {
    return (
      "serviceWorker" in navigator &&
      (
        window.location.protocol === "https:" ||
        window.location.hostname === "localhost"
      )
    );
  }

  function getState() {
    return Object.freeze({
      browserOnline: state.browserOnline,
      appReachable: state.appReachable,
      connectionIssue:
        state.browserOnline === false ||
        state.appReachable === false ||
        serviceFailures.size > 0,
      degradedReasons: [...degradedReasons],
      serviceFailures: [...serviceFailures],
      lastVerifiedAt: state.lastVerifiedAt,
      lastReason: state.lastReason
    });
  }

  function dispatchState(reason) {
    state.lastReason = reason || state.lastReason;

    window.dispatchEvent(
      new CustomEvent(
        "app-connectivity-changed",
        {
          detail: getState()
        }
      )
    );
  }

  function updateState(partial, reason) {
    Object.assign(state, partial);
    dispatchState(reason);
  }

  function register() {
    if (!canRegister()) {
      return Promise.resolve(null);
    }

    if (!registrationPromise) {
      registrationPromise =
        navigator.serviceWorker
          .register(
            "/service-worker.js",
            {
              scope: "/"
            }
          )
          .then(registration => {
            const observe = worker => {
              if (!worker) return;
              worker.addEventListener("statechange", () => {
                if (worker.state === "installed" && !shellReady) void ensureControlled();
              });
            };
            observe(registration.installing);
            registration.addEventListener("updatefound", () => observe(registration.installing));
            return registration;
          }).catch((error) => {
            registrationPromise = null;
            console.warn(
              "Application shell registration failed:",
              error
            );
            return null;
          });
    }

    return registrationPromise;
  }

  function ready() {
    if (!canRegister()) {
      return Promise.resolve(null);
    }

    return register().then(registration => registration ? navigator.serviceWorker.ready : null)
      .catch(() => null);
  }

  function readSessionFlag(key) {
    try {
      return sessionStorage.getItem(key);
    } catch (_error) {
      return null;
    }
  }

  function writeSessionFlag(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch (_error) {
      // Control recovery must still work when session storage is unavailable.
    }
  }

  function clearSessionFlag(key) {
    try {
      sessionStorage.removeItem(key);
    } catch (_error) {
      // Recovery bookkeeping is optional.
    }
  }

  function scheduleControlRecoveryNavigation(allowControlled = false) {
    if (!mayNavigateDuringStartup()) return false;
    if (navigator.serviceWorker.controller && !allowControlled) return false;

    if (
      readSessionFlag(CONTROL_RECOVERY_KEY) === "1" ||
      controlRecoveryTimer
    ) {
      return false;
    }

    writeSessionFlag(
      CONTROL_RECOVERY_KEY,
      "1"
    );

    controlRecoveryTimer = window.setTimeout(
      () => {
        controlRecoveryTimer = null;

        if (!mayNavigateDuringStartup()) {
          clearSessionFlag(CONTROL_RECOVERY_KEY);
          return;
        }

        window.location.replace(
          window.location.href
        );
      },
      80
    );

    return true;
  }

  async function ensureControlled() {
    if (!canRegister()) {
      return null;
    }
    if (shellReady) return navigator.serviceWorker.controller;
    if (startupAttempt) { retryStartup = true; return startupAttempt; }
    startupAttempt = (async () => {
      const controller = navigator.serviceWorker.controller;
      if (controller) {
        const identity = await queryWorker(controller, "app-shell-release-check");
        if (controller !== navigator.serviceWorker.controller) return null;
        if (identity?.verified === true && identity.release === EXPECTED_RELEASE) {
          if (controller === initialController) {
            clearSessionFlag(CONTROL_RECOVERY_KEY);
            setShellReady(true);
            return controller;
          }
          scheduleControlRecoveryNavigation(true);
          return null;
        }
      }
      const registration = await Promise.race([
        ready(), new Promise(resolve => window.setTimeout(() => resolve(null), CONTROL_WAIT_MS))
      ]);
      if (!controller && registration?.active) scheduleControlRecoveryNavigation();
      return null;
    })().finally(() => {
      startupAttempt = null;
      if (retryStartup && !shellReady) { retryStartup = false; queueMicrotask(() => void ensureControlled()); }
    });
    return startupAttempt;
  }

  function shouldReloadAfterReconnect() {
    return (
      state.browserOnline !== false &&
      state.appReachable === true &&
      degradedReasons.size > 0
    );
  }

  function reloadAfterReconnectIfNeeded() {
    if (shellReady) return;
    if (!shouldReloadAfterReconnect()) {
      return;
    }

    try {
      if (
        sessionStorage.getItem(
          RECONNECT_RELOAD_KEY
        ) === "1"
      ) {
        return;
      }

      sessionStorage.setItem(
        RECONNECT_RELOAD_KEY,
        "1"
      );
    } catch (_error) {
      // If session storage is unavailable, still allow one recovery reload.
    }

    void ensureControlled();
  }

  async function probe(options = {}) {
    if (probePromise) {
      return probePromise;
    }

    if (
      typeof navigator !== "undefined" &&
      navigator.onLine === false
    ) {
      updateState(
        {
          browserOnline: false,
          appReachable: false,
          lastVerifiedAt: Date.now()
        },
        options.reason || "browser-offline"
      );

      return getState();
    }

    const timeoutMs =
      Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : 4500;

    probePromise = (async () => {
      const controller =
        new AbortController();

      const timeoutId =
        window.setTimeout(
          () => controller.abort(),
          timeoutMs
        );

      try {
        const url = new URL(
          HEALTH_URL,
          window.location.origin
        );

        url.searchParams.set(
          "connectivity",
          Date.now().toString()
        );

        const response = await fetch(
          url.toString(),
          {
            method: "GET",
            credentials: "same-origin",
            cache: "no-store",
            signal: controller.signal
          }
        );

        updateState(
          {
            browserOnline: true,
            appReachable: response.ok,
            lastVerifiedAt: Date.now()
          },
          options.reason || "probe"
        );

        if (response.ok) {
          reloadAfterReconnectIfNeeded();
        }
      } catch (_error) {
        updateState(
          {
            browserOnline:
              navigator.onLine !== false,
            appReachable: false,
            lastVerifiedAt: Date.now()
          },
          options.reason || "probe-failed"
        );
      } finally {
        window.clearTimeout(timeoutId);
        probePromise = null;
      }

      return getState();
    })();

    return probePromise;
  }

  function markDegraded(reason) {
    const normalized =
      String(reason || "unknown").trim();

    if (!normalized) {
      return;
    }

    degradedReasons.add(normalized);
    dispatchState("degraded");

    if (state.appReachable === true) {
      reloadAfterReconnectIfNeeded();
    }
  }

  function clearDegraded(reason) {
    const normalized =
      String(reason || "").trim();

    if (normalized) {
      degradedReasons.delete(normalized);
    }

    if (degradedReasons.size === 0) {
      try {
        sessionStorage.removeItem(
          RECONNECT_RELOAD_KEY
        );
      } catch (_error) {
        // Recovery bookkeeping is optional.
      }
    }

    dispatchState("degraded-cleared");
  }

  function reportNetworkFailure(serviceName) {
    const normalized =
      String(serviceName || "network").trim();

    serviceFailures.add(normalized);
    dispatchState("service-failure");
  }

  function reportNetworkSuccess(serviceName) {
    const normalized =
      String(serviceName || "network").trim();

    serviceFailures.delete(normalized);
    dispatchState("service-recovered");

    if (
      degradedReasons.size > 0 &&
      state.browserOnline !== false &&
      state.appReachable !== true
    ) {
      probe({
        reason: `${normalized}-recovered`
      });
    }
  }

  function hasServiceFailure(serviceName) {
    return serviceFailures.has(
      String(serviceName || "network").trim()
    );
  }

  if (canRegister()) {
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => {
        if (navigator.serviceWorker.controller) {
          if (controlRecoveryTimer) {
            window.clearTimeout(
              controlRecoveryTimer
            );
            controlRecoveryTimer = null;
          }

          clearSessionFlag(
            CONTROL_RECOVERY_KEY
          );
          if (!shellReady) void ensureControlled();
        }
      }
    );

    navigator.serviceWorker.addEventListener(
      "message",
      (event) => {
        if (
          event.data &&
          event.data.type ===
            "app-shell-active" &&
          !shellReady
        ) {
          ensureControlled();
        }
      }
    );
  }

  window.addEventListener(
    "offline",
    () => {
      updateState(
        {
          browserOnline: false,
          appReachable: false,
          lastVerifiedAt: Date.now()
        },
        "browser-offline"
      );
    }
  );

  window.addEventListener(
    "online",
    () => {
      serviceFailures.clear();

      updateState(
        {
          browserOnline: true
        },
        "browser-online"
      );

      probe({
        reason: "browser-online"
      });
      if (!shellReady) void ensureControlled();
    }
  );

  window.addEventListener(
    "focus",
    () => {
      if (
        navigator.onLine !== false &&
        (
          state.appReachable === false ||
          degradedReasons.size > 0
        )
      ) {
        probe({ reason: "focus" });
      }
    }
  );

  document.addEventListener(
    "visibilitychange",
    () => {
      if (
        document.visibilityState === "visible" &&
        navigator.onLine !== false &&
        (
          state.appReachable === false ||
          degradedReasons.size > 0
        )
      ) {
        probe({
          reason: "visibility"
        });
      }
    }
  );

  window.addEventListener(
    "pageshow",
    () => {
      if (
        navigator.onLine !== false &&
        state.appReachable !== true
      ) {
        probe({ reason: "pageshow" });
      }
    }
  );

  register().then(() => {
    ensureControlled();
  });

  window.setTimeout(
    () => {
      probe({ reason: "startup" });
    },
    STARTUP_PROBE_DELAY_MS
  );

  return Object.freeze({
    register,
    ready,
    ensureControlled,
    probe,
    getState,
    markDegraded,
    clearDegraded,
    reportNetworkFailure,
    reportNetworkSuccess,
    hasServiceFailure,
    isReady: () => shellReady
  });
})();
