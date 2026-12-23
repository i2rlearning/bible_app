"use strict";

/*
 * Project file: js/study-desk.js
 *
 * Purpose:
 * Controls the Study Desk workspace for creating, editing, organizing,
 * previewing, and saving personal Bible studies.
 *
 * What this file does:
 * - Loads and saves studies, categories, keywords, and Scripture references.
 * - Manages the Study Desk Quill editor and preview.
 * - Preserves the existing server Save and version/conflict behavior.
 * - Debounces unsaved Study Desk changes into UserOfflineDB as a local draft.
 * - Clears a local draft after a successful server Save or explicit discard.
 * - Reacts to the shared authentication state and keeps private Study Desk
 *   content hidden unless an authenticated online session is available.
 */

(function () {
  const MANAGE_CATEGORY_VALUE = "__manage_categories__";

  const state = {
    studies: [],
    categories: [],
    categorySyncRecords: [],
    availableTags: [],
    activeStudyId: null,
    activeStudyVersion: null,
    remoteStudy: null,
    referencedScripturesStale: false,
    referencedScripturesRemoteStudy: null,
    referencedScripturesDirty: false,
    selectedTags: [],
    linkedScriptures: [],  // This is referred to "Referenced Scriptures" section shown in the Study Desk UI.
    relatedScriptures: [],
    relatedScripturesKey: "",
    relatedScripturesError: "",
    isLoadingRelatedScriptures: false,
    relatedScripturesExpanded: false,
    previewRelatedScripturesExpanded: false,
    studyScriptureTab: "referenced",
    previewScriptureTab: "referenced",
    editingScriptureIndex: null,
    filter: "all",
    lastCategoryId: "",
    managedCategoryId: "",
    managedTagId: "",
    newTagColor: "",
    managedTagScriptures: [],
    managedTagScripturesTagId: "",
    editingManagedTagScriptureId: "",
    isLoadingManagedTagScriptures: false,
    isMutatingManagedTagScripture: false,
    keywordDataStale: false,
    managedTagConflictId: "",
    managedTagScriptureFeedback: null,
    tagManagerTab: "study",
    tagManagerSearch: "",
    isCreatingManagedTag: false,
    quill: null,
    isPreview: false,
    hasLoaded: false,
    isApplying: false,
    hasUnsavedChanges: false,
    localDraftKey: "",
    persistedStudyConflict: null,
    protectedStudyDraft: null,
    retainedProtectedStudyDraft: null,
    newerVersionProtectedDraft: null,
    protectedStudyDraftError: "",
    protectedStudyDraftReviewMessage: "",
    editorStudySource: null,
    durableConflictCases: new Map(),
    activeDurableConflictCaseId: "",
    caseStateRecovery: null,
    isResolvingDurableConflict: false,
    durableConflictOperationRecoveries: new Map(),
    loadedStudyUserId: "",
    deleteConflictStudyIds: new Set(),
    editorGeneration: 0,
    studyLoadGeneration: 0,
    isSaving: false,
    syncPollTimer: null
  };

  const MANAGER_COLORS = [
    { label: "Blue", value: "#dbeafe" },
    { label: "Green", value: "#dcfce7" },
    { label: "Purple", value: "#ede9fe" },
    { label: "Gold", value: "#fef3c7" },
    { label: "Rose", value: "#fce7f3" },
    { label: "Teal", value: "#ccfbf1" },
    { label: "Red", value: "#fee2e2" },
    { label: "Gray", value: "#e5e7eb" }
  ];

  const PREFERENCES_STORAGE_KEY = "branchOfIsraelPreferences";
  const DEFAULT_BIBLE_ID = "bba9f40183526463-01";
  const DEFAULT_BIBLE_ABBR = "BSB";
  const STUDY_SYNC_CHANNEL_NAME = "branch-of-israel-study-sync-v1";
  const STUDY_SYNC_STORAGE_KEY = "branchOfIsraelStudySync";
  const STUDY_SYNC_POLL_MS = 15000;
  const LOCAL_STUDY_AUTOSAVE_DELAY_MS = 800;
  const STUDY_TOOLBAR_FIT_MARGIN = 8;
  const STUDY_TOOLBAR_RESTORE_MARGIN = 24;
  const PREVIEW_SCRIPTURE_COLUMN_BASE_WIDTH = 310;
  const PREVIEW_SCRIPTURE_COLUMN_MAX_WIDTH = 390;
  const PREVIEW_SCRIPTURE_COLUMN_FIT_MARGIN = 4;
  const linkedScripturePreviewCache = new Map();
  const linkedScriptureBookCache = new Map();
  let activeScripturePopupAnchor = null;
  let relatedScriptureLoadToken = 0;
  let managedTagScriptureLoadToken = 0;
  let managedTagScriptureDrag = null;
  let managedTagScriptureReorderQueue = Promise.resolve();
  let managedTagAutoSaveTimer = null;
  let managedTagAutoSaveVersion = 0;
  let localStudyAutoSaveTimer = null;
  let localStudyAutoSaveGeneration = 0;
  let localStudySaveQueue = Promise.resolve();
  let managedTagAutoSaveQueue = Promise.resolve();
  let managedTagPendingSave = null;
  let studySyncChannel = null;
  let studyToolbarFitController = null;
  let keywordManagerFitController = null;
  let previewReferencedFitController = null;
  let lastQuillSelection = null;
  let lastStudyConflictDialogKey = "";
  const durableConflictRecoveryPromises = new Map();

  const els = {};
  let statusClearTimer = null;
  let referencedScriptureFeedbackTimer = null;

  function byId(id) {
    return document.getElementById(id);
  }

  // Shared responsive-fit logic lives in js/ui-fit-controller.js.
  // Keep the component-specific mode definitions in this file.
  const createResponsiveFitController =
    window.UIFitController?.createResponsiveFitController || (() => null);
  const measureNaturalWidth =
    window.UIFitController?.measureNaturalWidth || ((element) => Number(element?.scrollWidth) || 0);

  function cacheElements() {
    els.authMessage = byId("study-auth-message");
    els.app = byId("study-app");
    els.search = byId("study-search");
    els.filterTabs = byId("study-filter-tabs");
    els.list = byId("study-list");
    els.listStatus = byId("study-list-status");
    els.newButton = byId("new-study-button");
    els.form = byId("study-form");
    els.preview = byId("study-preview");
    els.modeLabel = byId("study-mode-label");
    els.editorTitle = byId("study-editor-title");
    els.status = byId("study-status");
    els.saveState = byId("study-save-state");
    els.wordCount = byId("study-word-count");
    els.previewButton = byId("study-preview-button");
    els.editButton = byId("study-edit-button");
    els.saveButton = byId("save-study-button");
    els.deleteButton = byId("delete-study-button");
    els.title = byId("study-title");
    els.speaker = byId("study-speaker");
    els.location = byId("study-location");
    els.date = byId("study-date");
    els.category = byId("study-category");
    els.scriptureReference = byId("scripture-reference-input");
    els.scriptureNote = byId("scripture-note-input");
    els.addScripture = byId("add-scripture-button");
    els.scriptureList = byId("linked-scripture-list");
    els.scriptureCount = byId("linked-scripture-count");
    els.tagInput = byId("tag-input");
    els.tagOptions = byId("study-tag-options");
    els.addTag = byId("add-tag-button");
    els.tagList = byId("tag-list");
    els.tagCount = byId("tag-count");
    els.previewType = byId("preview-type");
    els.previewDate = byId("preview-date");
    els.previewSpeaker = byId("preview-speaker");
    els.previewLocation = byId("preview-location");
    els.previewTitle = byId("preview-title");
    els.previewTags = byId("preview-tags");
    els.previewContent = byId("preview-content");
    els.previewLinkedScriptures = byId("preview-linked-scriptures");
    els.categoryModal = byId("category-manager-modal");
    els.categoryList = byId("category-manager-list");
    els.closeCategoryManager = byId("close-category-manager");
    els.newCategoryName = byId("new-category-name");
    els.addCategory = byId("add-category-button");
    els.categoryEditor = byId("category-manager-editor");
    els.manageTags = byId("manage-tags-button");
    els.tagManagerModal = byId("tag-manager-modal");
    els.tagManagerList = byId("tag-manager-list");
    els.closeTagManager = byId("close-tag-manager");
    els.newTagName = byId("new-tag-name");
    els.newTagColorPicker = byId("new-tag-color-picker");
    els.newTagCustomColor = byId("new-tag-custom-color");
    els.addManagedTag = byId("add-managed-tag-button");
    els.tagManagerEditor = byId("tag-manager-editor");
  }

  function setStatus(message, type, autoClearMs) {
    if (!els.status) return;

    if (state.caseStateRecovery && !state.caseStateRecovery.ready) {
      renderCaseStateRecoveryNotice();
      return;
    }

    if (statusClearTimer) {
      clearTimeout(statusClearTimer);
      statusClearTimer = null;
    }

    // A whole-study conflict is the most important status on the page. Keep it
    // visible until the user explicitly loads the newer version.
    if (state.remoteStudy && !state.remoteStudy.deleted) {
      renderStudyConflictNotice("another window or device");
      return;
    }

    const finalMessage = message || "";
    const finalType = type || "";

    els.status.classList.remove("is-conflict");
    els.status.textContent = finalMessage;
    els.status.classList.toggle("is-error", finalType === "error");
    els.status.classList.toggle("is-success", finalType === "success");

    const shouldAutoClear = typeof autoClearMs === "number"
      ? autoClearMs > 0
      : finalType === "success";

    if (finalMessage && shouldAutoClear) {
      const delay = typeof autoClearMs === "number" ? autoClearMs : 4000;

      statusClearTimer = window.setTimeout(() => {
        if (els.status && els.status.textContent === finalMessage) {
          setStatus("", "");
        }
      }, delay);
    }
  }

  function updateStudyActionAvailability() {
    if (!els.saveButton || !els.deleteButton) return;

    const blockedByRemoteChange = Boolean(state.remoteStudy || state.caseStateRecovery);
    const blockedByPersistedConflict = Boolean(
      state.persistedStudyConflict
    );
    const blockedByDurableConflict = Boolean(getActiveDurableConflictCase());
    const protectingConflictDraft =
      blockedByPersistedConflict || blockedByDurableConflict;
    const canUpdateProtectedDraft = canUpdateActiveProtectedDraft();
    const blockedByReferencedRefresh = Boolean(state.referencedScripturesStale);
    const activeVersion = Number(state.activeStudyVersion);
    const hasLocalStudyVersion =
      Number.isInteger(activeVersion) &&
      activeVersion >= 0;
    const hasServerStudyVersion =
      Number.isInteger(activeVersion) &&
      activeVersion >= 1;

    const blockedBySaveVersion = Boolean(
      state.activeStudyId &&
      !hasLocalStudyVersion
    );

    const blockedByDeleteVersion = Boolean(
      state.activeStudyId &&
      !hasServerStudyVersion
    );

    els.saveButton.disabled =
      state.isPreview ||
      state.isSaving ||
      Boolean(state.caseStateRecovery) ||
      (protectingConflictDraft && Boolean(state.protectedStudyDraft) && !canUpdateProtectedDraft) ||
      (
        !protectingConflictDraft &&
        (
          blockedByRemoteChange ||
          blockedByReferencedRefresh ||
          blockedBySaveVersion
        )
      );

    els.deleteButton.disabled =
      state.isPreview ||
      state.isSaving ||
      blockedByPersistedConflict ||
      blockedByDurableConflict ||
      blockedByRemoteChange ||
      blockedByReferencedRefresh ||
      blockedByDeleteVersion;

    const saveLabel = protectingConflictDraft
      ? state.protectedStudyDraft
        ? "Update protected draft"
        : "Protect local draft"
      : "Save Study";
    const saveTextNode = Array.from(els.saveButton.childNodes).find(
      (node) => node.nodeType === 3 && node.nodeValue.trim()
    );

    if (saveTextNode) {
      saveTextNode.nodeValue = `\n                  ${saveLabel}\n                `;
    }

    els.saveButton.setAttribute("aria-label", saveLabel);
    els.saveButton.title = protectingConflictDraft
      ? state.protectedStudyDraft
        ? canUpdateProtectedDraft
          ? "Update the protected local draft without synchronizing it"
          : isLegacyProtectedDraft(state.protectedStudyDraft)
            ? "This legacy protected draft is preserved read-only and cannot be updated in place."
            : "This protected draft can only be updated after reopening that draft."
        : "Protect the latest local draft without synchronizing it"
      : "Save Study";
  }

  function newProtectedDraftId() {
    return window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  }

  function setEditorStudySource(source) {
    state.editorStudySource = source ? cloneStudyDraftData(source) : null;
  }

  function studyDraftSnapshotFingerprint(data = {}) {
    const tagIds = Array.isArray(data.tagIds)
      ? data.tagIds
      : Array.isArray(data.tags)
        ? data.tags.map((tag) => tag?.id || tag).filter(Boolean)
        : [];
    return JSON.stringify({
      title: String(data.title || ""),
      speaker: String(data.speaker || ""),
      location: String(data.location || ""),
      studyDate: data.studyDate || null,
      mainScripture: String(data.mainScripture || ""),
      categoryId: data.categoryId || null,
      tagIds,
      linkedScriptures: Array.isArray(data.linkedScriptures) ? data.linkedScriptures : [],
      contentHtml: String(data.contentHtml || "")
    });
  }

  function isLegacyProtectedDraft(draft) {
    return !String(draft?.protectedDraftId || "") ||
      !Number.isInteger(Number(draft?.draftRevision));
  }

  function retainedProtectedDraftMatchesActiveStudy(draft, ownerId, studyId) {
    return Boolean(
      draft?.data &&
      String(draft.purpose || "") === "study-conflict-protected" &&
      String(draft.userId || "") === String(ownerId || "") &&
      String(draft.studyId || "") === String(studyId || "")
    );
  }

  function ensureRetainedProtectedDraftNotice() {
    let notice = byId("study-retained-protected-draft-notice");
    if (notice || !els.status?.parentElement) return notice;
    notice = document.createElement("div");
    notice.id = "study-retained-protected-draft-notice";
    notice.className = "study-status is-success";
    notice.setAttribute("role", "status");
    notice.hidden = true;
    els.status.insertAdjacentElement("afterend", notice);
    return notice;
  }

  function clearRetainedProtectedDraftNotice() {
    const notice = byId("study-retained-protected-draft-notice");
    if (!notice) return;
    notice.replaceChildren();
    notice.hidden = true;
  }

  function isCurrentRetainedProtectedDraft(draft = state.retainedProtectedStudyDraft) {
    const ownerId = String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "");
    const liveOwnerId = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
    const authState = getSharedStudyAuthState();
    return retainedProtectedDraftMatchesActiveStudy(draft, ownerId, state.activeStudyId) &&
      (!liveOwnerId || liveOwnerId === ownerId) &&
      !["logout-pending", "signed-out-online", "signed-out-offline"].includes(authState) &&
      !getActiveDurableConflictCase();
  }

  async function isTrustedRetainedDraftContext(draft, ownerId, studyId, editorGeneration, loadGeneration) {
    const isCurrent = () => {
      const live = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
      const auth = getSharedStudyAuthState();
      return Boolean(ownerId && studyId &&
        retainedProtectedDraftMatchesActiveStudy(draft, ownerId, studyId) &&
        String(state.loadedStudyUserId || "") === ownerId &&
        String(state.activeStudyId || "") === studyId &&
        state.editorGeneration === editorGeneration && state.studyLoadGeneration === loadGeneration &&
        (!live || live === ownerId) &&
        !["logout-pending", "signed-out-online", "signed-out-offline"].includes(auth) &&
        !getActiveDurableConflictCase());
    };
    if (!isCurrent()) return false;
    try {
      const live = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
      if (live) return live === ownerId && isCurrent();
      if (!sharedAuthIsSignedInOffline() || !window.UserData?.getStoredProfile ||
          !window.UserData?.getPendingRemoteLogoutUserId) return false;
      const trustedOwner = String(await getTrustedStudyUserId() || "");
      if (!isCurrent() || !sharedAuthIsSignedInOffline() || trustedOwner !== ownerId) return false;
      const [profile, pendingLogout] = await Promise.all([
        window.UserData.getStoredProfile(ownerId),
        window.UserData.getPendingRemoteLogoutUserId()
      ]);
      if (!isCurrent() || !sharedAuthIsSignedInOffline() || !profile?.lastVerifiedAt ||
          String(profile.userId || "") !== ownerId ||
          profile.pendingRemoteLogout === true || pendingLogout) return false;
      return String(await getTrustedStudyUserId() || "") === ownerId &&
        isCurrent() && sharedAuthIsSignedInOffline();
    } catch (_) {
      return false;
    }
  }

  function protectedDraftPlainText(draft) {
    const data = draft?.data || {};
    const html = document.createElement("div");
    html.innerHTML = String(data.contentHtml || "");
    const metadata = [
      ["Title", data.title],
      ["Speaker", data.speaker],
      ["Location", data.location],
      ["Date", data.studyDate],
      ["Main Scripture", data.mainScripture]
    ].filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`);
    const blocks = new Set(["P", "DIV", "LI", "UL", "OL", "BLOCKQUOTE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6"]);
    let text = "";
    const newline = () => { if (text && !text.endsWith("\n")) text += "\n"; };
    const visit = (node) => {
      if (node.nodeType === 3) { text += node.nodeValue || ""; return; }
      if (node.nodeType !== 1 || ["SCRIPT", "STYLE"].includes(node.tagName)) return;
      if (node.tagName === "BR") { text += "\n"; return; }
      const block = blocks.has(node.tagName);
      if (block) newline();
      node.childNodes.forEach(visit);
      if (block) newline();
    };
    html.childNodes.forEach(visit);
    const content = text.replace(/[^\S\n]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return [...metadata, content].filter(Boolean).join("\n\n");
  }

  function ensureRetainedProtectedDraftModal() {
    let modal = byId("study-retained-protected-draft-modal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "study-retained-protected-draft-modal";
    modal.className = "study-modal";
    modal.hidden = true;
    const panel = document.createElement("div");
    panel.className = "study-modal-panel study-conflict-center-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "study-retained-protected-draft-title");
    modal.appendChild(panel);
    modal.addEventListener("click", (event) => {
      if (event.target === modal) modal.hidden = true;
    });
    document.body.appendChild(modal);
    return modal;
  }

  async function copyRetainedProtectedDraftText(text, button) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.setAttribute("readonly", "");
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.select();
        const copied = document.execCommand("copy");
        textarea.remove();
        if (!copied) throw new Error("Copy is unavailable in this browser.");
      }
      button.textContent = "Draft text copied";
    } catch (error) {
      setStatus(error?.message || "Could not copy the retained draft text.", "error", 0);
    }
  }

  async function openRetainedProtectedDraftRecovery() {
    const draft = state.retainedProtectedStudyDraft;
    const ownerId = String(state.loadedStudyUserId || "");
    const studyId = String(state.activeStudyId || "");
    const editorGeneration = state.editorGeneration;
    const loadGeneration = state.studyLoadGeneration;
    if (!isCurrentRetainedProtectedDraft(draft) ||
        !(await isTrustedRetainedDraftContext(draft, ownerId, studyId, editorGeneration, loadGeneration)) ||
        state.retainedProtectedStudyDraft !== draft) {
      if (state.editorGeneration === editorGeneration && state.studyLoadGeneration === loadGeneration &&
          String(state.loadedStudyUserId || "") === ownerId && String(state.activeStudyId || "") === studyId) {
        setStatus("The retained protected draft is no longer available for this Study.", "error", 0);
      }
      return;
    }
    const modal = ensureRetainedProtectedDraftModal();
    const panel = modal.firstElementChild;
    const data = draft.data || {};
    const title = document.createElement("h2");
    title.id = "study-retained-protected-draft-title";
    title.textContent = "Retained protected draft";
    const intro = document.createElement("p");
    intro.className = "study-modal-intro";
    intro.textContent = "This device-local draft was retained from a resolved conflict. Reviewing or copying it does not change the current Study, the stored draft, or the resolved conflict.";
    const details = document.createElement("pre");
    details.className = "study-conflict-snapshot-content";
    details.textContent = protectedDraftPlainText(draft) || "This retained draft has no readable text.";
    const formatting = document.createElement("p");
    formatting.className = "study-conflict-copy";
    formatting.textContent = "Copy draft text copies plain text only; rich formatting is not preserved.";
    const actions = document.createElement("div");
    actions.className = "study-conflict-actions";
    const copy = makeConflictCenterButton("Copy draft text", () => void copyRetainedProtectedDraftText(details.textContent || "", copy));
    const close = makeConflictCenterButton("Close", () => { modal.hidden = true; }, true);
    actions.append(copy, close);
    panel.replaceChildren(title, intro, details, formatting, actions);
    modal.hidden = false;
  }

  function renderRetainedProtectedDraftNotice() {
    const notice = ensureRetainedProtectedDraftNotice();
    if (!notice) return;
    if (!isCurrentRetainedProtectedDraft()) {
      clearRetainedProtectedDraftNotice();
      return;
    }
    notice.replaceChildren();
    const copy = document.createElement("span");
    copy.textContent = "A device-local protected draft from a resolved conflict remains available.";
    const actions = document.createElement("span");
    actions.className = "study-conflict-actions";
    actions.appendChild(makeConflictCenterButton("Review retained protected draft", openRetainedProtectedDraftRecovery, true));
    notice.append(copy, actions);
    notice.hidden = false;
  }

  async function getRetainedProtectedDraftForStudy(ownerId, studyId) {
    if (!ownerId || !studyId || !window.UserData?.getConflictProtectedStudyDraft) return null;
    const draft = await window.UserData.getConflictProtectedStudyDraft(ownerId, studyId);
    return retainedProtectedDraftMatchesActiveStudy(draft, ownerId, studyId)
      ? draft
      : null;
  }

  async function showRetainedProtectedDraftIfCurrent(draft, ownerId, studyId) {
    if (!retainedProtectedDraftMatchesActiveStudy(draft, ownerId, studyId)) return;
    const editorGeneration = state.editorGeneration;
    const loadGeneration = state.studyLoadGeneration;
    if (!(await isTrustedRetainedDraftContext(draft, String(ownerId || ""), String(studyId || ""), editorGeneration, loadGeneration))) return;
    state.retainedProtectedStudyDraft = draft;
    renderRetainedProtectedDraftNotice();
  }

  function protectedDraftMatchesActiveContext(draft, conflictCase) {
    const ownerId = String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "");
    return Boolean(
      draft &&
      ownerId &&
      String(draft.userId || "") === ownerId &&
      String(draft.studyId || "") === String(state.activeStudyId || "") &&
      String(draft.purpose || "") === "study-conflict-protected" &&
      (!conflictCase || !draft.conflictCaseId || String(draft.conflictCaseId) === String(conflictCase.id || ""))
    );
  }

  function isMatchingProtectedDraftOpenInEditor(draft, conflictCase) {
    const source = state.editorStudySource;
    const draftIdentityMatches = isLegacyProtectedDraft(draft)
      ? !String(source?.draftId || "") && source?.draftRevision == null
      : String(source?.draftId || "") === String(draft.protectedDraftId || "") &&
        Number(source?.draftRevision) === Number(draft.draftRevision);
    return Boolean(
      draft &&
      source?.kind === "protected-draft" &&
      protectedDraftMatchesActiveContext(draft, conflictCase) &&
      String(source.ownerId || "") === String(draft.userId || "") &&
      String(source.studyId || "") === String(draft.studyId || "") &&
      String(source.conflictCaseId || "") === String(draft.conflictCaseId || conflictCase?.id || "") &&
      draftIdentityMatches &&
      String(source.editorFingerprint || "") === studyDraftSnapshotFingerprint(collectStudyData())
    );
  }

  function canUpdateActiveProtectedDraft() {
    const conflictCase = getActiveDurableConflictCase();
    const draft = state.protectedStudyDraft;
    const source = state.editorStudySource;
    return Boolean(
      draft &&
      source &&
      source.kind === "protected-draft" &&
      protectedDraftMatchesActiveContext(draft, conflictCase) &&
      String(source.ownerId || "") === String(draft.userId || "") &&
      String(source.studyId || "") === String(draft.studyId || "") &&
      String(source.draftId || "") === String(draft.protectedDraftId || "") &&
      Number(source.draftRevision) === Number(draft.draftRevision) &&
      String(source.conflictCaseId || "") === String(draft.conflictCaseId || "")
    );
  }

  function durableConflictStudyKey(userId, studyId) {
    return `${String(userId || "")}\u0000${String(studyId || "")}`;
  }

  function getActiveDurableConflictCase() {
    const userId = String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "");
    const studyId = String(state.activeStudyId || "");
    if (!userId || !studyId) return null;
    const conflictCase = state.durableConflictCases.get(durableConflictStudyKey(userId, studyId)) || null;
    return ["open", "deferred"].includes(String(conflictCase?.status || ""))
      ? conflictCase
      : null;
  }

  function getVerifiedActiveDurableConflictCaseForRemoteStudy() {
    const conflictCase = getActiveDurableConflictCase();
    const liveOwnerId = String(
      window.UserData?.getLiveAuthenticatedUserId?.() || ""
    );
    const loadedOwnerId = String(state.loadedStudyUserId || "");
    const activeStudyId = String(state.activeStudyId || "");
    const remoteStudyId = String(state.remoteStudy?.id || "");

    /*
     * Only a case already verified for the live authenticated owner can
     * replace the ordinary stale-editor warning. A pending case fetch, a
     * failed authentication transition, or an event for another Study must
     * continue through the normal safety warning.
     */
    if (
      !conflictCase ||
      !liveOwnerId ||
      (loadedOwnerId && loadedOwnerId !== liveOwnerId) ||
      String(conflictCase.userId || "") !== liveOwnerId ||
      String(conflictCase.studyId || "") !== activeStudyId ||
      remoteStudyId !== activeStudyId
    ) {
      return null;
    }

    return conflictCase;
  }

  function remoteStudyIsNewerThanDurableConflictEvidence(conflictCase) {
    const remoteStudy = state.remoteStudy;
    const knownRemoteStudy = conflictCase?.remoteStudy;

    if (
      !remoteStudy ||
      !knownRemoteStudy ||
      String(remoteStudy.id || "") !== String(conflictCase?.studyId || "") ||
      String(knownRemoteStudy.id || "") !== String(conflictCase?.studyId || "")
    ) {
      return false;
    }

    if (Boolean(remoteStudy.deleted) !== Boolean(knownRemoteStudy.deleted)) {
      return true;
    }

    const incomingVersion = Number(remoteStudy.version);
    const knownVersion = Number(knownRemoteStudy.version);
    return (
      Number.isFinite(incomingVersion) &&
      Number.isFinite(knownVersion) &&
      incomingVersion > knownVersion
    );
  }

  function durableConflictRemoteEvidenceAdvanced(previousCase, nextCase) {
    if (
      !previousCase ||
      !nextCase ||
      String(previousCase.id || "") !== String(nextCase.id || "") ||
      String(previousCase.userId || "") !== String(nextCase.userId || "") ||
      String(previousCase.studyId || "") !== String(nextCase.studyId || "")
    ) {
      return false;
    }

    const previousRemote = previousCase.remoteStudy;
    const nextRemote = nextCase.remoteStudy;
    if (!previousRemote || !nextRemote) return false;
    if (Boolean(previousRemote.deleted) !== Boolean(nextRemote.deleted)) return true;

    const previousVersion = Number(previousRemote.version);
    const nextVersion = Number(nextRemote.version);
    return (
      Number.isFinite(previousVersion) &&
      Number.isFinite(nextVersion) &&
      nextVersion > previousVersion
    );
  }

  function getDurableConflictDisplayStudy(conflictCase) {
    const snapshot = conflictCase?.localStudy || conflictCase?.remoteStudy || conflictCase?.baseStudy || {};
    return {
      ...cloneStudyDraftData(snapshot),
      id: String(conflictCase?.studyId || snapshot?.id || ""),
      title: snapshot?.title || "Recovery needed: Study conflict",
      previewText: snapshot?.previewText || "Server conflict evidence is available for review.",
      durableConflictCaseId: String(conflictCase?.id || ""),
      conflictRecoveryEntry: true
    };
  }

  function applyProtectedDraftToEditor(draft, conflictCase, fallbackStudy) {
    const sourceStudy = draft?.data;
    const liveOwnerId = String(window.UserData?.getLiveAuthenticatedUserId?.() || state.loadedStudyUserId || "");
    if (
      !sourceStudy ||
      !liveOwnerId ||
      String(draft.userId || "") !== liveOwnerId ||
      !fallbackStudy?.id ||
      String(draft.studyId || "") !== String(fallbackStudy.id) ||
      String(draft.purpose || "") !== "study-conflict-protected" ||
      (conflictCase && String(draft.conflictCaseId || conflictCase.id || "") !== String(conflictCase.id || ""))
    ) {
      return false;
    }

    const safeVersion =
      fallbackStudy?.version ??
      conflictCase?.localStudy?.version ??
      conflictCase?.remoteStudy?.version ??
      draft.conflictBaseVersion ??
      draft.baseVersion ??
      null;
    applyStudyToForm({
      ...cloneStudyDraftData(sourceStudy),
      id: String(draft.studyId),
      version: safeVersion
    });
    state.protectedStudyDraft = draft;
    setEditorStudySource({
      kind: "protected-draft",
      ownerId: String(draft.userId || ""),
      studyId: String(draft.studyId || ""),
      conflictCaseId: String(draft.conflictCaseId || conflictCase?.id || ""),
      draftId: String(draft.protectedDraftId || ""),
      draftRevision: draft.draftRevision ?? null,
      editorFingerprint: studyDraftSnapshotFingerprint(collectStudyData()),
      editorGeneration: state.editorGeneration
    });
    setSaveState("Protected local draft open");
    return true;
  }

  function mergeDurableConflictEntriesIntoStudyList() {
    const userId = String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "");
    if (!userId) return;

    state.studies = state.studies.filter((study) => {
      if (!study?.durableConflictCaseId) return true;
      return state.durableConflictCases.has(durableConflictStudyKey(userId, study.id));
    });

    const visibleIds = new Set(state.studies.map((study) => String(study?.id || "")));
    state.durableConflictCases.forEach((conflictCase) => {
      if (String(conflictCase?.userId || "") !== userId || !["open", "deferred"].includes(String(conflictCase?.status || ""))) return;
      const entry = getDurableConflictDisplayStudy(conflictCase);
      if (entry.id && !visibleIds.has(entry.id)) {
        state.studies.push(entry);
        visibleIds.add(entry.id);
      }
    });
  }

  async function refreshDurableStudyConflictCases() {
    if (!sharedAuthIsSignedInOnline() || studyDeskConnectionUnavailable() || !window.UserData?.fetchStudyConflictCases) {
      return [];
    }

    const ownerId = String(window.UserData.getLiveAuthenticatedUserId?.() || "");
    if (!ownerId) return [];
    const cases = await window.UserData.fetchStudyConflictCases(ownerId);
    if (String(window.UserData.getLiveAuthenticatedUserId?.() || "") !== ownerId) return [];

    const previouslyActiveCase = getActiveDurableConflictCase();
    const openModal = byId("study-conflict-center-modal");
    if (previouslyActiveCase && openModal && !openModal.hidden &&
        String(openModal.dataset.caseId || "") === String(previouslyActiveCase.id || "")) {
      const replacement = cases.find((item) => String(item.studyId || "") === String(previouslyActiveCase.studyId || ""));
      if (!replacement || String(replacement.id || "") !== String(previouslyActiveCase.id || "") ||
          Number(replacement.caseVersion) !== Number(previouslyActiveCase.caseVersion)) {
        flagOpenDurableConflictCenterEvidenceChange();
      }
    }
    Array.from(state.durableConflictCases.entries()).forEach(([key, value]) => {
      if (String(value?.userId || "") === ownerId) state.durableConflictCases.delete(key);
    });
    cases.forEach((conflictCase) => {
      state.durableConflictCases.set(
        durableConflictStudyKey(conflictCase.userId, conflictCase.studyId),
        conflictCase
      );
    });
    mergeDurableConflictEntriesIntoStudyList();
    renderStudyList();
    const refreshedActiveCase = getActiveDurableConflictCase();
    if (
      isOpenDurableConflictCenterForCurrentStudy() &&
      durableConflictRemoteEvidenceAdvanced(previouslyActiveCase, refreshedActiveCase)
    ) {
      flagOpenDurableConflictCenterEvidenceChange();
    }
    if (refreshedActiveCase) renderDurableStudyConflictNotice();
    return cases;
  }

  function makeConflictCenterButton(label, action, secondary = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `study-conflict-button${secondary ? " is-secondary" : ""}`;
    button.textContent = label;
    button.addEventListener("click", action);
    return button;
  }

  function closeConflictCenter(modal) {
    if (!modal) return;
    modal.hidden = true;
    if (modal.dataset.evidenceStale === "true") renderCaseStateRecoveryNotice();
  }

  function ensureConflictCenter() {
    let modal = byId("study-conflict-center-modal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "study-conflict-center-modal";
    modal.className = "study-modal study-conflict-center-modal";
    modal.hidden = true;
    const panel = document.createElement("div");
    panel.className = "study-modal-panel study-conflict-center-panel";
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", "study-conflict-center-title");
    modal.appendChild(panel);
    modal.addEventListener("click", (event) => {
      if (event.target === modal && !state.isResolvingDurableConflict) closeConflictCenter(modal);
    });
    document.body.appendChild(modal);
    return modal;
  }

  function isOpenDurableConflictCenterForCurrentStudy() {
    const modal = byId("study-conflict-center-modal");
    const activeCase = getActiveDurableConflictCase();
    const liveOwnerId = String(
      window.UserData?.getLiveAuthenticatedUserId?.() || ""
    );

    return Boolean(
      modal &&
      !modal.hidden &&
      activeCase &&
      String(modal.dataset.ownerId || "") === liveOwnerId &&
      String(modal.dataset.studyId || "") === String(state.activeStudyId || "") &&
      String(modal.dataset.caseId || "") === String(activeCase.id || "") &&
      String(modal.dataset.editorGeneration || "") === String(state.editorGeneration) &&
      String(activeCase.userId || "") === liveOwnerId &&
      String(activeCase.studyId || "") === String(state.activeStudyId || "")
    );
  }

  function flagOpenDurableConflictCenterEvidenceChange(verifiedCase = null) {
    const modal = byId("study-conflict-center-modal");
    const notice = modal?.querySelector?.(
      "[data-conflict-center-evidence-stale]"
    );

    if (notice && modal && !modal.hidden &&
        String(modal.dataset.ownerId || "") === String(window.UserData?.getLiveAuthenticatedUserId?.() || "") &&
        String(modal.dataset.studyId || "") === String(state.activeStudyId || "") &&
        String(modal.dataset.editorGeneration || "") === String(state.editorGeneration)) {
      modal.dataset.evidenceStale = "true";
      const existing = state.caseStateRecovery;
      if (!existing || existing.ownerId !== String(modal.dataset.ownerId || "") ||
          existing.studyId !== String(modal.dataset.studyId || "") ||
          existing.caseId !== String(modal.dataset.caseId || "") ||
          existing.editorGeneration !== state.editorGeneration) {
        state.caseStateRecovery = {
          ownerId: String(modal.dataset.ownerId || ""),
          studyId: String(modal.dataset.studyId || ""),
          caseId: String(modal.dataset.caseId || ""),
          caseVersion: Number(modal.dataset.caseVersion) || 0,
          editorGeneration: state.editorGeneration,
          loadGeneration: state.studyLoadGeneration,
          checking: false
        };
      }
      modal.querySelectorAll("[data-conflict-resolution-action]").forEach((button) => { button.disabled = true; });
      notice.hidden = false;
      notice.textContent =
        "Newer Study or conflict information is available. This review is out of date; your editor and entered choices are unchanged. Close this review to access the newer-version controls.";
      notice.appendChild(makeConflictCenterButton("Close review", () => closeConflictCenter(modal), true));
      updateStudyActionAvailability();
      void verifyCaseStateRecovery(state.caseStateRecovery, verifiedCase);
    }
  }

  function caseStateRecoveryIsCurrent(recovery) {
    return Boolean(recovery && state.caseStateRecovery === recovery &&
      String(state.loadedStudyUserId || "") === recovery.ownerId &&
      String(window.UserData?.getLiveAuthenticatedUserId?.() || "") === recovery.ownerId &&
      String(state.activeStudyId || "") === recovery.studyId &&
      state.editorGeneration === recovery.editorGeneration &&
      state.studyLoadGeneration === recovery.loadGeneration && hasCurrentStudyOwnerAuthorization());
  }

  function renderCaseStateRecoveryNotice() {
    const recovery = state.caseStateRecovery;
    if (!caseStateRecoveryIsCurrent(recovery) || !els.status) return;
    if (recovery.ready && state.remoteStudy) {
      const modal = byId("study-conflict-center-modal");
      if (modal && !modal.hidden && modal.dataset.evidenceStale === "true") {
        updateStudyActionAvailability();
        return;
      }
      renderStudyConflictNotice("another window or device");
      return;
    }
    els.status.classList.remove("is-error", "is-success");
    els.status.classList.add("is-conflict");
    els.status.replaceChildren();
    const text = document.createElement("span");
    text.textContent = recovery.checking
      ? "Conflict information changed. Checking the current saved Study; your editor and protected draft remain unchanged."
      : "Conflict information changed but its current state could not be verified. Your editor and protected draft remain unchanged; Save and Delete are paused.";
    const retry = makeConflictCenterButton("Check conflict status", () => void verifyCaseStateRecovery(recovery), true);
    retry.disabled = recovery.checking;
    els.status.append(text, retry);
    updateStudyActionAvailability();
  }

  async function verifyCaseStateRecovery(recovery, verifiedCase = null) {
    if (!caseStateRecoveryIsCurrent(recovery) || recovery.checking) return;
    recovery.checking = true;
    renderCaseStateRecoveryNotice();
    try {
      const conflictCase = verifiedCase || await fetchConflictReviewCaseOnce(recovery.ownerId, recovery.caseId);
      if (!caseStateRecoveryIsCurrent(recovery)) return;
      if (!conflictCase || String(conflictCase.id || "") !== recovery.caseId ||
          String(conflictCase.userId || "") !== recovery.ownerId ||
          String(conflictCase.studyId || "") !== recovery.studyId ||
          Number(conflictCase.caseVersion) < recovery.caseVersion) throw new Error("Conflict state could not be verified.");
      const currentCase = state.durableConflictCases.get(durableConflictStudyKey(recovery.ownerId, recovery.studyId));
      if (currentCase && String(currentCase.id || "") !== recovery.caseId &&
          ["open", "deferred"].includes(String(currentCase.status || ""))) {
        if (String(currentCase.userId || "") !== recovery.ownerId ||
            String(currentCase.studyId || "") !== recovery.studyId ||
            !Number.isInteger(Number(currentCase.caseVersion)) || Number(currentCase.caseVersion) < 1) {
          throw new Error("A different conflict could not be verified.");
        }
        state.caseStateRecovery = null;
        renderDurableStudyConflictNotice();
        return;
      }
      if (["open", "deferred"].includes(String(conflictCase.status || ""))) {
        state.durableConflictCases.set(durableConflictStudyKey(recovery.ownerId, recovery.studyId), conflictCase);
        state.caseStateRecovery = null;
        renderDurableStudyConflictNotice();
        return;
      }
      if (String(conflictCase.status || "") !== "resolved" ||
          Number(conflictCase.caseVersion) <= recovery.caseVersion) throw new Error("Conflict state could not be verified.");
      const result = await fetchJson(`/api/studies/${encodeURIComponent(recovery.studyId)}`);
      if (!caseStateRecoveryIsCurrent(recovery)) return;
      const latest = window.UserData.assertServerStudyOwner(result?.study, recovery.ownerId, recovery.studyId);
      const latestVersion = Number(latest.version);
      if (!Number.isInteger(latestVersion) || latestVersion < 1 ||
          latestVersion < (Number(conflictCase.remoteStudy?.version) || 0) ||
          latestVersion < (Number(state.activeStudyVersion) || 0)) throw new Error("Saved Study version could not be verified.");
      const latestCase = state.durableConflictCases.get(durableConflictStudyKey(recovery.ownerId, recovery.studyId));
      if (latestCase && String(latestCase.id || "") !== recovery.caseId &&
          ["open", "deferred"].includes(String(latestCase.status || ""))) {
        if (String(latestCase.userId || "") !== recovery.ownerId ||
            String(latestCase.studyId || "") !== recovery.studyId ||
            !Number.isInteger(Number(latestCase.caseVersion)) || Number(latestCase.caseVersion) < 1) {
          throw new Error("A different conflict could not be verified.");
        }
        state.caseStateRecovery = null;
        renderDurableStudyConflictNotice();
        return;
      }
      if (latestCase && String(latestCase.id || "") === recovery.caseId) {
        state.durableConflictCases.delete(durableConflictStudyKey(recovery.ownerId, recovery.studyId));
      }
      state.remoteStudy = latest;
      recovery.ready = true;
    } catch (_) {
      // Missing or unavailable evidence is not proof of resolution. Remain fail-closed.
    } finally {
      recovery.checking = false;
      if (caseStateRecoveryIsCurrent(recovery)) renderCaseStateRecoveryNotice();
    }
  }

  function describeStudyDifferences(baseStudy, candidateStudy) {
    const fields = ["title", "speaker", "location", "studyDate", "categoryId", "contentHtml", "tagIds", "linkedScriptures", "deleted"];
    return fields.filter((field) => JSON.stringify(baseStudy?.[field] ?? null) !== JSON.stringify(candidateStudy?.[field] ?? null));
  }

  function appendConflictSnapshot(container, title, snapshot, baseStudy) {
    const card = document.createElement("section");
    card.className = "study-conflict-snapshot";
    const heading = document.createElement("h3");
    heading.textContent = title;
    const meta = document.createElement("p");
    if (!snapshot) {
      meta.textContent = "Not available.";
      card.append(heading, meta);
      container.appendChild(card);
      return;
    }
    if (snapshot.deleted === true) {
      meta.textContent = "Deletion/tombstone evidence: this version represents a deleted Study.";
    } else {
      const differences = describeStudyDifferences(baseStudy || {}, snapshot);
      meta.textContent = differences.length ? `Changed: ${differences.join(", ")}.` : "Matches the base version.";
    }
    const details = document.createElement("pre");
    details.className = "study-conflict-snapshot-content";
    details.textContent = JSON.stringify({
      title: snapshot.title || "",
      speaker: snapshot.speaker || "",
      location: snapshot.location || "",
      studyDate: snapshot.studyDate || null,
      categoryId: snapshot.categoryId || null,
      tags: snapshot.tagIds || [],
      linkedScriptures: snapshot.linkedScriptures || [],
      contentHtml: snapshot.contentHtml || "",
      deleted: snapshot.deleted === true
    }, null, 2);
    card.append(heading, meta, details);
    container.appendChild(card);
  }

  function durableConflictResolutionLabel(conflictCase, operation) {
    if (operation === "use_other_version") return "Use saved server version";
    if (operation === "keep_my_changes") return "Use conflict-originating change";
    if (operation === "keep_both") return "Keep both as separate Studies";
    if (operation === "decide_later") return "Decide later — preserve all versions";
    return isMatchingProtectedDraftOpenInEditor(state.protectedStudyDraft, conflictCase)
      ? "Resolve using protected local draft in editor"
      : "Resolve using current editor";
  }

  function durableConflictResolutionConfirmation(conflictCase, operation, extra = {}) {
    const protectedDraftOpen = isMatchingProtectedDraftOpenInEditor(
      state.protectedStudyDraft,
      conflictCase
    );
    const draftNote = protectedDraftOpen
      ? " The protected local draft is currently displayed in the editor and is included only if you choose the editor-based resolution."
      : " Any device-local protected draft is not automatically included in this resolution.";
    if (operation === "use_other_version") {
      return `Use the saved server version at conflict for the original Study? The conflict-originating change will remain immutable evidence.${draftNote}`;
    }
    if (operation === "keep_my_changes") {
      return `Use the conflict-originating change for the original Study? This immutable snapshot does not necessarily belong to this device.${draftNote}`;
    }
    if (operation === "keep_both") {
      return `Resolve this conflict by retaining the saved server version as the original Study and creating a separate Study from the conflict-originating change titled “${extra.keepBothTitle || ""}”?${draftNote}`;
    }
    if (operation === "decide_later") {
      return "Defer this conflict? No Study will be replaced and no duplicate will be created. The conflict remains unresolved, Save and Delete restrictions remain, and immutable evidence plus device-local drafts stay available.";
    }
    return `Resolve this conflict using the complete current editor snapshot? It will replace the original Study and is not an automatic combination of versions.${draftNote}`;
  }

  function isCurrentDurableConflictConfirmation(conflictCase, confirmation) {
    const current = getActiveDurableConflictCase();
    if (!confirmation || !current) return false;
    if (
      String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== String(confirmation.ownerId || "") ||
      String(state.activeStudyId || "") !== String(confirmation.studyId || "") ||
      state.editorGeneration !== confirmation.editorGeneration ||
      String(current.id || "") !== String(confirmation.caseId || "") ||
      Number(current.caseVersion) !== Number(confirmation.caseVersion) ||
      String(conflictCase?.id || "") !== String(confirmation.caseId || "")
    ) return false;
    return String(confirmation.editorFingerprint || "") === studyDraftSnapshotFingerprint(collectStudyData());
  }

  function requestDurableConflictOperation(conflictCase, operation, extra = {}) {
    if (byId("study-conflict-center-modal")?.dataset.evidenceStale === "true") {
      setStatus("This conflict review is out of date. Close it and review the newer information.", "error", 0);
      return;
    }
    if (operation === "keep_both" && !extra.keepBothTitle) {
      setStatus("Keep both as separate Studies requires an explicit duplicate title.", "error", 0);
      return;
    }
    const confirmation = {
      ownerId: String(conflictCase?.userId || ""),
      studyId: String(conflictCase?.studyId || ""),
      caseId: String(conflictCase?.id || ""),
      caseVersion: Number(conflictCase?.caseVersion),
      editorGeneration: state.editorGeneration,
      editorFingerprint: studyDraftSnapshotFingerprint(collectStudyData())
    };
    if (!isCurrentDurableConflictConfirmation(conflictCase, confirmation)) {
      setStatus("The conflict or editor changed. Review the current evidence before choosing a resolution.", "error", 0);
      return;
    }
    if (!window.confirm(durableConflictResolutionConfirmation(conflictCase, operation, extra))) return;
    if (!isCurrentDurableConflictConfirmation(conflictCase, confirmation)) {
      setStatus("The conflict or editor changed while confirmation was open. Choose again after reviewing the latest state.", "error", 0);
      return;
    }
    void submitDurableConflictOperation(conflictCase, operation, extra, confirmation);
  }

  async function openDurableConflictCenter(caseId = "") {
    const activeCase = getActiveDurableConflictCase();
    const requestedId = String(caseId || activeCase?.id || "");
    const ownerId = String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "");
    if (!requestedId || !ownerId || !window.UserData?.fetchStudyConflictCase) return;
    const context = { ownerId, editorGeneration: state.editorGeneration, studyId: String(state.activeStudyId || "") };
    try {
      const conflictCase = await window.UserData.fetchStudyConflictCase(ownerId, requestedId);
      if (
        String(window.UserData.getLiveAuthenticatedUserId?.() || "") !== context.ownerId ||
        String(conflictCase.userId) !== context.ownerId ||
        state.editorGeneration !== context.editorGeneration ||
        String(state.activeStudyId || "") !== context.studyId ||
        String(conflictCase.studyId || "") !== context.studyId
      ) return;
      state.durableConflictCases.set(durableConflictStudyKey(conflictCase.userId, conflictCase.studyId), conflictCase);
      state.activeDurableConflictCaseId = conflictCase.id;
      renderDurableConflictCenter(conflictCase, context);
    } catch (error) {
      setStatus(error?.message || "Could not open the Study conflict evidence.", "error", 0);
    }
  }

  async function renderDurableConflictCenter(conflictCase, context) {
    const modal = ensureConflictCenter();
    const panel = modal.firstElementChild;
    panel.replaceChildren();
    const header = document.createElement("div");
    header.className = "study-modal-header";
    const titleWrap = document.createElement("div");
    const title = document.createElement("h2");
    title.id = "study-conflict-center-title";
    title.textContent = "Study conflict — review versions";
    const summary = document.createElement("p");
    summary.textContent = `Case ${conflictCase.id} • ${conflictCase.status} • version ${conflictCase.caseVersion}`;
    const evidenceChangeNotice = document.createElement("p");
    evidenceChangeNotice.hidden = true;
    evidenceChangeNotice.dataset.conflictCenterEvidenceStale = "true";
    evidenceChangeNotice.setAttribute("role", "status");
    titleWrap.append(title, summary, evidenceChangeNotice);
    header.append(titleWrap, makeConflictCenterButton("Close", () => closeConflictCenter(modal), true));
    const snapshots = document.createElement("div");
    snapshots.className = "study-conflict-snapshots";
    appendConflictSnapshot(snapshots, "Base version", conflictCase.baseStudy, null);
    const attribution = document.createElement("p");
    attribution.className = "study-conflict-copy";
    attribution.textContent = "These immutable snapshots identify the change that produced the conflict and the saved server version at that time. They are not relative to the device currently viewing this case.";
    snapshots.append(attribution);
    appendConflictSnapshot(snapshots, "Conflict-originating change", conflictCase.localStudy, conflictCase.baseStudy);
    appendConflictSnapshot(snapshots, "Saved server version at conflict", conflictCase.remoteStudy, conflictCase.baseStudy);
    const [protectedDraft, newerVersionDraft] = await Promise.all([
      window.UserData?.getConflictProtectedStudyDraft?.(conflictCase.userId, conflictCase.studyId),
      window.UserData?.getNewerVersionProtectedStudyDraft?.(conflictCase.userId, conflictCase.studyId)
    ]);
    if (
      String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== context.ownerId ||
      state.editorGeneration !== context.editorGeneration ||
      String(state.activeStudyId || "") !== context.studyId ||
      String(conflictCase.studyId || "") !== context.studyId
    ) return;
    appendConflictSnapshot(snapshots, "Protected local draft", protectedDraft?.data || null, conflictCase.baseStudy);
    appendConflictSnapshot(snapshots, "Local-only newer-version draft", newerVersionDraft?.data || null, conflictCase.baseStudy);

    const actions = document.createElement("div");
    actions.className = "study-conflict-actions";
    actions.append(
      makeConflictCenterButton(durableConflictResolutionLabel(conflictCase, "use_other_version"), () => requestDurableConflictOperation(conflictCase, "use_other_version")),
      makeConflictCenterButton(durableConflictResolutionLabel(conflictCase, "keep_my_changes"), () => requestDurableConflictOperation(conflictCase, "keep_my_changes")),
      makeConflictCenterButton(durableConflictResolutionLabel(conflictCase, "decide_later"), () => requestDurableConflictOperation(conflictCase, "decide_later"), true)
    );
    const keepBothTitle = document.createElement("input");
    keepBothTitle.type = "text";
    keepBothTitle.placeholder = "Required duplicate title for Keep Both";
    const keepBoth = makeConflictCenterButton(durableConflictResolutionLabel(conflictCase, "keep_both"), () => requestDurableConflictOperation(conflictCase, "keep_both", { keepBothTitle: keepBothTitle.value.trim() }));
    const merge = makeConflictCenterButton(durableConflictResolutionLabel(conflictCase, "merge_changes"), () => {
      const current = collectStudyData();
      if (String(state.activeStudyId || "") !== String(conflictCase.studyId) || !current.title) {
        setStatus("Open this conflicted Study and provide a complete title before confirming a merged snapshot.", "error", 0);
        return;
      }
      requestDurableConflictOperation(conflictCase, "merge_changes", { mergedStudy: { ...current, id: conflictCase.studyId } });
    });
    [...actions.querySelectorAll("button"), keepBoth, merge].forEach((button) => { button.dataset.conflictResolutionAction = "true"; });
    panel.append(header, snapshots, keepBothTitle, actions, keepBoth, merge);
    modal.dataset.ownerId = String(context.ownerId || "");
    modal.dataset.studyId = String(context.studyId || "");
    modal.dataset.caseId = String(conflictCase.id || "");
    modal.dataset.caseVersion = String(conflictCase.caseVersion);
    modal.dataset.editorGeneration = String(context.editorGeneration);
    delete modal.dataset.evidenceStale;
    modal.hidden = false;
    const current = getActiveDurableConflictCase();
    if (!current || String(current.id || "") !== String(conflictCase.id || "") ||
        Number(current.caseVersion) !== Number(conflictCase.caseVersion)) {
      flagOpenDurableConflictCenterEvidenceChange();
    }
  }

  function conflictOperationKey(conflictCase, operation, extra) {
    return `${conflictCase.id}:${conflictCase.caseVersion}:${operation}:${JSON.stringify(extra || {})}`;
  }

  function newClientOperationId() {
    return window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  }

  function durableConflictRecoveryKey(ownerId, operationKey) {
    return `${String(ownerId || "")}:${String(operationKey || "")}`;
  }

  function setDurableConflictRecovery(record) {
    const ownerId = String(record?.ownerId || "");
    const operationKey = String(record?.operationKey || "");
    if (!ownerId || !operationKey) return;
    state.durableConflictOperationRecoveries.set(
      durableConflictRecoveryKey(ownerId, operationKey),
      { ...record }
    );
  }

  function getPendingDurableConflictRecovery(ownerId, caseId) {
    const expectedOwnerId = String(ownerId || "");
    const expectedCaseId = String(caseId || "");
    return Array.from(state.durableConflictOperationRecoveries.values()).find((record) => (
      String(record?.ownerId || "") === expectedOwnerId &&
      String(record?.caseId || "") === expectedCaseId &&
      !["reconciled", "abandoned"].includes(String(record?.recoveryStatus || "pending"))
    )) || null;
  }

  function renderDurableConflictRecoveryNotice() {
    if (!els.status) return;
    const ownerId = String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "");
    const activeCase = getActiveDurableConflictCase();
    const recovery = activeCase
      ? getPendingDurableConflictRecovery(ownerId, activeCase.id)
      : null;
    const confirmed = recovery
      ? null
      : Array.from(state.durableConflictOperationRecoveries.values())
        .filter((record) => (
          String(record?.ownerId || "") === ownerId &&
          String(record?.recoveryStatus || "") === "reconciled"
        ))
        .sort((left, right) => Number(right?.reconciledAt || 0) - Number(left?.reconciledAt || 0))[0] || null;
    if (!recovery && !confirmed) return;
    const waitingForConnection = !sharedAuthIsSignedInOnline() || studyDeskConnectionUnavailable();
    els.status.classList.remove("is-success");
    els.status.classList.add("is-conflict");
    els.status.replaceChildren();
    const copy = document.createElement("span");
    copy.className = "study-conflict-copy";
    copy.textContent = confirmed
      ? "Your previous conflict resolution was completed successfully."
      : waitingForConnection
      ? "Your previous resolution request is preserved on this device. Study Desk will check again when the server is reachable."
      : "Study Desk was interrupted before confirming your changes. We're checking whether they were saved.";
    const actions = document.createElement("span");
    actions.className = "study-conflict-actions";
    if (recovery && activeCase) {
      actions.appendChild(makeConflictCenterButton("Retry previous resolution", () => {
        void reconcileDurableConflictOperations({ ownerId, caseId: activeCase.id, force: true });
      }));
    }
    els.status.append(copy, actions);
  }

  async function markDurableConflictOperationRecovery(ownerId, operationKey, update) {
    const next = await window.UserData?.updateStudyConflictOperationRequest?.(
      ownerId,
      operationKey,
      update
    );
    if (next) setDurableConflictRecovery(next);
    return next;
  }

  async function reconcileDurableConflictOperations(options = {}) {
    if (!sharedAuthIsSignedInOnline() || studyDeskConnectionUnavailable()) return [];
    const ownerId = String(options.ownerId || window.UserData?.getLiveAuthenticatedUserId?.() || "");
    if (!ownerId || String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== ownerId) return [];
    const promiseKey = `${ownerId}:${String(options.caseId || "*")}`;
    if (durableConflictRecoveryPromises.has(promiseKey)) {
      return durableConflictRecoveryPromises.get(promiseKey);
    }
    const run = (async () => {
      const records = await window.UserData?.listStudyConflictOperationRequests?.(ownerId) || [];
      records.forEach(setDurableConflictRecovery);
      const candidates = records.filter((record) => (
        !["reconciled", "abandoned"].includes(String(record?.recoveryStatus || "pending")) &&
        (!options.caseId || String(record.caseId || "") === String(options.caseId))
      ));
      for (const record of candidates) {
        if (String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== ownerId) break;
        const context = {
          ownerId,
          studyId: String(record.studyId || ""),
          editorGeneration: state.editorGeneration
        };
        try {
          await markDurableConflictOperationRecovery(ownerId, record.operationKey, {
            recoveryStatus: "checking",
            lastError: ""
          });
          renderDurableConflictRecoveryNotice();
          /* The server transaction checks its durable operation ledger before it may execute this exact request. */
          const result = await window.UserData.submitStudyConflictCaseOperation(ownerId, record.caseId, record);
          await markDurableConflictOperationRecovery(ownerId, record.operationKey, {
            recoveryStatus: "reconciled",
            reconciledAt: Date.now(),
            lastError: "",
            result: result?.result || null
          });
          if (String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== context.ownerId) continue;
          const resolvedCase = result?.result?.conflictCase || null;
          if (resolvedCase) {
            state.durableConflictCases.set(
              durableConflictStudyKey(resolvedCase.userId, resolvedCase.studyId),
              resolvedCase
            );
          }
          await refreshDurableStudyConflictCases();
          if (String(window.UserData?.getLiveAuthenticatedUserId?.() || "") === context.ownerId) {
            renderDurableConflictRecoveryNotice();
          }
          if (
            String(window.UserData?.getLiveAuthenticatedUserId?.() || "") === context.ownerId &&
            String(state.activeStudyId || "") === context.studyId
          ) {
            renderDurableConflictRecoveryNotice();
          }
        } catch (error) {
          const status = error?.code === "STUDY_CONFLICT_CASE_STALE" || error?.code === "STUDY_CONFLICT_CASE_CLOSED"
            ? "attention"
            : "pending";
          await markDurableConflictOperationRecovery(ownerId, record.operationKey, {
            recoveryStatus: status,
            lastError: String(error?.message || "Could not confirm the previous resolution.")
          });
          if (
            String(window.UserData?.getLiveAuthenticatedUserId?.() || "") === context.ownerId &&
            String(state.activeStudyId || "") === context.studyId
          ) {
            renderDurableConflictRecoveryNotice();
          }
        }
      }
      return candidates;
    })();
    durableConflictRecoveryPromises.set(promiseKey, run);
    try {
      return await run;
    } finally {
      durableConflictRecoveryPromises.delete(promiseKey);
    }
  }

  async function submitDurableConflictOperation(conflictCase, operation, extra = {}, confirmation = null) {
    const ownerId = String(conflictCase?.userId || "");
    const current = getActiveDurableConflictCase();
    if (!ownerId || !current || current.id !== conflictCase.id || current.caseVersion !== conflictCase.caseVersion) {
      await openDurableConflictCenter(conflictCase?.id);
      return;
    }
    const editorContext = {
      ownerId,
      editorGeneration: state.editorGeneration,
      studyId: String(state.activeStudyId || "")
    };
    const isCurrentContext = () => (
      String(window.UserData?.getLiveAuthenticatedUserId?.() || "") === editorContext.ownerId &&
      state.editorGeneration === editorContext.editorGeneration &&
      String(state.activeStudyId || "") === editorContext.studyId &&
      String(conflictCase.studyId || "") === editorContext.studyId
    );
    if (operation === "keep_both" && !extra.keepBothTitle) {
      setStatus("Keep both as separate Studies requires an explicit duplicate title.", "error", 0);
      return;
    }
    if (!confirmation || !isCurrentDurableConflictConfirmation(conflictCase, confirmation)) {
      setStatus("The conflict or editor changed before the resolution could be submitted. Review and confirm again.", "error", 0);
      return;
    }
    if (state.isResolvingDurableConflict) return;
    const key = conflictOperationKey(conflictCase, operation, extra);
    const existingRecovery = getPendingDurableConflictRecovery(ownerId, conflictCase.id);
    if (existingRecovery && String(existingRecovery.operationKey || "") !== key) {
      setStatus("A previous resolution for this Study is still being recovered. Retry or wait for confirmation before choosing another resolution.", "error", 0);
      return;
    }
    state.isResolvingDurableConflict = true;
    updateStudyActionAvailability();
    try {
      let request = await window.UserData?.getStudyConflictOperationRequest?.(ownerId, key);
      if (!request) {
        request = {
          operationId: newClientOperationId(),
          expectedCaseVersion: conflictCase.caseVersion,
          operation,
          ...cloneStudyDraftData(extra)
        };
        request = await window.UserData?.saveStudyConflictOperationRequest?.(ownerId, key, request, {
          caseId: conflictCase.id,
          studyId: conflictCase.studyId,
          recoveryStatus: "pending"
        }) || request;
      } else if (!request.ownerId || !request.caseId || !request.studyId) {
        request = await window.UserData?.saveStudyConflictOperationRequest?.(ownerId, key, request, {
          caseId: conflictCase.id,
          studyId: conflictCase.studyId,
          recoveryStatus: "pending"
        }) || request;
      }
      setDurableConflictRecovery(request);
      await markDurableConflictOperationRecovery(ownerId, key, {
        recoveryStatus: "submitted",
        lastError: ""
      });
      const result = await window.UserData.submitStudyConflictCaseOperation(ownerId, conflictCase.id, request);
      await markDurableConflictOperationRecovery(ownerId, key, {
        recoveryStatus: "reconciled",
        reconciledAt: Date.now(),
        lastError: "",
        result: result?.result || null
      });
      const nextCase = result?.result?.conflictCase || null;
      const resultingStudy = result?.result?.duplicateStudy || null;
      if (
        operation === "keep_both" &&
        (
          !resultingStudy?.id ||
          String(resultingStudy.userId || "") !== ownerId ||
          String(resultingStudy.id) === editorContext.studyId
        )
      ) {
        throw new Error("The Keep Both result did not identify a separate Study for the current user.");
      }
      if (nextCase) {
        state.durableConflictCases.set(durableConflictStudyKey(nextCase.userId, nextCase.studyId), nextCase);
      }
      await refreshDurableStudyConflictCases();
      if (!isCurrentContext()) return;

      if (operation !== "decide_later") {
        const retainedDraft = state.protectedStudyDraft;
        const resolvedOriginal = nextCase?.resolutionStudy || result?.result?.study || nextCase?.remoteStudy || null;
        if (
          !resolvedOriginal?.id ||
          String(resolvedOriginal.id) !== editorContext.studyId ||
          (resolvedOriginal.userId && String(resolvedOriginal.userId) !== ownerId)
        ) {
          throw new Error("The resolved original Study was not returned for the current conflict.");
        }
        if (operation === "keep_both" && resultingStudy?.id) {
          upsertStudyInState(resultingStudy);
        }
        applyIncomingStudy(resolvedOriginal, "");
        showRetainedProtectedDraftIfCurrent(retainedDraft, ownerId, editorContext.studyId);
      }
      ensureConflictCenter().hidden = true;
      /* A protected draft is deliberately never discarded by a server resolution. */
      setStatus(
        operation === "keep_both"
          ? "Keep both created a separate Study from the conflict-originating change. The original retains the saved server version."
          : operation === "decide_later"
            ? "Conflict deferred. All versions and protected drafts remain available."
            : "Conflict operation recorded. Any protected local draft remains available for review.",
        "success",
        0
      );
    } catch (error) {
      await markDurableConflictOperationRecovery(ownerId, key, {
        recoveryStatus: error?.code === "STUDY_CONFLICT_CASE_STALE" || error?.code === "STUDY_CONFLICT_CASE_CLOSED"
          ? "attention"
          : "pending",
        lastError: String(error?.message || "Could not confirm the previous resolution.")
      });
      if (error?.code === "STUDY_CONFLICT_CASE_STALE") {
        const latest = error?.data?.conflictCase;
        if (latest?.id && isCurrentContext()) {
          state.durableConflictCases.set(durableConflictStudyKey(latest.userId, latest.studyId), latest);
          await renderDurableConflictCenter(latest, { ownerId, editorGeneration: state.editorGeneration, studyId: state.activeStudyId });
        }
        if (isCurrentContext()) {
          setStatus("This conflict changed elsewhere. Review the latest evidence before choosing again.", "error", 0);
        }
      } else if (isCurrentContext()) {
        setStatus(`${error?.message || "Conflict operation could not be confirmed."} Retrying the same choice will reuse its operation ID.`, "error", 0);
      }
    } finally {
      state.isResolvingDurableConflict = false;
      updateStudyActionAvailability();
    }
  }

  function renderDurableStudyConflictNotice(remoteEvidenceAdvanced = false) {
    const conflictCase = getActiveDurableConflictCase();
    if (!conflictCase || !els.status) return false;
    const pendingRecovery = getPendingDurableConflictRecovery(
      conflictCase.userId,
      conflictCase.id
    );
    if (pendingRecovery) {
      renderDurableConflictRecoveryNotice();
      setSaveState("Previous resolution confirmation pending");
      updateStudyActionAvailability();
      return true;
    }
    els.status.classList.remove("is-error", "is-success");
    els.status.classList.add("is-conflict");
    els.status.replaceChildren();
    const text = document.createElement("span");
    text.className = "study-conflict-copy";
    text.textContent = state.protectedStudyDraftError
      ? `${state.protectedStudyDraftError} Ordinary Save and Delete remain blocked.`
      : state.protectedStudyDraft
        ? isLegacyProtectedDraft(state.protectedStudyDraft)
          ? "This legacy protected draft is preserved read-only and cannot be updated in place. Ordinary Save and Delete remain blocked."
          : "This device has a protected local draft. You may update it without synchronizing; ordinary Save and Delete remain blocked."
        : remoteEvidenceAdvanced
          ? "Newer conflict evidence is available. Review Differences before resolving; ordinary Save and Delete remain blocked."
          : "This Study has a durable server conflict case. Ordinary Save and Delete are blocked; your local draft can be protected without synchronizing it.";
    if (state.protectedStudyDraftReviewMessage) {
      text.textContent = `${state.protectedStudyDraftReviewMessage} ${text.textContent}`;
    }
    const actions = document.createElement("span");
    actions.className = "study-conflict-actions";
    actions.appendChild(makeConflictCenterButton("Review Differences", () => void openDurableConflictCenter(conflictCase.id)));
    if (state.protectedStudyDraft?.data) {
      const protectedDraftIsOpen = isMatchingProtectedDraftOpenInEditor(
        state.protectedStudyDraft,
        conflictCase
      );
      if (protectedDraftIsOpen) {
        const open = document.createElement("span");
        open.className = "study-conflict-copy";
        open.textContent = "Protected draft is open in the editor.";
        actions.appendChild(open);
      } else {
      actions.appendChild(makeConflictCenterButton("Review protected draft", () => {
        if (
          state.hasUnsavedChanges &&
          !window.confirm("Open the protected draft in the editor? The currently visible unsaved editor content will be replaced. Protect it first if you need to retain it.")
        ) return;
        if (!applyProtectedDraftToEditor(state.protectedStudyDraft, conflictCase, getDurableConflictDisplayStudy(conflictCase))) {
          state.protectedStudyDraftError = "The protected draft no longer matches this conflict. It was not opened or changed.";
          renderDurableStudyConflictNotice();
          return;
        }
        state.activeDurableConflictCaseId = conflictCase.id;
        state.protectedStudyDraftReviewMessage = "Protected local draft opened in the editor; it has not been synchronized.";
        renderStudyList();
        renderDurableStudyConflictNotice();
      }));
      }
    }
    els.status.append(text, actions);
    setSaveState(
      state.protectedStudyDraftError
        ? "Protected draft unavailable"
        : state.protectedStudyDraft
          ? "Protected draft saved on this device"
          : "Conflict review required"
    );
    updateStudyActionAvailability();
    return true;
  }

  async function applyLatestRemoteStudy() {
    if (!state.remoteStudy || state.remoteStudy.deleted) return;

    const latest = state.remoteStudy;
    const ownerId = String(state.loadedStudyUserId || "");
    const draft = state.protectedStudyDraft || state.retainedProtectedStudyDraft;
    applyIncomingStudy(latest, "Latest version loaded.");
    updateStudyActionAvailability();
    const editorGeneration = state.editorGeneration;
    const loadGeneration = state.studyLoadGeneration;
    try {
      const retained = retainedProtectedDraftMatchesActiveStudy(draft, ownerId, latest.id)
        ? draft : await getRetainedProtectedDraftForStudy(ownerId, latest.id);
      if (state.editorGeneration !== editorGeneration || state.studyLoadGeneration !== loadGeneration ||
          String(state.activeStudyId || "") !== String(latest.id) || String(state.loadedStudyUserId || "") !== ownerId) return;
      await showRetainedProtectedDraftIfCurrent(retained, ownerId, latest.id);
    } catch (error) {
      console.warn("Could not check the retained protected draft after loading the latest Study.", error);
    }
  }

  function showStudyConflictDialog(sourceLabel = "another device") {
    if (!state.remoteStudy || state.remoteStudy.deleted) return;

    const remoteVersion = Number(state.remoteStudy.version) || 0;
    const key = `study:${state.activeStudyId || "unknown"}:${remoteVersion}`;

    if (lastStudyConflictDialogKey === key) return;
    lastStudyConflictDialogKey = key;

    if (!window.AppConflictDialog?.show) return;

    window.AppConflictDialog.show({
      key,
      title: "Newer study version available",
      message: `This study was saved from ${sourceLabel} after the version currently open here.`,
      detail: state.hasUnsavedChanges
        ? "Your unsaved changes are still visible. Save is paused so they cannot overwrite the newer version."
        : "Saving is paused until you review or load the newer version.",
      secondaryLabel: "Keep this screen",
      primaryLabel: "Review newer version",
      onPrimary: () => {
        els.status?.scrollIntoView?.({ behavior: "smooth", block: "center" });
        els.status?.querySelector?.(".study-conflict-button")?.focus?.();
      }
    });
  }

  function showStudyDataConflict(error, label = "This item") {
    const code = error?.data?.code || error?.code || "";

    if (!String(code).includes("VERSION_CONFLICT")) {
      return false;
    }

    if (window.AppConflictDialog?.show) {
      const latestTag = error?.data?.latestTag || null;
      const isKeyword = label === "Keyword" && latestTag;

      window.AppConflictDialog.show({
        key: `${code}:${latestTag?.version || error?.data?.latestScripture?.version || "newer"}`,
        title: `${label} changed on another device`,
        message: isKeyword
          ? `The saved Keyword is now “${latestTag.name}”. Your current edit was not saved.`
          : "Your change was not allowed to overwrite the newer saved version.",
        detail: "Your current screen has been left unchanged so nothing is lost. Load the latest saved data before continuing.",
        secondaryLabel: "Keep this screen",
        primaryLabel: "Load latest",
        onPrimary: () => window.location.reload()
      });
    }

    return true;
  }

  function showDuplicateKeywordNotice(error, keywordName = "") {
    const code = error?.data?.code || error?.code || "";

    if (code !== "TAG_DUPLICATE") {
      return false;
    }

    const name = normalizeName(keywordName);

    if (window.AppConflictDialog?.show) {
      window.AppConflictDialog.show({
        key: `duplicate-keyword:${name.toLowerCase()}`,
        title: "Keyword already exists",
        message: name
          ? `"${name}" already exists in your Keyword library.`
          : "That Keyword already exists in your Keyword library.",
        detail: "Use the existing Keyword instead of creating another copy.",
        secondaryLabel: null,
        primaryLabel: "OK"
      });
    }

    return true;
  }

  function renderStudyConflictNotice(sourceLabel = "another window or device", confirmDiscard = false) {
    if (!els.status || !state.remoteStudy) return;

    const durableConflictCase = getVerifiedActiveDurableConflictCaseForRemoteStudy();
    const remoteEvidenceAdvanced = durableConflictCase &&
      remoteStudyIsNewerThanDurableConflictEvidence(durableConflictCase);

    if (durableConflictCase) {
      /*
       * A verified durable case is the single recovery path for this exact
       * owner and Study. It remains safer and clearer than stacking the
       * generic stale-editor dialog, while the remote marker still blocks
       * ordinary Save/Delete.
       */
      if (isOpenDurableConflictCenterForCurrentStudy() && remoteEvidenceAdvanced) {
        flagOpenDurableConflictCenterEvidenceChange();
      }
      renderDurableStudyConflictNotice(remoteEvidenceAdvanced);
      return;
    }

    if (state.remoteStudy.deleted) return;

    if (isOpenDurableConflictCenterForCurrentStudy()) {
      /*
       * The durable Conflict Center is already the active review for this
       * exact owner, Study, and editor generation. Keep its fields intact
       * rather than placing the older generic newer-version dialog over it.
       * The remote marker and action guards remain in state, so Save/Delete
       * stay blocked until the user explicitly resolves the durable case.
       */
      renderDurableStudyConflictNotice();
      return;
    }

    if (statusClearTimer) {
      clearTimeout(statusClearTimer);
      statusClearTimer = null;
    }

    els.status.classList.remove("is-error", "is-success");
    els.status.classList.add("is-conflict");
    els.status.replaceChildren();

    const text = document.createElement("span");
    text.className = "study-conflict-copy";

    if (confirmDiscard) {
      text.textContent =
        "Load the latest saved version and discard your current unsaved changes?";
    } else {
      text.textContent =
        `A newer version of this study is available from ${sourceLabel}. ` +
        (state.hasUnsavedChanges
          ? "Your unsaved changes are still here. Save is paused so nothing can be overwritten."
          : "Load it when you are ready.");
      if (state.newerVersionProtectedDraft) {
        text.textContent += " A separate local-only draft is protected on this device and will not be sent to the server.";
      }
      if (state.protectedStudyDraftError) {
        text.textContent += ` ${state.protectedStudyDraftError}`;
      }
    }

    const actions = document.createElement("span");
    actions.className = "study-conflict-actions";

    if (confirmDiscard) {
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.className = "study-conflict-button is-secondary";
      cancel.textContent = "Cancel";
      cancel.addEventListener("click", () => renderStudyConflictNotice(sourceLabel, false));

      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.className = "study-conflict-button";
      confirm.textContent = "Load Latest";
      confirm.addEventListener("click", applyLatestRemoteStudy);

      actions.append(cancel, confirm);
    } else {
      const protect = document.createElement("button");
      protect.type = "button";
      protect.className = "study-conflict-button is-secondary";
      protect.textContent = state.newerVersionProtectedDraft
        ? "Update local-only draft"
        : "Protect local draft";
      protect.addEventListener("click", () => {
        void persistNewerVersionProtectedStudyDraft()
          .then(() => {
            renderStudyConflictNotice(sourceLabel, false);
            setStatus("Your unsaved edit is protected only on this device. It was not sent to the server.", "success", 0);
          })
          .catch((error) => {
            state.protectedStudyDraftError = String(error?.message || "The local-only draft could not be protected. Your edit remains in the editor.");
            renderStudyConflictNotice(sourceLabel, false);
          });
      });
      const load = document.createElement("button");
      load.type = "button";
      load.className = "study-conflict-button";
      load.textContent = "Load Latest";
      load.addEventListener("click", () => {
        if (state.hasUnsavedChanges) {
          renderStudyConflictNotice(sourceLabel, true);
          return;
        }

        applyLatestRemoteStudy();
      });

      actions.append(protect, load);
    }

    els.status.append(text, actions);
    setSaveState("Newer version available");
    updateStudyActionAvailability();

    if (!confirmDiscard) {
      showStudyConflictDialog(sourceLabel);
    }
  }

  function renderPersistedStudyConflictNotice() {
    if (!els.status || !state.persistedStudyConflict) return;

    if (statusClearTimer) {
      clearTimeout(statusClearTimer);
      statusClearTimer = null;
    }

    els.status.classList.remove("is-error", "is-success");
    els.status.classList.add("is-conflict");
    els.status.replaceChildren();

    const text = document.createElement("span");
    text.className = "study-conflict-copy";

    const isDeleteConflict =
      state.persistedStudyConflict.deleted === true;
    const isOutboxOnlyConflict =
      state.persistedStudyConflict.outboxOnlyConflict === true;

    if (state.protectedStudyDraftError) {
      text.textContent = state.protectedStudyDraftError;
    } else if (isOutboxOnlyConflict) {
      text.textContent =
        "This recovery entry represents unresolved Study conflict evidence stored on this device. Ordinary Save and Delete remain blocked.";
    } else if (isDeleteConflict && state.protectedStudyDraft) {
      text.textContent =
        "This Study has an unresolved deletion conflict. Your latest edit is protected locally. Choose an explicit conflict resolution only after handling the protected draft.";
    } else if (isDeleteConflict) {
      text.textContent =
        "This Study has an unresolved deletion conflict. The local deletion remains pending until you explicitly resolve the conflict.";
    } else if (state.protectedStudyDraft) {
      text.textContent =
        "This Study has an unresolved synchronization conflict. Your latest edit is protected locally. Ordinary Save cannot synchronize it until the conflict is resolved.";
    } else {
      text.textContent =
        "This Study has an unresolved synchronization conflict. Ordinary Save cannot synchronize it until the conflict is resolved.";
    }

    const actions = document.createElement("span");
    actions.className = "study-conflict-actions";

    const durableConflictCase = getActiveDurableConflictCase();
    if (durableConflictCase) {
      actions.appendChild(makeConflictCenterButton(
        "Review Differences",
        () => void openDurableConflictCenter(durableConflictCase.id)
      ));
    }

    if (state.protectedStudyDraft) {
      const review = document.createElement("button");
      review.type = "button";
      review.className = "study-conflict-button";
      review.textContent = "Review protected draft";
      review.addEventListener("click", () => {
        const record = state.persistedStudyConflict;
        const draft = state.protectedStudyDraft;
        const draftData = draft?.data;
        const studyId = record?.studyId;

        if (!draftData || !studyId) return;

        if (!applyProtectedDraftToEditor(draft, null, {
          ...draftData,
          id: studyId,
          version:
            record?.study?.version ??
            draft?.conflictBaseVersion ??
            draft?.baseVersion ??
            null
        })) return;
        state.persistedStudyConflict = record;
        state.protectedStudyDraft = draft;
        state.hasUnsavedChanges = true;
        setSaveState("Protected local draft open");
        renderPersistedStudyConflictNotice();
      });
      actions.appendChild(review);
    }

    if (state.persistedStudyConflict?.study) {
      const keepVisible = document.createElement("button");
      keepVisible.type = "button";
      keepVisible.className = "study-conflict-button is-secondary";
      keepVisible.textContent = "Keep conflict version visible";
      keepVisible.addEventListener("click", () => {
        const record = state.persistedStudyConflict;
        const draft = state.protectedStudyDraft;

        if (!record?.study) return;

        applyStudyToForm(record.study);
        state.persistedStudyConflict = record;
        state.protectedStudyDraft = draft;
        renderPersistedStudyConflictNotice();
      });
      actions.appendChild(keepVisible);
    }

    if (isDeleteConflict && !state.protectedStudyDraft) {
      const useSynced = document.createElement("button");
      useSynced.type = "button";
      useSynced.className = "study-conflict-button is-secondary";
      useSynced.textContent = "Use synced version";
      useSynced.addEventListener("click", () => {
        void resolvePersistedStudyDeleteConflict("use-synced");
      });
      actions.appendChild(useSynced);

      const keepDelete = document.createElement("button");
      keepDelete.type = "button";
      keepDelete.className = "study-conflict-button";
      keepDelete.textContent = "Keep local deletion";
      keepDelete.addEventListener("click", () => {
        void resolvePersistedStudyDeleteConflict("keep-delete");
      });
      actions.appendChild(keepDelete);
    }

    els.status.append(text, actions);
    updateStudyActionAvailability();
  }

  async function persistConflictProtectedStudyDraft(userId, context) {
    const record = context?.conflictRecord;
    const studyId = String(context?.studyId || record?.studyId || "");

    if (!userId || !studyId || !window.UserData?.saveConflictProtectedStudyDraft) {
      throw new Error("The latest Study edit could not be protected on this device.");
    }

    cancelLocalStudyAutosave();
    const snapshot = cloneStudyDraftData(context?.data || {});
    const existingDraft = context?.protectedDraft || null;
    const durableConflictCase = context?.durableConflictCase || null;
    const isUpdate = Boolean(existingDraft);
    const source = context?.editorStudySource || null;
    const canUpdateContext = Boolean(
      isUpdate &&
      source?.kind === "protected-draft" &&
      String(source.ownerId || "") === String(existingDraft.userId || "") &&
      String(source.studyId || "") === String(existingDraft.studyId || "") &&
      String(source.draftId || "") === String(existingDraft.protectedDraftId || "") &&
      Number(source.draftRevision) === Number(existingDraft.draftRevision) &&
      String(source.conflictCaseId || "") === String(existingDraft.conflictCaseId || "") &&
      String(context.studyId || "") === String(existingDraft.studyId || "")
    );
    if (isUpdate && !canUpdateContext) {
      throw new Error("This protected draft was not the source of the current editor. Reopen the protected draft before updating it.");
    }
    let requestedDraftId = "";
    const runSave = () => {
      if (!isCurrentEditorSaveContext(context)) {
        throw new Error("The Study changed before its protected draft could be updated. The existing draft was left unchanged.");
      }
      requestedDraftId = isUpdate
        ? String(existingDraft.protectedDraftId || "")
        : newProtectedDraftId();
      return window.UserData.saveConflictProtectedStudyDraft(userId, {
        draftKey: `study:${studyId}`,
        studyId,
        conflictBaseVersion:
          Number(record?.baseVersion) || Number(context?.studyVersion) || null,
        data: snapshot,
        durableConflictCase,
        conflictCaseId: String(durableConflictCase?.id || existingDraft?.conflictCaseId || ""),
        protectedDraftId: requestedDraftId,
        expectedDraftId: isUpdate ? String(existingDraft.protectedDraftId || "") : "",
        expectedDraftRevision: isUpdate ? Number(existingDraft.draftRevision) : null
      });
    };
    const queuedSave = localStudySaveQueue.then(runSave, runSave);
    localStudySaveQueue = queuedSave.catch(() => null);
    const draft = await queuedSave;

    if (isCurrentEditorSaveContext(context)) {
      const currentDraft = state.protectedStudyDraft;
      const previousDraftStillCurrent = existingDraft
        ? Boolean(currentDraft &&
          String(currentDraft.protectedDraftId || "") === String(existingDraft.protectedDraftId || "") &&
          Number(currentDraft.draftRevision) === Number(existingDraft.draftRevision) &&
          String(currentDraft.conflictCaseId || "") === String(existingDraft.conflictCaseId || ""))
        : !currentDraft;
      state.protectedStudyDraft = draft;
      setEditorStudySource({
        kind: "protected-draft",
        ownerId: String(draft.userId || ""),
        studyId: String(draft.studyId || ""),
        conflictCaseId: String(draft.conflictCaseId || ""),
        draftId: String(draft.protectedDraftId || ""),
        draftRevision: draft.draftRevision ?? null,
        editorFingerprint: studyDraftSnapshotFingerprint(collectStudyData()),
        editorGeneration: state.editorGeneration
      });
      renderStudyList();
      state.protectedStudyDraftError = "";
      const activeCase = getActiveDurableConflictCase();
      const expectedCaseId = String(durableConflictCase?.id || existingDraft?.conflictCaseId || "");
      const expectedRevision = isUpdate ? Number(existingDraft.draftRevision) + 1 : 1;
      if (
        previousDraftStillCurrent &&
        String(context.ownerId || "") === String(userId) &&
        String(draft?.userId || "") === String(userId) &&
        String(draft?.studyId || "") === studyId &&
        String(draft?.purpose || "") === "study-conflict-protected" &&
        String(draft?.conflictCaseId || "") === expectedCaseId &&
        (!durableConflictCase || (String(activeCase?.id || "") === expectedCaseId &&
          String(activeCase?.userId || "") === String(userId) &&
          String(activeCase?.studyId || "") === studyId)) &&
        Boolean(requestedDraftId) && String(draft?.protectedDraftId || "") === requestedDraftId &&
        Number.isInteger(expectedRevision) && Number(draft?.draftRevision) === expectedRevision &&
        studyDraftSnapshotFingerprint(draft.data) === studyDraftSnapshotFingerprint(snapshot) &&
        studyDraftSnapshotFingerprint(collectStudyData()) === studyDraftSnapshotFingerprint(snapshot)
      ) {
        markClean("Protected local draft saved");
      }
    }
    return draft;
  }

  async function persistNewerVersionProtectedStudyDraft() {
    const context = captureEditorSaveContext(collectStudyData());
    const userId = await getTrustedStudyUserId();
    if (!userId || !isCurrentEditorSaveContext(context)) {
      throw new Error("The current Study user could not be verified. Your unsaved edit remains in the editor.");
    }
    const existing = state.newerVersionProtectedDraft;
    const draft = await window.UserData?.saveNewerVersionProtectedStudyDraft?.(userId, {
      studyId: context.studyId,
      baseVersion: context.studyVersion,
      data: context.data,
      protectedDraftId: existing?.protectedDraftId || newProtectedDraftId(),
      expectedDraftId: existing?.protectedDraftId || "",
      expectedDraftRevision: existing ? Number(existing.draftRevision) : null
    });
    if (!draft) throw new Error("The local-only draft could not be protected on this device.");
    if (!isCurrentEditorSaveContext(context)) return draft;
    state.newerVersionProtectedDraft = draft;
    setEditorStudySource({
      kind: "newer-version-protected-draft",
      ownerId: String(draft.userId || ""),
      studyId: String(draft.studyId || ""),
      draftId: String(draft.protectedDraftId || ""),
      draftRevision: Number(draft.draftRevision),
      editorGeneration: state.editorGeneration
    });
    return draft;
  }

  async function resolvePersistedStudyDeleteConflict(resolution) {
    const record = state.persistedStudyConflict;
    const studyId = String(record?.studyId || state.activeStudyId || "");
    const userId = await getTrustedStudyUserId();

    if (!record?.deleted || !studyId || !userId) {
      setStatus(
        "This deletion conflict cannot be resolved until the verified Study user is available.",
        "error",
        0
      );
      return;
    }

    if (state.protectedStudyDraft) {
      state.protectedStudyDraftError =
        "Handle the protected local draft before resolving this deletion conflict.";
      renderPersistedStudyConflictNotice();
      return;
    }

    const resolve = resolution === "keep-delete"
      ? window.UserData?.resolveStudyDeleteConflictKeepDelete
      : window.UserData?.resolveStudyConflictUseSyncedVersion;

    if (typeof resolve !== "function") {
      setStatus("Study conflict resolution is unavailable on this device.", "error", 0);
      return;
    }

    state.isSaving = true;
    updateStudyActionAvailability();

    try {
      const result = await resolve(userId, studyId);
      state.deleteConflictStudyIds.delete(studyId);
      state.persistedStudyConflict = null;
      state.protectedStudyDraft = null;
      state.protectedStudyDraftError = "";

      if (resolution === "keep-delete") {
        state.studies = state.studies.filter(
          (study) => String(study?.id || "") !== studyId
        );
        applyStudyToForm(getEmptyStudy());
        renderStudyList();
        setStatus(
          "The local deletion remains pending synchronization.",
          "success"
        );
      } else {
        const study = result?.study;

        if (!study?.id) {
          throw new Error("The synchronized Study version was not available after resolution.");
        }

        upsertStudyInState(study);
        applyStudyToForm(study);
        renderStudyList();
        setStatus("Using the synchronized Study version.", "success");
      }
    } catch (error) {
      console.error("Could not resolve Study deletion conflict:", error);
      setStatus(
        error?.message || "The deletion conflict could not be resolved.",
        "error",
        0
      );
    } finally {
      state.isSaving = false;
      updateStudyActionAvailability();
    }
  }

  function ensureReferencedScriptureFeedback() {
    if (els.scriptureFeedback?.isConnected) {
      return els.scriptureFeedback;
    }

    const card = els.scriptureList?.closest(".study-tool-card");
    const heading = card?.querySelector(".study-tool-heading");

    if (!card || !heading) return null;

    const feedback = document.createElement("div");
    feedback.className = "referenced-scripture-feedback";
    feedback.setAttribute("aria-live", "polite");
    feedback.hidden = true;
    heading.after(feedback);

    els.scriptureFeedback = feedback;
    return feedback;
  }

  function setReferencedScriptureFeedback(message, type = "error") {
    const feedback = ensureReferencedScriptureFeedback();
    if (!feedback) return;

    if (referencedScriptureFeedbackTimer) {
      clearTimeout(referencedScriptureFeedbackTimer);
      referencedScriptureFeedbackTimer = null;
    }

    const finalMessage = message || "";
    feedback.textContent = finalMessage;
    feedback.hidden = !finalMessage;
    feedback.classList.toggle("is-error", Boolean(finalMessage) && type === "error");
    feedback.classList.toggle("is-success", Boolean(finalMessage) && type === "success");
    feedback.setAttribute("role", type === "error" ? "alert" : "status");

    // This is a transient confirmation, not persistent status. Clear the exact
    // rendered feedback node after five seconds so it cannot remain visible.
    if (finalMessage === "Referenced Scriptures refreshed." && type === "success") {
      const feedbackNode = feedback;
      const expectedMessage = finalMessage;

      referencedScriptureFeedbackTimer = window.setTimeout(() => {
        referencedScriptureFeedbackTimer = null;

        if (!feedbackNode.isConnected || feedbackNode.textContent !== expectedMessage) {
          return;
        }

        feedbackNode.textContent = "";
        feedbackNode.hidden = true;
        feedbackNode.classList.remove("is-error", "is-success");
        feedbackNode.setAttribute("role", "status");
      }, 5000);
    }
  }

  function ensureReferencedScriptureRefreshNotice() {
    if (els.referencedRefreshNotice?.isConnected) {
      return els.referencedRefreshNotice;
    }

    const card = els.scriptureList?.closest(".study-tool-card");
    const heading = card?.querySelector(".study-tool-heading");

    if (!card || !heading) return null;

    const notice = document.createElement("div");
    notice.className = "study-referenced-refresh-notice";
    notice.setAttribute("role", "status");
    notice.hidden = true;

    const text = document.createElement("span");
    text.className = "study-referenced-refresh-text";
    text.textContent = "New Scripture changes are available. Refresh this section before saving.";

    const button = document.createElement("button");
    button.type = "button";
    button.className = "study-referenced-refresh-button";
    button.textContent = "Refresh";
    button.addEventListener("click", refreshReferencedScripturesManually);

    notice.append(text, button);
    heading.insertAdjacentElement("afterend", notice);

    els.referencedRefreshNotice = notice;
    els.referencedRefreshText = text;
    els.referencedRefreshButton = button;

    return notice;
  }

  function hasReferencedScriptureWorkInProgress() {
    return Boolean(
      state.editingScriptureIndex !== null ||
      normalizeName(els.scriptureReference?.value || "") ||
      normalizeName(els.scriptureNote?.value || "")
    );
  }

  function updateReferencedScriptureRefreshNotice() {
    const notice = ensureReferencedScriptureRefreshNotice();
    if (!notice) return;

    if (!state.referencedScripturesStale) {
      notice.hidden = true;
      return;
    }

    notice.hidden = false;

    const busy = hasReferencedScriptureWorkInProgress();
    const blockedByWholeStudy = Boolean(state.remoteStudy);

    if (els.referencedRefreshText) {
      if (blockedByWholeStudy) {
        els.referencedRefreshText.textContent =
          "Scripture changes are available, but a newer whole-study version must be loaded first.";
      } else if (busy) {
        els.referencedRefreshText.textContent =
          "New Scripture changes are available. Finish your current Scripture edit, then refresh before saving.";
      } else {
        els.referencedRefreshText.textContent =
          "New Scripture changes are available. Refresh this section before saving.";
      }
    }

    if (els.referencedRefreshButton) {
      els.referencedRefreshButton.disabled = busy || blockedByWholeStudy;
      els.referencedRefreshButton.textContent = "Refresh";
    }
  }

  function mergeReferencedScriptureChanges(remoteScriptures) {
    const remote = Array.isArray(remoteScriptures) ? remoteScriptures : [];

    if (!state.referencedScripturesDirty) {
      return remote.slice();
    }

    const merged = state.linkedScriptures.slice();
    const seen = new Set(
      merged
        .map((item) => getNormalizedReferenceKey(item?.reference || ""))
        .filter(Boolean)
    );

    remote.forEach((item) => {
      const key = getNormalizedReferenceKey(item?.reference || "");
      if (!key || seen.has(key)) return;
      merged.push(item);
      seen.add(key);
    });

    return merged;
  }

  async function refreshReferencedScripturesManually() {
    if (
      !state.referencedScripturesStale ||
      !state.referencedScripturesRemoteStudy ||
      state.remoteStudy ||
      hasReferencedScriptureWorkInProgress()
    ) {
      updateReferencedScriptureRefreshNotice();
      return;
    }

    const remoteStudy = state.referencedScripturesRemoteStudy;
    const remoteVersion = Number(remoteStudy.version) || 0;

    if (
      remoteStudy.id !== state.activeStudyId ||
      remoteVersion <= (Number(state.activeStudyVersion) || 0)
    ) {
      state.referencedScripturesStale = false;
      state.referencedScripturesRemoteStudy = null;
      updateReferencedScriptureRefreshNotice();
      updateStudyActionAvailability();
      return;
    }

    if (els.referencedRefreshButton) {
      els.referencedRefreshButton.disabled = true;
      els.referencedRefreshButton.textContent = "Refreshing...";
    }

    state.linkedScriptures = mergeReferencedScriptureChanges(remoteStudy.linkedScriptures);
    state.activeStudyVersion = remoteVersion;
    state.referencedScripturesStale = false;
    state.referencedScripturesRemoteStudy = null;

    upsertStudyInState(remoteStudy);
    renderStudyList();
    renderLinkedScriptures();
    renderRelatedScriptures();

    setReferencedScriptureFeedback("Referenced Scriptures refreshed.", "success");
    updateReferencedScriptureRefreshNotice();
    updateStudyActionAvailability();

    if (state.hasUnsavedChanges) {
      setSaveState("Unsaved changes");
    } else {
      setSaveState("Synced", "success");
    }
  }

  function markReferencedScripturesDirty() {
    state.referencedScripturesDirty = true;
    markDirty();
  }

  function createLocalStudyDraftId() {
    if (window.crypto?.randomUUID) {
      return window.crypto.randomUUID();
    }

    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  function ensureLocalStudyDraftKey() {
    if (state.activeStudyId) {
      state.localDraftKey = `study:${state.activeStudyId}`;
      return state.localDraftKey;
    }

    if (!state.localDraftKey || !state.localDraftKey.startsWith("new:")) {
      state.localDraftKey = `new:${createLocalStudyDraftId()}`;
    }

    return state.localDraftKey;
  }

  function cancelLocalStudyAutosave() {
    if (localStudyAutoSaveTimer) {
      clearTimeout(localStudyAutoSaveTimer);
      localStudyAutoSaveTimer = null;
    }

    localStudyAutoSaveGeneration += 1;
  }

  function cloneStudyDraftData(data) {
    if (typeof window.structuredClone === "function") {
      return window.structuredClone(data);
    }

    return JSON.parse(JSON.stringify(data));
  }

  function captureEditorSaveContext(data) {
    return {
      editorGeneration: state.editorGeneration,
      ownerId: String(
        state.loadedStudyUserId ||
        window.UserData?.getLiveAuthenticatedUserId?.() ||
        ""
      ),
      studyId: String(state.activeStudyId || ""),
      studyVersion: state.activeStudyVersion,
      draftKey: String(state.localDraftKey || ""),
      conflictRecord: state.persistedStudyConflict
        ? cloneStudyDraftData(state.persistedStudyConflict)
        : null,
      protectedDraft: state.protectedStudyDraft
        ? cloneStudyDraftData(state.protectedStudyDraft)
        : null,
      editorStudySource: state.editorStudySource
        ? cloneStudyDraftData(state.editorStudySource)
        : null,
      data: cloneStudyDraftData(data),
      studies: cloneStudyDraftData(state.studies),
      categories: cloneStudyDraftData(state.categories),
      selectedTags: cloneStudyDraftData(state.selectedTags),
      linkedScriptures: cloneStudyDraftData(state.linkedScriptures)
    };
  }

  function isCurrentEditorSaveContext(context) {
    const liveOwnerId = String(
      window.UserData?.getLiveAuthenticatedUserId?.() || ""
    );

    return Boolean(
      context &&
      hasCurrentStudyOwnerAuthorization() && context.ownerId && context.ownerId === expectedStudyOwnerId &&
      context.editorGeneration === state.editorGeneration &&
      String(state.activeStudyId || "") === context.studyId &&
      (liveOwnerId ? context.ownerId === liveOwnerId : sharedAuthIsSignedInOffline()) &&
      context.ownerId === state.loadedStudyUserId
    );
  }

  async function isAuthorizedStudyOwner(ownerId) {
    try {
      return Boolean(ownerId && window.UserData?.requireAuthorizedStudyOwner &&
        await window.UserData.requireAuthorizedStudyOwner(ownerId));
    } catch (_) {
      return false;
    }
  }

  async function saveCurrentStudyDraftNow(options = {}) {
    const showStatus = options.showStatus !== false;

    if (
      state.persistedStudyConflict ||
      getActiveDurableConflictCase() ||
      !state.hasUnsavedChanges ||
      !window.UserData?.saveStudyDraft ||
      !window.UserData?.getLiveAuthenticatedUserId?.()
    ) {
      return null;
    }

    const generation = localStudyAutoSaveGeneration;
    const draftKey = ensureLocalStudyDraftKey();
    const snapshot = cloneStudyDraftData(collectStudyData());
    const studyId = state.activeStudyId || "";
    const baseVersion = state.activeStudyVersion;
    const ownerId = String(state.loadedStudyUserId || window.UserData.getLiveAuthenticatedUserId() || "");
    const ownerGeneration = studyOwnerGeneration;
    const editorGeneration = state.editorGeneration;
    const statusIsCurrent = () => generation === localStudyAutoSaveGeneration &&
      ownerGeneration === studyOwnerGeneration && editorGeneration === state.editorGeneration &&
      ownerId === state.loadedStudyUserId && hasCurrentStudyOwnerAuthorization() &&
      draftKey === state.localDraftKey && state.hasUnsavedChanges;

    if (showStatus) {
      setSaveState("Saving draft on this device...");
    }

    let authorizationFailed = false;
    const runSave = async () => {
      if (generation !== localStudyAutoSaveGeneration || !ownerId ||
          String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== ownerId ||
          String(state.loadedStudyUserId || "") !== ownerId) return null;
      try { await window.UserData.requireAuthorizedStudyOwner(ownerId); }
      catch (error) { authorizationFailed = true; throw error; }
      if (generation !== localStudyAutoSaveGeneration ||
          String(window.UserData?.getLiveAuthenticatedUserId?.() || "") !== ownerId ||
          String(state.loadedStudyUserId || "") !== ownerId) return null;
      return window.UserData.saveStudyDraft({ draftKey, studyId, baseVersion, data: snapshot });
    };

    const queuedSave = localStudySaveQueue.then(runSave, runSave);
    localStudySaveQueue = queuedSave.catch(() => null);

    try {
      const draft = await queuedSave;

      if (
        showStatus && draft && statusIsCurrent()
      ) {
        setSaveState("Draft saved on this device", "success");
      }

      return draft;
    } catch (error) {
      window.UserOfflineDB?.reportStorageFailure?.(error);
      console.error("Study Desk local autosave failed:", error);

      if (
        showStatus && statusIsCurrent()
      ) {
        const availability = window.UserOfflineDB?.getAvailability?.().status;
        setSaveState(availability && !["available", "unknown"].includes(availability)
          ? "Local storage unavailable. Unsaved work is only in this window."
          : authorizationFailed
            ? "Draft not saved. Your account could not be verified."
            : "Draft save failed. Unsaved work is only in this window.");
      }

      return null;
    }
  }

  function scheduleLocalStudyAutosave() {
    if (
      state.persistedStudyConflict ||
      !window.UserData?.saveStudyDraft ||
      !window.UserData?.getLiveAuthenticatedUserId?.()
    ) {
      return;
    }

    if (localStudyAutoSaveTimer) {
      clearTimeout(localStudyAutoSaveTimer);
    }

    localStudyAutoSaveGeneration += 1;
    const generation = localStudyAutoSaveGeneration;

    localStudyAutoSaveTimer = window.setTimeout(() => {
      localStudyAutoSaveTimer = null;

      if (generation !== localStudyAutoSaveGeneration) {
        return;
      }

      saveCurrentStudyDraftNow();
    }, LOCAL_STUDY_AUTOSAVE_DELAY_MS);
  }

  async function deleteLocalStudyDraft(draftKey) {
    const key = String(draftKey || "");
    if (!key || !window.UserData?.deleteStudyDraft) return;

    try {
      await window.UserData.deleteStudyDraft(key);
    } catch (error) {
      console.warn("Could not remove Study Desk local draft:", error);
    }
  }

  function discardCurrentLocalStudyDraft() {
    const draftKey = state.localDraftKey;
    cancelLocalStudyAutosave();

    if (state.protectedStudyDraft || state.persistedStudyConflict) {
      return false;
    }

    void deleteLocalStudyDraft(draftKey);
    return true;
  }

  function markDirty() {
    studyEmergencySequence += 1;
    state.hasUnsavedChanges = true;
    setSaveState("Unsaved changes");
    scheduleLocalStudyAutosave();
    const availability = window.UserOfflineDB?.getAvailability?.();
    if (availability && !["available", "unknown"].includes(availability.status)) {
      window.dispatchEvent(new CustomEvent("user-offline-db-availability", { detail: availability }));
    }
  }

  function confirmDiscardUnsavedChanges() {
    if (!state.hasUnsavedChanges) {
      return true;
    }

    const shouldDiscard = confirm("You have unsaved changes. Leave without saving?");

    if (shouldDiscard) {
      const discarded = discardCurrentLocalStudyDraft();

      if (!discarded && state.protectedStudyDraft) {
        setSaveState("Protected conflict draft remains on this device");
      }
    }

    return shouldDiscard;
  }

  function markClean(message = "Saved") {
    state.hasUnsavedChanges = false;
    cancelLocalStudyAutosave();
    setSaveState(message, "success");
  }

  function studyRequiresReview(record) {
    return record?.recoveryRequired === true || Boolean(record?.studyRecovery);
  }

  function showStudyReviewRequired() {
    state.hasUnsavedChanges = false;
    cancelLocalStudyAutosave();
    setSaveState("Saved on this device — review required");
    setStatus("This Study edit is saved on this device but cannot synchronize until it is reviewed. Study recovery tools are not yet available.", "warning", 0);
  }
  
  function setListStatus(message, type) {
    if (!els.listStatus) return;

    els.listStatus.textContent = message || "";
    els.listStatus.classList.toggle("is-error", type === "error");
    els.listStatus.classList.toggle("is-success", type === "success");
  }

  function setSaveState(message, type) {
    if (!els.saveState) return;

    els.saveState.textContent = message || "";
    els.saveState.classList.toggle("is-success", type === "success");
  }

  const privateStudyModalVisibility = new Map();
  function showAuthChecking() {
    for (const modal of document.querySelectorAll('.study-modal, .app-conflict-dialog')) {
      if (!privateStudyModalVisibility.has(modal)) privateStudyModalVisibility.set(modal, modal.style.visibility);
      modal.style.visibility = 'hidden';
    }
    if (els.authMessage) {
      els.authMessage.hidden = true;
    }

    if (els.app) {
      els.app.hidden = true;
    }

    if (els.search) {
      els.search.disabled = true;
    }
  }

  function showLoggedOut() {
    if (els.authMessage) els.authMessage.hidden = false;
    if (els.app) els.app.hidden = true;
  
    if (els.search) {
      els.search.disabled = true;
      els.search.value = "";
    }
  }
  
  function showApp() {
    if (!hasCurrentStudyOwnerAuthorization()) {
      showAuthChecking();
      return;
    }
    if (els.authMessage) els.authMessage.hidden = true;
    if (els.app) els.app.hidden = false;
    for (const [modal, visibility] of privateStudyModalVisibility) modal.style.visibility = visibility;
    privateStudyModalVisibility.clear();
  
    if (els.search) {
      els.search.disabled = false;
    }
  }

  let studyLoadPromise = null;
  let studyOwnerGeneration = 0;
  let expectedStudyOwnerId = "";
  let authorizedStudyOwnerId = "";
  let studyOwnerCheckSequence = 0;
  let studyEmergencySequence = 0;
  const pendingStudyEmergencies = new Map();
  let categoryEmergencySequence = 0;
  const pendingCategoryEmergencies = new Map();
  const STUDY_OWNER_RECHECK_MS = 15000;

  function hasCurrentStudyOwnerAuthorization() {
    const live = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
    return Boolean(authorizedStudyOwnerId && authorizedStudyOwnerId === expectedStudyOwnerId &&
      (!state.loadedStudyUserId || state.loadedStudyUserId === authorizedStudyOwnerId) &&
      (live ? live === authorizedStudyOwnerId : sharedAuthIsSignedInOffline()));
  }
  let studyAuthRetryTimer = null;
  let studyAuthRetryCount = 0;
  let activeStudyRemoteCheckPromise = null;
  let activeConflictReviewCheckPromise = null;
  let activeConflictReviewFetch = null;
  let conflictReviewCheckKey = "";
  let conflictReviewCheckNextAt = 0;
  let conflictReviewCheckFailures = 0;

  const STUDY_AUTH_RETRY_LIMIT = 6;

  function fetchConflictReviewCaseOnce(ownerId, caseId) {
    const key = `${ownerId}\u0000${caseId}`;
    if (activeConflictReviewFetch) {
      if (activeConflictReviewFetch.key === key) return activeConflictReviewFetch.promise;
      return Promise.reject(new Error("Another conflict case check is already in progress."));
    }
    const request = { key, promise: null };
    request.promise = Promise.resolve().then(() => window.UserData.fetchStudyConflictCase(ownerId, caseId))
      .finally(() => { if (activeConflictReviewFetch === request) activeConflictReviewFetch = null; });
    activeConflictReviewFetch = request;
    return request.promise;
  }

  function getSharedStudyAuthState() {
    return (
      window.getCurrentAuthUIState?.() ||
      document.documentElement.dataset.authState ||
      ""
    );
  }

  function sharedAuthIsSignedInOnline() {
    return (
      getSharedStudyAuthState() ===
      "signed-in-online"
    );
  }

  function sharedAuthIsSignedInOffline() {
    return (
      getSharedStudyAuthState() ===
      "signed-in-offline"
    );
  }

  async function getTrustedStudyUserId() {
    const liveUserId =
      window.UserData?.getLiveAuthenticatedUserId?.() ||
      "";

    if (liveUserId) {
      return liveUserId;
    }

    if (sharedAuthIsSignedInOffline()) {
      return (
        await window.UserData?.getLastVerifiedUserId?.()
      ) || "";
    }

    return "";
  }

  function clearStudyAuthRetry() {
    if (studyAuthRetryTimer) {
      clearTimeout(studyAuthRetryTimer);
      studyAuthRetryTimer = null;
    }

    studyAuthRetryCount = 0;
  }

  function scheduleStudyAuthRetry() {
    if (
      studyAuthRetryTimer ||
      studyAuthRetryCount >=
        STUDY_AUTH_RETRY_LIMIT
    ) {
      return;
    }

    studyAuthRetryCount += 1;

    const delay =
      Math.min(
        250 * studyAuthRetryCount,
        1250
      );

    studyAuthRetryTimer =
      setTimeout(() => {
        studyAuthRetryTimer = null;

        if (!sharedAuthIsSignedInOnline()) {
          return;
        }

        handleStudyDeskAuthState({
          id:
            window.Clerk?.user?.id ||
            window.clerk?.user?.id ||
            "authenticated-user"
        });
      }, delay);
  }

  function captureStudyEmergencyBeforeClear(force = false) {
      const unavailable = force || !["available", "unknown"].includes(window.UserOfflineDB?.getAvailability?.().status || "unknown");
      const originalOwner = String(state.loadedStudyUserId || "");
      if (!state.hasUnsavedChanges) return true;
      if (unavailable && state.hasUnsavedChanges && originalOwner && authorizedStudyOwnerId === originalOwner) {
        const context = String(state.activeStudyId || state.localDraftKey || "new-study");
        try {
          const data = { study: collectStudyData(), studyId: state.activeStudyId || "", baseVersion: state.activeStudyVersion,
            quillDelta: state.quill?.getContents?.() || null };
          const key = JSON.stringify([originalOwner, context]);
          if (window.UserOfflineDB.preserveEmergencySnapshot({ owner: originalOwner, editor: "study-desk", context,
            sequence: studyEmergencySequence, data })) pendingStudyEmergencies.set(key, { owner: originalOwner, context, sequence: studyEmergencySequence });
          return Number(pendingStudyEmergencies.get(key)?.sequence) >= studyEmergencySequence;
        } catch (error) { console.error("Could not retain the unsaved Study in memory:", error?.name || "Error"); }
      }
      return false;
  }

  function captureCategoryEmergencyBeforeClear() {
    const owner = String(state.loadedStudyUserId || authorizedStudyOwnerId || "");
    const newName = String(els.newCategoryName?.value || "");
    const edits = Array.from(els.categoryList?.querySelectorAll(".study-category-inline-row.is-dirty") || []).map((row) => ({
      id: String(row.dataset.categoryId || ""),
      originalName: String(row.dataset.originalName || ""),
      name: String(row.querySelector(".study-category-inline-input")?.value || "")
    }));
    if (!newName.trim() && !edits.length) return true;
    if (!owner || authorizedStudyOwnerId !== owner || edits.some((edit) => !edit.id)) return false;
    try {
      const sequence = ++categoryEmergencySequence;
      const context = `category-manager:${sequence}`;
      if (!window.UserOfflineDB.preserveEmergencySnapshot({ owner, editor: "study-category", context, sequence, data: { newName, edits } })) return false;
      const pending = pendingCategoryEmergencies.get(owner) || [];
      pending.push({ context, sequence });
      pendingCategoryEmergencies.set(owner, pending);
      return true;
    } catch (error) {
      console.error("Could not retain unsaved Category edits in memory:", error?.name || "Error");
      return false;
    }
  }

  function clearStudyDeskOwnerDisplay() {
      showAuthChecking();
      const preserved = captureStudyEmergencyBeforeClear(true) && captureCategoryEmergencyBeforeClear();
      studyOwnerCheckSequence += 1;
      authorizedStudyOwnerId = "";
      studyOwnerGeneration += 1;
      state.studyLoadGeneration += 1;
      state.editorGeneration += 1;
      cancelLocalStudyAutosave();
      showAuthChecking();
      studyLoadPromise = null;
      clearStudyAuthRetry();
      if (!preserved) return false;
      if (els.newCategoryName) els.newCategoryName.value = "";
      els.categoryList?.replaceChildren();
      byId("category-emergency-restore")?.remove();
      state.retainedProtectedStudyDraft = null;
      clearRetainedProtectedDraftNotice();
      const retainedModal = byId("study-retained-protected-draft-modal");
      if (retainedModal) { retainedModal.hidden = true; retainedModal.firstElementChild?.replaceChildren(); }

      state.studies = [];
      state.categories = [];
      state.filter = "all";
      state.lastCategoryId = "";
      state.managedCategoryId = "";
      renderCategoryDropdown();
      renderFilterTabs();
      state.availableTags = [];
      resetManagedTagScriptureState();
      state.managedTagId = "";
      state.activeStudyId = null;
      state.activeStudyVersion = null;
      state.caseStateRecovery = null;
      state.remoteStudy = null;
      state.referencedScripturesStale = false;
      state.referencedScripturesRemoteStudy = null;
      state.referencedScripturesDirty = false;
      state.keywordDataStale = false;
      state.hasLoaded = false;
      state.durableConflictCases.clear();
      state.durableConflictOperationRecoveries.clear();
      state.activeDurableConflictCaseId = "";
      state.loadedStudyUserId = "";
      state.persistedStudyConflict = null;
      state.protectedStudyDraft = null;
      state.newerVersionProtectedDraft = null;
      state.editorStudySource = null;
      state.isResolvingDurableConflict = false;
      state.localDraftKey = "";
      state.selectedTags = [];
      state.linkedScriptures = [];
      state.hasUnsavedChanges = false;
      state.categorySyncRecords = [];
      state.deleteConflictStudyIds.clear();
      if (window.AppConflictDialog?.isOpen?.()) window.AppConflictDialog.close();
      for (const modal of document.querySelectorAll('.study-modal')) {
        modal.hidden = true;
        if (modal.id === 'study-conflict-center-modal' || modal.id === 'study-retained-protected-draft-modal') {
          modal.firstElementChild?.replaceChildren();
        }
      }
      if (els.list) els.list.replaceChildren();
      applyStudyToForm(getEmptyStudy());
      return true;
  }

  function handleStudyDeskAuthState(user, revalidateOnly = false) {
    if (!user) {
      expectedStudyOwnerId = "";
      clearStudyDeskOwnerDisplay();
      showLoggedOut();
      return;
    }

    const incomingOwnerId = String(user.id || "");
    if (!incomingOwnerId || incomingOwnerId === "authenticated-user") {
      // Resolve a missing live identity through the existing trusted offline path.
      if (sharedAuthIsSignedInOffline()) {
        const generation = studyOwnerGeneration;
        getTrustedStudyUserId().then((trustedId) => {
          if (generation === studyOwnerGeneration && sharedAuthIsSignedInOffline() && trustedId) {
            handleStudyDeskAuthState({ id: String(trustedId) });
          }
        }).catch(() => {});
      }
      return;
    }
    if (expectedStudyOwnerId && expectedStudyOwnerId !== incomingOwnerId) {
      if (!clearStudyDeskOwnerDisplay()) return;
    }
    expectedStudyOwnerId = incomingOwnerId;
    const generation = studyOwnerGeneration;
    const sequence = ++studyOwnerCheckSequence;
    Promise.resolve().then(() => {
      if (!window.UserData?.requireAuthorizedStudyOwner) throw new Error("Study owner verification is unavailable.");
      return window.UserData.requireAuthorizedStudyOwner(incomingOwnerId);
    }).then(() => {
      if (generation !== studyOwnerGeneration || sequence !== studyOwnerCheckSequence ||
          expectedStudyOwnerId !== incomingOwnerId) return;
      authorizedStudyOwnerId = incomingOwnerId;
      showStudyEmergencyRestore(incomingOwnerId);
      if (revalidateOnly && state.hasLoaded) {
        showApp();
        return;
      }
      applyAuthorizedStudyDeskAuthState(incomingOwnerId);
    }).catch((error) => {
      if (generation !== studyOwnerGeneration || sequence !== studyOwnerCheckSequence ||
          expectedStudyOwnerId !== incomingOwnerId) return;
      if (getSharedStudyAuthState() === "checking" || error?.code === "STUDY_OWNER_VERIFICATION_TIMEOUT") {
        captureStudyEmergencyBeforeClear(true);
        authorizedStudyOwnerId = "";
        showAuthChecking();
        return;
      }
      expectedStudyOwnerId = "";
      clearStudyDeskOwnerDisplay();
      showLoggedOut();
    });
  }

  function applyAuthorizedStudyDeskAuthState(incomingOwnerId) {
  
    if (state.hasLoaded) {
      clearStudyAuthRetry();
      showApp();
      if (sharedAuthIsSignedInOnline()) {
        refreshDurableStudyConflictCases().catch((error) => {
          console.warn("Could not refresh durable Study conflict cases after authentication changed:", error);
        });
        reconcileDurableConflictOperations().catch((error) => {
          console.warn("Could not recover pending Study conflict resolutions after authentication changed:", error);
        });
      }
      return;
    }
  
    if (!studyLoadPromise) {
      const generation = studyOwnerGeneration;
      const promise = loadStudies(incomingOwnerId, generation)
        .then(async () => {
          if (generation === studyOwnerGeneration && expectedStudyOwnerId === incomingOwnerId && sharedAuthIsSignedInOnline()) {
            try {
              await reconcileDurableConflictOperations();
            } catch (error) {
              console.warn("Could not recover pending Study conflict resolutions during initialization:", error);
            }
          }
        })
        .finally(() => {
          if (studyLoadPromise === promise) studyLoadPromise = null;
        });
      studyLoadPromise = promise;
    }
  }

  function showStudyEmergencyRestore(owner) {
    if (![...pendingStudyEmergencies.values()].some(item => item.owner === owner) || !els.saveState?.parentElement) return;
    let button = document.getElementById("study-emergency-restore");
    if (!button) {
      button = document.createElement("button"); button.id = "study-emergency-restore"; button.type = "button";
      button.textContent = "Restore unsaved Study from this window"; els.saveState.parentElement.appendChild(button);
    }
    button.onclick = async () => {
      const pending = [...pendingStudyEmergencies.values()].find(item => item.owner === owner), generation = studyOwnerGeneration, editorGeneration = state.editorGeneration;
      if (!pending || pending.owner !== owner || state.hasUnsavedChanges || !state.hasLoaded || studyLoadPromise) {
        setSaveState("Finish or preserve current edits before restoring the earlier Study."); return;
      }
      try {
        await window.UserOfflineDB.accessEmergencySnapshot(owner, "study-desk", pending.context,
          () => generation === studyOwnerGeneration && editorGeneration === state.editorGeneration && hasCurrentStudyOwnerAuthorization() && !state.hasUnsavedChanges && state.hasLoaded && !studyLoadPromise,
          (saved) => {
            if (!saved) return;
            applyStudyToForm({ ...saved.data.study, id: saved.data.studyId || undefined, version: saved.data.baseVersion });
            if (saved.data.quillDelta && state.quill) state.quill.setContents(saved.data.quillDelta, "silent");
            markDirty(); pendingStudyEmergencies.delete(JSON.stringify([owner, pending.context])); button.remove();
            setSaveState("Restored in this window only. Save or export your changes.");
          });
      } catch (error) { if (generation === studyOwnerGeneration && hasCurrentStudyOwnerAuthorization()) setSaveState(error.message || "The original owner must be verified before recovery."); }
    };
  }
  
  function bindStudyDeskAuthState() {
    window.addEventListener("auth-owner-transition-start", () => {
      showAuthChecking();
      captureStudyEmergencyBeforeClear(true);
      if (captureCategoryEmergencyBeforeClear()) {
        if (els.newCategoryName) els.newCategoryName.value = "";
        els.categoryList?.replaceChildren();
        byId("category-emergency-restore")?.remove();
      }
      studyOwnerCheckSequence += 1;
      studyOwnerGeneration += 1;
      state.studyLoadGeneration += 1;
      cancelLocalStudyAutosave();
      authorizedStudyOwnerId = "";
    });
    function applySharedAuthState(detail = {}) {
      const sharedState =
        String(
          detail.state ||
          document.documentElement.dataset.authState ||
          ""
        );

      if (
        !sharedState ||
        sharedState === "checking"
      ) {
        showAuthChecking();
        return;
      }

      const signedInOnline =
        detail.signedIn === true &&
        detail.offline !== true &&
        detail.logoutPending !== true;

      if (signedInOnline) {
        handleStudyDeskAuthState({
          id:
            detail.userId ||
            window.Clerk?.user?.id ||
            window.clerk?.user?.id ||
            "authenticated-user"
        });
        return;
      }

      const signedInOffline =
        detail.signedIn === true &&
        detail.offline === true &&
        detail.logoutPending !== true;

      if (signedInOffline) {
        handleStudyDeskAuthState({
          id:
            detail.userId ||
            window.Clerk?.user?.id ||
            window.clerk?.user?.id ||
            "authenticated-user"
        });
        return;
      }

      handleStudyDeskAuthState(null);
    }

    window.addEventListener(
      "auth-state-changed",
      (event) => {
        applySharedAuthState(
          event.detail || {}
        );
      }
    );

    const revalidate = () => {
      if (!expectedStudyOwnerId) return;
      const live = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
      if (live && live !== expectedStudyOwnerId) {
        handleStudyDeskAuthState({ id: live }, true);
      } else {
        handleStudyDeskAuthState({ id: expectedStudyOwnerId }, true);
      }
    };
    window.addEventListener("focus", revalidate);
    window.addEventListener("online", revalidate);
    window.addEventListener("offline", revalidate);
    window.addEventListener("app-connectivity-changed", revalidate);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) revalidate(); });
    window.setInterval(() => { if (!document.hidden) revalidate(); }, STUDY_OWNER_RECHECK_MS);

    /*
     * The authentication controller may have completed before this script
     * attaches its event listener. Read the already-rendered shared state once
     * so Study Desk cannot remain locked merely because it missed that event.
     */
    const currentAuthState =
      window.getCurrentAuthUIState?.() ||
      document.documentElement.dataset.authState ||
      "";

    const currentUserId =
      window.Clerk?.user?.id ||
      window.clerk?.user?.id ||
      "";

    applySharedAuthState({
      state: currentAuthState,
      signedIn:
        currentAuthState ===
          "signed-in-online" ||
        currentAuthState ===
          "signed-in-offline",
      offline:
        currentAuthState ===
        "signed-in-offline",
      logoutPending:
        currentAuthState ===
        "logout-pending",
      userId: currentUserId
    });
  }
    
  async function fetchJson(url, options = {}) {
    const owner = String(expectedStudyOwnerId || state.loadedStudyUserId || "");
    const generation = studyOwnerGeneration;
    if (!owner || !window.UserData?.studyOwnerFetch) throw new Error("The Study owner could not be verified.");
    const authorizationGeneration = await window.UserOfflineDB.getAuthorizationGeneration();
    const response = await window.UserData.studyOwnerFetch(owner, url, {
      credentials: "include",
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    });

    let result = null;

    try {
      result = await response.json();
    } catch (error) {
      if (error?.code === "STUDY_OWNER_CONTEXT_CHANGED" || error?.code === "STUDY_OWNER_MISMATCH") throw error;
      result = { ok: false, message: "Unexpected server response" };
    }

    if (generation !== studyOwnerGeneration || expectedStudyOwnerId !== owner ||
        !(await isAuthorizedStudyOwner(owner)) || generation !== studyOwnerGeneration || expectedStudyOwnerId !== owner ||
        authorizationGeneration !== await window.UserOfflineDB.getAuthorizationGeneration()) {
      throw new Error("The Study owner changed while the request was pending.");
    }

    if (response.status === 401) {
      const requestError =
        new Error(
          "Please log in to use Study Desk."
        );

      requestError.status = 401;
      requestError.data = result;

      if (sharedAuthIsSignedInOnline()) {
        showAuthChecking();
      } else {
        showLoggedOut();
      }

      throw requestError;
    }

    if (!response.ok) {
      const requestError = new Error(result.message || "Request failed");
      requestError.status = response.status;
      requestError.data = result;
      throw requestError;
    }

    return result;
  }

  function toDateInput(value) {
    if (!value) return "";

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return String(value).slice(0, 10);
    }

    return date.toISOString().slice(0, 10);
  }

  function formatDate(value) {
    if (!value) return "";

    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      return "";
    }

    return date.toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric"
    });
  }

  function getCategoryById(id) {
    return state.categories.find((category) => category.id === id) || null;
  }

  function getCategoryName(id) {
    const category = getCategoryById(id);
    return category ? category.name : "Study";
  }

  function normalizeName(value) {
    return String(value || "").trim().replace(/\s+/g, " ");
  }

  function properCaseKeywordName(value) {
    return normalizeName(value)
      .toLocaleLowerCase("en-US")
      .replace(/(^|[\s\-\/(])([\p{L}])/gu, (match, prefix, letter) => {
        return `${prefix}${letter.toLocaleUpperCase("en-US")}`;
      });
  }

  const SCRIPTURE_BOOK_ALIAS_GROUPS = [
    ["Genesis", ["gen", "ge", "gn"]],
    ["Exodus", ["exod", "exo", "ex"]],
    ["Leviticus", ["lev", "le", "lv"]],
    ["Numbers", ["num", "nu", "nm", "nb"]],
    ["Deuteronomy", ["deut", "deu", "dt"]],
    ["Joshua", ["josh", "jos", "jsh"]],
    ["Judges", ["judg", "jdg", "jg", "jdgs"]],
    ["Ruth", ["rth", "ru"]],
    ["1 Samuel", ["1 sam", "1sam", "1 sa", "1sa", "1 sm", "1sm", "i samuel", "i sam", "1st samuel"]],
    ["2 Samuel", ["2 sam", "2sam", "2 sa", "2sa", "2 sm", "2sm", "ii samuel", "ii sam", "2nd samuel"]],
    ["1 Kings", ["1 kings", "1 kgs", "1kgs", "1 ki", "1ki", "i kings", "1st kings"]],
    ["2 Kings", ["2 kings", "2 kgs", "2kgs", "2 ki", "2ki", "ii kings", "2nd kings"]],
    ["1 Chronicles", ["1 chronicles", "1 chron", "1chron", "1 chr", "1chr", "1 ch", "1ch", "i chronicles", "1st chronicles"]],
    ["2 Chronicles", ["2 chronicles", "2 chron", "2chron", "2 chr", "2chr", "2 ch", "2ch", "ii chronicles", "2nd chronicles"]],
    ["Ezra", ["ezr"]],
    ["Nehemiah", ["neh", "ne"]],
    ["Esther", ["esth", "est"]],
    ["Job", []],
    ["Psalms", ["psalm", "ps", "psa", "pss", "psm"]],
    ["Proverbs", ["prov", "pro", "prv", "pr"]],
    ["Ecclesiastes", ["eccl", "ecc", "ecl"]],
    ["Song of Solomon", ["song of songs", "song of solomon", "song of sol", "song", "sos"]],
    ["Isaiah", ["isa", "is"]],
    ["Jeremiah", ["jer", "je", "jr"]],
    ["Lamentations", ["lam", "la"]],
    ["Ezekiel", ["ezek", "eze", "ezk"]],
    ["Daniel", ["dan", "da", "dn"]],
    ["Hosea", ["hos", "ho"]],
    ["Joel", ["jl"]],
    ["Amos", ["am"]],
    ["Obadiah", ["obad", "ob"]],
    ["Jonah", ["jon"]],
    ["Micah", ["mic", "mi"]],
    ["Nahum", ["nah", "na"]],
    ["Habakkuk", ["hab", "hb"]],
    ["Zephaniah", ["zeph", "zep", "zp"]],
    ["Haggai", ["hag", "hg"]],
    ["Zechariah", ["zech", "zec", "zc"]],
    ["Malachi", ["mal", "ml"]],
    ["Matthew", ["matt", "mat", "mt"]],
    ["Mark", ["mrk", "mk"]],
    ["Luke", ["luk", "lk"]],
    ["John", ["joh", "jhn", "jn"]],
    ["Acts", ["act", "ac"]],
    ["Romans", ["rom", "ro", "rm"]],
    ["1 Corinthians", ["1 corinthians", "1 corinth", "1 cor", "1cor", "1 co", "1co", "i corinthians", "i cor", "1st corinthians"]],
    ["2 Corinthians", ["2 corinthians", "2 corinth", "2 cor", "2cor", "2 co", "2co", "ii corinthians", "ii cor", "2nd corinthians"]],
    ["Galatians", ["gal", "ga"]],
    ["Ephesians", ["eph", "ep"]],
    ["Philippians", ["phil", "php"]],
    ["Colossians", ["col"]],
    ["1 Thessalonians", ["1 thessalonians", "1 thess", "1thess", "1 thes", "1thes", "1 th", "1th", "i thessalonians", "i thess", "1st thessalonians"]],
    ["2 Thessalonians", ["2 thessalonians", "2 thess", "2thess", "2 thes", "2thes", "2 th", "2th", "ii thessalonians", "ii thess", "2nd thessalonians"]],
    ["1 Timothy", ["1 timothy", "1 tim", "1tim", "1 ti", "1ti", "1 tm", "1tm", "i timothy", "i tim", "1st timothy"]],
    ["2 Timothy", ["2 timothy", "2 tim", "2tim", "2 ti", "2ti", "2 tm", "2tm", "ii timothy", "ii tim", "2nd timothy"]],
    ["Titus", ["tit"]],
    ["Philemon", ["phlm", "phm", "pm"]],
    ["Hebrews", ["heb", "he"]],
    ["James", ["jas", "jam", "jm"]],
    ["1 Peter", ["1 peter", "1 pet", "1pet", "1 pe", "1pe", "1 pt", "1pt", "i peter", "i pet", "1st peter"]],
    ["2 Peter", ["2 peter", "2 pet", "2pet", "2 pe", "2pe", "2 pt", "2pt", "ii peter", "ii pet", "2nd peter"]],
    ["1 John", ["1 john", "1 jn", "1jn", "1 jhn", "1jhn", "1 joh", "1joh", "i john", "i jn", "1st john"]],
    ["2 John", ["2 john", "2 jn", "2jn", "2 jhn", "2jhn", "2 joh", "2joh", "ii john", "ii jn", "2nd john"]],
    ["3 John", ["3 john", "3 jn", "3jn", "3 jhn", "3jhn", "3 joh", "3joh", "iii john", "iii jn", "3rd john"]],
    ["Jude", []],
    ["Revelation", ["rev", "re", "rv"]]
  ];

  function getScriptureBookAliasKey(value) {
    return String(value || "")
      .toLowerCase()
      .replace(/[.'’]/g, "")
      .replace(/[^a-z0-9]+/g, "");
  }

  const SCRIPTURE_BOOK_ALIAS_MAP = new Map();

  SCRIPTURE_BOOK_ALIAS_GROUPS.forEach(([canonicalName, aliases]) => {
    [canonicalName, ...aliases].forEach((alias) => {
      SCRIPTURE_BOOK_ALIAS_MAP.set(getScriptureBookAliasKey(alias), canonicalName);
    });
  });


  function getCanonicalScriptureBookName(value) {
    const aliasKey = getScriptureBookAliasKey(normalizeName(value));
    return SCRIPTURE_BOOK_ALIAS_MAP.get(aliasKey) || "";
  }

  function normalizeScriptureReference(value) {
    let cleaned = normalizeName(value);

    if (!cleaned) {
      return "";
    }

    cleaned = cleaned
      .replace(/[\u2012\u2013\u2014\u2212]/g, "-")
      .replace(/\s*:\s*/g, ":")
      .replace(/\s*-\s*/g, "-");

    const match = cleaned.match(/^(.+?)(\s+\d.*)$/);

    // If the user entered only a recognized book alias, canonicalize the
    // book name but leave it invalid until a chapter or verse is supplied.
    if (!match) {
      return getCanonicalScriptureBookName(cleaned) || cleaned;
    }

    const rawBookName = normalizeName(match[1]);
    const canonicalBookName = getCanonicalScriptureBookName(rawBookName);

    // Keep unknown book text intact so validation can reject it explicitly.
    const bookName = canonicalBookName || rawBookName;
    let reference = `${bookName}${match[2]}`;

    // Remove partial-verse letters such as 22a, 22b, 22c.
    reference = reference.replace(
      /(\d+)([a-z])(?=\s*(?:-|,|;|$))/gi,
      "$1"
    );

    return reference;
  }

  function positiveScriptureInteger(value) {
    const number = Number(value);
    return Number.isInteger(number) && number > 0 ? number : null;
  }

  function buildClientParsedScriptureReference(
    book,
    startChapter,
    startVerse,
    endChapter,
    endVerse
  ) {
    if (!book || !startChapter) {
      return null;
    }

    if (startVerse === null) {
      if (!endChapter || endVerse !== null || endChapter < startChapter) {
        return null;
      }

      return {
        normalizedReference: endChapter === startChapter
          ? `${book} ${startChapter}`
          : `${book} ${startChapter}-${endChapter}`,
        book,
        startChapter,
        startVerse: null,
        endChapter,
        endVerse: null
      };
    }

    if (!endChapter || !endVerse) {
      return null;
    }

    if (endChapter < startChapter) {
      return null;
    }

    if (endChapter === startChapter && endVerse < startVerse) {
      return null;
    }

    let normalizedReference = `${book} ${startChapter}:${startVerse}`;

    if (endChapter !== startChapter || endVerse !== startVerse) {
      normalizedReference += endChapter === startChapter
        ? `-${endVerse}`
        : `-${endChapter}:${endVerse}`;
    }

    return {
      normalizedReference,
      book,
      startChapter,
      startVerse,
      endChapter,
      endVerse
    };
  }

  function parseScriptureReferenceInput(value) {
    const normalized = normalizeScriptureReference(value);

    if (!normalized) {
      return null;
    }

    let match = normalized.match(/^(.+?)\s+(\d+):(\d+)-(\d+):(\d+)$/);

    if (match) {
      const book = getCanonicalScriptureBookName(match[1]);
      const startChapter = positiveScriptureInteger(match[2]);
      const startVerse = positiveScriptureInteger(match[3]);
      const endChapter = positiveScriptureInteger(match[4]);
      const endVerse = positiveScriptureInteger(match[5]);

      return buildClientParsedScriptureReference(
        book,
        startChapter,
        startVerse,
        endChapter,
        endVerse
      );
    }

    match = normalized.match(/^(.+?)\s+(\d+):(\d+)-(\d+)$/);

    if (match) {
      const book = getCanonicalScriptureBookName(match[1]);
      const chapter = positiveScriptureInteger(match[2]);
      const startVerse = positiveScriptureInteger(match[3]);
      const endVerse = positiveScriptureInteger(match[4]);

      return buildClientParsedScriptureReference(
        book,
        chapter,
        startVerse,
        chapter,
        endVerse
      );
    }

    match = normalized.match(/^(.+?)\s+(\d+)-(\d+)$/);

    if (match) {
      const book = getCanonicalScriptureBookName(match[1]);
      const startChapter = positiveScriptureInteger(match[2]);
      const endChapter = positiveScriptureInteger(match[3]);

      return buildClientParsedScriptureReference(
        book,
        startChapter,
        null,
        endChapter,
        null
      );
    }

    match = normalized.match(/^(.+?)\s+(\d+):(\d+)$/);

    if (match) {
      const book = getCanonicalScriptureBookName(match[1]);
      const chapter = positiveScriptureInteger(match[2]);
      const verse = positiveScriptureInteger(match[3]);

      return buildClientParsedScriptureReference(
        book,
        chapter,
        verse,
        chapter,
        verse
      );
    }

    match = normalized.match(/^(.+?)\s+(\d+)$/);

    if (match) {
      const book = getCanonicalScriptureBookName(match[1]);
      const chapter = positiveScriptureInteger(match[2]);

      return buildClientParsedScriptureReference(
        book,
        chapter,
        null,
        chapter,
        null
      );
    }

    return null;
  }

  function validateScriptureReference(value) {
    const cleaned = normalizeName(value);

    if (!cleaned) {
      return {
        valid: false,
        code: "EMPTY",
        reference: "",
        message: "Enter a Scripture reference."
      };
    }

    const normalized = normalizeScriptureReference(cleaned);
    const parsed = parseScriptureReferenceInput(normalized);

    if (parsed) {
      return {
        valid: true,
        code: "",
        reference: parsed.normalizedReference,
        parsed,
        message: ""
      };
    }

    if (getCanonicalScriptureBookName(normalized)) {
      return {
        valid: false,
        code: "MISSING_LOCATION",
        reference: normalized,
        message: `Enter a chapter or verse, e.g. ${normalized} 3 or ${normalized} 3:16.`
      };
    }

    const bookAndLocation = normalized.match(/^(.+?)(\s+\d.*)$/);

    if (bookAndLocation && !getCanonicalScriptureBookName(bookAndLocation[1])) {
      return {
        valid: false,
        code: "UNKNOWN_BOOK",
        reference: normalized,
        message: "Enter a recognized Bible book, e.g. John 3:16."
      };
    }

    return {
      valid: false,
      code: "INVALID_REFERENCE",
      reference: normalized,
      message: "Enter a valid Scripture reference, e.g. John 3 or John 3:16."
    };
  }
  
  function validateScriptureReferenceList(value) {
    const cleaned = normalizeName(value);

    if (!cleaned) {
      return {
        valid: false,
        code: "EMPTY",
        reference: "",
        references: [],
        message: "Enter a Scripture reference."
      };
    }

    const rawSegments = String(value)
      .split(";")
      .map((segment) => normalizeName(segment))
      .filter(Boolean);

    if (!rawSegments.length) {
      return {
        valid: false,
        code: "EMPTY",
        reference: "",
        references: [],
        message: "Enter a Scripture reference."
      };
    }

    const references = [];
    const seen = new Set();
    let currentBook = "";

    for (const rawSegment of rawSegments) {
      let candidate = rawSegment;

      if (/^\d/.test(candidate) && currentBook) {
        candidate = `${currentBook} ${candidate}`;
      }

      const validation = validateScriptureReference(candidate);

      if (!validation.valid) {
        return {
          valid: false,
          code: validation.code,
          reference: references.length
            ? `${references.join("; ")}; ${normalizeScriptureReference(candidate)}`
            : normalizeScriptureReference(candidate),
          references,
          message: `"${rawSegment}" is not valid. ${validation.message}`
        };
      }

      currentBook = validation.parsed?.book || currentBook;
      const reference = validation.reference;
      const key = reference.toLowerCase();

      if (seen.has(key)) {
        return {
          valid: false,
          code: "DUPLICATE_REFERENCE",
          reference: [...references, reference].join("; "),
          references,
          message: `${reference} appears more than once.`
        };
      }

      seen.add(key);
      references.push(reference);
    }

    return {
      valid: true,
      code: "",
      reference: references.join("; "),
      references,
      message: ""
    };
  }

  function normalizeColorValue(value) {
    const color = String(value || "").trim();
    return /^#[0-9a-f]{6}$/i.test(color) ? color : "";
  }

  function getExpectedVersion(value) {
    const version = Number(value);
    return Number.isInteger(version) && version >= 1 ? version : null;
  }

  function withExpectedVersion(url, value) {
    const version = getExpectedVersion(value);
    if (version === null) return url;
    return `${url}${url.includes("?") ? "&" : "?"}expectedVersion=${encodeURIComponent(version)}`;
  }

  function sortByOrderAndName(items) {
    items.sort((a, b) => ((a.sortOrder || 0) - (b.sortOrder || 0)) || String(a.name || "").localeCompare(String(b.name || "")));
  }

  function updateSelectedCategoryReferences(category) {
    state.studies = state.studies.map((study) => {
      if (study.categoryId !== category.id) return study;
      return { ...study, category };
    });
  }

  function updateSelectedTagReferences(tag) {
    state.availableTags = state.availableTags.map((item) => (item.id === tag.id ? tag : item));
    state.selectedTags = state.selectedTags.map((item) => (item.id === tag.id ? tag : item));
    state.studies = state.studies.map((study) => ({
      ...study,
      tags: Array.isArray(study.tags) ? study.tags.map((item) => (item.id === tag.id ? tag : item)) : []
    }));
  }

  function getWordCount() {
    if (!state.quill) return 0;

    const text = state.quill.getText().trim();

    if (!text) return 0;

    return text.split(/\s+/).filter(Boolean).length;
  }

  function updateWordCount() {
    if (!els.wordCount) return;

    const count = getWordCount();
    els.wordCount.textContent = `${count} word${count === 1 ? "" : "s"}`;
  }

  function getPlainPreviewText() {
    if (!state.quill) return "";

    return state.quill.getText().replace(/\s+/g, " ").trim().slice(0, 500);
  }

  function getEmptyStudy() {
    const firstCategory = state.categories[0] || null;

    return {
      id: null,
      version: null,
      title: "",
      categoryId: firstCategory ? firstCategory.id : "",
      category: firstCategory,
      speaker: "",
      location: "",
      studyDate: new Date().toISOString().slice(0, 10),
      mainScripture: "",
      tags: [],
      linkedScriptures: [],
      contentHtml: "",
      previewText: ""
    };
  }

  function collectStudyData() {
    const data = {
      title: els.title.value.trim(),
      categoryId: els.category.value || null,
      speaker: els.speaker.value.trim(),
      location: els.location.value.trim(),
      studyDate: els.date.value || null,
      mainScripture: "",
      tagIds: state.selectedTags.map((tag) => tag.id),
      linkedScriptures: state.linkedScriptures.slice(),
      contentHtml: state.quill ? state.quill.root.innerHTML : "",
      previewText: getPlainPreviewText()
    };

    if (state.activeStudyId && Number.isInteger(state.activeStudyVersion)) {
      data.expectedVersion = state.activeStudyVersion;
    }

    return data;
  }

  function applyStudyToForm(study) {
    if (study?.id && !hasCurrentStudyOwnerAuthorization()) {
      showAuthChecking();
      return;
    }
    const data = study || getEmptyStudy();

    state.editorGeneration += 1;
    state.studyLoadGeneration += 1;

    state.activeStudyId = data.id || null;
    state.localDraftKey = state.activeStudyId
      ? `study:${state.activeStudyId}`
      : `new:${createLocalStudyDraftId()}`;
    const loadedVersion =
      data.version === null ||
      data.version === undefined ||
      data.version === ""
        ? null
        : Number(data.version);

    state.activeStudyVersion =
      Number.isInteger(loadedVersion) &&
      loadedVersion >= 0
        ? loadedVersion
        : null;
    state.caseStateRecovery = null;
    state.remoteStudy = null;
    state.isSaving = false;
    state.persistedStudyConflict = null;
    state.protectedStudyDraft = null;
    state.retainedProtectedStudyDraft = null;
    state.newerVersionProtectedDraft = null;
    state.protectedStudyDraftError = "";
    state.protectedStudyDraftReviewMessage = "";
    clearRetainedProtectedDraftNotice();
    setEditorStudySource({
      kind: "saved-study",
      ownerId: String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || ""),
      studyId: String(data.id || ""),
      editorGeneration: state.editorGeneration
    });
    lastStudyConflictDialogKey = "";
    state.referencedScripturesStale = false;
    state.referencedScripturesRemoteStudy = null;
    state.referencedScripturesDirty = false;
    state.selectedTags = Array.isArray(data.tags) ? data.tags.slice() : [];
    state.linkedScriptures = Array.isArray(data.linkedScriptures) ? data.linkedScriptures.slice() : [];
    state.studyScriptureTab = "referenced";
    state.previewScriptureTab = "referenced";
    state.relatedScripturesExpanded = false;
    state.previewRelatedScripturesExpanded = false;
    state.editingScriptureIndex = null;
    invalidateRelatedScriptures();

    const categoryId = data.categoryId || data.category?.id || state.categories[0]?.id || "";

    els.title.value = data.title || "";
    els.speaker.value = data.speaker || "";
    els.location.value = data.location || "";
    els.date.value = toDateInput(data.studyDate) || "";
    els.category.value = categoryId;
    state.lastCategoryId = categoryId;

    if (state.quill) {
      const html = data.contentHtml || "";
      state.isApplying = true;

      if (html && state.quill.clipboard && typeof state.quill.clipboard.dangerouslyPasteHTML === "function") {
        state.quill.clipboard.dangerouslyPasteHTML(html);
      } else {
        state.quill.setText("");
      }

      state.isApplying = false;
    }

    els.modeLabel.textContent = state.activeStudyId ? "Edit Study" : "New Study";
    els.editorTitle.textContent = data.title || "Untitled Study";
    els.deleteButton.hidden =
      !state.activeStudyId ||
      !(
        Number.isInteger(state.activeStudyVersion) &&
        state.activeStudyVersion >= 1
      );

    renderSelectedTags();
    renderLinkedScriptures();
    updateWordCount();
    state.hasUnsavedChanges = false;
    setSaveState(state.activeStudyId ? "Loaded" : "Draft not saved yet", state.activeStudyId ? "success" : "");
    setStatus("", "");
    setReferencedScriptureFeedback("", "");
    updateReferencedScriptureRefreshNotice();
    updateStudyActionAvailability();

    if (state.selectedTags.length) {
      loadRelatedScriptures({ force: true });
    }

    switchToEdit();
  }

  function upsertStudyInState(study) {
    if (!study || !study.id) return;

    const index = state.studies.findIndex((item) => item.id === study.id);

    if (index >= 0) {
      state.studies[index] = study;
    } else {
      state.studies.unshift(study);
    }

    state.studies.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  }

  function createSyncMessageId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }

    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  function publishStudySync(type, payload = {}) {
    const message = {
      id: createSyncMessageId(),
      type,
      sentAt: Date.now(),
      ...payload
    };

    if (studySyncChannel) {
      studySyncChannel.postMessage(message);
      return;
    }

    try {
      localStorage.setItem(STUDY_SYNC_STORAGE_KEY, JSON.stringify(message));
      localStorage.removeItem(STUDY_SYNC_STORAGE_KEY);
    } catch (error) {
      console.warn("Study sync fallback failed:", error);
    }
  }

  function publishKeywordDataChanged() {
    publishStudySync("keyword-data-changed", {
      source: "study-desk"
    });
  }

  function applyIncomingStudy(study, statusMessage) {
    if (!study || !study.id) return;

    const wasPreview = state.isPreview;
    const retainedDraft = state.retainedProtectedStudyDraft;
    const ownerId = String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "");

    upsertStudyInState(study);
    applyStudyToForm(study);
    renderStudyList();
    showRetainedProtectedDraftIfCurrent(retainedDraft, ownerId, study.id);

    if (wasPreview) {
      switchToPreview();
    }

    if (statusMessage) {
      setStatus(statusMessage, "success");
    }
  }

  function handleIncomingStudyUpdate(study, sourceLabel = "another window or device") {
    if (!study || !study.id) return;

    upsertStudyInState(study);
    renderStudyList();

    if (study.id !== state.activeStudyId) {
      return;
    }

    const incomingVersion = Number(study.version) || 0;
    const activeVersion = Number(state.activeStudyVersion) || 0;
    const currentRemoteVersion = Number(state.remoteStudy?.version) || 0;

    if (incomingVersion <= activeVersion || incomingVersion <= currentRemoteVersion) {
      return;
    }

    // Whole-study updates are never applied automatically while this page is open.
    // The user chooses when to load them, so active work is never replaced silently.
    state.remoteStudy = study;
    updateReferencedScriptureRefreshNotice();
    renderStudyConflictNotice(sourceLabel);
  }

  function handleIncomingReferencedScriptureUpdate(
    study,
    sourceLabel = "the Bible page"
  ) {
    if (!study || !study.id) return;

    upsertStudyInState(study);
    renderStudyList();

    if (study.id !== state.activeStudyId) {
      return;
    }

    const incomingVersion = Number(study.version) || 0;
    const activeVersion = Number(state.activeStudyVersion) || 0;
    const currentReferencedVersion =
      Number(state.referencedScripturesRemoteStudy?.version) || 0;

    if (
      incomingVersion <= activeVersion ||
      incomingVersion <= currentReferencedVersion
    ) {
      return;
    }

    // If a whole-study conflict already exists, keep it unless polling merely
    // saw this exact scoped version a fraction before the BroadcastChannel signal.
    const wholeStudyRemoteVersion = Number(state.remoteStudy?.version) || 0;

    if (state.remoteStudy && wholeStudyRemoteVersion > incomingVersion) {
      return;
    }

    if (state.remoteStudy && wholeStudyRemoteVersion < incomingVersion) {
      // The newer scoped save also contains the unresolved whole-study changes.
      // Treat the newest version as a whole-study update so nothing is silently rebased.
      state.remoteStudy = study;
      updateReferencedScriptureRefreshNotice();
      renderStudyConflictNotice("another window or device");
      return;
    }

    if (state.remoteStudy && wholeStudyRemoteVersion === incomingVersion) {
      state.remoteStudy = null;
      setStatus("", "");
    }

    state.referencedScripturesRemoteStudy = study;
    state.referencedScripturesStale = true;

    updateReferencedScriptureRefreshNotice();
    updateStudyActionAvailability();
    setSaveState("Refresh Scriptures before saving");
  }

  async function handleIncomingStudyDelete(studyId, sourceLabel = "another window or device") {
    if (!studyId) return;

    state.studies = state.studies.filter((study) => study.id !== studyId);
    renderStudyList();

    if (studyId !== state.activeStudyId) {
      return;
    }

    if (state.hasUnsavedChanges) {
      state.remoteStudy = { id: studyId, deleted: true };
      setStatus(
        `This study was deleted in ${sourceLabel}. Your unsaved local copy is still visible, but it can no longer be saved over the deleted study.`,
        "error",
        0
      );
      setSaveState("Study deleted elsewhere");
      updateStudyActionAvailability();

      if (window.AppConflictDialog?.show) {
        window.AppConflictDialog.show({
          key: `study-deleted:${studyId}`,
          title: "Study deleted on another device",
          message: "This study was deleted elsewhere while you still have unsaved changes open here.",
          detail: "Your local work is still visible. It has not been silently discarded.",
          secondaryLabel: null,
          primaryLabel: "OK"
        });
      }

      return;
    }

    state.activeStudyId = null;
    state.activeStudyVersion = null;

    if (state.studies.length) {
      await loadStudy(state.studies[0].id);
    } else {
      applyStudyToForm(getEmptyStudy());
      renderStudyList();
    }
  }

  function processStudySyncMessage(message) {
    if (!message || typeof message !== "object") return;

    if (message.type === "keyword-data-changed") {
      state.keywordDataStale = true;
      updateKeywordRefreshNotice();
      return;
    }

    if (message.type === "referenced-scriptures-changed" && message.study) {
      handleIncomingReferencedScriptureUpdate(message.study, "the Bible page");
      return;
    }

    if (message.type === "study-updated" && message.study) {
      handleIncomingStudyUpdate(message.study, "another browser tab");
      return;
    }

    if (message.type === "study-deleted" && message.studyId) {
      handleIncomingStudyDelete(message.studyId, "another browser tab");
    }
  }

  function handleOwnStudySyncSuccess(event) {
    const detail = event?.detail || {};

    if (
      detail.entityType !== "study" ||
      !detail.study?.id
    ) {
      return;
    }

    const syncedStudy = detail.study;
    const syncedStudyId = String(
      syncedStudy.id || ""
    );
    const syncedVersion =
      Number(syncedStudy.version) ||
      Number(detail.version) ||
      0;

    if (!syncedStudyId || syncedVersion < 1) {
      return;
    }

    upsertStudyInState(syncedStudy);
    renderStudyList();

    if (
      syncedStudyId !==
      String(state.activeStudyId || "")
    ) {
      return;
    }

    /*
     * user-data-synced is emitted only after this device's own queued mutation
     * has been accepted by the server. Advance the open Study's known version
     * so the legacy remote-version watcher does not mistake our own save for a
     * change from another browser or device.
     */
    state.activeStudyVersion =
      Math.max(
        Number(state.activeStudyVersion) || 0,
        syncedVersion
      );

    els.deleteButton.hidden = false;

    const remoteVersion =
      Number(state.remoteStudy?.version) ||
      0;

    if (
      state.remoteStudy &&
      remoteVersion <= syncedVersion
    ) {
      state.remoteStudy = null;
    }

    const referencedRemoteVersion =
      Number(
        state.referencedScripturesRemoteStudy?.version
      ) || 0;

    if (
      state.referencedScripturesRemoteStudy &&
      referencedRemoteVersion <=
        syncedVersion
    ) {
      state.referencedScripturesRemoteStudy =
        null;
      state.referencedScripturesStale =
        false;
    }

    lastStudyConflictDialogKey = "";

    if (
      !state.remoteStudy &&
      window.AppConflictDialog?.isOpen?.()
    ) {
      window.AppConflictDialog.close();
    }

    updateReferencedScriptureRefreshNotice();
    updateStudyActionAvailability();

    publishStudySync(
      "study-updated",
      { study: syncedStudy }
    );

    if (!state.hasUnsavedChanges) {
      setStatus("", "");
      setSaveState("Synced", "success");
    }
  }

  async function handleOwnStudyCategorySyncSuccess(
    event
  ) {
    const detail =
      event?.detail || {};

    if (
      detail.entityType !==
      "study_category"
    ) {
      return;
    }

    await refreshCategoryStateFromLocalData({
      refreshOnline: false
    });

    if (detail.deleted === true) {
      const affectedStudyIds =
        new Set(
          Array.isArray(
            detail.affectedStudyIds
          )
            ? detail.affectedStudyIds.map(
                (id) => String(id)
              )
            : []
        );

      state.studies =
        state.studies.map(
          (study) => {
            const shouldClear =
              affectedStudyIds.size
                ? affectedStudyIds.has(
                    String(
                      study.id || ""
                    )
                  )
                : String(
                    study.categoryId || ""
                  ) ===
                  String(
                    detail.entityKey || ""
                  );

            if (!shouldClear) {
              return study;
            }

            return {
              ...study,
              categoryId: null,
              category: null
            };
          }
        );
    } else if (detail.category) {
      updateSelectedCategoryReferences(
        detail.category
      );
    }

    renderCategoryDropdown();
    renderCategoryManager();
    renderStudyList();
  }

  async function handleRemoteStudyCategoryChange(event) {
    const detail = event?.detail || {};

    if (
      detail.entityType !== "study_category" ||
      !detail.entityKey
    ) {
      return;
    }

    const userId = await getTrustedStudyUserId();

    if (
      !userId ||
      String(detail.userId || "") !== String(userId)
    ) {
      return;
    }

    const categoryId = String(detail.entityKey);
    const previouslySelectedId = String(
      els.category?.value || state.lastCategoryId || ""
    );
    const previousCategory = getCategoryById(categoryId);
    const managerHasDraft = Boolean(
      !els.categoryModal?.hidden &&
      els.categoryList?.querySelector(".study-category-inline-row.is-dirty")
    );

    const refreshed = await refreshCategoryStateFromLocalData({
      refreshOnline: false
    });

    if (!refreshed) return;

    const category = getCategoryById(categoryId);

    if (category) {
      updateSelectedCategoryReferences(category);
    } else {
      if (state.filter === categoryId) {
        state.filter = "all";
        renderFilterTabs();
      }

      if (
        previouslySelectedId === categoryId &&
        (state.activeStudyId || state.hasUnsavedChanges)
      ) {
        /*
         * Keep a deleted Category visibly unavailable until the user chooses
         * another one. Never silently assign the open Study to the first
         * Category while the user may still have unsaved work.
         */
        const unavailable = document.createElement("option");
        unavailable.value = categoryId;
        unavailable.textContent =
          `${previousCategory?.name || "Selected Category"} (deleted on another device)`;
        unavailable.disabled = true;
        els.category.insertBefore(unavailable, els.category.firstChild);
        els.category.value = categoryId;
        state.lastCategoryId = categoryId;
        setStatus(
          "The selected Category was deleted on another device. Choose another Category before saving this Study.",
          "error",
          0
        );
      }
    }

    // A Category Manager rename may be typed but not yet saved.
    if (!managerHasDraft) {
      renderCategoryManager();
    }

    renderStudyList();
  }

  async function handleStudyCategoryConflict(
    event
  ) {
    const detail =
      event?.detail || {};

    if (
      detail.entityType !==
      "study_category" ||
      !detail.entityKey
    ) {
      return;
    }

    await refreshCategoryStateFromLocalData({
      refreshOnline: false
    });

    const record =
      getStudyCategoryConflictRecord(
        detail.entityKey
      );

    if (record) {
      showStudyCategoryConflict(
        record
      );
    }
  }

  function initStudySync() {
    window.addEventListener(
      "user-data-synced",
      handleOwnStudySyncSuccess
    );

    window.addEventListener(
      "user-data-synced",
      handleOwnStudyCategorySyncSuccess
    );

    window.addEventListener(
      "user-data-conflict",
      handleStudyCategoryConflict
    );

    window.addEventListener(
      "user-data-remote-change",
      (event) => {
        handleRemoteStudyCategoryChange(event).catch((error) => {
          console.warn("Could not refresh remote Study Category changes:", error);
        });
      }
    );

    window.addEventListener("user-data-study-conflict-case", (event) => {
      const detail = event?.detail || {};
      const activeUserId = String(
        state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || ""
      );
      if (!activeUserId || String(detail.userId || "") !== activeUserId) return;

      const conflictCase = detail.conflictCase || null;
      const openModal = byId("study-conflict-center-modal");
      if (openModal && !openModal.hidden && String(openModal.dataset.ownerId || "") === activeUserId &&
          String(openModal.dataset.studyId || "") === String(state.activeStudyId || "") &&
          String(openModal.dataset.editorGeneration || "") === String(state.editorGeneration) &&
          ((conflictCase && String(conflictCase.studyId || "") === String(openModal.dataset.studyId || "") &&
            (String(conflictCase.id || "") !== String(openModal.dataset.caseId || "") ||
             Number(conflictCase.caseVersion) !== Number(openModal.dataset.caseVersion) ||
             !["open", "deferred"].includes(String(conflictCase.status || "")))) ||
           (!conflictCase && String(detail.caseId || "") === String(openModal.dataset.caseId || "")))) {
        flagOpenDurableConflictCenterEvidenceChange();
      }
      if (conflictCase) {
        const conflictKey = durableConflictStudyKey(
          conflictCase.userId,
          conflictCase.studyId
        );
        const previousCase = state.durableConflictCases.get(conflictKey) || null;
        state.durableConflictCases.set(
          conflictKey,
          conflictCase
        );
        if (
          isOpenDurableConflictCenterForCurrentStudy() &&
          durableConflictRemoteEvidenceAdvanced(previousCase, conflictCase)
        ) {
          flagOpenDurableConflictCenterEvidenceChange();
        }
      } else {
        Array.from(state.durableConflictCases.entries()).forEach(([key, value]) => {
          if (String(value?.id || "") === String(detail.caseId || "")) {
            state.durableConflictCases.delete(key);
          }
        });
      }

      mergeDurableConflictEntriesIntoStudyList();
      renderStudyList();
      if (getActiveDurableConflictCase()) renderDurableStudyConflictNotice();
    });

    window.addEventListener("app-connectivity-changed", (event) => {
      const connectivity = event?.detail || {};
      if (
        sharedAuthIsSignedInOnline() &&
        connectivity.browserOnline !== false &&
        connectivity.appReachable !== false &&
        connectivity.connectionIssue !== true
      ) {
        refreshDurableStudyConflictCases().catch((error) => {
          console.warn("Could not reconcile durable Study conflict cases after reconnect:", error);
        });
        reconcileDurableConflictOperations().catch((error) => {
          console.warn("Could not recover pending Study conflict resolutions after reconnect:", error);
        });
      }
    });

    if ("BroadcastChannel" in window) {
      studySyncChannel = new BroadcastChannel(STUDY_SYNC_CHANNEL_NAME);
      studySyncChannel.addEventListener("message", (event) => {
        processStudySyncMessage(event.data);
      });
    } else {
      window.addEventListener("storage", (event) => {
        if (event.key !== STUDY_SYNC_STORAGE_KEY || !event.newValue) {
          return;
        }

        try {
          processStudySyncMessage(JSON.parse(event.newValue));
        } catch (error) {
          console.warn("Could not read Study Desk sync message:", error);
        }
      });
    }
  }

  async function checkOpenConflictReview() {
    const modal = byId("study-conflict-center-modal");
    const activeCase = getActiveDurableConflictCase();
    if (document.hidden || state.isSaving || state.isResolvingDurableConflict ||
        !sharedAuthIsSignedInOnline() || studyDeskConnectionUnavailable() ||
        !hasCurrentStudyOwnerAuthorization() || !isOpenDurableConflictCenterForCurrentStudy() ||
        !modal || modal.dataset.evidenceStale === "true" || !activeCase ||
        !window.UserData?.fetchStudyConflictCase) return;
    const context = {
      ownerId: String(modal.dataset.ownerId || ""), studyId: String(modal.dataset.studyId || ""),
      caseId: String(modal.dataset.caseId || ""), caseVersion: Number(modal.dataset.caseVersion),
      editorGeneration: state.editorGeneration, loadGeneration: state.studyLoadGeneration
    };
    if (!context.caseId || !Number.isInteger(context.caseVersion) || context.caseVersion < 1 ||
        String(activeCase.id || "") !== context.caseId) return;
    const key = `${context.ownerId}\u0000${context.studyId}\u0000${context.caseId}\u0000${context.editorGeneration}`;
    if (conflictReviewCheckKey !== key) {
      conflictReviewCheckKey = key;
      conflictReviewCheckNextAt = 0;
      conflictReviewCheckFailures = 0;
    }
    if (activeConflictReviewCheckPromise || Date.now() < conflictReviewCheckNextAt) return;
    const current = () => !document.hidden && !state.isSaving && !state.isResolvingDurableConflict &&
      sharedAuthIsSignedInOnline() && !studyDeskConnectionUnavailable() &&
      hasCurrentStudyOwnerAuthorization() && isOpenDurableConflictCenterForCurrentStudy() &&
      modal === byId("study-conflict-center-modal") && modal.dataset.evidenceStale !== "true" &&
      String(modal.dataset.ownerId || "") === context.ownerId &&
      String(modal.dataset.studyId || "") === context.studyId &&
      String(modal.dataset.caseId || "") === context.caseId &&
      Number(modal.dataset.caseVersion) === context.caseVersion &&
      state.editorGeneration === context.editorGeneration && state.studyLoadGeneration === context.loadGeneration;
    activeConflictReviewCheckPromise = (async () => {
      try {
        const freshCase = await fetchConflictReviewCaseOnce(context.ownerId, context.caseId);
        if (!current()) return;
        if (!freshCase || String(freshCase.id || "") !== context.caseId ||
            String(freshCase.userId || "") !== context.ownerId || String(freshCase.studyId || "") !== context.studyId ||
            !Number.isInteger(Number(freshCase.caseVersion)) || Number(freshCase.caseVersion) < context.caseVersion ||
            !["open", "deferred", "resolved"].includes(String(freshCase.status || ""))) {
          throw new Error("The current conflict case could not be verified.");
        }
        conflictReviewCheckFailures = 0;
        conflictReviewCheckNextAt = Date.now() + STUDY_SYNC_POLL_MS;
        if (Number(freshCase.caseVersion) !== context.caseVersion ||
            !["open", "deferred"].includes(String(freshCase.status || "")) ||
            durableConflictRemoteEvidenceAdvanced(activeCase, freshCase)) {
          flagOpenDurableConflictCenterEvidenceChange(freshCase);
        }
      } catch (_) {
        if (current()) {
          conflictReviewCheckFailures += 1;
          conflictReviewCheckNextAt = Date.now() + Math.min(120000, STUDY_SYNC_POLL_MS * (2 ** Math.min(conflictReviewCheckFailures - 1, 3)));
        }
      } finally {
        activeConflictReviewCheckPromise = null;
      }
    })();
    return activeConflictReviewCheckPromise;
  }

  async function checkForRemoteStudyUpdate() {
    // Case changes can require review even when there is no newer saved Study version.
    void checkOpenConflictReview();
    if (
      !state.activeStudyId ||
      state.isSaving ||
      document.hidden ||
      !Number.isInteger(state.activeStudyVersion) ||
      state.activeStudyVersion < 1 ||
      !sharedAuthIsSignedInOnline() ||
      studyDeskConnectionUnavailable()
    ) {
      return;
    }

    const requestedStudyId = String(state.activeStudyId);
    const requestedUserId = String(
      window.UserData?.getLiveAuthenticatedUserId?.() || ""
    );

    if (!requestedUserId) {
      return;
    }

    if (activeStudyRemoteCheckPromise) {
      return activeStudyRemoteCheckPromise;
    }

    const isCurrentRequest = () => (
      sharedAuthIsSignedInOnline() &&
      !studyDeskConnectionUnavailable() &&
      String(state.activeStudyId || "") === requestedStudyId &&
      String(
        window.UserData?.getLiveAuthenticatedUserId?.() || ""
      ) === requestedUserId
    );

    activeStudyRemoteCheckPromise = (async () => {
      try {
        const result = await fetchJson(
          `/api/studies/${encodeURIComponent(requestedStudyId)}`
        );

        if (!isCurrentRequest()) {
          return;
        }

        const freshStudy = result.study;

        if (!freshStudy) return;
        window.UserData.assertServerStudyOwner(freshStudy, requestedUserId, requestedStudyId);

        const freshVersion = Number(freshStudy.version) || 0;
        const activeVersion = Number(state.activeStudyVersion) || 0;

        if (freshVersion > activeVersion) {
          const scopedVersion =
            Number(state.referencedScripturesRemoteStudy?.version) || 0;

          // A known Referenced Scriptures update waits for the section-level
          // Refresh button. Do not escalate that same version into a whole-study
          // conflict while polling.
          if (
            state.referencedScripturesStale &&
            freshVersion <= scopedVersion
          ) {
            return;
          }

          handleIncomingStudyUpdate(freshStudy, "another window or device");
        }
      } catch (error) {
        if (
          error.status === 404 &&
          isCurrentRequest()
        ) {
          await handleIncomingStudyDelete(
            requestedStudyId,
            "another window or device"
          );
        }
      } finally {
        activeStudyRemoteCheckPromise = null;
      }
    })();

    return activeStudyRemoteCheckPromise;
  }

  function startStudySyncPolling() {
    if (state.syncPollTimer) {
      clearInterval(state.syncPollTimer);
    }

    state.syncPollTimer = window.setInterval(checkForRemoteStudyUpdate, STUDY_SYNC_POLL_MS);

    window.addEventListener("focus", () => {
      checkForRemoteStudyUpdate();
      reconcileDurableConflictOperations().catch((error) => {
        console.warn("Could not recover pending Study conflict resolutions after focus:", error);
      });
    });

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        checkForRemoteStudyUpdate();
        reconcileDurableConflictOperations().catch((error) => {
          console.warn("Could not recover pending Study conflict resolutions after visibility restoration:", error);
        });
      }
    });
  }

  function handleVersionConflict(error, actionLabel = "save") {
    const latestStudy = error?.data?.latestStudy || null;

    if (latestStudy) {
      upsertStudyInState(latestStudy);
      renderStudyList();
      state.remoteStudy = latestStudy;
      renderStudyConflictNotice("another window or device");
      return;
    }

    setStatus(
      `The ${actionLabel} was not completed because the latest study version could not be confirmed. Reload the study before trying again.`,
      "error",
      0
    );
    setSaveState("Reload required");
    updateStudyActionAvailability();
  }

  function matchesSearch(study, searchValue) {
    if (!searchValue) return true;

    const text = [
      study.title,
      study.category?.name,
      study.studyType,
      study.speaker,
      study.location,
      study.previewText,
      ...(Array.isArray(study.tags) ? study.tags.map((tag) => tag.name || "") : []),
      ...(Array.isArray(study.linkedScriptures) ? study.linkedScriptures.map((item) => `${item.reference || ""} ${item.note || ""}`) : [])
    ]
      .join(" ")
      .toLowerCase();

    return text.includes(searchValue);
  }

  function getFilteredStudies() {
    const searchValue = (els.search.value || "").trim().toLowerCase();

    return state.studies.filter((study) => {
      const typeMatches = state.filter === "all" || study.categoryId === state.filter;
      const display = getActiveConflictListDisplay(study);
      const displayMatches = Boolean(display && searchValue &&
        [display.title, display.previewText].join(" ").toLowerCase().includes(searchValue));
      return typeMatches && (matchesSearch(study, searchValue) || displayMatches);
    });
  }

  function renderFilterTabs() {
    if (!els.filterTabs) return;

    els.filterTabs.innerHTML = "";

    const allButton = document.createElement("button");
    allButton.type = "button";
    allButton.dataset.studyFilter = "all";
    allButton.textContent = "All";
    allButton.classList.toggle("active", state.filter === "all");
    els.filterTabs.appendChild(allButton);

    state.categories.forEach((category) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.studyFilter = category.id;
      button.textContent = category.name;
      button.classList.toggle("active", state.filter === category.id);
      els.filterTabs.appendChild(button);
    });
  }

  function renderCategoryDropdown() {
    const currentValue = els.category.value || state.lastCategoryId || "";

    els.category.innerHTML = "";

    state.categories.forEach((category) => {
      const option = document.createElement("option");
      option.value = category.id;
      option.textContent = category.name;
      els.category.appendChild(option);
    });

    const manageOption = document.createElement("option");
    manageOption.value = MANAGE_CATEGORY_VALUE;
    manageOption.textContent = "Manage categories...";
    els.category.appendChild(manageOption);

    if (currentValue && state.categories.some((category) => category.id === currentValue)) {
      els.category.value = currentValue;
    } else if (state.categories.length) {
      els.category.value = state.categories[0].id;
    } else {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "No categories yet";
      els.category.insertBefore(option, els.category.firstChild);
      els.category.value = "";
    }

    state.lastCategoryId = els.category.value;
    renderFilterTabs();
  }

  function getActiveConflictListDisplay(study) {
    const source = state.editorStudySource;
    const ownerId = String(state.loadedStudyUserId || "");
    const liveOwnerId = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
    const studyId = String(study?.id || "");
    if (!ownerId || (liveOwnerId && liveOwnerId !== ownerId) || !studyId ||
        studyId !== String(state.activeStudyId || "") ||
        String(source?.ownerId || "") !== ownerId ||
        String(source?.studyId || "") !== studyId ||
        source?.editorGeneration !== state.editorGeneration ||
        !["conflict-snapshot", "protected-draft", "newer-version-protected-draft"].includes(source?.kind) ||
        !state.quill || !els.title) return null;

    const durableCase = getActiveDurableConflictCase();
    const localConflict = state.persistedStudyConflict;
    if (source.kind === "newer-version-protected-draft") {
      const draft = state.newerVersionProtectedDraft;
      if (durableCase || localConflict || !draft?.data ||
          String(draft.purpose || "") !== "study-newer-version-protected" ||
          String(draft.userId || "") !== ownerId || String(draft.studyId || "") !== studyId ||
          !String(draft.protectedDraftId || "") ||
          String(source.draftId || "") !== String(draft.protectedDraftId) ||
          !Number.isInteger(Number(draft.draftRevision)) ||
          Number(source.draftRevision) !== Number(draft.draftRevision)) return null;
      return { title: els.title.value.trim(), previewText: getPlainPreviewText(), label: "Local-only draft · not synchronized" };
    }
    const durableMatches = durableCase &&
      String(durableCase.userId || "") === ownerId &&
      String(durableCase.studyId || "") === studyId &&
      (!source.conflictCaseId || String(source.conflictCaseId) === String(durableCase.id || ""));
    const localMatches = localConflict &&
      String(localConflict.userId || "") === ownerId &&
      String(localConflict.studyId || localConflict.study?.id || "") === studyId &&
      !source.conflictCaseId;
    if (!durableMatches && !localMatches) return null;

    // Presentation only: never replace the cached Study or conflict evidence.
    return {
      title: els.title.value.trim(),
      previewText: getPlainPreviewText(),
      label: source.kind === "protected-draft" ? "Protected local draft" : "Conflict recovery snapshot"
    };
  }

  function renderStudyList() {
    if (!els.list) return;

    if (!hasCurrentStudyOwnerAuthorization()) {
      els.list.replaceChildren();
      showAuthChecking();
      return;
    }

    els.list.innerHTML = "";

    const studies = getFilteredStudies();

    if (!studies.length) {
      setListStatus(state.studies.length ? "No matching studies found." : "No saved studies yet.");
      return;
    }

    setListStatus(`${studies.length} saved stud${studies.length === 1 ? "y" : "ies"}`);

    studies.forEach((study) => {
      const activeDisplay = getActiveConflictListDisplay(study);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "study-list-item";
      button.classList.toggle("active", study.id === state.activeStudyId);
      button.dataset.studyId = study.id;

      const title = document.createElement("strong");
      title.textContent = (activeDisplay ? activeDisplay.title : study.title) || "Untitled Study";

      const meta = document.createElement("span");
      meta.textContent = [
        formatDate(study.studyDate || study.updatedAt),
        study.category?.name || study.studyType,
        activeDisplay?.label,
        state.deleteConflictStudyIds.has(String(study.id || ""))
          ? "Deletion conflict"
          : getActiveDurableConflictCase()?.studyId === String(study.id || "")
            ? "Conflict recovery"
            : state.durableConflictCases.get(durableConflictStudyKey(
                state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.(),
                study.id
              ))
              ? "Conflict recovery"
          : ""
      ]
        .filter(Boolean)
        .join(" • ");

      const preview = document.createElement("span");
      const previewText = activeDisplay ? activeDisplay.previewText : study.previewText;
      preview.textContent = previewText ? previewText.slice(0, 90) : "";

      button.append(title, meta);

      if (preview.textContent) {
        button.appendChild(preview);
      }

      button.addEventListener("click", () => {
        if (!confirmDiscardUnsavedChanges()) {
          return;
        }

        loadStudy(study.id);
      });

      els.list.appendChild(button);
    });
  }

  function getVisibleCategoryFromSyncRecord(record) {
    if (
      !record ||
      record.deleted === true ||
      !record.category
    ) {
      return null;
    }

    return record.category;
  }

  async function refreshCategoryStateFromLocalData({
    refreshOnline = false
  } = {}) {
    const ownerGeneration = studyOwnerGeneration;
    const userId =
      await getTrustedStudyUserId();
    if (ownerGeneration !== studyOwnerGeneration) return true;

    if (
      !userId ||
      !window.UserData?.listCachedStudyCategories
    ) {
      return false;
    }

    if (
      refreshOnline &&
      navigator.onLine &&
      window.UserData?.refreshStudyCategoryCacheFromServer
    ) {
      try {
        await window.UserData.refreshStudyCategoryCacheFromServer();
      } catch (error) {
        console.warn(
          "Could not refresh Study Categories from the server; using the local cache.",
          error
        );
      }
    }

    const records =
      await window.UserData.listCachedStudyCategories(
        userId
      );
    if (ownerGeneration !== studyOwnerGeneration) return true;

    state.categorySyncRecords =
      Array.isArray(records)
        ? records
        : [];

    state.categories =
      state.categorySyncRecords
        .map(getVisibleCategoryFromSyncRecord)
        .filter(Boolean);

    sortByOrderAndName(state.categories);

    if (
      state.managedCategoryId &&
      !state.categories.some(
        (category) =>
          String(category.id) ===
          String(state.managedCategoryId)
      )
    ) {
      state.managedCategoryId =
        state.categories[0]?.id || "";
    }

    renderCategoryDropdown();
    return true;
  }

  async function loadCategories({
    refreshOnline = true
  } = {}) {
    const ownerGeneration = studyOwnerGeneration;
    if (
      await refreshCategoryStateFromLocalData({
        refreshOnline
      })
    ) {
      window.setTimeout(
        () => showFirstStudyCategoryConflict(),
        0
      );
      return;
    }

    const result =
      await fetchJson("/api/study-categories");

    if (ownerGeneration !== studyOwnerGeneration) return;

    state.categories =
      Array.isArray(result.categories)
        ? result.categories
        : [];

    renderCategoryDropdown();
  }

  function getStudyCategoryConflictRecord(categoryId) {
    return state.categorySyncRecords.find(
      (record) =>
        record?.syncStatus === "conflict" &&
        String(record.categoryId || "") ===
          String(categoryId || "")
    ) || null;
  }

  async function resolveStudyCategoryConflict(
    record,
    resolution
  ) {
    if (!record?.categoryId) return;

    const userId =
      await getTrustedStudyUserId();

    if (!userId) {
      setStatus(
        "Sign in before resolving this Category conflict.",
        "error"
      );
      return;
    }

    const categoryId =
      String(record.categoryId);

    try {
      if (resolution === "use-synced") {
        await window.UserData
          .resolveStudyCategoryConflictUseSyncedVersion(
            userId,
            categoryId
          );
      } else if (resolution === "keep-device") {
        await window.UserData
          .resolveStudyCategoryConflictKeepThisDevice(
            userId,
            categoryId
          );
      } else if (resolution === "keep-delete") {
        await window.UserData
          .resolveStudyCategoryDeleteConflictKeepDelete(
            userId,
            categoryId
          );
      } else {
        return;
      }

      await refreshCategoryStateFromLocalData({
        refreshOnline: false
      });

      renderCategoryManager();
      renderStudyList();

      if (
        record.conflictRemoteDeleted === true &&
        resolution === "use-synced"
      ) {
        setStatus(
          "The deletion from the other device was accepted.",
          "success"
        );
      } else if (
        record.conflictRemoteDeleted === true &&
        resolution === "keep-device"
      ) {
        setStatus(
          "This device's Category was restored and is syncing.",
          "success"
        );
      } else if (
        record.deleted === true &&
        resolution === "keep-delete"
      ) {
        setStatus(
          "The Category deletion was kept and is syncing.",
          "success"
        );
      } else if (
        record.deleted === true &&
        resolution === "use-synced"
      ) {
        setStatus(
          "The synced Category was kept.",
          "success"
        );
      } else if (resolution === "keep-device") {
        setStatus(
          "This device's Category was kept and is syncing.",
          "success"
        );
      } else {
        setStatus(
          "The synced Category was loaded.",
          "success"
        );
      }
    } catch (error) {
      setStatus(
        error?.message ||
          "Could not resolve the Category conflict.",
        "error"
      );

      window.setTimeout(
        () => showFirstStudyCategoryConflict(),
        0
      );
    }
  }

  function showStudyCategoryConflict(record) {
    if (
      !record ||
      record.syncStatus !== "conflict" ||
      !window.AppConflictDialog?.show
    ) {
      return;
    }

    const localName =
      normalizeName(record.category?.name) ||
      "this Category";

    const remoteName =
      normalizeName(record.conflictRemote?.name) ||
      "the synced Category";

    if (record.conflictRemoteDeleted === true) {
      window.AppConflictDialog.show({
        key:
          `category-remote-delete:${record.categoryId}:${record.localUpdatedAt || ""}`,
        title: "Category deleted on another device",
        message:
          `“${localName}” was deleted elsewhere while this device had changes.`,
        detail:
          "Your work on this device has been preserved. Choose whether to accept the deletion or restore this Category.",
        secondaryLabel: "Accept deletion",
        primaryLabel: "Restore Category",
        onSecondary: () =>
          resolveStudyCategoryConflict(
            record,
            "use-synced"
          ),
        onPrimary: () =>
          resolveStudyCategoryConflict(
            record,
            "keep-device"
          )
      });
      return;
    }

    if (record.deleted === true) {
      window.AppConflictDialog.show({
        key:
          `category-delete-conflict:${record.categoryId}:${record.conflictRemote?.version || ""}`,
        title: "Category changed on another device",
        message:
          `You deleted “${localName}” on this device, but a newer synced version now exists as “${remoteName}”.`,
        detail:
          "Neither change has been applied automatically. Choose whether to keep the synced Category or delete it anyway.",
        secondaryLabel: "Use synced version",
        primaryLabel: "Delete anyway",
        onSecondary: () =>
          resolveStudyCategoryConflict(
            record,
            "use-synced"
          ),
        onPrimary: () =>
          resolveStudyCategoryConflict(
            record,
            "keep-delete"
          )
      });
      return;
    }

    window.AppConflictDialog.show({
      key:
        `category-update-conflict:${record.categoryId}:${record.conflictRemote?.version || ""}`,
      title: "Category changed on another device",
      message:
        `This device has “${localName}”, while the synced version is “${remoteName}”.`,
      detail:
        "Both versions are preserved until you choose which Category should win.",
      secondaryLabel: "Use synced version",
      primaryLabel: "Keep this device",
      onSecondary: () =>
        resolveStudyCategoryConflict(
          record,
          "use-synced"
        ),
      onPrimary: () =>
        resolveStudyCategoryConflict(
          record,
          "keep-device"
        )
    });
  }

  function showFirstStudyCategoryConflict() {
    const record =
      state.categorySyncRecords.find(
        (item) =>
          item?.syncStatus === "conflict"
      );

    if (record) {
      showStudyCategoryConflict(record);
    }
  }

  async function loadAvailableTags() {
    const ownerGeneration = studyOwnerGeneration;
    const result = await fetchJson("/api/study-tags");
    if (ownerGeneration !== studyOwnerGeneration) return;
    state.availableTags = Array.isArray(result.tags) ? result.tags : [];
    renderTagOptions();
  }

  // Keyword changes made in another browser tab are detected automatically,
  // but the active Keyword Manager is never refreshed automatically.
  // External changes only mark this section as stale and reveal a manual Refresh button.
  function hasKeywordManagerWorkInProgress() {
    if (state.isMutatingManagedTagScripture || state.isLoadingManagedTagScriptures) {
      return true;
    }

    if (state.editingManagedTagScriptureId || state.isCreatingManagedTag) {
      return true;
    }

    if (managedTagAutoSaveTimer || managedTagPendingSave) {
      return true;
    }

    if (managedTagScriptureDrag) {
      return true;
    }

    const panel = els.tagManagerModal?.querySelector(".study-modal-panel");
    if (!panel || els.tagManagerModal?.hidden) {
      return false;
    }

    if (panel.querySelector(".study-tag-auto-save-status.is-saving")) {
      return true;
    }

    const activeElement = document.activeElement;
    const isEditingInsideManager =
      activeElement &&
      panel.contains(activeElement) &&
      activeElement.matches(
        ".study-tag-library-basics input, " +
        ".study-tag-library-new-card input, " +
        ".tag-scripture-add-form input, " +
        ".tag-scripture-add-form textarea, " +
        ".tag-scripture-edit-form input, " +
        ".tag-scripture-edit-form textarea"
      );

    if (isEditingInsideManager) {
      return true;
    }

    const addReference = panel.querySelector(".tag-scripture-add-form input");
    const addNote = panel.querySelector(".tag-scripture-add-form textarea");

    return Boolean(
      normalizeName(addReference?.value || "") ||
      normalizeName(addNote?.value || "")
    );
  }

  function updateKeywordRefreshNotice() {
    const notice = els.tagManagerModal?.querySelector("[data-keyword-refresh-notice]");
    if (!notice) return;

    const text = notice.querySelector("[data-keyword-refresh-text]");
    const button = notice.querySelector("[data-keyword-refresh-button]");

    if (!state.keywordDataStale) {
      notice.hidden = true;
      return;
    }

    notice.hidden = false;
    const busy = hasKeywordManagerWorkInProgress();

    if (text) {
      text.textContent = busy
        ? "Keyword changes are available. Finish your current edit before refreshing."
        : "Keyword changes are available.";
    }

    if (button) {
      button.disabled = busy;
      button.textContent = "Refresh";
      button.setAttribute(
        "aria-label",
        busy
          ? "Refresh unavailable while a Keyword edit is in progress"
          : "Refresh Keyword data"
      );
    }
  }

  async function refreshKeywordManagerManually() {
    if (!state.keywordDataStale || !state.hasLoaded) {
      updateKeywordRefreshNotice();
      return;
    }

    if (hasKeywordManagerWorkInProgress()) {
      updateKeywordRefreshNotice();
      return;
    }

    const notice = els.tagManagerModal?.querySelector("[data-keyword-refresh-notice]");
    const text = notice?.querySelector("[data-keyword-refresh-text]");
    const button = notice?.querySelector("[data-keyword-refresh-button]");
    const selectedTagId = state.managedTagId;
    const currentTab = state.tagManagerTab;

    if (button) {
      button.disabled = true;
      button.textContent = "Refreshing...";
    }

    if (text) {
      text.textContent = "Refreshing Keyword data...";
    }

    try {
      await loadAvailableTags();

      if (
        selectedTagId &&
        state.availableTags.some((tag) => String(tag.id) === String(selectedTagId))
      ) {
        state.managedTagId = selectedTagId;
      } else if (currentTab === "library") {
        state.managedTagId = state.availableTags[0]?.id || "";
      }

      state.keywordDataStale = false;

      if (currentTab === "library" && state.managedTagId) {
        await loadManagedTagScriptures(state.managedTagId, { force: true });
      } else {
        renderTagManager();
      }

      updateKeywordRefreshNotice();
    } catch (error) {
      state.keywordDataStale = true;

      if (text) {
        text.textContent = error?.message
          ? `Could not refresh Keywords: ${error.message}`
          : "Could not refresh Keywords.";
      }

      if (button) {
        button.disabled = false;
        button.textContent = "Refresh";
      }
    }
  }

  async function loadSetup() {
    await loadCategories();
    await loadAvailableTags();
  }

  function isDeleteConflictedStudyRecord(record, conflictStudyIds = state.deleteConflictStudyIds) {
    return Boolean(
      record &&
      record.deleted === true &&
      (record.syncStatus === "conflict" ||
        conflictStudyIds.has(String(record.studyId || ""))) &&
      record.study
    );
  }

  function getVisibleStudyFromCachedRecord(record) {
    if (!record?.study) return null;

    if (isDeleteConflictedStudyRecord(record)) {
      return record.conflictRemote || record.study;
    }

    return record.deleted === true
      ? null
      : record.study;
  }

  function getVisibleOutboxOnlyConflictEntry(summary) {
    const studyId = String(summary?.studyId || "");

    if (!studyId || summary?.record) return null;

    const mutation = summary?.conflictMutations?.[0] || {};
    const isDelete = mutation.operation === "delete";

    return {
      id: studyId,
      title: isDelete
        ? "Recovery needed: deleted Study"
        : "Recovery needed: Study conflict",
      previewText: "Conflict evidence is stored on this device.",
      updatedAt: mutation.updatedAt || mutation.createdAt || null,
      outboxOnlyConflict: true,
      outboxConflictOperation: mutation.operation || "update"
    };
  }

  async function loadStudies(ownerId, ownerGeneration) {
    const isCurrentOwner = () => {
      const live = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
      return ownerGeneration === studyOwnerGeneration && expectedStudyOwnerId === ownerId &&
        (!live || live === ownerId);
    };
    setListStatus("Loading...");

    try {
      if (sharedAuthIsSignedInOffline()) {
        await loadCategories({
          refreshOnline: false
        });
        if (!isCurrentOwner()) return;

        const userId =
          await getTrustedStudyUserId();
        if (!isCurrentOwner() || String(userId || "") !== ownerId) return;
        state.loadedStudyUserId = String(userId || "");

        const cachedRecords =
          userId &&
          window.UserData?.listCachedStudies
            ? await window.UserData.listCachedStudies(
                userId
              )
            : [];
        if (!isCurrentOwner()) return;

        const conflictSummaries =
          userId && window.UserData?.listStudyConflictSummaries
            ? await window.UserData.listStudyConflictSummaries(userId)
            : [];
        if (!isCurrentOwner()) return;

        const durableCases =
          userId && window.UserData?.getCachedStudyConflictCases
            ? await window.UserData.getCachedStudyConflictCases(userId)
            : [];
        if (!isCurrentOwner()) return;
        state.durableConflictCases.clear();
        durableCases.forEach((conflictCase) => {
          if (["open", "deferred"].includes(String(conflictCase?.status || ""))) {
            state.durableConflictCases.set(
              durableConflictStudyKey(conflictCase.userId, conflictCase.studyId),
              conflictCase
            );
          }
        });

        state.deleteConflictStudyIds = new Set(
          conflictSummaries
            .filter((summary) => summary?.record?.deleted === true)
            .map((summary) => String(summary.studyId || ""))
            .filter(Boolean)
        );

        const visibleStudies = cachedRecords
          .map(getVisibleStudyFromCachedRecord)
          .filter(Boolean);
        const visibleStudyIds = new Set(
          visibleStudies.map((study) => String(study?.id || ""))
        );

        conflictSummaries.forEach((summary) => {
          const entry = getVisibleOutboxOnlyConflictEntry(summary);

          if (entry && !visibleStudyIds.has(entry.id)) {
            visibleStudies.push(entry);
            visibleStudyIds.add(entry.id);
          }
        });

        state.studies = visibleStudies;
        mergeDurableConflictEntriesIntoStudyList();
        mergeDurableConflictEntriesIntoStudyList();

        state.hasLoaded = true;
        clearStudyAuthRetry();
        renderStudyList();

        if (
          state.studies.length &&
          !state.activeStudyId
        ) {
          await loadStudy(
            state.studies[0].id
          );
        } else if (
          !state.studies.length &&
          !state.activeStudyId
        ) {
          applyStudyToForm(
            getEmptyStudy()
          );
        }

        if (!isCurrentOwner() || !(await isAuthorizedStudyOwner(ownerId)) || !isCurrentOwner()) return;
        showApp();
        setListStatus("");
        return;
      }

      await loadSetup();
      if (!isCurrentOwner()) return;
      const loadedUserId = String(
        window.UserData?.getLiveAuthenticatedUserId?.() || ""
      );
      if (loadedUserId !== ownerId) return;
      state.loadedStudyUserId = loadedUserId;
      const result = await fetchJson("/api/studies");
      if (!isCurrentOwner()) return;
      if (!Array.isArray(result.studies) || !window.UserData?.assertServerStudyOwner) throw new Error("The Study list could not be verified.");
      result.studies.forEach((study) => window.UserData.assertServerStudyOwner(study, ownerId));
      state.studies =
        Array.isArray(result.studies)
          ? result.studies
          : [];

      if (
        window.UserData?.cacheStudiesFromServer
      ) {
        try {
          const userId = loadedUserId;

          await window.UserData.cacheStudiesFromServer(
            userId,
            state.studies
          );
          if (!isCurrentOwner()) return;

          const cachedStudies =
            await window.UserData.listCachedStudies(
              userId
            );
          if (!isCurrentOwner()) return;

          const conflictSummaries =
            await window.UserData.listStudyConflictSummaries?.(userId) || [];
          if (!isCurrentOwner()) return;

          state.deleteConflictStudyIds = new Set(
            conflictSummaries
              .filter((summary) => summary?.record?.deleted === true)
              .map((summary) => String(summary.studyId || ""))
              .filter(Boolean)
          );

          const locallyDeletedStudyIds =
            new Set(
              cachedStudies
                .filter(
                  (record) =>
                    record?.deleted === true &&
                    ["pending", "sending"].includes(
                      record.syncStatus
                    )
                )
                .map((record) =>
                  String(record.studyId || "")
                )
                .filter(Boolean)
            );

          state.studies =
            state.studies.filter(
              (study) =>
                !locallyDeletedStudyIds.has(
                  String(study?.id || "")
                )
            );

          cachedStudies
            .filter(
              (record) =>
                record?.study &&
                record.deleted !== true &&
                Number(record.serverVersion) === 0 &&
                ["pending", "sending"].includes(
                  record.syncStatus
                )
            )
            .forEach((record) => {
              if (
                !state.studies.some(
                  (study) =>
                    String(study?.id || "") ===
                    String(record.studyId || "")
                )
              ) {
                state.studies.push(
                  record.study
                );
              }
            });

          cachedStudies
            .filter((record) => isDeleteConflictedStudyRecord(record))
            .forEach((record) => {
              const conflictStudy = getVisibleStudyFromCachedRecord(record);

              if (
                conflictStudy &&
                !state.studies.some(
                  (study) =>
                    String(study?.id || "") ===
                    String(conflictStudy.id || "")
                )
              ) {
                state.studies.push(conflictStudy);
              }
            });

          state.studies.sort(
            (a, b) =>
              new Date(b.updatedAt || 0) -
              new Date(a.updatedAt || 0)
          );
        } catch (error) {
          console.warn(
            "Could not refresh the local Study cache:",
            error
          );
        }
      }

      state.hasLoaded = true;
      clearStudyAuthRetry();
      try {
        await refreshDurableStudyConflictCases();
      } catch (error) {
        console.warn("Could not refresh durable Study conflict cases:", error);
      }
      if (!isCurrentOwner()) return;
      renderStudyList();

      if (state.studies.length && !state.activeStudyId) {
        await loadStudy(state.studies[0].id);
      } else if (!state.studies.length && !state.activeStudyId) {
        applyStudyToForm(getEmptyStudy());
      }
      if (!isCurrentOwner() || !(await isAuthorizedStudyOwner(ownerId)) || !isCurrentOwner()) return;
      showApp();
    } catch (error) {
      if (!isCurrentOwner()) return;
      if (
        error?.status === 401 &&
        sharedAuthIsSignedInOnline()
      ) {
        showAuthChecking();
        setListStatus("");
        scheduleStudyAuthRetry();
        return;
      }

      setListStatus(
        error.message,
        "error"
      );
    }
  }

  let studyReadinessLoad = 0;

  async function loadStudy(id) {
    if (!id) return;
    const readinessLoad = ++studyReadinessLoad;
    const actions = els.saveButton?.parentElement;
    if (els.form) els.form.inert = true;
    if (actions) actions.inert = true;
    const revealReadyStudy = () => {
      if (readinessLoad !== studyReadinessLoad || !hasCurrentStudyOwnerAuthorization()) return;
      if (els.form) els.form.inert = false;
      if (actions) actions.inert = false;
    };
    try {
      await loadStudyContent(id, revealReadyStudy);
    } finally {
      revealReadyStudy();
    }
  }

  async function loadStudyContent(id, revealReadyStudy) {
    if (!id) return;

    let loadGeneration = ++state.studyLoadGeneration;
    const loadEditSequence = studyEmergencySequence;
    const isCurrentLoad = () => loadGeneration === state.studyLoadGeneration && loadEditSequence === studyEmergencySequence;
    let expectedOwnerId = "";
    const isCurrentLoadContext = () => {
      const liveOwnerId = String(window.UserData?.getLiveAuthenticatedUserId?.() || "");
      const observedOwnerId = liveOwnerId || String(state.loadedStudyUserId || "");
      return isCurrentLoad() && Boolean(
        expectedOwnerId &&
        observedOwnerId === expectedOwnerId &&
        (!state.loadedStudyUserId || String(state.loadedStudyUserId) === expectedOwnerId)
      );
    };

    setStatus("Loading study...");

    try {
      const trustedUserId =
        await getTrustedStudyUserId();
      expectedOwnerId = String(trustedUserId || "");
      if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;

      const locallyCreated =
        trustedUserId &&
        window.UserData?.getCachedStudy
          ? await window.UserData.getCachedStudy(
              trustedUserId,
              id
            )
          : null;

      const conflictState =
        trustedUserId &&
        window.UserData?.getStudyConflictState
          ? await window.UserData.getStudyConflictState(
              trustedUserId,
              id
            )
          : null;

      if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;

      if (conflictState?.hasConflict && conflictState.record?.study) {
        const protectedDraft =
          window.UserData?.getConflictProtectedStudyDraft
            ? await window.UserData.getConflictProtectedStudyDraft(
                trustedUserId,
                id
              )
            : null;

        if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;

        const fallbackStudy = conflictState.record.deleted === true
          ? conflictState.record.conflictRemote || conflictState.record.study
          : conflictState.record.study;
        const draftApplied = applyProtectedDraftToEditor(protectedDraft, null, fallbackStudy);
        if (!draftApplied) {
          applyStudyToForm(fallbackStudy);
          setEditorStudySource({
            kind: "conflict-snapshot",
            ownerId: String(trustedUserId || ""),
            studyId: String(id),
            editorGeneration: state.editorGeneration
          });
        }
        state.persistedStudyConflict = conflictState.record;
        state.protectedStudyDraft = protectedDraft;
        if (conflictState.record.deleted === true) {
          state.deleteConflictStudyIds.add(String(id));
        }
        renderStudyList();
        renderPersistedStudyConflictNotice();
        return;
      }

      if (conflictState?.hasConflict && !conflictState.record) {
        const protectedDraft =
          window.UserData?.getConflictProtectedStudyDraft
            ? await window.UserData.getConflictProtectedStudyDraft(
                trustedUserId,
                id
              )
            : null;

        if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;

        const mutation = conflictState.outboxItems?.[0] || {};
        const fallbackStudy = {
          id,
          title: mutation.operation === "delete"
            ? "Recovery needed: deleted Study"
            : "Recovery needed: Study conflict",
          previewText: "Conflict evidence is stored on this device."
        };
        if (!applyProtectedDraftToEditor(protectedDraft, null, fallbackStudy)) {
          applyStudyToForm(fallbackStudy);
          setEditorStudySource({ kind: "conflict-snapshot", ownerId: String(trustedUserId || ""), studyId: String(id), editorGeneration: state.editorGeneration });
        }
        state.persistedStudyConflict = {
          userId: trustedUserId,
          studyId: String(id),
          outboxOnlyConflict: true,
          conflictMutations: conflictState.outboxItems || []
        };
        state.protectedStudyDraft = protectedDraft;
        renderStudyList();
        renderPersistedStudyConflictNotice();
        return;
      }

      const durableConflictCase = state.durableConflictCases.get(
        durableConflictStudyKey(trustedUserId, id)
      ) || null;

      if (durableConflictCase && ["open", "deferred"].includes(String(durableConflictCase.status || ""))) {
        const [protectedDraft, newerVersionDraft] = await Promise.all([
          window.UserData?.getConflictProtectedStudyDraft
            ? window.UserData.getConflictProtectedStudyDraft(trustedUserId, id)
            : null,
          window.UserData?.getNewerVersionProtectedStudyDraft
            ? window.UserData.getNewerVersionProtectedStudyDraft(trustedUserId, id)
            : null
        ]);
        if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;
        const fallbackStudy = getDurableConflictDisplayStudy(durableConflictCase);
        const draftApplied = applyProtectedDraftToEditor(protectedDraft, durableConflictCase, fallbackStudy);
        if (!draftApplied) {
          applyStudyToForm(fallbackStudy);
          setEditorStudySource({
            kind: "conflict-snapshot",
            ownerId: String(trustedUserId || ""),
            studyId: String(id),
            conflictCaseId: String(durableConflictCase.id || ""),
            editorGeneration: state.editorGeneration
          });
        }
        state.activeDurableConflictCaseId = durableConflictCase.id;
        state.protectedStudyDraft = protectedDraft;
        state.newerVersionProtectedDraft = newerVersionDraft;
        renderStudyList();
        renderDurableStudyConflictNotice();
        return;
      }

      const [newerVersionDraft, retainedProtectedDraft] = await Promise.all([
        window.UserData?.getNewerVersionProtectedStudyDraft
          ? window.UserData.getNewerVersionProtectedStudyDraft(trustedUserId, id)
          : null,
        getRetainedProtectedDraftForStudy(trustedUserId, id)
      ]);
      if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;
      if (newerVersionDraft?.data) {
        applyStudyToForm({
          ...cloneStudyDraftData(newerVersionDraft.data),
          id: String(id),
          version: newerVersionDraft.baseVersion ?? locallyCreated?.study?.version ?? null
        });
        state.newerVersionProtectedDraft = newerVersionDraft;
        setEditorStudySource({
          kind: "newer-version-protected-draft",
          ownerId: String(newerVersionDraft.userId || ""),
          studyId: String(newerVersionDraft.studyId || ""),
          draftId: String(newerVersionDraft.protectedDraftId || ""),
          draftRevision: Number(newerVersionDraft.draftRevision),
          editorGeneration: state.editorGeneration
        });
        renderStudyList();
        showRetainedProtectedDraftIfCurrent(retainedProtectedDraft, trustedUserId, id);
        setStatus("A local-only draft from before a newer server version is open. It is not a server conflict case and has not been synchronized.", "", 0);
        return;
      }

      if (studyRequiresReview(locallyCreated)) {
        setStatus("This Study has a locally retained edit that requires review before it can synchronize. Study recovery tools are not yet available.", "warning", 0);
        return;
      }

      if (
        locallyCreated?.study &&
        locallyCreated.deleted !== true &&
        ["pending", "sending"].includes(
          locallyCreated.syncStatus
        )
      ) {
        applyStudyToForm(
          locallyCreated.study
        );
        renderStudyList();
        showRetainedProtectedDraftIfCurrent(retainedProtectedDraft, trustedUserId, id);
        setStatus("");
        return;
      }

      if (sharedAuthIsSignedInOffline()) {
        const userId =
          await getTrustedStudyUserId();

        const cached =
          userId &&
          window.UserData?.getCachedStudy
            ? await window.UserData.getCachedStudy(
                userId,
                id
              )
            : null;

        if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;

        if (!cached?.study || cached.deleted === true) {
          throw new Error(
            "This Study is not available on this device while offline."
          );
        }

        applyStudyToForm(cached.study);
        renderStudyList();
        showRetainedProtectedDraftIfCurrent(retainedProtectedDraft, trustedUserId, id);
        setStatus("");
        return;
      }

      if (locallyCreated?.study && locallyCreated.deleted !== true && locallyCreated.syncStatus === "clean") {
        applyStudyToForm(locallyCreated.study);
        loadGeneration = state.studyLoadGeneration;
        renderStudyList();
        showRetainedProtectedDraftIfCurrent(retainedProtectedDraft, trustedUserId, id);
        revealReadyStudy?.();
      }

      const result = await fetchJson(
        `/api/studies/${encodeURIComponent(id)}`
      );

      if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;
      window.UserData.assertServerStudyOwner(result?.study, expectedOwnerId, id);

      if (
        window.UserData?.cacheStudyFromServer &&
        result?.study
      ) {
        try {
          await window.UserData.cacheStudyFromServer(
            window.UserData.getLiveAuthenticatedUserId(),
            result.study
          );
        } catch (error) {
          console.warn(
            "Could not refresh the local Study cache:",
            error
          );
        }
      }

      if (!isCurrentLoadContext() || !(await isAuthorizedStudyOwner(expectedOwnerId)) || !isCurrentLoadContext()) return;

      applyStudyToForm(result.study);
      renderStudyList();
      showRetainedProtectedDraftIfCurrent(retainedProtectedDraft, trustedUserId, id);
    } catch (error) {
      if (!isCurrentLoadContext()) return;
      setStatus(error.message, "error");
    }
  }

  function getNewStudySyncInput(data, context = null) {
    const snapshot = context?.data || data;
    const categories = context?.categories || state.categories;
    const selectedTags = context?.selectedTags || state.selectedTags;
    const linkedScriptures = context?.linkedScriptures || state.linkedScriptures;
    const requestedCategoryId =
      snapshot.categoryId || null;

    const selectedCategory =
      categories.find(
        (category) =>
          String(category?.id || "") ===
          String(requestedCategoryId || "")
      ) || null;

    const {
      expectedVersion: _expectedVersion,
      ...localData
    } = snapshot;

    return {
      ...localData,
      id: null,
      version: 0,
      categoryId: requestedCategoryId,
      category: selectedCategory,
      tags: selectedTags.map(
        (tag) => ({ ...tag })
      ),
      linkedScriptures:
        linkedScriptures.map(
          (item) => ({ ...item })
        ),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  function getExistingStudySyncInput(data, context = null) {
    const activeStudyId = context?.studyId || state.activeStudyId;
    const activeStudyVersion = context?.studyVersion ?? state.activeStudyVersion;
    const studies = context?.studies || state.studies;
    const selectedTags = context?.selectedTags || state.selectedTags;
    const linkedScriptures = context?.linkedScriptures || state.linkedScriptures;
    const currentStudy =
      studies.find(
        (study) =>
          String(study?.id || "") ===
          String(activeStudyId || "")
      ) || {};

    const requestedCategoryId =
      data.categoryId ||
      currentStudy.categoryId ||
      currentStudy.category?.id ||
      null;

    const selectedCategory =
      state.categories.find(
        (category) =>
          String(category?.id || "") ===
          String(requestedCategoryId || "")
      ) ||
      (
        String(currentStudy.category?.id || "") ===
        String(requestedCategoryId || "")
          ? currentStudy.category
          : null
      );

    const {
      expectedVersion: _expectedVersion,
      ...localData
    } = data;

    return {
      ...currentStudy,
      ...localData,
      id: activeStudyId,
      version: activeStudyVersion,
      categoryId: requestedCategoryId,
      category:
        selectedCategory ||
        currentStudy.category ||
        null,
      tags: selectedTags.map(
        (tag) => ({ ...tag })
      ),
      linkedScriptures:
        linkedScriptures.map(
          (item) => ({ ...item })
        ),
      updatedAt: new Date().toISOString()
    };
  }

  function studyDeskConnectionUnavailable() {
    const connectivity =
      window.AppShell?.getState?.() || {};

    return (
      sharedAuthIsSignedInOffline() ||
      navigator.onLine === false ||
      connectivity.browserOnline === false ||
      connectivity.appReachable === false ||
      connectivity.connectionIssue === true
    );
  }

  async function deleteLocalStudyDraftForUser(
    userId,
    draftKey
  ) {
    const normalizedUserId =
      String(userId || "");
    const normalizedDraftKey =
      String(draftKey || "");

    if (
      !normalizedUserId ||
      !normalizedDraftKey
    ) {
      return;
    }

    /*
     * The Study draft helper still relies on a live Clerk user. Manual local
     * Save already has a verified user ID, so clear this exact IndexedDB draft
     * directly to avoid leaving a stale draft behind after an offline Save.
     */
    await window.UserOfflineDB?.discardOrdinaryStudyDraftAtomically?.(
      normalizedUserId,
      normalizedDraftKey
    );
  }


  async function saveStudy() {
    if (state.caseStateRecovery) {
      renderCaseStateRecoveryNotice();
      return;
    }
    const data = collectStudyData();
    const saveContext = captureEditorSaveContext(data);

    const durableConflictCase = getActiveDurableConflictCase();
    if (state.persistedStudyConflict || durableConflictCase) {
      const userId = await getTrustedStudyUserId();

      if (
        !userId ||
        (saveContext.ownerId && saveContext.ownerId !== String(userId))
      ) {
        if (!isCurrentEditorSaveContext(saveContext)) return;
        state.protectedStudyDraftError =
          "The latest edit could not be protected because the verified Study user is unavailable.";
        if (durableConflictCase) {
          renderDurableStudyConflictNotice();
        } else {
          renderPersistedStudyConflictNotice();
        }
        return;
      }
      if (!isCurrentEditorSaveContext(saveContext)) return;

      try {
        await persistConflictProtectedStudyDraft(userId, {
          ...saveContext,
          durableConflictCase
        });
        if (isCurrentEditorSaveContext(saveContext)) {
          if (durableConflictCase) {
            renderDurableStudyConflictNotice();
          } else {
            renderPersistedStudyConflictNotice();
          }
        }
      } catch (error) {
        console.error("Could not protect conflicted Study draft:", error);
        if (!isCurrentEditorSaveContext(saveContext)) return;
        state.protectedStudyDraftError =
          "The latest edit could not be protected on this device. Synchronization was not attempted.";
        if (durableConflictCase) {
          renderDurableStudyConflictNotice();
        } else {
          renderPersistedStudyConflictNotice();
        }
      }

      return;
    }

    if (state.referencedScripturesStale) {
      setReferencedScriptureFeedback(
        "New Scripture changes are available. Refresh this section before saving.",
        "error"
      );
      updateReferencedScriptureRefreshNotice();
      updateStudyActionAvailability();
      return;
    }

    if (state.remoteStudy) {
      renderStudyConflictNotice(
        "another window or device"
      );
      return;
    }

    if (!data.title) {
      setStatus(
        "Please enter a study title before saving.",
        "error"
      );
      els.title.focus();
      return;
    }

    if (
      state.activeStudyId &&
      !Number.isInteger(
        state.activeStudyVersion
      )
    ) {
      setStatus(
        "This study needs to be reloaded before it can be saved safely.",
        "error",
        0
      );
      setSaveState("Reload required");
      return;
    }

    const isExisting =
      Boolean(state.activeStudyId);

    /*
     * A new Study receives its permanent UUID on this device first. The same
     * ID is later inserted into PostgreSQL so reconnect never swaps identities.
     */
    if (!isExisting) {
      const createInput = getNewStudySyncInput(data, saveContext);
      const localDraftKeyBeforeSave = saveContext.draftKey;
      const userId =
        await getTrustedStudyUserId();

      if (
        !userId ||
        !saveContext.ownerId ||
        saveContext.ownerId !== String(userId) ||
        !isCurrentEditorSaveContext(saveContext)
      ) {
        if (!isCurrentEditorSaveContext(saveContext)) return;
        setStatus(
          "A verified signed-in user is required before this Study can be saved.",
          "error",
          0
        );
        setSaveState("Save failed");
        return;
      }

      cancelLocalStudyAutosave();

      setStatus("Saving...");
      setSaveState("Saving...");
      state.isSaving = true;
      updateStudyActionAvailability();

      try {
        const queued =
          await window.UserData
            .queueStudyCreateForSync(
              userId,
              createInput
            );

        const localStudy =
          queued?.study?.study ||
          null;

        if (!localStudy?.id) {
          throw new Error(
            "The new Study could not be created locally."
          );
        }

        if (!isCurrentEditorSaveContext(saveContext)) {
          return;
        }

        if (queued?.recoveryRequired || studyRequiresReview(queued?.study)) {
          showStudyReviewRequired();
          return;
        }

        if (
          studyDeskConnectionUnavailable()
        ) {
          await deleteLocalStudyDraftForUser(userId, localDraftKeyBeforeSave);
          if (!isCurrentEditorSaveContext(saveContext)) return;
          upsertStudyInState(localStudy);
          applyStudyToForm(localStudy);
          renderStudyList();
          setStatus(
            "Study saved on this device. It will sync when you are back online.",
            "success"
          );
          markClean(
            "Saved on this device"
          );
          return;
        }

        await window.UserData.flushOutbox();

        if (!isCurrentEditorSaveContext(saveContext)) {
          return;
        }

        const cached =
          await window.UserData.getCachedStudy(
            userId,
            localStudy.id
          );

        if (!isCurrentEditorSaveContext(saveContext)) {
          return;
        }

        if (studyRequiresReview(cached)) {
          showStudyReviewRequired();
          return;
        }
        await deleteLocalStudyDraftForUser(userId, localDraftKeyBeforeSave);
        if (!isCurrentEditorSaveContext(saveContext)) return;

        if (
          cached?.syncStatus === "pending" ||
          cached?.syncStatus === "sending"
        ) {
          setStatus(
            "Study saved on this device. Synchronization will retry automatically.",
            "success"
          );
          markClean(
            "Saved on this device"
          );
          return;
        }

        if (
          cached?.syncStatus === "conflict"
        ) {
          setStatus(
            "The new Study could not be synchronized because its ID conflicts with another Study.",
            "error",
            0
          );
          setSaveState(
            "Sync conflict"
          );
          return;
        }

        if (
          cached?.syncStatus !== "clean" ||
          !cached?.study
        ) {
          throw new Error(
            "The Study was saved locally, but its synchronized state could not be confirmed."
          );
        }

        const savedStudy =
          cached.study;

        state.activeStudyId =
          savedStudy.id;

        upsertStudyInState(savedStudy);
        applyStudyToForm(savedStudy);
        renderStudyList();
        setStatus(
          "Study saved successfully.",
          "success"
        );
        markClean("Saved just now");
      } catch (error) {
        if (["OWNER_AUTHORIZATION_CHANGED", "STUDY_OWNER_CONTEXT_CHANGED", "STUDY_OWNER_VERIFICATION_TIMEOUT"].includes(error?.code)) {
          if (isCurrentEditorSaveContext(saveContext)) captureStudyEmergencyBeforeClear(true);
        } else window.UserOfflineDB?.reportStorageFailure?.(error);
        console.error(
          "Create Study error:",
          error
        );

        if (!isCurrentEditorSaveContext(saveContext)) return;
        setStatus(
          error.message ||
            "The Study could not be saved.",
          "error"
        );
        setSaveState("Save failed");
      } finally {
        if (isCurrentEditorSaveContext(saveContext)) {
          state.isSaving = false;
          updateStudyActionAvailability();
        }
      }

      return;
    }

    const userId =
      await getTrustedStudyUserId();

    if (
      !userId ||
      (saveContext.ownerId && saveContext.ownerId !== String(userId))
    ) {
      if (!isCurrentEditorSaveContext(saveContext)) return;
      setStatus(
        "A verified signed-in user is required before this Study can be saved.",
        "error",
        0
      );
      setSaveState("Save failed");
      return;
    }

    if (!isCurrentEditorSaveContext(saveContext) || !(await isAuthorizedStudyOwner(userId)) ||
        !isCurrentEditorSaveContext(saveContext)) return;

    const localDraftKeyBeforeSave = saveContext.draftKey;

    cancelLocalStudyAutosave();

    setStatus("Saving...");
    setSaveState("Saving...");
    state.isSaving = true;
    updateStudyActionAvailability();

    try {
      const syncInput = getExistingStudySyncInput(data, saveContext);

      const queued =
        await window.UserData
          .queueStudyUpdateForSync(
            userId,
            syncInput
          );

      const localStudy =
        queued?.study?.study ||
        syncInput;

      if (!isCurrentEditorSaveContext(saveContext) || !(await isAuthorizedStudyOwner(userId)) ||
          !isCurrentEditorSaveContext(saveContext)) return;
      if (queued?.recoveryRequired || studyRequiresReview(queued?.study)) {
        showStudyReviewRequired();
        return;
      }
      upsertStudyInState(localStudy);
      renderStudyList();

      if (
        studyDeskConnectionUnavailable()
      ) {
        await deleteLocalStudyDraftForUser(userId, localDraftKeyBeforeSave);
        if (!isCurrentEditorSaveContext(saveContext)) return;
        setStatus(
          "Study saved on this device. It will sync when you are back online.",
          "success"
        );
        markClean(
          "Saved on this device"
        );
        return;
      }

      await window.UserData.flushOutbox();

      if (!isCurrentEditorSaveContext(saveContext)) {
        return;
      }

      const cached =
        await window.UserData.getCachedStudy(
          userId,
          saveContext.studyId
        );

      if (!isCurrentEditorSaveContext(saveContext)) return;
      if (studyRequiresReview(cached)) {
        showStudyReviewRequired();
        return;
      }
      await deleteLocalStudyDraftForUser(userId, localDraftKeyBeforeSave);
      if (!isCurrentEditorSaveContext(saveContext)) return;

      if (
        cached?.syncStatus ===
        "conflict"
      ) {
        const latest =
          cached.conflictRemote ||
          null;

        if (latest) {
          state.remoteStudy = latest;
          upsertStudyInState(latest);
          renderStudyList();
          renderStudyConflictNotice(
            "another window or device"
          );
        } else {
          setStatus(
            "A newer Study version exists. Reload before saving again.",
            "error",
            0
          );
          setSaveState(
            "Newer version available"
          );
        }

        return;
      }

      if (
        cached?.syncStatus === "pending" ||
        cached?.syncStatus === "sending"
      ) {
        setStatus(
          "Study saved on this device. Synchronization will retry automatically.",
          "success"
        );
        markClean(
          "Saved on this device"
        );
        return;
      }

      if (
        cached?.syncStatus !== "clean" ||
        !cached?.study
      ) {
        throw new Error(
          "The Study was saved locally, but its synchronized state could not be confirmed."
        );
      }

      const savedStudy =
        cached.study;

      state.activeStudyId =
        savedStudy.id;

      upsertStudyInState(savedStudy);
      applyStudyToForm(savedStudy);
      renderStudyList();
      setStatus(
        "Study saved successfully.",
        "success"
      );
      markClean("Saved just now");
    } catch (error) {
      if (["OWNER_AUTHORIZATION_CHANGED", "STUDY_OWNER_CONTEXT_CHANGED", "STUDY_OWNER_VERIFICATION_TIMEOUT"].includes(error?.code)) {
        if (isCurrentEditorSaveContext(saveContext)) captureStudyEmergencyBeforeClear(true);
      } else window.UserOfflineDB?.reportStorageFailure?.(error);
      console.error(
        "Save Study error:",
        error
      );

      if (error?.code === "STUDY_CONFLICT_OPEN") {
        try {
          const conflictState =
            await window.UserData?.getStudyConflictState?.(
              userId,
          saveContext.studyId
            );

          const conflictContext = {
            ...saveContext,
            conflictRecord: conflictState?.record || saveContext.conflictRecord || {
              studyId: saveContext.studyId,
              baseVersion: saveContext.studyVersion,
              study: saveContext.data
            }
          };
          await persistConflictProtectedStudyDraft(userId, conflictContext);
          if (isCurrentEditorSaveContext(saveContext)) {
            state.persistedStudyConflict = conflictContext.conflictRecord;
            renderPersistedStudyConflictNotice();
          }
        } catch (draftError) {
          console.error("Could not protect Study after conflict detection:", draftError);
          if (!isCurrentEditorSaveContext(saveContext)) return;
          state.persistedStudyConflict =
            state.persistedStudyConflict || {
              studyId: saveContext.studyId,
              baseVersion: saveContext.studyVersion,
              study: saveContext.data
            };
          state.protectedStudyDraftError =
            "The latest edit could not be protected on this device. Synchronization was not attempted.";
          renderPersistedStudyConflictNotice();
        }

        return;
      }

      if (!isCurrentEditorSaveContext(saveContext)) return;
      setStatus(
        error.message ||
          "The Study could not be saved.",
        "error"
      );
      setSaveState("Save failed");
    } finally {
      if (isCurrentEditorSaveContext(saveContext)) {
        state.isSaving = false;
        updateStudyActionAvailability();
      }
    }
  }

  async function deleteStudy() {
    if (!state.activeStudyId) return;
    if (state.caseStateRecovery) {
      renderCaseStateRecoveryNotice();
      return;
    }

    if (state.persistedStudyConflict) {
      renderPersistedStudyConflictNotice();
      return;
    }

    if (getActiveDurableConflictCase()) {
      renderDurableStudyConflictNotice();
      return;
    }

    if (
      !Number.isInteger(state.activeStudyVersion) ||
      state.activeStudyVersion < 1
    ) {
      setStatus(
        "This Study must finish synchronizing before it can be deleted.",
        "error",
        0
      );
      return;
    }

    const studyId =
      String(state.activeStudyId);
    const deleteContext = {
      editorGeneration: state.editorGeneration,
      studyId,
      ownerId: String(state.loadedStudyUserId || window.UserData?.getLiveAuthenticatedUserId?.() || "")
    };
    const currentTitle =
      els.title.value.trim() ||
      "this study";

    if (
      !confirm(
        `Delete ${currentTitle}? This cannot be undone.`
      )
    ) {
      return;
    }

    const userId =
      await getTrustedStudyUserId();

    if (
      !userId ||
      (deleteContext.ownerId && deleteContext.ownerId !== String(userId))
    ) {
      setStatus(
        "A verified signed-in user is required before this Study can be deleted.",
        "error",
        0
      );
      return;
    }

    if (!isCurrentEditorSaveContext(deleteContext) || !(await isAuthorizedStudyOwner(userId)) ||
        !isCurrentEditorSaveContext(deleteContext)) return;

    setStatus("Deleting...");
    state.isSaving = true;
    updateStudyActionAvailability();

    try {
      await window.UserData
        .queueStudyDeleteForSync(
          userId,
          studyId
        );

      if (!isCurrentEditorSaveContext(deleteContext)) {
        return;
      }

      /*
       * The local tombstone is already durable in IndexedDB. Remove the Study
       * from the visible list immediately so offline delete behaves like a real
       * local-first delete instead of waiting for PostgreSQL.
       */
      state.studies =
        state.studies.filter(
          (study) =>
            String(study?.id || "") !==
            studyId
        );

      state.activeStudyId = null;
      state.activeStudyVersion = null;
      state.remoteStudy = null;
      state.referencedScripturesRemoteStudy = null;
      state.referencedScripturesStale = false;

      renderStudyList();
      publishStudySync(
        "study-deleted",
        { studyId }
      );

      if (state.studies.length) {
        await loadStudy(
          state.studies[0].id
        );
      } else {
        applyStudyToForm(
          getEmptyStudy()
        );
        renderStudyList();
      }

      if (
        studyDeskConnectionUnavailable()
      ) {
        setStatus(
          "Study deleted on this device. It will sync when you are back online.",
          "success"
        );
        return;
      }

      await window.UserData.flushOutbox();

      if (!isCurrentEditorSaveContext(deleteContext)) {
        return;
      }

      const cached =
        await window.UserData.getCachedStudy(
          userId,
          studyId
        );

      if (
        cached?.syncStatus === "conflict"
      ) {
        const latest =
          cached.conflictRemote ||
          null;

        if (latest?.id) {
          upsertStudyInState(latest);
          renderStudyList();

          state.remoteStudy = latest;

          if (
            window.AppConflictDialog?.show
          ) {
            window.AppConflictDialog.show({
              key:
                `study-delete-conflict:${studyId}:${latest.version || "unknown"}`,
              title:
                "Newer Study version available",
              message:
                "This Study changed on another device before your delete could be synchronized.",
              detail:
                "The newer server copy has been preserved. Review it before deciding what to do next.",
              secondaryLabel: null,
              primaryLabel: "OK"
            });
          }
        }

        setStatus(
          "The Study was not deleted because a newer version exists.",
          "error",
          0
        );
        return;
      }

      if (
        cached?.syncStatus === "pending" ||
        cached?.syncStatus === "sending"
      ) {
        setStatus(
          "Study deleted on this device. Synchronization will retry automatically.",
          "success"
        );
        return;
      }

      if (cached) {
        throw new Error(
          "The Study delete was sent, but local deletion could not be confirmed."
        );
      }

      setStatus(
        "Study deleted.",
        "success"
      );
    } catch (error) {
      console.error(
        "Delete Study error:",
        error
      );

      if (!isCurrentEditorSaveContext(deleteContext)) return;
      setStatus(
        error.message ||
          "The Study could not be deleted.",
        "error"
      );
    } finally {
      if (isCurrentEditorSaveContext(deleteContext)) {
        state.isSaving = false;
        updateStudyActionAvailability();
      }
    }
  }

  function renderTagOptions() {
    if (!els.tagOptions) return;

    els.tagOptions.innerHTML = "";

    state.availableTags.forEach((tag) => {
      const option = document.createElement("option");
      option.value = tag.name;
      els.tagOptions.appendChild(option);
    });

    updateAddTagButtonState();
  }

  function isTagSelected(tagId) {
    return state.selectedTags.some((tag) => tag.id === tagId);
  }

  function addTagToCurrentStudy(tag) {
    if (!tag || !tag.id || isTagSelected(tag.id)) {
      return;
    }

    state.selectedTags.push(tag);
    renderSelectedTags();
    renderTagManager();
    markDirty();
    invalidateRelatedScriptures({ refresh: true });
    setStatus(`${tag.name || "Keyword"} added to this study.`, "success");
  }

  function renderSelectedTags() {
    els.tagList.innerHTML = "";
    els.tagCount.textContent = String(state.selectedTags.length);

    state.selectedTags.forEach((tag, index) => {
      const chip = document.createElement("span");
      chip.className = "study-tag";
      chip.style.backgroundColor = tag.color || "#eef4ff";
      chip.style.borderColor = tag.color || "#d6e0ff";

      const text = document.createElement("span");
      text.textContent = tag.name || "Keyword";

      const removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.setAttribute("aria-label", `Remove ${tag.name || "keyword"}`);
      removeButton.textContent = "×";
      removeButton.addEventListener("click", () => {
        state.selectedTags.splice(index, 1);
        renderSelectedTags();
        markDirty();
        invalidateRelatedScriptures({ refresh: true });
      });

      chip.append(text, removeButton);
      els.tagList.appendChild(chip);
    });

    updateAddTagButtonState();
  }

  function updateAddTagButtonState() {
    if (!els.addTag || !els.tagInput) return;

    const raw = els.tagInput.value.trim().replace(/\s+/g, " ");
    if (!raw) {
      els.addTag.disabled = true;
      return;
    }

    const existing = state.availableTags.find(
      (tag) => String(tag.name || "").toLowerCase() === raw.toLowerCase()
    );

    els.addTag.disabled = Boolean(existing && isTagSelected(existing.id));
  }

  async function addTag() {
    const raw = els.tagInput.value.trim();

    if (!raw || els.addTag?.disabled) return;

    const name = properCaseKeywordName(raw);
    const existing = state.availableTags.find((tag) => tag.name.toLowerCase() === name.toLowerCase());
    let tag = existing;

    try {
      if (!tag) {
        const result = await fetchJson("/api/study-tags", {
          method: "POST",
          body: JSON.stringify({ name })
        });

        tag = result.tag;
        state.availableTags.push(tag);
        state.availableTags.sort((a, b) => a.name.localeCompare(b.name));
        renderTagOptions();
      }

      const alreadySelected = state.selectedTags.some((item) => item.id === tag.id);

      if (!alreadySelected) {
        state.selectedTags.push(tag);
        renderSelectedTags();
        markDirty();
        invalidateRelatedScriptures({ refresh: true });
      }

      els.tagInput.value = "";
      updateAddTagButtonState();
      els.tagInput.focus();
    } catch (error) {
      setStatus(error.message, "error");
      showDuplicateKeywordNotice(error, name);
    }
  }


  function getNormalizedReferenceKey(reference) {
    return normalizeScriptureReference(reference || "").toLowerCase();
  }

  function hasScriptureReference(items, reference, options = {}) {
    const key = getNormalizedReferenceKey(reference);
    if (!key || !Array.isArray(items)) return false;

    const ignoreIndex = Number.isInteger(options.ignoreIndex)
      ? options.ignoreIndex
      : null;
    const ignoreId = options.ignoreId ? String(options.ignoreId) : "";

    return items.some((item, index) => {
      if (ignoreIndex !== null && index === ignoreIndex) return false;
      if (ignoreId && String(item?.id || "") === ignoreId) return false;
      return getNormalizedReferenceKey(item?.reference) === key;
    });
  }

  function isRelatedScriptureReferenced(reference) {
    return hasScriptureReference(state.linkedScriptures, reference);
  }

  function getRelatedScripturesKey() {
    return state.selectedTags
      .map((tag) => String(tag.id || ""))
      .filter(Boolean)
      .sort()
      .join("|");
  }

  function createRelatedScriptureDisclosure(context) {
    const wrapper = document.createElement("div");
    wrapper.className = "related-scripture-disclosure-section";

    const button = document.createElement("button");
    button.type = "button";
    button.className = "related-scripture-disclosure";

    const title = document.createElement("span");
    title.className = "related-scripture-disclosure-title";
    title.textContent = "Related Scriptures";

    const count = document.createElement("span");
    count.className = "related-scripture-disclosure-count";
    count.textContent = "(0)";

    const chevron = document.createElement("span");
    chevron.className = "related-scripture-disclosure-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "⌄";

    const label = document.createElement("span");
    label.className = "related-scripture-disclosure-label";
    label.append(title, count);

    button.append(label, chevron);

    const panel = document.createElement("div");
    panel.className = "related-scripture-disclosure-panel";
    panel.hidden = true;

    const intro = document.createElement("p");
    intro.className = "related-scripture-disclosure-intro";
    intro.textContent = context === "preview"
      ? "Scriptures connected to the keywords in this study."
      : "Scriptures connected to the keywords in this study. Add any to your Referenced Scriptures.";

    const list = document.createElement("div");
    list.className = context === "preview"
      ? "preview-linked-scriptures related-scripture-list"
      : "related-scripture-list";
    list.setAttribute("aria-live", "polite");

    panel.append(intro, list);
    wrapper.append(button, panel);

    return { wrapper, button, count, chevron, panel, list };
  }

  function ensureStudyScriptureTabs() {
    if (els.studyScriptureTabsReady || !els.scriptureList) return;

    const card = els.scriptureList.closest(".study-tool-card");
    const heading = card?.querySelector(".study-tool-heading");
    const fields = card?.querySelector(".study-inline-fields");

    if (!card || !heading || !fields || !els.scriptureCount) return;

    // Keep the Referenced Scriptures count beside the section title.
    heading.classList.add("study-tool-heading-scriptures");
    els.scriptureCount.classList.add("referenced-scripture-heading-count");
    ensureReferencedScriptureFeedback();
    ensureReferencedScriptureRefreshNotice();
    updateReferencedScriptureRefreshNotice();

    const related = createRelatedScriptureDisclosure("edit");
    els.scriptureList.after(related.wrapper);

    els.relatedScriptureCount = related.count;
    els.studyRelatedScriptureDisclosure = related.button;
    els.studyRelatedScriptureChevron = related.chevron;
    els.studyRelatedScripturePanel = related.panel;
    els.relatedScriptureList = related.list;
    els.studyScriptureTabsReady = true;

    related.button.addEventListener("click", () => {
      state.relatedScripturesExpanded = !state.relatedScripturesExpanded;
      updateScriptureTabUI();

      if (state.relatedScripturesExpanded) {
        loadRelatedScriptures();
      }
    });
  }

  function getPreviewReferencedRequiredColumnWidth(section, heading) {
    if (!section || !heading) return PREVIEW_SCRIPTURE_COLUMN_BASE_WIDTH;

    const sectionStyle = window.getComputedStyle(section);
    const horizontalChrome =
      (Number.parseFloat(sectionStyle.paddingLeft) || 0) +
      (Number.parseFloat(sectionStyle.paddingRight) || 0) +
      (Number.parseFloat(sectionStyle.borderLeftWidth) || 0) +
      (Number.parseFloat(sectionStyle.borderRightWidth) || 0);

    const headingWidth = measureNaturalWidth(heading);
    const requiredWidth = Math.ceil(
      headingWidth + horizontalChrome + PREVIEW_SCRIPTURE_COLUMN_FIT_MARGIN
    );

    return Math.max(
      PREVIEW_SCRIPTURE_COLUMN_BASE_WIDTH,
      Math.min(PREVIEW_SCRIPTURE_COLUMN_MAX_WIDTH, requiredWidth)
    );
  }

  function setPreviewScriptureColumnWidth(width) {
    if (!els.preview) return;

    const safeWidth = Math.max(
      PREVIEW_SCRIPTURE_COLUMN_BASE_WIDTH,
      Math.min(PREVIEW_SCRIPTURE_COLUMN_MAX_WIDTH, Math.ceil(Number(width) || 0))
    );

    els.preview.style.setProperty("--study-preview-side-width", `${safeWidth}px`);
  }

  function initPreviewReferencedResponsiveFit(section, heading, count) {
    previewReferencedFitController?.destroy();
    previewReferencedFitController = null;

    if (!section || !heading || !count || !els.preview) return;

    // Keep the reference sidebar visually identical to Edit at the base width.
    // If the complete heading needs a few more pixels (for example a larger
    // reference count), grow only this column by the exact amount required.
    // The notes/document column naturally gives up the same amount of space.
    count.hidden = false;
    setPreviewScriptureColumnWidth(PREVIEW_SCRIPTURE_COLUMN_BASE_WIDTH);

    previewReferencedFitController = createResponsiveFitController({
      measureElement: els.preview,
      observeElement: els.preview,
      mutationElement: heading,
      modes: ["base", "expanded"],
      applyMode(mode) {
        heading.dataset.fitMode = mode;
        count.hidden = false;

        const width = mode === "expanded"
          ? getPreviewReferencedRequiredColumnWidth(section, heading)
          : PREVIEW_SCRIPTURE_COLUMN_BASE_WIDTH;

        setPreviewScriptureColumnWidth(width);
      },
      isEnabled: () => Boolean(
        state.isPreview &&
        els.preview &&
        !els.preview.hidden &&
        els.preview.clientWidth > 0
      ),
      doesFit: () => (
        getPreviewReferencedRequiredColumnWidth(section, heading) <=
        PREVIEW_SCRIPTURE_COLUMN_BASE_WIDTH
      ),
      restoreMargin: 0,
      observeMutations: true
    });
  }

  function schedulePreviewReferencedFit() {
    previewReferencedFitController?.schedule();
  }

  function ensurePreviewScriptureTabs() {
    if (els.previewScriptureTabsReady || !els.previewLinkedScriptures) return;

    const section = els.previewLinkedScriptures.closest("section");
    const heading = section?.querySelector("h3");

    if (!section || !heading) return;

    heading.classList.add("preview-referenced-summary");
    const headingLabel = document.createElement("span");
    headingLabel.textContent = "Referenced Scriptures";

    const count = document.createElement("span");
    count.className = "preview-referenced-summary-count";
    count.textContent = `(${state.linkedScriptures.length})`;
    heading.replaceChildren(headingLabel, count);

    const related = createRelatedScriptureDisclosure("preview");
    section.appendChild(related.wrapper);

    els.previewReferencedScriptureCount = count;
    els.previewRelatedScriptureCount = related.count;
    els.previewRelatedScriptureDisclosure = related.button;
    els.previewRelatedScriptureChevron = related.chevron;
    els.previewRelatedScripturePanel = related.panel;
    els.previewRelatedScriptureList = related.list;
    els.previewScriptureTabsReady = true;

    initPreviewReferencedResponsiveFit(section, heading, count);

    related.button.addEventListener("click", () => {
      state.previewRelatedScripturesExpanded = !state.previewRelatedScripturesExpanded;
      updateScriptureTabUI();

      if (state.previewRelatedScripturesExpanded) {
        loadRelatedScriptures();
      }
    });
  }

  function updateScriptureTabUI() {
    ensureStudyScriptureTabs();
    ensurePreviewScriptureTabs();

    if (els.scriptureCount) {
      els.scriptureCount.textContent = `(${state.linkedScriptures.length})`;
    }
    if (els.relatedScriptureCount) {
      els.relatedScriptureCount.textContent = `(${state.relatedScriptures.length})`;
    }
    if (els.previewReferencedScriptureCount) {
      els.previewReferencedScriptureCount.textContent = `(${state.linkedScriptures.length})`;
    }
    if (els.previewRelatedScriptureCount) {
      els.previewRelatedScriptureCount.textContent = `(${state.relatedScriptures.length})`;
    }

    if (els.studyRelatedScriptureDisclosure) {
      els.studyRelatedScriptureDisclosure.setAttribute(
        "aria-expanded",
        String(state.relatedScripturesExpanded)
      );
    }
    if (els.studyRelatedScripturePanel) {
      els.studyRelatedScripturePanel.hidden = !state.relatedScripturesExpanded;
    }
    els.studyRelatedScriptureChevron?.classList.toggle(
      "is-expanded",
      state.relatedScripturesExpanded
    );

    if (els.previewRelatedScriptureDisclosure) {
      els.previewRelatedScriptureDisclosure.setAttribute(
        "aria-expanded",
        String(state.previewRelatedScripturesExpanded)
      );
    }
    if (els.previewRelatedScripturePanel) {
      els.previewRelatedScripturePanel.hidden = !state.previewRelatedScripturesExpanded;
    }
    els.previewRelatedScriptureChevron?.classList.toggle(
      "is-expanded",
      state.previewRelatedScripturesExpanded
    );

    schedulePreviewReferencedFit();
  }

  function invalidateRelatedScriptures(options = {}) {
    relatedScriptureLoadToken += 1;
    state.relatedScriptures = [];
    state.relatedScripturesKey = "";
    state.relatedScripturesError = "";
    state.isLoadingRelatedScriptures = false;
    renderRelatedScriptures();

    if (options.refresh && state.selectedTags.length) {
      loadRelatedScriptures({ force: true });
    }
  }

  function normalizeRelatedScripturesFromTagResults(tagResults) {
    const grouped = new Map();

    tagResults.forEach(({ tag, scriptures }) => {
      scriptures.forEach((item) => {
        const reference = item.normalizedReference || item.reference || "";
        const key = item.scriptureReferenceId || getNormalizedReferenceKey(reference);
        if (!key) return;

        if (!grouped.has(key)) {
          grouped.set(key, {
            scriptureReferenceId: item.scriptureReferenceId || "",
            reference,
            normalizedReference: reference,
            book: item.book || "",
            startChapter: item.startChapter ?? null,
            startVerse: item.startVerse ?? null,
            endChapter: item.endChapter ?? null,
            endVerse: item.endVerse ?? null,
            connections: []
          });
        }

        grouped.get(key).connections.push({
          relationshipId: item.id || "",
          tagId: tag.id,
          tagName: tag.name || "Keyword",
          tagColor: tag.color || "#eef4ff",
          note: item.note || "",
          sortOrder: Number(item.sortOrder) || 0
        });
      });
    });

    return Array.from(grouped.values());
  }

  async function loadRelatedScriptures(options = {}) {
    const force = Boolean(options.force);
    const key = getRelatedScripturesKey();

    if (!state.selectedTags.length) {
      relatedScriptureLoadToken += 1;
      state.relatedScriptures = [];
      state.relatedScripturesKey = key;
      state.relatedScripturesError = "";
      state.isLoadingRelatedScriptures = false;
      renderRelatedScriptures();
      return;
    }

    if (
      !force &&
      !state.isLoadingRelatedScriptures &&
      state.relatedScripturesKey === key
    ) {
      renderRelatedScriptures();
      return;
    }

    const loadToken = ++relatedScriptureLoadToken;
    state.isLoadingRelatedScriptures = true;
    state.relatedScripturesError = "";
    renderRelatedScriptures();

    try {
      let scriptures;

      if (state.activeStudyId && !state.hasUnsavedChanges) {
        const result = await fetchJson(
          `/api/studies/${encodeURIComponent(state.activeStudyId)}/related-scriptures`
        );
        scriptures = Array.isArray(result.scriptures) ? result.scriptures : [];
      } else {
        const tagResults = await Promise.all(
          state.selectedTags.map(async (tag) => {
            const result = await fetchJson(
              `/api/study-tags/${encodeURIComponent(tag.id)}/scriptures`
            );
            return {
              tag,
              scriptures: Array.isArray(result.scriptures) ? result.scriptures : []
            };
          })
        );
        scriptures = normalizeRelatedScripturesFromTagResults(tagResults);
      }

      if (loadToken !== relatedScriptureLoadToken) return;

      state.relatedScriptures = scriptures;
      state.relatedScripturesKey = key;
      state.relatedScripturesError = "";
    } catch (error) {
      if (loadToken !== relatedScriptureLoadToken) return;
      state.relatedScriptures = [];
      state.relatedScripturesKey = "";
      state.relatedScripturesError = error.message || "Failed to load related Scriptures.";
    } finally {
      if (loadToken === relatedScriptureLoadToken) {
        state.isLoadingRelatedScriptures = false;
        renderRelatedScriptures();
      }
    }
  }

  function createRelatedTagChip(connection) {
    const chip = document.createElement("span");
    chip.className = "related-scripture-tag";
    chip.style.backgroundColor = connection.tagColor || "#eef4ff";
    chip.style.borderColor = connection.tagColor || "#d6e0ff";
    chip.textContent = connection.tagName || "Keyword";
    return chip;
  }

  function appendRelatedScriptureDetails(container, item) {
    const connections = Array.isArray(item.connections) ? item.connections : [];

    if (connections.length) {
      const tagsRow = document.createElement("div");
      tagsRow.className = "related-scripture-tags-row";

      const from = document.createElement("span");
      from.className = "related-scripture-tags-label";
      from.textContent = "From:";

      const tags = document.createElement("div");
      tags.className = "related-scripture-tags";
      connections.forEach((connection) => tags.appendChild(createRelatedTagChip(connection)));

      tagsRow.append(from, tags);
      container.appendChild(tagsRow);
    }

    const notes = connections.filter((connection) => normalizeName(connection.note));
    if (notes.length) {
      const noteWrap = document.createElement("div");
      noteWrap.className = "related-scripture-notes";

      notes.forEach((connection) => {
        const note = document.createElement("p");
        const label = document.createElement("strong");
        label.textContent = `${connection.tagName || "Keyword"}: `;
        note.append(label, document.createTextNode(connection.note));
        noteWrap.appendChild(note);
      });

      container.appendChild(noteWrap);
    }
  }

  function addRelatedScriptureToReferenced(item) {
    const validation = validateScriptureReference(item?.reference || "");

    if (!validation.valid) {
      setReferencedScriptureFeedback(
        "This keyword contains an invalid Scripture reference.",
        "error"
      );
      return;
    }

    const reference = validation.reference;

    if (isRelatedScriptureReferenced(reference)) {
      setReferencedScriptureFeedback(`${reference} already exists.`, "error");
      renderRelatedScriptures();
      return;
    }

    setReferencedScriptureFeedback("", "");
    state.linkedScriptures.push({ reference, note: "" });
    state.editingScriptureIndex = null;
    renderLinkedScriptures();
    renderRelatedScriptures();
    markReferencedScripturesDirty();
    setStatus(`${reference} added to Referenced Scriptures.`, "success");
  }

  function createRelatedScriptureCard(item, options = {}) {
    const card = document.createElement("div");
    card.className = options.preview
      ? "preview-scripture-item related-scripture-item"
      : "related-scripture-item";

    const reference = document.createElement("button");
    reference.type = "button";
    reference.className = "study-reference-link";
    reference.textContent = item.reference || "Scripture";
    reference.setAttribute("aria-label", `Open ${item.reference || "Scripture"}`);
    reference.addEventListener("click", (event) => {
      event.preventDefault();
      openLinkedScripturePreview(reference, item);
    });

    card.appendChild(reference);
    appendRelatedScriptureDetails(card, item);

    if (!options.preview) {
      const actionRow = document.createElement("div");
      actionRow.className = "related-scripture-actions";

      if (isRelatedScriptureReferenced(item.reference)) {
        const status = document.createElement("span");
        status.className = "related-scripture-referenced-status";
        status.textContent = "Referenced ✓";
        actionRow.appendChild(status);
      } else {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "linked-scripture-text-button related-scripture-add-button";
        add.textContent = "+ Add to Referenced";
        add.addEventListener("click", () => addRelatedScriptureToReferenced(item));
        actionRow.appendChild(add);
      }

      card.appendChild(actionRow);
    }

    return card;
  }

  function renderRelatedScriptureList(container, options = {}) {
    if (!container) return;
    container.innerHTML = "";
    container.classList.remove("has-many");

    if (state.isLoadingRelatedScriptures) {
      const loading = document.createElement("p");
      loading.className = "study-scripture-empty-state";
      loading.textContent = "Loading related Scriptures...";
      container.appendChild(loading);
      return;
    }

    if (state.relatedScripturesError) {
      const error = document.createElement("div");
      error.className = "study-scripture-empty-state is-error";

      const message = document.createElement("p");
      message.textContent = state.relatedScripturesError;

      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "study-link-button";
      retry.textContent = "Try again";
      retry.addEventListener("click", () => loadRelatedScriptures({ force: true }));

      error.append(message, retry);
      container.appendChild(error);
      return;
    }

    if (!state.selectedTags.length) {
      const empty = document.createElement("p");
      empty.className = "study-scripture-empty-state";
      empty.textContent = "No related Scriptures yet. Related Scriptures come from the keywords attached to this study.";
      container.appendChild(empty);
      return;
    }

    if (!state.relatedScriptures.length) {
      const empty = document.createElement("p");
      empty.className = "study-scripture-empty-state";
      empty.textContent = "None of this study's keywords have related Scriptures yet.";
      container.appendChild(empty);
      return;
    }

    container.classList.toggle("has-many", state.relatedScriptures.length > 5);

    state.relatedScriptures.forEach((item) => {
      container.appendChild(createRelatedScriptureCard(item, options));
    });
  }

  function renderRelatedScriptures() {
    ensureStudyScriptureTabs();
    ensurePreviewScriptureTabs();
    updateScriptureTabUI();
    renderRelatedScriptureList(els.relatedScriptureList, { preview: false });
    renderRelatedScriptureList(els.previewRelatedScriptureList, { preview: true });
  }

  function reorderLinkedScripture(fromIndex, toIndex) {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= state.linkedScriptures.length ||
      toIndex >= state.linkedScriptures.length
    ) {
      return;
    }

    const [item] = state.linkedScriptures.splice(fromIndex, 1);
    state.linkedScriptures.splice(toIndex, 0, item);

    if (state.editingScriptureIndex === fromIndex) {
      state.editingScriptureIndex = toIndex;
    } else if (state.editingScriptureIndex !== null) {
      if (fromIndex < state.editingScriptureIndex && toIndex >= state.editingScriptureIndex) {
        state.editingScriptureIndex -= 1;
      } else if (fromIndex > state.editingScriptureIndex && toIndex <= state.editingScriptureIndex) {
        state.editingScriptureIndex += 1;
      }
    }

    renderLinkedScriptures();
    markReferencedScripturesDirty();
  }

  function reorderLinkedScriptureFromKeyboard(index, direction) {
    const newIndex = index + direction;

    if (newIndex < 0 || newIndex >= state.linkedScriptures.length) {
      return;
    }

    reorderLinkedScripture(index, newIndex);

    window.requestAnimationFrame(() => {
      const handle = els.scriptureList.querySelector(
        `.linked-scripture-drag-handle[data-scripture-index="${newIndex}"]`
      );

      if (handle) {
        handle.focus();
      }
    });
  }

  let linkedScriptureDrag = null;

  function getLinkedScriptureAutoScrollSpeed(clientY) {
    const edgeSize = Math.min(110, Math.max(70, window.innerHeight * 0.12));

    if (clientY < edgeSize) {
      return Math.max(-22, -Math.ceil((edgeSize - clientY) / 5));
    }

    if (clientY > window.innerHeight - edgeSize) {
      return Math.min(22, Math.ceil((clientY - (window.innerHeight - edgeSize)) / 5));
    }

    return 0;
  }

  function runLinkedScriptureAutoScroll() {
    if (!linkedScriptureDrag) return;

    linkedScriptureDrag.autoScrollFrame = null;

    if (!linkedScriptureDrag.autoScrollSpeed) return;

    window.scrollBy(0, linkedScriptureDrag.autoScrollSpeed);
    updateLinkedScriptureDragPosition(linkedScriptureDrag.lastClientY);
    linkedScriptureDrag.autoScrollFrame = window.requestAnimationFrame(runLinkedScriptureAutoScroll);
  }

  function updateLinkedScriptureAutoScroll(clientY) {
    if (!linkedScriptureDrag) return;

    linkedScriptureDrag.lastClientY = clientY;
    linkedScriptureDrag.autoScrollSpeed = getLinkedScriptureAutoScrollSpeed(clientY);

    if (linkedScriptureDrag.autoScrollSpeed && !linkedScriptureDrag.autoScrollFrame) {
      linkedScriptureDrag.autoScrollFrame = window.requestAnimationFrame(runLinkedScriptureAutoScroll);
    }
  }

  function updateLinkedScriptureDragPosition(clientY) {
    if (!linkedScriptureDrag) return;

    const { card } = linkedScriptureDrag;
    const siblings = Array.from(els.scriptureList.children).filter((item) => item !== card);
    const insertBeforeCard = siblings.find((item) => {
      const rect = item.getBoundingClientRect();
      return clientY < rect.top + rect.height / 2;
    });

    if (insertBeforeCard) {
      els.scriptureList.insertBefore(card, insertBeforeCard);
    } else {
      els.scriptureList.appendChild(card);
    }
  }

  function finishLinkedScriptureDrag(commit = true) {
    if (!linkedScriptureDrag) return;

    const {
      card,
      startIndex,
      pointerMoveHandler,
      pointerUpHandler,
      pointerCancelHandler,
      autoScrollFrame
    } = linkedScriptureDrag;
    const endIndex = Array.from(els.scriptureList.children).indexOf(card);

    if (autoScrollFrame) {
      window.cancelAnimationFrame(autoScrollFrame);
    }

    document.removeEventListener("pointermove", pointerMoveHandler);
    document.removeEventListener("pointerup", pointerUpHandler);
    document.removeEventListener("pointercancel", pointerCancelHandler);

    card.classList.remove("is-dragging");
    els.scriptureList.classList.remove("is-reordering");
    document.body.classList.remove("is-reordering-linked-scripture");
    linkedScriptureDrag = null;

    if (!commit || endIndex < 0 || endIndex === startIndex) {
      renderLinkedScriptures();
      return;
    }

    reorderLinkedScripture(startIndex, endIndex);
  }

  function beginLinkedScriptureDrag(event, card, index) {
    if (
      linkedScriptureDrag ||
      state.linkedScriptures.length < 2 ||
      (event.pointerType === "mouse" && event.button !== 0)
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const pointerId = event.pointerId;

    const pointerMoveHandler = (moveEvent) => {
      if (!linkedScriptureDrag || moveEvent.pointerId !== pointerId) return;

      moveEvent.preventDefault();
      updateLinkedScriptureAutoScroll(moveEvent.clientY);
      updateLinkedScriptureDragPosition(moveEvent.clientY);
    };

    const pointerUpHandler = (upEvent) => {
      if (!linkedScriptureDrag || upEvent.pointerId !== pointerId) return;
      finishLinkedScriptureDrag(true);
    };

    const pointerCancelHandler = (cancelEvent) => {
      if (!linkedScriptureDrag || cancelEvent.pointerId !== pointerId) return;
      finishLinkedScriptureDrag(false);
    };

    linkedScriptureDrag = {
      card,
      startIndex: index,
      pointerMoveHandler,
      pointerUpHandler,
      pointerCancelHandler,
      lastClientY: event.clientY,
      autoScrollSpeed: 0,
      autoScrollFrame: null
    };

    card.classList.add("is-dragging");
    els.scriptureList.classList.add("is-reordering");
    document.body.classList.add("is-reordering-linked-scripture");

    document.addEventListener("pointermove", pointerMoveHandler, { passive: false });
    document.addEventListener("pointerup", pointerUpHandler);
    document.addEventListener("pointercancel", pointerCancelHandler);
  }

  function beginLinkedScriptureEdit(index) {
    state.editingScriptureIndex = index;
    renderLinkedScriptures();
    updateReferencedScriptureRefreshNotice();

    const editor = els.scriptureList.querySelector(`[data-linked-scripture-editor="${index}"]`);
    const input = editor?.querySelector("input");

    if (input) {
      input.focus();
      input.select();
    }
  }

  function cancelLinkedScriptureEdit() {
    state.editingScriptureIndex = null;
    renderLinkedScriptures();
    updateReferencedScriptureRefreshNotice();
  }

  function saveLinkedScriptureEdit(index, referenceInput, noteInput) {
    const validation = validateScriptureReference(referenceInput.value);
    const note = noteInput.value.trim();

    if (!validation.valid) {
      referenceInput.value = validation.reference;
      setReferencedScriptureFeedback(validation.message, "error");
      referenceInput.focus();
      return;
    }

    const reference = validation.reference;

    if (hasScriptureReference(state.linkedScriptures, reference, { ignoreIndex: index })) {
      setReferencedScriptureFeedback(`${reference} already exists.`, "error");
      referenceInput.focus();
      return;
    }

    setReferencedScriptureFeedback("", "");
    state.linkedScriptures[index] = { reference, note };
    state.editingScriptureIndex = null;
    renderLinkedScriptures();
    renderRelatedScriptures();
    markReferencedScripturesDirty();
    setStatus("Linked Scripture updated.", "success");
  }

  function deleteLinkedScripture(index) {
    const item = state.linkedScriptures[index];

    if (!item) return;

    const reference = normalizeName(item.reference) || "this Scripture";
    const confirmed = window.confirm(
      `Remove ${reference} from Referenced Scriptures?`
    );

    if (!confirmed) return;

    state.linkedScriptures.splice(index, 1);
    state.editingScriptureIndex = null;
    renderLinkedScriptures();
    renderRelatedScriptures();
    markReferencedScripturesDirty();
    setReferencedScriptureFeedback(`${reference} removed.`, "success");
  }

  function renderLinkedScriptureEditor(item, index) {
    const editor = document.createElement("div");
    editor.className = "linked-scripture-edit-form";
    editor.dataset.linkedScriptureEditor = String(index);

    const referenceLabel = document.createElement("label");
    referenceLabel.textContent = "Reference";

    const referenceInput = document.createElement("input");
    referenceInput.type = "text";
    referenceInput.value = item.reference || "";
    referenceInput.placeholder = "Reference, e.g. Job 9:9; 38:31-33";
    referenceInput.addEventListener("input", () => {
      setReferencedScriptureFeedback("", "");
      updateReferencedScriptureRefreshNotice();
    });
    referenceInput.addEventListener("blur", () => {
      const validation = validateScriptureReference(referenceInput.value);
      referenceInput.value = validation.reference;

      if (normalizeName(referenceInput.value) && !validation.valid) {
        setReferencedScriptureFeedback(validation.message, "error");
      }
    });

    referenceLabel.appendChild(referenceInput);

    const noteLabel = document.createElement("label");
    noteLabel.textContent = "Note";

    const noteInput = document.createElement("textarea");
    noteInput.rows = 3;
    noteInput.value = item.note || "";
    noteInput.placeholder = "Optional note or short reminder";
    noteInput.addEventListener("input", updateReferencedScriptureRefreshNotice);

    noteLabel.appendChild(noteInput);

    const actions = document.createElement("div");
    actions.className = "linked-scripture-edit-actions";

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "study-primary-button";
    saveButton.textContent = "Save Changes";
    saveButton.addEventListener("click", () => saveLinkedScriptureEdit(index, referenceInput, noteInput));

    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "study-secondary-button";
    cancelButton.textContent = "Cancel";
    cancelButton.addEventListener("click", cancelLinkedScriptureEdit);

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "study-danger-button";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", () => deleteLinkedScripture(index));

    actions.append(saveButton, cancelButton, deleteButton);

    editor.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        saveLinkedScriptureEdit(index, referenceInput, noteInput);
      }

      if (event.key === "Escape") {
        event.preventDefault();
        cancelLinkedScriptureEdit();
      }
    });

    editor.append(referenceLabel, noteLabel, actions);
    return editor;
  }

  function renderLinkedScriptures() {
    els.scriptureList.innerHTML = "";
    els.scriptureCount.textContent = `(${state.linkedScriptures.length})`;

    state.linkedScriptures.forEach((item, index) => {
      const card = document.createElement("div");
      card.className = "linked-scripture-item";
      card.classList.toggle("is-editing", state.editingScriptureIndex === index);

      if (state.editingScriptureIndex === index) {
        card.appendChild(renderLinkedScriptureEditor(item, index));
        els.scriptureList.appendChild(card);
        return;
      }

      const main = document.createElement("div");
      main.className = "linked-scripture-main";

      const reference = document.createElement("strong");
      reference.textContent = item.reference || "Scripture";

      const note = document.createElement("p");
      note.textContent = item.note || "No note added.";

      const footerActions = document.createElement("div");
      footerActions.className = "linked-scripture-card-links";

      const editButton = document.createElement("button");
      editButton.type = "button";
      editButton.className = "linked-scripture-text-button";
      editButton.textContent = "Edit";
      editButton.addEventListener("click", (event) => {
        event.stopPropagation();
        beginLinkedScriptureEdit(index);
      });

      const removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "linked-scripture-text-button is-danger";
      removeButton.textContent = "Delete";
      removeButton.addEventListener("click", (event) => {
        event.stopPropagation();
        deleteLinkedScripture(index);
      });

      footerActions.append(editButton, removeButton);
      main.append(reference, note, footerActions);

      const dragHandle = document.createElement("button");
      dragHandle.type = "button";
      dragHandle.className = "linked-scripture-drag-handle";
      dragHandle.dataset.scriptureIndex = String(index);
      dragHandle.innerHTML = '<span aria-hidden="true">⋮⋮</span>';
      dragHandle.setAttribute(
        "aria-label",
        `Drag ${item.reference || "linked Scripture"} to reorder. Use arrow keys when focused.`
      );
      dragHandle.title = "Drag to reorder";
      dragHandle.addEventListener("pointerdown", (event) => beginLinkedScriptureDrag(event, card, index));
      dragHandle.addEventListener("keydown", (event) => {
        if (event.key === "ArrowUp") {
          event.preventDefault();
          reorderLinkedScriptureFromKeyboard(index, -1);
        }

        if (event.key === "ArrowDown") {
          event.preventDefault();
          reorderLinkedScriptureFromKeyboard(index, 1);
        }
      });

      card.addEventListener("dblclick", (event) => {
        if (event.target.closest("button")) return;
        beginLinkedScriptureEdit(index);
      });

      card.append(main, dragHandle);
      els.scriptureList.appendChild(card);
    });

    updateScriptureTabUI();
    updateReferencedScriptureRefreshNotice();
  }

  function updateAddScriptureButtonState() {
    const validation = validateScriptureReferenceList(els.scriptureReference.value);
    els.addScripture.disabled = !validation.valid;
  }

  function addLinkedScripture() {
    const validation = validateScriptureReferenceList(els.scriptureReference.value);
    const note = els.scriptureNote.value.trim();

    if (!validation.valid) {
      els.scriptureReference.value = validation.reference;
      setReferencedScriptureFeedback(validation.message, "error");
      updateAddScriptureButtonState();
      els.scriptureReference.focus();
      return;
    }

    const existing = [];
    const added = [];

    validation.references.forEach((reference) => {
      if (hasScriptureReference(state.linkedScriptures, reference)) {
        existing.push(reference);
        return;
      }

      state.linkedScriptures.push({ reference, note });
      added.push(reference);
    });

    if (!added.length) {
      setReferencedScriptureFeedback(
        existing.length === 1
          ? `${existing[0]} already exists.`
          : "Those Scripture references already exist.",
        "error"
      );
      els.scriptureReference.focus();
      return;
    }

    state.editingScriptureIndex = null;
    els.scriptureReference.value = "";
    els.scriptureNote.value = "";
    updateAddScriptureButtonState();
    renderLinkedScriptures();
    renderRelatedScriptures();
    markReferencedScripturesDirty();

    if (existing.length) {
      setReferencedScriptureFeedback(
        `Added ${added.length} ${added.length === 1 ? "reference" : "references"}. Skipped ${existing.length} duplicate ${existing.length === 1 ? "reference" : "references"}.`,
        "success"
      );
    } else if (added.length > 1) {
      setReferencedScriptureFeedback(`${added.length} Scripture references added.`, "success");
    } else {
      setReferencedScriptureFeedback(`${added[0]} added.`, "success");
    }
  }

  function getPreviewBibleState() {
    const params = new URLSearchParams(window.location.search);
    const urlBibleId = params.get("bible") || params.get("version") || params.get("bibleId") || "";

    if (urlBibleId) {
      return {
        bibleId: urlBibleId,
        bibleAbbr: params.get("bibleAbbr") || params.get("abbr") || ""
      };
    }

    if (window.UserPreferences && typeof window.UserPreferences.read === "function") {
      const preferences = window.UserPreferences.read();
      return {
        bibleId: preferences.bibleId || DEFAULT_BIBLE_ID,
        bibleAbbr: preferences.bibleAbbr || DEFAULT_BIBLE_ABBR
      };
    }

    try {
      const preferences = JSON.parse(localStorage.getItem(PREFERENCES_STORAGE_KEY) || "{}");
      return {
        bibleId: preferences.bibleId || DEFAULT_BIBLE_ID,
        bibleAbbr: preferences.bibleAbbr || DEFAULT_BIBLE_ABBR
      };
    } catch (error) {
      return {
        bibleId: DEFAULT_BIBLE_ID,
        bibleAbbr: DEFAULT_BIBLE_ABBR
      };
    }
  }

  function createScripturePreviewPopup() {
    const popup = document.createElement("section");
    popup.className = "study-scripture-popup";
    popup.setAttribute("role", "dialog");
    popup.setAttribute("aria-live", "polite");
    popup.hidden = true;
    popup.innerHTML = `
      <div class="study-scripture-popup-header">
        <h3></h3>
        <button type="button" aria-label="Close Scripture preview">×</button>
      </div>
      <div class="study-scripture-popup-body">
        <p>Loading...</p>
      </div>
    `;

    popup.querySelector("button")?.addEventListener("click", closeScripturePreviewPopup);
    popup.addEventListener("click", (event) => event.stopPropagation());
    document.body.appendChild(popup);
    return popup;
  }

  function getScripturePreviewPopup() {
    let popup = document.getElementById("study-scripture-popup");

    if (!popup) {
      popup = createScripturePreviewPopup();
      popup.id = "study-scripture-popup";
    }

    return popup;
  }

  function closeScripturePreviewPopup() {
    const popup = document.getElementById("study-scripture-popup");

    if (!popup) return;

    popup.hidden = true;
    activeScripturePopupAnchor = null;
  }

  function setScripturePreviewPopupContent(title, content, isError = false) {
    const popup = getScripturePreviewPopup();
    const heading = popup.querySelector("h3");
    const body = popup.querySelector(".study-scripture-popup-body");

    if (heading) {
      heading.textContent = title || "Scripture";
    }

    if (body) {
      body.innerHTML = isError
        ? `<p class="study-scripture-popup-error">${escapeHtml(content || "Could not load this Scripture.")}</p>`
        : content || "<p>No Scripture text was returned.</p>";
    }
  }

  function positionScripturePreviewPopup(anchor) {
    const popup = getScripturePreviewPopup();
    const rect = anchor.getBoundingClientRect();
    const margin = 12;

    popup.hidden = false;
    popup.style.left = "0px";
    popup.style.top = "0px";

    const popupRect = popup.getBoundingClientRect();
    let left = rect.left;
    let top = rect.bottom + 8;

    if (left + popupRect.width + margin > window.innerWidth) {
      left = window.innerWidth - popupRect.width - margin;
    }

    if (left < margin) {
      left = margin;
    }

    if (top + popupRect.height + margin > window.innerHeight) {
      top = rect.top - popupRect.height - 8;
    }

    if (top < margin) {
      top = margin;
    }

    popup.style.left = `${Math.round(left)}px`;
    popup.style.top = `${Math.round(top)}px`;
  }

  function normalizeScriptureReferenceText(reference) {
    return normalizeName(reference)
      .replace(/[–—−]/g, "-")
      .replace(/\s*-\s*/g, "-");
  }

  function parseLinkedScriptureReference(reference) {
    const cleanReference = normalizeScriptureReferenceText(reference);
    let match = cleanReference.match(/^(.+?)\s+(\d+)\s*:\s*(\d+)(?:\s*-\s*(?:(\d+)\s*:\s*)?(\d+))?$/);

    if (match) {
      const chapter = Number(match[2]);
      const startVerse = Number(match[3]);
      const endChapter = match[4] ? Number(match[4]) : chapter;
      const endVerse = match[5] ? Number(match[5]) : startVerse;

      if (!chapter || !startVerse || !endChapter || !endVerse) {
        return null;
      }

      return {
        book: normalizeName(match[1]),
        chapter,
        startVerse,
        endChapter,
        endVerse,
        isRange: chapter !== endChapter || startVerse !== endVerse,
        isChapterReference: false
      };
    }

    match = cleanReference.match(/^(.+?)\s+(\d+)(?:\s*-\s*(\d+))?$/);

    if (!match) {
      return null;
    }

    const chapter = Number(match[2]);
    const endChapter = match[3] ? Number(match[3]) : chapter;

    if (!chapter || !endChapter || endChapter < chapter) {
      return null;
    }

    return {
      book: normalizeName(match[1]),
      chapter,
      startVerse: null,
      endChapter,
      endVerse: null,
      isRange: chapter !== endChapter,
      isChapterReference: true
    };
  }

  function parseVerseReferenceParts(reference) {
    const cleanReference = normalizeScriptureReferenceText(reference);
    const match = cleanReference.match(/^(.+?)\s+(\d+)\s*:\s*(\d+)$/);

    if (!match) {
      return null;
    }

    return {
      book: normalizeName(match[1]).toLowerCase(),
      chapter: Number(match[2]),
      verse: Number(match[3])
    };
  }

  function isVerseInsideLinkedReference(verseReference, parsedReference) {
    const verseParts = parseVerseReferenceParts(verseReference);

    if (!verseParts || !parsedReference) {
      return false;
    }

    if (verseParts.book !== parsedReference.book.toLowerCase()) {
      return false;
    }

    if (parsedReference.startVerse === null) {
      return (
        verseParts.chapter >= parsedReference.chapter &&
        verseParts.chapter <= parsedReference.endChapter
      );
    }

    if (parsedReference.chapter === parsedReference.endChapter) {
      return (
        verseParts.chapter === parsedReference.chapter &&
        verseParts.verse >= parsedReference.startVerse &&
        verseParts.verse <= parsedReference.endVerse
      );
    }

    if (verseParts.chapter === parsedReference.chapter) {
      return verseParts.verse >= parsedReference.startVerse;
    }

    if (verseParts.chapter === parsedReference.endChapter) {
      return verseParts.verse <= parsedReference.endVerse;
    }

    return verseParts.chapter > parsedReference.chapter && verseParts.chapter < parsedReference.endChapter;
  }

  function getVerseNumberFromReference(reference) {
    const verseParts = parseVerseReferenceParts(reference);
    return verseParts ? verseParts.verse : "";
  }

  function getExpectedVerseCount(parsedReference) {
    if (!parsedReference || parsedReference.chapter !== parsedReference.endChapter) {
      return null;
    }

    return Math.max(1, parsedReference.endVerse - parsedReference.startVerse + 1);
  }

  function hasEnoughExactVerses(exactVerses, parsedReference) {
    if (!parsedReference) {
      return false;
    }

    if (!parsedReference.isRange) {
      return exactVerses.length >= 1;
    }

    const expectedCount = getExpectedVerseCount(parsedReference);

    if (!expectedCount) {
      return exactVerses.length > 1;
    }

    return exactVerses.length >= expectedCount;
  }

  function buildVersePreviewContent(verses) {
    return verses
      .map((verse) => {
        const number = getVerseNumberFromReference(verse.reference);
        const text = escapeHtml(verse.text || "");
        const verseNumber = number ? `<sup>${number}</sup>` : "";
        return `<p>${verseNumber}${text}</p>`;
      })
      .join("");
  }

  function cleanApiBiblePassageContent(content) {
    const wrapper = document.createElement("div");
    wrapper.innerHTML = content || "";

    wrapper.querySelectorAll(".s, .s1, .s2, .s3, .s4, .r, .sr, .mr, .ms, .ms1, .d").forEach((node) => {
      node.remove();
    });

    return wrapper.innerHTML.trim();
  }

  async function fetchPreviewBibleApiJson(url, fallbackMessage) {
    const response = await fetch(url, {
      headers: {
        "api-key": API_KEY
      }
    });

    const result = await response.json();

    if (
      result.meta &&
      result.meta.fumsId &&
      window._BAPI &&
      typeof window._BAPI.t === "function"
    ) {
      try {
        window._BAPI.t(result.meta.fumsId);
      } catch (error) {
        console.warn("FUMS tracking failed:", error);
      }
    }

    if (!response.ok) {
      throw new Error(result.message || fallbackMessage || "Could not load this Scripture.");
    }

    return result;
  }

  function normalizePreviewBookKey(value) {
    return normalizeName(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  }

  function getPreviewBookLookupKeys(book) {
    const keys = new Set();

    [book?.id, book?.abbreviation, book?.name, book?.nameLong].forEach((value) => {
      const key = normalizePreviewBookKey(value);
      if (key) keys.add(key);
    });

    return keys;
  }

  async function getPreviewBibleBooks(bibleState) {
    if (linkedScriptureBookCache.has(bibleState.bibleId)) {
      return linkedScriptureBookCache.get(bibleState.bibleId);
    }

    const booksUrl =
      `https://api.scripture.api.bible/v1/bibles/${encodeURIComponent(bibleState.bibleId)}` +
      "/books?include-chapters=true";

    const booksResult = await fetchPreviewBibleApiJson(
      booksUrl,
      `Could not load the books for ${bibleState.bibleAbbr || "the selected Bible"}.`
    );

    const books = Array.isArray(booksResult.data) ? booksResult.data : [];
    linkedScriptureBookCache.set(bibleState.bibleId, books);
    return books;
  }

  function findPreviewBibleBook(books, requestedBook) {
    const requestedKey = normalizePreviewBookKey(requestedBook);
    const alternateKeys = new Set([requestedKey]);

    if (requestedKey === "songofsolomon") alternateKeys.add("songofsongs");
    if (requestedKey === "songofsongs") alternateKeys.add("songofsolomon");
    if (requestedKey === "psalm") alternateKeys.add("psalms");
    if (requestedKey === "psalms") alternateKeys.add("psalm");

    return books.find((book) => {
      const bookKeys = getPreviewBookLookupKeys(book);
      return Array.from(alternateKeys).some((key) => bookKeys.has(key));
    }) || null;
  }

  async function fetchLinkedChapterRangePreview(parsedReference, bibleState, cleanReference) {
    const books = await getPreviewBibleBooks(bibleState);
    const resolvedBook = findPreviewBibleBook(books, parsedReference.book);

    if (!resolvedBook?.id) {
      throw new Error(
        `Could not resolve ${parsedReference.book} in ${bibleState.bibleAbbr || "the selected Bible"}.`
      );
    }

    let availableChapters = Array.isArray(resolvedBook.chapters)
      ? resolvedBook.chapters
      : [];

    if (!availableChapters.length) {
      const chaptersUrl =
        `https://api.scripture.api.bible/v1/bibles/${encodeURIComponent(bibleState.bibleId)}` +
        `/books/${encodeURIComponent(resolvedBook.id)}/chapters`;

      const chaptersResult = await fetchPreviewBibleApiJson(
        chaptersUrl,
        `Could not load the chapters for ${parsedReference.book}.`
      );

      availableChapters = Array.isArray(chaptersResult.data)
        ? chaptersResult.data
        : [];
    }

    const chapterByNumber = new Map();

    availableChapters.forEach((chapter) => {
      const number = Number(chapter.number);

      if (Number.isInteger(number) && number > 0 && chapter.id) {
        chapterByNumber.set(number, chapter.id);
      }
    });

    const requestedChapters = [];

    for (
      let chapterNumber = parsedReference.chapter;
      chapterNumber <= parsedReference.endChapter;
      chapterNumber += 1
    ) {
      const chapterId = chapterByNumber.get(chapterNumber);

      if (!chapterId) {
        throw new Error(
          `Could not find ${parsedReference.book} ${chapterNumber} in ${bibleState.bibleAbbr || "the selected Bible"}.`
        );
      }

      requestedChapters.push({
        number: chapterNumber,
        id: chapterId
      });
    }

    const chapterResults = [];

    for (const chapter of requestedChapters) {
      const chapterUrl =
        `https://api.scripture.api.bible/v1/bibles/${encodeURIComponent(bibleState.bibleId)}` +
        `/chapters/${encodeURIComponent(chapter.id)}` +
        "?content-type=html" +
        "&include-notes=false" +
        "&include-titles=false" +
        "&include-chapter-numbers=false" +
        "&include-verse-numbers=true" +
        "&include-verse-spans=false";

      const chapterResult = await fetchPreviewBibleApiJson(
        chapterUrl,
        `Could not load ${parsedReference.book} ${chapter.number}.`
      );

      const content = cleanApiBiblePassageContent(chapterResult.data?.content || "");

      if (!content) {
        throw new Error(`No Scripture text was returned for ${parsedReference.book} ${chapter.number}.`);
      }

      chapterResults.push(
        `<h4>${escapeHtml(`${parsedReference.book} ${chapter.number}`)}</h4>${content}`
      );
    }

    return {
      reference: cleanReference,
      content: chapterResults.join("")
    };
  }

  async function fetchLinkedScripturePreview(reference) {
    const cleanReference = normalizeScriptureReferenceText(reference);
    const parsedReference = parseLinkedScriptureReference(cleanReference);
    const bibleState = getPreviewBibleState();

    if (!cleanReference) {
      throw new Error("No Scripture reference was provided.");
    }

    if (!bibleState.bibleId) {
      throw new Error("No Bible version is selected.");
    }

    if (typeof API_KEY === "undefined" || !API_KEY) {
      throw new Error("The Bible API key is not available.");
    }

    const cacheKey = `${bibleState.bibleId}::${cleanReference}`;

    if (linkedScripturePreviewCache.has(cacheKey)) {
      return linkedScripturePreviewCache.get(cacheKey);
    }

    if (parsedReference?.isChapterReference) {
      const chapterPreview = await fetchLinkedChapterRangePreview(
        parsedReference,
        bibleState,
        cleanReference
      );

      linkedScripturePreviewCache.set(cacheKey, chapterPreview);
      return chapterPreview;
    }

    const pageLimit = 50;
    const maxPages = 100;
    const verses = [];
    const verseKeys = new Set();
    let firstPassage = null;

    for (let page = 0; page < maxPages; page += 1) {
      const offset = page * pageLimit;
      const url =
        `https://api.scripture.api.bible/v1/bibles/${encodeURIComponent(bibleState.bibleId)}` +
        `/search?query=${encodeURIComponent(cleanReference)}&limit=${pageLimit}&offset=${offset}`;

      const response = await fetch(url, {
        headers: {
          "api-key": API_KEY
        }
      });

      const result = await response.json();

      if (
        result.meta &&
        result.meta.fumsId &&
        window._BAPI &&
        typeof window._BAPI.t === "function"
      ) {
        try {
          window._BAPI.t(result.meta.fumsId);
        } catch (error) {
          console.warn("FUMS tracking failed:", error);
        }
      }

      if (!response.ok) {
        throw new Error(result.message || "Could not load this Scripture.");
      }

      if (!firstPassage) {
        firstPassage = Array.isArray(result.data?.passages)
          ? result.data.passages[0] || null
          : null;
      }

      const pageVerses = Array.isArray(result.data?.verses)
        ? result.data.verses
        : [];
      const verseCountBeforePage = verseKeys.size;

      pageVerses.forEach((verse) => {
        const key = verse.id || verse.reference || `${verse.bookId || ""}:${verse.chapterId || ""}:${verse.text || ""}`;

        if (!verseKeys.has(key)) {
          verseKeys.add(key);
          verses.push(verse);
        }
      });

      if (
        pageVerses.length < pageLimit ||
        verseKeys.size === verseCountBeforePage
      ) {
        break;
      }
    }

    const exactVerses = parsedReference
      ? verses.filter((verse) => isVerseInsideLinkedReference(verse.reference, parsedReference))
      : [];

    exactVerses.sort((left, right) => {
      const leftParts = parseVerseReferenceParts(left.reference);
      const rightParts = parseVerseReferenceParts(right.reference);

      if (!leftParts || !rightParts) return 0;
      return (leftParts.chapter - rightParts.chapter) || (leftParts.verse - rightParts.verse);
    });

    let preview = null;

    if (exactVerses.length) {
      preview = {
        reference: cleanReference,
        content: buildVersePreviewContent(exactVerses)
      };
    } else if (firstPassage) {
      preview = {
        reference: cleanReference,
        content: cleanApiBiblePassageContent(firstPassage.content || "")
      };
    } else if (!parsedReference?.isRange && verses[0]) {
      preview = {
        reference: verses[0].reference || cleanReference,
        content: buildVersePreviewContent([verses[0]])
      };
    }

    if (!preview || !preview.content) {
      throw new Error(`Could not find ${cleanReference} in ${bibleState.bibleAbbr || "the selected Bible"}.`);
    }

    linkedScripturePreviewCache.set(cacheKey, preview);
    return preview;
  }

  async function openLinkedScripturePreview(anchor, item) {
    const reference = item.reference || "Scripture";
    activeScripturePopupAnchor = anchor;
    setScripturePreviewPopupContent(reference, "<p>Loading...</p>");
    positionScripturePreviewPopup(anchor);

    try {
      const preview = await fetchLinkedScripturePreview(reference);

      if (activeScripturePopupAnchor !== anchor) return;

      setScripturePreviewPopupContent(preview.reference || reference, preview.content);
      positionScripturePreviewPopup(anchor);
    } catch (error) {
      if (activeScripturePopupAnchor !== anchor) return;

      console.error("Linked Scripture preview failed:", error);
      setScripturePreviewPopupContent(reference, error.message || "Could not load this Scripture.", true);
      positionScripturePreviewPopup(anchor);
    }
  }

  function renderPreviewTags(container, tags) {
    container.innerHTML = "";

    tags.forEach((tag) => {
      const chip = document.createElement("span");
      chip.className = "study-tag";
      chip.style.backgroundColor = tag.color || "#eef4ff";
      chip.style.borderColor = tag.color || "#d6e0ff";
      chip.textContent = tag.name || "Keyword";
      container.appendChild(chip);
    });
  }

  function renderPreviewScriptures() {
    els.previewLinkedScriptures.innerHTML = "";

    if (!state.linkedScriptures.length) {
      const empty = document.createElement("p");
      empty.textContent = "No Referenced Scriptures yet.";
      els.previewLinkedScriptures.appendChild(empty);
      updateScriptureTabUI();
      renderRelatedScriptures();
      return;
    }

    state.linkedScriptures.forEach((item) => {
      const card = document.createElement("div");
      card.className = "preview-scripture-item";

      const reference = document.createElement("button");
      reference.type = "button";
      reference.className = "study-reference-link";
      reference.textContent = item.reference || "Scripture";
      reference.setAttribute("aria-label", `Open ${item.reference || "Scripture"}`);
      reference.addEventListener("click", (event) => {
        event.preventDefault();
        openLinkedScripturePreview(reference, item);
      });

      const note = document.createElement("p");
      note.textContent = item.note || "";

      card.append(reference);

      if (note.textContent) {
        card.appendChild(note);
      }

      els.previewLinkedScriptures.appendChild(card);
    });

    updateScriptureTabUI();
    renderRelatedScriptures();
  }

  function renderPreview() {
    const data = collectStudyData();

    els.previewType.textContent = data.categoryId ? getCategoryName(data.categoryId) : "";
    els.previewDate.textContent = data.studyDate ? formatDate(data.studyDate) : "";
    els.previewSpeaker.textContent = data.speaker || "";
    els.previewLocation.textContent = data.location || "";
    els.previewTitle.textContent = data.title || "Untitled Study";
    els.previewContent.innerHTML = data.contentHtml || "<p>No study notes yet.</p>";

    renderPreviewTags(els.previewTags, state.selectedTags);
    renderPreviewScriptures();
  }

  function setPreviewWorkspaceMode(isPreview) {
    if (!els.app) return;
    els.app.classList.toggle("is-preview-mode", Boolean(isPreview));
  }

  function switchToPreview() {
    renderPreview();
    state.isPreview = true;
    setPreviewWorkspaceMode(true);
    els.form.hidden = true;
    els.preview.hidden = false;
    schedulePreviewReferencedFit();
    els.previewButton.hidden = true;
    els.editButton.hidden = false;
  
    // Preview is read-only.
    updateStudyActionAvailability();
  
    els.modeLabel.textContent = "Preview";

    if (state.previewRelatedScripturesExpanded) {
      loadRelatedScriptures();
    }
  }

  function switchToEdit() {
    closeScripturePreviewPopup();
    state.isPreview = false;
    setPreviewWorkspaceMode(false);
    els.form.hidden = false;
    els.preview.hidden = true;
    els.previewButton.hidden = false;
    els.editButton.hidden = true;
  
    // Restore study management actions only when the active version is safe to edit.
    updateStudyActionAvailability();
  
    els.modeLabel.textContent = state.activeStudyId ? "Edit Study" : "New Study";

    scheduleStudyToolbarFit();

    if (state.relatedScripturesExpanded) {
      loadRelatedScriptures();
    }
  }

  function showCategoryEmergencyRestore() {
    const owner = authorizedStudyOwnerId;
    if (!owner || !pendingCategoryEmergencies.has(owner) || !els.newCategoryName?.parentElement) return;
    let button = byId("category-emergency-restore");
    if (!button) {
      button = document.createElement("button");
      button.id = "category-emergency-restore";
      button.type = "button";
      button.textContent = "Review unsaved Category edits from this window";
      els.newCategoryName.parentElement.appendChild(button);
    }
    button.onclick = async () => {
      const generation = studyOwnerGeneration;
      const pending = pendingCategoryEmergencies.get(owner)?.[0];
      const current = () => generation === studyOwnerGeneration && owner === authorizedStudyOwnerId &&
        pendingCategoryEmergencies.get(owner)?.[0] === pending && hasCurrentStudyOwnerAuthorization() && !els.categoryModal.hidden;
      try {
        if (!pending) return;
        await window.UserOfflineDB.accessEmergencySnapshot(owner, "study-category", pending.context, current, (saved) => {
          if (!saved || !current()) return;
          const rows = Array.from(els.categoryList.querySelectorAll(".study-category-inline-row"));
          const targets = saved.data.edits.map((edit) => ({ edit, row: rows.find((row) => row.dataset.categoryId === edit.id) }));
          if (els.newCategoryName.value.trim() || rows.some((row) => row.classList.contains("is-dirty")) ||
              targets.some(({ edit, row }) => !row || row.dataset.originalName !== edit.originalName)) {
            setStatus("Finish current Category edits or resolve changed Categories before restoring the earlier edits. The earlier edits remain in this window only.", "warning", 0);
            return;
          }
          els.newCategoryName.value = saved.data.newName;
          for (const { edit, row } of targets) {
            const input = row.querySelector(".study-category-inline-input");
            input.value = edit.name;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          pendingCategoryEmergencies.get(owner).shift();
          if (!pendingCategoryEmergencies.get(owner).length) pendingCategoryEmergencies.delete(owner);
          button.remove();
          setStatus("Category edits restored in this window only. Save them before leaving.", "warning", 0);
        });
      } catch (error) {
        if (current()) setStatus(error.message || "Verify the original owner before restoring Category edits.", "warning", 0);
      }
    };
  }

  function openCategoryManager() {
    if (!els.categoryModal) return;
    if (!state.managedCategoryId && state.categories[0]) {
      state.managedCategoryId = state.categories[0].id;
    }
    ensureCategoryManagerInlineStyles();
    updateCategoryManagerIntroText();
    hideCategoryColorControls();
    renderCategoryManager();
    showCategoryEmergencyRestore();
    els.categoryModal.hidden = false;
    showFirstStudyCategoryConflict();
    if (els.newCategoryName) els.newCategoryName.focus();
  }

  function closeCategoryManager() {
    if (!els.categoryModal) return;
    els.categoryModal.hidden = true;
    renderCategoryDropdown();
  }

  function openTagManager() {
    if (!els.tagManagerModal) return;

    updateTagManagerHeader();
    ensureTagManagerShell();
    state.tagManagerTab = "study";
    state.tagManagerSearch = "";
    state.isCreatingManagedTag = false;
    renderTagManager();
    els.tagManagerModal.hidden = false;
    updateKeywordRefreshNotice();
    window.requestAnimationFrame(scheduleKeywordManagerFit);
  }

  function closeTagManager() {
    if (!els.tagManagerModal) return;

    flushManagedTagAutoSave();
    managedTagScriptureLoadToken += 1;

    if (managedTagScriptureDrag) {
      finishManagedTagScriptureDrag(false);
    }

    els.tagManagerModal.hidden = true;
    renderTagOptions();
  }

  function updateTagManagerHeader() {
    if (!els.tagManagerModal) return;

    const eyebrow = els.tagManagerModal.querySelector(".study-modal-header .study-eyebrow");
    if (eyebrow) {
      eyebrow.hidden = true;
      eyebrow.style.display = "none";
    }

    const intro = els.tagManagerModal.querySelector(".study-modal-intro");
    if (intro) {
      intro.hidden = true;
      intro.style.display = "none";
    }
  }

  function createSectionHeading(eyebrow, title, description) {
    const heading = document.createElement("div");
    heading.className = "study-manager-section-heading";

    const small = document.createElement("p");
    small.className = "study-manager-small-label";
    small.textContent = eyebrow;

    const headline = document.createElement("h3");
    headline.textContent = title;

    heading.append(small, headline);

    if (description) {
      const note = document.createElement("p");
      note.className = "study-manager-section-note";
      note.textContent = description;
      heading.appendChild(note);
    }

    return heading;
  }

  function prepareTagManagerCreateSection() {
    const addCard = els.newTagName?.closest?.(".study-manager-add-card");
    if (!addCard) return;

    addCard.classList.add("study-manager-section-card", "study-manager-create-card");

    if (!addCard.querySelector("[data-tag-create-heading]")) {
      const heading = createSectionHeading(
        "Create New Keyword",
        "Create a new keyword",
        "Choose the name and color for a new keyword before adding it to your private list."
      );
      heading.setAttribute("data-tag-create-heading", "true");
      addCard.prepend(heading);
    }

    const colorLabel = addCard.querySelector(".study-manager-color-section .study-manager-small-label");
    if (colorLabel) {
      colorLabel.textContent = "New keyword color";
    }

    hideTagCustomColorInput();

    if (els.addManagedTag) {
      els.addManagedTag.textContent = "Create Keyword";
    }
  }

  function updateCategoryManagerIntroText() {
    if (!els.categoryModal) return;

    const paragraphs = Array.from(els.categoryModal.querySelectorAll("p"));
    const intro = paragraphs.find((paragraph) =>
      /categories that appear/i.test(paragraph.textContent || "")
    );

    if (intro) {
      intro.textContent = "Add, rename, or remove the categories that appear in your Study Desk dropdown.";
    }
  }

  function ensureCategoryManagerInlineStyles() {
    if (document.getElementById("study-category-inline-editor-styles")) return;

    const style = document.createElement("style");
    style.id = "study-category-inline-editor-styles";
    style.textContent = `
      .study-category-inline-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto auto;
        gap: 0.6rem;
        align-items: center;
        width: 100%;
        box-sizing: border-box;
        margin-bottom: 0.75rem;
        padding: 0.7rem;
        border: 1px solid rgba(15, 42, 80, 0.14);
        border-radius: 0.85rem;
        background: rgba(255, 255, 255, 0.9);
      }

      .study-category-inline-row.is-dirty {
        border-color: rgba(37, 99, 235, 0.6);
        box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.1);
      }

      .study-category-inline-input {
        min-width: 0;
        width: 100%;
        box-sizing: border-box;
        border: 1px solid rgba(15, 42, 80, 0.16);
        border-radius: 0.7rem;
        padding: 0.65rem 0.75rem;
        font: inherit;
        font-weight: 700;
        color: #0f2a50;
        background: #fff;
      }

      .study-category-inline-input:focus {
        outline: none;
        border-color: #2563eb;
        box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
      }

      .study-category-inline-save,
      .study-category-inline-delete {
        white-space: nowrap;
        border-radius: 0.65rem;
        padding: 0.65rem 0.85rem;
        font-weight: 800;
        cursor: pointer;
      }

      .study-category-inline-save {
        border: 1px solid rgba(37, 99, 235, 0.25);
        color: #64748b;
        background: #eef2ff;
      }

      .study-category-inline-save.is-ready {
        color: #fff;
        background: #2563eb;
        border-color: #2563eb;
        box-shadow: 0 0.55rem 1.15rem rgba(37, 99, 235, 0.22);
      }

      .study-category-inline-save:disabled {
        cursor: default;
        opacity: 0.72;
      }

      .study-category-inline-delete {
        border: 1px solid rgba(185, 28, 28, 0.18);
        color: #991b1b;
        background: #fff1f2;
      }

      .study-category-inline-delete:hover {
        border-color: rgba(185, 28, 28, 0.35);
        background: #ffe4e6;
      }

      #category-manager-editor {
        display: none !important;
      }

      @media (max-width: 640px) {
        .study-category-inline-row {
          grid-template-columns: 1fr;
        }

        .study-category-inline-save,
        .study-category-inline-delete {
          width: 100%;
        }
      }
    `;

    document.head.appendChild(style);
  }

  function createColorButton(color, activeColor, label, onSelect) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "study-manager-color-choice";
    button.style.setProperty("--manager-choice-color", color);
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(color.toLowerCase() === String(activeColor || "").toLowerCase()));
    button.addEventListener("click", () => onSelect(color));
    return button;
  }

  function renderColorPicker(container, activeColor, onSelect) {
    if (!container) return;
    container.innerHTML = "";

    MANAGER_COLORS.forEach((item) => {
      container.appendChild(createColorButton(item.value, activeColor, item.label, onSelect));
    });
  }

  function hideTagCustomColorInput() {
    if (!els.newTagCustomColor) return;
    els.newTagCustomColor.value = "";
    els.newTagCustomColor.hidden = true;
    els.newTagCustomColor.style.display = "none";
  }

  function hideCategoryColorControls() {
    ["new-category-color-picker", "new-category-custom-color"].forEach((id) => {
      const element = document.getElementById(id);
      if (element) {
        element.hidden = true;
        element.style.display = "none";
      }
    });

    const picker = document.getElementById("new-category-color-picker");
    const label = picker?.previousElementSibling;

    if (label && /color/i.test(label.textContent || "")) {
      label.hidden = true;
      label.style.display = "none";
    }
  }

  function getManagedCategory() {
    return state.categories.find((item) => item.id === state.managedCategoryId) || null;
  }

  function getManagedTag() {
    return state.availableTags.find((item) => item.id === state.managedTagId) || null;
  }

  function renderAddTagColorPicker() {
    renderColorPicker(els.newTagColorPicker, state.newTagColor, (color) => {
      state.newTagColor = color;
      renderAddTagColorPicker();
    });
  }

  function renderManagerListRow(item, selectedId, label, onSelect) {
    const row = document.createElement("div");
    row.className = "study-manager-list-row";
    row.classList.toggle("is-selected", item.id === selectedId);
    row.setAttribute("role", "button");
    row.setAttribute("tabindex", "0");
    row.setAttribute("aria-pressed", String(item.id === selectedId));

    const selectDot = document.createElement("span");
    selectDot.className = "study-manager-select-dot";

    const name = document.createElement("span");
    name.className = "study-manager-row-name";
    name.textContent = item.name || label;

    if (label.toLowerCase() === "tag") {
      const colorSwatch = document.createElement("span");
      colorSwatch.className = "study-color-swatch";
      colorSwatch.style.backgroundColor = item.color || "#dbeafe";

      const nameGroup = document.createElement("span");
      nameGroup.className = "study-manager-row-name-group";
      nameGroup.appendChild(name);

      const scriptureCount = Math.max(0, Number(item.scriptureCount) || 0);
      const scriptureCountLabel = document.createElement("span");
      scriptureCountLabel.className = "study-manager-row-scripture-count";
      scriptureCountLabel.textContent = `${scriptureCount} ${scriptureCount === 1 ? "Scripture" : "Scriptures"}`;
      scriptureCountLabel.setAttribute(
        "aria-label",
        `${scriptureCount} ${scriptureCount === 1 ? "Scripture" : "Scriptures"} connected to ${item.name || "this keyword"}`
      );
      nameGroup.appendChild(scriptureCountLabel);

      row.append(selectDot, colorSwatch, nameGroup);

      const isAdded = isTagSelected(item.id);
      const addToStudyButton = document.createElement("button");
      addToStudyButton.type = "button";
      addToStudyButton.className = "study-manager-row-action";
      addToStudyButton.textContent = isAdded ? "Added" : "Add to Study";
      addToStudyButton.disabled = isAdded;
      addToStudyButton.setAttribute(
        "aria-label",
        isAdded
          ? `${item.name || "Keyword"} is already added to this study`
          : `Add ${item.name || "keyword"} to this study`
      );

      addToStudyButton.addEventListener("click", (event) => {
        event.stopPropagation();
        addTagToCurrentStudy(item);
      });

      row.appendChild(addToStudyButton);
    } else {
      row.append(selectDot, name);
    }

    row.addEventListener("click", () => onSelect(item.id));
    row.addEventListener("keydown", (event) => {
      if (event.target?.closest?.("button")) {
        return;
      }

      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }

      event.preventDefault();
      onSelect(item.id);
    });

    return row;
  }

  function createManagerEditor(item, type) {
    const editor = document.createElement("div");
    editor.className = type === "tag"
      ? "study-manager-editor-card study-manager-section-card study-manager-edit-card"
      : "study-manager-editor-card";

    const heading = document.createElement("div");
    heading.className = "study-manager-editor-heading";

    const title = document.createElement("div");

    if (type === "tag") {
      const tagName = item.name || "selected keyword";
      title.innerHTML = `<p class="study-manager-small-label">Edit Selected Keyword</p><h3>${escapeHtml(tagName)}</h3><p class="study-manager-section-note">Changes here apply only to the selected existing keyword.</p>`;
    } else {
      title.innerHTML = `<p class="study-manager-small-label">Selected ${type}</p><h3>Edit ${type}</h3>`;
    }

    const preview = document.createElement("span");
    preview.className = "study-manager-editor-preview";
    preview.style.backgroundColor = item.color || "#dbeafe";

    if (type === "tag") {
      heading.append(title, preview);
    } else {
      heading.append(title);
    }

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "study-manager-name-input";
    nameInput.value = item.name || "";
    nameInput.setAttribute("aria-label", `${type} name`);

    let selectedColor = normalizeColorValue(item.color) || "#dbeafe";

    const picker = document.createElement("div");
    picker.className = "study-manager-color-picker";

    const rerenderPicker = () => {
      renderColorPicker(picker, selectedColor, (color) => {
        selectedColor = color;
        preview.style.backgroundColor = color;
        rerenderPicker();
      });
    };

    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (type === "category") updateCategory(item, nameInput.value);
        if (type === "tag") updateTag(item, nameInput.value, selectedColor);
      }
    });

    rerenderPicker();

    const actions = document.createElement("div");
    actions.className = "study-manager-editor-actions";

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "study-primary-button";
    saveButton.textContent = type === "tag" ? "Save Keyword Changes" : "Save Changes";
    saveButton.addEventListener("click", async () => {
      const originalText = saveButton.textContent;
      saveButton.disabled = true;
      saveButton.textContent = type === "tag" ? "Saving keyword..." : "Saving...";

      try {
        if (type === "category") {
          await updateCategory(item, nameInput.value);
          return;
        }

        const finalColor = selectedColor || "#dbeafe";
        await updateTag(item, nameInput.value, finalColor);
      } finally {
        saveButton.disabled = false;
        saveButton.textContent = originalText;
      }
    });

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "study-danger-button";
    deleteButton.textContent = type === "category" ? "Delete Category" : "Delete Keyword";
    deleteButton.addEventListener("click", () => {
      if (type === "category") deleteCategory(item);
      if (type === "tag") deleteTag(item);
    });

    actions.append(saveButton, deleteButton);

    editor.append(heading, createSmallLabel(type === "tag" ? "Selected keyword name" : "Name"), nameInput);

    if (type === "tag") {
      editor.append(
        document.createElement("hr"),
        createSmallLabel("Selected keyword color"),
        picker
      );
    }

    editor.append(actions);

    if (type === "tag") {
      const divider = document.createElement("hr");
      divider.className = "tag-scripture-divider";
      editor.append(divider, createTagScriptureConnections(item));
    }

    return editor;
  }

  function createEmptyTagEditor() {
    const editor = document.createElement("div");
    editor.className = "study-manager-editor-card study-manager-section-card study-manager-edit-card study-manager-empty-editor";
    editor.appendChild(
      createSectionHeading(
        "Edit Selected Keyword",
        "Select a keyword to edit",
        "Choose a keyword from the list above to change its name, color, or delete it."
      )
    );
    return editor;
  }

  function escapeHtml(value) {
    const div = document.createElement("div");
    div.textContent = String(value || "");
    return div.innerHTML;
  }

  function createSmallLabel(text) {
    const label = document.createElement("p");
    label.className = "study-manager-small-label";
    label.textContent = text;
    return label;
  }

  function createCategoryInlineEditorRow(category) {
    const row = document.createElement("div");
    row.className = "study-category-inline-row";
    row.dataset.categoryId = String(category.id || "");
    row.dataset.originalName = String(category.name || "");
    const recoveryRecord = state.categorySyncRecords.find((record) =>
      String(record?.categoryId || "") === String(category.id || "") &&
      record?.recoveryRequired === true
    );

    const input = document.createElement("input");
    input.type = "text";
    input.className = "study-category-inline-input";
    input.value = category.name || "";
    input.setAttribute("aria-label", `Category name: ${category.name || "category"}`);

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "study-category-inline-save";
    saveButton.textContent = "Save";
    saveButton.disabled = true;

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "study-category-inline-delete";
    deleteButton.textContent = "Delete";

    const updateSaveState = () => {
      const originalName = normalizeName(category.name);
      const currentName = normalizeName(input.value);
      const isDirty = !!currentName && currentName !== originalName;

      row.classList.toggle("is-dirty", isDirty);
      saveButton.disabled = !isDirty;
      saveButton.classList.toggle("is-ready", isDirty);
      saveButton.textContent = isDirty ? "Save Changes" : "Saved";
    };

    input.addEventListener("input", updateSaveState);

    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      if (!saveButton.disabled) updateCategory(category, input.value);
    });

    saveButton.addEventListener("click", () => {
      if (!saveButton.disabled) updateCategory(category, input.value);
    });

    deleteButton.addEventListener("click", () => {
      deleteCategory(category);
    });

    updateSaveState();
    row.append(input, saveButton, deleteButton);
    if (recoveryRecord) {
      const notice = document.createElement("span");
      notice.textContent = "Saved on this device only; not synchronized. Recovery is required.";
      notice.setAttribute("role", "status");
      const reviewButton = document.createElement("button");
      reviewButton.type = "button";
      reviewButton.textContent = "Review saved edit";
      reviewButton.addEventListener("click", async () => {
        const current = state.categorySyncRecords.find((record) =>
          String(record?.categoryId || "") === String(category.id || "") &&
          record?.recoveryRequired === true
        );
        if (!current || !window.AppConflictDialog?.show) return;
        const ownerGeneration = studyOwnerGeneration;
        const owner = await getTrustedStudyUserId();
        if (!owner || ownerGeneration !== studyOwnerGeneration) return;
        let review;
        try {
          review = await window.UserData.reviewRecoveredStudyCategory(owner, current.categoryId);
        } catch (error) {
          if (ownerGeneration !== studyOwnerGeneration) return;
          window.AppConflictDialog.show({
            title: "Category edit saved on this device",
            message: `Saved edit: “${String(current.category?.name || "")}”`,
            detail: error.message || "The saved edit is not ready for recovery. It remains on this device.",
            primaryLabel: "Close review", secondaryLabel: false
          });
          return;
        }
        if (ownerGeneration !== studyOwnerGeneration) return;
        window.AppConflictDialog.show({
          key: `category-retained:${current.categoryId}:${current.localGeneration || ""}`,
          title: "Review saved Category edit",
          message: `Saved on this device: “${String(review.localName || "")}”. Current server Category: “${String(review.serverCategory.name || "")}”.`,
          detail: "Apply your saved edit to the current server Category, or keep it on this device for later. Another server change will require review.",
          primaryLabel: "Apply saved edit",
          secondaryLabel: "Decide later",
          onPrimary: async () => {
            try {
              await window.UserData.applyReviewedStudyCategory(owner, review);
              if (ownerGeneration !== studyOwnerGeneration) return;
              await refreshCategoryStateFromLocalData({ refreshOnline: false });
              if (ownerGeneration !== studyOwnerGeneration) return;
              renderCategoryManager();
              setStatus("Category edit saved on this device and queued to synchronize.", "warning");
            } catch (error) {
              if (ownerGeneration === studyOwnerGeneration) setStatus(error.message || "Recovery failed. Your edit remains saved on this device.", "error");
            }
          }
        });
      });
      row.append(notice, reviewButton);
    }
    return row;
  }

  function renderCategoryManager() {
    if (!els.categoryList) return;

    ensureCategoryManagerInlineStyles();
    updateCategoryManagerIntroText();
    hideCategoryColorControls();

    els.categoryList.innerHTML = "";

    if (els.categoryEditor) {
      els.categoryEditor.innerHTML = "";
      els.categoryEditor.hidden = true;
    }

    if (!state.categories.length) {
      const empty = document.createElement("p");
      empty.className = "study-manager-empty";
      empty.textContent = "No categories yet.";
      els.categoryList.appendChild(empty);
      return;
    }

    state.categories.forEach((category) => {
      els.categoryList.appendChild(createCategoryInlineEditorRow(category));
    });
  }

  function resetManagedTagScriptureState(tagId = "") {
    state.managedTagScriptures = [];
    state.managedTagScripturesTagId = tagId;
    state.editingManagedTagScriptureId = "";
    state.isLoadingManagedTagScriptures = false;
    state.managedTagScriptureFeedback = null;
  }

  function setManagedTagScriptureFeedback(message, type = "") {
    const finalMessage = String(message || "").trim();
    const finalType = type || "";

    state.managedTagScriptureFeedback = finalMessage
      ? { message: finalMessage, type: finalType }
      : null;

    const feedback = els.tagManagerEditor?.querySelector(".tag-scripture-feedback");

    if (!feedback) return;

    feedback.textContent = finalMessage;
    feedback.hidden = !finalMessage;
    feedback.classList.toggle("is-error", finalType === "error");
    feedback.classList.toggle("is-warning", finalType === "warning");
    feedback.classList.toggle("is-success", finalType === "success");
    feedback.setAttribute("role", finalType === "error" ? "alert" : "status");
  }

  function getManagedTagScriptureErrorMessage(error) {
    const code = error?.data?.code || "";

    if (code === "TAG_SCRIPTURE_DUPLICATE") {
      return {
        type: "warning",
        message: "You already added that reference to this keyword."
      };
    }

    if (code === "INVALID_SCRIPTURE_REFERENCE") {
      return {
        type: "error",
        message: "Enter a valid Scripture reference, for example John 3:16."
      };
    }

    return {
      type: "error",
      message: error?.message || "Failed to connect Scripture to keyword."
    };
  }

  async function loadManagedTagScriptures(tagId, options = {}) {
    const normalizedTagId = String(tagId || "");
    const force = Boolean(options.force);
    const silent = Boolean(options.silent);

    if (!normalizedTagId) {
      resetManagedTagScriptureState();
      if (!silent) renderTagManager();
      return;
    }

    if (
      !force &&
      state.managedTagScripturesTagId === normalizedTagId &&
      !state.isLoadingManagedTagScriptures
    ) {
      return;
    }

    const loadToken = ++managedTagScriptureLoadToken;
    const hadCurrentConnections = state.managedTagScripturesTagId === normalizedTagId;

    state.managedTagScripturesTagId = normalizedTagId;

    if (!silent) {
      state.managedTagScriptures = [];
      state.editingManagedTagScriptureId = "";
      state.isLoadingManagedTagScriptures = true;
      renderTagManager();
    }

    try {
      const result = await fetchJson(
        `/api/study-tags/${encodeURIComponent(normalizedTagId)}/scriptures`
      );

      if (
        loadToken !== managedTagScriptureLoadToken ||
        state.managedTagId !== normalizedTagId ||
        state.isMutatingManagedTagScripture
      ) {
        return;
      }

      state.managedTagScriptures = Array.isArray(result.scriptures)
        ? result.scriptures
        : [];

      const loadedTag = state.availableTags.find((tag) => tag.id === normalizedTagId);
      if (loadedTag) {
        loadedTag.scriptureCount = state.managedTagScriptures.length;
      }

      if (silent) {
        renderTagLibraryList();

        // Do not replace a form while the user is typing inside Scripture Connections.
        const activeInsideConnections = Boolean(
          document.activeElement?.closest?.(".tag-scripture-connections")
        );

        if (!activeInsideConnections && hadCurrentConnections) {
          renderManagedTagScriptureConnectionsInPlace(normalizedTagId);
        }
      }
    } catch (error) {
      if (loadToken !== managedTagScriptureLoadToken) {
        return;
      }

      if (!silent) {
        state.managedTagScriptures = [];
        setStatus(error.message || "Failed to load Scripture connections.", "error");
      }
    } finally {
      if (
        !silent &&
        loadToken === managedTagScriptureLoadToken &&
        state.managedTagId === normalizedTagId
      ) {
        state.isLoadingManagedTagScriptures = false;
        renderTagManager();
      }
    }
  }

  function selectManagedTag(tagId) {
    const normalizedTagId = String(tagId || "");

    if (!normalizedTagId) return;

    if (state.managedTagId !== normalizedTagId) {
      state.managedTagScriptureFeedback = null;
    }

    state.managedTagId = normalizedTagId;
    loadManagedTagScriptures(normalizedTagId, { force: true });
  }

  function updateManagedTagScriptureAddButton(referenceInput, button) {
    if (!referenceInput || !button) return;
    const validation = validateScriptureReferenceList(referenceInput.value);
    button.disabled = !validation.valid;
  }

  async function addManagedTagScripture(tag, referenceInput, noteInput, button) {
    if (!tag?.id || !referenceInput || !noteInput || !button) return;
    if (state.isMutatingManagedTagScripture) return;

    const validation = validateScriptureReferenceList(referenceInput.value);
    const note = noteInput.value.trim();

    if (!validation.valid) {
      referenceInput.value = validation.reference;
      setManagedTagScriptureFeedback(validation.message, "error");
      referenceInput.focus();
      updateManagedTagScriptureAddButton(referenceInput, button);
      return;
    }

    const existingReferences = validation.references.filter((reference) =>
      hasScriptureReference(state.managedTagScriptures, reference)
    );
    const referencesToAdd = validation.references.filter((reference) =>
      !hasScriptureReference(state.managedTagScriptures, reference)
    );

    if (!referencesToAdd.length) {
      setManagedTagScriptureFeedback(
        existingReferences.length === 1
          ? "You already added that reference to this keyword."
          : "Those Scripture references are already connected to this keyword.",
        "warning"
      );
      referenceInput.focus();
      return;
    }

    managedTagScriptureLoadToken += 1;
    state.isMutatingManagedTagScripture = true;

    setManagedTagScriptureFeedback("", "");
    referenceInput.value = validation.reference;
    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = referencesToAdd.length > 1 ? "Adding..." : "Adding...";

    const added = [];

    try {
      for (const reference of referencesToAdd) {
        const result = await fetchJson(
          `/api/study-tags/${encodeURIComponent(tag.id)}/scriptures`,
          {
            method: "POST",
            body: JSON.stringify({ reference, note })
          }
        );

        if (result.scripture) {
          added.push(result.scripture);
        }
      }

      if (state.managedTagId !== tag.id) return;

      added.forEach((scripture) => {
        if (!hasScriptureReference(state.managedTagScriptures, scripture.reference)) {
          state.managedTagScriptures.push(scripture);
        }
      });

      state.managedTagScripturesTagId = tag.id;
      state.editingManagedTagScriptureId = "";

      const currentTag = state.availableTags.find((item) => item.id === tag.id);
      if (currentTag) {
        currentTag.scriptureCount = state.managedTagScriptures.length;
      }

      referenceInput.value = "";
      noteInput.value = "";
      updateManagedTagScriptureAddButton(referenceInput, button);

      if (existingReferences.length) {
        setManagedTagScriptureFeedback(
          `Added ${added.length} ${added.length === 1 ? "Scripture" : "Scriptures"}. Skipped ${existingReferences.length} duplicate ${existingReferences.length === 1 ? "reference" : "references"}.`,
          "success"
        );
      } else if (added.length > 1) {
        setManagedTagScriptureFeedback(`${added.length} Scriptures added.`, "success");
      } else {
        setManagedTagScriptureFeedback(`${added[0]?.reference || referencesToAdd[0]} added.`, "success");
      }

      setStatus(
        added.length > 1 ? "Scriptures connected to keyword." : "Scripture connected to keyword.",
        "success"
      );
      invalidateRelatedScriptures({ refresh: true });
      publishKeywordDataChanged();

      renderTagLibraryList();
      renderManagedTagScriptureConnectionsInPlace(tag.id);
    } catch (error) {
      const feedback = getManagedTagScriptureErrorMessage(error);
      setManagedTagScriptureFeedback(feedback.message, feedback.type);
      showStudyDataConflict(error, "Keyword Scripture");

      if (!error?.data?.code) {
        setStatus(error.message || "Failed to connect Scripture to keyword.", "error");
      }

      button.disabled = false;
      button.textContent = originalText;
      referenceInput.focus();
    } finally {
      state.isMutatingManagedTagScripture = false;
      updateKeywordRefreshNotice();
    }
  }

  function beginManagedTagScriptureEdit(relationshipId) {
    state.editingManagedTagScriptureId = relationshipId;
    renderTagManager();

    window.requestAnimationFrame(() => {
      const input = els.tagManagerEditor?.querySelector(
        `[data-tag-scripture-editor="${relationshipId}"] input`
      );

      if (input) {
        input.focus();
        input.select();
      }
    });
  }

  function cancelManagedTagScriptureEdit() {
    state.editingManagedTagScriptureId = "";
    renderTagManager();
  }

  async function saveManagedTagScriptureEdit(
    tag,
    item,
    referenceInput,
    noteInput,
    button
  ) {
    if (!tag?.id || !item?.id || !referenceInput || !noteInput || !button) return;

    const validation = validateScriptureReference(referenceInput.value);
    const note = noteInput.value.trim();

    if (!validation.valid) {
      referenceInput.value = validation.reference;
      setManagedTagScriptureFeedback(validation.message, "error");
      referenceInput.focus();
      return;
    }

    const reference = validation.reference;

    if (hasScriptureReference(state.managedTagScriptures, reference, { ignoreId: item.id })) {
      setManagedTagScriptureFeedback(
        "You already added that reference to this keyword.",
        "warning"
      );
      referenceInput.focus();
      return;
    }

    setManagedTagScriptureFeedback("", "");
    referenceInput.value = reference;
    const originalText = button.textContent;
    button.disabled = true;
    button.textContent = "Saving...";

    try {
      const result = await fetchJson(
        `/api/study-tags/${encodeURIComponent(tag.id)}/scriptures/${encodeURIComponent(item.id)}`,
        {
          method: "PUT",
          body: JSON.stringify({
            reference,
            note,
            expectedVersion: getExpectedVersion(item.version)
          })
        }
      );

      if (state.managedTagId !== tag.id) return;

      const index = state.managedTagScriptures.findIndex(
        (scripture) => scripture.id === item.id
      );

      if (index >= 0) {
        state.managedTagScriptures[index] = result.scripture;
      }

      state.editingManagedTagScriptureId = "";
      setStatus("Scripture connection updated.", "success");
      invalidateRelatedScriptures({ refresh: true });
      publishKeywordDataChanged();
      renderTagManager();
    } catch (error) {
      const feedback = getManagedTagScriptureErrorMessage(error);
      setManagedTagScriptureFeedback(feedback.message, feedback.type);
      showStudyDataConflict(error, "Keyword Scripture");

      if (!error?.data?.code) {
        setStatus(error.message || "Failed to update Scripture connection.", "error");
      }

      button.disabled = false;
      button.textContent = originalText;
      referenceInput.focus();
    }
  }

  async function deleteManagedTagScripture(tag, item) {
    if (!tag?.id || !item?.id) return;

    if (
      !confirm(
        `Remove ${item.reference || "this Scripture"} from ${tag.name || "this keyword"}?`
      )
    ) {
      return;
    }

    try {
      await fetchJson(
        withExpectedVersion(
          `/api/study-tags/${encodeURIComponent(tag.id)}/scriptures/${encodeURIComponent(item.id)}`,
          item.version
        ),
        { method: "DELETE" }
      );

      if (state.managedTagId !== tag.id) return;

      state.managedTagScriptures = state.managedTagScriptures.filter(
        (scripture) => scripture.id !== item.id
      );

      const currentTag = state.availableTags.find((tagItem) => tagItem.id === tag.id);
      if (currentTag) {
        currentTag.scriptureCount = state.managedTagScriptures.length;
      }

      if (state.editingManagedTagScriptureId === item.id) {
        state.editingManagedTagScriptureId = "";
      }

      setManagedTagScriptureFeedback(`${item.reference || "Scripture"} removed.`, "success");
      setStatus("Scripture removed from keyword.", "success");
      invalidateRelatedScriptures({ refresh: true });
      publishKeywordDataChanged();
      renderTagManager();
    } catch (error) {
      setStatus(error.message || "Failed to remove Scripture from keyword.", "error");
      showStudyDataConflict(error, "Keyword Scripture");
    }
  }

  function persistManagedTagScriptureOrder(tagId, orderedIds) {
    const orderedItems = orderedIds.map((id) => {
      const item = state.managedTagScriptures.find((scripture) => scripture.id === id);
      return {
        id,
        expectedVersion: getExpectedVersion(item?.version)
      };
    });

    managedTagScriptureReorderQueue = managedTagScriptureReorderQueue
      .then(() =>
        fetchJson(`/api/study-tags/${encodeURIComponent(tagId)}/scriptures/reorder`, {
          method: "PUT",
          body: JSON.stringify({ orderedItems })
        })
      )
      .then((result) => {
        if (Array.isArray(result.scriptures)) {
          const versionById = new Map(
            result.scriptures.map((item) => [String(item.id), item])
          );

          state.managedTagScriptures = state.managedTagScriptures.map((item) => {
            const updated = versionById.get(String(item.id));
            return updated
              ? { ...item, sortOrder: updated.sortOrder, version: updated.version }
              : item;
          });
        }

        publishKeywordDataChanged();
      })
      .catch((error) => {
        const message = error?.status === 409
          ? "Scripture order changed on another device. The latest order will be loaded."
          : (error.message || "Failed to save Scripture order.");
        setStatus(message, "error");
        showStudyDataConflict(error, "Keyword Scripture order");

        if (state.managedTagId === tagId) {
          loadManagedTagScriptures(tagId, { force: true });
        }
      });

    return managedTagScriptureReorderQueue;
  }

  function applyManagedTagScriptureReorder(tagId, fromIndex, toIndex, focusId = "") {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= state.managedTagScriptures.length ||
      toIndex >= state.managedTagScriptures.length
    ) {
      renderTagManager();
      return;
    }

    const [item] = state.managedTagScriptures.splice(fromIndex, 1);
    state.managedTagScriptures.splice(toIndex, 0, item);
    state.managedTagScriptures.forEach((scripture, index) => {
      scripture.sortOrder = index;
    });

    const orderedIds = state.managedTagScriptures.map((scripture) => scripture.id);
    renderTagManager();
    persistManagedTagScriptureOrder(tagId, orderedIds);

    if (focusId) {
      window.requestAnimationFrame(() => {
        els.tagManagerEditor
          ?.querySelector(`[data-tag-scripture-drag-id="${focusId}"]`)
          ?.focus();
      });
    }
  }

  function reorderManagedTagScriptureFromKeyboard(tagId, index, direction) {
    const newIndex = index + direction;

    if (newIndex < 0 || newIndex >= state.managedTagScriptures.length) {
      return;
    }

    const focusId = state.managedTagScriptures[index]?.id || "";
    applyManagedTagScriptureReorder(tagId, index, newIndex, focusId);
  }

  function updateManagedTagScriptureDragPosition(clientY) {
    if (!managedTagScriptureDrag) return;

    const { card, list } = managedTagScriptureDrag;
    const siblings = Array.from(list.children).filter((child) => child !== card);
    const insertBeforeCard = siblings.find((child) => {
      const rect = child.getBoundingClientRect();
      return clientY < rect.top + rect.height / 2;
    });

    if (insertBeforeCard) {
      list.insertBefore(card, insertBeforeCard);
    } else {
      list.appendChild(card);
    }
  }

  function finishManagedTagScriptureDrag(commit = true) {
    if (!managedTagScriptureDrag) return;

    const {
      card,
      list,
      tagId,
      startIndex,
      pointerId,
      pointerMoveHandler,
      pointerUpHandler,
      pointerCancelHandler
    } = managedTagScriptureDrag;
    const endIndex = Array.from(list.children).indexOf(card);

    try {
      card.releasePointerCapture?.(pointerId);
    } catch (error) {
      // Pointer capture may already have been released by the browser.
    }

    document.removeEventListener("pointermove", pointerMoveHandler);
    document.removeEventListener("pointerup", pointerUpHandler);
    document.removeEventListener("pointercancel", pointerCancelHandler);

    card.classList.remove("is-dragging");
    list.classList.remove("is-reordering");
    document.body.classList.remove("is-reordering-linked-scripture");
    managedTagScriptureDrag = null;

    if (!commit || endIndex < 0 || endIndex === startIndex) {
      renderTagManager();
      return;
    }

    applyManagedTagScriptureReorder(tagId, startIndex, endIndex);
  }

  function beginManagedTagScriptureDrag(event, card, list, tagId, index) {
    if (
      managedTagScriptureDrag ||
      state.managedTagScriptures.length < 2 ||
      (event.pointerType === "mouse" && event.button !== 0)
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const pointerId = event.pointerId;
    const pointerMoveHandler = (moveEvent) => {
      if (
        !managedTagScriptureDrag ||
        moveEvent.pointerId !== pointerId
      ) {
        return;
      }

      moveEvent.preventDefault();
      updateManagedTagScriptureDragPosition(moveEvent.clientY);
    };
    const pointerUpHandler = (upEvent) => {
      if (!managedTagScriptureDrag || upEvent.pointerId !== pointerId) return;
      finishManagedTagScriptureDrag(true);
    };
    const pointerCancelHandler = (cancelEvent) => {
      if (!managedTagScriptureDrag || cancelEvent.pointerId !== pointerId) return;
      finishManagedTagScriptureDrag(false);
    };

    managedTagScriptureDrag = {
      card,
      list,
      tagId,
      startIndex: index,
      pointerId,
      pointerMoveHandler,
      pointerUpHandler,
      pointerCancelHandler
    };

    try {
      card.setPointerCapture?.(pointerId);
    } catch (error) {
      // The document listeners below still provide drag support.
    }

    card.classList.add("is-dragging");
    list.classList.add("is-reordering");
    document.body.classList.add("is-reordering-linked-scripture");

    document.addEventListener("pointermove", pointerMoveHandler, { passive: false });
    document.addEventListener("pointerup", pointerUpHandler);
    document.addEventListener("pointercancel", pointerCancelHandler);
  }

  function renderManagedTagScriptureEditor(tag, item) {
    const editor = document.createElement("div");
    editor.className = "linked-scripture-edit-form tag-scripture-edit-form";
    editor.dataset.tagScriptureEditor = item.id;

    const referenceLabel = document.createElement("label");
    referenceLabel.textContent = "Reference";

    const referenceInput = document.createElement("input");
    referenceInput.type = "text";
    referenceInput.value = item.reference || "";
    referenceInput.placeholder = "Reference, e.g. John 3:16";
    referenceInput.addEventListener("input", () => {
      setManagedTagScriptureFeedback("", "");
    });
    referenceInput.addEventListener("blur", () => {
      const validation = validateScriptureReference(referenceInput.value);
      referenceInput.value = validation.reference;

      if (normalizeName(referenceInput.value) && !validation.valid) {
        setManagedTagScriptureFeedback(validation.message, "error");
      }
    });
    referenceLabel.appendChild(referenceInput);

    const noteLabel = document.createElement("label");
    noteLabel.textContent = "Note";

    const noteInput = document.createElement("textarea");
    noteInput.rows = 3;
    noteInput.value = item.note || "";
    noteInput.placeholder = "Optional note or short reminder";
    noteLabel.appendChild(noteInput);

    const actions = document.createElement("div");
    actions.className = "linked-scripture-edit-actions";

    const saveButton = document.createElement("button");
    saveButton.type = "button";
    saveButton.className = "study-primary-button";
    saveButton.textContent = "Save Changes";
    saveButton.addEventListener("click", () =>
      saveManagedTagScriptureEdit(
        tag,
        item,
        referenceInput,
        noteInput,
        saveButton
      )
    );

    const cancelButton = document.createElement("button");
    cancelButton.type = "button";
    cancelButton.className = "study-secondary-button";
    cancelButton.textContent = "Cancel";
    cancelButton.addEventListener("click", cancelManagedTagScriptureEdit);

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "study-danger-button";
    deleteButton.textContent = "Delete";
    deleteButton.addEventListener("click", () => deleteManagedTagScripture(tag, item));

    actions.append(saveButton, cancelButton, deleteButton);

    editor.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        saveManagedTagScriptureEdit(
          tag,
          item,
          referenceInput,
          noteInput,
          saveButton
        );
      }

      if (event.key === "Escape") {
        event.preventDefault();
        cancelManagedTagScriptureEdit();
      }
    });

    editor.append(referenceLabel, noteLabel, actions);
    return editor;
  }

  function renderManagedTagScriptureList(tag, list) {
    list.innerHTML = "";

    if (!state.managedTagScriptures.length) {
      const empty = document.createElement("p");
      empty.className = "study-manager-empty tag-scripture-empty";
      empty.textContent = "No Scripture connections yet.";
      list.appendChild(empty);
      return;
    }

    state.managedTagScriptures.forEach((item, index) => {
      const card = document.createElement("div");
      card.className = "linked-scripture-item tag-scripture-item";
      card.classList.toggle(
        "is-editing",
        state.editingManagedTagScriptureId === item.id
      );

      if (state.editingManagedTagScriptureId === item.id) {
        card.appendChild(renderManagedTagScriptureEditor(tag, item));
        list.appendChild(card);
        return;
      }

      const main = document.createElement("div");
      main.className = "linked-scripture-main";

      const reference = document.createElement("button");
      reference.type = "button";
      reference.className = "study-reference-link";
      reference.textContent = item.reference || "Scripture";
      reference.setAttribute(
        "aria-label",
        `Preview ${item.reference || "Scripture"}`
      );
      reference.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openLinkedScripturePreview(reference, item);
      });

      const note = document.createElement("p");
      note.textContent = item.note || "No note added.";

      const footerActions = document.createElement("div");
      footerActions.className = "linked-scripture-card-links";

      const editButton = document.createElement("button");
      editButton.type = "button";
      editButton.className = "linked-scripture-text-button";
      editButton.textContent = "Edit";
      editButton.addEventListener("click", (event) => {
        event.stopPropagation();
        beginManagedTagScriptureEdit(item.id);
      });

      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "linked-scripture-text-button is-danger";
      deleteButton.textContent = "Delete";
      deleteButton.addEventListener("click", (event) => {
        event.stopPropagation();
        deleteManagedTagScripture(tag, item);
      });

      footerActions.append(editButton, deleteButton);
      main.append(reference, note, footerActions);

      const dragHandle = document.createElement("button");
      dragHandle.type = "button";
      dragHandle.className = "linked-scripture-drag-handle";
      dragHandle.dataset.tagScriptureDragId = item.id;
      dragHandle.innerHTML = '<span aria-hidden="true">⋮⋮</span>';
      dragHandle.setAttribute(
        "aria-label",
        `Drag ${item.reference || "Scripture"} to reorder. Use arrow keys when focused.`
      );
      dragHandle.title = "Drag to reorder";
      dragHandle.addEventListener("pointerdown", (event) =>
        beginManagedTagScriptureDrag(event, card, list, tag.id, index)
      );
      dragHandle.addEventListener("keydown", (event) => {
        if (event.key === "ArrowUp") {
          event.preventDefault();
          reorderManagedTagScriptureFromKeyboard(tag.id, index, -1);
        }

        if (event.key === "ArrowDown") {
          event.preventDefault();
          reorderManagedTagScriptureFromKeyboard(tag.id, index, 1);
        }
      });

      card.addEventListener("dblclick", (event) => {
        if (event.target.closest("button")) return;
        beginManagedTagScriptureEdit(item.id);
      });

      card.append(main, dragHandle);
      list.appendChild(card);
    });
  }

  function createTagScriptureConnections(tag) {
    const section = document.createElement("section");
    section.className = "tag-scripture-connections";

    const headingRow = document.createElement("div");
    headingRow.className = "tag-scripture-heading-row";

    const headingText = document.createElement("div");
    headingText.appendChild(createSmallLabel("Scripture Connections"));

    const heading = document.createElement("h3");
    heading.textContent = "Scriptures connected to this keyword";
    headingText.appendChild(heading);

    const count = document.createElement("span");
    count.className = "tag-scripture-count";
    count.textContent = String(state.managedTagScriptures.length);
    count.setAttribute(
      "aria-label",
      `${state.managedTagScriptures.length} Scripture connections`
    );

    headingRow.append(headingText, count);
    section.appendChild(headingRow);

    const architectureNote = document.createElement("p");
    architectureNote.className = "study-manager-section-note tag-scripture-note";
    architectureNote.textContent =
      "These connections belong to the keyword. They do not automatically add Scriptures to a study's Referenced Scriptures.";
    section.appendChild(architectureNote);

    if (
      state.isLoadingManagedTagScriptures ||
      state.managedTagScripturesTagId !== tag.id
    ) {
      const loading = document.createElement("p");
      loading.className = "study-manager-empty tag-scripture-loading";
      loading.textContent = "Loading Scripture connections...";
      section.appendChild(loading);
      return section;
    }

    const addForm = document.createElement("div");
    addForm.className = "study-inline-fields tag-scripture-add-form";

    const referenceInput = document.createElement("input");
    referenceInput.type = "text";
    referenceInput.placeholder = "Reference, e.g. John 3:16";
    referenceInput.setAttribute("aria-label", "Scripture reference to connect");

    const noteInput = document.createElement("textarea");
    noteInput.rows = 2;
    noteInput.placeholder = "Optional note or short reminder";
    noteInput.setAttribute("aria-label", "Optional Scripture connection note");
    noteInput.addEventListener("input", updateKeywordRefreshNotice);
    noteInput.addEventListener("blur", updateKeywordRefreshNotice);

    const addButton = document.createElement("button");
    addButton.type = "button";
    addButton.className = "study-secondary-button tag-scripture-add-button";
    addButton.textContent = "Add Scripture";
    addButton.disabled = true;

    referenceInput.addEventListener("input", () => {
      setManagedTagScriptureFeedback("", "");
      updateManagedTagScriptureAddButton(referenceInput, addButton);
      updateKeywordRefreshNotice();
    });
    referenceInput.addEventListener("blur", () => {
      const validation = validateScriptureReferenceList(referenceInput.value);
      referenceInput.value = validation.reference;
      updateManagedTagScriptureAddButton(referenceInput, addButton);

      if (normalizeName(referenceInput.value) && !validation.valid) {
        setManagedTagScriptureFeedback(validation.message, "error");
      }

      updateKeywordRefreshNotice();
    });
    referenceInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addManagedTagScripture(tag, referenceInput, noteInput, addButton);
      }
    });
    addButton.addEventListener("click", () =>
      addManagedTagScripture(tag, referenceInput, noteInput, addButton)
    );

    addForm.append(referenceInput, noteInput, addButton);
    section.appendChild(addForm);

    const feedback = document.createElement("p");
    feedback.className = "tag-scripture-feedback";
    feedback.setAttribute("aria-live", "polite");

    if (state.managedTagScriptureFeedback?.message) {
      feedback.textContent = state.managedTagScriptureFeedback.message;
      feedback.classList.toggle(
        "is-error",
        state.managedTagScriptureFeedback.type === "error"
      );
      feedback.classList.toggle(
        "is-warning",
        state.managedTagScriptureFeedback.type === "warning"
      );
      feedback.classList.toggle(
        "is-success",
        state.managedTagScriptureFeedback.type === "success"
      );
      feedback.setAttribute(
        "role",
        state.managedTagScriptureFeedback.type === "error" ? "alert" : "status"
      );
    } else {
      feedback.hidden = true;
      feedback.setAttribute("role", "status");
    }

    section.appendChild(feedback);

    const list = document.createElement("div");
    list.className = "linked-scripture-list tag-scripture-list";
    list.setAttribute("data-tag-scripture-list", tag.id);
    renderManagedTagScriptureList(tag, list);
    section.appendChild(list);

    return section;
  }


  function renderManagedTagScriptureConnectionsInPlace(tagId) {
    if (state.tagManagerTab !== "library" || state.isCreatingManagedTag) return;

    const tag = state.availableTags.find((item) => item.id === tagId);
    const existing = els.tagManagerEditor?.querySelector(".tag-scripture-connections");

    if (!tag || !existing || state.managedTagId !== tagId) return;

    existing.replaceWith(createTagScriptureConnections(tag));
    window.requestAnimationFrame(scheduleKeywordManagerFit);
  }


  function ensureTagManagerShell() {
    if (!els.tagManagerModal || !els.tagManagerList || !els.tagManagerEditor) return;

    const panel = els.tagManagerModal.querySelector(".study-modal-panel");
    const header = els.tagManagerModal.querySelector(".study-modal-header");
    const originalCreateCard = els.newTagName?.closest?.(".study-manager-add-card");

    if (originalCreateCard) {
      originalCreateCard.hidden = true;
      originalCreateCard.style.display = "none";
    }

    let tabs = panel?.querySelector("[data-tag-manager-tabs]");

    if (!tabs && panel && header) {
      tabs = document.createElement("div");
      tabs.className = "study-tag-manager-tabs";
      tabs.setAttribute("data-tag-manager-tabs", "true");
      tabs.setAttribute("role", "tablist");
      tabs.setAttribute("aria-label", "Manage keyword sections");

      const studyButton = document.createElement("button");
      studyButton.type = "button";
      studyButton.className = "study-tag-manager-tab";
      studyButton.dataset.tagManagerTab = "study";
      studyButton.setAttribute("role", "tab");
      studyButton.textContent = "Study Keywords";
      studyButton.addEventListener("click", () => setTagManagerTab("study"));

      const libraryButton = document.createElement("button");
      libraryButton.type = "button";
      libraryButton.className = "study-tag-manager-tab";
      libraryButton.dataset.tagManagerTab = "library";
      libraryButton.setAttribute("role", "tab");
      libraryButton.textContent = "Keyword Library";
      libraryButton.addEventListener("click", () => setTagManagerTab("library"));

      tabs.append(studyButton, libraryButton);
      header.insertAdjacentElement("afterend", tabs);
    }

    let refreshNotice = panel?.querySelector("[data-keyword-refresh-notice]");

    if (!refreshNotice && panel) {
      refreshNotice = document.createElement("div");
      refreshNotice.className = "study-keyword-refresh-notice";
      refreshNotice.setAttribute("data-keyword-refresh-notice", "true");
      refreshNotice.setAttribute("role", "status");
      refreshNotice.hidden = true;

      const refreshText = document.createElement("span");
      refreshText.setAttribute("data-keyword-refresh-text", "true");
      refreshText.textContent = "Keyword changes are available.";

      const refreshButton = document.createElement("button");
      refreshButton.type = "button";
      refreshButton.className = "study-keyword-refresh-button";
      refreshButton.setAttribute("data-keyword-refresh-button", "true");
      refreshButton.textContent = "Refresh";
      refreshButton.addEventListener("click", refreshKeywordManagerManually);

      refreshNotice.append(refreshText, refreshButton);
      tabs?.insertAdjacentElement("afterend", refreshNotice);
    }

    let workspace = panel?.querySelector("[data-tag-manager-workspace]");

    if (!workspace && panel) {
      workspace = document.createElement("div");
      workspace.className = "study-tag-manager-workspace";
      workspace.setAttribute("data-tag-manager-workspace", "true");
      const refreshNotice = panel.querySelector("[data-keyword-refresh-notice]");
      (refreshNotice || tabs)?.insertAdjacentElement("afterend", workspace);
      workspace.append(els.tagManagerList, els.tagManagerEditor);
    }

    initKeywordManagerResponsiveFit(workspace);
  }

  function initKeywordManagerResponsiveFit(workspace) {
    if (!workspace || workspace.dataset.keywordFitReady === "true") return;

    keywordManagerFitController?.destroy();

    keywordManagerFitController = createResponsiveFitController({
      measureElement: workspace,
      observeElement: workspace,
      modes: ["wide", "stacked"],
      applyMode(mode) {
        workspace.dataset.keywordFitMode = mode;
        workspace.classList.toggle("is-keyword-stacked", mode === "stacked");
      },
      isEnabled: () => (
        state.tagManagerTab === "library" &&
        els.tagManagerModal &&
        !els.tagManagerModal.hidden
      ),
      fitMargin: 8,
      restoreMargin: 28
    });

    workspace.dataset.keywordFitReady = "true";
  }

  function scheduleKeywordManagerFit() {
    keywordManagerFitController?.schedule();
  }

  function setTagManagerTab(tab) {
    const nextTab = tab === "library" ? "library" : "study";

    flushManagedTagAutoSave();
    state.tagManagerTab = nextTab;
    state.tagManagerSearch = "";
    state.isCreatingManagedTag = false;

    if (nextTab === "library" && !state.managedTagId && state.availableTags[0]) {
      state.managedTagId = state.availableTags[0].id;
      resetManagedTagScriptureState(state.managedTagId);
      loadManagedTagScriptures(state.managedTagId, { force: true });
      return;
    }

    if (
      nextTab === "library" &&
      state.managedTagId &&
      state.managedTagScripturesTagId !== state.managedTagId
    ) {
      loadManagedTagScriptures(state.managedTagId, { force: true });
      return;
    }

    renderTagManager();
  }

  function updateTagManagerTabUI() {
    if (!els.tagManagerModal) return;

    const panel = els.tagManagerModal.querySelector(".study-modal-panel");
    panel?.classList.toggle("is-study-tags-tab", state.tagManagerTab === "study");
    panel?.classList.toggle("is-tag-library-tab", state.tagManagerTab === "library");

    els.tagManagerModal.querySelectorAll("[data-tag-manager-tab]").forEach((button) => {
      const isSelected = button.dataset.tagManagerTab === state.tagManagerTab;
      button.classList.toggle("is-active", isSelected);
      button.setAttribute("aria-selected", String(isSelected));
      button.setAttribute("tabindex", isSelected ? "0" : "-1");
    });

    scheduleKeywordManagerFit();
  }

  function createTagManagerSearch(placeholder, onInput) {
    const wrap = document.createElement("label");
    wrap.className = "study-tag-manager-search";

    const icon = document.createElement("span");
    icon.className = "study-tag-manager-search-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "⌕";

    const input = document.createElement("input");
    input.type = "search";
    input.placeholder = placeholder;
    input.value = state.tagManagerSearch || "";
    input.setAttribute("aria-label", placeholder);
    input.addEventListener("input", () => {
      state.tagManagerSearch = input.value;
      onInput();
    });

    wrap.append(icon, input);
    return wrap;
  }

  function getFilteredManagedTags() {
    const query = String(state.tagManagerSearch || "").trim().toLowerCase();

    if (!query) {
      return state.availableTags.slice();
    }

    return state.availableTags.filter((tag) =>
      String(tag.name || "").toLowerCase().includes(query)
    );
  }

  function removeTagFromCurrentStudy(tag) {
    if (!tag?.id || !isTagSelected(tag.id)) return;

    state.selectedTags = state.selectedTags.filter((item) => item.id !== tag.id);
    renderSelectedTags();
    renderTagManager();
    markDirty();
    invalidateRelatedScriptures({ refresh: true });
    setStatus(`${tag.name || "Keyword"} removed from this study.`, "success");
  }

  function createStudyTagAssignmentRow(tag) {
    const row = document.createElement("div");
    row.className = "study-tag-assignment-row";

    const swatch = document.createElement("span");
    swatch.className = "study-color-swatch";
    swatch.style.backgroundColor = tag.color || "#dbeafe";

    const text = document.createElement("div");
    text.className = "study-tag-assignment-text";

    const nameLine = document.createElement("div");
    nameLine.className = "study-tag-assignment-name-line";

    const name = document.createElement("strong");
    name.textContent = tag.name || "Keyword";

    const scriptureCount = Math.max(0, Number(tag.scriptureCount) || 0);
    const count = document.createElement("span");
    count.className = "study-manager-row-scripture-count";
    count.textContent = `${scriptureCount} ${scriptureCount === 1 ? "Scripture" : "Scriptures"}`;

    nameLine.append(name, count);
    text.appendChild(nameLine);

    const isAdded = isTagSelected(tag.id);
    const action = document.createElement("button");
    action.type = "button";
    action.className = "study-tag-assignment-action";
    action.classList.toggle("is-added", isAdded);
    action.textContent = isAdded ? "Added ✓" : "Add";
    action.setAttribute(
      "aria-label",
      isAdded
        ? `Remove ${tag.name || "keyword"} from this study`
        : `Add ${tag.name || "keyword"} to this study`
    );
    action.title = isAdded ? "Click to remove from this study" : "Add to this study";
    action.addEventListener("click", () => {
      if (isTagSelected(tag.id)) {
        removeTagFromCurrentStudy(tag);
      } else {
        addTagToCurrentStudy(tag);
      }
    });

    row.append(swatch, text, action);
    return row;
  }

  function renderStudyTagsTab() {
    els.tagManagerList.innerHTML = "";
    els.tagManagerEditor.innerHTML = "";
    els.tagManagerEditor.hidden = true;

    const intro = document.createElement("div");
    intro.className = "study-tag-manager-tab-intro";
    intro.innerHTML = `
      <!-- <p class="study-manager-small-label">Current Study</p> -->
      <h3>Choose the keywords for this study</h3>
      <p>Add or remove keywords here. Keyword names, colors, and Scripture Connections are managed separately in Keyword Library.</p>
    `;

    const search = createTagManagerSearch("Search keywords", renderTagManager);
    const rows = document.createElement("div");
    rows.className = "study-tag-assignment-list";

    const filteredTags = getFilteredManagedTags();

    if (!filteredTags.length) {
      const empty = document.createElement("p");
      empty.className = "study-manager-empty study-tag-manager-empty";
      empty.textContent = state.availableTags.length
        ? "No keywords match your search."
        : "No keywords yet. Create your first keyword in Keyword Library.";
      rows.appendChild(empty);
    } else {
      filteredTags.forEach((tag) => rows.appendChild(createStudyTagAssignmentRow(tag)));
    }

    els.tagManagerList.append(intro, search, rows);
  }

  function renderTagLibraryList() {
    if (!els.tagManagerList || state.tagManagerTab !== "library") return;

    els.tagManagerList.innerHTML = "";

    const header = document.createElement("div");
    header.className = "study-tag-library-list-header";

    const heading = document.createElement("div");
    heading.innerHTML = `
      <h3>Keywords</h3>
    `;

    const newButton = document.createElement("button");
    newButton.type = "button";
    newButton.className = "study-tag-library-new-button";
    newButton.textContent = "+ New Keyword";
    newButton.addEventListener("click", () => {
      flushManagedTagAutoSave();
      state.isCreatingManagedTag = true;
      state.tagManagerSearch = "";
      renderTagManager();
      requestAnimationFrame(() => {
        els.tagManagerEditor?.querySelector("[data-new-tag-name]")?.focus();
      });
    });

    header.append(heading, newButton);
    els.tagManagerList.appendChild(header);
    els.tagManagerList.appendChild(createTagManagerSearch("Search keywords...", renderTagManager));

    const rows = document.createElement("div");
    rows.className = "study-tag-library-rows";

    const filteredTags = getFilteredManagedTags();

    if (!filteredTags.length) {
      const empty = document.createElement("p");
      empty.className = "study-manager-empty study-tag-manager-empty";
      empty.textContent = state.availableTags.length
        ? "No keywords match your search."
        : "No keywords yet. Create your first keyword.";
      rows.appendChild(empty);
    } else {
      filteredTags.forEach((tag) => {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "study-tag-library-row";
        row.classList.toggle(
          "is-selected",
          !state.isCreatingManagedTag && tag.id === state.managedTagId
        );
        row.setAttribute("aria-pressed", String(!state.isCreatingManagedTag && tag.id === state.managedTagId));

        const swatch = document.createElement("span");
        swatch.className = "study-color-swatch";
        swatch.style.backgroundColor = tag.color || "#dbeafe";

        const text = document.createElement("span");
        text.className = "study-tag-library-row-text";

        const name = document.createElement("strong");
        name.textContent = tag.name || "Keyword";

        const scriptureCount = Math.max(0, Number(tag.scriptureCount) || 0);
        const count = document.createElement("small");
        count.textContent = `${scriptureCount} ${scriptureCount === 1 ? "Scripture" : "Scriptures"}`;

        text.append(name, count);

        const arrow = document.createElement("span");
        arrow.className = "study-tag-library-row-arrow";
        arrow.setAttribute("aria-hidden", "true");
        arrow.textContent = "›";

        row.append(swatch, text, arrow);
        row.addEventListener("click", () => {
          flushManagedTagAutoSave();
          state.isCreatingManagedTag = false;
          selectManagedTag(tag.id);
        });
        rows.appendChild(row);
      });
    }

    els.tagManagerList.appendChild(rows);
  }

  function setManagedTagAutoSaveStatus(element, message, type = "") {
    if (!element) return;

    element.textContent = message || "";
    element.hidden = !message;
    element.classList.toggle("is-saving", type === "saving");
    element.classList.toggle("is-saved", type === "saved");
    element.classList.toggle("is-error", type === "error");
    element.setAttribute("role", type === "error" ? "alert" : "status");
  }

  function performManagedTagAutoSave(tag, nameInput, getColor, statusElement) {
    if (!tag?.id || !nameInput) return Promise.resolve();

    if (state.managedTagConflictId === tag.id) {
      setManagedTagAutoSaveStatus(
        statusElement,
        "Conflict - refresh to load the newer Keyword.",
        "error"
      );
      return Promise.resolve();
    }

    const name = normalizeName(nameInput.value);
    const color = normalizeColorValue(getColor?.()) || tag.color || "#dbeafe";

    if (!name) {
      setManagedTagAutoSaveStatus(statusElement, "Keyword name cannot be empty.", "error");
      nameInput.focus();
      return Promise.resolve();
    }

    const current = state.availableTags.find((item) => item.id === tag.id) || tag;

    if (
      normalizeName(current.name) === name &&
      String(current.color || "").toLowerCase() === String(color).toLowerCase()
    ) {
      setManagedTagAutoSaveStatus(statusElement, "Saved", "saved");
      return Promise.resolve();
    }

    setManagedTagAutoSaveStatus(statusElement, "Saving...", "saving");

    managedTagAutoSaveQueue = managedTagAutoSaveQueue
      .then(async () => {
        const latest = state.availableTags.find((item) => item.id === tag.id) || current;
        const result = await fetchJson(`/api/study-tags/${encodeURIComponent(tag.id)}`, {
          method: "PUT",
          body: JSON.stringify({
            name,
            color,
            sortOrder: latest.sortOrder || 0,
            expectedVersion: getExpectedVersion(latest.version)
          })
        });

        const updated = {
          ...result.tag,
          scriptureCount: Math.max(0, Number(latest.scriptureCount) || 0)
        };

        updateSelectedTagReferences(updated);
        invalidateRelatedScriptures({ refresh: true });
        sortByOrderAndName(state.availableTags);
        renderTagOptions();
        renderSelectedTags();
        renderStudyList();
        renderTagLibraryList();
        publishKeywordDataChanged();
        setManagedTagAutoSaveStatus(statusElement, "Saved", "saved");

        updateKeywordRefreshNotice();

        window.setTimeout(() => {
          if (statusElement?.isConnected && statusElement.textContent === "Saved") {
            setManagedTagAutoSaveStatus(statusElement, "", "");
          }
          updateKeywordRefreshNotice();
        }, 1400);
      })
      .catch((error) => {
        setManagedTagAutoSaveStatus(
          statusElement,
          error?.message || "Could not save keyword changes.",
          "error"
        );
        if (showStudyDataConflict(error, "Keyword")) {
          state.managedTagConflictId = tag.id;
        }
      });

    return managedTagAutoSaveQueue;
  }

  function scheduleManagedTagAutoSave(tag, nameInput, getColor, statusElement, immediate = false) {
    managedTagAutoSaveVersion += 1;
    const version = managedTagAutoSaveVersion;

    if (managedTagAutoSaveTimer) {
      clearTimeout(managedTagAutoSaveTimer);
      managedTagAutoSaveTimer = null;
    }

    const run = () => {
      if (version !== managedTagAutoSaveVersion) return;
      managedTagPendingSave = null;
      performManagedTagAutoSave(tag, nameInput, getColor, statusElement);
    };

    managedTagPendingSave = run;

    if (immediate) {
      run();
      return;
    }

    setManagedTagAutoSaveStatus(statusElement, "Saving...", "saving");
    managedTagAutoSaveTimer = window.setTimeout(run, 550);
  }

  function flushManagedTagAutoSave() {
    if (managedTagAutoSaveTimer) {
      clearTimeout(managedTagAutoSaveTimer);
      managedTagAutoSaveTimer = null;
    }

    const pending = managedTagPendingSave;
    managedTagPendingSave = null;

    if (typeof pending === "function") {
      pending();
    }
  }

  async function createManagedTagFromLibrary(nameInput, getColor, button, feedback) {
    const name = properCaseKeywordName(nameInput?.value);
    const color = normalizeColorValue(getColor?.()) || "#dbeafe";

    if (!name) {
      setManagedTagAutoSaveStatus(feedback, "Enter a keyword name.", "error");
      nameInput?.focus();
      return;
    }

    const originalText = button?.textContent || "Create Keyword";
    if (button) {
      button.disabled = true;
      button.textContent = "Creating...";
    }

    try {
      const result = await fetchJson("/api/study-tags", {
        method: "POST",
        body: JSON.stringify({
          name,
          color,
          sortOrder: state.availableTags.length * 10 + 100
        })
      });

      const tag = {
        ...result.tag,
        scriptureCount: Math.max(0, Number(result.tag?.scriptureCount) || 0)
      };
      const index = state.availableTags.findIndex((item) => item.id === tag.id);

      if (index >= 0) {
        state.availableTags[index] = tag;
      } else {
        state.availableTags.push(tag);
      }

      sortByOrderAndName(state.availableTags);
      state.managedTagId = tag.id;
      state.isCreatingManagedTag = false;
      state.tagManagerSearch = "";
      resetManagedTagScriptureState(tag.id);
      renderTagOptions();
      renderSelectedTags();
      renderStudyList();
      renderTagManager();
      publishKeywordDataChanged();
      setStatus("Keyword created.", "success");
      loadManagedTagScriptures(tag.id, { force: true });
    } catch (error) {
      setManagedTagAutoSaveStatus(feedback, error?.message || "Could not create keyword.", "error");
      showDuplicateKeywordNotice(error, name);
      if (button) {
        button.disabled = false;
        button.textContent = originalText;
      }
    }
  }

  function createNewTagLibraryEditor() {
    const editor = document.createElement("div");
    editor.className = "study-tag-library-detail-card study-tag-library-new-card";

    const heading = document.createElement("div");
    heading.className = "study-tag-library-detail-heading";
    heading.innerHTML = `
      <div>
        <p class="study-manager-small-label">New Keyword</p>
        <h3>Create a new keyword</h3>
        <p>Create it here, then manage its Scripture Connections from the same panel.</p>
      </div>
    `;

    const nameLabel = createSmallLabel("Name");
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "study-manager-name-input";
    nameInput.placeholder = "New keyword name";
    nameInput.setAttribute("data-new-tag-name", "true");

    let selectedColor = "#dbeafe";
    const picker = document.createElement("div");
    picker.className = "study-manager-color-picker";

    const renderPicker = () => {
      renderColorPicker(picker, selectedColor, (color) => {
        selectedColor = color;
        renderPicker();
      });
    };
    renderPicker();

    const feedback = document.createElement("p");
    feedback.className = "study-tag-auto-save-status";
    feedback.hidden = true;
    feedback.setAttribute("aria-live", "polite");

    const actions = document.createElement("div");
    actions.className = "study-tag-library-create-actions";

    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "study-secondary-button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
      state.isCreatingManagedTag = false;
      if (!state.managedTagId && state.availableTags[0]) {
        state.managedTagId = state.availableTags[0].id;
      }
      renderTagManager();
      if (state.managedTagId && state.managedTagScripturesTagId !== state.managedTagId) {
        loadManagedTagScriptures(state.managedTagId, { force: true });
      }
    });

    const create = document.createElement("button");
    create.type = "button";
    create.className = "study-primary-button";
    create.textContent = "Create Keyword";
    create.disabled = true;

    nameInput.addEventListener("input", () => {
      create.disabled = !normalizeName(nameInput.value);
      setManagedTagAutoSaveStatus(feedback, "", "");
    });
    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !create.disabled) {
        event.preventDefault();
        create.click();
      }
    });
    create.addEventListener("click", () =>
      createManagedTagFromLibrary(nameInput, () => selectedColor, create, feedback)
    );

    actions.append(cancel, create);
    editor.append(
      heading,
      nameLabel,
      nameInput,
      createSmallLabel("Color"),
      picker,
      feedback,
      actions
    );
    return editor;
  }

  function createTagLibraryEditor(tag) {
    const editor = document.createElement("div");
    editor.className = "study-tag-library-detail-card";

    const heading = document.createElement("div");
    heading.className = "study-tag-library-detail-heading";

    const title = document.createElement("div");
    const eyebrow = document.createElement("p");
    eyebrow.className = "study-manager-small-label";
    eyebrow.textContent = "Selected Keyword";

    const headline = document.createElement("h3");
    headline.textContent = tag.name || "Keyword";

    const helper = document.createElement("p");
    helper.textContent = "Name and color save automatically.";

    title.append(eyebrow, headline, helper);

    const overflow = document.createElement("details");
    overflow.className = "study-tag-overflow";

    const summary = document.createElement("summary");
    summary.setAttribute("aria-label", `More actions for ${tag.name || "keyword"}`);
    summary.title = "More actions";
    summary.textContent = "•••";

    const menu = document.createElement("div");
    menu.className = "study-tag-overflow-menu";

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "study-tag-overflow-delete";
    deleteButton.textContent = "Delete keyword";
    deleteButton.addEventListener("click", () => deleteTag(tag));

    menu.appendChild(deleteButton);
    overflow.append(summary, menu);
    heading.append(title, overflow);

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "study-manager-name-input";
    nameInput.value = tag.name || "";
    nameInput.setAttribute("aria-label", "Keyword name");

    let selectedColor = normalizeColorValue(tag.color) || "#dbeafe";
    const picker = document.createElement("div");
    picker.className = "study-manager-color-picker";

    const saveStatus = document.createElement("p");
    saveStatus.className = "study-tag-auto-save-status";
    saveStatus.hidden = true;
    saveStatus.setAttribute("aria-live", "polite");

    const renderPicker = () => {
      renderColorPicker(picker, selectedColor, (color) => {
        selectedColor = color;
        renderPicker();
        scheduleManagedTagAutoSave(tag, nameInput, () => selectedColor, saveStatus, true);
      });
    };
    renderPicker();

    nameInput.addEventListener("input", () => {
      headline.textContent = normalizeName(nameInput.value) || "Keyword";
      scheduleManagedTagAutoSave(tag, nameInput, () => selectedColor, saveStatus, false);
      updateKeywordRefreshNotice();
    });
    nameInput.addEventListener("blur", () => {
      flushManagedTagAutoSave();
      updateKeywordRefreshNotice();
    });
    nameInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        flushManagedTagAutoSave();
        nameInput.blur();
      }
    });

    const basics = document.createElement("section");
    basics.className = "study-tag-library-basics";
    basics.append(
      createSmallLabel("Name"),
      nameInput,
      createSmallLabel("Color"),
      picker,
      saveStatus
    );

    const divider = document.createElement("hr");
    divider.className = "tag-scripture-divider";

    editor.append(heading, basics, divider, createTagScriptureConnections(tag));
    return editor;
  }

  function renderTagLibraryTab() {
    if (!state.managedTagId && state.availableTags[0] && !state.isCreatingManagedTag) {
      state.managedTagId = state.availableTags[0].id;
      resetManagedTagScriptureState(state.managedTagId);
    }

    renderTagLibraryList();
    els.tagManagerEditor.innerHTML = "";
    els.tagManagerEditor.hidden = false;

    if (state.isCreatingManagedTag || !state.availableTags.length) {
      state.isCreatingManagedTag = true;
      els.tagManagerEditor.appendChild(createNewTagLibraryEditor());
      return;
    }

    const selected = getManagedTag();

    if (!selected) {
      const empty = document.createElement("div");
      empty.className = "study-tag-library-detail-card study-manager-empty-editor";
      empty.innerHTML = `
        <p class="study-manager-small-label">Keyword Library</p>
        <h3>Select a keyword</h3>
        <p>Choose a keyword from the list to manage its name, color, and Scripture Connections.</p>
      `;
      els.tagManagerEditor.appendChild(empty);
      return;
    }

    els.tagManagerEditor.appendChild(createTagLibraryEditor(selected));
  }

  function renderTagManager() {
    if (!els.tagManagerList || !els.tagManagerEditor) return;

    ensureTagManagerShell();
    updateKeywordRefreshNotice();

    if (state.managedTagId && !getManagedTag()) {
      state.managedTagId = "";
      resetManagedTagScriptureState();
    }

    updateTagManagerTabUI();

    if (state.tagManagerTab === "library") {
      renderTagLibraryTab();
      scheduleKeywordManagerFit();
      return;
    }

    renderStudyTagsTab();
  }

  function isCategoryOperationCurrent(owner, generation) {
    return Boolean(owner && owner === authorizedStudyOwnerId && generation === studyOwnerGeneration && hasCurrentStudyOwnerAuthorization());
  }

  async function addCategory() {
    const owner = authorizedStudyOwnerId, ownerGeneration = studyOwnerGeneration;
    if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;
    const name =
      normalizeName(
        els.newCategoryName.value
      );

    if (!name) {
      els.newCategoryName.focus();
      return;
    }

    try {
      const userId =
        await getTrustedStudyUserId();
      if (!isCategoryOperationCurrent(owner, ownerGeneration) || userId !== owner) return;

      if (
        userId &&
        window.UserData
          ?.queueStudyCategoryCreateForSync
      ) {
        const result =
          await window.UserData
            .queueStudyCategoryCreateForSync(
              userId,
              {
                name,
                sortOrder:
                  state.categories.length *
                    10 +
                  100
              }
            );
        if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;

        const category =
          result?.category?.category;

        if (!category?.id) {
          throw new Error(
            "The Category was saved locally but could not be displayed."
          );
        }

        const index =
          state.categories.findIndex(
            (item) =>
              item.id === category.id
          );

        if (index >= 0) {
          state.categories[index] =
            category;
        } else {
          state.categories.push(
            category
          );
        }

        sortByOrderAndName(
          state.categories
        );

        state.managedCategoryId =
          category.id;

        if (normalizeName(els.newCategoryName.value) === name) els.newCategoryName.value = "";

        renderCategoryDropdown();
        renderCategoryManager();
        renderStudyList();

        setStatus(
          navigator.onLine
            ? "Category saved on this device and is syncing."
            : "Category saved offline. It will sync when this device reconnects.",
          "success"
        );
        return;
      }

      const result =
        await fetchJson(
          "/api/study-categories",
          {
            method: "POST",
            body: JSON.stringify({
              name,
              sortOrder:
                state.categories.length *
                  10 +
                100
            })
          }
        );
      if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;

      const category =
        result.category;

      const index =
        state.categories.findIndex(
          (item) =>
            item.id === category.id
        );

      if (index >= 0) {
        state.categories[index] =
          category;
      } else {
        state.categories.push(
          category
        );
      }

      sortByOrderAndName(
        state.categories
      );

      state.managedCategoryId =
        category.id;

      if (normalizeName(els.newCategoryName.value) === name) els.newCategoryName.value = "";

      renderCategoryDropdown();
      renderCategoryManager();
      renderStudyList();
      setStatus(
        "Category saved.",
        "success"
      );
    } catch (error) {
      if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;
      setStatus(
        error.message,
        "error"
      );
    }
  }

  async function addManagedTag() {
    const name = properCaseKeywordName(els.newTagName.value);
    const selectedColor = normalizeColorValue(state.newTagColor);
    const color = selectedColor || "#dbeafe";

    if (!name) {
      els.newTagName.focus();
      return;
    }

    try {
      const result = await fetchJson("/api/study-tags", {
        method: "POST",
        body: JSON.stringify({ name, color, sortOrder: state.availableTags.length * 10 + 100 })
      });

      const tag = result.tag;
      const index = state.availableTags.findIndex((item) => item.id === tag.id);

      if (index >= 0) {
        state.availableTags[index] = tag;
      } else {
        state.availableTags.push(tag);
      }

      sortByOrderAndName(state.availableTags);
      state.managedTagId = tag.id;
      resetManagedTagScriptureState(tag.id);
      els.newTagName.value = "";
      state.newTagColor = "";
      hideTagCustomColorInput();
      renderAddTagColorPicker();
      renderTagOptions();
      renderTagManager();
      renderSelectedTags();
      renderStudyList();
      publishKeywordDataChanged();
      setStatus("Keyword saved.", "success");
    } catch (error) {
      setStatus(error.message, "error");
      showDuplicateKeywordNotice(error, name);
    }
  }

  async function updateCategory(
    category,
    rawName
  ) {
    const ownerGeneration = studyOwnerGeneration;
    const owner = authorizedStudyOwnerId;
    if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;
    if (!category || !category.id) {
      return;
    }

    const name =
      normalizeName(rawName);

    if (!name) return;

    try {
      const userId =
        await getTrustedStudyUserId();
      if (!isCategoryOperationCurrent(owner, ownerGeneration) || userId !== owner) return;

      if (
        userId &&
        window.UserData
          ?.queueStudyCategoryUpdateForSync
      ) {
        const result =
          await window.UserData
            .queueStudyCategoryUpdateForSync(
              userId,
              {
                id: category.id,
                name,
                sortOrder:
                  category.sortOrder || 0
              }
            );

        if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;

        const updated =
          result?.category?.category;

        if (!updated?.id) {
          throw new Error(
            "The Category was saved locally but could not be displayed."
          );
        }

        const recordIndex = state.categorySyncRecords.findIndex((record) =>
          String(record?.categoryId || "") === String(updated.id)
        );
        if (recordIndex >= 0) state.categorySyncRecords[recordIndex] = result.category;
        else state.categorySyncRecords.push(result.category);

        const index =
          state.categories.findIndex(
            (item) =>
              item.id === updated.id
          );

        if (index >= 0) {
          state.categories[index] =
            updated;
        }

        updateSelectedCategoryReferences(
          updated
        );

        sortByOrderAndName(
          state.categories
        );

        renderCategoryDropdown();
        renderCategoryManager();
        renderStudyList();

        setStatus(
          result?.recoveryRequired
            ? "Category edit saved on this device only. Recovery is required before it can synchronize."
            : navigator.onLine
              ? "Category changes saved on this device and are syncing."
              : "Category changes saved offline. They will sync when this device reconnects.",
          result?.recoveryRequired ? "warning" : "success"
        );
        return;
      }

      const result =
        await fetchJson(
          `/api/study-categories/${encodeURIComponent(category.id)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              name,
              sortOrder:
                category.sortOrder || 0,
              expectedVersion:
                getExpectedVersion(
                  category.version
                )
            })
          }
        );
      if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;

      const updated =
        result.category;

      const index =
        state.categories.findIndex(
          (item) =>
            item.id === updated.id
        );

      if (index >= 0) {
        state.categories[index] =
          updated;
      }

      updateSelectedCategoryReferences(
        updated
      );

      sortByOrderAndName(
        state.categories
      );

      renderCategoryDropdown();
      renderCategoryManager();
      renderStudyList();
      setStatus(
        "Category updated.",
        "success"
      );
    } catch (error) {
      if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;
      setStatus(
        error.message,
        "error"
      );
      showStudyDataConflict(
        error,
        "Category"
      );
    }
  }

  async function updateTag(tag, rawName, rawColor) {
    if (!tag || !tag.id) return;

    const name = normalizeName(rawName);
    const color = normalizeColorValue(rawColor) || tag.color || "#dbeafe";

    if (!name) return;

    setStatus("Saving keyword changes...");

    try {
      const result = await fetchJson(`/api/study-tags/${encodeURIComponent(tag.id)}`, {
        method: "PUT",
        body: JSON.stringify({
          name,
          color,
          sortOrder: tag.sortOrder || 0,
          expectedVersion: getExpectedVersion(tag.version)
        })
      });

      const updated = {
        ...result.tag,
        scriptureCount: Math.max(0, Number(tag.scriptureCount) || 0)
      };
      updateSelectedTagReferences(updated);
      invalidateRelatedScriptures({ refresh: true });
      sortByOrderAndName(state.availableTags);
      renderTagOptions();
      renderTagManager();
      renderSelectedTags();
      renderStudyList();
      publishKeywordDataChanged();
      setStatus("Keyword updated.", "success");
    } catch (error) {
      setStatus(error.message, "error");
      showStudyDataConflict(error, "Keyword");
      showDuplicateKeywordNotice(error, name);
    }
  }

  async function deleteCategory(
    category
  ) {
    const owner = authorizedStudyOwnerId, ownerGeneration = studyOwnerGeneration;
    if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;
    if (!category || !category.id) {
      return;
    }

    if (
      !confirm(
        `Delete category ${category.name}? Studies using it will no longer have a category.`
      )
    ) {
      return;
    }

    try {
      const userId =
        await getTrustedStudyUserId();
      if (!isCategoryOperationCurrent(owner, ownerGeneration) || userId !== owner) return;

      if (
        userId &&
        window.UserData
          ?.queueStudyCategoryDeleteForSync
      ) {
        await window.UserData
          .queueStudyCategoryDeleteForSync(
            userId,
            category.id
          );
        if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;

        state.categories =
          state.categories.filter(
            (item) =>
              item.id !== category.id
          );

        if (
          state.filter === category.id
        ) {
          state.filter = "all";
        }

        if (
          els.category.value ===
          category.id
        ) {
          els.category.value =
            state.categories[0]?.id ||
            "";
        }

        renderCategoryDropdown();
        renderCategoryManager();
        renderStudyList();

        setStatus(
          navigator.onLine
            ? "Category deletion saved on this device and is syncing."
            : "Category deleted on this device. The deletion will sync when this device reconnects.",
          "success"
        );
        return;
      }

      await fetchJson(
        withExpectedVersion(
          `/api/study-categories/${encodeURIComponent(category.id)}`,
          category.version
        ),
        {
          method: "DELETE"
        }
      );
      if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;

      state.categories =
        state.categories.filter(
          (item) =>
            item.id !== category.id
        );

      if (
        state.filter === category.id
      ) {
        state.filter = "all";
      }

      if (
        els.category.value ===
        category.id
      ) {
        els.category.value =
          state.categories[0]?.id ||
          "";
      }

      state.studies =
        state.studies.map(
          (study) => {
            if (
              study.categoryId !==
              category.id
            ) {
              return study;
            }

            return {
              ...study,
              categoryId: null,
              category: null,
              version:
                (Number(
                  study.version
                ) || 1) + 1
            };
          }
        );

      renderCategoryDropdown();
      renderCategoryManager();
      renderStudyList();
      setStatus(
        "Category deleted.",
        "success"
      );
    } catch (error) {
      if (!isCategoryOperationCurrent(owner, ownerGeneration)) return;
      setStatus(
        error.message,
        "error"
      );
      showStudyDataConflict(
        error,
        "Category"
      );
    }
  }

  async function deleteTag(tag) {
    if (!tag || !tag.id) return;

    if (!confirm(`Delete "${tag.name}"? This removes the keyword, its Scripture Connections, and the keyword from studies where it is used.`)) {
      return;
    }

    try {
      await fetchJson(
        withExpectedVersion(`/api/study-tags/${encodeURIComponent(tag.id)}`, tag.version),
        { method: "DELETE" }
      );

      state.availableTags = state.availableTags.filter((item) => item.id !== tag.id);
      state.selectedTags = state.selectedTags.filter((item) => item.id !== tag.id);
      invalidateRelatedScriptures({ refresh: true });

      if (state.managedTagId === tag.id) {
        state.managedTagId = state.availableTags[0]?.id || "";
        resetManagedTagScriptureState(state.managedTagId);
      }

      state.studies = state.studies.map((study) => ({
        ...study,
        tags: Array.isArray(study.tags) ? study.tags.filter((item) => item.id !== tag.id) : []
      }));

      renderTagOptions();
      renderTagManager();
      renderSelectedTags();
      renderStudyList();

      if (state.tagManagerTab === "library" && state.managedTagId) {
        loadManagedTagScriptures(state.managedTagId, { force: true });
      }

      publishKeywordDataChanged();
      setStatus("Keyword deleted.", "success");
    } catch (error) {
      setStatus(error.message, "error");
      showStudyDataConflict(error, "Keyword");
    }
  }

  function bindOpenPassageButton() {
    document.querySelectorAll("[data-open-passage]").forEach((button) => {
      button.addEventListener("click", () => {
        if (window.BibleSelector && typeof window.BibleSelector.open === "function") {
          window.BibleSelector.open();
          return;
        }
  
        const modal = document.getElementById("bible-selector-modal");
        if (modal) {
          modal.hidden = false;
          modal.classList.add("open");
        }
      });
    });
  }
  
  function bindEvents() {
    window.addEventListener("user-offline-db-availability", (event) => {
      const availability = event.detail?.status;
      if (!["upgrade-pending", "upgrade-blocked", "incompatible", "unavailable", "write-failed"].includes(availability)) return;
      if (!state.hasUnsavedChanges || !els.saveState?.parentElement) return;
      const snapshotOwner = String(state.loadedStudyUserId || "");
      if (snapshotOwner && hasCurrentStudyOwnerAuthorization()) {
        const context = String(state.activeStudyId || state.localDraftKey || "new-study");
        try {
          const data = { study: collectStudyData(), studyId: state.activeStudyId || "", baseVersion: state.activeStudyVersion,
            quillDelta: state.quill?.getContents?.() || null };
          if (window.UserOfflineDB.preserveEmergencySnapshot({ owner: snapshotOwner, editor: "study-desk", context,
            sequence: studyEmergencySequence, data })) pendingStudyEmergencies.set(JSON.stringify([snapshotOwner, context]), { owner: snapshotOwner, context, sequence: studyEmergencySequence });
        } catch (error) { console.error("Could not retain the unsaved Study in memory:", error?.name || "Error"); }
      }
      setSaveState("Local storage unavailable. Unsaved work is only in this window.");
      let button = document.getElementById("study-emergency-export");
      if (!button) {
        button = document.createElement("button"); button.id = "study-emergency-export";
        button.type = "button"; button.textContent = "Export current Study";
        els.saveState.parentElement.appendChild(button);
      }
      button.onclick = async () => {
        const owner = String(state.loadedStudyUserId || ""), generation = studyOwnerGeneration, editorGeneration = state.editorGeneration, editSequence = studyEmergencySequence;
        try {
          await window.UserOfflineDB.exportEmergencySnapshot({ owner, editor: "study-desk",
            authorized: () => Boolean(owner && generation === studyOwnerGeneration && editorGeneration === state.editorGeneration && editSequence === studyEmergencySequence && hasCurrentStudyOwnerAuthorization()),
            snapshot: () => ({ study: collectStudyData(), quillDelta: state.quill?.getContents?.() || null }) });
          if (generation === studyOwnerGeneration && hasCurrentStudyOwnerAuthorization()) setSaveState("Export requested. Verify the file before leaving; import is not yet verified.");
        } catch (error) { if (generation === studyOwnerGeneration && hasCurrentStudyOwnerAuthorization()) setSaveState(error.message || "Export failed. Keep this window open."); }
      };
    });
    window.addEventListener("beforeunload", (event) => {
      if (!state.hasUnsavedChanges && !pendingStudyEmergencies.size && !pendingCategoryEmergencies.size) {
        return;
      }
    
      event.preventDefault();
      event.returnValue = "";
    });

    els.newButton.addEventListener("click", () => {
      if (!confirmDiscardUnsavedChanges()) {
        return;
      }
    
      applyStudyToForm(getEmptyStudy());
      renderStudyList();
      els.title.focus();
    });

    els.saveButton.addEventListener("click", saveStudy);
    els.deleteButton.addEventListener("click", deleteStudy);
    els.previewButton.addEventListener("click", switchToPreview);
    els.editButton.addEventListener("click", switchToEdit);

    if (els.addTag) {
      els.addTag.textContent = "Add to Study";
    }

    els.addTag.addEventListener("click", addTag);
    els.addScripture.addEventListener("click", addLinkedScripture);
    
    els.scriptureReference.addEventListener("input", () => {
      updateAddScriptureButtonState();
      setReferencedScriptureFeedback("", "");
      updateReferencedScriptureRefreshNotice();
    });
    
    els.scriptureReference.addEventListener("blur", () => {
      const validation = validateScriptureReferenceList(els.scriptureReference.value);
      els.scriptureReference.value = validation.reference;
      updateAddScriptureButtonState();

      if (normalizeName(els.scriptureReference.value) && !validation.valid) {
        setReferencedScriptureFeedback(validation.message, "error");
      }

      updateReferencedScriptureRefreshNotice();
    });

    els.scriptureNote.addEventListener("input", updateReferencedScriptureRefreshNotice);
    els.scriptureNote.addEventListener("blur", updateReferencedScriptureRefreshNotice);
    
    updateAddScriptureButtonState();
    
    els.closeCategoryManager.addEventListener("click", closeCategoryManager);
    els.addCategory.addEventListener("click", addCategory);
    els.manageTags.addEventListener("click", openTagManager);
    els.closeTagManager.addEventListener("click", closeTagManager);
    els.addManagedTag.addEventListener("click", addManagedTag);

    els.search.addEventListener("input", renderStudyList);

    els.category.addEventListener("change", () => {
      if (els.category.value === MANAGE_CATEGORY_VALUE) {
        openCategoryManager();
        els.category.value = state.lastCategoryId || state.categories[0]?.id || "";
        return;
      }

      state.lastCategoryId = els.category.value;
      markDirty();
    });

    els.tagInput.addEventListener("input", updateAddTagButtonState);
    updateAddTagButtonState();

    els.tagInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addTag();
      }
    });

    els.newCategoryName.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addCategory();
      }
    });

    els.newTagName.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addManagedTag();
      }
    });

    els.scriptureReference.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addLinkedScripture();
      }
    });

    els.filterTabs.addEventListener("click", (event) => {
      const button = event.target.closest("[data-study-filter]");
      if (!button) return;

      state.filter = button.dataset.studyFilter || "all";
      renderFilterTabs();
      renderStudyList();
    });

    els.categoryModal.addEventListener("click", (event) => {
      if (event.target === els.categoryModal) {
        closeCategoryManager();
      }
    });

    els.tagManagerModal.addEventListener("click", (event) => {
      if (event.target === els.tagManagerModal) {
        closeTagManager();
      }
    });

    document.addEventListener("click", (event) => {
      const popup = document.getElementById("study-scripture-popup");

      if (!popup || popup.hidden) return;

      if (
        event.target.closest?.(".study-scripture-popup") ||
        event.target.closest?.(".study-reference-link")
      ) {
        return;
      }

      closeScripturePreviewPopup();
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;

      closeScripturePreviewPopup();

      if (!els.categoryModal.hidden) {
        closeCategoryManager();
      }

      if (!els.tagManagerModal.hidden) {
        closeTagManager();
      }
    });

    [els.title, els.speaker, els.location, els.date].forEach((field) => {
      field.addEventListener("input", () => {
        els.editorTitle.textContent = els.title.value.trim() || "Untitled Study";
        markDirty();
      });
    });
  }

  function registerQuillDivider() {
    if (!window.Quill) return;

    // Avoid registering the same blot more than once if this script is re-run.
    if (Quill.imports && Quill.imports["formats/divider"]) {
      return;
    }

    const BlockEmbed = Quill.import("blots/block/embed");

    class DividerBlot extends BlockEmbed {}

    DividerBlot.blotName = "divider";
    DividerBlot.tagName = "HR";
    DividerBlot.className = "study-divider";

    Quill.register(DividerBlot);
  }

  function insertQuillDivider() {
    if (!state.quill) return;

    const range = state.quill.getSelection(true);
    const index = range ? range.index : Math.max(0, state.quill.getLength() - 1);

    // A block embed needs its own line. Insert a newline first, then the divider.
    state.quill.insertText(index, "\n", Quill.sources.USER);
    state.quill.insertEmbed(index + 1, "divider", true, Quill.sources.USER);
    state.quill.setSelection(index + 2, 0, Quill.sources.SILENT);
    state.quill.focus();
  }

  function closeStudyToolbarMenus() {
    const menuIds = ["study-format-menu", "study-more-menu"];

    menuIds.forEach((menuId) => {
      const menu = byId(menuId);
      if (menu) menu.hidden = true;
    });

    ["study-format-toggle", "study-more-toggle"].forEach((toggleId) => {
      const toggle = byId(toggleId);
      if (toggle) toggle.setAttribute("aria-expanded", "false");
    });
  }

  function toggleStudyToolbarMenu(toggleId, menuId) {
    const toggle = byId(toggleId);
    const menu = byId(menuId);
    if (!toggle || !menu) return;

    const shouldOpen = menu.hidden;
    closeStudyToolbarMenus();

    if (shouldOpen) {
      menu.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
    }
  }

  function restoreQuillSelection() {
    if (!state.quill) return null;

    let range = state.quill.getSelection();
    if (!range && lastQuillSelection) {
      const maxIndex = Math.max(0, state.quill.getLength() - 1);
      const index = Math.min(lastQuillSelection.index, maxIndex);
      const maxLength = Math.max(0, state.quill.getLength() - index - 1);
      const length = Math.min(lastQuillSelection.length || 0, maxLength);
      range = { index, length };
      state.quill.setSelection(index, length, Quill.sources.SILENT);
    }

    if (!range) {
      const index = Math.max(0, state.quill.getLength() - 1);
      range = { index, length: 0 };
      state.quill.setSelection(index, 0, Quill.sources.SILENT);
    }

    return range;
  }

  function applyStudyBlockFormat(value) {
    if (!state.quill) return;
    restoreQuillSelection();

    const headerValue = value === "paragraph" ? false : Number(value);
    state.quill.format("header", headerValue, Quill.sources.USER);
    state.quill.focus();
    closeStudyToolbarMenus();
    updateStudyFormatMenuState();
    scheduleStudyToolbarFit();
  }

  function applyStudySizeFormat(value) {
    if (!state.quill) return;
    restoreQuillSelection();

    const sizeValue = value === "normal" ? false : value;
    state.quill.format("size", sizeValue, Quill.sources.USER);
    state.quill.focus();
    closeStudyToolbarMenus();
    updateStudyFormatMenuState();
    scheduleStudyToolbarFit();
  }

  function triggerStudyQuillControl(controlName) {
    if (!state.quill) return;

    const selectorMap = {
      "ordered-list": '.ql-list[value="ordered"]',
      blockquote: ".ql-blockquote",
      divider: ".ql-divider",
      link: ".ql-link",
      clean: ".ql-clean"
    };

    const toolbar = byId("study-quill-toolbar");
    const selector = selectorMap[controlName];
    const control = toolbar && selector ? toolbar.querySelector(selector) : null;
    if (!control) return;

    closeStudyToolbarMenus();
    restoreQuillSelection();
    control.click();
    scheduleStudyToolbarFit();
  }

  function updateStudyFormatMenuState() {
    if (!state.quill) return;

    const range = state.quill.getSelection() || lastQuillSelection;
    if (!range) return;

    const format = state.quill.getFormat(range.index, range.length || 0);
    const activeBlock = format.header ? String(format.header) : "paragraph";
    const activeSize = format.size || "normal";

    document.querySelectorAll("[data-study-block-format]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.studyBlockFormat === activeBlock);
    });

    document.querySelectorAll("[data-study-size-format]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.studySizeFormat === activeSize);
    });
  }

  function setStudyToolbarFitMode(mode) {
    const toolbar = byId("study-quill-toolbar");
    if (!toolbar) return;

    const previousMode = toolbar.dataset.fitMode || "full";
    toolbar.dataset.fitMode = mode;
    toolbar.classList.toggle("is-format-compact", mode === "format" || mode === "more");
    toolbar.classList.toggle("is-more-compact", mode === "more");

    if (previousMode !== mode) {
      closeStudyToolbarMenus();
      toolbar.querySelectorAll(".ql-picker.ql-expanded").forEach((picker) => {
        picker.classList.remove("ql-expanded");
      });
    }
  }

  function measureStudyToolbarRequiredWidth(toolbar) {
    if (!toolbar) return 0;

    const toolbarStyle = window.getComputedStyle(toolbar);
    let requiredWidth =
      (parseFloat(toolbarStyle.paddingLeft) || 0) +
      (parseFloat(toolbarStyle.paddingRight) || 0);

    Array.from(toolbar.children).forEach((child) => {
      const childStyle = window.getComputedStyle(child);
      if (childStyle.display === "none" || childStyle.position === "absolute") return;

      const rect = child.getBoundingClientRect();
      requiredWidth +=
        rect.width +
        (parseFloat(childStyle.marginLeft) || 0) +
        (parseFloat(childStyle.marginRight) || 0);
    });

    return Math.ceil(requiredWidth);
  }

  function scheduleStudyToolbarFit() {
    studyToolbarFitController?.schedule();
  }

  function initResponsiveStudyToolbar() {
    const toolbar = byId("study-quill-toolbar");
    const writingCard = toolbar?.closest(".study-writing-card");
    const formatToggle = byId("study-format-toggle");
    const moreToggle = byId("study-more-toggle");
    const formatMenu = byId("study-format-menu");
    const moreMenu = byId("study-more-menu");

    if (!toolbar || !writingCard || !formatToggle || !moreToggle || !formatMenu || !moreMenu) {
      return;
    }

    formatToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleStudyToolbarMenu("study-format-toggle", "study-format-menu");
    });

    moreToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleStudyToolbarMenu("study-more-toggle", "study-more-menu");
    });

    [formatMenu, moreMenu].forEach((menu) => {
      menu.addEventListener("mousedown", (event) => {
        if (event.target.closest("button")) event.preventDefault();
      });

      menu.addEventListener("click", (event) => {
        event.stopPropagation();
      });
    });

    formatMenu.addEventListener("click", (event) => {
      const blockButton = event.target.closest("[data-study-block-format]");
      if (blockButton) {
        applyStudyBlockFormat(blockButton.dataset.studyBlockFormat);
        return;
      }

      const sizeButton = event.target.closest("[data-study-size-format]");
      if (sizeButton) {
        applyStudySizeFormat(sizeButton.dataset.studySizeFormat);
      }
    });

    moreMenu.addEventListener("click", (event) => {
      const button = event.target.closest("[data-study-quill-control]");
      if (!button) return;
      triggerStudyQuillControl(button.dataset.studyQuillControl);
    });

    document.addEventListener("click", (event) => {
      if (!event.target.closest("#study-quill-toolbar")) {
        closeStudyToolbarMenus();
      }
    });

    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeStudyToolbarMenus();
    });

    studyToolbarFitController?.destroy();
    studyToolbarFitController = createResponsiveFitController({
      measureElement: toolbar,
      observeElement: writingCard,
      modes: ["full", "format", "more"],
      applyMode: setStudyToolbarFitMode,
      isEnabled: () => Boolean(state.quill && !state.isPreview && toolbar.clientWidth > 0),
      getRequiredWidth: measureStudyToolbarRequiredWidth,
      fitMargin: STUDY_TOOLBAR_FIT_MARGIN,
      restoreMargin: STUDY_TOOLBAR_RESTORE_MARGIN
    });

    if (document.fonts?.ready) {
      document.fonts.ready.then(scheduleStudyToolbarFit).catch(() => {});
    }

    updateStudyFormatMenuState();
    scheduleStudyToolbarFit();
  }

  function exitStudyBlockquoteAtEnd(range, context) {
    if (!state.quill || !context?.format?.blockquote) {
      return true;
    }

    const [line, offset] = state.quill.getLine(range.index);
    if (!line) return true;

    const lineLength = Math.max(1, Number(line.length?.()) || 1);
    const atLineEnd = offset >= lineLength - 1;

    if (!atLineEnd) {
      return true;
    }

    const nextIndex = Math.min(range.index + 1, Math.max(0, state.quill.getLength() - 1));
    const [nextLine] = state.quill.getLine(nextIndex);

    if (nextLine && nextLine !== line) {
      const nextFormat = state.quill.getFormat(nextIndex, 1);
      if (nextFormat?.blockquote) {
        return true;
      }
    }

    if (range.length) {
      state.quill.deleteText(range.index, range.length, Quill.sources.USER);
    }

    state.quill.insertText(range.index, "\n", Quill.sources.USER);
    state.quill.formatLine(range.index + 1, 1, "blockquote", false, Quill.sources.USER);
    state.quill.setSelection(range.index + 1, 0, Quill.sources.SILENT);
    return false;
  }

  function initQuill() {
    registerQuillDivider();

    state.quill = new Quill("#study-editor", {
      theme: "snow",
      modules: {
        toolbar: "#study-quill-toolbar",
        keyboard: {
          bindings: {
            exitBlockquoteAtEnd: {
              key: "Enter",
              shiftKey: false,
              format: ["blockquote"],
              handler: exitStudyBlockquoteAtEnd
            }
          }
        }
      },
      placeholder: "Write your notes, insights, outline, sermon, lesson, or reflection here..."
    });

    const toolbar = state.quill.getModule("toolbar");
    if (toolbar) {
      toolbar.addHandler("divider", insertQuillDivider);
    }

    state.quill.on("selection-change", (range) => {
      if (range) {
        lastQuillSelection = { index: range.index, length: range.length || 0 };
      }
      updateStudyFormatMenuState();
      scheduleStudyToolbarFit();
    });

    state.quill.on("text-change", () => {
      updateWordCount();
      updateStudyFormatMenuState();
      scheduleStudyToolbarFit();

      if (!state.isApplying) {
        markDirty();
      }
    });

    initResponsiveStudyToolbar();
  }

  window.addEventListener("resize", () => {
    scheduleStudyToolbarFit();

    if (activeScripturePopupAnchor) {
      positionScripturePreviewPopup(activeScripturePopupAnchor);
    }
  });

  window.addEventListener(
    "scroll",
    () => {
      if (activeScripturePopupAnchor) {
        positionScripturePreviewPopup(activeScripturePopupAnchor);
      }
    },
    true
  );

  document.addEventListener("DOMContentLoaded", () => {
    cacheElements();
    ensureStudyScriptureTabs();
    ensurePreviewScriptureTabs();
    updateScriptureTabUI();
    hideCategoryColorControls();
    initQuill();
    bindEvents();
    bindOpenPassageButton();
    initStudySync();
    startStudySyncPolling();
  
    applyStudyToForm(getEmptyStudy());
  
    /*
     * Keep private content hidden while authentication is still resolving.
     * The login message is shown only after the shared auth controller has
     * positively resolved the user as signed out.
     */
    showAuthChecking();
    bindStudyDeskAuthState();
  });
})();
