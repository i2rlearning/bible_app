"use strict";

/*
 * Project file: js/user-offline-db.js
 *
 * Purpose:
 * Provides the IndexedDB foundation for Phase 4 user-specific offline data.
 * This database is separate from BibleOfflineDB, which stores downloaded Bible text.
 *
 * What this file does:
 * - Creates and opens the UserOfflineDB IndexedDB database.
 * - Keeps records partitioned by Clerk user ID.
 * - Provides stores for user profiles, Quill/My Notes, Study Desk local drafts,
 *   mini-editor page state, and a durable synchronization outbox.
 * - Provides small helper functions for reading and writing those stores.
 * - Study Desk drafts are local-only in this step. They are not restored or synced yet.
 * - Does not change authentication, navigation, synchronization, or server data by itself.
 */

window.UserOfflineDB = (() => {
  const DB_NAME = "UserOfflineDB";
  const DB_VERSION = 6;

  const STORES = Object.freeze({
    meta: "meta",
    profiles: "profiles",
    quillNotes: "quillNotes",
    studyDrafts: "studyDrafts",
    studies: "studies",
    studyCategories: "studyCategories",
    miniEditorPages: "miniEditorPages",
    outbox: "outbox"
  });

  let dbPromise = null;
  let cachedConnection = null;
  let availability = { status: "unknown", errorName: "" };
  const emergencySnapshots = new Map();

  function hasEmergencySnapshots() {
    return emergencySnapshots.size > 0;
  }

  function preserveEmergencySnapshot(input) {
    const owner = String(input?.owner || ""), editor = String(input?.editor || ""), context = String(input?.context || "");
    const sequence = Number(input?.sequence);
    if (!owner || !editor || !context || !Number.isSafeInteger(sequence) || sequence < 0 || !input?.data) throw new Error("A matching owner and editor context are required.");
    const key = JSON.stringify([owner, editor, context]), prior = emergencySnapshots.get(key);
    if (prior && prior.sequence >= sequence) return false;
    emergencySnapshots.set(key, { owner, editor, context, sequence, data: JSON.parse(JSON.stringify(input.data)) });
    return true;
  }

  async function readEmergencySnapshot(owner, editor, context) {
    return accessEmergencySnapshot(owner, editor, context, () => true, snapshot => snapshot);
  }

  async function accessEmergencySnapshot(owner, editor, context, isCurrent, action) {
    owner = String(owner || "");
    if (!window.UserData?.withEmergencyOwnerAuthorization || typeof action !== "function") {
      throw new Error("The original owner must be verified before recovery.");
    }
    return window.UserData.withEmergencyOwnerAuthorization(owner, isCurrent, () => {
      const snapshot = emergencySnapshots.get(JSON.stringify([owner, String(editor || ""), String(context || "")]));
      return action(snapshot ? JSON.parse(JSON.stringify(snapshot)) : null);
    });
  }

  function setAvailability(status, errorName = "") {
    if (availability.status === status && availability.errorName === errorName) return;
    availability = { status, errorName };
    window.dispatchEvent(new CustomEvent("user-offline-db-availability", { detail: { ...availability } }));
  }

  function reportStorageFailure(error) {
    const name = String(error?.name || "");
    if (name === "VersionError") setAvailability("incompatible", name);
    else if (name === "QuotaExceededError") setAvailability("write-failed", name);
    else if (["InvalidStateError", "UnknownError", "NotReadableError"].includes(name)) setAvailability("unavailable", name);
  }

  // Snapshots are created only on explicit user action and are not persisted by this helper.
  async function exportEmergencySnapshot(adapter) {
    if (!adapter || !window.UserData?.withEmergencyOwnerAuthorization || typeof adapter.authorized !== "function" || typeof adapter.snapshot !== "function") {
      throw new Error("The current editor owner could not be verified for export.");
    }
    return window.UserData.withEmergencyOwnerAuthorization(adapter.owner, adapter.authorized, () => {
      const data = adapter.snapshot();
      if (!adapter.authorized()) throw new Error("The editor owner changed before export.");
      const blob = new Blob([JSON.stringify({ format: "bible-app-emergency-snapshot", version: 1,
        editor: String(adapter.editor || ""), capturedAt: new Date().toISOString(), data }, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = `bible-app-${String(adapter.editor || "editor").replace(/[^a-z0-9-]/gi, "-")}-recovery.json`;
      document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  function requestToPromise(request) {
    const promise = new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { reportStorageFailure(request.error); reject(request.error); };
    });
    // A later synchronous request-creation failure can abort this request before
    // its caller has assembled the promises it intends to await.
    promise.catch(() => {});
    return promise;
  }

  function transactionToPromise(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => { reportStorageFailure(transaction.error); reject(transaction.error); };
      transaction.onabort = () => { reportStorageFailure(transaction.error); reject(transaction.error || new Error("IndexedDB transaction aborted")); };
    });
  }

  function createTransaction(db, ...args) {
    try {
      const transaction = db.transaction(...args);
      const wrappers = new WeakMap();
      function protectRequests(target) {
        if (wrappers.has(target)) return wrappers.get(target);
        const wrapper = new Proxy(target, {
          get(object, property) {
            const value = Reflect.get(object, property, object);
            if (typeof value !== "function") return value;
            return (...parameters) => {
              try {
                const result = value.apply(object, parameters);
                return property === "index" ? protectRequests(result) : result;
              } catch (error) {
                return abortTransactionOnError(transaction, error);
              }
            };
          }
        });
        wrappers.set(target, wrapper);
        return wrapper;
      }
      return new Proxy(transaction, {
        get(target, property) {
          if (property === "objectStore") return name => {
            try { return protectRequests(target.objectStore(name)); }
            catch (error) { return abortTransactionOnError(target, error); }
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
        set(target, property, value) { return Reflect.set(target, property, value, target); }
      });
    } catch (error) {
      if (cachedConnection === db) reportStorageFailure(error);
      if (error?.name === "InvalidStateError" && cachedConnection === db) {
        cachedConnection = null;
        dbPromise = null;
      }
      throw error;
    }
  }

  function abortTransactionOnError(transaction, error) {
    try { transaction.abort(); } catch (_) { /* It may already have completed or aborted. */ }
    throw error;
  }

  function open() {
    if (dbPromise) {
      return dbPromise;
    }

    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;

        if (!db.objectStoreNames.contains(STORES.meta)) {
          db.createObjectStore(STORES.meta, { keyPath: "key" });
        }

        if (!db.objectStoreNames.contains(STORES.profiles)) {
          const profiles = db.createObjectStore(STORES.profiles, { keyPath: "userId" });
          profiles.createIndex("by_last_verified", "lastVerifiedAt", { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.quillNotes)) {
          const notes = db.createObjectStore(STORES.quillNotes, { keyPath: "localKey" });
          notes.createIndex("by_user", "userId", { unique: false });
          notes.createIndex("by_user_page", ["userId", "pageKey"], { unique: true });
          notes.createIndex(
            "by_user_bible_chapter",
            ["userId", "bibleVersionID", "bibleChapterID"],
            { unique: false }
          );
          notes.createIndex("by_user_sync", ["userId", "syncStatus"], { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.studyDrafts)) {
          const drafts = db.createObjectStore(STORES.studyDrafts, { keyPath: "localKey" });
          drafts.createIndex("by_user", "userId", { unique: false });
          drafts.createIndex("by_user_draft", ["userId", "draftKey"], { unique: true });
          drafts.createIndex("by_user_study", ["userId", "studyId"], { unique: false });
          drafts.createIndex("by_user_updated", ["userId", "localUpdatedAt"], { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.studies)) {
          const studies = db.createObjectStore(STORES.studies, { keyPath: "localKey" });
          studies.createIndex("by_user", "userId", { unique: false });
          studies.createIndex("by_user_study", ["userId", "studyId"], { unique: true });
          studies.createIndex("by_user_updated", ["userId", "localUpdatedAt"], { unique: false });
          studies.createIndex("by_user_sync", ["userId", "syncStatus"], { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.studyCategories)) {
          const categories = db.createObjectStore(
            STORES.studyCategories,
            { keyPath: "localKey" }
          );
          categories.createIndex(
            "by_user",
            "userId",
            { unique: false }
          );
          categories.createIndex(
            "by_user_category",
            ["userId", "categoryId"],
            { unique: true }
          );
          categories.createIndex(
            "by_user_updated",
            ["userId", "localUpdatedAt"],
            { unique: false }
          );
          categories.createIndex(
            "by_user_sync",
            ["userId", "syncStatus"],
            { unique: false }
          );
        }

        if (!db.objectStoreNames.contains(STORES.miniEditorPages)) {
          const pages = db.createObjectStore(STORES.miniEditorPages, { keyPath: "localKey" });
          pages.createIndex("by_user", "userId", { unique: false });
          pages.createIndex("by_user_page", ["userId", "pageKey"], { unique: true });
          pages.createIndex(
            "by_user_bible_chapter",
            ["userId", "bibleVersionID", "bibleChapterID"],
            { unique: false }
          );
          pages.createIndex("by_user_sync", ["userId", "syncStatus"], { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.outbox)) {
          const outbox = db.createObjectStore(STORES.outbox, { keyPath: "mutationId" });
          outbox.createIndex("by_user_status", ["userId", "status"], { unique: false });
          outbox.createIndex(
            "by_user_entity",
            ["userId", "entityType", "entityKey"],
            { unique: false }
          );
          outbox.createIndex("by_user_created", ["userId", "createdAt"], { unique: false });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        cachedConnection = db;
        db.onversionchange = () => {
          if (cachedConnection === db) {
            setAvailability("upgrade-pending");
            cachedConnection = null;
            dbPromise = null;
          }
          db.close();
        };
        db.onclose = () => {
          if (cachedConnection !== db) return;
          cachedConnection = null;
          dbPromise = null;
          setAvailability("unavailable", "ConnectionClosed");
        };
        setAvailability("available");
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        if (request.error?.name === "VersionError") setAvailability("incompatible", "VersionError");
        else setAvailability("unavailable", String(request.error?.name || "OpenError"));
        reject(request.error);
      };
      request.onblocked = () => {
        setAvailability("upgrade-blocked");
        console.warn("UserOfflineDB upgrade is blocked by another open tab.");
      };
    });

    return dbPromise;
  }

  async function get(storeName, key) {
    const db = await open();
    const transaction = createTransaction(db, storeName, "readonly");
    const result = await requestToPromise(transaction.objectStore(storeName).get(key));
    await transactionToPromise(transaction);
    return result || null;
  }

  async function put(storeName, value) {
    const db = await open();
    const transaction = createTransaction(db, storeName, "readwrite");
    await requestToPromise(transaction.objectStore(storeName).put(value));
    await transactionToPromise(transaction);
    return value;
  }

  async function remove(storeName, key) {
    const db = await open();
    const transaction = createTransaction(db, storeName, "readwrite");
    transaction.objectStore(storeName).delete(key);
    await transactionToPromise(transaction);
  }

  async function getMeta(key) {
    return get(STORES.meta, key);
  }

  async function setMeta(key, value) {
    return put(STORES.meta, {
      key,
      value,
      updatedAt: Date.now()
    });
  }

  async function getProfile(userId) {
    if (!userId) return null;
    return get(STORES.profiles, userId);
  }

  async function putProfile(profile) {
    if (!profile?.userId) {
      throw new Error("Cannot store a user profile without userId.");
    }

    return put(STORES.profiles, profile);
  }

  const AUTH_GENERATION_KEY = "ownerAuthorizationGeneration";
  const AUTH_LAST_OWNER_KEY = "phase4LastVerifiedUserId";
  const AUTH_LOGOUT_KEY = "pendingRemoteLogoutUserId";
  const AUTH_ACTIVE_OWNER_KEY = "ownerAuthorizationOwner";

  function myNotesEditorFenceKey(userId, pageKey) {
    return `my-notes-editor-fence:${JSON.stringify([String(userId), String(pageKey)])}`;
  }

  async function getAuthorizedMyNotesEditorContext(userId, pageKey) {
    const owner = String(userId || ""), page = String(pageKey || "");
    if (!owner || !page) throw new Error("An owner and page are required.");
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles], "readonly");
    try {
      const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles);
      const [generation, active, pending, profile, fence] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(owner)),
        requestToPromise(meta.get(myNotesEditorFenceKey(owner, page)))
      ]);
      const authorized = String(active?.value || "") === owner && !pending?.value &&
        profile?.userId === owner && profile.pendingRemoteLogout !== true && Boolean(profile.lastVerifiedAt);
      await transactionToPromise(tx);
      if (!authorized) throw new Error("The notes owner could not be verified.");
      return { owner, pageKey: page, authorizationGeneration: Number(generation?.value || 0),
        fence: String(fence?.value || "") };
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function getAuthorizationGeneration() {
    const generation = await getMeta(AUTH_GENERATION_KEY);
    return Number(generation?.value) || 0;
  }

  async function getTrustedOfflineAuthorization() {
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles], "readonly");
    const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles);
    const [epoch, owner, lastOwner, pending] = await Promise.all([
      requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
      requestToPromise(meta.get(AUTH_LAST_OWNER_KEY)), requestToPromise(meta.get(AUTH_LOGOUT_KEY))
    ]);
    const userId = String(owner?.value || "");
    const profile = userId ? await requestToPromise(profiles.get(userId)) : null;
    await transactionToPromise(tx);
    if (!userId || String(lastOwner?.value || "") !== userId || pending?.value ||
        profile?.userId !== userId || !profile.lastVerifiedAt || profile.pendingRemoteLogout === true) return null;
    return { userId, generation: Number(epoch?.value) || 0, profile };
  }

  async function getAuthorizationContext(userId) {
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles], "readonly");
    const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles);
    const [epoch, owner, lastOwner, pending, profile] = await Promise.all([
      requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
      requestToPromise(meta.get(AUTH_LAST_OWNER_KEY)), requestToPromise(meta.get(AUTH_LOGOUT_KEY)),
      requestToPromise(profiles.get(userId))
    ]);
    await transactionToPromise(tx);
    return { generation: Number(epoch?.value) || 0, activeOwner: String(owner?.value || ""),
      lastOwner: String(lastOwner?.value || ""), pending: String(pending?.value || ""), profile };
  }

  async function updateAuthorizationState(action, userId, generation, deviceId) {
    const db = await open();
    const tx = createTransaction(db, [STORES.meta, STORES.profiles], "readwrite");
    try {
    const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles);
    const [epochRecord, profile, lastOwner, pending, activeOwner] = await Promise.all([
      requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(profiles.get(userId)),
      requestToPromise(meta.get(AUTH_LAST_OWNER_KEY)), requestToPromise(meta.get(AUTH_LOGOUT_KEY)),
      requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY))
    ]);
    const epoch = Number(epochRecord?.value) || 0, timestamp = Date.now();
    const setMeta = (key, value) => meta.put({ key, value, updatedAt: timestamp });
    let result = null;
    if ((action === "logout" && (String(activeOwner?.value || "") === userId ||
        (profile?.pendingRemoteLogout === true && pending?.value === userId))) ||
        (action === "logout-verified-offline" && generation === epoch &&
        String(lastOwner?.value || "") === userId && profile?.userId === userId && profile.lastVerifiedAt &&
        profile.pendingRemoteLogout !== true && !pending?.value)) {
      const next = epoch + 1;
      result = { ...(profile || {}), userId, deviceId: profile?.deviceId || deviceId,
        createdAt: Number(profile?.createdAt) || timestamp, pendingRemoteLogout: true,
        logoutRequestedAt: timestamp, authorizationGeneration: next, updatedAt: timestamp };
      profiles.put(result); setMeta(AUTH_GENERATION_KEY, next); setMeta(AUTH_LOGOUT_KEY, userId);
      if (String(activeOwner?.value || "") === userId) setMeta(AUTH_ACTIVE_OWNER_KEY, "");
      if (String(lastOwner?.value || "") === userId) setMeta(AUTH_LAST_OWNER_KEY, "");
    } else if (action === "transition" && generation === epoch && !pending?.value && !profile?.pendingRemoteLogout &&
        (!activeOwner?.value || String(activeOwner.value) === userId)) {
      const next = String(activeOwner?.value || "") === userId ? epoch : epoch + 1;
      if (next !== epoch) { setMeta(AUTH_GENERATION_KEY, next); setMeta(AUTH_ACTIVE_OWNER_KEY, userId); }
      result = { generation: next, owner: userId };
    } else if (action === "remember" && generation === epoch && !profile?.pendingRemoteLogout && !pending?.value &&
        activeOwner?.value === userId) {
      result = { ...(profile || {}), userId, deviceId, createdAt: Number(profile?.createdAt) || timestamp,
        lastVerifiedAt: timestamp, pendingRemoteLogout: false, logoutRequestedAt: null, updatedAt: timestamp };
      profiles.put(result); setMeta(AUTH_LAST_OWNER_KEY, userId);
    } else if (action === "clear" && generation === epoch && profile?.pendingRemoteLogout === true &&
      (profile.authorizationGeneration ?? 0) === generation && pending?.value === userId) {
      profiles.put({ ...profile, pendingRemoteLogout: false, logoutRequestedAt: null, updatedAt: timestamp });
      setMeta(AUTH_LOGOUT_KEY, ""); result = true;
    }
    await transactionToPromise(tx);
    return result;
    } catch (error) {
      abortTransactionOnError(tx, error);
    }
  }

  async function queueAuthorizedMyNotesGroupDeletion(mutation, authorizationGeneration) {
    const owner = String(mutation?.userId || ""), pageKey = String(mutation?.entityKey || "");
    const payload = mutation?.payload;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!owner || !pageKey || !Number.isSafeInteger(authorizationGeneration) ||
        mutation.entityType !== "my_notes_group" || mutation.operation !== "delete" ||
        !uuid.test(String(mutation.mutationId || "")) || !uuid.test(String(mutation.deviceId || "")) || !mutation.localGeneration ||
        mutation.status !== "pending" || Number(mutation.attemptCount) !== 0 ||
        !payload || String(payload.pageKey || "") !== pageKey ||
        !/^(0|[1-9][0-9]*)$/.test(String(payload.quillRecordId)) ||
        !/^(0|[1-9][0-9]*)$/.test(String(payload.miniEditorRecordId)) ||
        !Number.isSafeInteger(payload.quillVersion) || payload.quillVersion < 0 ||
        !Number.isSafeInteger(payload.miniEditorVersion) || payload.miniEditorVersion < 0 ||
        (String(payload.quillRecordId) === "0") !== (payload.quillVersion === 0) ||
        (String(payload.miniEditorRecordId) === "0") !== (payload.miniEditorVersion === 0)) {
      throw new Error("A complete grouped deletion and authorized owner are required.");
    }
    const db = await open();
    const tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox, STORES.quillNotes, STORES.miniEditorPages], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles), outbox = tx.objectStore(STORES.outbox);
      const index = outbox.index("by_user_entity");
      const [epoch, active, pendingLogout, profile, groups, notes, pages, note, page] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(owner)),
        requestToPromise(index.getAll([owner, "my_notes_group", pageKey])),
        requestToPromise(index.getAll([owner, "quill_note", pageKey])),
        requestToPromise(index.getAll([owner, "mini_editor_page", pageKey])),
        requestToPromise(tx.objectStore(STORES.quillNotes).get(buildQuillLocalKey(owner, pageKey))),
        requestToPromise(tx.objectStore(STORES.miniEditorPages).get(buildMiniEditorLocalKey(owner, pageKey)))
      ]);
      if (Number(epoch?.value || 0) !== authorizationGeneration || String(active?.value || "") !== owner ||
          pendingLogout?.value || profile?.userId !== owner || profile.pendingRemoteLogout === true || !profile.lastVerifiedAt) {
        throw new Error("The owner is no longer authorized to delete these notes.");
      }
      const open = item => ["pending", "sending", "conflict"].includes(item.status);
      if (groups.some(item => ["pending", "sending"].includes(item.status)) || notes.some(open) || pages.some(open) ||
          [note, page].some(record => record?.recoveryRequired || ["pending", "sending", "conflict"].includes(record?.syncStatus))) {
        throw new Error("These notes have pending or recovery work that must be preserved before deletion.");
      }
      if ((note && Number(note.serverVersion || 0) !== payload.quillVersion) ||
          (page && Number(page.serverVersion || 0) !== payload.miniEditorVersion)) {
        throw new Error("These notes changed locally; review them again before deletion.");
      }
      outbox.add({ ...mutation, payload: { ...payload } });
      await transactionToPromise(tx);
      return mutation;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function claimAuthorizedMutation(expected, authorizationGeneration, claimToken) {
    const owner = String(expected?.userId || "");
    if (!owner || !expected?.mutationId || !Number.isSafeInteger(authorizationGeneration) || !claimToken) {
      throw new Error("A mutation, owner, authorization generation, and claim token are required.");
    }
    const db = await open();
    const stores = [STORES.meta, STORES.profiles, STORES.outbox];
    if (expected.entityType === "my_notes_group") stores.push(STORES.quillNotes, STORES.miniEditorPages);
    const tx = createTransaction(db, stores, "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles), outbox = tx.objectStore(STORES.outbox);
      const [epoch, active, pending, profile, current] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(owner)),
        requestToPromise(outbox.get(expected.mutationId))
      ]);
      const authorized = Number(epoch?.value || 0) === authorizationGeneration && String(active?.value || "") === owner &&
        !pending?.value && profile?.userId === owner && profile.pendingRemoteLogout !== true && Boolean(profile.lastVerifiedAt);
      const matches = current?.status === "pending" && current.userId === owner &&
        current.mutationId === expected.mutationId && current.entityType === expected.entityType &&
        current.deviceId === expected.deviceId &&
        current.entityKey === expected.entityKey && current.operation === expected.operation &&
        current.localGeneration === expected.localGeneration && Number(current.baseVersion) === Number(expected.baseVersion) &&
        Number(current.attemptCount || 0) === Number(expected.attemptCount || 0) &&
        JSON.stringify(current.payload) === JSON.stringify(expected.payload);
      let groupBlocked = false;
      let groupCacheSnapshot = null;
      if (expected.entityType === "my_notes_group") {
        const index = outbox.index("by_user_entity"), key = String(expected.entityKey || "");
        const [notes, pages, note, page] = await Promise.all([
          requestToPromise(index.getAll([owner, "quill_note", key])),
          requestToPromise(index.getAll([owner, "mini_editor_page", key])),
          requestToPromise(tx.objectStore(STORES.quillNotes).get(buildQuillLocalKey(owner, key))),
          requestToPromise(tx.objectStore(STORES.miniEditorPages).get(buildMiniEditorLocalKey(owner, key)))
        ]);
        const previouslyAttempted = Number(current?.attemptCount || 0) > 0 && Boolean(current?.groupCacheSnapshot);
        groupBlocked = !previouslyAttempted && ([...notes, ...pages].some(item => ["pending", "sending", "conflict"].includes(item.status)) ||
          [note, page].some(record => record?.recoveryRequired || ["pending", "sending", "conflict"].includes(record?.syncStatus)));
        groupCacheSnapshot = current?.groupCacheSnapshot || { note: JSON.stringify(note || null), page: JSON.stringify(page || null) };
      } else if (["quill_note", "mini_editor_page"].includes(expected.entityType)) {
        const groups = await requestToPromise(outbox.index("by_user_entity").getAll([owner, "my_notes_group", String(expected.entityKey || "")]));
        groupBlocked = groups.some(item => ["pending", "sending"].includes(item.status) && Number(item.attemptCount || 0) > 0);
      }
      let claimed = null;
      if (authorized && matches && !groupBlocked) {
        claimed = { ...current, status: "sending", claimToken: String(claimToken),
          authorizationGeneration, attemptCount: Number(current.attemptCount || 0) + 1,
          updatedAt: Date.now(), lastError: "", ...(groupCacheSnapshot ? { groupCacheSnapshot } : {}) };
        outbox.put(claimed);
      }
      await transactionToPromise(tx);
      return claimed;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function returnAuthorizedClaimToPending(mutation, message) {
    const owner = String(mutation?.userId || "");
    if (!owner || !mutation?.mutationId || !mutation?.claimToken || !Number.isSafeInteger(mutation.authorizationGeneration)) {
      throw new Error("A matching authorized mutation claim is required.");
    }
    const db = await open();
    const tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles), outbox = tx.objectStore(STORES.outbox);
      const [epoch, active, pending, profile, current] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(owner)),
        requestToPromise(outbox.get(mutation.mutationId))
      ]);
      const authorized = Number(epoch?.value || 0) === mutation.authorizationGeneration && String(active?.value || "") === owner &&
        !pending?.value && profile?.userId === owner && profile.pendingRemoteLogout !== true && Boolean(profile.lastVerifiedAt);
      const matches = current?.status === "sending" && current.userId === owner && current.claimToken === mutation.claimToken &&
        current.authorizationGeneration === mutation.authorizationGeneration && current.mutationId === mutation.mutationId &&
        current.deviceId === mutation.deviceId &&
        current.entityType === mutation.entityType && current.entityKey === mutation.entityKey && current.operation === mutation.operation &&
        current.localGeneration === mutation.localGeneration && Number(current.baseVersion) === Number(mutation.baseVersion) &&
        JSON.stringify(current.payload) === JSON.stringify(mutation.payload);
      if (authorized && matches) outbox.put({ ...current, status: "pending", updatedAt: Date.now(), lastError: String(message || "Synchronization failed") });
      await transactionToPromise(tx);
      return Boolean(authorized && matches);
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function isAuthorizedClaimInTransaction(tx, mutation, current) {
    if (!mutation?.userId || !mutation?.mutationId || !mutation?.claimToken ||
        !Number.isSafeInteger(mutation.authorizationGeneration)) return false;
    const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles);
    const [epoch, active, pending, profile] = await Promise.all([
      requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
      requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(mutation.userId))
    ]);
    return Number(epoch?.value || 0) === mutation.authorizationGeneration &&
      String(active?.value || "") === String(mutation.userId) && !pending?.value &&
      profile?.userId === mutation.userId && profile.pendingRemoteLogout !== true && Boolean(profile.lastVerifiedAt) &&
      current?.status === "sending" && current.claimToken === mutation.claimToken &&
      current.authorizationGeneration === mutation.authorizationGeneration && current.userId === mutation.userId &&
      current.mutationId === mutation.mutationId && current.entityType === mutation.entityType &&
      current.deviceId === mutation.deviceId &&
      current.entityKey === mutation.entityKey && current.operation === mutation.operation &&
      current.localGeneration === mutation.localGeneration && Number(current.baseVersion) === Number(mutation.baseVersion) &&
      (current.recoverySourceMutationId || "") === (mutation.recoverySourceMutationId || "") &&
      (current.recoveryRecordGeneration || "") === (mutation.recoveryRecordGeneration || "") &&
      JSON.stringify(current.payload) === JSON.stringify(mutation.payload);
  }

  async function reconcileAuthorizedMyNotesGroupDeletion(mutation) {
    const owner = String(mutation?.userId || ""), pageKey = String(mutation?.entityKey || "");
    if (!owner || !pageKey || mutation?.entityType !== "my_notes_group" || mutation?.operation !== "delete") {
      throw new Error("A claimed grouped deletion is required.");
    }
    const db = await open();
    const tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox, STORES.quillNotes, STORES.miniEditorPages], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), outbox = tx.objectStore(STORES.outbox);
      const notes = tx.objectStore(STORES.quillNotes), pages = tx.objectStore(STORES.miniEditorPages);
      const index = outbox.index("by_user_entity"), noteKey = buildQuillLocalKey(owner, pageKey), pageLocalKey = buildMiniEditorLocalKey(owner, pageKey);
      const [current, note, page, noteItems, pageItems] = await Promise.all([
        requestToPromise(outbox.get(mutation.mutationId)), requestToPromise(notes.get(noteKey)), requestToPromise(pages.get(pageLocalKey)),
        requestToPromise(index.getAll([owner, "quill_note", pageKey])), requestToPromise(index.getAll([owner, "mini_editor_page", pageKey]))
      ]);
      if (!await isAuthorizedClaimInTransaction(tx, mutation, current)) {
        await transactionToPromise(tx); return { applied: false, stale: true };
      }
      if (!current.groupCacheSnapshot || typeof current.groupCacheSnapshot.note !== "string" ||
          typeof current.groupCacheSnapshot.page !== "string") throw new Error("The grouped deletion cache snapshot is unavailable.");
      const open = item => ["pending", "sending", "conflict"].includes(item.status);
      for (const item of [...noteItems, ...pageItems].filter(open)) {
        outbox.put({ ...item, status: "conflict", groupedDeletionRetained: true, lastError: "Saved locally after a grouped deletion; review is required.", updatedAt: Date.now() });
      }
      const noteUnchanged = JSON.stringify(note || null) === current.groupCacheSnapshot.note && !noteItems.some(open) && !note?.recoveryRequired;
      const pageUnchanged = JSON.stringify(page || null) === current.groupCacheSnapshot.page && !pageItems.some(open) && !page?.recoveryRequired;
      if (note && noteUnchanged) notes.delete(noteKey);
      if (page && pageUnchanged) pages.delete(pageLocalKey);
      if (note && !noteUnchanged && !note.recoveryRequired) notes.put({ ...note, syncStatus: "pending", recoveryRequired: true,
        recoveryOriginalMutationId: mutation.mutationId, recoveryAcknowledgedMutationId: mutation.mutationId,
        recoveryReason: "grouped_deletion" });
      if (page && !pageUnchanged && !page.recoveryRequired) pages.put({ ...page, syncStatus: "pending", recoveryRequired: true,
        recoveryOriginalMutationId: mutation.mutationId, recoveryAcknowledgedMutationId: mutation.mutationId,
        recoveryReason: "grouped_deletion" });
      meta.put({ key: myNotesEditorFenceKey(owner, pageKey), value: mutation.mutationId, updatedAt: Date.now() });
      outbox.delete(mutation.mutationId);
      await transactionToPromise(tx);
      return { applied: true, notePreserved: Boolean(note && !noteUnchanged), pagePreserved: Boolean(page && !pageUnchanged) };
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function markAuthorizedMyNotesGroupConflict(mutation, message) {
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox], "readwrite");
    try {
      const outbox = tx.objectStore(STORES.outbox), current = await requestToPromise(outbox.get(mutation?.mutationId));
      if (!await isAuthorizedClaimInTransaction(tx, mutation, current) || mutation.entityType !== "my_notes_group") {
        await transactionToPromise(tx); return false;
      }
      outbox.put({ ...current, status: "conflict", lastError: String(message || "The notes changed before deletion."), updatedAt: Date.now() });
      await transactionToPromise(tx); return true;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  function isGroupedDeletionRetainedEdit(item) {
    return item?.status === "conflict" && item.operation !== "delete" &&
      (item.groupedDeletionRetained === true || [
        "Saved locally after a grouped deletion; review is required.",
        "This edit came from an invalidated editor context and was retained for review."
      ].includes(item.lastError));
  }

  async function listAuthorizedGroupedDeletionEdits(owner, entityType, pageKey, authorizationGeneration) {
    if (!owner || !pageKey || !["quill_note", "mini_editor_page"].includes(entityType) || !Number.isSafeInteger(authorizationGeneration)) throw new Error("An authorized editor context is required.");
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox], "readonly");
    try {
      const meta = tx.objectStore(STORES.meta);
      const [epoch, active, pending, profile, items] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(tx.objectStore(STORES.profiles).get(owner)),
        requestToPromise(tx.objectStore(STORES.outbox).index("by_user_entity").getAll([owner, entityType, pageKey]))
      ]);
      if (Number(epoch?.value || 0) !== authorizationGeneration || String(active?.value || "") !== owner || pending?.value ||
          profile?.userId !== owner || profile.pendingRemoteLogout === true || !profile.lastVerifiedAt) throw new Error("The owner is not authorized to review retained edits.");
      await transactionToPromise(tx);
      return items.filter(isGroupedDeletionRetainedEdit);
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function queueAuthorizedGroupedDeletionRecovery(owner, entityType, pageKey, authorizationGeneration, editorFence, sourceId, mutation) {
    const target = entityType === "quill_note" ? [STORES.quillNotes, buildQuillLocalKey] :
      entityType === "mini_editor_page" ? [STORES.miniEditorPages, buildMiniEditorLocalKey] : null;
    if (!target || !owner || !pageKey || !sourceId || !Number.isSafeInteger(authorizationGeneration) ||
        mutation?.userId !== owner || mutation.entityType !== entityType || mutation.entityKey !== pageKey ||
        mutation.operation !== "create" || Number(mutation.baseVersion) !== 0 || !mutation.mutationId) throw new Error("A reviewed retained edit is required.");
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox, target[0]], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), outbox = tx.objectStore(STORES.outbox);
      const [epoch, active, pending, profile, fence, source, record, items] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(tx.objectStore(STORES.profiles).get(owner)),
        requestToPromise(meta.get(myNotesEditorFenceKey(owner, pageKey))), requestToPromise(outbox.get(sourceId)),
        requestToPromise(tx.objectStore(target[0]).get(target[1](owner, pageKey))),
        requestToPromise(outbox.index("by_user_entity").getAll([owner, entityType, pageKey]))
      ]);
      const authorized = Number(epoch?.value || 0) === authorizationGeneration && String(active?.value || "") === owner &&
        !pending?.value && profile?.userId === owner && profile.pendingRemoteLogout !== true && Boolean(profile.lastVerifiedAt) &&
        String(fence?.value || "") === String(editorFence || "");
      const sourceMatches = isGroupedDeletionRetainedEdit(source) && source.userId === owner && source.entityType === entityType &&
        source.entityKey === pageKey && Number(source.attemptCount || 0) === 0 &&
        JSON.stringify(source.payload) === JSON.stringify(mutation.payload);
      const currentSafe = !record || (record.recoveryRequired === true && record.localGeneration === source?.localGeneration);
      if (!authorized || !sourceMatches || !currentSafe || items.some(item => ["pending", "sending"].includes(item.status))) {
        throw new Error("The owner, editor or retained edit changed. All local work remains saved for review.");
      }
      outbox.add({ ...mutation, recoverySourceMutationId: sourceId });
      await transactionToPromise(tx); return mutation;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function queueAuthorizedGroupedRecordRecovery(owner, entityType, pageKey, authorizationGeneration, editorFence, localGeneration, mutation) {
    const target = entityType === "quill_note" ? [STORES.quillNotes, buildQuillLocalKey] : entityType === "mini_editor_page" ? [STORES.miniEditorPages, buildMiniEditorLocalKey] : null;
    if (!target || !owner || !pageKey || !localGeneration || !Number.isSafeInteger(authorizationGeneration) || mutation?.userId !== owner ||
        mutation.entityType !== entityType || mutation.entityKey !== pageKey || mutation.operation !== "create" || Number(mutation.baseVersion) !== 0 || !mutation.mutationId) throw new Error("A reviewed local edit is required.");
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox, target[0]], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), outbox = tx.objectStore(STORES.outbox);
      const [epoch, active, pending, profile, fence, record, items] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)), requestToPromise(meta.get(AUTH_LOGOUT_KEY)),
        requestToPromise(tx.objectStore(STORES.profiles).get(owner)), requestToPromise(meta.get(myNotesEditorFenceKey(owner, pageKey))),
        requestToPromise(tx.objectStore(target[0]).get(target[1](owner, pageKey))),
        requestToPromise(outbox.index("by_user_entity").getAll([owner, entityType, pageKey]))
      ]);
      const authorized = Number(epoch?.value || 0) === authorizationGeneration && String(active?.value || "") === owner && !pending?.value &&
        profile?.userId === owner && profile.pendingRemoteLogout !== true && Boolean(profile.lastVerifiedAt) && String(fence?.value || "") === String(editorFence || "");
      const contentMatches = entityType === "quill_note" ? mutation.payload?.plainText === record?.plainText &&
        JSON.stringify(mutation.payload?.quillDelta) === JSON.stringify(record?.quillDelta) :
        JSON.stringify(mutation.payload?.miniEditorJson) === JSON.stringify(record?.miniEditorJson) &&
        Boolean(mutation.payload?.hasHighlights) === Boolean(record?.hasHighlights) && Boolean(mutation.payload?.hasDrawings) === Boolean(record?.hasDrawings) &&
        Boolean(mutation.payload?.hasTextFormats) === Boolean(record?.hasTextFormats);
      if (!authorized || !record?.recoveryRequired || record.recoveryReason !== "grouped_deletion" || record.localGeneration !== localGeneration ||
          !record.recoveryOriginalMutationId || record.recoveryAcknowledgedMutationId !== record.recoveryOriginalMutationId || !contentMatches ||
          items.some(item => ["pending", "sending"].includes(item.status))) throw new Error("The owner or local edit changed. Your work remains saved for review.");
      outbox.add({ ...mutation, recoveryRecordGeneration: localGeneration });
      await transactionToPromise(tx); return mutation;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function markAuthorizedClaimConflict(mutation, latest, message, remoteDeleted) {
    const targets = {
      quill_note: [STORES.quillNotes, buildQuillLocalKey],
      mini_editor_page: [STORES.miniEditorPages, buildMiniEditorLocalKey],
      study_category: [STORES.studyCategories, buildStudyCategoryLocalKey],
      study: [STORES.studies, buildStudyLocalKey]
    };
    const target = targets[mutation?.entityType];
    if (!target) throw new Error("Unsupported synchronization conflict entity.");
    const db = await open();
    const tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox, target[0]], "readwrite");
    try {
      const outbox = tx.objectStore(STORES.outbox), records = tx.objectStore(target[0]);
      const [current, record] = await Promise.all([
        requestToPromise(outbox.get(mutation.mutationId)),
        requestToPromise(records.get(target[1](mutation.userId, mutation.entityKey)))
      ]);
      if (!await isAuthorizedClaimInTransaction(tx, mutation, current)) {
        await transactionToPromise(tx); return false;
      }
      const timestamp = Date.now();
      outbox.put({ ...current, status: "conflict", updatedAt: timestamp,
        lastError: String(message || "A newer server version exists.") });
      if (record) records.put({ ...record, syncStatus: "conflict", conflictRemote: latest || null,
        ...(mutation.entityType === "study_category" ? { conflictRemoteDeleted: remoteDeleted === true } : {}),
        localUpdatedAt: timestamp });
      await transactionToPromise(tx); return true;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function recoverAbandonedAuthorizedClaims(userId, authorizationGeneration) {
    if (!userId || !Number.isSafeInteger(authorizationGeneration)) throw new Error("An authorized owner and generation are required.");
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles), outbox = tx.objectStore(STORES.outbox);
      const [epoch, active, pending, profile, items] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(userId)), requestToPromise(outbox.getAll())
      ]);
      if (Number(epoch?.value || 0) !== authorizationGeneration || String(active?.value || "") !== String(userId) ||
          pending?.value || profile?.userId !== userId || profile.pendingRemoteLogout === true || !profile.lastVerifiedAt) {
        await transactionToPromise(tx); return false;
      }
      for (const item of items || []) {
        if (item.userId === userId && item.status === "sending") {
          outbox.put({ ...item, status: "pending", updatedAt: Date.now() });
        }
      }
      await transactionToPromise(tx); return true;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function applyAuthorizedRemoteEntity(userId, entityType, entityKey, record, authorizationGeneration, options = {}) {
    const targets = {
      quill_note: [STORES.quillNotes, buildQuillLocalKey, "pageKey"],
      mini_editor_page: [STORES.miniEditorPages, buildMiniEditorLocalKey, "pageKey"],
      study_category: [STORES.studyCategories, buildStudyCategoryLocalKey, "categoryId"],
      study: [STORES.studies, buildStudyLocalKey, "studyId"]
    };
    const target = targets[entityType];
    if (!target || !userId || !entityKey || !Number.isSafeInteger(authorizationGeneration)) {
      throw new Error("An authorized owner, generation and entity are required for remote cache changes.");
    }
    if (record && (String(record.userId || "") !== String(userId) ||
        String(record[target[2]] || "") !== String(entityKey))) throw new Error("The remote cache record has a different owner or identity.");
    if (record && entityType === "study" && (String(record.study?.userId || "") !== String(userId) ||
        String(record.study?.id || "") !== String(entityKey))) throw new Error("The remote Study has a different owner or identity.");
    if (record && entityType === "study_category" && (String(record.category?.userId || "") !== String(userId) ||
        String(record.category?.id || "") !== String(entityKey))) throw new Error("The remote Category has a different owner or identity.");
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles, STORES.outbox, target[0]], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles);
      const records = tx.objectStore(target[0]), outbox = tx.objectStore(STORES.outbox), key = target[1](userId, entityKey);
      const [epoch, active, pending, profile, current, items] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(userId)),
        requestToPromise(records.get(key)), requestToPromise(outbox.index("by_user_entity").getAll([userId, entityType, entityKey]))
      ]);
      const authorized = Number(epoch?.value || 0) === authorizationGeneration && String(active?.value || "") === String(userId) &&
        !pending?.value && profile?.userId === userId && profile.pendingRemoteLogout !== true && Boolean(profile.lastVerifiedAt);
      const embeddedMismatch = (entityType === "study" && [current?.study, current?.baseStudy, current?.conflictRemote]
        .filter(Boolean).some(item => (item.userId && String(item.userId) !== String(userId)) ||
          (item.id && String(item.id) !== String(entityKey)))) ||
        (entityType === "study" && current?.study && Number(current.serverVersion) > 0 && !current.study.userId &&
          !(options.allowLegacyRefresh === true && record && current.syncStatus === "clean" && !current.deleted &&
            !current.conflictRemote && !current.conflictCaseId)) ||
        (entityType === "study_category" && current?.category &&
          ((current.category.userId && String(current.category.userId) !== String(userId)) ||
           (current.category.id && String(current.category.id) !== String(entityKey))));
      const legacyHasOutbox = entityType === "study" && current?.study && Number(current.serverVersion) > 0 &&
        !current.study.userId && items.length > 0;
      if (!authorized || embeddedMismatch || (current && (String(current.userId || "") !== String(userId) ||
          String(current[target[2]] || "") !== String(entityKey))) || legacyHasOutbox || current?.recoveryRequired ||
          ["pending", "sending", "conflict"].includes(current?.syncStatus) ||
          items.some(item => ["pending", "sending", "conflict"].includes(item.status))) {
        await transactionToPromise(tx); return { applied: false, record: current || null, unauthorized: !authorized };
      }
      if (record) records.put({ ...record, localKey: key }); else records.delete(key);
      await transactionToPromise(tx); return { applied: true, record };
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function setAuthorizedSyncCursor(userId, key, nextCursor, authorizationGeneration) {
    if (!userId || !key || !/^\d+$/.test(String(nextCursor)) || !Number.isSafeInteger(authorizationGeneration)) {
      throw new Error("An authorized owner and valid synchronization cursor are required.");
    }
    const db = await open(), tx = createTransaction(db, [STORES.meta, STORES.profiles], "readwrite");
    try {
      const meta = tx.objectStore(STORES.meta), profiles = tx.objectStore(STORES.profiles);
      const [epoch, active, pending, profile, current] = await Promise.all([
        requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
        requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(profiles.get(userId)), requestToPromise(meta.get(key))
      ]);
      if (Number(epoch?.value || 0) !== authorizationGeneration || String(active?.value || "") !== String(userId) ||
          pending?.value || profile?.userId !== userId || profile.pendingRemoteLogout === true || !profile.lastVerifiedAt) {
        throw new Error("The synchronization authorization changed before saving its cursor.");
      }
      const currentValue = /^\d+$/.test(String(current?.value || "")) ? String(current.value) : "0";
      if (BigInt(nextCursor) < BigInt(currentValue)) throw new Error("The synchronization cursor cannot move backward.");
      meta.put({ key, value: String(nextCursor), updatedAt: Date.now() });
      await transactionToPromise(tx); return String(nextCursor);
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  function buildQuillLocalKey(userId, pageKey) {
    return `${userId}::quill_note::${pageKey}`;
  }

  async function getQuillNote(userId, pageKey) {
    if (!userId || !pageKey) return null;

    const db = await open();
    const transaction = createTransaction(db, STORES.quillNotes, "readonly");
    const index = transaction.objectStore(STORES.quillNotes).index("by_user_page");
    const result = await requestToPromise(index.get([userId, pageKey]));
    await transactionToPromise(transaction);
    return result || null;
  }

  async function getQuillNoteByBibleChapter(userId, bibleVersionID, bibleChapterID) {
    if (!userId || !bibleVersionID || !bibleChapterID) return null;

    const db = await open();
    const transaction = createTransaction(db, STORES.quillNotes, "readonly");
    const index = transaction.objectStore(STORES.quillNotes).index("by_user_bible_chapter");
    const results = await requestToPromise(
      index.getAll([userId, bibleVersionID, bibleChapterID])
    );
    await transactionToPromise(transaction);

    if (!Array.isArray(results) || results.length === 0) {
      return null;
    }

    results.sort((a, b) => Number(b.localUpdatedAt || 0) - Number(a.localUpdatedAt || 0));
    return results[0] || null;
  }

  async function putQuillNote(note) {
    if (!note?.userId || !note?.pageKey) {
      throw new Error("Cannot store Quill notes without userId and pageKey.");
    }

    const record = {
      ...note,
      localKey: note.localKey || buildQuillLocalKey(note.userId, note.pageKey)
    };

    return put(STORES.quillNotes, record);
  }

  async function deleteQuillNote(userId, pageKey) {
    if (!userId || !pageKey) return;
    return remove(STORES.quillNotes, buildQuillLocalKey(userId, pageKey));
  }

  async function assertMutationAuthorizationInTransaction(tx, owner, generation) {
    if (!owner || !Number.isSafeInteger(generation)) throw new Error("A captured owner authorization generation is required.");
    const meta = tx.objectStore(STORES.meta);
    const [epoch, active, pending, profile] = await Promise.all([
      requestToPromise(meta.get(AUTH_GENERATION_KEY)), requestToPromise(meta.get(AUTH_ACTIVE_OWNER_KEY)),
      requestToPromise(meta.get(AUTH_LOGOUT_KEY)), requestToPromise(tx.objectStore(STORES.profiles).get(owner))
    ]);
    if (Number(epoch?.value || 0) !== generation || String(active?.value || "") !== owner || pending?.value ||
        profile?.userId !== owner || profile.pendingRemoteLogout === true || !profile.lastVerifiedAt) {
      const error = new Error("The owner authorization changed. Your unsaved work remains in this window.");
      error.code = "OWNER_AUTHORIZATION_CHANGED"; throw error;
    }
  }

  async function queueQuillMutationAtomically(record, proposedMutation, authorizationGeneration) {
    const { userId, pageKey, localGeneration } = record || {};
    if (!userId || !pageKey || !localGeneration || !proposedMutation?.mutationId ||
        proposedMutation.userId !== userId || proposedMutation.entityKey !== pageKey ||
        proposedMutation.entityType !== "quill_note") {
      throw new Error("A matching My Notes record and mutation are required.");
    }
    const db = await open();
    const tx = createTransaction(db, [STORES.quillNotes, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const notes = tx.objectStore(STORES.quillNotes);
    const outbox = tx.objectStore(STORES.outbox);
    const [current, items, fence] = await Promise.all([
      requestToPromise(notes.get(buildQuillLocalKey(userId, pageKey))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "quill_note", pageKey])),
      requestToPromise(tx.objectStore(STORES.meta).get(myNotesEditorFenceKey(userId, pageKey)))
    ]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (String(fence?.value || "") !== String(record.editorFence || "")) {
      if (proposedMutation.operation === "delete") { tx.abort(); throw new Error("This editor context is no longer current; the deletion was not queued."); }
      outbox.add({ ...proposedMutation, status: "conflict", groupedDeletionRetained: true, lastError: "This edit came from an invalidated editor context and was retained for review." });
      await transactionToPromise(tx);
      return { mutationId: proposedMutation.mutationId, recoveryRequired: true, staleEditorContext: true };
    }
    const creates = items.filter(item => item.operation === "create" && ["pending", "sending"].includes(item.status));
    const ambiguous = current?.recoveryRequired === true || (proposedMutation.operation === "create" &&
      (Number(current?.serverVersion) > Number(record.serverVersion || 0) || creates.some(item =>
        !item.localGeneration || Number(item.attemptCount) !== 0 || item.status !== "pending")));
    if (ambiguous) {
      const originalId = current?.recoveryRequired ? current.recoveryOriginalMutationId || "" :
        creates.length === 1 ? creates[0].mutationId : "";
      notes.put({ ...record, localKey: buildQuillLocalKey(userId, pageKey), syncStatus: "pending",
        recoveryRequired: true, recoveryOriginalMutationId: originalId,
        recoveryAcknowledgedMutationId: current?.recoveryRequired ? current.recoveryAcknowledgedMutationId || "" : "",
        ...(current?.recoveryReason ? { recoveryReason: current.recoveryReason } : {}) });
      await transactionToPromise(tx);
      return { mutationId: "", recoveryRequired: true };
    }
    const reusable = items.find(item => item.status === "pending" && item.localGeneration && Number(item.attemptCount) === 0);
    const mutation = { ...proposedMutation, mutationId: reusable?.mutationId || proposedMutation.mutationId,
      createdAt: reusable?.createdAt || proposedMutation.createdAt, localGeneration };
    notes.put({ ...record, localKey: buildQuillLocalKey(userId, pageKey) });
    outbox.put(mutation);
    await transactionToPromise(tx);
    return mutation;
  }

  async function discardUnsubmittedQuillNote(userId, pageKey, editorFence = "", authorizationGeneration) {
    if (!userId || !pageKey) throw new Error("A My Notes owner and page are required.");
    const db = await open();
    const tx = createTransaction(db, [STORES.quillNotes, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const notes = tx.objectStore(STORES.quillNotes);
    const outbox = tx.objectStore(STORES.outbox);
    const [current, items, fence] = await Promise.all([
      requestToPromise(notes.get(buildQuillLocalKey(userId, pageKey))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "quill_note", pageKey])),
      requestToPromise(tx.objectStore(STORES.meta).get(myNotesEditorFenceKey(userId, pageKey)))
    ]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (String(fence?.value || "") !== String(editorFence || "")) {
      tx.abort(); throw new Error("This editor context is no longer current; the local notes were preserved.");
    }
    if (Number(current?.serverVersion) > 0 || items.some(item => item.status !== "pending" ||
        !item.localGeneration || Number(item.attemptCount) !== 0)) {
      tx.abort();
      throw new Error("These notes may already be synchronizing; their local data was preserved.");
    }
    for (const item of items) outbox.delete(item.mutationId);
    notes.delete(buildQuillLocalKey(userId, pageKey));
    await transactionToPromise(tx);
  }

  async function reconcileQuillAcknowledgment(mutation, serverRecord) {
    const { userId, entityKey, mutationId } = mutation || {};
    if (!userId || !entityKey || !mutationId || mutation.entityType !== "quill_note") throw new Error("Invalid My Notes acknowledgment.");
    const db = await open();
    const tx = createTransaction(db, [STORES.quillNotes, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const notes = tx.objectStore(STORES.quillNotes);
    const outbox = tx.objectStore(STORES.outbox);
    const [current, items] = await Promise.all([
      requestToPromise(notes.get(buildQuillLocalKey(userId, entityKey))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "quill_note", entityKey]))
    ]);
    const acknowledged = items.find(item => item.mutationId === mutationId);
    if (!await isAuthorizedClaimInTransaction(tx, mutation, acknowledged)) {
      await transactionToPromise(tx); return { applied: false, pending: true, stale: true };
    }
    if (!acknowledged || acknowledged.operation !== mutation.operation ||
        Number(acknowledged.baseVersion) !== Number(mutation.baseVersion) ||
        JSON.stringify(acknowledged.payload) !== JSON.stringify(mutation.payload) ||
        acknowledged.localGeneration !== mutation.localGeneration) {
      tx.abort();
      throw new Error("The My Notes mutation changed before acknowledgment.");
    }
    const recoverySource = mutation.recoverySourceMutationId ? items.find(item => item.mutationId === mutation.recoverySourceMutationId) : null;
    if (mutation.recoverySourceMutationId && (!isGroupedDeletionRetainedEdit(recoverySource) ||
        JSON.stringify(recoverySource.payload) !== JSON.stringify(mutation.payload))) {
      tx.abort(); throw new Error("The retained edit changed before recovery acknowledgment.");
    }
    const siblings = items.filter(item => item.mutationId !== mutationId && item.mutationId !== mutation.recoverySourceMutationId);
    const sameGeneration = current && mutation.localGeneration && current.localGeneration === mutation.localGeneration;
    const legacyMatches = current && !current.localGeneration && !mutation.localGeneration &&
      (mutation.operation === "delete" ? current.deleted === true :
        current.plainText === (mutation.payload?.plainText || "") &&
        JSON.stringify(current.quillDelta) === JSON.stringify(mutation.payload?.quillDelta));
    const reviewedGeneration = current?.recoveryReason === "grouped_deletion" && current.localGeneration &&
      (current.localGeneration === recoverySource?.localGeneration || current.localGeneration === mutation.recoveryRecordGeneration);
    const canApply = siblings.length === 0 && (reviewedGeneration || (current?.recoveryRequired !== true && (!current || sameGeneration || legacyMatches)));
    if (canApply) {
      if (mutation.operation === "delete") notes.delete(buildQuillLocalKey(userId, entityKey));
      else notes.put({ ...(current || {}), ...serverRecord, ...(reviewedGeneration ? { recoveryRequired: false, recoveryReason: null } : {}), userId, pageKey: entityKey,
        localKey: buildQuillLocalKey(userId, entityKey), syncStatus: "clean", conflictRemote: null, deleted: false });
    } else if (current && current.syncStatus !== "conflict") {
      const confirmed = current.recoveryRequired === true && current.recoveryOriginalMutationId === mutationId &&
        mutation.operation === "create" && serverRecord && String(serverRecord.userId) === String(userId) &&
        String(serverRecord.pageKey) === String(entityKey) && Number(serverRecord.serverVersion) > 0;
      notes.put({ ...current, syncStatus: "pending", ...(confirmed ? { recoveryAcknowledgedMutationId: mutationId } : {}) });
    }
    if (recoverySource) outbox.delete(recoverySource.mutationId);
    outbox.delete(mutationId);
    await transactionToPromise(tx);
    return { applied: Boolean(canApply), pending: !canApply };
  }

  async function applyRemoteQuillNoteAtomically(userId, pageKey, record) {
    const db = await open(), tx = createTransaction(db, [STORES.quillNotes, STORES.outbox], "readwrite");
    const notes = tx.objectStore(STORES.quillNotes), outbox = tx.objectStore(STORES.outbox), key = buildQuillLocalKey(userId, pageKey);
    const [current, items] = await Promise.all([requestToPromise(notes.get(key)),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "quill_note", pageKey]))]);
    if (current?.recoveryRequired || ["pending", "sending", "conflict"].includes(current?.syncStatus) ||
        items.some(item => ["pending", "sending", "conflict"].includes(item.status))) {
      await transactionToPromise(tx); return { applied: false, record: current };
    }
    if (record) notes.put({ ...record, localKey: key }); else notes.delete(key);
    await transactionToPromise(tx); return { applied: true, record };
  }

  async function queueRecoveredQuillNoteAtomically(userId, pageKey, generation, originalId, serverNote, mutation, authorizationGeneration) {
    const db = await open(), tx = createTransaction(db, [STORES.quillNotes, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const notes = tx.objectStore(STORES.quillNotes), outbox = tx.objectStore(STORES.outbox), key = buildQuillLocalKey(userId, pageKey);
    const [current, items] = await Promise.all([requestToPromise(notes.get(key)),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "quill_note", pageKey]))]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (!current?.recoveryRequired || !originalId || current.recoveryOriginalMutationId !== originalId ||
        current.recoveryAcknowledgedMutationId !== originalId || current.localGeneration !== generation || items.length ||
        String(serverNote?.user_id || "") !== userId || String(serverNote?.page_key || "") !== pageKey ||
        !Number.isInteger(Number(serverNote.version)) || Number(serverNote.version) < 1 ||
        mutation.userId !== userId || mutation.entityKey !== pageKey || mutation.entityType !== "quill_note" ||
        mutation.operation !== "update" || Number(mutation.baseVersion) !== Number(serverNote.version) ||
        mutation.payload?.plainText !== current.plainText ||
        JSON.stringify(mutation.payload?.quillDelta) !== JSON.stringify(current.quillDelta)) {
      tx.abort(); throw new Error("The saved notes changed or are not ready for recovery.");
    }
    notes.put({ ...current, recoveryRequired: false, syncStatus: "pending", serverVersion: Number(serverNote.version),
      localGeneration: mutation.localGeneration });
    outbox.put(mutation); await transactionToPromise(tx); return mutation;
  }

  async function claimQuillMutation(expected, sending) {
    const db = await open();
    const tx = createTransaction(db, STORES.outbox, "readwrite");
    const outbox = tx.objectStore(STORES.outbox);
    const current = await requestToPromise(outbox.get(expected.mutationId));
    const matches = current && current.status === "pending" && current.userId === expected.userId &&
      current.entityType === "quill_note" && current.entityKey === expected.entityKey &&
      current.localGeneration === expected.localGeneration && current.operation === expected.operation &&
      Number(current.baseVersion) === Number(expected.baseVersion) &&
      JSON.stringify(current.payload) === JSON.stringify(expected.payload);
    if (matches) outbox.put(sending);
    await transactionToPromise(tx);
    return Boolean(matches);
  }

  async function queueMiniEditorMutationAtomically(record, proposedMutation, authorizationGeneration) {
    const { userId, pageKey, localGeneration } = record || {};
    if (!userId || !pageKey || !localGeneration || !proposedMutation?.mutationId ||
        proposedMutation.userId !== userId || proposedMutation.entityKey !== pageKey ||
        proposedMutation.entityType !== "mini_editor_page") throw new Error("A matching annotation record and mutation are required.");
    const db = await open();
    const tx = createTransaction(db, [STORES.miniEditorPages, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const pages = tx.objectStore(STORES.miniEditorPages), outbox = tx.objectStore(STORES.outbox);
    const [current, items, fence] = await Promise.all([requestToPromise(pages.get(buildMiniEditorLocalKey(userId, pageKey))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "mini_editor_page", pageKey])),
      requestToPromise(tx.objectStore(STORES.meta).get(myNotesEditorFenceKey(userId, pageKey)))]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (String(fence?.value || "") !== String(record.editorFence || "")) {
      if (proposedMutation.operation === "delete") { tx.abort(); throw new Error("This editor context is no longer current; the deletion was not queued."); }
      outbox.add({ ...proposedMutation, status: "conflict", groupedDeletionRetained: true, lastError: "This edit came from an invalidated editor context and was retained for review." });
      await transactionToPromise(tx);
      return { mutationId: proposedMutation.mutationId, recoveryRequired: true, staleEditorContext: true };
    }
    const creates = items.filter(item => item.operation === "create" && ["pending", "sending"].includes(item.status));
    const ambiguous = current?.recoveryRequired === true || (proposedMutation.operation === "create" &&
      (Number(current?.serverVersion) > Number(record.serverVersion || 0) || creates.some(item =>
        !item.localGeneration || Number(item.attemptCount) !== 0 || item.status !== "pending")));
    if (ambiguous) {
      const originalId = current?.recoveryRequired ? current.recoveryOriginalMutationId || "" : creates.length === 1 ? creates[0].mutationId : "";
      pages.put({ ...record, localKey: buildMiniEditorLocalKey(userId, pageKey), syncStatus: "pending", recoveryRequired: true,
        recoveryOriginalMutationId: originalId, recoveryAcknowledgedMutationId: current?.recoveryRequired ? current.recoveryAcknowledgedMutationId || "" : "",
        ...(current?.recoveryReason ? { recoveryReason: current.recoveryReason } : {}) });
      await transactionToPromise(tx); return { mutationId: "", recoveryRequired: true };
    }
    const reusable = items.find(item => item.status === "pending" && item.localGeneration && Number(item.attemptCount) === 0);
    const mutation = { ...proposedMutation, mutationId: reusable?.mutationId || proposedMutation.mutationId,
      createdAt: reusable?.createdAt || proposedMutation.createdAt, localGeneration };
    pages.put({ ...record, localKey: buildMiniEditorLocalKey(userId, pageKey) });
    outbox.put(mutation);
    await transactionToPromise(tx);
    return mutation;
  }

  async function discardUnsubmittedMiniEditorPage(userId, pageKey, editorFence = "", authorizationGeneration) {
    if (!userId || !pageKey) throw new Error("An annotation owner and page are required.");
    const db = await open();
    const tx = createTransaction(db, [STORES.miniEditorPages, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const pages = tx.objectStore(STORES.miniEditorPages), outbox = tx.objectStore(STORES.outbox);
    const [current, items, fence] = await Promise.all([
      requestToPromise(pages.get(buildMiniEditorLocalKey(userId, pageKey))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "mini_editor_page", pageKey])),
      requestToPromise(tx.objectStore(STORES.meta).get(myNotesEditorFenceKey(userId, pageKey)))
    ]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (String(fence?.value || "") !== String(editorFence || "")) {
      tx.abort(); throw new Error("This editor context is no longer current; the local annotations were preserved.");
    }
    if (Number(current?.serverVersion) > 0 || items.some(item => item.status !== "pending" ||
        !item.localGeneration || Number(item.attemptCount) !== 0)) {
      tx.abort();
      throw new Error("These annotations may already be synchronizing; their local data was preserved.");
    }
    for (const item of items) outbox.delete(item.mutationId);
    pages.delete(buildMiniEditorLocalKey(userId, pageKey));
    await transactionToPromise(tx);
  }

  async function reconcileMiniEditorAcknowledgment(mutation, serverRecord) {
    const { userId, entityKey, mutationId } = mutation || {};
    if (!userId || !entityKey || !mutationId || mutation.entityType !== "mini_editor_page") throw new Error("Invalid annotation acknowledgment.");
    const db = await open();
    const tx = createTransaction(db, [STORES.miniEditorPages, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const pages = tx.objectStore(STORES.miniEditorPages), outbox = tx.objectStore(STORES.outbox);
    const [current, items] = await Promise.all([
      requestToPromise(pages.get(buildMiniEditorLocalKey(userId, entityKey))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "mini_editor_page", entityKey]))
    ]);
    const acknowledged = items.find(item => item.mutationId === mutationId);
    if (!await isAuthorizedClaimInTransaction(tx, mutation, acknowledged)) {
      await transactionToPromise(tx); return { applied: false, pending: true, stale: true };
    }
    if (!acknowledged || acknowledged.operation !== mutation.operation ||
        Number(acknowledged.baseVersion) !== Number(mutation.baseVersion) ||
        JSON.stringify(acknowledged.payload) !== JSON.stringify(mutation.payload) ||
        acknowledged.localGeneration !== mutation.localGeneration) {
      tx.abort();
      throw new Error("The annotation mutation changed before acknowledgment.");
    }
    const recoverySource = mutation.recoverySourceMutationId ? items.find(item => item.mutationId === mutation.recoverySourceMutationId) : null;
    if (mutation.recoverySourceMutationId && (!isGroupedDeletionRetainedEdit(recoverySource) ||
        JSON.stringify(recoverySource.payload) !== JSON.stringify(mutation.payload))) {
      tx.abort(); throw new Error("The retained annotations changed before recovery acknowledgment.");
    }
    const siblings = items.filter(item => item.mutationId !== mutationId && item.mutationId !== mutation.recoverySourceMutationId);
    const sameGeneration = current && mutation.localGeneration && current.localGeneration === mutation.localGeneration;
    const legacyMatches = current && !current.localGeneration && !mutation.localGeneration &&
      (mutation.operation === "delete" ? current.deleted === true :
        JSON.stringify(current.miniEditorJson) === JSON.stringify(mutation.payload?.miniEditorJson) &&
        Boolean(current.hasHighlights) === Boolean(mutation.payload?.hasHighlights) &&
        Boolean(current.hasDrawings) === Boolean(mutation.payload?.hasDrawings) &&
        Boolean(current.hasTextFormats) === Boolean(mutation.payload?.hasTextFormats));
    const reviewedGeneration = current?.recoveryReason === "grouped_deletion" && current.localGeneration &&
      (current.localGeneration === recoverySource?.localGeneration || current.localGeneration === mutation.recoveryRecordGeneration);
    const canApply = siblings.length === 0 && (reviewedGeneration || (current?.recoveryRequired !== true && (!current || sameGeneration || legacyMatches)));
    if (canApply) {
      if (mutation.operation === "delete") pages.delete(buildMiniEditorLocalKey(userId, entityKey));
      else pages.put({ ...(current || {}), ...serverRecord, ...(reviewedGeneration ? { recoveryRequired: false, recoveryReason: null } : {}), userId, pageKey: entityKey,
        localKey: buildMiniEditorLocalKey(userId, entityKey), syncStatus: "clean", conflictRemote: null, deleted: false });
    } else if (current && current.syncStatus !== "conflict") {
      const confirmed = current.recoveryRequired === true && current.recoveryOriginalMutationId === mutationId &&
        mutation.operation === "create" && serverRecord && String(serverRecord.userId) === String(userId) &&
        String(serverRecord.pageKey) === String(entityKey) && Number(serverRecord.serverVersion) > 0;
      pages.put({ ...current, syncStatus: "pending", ...(confirmed ? { recoveryAcknowledgedMutationId: mutationId } : {}) });
    }
    if (recoverySource) outbox.delete(recoverySource.mutationId);
    outbox.delete(mutationId);
    await transactionToPromise(tx);
    return { applied: Boolean(canApply), pending: !canApply };
  }

  async function applyRemoteMiniEditorAtomically(userId, pageKey, record) {
    const db = await open(), tx = createTransaction(db, [STORES.miniEditorPages, STORES.outbox], "readwrite");
    const pages = tx.objectStore(STORES.miniEditorPages), outbox = tx.objectStore(STORES.outbox), key = buildMiniEditorLocalKey(userId, pageKey);
    const [current, items] = await Promise.all([requestToPromise(pages.get(key)), requestToPromise(outbox.index("by_user_entity").getAll([userId, "mini_editor_page", pageKey]))]);
    if (current?.recoveryRequired || ["pending", "sending", "conflict"].includes(current?.syncStatus) || items.some(item => ["pending", "sending", "conflict"].includes(item.status))) {
      await transactionToPromise(tx); return { applied: false, record: current };
    }
    if (record) pages.put({ ...record, localKey: key }); else pages.delete(key);
    await transactionToPromise(tx); return { applied: true, record };
  }

  async function queueRecoveredMiniEditorAtomically(userId, pageKey, generation, originalId, serverPage, mutation, authorizationGeneration) {
    const db = await open(), tx = createTransaction(db, [STORES.miniEditorPages, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const pages = tx.objectStore(STORES.miniEditorPages), outbox = tx.objectStore(STORES.outbox), key = buildMiniEditorLocalKey(userId, pageKey);
    const [current, items] = await Promise.all([requestToPromise(pages.get(key)), requestToPromise(outbox.index("by_user_entity").getAll([userId, "mini_editor_page", pageKey]))]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (!current?.recoveryRequired || !originalId || current.recoveryOriginalMutationId !== originalId ||
        current.recoveryAcknowledgedMutationId !== originalId || current.localGeneration !== generation || items.length ||
        String(serverPage?.user_id || "") !== userId || String(serverPage?.page_key || "") !== pageKey ||
        !Number.isInteger(Number(serverPage.version)) || Number(serverPage.version) < 1 ||
        mutation.userId !== userId || mutation.entityKey !== pageKey || mutation.entityType !== "mini_editor_page" ||
        mutation.operation !== "update" || Number(mutation.baseVersion) !== Number(serverPage.version) ||
        JSON.stringify(mutation.payload?.miniEditorJson) !== JSON.stringify(current.miniEditorJson) ||
        Boolean(mutation.payload?.hasHighlights) !== Boolean(current.hasHighlights) ||
        Boolean(mutation.payload?.hasDrawings) !== Boolean(current.hasDrawings) ||
        Boolean(mutation.payload?.hasTextFormats) !== Boolean(current.hasTextFormats)) {
      tx.abort(); throw new Error("The saved annotations changed or are not ready for recovery.");
    }
    pages.put({ ...current, recoveryRequired: false, syncStatus: "pending", serverVersion: Number(serverPage.version), localGeneration: mutation.localGeneration });
    outbox.put(mutation); await transactionToPromise(tx); return mutation;
  }

  async function claimMiniEditorMutation(expected, sending) {
    const db = await open();
    const tx = createTransaction(db, STORES.outbox, "readwrite"), outbox = tx.objectStore(STORES.outbox);
    const current = await requestToPromise(outbox.get(expected.mutationId));
    const matches = current && current.status === "pending" && current.userId === expected.userId &&
      current.entityType === "mini_editor_page" && current.entityKey === expected.entityKey &&
      current.localGeneration === expected.localGeneration && current.operation === expected.operation &&
      Number(current.baseVersion) === Number(expected.baseVersion) &&
      JSON.stringify(current.payload) === JSON.stringify(expected.payload);
    if (matches) outbox.put(sending);
    await transactionToPromise(tx);
    return Boolean(matches);
  }

  async function queueStudyCategoryMutationAtomically(record, proposedMutation, authorizationGeneration, resolution = null) {
    const { userId, categoryId, localGeneration } = record || {};
    if (!userId || !categoryId || !localGeneration || !proposedMutation?.mutationId ||
        proposedMutation.userId !== userId || proposedMutation.entityKey !== categoryId ||
        proposedMutation.entityType !== "study_category") throw new Error("A matching Study Category and mutation are required.");
    const db = await open();
    const tx = createTransaction(db, [STORES.studyCategories, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const categories = tx.objectStore(STORES.studyCategories), outbox = tx.objectStore(STORES.outbox);
    const [current, items] = await Promise.all([
      requestToPromise(categories.get(buildStudyCategoryLocalKey(userId, categoryId))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "study_category", categoryId]))
    ]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (resolution) {
      const ordered = values => [...values].sort((a, b) => String(a.mutationId).localeCompare(String(b.mutationId)));
      if (current?.syncStatus !== "conflict" || JSON.stringify(current) !== JSON.stringify(resolution.record) ||
          JSON.stringify(ordered(items)) !== JSON.stringify(ordered(resolution.items)) || items.some(item => item.status !== "conflict")) {
        abortTransactionOnError(tx, new Error("The Category or its pending work changed; the conflict remains unresolved."));
      }
      for (const item of items) outbox.delete(item.mutationId);
      categories.put({ ...record, localKey: buildStudyCategoryLocalKey(userId, categoryId) });
      outbox.add(proposedMutation);
      await transactionToPromise(tx);
      return proposedMutation;
    }
    const ambiguousCreate = current?.recoveryRequired === true || (proposedMutation.operation === "create" &&
      (Number(current?.serverVersion) > Number(record.serverVersion || 0) || items.some(item =>
      item.operation === "create" && ["pending", "sending"].includes(item.status) &&
      (!item.localGeneration || Number(item.attemptCount) !== 0 || item.status !== "pending"))));
    if (ambiguousCreate) {
      const candidates = items.filter(item => item.operation === "create" &&
        ["pending", "sending"].includes(item.status));
      const originalId = current?.recoveryRequired === true
        ? current.recoveryOriginalMutationId || ""
        : candidates.length === 1 ? candidates[0].mutationId : "";
      categories.put({ ...record, localKey: buildStudyCategoryLocalKey(userId, categoryId),
        syncStatus: "pending", recoveryRequired: true,
        recoveryOriginalMutationId: originalId,
        recoveryAcknowledgedMutationId: current?.recoveryRequired === true
          ? current.recoveryAcknowledgedMutationId || "" : "" });
      await transactionToPromise(tx);
      return { mutationId: "", recoveryRequired: true };
    }
    const reusable = items.find(item => item.status === "pending" && item.localGeneration && Number(item.attemptCount) === 0);
    const mutation = { ...proposedMutation, mutationId: reusable?.mutationId || proposedMutation.mutationId,
      createdAt: reusable?.createdAt || proposedMutation.createdAt, localGeneration };
    categories.put({ ...record, localKey: buildStudyCategoryLocalKey(userId, categoryId) });
    outbox.put(mutation);
    await transactionToPromise(tx);
    return mutation;
  }

  async function applyAuthorizedStudyCategoryConflictResolution(userId, categoryId, authorizationGeneration, expectedRecord, expectedItems, replacement) {
    if (!userId || !categoryId || !Array.isArray(expectedItems) || (replacement &&
        (replacement.userId !== userId || replacement.categoryId !== categoryId))) throw new Error("A matching Category resolution is required.");
    const db = await open(), tx = createTransaction(db, [STORES.studyCategories, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    try {
      const categories = tx.objectStore(STORES.studyCategories), outbox = tx.objectStore(STORES.outbox), key = buildStudyCategoryLocalKey(userId, categoryId);
      const [current, items] = await Promise.all([requestToPromise(categories.get(key)),
        requestToPromise(outbox.index("by_user_entity").getAll([userId, "study_category", categoryId]))]);
      await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration);
      const ordered = values => [...values].sort((a, b) => String(a.mutationId).localeCompare(String(b.mutationId)));
      if (current?.syncStatus !== "conflict" || JSON.stringify(current) !== JSON.stringify(expectedRecord) ||
          JSON.stringify(ordered(items)) !== JSON.stringify(ordered(expectedItems)) || items.some(item => item.status !== "conflict")) {
        throw new Error("The Category or its pending work changed; the conflict remains unresolved.");
      }
      for (const item of items) outbox.delete(item.mutationId);
      if (replacement) categories.put({ ...replacement, localKey: key }); else categories.delete(key);
      await transactionToPromise(tx); return true;
    } catch (error) { abortTransactionOnError(tx, error); }
  }

  async function claimStudyCategoryMutation(expected, sending) {
    const db = await open();
    const tx = createTransaction(db, STORES.outbox, "readwrite"), outbox = tx.objectStore(STORES.outbox);
    const current = await requestToPromise(outbox.get(expected.mutationId));
    const matches = current && current.status === "pending" && current.userId === expected.userId &&
      current.entityType === "study_category" && current.entityKey === expected.entityKey &&
      current.localGeneration === expected.localGeneration && current.operation === expected.operation &&
      Number(current.baseVersion) === Number(expected.baseVersion) && JSON.stringify(current.payload) === JSON.stringify(expected.payload);
    if (matches) outbox.put(sending);
    await transactionToPromise(tx);
    return Boolean(matches);
  }

  async function reconcileStudyCategoryAcknowledgment(mutation, serverRecord) {
    const { userId, entityKey, mutationId } = mutation || {};
    if (!userId || !entityKey || !mutationId || mutation.entityType !== "study_category") throw new Error("Invalid Study Category acknowledgment.");
    const db = await open();
    const tx = createTransaction(db, [STORES.studyCategories, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const categories = tx.objectStore(STORES.studyCategories), outbox = tx.objectStore(STORES.outbox);
    const [current, items] = await Promise.all([
      requestToPromise(categories.get(buildStudyCategoryLocalKey(userId, entityKey))),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "study_category", entityKey]))
    ]);
    const acknowledged = items.find(item => item.mutationId === mutationId);
    if (!await isAuthorizedClaimInTransaction(tx, mutation, acknowledged)) {
      await transactionToPromise(tx); return { applied: false, pending: true, stale: true };
    }
    if (!acknowledged || acknowledged.operation !== mutation.operation ||
        Number(acknowledged.baseVersion) !== Number(mutation.baseVersion) ||
        JSON.stringify(acknowledged.payload) !== JSON.stringify(mutation.payload) ||
        acknowledged.localGeneration !== mutation.localGeneration) {
      tx.abort(); throw new Error("The Study Category mutation changed before acknowledgment.");
    }
    const siblings = items.filter(item => item.mutationId !== mutationId);
    const sameGeneration = current && mutation.localGeneration && current.localGeneration === mutation.localGeneration;
    const legacyMatches = current && !current.localGeneration && !mutation.localGeneration &&
      (mutation.operation === "delete" ? current.deleted === true :
        String(current.category?.name || "") === String(mutation.payload?.name || "") &&
        Number(current.category?.sortOrder ?? 100) === Number(mutation.payload?.sortOrder ?? 100));
    const canApply = current?.recoveryRequired !== true && siblings.length === 0 && (!current || sameGeneration || legacyMatches);
    if (canApply) {
      if (mutation.operation === "delete") categories.delete(buildStudyCategoryLocalKey(userId, entityKey));
      else categories.put({ ...(current || {}), ...serverRecord, userId, categoryId: entityKey,
        localKey: buildStudyCategoryLocalKey(userId, entityKey), syncStatus: "clean", conflictRemote: null, conflictRemoteDeleted: false, deleted: false });
    } else if (current && current.syncStatus !== "conflict") {
      const verifiedRecoveryAck = current.recoveryRequired === true &&
        current.recoveryOriginalMutationId === mutationId && mutation.operation === "create" &&
        serverRecord && String(serverRecord.userId) === String(userId) &&
        String(serverRecord.categoryId) === String(entityKey) && Number(serverRecord.serverVersion) > 0;
      categories.put({ ...current, syncStatus: "pending", ...(verifiedRecoveryAck
        ? { recoveryAcknowledgedMutationId: mutationId } : {}) });
    }
    outbox.delete(mutationId);
    await transactionToPromise(tx);
    return { applied: Boolean(canApply), pending: !canApply };
  }

  async function queueRecoveredStudyCategoryAtomically(userId, categoryId, generation, originalId, serverCategory, mutation, authorizationGeneration) {
    const db = await open();
    const tx = createTransaction(db, [STORES.studyCategories, STORES.outbox, STORES.meta, STORES.profiles], "readwrite");
    const categories = tx.objectStore(STORES.studyCategories), outbox = tx.objectStore(STORES.outbox);
    const key = buildStudyCategoryLocalKey(userId, categoryId);
    const [current, items] = await Promise.all([
      requestToPromise(categories.get(key)),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "study_category", categoryId]))
    ]);
    try { await assertMutationAuthorizationInTransaction(tx, userId, authorizationGeneration); } catch (error) { abortTransactionOnError(tx, error); }
    if (!current || current.recoveryRequired !== true || !originalId ||
        current.recoveryOriginalMutationId !== originalId || current.recoveryAcknowledgedMutationId !== originalId ||
        current.localGeneration !== generation || items.length !== 0 ||
        String(serverCategory?.id || "") !== String(categoryId) || Number(serverCategory.version) < 1 ||
        mutation.userId !== userId || mutation.entityKey !== categoryId || mutation.entityType !== "study_category" ||
        mutation.operation !== "update" || Number(mutation.baseVersion) !== Number(serverCategory.version) ||
        mutation.payload?.name !== current.category?.name ||
        Number(mutation.payload?.sortOrder) !== Number(current.category?.sortOrder)) {
      tx.abort(); throw new Error("The saved Category edit changed or is not ready for recovery.");
    }
    categories.put({ ...current, recoveryRequired: false, syncStatus: "pending",
      baseCategory: serverCategory, baseVersion: Number(serverCategory.version),
      serverVersion: Number(serverCategory.version), localGeneration: mutation.localGeneration });
    outbox.put(mutation);
    await transactionToPromise(tx);
    return mutation;
  }

  async function applyRemoteStudyCategoryAtomically(userId, categoryId, serverRecord) {
    if (!userId || !categoryId || (serverRecord &&
        (String(serverRecord.userId || "") !== String(userId) || String(serverRecord.categoryId || "") !== String(categoryId)))) {
      throw new Error("A matching Study Category owner and ID are required.");
    }
    const db = await open();
    const tx = createTransaction(db, [STORES.studyCategories, STORES.outbox], "readwrite");
    const categories = tx.objectStore(STORES.studyCategories), outbox = tx.objectStore(STORES.outbox);
    const key = buildStudyCategoryLocalKey(userId, categoryId);
    const [current, items] = await Promise.all([
      requestToPromise(categories.get(key)),
      requestToPromise(outbox.index("by_user_entity").getAll([userId, "study_category", categoryId]))
    ]);
    const protectedWork = current?.recoveryRequired === true ||
      ["pending", "sending", "conflict"].includes(current?.syncStatus) ||
      items.some(item => ["pending", "sending", "conflict"].includes(item.status));
    let record = current || null;
    if (!protectedWork) {
      if (serverRecord) {
        record = { ...(current || {}), ...serverRecord, userId, categoryId, localKey: key };
        categories.put(record);
      } else {
        categories.delete(key);
        record = null;
      }
    }
    await transactionToPromise(tx);
    return { applied: !protectedWork, record };
  }

  function buildStudyDraftLocalKey(userId, draftKey) {
    return `${userId}::study_draft::${draftKey}`;
  }

  async function getStudyDraft(userId, draftKey) {
    if (!userId || !draftKey) return null;

    const db = await open();
    const transaction = createTransaction(db, STORES.studyDrafts, "readonly");
    const index = transaction.objectStore(STORES.studyDrafts).index("by_user_draft");
    const result = await requestToPromise(index.get([userId, draftKey]));
    await transactionToPromise(transaction);
    return result || null;
  }

  async function putStudyDraft(draft) {
    if (!draft?.userId || !draft?.draftKey) {
      throw new Error("Cannot store a Study Desk draft without userId and draftKey.");
    }

    const record = {
      ...draft,
      localKey: draft.localKey || buildStudyDraftLocalKey(draft.userId, draft.draftKey)
    };

    return put(STORES.studyDrafts, record);
  }

  async function deleteStudyDraft(userId, draftKey) {
    if (!userId || !draftKey) return;
    return remove(STORES.studyDrafts, buildStudyDraftLocalKey(userId, draftKey));
  }

  async function listStudyDrafts(userId) {
    if (!userId) return [];

    const db = await open();
    const transaction = createTransaction(db, STORES.studyDrafts, "readonly");
    const index = transaction.objectStore(STORES.studyDrafts).index("by_user");
    const results = await requestToPromise(index.getAll(userId));
    await transactionToPromise(transaction);

    return (results || []).sort(
      (a, b) => Number(b.localUpdatedAt || 0) - Number(a.localUpdatedAt || 0)
    );
  }

  function buildStudyLocalKey(userId, studyId) {
    return `${userId}::study::${studyId}`;
  }

  async function getStudy(userId, studyId) {
    if (!userId || !studyId) return null;

    const db = await open();
    const transaction = createTransaction(db, STORES.studies, "readonly");
    const index = transaction.objectStore(STORES.studies).index("by_user_study");
    const result = await requestToPromise(index.get([userId, studyId]));
    await transactionToPromise(transaction);
    return result || null;
  }

  async function putStudy(study) {
    if (!study?.userId || !study?.studyId) {
      throw new Error("Cannot store a Study without userId and studyId.");
    }

    const record = {
      ...study,
      localKey: study.localKey || buildStudyLocalKey(study.userId, study.studyId)
    };

    return put(STORES.studies, record);
  }

  async function deleteStudy(userId, studyId) {
    if (!userId || !studyId) return;
    return remove(STORES.studies, buildStudyLocalKey(userId, studyId));
  }

  async function listStudies(userId) {
    if (!userId) return [];

    const db = await open();
    const transaction = createTransaction(db, STORES.studies, "readonly");
    const index = transaction.objectStore(STORES.studies).index("by_user");
    const results = await requestToPromise(index.getAll(userId));
    await transactionToPromise(transaction);

    return (results || []).sort(
      (a, b) => Number(b.localUpdatedAt || 0) - Number(a.localUpdatedAt || 0)
    );
  }

  function buildStudyCategoryLocalKey(userId, categoryId) {
    return `${userId}::study_category::${categoryId}`;
  }

  async function getStudyCategory(userId, categoryId) {
    if (!userId || !categoryId) return null;

    /*
     * Category records already use a deterministic primary key made from the
     * user ID and Category ID. Reading by that primary key avoids depending
     * on a secondary compound index for an exact single-record lookup.
     */
    return get(
      STORES.studyCategories,
      buildStudyCategoryLocalKey(
        String(userId),
        String(categoryId)
      )
    );
  }

  async function putStudyCategory(category) {
    if (!category?.userId || !category?.categoryId) {
      throw new Error(
        "Cannot store a Study Category without userId and categoryId."
      );
    }

    const record = {
      ...category,
      localKey:
        category.localKey ||
        buildStudyCategoryLocalKey(
          category.userId,
          category.categoryId
        )
    };

    return put(
      STORES.studyCategories,
      record
    );
  }

  async function deleteStudyCategory(userId, categoryId) {
    if (!userId || !categoryId) return;

    return remove(
      STORES.studyCategories,
      buildStudyCategoryLocalKey(
        userId,
        categoryId
      )
    );
  }

  async function listStudyCategories(userId) {
    if (!userId) return [];

    const db = await open();
    const transaction = createTransaction(db,
      STORES.studyCategories,
      "readonly"
    );
    const index = transaction
      .objectStore(STORES.studyCategories)
      .index("by_user");
    const results = await requestToPromise(
      index.getAll(userId)
    );
    await transactionToPromise(transaction);

    return (results || []).sort(
      (a, b) =>
        Number(a.category?.sortOrder ?? 0) -
          Number(b.category?.sortOrder ?? 0) ||
        String(a.category?.name || "").localeCompare(
          String(b.category?.name || "")
        )
    );
  }

  function buildMiniEditorLocalKey(userId, pageKey) {
    return `${userId}::mini_editor_page::${pageKey}`;
  }

  async function getMiniEditorPage(userId, pageKey) {
    if (!userId || !pageKey) return null;

    const db = await open();
    const transaction = createTransaction(db, STORES.miniEditorPages, "readonly");
    const index = transaction.objectStore(STORES.miniEditorPages).index("by_user_page");
    const result = await requestToPromise(index.get([userId, pageKey]));
    await transactionToPromise(transaction);
    return result || null;
  }

  async function getMiniEditorPageByBibleChapter(userId, bibleVersionID, bibleChapterID) {
    if (!userId || !bibleVersionID || !bibleChapterID) return null;

    const db = await open();
    const transaction = createTransaction(db, STORES.miniEditorPages, "readonly");
    const index = transaction.objectStore(STORES.miniEditorPages).index("by_user_bible_chapter");
    const results = await requestToPromise(
      index.getAll([userId, bibleVersionID, bibleChapterID])
    );
    await transactionToPromise(transaction);

    if (!Array.isArray(results) || results.length === 0) {
      return null;
    }

    results.sort((a, b) => Number(b.localUpdatedAt || 0) - Number(a.localUpdatedAt || 0));
    return results[0] || null;
  }

  async function putMiniEditorPage(page) {
    if (!page?.userId || !page?.pageKey) {
      throw new Error("Cannot store mini-editor state without userId and pageKey.");
    }

    const record = {
      ...page,
      localKey: page.localKey || buildMiniEditorLocalKey(page.userId, page.pageKey)
    };

    return put(STORES.miniEditorPages, record);
  }

  async function deleteMiniEditorPage(userId, pageKey) {
    if (!userId || !pageKey) return;
    return remove(STORES.miniEditorPages, buildMiniEditorLocalKey(userId, pageKey));
  }

  async function getOutboxMutation(mutationId) {
    if (!mutationId) return null;
    return get(STORES.outbox, mutationId);
  }

  async function putOutboxMutation(mutation) {
    if (!mutation?.mutationId) {
      throw new Error("Cannot store an outbox mutation without mutationId.");
    }
    return put(STORES.outbox, mutation);
  }

  async function deleteOutboxMutation(mutationId) {
    if (!mutationId) return;
    return remove(STORES.outbox, mutationId);
  }

  async function listOutboxForEntity(userId, entityType, entityKey) {
    const db = await open();
    const transaction = createTransaction(db, STORES.outbox, "readonly");
    const index = transaction.objectStore(STORES.outbox).index("by_user_entity");
    const results = await requestToPromise(index.getAll([userId, entityType, entityKey]));
    await transactionToPromise(transaction);

    return (results || []).sort(
      (a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0)
    );
  }

  async function listOutbox(userId, statuses = ["pending", "sending"]) {
    if (!userId) return [];

    const db = await open();
    const transaction = createTransaction(db, STORES.outbox, "readonly");
    const store = transaction.objectStore(STORES.outbox);
    const results = await requestToPromise(store.getAll());
    await transactionToPromise(transaction);

    const allowed = new Set(statuses || []);

    return (results || [])
      .filter((item) => item.userId === userId && allowed.has(item.status))
      .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  }

  function createStudyConflictError(code, message, studyId) {
    const error = new Error(message);
    error.code = code;
    error.studyId = String(studyId || "");
    return error;
  }

  function requireStudyScope(userId, studyId) {
    const normalizedUserId = String(userId || "");
    const normalizedStudyId = String(studyId || "");

    if (!normalizedUserId || !normalizedStudyId) {
      throw createStudyConflictError(
        "STUDY_SCOPE_INVALID",
        "A Study operation requires a user and Study ID.",
        normalizedStudyId
      );
    }

    return { userId: normalizedUserId, studyId: normalizedStudyId };
  }

  function isStudyConflict(record, outboxItems) {
    return (
      record?.syncStatus === "conflict" ||
      (outboxItems || []).some((item) => item.status === "conflict")
    );
  }

  function buildStudyMutationPayload(study = {}) {
    return {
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
        ? study.linkedScriptures
        : [],
      contentHtml: String(study.contentHtml || ""),
      previewText: String(study.previewText || "")
    };
  }

  function getStudyTransactionStores(includeDrafts = false) {
    return includeDrafts
      ? [STORES.studies, STORES.studyDrafts, STORES.outbox]
      : [STORES.studies, STORES.outbox];
  }

  function getStudyTransactionRequests(transaction, userId, studyId, includeDraft = false) {
    const studies = transaction.objectStore(STORES.studies);
    const outbox = transaction.objectStore(STORES.outbox);
    const requests = {
      record: studies.index("by_user_study").get([userId, studyId]),
      outboxItems: outbox.index("by_user_entity").getAll([userId, "study", studyId])
    };

    if (includeDraft) {
      requests.draft = transaction
        .objectStore(STORES.studyDrafts)
        .index("by_user_draft")
        .get([userId, `study:${studyId}`]);
    }

    return requests;
  }

  async function readStudyConflictBundle(userId, studyId) {
    const scope = requireStudyScope(userId, studyId);
    const db = await open();
    const transaction = createTransaction(db, getStudyTransactionStores(true), "readonly");
    const requests = getStudyTransactionRequests(
      transaction,
      scope.userId,
      scope.studyId,
      true
    );
    const [record, outboxItems, draft] = await Promise.all([
      requestToPromise(requests.record),
      requestToPromise(requests.outboxItems),
      requestToPromise(requests.draft)
    ]);
    await transactionToPromise(transaction);

    const items = (outboxItems || []).sort(
      (a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0)
    );

    return {
      userId: scope.userId,
      studyId: scope.studyId,
      record: record || null,
      outboxItems: items,
      protectedDraft:
        draft?.purpose === "study-conflict-protected" &&
        String(draft.studyId || "") === scope.studyId
          ? draft
          : null,
      hasConflict: isStudyConflict(record, items)
    };
  }

  async function listStudyConflictSummaries(userId) {
    const normalizedUserId = String(userId || "");
    if (!normalizedUserId) return [];

    const db = await open();
    const transaction = createTransaction(db, [STORES.studies, STORES.outbox], "readonly");
    const studiesRequest = transaction
      .objectStore(STORES.studies)
      .index("by_user")
      .getAll(normalizedUserId);
    const conflictsRequest = transaction
      .objectStore(STORES.outbox)
      .index("by_user_status")
      .getAll([normalizedUserId, "conflict"]);
    const [records, mutations] = await Promise.all([
      requestToPromise(studiesRequest),
      requestToPromise(conflictsRequest)
    ]);
    await transactionToPromise(transaction);

    const recordsByStudyId = new Map(
      (records || []).map((record) => [String(record.studyId || ""), record])
    );
    const summaries = new Map();

    (records || [])
      .filter((record) => record?.syncStatus === "conflict")
      .forEach((record) => {
        const studyId = String(record.studyId || "");
        if (studyId) {
          summaries.set(studyId, {
            userId: normalizedUserId,
            studyId,
            record,
            conflictMutations: []
          });
        }
      });

    (mutations || [])
      .filter((mutation) => mutation?.entityType === "study")
      .forEach((mutation) => {
        const studyId = String(mutation.entityKey || "");
        if (!studyId) return;
        const summary = summaries.get(studyId) || {
          userId: normalizedUserId,
          studyId,
          record: recordsByStudyId.get(studyId) || null,
          conflictMutations: []
        };
        summary.conflictMutations.push(mutation);
        summaries.set(studyId, summary);
      });

    return Array.from(summaries.values()).sort(
      (a, b) =>
        Number(b.record?.localUpdatedAt || b.conflictMutations[0]?.updatedAt || 0) -
        Number(a.record?.localUpdatedAt || a.conflictMutations[0]?.updatedAt || 0)
    );
  }

  async function markStudyMutationConflictAtomically(input = {}) {
    const scope = requireStudyScope(input.userId, input.studyId || input.mutation?.entityKey);
    const mutationId = String(input.mutationId || input.mutation?.mutationId || "");
    if (!mutationId) {
      throw createStudyConflictError("STUDY_MUTATION_INVALID", "A mutation ID is required.", scope.studyId);
    }

    const db = await open();
    const transaction = createTransaction(db, getStudyTransactionStores(), "readwrite");
    const requests = getStudyTransactionRequests(transaction, scope.userId, scope.studyId);
    const [record, outboxItems] = await Promise.all([
      requestToPromise(requests.record),
      requestToPromise(requests.outboxItems)
    ]);
    const mutation = (outboxItems || []).find(
      (item) => String(item.mutationId || "") === mutationId
    );

    if (!mutation || mutation.userId !== scope.userId || mutation.entityType !== "study" ||
      String(mutation.entityKey || "") !== scope.studyId) {
      transaction.abort();
      throw createStudyConflictError("STUDY_MUTATION_NOT_FOUND", "The Study mutation is no longer available.", scope.studyId);
    }

    const timestamp = Number(input.updatedAt) || Date.now();
    transaction.objectStore(STORES.outbox).put({
      ...mutation,
      status: "conflict",
      updatedAt: timestamp,
      lastError: String(input.message || "A newer server version exists.")
    });

    let updatedRecord = null;
    if (record) {
      updatedRecord = {
        ...record,
        localKey:
          record.localKey ||
          buildStudyLocalKey(scope.userId, scope.studyId),
        syncStatus: "conflict",
        conflictRemote: input.latestStudy ? input.latestStudy : null,
        localUpdatedAt: timestamp
      };
      transaction.objectStore(STORES.studies).put(updatedRecord);
    }

    await transactionToPromise(transaction);
    return { record: updatedRecord, mutationId, outboxConflictOnly: !updatedRecord };
  }

  async function saveStudyConflictProtectedDraftAtomically(input = {}) {
    const scope = requireStudyScope(input.userId, input.studyId);
    const draftKey = String(input.draftKey || `study:${scope.studyId}`);
    if (draftKey !== `study:${scope.studyId}`) {
      throw createStudyConflictError("STUDY_DRAFT_INVALID", "A matching Study draft key is required.", scope.studyId);
    }

    const db = await open();
    const transaction = createTransaction(db, getStudyTransactionStores(true), "readwrite");
    const requests = getStudyTransactionRequests(transaction, scope.userId, scope.studyId, true);
    const [record, outboxItems, existingDraft] = await Promise.all([
      requestToPromise(requests.record),
      requestToPromise(requests.outboxItems),
      requestToPromise(requests.draft)
    ]);

    /* A verified server-authoritative case may exist without a local Study
     * row (for example after a remote deletion). The caller may opt in only
     * after validating the owner and Study identity against that server case.
     */
    if (!isStudyConflict(record, outboxItems || []) && input.allowDurableServerConflict !== true) {
      transaction.abort();
      throw createStudyConflictError("STUDY_CONFLICT_STALE", "This Study no longer has an unresolved synchronization conflict.", scope.studyId);
    }

    const expectedDraftId = String(input.expectedDraftId || "");
    const expectedDraftRevision = input.expectedDraftRevision;
    const protectedDraftId = String(input.protectedDraftId || "");
    const conflictCaseId = String(input.conflictCaseId || "");

    if (existingDraft) {
      if (
        !expectedDraftId ||
        String(existingDraft.protectedDraftId || "") !== expectedDraftId ||
        !Number.isInteger(Number(expectedDraftRevision)) ||
        Number(existingDraft.draftRevision) !== Number(expectedDraftRevision) ||
        String(existingDraft.conflictCaseId || "") !== conflictCaseId
      ) {
        transaction.abort();
        throw createStudyConflictError(
          "STUDY_PROTECTED_DRAFT_STALE",
          "This protected draft changed on this device. Reopen it before updating it.",
          scope.studyId
        );
      }
    } else if (!protectedDraftId) {
      transaction.abort();
      throw createStudyConflictError(
        "STUDY_PROTECTED_DRAFT_INVALID",
        "A protected draft identity is required.",
        scope.studyId
      );
    }

    const timestamp = Number(input.updatedAt) || Date.now();
    const draft = {
      ...(existingDraft || {}),
      userId: scope.userId,
      deviceId: String(input.deviceId || existingDraft?.deviceId || ""),
      draftKey,
      studyId: scope.studyId,
      localKey: buildStudyDraftLocalKey(scope.userId, draftKey),
      protectedDraftId: existingDraft?.protectedDraftId || protectedDraftId,
      draftRevision: Number(existingDraft?.draftRevision || 0) + 1,
      conflictCaseId,
      baseVersion: Number.isInteger(Number(input.conflictBaseVersion))
        ? Number(input.conflictBaseVersion)
        : null,
      data: input.data || {},
      purpose: "study-conflict-protected",
      conflictBaseVersion: Number.isInteger(Number(input.conflictBaseVersion))
        ? Number(input.conflictBaseVersion)
        : null,
      protectedAt: timestamp,
      createdAt: Number(existingDraft?.createdAt) || timestamp,
      localUpdatedAt: timestamp,
      syncStatus: "local-draft"
    };
    transaction.objectStore(STORES.studyDrafts).put(draft);
    await transactionToPromise(transaction);
    return draft;
  }

  async function saveStudyNewerVersionProtectedDraftAtomically(input = {}) {
    const scope = requireStudyScope(input.userId, input.studyId);
    const draftKey = `study-newer-version:${scope.studyId}`;
    if (String(input.draftKey || draftKey) !== draftKey) {
      throw createStudyConflictError("STUDY_DRAFT_INVALID", "A matching newer-version draft key is required.", scope.studyId);
    }
    const db = await open();
    const transaction = createTransaction(db, STORES.studyDrafts, "readwrite");
    const store = transaction.objectStore(STORES.studyDrafts);
    const existing = await requestToPromise(
      store.index("by_user_draft").get([scope.userId, draftKey])
    );
    const expectedDraftId = String(input.expectedDraftId || "");
    if (existing && (
      !expectedDraftId ||
      String(existing.protectedDraftId || "") !== expectedDraftId ||
      Number(existing.draftRevision) !== Number(input.expectedDraftRevision)
    )) {
      transaction.abort();
      throw createStudyConflictError("STUDY_NEWER_VERSION_DRAFT_STALE", "This local-only draft changed in another tab. It was not replaced.", scope.studyId);
    }
    const protectedDraftId = String(existing?.protectedDraftId || input.protectedDraftId || "");
    if (!protectedDraftId) {
      transaction.abort();
      throw createStudyConflictError("STUDY_NEWER_VERSION_DRAFT_INVALID", "A local-only draft identity is required.", scope.studyId);
    }
    const timestamp = Number(input.updatedAt) || Date.now();
    const draft = {
      ...(existing || {}),
      userId: scope.userId,
      deviceId: String(input.deviceId || existing?.deviceId || ""),
      draftKey,
      studyId: scope.studyId,
      localKey: buildStudyDraftLocalKey(scope.userId, draftKey),
      protectedDraftId,
      draftRevision: Number(existing?.draftRevision || 0) + 1,
      baseVersion: Number.isInteger(Number(input.baseVersion)) ? Number(input.baseVersion) : null,
      data: input.data || {},
      purpose: "study-newer-version-protected",
      protectedAt: timestamp,
      createdAt: Number(existing?.createdAt) || timestamp,
      localUpdatedAt: timestamp,
      syncStatus: "local-draft"
    };
    store.put(draft);
    await transactionToPromise(transaction);
    return draft;
  }

  async function discardOrdinaryStudyDraftAtomically(userId, draftKey) {
    const normalizedUserId = String(userId || "");
    const normalizedDraftKey = String(draftKey || "");
    if (!normalizedUserId || !normalizedDraftKey) return false;

    const db = await open();
    const transaction = createTransaction(db, STORES.studyDrafts, "readwrite");
    const store = transaction.objectStore(STORES.studyDrafts);
    const existing = await requestToPromise(
      store.index("by_user_draft").get([normalizedUserId, normalizedDraftKey])
    );

    if (existing?.purpose === "study-conflict-protected") {
      transaction.abort();
      throw createStudyConflictError(
        "STUDY_PROTECTED_DRAFT_CANNOT_DISCARD",
        "A protected Study conflict draft cannot be discarded by ordinary navigation.",
        existing.studyId
      );
    }

    if (existing) {
      store.delete(existing.localKey);
    }
    await transactionToPromise(transaction);
    return Boolean(existing);
  }

  async function queueStudyMutationIfNoConflictAtomically(input = {}) {
    const scope = requireStudyScope(input.userId, input.studyId || input.record?.studyId);
    const operation = String(input.operation || "update");
    const suppliedRecord = input.record;
    if (!suppliedRecord || String(suppliedRecord.studyId || "") !== scope.studyId) {
      throw createStudyConflictError("STUDY_RECORD_INVALID", "A matching Study record is required.", scope.studyId);
    }

    const db = await open();
    const transaction = createTransaction(db, [...getStudyTransactionStores(), STORES.meta, STORES.profiles], "readwrite");
    const requests = getStudyTransactionRequests(transaction, scope.userId, scope.studyId);
    const [current, outboxItems] = await Promise.all([
      requestToPromise(requests.record),
      requestToPromise(requests.outboxItems)
    ]);
    try { await assertMutationAuthorizationInTransaction(transaction, scope.userId, input.authorizationGeneration); } catch (error) { abortTransactionOnError(transaction, error); }

    if (!current && operation !== "create") {
      transaction.abort();
      throw createStudyConflictError("STUDY_NOT_FOUND", "This Study is not available in the local cache.", scope.studyId);
    }
    if (operation === "create" && !current && outboxItems.length) {
      transaction.abort();
      throw createStudyConflictError("STUDY_MUTATION_EXISTS", "This Study has existing local synchronization work.", scope.studyId);
    }
    if (operation === "create" && !input.allowExistingCreate && current) {
      transaction.abort();
      throw createStudyConflictError("STUDY_ALREADY_EXISTS", "This Study already exists on this device.", scope.studyId);
    }
    if (isStudyConflict(current, outboxItems || [])) {
      transaction.abort();
      throw createStudyConflictError(
        operation === "delete" ? "STUDY_DELETE_CONFLICT_OPEN" : "STUDY_CONFLICT_OPEN",
        "This Study has an unresolved synchronization conflict that must be resolved first.",
        scope.studyId
      );
    }

    const timestamp = Number(input.updatedAt) || Date.now();
    const record = {
      ...suppliedRecord,
      userId: scope.userId,
      studyId: scope.studyId,
      localKey: buildStudyLocalKey(scope.userId, scope.studyId),
      localUpdatedAt: timestamp,
      ...(current?.studyRecovery ? { studyRecovery: current.studyRecovery, recoveryRequired: true } : {})
    };
    const creates = (outboxItems || []).filter(item => item.operation === "create" && ["pending", "sending"].includes(item.status));
    const ambiguous = current?.recoveryRequired === true || (operation === "create" &&
      (Number(current?.serverVersion) > Number(suppliedRecord.serverVersion || 0) || creates.some(item =>
        !item.localGeneration || Number(item.attemptCount) !== 0 || item.status !== "pending")));
    if (ambiguous) {
      const originalId = current.recoveryRequired ? current.recoveryOriginalMutationId || "" : creates.length === 1 ? creates[0].mutationId : "";
      const retained = { ...record, syncStatus: "pending", recoveryRequired: true, recoveryOriginalMutationId: originalId,
        recoveryAcknowledgedMutationId: current.recoveryRequired ? current.recoveryAcknowledgedMutationId || "" : "" };
      transaction.objectStore(STORES.studies).put(retained);
      await transactionToPromise(transaction);
      return { record: retained, mutation: { mutationId: "" }, recoveryRequired: true };
    }
    const existingMutation = (outboxItems || []).find(item => item.status === "pending" && item.localGeneration && Number(item.attemptCount) === 0);
    const mutation = {
      ...(existingMutation || {}),
      ...(input.mutation || {}),
      mutationId: existingMutation?.mutationId || input.mutation?.mutationId,
      userId: scope.userId,
      entityType: "study",
      entityKey: scope.studyId,
      operation,
      localGeneration: record.localGeneration,
      status: "pending",
      createdAt: Number(existingMutation?.createdAt) || timestamp,
      updatedAt: timestamp,
      lastError: ""
    };
    if (!mutation.mutationId) {
      transaction.abort();
      throw createStudyConflictError("STUDY_MUTATION_INVALID", "A mutation ID is required.", scope.studyId);
    }

    transaction.objectStore(STORES.studies).put(record);
    transaction.objectStore(STORES.outbox).put(mutation);
    await transactionToPromise(transaction);
    return { record, mutation };
  }

  async function claimStudyMutation(expected, sending) {
    const db = await open(), tx = createTransaction(db, STORES.outbox, "readwrite"), outbox = tx.objectStore(STORES.outbox);
    const current = await requestToPromise(outbox.get(expected.mutationId));
    const matches = current && current.status === "pending" && current.userId === expected.userId && current.entityType === "study" &&
      current.entityKey === expected.entityKey && current.localGeneration === expected.localGeneration && current.operation === expected.operation &&
      Number(current.baseVersion) === Number(expected.baseVersion) && JSON.stringify(current.payload) === JSON.stringify(expected.payload);
    if (matches) outbox.put(sending); await transactionToPromise(tx); return Boolean(matches);
  }

  async function reconcileStudyAcknowledgment(mutation, serverRecord) {
    const { userId, entityKey, mutationId } = mutation || {};
    const scope = requireStudyScope(userId, entityKey), db = await open();
    const tx = createTransaction(db, [...getStudyTransactionStores(), STORES.meta, STORES.profiles], "readwrite"), requests = getStudyTransactionRequests(tx, userId, entityKey);
    const [current, items] = await Promise.all([requestToPromise(requests.record), requestToPromise(requests.outboxItems)]);
    const acknowledged = items.find(item => item.mutationId === mutationId);
    if (!await isAuthorizedClaimInTransaction(tx, mutation, acknowledged)) {
      await transactionToPromise(tx); return { applied: false, pending: true, stale: true };
    }
    if (!acknowledged || acknowledged.operation !== mutation.operation || Number(acknowledged.baseVersion) !== Number(mutation.baseVersion) ||
        JSON.stringify(acknowledged.payload) !== JSON.stringify(mutation.payload) || acknowledged.localGeneration !== mutation.localGeneration) {
      tx.abort(); throw new Error("The Study mutation changed before acknowledgment.");
    }
    const siblings = items.filter(item => item.mutationId !== mutationId);
    const same = current && mutation.localGeneration && current.localGeneration === mutation.localGeneration;
    const legacyPayload = mutation.payload || {}, localPayload = buildStudyMutationPayload(current?.study || {});
    const legacyMatches = current && !current.localGeneration && !mutation.localGeneration &&
      (mutation.operation === "delete" ? current.deleted === true :
        Object.keys(localPayload).every(key => JSON.stringify(localPayload[key]) === JSON.stringify(legacyPayload[key])));
    const canApply = current?.recoveryRequired !== true && siblings.length === 0 && (same || legacyMatches);
    const studies = tx.objectStore(STORES.studies);
    if (canApply) {
      if (mutation.operation === "delete") studies.delete(buildStudyLocalKey(scope.userId, scope.studyId));
      else studies.put({ ...current, ...serverRecord, localKey: buildStudyLocalKey(scope.userId, scope.studyId), syncStatus: "clean" });
    } else if (current) {
      const confirmed = current.recoveryRequired && current.recoveryOriginalMutationId === mutationId && mutation.operation === "create" &&
        serverRecord && String(serverRecord.userId) === userId && String(serverRecord.studyId) === entityKey && Number(serverRecord.serverVersion) > 0;
      const uncertainLegacy = !mutation.localGeneration && !legacyMatches;
      const recovery = current.studyRecovery || (uncertainLegacy ? {
        ownerId: userId, studyId: entityKey, reason: "legacy_acknowledgment_unmatched",
        firstRequiredAt: Date.now(), acknowledgedMutationId: mutationId
      } : null);
      studies.put({ ...current, syncStatus: current.syncStatus === "conflict" ? "conflict" : "pending", ...(recovery ? { recoveryRequired: true, studyRecovery: recovery } : {}),
        ...(confirmed ? { recoveryAcknowledgedMutationId: mutationId } : {}) });
    }
    tx.objectStore(STORES.outbox).delete(mutationId); await transactionToPromise(tx);
    return { applied: Boolean(canApply), pending: !canApply };
  }

  async function applyRemoteStudyAtomically(userId, studyId, record) {
    const scope = requireStudyScope(userId, studyId);
    if (record && (String(record.userId || "") !== scope.userId || String(record.studyId || "") !== scope.studyId)) throw new Error("A matching Study owner and ID are required.");
    const db = await open(), tx = createTransaction(db, getStudyTransactionStores(), "readwrite"), requests = getStudyTransactionRequests(tx, scope.userId, scope.studyId);
    const [current, items] = await Promise.all([requestToPromise(requests.record), requestToPromise(requests.outboxItems)]);
    if ((current && (String(current.userId || "") !== scope.userId || String(current.studyId || "") !== scope.studyId ||
        (current.study?.userId && String(current.study.userId) !== scope.userId) ||
        (current.study?.id && String(current.study.id) !== scope.studyId))) ||
        current?.recoveryRequired || ["pending", "sending", "conflict"].includes(current?.syncStatus) ||
        items.some(item => ["pending", "sending", "conflict"].includes(item.status))) {
      await transactionToPromise(tx); return { applied: false, record: current };
    }
    const studies = tx.objectStore(STORES.studies), key = buildStudyLocalKey(scope.userId, scope.studyId);
    if (record) studies.put({ ...record, localKey: key }); else studies.delete(key);
    await transactionToPromise(tx); return { applied: true, record };
  }

  async function resolveStudyConflictAtomically(input = {}) {
    const scope = requireStudyScope(input.userId, input.studyId);
    const resolution = String(input.resolution || "");
    const db = await open();
    const transaction = createTransaction(db, [...getStudyTransactionStores(true), STORES.meta, STORES.profiles], "readwrite");
    const requests = getStudyTransactionRequests(transaction, scope.userId, scope.studyId, true);
    const [current, outboxItems, protectedDraft] = await Promise.all([
      requestToPromise(requests.record),
      requestToPromise(requests.outboxItems),
      requestToPromise(requests.draft)
    ]);
    try { await assertMutationAuthorizationInTransaction(transaction, scope.userId, input.authorizationGeneration); } catch (error) { abortTransactionOnError(transaction, error); }

    if (!current || !isStudyConflict(current, outboxItems || [])) {
      transaction.abort();
      throw createStudyConflictError("STUDY_CONFLICT_NOT_FOUND", "This Study does not currently have a synchronization conflict.", scope.studyId);
    }
    if (protectedDraft?.purpose === "study-conflict-protected") {
      transaction.abort();
      throw createStudyConflictError("STUDY_PROTECTED_DRAFT_PENDING", "A newer protected Study draft must be handled before this conflict can be resolved.", scope.studyId);
    }

    const remote = current.conflictRemote || null;
    const remoteVersion = Number(remote?.version) || 0;
    if (!remote?.id || String(remote.id) !== scope.studyId || remoteVersion < 1) {
      transaction.abort();
      throw createStudyConflictError("STUDY_CONFLICT_REMOTE_UNAVAILABLE", "The newer synchronized Study version is not available.", scope.studyId);
    }
    if (resolution === "keep-delete" && current.deleted !== true) {
      transaction.abort();
      throw createStudyConflictError("STUDY_DELETE_CONFLICT_NOT_FOUND", "This Study does not currently have a delete conflict.", scope.studyId);
    }

    const timestamp = Number(input.updatedAt) || Date.now();
    const studies = transaction.objectStore(STORES.studies);
    const outbox = transaction.objectStore(STORES.outbox);
    (outboxItems || []).forEach((item) => outbox.delete(item.mutationId));

    let record;
    let mutation = null;
    if (resolution === "use-synced") {
      record = {
        ...current,
        userId: scope.userId,
        studyId: scope.studyId,
        study: remote,
        baseStudy: remote,
        baseVersion: remoteVersion,
        serverVersion: remoteVersion,
        serverUpdatedAt: remote.updatedAt || null,
        localUpdatedAt: timestamp,
        syncStatus: "clean",
        conflictRemote: null,
        deleted: false
      };
    } else if (resolution === "keep-device" || resolution === "keep-delete") {
      const deleted = resolution === "keep-delete";
      const localStudy = deleted ? remote : current.study;
      if (!localStudy?.id || String(localStudy.id) !== scope.studyId) {
        transaction.abort();
        throw createStudyConflictError("STUDY_LOCAL_VERSION_UNAVAILABLE", "The local Study version is not available.", scope.studyId);
      }
      const rebasedStudy = {
        ...localStudy,
        id: scope.studyId,
        version: remoteVersion,
        updatedAt: new Date().toISOString()
      };
      record = {
        ...current,
        userId: scope.userId,
        studyId: scope.studyId,
        study: rebasedStudy,
        baseStudy: remote,
        baseVersion: remoteVersion,
        serverVersion: remoteVersion,
        serverUpdatedAt: remote.updatedAt || null,
        localUpdatedAt: timestamp,
        syncStatus: "pending",
        conflictRemote: null,
        deleted
      };
      mutation = {
        ...(input.mutation || {}),
        mutationId: input.mutation?.mutationId,
        userId: scope.userId,
        entityType: "study",
        entityKey: scope.studyId,
        operation: deleted ? "delete" : "update",
        baseVersion: remoteVersion,
        deviceId: String(input.deviceId || input.mutation?.deviceId || ""),
        payload: input.mutation?.payload || buildStudyMutationPayload(rebasedStudy),
        status: "pending",
        createdAt: timestamp,
        updatedAt: timestamp,
        lastError: ""
      };
      if (!mutation.mutationId) {
        transaction.abort();
        throw createStudyConflictError("STUDY_MUTATION_INVALID", "A mutation ID is required.", scope.studyId);
      }
    } else {
      transaction.abort();
      throw createStudyConflictError("STUDY_RESOLUTION_INVALID", "This Study conflict resolution is not supported.", scope.studyId);
    }

    studies.put({ ...record, localKey: buildStudyLocalKey(scope.userId, scope.studyId) });
    if (mutation) outbox.put(mutation);
    await transactionToPromise(transaction);
    return { record, mutation, remote };
  }

  async function resetSendingMutations(userId) {
    const items = await listOutbox(userId, ["sending"]);

    for (const item of items) {
      await putOutboxMutation({
        ...item,
        status: "pending",
        updatedAt: Date.now()
      });
    }
  }

  return Object.freeze({
    DB_NAME,
    DB_VERSION,
    getAvailability: () => ({ ...availability }),
    reportStorageFailure,
    exportEmergencySnapshot,
    preserveEmergencySnapshot,
    hasEmergencySnapshots,
    readEmergencySnapshot,
    accessEmergencySnapshot,
    STORES,
    open,
    getMeta,
    setMeta,
    getProfile,
    putProfile,
    getAuthorizationGeneration,
    getTrustedOfflineAuthorization,
    getAuthorizationContext,
    updateAuthorizationState,
    queueAuthorizedMyNotesGroupDeletion,
    getAuthorizedMyNotesEditorContext,
    reconcileAuthorizedMyNotesGroupDeletion,
    listAuthorizedGroupedDeletionEdits,
    queueAuthorizedGroupedDeletionRecovery,
    queueAuthorizedGroupedRecordRecovery,
    markAuthorizedMyNotesGroupConflict,
    claimAuthorizedMutation,
    returnAuthorizedClaimToPending,
    markAuthorizedClaimConflict,
    recoverAbandonedAuthorizedClaims,
    applyAuthorizedRemoteEntity,
    setAuthorizedSyncCursor,
    getQuillNote,
    getQuillNoteByBibleChapter,
    putQuillNote,
    deleteQuillNote,
    queueQuillMutationAtomically,
    discardUnsubmittedQuillNote,
    reconcileQuillAcknowledgment,
    applyRemoteQuillNoteAtomically,
    queueRecoveredQuillNoteAtomically,
    claimQuillMutation,
    queueMiniEditorMutationAtomically,
    discardUnsubmittedMiniEditorPage,
    reconcileMiniEditorAcknowledgment,
    applyRemoteMiniEditorAtomically,
    queueRecoveredMiniEditorAtomically,
    claimMiniEditorMutation,
    queueStudyCategoryMutationAtomically,
    applyAuthorizedStudyCategoryConflictResolution,
    claimStudyCategoryMutation,
    reconcileStudyCategoryAcknowledgment,
    queueRecoveredStudyCategoryAtomically,
    applyRemoteStudyCategoryAtomically,
    getStudyDraft,
    putStudyDraft,
    deleteStudyDraft,
    listStudyDrafts,
    getStudy,
    putStudy,
    deleteStudy,
    listStudies,
    getStudyCategory,
    putStudyCategory,
    deleteStudyCategory,
    listStudyCategories,
    getMiniEditorPage,
    getMiniEditorPageByBibleChapter,
    putMiniEditorPage,
    deleteMiniEditorPage,
    getOutboxMutation,
    putOutboxMutation,
    deleteOutboxMutation,
    listOutboxForEntity,
    listOutbox,
    readStudyConflictBundle,
    listStudyConflictSummaries,
    markStudyMutationConflictAtomically,
    saveStudyConflictProtectedDraftAtomically,
    saveStudyNewerVersionProtectedDraftAtomically,
    discardOrdinaryStudyDraftAtomically,
    queueStudyMutationIfNoConflictAtomically,
    claimStudyMutation,
    reconcileStudyAcknowledgment,
    applyRemoteStudyAtomically,
    resolveStudyConflictAtomically,
    resetSendingMutations,
    buildQuillLocalKey,
    buildStudyDraftLocalKey,
    buildStudyLocalKey,
    buildStudyCategoryLocalKey,
    buildMiniEditorLocalKey
  });
})();
