/*
 * Project file: js/auth.js
 * Purpose: Handles front-end authentication and session UI, including login,
 * signup, logout, Clerk session checks, and access to authenticated tools.
 */

// This file handles front-end login/session helper

// =========================================================================
//  CORE DOM LOGIC & API SETUP (Runs Instantly)
// =========================================================================
document.addEventListener("DOMContentLoaded", () => {
  console.log("DOM fully loaded. Core scripts and API.bible can execute now.");

  const loginButton = document.getElementById("login");
  const signupButton = document.getElementById("signup");
  const logoutButton = document.getElementById("logout");
  const myNotesModal = document.getElementById("myNotesModal");

  // ==========================================
  // UI & MODAL FUNCTIONS
  // ==========================================
  function toggleModal(modal, show) {
    if (!modal) return;

    if (show) {
      modal.style.display = "flex";
      modal.classList.add("is-open");
    } else {
      modal.style.display = "none";
      modal.classList.remove("is-open");
    }
  }

  // =========================================================================
  // CENTRAL AUTHENTICATION STATE RESOLVER AND RENDERER
  //
  // This is the only section that decides Login/Logout visibility, enabled
  // state, private navigation access, and editor lock/unlock behavior.
  //
  // If authentication UI behaves unexpectedly, start troubleshooting here.
  // =========================================================================
  const AUTH_STATE = Object.freeze({
    CHECKING: "checking",
    SIGNED_IN_ONLINE: "signed-in-online",
    SIGNED_IN_OFFLINE: "signed-in-offline",
    SIGNED_OUT_ONLINE: "signed-out-online",
    SIGNED_OUT_OFFLINE: "signed-out-offline",
    LOGOUT_PENDING: "logout-pending"
  });

  let currentAuthState = AUTH_STATE.CHECKING;
  let presentedAuthorizedOwner = "";
  let establishedLogoutOwner = "";
  let lastKnownClerkUser = null;
  let lastKnownClerkUserGeneration = null;
  let authTransitionSequence = 0;
  let serverAuthProbePromise = null;
  let myNotesOwner = "";
  let myNotesGeneration = 0;
  let allMyNotes = [];

  function invalidateMyNotes() {
    myNotesGeneration += 1;
    myNotesOwner = "";
    allMyNotes = [];
    toggleModal(myNotesModal, false);
    document.getElementById("myNotesTableBody")?.replaceChildren();
    const status = document.getElementById("myNotesStatus");
    if (status) status.textContent = "";
    const search = document.getElementById("myNotesSearch");
    if (search) search.value = "";
  }

  function myNotesContextIsCurrent(owner, generation) {
    return Boolean(owner && owner === myNotesOwner && generation === myNotesGeneration &&
      currentAuthState === AUTH_STATE.SIGNED_IN_ONLINE &&
      String(window.UserData?.getLiveAuthenticatedUserId?.() || "") === owner &&
      myNotesModal?.classList.contains("is-open"));
  }

  function authConnectionIsOnline() {
    const state = window.AppShell?.getState?.() || {};

    return (
      navigator.onLine !== false &&
      state.browserOnline !== false &&
      state.appReachable !== false &&
      state.connectionIssue !== true
    );
  }

  function resolveAuthState(clerkUser) {
    const online = authConnectionIsOnline();

    if (clerkUser) {
      return online
        ? AUTH_STATE.SIGNED_IN_ONLINE
        : AUTH_STATE.SIGNED_IN_OFFLINE;
    }

    return online
      ? AUTH_STATE.SIGNED_OUT_ONLINE
      : AUTH_STATE.SIGNED_OUT_OFFLINE;
  }

  function setPrivateNavigationEnabled(enabled) {
    const myNotesLink =
      document.getElementById("openMyNotes");

    if (myNotesLink) {
      myNotesLink.classList.toggle(
        "disabled",
        !enabled
      );
      myNotesLink.setAttribute(
        "aria-disabled",
        enabled ? "false" : "true"
      );
    }

    const studyDeskBtn =
      document.getElementById(
        "landing-study-desk-action"
      );

    if (studyDeskBtn) {
      studyDeskBtn.disabled = !enabled;

      if (enabled) {
        studyDeskBtn.removeAttribute("title");
      } else {
        studyDeskBtn.setAttribute(
          "title",
          "Log in to access your Study Desk"
        );
      }
    }

    const studyDeskLink =
      document.getElementById("openStudyDesk");

    if (studyDeskLink) {
      studyDeskLink.classList.toggle(
        "disabled",
        !enabled
      );
      studyDeskLink.setAttribute(
        "aria-disabled",
        enabled ? "false" : "true"
      );
    }
  }

  function setLoginControl({
    visible,
    enabled,
    title = ""
  }) {
    if (!loginButton) return;

    loginButton.style.display =
      visible ? "" : "none";
    loginButton.disabled = !enabled;
    loginButton.title = title;
  }

  function setLogoutControl({
    visible,
    enabled,
    title = ""
  }) {
    if (!logoutButton) return;

    logoutButton.style.display =
      visible ? "" : "none";
    logoutButton.disabled = !enabled;
    logoutButton.title = title;
  }

  function renderAuthState(
    state,
    clerkUser = null,
    { dispatch = true } = {}
  ) {
    const nextOwner = state === AUTH_STATE.SIGNED_IN_ONLINE ? String(clerkUser?.id || "") : "";
    if (state === AUTH_STATE.SIGNED_IN_ONLINE || state === AUTH_STATE.SIGNED_IN_OFFLINE) {
      presentedAuthorizedOwner = String(clerkUser?.id || "");
    } else if ([AUTH_STATE.SIGNED_OUT_ONLINE, AUTH_STATE.SIGNED_OUT_OFFLINE, AUTH_STATE.LOGOUT_PENDING].includes(state)) {
      presentedAuthorizedOwner = "";
    }
    if (!nextOwner || (myNotesOwner && myNotesOwner !== nextOwner)) invalidateMyNotes();
    if (nextOwner) myNotesOwner = nextOwner;
    currentAuthState = state;

    document.documentElement.dataset.authState =
      state;

    if (signupButton) {
      signupButton.style.display = "none";
    }

    let signedIn = false;
    let offline = false;
    let logoutPending = false;

    switch (state) {
      case AUTH_STATE.CHECKING:
        setLoginControl({
          visible: false,
          enabled: false
        });
        setLogoutControl({
          visible: false,
          enabled: false
        });
        setPrivateNavigationEnabled(false);

        if (
          typeof lockEditorTools === "function"
        ) {
          lockEditorTools();
        }
        break;

      case AUTH_STATE.SIGNED_IN_ONLINE:
        signedIn = true;

        setLoginControl({
          visible: false,
          enabled: false
        });
        setLogoutControl({
          visible: true,
          enabled: true
        });
        setPrivateNavigationEnabled(true);

        if (
          typeof unlockEditorTools ===
          "function"
        ) {
          unlockEditorTools();
        }
        break;

      case AUTH_STATE.SIGNED_IN_OFFLINE:
        signedIn = true;
        offline = true;

        setLoginControl({
          visible: false,
          enabled: false
        });
        setLogoutControl({
          visible: true,
          enabled: true,
          title:
            "Logout will be completed when the connection returns"
        });
        setPrivateNavigationEnabled(true);

        if (
          typeof unlockEditorTools ===
          "function"
        ) {
          unlockEditorTools();
        }
        break;

      case AUTH_STATE.SIGNED_OUT_ONLINE:
        setLoginControl({
          visible: true,
          enabled: true
        });
        setLogoutControl({
          visible: false,
          enabled: false
        });
        setPrivateNavigationEnabled(false);

        if (
          typeof lockEditorTools === "function"
        ) {
          lockEditorTools();
        }
        break;

      case AUTH_STATE.SIGNED_OUT_OFFLINE:
        offline = true;

        setLoginControl({
          visible: true,
          enabled: false,
          title:
            "An internet connection is required to log in"
        });
        setLogoutControl({
          visible: false,
          enabled: false
        });
        setPrivateNavigationEnabled(false);

        if (
          typeof lockEditorTools === "function"
        ) {
          lockEditorTools();
        }
        break;

      case AUTH_STATE.LOGOUT_PENDING:
        offline = !authConnectionIsOnline();
        logoutPending = true;

        setLoginControl({
          visible: true,
          enabled: false,
          title: offline
            ? "Logout will finish when the connection returns"
            : "Finishing logout..."
        });
        setLogoutControl({
          visible: false,
          enabled: false
        });
        setPrivateNavigationEnabled(false);
        clearPrivateAuthenticatedUI();
        break;

      default:
        console.warn(
          "Unknown authentication UI state:",
          state
        );

        renderAuthState(
          AUTH_STATE.CHECKING,
          null,
          { dispatch }
        );
        return;
    }

    if (!dispatch) {
      return;
    }

    window.dispatchEvent(
      new CustomEvent(
        "auth-state-changed",
        {
          detail: {
            state,
            signedIn,
            offline,
            logoutPending,
            userId: signedIn
              ? String(clerkUser?.id || "")
              : ""
          }
        }
      )
    );
  }

  async function probeServerAuthentication() {
    if (!authConnectionIsOnline()) {
      return {
        resolved: false,
        user: null
      };
    }

    if (serverAuthProbePromise) {
      return serverAuthProbePromise;
    }

    serverAuthProbePromise = (async () => {
      try {
        const authorizationGeneration = await window.UserData.getAuthorizationGeneration();
        const statusResponse = await fetch(
          "/api/auth-status",
          {
            method: "GET",
            credentials: "include",
            cache: "no-store"
          }
        );

        if (!statusResponse.ok) {
          return {
            resolved: false,
            user: null
          };
        }

        const status =
          await statusResponse.json();

        if (status?.signedIn !== true) {
          return {
            resolved: true,
            user: null
          };
        }

        const proof = await window.UserData.verifyServerIdentity();
        const userId = String(proof?.owner || "");

        if (!userId) {
          return {
            resolved: false,
            user: null
          };
        }

        return {
          resolved: true,
          user: { id: userId },
          authorizationGeneration,
          proof
        };
      } catch (error) {
        console.warn(
          "Could not confirm authentication with the server:",
          error
        );

        return {
          resolved: false,
          user: null
        };
      }
    })();

    try {
      return await serverAuthProbePromise;
    } finally {
      serverAuthProbePromise = null;
    }
  }

  async function refreshAuthState(
    clerkUser = lastKnownClerkUser,
    expectedGeneration = null
  ) {
    const transition = authTransitionSequence;
    const refreshGeneration = await window.UserData.getAuthorizationGeneration();
    if (transition !== authTransitionSequence ||
        (expectedGeneration !== null && expectedGeneration !== refreshGeneration)) return;
    if (clerkUser === lastKnownClerkUser && lastKnownClerkUserGeneration !== refreshGeneration) clerkUser = null;

    const pendingLogoutUserId =
      await window.UserData
        ?.getPendingRemoteLogoutUserId?.();

    if (await window.UserData.getAuthorizationGeneration() !== refreshGeneration || transition !== authTransitionSequence) return;

    if (pendingLogoutUserId) {
      renderAuthState(
        AUTH_STATE.LOGOUT_PENDING,
        null
      );

      if (authConnectionIsOnline()) {
        await completePendingRemoteLogout();
      }

      return;
    }

    if (clerkUser) {
      if (!authConnectionIsOnline()) {
        const trusted = await window.UserData.getTrustedOfflineAuthorization();
        if (!trusted || trusted.userId !== String(clerkUser.id || "") || trusted.generation !== refreshGeneration ||
            transition !== authTransitionSequence || await window.UserData.getAuthorizationGeneration() !== refreshGeneration) {
          renderAuthState(AUTH_STATE.CHECKING, null);
          return;
        }
        lastKnownClerkUser = clerkUser;
        lastKnownClerkUserGeneration = refreshGeneration;
        renderAuthState(AUTH_STATE.SIGNED_IN_OFFLINE, clerkUser);
        return;
      }
      if (currentAuthState !== AUTH_STATE.SIGNED_IN_ONLINE ||
          String(lastKnownClerkUser?.id || "") !== String(clerkUser.id || "") ||
          lastKnownClerkUserGeneration !== refreshGeneration) {
        renderAuthState(AUTH_STATE.CHECKING, null);
        const proof = await window.UserData.verifyServerIdentity(String(clerkUser.id || ""));
        if (!proof || proof.owner !== String(clerkUser.id || "") || proof.generation !== refreshGeneration ||
            transition !== authTransitionSequence) return;
        const established = await window.UserData.establishAuthorizedOwner(proof.owner, refreshGeneration, proof);
        if (!established || transition !== authTransitionSequence) {
          if (!established && transition === authTransitionSequence) {
            const context = await window.UserOfflineDB?.getAuthorizationContext?.(proof.owner);
            if (transition === authTransitionSequence && context?.activeOwner && context.activeOwner !== proof.owner) {
              establishedLogoutOwner = context.activeOwner;
              setLogoutControl({ visible: true, enabled: true, title: "Log out before signing in with another account" });
            }
          }
          return;
        }
        const remembered = await window.UserData.rememberVerifiedAuthenticatedUser(proof.owner, established.generation);
        if (!remembered || transition !== authTransitionSequence ||
            await window.UserData.getAuthorizationGeneration() !== established.generation) return;
        lastKnownClerkUser = clerkUser;
        lastKnownClerkUserGeneration = established.generation;
        renderAuthState(resolveAuthState(clerkUser), clerkUser);
        return;
      }
      lastKnownClerkUser = clerkUser;
      lastKnownClerkUserGeneration = refreshGeneration;
      renderAuthState(
        resolveAuthState(clerkUser),
        clerkUser
      );
      return;
    }

    if (authConnectionIsOnline()) {
      /*
       * Clerk can briefly report no user while restoring or re-checking an
       * existing browser session. If the UI is already in a confirmed signed-in
       * state, keep that presentation stable while the server re-confirms it.
       * This avoids needlessly hiding and re-showing the Logout control.
       */
      const preserveSignedInPresentation =
        currentAuthState ===
          AUTH_STATE.SIGNED_IN_ONLINE ||
        currentAuthState ===
          AUTH_STATE.SIGNED_IN_OFFLINE;

      if (!preserveSignedInPresentation) {
        renderAuthState(
          AUTH_STATE.CHECKING,
          null
        );
      }

      const serverAuth =
        await probeServerAuthentication();

      if (!serverAuth.resolved) {
        return;
      }

      if (serverAuth.user) {
        if (presentedAuthorizedOwner && String(serverAuth.user.id || "") !== presentedAuthorizedOwner) {
          window.dispatchEvent(new CustomEvent("auth-owner-transition-start"));
          renderAuthState(AUTH_STATE.CHECKING, null);
        }
        try {
          if (serverAuth.authorizationGeneration !== refreshGeneration || transition !== authTransitionSequence ||
              await window.UserData.getAuthorizationGeneration() !== refreshGeneration) return;
          const established = await window.UserData.establishAuthorizedOwner(serverAuth.user.id, refreshGeneration, serverAuth.proof);
          if (!established || transition !== authTransitionSequence) {
            if (!established && transition === authTransitionSequence) {
              const context = await window.UserOfflineDB?.getAuthorizationContext?.(serverAuth.user.id);
              if (transition === authTransitionSequence && context?.activeOwner && context.activeOwner !== String(serverAuth.user.id || "")) {
                establishedLogoutOwner = context.activeOwner;
                setLogoutControl({ visible: true, enabled: true, title: "Log out before signing in with another account" });
              }
            }
            return;
          }
          const remembered = await window.UserData
            ?.rememberVerifiedAuthenticatedUser?.(
              serverAuth.user.id, established.generation
            );
          if (!remembered || await window.UserData.getAuthorizationGeneration() !== established.generation ||
              transition !== authTransitionSequence) return;
          lastKnownClerkUserGeneration = established.generation;
        } catch (error) {
          console.warn(
            "Could not record server-verified user identity locally:",
            error
          );
          return;
        }

        lastKnownClerkUser = serverAuth.user;
        renderAuthState(
          AUTH_STATE.SIGNED_IN_ONLINE,
          serverAuth.user
        );
        return;
      }

      if (await window.UserData.getAuthorizationGeneration() !== refreshGeneration || transition !== authTransitionSequence) return;
      lastKnownClerkUser = null;
      lastKnownClerkUserGeneration = null;

      renderAuthState(
        AUTH_STATE.SIGNED_OUT_ONLINE,
        null
      );
      return;
    }

    const trustedOfflineProfile =
      await getTrustedOfflineProfile();

    if (await window.UserData.getAuthorizationGeneration() !== refreshGeneration || transition !== authTransitionSequence) return;

    if (trustedOfflineProfile) {
      renderAuthState(
        AUTH_STATE.SIGNED_IN_OFFLINE,
        {
          id: trustedOfflineProfile.userId
        }
      );
      return;
    }

    renderAuthState(
      AUTH_STATE.SIGNED_OUT_OFFLINE,
      null
    );
  }

  window.updateAuthUI = function (clerkUser) {
    refreshAuthState(
      clerkUser || null
    ).catch((error) => {
      console.warn(
        "Could not refresh authentication UI:",
        error
      );
    });
  };

  window.getCurrentAuthUIState =
    function () {
      return currentAuthState;
    };
  window.getClerkInitializationTransition = () => authTransitionSequence;

  renderAuthState(
    AUTH_STATE.CHECKING,
    null,
    { dispatch: false }
  );

  // ==========================================
  // CLERK ACTION HELPERS
  // ==========================================
  function getClerkObject() {
    return window.Clerk || window.clerk || null;
  }

  async function userHasPendingLogout(userId) {
    if (
      !userId ||
      !window.UserData?.hasPendingRemoteLogout
    ) {
      return false;
    }

    try {
      return await window.UserData.hasPendingRemoteLogout(
        String(userId)
      );
    } catch (error) {
      console.warn(
        "Could not check pending logout state:",
        error
      );
      return false;
    }
  }

  async function getTrustedOfflineProfile() {
    if (authConnectionIsOnline()) {
      return null;
    }

    if (!window.UserData) {
      return null;
    }

    try {
      const trusted = await window.UserData.getTrustedOfflineAuthorization();
      return trusted?.profile || null;
    } catch (error) {
      console.warn(
        "Could not resolve trusted offline user:",
        error
      );
      return null;
    }
  }

  function clearPrivateAuthenticatedUI() {
    if (
      typeof window.clearPrivateEditorStateForLogout ===
      "function"
    ) {
      window.clearPrivateEditorStateForLogout();
      return;
    }

    if (typeof lockEditorTools === "function") {
      lockEditorTools();
    }
  }

  async function completePendingRemoteLogout() {
    const pendingUserId =
      await window.UserData
        ?.getPendingRemoteLogoutUserId?.();

    if (!pendingUserId) {
      return false;
    }
    const pendingProfile = await window.UserData.getStoredProfile(pendingUserId);
    const logoutGeneration = pendingProfile?.authorizationGeneration ?? 0;

    renderAuthState(
      AUTH_STATE.LOGOUT_PENDING,
      null
    );

    if (!authConnectionIsOnline()) {
      return true;
    }

    const clerkObj = getClerkObject();

    try {
      if (!clerkObj) {
        return true;
      }

      if (clerkObj.user) {
        if (typeof clerkObj.signOut !== "function") {
          return true;
        }

        await clerkObj.signOut();
      }

      const cleared = await window.UserData
        ?.clearPendingRemoteLogout?.(
          pendingUserId, logoutGeneration
        );
      if (!cleared) return true;

      lastKnownClerkUser = null;
      lastKnownClerkUserGeneration = null;

      renderAuthState(
        resolveAuthState(null),
        null
      );

      return true;
    } catch (error) {
      console.warn(
        "Remote logout is still pending:",
        error
      );

      renderAuthState(
        AUTH_STATE.LOGOUT_PENDING,
        null
      );

      return true;
    }
  }

  window.applyClerkAuthState =
    async function (clerkUser, recoveryContext = null) {
      if (recoveryContext && recoveryContext.transition !== authTransitionSequence) return;
      authTransitionSequence += 1;
      const transition = authTransitionSequence;
      const candidateOwner = String(clerkUser?.id || "");
      if (candidateOwner && presentedAuthorizedOwner && candidateOwner !== presentedAuthorizedOwner) {
        window.dispatchEvent(new CustomEvent("auth-owner-transition-start"));
        renderAuthState(AUTH_STATE.CHECKING, null);
      }
      window.UserData?.noteEmergencyOwnerTransition?.(String(clerkUser?.id || ""));
      if (!clerkUser?.id || (myNotesOwner && String(clerkUser.id) !== myNotesOwner)) invalidateMyNotes();
      if (!clerkUser) { lastKnownClerkUser = null; lastKnownClerkUserGeneration = null; }

      try {
        await refreshAuthState(clerkUser || null, recoveryContext?.generation ?? null);
      } catch (error) {
        invalidateMyNotes();
        throw error;
      }
    };

  function refreshAuthStateForConnectivity() {
    refreshAuthState(
      getClerkObject()?.user ||
      lastKnownClerkUser ||
      null
    ).catch((error) => {
      console.warn(
        "Could not refresh authentication state after connectivity changed:",
        error
      );
    });
  }

  window.addEventListener(
    "online",
    refreshAuthStateForConnectivity
  );

  window.addEventListener(
    "offline",
    refreshAuthStateForConnectivity
  );

  window.addEventListener(
    "app-connectivity-changed",
    refreshAuthStateForConnectivity
  );

  async function openLogin() {
  console.log("Login button clicked");

  const clerkObj = getClerkObject();

  if (!clerkObj) {
    alert("Clerk is still loading. Please try again in a moment.");
    return;
  }

  if (typeof clerkObj.openSignIn === "function") {
    clerkObj.openSignIn({
      forceRedirectUrl: window.location.href,
      signUpForceRedirectUrl: window.location.href,
      oauthFlow: "popup"
    });
    return;
  }

  window.location.href = "sign-in.html?redirect=" + encodeURIComponent(window.location.href);
}

async function openSignup() {
  console.log("Signup button clicked");

  const clerkObj = getClerkObject();

  if (!clerkObj) {
    alert("Clerk is still loading. Please try again in a moment.");
    return;
  }

  if (typeof clerkObj.openSignUp === "function") {
    clerkObj.openSignUp({
      forceRedirectUrl: window.location.href,
      signInForceRedirectUrl: window.location.href,
      oauthFlow: "popup"
    });
    return;
  }

  window.location.href = "sign-up.html?redirect=" + encodeURIComponent(window.location.href);
}

  // ==========================================
  // BACKEND FETCH UTILITIES
  // ==========================================
  async function getJson(url) {
    const requestUrl = new URL(url, window.location.origin);
    requestUrl.searchParams.set("_", Date.now().toString());
  
    const response = await fetch(requestUrl.toString(), {
      method: "GET",
      credentials: "include",
      cache: "no-store"
    });
  
    const result = await response.json();
  
    if (!response.ok) {
      throw new Error(result.message || "Request failed");
    }
  
    return result;
  }

  async function postJson(url, data = {}) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      credentials: "include",
      body: JSON.stringify(data)
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(result.message || "Request failed");
    }

    return result;
  }

  window.authPostJson = postJson;
  window.authGetJson = getJson;

  // ==========================================
  // INACTIVITY LOGIC - DISABLED
  // ==========================================
  // The previous 30-minute inactivity timer has been disabled.
  // Users now stay logged in until they manually log out or Clerk ends the session.
  //
  // Disabled timer features from the old version:
  // - lastActivityTime
  // - inactivityInterval
  // - inactivityPromptOpen
  // - INACTIVITY_LIMIT
  // - startInactivityWatcher()
  // - stopInactivityWatcher()
  // - checkInactivityNow()
  // - markActivityAndResetTimer()
  // - showInactivityPrompt()
  // - logoutFromInactivity()
  // - visibility/focus/pageshow/activity listeners for inactivity tracking

  // ==========================================
  // NOTES MANAGEMENT & RENDERING LOGIC
  // ==========================================
  let reloadPageAfterMyNotesClose = false;

  function getCurrentBiblePageKeyForMyNotes() {
    const urlParams = new URLSearchParams(window.location.search);

    const bibleVersionID =
      urlParams.get("version") ||
      urlParams.get("bible") ||
      urlParams.get("bibleId") ||
      "";

    const bibleChapterID =
      urlParams.get("chapter") ||
      urlParams.get("chapterId") ||
      "";

    if (!bibleVersionID || !bibleChapterID) {
      return "";
    }

    return `${bibleVersionID}::${bibleChapterID}`;
  }

  function closeMyNotesModalAndRefreshIfNeeded() {
    invalidateMyNotes();
    const live = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
    if (currentAuthState === AUTH_STATE.SIGNED_IN_ONLINE && live) myNotesOwner = live;

    if (reloadPageAfterMyNotesClose) {
      reloadPageAfterMyNotesClose = false;
      if (window.UserOfflineDB?.hasEmergencySnapshots?.()) {
        window.alert("The page was not reloaded because unsaved recovery content is held only in this window. Save or export it before leaving. The current page may need to be refreshed afterward.");
        return;
      }
      window.location.reload();
    }
  }

  function formatSavedContent(note) {
    const parts = [];

    if (note.hasQuillNotes) {
      parts.push("Notes");
    }

    if (note.hasHighlights) {
      parts.push("Highlights");
    }

    if (note.hasDrawings) {
      parts.push("Drawings");
    }

    if (note.hasTextFormats) {
      parts.push("Text formatting");
    }

    return parts.length ? parts.join(" + ") : "Saved page";
  }

  function formatDate(value) {
    if (!value) return "";

    return new Date(value).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric"
    });
  }

  function filterMyNotes(searchText) {
    const searchValue = (searchText || "").toLowerCase().trim();

    if (!searchValue) {
      renderMyNotes(allMyNotes);
      return;
    }

    const filteredNotes = allMyNotes.filter((note) => {
      const searchableText = [
        note.bibleName,
        note.bibleVersionID,
        note.bookChapterLabel,
        note.bibleChapterID,
        note.preview,
        formatSavedContent(note)
      ]
        .join(" ")
        .toLowerCase();

      return searchableText.includes(searchValue);
    });

    renderMyNotes(filteredNotes);
    }
  
    function getNoteBibleLabel(note) {
      if (note.bibleName) {
        return note.bibleName;
      }
    
      if (note.pageUrl) {
        try {
          const savedUrl = new URL(
            note.pageUrl,
            window.location.origin
          );
    
          const savedParams =
            savedUrl.searchParams;
    
          const abbreviation =
            savedParams.get("bibleAbbr") ||
            savedParams.get("abbr") ||
            "";
    
          if (abbreviation) {
            return abbreviation;
          }
        } catch (error) {
          console.warn(
            "Could not read saved note URL:",
            note.pageUrl,
            error
          );
        }
      }
    
      return note.bibleVersionID || "";
    }
  
  function renderMyNotes(notes) {
    if (!myNotesContextIsCurrent(myNotesOwner, myNotesGeneration)) {
      invalidateMyNotes();
      return;
    }
    const tableBody = document.getElementById("myNotesTableBody");
    const status = document.getElementById("myNotesStatus");

    if (!tableBody || !status) return;

    tableBody.innerHTML = "";

    if (!notes.length) {
      status.textContent = allMyNotes.length ? "No matching notes found." : "No saved notes yet.";
      return;
    }

    status.textContent = `${notes.length} saved page${notes.length === 1 ? "" : "s"}`;

    notes.forEach((note) => {
      const row = document.createElement("tr");
      const preview = note.preview ? note.preview.slice(0, 120) : "";

      row.innerHTML = `
        <td>${getNoteBibleLabel(note)}</td>
        <td>${note.bookChapterLabel || note.bibleChapterID || ""}</td>
        <td>${formatSavedContent(note)}</td>
        <td>${preview}</td>
        <td>${formatDate(note.updatedAt)}</td>
        <td>${note.pageUrl ? `<a href="${note.pageUrl}" class="open-note">🚪</a>` : ""}</td>
        <td><a href="#" class="delete-note" data-id="${note.pageKey}" title="Delete Note">🗑</a></td>
      `;

      tableBody.appendChild(row);
    });
  }

  async function deleteNote(id) {
    if (!id) return;

    const owner = myNotesOwner, generation = myNotesGeneration;
    if (!myNotesContextIsCurrent(owner, generation)) { invalidateMyNotes(); return; }

    if (!confirm("Are you sure you want to delete this? This action cannot be undone.")) {
      return;
    }

    try {
      const note = allMyNotes.find((item) => String(item.pageKey) === String(id));
      if (!note) throw new Error("Reload the saved notes before deleting them.");
      if ((getCurrentBiblePageKeyForMyNotes() === id && typeof window.canDeleteCurrentMyNotesGroup !== "function") ||
          (typeof window.canDeleteCurrentMyNotesGroup === "function" && !window.canDeleteCurrentMyNotesGroup(owner, id))) {
        throw new Error("Save or preserve the current editor changes before deleting these notes.");
      }
      const queued = await window.UserData.queueMyNotesGroupDeletion(owner, note);
      await window.UserData.flushOutbox();
      await window.UserData.requireAuthorizedStudyOwner(owner);
      if (!myNotesContextIsCurrent(owner, generation)) return;
      const remaining = await window.UserOfflineDB.getOutboxMutation(queued.mutationId);
      if (!myNotesContextIsCurrent(owner, generation)) return;
      if (!remaining) {
        await loadMyNotes();
      } else if (remaining.status === "conflict") {
        if (window.AppConflictDialog?.show) {
          window.AppConflictDialog.show({
            key: `my-notes-delete:${id}:${queued.mutationId}`,
            title: "Newer My Notes version available",
            message: "This note changed on another device before it could be deleted.",
            detail: "The delete was blocked so the newer saved version was not lost.",
            secondaryLabel: null,
            primaryLabel: "Reload notes",
            onPrimary: () => loadMyNotes()
          });
        } else {
          alert(
            "This note changed on another device before it could be deleted. " +
            "The latest saved version will now be reloaded."
          );
          await loadMyNotes();
        }
      } else {
        alert("Deletion is waiting to synchronize. The saved notes have not been confirmed deleted.");
      }
    } catch (error) {
      if (myNotesContextIsCurrent(owner, generation)) {
        invalidateMyNotes();
        alert("Delete failed: " + error.message);
      }
    }
  }

  async function loadMyNotes() {
    const owner = myNotesOwner, generation = ++myNotesGeneration;
    const status = document.getElementById("myNotesStatus");
    const tableBody = document.getElementById("myNotesTableBody");

    if (status) {
      status.textContent = "Loading...";
    }

    if (tableBody) {
      tableBody.innerHTML = "";
    }

    try {
      if (!myNotesContextIsCurrent(owner, generation)) throw new Error("The notes owner could not be verified.");
      const response = await window.UserData.studyOwnerFetch(owner, "/api/my-notes", { method: "GET", credentials: "include", cache: "no-store" });
      const result = await response.json();
      await window.UserData.requireAuthorizedStudyOwner(owner);
      if (!myNotesContextIsCurrent(owner, generation)) return;

      if (!response.ok || !result.ok) {
        throw new Error(result.message || "Failed to load my notes");
      }

      allMyNotes = result.notes || [];
      renderMyNotes(allMyNotes);

      const searchInput = document.getElementById("myNotesSearch");

      if (searchInput) {
        searchInput.value = "";
        searchInput.oninput = function () {
          filterMyNotes(this.value);
        };
      }
    } catch (error) {
      if (myNotesContextIsCurrent(owner, generation) && status) {
        invalidateMyNotes();
      }
    }
  }

  // ==========================================
  // GLOBAL CLICK CAPTURE
  // ==========================================
  document.addEventListener("click", (event) => {
    const loginTarget = event.target.closest("#login, [data-open-login]");
    const signupTarget = event.target.closest("#signup");
    const myNotesTarget = event.target.closest("#openMyNotes");
    const deleteNoteTarget = event.target.closest(".delete-note");
    const closeMyNotesTarget = event.target.closest("#closeMyNotes");

    if (loginTarget) {
      event.preventDefault();
      event.stopPropagation();
      openLogin();
      return;
    }

    if (signupTarget) {
      event.preventDefault();
      event.stopPropagation();
      openSignup();
      return;
    }

    if (deleteNoteTarget) {
      event.preventDefault();
      event.stopPropagation();

      const noteId = deleteNoteTarget.getAttribute("data-id");
      deleteNote(noteId);

      return;
    }

    const studyDeskTarget = event.target.closest("#openStudyDesk");

    if (studyDeskTarget) {
      if (studyDeskTarget.classList.contains("disabled")) {
        event.preventDefault();
        event.stopPropagation();

        if (typeof closeNav === "function") {
          closeNav();
        }

        openLogin();
        return;
      }
    }

    if (myNotesTarget) {
      event.preventDefault();
      event.stopPropagation();

      if (myNotesTarget.classList.contains("disabled")) {
        if (typeof closeNav === "function") {
          closeNav();
        }

        openLogin();
        return;
      }

      if (currentAuthState !== AUTH_STATE.SIGNED_IN_ONLINE || !myNotesOwner ||
          String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== myNotesOwner) {
        invalidateMyNotes();
        return;
      }

      if (typeof closeNav === "function") {
        closeNav();
      }

      reloadPageAfterMyNotesClose = false;
      toggleModal(myNotesModal, true);
      loadMyNotes();

      return;
    }

    if (closeMyNotesTarget) {
      event.preventDefault();
      event.stopPropagation();

      closeMyNotesModalAndRefreshIfNeeded();

      return;
    }

    if (myNotesModal && event.target === myNotesModal) {
      event.preventDefault();
      event.stopPropagation();

      closeMyNotesModalAndRefreshIfNeeded();
    }
  });

  // Fallback direct listener for the signup button only
  if (signupButton) {
    signupButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();

      openSignup();
    });
  }

  if (logoutButton) {
    logoutButton.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();

      const clerkObj = getClerkObject();
      authTransitionSequence += 1;
      let userId = String(
        establishedLogoutOwner || presentedAuthorizedOwner || clerkObj?.user?.id || ""
      );

      window.dispatchEvent(new CustomEvent("auth-owner-transition-start"));
      renderAuthState(AUTH_STATE.CHECKING, null);

      let logoutRecorded = false;
      try {
        let logoutGeneration;
        logoutButton.disabled = true;
        const pendingProfile = userId
          ? await window.UserData.markLogoutPending(userId)
          : await window.UserData.markVerifiedOfflineLogoutPending();
        if (!pendingProfile?.userId || !Number.isSafeInteger(pendingProfile.authorizationGeneration)) {
          throw new Error("Logout could not be recorded on this device.");
        }
        userId = pendingProfile.userId;
        logoutGeneration = pendingProfile.authorizationGeneration;
        logoutRecorded = true;
        establishedLogoutOwner = "";
        lastKnownClerkUser = null;
        lastKnownClerkUserGeneration = null;
        renderAuthState(AUTH_STATE.LOGOUT_PENDING, null);

        if (!authConnectionIsOnline()) {
          return;
        }

        if (
          clerkObj &&
          typeof clerkObj.signOut === "function"
        ) {
          await clerkObj.signOut();
        }

        const cleared = await window.UserData
          ?.clearPendingRemoteLogout?.(
            userId, logoutGeneration
          );
        if (!cleared) return;

        renderAuthState(
          resolveAuthState(null),
          null
        );

      } catch (error) {
        console.warn(
          "Logout could not be completed remotely:",
          error
        );

        if (logoutRecorded) {
          renderAuthState(AUTH_STATE.LOGOUT_PENDING, null);
        } else {
          renderAuthState(AUTH_STATE.CHECKING, null);
          window.alert("Logout could not be confirmed. Keep this window open and try again when local storage is available.");
        }
      }
    });
  }
});

// =========================================================================
//  CLERK LOADER WITH UI COMPONENTS
// =========================================================================
const CLERK_PUBLISHABLE_KEY = "pk_test_c3RpcnJlZC1wb255LTE0LmNsZXJrLmFjY291bnRzLmRldiQ";

function getClerkFrontendDomainFromKey(publishableKey) {
  return atob(publishableKey.split("_")[2]).slice(0, -1);
}

const clerkScriptLoads = new Map();
let clerkInitialization = null;
let clerkInitialized = false;
let clerkInitializationFailed = false;
let clerkListenerAttached = false;
let clerkRecoveryRequested = false;

function loadScriptOnce(id, src, attributes = {}) {
  if (clerkScriptLoads.has(id)) return clerkScriptLoads.get(id);
  const promise = new Promise((resolve, reject) => {
    const existing = document.getElementById(id);
    if (existing?.dataset.clerkLoaded === "true") {
      resolve();
      return;
    }
    if (existing) {
      reject(new Error(`Clerk script state is unknown: ${id}`));
      return;
    }
    const script = document.createElement("script");
    script.id = id;
    script.src = src;
    script.async = true;
    Object.entries(attributes).forEach(([key, value]) => script.setAttribute(key, value));
    script.onload = () => { script.dataset.clerkLoaded = "true"; resolve(); };
    script.onerror = () => { script.remove(); reject(new Error(`Failed to load script: ${src}`)); };
    document.head.appendChild(script);
  });
  clerkScriptLoads.set(id, promise);
  promise.catch(() => { if (clerkScriptLoads.get(id) === promise) clerkScriptLoads.delete(id); });
  return promise;
}

function initializeClerk() {
  if (clerkInitialized) return Promise.resolve();
  if (clerkInitialization) return clerkInitialization;
  const transition = window.getClerkInitializationTransition();
  clerkInitialization = (async () => {
    let generation = null;
    try {
      generation = await window.UserData.getAuthorizationGeneration();
      const clerkDomain = getClerkFrontendDomainFromKey(CLERK_PUBLISHABLE_KEY);
      await loadScriptOnce("clerk-ui-script", `https://${clerkDomain}/npm/@clerk/ui@1/dist/ui.browser.js`, { crossorigin: "anonymous" });
      await loadScriptOnce("clerk-browser-script", "https://cdn.jsdelivr.net/npm/@clerk/clerk-js@latest/dist/clerk.browser.js", { "data-clerk-publishable-key": CLERK_PUBLISHABLE_KEY });
      const clerkObj = window.Clerk || window.clerk;
      if (!clerkObj) throw new Error("Clerk object was not found on the window.");
      await clerkObj.load({ ui: { ClerkUI: window.__internal_ClerkUICtor } });
      if (!clerkListenerAttached) {
        clerkObj.addListener(({ user }) => {
          void window.applyClerkAuthState(user || null).catch(error => console.warn("Could not apply Clerk authentication state:", error));
        });
        clerkListenerAttached = true;
      }
      clerkInitialized = true;
      clerkInitializationFailed = false;
      window.AppShell?.clearDegraded?.("auth");
      if (transition !== window.getClerkInitializationTransition() ||
          generation !== await window.UserData.getAuthorizationGeneration()) return;
      try {
        await window.applyClerkAuthState(clerkObj.user || null, { transition, generation });
      } catch (error) {
        console.warn("Could not apply Clerk authentication state:", error);
      }
    } catch (error) {
      clerkInitializationFailed = true;
      window.AppShell?.markDegraded?.("auth");
      console.error("Failed to initialize Clerk:", error);
      try {
        if (generation !== null && transition === window.getClerkInitializationTransition() &&
            generation === await window.UserData.getAuthorizationGeneration()) {
          await window.applyClerkAuthState(null, { transition, generation });
        }
      } catch (authError) { console.warn("Could not refresh authentication state:", authError); }
    }
  })().finally(() => {
    clerkInitialization = null;
    const retry = clerkRecoveryRequested && clerkInitializationFailed && navigator.onLine !== false;
    clerkRecoveryRequested = false;
    if (retry) void initializeClerk();
  });
  return clerkInitialization;
}

function requestClerkRecovery() {
  if (clerkInitialization) clerkRecoveryRequested = true;
  else if (clerkInitializationFailed) void initializeClerk();
}

let clerkConnectivityAvailable = navigator.onLine !== false && window.AppShell?.getState?.().appReachable !== false;
window.addEventListener("online", () => {
  requestClerkRecovery();
});
window.addEventListener("app-connectivity-changed", (event) => {
  const state = event.detail || {};
  const available = navigator.onLine !== false && state.browserOnline !== false && state.appReachable === true;
  const recovered = available && !clerkConnectivityAvailable;
  clerkConnectivityAvailable = available;
  if (recovered) requestClerkRecovery();
});
window.addEventListener("load", () => { void initializeClerk(); });
