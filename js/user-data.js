"use strict";

/*
 * Project file: js/user-data.js
 *
 * Purpose:
 * Provides the local user/device data layer for authenticated personal content.
 *
 * What this file does:
 * - Creates one persistent deviceId for this browser/device installation.
 * - Records a Clerk user only after the user is verified by Clerk or /api/me.
 * - Keeps personal records isolated by Clerk userId in UserOfflineDB.
 * - Mirrors successful My Notes and mini-editor server data into IndexedDB.
 * - Saves Study Desk drafts locally before an explicit server save.
 * - Queues My Notes and mini-editor changes when an already-authenticated page
 *   loses connectivity.
 * - Retries queued changes through an idempotent mutation endpoint when authenticated connectivity returns.
 * - Uses server version checks so stale local work cannot silently overwrite a
 *   newer server copy.
 * - Records an explicit logout request locally when remote sign-out cannot be
 *   completed immediately.
 * - Prevents a pending logout from re-trusting an old Clerk session or sending
 *   queued private changes until remote sign-out succeeds.
 *
 * Security rules:
 * - deviceId is not authentication.
 * - A userId stored in IndexedDB is not authentication.
 * - A live Clerk session or a successful protected /api/me response is required
 *   before private data is treated as authenticated.
 * - An explicit logout request takes priority over a restored Clerk session.
 *
 * Dependencies:
 * - js/user-offline-db.js must be loaded before this file is used.
 */

window.UserData = (() => {
  const authorizationOnly = document.currentScript?.dataset.userDataMode === "authorization-only";
  const ENTITY_QUILL_NOTE = "quill_note";
  const ENTITY_MINI_EDITOR_PAGE = "mini_editor_page";
  const ENTITY_STUDY = "study";
  const ENTITY_STUDY_CATEGORY = "study_category";
  const ENTITY_STUDY_CONFLICT_CASE = "study_conflict_case";
  const ENTITY_MY_NOTES_GROUP = "my_notes_group";
  const DEVICE_ID_STORAGE_KEY = "BibleAppDeviceId";
  const LAST_VERIFIED_USER_META_KEY = "phase4LastVerifiedUserId";
  const PENDING_REMOTE_LOGOUT_META_KEY = "pendingRemoteLogoutUserId";
  const SYNC_CURSOR_META_PREFIX = "syncCursor";

  let flushPromise = null;
  let flushTimer = null;
  let flushRequestedWhileRunning = false;
  let catchUpPromise = null;
  let catchUpTimer = null;
  const studyConflictProfileWriteQueues = new Map();
  let studyIdentityGeneration = 0;
  let observedStudyOwner = "";
  const verifiedStudyResponses = new WeakMap();
  const verifiedRemoteResponses = new WeakMap();
  const verifiedIdentityResponses = new WeakSet();
  const identityVerificationPromises = new Map();
  const serverAuthenticationProbes = new Map();
  let serverAuthenticationProbeEpoch = 0;
  function invalidateServerAuthenticationProbes() {
    serverAuthenticationProbeEpoch += 1;
    serverAuthenticationProbes.clear();
  }
  window.addEventListener("offline", invalidateServerAuthenticationProbes);
  window.addEventListener("app-connectivity-changed", (event) => {
    const state = event.detail || {};
    if (state.browserOnline === false || state.appReachable === false || state.connectionIssue === true) {
      invalidateServerAuthenticationProbes();
    }
  });
  function noteEmergencyOwnerTransition(owner) {
    owner = String(owner || "");
    if (owner !== observedStudyOwner) {
      invalidateServerAuthenticationProbes();
      observedStudyOwner = owner;
      studyIdentityGeneration += 1;
    }
  }
  window.addEventListener("auth-state-changed", (event) => {
    const detail = event.detail || {};
    if (detail.logoutPending === true || detail.signedIn !== true || detail.state === "checking") {
      invalidateServerAuthenticationProbes();
    }
    const owner = detail.signedIn === true && detail.logoutPending !== true
      ? String(detail.userId || getLiveAuthenticatedUserId() || "") : "";
    noteEmergencyOwnerTransition(owner);
  });

  function now() {
    return Date.now();
  }

  function newUuid() {
    if (window.crypto?.randomUUID) {
      return window.crypto.randomUUID();
    }

    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (character) => {
      const random = Math.floor(Math.random() * 16);
      const value = character === "x" ? random : ((random & 0x3) | 0x8);
      return value.toString(16);
    });
  }

  function cloneLocalValue(value) {
    if (typeof window.structuredClone === "function") {
      return window.structuredClone(value);
    }

    return JSON.parse(JSON.stringify(value));
  }

  function requireUserOfflineDB() {
    if (!window.UserOfflineDB) {
      throw new Error(
        "UserOfflineDB is not available. Load js/user-offline-db.js before js/user-data.js."
      );
    }

    return window.UserOfflineDB;
  }

  function getClerkObject() {
    return window.Clerk || window.clerk || null;
  }

  function getDeviceId() {
    try {
      let deviceId = window.localStorage.getItem(DEVICE_ID_STORAGE_KEY);

      if (!deviceId) {
        deviceId = newUuid();
        window.localStorage.setItem(DEVICE_ID_STORAGE_KEY, deviceId);
      }

      return deviceId;
    } catch (_error) {
      // Fallback is intentionally page-memory only if localStorage is unavailable.
      if (!window.__BibleAppDeviceId) {
        window.__BibleAppDeviceId = newUuid();
      }

      return window.__BibleAppDeviceId;
    }
  }

  function getLiveAuthenticatedUserId() {
    const clerkObj = getClerkObject();
    const userId = clerkObj?.user?.id;

    return userId ? String(userId) : "";
  }

  function ownerContextChanged(message) {
    const error = new Error(message || "The owner authorization changed.");
    error.code = "STUDY_OWNER_CONTEXT_CHANGED";
    return error;
  }

  async function studyOwnerFetch(userId, url, options = {}) {
    const owner = String(userId || "");
    const generation = studyIdentityGeneration;
    if (!owner || getLiveAuthenticatedUserId() !== owner) throw new Error("The Study owner changed before the request.");
    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    await requireAuthorizedStudyOwner(owner);
    if (getLiveAuthenticatedUserId() !== owner || generation !== studyIdentityGeneration ||
        authorizationGeneration !== await requireUserOfflineDB().getAuthorizationGeneration()) throw new Error("The Study owner changed before the request.");
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), "X-Study-Expected-Owner": owner }
    });
    if (response.headers?.get("X-Study-Authenticated-Owner") !== owner || getLiveAuthenticatedUserId() !== owner || generation !== studyIdentityGeneration) {
      const error = new Error("The server Study owner does not match this device.");
      error.code = "STUDY_OWNER_MISMATCH";
      throw error;
    }
    await requireAuthorizedStudyOwner(owner);
    if (getLiveAuthenticatedUserId() !== owner || generation !== studyIdentityGeneration ||
        authorizationGeneration !== await requireUserOfflineDB().getAuthorizationGeneration()) throw new Error("The Study owner changed during the request.");
    const path = new URL(url, window.location.href).pathname;
    const studyPath = path.match(/^\/api\/studies(?:\/([0-9a-f-]+))?$/i);
    if (typeof response.json === "function") {
      const readJson = response.json.bind(response);
      response.json = async () => {
        const body = await readJson();
        let currentAuthorizationGeneration;
        try {
          await requireAuthorizedStudyOwner(owner);
          currentAuthorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
        }
        catch (_error) { throw ownerContextChanged("The Study owner changed during the response."); }
        if (getLiveAuthenticatedUserId() !== owner || generation !== studyIdentityGeneration ||
            authorizationGeneration !== currentAuthorizationGeneration) throw ownerContextChanged("The Study owner changed during the response.");
        const proof = { owner, generation, authorizationGeneration };
        for (const item of [body, body?.note, body?.page, body?.category, body?.categories,
          ...(Array.isArray(body?.categories) ? body.categories : [])]) {
          if (item && typeof item === "object") verifiedRemoteResponses.set(item, { ...proof, snapshot: cloneLocalValue(item) });
        }
        const studies = Array.isArray(body?.studies) ? body.studies : body?.study ? [body.study] : [];
        if (response.ok && studyPath) for (const study of studies) {
          assertServerStudyOwner(study, owner, studyPath[1] || "");
          verifiedStudyResponses.set(study, { owner, generation, authorizationGeneration, snapshot: cloneLocalValue(study) });
        }
        return body;
      };
    }
    return response;
  }

  function requireVerifiedRemoteResponse(value, owner) {
    const proof = value && typeof value === "object" ? verifiedRemoteResponses.get(value) : null;
    if (!proof || proof.owner !== owner || proof.generation !== studyIdentityGeneration ||
        !Number.isSafeInteger(proof.authorizationGeneration) || JSON.stringify(proof.snapshot) !== JSON.stringify(value)) {
      throw new Error("The response no longer has a valid owner context.");
    }
    return proof;
  }

  function requireVerifiedStudyResponse(study, owner) {
    const proof = study && typeof study === "object" ? verifiedStudyResponses.get(study) : null;
    if (!proof || proof.owner !== owner || proof.generation !== studyIdentityGeneration ||
        !Number.isSafeInteger(proof.authorizationGeneration) || JSON.stringify(proof.snapshot) !== JSON.stringify(study)) {
      throw new Error("The Study response no longer has a valid owner context.");
    }
    return proof;
  }

  async function requireCurrentRemoteProof(proof) {
    await requireAuthorizedStudyOwner(proof.owner);
    if (getLiveAuthenticatedUserId() !== proof.owner || proof.generation !== studyIdentityGeneration ||
        proof.authorizationGeneration !== await requireUserOfflineDB().getAuthorizationGeneration()) {
      throw new Error("The owner changed before the response could be applied.");
    }
  }

  function assertServerStudyOwner(study, owner, expectedStudyId = "") {
    if (!study || String(study.userId || "") !== String(owner || "") ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(study.id || "")) ||
        (expectedStudyId && String(study.id) !== String(expectedStudyId))) {
      throw new Error("The server returned a Study for a different owner or Study.");
    }
    return study;
  }

  async function rememberVerifiedAuthenticatedUser(userId, generation) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      return null;
    }

    if (!Number.isSafeInteger(generation)) return null;
    return db.updateAuthorizationState("remember", verifiedUserId, generation, getDeviceId());
  }

  async function verifyServerIdentity(expectedOwner = "") {
    const generation = await requireUserOfflineDB().getAuthorizationGeneration();
    const expected = String(expectedOwner || ""), transition = studyIdentityGeneration;
    const key = JSON.stringify([generation, transition]);
    if (identityVerificationPromises.has(key)) {
      const proof = await identityVerificationPromises.get(key);
      return proof && (!expected || proof.owner === expected) ? proof : null;
    }
    const verification = (async () => {
      const response = await fetch("/api/me", { method: "GET", credentials: "include", cache: "no-store" });
      if (!response.ok || response.redirected) return null;
      const body = await readJsonSafely(response), owner = String(body?.user?.id || "");
      if (!owner || generation !== await requireUserOfflineDB().getAuthorizationGeneration() ||
          transition !== studyIdentityGeneration) return null;
      const proof = Object.freeze({ owner, generation });
      verifiedIdentityResponses.add(proof);
      return proof;
    })();
    identityVerificationPromises.set(key, verification);
    try { const proof = await verification; return proof && (!expected || proof.owner === expected) ? proof : null; }
    finally { if (identityVerificationPromises.get(key) === verification) identityVerificationPromises.delete(key); }
  }

  async function establishAuthorizedOwner(userId, generation, proof) {
    const owner = String(userId || "");
    if (!owner || !Number.isSafeInteger(generation) || !proof || !verifiedIdentityResponses.has(proof) ||
        proof.owner !== owner || proof.generation !== generation) return null;
    const live = getLiveAuthenticatedUserId();
    if (live && live !== owner) return null;
    return requireUserOfflineDB().updateAuthorizationState("transition", owner, generation, getDeviceId());
  }

  async function rememberCurrentAuthenticatedUser() {
    const userId = getLiveAuthenticatedUserId();

    if (!userId) {
      return null;
    }

    const proof = await verifyServerIdentity();
    if (!proof || proof.owner !== userId) return null;
    const established = await establishAuthorizedOwner(userId, proof.generation, proof);
    return established ? rememberVerifiedAuthenticatedUser(userId, established.generation) : null;
  }

  function wait(delayMs) {
    return new Promise((resolve) => {
      window.setTimeout(resolve, Math.max(0, Number(delayMs) || 0));
    });
  }

  async function serverConfirmsAuthenticatedUser(expectedUserId) {
    const normalizedUserId = String(expectedUserId || "");

    if (!normalizedUserId || !canTryServer() || getLiveAuthenticatedUserId() !== normalizedUserId) {
      return false;
    }

    try {
      const db = requireUserOfflineDB();
      const epoch = serverAuthenticationProbeEpoch;
      const identityGeneration = studyIdentityGeneration;
      const generation = await db.getAuthorizationGeneration();
      const isCurrent = async () => {
        if (epoch !== serverAuthenticationProbeEpoch || identityGeneration !== studyIdentityGeneration ||
            getLiveAuthenticatedUserId() !== normalizedUserId || !canTryServer()) return false;
        const state = String(window.getCurrentAuthUIState?.() || "");
        if (["checking", "logout-pending", "signed-out-online", "signed-out-offline"].includes(state)) return false;
        const context = await db.getAuthorizationContext(normalizedUserId);
        const currentGeneration = await db.getAuthorizationGeneration();
        return epoch === serverAuthenticationProbeEpoch && identityGeneration === studyIdentityGeneration &&
          getLiveAuthenticatedUserId() === normalizedUserId && canTryServer() &&
          !["checking", "logout-pending", "signed-out-online", "signed-out-offline"].includes(String(window.getCurrentAuthUIState?.() || "")) &&
          context.generation === generation && context.activeOwner === normalizedUserId &&
          !context.pending && context.profile?.pendingRemoteLogout !== true &&
          generation === currentGeneration;
      };
      if (!await isCurrent()) return false;
      const key = JSON.stringify([normalizedUserId, generation, identityGeneration, epoch]);
      let probe = serverAuthenticationProbes.get(key);
      if (!probe) {
        probe = (async () => {
          // Connectivity may return before the server-side session is ready.
          const statusResponse = await fetch("/api/auth-status", {
            method: "GET", credentials: "include", cache: "no-store"
          });
          if (!statusResponse.ok) return false;
          const status = await readJsonSafely(statusResponse);
          if (status?.signedIn !== true || !await isCurrent()) return false;
          const meResponse = await fetch("/api/me", {
            method: "GET", credentials: "include", cache: "no-store"
          });
          if (!meResponse.ok || meResponse.redirected) return false;
          const me = await readJsonSafely(meResponse);
          return String(me?.user?.id || "") === normalizedUserId;
        })();
        serverAuthenticationProbes.set(key, probe);
        probe.finally(() => {
          if (serverAuthenticationProbes.get(key) === probe) serverAuthenticationProbes.delete(key);
        }).catch(() => {});
      }
      const confirmed = await probe;
      return confirmed && await isCurrent();
    } catch (_error) {
      return false;
    }
  }

  async function waitForServerAuthenticatedUser(expectedUserId) {
    const retryDelays = [0, 300, 600, 900, 1200, 1600];
    const epoch = serverAuthenticationProbeEpoch;
    const identityGeneration = studyIdentityGeneration;
    let authorizationGeneration;
    try {
      authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    } catch (_error) {
      return false;
    }

    for (const delayMs of retryDelays) {
      if (delayMs > 0) {
        await wait(delayMs);
      }

      let currentGeneration;
      try {
        currentGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
      } catch (_error) {
        return false;
      }
      if (!canTryServer() || epoch !== serverAuthenticationProbeEpoch ||
          identityGeneration !== studyIdentityGeneration ||
          getLiveAuthenticatedUserId() !== String(expectedUserId || "") ||
          authorizationGeneration !== currentGeneration) {
        return false;
      }

      if (
        await serverConfirmsAuthenticatedUser(
          expectedUserId
        )
      ) {
        return true;
      }
    }

    return false;
  }


  async function markLogoutPending(userId = "") {
    invalidateServerAuthenticationProbes();
    const db = requireUserOfflineDB();
    const requestedUserId = String(
      userId ||
      getLiveAuthenticatedUserId() ||
      await getLastVerifiedUserId() ||
      ""
    );

    if (!requestedUserId) {
      return null;
    }

    return db.updateAuthorizationState("logout", requestedUserId, null, getDeviceId());
  }

  async function markVerifiedOfflineLogoutPending() {
    invalidateServerAuthenticationProbes();
    const db = requireUserOfflineDB();
    const generation = await db.getAuthorizationGeneration();
    const owner = await getLastVerifiedUserId();
    await requireAuthorizedStudyOwner(owner);
    if (getLiveAuthenticatedUserId() || window.getCurrentAuthUIState?.() !== "signed-in-offline") {
      throw new Error("The offline owner could not be verified for logout.");
    }
    const profile = await db.updateAuthorizationState("logout-verified-offline", owner, generation, getDeviceId());
    if (!profile) throw new Error("The offline owner changed before logout was recorded.");
    return profile;
  }

  async function getPendingRemoteLogoutUserId() {
    const db = requireUserOfflineDB();
    const record = await db.getMeta(
      PENDING_REMOTE_LOGOUT_META_KEY
    );

    return String(record?.value || "");
  }

  async function hasPendingRemoteLogout(userId = "") {
    const db = requireUserOfflineDB();
    const requestedUserId = String(
      userId ||
      await getPendingRemoteLogoutUserId() ||
      ""
    );

    if (!requestedUserId) {
      return false;
    }

    const profile = await db.getProfile(
      requestedUserId
    );

    return profile?.pendingRemoteLogout === true;
  }

  async function clearPendingRemoteLogout(userId = "", generation) {
    const db = requireUserOfflineDB();
    const requestedUserId = String(
      userId ||
      await getPendingRemoteLogoutUserId() ||
      ""
    );

    if (!requestedUserId) {
      return;
    }

    if (!Number.isSafeInteger(generation)) return false;
    return Boolean(await db.updateAuthorizationState("clear", requestedUserId, generation, getDeviceId()));
  }


  function mapServerQuillNote(serverNote, fallbackIdentity = {}) {
    if (!serverNote) {
      return null;
    }

    return {
      pageKey: String(
        serverNote.page_key ||
        serverNote.pageKey ||
        fallbackIdentity.pageKey ||
        ""
      ),
      bibleVersionID: String(
        serverNote.bible_version_id ||
        serverNote.bibleVersionID ||
        fallbackIdentity.bibleVersionID ||
        ""
      ),
      bibleChapterID: String(
        serverNote.bible_chapter_id ||
        serverNote.bibleChapterID ||
        fallbackIdentity.bibleChapterID ||
        ""
      ),
      pageUrl: String(
        serverNote.page_url ||
        serverNote.pageUrl ||
        fallbackIdentity.pageUrl ||
        ""
      ),
      bibleName: String(
        serverNote.bible_name ||
        serverNote.bibleName ||
        fallbackIdentity.bibleName ||
        ""
      ),
      bookChapterLabel: String(
        serverNote.book_chapter_label ||
        serverNote.bookChapterLabel ||
        fallbackIdentity.bookChapterLabel ||
        ""
      ),
      quillDelta:
        serverNote.quill_delta_json ||
        serverNote.quillDelta ||
        null,
      plainText: String(
        serverNote.quill_plain_text ||
        serverNote.plainText ||
        ""
      ),
      serverVersion: Number(serverNote.version || serverNote.serverVersion) || 0,
      serverUpdatedAt:
        serverNote.updated_at ||
        serverNote.updatedAt ||
        null
    };
  }

  async function cacheQuillNoteFromServer(userId, serverNote, fallbackIdentity = {}) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      throw new Error("Cannot cache Quill notes without a verified userId.");
    }

    if (String(serverNote?.user_id || "") !== verifiedUserId) {
      throw new Error("The server notes do not belong to the authorized owner.");
    }
    const proof = requireVerifiedRemoteResponse(serverNote, verifiedUserId);
    const identityGeneration = studyIdentityGeneration;
    await requireAuthorizedStudyOwner(verifiedUserId);
    if (identityGeneration !== studyIdentityGeneration) throw new Error("The notes owner changed during caching.");

    const mapped = mapServerQuillNote(serverNote, fallbackIdentity);

    if (!mapped?.pageKey) {
      return null;
    }

    const existing = await db.getQuillNote(verifiedUserId, mapped.pageKey);
    const protectedLocalStatuses = new Set(["pending", "sending", "conflict"]);

    // An older unsynchronized local record may still exist because browser
    // storage is intentionally preserved during code rollbacks and updates.
    // Never destroy that local work merely because an online server copy loaded.
    if (existing && protectedLocalStatuses.has(existing.syncStatus)) {
      await requireCurrentRemoteProof(proof);
      return existing;
    }

    const record = {
      ...(existing || {}),
      userId: verifiedUserId,
      pageKey: mapped.pageKey,
      bibleVersionID: mapped.bibleVersionID,
      bibleChapterID: mapped.bibleChapterID,
      pageUrl: mapped.pageUrl,
      bibleName: mapped.bibleName,
      bookChapterLabel: mapped.bookChapterLabel,
      quillDelta: mapped.quillDelta,
      plainText: mapped.plainText,
      serverVersion: mapped.serverVersion,
      serverUpdatedAt: mapped.serverUpdatedAt,
      localUpdatedAt: now(),
      syncStatus: "clean",
      conflictRemote: null,
      deleted: false
    };

    await requireAuthorizedStudyOwner(verifiedUserId);
    if (identityGeneration !== studyIdentityGeneration) throw new Error("The notes owner changed during caching.");
    const result = await db.applyAuthorizedRemoteEntity(verifiedUserId, ENTITY_QUILL_NOTE, mapped.pageKey, record, proof.authorizationGeneration);
    if (result.unauthorized) throw new Error("The notes authorization changed during caching.");
    await requireCurrentRemoteProof(proof);
    return result.applied ? record : result.record;
  }

  async function deleteCachedQuillNote(userId, identity = {}) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      return;
    }

    const pageKey = String(identity.pageKey || "");
    let chapterMatch = null;

    if (identity.bibleVersionID && identity.bibleChapterID) {
      chapterMatch = await db.getQuillNoteByBibleChapter(
        verifiedUserId,
        String(identity.bibleVersionID),
        String(identity.bibleChapterID)
      );
    }

    if (pageKey) {
      await db.applyRemoteQuillNoteAtomically(verifiedUserId, pageKey, null);
    }

    if (chapterMatch?.pageKey && chapterMatch.pageKey !== pageKey) {
      await db.applyRemoteQuillNoteAtomically(verifiedUserId, chapterMatch.pageKey, null);
    }
  }

  async function getCachedQuillNote(userId, identity = {}) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      return null;
    }

    if (identity.pageKey) {
      const byPage = await db.getQuillNote(verifiedUserId, String(identity.pageKey));
      if (byPage) {
        return byPage;
      }
    }

    if (identity.bibleVersionID && identity.bibleChapterID) {
      return db.getQuillNoteByBibleChapter(
        verifiedUserId,
        String(identity.bibleVersionID),
        String(identity.bibleChapterID)
      );
    }

    return null;
  }


  function mapServerMiniEditorPage(serverPage, fallbackIdentity = {}) {
    if (!serverPage) {
      return null;
    }

    let miniEditorJson =
      serverPage.mini_editor_json ??
      serverPage.miniEditorJson ??
      null;

    if (typeof miniEditorJson === "string") {
      try {
        miniEditorJson = JSON.parse(miniEditorJson);
      } catch (_error) {
        // Keep the original value if an older server record is not JSON-parsable.
      }
    }

    return {
      pageKey: String(
        serverPage.page_key ||
        serverPage.pageKey ||
        fallbackIdentity.pageKey ||
        ""
      ),
      bibleVersionID: String(
        serverPage.bible_version_id ||
        serverPage.bibleVersionID ||
        fallbackIdentity.bibleVersionID ||
        ""
      ),
      bibleChapterID: String(
        serverPage.bible_chapter_id ||
        serverPage.bibleChapterID ||
        fallbackIdentity.bibleChapterID ||
        ""
      ),
      pageUrl: String(
        serverPage.page_url ||
        serverPage.pageUrl ||
        fallbackIdentity.pageUrl ||
        ""
      ),
      bibleName: String(
        serverPage.bible_name ||
        serverPage.bibleName ||
        fallbackIdentity.bibleName ||
        ""
      ),
      bookChapterLabel: String(
        serverPage.book_chapter_label ||
        serverPage.bookChapterLabel ||
        fallbackIdentity.bookChapterLabel ||
        ""
      ),
      miniEditorJson,
      hasHighlights: Boolean(
        serverPage.has_highlights ??
        serverPage.hasHighlights
      ),
      hasDrawings: Boolean(
        serverPage.has_drawings ??
        serverPage.hasDrawings
      ),
      hasTextFormats: Boolean(
        serverPage.has_text_formats ??
        serverPage.hasTextFormats
      ),
      serverVersion: Number(
        serverPage.version ||
        serverPage.serverVersion
      ) || 0,
      serverUpdatedAt:
        serverPage.updated_at ||
        serverPage.updatedAt ||
        null
    };
  }

  async function cacheMiniEditorPageFromServer(
    userId,
    serverPage,
    fallbackIdentity = {}
  ) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      throw new Error("Cannot cache mini-editor state without a verified userId.");
    }

    if (String(serverPage?.user_id || "") !== verifiedUserId) {
      throw new Error("The server annotations do not belong to the authorized owner.");
    }
    const proof = requireVerifiedRemoteResponse(serverPage, verifiedUserId);
    const identityGeneration = studyIdentityGeneration;
    await requireAuthorizedStudyOwner(verifiedUserId);
    if (identityGeneration !== studyIdentityGeneration) throw new Error("The annotations owner changed during caching.");

    const mapped = mapServerMiniEditorPage(serverPage, fallbackIdentity);

    if (!mapped?.pageKey) {
      return null;
    }

    const existing = await db.getMiniEditorPage(
      verifiedUserId,
      mapped.pageKey
    );

    const protectedLocalStatuses = new Set([
      "pending",
      "sending",
      "conflict"
    ]);

    // Do not destroy unsynchronized work that may remain from an earlier run.
    if (existing && protectedLocalStatuses.has(existing.syncStatus)) {
      await requireCurrentRemoteProof(proof);
      return existing;
    }

    const record = {
      ...(existing || {}),
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      pageKey: mapped.pageKey,
      bibleVersionID: mapped.bibleVersionID,
      bibleChapterID: mapped.bibleChapterID,
      pageUrl: mapped.pageUrl,
      bibleName: mapped.bibleName,
      bookChapterLabel: mapped.bookChapterLabel,
      miniEditorJson: mapped.miniEditorJson,
      hasHighlights: mapped.hasHighlights,
      hasDrawings: mapped.hasDrawings,
      hasTextFormats: mapped.hasTextFormats,
      serverVersion: mapped.serverVersion,
      serverUpdatedAt: mapped.serverUpdatedAt,
      localUpdatedAt: now(),
      syncStatus: "clean",
      conflictRemote: null,
      deleted: false
    };

    await requireAuthorizedStudyOwner(verifiedUserId);
    if (identityGeneration !== studyIdentityGeneration) throw new Error("The annotations owner changed during caching.");
    const result = await db.applyAuthorizedRemoteEntity(verifiedUserId, ENTITY_MINI_EDITOR_PAGE, mapped.pageKey, record, proof.authorizationGeneration);
    if (result.unauthorized) throw new Error("The annotations authorization changed during caching.");
    await requireCurrentRemoteProof(proof);
    return result.applied ? record : result.record;
  }

  async function deleteCachedMiniEditorPage(userId, identity = {}) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      return;
    }

    const pageKey = String(identity.pageKey || "");
    let pageMatch = null;

    if (pageKey) {
      pageMatch = await db.getMiniEditorPage(verifiedUserId, pageKey);
    }

    if (
      !pageMatch &&
      identity.bibleVersionID &&
      identity.bibleChapterID
    ) {
      pageMatch = await db.getMiniEditorPageByBibleChapter(
        verifiedUserId,
        String(identity.bibleVersionID),
        String(identity.bibleChapterID)
      );
    }

    const protectedLocalStatuses = new Set([
      "pending",
      "sending",
      "conflict"
    ]);

    // A successful server delete removes only a clean mirror. If an older
    // unsynchronized local record exists, leave it intact for later recovery.
    if (
      pageMatch &&
      protectedLocalStatuses.has(pageMatch.syncStatus)
    ) {
      return;
    }

    if (pageKey) {
      await db.applyRemoteMiniEditorAtomically(verifiedUserId, pageKey, null);
    }

    if (
      pageMatch?.pageKey &&
      pageMatch.pageKey !== pageKey
    ) {
      await db.applyRemoteMiniEditorAtomically(
        verifiedUserId,
        pageMatch.pageKey, null
      );
    }
  }

  async function getCachedMiniEditorPage(userId, identity = {}) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      return null;
    }

    if (identity.pageKey) {
      const byPage = await db.getMiniEditorPage(
        verifiedUserId,
        String(identity.pageKey)
      );

      if (byPage) {
        return byPage;
      }
    }

    if (identity.bibleVersionID && identity.bibleChapterID) {
      return db.getMiniEditorPageByBibleChapter(
        verifiedUserId,
        String(identity.bibleVersionID),
        String(identity.bibleChapterID)
      );
    }

    return null;
  }


  async function cacheStudyFromServer(userId, serverStudy) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");
    const studyId = String(serverStudy?.id || "");

    if (!verifiedUserId) {
      throw new Error(
        "Cannot cache a Study without a verified userId."
      );
    }

    if (!studyId) {
      return null;
    }
    assertServerStudyOwner(serverStudy, verifiedUserId, studyId);
    const proof = requireVerifiedStudyResponse(serverStudy, verifiedUserId);
    await requireAuthorizedStudyOwner(verifiedUserId);

    const existing =
      await db.getStudy(
        verifiedUserId,
        studyId
      );

    const legacyRefresh = Boolean(existing && !isUsableCachedStudy(existing, verifiedUserId));

    const protectedLocalStatuses = new Set([
      "pending",
      "sending",
      "conflict"
    ]);

    /*
     * Once Study editing becomes local-first, an online refresh must never
     * destroy a local Study that has not finished synchronizing.
     */
    if (
      existing &&
      protectedLocalStatuses.has(
        existing.syncStatus
      )
    ) {
      return existing;
    }

    const normalizedStudy =
      cloneLocalValue(proof.snapshot);

    const version =
      Number(normalizedStudy.version) || 0;

    const record = {
      ...(existing || {}),
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      studyId,
      study: cloneLocalValue(
        normalizedStudy
      ),
      baseStudy: cloneLocalValue(
        normalizedStudy
      ),
      baseVersion: version,
      serverVersion: version,
      serverUpdatedAt:
        normalizedStudy.updatedAt ||
        null,
      localUpdatedAt: now(),
      syncStatus: "clean",
      conflictRemote: null,
      deleted: false
    };

    await requireAuthorizedStudyOwner(verifiedUserId);
    if (proof.generation !== studyIdentityGeneration) throw new Error("The Study owner changed during caching.");
    const result = await db.applyAuthorizedRemoteEntity(verifiedUserId, ENTITY_STUDY, studyId, record,
      proof.authorizationGeneration, { allowLegacyRefresh: legacyRefresh });
    if (result.unauthorized) throw new Error("The Study authorization changed during caching.");
    await requireAuthorizedStudyOwner(verifiedUserId);
    if (proof.generation !== studyIdentityGeneration ||
        proof.authorizationGeneration !== await db.getAuthorizationGeneration()) throw new Error("The Study owner changed during caching.");
    if (!result.applied && result.record && !isUsableCachedStudy(result.record, verifiedUserId)) return null;
    return result.applied ? record : result.record;
  }

  async function cacheStudiesFromServer(
    userId,
    serverStudies
  ) {
    const studies =
      Array.isArray(serverStudies)
        ? serverStudies
        : [];

    const proofs = studies.map((study) => { assertServerStudyOwner(study, userId); return requireVerifiedStudyResponse(study, String(userId || "")); });
    await requireAuthorizedStudyOwner(userId);
    if (proofs.length && (proofs.some(proof => proof.authorizationGeneration !== proofs[0].authorizationGeneration) ||
        proofs[0].authorizationGeneration !== await requireUserOfflineDB().getAuthorizationGeneration())) throw ownerContextChanged();

    const cached = [];

    for (const study of studies) {
      const record =
        await cacheStudyFromServer(
          userId,
          study
        );

      if (record) {
        cached.push(record);
      }
    }

    return cached;
  }

  async function getCachedStudy(
    userId,
    studyId
  ) {
    const db = requireUserOfflineDB();
    const verifiedUserId =
      String(userId || "");
    const verifiedStudyId =
      String(studyId || "");

    if (
      !verifiedUserId ||
      !verifiedStudyId
    ) {
      return null;
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    const result = await db.getStudy(
      verifiedUserId,
      verifiedStudyId
    );
    await requireAuthorizedStudyOwner(verifiedUserId);
    return isUsableCachedStudy(result, verifiedUserId) && String(result.studyId || "") === verifiedStudyId ? result : null;
  }

  async function listCachedStudies(
    userId
  ) {
    const db = requireUserOfflineDB();
    const verifiedUserId =
      String(userId || "");

    if (!verifiedUserId) {
      return [];
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    const results = await db.listStudies(
      verifiedUserId
    );
    await requireAuthorizedStudyOwner(verifiedUserId);
    return results.filter((record) => isUsableCachedStudy(record, verifiedUserId));
  }

  async function listStudyRecoveryConditions(userId) {
    const owner = String(userId || "");
    await requireAuthorizedStudyOwner(owner);
    const records = await requireUserOfflineDB().listStudies(owner);
    await requireAuthorizedStudyOwner(owner);
    return records.filter(record => record?.studyRecovery && String(record.userId || "") === owner &&
      String(record.studyRecovery.ownerId || "") === owner && String(record.studyRecovery.studyId || "") === String(record.studyId || "") &&
      (!record.study?.userId || String(record.study.userId) === owner) && (!record.study?.id || String(record.study.id) === String(record.studyId)))
      .map(record => ({ ...record.studyRecovery }));
  }

  function isUsableCachedStudy(record, owner) {
    if (!record || String(record.userId || "") !== String(owner || "")) return false;
    const snapshots = [record.study, record.baseStudy, record.conflictRemote].filter(Boolean);
    if (snapshots.some((item) => (item.userId && String(item.userId) !== String(owner)) ||
        (item.id && String(item.id) !== String(record.studyId || "")))) return false;
    // Legacy server-backed records without embedded ownership cannot be proven
    // safe; retain them on disk. Local unsynced creations remain recoverable.
    return Boolean(record.study?.userId || (Number(record.serverVersion) === 0 && ["pending", "sending"].includes(record.syncStatus)));
  }

  async function refreshStudyCacheFromServer() {
    const userId =
      getLiveAuthenticatedUserId();

    if (!userId) {
      throw new Error(
        "A live authenticated user is required to refresh Studies."
      );
    }

    if (!canTryServer()) {
      return {
        ok: false,
        reason: "offline",
        count: 0
      };
    }

    const serverUserConfirmed =
      await waitForServerAuthenticatedUser(
        userId
      );

    if (!serverUserConfirmed) {
      return {
        ok: false,
        reason: "auth_not_ready",
        count: 0
      };
    }

    const response = await studyOwnerFetch(userId,
      "/api/studies",
      {
        method: "GET",
        credentials: "include",
        cache: "no-store"
      }
    );

    if (response.redirected) {
      return {
        ok: false,
        reason: "auth_not_ready",
        count: 0
      };
    }

    const body =
      await readJsonSafely(response);

    if (!response.ok) {
      throw new Error(
        body?.message ||
        "Failed to load Studies."
      );
    }

    const studies =
      Array.isArray(body?.studies)
        ? body.studies
        : [];

    const cached =
      await cacheStudiesFromServer(
        userId,
        studies
      );

    return {
      ok: true,
      count: cached.length,
      studies: cached
    };
  }


  async function cacheStudyCategoryFromServer(
    userId,
    serverCategory
  ) {
    const db = requireUserOfflineDB();
    const verifiedUserId =
      String(userId || "");
    const categoryId =
      String(serverCategory?.id || "");

    if (
      !verifiedUserId ||
      !categoryId
    ) {
      return null;
    }
    if (String(serverCategory.userId || "") !== verifiedUserId) throw new Error("The Category belongs to a different owner.");
    const proof = requireVerifiedRemoteResponse(serverCategory, verifiedUserId);
    await requireCurrentRemoteProof(proof);

    const normalizedCategory =
      cloneLocalValue(
        serverCategory
      );

    const version =
      Number(
        normalizedCategory.version
      ) || 0;

    const record = {
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      categoryId,
      category:
        cloneLocalValue(
          normalizedCategory
        ),
      baseCategory:
        cloneLocalValue(
          normalizedCategory
        ),
      baseVersion: version,
      serverVersion: version,
      serverUpdatedAt:
        normalizedCategory.updatedAt ||
        null,
      localUpdatedAt: now(),
      syncStatus: "clean",
      conflictRemote: null,
      conflictRemoteDeleted: false,
      deleted: false
    };

    const result = await db.applyAuthorizedRemoteEntity(verifiedUserId, ENTITY_STUDY_CATEGORY, categoryId, record, proof.authorizationGeneration);
    if (result.unauthorized) throw new Error("The Category authorization changed during caching.");
    await requireCurrentRemoteProof(proof);
    return result.record;
  }

  async function cacheStudyCategoriesFromServer(
    userId,
    serverCategories
  ) {
    const db = requireUserOfflineDB();
    const verifiedUserId =
      String(userId || "");
    const categories =
      Array.isArray(serverCategories)
        ? serverCategories
        : [];

    if (!verifiedUserId) {
      return [];
    }

    const proof = requireVerifiedRemoteResponse(categories, verifiedUserId);
    if (categories.some(category => String(category?.userId || "") !== verifiedUserId || !category?.id)) {
      throw new Error("The Category list contains an invalid owner or identity.");
    }
    await requireCurrentRemoteProof(proof);

    const cached = [];
    const serverCategoryIds =
      new Set();

    for (const category of categories) {
      const categoryId =
        String(category?.id || "");

      if (categoryId) {
        serverCategoryIds.add(
          categoryId
        );
      }

      const record =
        await cacheStudyCategoryFromServer(
          verifiedUserId,
          category
        );

      if (record) {
        cached.push(record);
      }
    }

    /*
     * Remove only clean local records that no longer exist in the complete
     * server snapshot. Pending, sending, and conflict records remain protected.
     */
    const localCategories =
      await db.listStudyCategories(
        verifiedUserId
      );

    for (
      const record
      of localCategories
    ) {
      if (
        !serverCategoryIds.has(
          String(record.categoryId || "")
        ) &&
        !["pending", "sending", "conflict"].includes(
          record.syncStatus
        )
      ) {
        const deletion = await db.applyAuthorizedRemoteEntity(
          verifiedUserId,
          ENTITY_STUDY_CATEGORY,
          record.categoryId,
          null,
          proof.authorizationGeneration
        );
        if (deletion.unauthorized) throw new Error("The Category authorization changed during caching.");
      }
    }

    await requireCurrentRemoteProof(proof);

    return cached;
  }

  async function getCachedStudyCategory(
    userId,
    categoryId
  ) {
    const db = requireUserOfflineDB();
    const verifiedUserId =
      String(userId || "");
    const verifiedCategoryId =
      String(categoryId || "");

    if (
      !verifiedUserId ||
      !verifiedCategoryId
    ) {
      return null;
    }

    return db.getStudyCategory(
      verifiedUserId,
      verifiedCategoryId
    );
  }

  async function listCachedStudyCategories(
    userId
  ) {
    const db = requireUserOfflineDB();
    const verifiedUserId =
      String(userId || "");

    if (!verifiedUserId) {
      return [];
    }

    return db.listStudyCategories(
      verifiedUserId
    );
  }

  async function refreshStudyCategoryCacheFromServer() {
    const userId =
      getLiveAuthenticatedUserId();

    if (!userId) {
      throw new Error(
        "A live authenticated user is required to refresh Study Categories."
      );
    }

    if (!canTryServer()) {
      return {
        ok: false,
        reason: "offline",
        count: 0
      };
    }

    const serverUserConfirmed =
      await waitForServerAuthenticatedUser(
        userId
      );

    if (!serverUserConfirmed) {
      return {
        ok: false,
        reason: "auth_not_ready",
        count: 0
      };
    }

    const response = await studyOwnerFetch(userId,
      "/api/study-categories",
      {
        method: "GET",
        credentials: "include",
        cache: "no-store"
      }
    );

    if (response.redirected) {
      return {
        ok: false,
        reason: "auth_not_ready",
        count: 0
      };
    }

    const body =
      await readJsonSafely(
        response
      );

    if (!response.ok) {
      throw new Error(
        body?.message ||
        "Failed to load Study Categories."
      );
    }

    const categories =
      Array.isArray(body?.categories)
        ? body.categories
        : [];

    const cached =
      await cacheStudyCategoriesFromServer(
        userId,
        categories
      );

    return {
      ok: true,
      count: cached.length,
      categories: cached
    };
  }


  async function requirePreviouslyVerifiedLocalUser(userId) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");
    const profile = verifiedUserId
      ? await db.getProfile(verifiedUserId)
      : null;

    if (!profile?.lastVerifiedAt) {
      throw new Error(
        "Offline private edits require a user that was verified online on this device."
      );
    }

    return profile;
  }

  // Study ownership is an authorization decision, not merely an IndexedDB key.
  async function requireAuthorizedStudyOwner(userId) {
    const owner = String(userId || "");
    const authState = String(window.getCurrentAuthUIState?.() || "");
    const live = String(getLiveAuthenticatedUserId() || "");
    if (!owner || ["logout-pending", "signed-out-online", "signed-out-offline", "checking"].includes(authState) ||
        (live && live !== owner) || (!live && authState !== "signed-in-offline")) {
      throw ownerContextChanged("A matching authorized Study owner is required.");
    }
    const db = requireUserOfflineDB();
    let timeout;
    let context;
    try {
      context = await Promise.race([
        db.getAuthorizationContext(owner).then(async value => ({ ...value, currentGeneration: await db.getAuthorizationGeneration() })),
        new Promise((_, reject) => { timeout = window.setTimeout(() => {
          const error = new Error("Study owner verification timed out.");
          error.code = "STUDY_OWNER_VERIFICATION_TIMEOUT";
          reject(error);
        }, 3000); })
      ]);
    } finally {
      window.clearTimeout(timeout);
    }
    const currentLive = String(getLiveAuthenticatedUserId() || "");
    const currentState = String(window.getCurrentAuthUIState?.() || "");
    const { profile, pending, lastOwner: lastVerified, activeOwner, generation, currentGeneration } = context;
    if (generation !== currentGeneration || pending || profile?.pendingRemoteLogout === true || activeOwner !== owner ||
        ["logout-pending", "signed-out-online", "signed-out-offline", "checking"].includes(currentState) ||
        (currentLive && currentLive !== owner) || (live && currentLive !== owner) ||
        (!currentLive && currentState !== "signed-in-offline") ||
        ((currentState === "signed-in-offline" || !currentLive) &&
          (String(lastVerified || "") !== owner || String(profile?.userId || "") !== owner || !profile?.lastVerifiedAt))) {
      throw ownerContextChanged("A matching authorized Study owner is required.");
    }
    return owner;
  }

  async function withEmergencyOwnerAuthorization(userId, isCurrent, action) {
    const owner = String(userId || ""), generation = studyIdentityGeneration;
    if (!owner || typeof isCurrent !== "function" || typeof action !== "function" || !isCurrent()) {
      throw new Error("The original owner and editor context must be verified.");
    }
    await requireAuthorizedStudyOwner(owner);
    const live = String(getLiveAuthenticatedUserId() || "");
    const authState = String(window.getCurrentAuthUIState?.() || "");
    if (generation !== studyIdentityGeneration || (live && live !== owner) ||
        (!live && authState !== "signed-in-offline") ||
        !["signed-in-online", "signed-in-offline"].includes(authState) || !isCurrent()) {
      throw new Error("The owner or editor context changed before recovery.");
    }
    return action();
  }

  async function getReusablePendingMutation(userId, entityType, entityKey) {
    const db = requireUserOfflineDB();
    const items = await db.listOutboxForEntity(
      String(userId || ""),
      String(entityType || ""),
      String(entityKey || "")
    );

    return items.find((item) => item.status === "pending") || null;
  }

  function createStudyConflictError(code, message, studyId) {
    const error = new Error(message);
    error.code = code;
    error.studyId = String(studyId || "");
    return error;
  }

  function getStudyDraftKey(studyId) {
    return `study:${String(studyId || "")}`;
  }

  async function getConflictProtectedStudyDraftForUser(db, userId, studyId) {
    const draft = await db.getStudyDraft(userId, getStudyDraftKey(studyId));

    if (
      !draft ||
      draft.purpose !== "study-conflict-protected" ||
      String(draft.studyId || "") !== String(studyId || "")
    ) {
      return null;
    }

    return draft;
  }

  function getNewerVersionProtectedStudyDraftKey(studyId) {
    return `study-newer-version:${String(studyId || "")}`;
  }

  async function getNewerVersionProtectedStudyDraftForUser(db, userId, studyId) {
    const draft = await db.getStudyDraft(
      userId,
      getNewerVersionProtectedStudyDraftKey(studyId)
    );
    return draft &&
      draft.purpose === "study-newer-version-protected" &&
      String(draft.studyId || "") === String(studyId || "")
      ? draft
      : null;
  }

  async function requireTrustedStudyDraftUser(userId) {
    const verifiedUserId = String(userId || "");
    const liveUserId = String(getLiveAuthenticatedUserId() || "");

    if (!verifiedUserId || (liveUserId && liveUserId !== verifiedUserId)) {
      throw createStudyConflictError(
        "STUDY_DRAFT_IDENTITY_INVALID",
        "A matching verified user is required to protect this Study draft.",
        ""
      );
    }

    if (!liveUserId) {
      const lastVerifiedUserId = await getLastVerifiedUserId();

      if (!lastVerifiedUserId || lastVerifiedUserId !== verifiedUserId) {
        throw createStudyConflictError(
          "STUDY_DRAFT_IDENTITY_INVALID",
          "A matching verified user is required to protect this Study draft.",
          ""
        );
      }
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(verifiedUserId);
    await requireAuthorizedStudyOwner(verifiedUserId);
    return verifiedUserId;
  }

  async function removePendingMutationsForEntity(userId, entityType, entityKey) {
    const db = requireUserOfflineDB();
    const items = await db.listOutboxForEntity(
      String(userId || ""),
      String(entityType || ""),
      String(entityKey || "")
    );

    for (const item of items) {
      if (item.status === "pending") {
        await db.deleteOutboxMutation(item.mutationId);
      }
    }
  }

  async function queueMyNotesGroupDeletion(userId, note) {
    const owner = String(userId || ""), pageKey = String(note?.pageKey || "");
    if (!owner || !pageKey) throw new Error("A verified owner and notes page are required.");
    const db = requireUserOfflineDB();
    await requireAuthorizedStudyOwner(owner);
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const timestamp = now();
    const mutation = {
      mutationId: newUuid(), userId: owner, deviceId: getDeviceId(), entityType: ENTITY_MY_NOTES_GROUP,
      entityKey: pageKey, operation: "delete", baseVersion: 0, localGeneration: newUuid(),
      status: "pending", attemptCount: 0, createdAt: timestamp, updatedAt: timestamp, lastError: "",
      payload: { pageKey, quillRecordId: String(note.quillRecordId || "0"),
        quillVersion: Number(note.quillVersion || 0), miniEditorRecordId: String(note.miniEditorRecordId || "0"),
        miniEditorVersion: Number(note.miniEditorVersion || 0) }
    };
    await db.queueAuthorizedMyNotesGroupDeletion(mutation, authorizationGeneration);
    scheduleFlush(0);
    return mutation;
  }

  async function putQuillOutboxMutation(userId, noteRecord, operation, authorizationGeneration) {
    const db = requireUserOfflineDB();
    const entityKey = String(noteRecord.pageKey || "");
    const timestamp = now();

    const mutation = {
      mutationId: newUuid(),
      userId: String(userId),
      deviceId: getDeviceId(),
      entityType: ENTITY_QUILL_NOTE,
      entityKey,
      operation,
      baseVersion: Number(noteRecord.serverVersion) || 0,
      payload: operation === "delete"
        ? null
        : {
            bibleVersionID: noteRecord.bibleVersionID,
            bibleChapterID: noteRecord.bibleChapterID,
            pageKey: noteRecord.pageKey,
            pageUrl: noteRecord.pageUrl || "",
            bibleName: noteRecord.bibleName || "",
            bookChapterLabel: noteRecord.bookChapterLabel || "",
            quillDelta: noteRecord.quillDelta,
            plainText: noteRecord.plainText || ""
          },
      status: "pending",
      createdAt: timestamp,
      updatedAt: timestamp,
      attemptCount: 0,
      lastError: ""
    };

    return db.queueQuillMutationAtomically(noteRecord, mutation, authorizationGeneration);
  }

  async function queueQuillNoteForSync(userId, input = {}) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = Object.prototype.hasOwnProperty.call(input, "authorizationGeneration")
      ? input.authorizationGeneration : await db.getAuthorizationGeneration();
    const verifiedUserId = String(userId || "");
    const pageKey = String(input.pageKey || "");

    if (!verifiedUserId || !pageKey) {
      throw new Error("A verified userId and pageKey are required to queue My Notes.");
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(verifiedUserId);

    let existing = await db.getQuillNote(verifiedUserId, pageKey);

    if (
      !existing &&
      input.bibleVersionID &&
      input.bibleChapterID
    ) {
      existing = await db.getQuillNoteByBibleChapter(
        verifiedUserId,
        String(input.bibleVersionID),
        String(input.bibleChapterID)
      );
    }

    const record = {
      ...(existing || {}),
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      pageKey: existing?.pageKey || pageKey,
      bibleVersionID: String(input.bibleVersionID || existing?.bibleVersionID || ""),
      bibleChapterID: String(input.bibleChapterID || existing?.bibleChapterID || ""),
      pageUrl: String(input.pageUrl || existing?.pageUrl || ""),
      bibleName: String(input.bibleName || existing?.bibleName || ""),
      bookChapterLabel: String(input.bookChapterLabel || existing?.bookChapterLabel || ""),
      quillDelta: input.quillDelta,
      plainText: String(input.plainText || ""),
      editorFence: String(input.editorFence || ""),
      serverVersion:
        Number(existing?.serverVersion) ||
        Number(input.serverVersion) ||
        0,
      serverUpdatedAt: existing?.serverUpdatedAt || null,
      localUpdatedAt: now(),
      localGeneration: newUuid(),
      syncStatus: "pending",
      conflictRemote: null,
      deleted: false
    };

    const operation = record.serverVersion > 0 ? "update" : "create";
    const mutation = await putQuillOutboxMutation(
      verifiedUserId,
      record,
      operation, authorizationGeneration
    );

    if (mutation.recoveryRequired) record.recoveryRequired = true;

    return {
      userId: verifiedUserId,
      note: record,
      mutationId: mutation.mutationId,
      recoveryRequired: mutation.recoveryRequired === true,
      staleEditorContext: mutation.staleEditorContext === true,
      syncStatus: "pending"
    };
  }

  async function reviewGroupedDeletionEdit(userId, entityType, pageKey, sourceId) {
    const owner = String(userId || ""), key = String(pageKey || ""), generation = studyIdentityGeneration;
    if (![ENTITY_QUILL_NOTE, ENTITY_MINI_EDITOR_PAGE].includes(entityType)) throw new Error("Unsupported retained edit.");
    await requireAuthorizedStudyOwner(owner);
    if (!navigator.onLine || getLiveAuthenticatedUserId() !== owner) throw new Error("Reconnect and sign in to review this edit.");
    const db = requireUserOfflineDB(), context = await db.getAuthorizedMyNotesEditorContext(owner, key);
    const entries = await db.listAuthorizedGroupedDeletionEdits(owner, entityType, key, context.authorizationGeneration);
    const source = entries.find(item => item.mutationId === sourceId);
    if (!source) throw new Error("The retained edit is no longer available.");
    const field = entityType === ENTITY_QUILL_NOTE ? "note" : "page";
    const route = entityType === ENTITY_QUILL_NOTE ? "/api/quill-notes" : "/api/mini-editor-page";
    const response = await studyOwnerFetch(owner, `${route}?${new URLSearchParams({ pageKey: key })}`, { credentials: "include", cache: "no-store" });
    if (!response.ok || response.redirected) throw new Error("The current server content could not be verified.");
    const body = await readJsonSafely(response);
    await requireAuthorizedStudyOwner(owner);
    const current = await db.getAuthorizedMyNotesEditorContext(owner, key);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner ||
        current.authorizationGeneration !== context.authorizationGeneration || current.fence !== context.fence) throw new Error("The owner or editor context changed during review.");
    if (body?.ok !== true || !Object.prototype.hasOwnProperty.call(body, field)) throw new Error("The current server content could not be verified.");
    const server = body[field];
    if (server !== null && (!server || String(server.user_id || "") !== owner || String(server.page_key || "") !== key)) throw new Error("The server content belongs to a different owner or page.");
    return { owner, entityType, pageKey: key, source: cloneLocalValue(source), server: cloneLocalValue(server), context };
  }

  async function applyReviewedGroupedDeletionEdit(userId, review) {
    const owner = String(userId || "");
    if (review?.owner !== owner || !review.source?.mutationId) throw new Error("The owner changed during recovery.");
    const fresh = await reviewGroupedDeletionEdit(owner, review.entityType, review.pageKey, review.source.mutationId);
    if (fresh.server !== null || JSON.stringify(fresh.source) !== JSON.stringify(review.source) ||
        fresh.context.authorizationGeneration !== review.context.authorizationGeneration || fresh.context.fence !== review.context.fence) {
      throw new Error("The server or retained edit changed. Review it again; local work remains saved.");
    }
    const timestamp = now(), mutation = { mutationId: newUuid(), userId: owner, deviceId: getDeviceId(),
      entityType: review.entityType, entityKey: review.pageKey, operation: "create", baseVersion: 0,
      payload: cloneLocalValue(fresh.source.payload), localGeneration: newUuid(), status: "pending",
      createdAt: timestamp, updatedAt: timestamp, attemptCount: 0, lastError: "" };
    await requireUserOfflineDB().queueAuthorizedGroupedDeletionRecovery(owner, review.entityType, review.pageKey,
      fresh.context.authorizationGeneration, fresh.context.fence, fresh.source.mutationId, mutation);
    scheduleFlush(0); return mutation;
  }

  async function reviewRecoveredQuillNote(userId, pageKey) {
    const owner = String(userId || ""), key = String(pageKey || ""), generation = studyIdentityGeneration;
    await requireAuthorizedStudyOwner(owner);
    if (!navigator.onLine || getLiveAuthenticatedUserId() !== owner) throw new Error("Reconnect and sign in to review your saved notes.");
    const db = requireUserOfflineDB(), record = await db.getQuillNote(owner, key);
    if (!record?.recoveryRequired || !record.recoveryOriginalMutationId ||
        record.recoveryOriginalMutationId !== record.recoveryAcknowledgedMutationId) {
      throw new Error("The earlier change has not been confirmed. Your notes remain saved on this device.");
    }
    const response = await studyOwnerFetch(owner, `/api/quill-notes?${new URLSearchParams({ pageKey: key })}`, { credentials: "include", cache: "no-store" });
    if (!response.ok || response.redirected) throw new Error("The saved server notes could not be verified.");
    const body = await readJsonSafely(response);
    await requireAuthorizedStudyOwner(owner);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner) throw new Error("The owner changed during recovery.");
    const note = body?.note;
    const deleted = record.recoveryReason === "grouped_deletion" && body?.ok === true && Object.prototype.hasOwnProperty.call(body, "note") && note === null;
    if (!deleted && (!note || String(note.user_id || "") !== owner || String(note.page_key || "") !== key ||
        !Number.isInteger(Number(note.version)) || Number(note.version) < 1)) {
      throw new Error("The saved server notes are unavailable or belong to a different owner. Your local edit remains unchanged.");
    }
    return { owner, pageKey: key, localGeneration: record.localGeneration, originalMutationId: record.recoveryOriginalMutationId,
      localText: record.plainText, serverNote: cloneLocalValue(note) };
  }

  async function applyReviewedQuillNote(userId, review) {
    const owner = String(userId || ""), generation = studyIdentityGeneration;
    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    if (review?.owner !== owner) throw new Error("The owner changed during recovery.");
    const fresh = await reviewRecoveredQuillNote(owner, review.pageKey);
    if (fresh.localGeneration !== review.localGeneration || fresh.originalMutationId !== review.originalMutationId ||
        JSON.stringify(fresh.serverNote) !== JSON.stringify(review.serverNote)) throw new Error("The notes changed since review. Review them again; your local edit is safe.");
    const db = requireUserOfflineDB(), record = await db.getQuillNote(owner, review.pageKey);
    await requireAuthorizedStudyOwner(owner);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner) throw new Error("The owner changed during recovery.");
    const timestamp = now();
    const mutation = { mutationId: newUuid(), userId: owner, deviceId: getDeviceId(), entityType: ENTITY_QUILL_NOTE,
      entityKey: review.pageKey, operation: fresh.serverNote === null ? "create" : "update", baseVersion: fresh.serverNote === null ? 0 : Number(fresh.serverNote.version),
      payload: { bibleVersionID: record?.bibleVersionID, bibleChapterID: record?.bibleChapterID, pageKey: review.pageKey,
        pageUrl: record?.pageUrl || "", bibleName: record?.bibleName || "", bookChapterLabel: record?.bookChapterLabel || "",
        quillDelta: record?.quillDelta, plainText: record?.plainText }, localGeneration: newUuid(),
      status: "pending", createdAt: timestamp, updatedAt: timestamp, attemptCount: 0, lastError: "" };
    if (fresh.serverNote === null) {
      const context = await db.getAuthorizedMyNotesEditorContext(owner, review.pageKey);
      if (generation !== studyIdentityGeneration || context.authorizationGeneration !== authorizationGeneration) throw new Error("The owner changed during recovery.");
      await db.queueAuthorizedGroupedRecordRecovery(owner, ENTITY_QUILL_NOTE, review.pageKey, context.authorizationGeneration, context.fence, review.localGeneration, mutation);
    } else await db.queueRecoveredQuillNoteAtomically(owner, review.pageKey, review.localGeneration, review.originalMutationId, fresh.serverNote, mutation, authorizationGeneration);
    scheduleFlush(0); return mutation;
  }

  async function queueQuillDeleteForSync(userId, input = {}) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = Object.prototype.hasOwnProperty.call(input, "authorizationGeneration")
      ? input.authorizationGeneration : await db.getAuthorizationGeneration();
    const verifiedUserId = String(userId || "");
    const requestedPageKey = String(input.pageKey || "");

    if (!verifiedUserId || !requestedPageKey) {
      throw new Error("A verified userId and pageKey are required to queue a My Notes delete.");
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(verifiedUserId);

    let existing = await db.getQuillNote(
      verifiedUserId,
      requestedPageKey
    );

    if (
      !existing &&
      input.bibleVersionID &&
      input.bibleChapterID
    ) {
      existing = await db.getQuillNoteByBibleChapter(
        verifiedUserId,
        String(input.bibleVersionID),
        String(input.bibleChapterID)
      );
    }

    const entityKey = existing?.pageKey || requestedPageKey;
    const serverVersion =
      Number(existing?.serverVersion) ||
      Number(input.serverVersion) ||
      0;

    if (serverVersion <= 0) {
      await db.discardUnsubmittedQuillNote(verifiedUserId, entityKey, input.editorFence, authorizationGeneration);

      return {
        userId: verifiedUserId,
        note: null,
        mutationId: "",
        syncStatus: "clean",
        queued: false
      };
    }

    const tombstone = {
      ...(existing || {}),
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      pageKey: entityKey,
      bibleVersionID: String(input.bibleVersionID || existing?.bibleVersionID || ""),
      bibleChapterID: String(input.bibleChapterID || existing?.bibleChapterID || ""),
      pageUrl: String(input.pageUrl || existing?.pageUrl || ""),
      bibleName: String(input.bibleName || existing?.bibleName || ""),
      bookChapterLabel: String(input.bookChapterLabel || existing?.bookChapterLabel || ""),
      quillDelta: null,
      plainText: "",
      editorFence: String(input.editorFence || ""),
      serverVersion,
      serverUpdatedAt: existing?.serverUpdatedAt || null,
      localUpdatedAt: now(),
      localGeneration: newUuid(),
      syncStatus: "pending",
      conflictRemote: null,
      deleted: true
    };

    const mutation = await putQuillOutboxMutation(
      verifiedUserId,
      tombstone,
      "delete", authorizationGeneration
    );

    return {
      userId: verifiedUserId,
      note: null,
      mutationId: mutation.mutationId,
      syncStatus: "pending",
      queued: true
    };
  }

  async function putMiniEditorOutboxMutation(userId, pageRecord, operation, authorizationGeneration) {
    const db = requireUserOfflineDB();
    const entityKey = String(pageRecord.pageKey || "");
    const timestamp = now();

    const mutation = {
      mutationId: newUuid(),
      userId: String(userId),
      deviceId: getDeviceId(),
      entityType: ENTITY_MINI_EDITOR_PAGE,
      entityKey,
      operation,
      baseVersion: Number(pageRecord.serverVersion) || 0,
      payload: operation === "delete"
        ? null
        : {
            bibleVersionID: pageRecord.bibleVersionID,
            bibleChapterID: pageRecord.bibleChapterID,
            pageKey: pageRecord.pageKey,
            pageUrl: pageRecord.pageUrl || "",
            bibleName: pageRecord.bibleName || "",
            bookChapterLabel: pageRecord.bookChapterLabel || "",
            miniEditorJson: pageRecord.miniEditorJson,
            hasHighlights: Boolean(pageRecord.hasHighlights),
            hasDrawings: Boolean(pageRecord.hasDrawings),
            hasTextFormats: Boolean(pageRecord.hasTextFormats)
          },
      status: "pending",
      createdAt: timestamp,
      updatedAt: timestamp,
      attemptCount: 0,
      lastError: ""
    };

    return db.queueMiniEditorMutationAtomically(pageRecord, mutation, authorizationGeneration);
  }

  async function queueMiniEditorPageForSync(userId, input = {}) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = Object.prototype.hasOwnProperty.call(input, "authorizationGeneration")
      ? input.authorizationGeneration : await db.getAuthorizationGeneration();
    const verifiedUserId = String(userId || "");
    const pageKey = String(input.pageKey || "");

    if (!verifiedUserId || !pageKey) {
      throw new Error("A verified userId and pageKey are required to queue annotations.");
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(verifiedUserId);

    let existing = await db.getMiniEditorPage(
      verifiedUserId,
      pageKey
    );

    if (
      !existing &&
      input.bibleVersionID &&
      input.bibleChapterID
    ) {
      existing = await db.getMiniEditorPageByBibleChapter(
        verifiedUserId,
        String(input.bibleVersionID),
        String(input.bibleChapterID)
      );
    }

    const record = {
      ...(existing || {}),
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      pageKey: existing?.pageKey || pageKey,
      bibleVersionID: String(input.bibleVersionID || existing?.bibleVersionID || ""),
      bibleChapterID: String(input.bibleChapterID || existing?.bibleChapterID || ""),
      pageUrl: String(input.pageUrl || existing?.pageUrl || ""),
      bibleName: String(input.bibleName || existing?.bibleName || ""),
      bookChapterLabel: String(input.bookChapterLabel || existing?.bookChapterLabel || ""),
      miniEditorJson: input.miniEditorJson,
      editorFence: String(input.editorFence || ""),
      hasHighlights: Boolean(input.hasHighlights),
      hasDrawings: Boolean(input.hasDrawings),
      hasTextFormats: Boolean(input.hasTextFormats),
      serverVersion:
        Number(existing?.serverVersion) ||
        Number(input.serverVersion) ||
        0,
      serverUpdatedAt: existing?.serverUpdatedAt || null,
      localUpdatedAt: now(),
      localGeneration: newUuid(),
      syncStatus: "pending",
      conflictRemote: null,
      deleted: false
    };

    const operation = record.serverVersion > 0 ? "update" : "create";
    const mutation = await putMiniEditorOutboxMutation(
      verifiedUserId,
      record,
      operation, authorizationGeneration
    );

    if (mutation.recoveryRequired) record.recoveryRequired = true;

    return {
      userId: verifiedUserId,
      page: record,
      mutationId: mutation.mutationId,
      recoveryRequired: mutation.recoveryRequired === true,
      staleEditorContext: mutation.staleEditorContext === true,
      syncStatus: "pending"
    };
  }

  async function reviewRecoveredMiniEditor(userId, pageKey) {
    const owner = String(userId || ""), key = String(pageKey || ""), generation = studyIdentityGeneration;
    await requireAuthorizedStudyOwner(owner);
    if (!navigator.onLine || getLiveAuthenticatedUserId() !== owner) throw new Error("Reconnect and sign in to review your saved annotations.");
    const record = await requireUserOfflineDB().getMiniEditorPage(owner, key);
    if (!record?.recoveryRequired || !record.recoveryOriginalMutationId || record.recoveryOriginalMutationId !== record.recoveryAcknowledgedMutationId) {
      throw new Error("The earlier change has not been confirmed. Your annotations remain saved on this device.");
    }
    const response = await studyOwnerFetch(owner, `/api/mini-editor-page?${new URLSearchParams({ pageKey: key })}`, { credentials: "include", cache: "no-store" });
    if (!response.ok || response.redirected) throw new Error("The saved server annotations could not be verified.");
    const body = await readJsonSafely(response); await requireAuthorizedStudyOwner(owner);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner) throw new Error("The owner changed during recovery.");
    const page = body?.page;
    const deleted = record.recoveryReason === "grouped_deletion" && body?.ok === true && Object.prototype.hasOwnProperty.call(body, "page") && page === null;
    if (!deleted && (!page || String(page.user_id || "") !== owner || String(page.page_key || "") !== key || !Number.isInteger(Number(page.version)) || Number(page.version) < 1)) {
      throw new Error("The saved server annotations are unavailable or belong to a different owner. Your local edit remains unchanged.");
    }
    return { owner, pageKey: key, localGeneration: record.localGeneration, originalMutationId: record.recoveryOriginalMutationId,
      localPage: cloneLocalValue(record), serverPage: cloneLocalValue(page) };
  }

  async function applyReviewedMiniEditor(userId, review) {
    const owner = String(userId || ""), generation = studyIdentityGeneration;
    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    if (review?.owner !== owner) throw new Error("The owner changed during recovery.");
    const fresh = await reviewRecoveredMiniEditor(owner, review.pageKey);
    if (fresh.localGeneration !== review.localGeneration || fresh.originalMutationId !== review.originalMutationId ||
        JSON.stringify(fresh.serverPage) !== JSON.stringify(review.serverPage)) throw new Error("The annotations changed since review. Review them again; your local edit is safe.");
    const db = requireUserOfflineDB(), record = await db.getMiniEditorPage(owner, review.pageKey);
    await requireAuthorizedStudyOwner(owner);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner) throw new Error("The owner changed during recovery.");
    const timestamp = now(), mutation = { mutationId: newUuid(), userId: owner, deviceId: getDeviceId(), entityType: ENTITY_MINI_EDITOR_PAGE,
      entityKey: review.pageKey, operation: fresh.serverPage === null ? "create" : "update", baseVersion: fresh.serverPage === null ? 0 : Number(fresh.serverPage.version),
      payload: { bibleVersionID: record?.bibleVersionID, bibleChapterID: record?.bibleChapterID, pageKey: review.pageKey,
        pageUrl: record?.pageUrl || "", bibleName: record?.bibleName || "", bookChapterLabel: record?.bookChapterLabel || "",
        miniEditorJson: record?.miniEditorJson, hasHighlights: Boolean(record?.hasHighlights), hasDrawings: Boolean(record?.hasDrawings),
        hasTextFormats: Boolean(record?.hasTextFormats) }, localGeneration: newUuid(), status: "pending", createdAt: timestamp, updatedAt: timestamp, attemptCount: 0, lastError: "" };
    if (fresh.serverPage === null) {
      const context = await db.getAuthorizedMyNotesEditorContext(owner, review.pageKey);
      if (generation !== studyIdentityGeneration || context.authorizationGeneration !== authorizationGeneration) throw new Error("The owner changed during recovery.");
      await db.queueAuthorizedGroupedRecordRecovery(owner, ENTITY_MINI_EDITOR_PAGE, review.pageKey, context.authorizationGeneration, context.fence, review.localGeneration, mutation);
    } else await db.queueRecoveredMiniEditorAtomically(owner, review.pageKey, review.localGeneration, review.originalMutationId, fresh.serverPage, mutation, authorizationGeneration);
    scheduleFlush(0); return mutation;
  }

  async function queueMiniEditorDeleteForSync(userId, input = {}) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = Object.prototype.hasOwnProperty.call(input, "authorizationGeneration")
      ? input.authorizationGeneration : await db.getAuthorizationGeneration();
    const verifiedUserId = String(userId || "");
    const requestedPageKey = String(input.pageKey || "");

    if (!verifiedUserId || !requestedPageKey) {
      throw new Error("A verified userId and pageKey are required to queue an annotation delete.");
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(verifiedUserId);

    let existing = await db.getMiniEditorPage(
      verifiedUserId,
      requestedPageKey
    );

    if (
      !existing &&
      input.bibleVersionID &&
      input.bibleChapterID
    ) {
      existing = await db.getMiniEditorPageByBibleChapter(
        verifiedUserId,
        String(input.bibleVersionID),
        String(input.bibleChapterID)
      );
    }

    const entityKey = existing?.pageKey || requestedPageKey;
    const serverVersion =
      Number(existing?.serverVersion) ||
      Number(input.serverVersion) ||
      0;

    if (serverVersion <= 0) {
      await db.discardUnsubmittedMiniEditorPage(verifiedUserId, entityKey, input.editorFence, authorizationGeneration);

      return {
        userId: verifiedUserId,
        page: null,
        mutationId: "",
        syncStatus: "clean",
        queued: false
      };
    }

    const tombstone = {
      ...(existing || {}),
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      pageKey: entityKey,
      bibleVersionID: String(input.bibleVersionID || existing?.bibleVersionID || ""),
      bibleChapterID: String(input.bibleChapterID || existing?.bibleChapterID || ""),
      pageUrl: String(input.pageUrl || existing?.pageUrl || ""),
      bibleName: String(input.bibleName || existing?.bibleName || ""),
      bookChapterLabel: String(input.bookChapterLabel || existing?.bookChapterLabel || ""),
      miniEditorJson: null,
      editorFence: String(input.editorFence || ""),
      hasHighlights: false,
      hasDrawings: false,
      hasTextFormats: false,
      serverVersion,
      serverUpdatedAt: existing?.serverUpdatedAt || null,
      localUpdatedAt: now(),
      localGeneration: newUuid(),
      syncStatus: "pending",
      conflictRemote: null,
      deleted: true
    };

    const mutation = await putMiniEditorOutboxMutation(
      verifiedUserId,
      tombstone,
      "delete", authorizationGeneration
    );

    return {
      userId: verifiedUserId,
      page: null,
      mutationId: mutation.mutationId,
      syncStatus: "pending",
      queued: true
    };
  }

  async function putStudyCategoryOutboxMutation(
    userId,
    categoryRecord,
    operation = "create",
    authorizationGeneration,
    resolution = null
  ) {
    const db = requireUserOfflineDB();
    const entityKey =
      String(categoryRecord.categoryId || "");

    const timestamp = now();
    categoryRecord.localGeneration = newUuid();
    const category =
      cloneLocalValue(
        categoryRecord.category || {}
      );

    const mutation = {
      mutationId: newUuid(),
      userId: String(userId),
      deviceId: getDeviceId(),
      entityType:
        ENTITY_STUDY_CATEGORY,
      entityKey,
      operation,
      baseVersion:
        operation === "create"
          ? 0
          : (
              Number(
                categoryRecord.serverVersion
              ) || 0
            ),
      payload:
        operation === "delete"
          ? null
          : {
              name: String(
                category.name || ""
              ),
              sortOrder:
                Number.isFinite(
                  Number(
                    category.sortOrder
                  )
                )
                  ? Number(
                      category.sortOrder
                    )
                  : 100
            },
      status: "pending",
      createdAt: timestamp,
      updatedAt: timestamp,
      attemptCount: 0,
      lastError: ""
    };

    return db.queueStudyCategoryMutationAtomically(categoryRecord, mutation, authorizationGeneration, resolution);
  }

  async function queueStudyCategoryCreateForSync(
    userId,
    categoryInput = {}
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");

    if (!verifiedUserId) {
      throw new Error(
        "A verified userId is required to create a Study Category."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const categoryId =
      String(
        categoryInput?.id ||
        newUuid()
      );

    const existing =
      await db.getStudyCategory(
        verifiedUserId,
        categoryId
      );

    if (existing) {
      throw new Error(
        "A local Study Category with this ID already exists."
      );
    }

    const name =
      String(
        categoryInput?.name || ""
      ).trim();

    if (!name) {
      throw new Error(
        "A Study Category name is required."
      );
    }

    const timestamp = now();
    const localCategory = {
      ...cloneLocalValue(
        categoryInput || {}
      ),
      id: categoryId,
      name,
      sortOrder:
        Number.isFinite(
          Number(
            categoryInput?.sortOrder
          )
        )
          ? Number(
              categoryInput.sortOrder
            )
          : 100,
      version: 0,
      createdAt:
        categoryInput?.createdAt ||
        new Date().toISOString(),
      updatedAt:
        new Date().toISOString()
    };

    const record = {
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      categoryId,
      category:
        localCategory,
      baseCategory: null,
      baseVersion: 0,
      serverVersion: 0,
      serverUpdatedAt: null,
      localUpdatedAt: timestamp,
      syncStatus: "pending",
      conflictRemote: null,
      conflictRemoteDeleted: false,
      deleted: false
    };

    const mutation =
      await putStudyCategoryOutboxMutation(
        verifiedUserId,
        record,
        "create", authorizationGeneration
      );

    dispatchUserDataEvent(
      "user-data-local-save",
      {
        userId: verifiedUserId,
        entityType:
          ENTITY_STUDY_CATEGORY,
        entityKey:
          categoryId,
        mutationId:
          mutation.mutationId,
        deleted: false,
        created: true
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      category: record,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending",
      created: true
    };
  }


  async function queueStudyCategoryUpdateForSync(
    userId,
    categoryInput = {}
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const categoryId =
      String(categoryInput?.id || "");

    if (
      !verifiedUserId ||
      !categoryId
    ) {
      throw new Error(
        "A verified userId and existing Study Category ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const existing =
      await db.getStudyCategory(
        verifiedUserId,
        categoryId
      );

    if (!existing) {
      throw new Error(
        "This Study Category is not available in the local cache."
      );
    }

    if (existing.syncStatus === "conflict") {
      throw new Error(
        "This Study Category has a synchronization conflict that must be resolved first."
      );
    }

    const name =
      String(
        categoryInput?.name ??
        existing.category?.name ??
        ""
      ).trim();

    if (!name) {
      throw new Error(
        "A Study Category name is required."
      );
    }

    const serverVersion =
      Number(existing.serverVersion) ||
      Number(categoryInput?.version) ||
      0;

    const categoryMutations = await db.listOutboxForEntity(
      verifiedUserId, ENTITY_STUDY_CATEGORY, categoryId
    );

    /*
     * A Category created offline can be edited again before its first sync.
     * In that case keep one create mutation and replace its payload instead
     * of producing an invalid update against server version 0.
     */
    const pendingCreate =
      serverVersion === 0 &&
      categoryMutations.some(item => item.operation === "create" && ["pending", "sending"].includes(item.status));

    if (
      serverVersion < 1 &&
      !pendingCreate
    ) {
      throw new Error(
        "An existing server version is required before this Study Category can synchronize."
      );
    }

    const localCategory = {
      ...cloneLocalValue(
        existing.category || {}
      ),
      ...cloneLocalValue(
        categoryInput || {}
      ),
      id: categoryId,
      name,
      sortOrder:
        Number.isFinite(
          Number(
            categoryInput?.sortOrder ??
            existing.category?.sortOrder
          )
        )
          ? Number(
              categoryInput?.sortOrder ??
              existing.category?.sortOrder
            )
          : 100,
      version: serverVersion,
      updatedAt:
        new Date().toISOString()
    };

    const record = {
      ...existing,
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      categoryId,
      category:
        localCategory,
      baseCategory:
        cloneLocalValue(
          existing.baseCategory ||
          existing.category ||
          localCategory
        ),
      baseVersion:
        Number(existing.baseVersion) ||
        serverVersion,
      serverVersion,
      localUpdatedAt: now(),
      syncStatus: "pending",
      conflictRemote: null,
      conflictRemoteDeleted: false,
      deleted: false
    };

    const mutation =
      await putStudyCategoryOutboxMutation(
        verifiedUserId,
        record,
        pendingCreate
          ? "create"
          : "update", authorizationGeneration
      );
    if (mutation.recoveryRequired) record.recoveryRequired = true;

    dispatchUserDataEvent(
      "user-data-local-save",
      {
        userId: verifiedUserId,
        entityType:
          ENTITY_STUDY_CATEGORY,
        entityKey:
          categoryId,
        mutationId:
          mutation.mutationId,
        deleted: false
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      category: record,
      recoveryRequired: mutation.recoveryRequired === true,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending"
    };
  }


  async function reviewRecoveredStudyCategory(userId, categoryId) {
    const owner = String(userId || ""), id = String(categoryId || "");
    const generation = studyIdentityGeneration;
    await requireAuthorizedStudyOwner(owner);
    if (!navigator.onLine || getLiveAuthenticatedUserId() !== owner) throw new Error("Reconnect and sign in to review the saved Category edit.");
    const db = requireUserOfflineDB();
    const record = await db.getStudyCategory(owner, id);
    if (!record?.recoveryRequired || !record.recoveryOriginalMutationId ||
        record.recoveryOriginalMutationId !== record.recoveryAcknowledgedMutationId) {
      throw new Error("The earlier change has not been confirmed. Your Category edit remains saved on this device.");
    }
    const response = await studyOwnerFetch(owner, "/api/study-categories", { credentials: "include", cache: "no-store" });
    if (!response.ok || response.redirected) throw new Error("The saved server Category could not be verified.");
    const body = await readJsonSafely(response);
    await requireAuthorizedStudyOwner(owner);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner) throw new Error("The Study owner changed during recovery.");
    const matches = Array.isArray(body?.categories) ? body.categories.filter(item => String(item.id) === id) : [];
    if (matches.length !== 1 || !Number.isInteger(Number(matches[0].version)) || Number(matches[0].version) < 1) {
      throw new Error("The saved server Category is unavailable. Your local edit remains unchanged.");
    }
    return { owner, categoryId: id, localGeneration: record.localGeneration,
      originalMutationId: record.recoveryOriginalMutationId, localName: record.category?.name,
      serverCategory: cloneLocalValue(matches[0]) };
  }

  async function applyReviewedStudyCategory(userId, review) {
    const owner = String(userId || ""), generation = studyIdentityGeneration;
    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    if (review?.owner !== owner) throw new Error("The Study owner changed during recovery.");
    const fresh = await reviewRecoveredStudyCategory(owner, review.categoryId);
    if (fresh.localGeneration !== review.localGeneration || fresh.originalMutationId !== review.originalMutationId ||
        JSON.stringify(fresh.serverCategory) !== JSON.stringify(review.serverCategory)) {
      throw new Error("The Category changed since review. Review it again; your edit remains saved locally.");
    }
    await requireAuthorizedStudyOwner(owner);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner) throw new Error("The Study owner changed during recovery.");
    const db = requireUserOfflineDB();
    const record = await db.getStudyCategory(owner, review.categoryId);
    await requireAuthorizedStudyOwner(owner);
    if (generation !== studyIdentityGeneration || getLiveAuthenticatedUserId() !== owner) throw new Error("The Study owner changed during recovery.");
    const timestamp = now(), localGeneration = newUuid();
    const mutation = { mutationId: newUuid(), userId: owner, deviceId: getDeviceId(),
      entityType: ENTITY_STUDY_CATEGORY, entityKey: review.categoryId, operation: "update",
      baseVersion: Number(fresh.serverCategory.version),
      payload: { name: record?.category?.name, sortOrder: Number(record?.category?.sortOrder) },
      localGeneration, status: "pending", createdAt: timestamp, updatedAt: timestamp, attemptCount: 0, lastError: "" };
    await db.queueRecoveredStudyCategoryAtomically(owner, review.categoryId, review.localGeneration,
      review.originalMutationId, fresh.serverCategory, mutation, authorizationGeneration);
    scheduleFlush(0);
    return mutation;
  }

  async function queueStudyCategoryDeleteForSync(
    userId,
    categoryId
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedCategoryId =
      String(categoryId || "");

    if (
      !verifiedUserId ||
      !verifiedCategoryId
    ) {
      throw new Error(
        "A verified userId and Study Category ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const existing =
      await db.getStudyCategory(
        verifiedUserId,
        verifiedCategoryId
      );

    if (!existing) {
      throw new Error(
        "This Study Category is not available in the local cache."
      );
    }

    if (existing.syncStatus === "conflict") {
      throw new Error(
        "This Study Category has a synchronization conflict that must be resolved first."
      );
    }

    const serverVersion =
      Number(existing.serverVersion) ||
      0;

    if (serverVersion < 1) {
      throw new Error(
        "This Study Category must finish synchronizing before it can be deleted."
      );
    }

    /*
     * Keep a local tombstone until the server accepts the delete. This lets
     * version-conflict handling preserve both the local delete intention and
     * a newer remote Category instead of silently losing either side.
     */
    const tombstone = {
      ...existing,
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      categoryId: verifiedCategoryId,
      localUpdatedAt: now(),
      syncStatus: "pending",
      conflictRemote: null,
      conflictRemoteDeleted: false,
      deleted: true
    };

    const mutation =
      await putStudyCategoryOutboxMutation(
        verifiedUserId,
        tombstone,
        "delete", authorizationGeneration
      );

    dispatchUserDataEvent(
      "user-data-local-save",
      {
        userId: verifiedUserId,
        entityType:
          ENTITY_STUDY_CATEGORY,
        entityKey:
          verifiedCategoryId,
        mutationId:
          mutation.mutationId,
        deleted: true
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      categoryId:
        verifiedCategoryId,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending",
      deleted: true
    };
  }


  async function resolveStudyCategoryConflictUseSyncedVersion(
    userId,
    categoryId
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedCategoryId =
      String(categoryId || "");

    if (
      !verifiedUserId ||
      !verifiedCategoryId
    ) {
      throw new Error(
        "A verified userId and Study Category ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const current =
      await db.getStudyCategory(
        verifiedUserId,
        verifiedCategoryId
      );

    if (
      !current ||
      current.syncStatus !== "conflict"
    ) {
      throw new Error(
        "This Study Category does not currently have a synchronization conflict."
      );
    }

    const outboxItems =
      await db.listOutboxForEntity(
        verifiedUserId,
        ENTITY_STUDY_CATEGORY,
        verifiedCategoryId
      );

    /*
     * When the synchronized state is a deletion, choosing the synced version
     * means explicitly accepting that deletion. Local work is removed only
     * after this resolver is called by the user.
     */
    if (current.conflictRemoteDeleted === true) {


      await db.applyAuthorizedStudyCategoryConflictResolution(verifiedUserId, verifiedCategoryId, authorizationGeneration, current, outboxItems, null);

      dispatchUserDataEvent(
        "user-data-conflict-resolved",
        {
          userId: verifiedUserId,
          entityType:
            ENTITY_STUDY_CATEGORY,
          entityKey:
            verifiedCategoryId,
          resolution:
            "accept-remote-delete",
          deleted: true
        }
      );

      return {
        userId: verifiedUserId,
        categoryId:
          verifiedCategoryId,
        syncStatus: "clean",
        resolution:
          "accept-remote-delete",
        deleted: true
      };
    }

    const remote =
      current.conflictRemote
        ? cloneLocalValue(
            current.conflictRemote
          )
        : null;

    const remoteVersion =
      Number(remote?.version) || 0;

    if (
      !remote?.id ||
      String(remote.id) !==
        verifiedCategoryId ||
      remoteVersion < 1
    ) {
      throw new Error(
        "The newer synchronized Study Category version is not available."
      );
    }


    const cleanRecord = {
      ...current,
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      categoryId:
        verifiedCategoryId,
      category:
        cloneLocalValue(remote),
      baseCategory:
        cloneLocalValue(remote),
      baseVersion:
        remoteVersion,
      serverVersion:
        remoteVersion,
      serverUpdatedAt:
        remote.updatedAt ||
        null,
      localUpdatedAt: now(),
      syncStatus: "clean",
      conflictRemote: null,
      conflictRemoteDeleted: false,
      deleted: false
    };

    await db.applyAuthorizedStudyCategoryConflictResolution(verifiedUserId, verifiedCategoryId, authorizationGeneration, current, outboxItems, cleanRecord);

    dispatchUserDataEvent(
      "user-data-conflict-resolved",
      {
        userId: verifiedUserId,
        entityType:
          ENTITY_STUDY_CATEGORY,
        entityKey:
          verifiedCategoryId,
        resolution: "use-synced",
        version: remoteVersion,
        category: remote
      }
    );

    return cleanRecord;
  }

  async function resolveStudyCategoryConflictKeepThisDevice(
    userId,
    categoryId
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedCategoryId =
      String(categoryId || "");

    if (
      !verifiedUserId ||
      !verifiedCategoryId
    ) {
      throw new Error(
        "A verified userId and Study Category ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const current =
      await db.getStudyCategory(
        verifiedUserId,
        verifiedCategoryId
      );

    if (
      !current ||
      current.syncStatus !== "conflict"
    ) {
      throw new Error(
        "This Study Category does not currently have a synchronization conflict."
      );
    }

    const localCategory =
      current.category
        ? cloneLocalValue(
            current.category
          )
        : null;

    if (
      !localCategory?.id ||
      String(localCategory.id) !==
        verifiedCategoryId
    ) {
      throw new Error(
        "The local Study Category version is not available."
      );
    }

    const outboxItems =
      await db.listOutboxForEntity(
        verifiedUserId,
        ENTITY_STUDY_CATEGORY,
        verifiedCategoryId
      );

    /*
     * If the Category was deleted remotely, keeping this device restores the
     * preserved local Category as a fresh create using the same Category ID.
     * The deleted server row has no version to rebase onto, so the new create
     * correctly starts from version 0.
     */
    if (current.conflictRemoteDeleted === true) {


      const restoredCategory = {
        ...localCategory,
        id: verifiedCategoryId,
        version: 0,
        updatedAt:
          new Date().toISOString()
      };

      const restoredRecord = {
        ...current,
        userId: verifiedUserId,
        deviceId: getDeviceId(),
        categoryId:
          verifiedCategoryId,
        category:
          restoredCategory,
        baseCategory: null,
        baseVersion: 0,
        serverVersion: 0,
        serverUpdatedAt: null,
        localUpdatedAt: now(),
        syncStatus: "pending",
        conflictRemote: null,
        conflictRemoteDeleted: false,
        deleted: false
      };

      const mutation =
        await putStudyCategoryOutboxMutation(
          verifiedUserId,
          restoredRecord,
          "create", authorizationGeneration, { record: current, items: outboxItems }
        );

      dispatchUserDataEvent(
        "user-data-conflict-resolved",
        {
          userId: verifiedUserId,
          entityType:
            ENTITY_STUDY_CATEGORY,
          entityKey:
            verifiedCategoryId,
          resolution:
            "restore-device",
          baseVersion: 0,
          mutationId:
            mutation.mutationId,
          category:
            restoredCategory
        }
      );

      scheduleFlush(0);

      return {
        userId: verifiedUserId,
        category: restoredRecord,
        mutationId:
          mutation.mutationId,
        syncStatus: "pending",
        resolution:
          "restore-device"
      };
    }

    const remote =
      current.conflictRemote
        ? cloneLocalValue(
            current.conflictRemote
          )
        : null;

    const remoteVersion =
      Number(remote?.version) || 0;

    if (
      !remote?.id ||
      String(remote.id) !==
        verifiedCategoryId ||
      remoteVersion < 1
    ) {
      throw new Error(
        "The newer synchronized Study Category version is not available."
      );
    }

    /*
     * Keeping this device preserves the local Category values while rebasing
     * the next mutation onto the newer synchronized version. This prevents a
     * stale retry from silently overwriting remote work without an explicit
     * conflict-resolution choice.
     */


    const rebasedCategory = {
      ...localCategory,
      id: verifiedCategoryId,
      version: remoteVersion,
      updatedAt:
        new Date().toISOString()
    };

    const rebasedRecord = {
      ...current,
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      categoryId:
        verifiedCategoryId,
      category:
        rebasedCategory,
      baseCategory:
        cloneLocalValue(remote),
      baseVersion:
        remoteVersion,
      serverVersion:
        remoteVersion,
      serverUpdatedAt:
        remote.updatedAt ||
        null,
      localUpdatedAt: now(),
      syncStatus: "pending",
      conflictRemote: null,
      conflictRemoteDeleted: false,
      deleted: false
    };

    const mutation =
      await putStudyCategoryOutboxMutation(
        verifiedUserId,
        rebasedRecord,
        "update", authorizationGeneration, { record: current, items: outboxItems }
      );

    dispatchUserDataEvent(
      "user-data-conflict-resolved",
      {
        userId: verifiedUserId,
        entityType:
          ENTITY_STUDY_CATEGORY,
        entityKey:
          verifiedCategoryId,
        resolution: "keep-device",
        baseVersion:
          remoteVersion,
        mutationId:
          mutation.mutationId,
        category:
          rebasedCategory
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      category: rebasedRecord,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending",
      resolution: "keep-device"
    };
  }

  async function resolveStudyCategoryDeleteConflictKeepDelete(
    userId,
    categoryId
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedCategoryId =
      String(categoryId || "");

    if (
      !verifiedUserId ||
      !verifiedCategoryId
    ) {
      throw new Error(
        "A verified userId and Study Category ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const current =
      await db.getStudyCategory(
        verifiedUserId,
        verifiedCategoryId
      );

    if (
      !current ||
      current.syncStatus !== "conflict" ||
      current.deleted !== true
    ) {
      throw new Error(
        "This Study Category does not currently have a delete conflict."
      );
    }

    const remote =
      current.conflictRemote
        ? cloneLocalValue(
            current.conflictRemote
          )
        : null;

    const remoteVersion =
      Number(remote?.version) || 0;

    if (
      !remote?.id ||
      String(remote.id) !==
        verifiedCategoryId ||
      remoteVersion < 1
    ) {
      throw new Error(
        "The newer synchronized Study Category version is not available."
      );
    }

    /*
     * Keeping the delete rebases the deletion intention onto the newest
     * synchronized Category version before sending a fresh delete mutation.
     * This prevents a stale delete from silently removing newer remote work.
     */
    const outboxItems =
      await db.listOutboxForEntity(
        verifiedUserId,
        ENTITY_STUDY_CATEGORY,
        verifiedCategoryId
      );


    const rebasedRecord = {
      ...current,
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      categoryId:
        verifiedCategoryId,
      category:
        cloneLocalValue(remote),
      baseCategory:
        cloneLocalValue(remote),
      baseVersion:
        remoteVersion,
      serverVersion:
        remoteVersion,
      serverUpdatedAt:
        remote.updatedAt ||
        null,
      localUpdatedAt: now(),
      syncStatus: "pending",
      conflictRemote: null,
      conflictRemoteDeleted: false,
      deleted: true
    };

    const mutation =
      await putStudyCategoryOutboxMutation(
        verifiedUserId,
        rebasedRecord,
        "delete", authorizationGeneration, { record: current, items: outboxItems }
      );

    dispatchUserDataEvent(
      "user-data-conflict-resolved",
      {
        userId: verifiedUserId,
        entityType:
          ENTITY_STUDY_CATEGORY,
        entityKey:
          verifiedCategoryId,
        resolution: "keep-delete",
        baseVersion:
          remoteVersion,
        mutationId:
          mutation.mutationId,
        deleted: true
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      categoryId:
        verifiedCategoryId,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending",
      resolution: "keep-delete",
      baseVersion:
        remoteVersion,
      deleted: true
    };
  }


  function buildStudyOutboxMutationInput(
    userId,
    studyRecord,
    operation = "update"
  ) {
    const entityKey = String(studyRecord.studyId || "");
    const study = cloneLocalValue(studyRecord.study || {});
    const timestamp = now();

    return {
      mutationId: newUuid(),
      userId: String(userId),
      deviceId: getDeviceId(),
      entityType: ENTITY_STUDY,
      entityKey,
      operation,
      baseVersion: operation === "create"
        ? 0
        : Number(studyRecord.serverVersion) || 0,
      payload: {
        /*
         * The server needs the actual pre-edit Study to preserve immutable
         * base evidence if this mutation later becomes a durable conflict.
         * This is evidence only: the server continues to derive ownership
         * from Clerk and validates the Study ID/version independently.
         */
        baseStudy: cloneLocalValue(
          studyRecord.baseStudy || studyRecord.study || {}
        ),
        title: String(study.title || ""),
        categoryId: study.categoryId || study.category?.id || null,
        speaker: String(study.speaker || ""),
        location: String(study.location || ""),
        studyDate: study.studyDate || null,
        mainScripture: String(study.mainScripture || ""),
        tagIds: Array.isArray(study.tags)
          ? study.tags.map((tag) => String(tag?.id || "")).filter(Boolean)
          : [],
        linkedScriptures: Array.isArray(study.linkedScriptures)
          ? cloneLocalValue(study.linkedScriptures)
          : [],
        contentHtml: String(study.contentHtml || ""),
        previewText: String(study.previewText || "")
      },
      status: "pending",
      createdAt: timestamp,
      updatedAt: timestamp,
      attemptCount: 0,
      lastError: ""
    };
  }

  async function putStudyOutboxMutation(
    userId,
    studyRecord,
    operation = "update"
  ) {
    const db = requireUserOfflineDB();
    const entityKey = String(
      studyRecord.studyId || ""
    );
    const existing =
      await getReusablePendingMutation(
        userId,
        ENTITY_STUDY,
        entityKey
      );
    const timestamp = now();
    const study =
      cloneLocalValue(
        studyRecord.study || {}
      );

    const mutation = {
      ...(existing || {}),
      mutationId:
        existing?.mutationId ||
        newUuid(),
      userId: String(userId),
      deviceId: getDeviceId(),
      entityType: ENTITY_STUDY,
      entityKey,
      operation,
      baseVersion:
        operation === "create"
          ? 0
          : (
              Number(
                studyRecord.serverVersion
              ) || 0
            ),
      payload: {
        baseStudy: cloneLocalValue(
          studyRecord.baseStudy || studyRecord.study || {}
        ),
        title: String(
          study.title || ""
        ),
        categoryId:
          study.categoryId ||
          study.category?.id ||
          null,
        speaker: String(
          study.speaker || ""
        ),
        location: String(
          study.location || ""
        ),
        studyDate:
          study.studyDate || null,
        mainScripture: String(
          study.mainScripture || ""
        ),
        tagIds: Array.isArray(
          study.tags
        )
          ? study.tags
              .map((tag) =>
                String(tag?.id || "")
              )
              .filter(Boolean)
          : [],
        linkedScriptures:
          Array.isArray(
            study.linkedScriptures
          )
            ? cloneLocalValue(
                study.linkedScriptures
              )
            : [],
        contentHtml: String(
          study.contentHtml || ""
        ),
        previewText: String(
          study.previewText || ""
        )
      },
      status: "pending",
      createdAt:
        Number(existing?.createdAt) ||
        timestamp,
      updatedAt: timestamp,
      attemptCount:
        Number(
          existing?.attemptCount
        ) || 0,
      lastError: ""
    };

    await db.putOutboxMutation(
      mutation
    );

    return mutation;
  }

  async function queueStudyCreateForSync(
    userId,
    studyInput = {}
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");

    if (!verifiedUserId) {
      throw new Error(
        "A verified userId is required to create a Study."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const studyId =
      String(studyInput?.id || newUuid());

    const existing =
      await db.getStudy(
        verifiedUserId,
        studyId
      );

    if (existing) {
      throw new Error(
        "A local Study with this ID already exists."
      );
    }

    const timestamp = now();
    const localStudy = {
      ...cloneLocalValue(
        studyInput || {}
      ),
      id: studyId,
      version: 0,
      createdAt:
        studyInput?.createdAt ||
        new Date().toISOString(),
      updatedAt:
        new Date().toISOString()
    };

    const record = {
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      studyId,
      study: localStudy,
      baseStudy: null,
      baseVersion: 0,
      serverVersion: 0,
      serverUpdatedAt: null,
      localUpdatedAt: timestamp,
      localGeneration: newUuid(),
      syncStatus: "pending",
      conflictRemote: null,
      deleted: false
    };

    await requireAuthorizedStudyOwner(verifiedUserId);
    const queued = await db.queueStudyMutationIfNoConflictAtomically({
        authorizationGeneration,
      userId: verifiedUserId, studyId, record, operation: "create",
      mutation: buildStudyOutboxMutationInput(verifiedUserId, record, "create"), updatedAt: timestamp
    });
    const mutation = queued.mutation;

    dispatchUserDataEvent(
      "user-data-local-save",
      {
        userId: verifiedUserId,
        entityType: ENTITY_STUDY,
        entityKey: studyId,
        mutationId:
          mutation.mutationId,
        deleted: false,
        created: true
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      study: record,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending",
      created: true
    };
  }


  async function queueStudyUpdateForSync(
    userId,
    studyInput = {}
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const studyId =
      String(studyInput?.id || "");

    if (
      !verifiedUserId ||
      !studyId
    ) {
      throw new Error(
        "A verified userId and existing Study ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const existing =
      await db.getStudy(
        verifiedUserId,
        studyId
      );

    if (!existing) {
      throw new Error(
        "This Study is not available in the local cache."
      );
    }

    const studyOutboxItems =
      await db.listOutboxForEntity(
        verifiedUserId,
        ENTITY_STUDY,
        studyId
      );

    if (
      existing.syncStatus === "conflict" ||
      studyOutboxItems.some((item) => item.status === "conflict")
    ) {
      throw createStudyConflictError(
        "STUDY_CONFLICT_OPEN",
        "This Study has an unresolved synchronization conflict that must be resolved first.",
        studyId
      );
    }

    const serverVersion =
      Number(existing.serverVersion) ||
      Number(studyInput.version) ||
      0;

    const pendingCreate =
      serverVersion === 0 &&
      studyOutboxItems.some(item => item.operation === "create" && ["pending", "sending"].includes(item.status));

    if (serverVersion < 1 && !pendingCreate) {
      throw new Error(
        "An existing server version is required before this Study can synchronize."
      );
    }

    const localStudy = {
      ...cloneLocalValue(
        existing.study || {}
      ),
      ...cloneLocalValue(
        studyInput || {}
      ),
      id: studyId,
      version: serverVersion
    };

    const record = {
      ...existing,
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      studyId,
      study: localStudy,
      baseStudy:
        cloneLocalValue(
          existing.baseStudy ||
          existing.study ||
          localStudy
        ),
      baseVersion:
        Number(
          existing.baseVersion
        ) ||
        serverVersion,
      serverVersion,
      localUpdatedAt: now(),
      localGeneration: newUuid(),
      syncStatus: "pending",
      conflictRemote: null,
      deleted: false
    };

    await requireAuthorizedStudyOwner(verifiedUserId);
    const queued =
      await db.queueStudyMutationIfNoConflictAtomically({
        authorizationGeneration,
        userId: verifiedUserId,
        studyId,
        record,
        operation: pendingCreate ? "create" : "update",
        allowExistingCreate: pendingCreate,
        mutation: buildStudyOutboxMutationInput(
          verifiedUserId,
          record,
          pendingCreate ? "create" : "update"
        ),
        updatedAt: now()
      });
    const queuedRecord = queued.record;
    const mutation = queued.mutation;

    dispatchUserDataEvent(
      "user-data-local-save",
      {
        userId: verifiedUserId,
        entityType: ENTITY_STUDY,
        entityKey: studyId,
        mutationId:
          mutation.mutationId,
        deleted: false
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      study: queuedRecord,
      recoveryRequired: queued.recoveryRequired === true,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending"
    };
  }


  async function queueStudyDeleteForSync(
    userId,
    studyId
  ) {
    const db = requireUserOfflineDB();
    const authorizationGeneration = await db.getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedStudyId =
      String(studyId || "");

    if (
      !verifiedUserId ||
      !verifiedStudyId
    ) {
      throw new Error(
        "A verified userId and Study ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    const existing =
      await db.getStudy(
        verifiedUserId,
        verifiedStudyId
      );

    if (!existing) {
      throw new Error(
        "This Study is not available in the local cache."
      );
    }

    const studyOutboxItems =
      await db.listOutboxForEntity(
        verifiedUserId,
        ENTITY_STUDY,
        verifiedStudyId
      );

    if (
      existing.syncStatus === "conflict" ||
      studyOutboxItems.some((item) => item.status === "conflict")
    ) {
      throw createStudyConflictError(
        "STUDY_DELETE_CONFLICT_OPEN",
        "This Study has an unresolved synchronization conflict that must be resolved before it can be deleted.",
        verifiedStudyId
      );
    }

    const serverVersion =
      Number(existing.serverVersion) || 0;

    if (serverVersion < 1) {
      throw new Error(
        "This Study must finish synchronizing before it can be deleted."
      );
    }

    /*
     * Keep a local tombstone until the server accepts the delete. This lets
     * version-conflict handling preserve both the local delete intention and
     * the newer remote Study instead of silently losing either side.
     */
    const tombstone = {
      ...existing,
      userId: verifiedUserId,
      deviceId: getDeviceId(),
      studyId: verifiedStudyId,
      localUpdatedAt: now(),
      localGeneration: newUuid(),
      syncStatus: "pending",
      conflictRemote: null,
      deleted: true
    };

    await requireAuthorizedStudyOwner(verifiedUserId);
    const queued =
      await db.queueStudyMutationIfNoConflictAtomically({
        authorizationGeneration,
        userId: verifiedUserId,
        studyId: verifiedStudyId,
        record: tombstone,
        operation: "delete",
        mutation: buildStudyOutboxMutationInput(
          verifiedUserId,
          tombstone,
          "delete"
        ),
        updatedAt: now()
      });
    const mutation = queued.mutation;

    dispatchUserDataEvent(
      "user-data-local-save",
      {
        userId: verifiedUserId,
        entityType: ENTITY_STUDY,
        entityKey: verifiedStudyId,
        mutationId:
          mutation.mutationId,
        deleted: true
      }
    );

    scheduleFlush(0);

    return {
      userId: verifiedUserId,
      studyId: verifiedStudyId,
      mutationId:
        mutation.mutationId,
      syncStatus: "pending",
      deleted: true
    };
  }


  async function resolveStudyConflictAtomicallyForUser(
    userId,
    studyId,
    resolution,
    authorizationGeneration
  ) {
    const db = requireUserOfflineDB();
    const result = await db.resolveStudyConflictAtomically({
      userId,
      studyId,
      resolution,
      authorizationGeneration,
      deviceId: getDeviceId(),
      mutation: resolution === "use-synced"
        ? null
        : { mutationId: newUuid(), deviceId: getDeviceId() },
      updatedAt: now()
    });

    const record = result.record;
    const mutation = result.mutation;
    const remoteVersion = Number(result.remote?.version) || 0;

    dispatchUserDataEvent("user-data-conflict-resolved", {
      userId,
      entityType: ENTITY_STUDY,
      entityKey: studyId,
      resolution,
      version: resolution === "use-synced" ? remoteVersion : undefined,
      baseVersion: resolution === "use-synced" ? undefined : remoteVersion,
      mutationId: mutation?.mutationId,
      study: record.study,
      deleted: record.deleted === true
    });

    if (mutation) {
      scheduleFlush(0);
    }

    if (resolution === "use-synced") {
      return record;
    }

    return {
      userId,
      study: record,
      studyId,
      mutationId: mutation.mutationId,
      syncStatus: "pending",
      resolution,
      baseVersion: remoteVersion,
      deleted: record.deleted === true
    };
  }

  async function resolveStudyConflictUseSyncedVersion(
    userId,
    studyId
  ) {
    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedStudyId =
      String(studyId || "");

    if (
      !verifiedUserId ||
      !verifiedStudyId
    ) {
      throw new Error(
        "A verified userId and Study ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    return resolveStudyConflictAtomicallyForUser(
      verifiedUserId,
      verifiedStudyId,
      "use-synced", authorizationGeneration
    );
  }


  async function resolveStudyConflictKeepThisDevice(
    userId,
    studyId
  ) {
    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedStudyId =
      String(studyId || "");

    if (
      !verifiedUserId ||
      !verifiedStudyId
    ) {
      throw new Error(
        "A verified userId and Study ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    return resolveStudyConflictAtomicallyForUser(
      verifiedUserId,
      verifiedStudyId,
      "keep-device", authorizationGeneration
    );
  }


  async function resolveStudyDeleteConflictKeepDelete(
    userId,
    studyId
  ) {
    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    const verifiedUserId =
      String(userId || "");
    const verifiedStudyId =
      String(studyId || "");

    if (
      !verifiedUserId ||
      !verifiedStudyId
    ) {
      throw new Error(
        "A verified userId and Study ID are required."
      );
    }

    await requireAuthorizedStudyOwner(verifiedUserId);
    await requirePreviouslyVerifiedLocalUser(
      verifiedUserId
    );

    return resolveStudyConflictAtomicallyForUser(
      verifiedUserId,
      verifiedStudyId,
      "keep-delete", authorizationGeneration
    );
  }


  async function listPendingOutboxForUser(userId) {
    const db = requireUserOfflineDB();
    const verifiedUserId = String(userId || "");

    if (!verifiedUserId) {
      return [];
    }

    return db.listOutbox(verifiedUserId, ["pending"]);
  }


  function getConnectivityState() {
    return window.AppShell?.getState?.() || {
      browserOnline: navigator.onLine !== false,
      appReachable: null,
      connectionIssue: navigator.onLine === false
    };
  }

  function canTryServer() {
    const state = getConnectivityState();

    return (
      navigator.onLine !== false &&
      state.browserOnline !== false &&
      state.appReachable !== false &&
      state.connectionIssue !== true
    );
  }

  async function readJsonSafely(response) {
    try {
      return await response.json();
    } catch (_error) {
      if (_error?.code === "STUDY_OWNER_CONTEXT_CHANGED" || _error?.code === "STUDY_OWNER_MISMATCH") throw _error;
      return {};
    }
  }

  function dispatchUserDataEvent(type, detail = {}) {
    window.dispatchEvent(
      new CustomEvent(type, { detail })
    );
  }

  function normalizeStudyConflictCase(conflictCase, expectedUserId = "") {
    const userId = String(conflictCase?.userId || "");
    const studyId = String(conflictCase?.studyId || "");
    const caseId = String(conflictCase?.id || "");

    if (!userId || !studyId || !caseId || (expectedUserId && userId !== expectedUserId)) {
      throw new Error("The server returned a Study conflict case for a different user or Study.");
    }

    const verifySnapshot = (snapshot, label) => {
      if (!snapshot) return null;
      if (snapshot.userId && String(snapshot.userId) !== userId) {
        throw new Error(`The ${label} conflict snapshot belongs to a different user.`);
      }
      if (snapshot.id && String(snapshot.id) !== studyId) {
        throw new Error(`The ${label} conflict snapshot belongs to a different Study.`);
      }
      return cloneLocalValue(snapshot);
    };
    const resolutionDuplicateStudy = normalizeStudyConflictDuplicateStudy(
      conflictCase.resolutionDuplicateStudy,
      userId,
      studyId
    );
    if (
      conflictCase.resolutionDuplicateStudyId &&
      String(conflictCase.resolutionDuplicateStudyId) !== String(resolutionDuplicateStudy?.id || "")
    ) {
      throw new Error("The Keep Both case returned inconsistent duplicate Study identifiers.");
    }

    return {
      ...cloneLocalValue(conflictCase),
      id: caseId,
      userId,
      studyId,
      caseVersion: Number(conflictCase.caseVersion),
      baseStudy: verifySnapshot(conflictCase.baseStudy, "base"),
      localStudy: verifySnapshot(conflictCase.localStudy, "local"),
      remoteStudy: verifySnapshot(conflictCase.remoteStudy, "remote"),
      resolutionStudy: verifySnapshot(conflictCase.resolutionStudy, "resolution"),
      resolutionDuplicateStudy,
      resolutionDuplicateStudyId: conflictCase.resolutionDuplicateStudyId
        ? String(conflictCase.resolutionDuplicateStudyId)
        : null,
      revisionHistory: Array.isArray(conflictCase.revisionHistory)
        ? conflictCase.revisionHistory.map((revision) => ({ ...cloneLocalValue(revision) }))
        : []
    };
  }

  function normalizeStudyConflictDuplicateStudy(study, userId, caseStudyId) {
    if (!study) return null;
    const duplicateId = String(study.id || "");
    if (!duplicateId || duplicateId === String(caseStudyId || "")) {
      throw new Error("The Keep Both result did not identify a separate Study.");
    }
    if (String(study.userId || "") !== String(userId || "")) {
      throw new Error("The Keep Both result belongs to a different user.");
    }
    return cloneLocalValue(study);
  }

  async function requireLiveServerConflictUser(expectedUserId = "") {
    const liveUserId = getLiveAuthenticatedUserId();
    const requestedUserId = String(expectedUserId || liveUserId || "");

    if (!requestedUserId || liveUserId !== requestedUserId) {
      throw new Error("A live authenticated user is required to access Study conflict cases.");
    }

    if (!canTryServer() || !(await waitForServerAuthenticatedUser(requestedUserId))) {
      throw new Error("Study conflict cases cannot be contacted until authenticated connectivity is available.");
    }

    return requestedUserId;
  }

  async function fetchStudyConflictCases(userId = "") {
    const verifiedUserId = await requireLiveServerConflictUser(userId);
    const response = await studyOwnerFetch(verifiedUserId, "/api/study-conflict-cases", {
      method: "GET",
      credentials: "include",
      cache: "no-store"
    });
    const body = await readJsonSafely(response);

    if (!response.ok || body?.ok !== true) {
      throw new Error(body?.message || `Could not load Study conflict cases (${response.status}).`);
    }

    const cases = (Array.isArray(body.cases) ? body.cases : [])
      .map((conflictCase) => normalizeStudyConflictCase(conflictCase, verifiedUserId));
    try {
      await cacheStudyConflictCases(verifiedUserId, cases);
    } catch (error) {
      console.warn("Could not cache Study conflict cases on this device:", error);
    }
    return cases;
  }

  async function fetchStudyConflictCase(userId, caseId) {
    const verifiedUserId = await requireLiveServerConflictUser(userId);
    const normalizedCaseId = String(caseId || "");

    if (!normalizedCaseId) {
      throw new Error("A Study conflict case ID is required.");
    }

    const response = await studyOwnerFetch(verifiedUserId,
      `/api/study-conflict-cases/${encodeURIComponent(normalizedCaseId)}`,
      { method: "GET", credentials: "include", cache: "no-store" }
    );
    const body = await readJsonSafely(response);

    if (!response.ok || body?.ok !== true) {
      const error = new Error(body?.message || `Could not load Study conflict case (${response.status}).`);
      error.status = response.status;
      error.code = body?.code || "";
      error.data = body;
      throw error;
    }

    const conflictCase = normalizeStudyConflictCase(body.conflictCase, verifiedUserId);
    try {
      const cached = await getCachedStudyConflictCases(verifiedUserId);
      await cacheStudyConflictCases(
        verifiedUserId,
        [...cached.filter((item) => item.id !== conflictCase.id), conflictCase]
      );
    } catch (error) {
      console.warn("Could not cache Study conflict evidence on this device:", error);
    }
    return conflictCase;
  }

  async function cacheStudyConflictCases(userId, cases) {
    const verifiedUserId = String(userId || "");
    if (!verifiedUserId) return [];
    const normalized = (Array.isArray(cases) ? cases : [])
      .map((conflictCase) => normalizeStudyConflictCase(conflictCase, verifiedUserId));
    await updateStudyConflictProfile(verifiedUserId, (existing) => ({
      ...existing,
      studyConflictCases: normalized,
      studyConflictCasesCachedAt: now(),
      updatedAt: now()
    }));
    return normalized;
  }

  async function updateStudyConflictProfile(userId, update) {
    const verifiedUserId = String(userId || "");
    const previous = studyConflictProfileWriteQueues.get(verifiedUserId) || Promise.resolve();
    const run = previous.then(async () => {
      const db = requireUserOfflineDB();
      const existing = await db.getProfile(verifiedUserId);
      if (!existing || String(existing.userId || "") !== verifiedUserId) {
        throw new Error("The Study conflict state cannot be stored for an unverified user.");
      }
      const next = await update(existing);
      await db.putProfile(next);
      return next;
    });
    studyConflictProfileWriteQueues.set(verifiedUserId, run.catch(() => null));
    return run;
  }

  async function getCachedStudyConflictCases(userId) {
    const verifiedUserId = String(userId || "");
    if (!verifiedUserId) return [];
    await requireAuthorizedStudyOwner(verifiedUserId);
    const profile = await requireUserOfflineDB().getProfile(verifiedUserId);
    await requireAuthorizedStudyOwner(verifiedUserId);
    if (!profile || String(profile.userId || "") !== verifiedUserId) return [];
    return (Array.isArray(profile.studyConflictCases) ? profile.studyConflictCases : [])
      .map((conflictCase) => normalizeStudyConflictCase(conflictCase, verifiedUserId));
  }

  async function submitStudyConflictCaseOperation(userId, caseId, request) {
    const verifiedUserId = await requireLiveServerConflictUser(userId);
    const normalizedCaseId = String(caseId || "");
    const operationId = String(request?.operationId || "");
    const expectedCaseVersion = Number(request?.expectedCaseVersion);

    if (!normalizedCaseId || !operationId || !Number.isInteger(expectedCaseVersion)) {
      throw new Error("A stable operation ID and expected conflict version are required.");
    }

    const payload = {
      operationId,
      expectedCaseVersion,
      operation: String(request?.operation || ""),
      keepBothTitle: request?.keepBothTitle || undefined,
      mergedStudy: request?.mergedStudy ? cloneLocalValue(request.mergedStudy) : undefined
    };
    const response = await studyOwnerFetch(verifiedUserId,
      `/api/study-conflict-cases/${encodeURIComponent(normalizedCaseId)}/operations`,
      {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }
    );
    const body = await readJsonSafely(response);

    if (!response.ok || body?.ok !== true) {
      if (body?.conflictCase) {
        body.conflictCase = normalizeStudyConflictCase(body.conflictCase, verifiedUserId);
      }
      const error = new Error(body?.message || `Could not resolve Study conflict (${response.status}).`);
      error.status = response.status;
      error.code = body?.code || "";
      error.data = body;
      throw error;
    }

    const returnedCase = body?.result?.conflictCase
      ? normalizeStudyConflictCase(body.result.conflictCase, verifiedUserId)
      : null;
    if (returnedCase && returnedCase.id !== normalizedCaseId) {
      throw new Error("The server returned a resolution result for a different Study conflict case.");
    }
    const returnedDuplicateStudy = body?.result?.duplicateStudy
      ? normalizeStudyConflictDuplicateStudy(
        body.result.duplicateStudy,
        verifiedUserId,
        returnedCase?.studyId || normalizedCaseId
      )
      : String(request?.operation || "") === "keep_both" && body?.result?.study
        ? normalizeStudyConflictDuplicateStudy(
          body.result.study,
          verifiedUserId,
          returnedCase?.studyId || normalizedCaseId
        )
        : null;
    if (
      body?.result?.duplicateStudyId &&
      String(body.result.duplicateStudyId) !== String(returnedDuplicateStudy?.id || "")
    ) {
      throw new Error("The Keep Both result returned inconsistent duplicate Study identifiers.");
    }

    return {
      ...body,
      result: body?.result
        ? {
          ...body.result,
          conflictCase: returnedCase,
          duplicateStudy: returnedDuplicateStudy
        }
        : body?.result,
      userId: verifiedUserId,
      caseId: normalizedCaseId,
      operationId
    };
  }

  async function getStudyConflictOperationRequest(userId, operationKey) {
    const verifiedUserId = String(userId || "");
    if (!verifiedUserId || !operationKey) return null;
    const profile = await requireUserOfflineDB().getProfile(verifiedUserId);
    const ledger = profile?.studyConflictOperationLedger;
    const value = ledger && typeof ledger === "object" ? ledger[String(operationKey)] : null;
    return value ? cloneLocalValue(value) : null;
  }

  async function saveStudyConflictOperationRequest(userId, operationKey, request, metadata = {}) {
    const verifiedUserId = String(userId || "");
    if (!verifiedUserId || !operationKey || !request?.operationId) {
      throw new Error("A verified owner and stable conflict operation ID are required.");
    }

    let stored = null;
    await updateStudyConflictProfile(verifiedUserId, (existing) => {
      const ledger = {
        ...(existing.studyConflictOperationLedger && typeof existing.studyConflictOperationLedger === "object"
          ? existing.studyConflictOperationLedger
          : {})
      };
      const previous = ledger[String(operationKey)] || {};
      ledger[String(operationKey)] = {
        ...cloneLocalValue(request),
        ownerId: verifiedUserId,
        caseId: String(metadata.caseId || previous.caseId || ""),
        studyId: String(metadata.studyId || previous.studyId || ""),
        operationKey: String(operationKey),
        recoveryStatus: String(metadata.recoveryStatus || previous.recoveryStatus || "pending"),
        createdAt: Number(previous.createdAt) || now(),
        updatedAt: now()
      };
      stored = ledger[String(operationKey)];
      return {
        ...existing,
        studyConflictOperationLedger: ledger,
        updatedAt: now()
      };
    });
    return cloneLocalValue(stored);
  }

  async function listStudyConflictOperationRequests(userId) {
    const verifiedUserId = String(userId || "");
    if (!verifiedUserId) return [];
    const profile = await requireUserOfflineDB().getProfile(verifiedUserId);
    const ledger = profile?.studyConflictOperationLedger;
    if (!ledger || typeof ledger !== "object") return [];
    return Object.entries(ledger)
      .map(([operationKey, value]) => ({
        ...cloneLocalValue(value),
        operationKey: String(value?.operationKey || operationKey)
      }))
      .filter((value) => (
        String(value?.ownerId || "") === verifiedUserId &&
        String(value?.caseId || "") &&
        String(value?.studyId || "") &&
        String(value?.operationId || "") &&
        Number.isInteger(Number(value?.expectedCaseVersion))
      ));
  }

  async function updateStudyConflictOperationRequest(userId, operationKey, update = {}) {
    const verifiedUserId = String(userId || "");
    if (!verifiedUserId || !operationKey) {
      throw new Error("A verified owner and conflict operation key are required.");
    }
    let stored = null;
    await updateStudyConflictProfile(verifiedUserId, (existing) => {
      const ledger = {
        ...(existing.studyConflictOperationLedger && typeof existing.studyConflictOperationLedger === "object"
          ? existing.studyConflictOperationLedger
          : {})
      };
      const previous = ledger[String(operationKey)];
      if (!previous || String(previous.ownerId || "") !== verifiedUserId) {
        throw new Error("The saved Study conflict operation is unavailable for this user.");
      }
      stored = {
        ...previous,
        ...cloneLocalValue(update),
        ownerId: verifiedUserId,
        operationKey: String(operationKey),
        updatedAt: now()
      };
      ledger[String(operationKey)] = stored;
      return { ...existing, studyConflictOperationLedger: ledger, updatedAt: now() };
    });
    return cloneLocalValue(stored);
  }

  async function markMutationPending(mutation, error) {
    const db = requireUserOfflineDB();
    return db.returnAuthorizedClaimToPending(mutation, error?.message || error || "Synchronization failed");
  }

  async function synchronizationPresentationIsCurrent(mutation) {
    if (getLiveAuthenticatedUserId() !== mutation.userId) return false;
    const context = await requireUserOfflineDB().getTrustedOfflineAuthorization();
    return getLiveAuthenticatedUserId() === mutation.userId && context?.userId === mutation.userId &&
      context.generation === mutation.authorizationGeneration;
  }

  async function markConflict(mutation, result) {
    const db = requireUserOfflineDB();
    if (mutation.entityType === ENTITY_MY_NOTES_GROUP) {
      const applied = await db.markAuthorizedMyNotesGroupConflict(mutation, result?.message);
      if (applied && await synchronizationPresentationIsCurrent(mutation)) {
        dispatchUserDataEvent("user-data-conflict", { userId: mutation.userId, entityType: mutation.entityType,
          entityKey: mutation.entityKey, message: result?.message || "The notes changed before deletion." });
      }
      return applied;
    }
    const latest =
      mutation.entityType === ENTITY_QUILL_NOTE
        ? (result?.latestNote || null)
        : mutation.entityType === ENTITY_MINI_EDITOR_PAGE
          ? (result?.latestPage || null)
          : mutation.entityType === ENTITY_STUDY
            ? (result?.latestStudy || null)
            : mutation.entityType === ENTITY_STUDY_CATEGORY
              ? (result?.latestCategory || null)
              : null;

    if (latest) {
      if (mutation.entityType === ENTITY_STUDY) {
        assertServerStudyOwner(latest, mutation.userId, mutation.entityKey);
      } else if (mutation.entityType === ENTITY_STUDY_CATEGORY) {
        if (String(latest.userId || "") !== mutation.userId || String(latest.id || "") !== mutation.entityKey) {
          throw new Error("The conflict response did not match the Category owner and ID.");
        }
      } else if (String(latest.user_id || "") !== mutation.userId || String(latest.page_key || "") !== mutation.entityKey) {
        throw new Error("The conflict response did not match the editor owner and page.");
      }
    }

    const applied = await db.markAuthorizedClaimConflict(mutation, latest ? cloneLocalValue(latest) : null,
      result?.message, result?.remoteDeleted === true);
    if (!applied) return false;
    if (!await synchronizationPresentationIsCurrent(mutation)) return false;

    dispatchUserDataEvent("user-data-conflict", {
      userId: mutation.userId,
      entityType: mutation.entityType,
      entityKey: mutation.entityKey,
      recovered: Boolean(mutation.recoverySourceMutationId || mutation.recoveryRecordGeneration),
      latestNote:
        mutation.entityType === ENTITY_QUILL_NOTE
          ? latest
          : null,
      latestPage:
        mutation.entityType === ENTITY_MINI_EDITOR_PAGE
          ? latest
          : null,
      latestStudy:
        mutation.entityType === ENTITY_STUDY
          ? latest
          : null,
      latestCategory:
        mutation.entityType === ENTITY_STUDY_CATEGORY
          ? latest
          : null,
      remoteDeleted:
        mutation.entityType === ENTITY_STUDY_CATEGORY || mutation.entityType === ENTITY_STUDY
          ? result?.remoteDeleted === true
          : false
    });
    return true;
  }

  async function applyQuillSyncSuccess(mutation, result) {
    const db = requireUserOfflineDB();

    if (mutation.operation === "delete") {
      const reconciliation = await db.reconcileQuillAcknowledgment(mutation, null);
      if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

      dispatchUserDataEvent("user-data-synced", {
        userId: mutation.userId,
        entityType: ENTITY_QUILL_NOTE,
        entityKey: mutation.entityKey,
        deleted: true,
        version: null
      });

      return true;
    }

    const serverNote = result?.note || null;
    const mapped = mapServerQuillNote(
      serverNote,
      mutation.payload || {}
    );

    if (String(serverNote?.user_id || "") !== mutation.userId ||
        !mapped?.pageKey || mapped.pageKey !== String(mutation.entityKey)) {
      throw new Error(
        "The server did not return the synchronized My Notes record."
      );
    }

    const reconciliation = await db.reconcileQuillAcknowledgment(mutation, {
      userId: mutation.userId,
      deviceId: getDeviceId(),
      pageKey: mapped.pageKey,
      bibleVersionID: mapped.bibleVersionID,
      bibleChapterID: mapped.bibleChapterID,
      pageUrl: mapped.pageUrl,
      bibleName:
        mutation.payload?.bibleName ||
        mapped.bibleName ||
        "",
      bookChapterLabel:
        mutation.payload?.bookChapterLabel ||
        mapped.bookChapterLabel ||
        "",
      quillDelta: mapped.quillDelta,
      plainText: mapped.plainText,
      serverVersion: mapped.serverVersion,
      serverUpdatedAt: mapped.serverUpdatedAt,
      localUpdatedAt: now(),
      syncStatus: "clean",
      conflictRemote: null,
      deleted: false
    });

    if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

    dispatchUserDataEvent("user-data-synced", {
      userId: mutation.userId,
      entityType: ENTITY_QUILL_NOTE,
      entityKey: mapped.pageKey,
      version: mapped.serverVersion,
      recovered: Boolean(mutation.recoverySourceMutationId || mutation.recoveryRecordGeneration),
      note: serverNote
    });
    return true;
  }

  async function applyMiniEditorSyncSuccess(
    mutation,
    result
  ) {
    const db = requireUserOfflineDB();

    if (mutation.operation === "delete") {
      const reconciliation = await db.reconcileMiniEditorAcknowledgment(mutation, null);
      if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

      dispatchUserDataEvent("user-data-synced", {
        userId: mutation.userId,
        entityType: ENTITY_MINI_EDITOR_PAGE,
        entityKey: mutation.entityKey,
        deleted: true,
        version: null
      });

      return true;
    }

    const serverPage = result?.page || null;
    const mapped = mapServerMiniEditorPage(
      serverPage,
      mutation.payload || {}
    );

    if (String(serverPage?.user_id || "") !== mutation.userId ||
        !mapped?.pageKey || mapped.pageKey !== String(mutation.entityKey)) {
      throw new Error(
        "The server did not return the synchronized mini-editor record."
      );
    }

    const reconciliation = await db.reconcileMiniEditorAcknowledgment(mutation, {
      userId: mutation.userId,
      deviceId: getDeviceId(),
      pageKey: mapped.pageKey,
      bibleVersionID: mapped.bibleVersionID,
      bibleChapterID: mapped.bibleChapterID,
      pageUrl: mapped.pageUrl,
      bibleName:
        mapped.bibleName ||
        mutation.payload?.bibleName ||
        "",
      bookChapterLabel:
        mapped.bookChapterLabel ||
        mutation.payload?.bookChapterLabel ||
        "",
      miniEditorJson: mapped.miniEditorJson,
      hasHighlights: mapped.hasHighlights,
      hasDrawings: mapped.hasDrawings,
      hasTextFormats: mapped.hasTextFormats,
      serverVersion: mapped.serverVersion,
      serverUpdatedAt: mapped.serverUpdatedAt,
      localUpdatedAt: now(),
      syncStatus: "clean",
      conflictRemote: null,
      deleted: false
    });

    if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

    dispatchUserDataEvent("user-data-synced", {
      userId: mutation.userId,
      entityType: ENTITY_MINI_EDITOR_PAGE,
      entityKey: mapped.pageKey,
      version: mapped.serverVersion,
      recovered: Boolean(mutation.recoverySourceMutationId || mutation.recoveryRecordGeneration),
      page: serverPage
    });
    return true;
  }

  async function updatePendingMutationBaseVersions(
    userId,
    entityType,
    entityKey,
    newVersion
  ) {
    const db = requireUserOfflineDB();
    const items =
      await db.listOutboxForEntity(
        userId,
        entityType,
        entityKey
      );

    for (const item of items) {
      if (item.status !== "pending") {
        continue;
      }

      await db.putOutboxMutation({
        ...item,
        baseVersion:
          Number(newVersion) || 0,
        updatedAt: now()
      });
    }
  }

  async function applyStudySyncSuccess(
    mutation,
    result
  ) {
    const db = requireUserOfflineDB();

    if (mutation.operation === "delete") {
      const deletedStudyId =
        String(
          result?.studyId ||
          mutation.entityKey ||
          ""
        );

      if (
        !result?.deleted ||
        !deletedStudyId ||
        deletedStudyId !==
          String(mutation.entityKey)
      ) {
        throw new Error(
          "The server did not confirm the synchronized Study deletion."
        );
      }

      const reconciliation = await db.reconcileStudyAcknowledgment(mutation, null);
      if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

      dispatchUserDataEvent(
        "user-data-synced",
        {
          userId: mutation.userId,
          entityType: ENTITY_STUDY,
          entityKey:
            String(mutation.entityKey),
          version: null,
          study: null,
          deleted: true,
          operation: "delete"
        }
      );

      return true;
    }

    const serverStudy =
      result?.study || null;

    assertServerStudyOwner(serverStudy, mutation.userId, mutation.entityKey);

    if (
      !serverStudy?.id ||
      String(serverStudy.id) !==
        String(mutation.entityKey)
    ) {
      throw new Error(
        "The server did not return the synchronized Study."
      );
    }

    const serverVersion =
      Number(serverStudy.version) ||
      Number(
        result?.resultVersion
      ) ||
      0;

    if (serverVersion < 1) {
      throw new Error(
        "The synchronized Study did not include a valid version."
      );
    }

    const reconciliation = await db.reconcileStudyAcknowledgment(mutation, {
        userId: mutation.userId,
        deviceId: getDeviceId(),
        studyId:
          String(serverStudy.id),
        study:
          cloneLocalValue(
            serverStudy
          ),
        baseStudy:
          cloneLocalValue(
            serverStudy
          ),
        baseVersion:
          serverVersion,
        serverVersion,
        serverUpdatedAt:
          serverStudy.updatedAt ||
          null,
        localUpdatedAt: now(),
        syncStatus: "clean",
        conflictRemote: null,
        deleted: false
      });
    if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

    dispatchUserDataEvent(
      "user-data-synced",
      {
        userId: mutation.userId,
        entityType: ENTITY_STUDY,
        entityKey:
          String(serverStudy.id),
        version: serverVersion,
        study: serverStudy
      }
    );
    return true;
  }


  async function applyStudyCategorySyncSuccess(
    mutation,
    result
  ) {
    const db = requireUserOfflineDB();

    if (mutation.operation === "delete") {
      if (
        result?.deleted !== true ||
        String(result?.categoryId || "") !==
          String(mutation.entityKey)
      ) {
        throw new Error(
          "The server did not confirm the Study Category deletion."
        );
      }

      const reconciliation = await db.reconcileStudyCategoryAcknowledgment(mutation, null);
      if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

      dispatchUserDataEvent(
        "user-data-synced",
        {
          userId:
            mutation.userId,
          entityType:
            ENTITY_STUDY_CATEGORY,
          entityKey:
            String(mutation.entityKey),
          deleted: true,
          affectedStudyIds:
            Array.isArray(
              result?.affectedStudyIds
            )
              ? result.affectedStudyIds
              : []
        }
      );

      return true;
    }

    const serverCategory =
      result?.category || null;

    if (
      String(serverCategory?.userId || "") !== mutation.userId || !serverCategory?.id ||
      String(serverCategory.id) !==
        String(mutation.entityKey)
    ) {
      throw new Error(
        "The server did not return the synchronized Study Category."
      );
    }

    const serverVersion =
      Number(serverCategory.version) ||
      0;

    if (serverVersion < 1) {
      throw new Error(
        "The synchronized Study Category did not include a valid version."
      );
    }

    const reconciliation = await db.reconcileStudyCategoryAcknowledgment(mutation, {
        userId:
          mutation.userId,
        deviceId:
          getDeviceId(),
        categoryId:
          String(serverCategory.id),
        category:
          cloneLocalValue(
            serverCategory
          ),
        baseCategory:
          cloneLocalValue(
            serverCategory
          ),
        baseVersion:
          serverVersion,
        serverVersion,
        serverUpdatedAt:
          serverCategory.updatedAt ||
          null,
        localUpdatedAt:
          now(),
        syncStatus: "clean",
        conflictRemote: null,
        conflictRemoteDeleted: false,
        deleted: false
      });
    if (!reconciliation.applied || !await synchronizationPresentationIsCurrent(mutation)) return false;

    dispatchUserDataEvent(
      "user-data-synced",
      {
        userId:
          mutation.userId,
        entityType:
          ENTITY_STUDY_CATEGORY,
        entityKey:
          String(serverCategory.id),
        version:
          serverVersion,
        category:
          serverCategory
      }
    );
    return true;
  }

  async function sendOutboxMutation(mutation) {
    if (mutation.entityType === ENTITY_MY_NOTES_GROUP) {
      const request = mutation.payload || {};
      const params = new URLSearchParams({ mutationId: mutation.mutationId, deviceId: mutation.deviceId,
        quillRecordId: request.quillRecordId, quillVersion: String(request.quillVersion),
        miniEditorRecordId: request.miniEditorRecordId, miniEditorVersion: String(request.miniEditorVersion) });
      const response = await studyOwnerFetch(mutation.userId,
        `/api/my-notes/${encodeURIComponent(mutation.entityKey)}?${params}`, { method: "DELETE", credentials: "include", cache: "no-store" });
      return { response, result: await readJsonSafely(response) };
    }
    if (
      mutation.entityType !== ENTITY_QUILL_NOTE &&
      mutation.entityType !== ENTITY_MINI_EDITOR_PAGE &&
      mutation.entityType !== ENTITY_STUDY &&
      mutation.entityType !== ENTITY_STUDY_CATEGORY
    ) {
      throw new Error(
        `Unsupported outbox entity type: ${mutation.entityType}`
      );
    }

    const response = await studyOwnerFetch(mutation.userId, "/api/sync/mutations", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        deviceId: mutation.deviceId || getDeviceId(),
        mutations: [
          {
            mutationId: mutation.mutationId,
            entityType: mutation.entityType,
            entityKey: mutation.entityKey,
            operation: mutation.operation,
            baseVersion:
              Number(mutation.baseVersion) || 0,
            payload:
              mutation.operation === "delete"
                ? null
                : (mutation.payload || null)
          }
        ]
      })
    });

    if (response.redirected) {
      return {
        response: { status: 401, ok: false },
        result: {
          code: "SYNC_AUTH_NOT_READY",
          message:
            "The authenticated server session is not ready yet."
        }
      };
    }

    const envelope = await readJsonSafely(response);

    if (!response.ok) {
      return { response, result: envelope };
    }

    const syncResult = Array.isArray(envelope?.results)
      ? envelope.results[0]
      : null;

    if (!syncResult) {
      return {
        response: { status: 502, ok: false },
        result: {
          code: "SYNC_RESULT_MISSING",
          message:
            "The synchronization response did not include a mutation result."
        }
      };
    }

    if (syncResult.status === "conflict") {
      return {
        response: { status: 409, ok: false },
        result: syncResult
      };
    }

    if (syncResult.status === "error") {
      return {
        response: { status: 400, ok: false },
        result: syncResult
      };
    }

    if (syncResult.status !== "ok") {
      return {
        response: { status: 502, ok: false },
        result: {
          code: "SYNC_RESULT_INVALID",
          message:
            "The synchronization response returned an unknown mutation status."
        }
      };
    }

    return {
      response: { status: 200, ok: true },
      result: syncResult.result || {}
    };
  }

  async function flushOutbox() {
    if (flushPromise) {
      flushRequestedWhileRunning = true;
      return flushPromise;
    }

    flushPromise = (async () => {
      const db = requireUserOfflineDB();
      const liveUserId = getLiveAuthenticatedUserId();

      if (
        liveUserId &&
        await hasPendingRemoteLogout(liveUserId)
      ) {
        return {
          attempted: 0,
          synced: 0,
          conflicts: 0,
          pending: (
            await db.listOutbox(
              liveUserId,
              ["pending", "sending"]
            )
          ).length
        };
      }

      if (!liveUserId || !canTryServer()) {
        return {
          attempted: 0,
          synced: 0,
          conflicts: 0,
          pending: liveUserId
            ? (await db.listOutbox(
                liveUserId,
                ["pending", "sending"]
              )).length
            : 0
        };
      }

      const queued = await db.listOutbox(liveUserId, ["pending", "sending"]);
      if (queued.length === 0) {
        return { attempted: 0, synced: 0, conflicts: 0, pending: 0 };
      }

      if (!navigator.locks || typeof navigator.locks.request !== "function") {
        return { attempted: 0, synced: 0, conflicts: 0, pending: queued.length, paused: "web-locks-unavailable" };
      }

      return navigator.locks.request(`user-data-sync:${liveUserId}`, { mode: "exclusive" }, async () => {
      if (getLiveAuthenticatedUserId() !== liveUserId || !canTryServer() || await hasPendingRemoteLogout(liveUserId)) {
        return { attempted: 0, synced: 0, conflicts: 0, pending: (await db.listOutbox(liveUserId, ["pending", "sending"])).length };
      }
      if ((await db.listOutbox(liveUserId, ["pending", "sending"])).length === 0) {
        return { attempted: 0, synced: 0, conflicts: 0, pending: 0 };
      }

      const authorizationGeneration = await db.getAuthorizationGeneration();
      const serverUserConfirmed =
        await waitForServerAuthenticatedUser(liveUserId);

      if (!serverUserConfirmed) {
        return {
          attempted: 0,
          synced: 0,
          conflicts: 0,
          pending: (
            await db.listOutbox(
              liveUserId,
              ["pending", "sending"]
            )
          ).length
        };
      }

      if (!await rememberVerifiedAuthenticatedUser(liveUserId, authorizationGeneration)) {
        return { attempted: 0, synced: 0, conflicts: 0, pending: queued.length };
      }
      if (!await db.recoverAbandonedAuthorizedClaims(liveUserId, authorizationGeneration)) {
        return { attempted: 0, synced: 0, conflicts: 0, pending: (await db.listOutbox(liveUserId, ["pending", "sending"])).length };
      }

      const pending = await db.listOutbox(
        liveUserId,
        ["pending"]
      );

      let synced = 0;
      let conflicts = 0;
      let deferredGroup = false;

      for (const originalMutation of pending) {
        if (!canTryServer()) {
          break;
        }

        if (originalMutation.entityType === ENTITY_STUDY) {
          const record = await db.getStudy(liveUserId, originalMutation.entityKey);
          if (!isUsableCachedStudy(record, liveUserId)) {
            // Preserve both the suspect record and its outbox entry for review.
            console.warn("A Study mutation was held because its cached ownership could not be verified.");
            continue;
          }
        }

        const mutation = await db.claimAuthorizedMutation(originalMutation, authorizationGeneration, newUuid());
        if (!mutation) {
          if (originalMutation.entityType === ENTITY_MY_NOTES_GROUP) deferredGroup = true;
          const context = await db.getTrustedOfflineAuthorization();
          const current = await db.getOutboxMutation(originalMutation.mutationId);
          const replacementQueued = !current && (await db.listOutbox(liveUserId, ["pending"]))
            .some(item => !pending.some(snapshot => snapshot.mutationId === item.mutationId));
          if (getLiveAuthenticatedUserId() === liveUserId && context?.userId === liveUserId &&
              context.generation === authorizationGeneration && (replacementQueued ||
                (current?.status === "pending" && JSON.stringify(current) !== JSON.stringify(originalMutation)))) {
            flushRequestedWhileRunning = true;
          }
          continue;
        }

        try {
          const { response, result } =
            await sendOutboxMutation(mutation);

          if (response.status === 409) {
            if (await markConflict(mutation, result)) conflicts += 1;
            continue;
          }

          if (!response.ok) {
            throw new Error(
              result?.message ||
              `Synchronization failed with HTTP ${response.status}.`
            );
          }

          let fullySynchronized = true;
          if (mutation.entityType === ENTITY_QUILL_NOTE) {
            fullySynchronized = await applyQuillSyncSuccess(
              mutation,
              result
            );
          } else if (
            mutation.entityType === ENTITY_MINI_EDITOR_PAGE
          ) {
            fullySynchronized = await applyMiniEditorSyncSuccess(
              mutation,
              result
            );
          } else if (
            mutation.entityType === ENTITY_STUDY
          ) {
            fullySynchronized = await applyStudySyncSuccess(
              mutation,
              result
            );
          } else if (
            mutation.entityType === ENTITY_STUDY_CATEGORY
          ) {
            fullySynchronized = await applyStudyCategorySyncSuccess(
              mutation,
              result
            );
          } else if (mutation.entityType === ENTITY_MY_NOTES_GROUP) {
            const returned = result?.result?.request, expected = mutation.payload || {};
            if (!result?.ok || !returned || String(returned.pageKey) !== mutation.entityKey ||
                String(returned.deviceId) !== mutation.deviceId ||
                String(returned.quillId) !== String(expected.quillRecordId) ||
                Number(returned.quillVersion) !== Number(expected.quillVersion) ||
                String(returned.miniId) !== String(expected.miniEditorRecordId) ||
                Number(returned.miniEditorVersion) !== Number(expected.miniEditorVersion)) {
              throw new Error("The grouped deletion response did not match its original request.");
            }
            const reconciliation = await db.reconcileAuthorizedMyNotesGroupDeletion(mutation);
            fullySynchronized = reconciliation.applied && await synchronizationPresentationIsCurrent(mutation);
            if (fullySynchronized) {
              dispatchUserDataEvent("user-data-synced", { userId: mutation.userId, entityType: ENTITY_MY_NOTES_GROUP,
                entityKey: mutation.entityKey, deleted: true, notePreserved: reconciliation.notePreserved, pagePreserved: reconciliation.pagePreserved });
            }
          }

          if (fullySynchronized) {
            synced += 1;
            if (deferredGroup && mutation.entityType !== ENTITY_MY_NOTES_GROUP) flushRequestedWhileRunning = true;
          }
        } catch (error) {
          db.reportStorageFailure?.(error);
          if (["upgrade-pending", "upgrade-blocked", "incompatible", "unavailable", "write-failed"].includes(db.getAvailability?.().status)) {
            throw error;
          }
          await markMutationPending(mutation, error);

          if (!canTryServer()) {
            break;
          }
        }
      }

      const remaining = await db.listOutbox(
        liveUserId,
        ["pending", "sending"]
      );

      return {
        attempted: pending.length,
        synced,
        conflicts,
        pending: remaining.length
      };
      });
    })();

    try {
      return await flushPromise;
    } finally {
      flushPromise = null;
      if (flushRequestedWhileRunning) {
        flushRequestedWhileRunning = false;
        scheduleFlush(0);
      }
    }
  }

  function scheduleFlush(delayMs = 250) {
    if (flushTimer) {
      clearTimeout(flushTimer);
    }

    flushTimer = setTimeout(() => {
      flushTimer = null;

      if (flushPromise) {
        flushRequestedWhileRunning = true;
        return;
      }

      flushOutbox().catch((error) => {
        console.warn(
          "Could not synchronize pending offline changes:",
          error
        );
      });
    }, Math.max(0, Number(delayMs) || 0));
  }

  async function runAutomaticCatchUp() {
    if (catchUpPromise) {
      return catchUpPromise;
    }

    if (
      !getLiveAuthenticatedUserId() ||
      !canTryServer()
    ) {
      return null;
    }

    catchUpPromise = (async () => {
      try {
        return await catchUpSyncChanges();
      } catch (error) {
        console.warn(
          "Could not catch up synchronized changes:",
          error
        );
        return null;
      }
    })();

    try {
      return await catchUpPromise;
    } finally {
      catchUpPromise = null;
    }
  }

  function scheduleCatchUp(delayMs = 700) {
    if (catchUpTimer) {
      clearTimeout(catchUpTimer);
    }

    catchUpTimer = setTimeout(() => {
      catchUpTimer = null;
      runAutomaticCatchUp();
    }, Math.max(0, Number(delayMs) || 0));
  }

  if (!authorizationOnly) {
  window.addEventListener("online", () => {
    scheduleFlush(250);
    scheduleCatchUp(900);
  });

  window.addEventListener(
    "app-connectivity-changed",
    (event) => {
      const state = event.detail || {};

      if (
        state.browserOnline !== false &&
        state.appReachable === true &&
        state.connectionIssue !== true
      ) {
        scheduleFlush(250);
        scheduleCatchUp(650);
      }
    }
  );

  window.addEventListener(
    "auth-state-changed",
    (event) => {
      if (event.detail?.signedIn) {
        scheduleFlush(350);
        scheduleCatchUp(700);
      }
    }
  );

  window.addEventListener(
    "load",
    () => {
      scheduleFlush(800);
      scheduleCatchUp(1200);
    },
    { once: true }
  );
  }


  async function saveStudyDraft(input = {}) {
    const db = requireUserOfflineDB();
    const userId = getLiveAuthenticatedUserId();

    if (!userId) {
      throw new Error("A live authenticated user is required to save a Study Desk draft.");
    }
    const authorizationGeneration = await db.getAuthorizationGeneration();
    await requireAuthorizedStudyOwner(userId);

    const draftKey = String(input.draftKey || "");
    if (!draftKey) {
      throw new Error("A Study Desk draftKey is required.");
    }

    if (!await rememberVerifiedAuthenticatedUser(userId, authorizationGeneration)) throw new Error("The Study owner authorization changed.");

    const existing = await db.getStudyDraft(userId, draftKey);
    if (existing?.purpose === "study-conflict-protected") {
      throw createStudyConflictError(
        "STUDY_PROTECTED_DRAFT_CANNOT_OVERWRITE",
        "An ordinary local draft cannot replace a protected Study conflict draft.",
        existing.studyId
      );
    }
    const timestamp = now();

    const record = {
      ...(existing || {}),
      userId,
      deviceId: getDeviceId(),
      draftKey,
      studyId: input.studyId ? String(input.studyId) : "",
      baseVersion:
        input.baseVersion !== null &&
        input.baseVersion !== undefined &&
        Number.isInteger(Number(input.baseVersion))
          ? Number(input.baseVersion)
          : null,
      data: input.data || {},
      createdAt: Number(existing?.createdAt) || timestamp,
      localUpdatedAt: timestamp,
      syncStatus: "local-draft"
    };

    await requireAuthorizedStudyOwner(userId);
    await db.putStudyDraft(record);
    return record;
  }

  async function saveConflictProtectedStudyDraft(userId, input = {}) {
    const db = requireUserOfflineDB();
    const verifiedUserId = await requireTrustedStudyDraftUser(userId);
    const studyId = String(input.studyId || "");
    const draftKey = getStudyDraftKey(studyId);

    if (!studyId || String(input.draftKey || draftKey) !== draftKey) {
      throw createStudyConflictError(
        "STUDY_DRAFT_INVALID",
        "A matching Study draft key is required to protect this edit.",
        studyId
      );
    }

    const durableConflictCase = input.durableConflictCase || null;
    const hasValidatedDurableCase = Boolean(
      durableConflictCase &&
      String(durableConflictCase.userId || "") === verifiedUserId &&
      String(durableConflictCase.studyId || "") === studyId &&
      String(durableConflictCase.id || "") &&
      ["open", "deferred"].includes(String(durableConflictCase.status || "")) &&
      Number.isInteger(Number(durableConflictCase.caseVersion))
    );

    if (durableConflictCase && !hasValidatedDurableCase) {
      throw createStudyConflictError(
        "STUDY_CONFLICT_CASE_INVALID",
        "The protected draft does not match the active Study conflict case.",
        studyId
      );
    }

    const timestamp = now();
    const conflictBaseVersion = Number(input.conflictBaseVersion);
    return db.saveStudyConflictProtectedDraftAtomically({
      userId: verifiedUserId,
      studyId,
      draftKey,
      deviceId: getDeviceId(),
      conflictBaseVersion:
        Number.isInteger(conflictBaseVersion)
          ? conflictBaseVersion
          : null,
      data: cloneLocalValue(input.data || {}),
      allowDurableServerConflict: hasValidatedDurableCase,
      conflictCaseId: String(input.conflictCaseId || durableConflictCase?.id || ""),
      protectedDraftId: String(input.protectedDraftId || ""),
      expectedDraftId: String(input.expectedDraftId || ""),
      expectedDraftRevision: input.expectedDraftRevision,
      updatedAt: timestamp
    });
  }

  async function getConflictProtectedStudyDraft(userId, studyId) {
    const db = requireUserOfflineDB();
    const verifiedUserId = await requireTrustedStudyDraftUser(userId);
    const draft = await getConflictProtectedStudyDraftForUser(
      db,
      verifiedUserId,
      String(studyId || "")
    );
    await requireAuthorizedStudyOwner(verifiedUserId);
    return draft && String(draft.userId || "") === verifiedUserId ? draft : null;
  }

  async function saveNewerVersionProtectedStudyDraft(userId, input = {}) {
    const db = requireUserOfflineDB();
    const verifiedUserId = await requireTrustedStudyDraftUser(userId);
    const studyId = String(input.studyId || "");
    if (!studyId) {
      throw createStudyConflictError("STUDY_DRAFT_INVALID", "A Study ID is required to protect this local-only draft.", studyId);
    }
    return db.saveStudyNewerVersionProtectedDraftAtomically({
      userId: verifiedUserId,
      studyId,
      draftKey: getNewerVersionProtectedStudyDraftKey(studyId),
      deviceId: getDeviceId(),
      baseVersion: input.baseVersion,
      data: cloneLocalValue(input.data || {}),
      protectedDraftId: String(input.protectedDraftId || ""),
      expectedDraftId: String(input.expectedDraftId || ""),
      expectedDraftRevision: input.expectedDraftRevision,
      updatedAt: now()
    });
  }

  async function getNewerVersionProtectedStudyDraft(userId, studyId) {
    const db = requireUserOfflineDB();
    const verifiedUserId = await requireTrustedStudyDraftUser(userId);
    const draft = await getNewerVersionProtectedStudyDraftForUser(db, verifiedUserId, String(studyId || ""));
    await requireAuthorizedStudyOwner(verifiedUserId);
    return draft && String(draft.userId || "") === verifiedUserId ? draft : null;
  }

  async function getStudyConflictState(userId, studyId) {
    const db = requireUserOfflineDB();
    const verifiedUserId = await requireTrustedStudyDraftUser(userId);
    const verifiedStudyId = String(studyId || "");
    const result = await db.readStudyConflictBundle(verifiedUserId, verifiedStudyId);
    await requireAuthorizedStudyOwner(verifiedUserId);
    if (result?.record && !isUsableCachedStudy(result.record, verifiedUserId)) {
      throw new Error("The cached Study ownership cannot be verified; its records have been preserved.");
    }
    return result;
  }

  async function listStudyConflictSummaries(userId) {
    const db = requireUserOfflineDB();
    const verifiedUserId = await requireTrustedStudyDraftUser(userId);
    const result = await db.listStudyConflictSummaries(verifiedUserId);
    await requireAuthorizedStudyOwner(verifiedUserId);
    return result.filter((summary) => !summary?.record || isUsableCachedStudy(summary.record, verifiedUserId));
  }

  async function getStudyDraft(draftKey) {
    const db = requireUserOfflineDB();
    const userId = getLiveAuthenticatedUserId();

    if (!userId || !draftKey) {
      return null;
    }

    await requireAuthorizedStudyOwner(userId);
    const draft = await db.getStudyDraft(userId, String(draftKey));
    await requireAuthorizedStudyOwner(userId);
    return draft && String(draft.userId || "") === userId ? draft : null;
  }

  async function listStudyDrafts() {
    const db = requireUserOfflineDB();
    const userId = getLiveAuthenticatedUserId();

    if (!userId) {
      return [];
    }

    await requireAuthorizedStudyOwner(userId);
    const drafts = await db.listStudyDrafts(userId);
    await requireAuthorizedStudyOwner(userId);
    return drafts.filter((draft) => String(draft?.userId || "") === userId);
  }

  async function deleteStudyDraft(draftKey) {
    const db = requireUserOfflineDB();
    const userId = getLiveAuthenticatedUserId();

    if (!userId || !draftKey) {
      return;
    }

    await requireAuthorizedStudyOwner(userId);
    await db.discardOrdinaryStudyDraftAtomically(
      userId,
      String(draftKey)
    );
  }

  function getSyncCursorMetaKey(userId) {
    return `${SYNC_CURSOR_META_PREFIX}:${String(userId || "")}:${getDeviceId()}`;
  }

  function normalizeSyncCursor(value) {
    const cursor = String(
      value === null || value === undefined
        ? "0"
        : value
    ).trim();

    if (!/^\d+$/.test(cursor)) {
      throw new Error(
        "syncCursor must be a non-negative change sequence."
      );
    }

    return cursor;
  }

  async function getSyncCursor(expectedOwner = "") {
    const db = requireUserOfflineDB();
    const userId = getLiveAuthenticatedUserId();
    if (expectedOwner && userId !== expectedOwner) throw new Error("The synchronization owner changed.");

    if (!userId) {
      return "0";
    }

    const record = await db.getMeta(
      getSyncCursorMetaKey(userId)
    );
    if (expectedOwner && getLiveAuthenticatedUserId() !== expectedOwner) throw new Error("The synchronization owner changed.");

    if (
      record?.value === null ||
      record?.value === undefined ||
      record?.value === ""
    ) {
      return "0";
    }

    try {
      return normalizeSyncCursor(record.value);
    } catch (_error) {
      return "0";
    }
  }

  async function setSyncCursor(nextSequence, expectedOwner = "") {
    const db = requireUserOfflineDB();
    const userId = getLiveAuthenticatedUserId();
    if (expectedOwner && userId !== expectedOwner) throw new Error("The synchronization owner changed.");

    if (!userId) {
      throw new Error(
        "A live authenticated user is required to update syncCursor."
      );
    }

    const authorizationGeneration = await db.getAuthorizationGeneration();
    await requireAuthorizedStudyOwner(userId);
    if (getLiveAuthenticatedUserId() !== userId || authorizationGeneration !== await db.getAuthorizationGeneration()) throw ownerContextChanged();

    const nextCursor =
      normalizeSyncCursor(nextSequence);
    const currentCursor =
      await getSyncCursor(expectedOwner);
    if (expectedOwner && getLiveAuthenticatedUserId() !== expectedOwner) throw new Error("The synchronization owner changed.");

    /*
     * A device cursor is monotonic. Rewinding it can cause already-processed
     * remote changes to be replayed and can obscure synchronization bugs.
     */
    if (
      BigInt(nextCursor) <
      BigInt(currentCursor)
    ) {
      throw new Error(
        `syncCursor cannot move backward from ${currentCursor} to ${nextCursor}.`
      );
    }

    await db.setAuthorizedSyncCursor(userId, getSyncCursorMetaKey(userId), nextCursor, authorizationGeneration);

    return nextCursor;
  }

  async function hasUnsyncedLocalEntityWork(
    userId,
    entityType,
    entityKey
  ) {
    const db = requireUserOfflineDB();
    const outboxItems =
      await db.listOutboxForEntity(
        userId,
        entityType,
        entityKey
      );

    if (
      outboxItems.some((item) =>
        ["pending", "sending", "conflict"].includes(
          item.status
        )
      )
    ) {
      return true;
    }

    const local =
      entityType === ENTITY_QUILL_NOTE
        ? await db.getQuillNote(userId, entityKey)
        : entityType === ENTITY_MINI_EDITOR_PAGE
          ? await db.getMiniEditorPage(
              userId,
              entityKey
            )
          : entityType === ENTITY_STUDY
            ? await db.getStudy(
                userId,
                entityKey
              )
            : entityType === ENTITY_STUDY_CATEGORY
              ? await db.getStudyCategory(
                  userId,
                  entityKey
                )
              : null;

    return Boolean(
      local &&
      ["pending", "sending", "conflict"].includes(
        local.syncStatus
      )
    );
  }

  async function fetchCurrentSyncEntity(
    entityType,
    entityKey,
    ownerId
  ) {
    if (entityType === ENTITY_STUDY_CATEGORY) {
      /*
       * The Category API supplies a complete authenticated snapshot rather
       * than a single-Category endpoint. Match the requested ID within it.
       * An absent Category represents a remote deletion.
       */
      const response = await studyOwnerFetch(ownerId,
        "/api/study-categories",
        {
          method: "GET",
          credentials: "include",
          cache: "no-store"
        }
      );

      if (response.redirected) {
        throw new Error(
          "The authenticated server session is not ready."
        );
      }

      const body = await readJsonSafely(response);

      if (
        !response.ok ||
        body?.ok !== true ||
        !Array.isArray(body.categories)
      ) {
        throw new Error(
          body?.message ||
          `Could not load synchronized Study Categories (${response.status}).`
        );
      }

      return body.categories.find(
        (category) => String(category?.id || "") === entityKey
      ) || null;
    }

    let url;

    if (entityType === ENTITY_QUILL_NOTE) {
      const params =
        new URLSearchParams({
          pageKey: entityKey
        });
      url =
        `/api/quill-notes?${params.toString()}`;
    } else if (
      entityType === ENTITY_MINI_EDITOR_PAGE
    ) {
      const params =
        new URLSearchParams({
          pageKey: entityKey
        });
      url =
        `/api/mini-editor-page?${params.toString()}`;
    } else if (
      entityType === ENTITY_STUDY
    ) {
      url =
        `/api/studies/${encodeURIComponent(entityKey)}`;
    } else {
      throw new Error(
        `Unsupported synchronized entity type: ${entityType}`
      );
    }

    const response = await studyOwnerFetch(ownerId,
      url,
      {
        method: "GET",
        credentials: "include",
        cache: "no-store"
      }
    );

    if (response.redirected) {
      throw new Error(
        "The authenticated server session is not ready."
      );
    }

    const body =
      await readJsonSafely(response);

    if (!response.ok) {
      if (
        response.status === 404 &&
        entityType === ENTITY_STUDY
      ) {
        return null;
      }

      throw new Error(
        body?.message ||
        `Could not load synchronized entity (${response.status}).`
      );
    }

    if (entityType === ENTITY_QUILL_NOTE) {
      if (body?.note && (String(body.note.user_id || "") !== ownerId || String(body.note.page_key || "") !== entityKey)) throw new Error("The synchronized notes do not match the requested owner and page.");
      return body?.note || null;
    }

    if (
      entityType === ENTITY_MINI_EDITOR_PAGE
    ) {
      if (body?.page && (String(body.page.user_id || "") !== ownerId || String(body.page.page_key || "") !== entityKey)) throw new Error("The synchronized annotations do not match the requested owner and page.");
      return body?.page || null;
    }

    return assertServerStudyOwner(body?.study, ownerId, entityKey);
  }

  async function applyRemoteSyncEntity(
    userId,
    change,
    authorizationGeneration
  ) {
    const db = requireUserOfflineDB();
    const entityType = String(
      change?.entityType || ""
    );
    const entityKey = String(
      change?.entityKey || ""
    );

    /*
     * Conflict cases are server-authoritative evidence, not cached Study
     * records. Reconcile the case and notify the UI without touching a local
     * Study, outbox mutation, or protected draft. This also means a deleted
     * Study with an outbox-only conflict remains discoverable.
     */
    if (entityType === ENTITY_STUDY_CONFLICT_CASE) {
      try {
        const conflictCase = await fetchStudyConflictCase(userId, entityKey);
        if (authorizationGeneration !== await db.getAuthorizationGeneration()) throw ownerContextChanged();
        dispatchUserDataEvent("user-data-study-conflict-case", {
          userId,
          caseId: entityKey,
          operation: String(change?.operation || "update"),
          changeSequence: String(change?.changeSequence || ""),
          conflictCase
        });
      } catch (error) {
        if (error?.status !== 404) {
          throw error;
        }

        if (authorizationGeneration !== await db.getAuthorizationGeneration()) throw ownerContextChanged();

        dispatchUserDataEvent("user-data-study-conflict-case", {
          userId,
          caseId: entityKey,
          operation: "delete",
          changeSequence: String(change?.changeSequence || ""),
          conflictCase: null
        });
      }

      return { applied: true, deleted: false, version: null };
    }

    if (
      ![
        ENTITY_QUILL_NOTE,
        ENTITY_MINI_EDITOR_PAGE,
        ENTITY_STUDY,
        ENTITY_STUDY_CATEGORY
      ].includes(entityType)
    ) {
      return {
        applied: false,
        blocked: true,
        reason: "unsupported_entity"
      };
    }

    if (
      await hasUnsyncedLocalEntityWork(
        userId,
        entityType,
        entityKey
      )
    ) {
      return {
        applied: false,
        blocked: true,
        reason: "local_unsynced_work"
      };
    }

    if (change?.operation === "delete") {
      const deletion = await db.applyAuthorizedRemoteEntity(userId, entityType, entityKey, null, authorizationGeneration);
      if (deletion.unauthorized) throw ownerContextChanged();
      if (!deletion.applied) return { applied: false, blocked: true, reason: "local_unsynced_work" };
      if (!await synchronizationPresentationIsCurrent({ userId, authorizationGeneration })) throw ownerContextChanged();

      dispatchUserDataEvent(
        "user-data-remote-change",
        {
          userId,
          entityType,
          entityKey,
          operation: "delete",
          deleted: true,
          version: null,
          changeSequence:
            String(
              change?.changeSequence || ""
            )
        }
      );

      return {
        applied: true,
        deleted: true
      };
    }

    const serverEntity =
      await fetchCurrentSyncEntity(
        entityType,
        entityKey,
        userId
      );

    /*
     * A later delete may already have removed an entity even when this page of
     * history contains an earlier create/update row. The current server state
     * is authoritative for catch-up, so absence is applied as a delete.
     */
    if (!serverEntity) {
      if (
        await hasUnsyncedLocalEntityWork(
          userId,
          entityType,
          entityKey
        )
      ) {
        return {
          applied: false,
          blocked: true,
          reason: "local_unsynced_work"
        };
      }

      const deletion = await db.applyAuthorizedRemoteEntity(userId, entityType, entityKey, null, authorizationGeneration);
      if (deletion.unauthorized) throw ownerContextChanged();
      if (!deletion.applied) return { applied: false, blocked: true, reason: "local_unsynced_work" };
      if (!await synchronizationPresentationIsCurrent({ userId, authorizationGeneration })) throw ownerContextChanged();

      dispatchUserDataEvent(
        "user-data-remote-change",
        {
          userId,
          entityType,
          entityKey,
          operation: "delete",
          deleted: true,
          version: null,
          changeSequence:
            String(
              change?.changeSequence || ""
            )
        }
      );

      return {
        applied: true,
        deleted: true
      };
    }

    const proof = entityType === ENTITY_STUDY ? verifiedStudyResponses.get(serverEntity) : requireVerifiedRemoteResponse(serverEntity, userId);
    if (!proof || proof.authorizationGeneration !== authorizationGeneration) throw ownerContextChanged();
    let cached;

    if (entityType === ENTITY_QUILL_NOTE) {
      const existing =
        await db.getQuillNote(
          userId,
          entityKey
        );

      cached =
        await cacheQuillNoteFromServer(
          userId,
          serverEntity,
          existing || { pageKey: entityKey }
        );
      if (cached?.syncStatus !== "clean") return { applied: false, blocked: true, reason: "local_unsynced_work" };
    } else if (
      entityType === ENTITY_MINI_EDITOR_PAGE
    ) {
      const existing =
        await db.getMiniEditorPage(
          userId,
          entityKey
        );

      cached =
        await cacheMiniEditorPageFromServer(
          userId,
          serverEntity,
          existing || { pageKey: entityKey }
        );
      if (cached?.syncStatus !== "clean") return { applied: false, blocked: true, reason: "local_unsynced_work" };
    } else if (entityType === ENTITY_STUDY) {
      cached =
        await cacheStudyFromServer(
          userId,
          serverEntity
        );
      if (cached?.syncStatus !== "clean") return { applied: false, blocked: true, reason: "local_unsynced_work" };
    } else {
      cached =
        await cacheStudyCategoryFromServer(
          userId,
          serverEntity
        );

      /*
       * If another local edit appeared during the server request, leave the
       * cursor behind this change rather than acknowledging an unapplied row.
       */
      if (cached?.syncStatus !== "clean") {
        return {
          applied: false,
          blocked: true,
          reason: "local_unsynced_work"
        };
      }
    }

    dispatchUserDataEvent(
      "user-data-remote-change",
      {
        userId,
        entityType,
        entityKey,
        operation:
          String(change?.operation || "update"),
        deleted: false,
        version:
          Number(cached?.serverVersion) || 0,
        changeSequence:
          String(
            change?.changeSequence || ""
          )
      }
    );

    return {
      applied: true,
      deleted: false,
      version:
        Number(cached?.serverVersion) || 0
    };
  }

  async function fetchSyncChangePage(
    after,
    limit,
    ownerId
  ) {
    const params = new URLSearchParams({
      after: normalizeSyncCursor(after),
      limit: String(limit)
    });

    const response = await studyOwnerFetch(ownerId,
      `/api/sync/changes?${params.toString()}`,
      {
        method: "GET",
        credentials: "include",
        cache: "no-store"
      }
    );

    if (response.redirected) {
      throw new Error(
        "The authenticated server session is not ready."
      );
    }

    const body = await readJsonSafely(response);

    if (!response.ok || body?.ok !== true) {
      throw new Error(
        body?.message ||
        `Could not load synchronization changes (${response.status}).`
      );
    }

    return body;
  }

  async function catchUpSyncChanges(
    options = {}
  ) {
    const userId =
      getLiveAuthenticatedUserId();
    const identityGeneration = studyIdentityGeneration;
    const assertSyncOwner = () => {
      if (!userId || getLiveAuthenticatedUserId() !== userId || studyIdentityGeneration !== identityGeneration) {
        throw new Error("The synchronization owner changed.");
      }
    };

    if (!userId) {
      throw new Error(
        "A live authenticated user is required for synchronization catch-up."
      );
    }

    if (!canTryServer()) {
      return {
        ok: false,
        reason: "offline",
        startCursor: await getSyncCursor(),
        endCursor: await getSyncCursor(),
        changesRead: 0,
        entitiesApplied: 0,
        pages: 0
      };
    }

    const authorizationGeneration = await requireUserOfflineDB().getAuthorizationGeneration();
    await requireAuthorizedStudyOwner(userId);
    assertSyncOwner();
    if (authorizationGeneration !== await requireUserOfflineDB().getAuthorizationGeneration()) throw ownerContextChanged();

    const serverUserConfirmed =
      await waitForServerAuthenticatedUser(
        userId
      );

    if (!serverUserConfirmed) {
      return {
        ok: false,
        reason: "auth_not_ready",
        startCursor: await getSyncCursor(),
        endCursor: await getSyncCursor(),
        changesRead: 0,
        entitiesApplied: 0,
        pages: 0
      };
    }

    /*
     * Local mutations always get first opportunity to reach the server. This
     * prevents a remote catch-up from replacing a device's pending local work.
     */
    await flushOutbox();
    assertSyncOwner();

    const limit = Math.min(
      100,
      Math.max(
        1,
        Number(options.limit) || 100
      )
    );
    const maxPages = Math.min(
      100,
      Math.max(
        1,
        Number(options.maxPages) || 20
      )
    );

    const startCursor =
      await getSyncCursor(userId);
    assertSyncOwner();
    let cursor = startCursor;
    let latestSequence = startCursor;
    let changesRead = 0;
    let entitiesApplied = 0;
    let pages = 0;

    while (pages < maxPages) {
      const page =
        await fetchSyncChangePage(
          cursor,
          limit,
          userId
        );
      assertSyncOwner();

      pages += 1;
      latestSequence =
        normalizeSyncCursor(
          page.latestSequence ?? cursor
        );

      const changes = Array.isArray(
        page.changes
      )
        ? page.changes
        : [];

      changesRead += changes.length;

      if (changes.length === 0) {
        break;
      }

      /*
       * The change log records every accepted mutation, while IndexedDB needs
       * only the current server state. Repeated changes for one entity inside
       * this page are coalesced to the newest row before reading that entity.
       */
      const newestByEntity = new Map();

      for (const change of changes) {
        const entityType = String(
          change?.entityType || ""
        );
        const entityKey = String(
          change?.entityKey || ""
        );

        newestByEntity.set(
          `${entityType}\u0000${entityKey}`,
          change
        );
      }

      for (
        const change of newestByEntity.values()
      ) {
        assertSyncOwner();
        const result =
          await applyRemoteSyncEntity(
            userId,
            change,
            authorizationGeneration
          );
        assertSyncOwner();

        if (!result.applied) {
          return {
            ok: false,
            reason:
              result.reason ||
              "remote_change_blocked",
            startCursor,
            endCursor: cursor,
            latestSequence,
            changesRead,
            entitiesApplied,
            pages,
            blockedChange: {
              changeSequence:
                String(
                  change?.changeSequence ||
                  ""
                ),
              entityType:
                String(
                  change?.entityType || ""
                ),
              entityKey:
                String(
                  change?.entityKey || ""
                )
            }
          };
        }

        entitiesApplied += 1;
      }

      const nextCursor =
        normalizeSyncCursor(
          page.nextCursor ?? cursor
        );

      if (
        BigInt(nextCursor) <
        BigInt(cursor)
      ) {
        throw new Error(
          "The server returned a synchronization cursor that moved backward."
        );
      }

      /*
       * Advance only after every entity represented by this page was safely
       * applied. If any apply fails, this page is replayed on the next attempt.
       */
      cursor =
        await requireUserOfflineDB().setAuthorizedSyncCursor(userId, getSyncCursorMetaKey(userId), nextCursor, authorizationGeneration);
      assertSyncOwner();

      if (!page.hasMore) {
        break;
      }
    }

    return {
      ok: true,
      startCursor,
      endCursor: cursor,
      latestSequence,
      changesRead,
      entitiesApplied,
      pages,
      caughtUp:
        BigInt(cursor) >=
        BigInt(latestSequence)
    };
  }

  async function getStoredProfile(userId) {
    if (!userId) {
      return null;
    }

    const db = requireUserOfflineDB();
    return db.getProfile(String(userId));
  }

  async function getLastVerifiedUserId() {
    const db = requireUserOfflineDB();
    const record = await db.getMeta(LAST_VERIFIED_USER_META_KEY);
    const value = String(record?.value || "");

    /*
     * Ignore and remove an invalid metadata value rather than treating arbitrary
     * text as a verified Clerk user ID.
     */
    if (
      value &&
      value === PENDING_REMOTE_LOGOUT_META_KEY
    ) {
      return "";
    }

    return value;
  }

  async function getIdentitySnapshot() {
    const liveUserId = getLiveAuthenticatedUserId();
    const lastVerifiedUserId = await getLastVerifiedUserId();
    const pendingRemoteLogoutUserId =
      await getPendingRemoteLogoutUserId();

    const profileUserId =
      liveUserId ||
      pendingRemoteLogoutUserId ||
      lastVerifiedUserId;

    const profile = profileUserId
      ? await getStoredProfile(profileUserId)
      : null;

    return {
      deviceId: getDeviceId(),
      liveUserId,
      lastVerifiedUserId,
      pendingRemoteLogoutUserId,
      profile
    };
  }

  return Object.freeze({
    ENTITY_QUILL_NOTE,
    ENTITY_MINI_EDITOR_PAGE,
    ENTITY_STUDY,
    ENTITY_STUDY_CATEGORY,
    ENTITY_STUDY_CONFLICT_CASE,
    ENTITY_MY_NOTES_GROUP,
    DEVICE_ID_STORAGE_KEY,
    LAST_VERIFIED_USER_META_KEY,
    getDeviceId,
    getLiveAuthenticatedUserId,
    studyOwnerFetch,
    assertServerStudyOwner,
    requireAuthorizedStudyOwner,
    withEmergencyOwnerAuthorization,
    noteEmergencyOwnerTransition,
    rememberVerifiedAuthenticatedUser,
    establishAuthorizedOwner,
    verifyServerIdentity,
    getTrustedOfflineAuthorization: () => requireUserOfflineDB().getTrustedOfflineAuthorization(),
    getAuthorizationGeneration: () => requireUserOfflineDB().getAuthorizationGeneration(),
    rememberCurrentAuthenticatedUser,
    markLogoutPending,
    markVerifiedOfflineLogoutPending,
    getPendingRemoteLogoutUserId,
    hasPendingRemoteLogout,
    clearPendingRemoteLogout,
    cacheQuillNoteFromServer,
    deleteCachedQuillNote,
    getCachedQuillNote,
    cacheMiniEditorPageFromServer,
    deleteCachedMiniEditorPage,
    getCachedMiniEditorPage,
    cacheStudyFromServer,
    cacheStudiesFromServer,
    refreshStudyCacheFromServer,
    getCachedStudy,
    listCachedStudies,
    listStudyRecoveryConditions,
    cacheStudyCategoryFromServer,
    cacheStudyCategoriesFromServer,
    refreshStudyCategoryCacheFromServer,
    getCachedStudyCategory,
    listCachedStudyCategories,
    queueStudyCategoryCreateForSync,
    queueStudyCategoryUpdateForSync,
    reviewRecoveredStudyCategory,
    applyReviewedStudyCategory,
    queueStudyCategoryDeleteForSync,
    resolveStudyCategoryConflictUseSyncedVersion,
    resolveStudyCategoryConflictKeepThisDevice,
    resolveStudyCategoryDeleteConflictKeepDelete,
    queueQuillNoteForSync,
    queueMyNotesGroupDeletion,
    reviewRecoveredQuillNote,
    reviewGroupedDeletionEdit,
    applyReviewedGroupedDeletionEdit,
    applyReviewedQuillNote,
    queueQuillDeleteForSync,
    queueMiniEditorPageForSync,
    reviewRecoveredMiniEditor,
    applyReviewedMiniEditor,
    queueMiniEditorDeleteForSync,
    queueStudyCreateForSync,
    queueStudyUpdateForSync,
    queueStudyDeleteForSync,
    resolveStudyConflictUseSyncedVersion,
    resolveStudyConflictKeepThisDevice,
    resolveStudyDeleteConflictKeepDelete,
    listPendingOutboxForUser,
    flushOutbox,
    scheduleFlush,
    saveStudyDraft,
    saveConflictProtectedStudyDraft,
    getConflictProtectedStudyDraft,
    saveNewerVersionProtectedStudyDraft,
    getNewerVersionProtectedStudyDraft,
    getStudyConflictState,
    listStudyConflictSummaries,
    getStudyDraft,
    listStudyDrafts,
    deleteStudyDraft,
    getSyncCursor,
    setSyncCursor,
    catchUpSyncChanges,
    fetchStudyConflictCases,
    fetchStudyConflictCase,
    getCachedStudyConflictCases,
    submitStudyConflictCaseOperation,
    getStudyConflictOperationRequest,
    saveStudyConflictOperationRequest,
    listStudyConflictOperationRequests,
    updateStudyConflictOperationRequest,
    getStoredProfile,
    getLastVerifiedUserId,
    getIdentitySnapshot
  });
})();
