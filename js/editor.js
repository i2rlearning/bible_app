/*
 * Project file: js/editor.js
 * Purpose: Controls My Notes, Scripture annotations, drawing tools, formatting,
 * local save status, authenticated editor access, and local/offline persistence.
 *
 * The editor keeps server-backed personal data mirrored locally, queues changes
 * when an already-authenticated page loses connectivity, and clears visible
 * private editor state immediately when the user logs out.
 */

import BlotFormatter2 from "https://cdn.jsdelivr.net/npm/@enzedonline/quill-blot-formatter2@3.2.0/+esm";

// Register the Quill 2 compatible image resize/formatting module once
Quill.register("modules/blotFormatter2", BlotFormatter2);

// ----------------------------------------------------
// Quill Custom Icons Setup (Must be before toolbarOptions)
// ----------------------------------------------------
const icons = Quill.import("ui/icons");
icons["datestamp"] = '<svg viewbox="0 0 18 18"><rect class="ql-stroke" x="3" y="4" width="12" height="11" rx="1"></rect><line class="ql-stroke" x1="3" y1="7" x2="15" y2="7"></line><line class="ql-stroke" x1="6" y1="2" x2="6" y2="5"></line><line class="ql-stroke" x1="12" y1="2" x2="12" y2="5"></line></svg>';
icons["timestamp"] = '<svg viewbox="0 0 18 18"><circle class="ql-stroke" cx="9" cy="9" r="6"></circle><polyline class="ql-stroke" points="9 5 9 9 11 9"></polyline></svg>';

// ----------------------------------------------------
// Quill font-size setup
// ----------------------------------------------------
const Size = Quill.import("attributors/class/size");
Size.whitelist = ["8px", "10px", "12px", "14px", "18px", "24px", "32px"];
Quill.register(Size, true);

// ----------------------------------------------------
// Quill Toolbar Configuration
// ----------------------------------------------------
const toolbarOptions = [
  // Group 1: Font Size
  [{ size: [false, "8px", "10px", "12px", "14px", "18px", "24px", "32px"] }],
  ["bold", "italic", "underline", "strike"],
  [{ color: [] }, { background: [] }],
  [{ list: "ordered" }, { list: "bullet" }, { list: "check" }],
  [{ align: [] }],
  [{ script: "sub" }, { script: "super" }],
  [{ indent: "-1" }, { indent: "+1" }],
  [{ direction: "rtl" }],
  ["link", "image"],
  ["datestamp", "timestamp"],
  ["clean"]
];

const quill = new Quill("#editor", {
  placeholder: "Notes...",
  theme: "snow",
  modules: {
    blotFormatter2: {
      resize: {
        useRelativeSize: false
      }
    }, // Activate image resizing module for Quill
    toolbar: {
      container: toolbarOptions,
      handlers: {
        datestamp: function () {
          const now = new Date();

          const dateStamp = now.toLocaleDateString([], {
            month: "short",
            day: "numeric",
            year: "numeric"
          });

          const range = this.quill.getSelection(true);

          if (range) {
            this.quill.insertText(range.index, dateStamp, "user");
            this.quill.setSelection(range.index + dateStamp.length);
          }
        },

        timestamp: function () {
          const now = new Date();

          const timeStamp = now.toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit"
          });

          const range = this.quill.getSelection(true);

          if (range) {
            this.quill.insertText(range.index, timeStamp, "user");
            this.quill.setSelection(range.index + timeStamp.length);
          }
        }
      }
    }
  }
});

quill.disable();
for (const selector of [".ql-toolbar", "#bible-mini-toolbar", "#bible-drawing-area"]) {
  const element = document.querySelector(selector);
  if (element) element.inert = true;
}

// ----------------------------------------------------
// Paste Guard: Block Large Image Pastes & Clear Event
// ----------------------------------------------------
quill.root.addEventListener(
  "paste",
  (e) => {
    const clipboardData = e.clipboardData || window.clipboardData;
    if (!clipboardData) return;

    const items = clipboardData.items;
    let hasImage = false;

    // Check if any part of the paste contains an image
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.indexOf("image") !== -1) {
        hasImage = true;
        break;
      }
    }

    if (hasImage) {
      // Stop the browser from pasting an image
      e.preventDefault();
      e.stopPropagation();

      alert("Direct image pasting is not allowed as this feature is diabled. Please save the image locally and use the 'Insert Image' button to insert it.");
    }

    // If there is NO image (just text), the code does nothing
    // and lets the standard paste happen naturally.
  },
  true
); // The "true" here ensures we catch the event before Quill does

const toolbar = quill.getModule("toolbar");

// ----------------------------------------------------
// Save status in top navbar
// ----------------------------------------------------
function getEditorSaveStatusElement() {
  let status = document.getElementById("editor-save-status");

  if (!status) {
    status = document.createElement("span");
    status.id = "editor-save-status";
    status.className = "editor-save-status";
    status.textContent = "";

    // Place inside the main flex container of stickyHeader
    const flexContainer = document.querySelector("#stickyHeader .container.flex");
    if (flexContainer) {
      flexContainer.appendChild(status);  // append anywhere
    } else {
      document.body.appendChild(status);
    }
  }

  return status;
}

let editorSaveStatusClearTimer = null;
let quillLocalEditGeneration = 0;
let miniLocalEditGeneration = 0;
let quillEditorFence = "";
let miniEditorFence = "";
let quillEditorAuthorizationGeneration = null;
let miniEditorAuthorizationGeneration = null;
let quillEmergencyDirty = false;
let miniEmergencyDirty = false;
let editorStorageAtRisk = false;
const verseEmergencyPending = new Map();
const privateEditorVisibility = new Map();

async function editorLoadContextIsCurrent(context) {
  const current = () => editorToolsUnlocked && editorAuthenticatedUserId === context.owner &&
    getCurrentBiblePageIdentity()?.pageKey === context.pageKey &&
    (context.surface === "quill" ? quillLocalEditGeneration : miniLocalEditGeneration) === context.editGeneration;
  if (!current() || !window.UserData?.requireAuthorizedStudyOwner || !window.UserOfflineDB) return false;
  try {
    await window.UserData.requireAuthorizedStudyOwner(context.owner);
    return current() && context.authorizationGeneration === await window.UserOfflineDB.getAuthorizationGeneration() && current();
  } catch (_error) { return false; }
}

async function getEditorFenceForLoad(context, pageKey) {
  const verified = await window.UserOfflineDB.getAuthorizedMyNotesEditorContext(context.owner, pageKey);
  if (verified.authorizationGeneration !== context.authorizationGeneration || !await editorLoadContextIsCurrent(context)) {
    throw new Error("The editor owner or page changed while loading.");
  }
  return verified.fence;
}

function setPrivateEditorHidden(hidden) {
  for (const element of document.querySelectorAll('#editor, .ql-toolbar, #bible-drawing-area, #bible-mini-toolbar, .app-conflict-dialog')) {
    if (hidden) {
      if (!privateEditorVisibility.has(element)) privateEditorVisibility.set(element, element.style.visibility);
      element.style.visibility = 'hidden';
    } else if (privateEditorVisibility.has(element)) {
      element.style.visibility = privateEditorVisibility.get(element);
      privateEditorVisibility.delete(element);
    }
  }
}

function preserveVerseEmergencyBeforeClear(force = false) {
  const owner = String(editorAuthenticatedUserId || "");
  if (!quillEmergencyDirty && !miniEmergencyDirty) return true;
  if ((!force && !editorStorageAtRisk) || !owner) return false;
  try {
  const snapshots = [
    quillEmergencyDirty ? { editor: "my-notes", context: quillNotesStoragePageKey,
      sequence: quillLocalEditGeneration, data: { delta: quill.getContents(), text: quill.getText() } } : null,
    miniEmergencyDirty ? { editor: "mini-editor", context: miniEditorStoragePageKey,
      sequence: miniLocalEditGeneration, data: getMiniEditorState() } : null
  ].filter(Boolean);
  for (const item of snapshots) {
    if (!item.context || !item.data) return false;
    const key = JSON.stringify([owner, item.editor, item.context]);
    if (window.UserOfflineDB.preserveEmergencySnapshot({ owner, ...item })) verseEmergencyPending.set(key, { owner, editor: item.editor, context: item.context, sequence: item.sequence });
    if (!(Number(verseEmergencyPending.get(key)?.sequence) >= item.sequence)) return false;
  }
  return true;
  } catch (error) { console.error("Could not retain editor work in memory:", error?.name || "Error"); return false; }
}

function showVerseEmergencyRestore(owner) {
  const status = getEditorSaveStatusElement();
  if (!status?.parentElement) return;
  for (const item of verseEmergencyPending.values()) {
    if (item.owner !== owner) continue;
    const currentContext = item.editor === "my-notes" ? quillNotesStoragePageKey : miniEditorStoragePageKey;
    if (item.context !== currentContext) continue;
    const id = item.editor === "my-notes" ? "quill-emergency-restore" : "mini-emergency-restore";
    let button = document.getElementById(id);
    if (!button) { button = document.createElement("button"); button.id = id; button.type = "button"; status.parentElement.appendChild(button); }
    button.textContent = item.editor === "my-notes" ? "Restore unsaved notes from this window" : "Restore unsaved annotations from this window";
    button.onclick = async () => {
      if (editorAuthenticatedUserId !== owner || (item.editor === "my-notes" ? quillEmergencyDirty : miniEmergencyDirty)) {
        setEditorSaveStatus("Finish or preserve current edits before restoring earlier work."); return;
      }
      try {
        await window.UserOfflineDB.accessEmergencySnapshot(owner, item.editor, item.context,
          () => editorAuthenticatedUserId === owner && editorToolsUnlocked && item.context === (item.editor === "my-notes" ? quillNotesStoragePageKey : miniEditorStoragePageKey) && !(item.editor === "my-notes" ? quillEmergencyDirty : miniEmergencyDirty),
          (saved) => {
            if (!saved) return;
            if (item.editor === "my-notes") { quill.setContents(saved.data.delta, "silent"); quillEmergencyDirty = true; }
            else { applyMiniEditorState(saved.data); miniEmergencyDirty = true; }
            verseEmergencyPending.delete(JSON.stringify([owner, item.editor, item.context])); button.remove();
            setEditorSaveStatus("Restored in this window only. Save or export your changes.");
          });
      } catch (error) { if (editorAuthenticatedUserId === owner && editorToolsUnlocked) setEditorSaveStatus(error.message || "The original owner must be verified before recovery."); }
    };
  }
}

function syncEditorSaveStatusVisibility(status) {
  const hasMessage = Boolean(status?.textContent?.trim());
  const statusColumn = status?.closest?.(".save-status-column");

  status?.classList.toggle(
    "editor-save-status-visible",
    hasMessage
  );

  statusColumn?.classList.toggle(
    "save-status-column-visible",
    hasMessage
  );
}

function setEditorSaveStatus(message) {
  const status = getEditorSaveStatusElement();

  if (!status) return;

  status.textContent = message || "";

  status.classList.remove(
    "editor-save-status-saving",
    "editor-save-status-saved",
    "editor-save-status-failed",
    "editor-save-status-conflict"
  );

  if (message === "Saving...") {
    status.classList.add("editor-save-status-saving");
  }

  if (message === "Saved" || message === "Saved on this device") {
    status.classList.add("editor-save-status-saved");
  }

  if (message === "Save failed") {
    status.classList.add("editor-save-status-failed");
  }

  if (String(message || "").startsWith("Conflict")) {
    status.classList.add("editor-save-status-conflict");
  }

  syncEditorSaveStatusVisibility(status);

  clearTimeout(editorSaveStatusClearTimer);

  if (message === "Saved" || message === "Saved on this device") {
    editorSaveStatusClearTimer = setTimeout(() => {
      status.textContent = "";
      status.classList.remove("editor-save-status-saved");
      syncEditorSaveStatusVisibility(status);
    }, 3000);
  }
}

// ----------------------------------------------------
// Offline-save detection for an already verified editor session
// ----------------------------------------------------
function editorShouldQueueLocally() {
  const state = window.AppShell?.getState?.() || {};

  return (
    navigator.onLine === false ||
    state.browserOnline === false ||
    state.appReachable === false ||
    state.connectionIssue === true
  );
}

function getCurrentBibleName() {
  const params = new URLSearchParams(window.location.search);

  return (
    params.get("bibleAbbr") ||
    params.get("abbr") ||
    params.get("bibleName") ||
    ""
  );
}

// ----------------------------------------------------
// Small helper for safer fetch response parsing
// ----------------------------------------------------
async function parseResponseSafely(response) {
  const responseText = await response.text();

  let result = {};
  try {
    result = responseText ? JSON.parse(responseText) : {};
  } catch (parseError) {
    result = { message: responseText };
  }

  return result;
}

// ----------------------------------------------------
// Page navigation state
// ----------------------------------------------------
let editorPageIsLeaving = false;

window.addEventListener("beforeunload", (event) => {
  if (quillEmergencyDirty || miniEmergencyDirty || verseEmergencyPending.size) {
    event.preventDefault(); event.returnValue = "";
  }
});

window.addEventListener("pagehide", () => {
  editorPageIsLeaving = true;
});

window.addEventListener("pageshow", () => { editorPageIsLeaving = false; });

// ----------------------------------------------------
// Tooltips and UI
// ----------------------------------------------------

const sizeSelect = toolbar?.container?.querySelector("select.ql-size");

if (sizeSelect) {
  sizeSelect.setAttribute("title", "Change Font Size");
}

const btnTitles = {
  "ql-bold": "Bold",
  "ql-italic": "Italic",
  "ql-underline": "Underline",
  "ql-strike": "Strikethrough",
  "ql-link": "Insert Link",
  "ql-image": "Insert Image",
  "ql-direction": "Text Direction",
  "ql-datestamp": "Insert Date",
  "ql-timestamp": "Insert Time",
  "ql-clean": "Clear Format"
};

Object.keys(btnTitles).forEach((cls) => {
  toolbar?.container?.querySelector(`button.${cls}`)?.setAttribute("title", btnTitles[cls]);
});

toolbar?.container?.querySelector("select.ql-align")?.parentElement.setAttribute("title", "Align Text");
toolbar?.container?.querySelector(".ql-color")?.setAttribute("title", "Font Color");
toolbar?.container?.querySelector(".ql-background")?.setAttribute("title", "Background Color");
toolbar?.container?.querySelector('button.ql-list[value="ordered"]')?.setAttribute("title", "Ordered List");
toolbar?.container?.querySelector('button.ql-list[value="bullet"]')?.setAttribute("title", "Bullet List");
toolbar?.container?.querySelector('button.ql-list[value="check"]')?.setAttribute("title", "Checkbox List");
toolbar?.container?.querySelector('button.ql-indent[value="-1"]')?.setAttribute("title", "Outdent");
toolbar?.container?.querySelector('button.ql-indent[value="+1"]')?.setAttribute("title", "Indent");
toolbar?.container?.querySelector('button.ql-script[value="sub"]')?.setAttribute("title", "Subscript");
toolbar?.container?.querySelector('button.ql-script[value="super"]')?.setAttribute("title", "Superscript");

// ----------------------------------------------------
// Auth lock for editor tools
// ----------------------------------------------------
let editorToolsUnlocked = false;
let editorAuthenticatedUserId = "";
let quillEditorReady = false;
let miniEditorReady = false;

function updateEditorReadiness() {
  const shellReady = window.AppShell?.isReady() === true;
  const notesReady = shellReady && editorToolsUnlocked && quillEditorReady;
  const annotationsReady = shellReady && editorToolsUnlocked && miniEditorReady;
  quill.enable(notesReady);
  const toolbar = document.querySelector(".ql-toolbar");
  if (toolbar) toolbar.inert = !notesReady;
  const miniToolbar = document.getElementById("bible-mini-toolbar");
  if (miniToolbar) miniToolbar.inert = !annotationsReady;
  const drawingArea = document.getElementById("bible-drawing-area");
  if (drawingArea) drawingArea.inert = !annotationsReady;
  if (notesReady && annotationsReady && /^Loading (notes|annotations)\.\.\.$/.test(getEditorSaveStatusElement()?.textContent || "")) {
    setEditorSaveStatus("");
  }
}

window.addEventListener("app-shell-readiness-changed", updateEditorReadiness);

function lockEditorTools() {
  editorToolsUnlocked = false;
  updateEditorReadiness();

  document.body.classList.add("editor-locked-state");

  if (typeof quill !== "undefined") {
    quill.disable();
    quill.root.setAttribute("data-placeholder", "Log in to use notes and editor tools.");
  }

  const miniToolbar = document.getElementById("bible-mini-toolbar");

  if (miniToolbar) {
    miniToolbar.classList.add("editor-tools-locked");

    miniToolbar.querySelectorAll("button").forEach((button) => {
      button.disabled = true;
    });
  }

  const quillToolbar = document.querySelector(".ql-toolbar");

  if (quillToolbar) {
    quillToolbar.classList.add("editor-tools-locked");

    quillToolbar.querySelectorAll("button, select").forEach((control) => {
      control.disabled = true;
    });
  }

  if (typeof setDrawingTool === "function") {
    setDrawingTool(null);
  }

  const message = document.getElementById("editor-login-message");

  if (message) {
    message.remove();
  }

  setEditorSaveStatus("");
}

function clearPrivateEditorStateForLogout() {
  setPrivateEditorHidden(true);
  const preserved = preserveVerseEmergencyBeforeClear(true);
  lockEditorTools();
  if (!preserved) return false;
  window.AppConflictDialog?.close?.();
  for (const node of document.querySelectorAll('.app-conflict-dialog #app-conflict-dialog-message, .app-conflict-dialog .app-conflict-dialog-detail')) node.textContent = '';
  document.getElementById('quill-group-retained-recovery')?.remove();
  document.getElementById('mini-group-retained-recovery')?.remove();
  if (verseEmergencyPending.has(JSON.stringify([editorAuthenticatedUserId, "my-notes", quillNotesStoragePageKey]))) quillEmergencyDirty = false;
  if (verseEmergencyPending.has(JSON.stringify([editorAuthenticatedUserId, "mini-editor", miniEditorStoragePageKey]))) miniEmergencyDirty = false;
  clearTimeout(quillSaveTimer);
  clearTimeout(miniEditorSaveTimer);

  quillNotesLoaded = false;
  quillEditorReady = false;
  quillConflictActive = false;
  quillNotesVersion = 0;
  quillNotesStoragePageKey = "";
  quillEditorFence = "";
  quillEditorAuthorizationGeneration = null;

  miniEditorLoaded = false;
  miniEditorReady = false;
  miniEditorConflictActive = false;
  miniEditorVersion = 0;
  miniEditorStoragePageKey = "";
  miniEditorFence = "";
  miniEditorAuthorizationGeneration = null;

  editorAuthenticatedUserId = "";

  if (typeof quill !== "undefined") {
    quill.setText("", "silent");
  }

  clearSavedMiniEditorStateForRenderedChapter({ privacyCleanup: true });

  miniEditorUndoStack = [];
  miniEditorRedoStack = [];
  miniEditorHistorySignature = "";
  miniEditorHistoryReady = false;
  miniEditorHistoryApplying = false;

  lockEditorTools();
  return true;
}

function unlockEditorTools() {
  editorToolsUnlocked = true;
  setPrivateEditorHidden(false);
  document.body.classList.remove("editor-locked-state");

  if (typeof quill !== "undefined") {
    quill.enable();
    quill.root.setAttribute("data-placeholder", "Notes...");
  }

  const miniToolbar = document.getElementById("bible-mini-toolbar");
  if (miniToolbar) {
    miniToolbar.classList.remove("editor-tools-locked");
    miniToolbar.querySelectorAll("button").forEach((button) => {
      button.disabled = false;
    });
  }

  const quillToolbar = document.querySelector(".ql-toolbar");
  if (quillToolbar) {
    quillToolbar.classList.remove("editor-tools-locked");
    quillToolbar.querySelectorAll("button, select").forEach((control) => {
      control.disabled = false;
    });
  }

  const message = document.getElementById("editor-login-message");
  if (message) {
    message.remove();
  }

  if (!quillEmergencyDirty && !miniEmergencyDirty && !verseEmergencyPending.size) {
    setEditorSaveStatus("");
  } else if (!getEditorSaveStatusElement()?.textContent?.trim()) {
    setEditorSaveStatus("Unsaved editor changes remain in this window.");
  }
  updateMiniEditorHistoryControls();
  updateEditorReadiness();
  }
  
// ----------------------------------------------------
// Quill notes save/load
// ----------------------------------------------------
let quillSaveTimer = null;
let quillSaveQueue = Promise.resolve();
let quillNotesLoaded = false;
let quillNotesVersion = 0;
let quillNotesStoragePageKey = "";
let quillConflictActive = false;

function getCurrentBiblePageIdentity() {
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
    console.warn("Missing Bible page identity", {
      bibleVersionID,
      bibleChapterID
    });

    return null;
  }

  return {
    bibleVersionID,
    bibleChapterID,
    pageKey: `${bibleVersionID}::${bibleChapterID}`
  };
}

function getCurrentBookChapterLabel() {
  const urlParams = new URLSearchParams(window.location.search);

  const rawChapter =
    urlParams.get("chapter") ||
    urlParams.get("chapterId") ||
    "";

  const bookName =
    urlParams.get("bookName") ||
    urlParams.get("name") ||
    "";

  const bookId =
    urlParams.get("book") ||
    (rawChapter.includes(".")
      ? rawChapter.split(".")[0]
      : "");

  const chapterLabel =
    rawChapter.includes(".")
      ? rawChapter.split(".").pop()
      : rawChapter;

  if (bookName && chapterLabel) {
    return `${bookName} ${chapterLabel}`.trim();
  }

  if (rawChapter.includes(".")) {
    return rawChapter.trim();
  }

  if (bookId && chapterLabel) {
    return `${bookId}.${chapterLabel}`.trim();
  }

  const currentPassageLabel =
    document.getElementById("current-passage-label")
      ?.textContent
      ?.trim() ||
    "";

  if (currentPassageLabel.includes("·")) {
    return currentPassageLabel
      .split("·")
      .pop()
      .trim();
  }

  return currentPassageLabel;
}



async function mirrorServerQuillNoteLocally(serverNote, pageIdentity) {
  if (!editorAuthenticatedUserId || !window.UserData?.cacheQuillNoteFromServer) {
    return;
  }

  try {
    await window.UserData.cacheQuillNoteFromServer(
      editorAuthenticatedUserId,
      serverNote,
      {
        ...pageIdentity,
        pageUrl: window.location.pathname + window.location.search,
        bookChapterLabel: getCurrentBookChapterLabel()
      }
    );
  } catch (error) {
    // The server remains the source of truth. A local mirror failure
    // must never turn a successful online load/save into an editor failure.
    console.warn("Could not mirror Quill notes into UserOfflineDB:", error);
  }
}

async function removeLocalQuillMirror(pageIdentity) {
  if (!editorAuthenticatedUserId || !window.UserData?.deleteCachedQuillNote) {
    return;
  }

  try {
    await window.UserData.deleteCachedQuillNote(
      editorAuthenticatedUserId,
      pageIdentity
    );
  } catch (error) {
    // Keep the existing online behavior intact if local cleanup fails.
    console.warn("Could not remove local Quill-note mirror:", error);
  }
}


async function queueCurrentQuillStateLocally(
  pageIdentity,
  quillDelta,
  plainText
) {
  if (
    !editorAuthenticatedUserId ||
    !window.UserData?.queueQuillNoteForSync
  ) {
    throw new Error("Offline My Notes storage is not available.");
  }

  return window.UserData.queueQuillNoteForSync(
    editorAuthenticatedUserId,
    {
      ...pageIdentity,
      pageKey: quillNotesStoragePageKey || pageIdentity.pageKey,
      pageUrl: window.location.pathname + window.location.search,
      bibleName: getCurrentBibleName(),
      bookChapterLabel: getCurrentBookChapterLabel(),
      editorFence: quillEditorFence,
      authorizationGeneration: quillEditorAuthorizationGeneration,
      quillDelta,
      plainText,
      serverVersion: Number.isInteger(quillNotesVersion)
        ? quillNotesVersion
        : 0
    }
  );
}

async function queueCurrentQuillDeleteLocally(pageIdentity) {
  if (
    !editorAuthenticatedUserId ||
    !window.UserData?.queueQuillDeleteForSync
  ) {
    throw new Error("Offline My Notes deletion storage is not available.");
  }

  return window.UserData.queueQuillDeleteForSync(
    editorAuthenticatedUserId,
    {
      ...pageIdentity,
      pageKey: quillNotesStoragePageKey || pageIdentity.pageKey,
      pageUrl: window.location.pathname + window.location.search,
      bibleName: getCurrentBibleName(),
      bookChapterLabel: getCurrentBookChapterLabel(),
      editorFence: quillEditorFence,
      authorizationGeneration: quillEditorAuthorizationGeneration,
      serverVersion: Number.isInteger(quillNotesVersion)
        ? quillNotesVersion
        : 0
    }
  );
}

async function loadQuillNotesFromLocalCache(
  pageIdentity, context = null
) {
  if (typeof quill === "undefined") {
    return;
  }

  context = context || { owner: String(editorAuthenticatedUserId || ""), pageKey: pageIdentity.pageKey,
    surface: "quill", editGeneration: quillLocalEditGeneration,
    authorizationGeneration: await window.UserOfflineDB.getAuthorizationGeneration() };
  if (!await editorLoadContextIsCurrent(context)) return;

  const cached =
    await window.UserData
      ?.getCachedQuillNote?.(
        context.owner,
        pageIdentity
      );

  if (!await editorLoadContextIsCurrent(context)) return;
  const verifiedFence = await getEditorFenceForLoad(context, cached?.pageKey || pageIdentity.pageKey);
  if (!await editorLoadContextIsCurrent(context)) return;
  quillEditorFence = verifiedFence;
  quillEditorAuthorizationGeneration = context.authorizationGeneration;
  quill.setText("", "silent");

  if (
    cached &&
    cached.deleted !== true &&
    cached.quillDelta
  ) {
    quill.setContents(
      cached.quillDelta,
      "silent"
    );
  }

  quillNotesVersion =
    Number(cached?.serverVersion) || 0;

  quillNotesStoragePageKey =
    cached?.pageKey ||
    pageIdentity.pageKey;

  quillNotesLoaded = true;
  quillEditorReady = true;
  updateEditorReadiness();
  updateQuillRecoveryControl(cached);
  void updateGroupedDeletionRecoveryControl(context, "quill_note");
}

async function updateGroupedDeletionRecoveryControl(context, entityType) {
  const status = getEditorSaveStatusElement();
  if (!status?.parentElement || !window.UserOfflineDB?.listAuthorizedGroupedDeletionEdits) return;
  const id = entityType === "quill_note" ? "quill-group-retained-recovery" : "mini-group-retained-recovery";
  let button = document.getElementById(id);
  try {
    if (!await editorLoadContextIsCurrent(context)) return;
    const entries = await window.UserOfflineDB.listAuthorizedGroupedDeletionEdits(context.owner, entityType, context.pageKey, context.authorizationGeneration);
    if (!await editorLoadContextIsCurrent(context)) return;
    if (!entries.length) { button?.remove(); return; }
    if (!button) { button = document.createElement("button"); button.id = id; button.type = "button"; status.parentElement.appendChild(button); }
    button.textContent = `Review saved ${entityType === "quill_note" ? "notes" : "annotations"} (${entries.length})`;
    let selectedIndex = 0;
    button.onclick = async () => {
      try {
        if (!await editorLoadContextIsCurrent(context)) return;
        const review = await window.UserData.reviewGroupedDeletionEdit(context.owner, entityType, context.pageKey, entries[selectedIndex].mutationId);
        if (!await editorLoadContextIsCurrent(context)) return;
        const text = entityType === "quill_note" ? String(review.source.payload?.plainText || "") : JSON.stringify(review.source.payload?.miniEditorJson || {});
        if (!window.AppConflictDialog?.show) throw new Error("The review dialog is unavailable; the edit remains saved on this device.");
        window.AppConflictDialog.show({ title: "Review saved edit", message: `Saved on this device:\n${text}\n\n${review.server === null ? "The server record was deleted." : "Newer server content exists and will not be overwritten."}`,
          detail: review.server === null ? "Recreate this selected edit, or decide later. Other retained edits stay on this device." : "The retained edit remains on this device. Review the current server content before making changes.",
          primaryLabel: review.server === null ? "Recreate saved edit" : "Close review", secondaryLabel: "Decide later",
          onSecondary: () => { selectedIndex = (selectedIndex + 1) % entries.length; },
          onPrimary: async () => {
            if (!await editorLoadContextIsCurrent(context) || review.server !== null) return;
            try { await window.UserData.applyReviewedGroupedDeletionEdit(context.owner, review);
              if (await editorLoadContextIsCurrent(context)) setEditorSaveStatus("Saved on this device; waiting to synchronize");
            } catch (error) { if (await editorLoadContextIsCurrent(context)) setEditorSaveStatus(error.message || "The edit remains saved on this device."); }
          } });
      } catch (error) { if (await editorLoadContextIsCurrent(context)) setEditorSaveStatus(error.message || "The edit remains saved on this device."); }
    };
  } catch (error) { if (await editorLoadContextIsCurrent(context)) setEditorSaveStatus("Saved edits could not be checked. Local work remains on this device."); }
}

function updateQuillRecoveryControl(record) {
  const status = getEditorSaveStatusElement();
  if (!status?.parentElement) return;
  let button = document.getElementById("quill-retained-recovery");
  if (!record?.recoveryRequired) { button?.remove(); return; }
  if (!button) {
    button = document.createElement("button"); button.id = "quill-retained-recovery";
    button.type = "button"; button.textContent = "Review saved edit"; status.parentElement.appendChild(button);
  }
  setEditorSaveStatus("Saved on this device only; recovery required before synchronization");
  const owner = editorAuthenticatedUserId, pageKey = record.pageKey;
  button.onclick = async () => {
    const stillCurrent = () => editorAuthenticatedUserId === owner && quillNotesStoragePageKey === pageKey;
    try {
      const review = await window.UserData.reviewRecoveredQuillNote(owner, pageKey);
      if (!stillCurrent()) return;
      window.AppConflictDialog?.show({ title: "Review saved notes",
        message: `Saved on this device: ${String(review.localText || "")}\n\n${review.serverNote ? `Current server notes: ${String(review.serverNote.quill_plain_text || "")}` : "The server notes were deleted."}`,
        detail: review.serverNote ? "Apply the saved edit to the current server notes, or keep it on this device for later. Further server changes require another review." : "Recreate this saved edit, or keep it on this device for later. A new server record will not be overwritten.",
        primaryLabel: review.serverNote ? "Apply saved edit" : "Recreate saved edit", secondaryLabel: "Decide later",
        onPrimary: async () => {
          if (!stillCurrent()) return;
          try {
            await window.UserData.applyReviewedQuillNote(owner, review);
            if (!stillCurrent()) return;
            if (review.serverNote) button.remove(); setEditorSaveStatus("Saved on this device; waiting to synchronize");
          } catch (error) { if (stillCurrent()) setEditorSaveStatus(error.message || "Recovery failed; notes remain saved on this device."); }
        }
      });
    } catch (error) { if (stillCurrent()) setEditorSaveStatus(error.message || "Notes remain saved on this device."); }
  };
}

async function loadQuillNotes() {
  if (typeof quill === "undefined") return;

  if (quillEmergencyDirty) {
    preserveVerseEmergencyBeforeClear(true);
    setEditorSaveStatus("Unsaved notes remain in this window. Save them before loading other content.");
    return;
  }
  quillEditorReady = false;
  updateEditorReadiness();
  setEditorSaveStatus("Loading notes...");

  if (editorStorageAtRisk && quillEmergencyDirty && !confirm("Your notes may not be saved on this device. Leave them open to export a recovery snapshot? Choose Cancel to stay.")) return;

  const pageIdentity =
    getCurrentBiblePageIdentity();

  if (!pageIdentity) return;
  const loadContext = { owner: String(editorAuthenticatedUserId || ""), pageKey: pageIdentity.pageKey,
    surface: "quill", editGeneration: quillLocalEditGeneration,
    authorizationGeneration: await window.UserOfflineDB.getAuthorizationGeneration() };
  if (!await editorLoadContextIsCurrent(loadContext)) return;
  updateQuillRecoveryControl(null);

  quillNotesLoaded = false;
  quillConflictActive = false;
  quillNotesStoragePageKey =
    pageIdentity.pageKey;

  /*
   * Always clear the visible editor before loading a chapter-specific note.
   * This prevents content from the previous chapter from remaining visible
   * when the next chapter has no note.
   */
  quill.setText("", "silent");

  if (editorShouldQueueLocally()) {
    await loadQuillNotesFromLocalCache(
      pageIdentity, loadContext
    );
    return;
  }

  const cachedQuillNote =
    await window.UserData
      ?.getCachedQuillNote?.(
        editorAuthenticatedUserId,
        pageIdentity
      );

  if (cachedQuillNote && cachedQuillNote.deleted !== true && cachedQuillNote.quillDelta) {
    await loadQuillNotesFromLocalCache(pageIdentity, loadContext);
    if (!await editorLoadContextIsCurrent(loadContext)) return;
  }

  if (
    cachedQuillNote?.syncStatus === "pending" ||
    cachedQuillNote?.syncStatus === "conflict"
  ) {
    await loadQuillNotesFromLocalCache(
      pageIdentity, loadContext
    );

    if (
      cachedQuillNote.syncStatus === "pending"
    ) {
      window.UserData?.scheduleFlush?.(0);
    }

    return;
  }

  try {
    const loadParams =
      new URLSearchParams({
        pageKey: pageIdentity.pageKey,
        bibleVersionID:
          pageIdentity.bibleVersionID,
        bibleChapterID:
          pageIdentity.bibleChapterID
      });

    if (!await editorLoadContextIsCurrent(loadContext)) return;
    const response = await window.UserData.studyOwnerFetch(loadContext.owner,
      `/api/quill-notes?${loadParams.toString()}`,
      {
        method: "GET",
        credentials: "include",
        cache: "no-store"
      }
    );

    const result = await response.json();

    if (!await editorLoadContextIsCurrent(loadContext)) return;
    if (result.note && (String(result.note.user_id || "") !== loadContext.owner ||
        (String(result.note.page_key || "") !== String(pageIdentity.pageKey) &&
          !(pageIdentity.bibleVersionID && pageIdentity.bibleChapterID &&
            String(result.note.bible_version_id || "") === String(pageIdentity.bibleVersionID) &&
            String(result.note.bible_chapter_id || "") === String(pageIdentity.bibleChapterID))))) {
      throw new Error("The notes response does not match this owner and page.");
    }

    if (!response.ok) {
      throw new Error(
        result.message ||
        `Failed to load Quill notes. Status: ${response.status}`
      );
    }

    const verifiedFence = await getEditorFenceForLoad(loadContext, result.note?.page_key || pageIdentity.pageKey);
    if (!await editorLoadContextIsCurrent(loadContext)) return;
    quillEditorFence = verifiedFence;
    quillEditorAuthorizationGeneration = loadContext.authorizationGeneration;

    quillNotesVersion =
      result.note?.version
        ? Number(result.note.version)
        : 0;

    quillNotesStoragePageKey =
      result.note?.page_key ||
      pageIdentity.pageKey;

    if (
      result.note &&
      result.note.quill_delta_json
    ) {
      quill.setContents(
        result.note.quill_delta_json,
        "silent"
      );
    }

    if (result.note) {
      await mirrorServerQuillNoteLocally(
        result.note,
        pageIdentity
      );
    }

    if (!await editorLoadContextIsCurrent(loadContext)) return;
    quillNotesLoaded = true;
    quillEditorReady = true;
    updateEditorReadiness();
  } catch (error) {
    if (!await editorLoadContextIsCurrent(loadContext)) return;
    console.warn(
      "Using local My Notes because the server could not be reached:",
      error
    );

    await loadQuillNotesFromLocalCache(
      pageIdentity, loadContext
    );
  }
}

function showEditorVersionConflict(options = {}) {
  const title = options.title || "Update available from another device";
  const message =
    options.message ||
    "Your current changes have not been saved. Choose to update to the latest version or discard your changes.";
  const detail = Object.prototype.hasOwnProperty.call(options, "detail")
    ? options.detail
    : "";

  if (window.AppConflictDialog?.show) {
    window.AppConflictDialog.show({
      key: options.key || title,
      title,
      message,
      detail,
      secondaryLabel: "Keep this screen",
      primaryLabel: "Update to latest",
      onPrimary: () => {
        if (typeof options.onLoadLatest === "function") {
          options.onLoadLatest();
        }
      }
    });
    return;
  }

  window.alert(`${title}\n\n${message}`);
}

async function saveQuillNotes() {
  if (typeof quill === "undefined") return;
  if (!editorToolsUnlocked) return;
  if (!quillNotesLoaded) return;

  const pageIdentity = getCurrentBiblePageIdentity();

  if (!pageIdentity) return;
  const localEditGeneration = quillLocalEditGeneration;
  const saveOwner = editorAuthenticatedUserId;

  try {
    const quillDelta = quill.getContents();
    const plainText = quill.getText().trim();
    const queueOnly = editorShouldQueueLocally();

    if (!plainText) {
      const queuedDelete =
        await queueCurrentQuillDeleteLocally(
          pageIdentity
        );

      if (queuedDelete?.queued === false) {
        quillNotesVersion = 0;
        console.log("Empty Quill notes cleared locally");
        setEditorSaveStatus("Saved");
        return;
      }

      if (queueOnly) {
        console.log(
          "Empty Quill notes saved locally for later sync"
        );
        setEditorSaveStatus("Saved on this device");
        return;
      }

      await window.UserData.flushOutbox();

      const cachedAfterDelete =
        await window.UserData.getCachedQuillNote(
          editorAuthenticatedUserId,
          {
            ...pageIdentity,
            pageKey:
              quillNotesStoragePageKey ||
              pageIdentity.pageKey
          }
        );

      if (
        cachedAfterDelete?.syncStatus ===
        "conflict"
      ) {
        const conflictError = new Error(
          "These notes changed on another device."
        );
        conflictError.code =
          "QUILL_NOTE_VERSION_CONFLICT";
        conflictError.data = {
          latestNote:
            cachedAfterDelete.conflictRemote ||
            null
        };
        throw conflictError;
      }

      if (
        cachedAfterDelete?.syncStatus ===
          "pending" ||
        cachedAfterDelete?.syncStatus ===
          "sending"
      ) {
        console.log(
          "Empty Quill notes remain queued for synchronization"
        );
        setEditorSaveStatus("Saved on this device");
        return;
      }

      if (cachedAfterDelete) {
        throw new Error(
          "The synchronized My Notes delete did not clear the local mirror."
        );
      }

      quillNotesVersion = 0;
      console.log("Empty Quill notes deleted");
      setEditorSaveStatus("Saved");
      return;
    }

    const localSave = await queueCurrentQuillStateLocally(
      pageIdentity,
      quillDelta,
      plainText
    );
    if (localSave?.staleEditorContext) {
      preserveVerseEmergencyBeforeClear(true);
      setEditorSaveStatus("This edit was retained on this device for review because its editor context changed; it has not synchronized.");
      return;
    }
    if (localEditGeneration === quillLocalEditGeneration) quillEmergencyDirty = false;
    if (localSave?.recoveryRequired) updateQuillRecoveryControl(localSave.note);

    if (queueOnly) {
      console.log(
        "Quill notes saved locally for later sync"
      );
      setEditorSaveStatus(localSave?.recoveryRequired
        ? "Saved on this device only; recovery required before synchronization"
        : "Saved on this device");
      return;
    }

    await window.UserData.flushOutbox();

    const cachedAfterSave =
      await window.UserData.getCachedQuillNote(
        editorAuthenticatedUserId,
        {
          ...pageIdentity,
          pageKey:
            quillNotesStoragePageKey ||
            pageIdentity.pageKey
        }
      );

    if (
      cachedAfterSave?.syncStatus ===
      "conflict"
    ) {
      const conflictError = new Error(
        "These notes changed on another device."
      );
      conflictError.code =
        "QUILL_NOTE_VERSION_CONFLICT";
      conflictError.data = {
        latestNote:
          cachedAfterSave.conflictRemote ||
          null
      };
      throw conflictError;
    }

    if (
      cachedAfterSave?.syncStatus ===
        "pending" ||
      cachedAfterSave?.syncStatus ===
        "sending"
    ) {
      console.log(
        "Quill notes remain queued for synchronization"
      );
      setEditorSaveStatus(cachedAfterSave?.recoveryRequired
        ? "Saved on this device only; recovery required before synchronization"
        : "Saved on this device");
      return;
    }

    if (!cachedAfterSave) {
      throw new Error(
        "The synchronized My Notes record is unavailable locally."
      );
    }

    quillNotesVersion =
      Number(cachedAfterSave.serverVersion) ||
      quillNotesVersion;

    quillNotesStoragePageKey =
      cachedAfterSave.pageKey ||
      quillNotesStoragePageKey ||
      pageIdentity.pageKey;

    console.log("Quill notes saved");
    setEditorSaveStatus("Saved");
  } catch (error) {
    if (["OWNER_AUTHORIZATION_CHANGED", "STUDY_OWNER_CONTEXT_CHANGED", "STUDY_OWNER_VERIFICATION_TIMEOUT"].includes(error?.code)) {
      if (editorAuthenticatedUserId === saveOwner) {
        preserveVerseEmergencyBeforeClear(true);
        setEditorSaveStatus("Authorization changed. Unsaved notes remain in this window and are not confirmed saved.");
      }
      return;
    }
    window.UserOfflineDB?.reportStorageFailure?.(error);
    if (
      editorPageIsLeaving ||
      document.visibilityState === "hidden"
    ) {
      return;
    }

    console.error("Save Quill notes error:", error);

    if (
      error?.code ===
      "QUILL_NOTE_VERSION_CONFLICT"
    ) {
      quillConflictActive = true;
      setEditorSaveStatus(
        "Conflict - newer notes exist"
      );
      showEditorVersionConflict({
        key:
          `quill:${pageIdentity.pageKey}:` +
          `${
            error?.data?.latestNote?.version ||
            "newer"
          }`,
        onLoadLatest: () => {
          loadQuillNotes();
        }
      });
      return;
    }

    setEditorSaveStatus("Save failed");
  }
}

function scheduleQuillNotesSave(source) {
  if (!editorToolsUnlocked) return;
  if (!quillNotesLoaded) {
    if (source !== "user") return;
    quillLocalEditGeneration += 1;
    quillEmergencyDirty = true;
    preserveVerseEmergencyBeforeClear(true);
    setEditorSaveStatus("Notes are not saved and remain only in this window. Keep it open; copying plain text may lose formatting.");
    return;
  }
  if (quillConflictActive) return;

  quillLocalEditGeneration += 1; quillEmergencyDirty = true;
  if (editorStorageAtRisk) window.dispatchEvent(new CustomEvent("user-offline-db-availability", { detail: window.UserOfflineDB?.getAvailability?.() || { status: "unavailable" } }));

  setEditorSaveStatus("Saving...");

  clearTimeout(quillSaveTimer);

  quillSaveTimer = setTimeout(() => {
    quillSaveQueue = quillSaveQueue.then(() => saveQuillNotes());
  }, 1200);
}

if (typeof quill !== "undefined") {
  quill.on("text-change", function (_delta, _previous, source) {
    scheduleQuillNotesSave(source);
  });
}

function waitForBibleTextContent(maxWaitMs = 5000) {
  return new Promise((resolve) => {
    const bibleText = document.getElementById("bible-text");

    if (!bibleText) {
      resolve(false);
      return;
    }

    if (bibleText.textContent.trim().length > 0) {
      resolve(true);
      return;
    }

    const startedAt = Date.now();

    const interval = setInterval(() => {
      if (bibleText.textContent.trim().length > 0) {
        clearInterval(interval);
        resolve(true);
        return;
      }

      if (Date.now() - startedAt >= maxWaitMs) {
        clearInterval(interval);
        resolve(false);
      }
    }, 200);
  });
}

// ----------------------------------------------------
// Bible annotation layout helpers
// ----------------------------------------------------
let bibleLayoutRefreshFrame = null;

function refreshBibleAnnotationLayout() {
  if (bibleLayoutRefreshFrame) {
    cancelAnimationFrame(bibleLayoutRefreshFrame);
  }

  bibleLayoutRefreshFrame = requestAnimationFrame(() => {
    // Let the browser/CSS recalculate the Bible text width first. This is
    // especially important when the viewport grows back after being narrow.
    if (typeof updateBibleZoomLayout === "function") {
      updateBibleZoomLayout();
    }

    resizeAnnotationLayer();
    ensureAllAnnotationMetadata();
    updateAnnotationLayoutWarning();
    window.AnchoredAnnotations?.render?.();

    bibleLayoutRefreshFrame = null;
  });
}

let bibleLayoutObserverStarted = false;
let bibleTextResizeObserver = null;

function startBibleLayoutObservers() {
  if (bibleLayoutObserverStarted) return;

  const bibleText = document.getElementById("bible-text");
  const displayText = document.getElementById("display-text");
  const drawingArea = document.getElementById("bible-drawing-area");

  if (!bibleText) return;

  bibleLayoutObserverStarted = true;

  if (typeof ResizeObserver !== "undefined") {
    bibleTextResizeObserver = new ResizeObserver(() => {
      refreshBibleAnnotationLayout();
    });

    // Watch every layout box that can affect text wrapping or annotation size.
    [displayText, drawingArea, bibleText].forEach((element) => {
      if (element) bibleTextResizeObserver.observe(element);
    });
  }

  window.addEventListener("resize", refreshBibleAnnotationLayout);

  window.addEventListener("orientationchange", () => {
    setTimeout(refreshBibleAnnotationLayout, 250);
  });
}

// ----------------------------------------------------
// Mini-editor save/load
// ----------------------------------------------------
let miniEditorSaveTimer = null;
let miniEditorSaveQueue = Promise.resolve();
let miniEditorLoaded = false;
let miniEditorVersion = 0;
let miniEditorStoragePageKey = "";
let miniEditorPristineBibleTextHtml = "";
let miniEditorPristinePageKey = "";
let miniEditorConflictActive = false;
let miniEditorApplyingState = false;
let miniEditorApplyGeneration = 0;
let pendingMiniReadiness = null;
let miniEditorObserver = null;

async function finishMiniEditorReadiness(context) {
  if (!await editorLoadContextIsCurrent(context)) return;
  if (miniEditorApplyingState) {
    pendingMiniReadiness = context;
    return;
  }
  pendingMiniReadiness = null;
  miniEditorReady = true;
  updateEditorReadiness();
}

function getMiniEditorState() {
  const bibleText = document.getElementById("bible-text");
  const annotationLayer = document.getElementById("bible-annotation-layer");

  if (!bibleText) return null;

  ensureAllAnnotationMetadata();

  return {
    bibleTextHtml: bibleText.innerHTML,
    annotationLayerHtml: annotationLayer ? annotationLayer.innerHTML : "",
    anchoredAnnotations:
      window.AnchoredAnnotations?.getState?.() || []
  };
}

function applyMiniEditorState(miniEditorJson) {
  const bibleText = document.getElementById("bible-text");
  const annotationLayer = document.getElementById("bible-annotation-layer");

  if (!bibleText || !miniEditorJson) return;

  miniEditorApplyingState = true;
  const applyGeneration = ++miniEditorApplyGeneration;

  if (miniEditorJson.bibleTextHtml) {
    bibleText.innerHTML = miniEditorJson.bibleTextHtml;
  }

  if (annotationLayer && typeof miniEditorJson.annotationLayerHtml === "string") {
    annotationLayer.innerHTML = miniEditorJson.annotationLayerHtml;
  }

  window.AnchoredAnnotations?.setState?.(
    miniEditorJson.anchoredAnnotations || []
  );

  // Important: recalculate the drawing layer after saved text/drawings are restored
  requestAnimationFrame(() => {
    ensureAllAnnotationMetadata();

    if (typeof refreshBibleAnnotationLayout === "function") {
      refreshBibleAnnotationLayout();
    }

    window.AnchoredAnnotations?.render?.();
  });

  setTimeout(() => {
    if (applyGeneration !== miniEditorApplyGeneration) return;
    miniEditorApplyingState = false;
    if (pendingMiniReadiness) void finishMiniEditorReadiness(pendingMiniReadiness);
  }, 300);
}

function rememberPristineBibleTextForPage(
  pageIdentity
) {
  const bibleText =
    document.getElementById("bible-text");

  const pageKey =
    String(pageIdentity?.pageKey || "");

  if (!bibleText || !pageKey) {
    return;
  }

  /*
   * Capture the unmodified Scripture markup once per rendered Bible page.
   * Repeated authentication/editor initialization on the same chapter must not
   * replace this clean snapshot after private annotations have been applied.
   */
  if (
    miniEditorPristinePageKey !== pageKey ||
    !miniEditorPristineBibleTextHtml
  ) {
    miniEditorPristinePageKey = pageKey;
    miniEditorPristineBibleTextHtml =
      bibleText.innerHTML;
  }
}

function clearSavedMiniEditorStateForRenderedChapter({ privacyCleanup = false } = {}) {
  const bibleText = document.getElementById("bible-text");
  const annotationLayer = document.getElementById("bible-annotation-layer");

  miniEditorApplyingState = true;
  const applyGeneration = ++miniEditorApplyGeneration;

  if (
    bibleText &&
    miniEditorPristineBibleTextHtml &&
    (!privacyCleanup || miniEditorPristinePageKey === getCurrentBiblePageIdentity()?.pageKey)
  ) {
    bibleText.innerHTML =
      miniEditorPristineBibleTextHtml;
  } else if (bibleText && privacyCleanup) {
    // Without a verified pristine copy, do not leave private markup in the active DOM.
    bibleText.replaceChildren();
  }

  if (annotationLayer) {
    annotationLayer.innerHTML = "";
  }

  window.AnchoredAnnotations?.setState?.([]);

  selectedDrawnAnnotation = null;
  currentShape = null;
  currentFreehandGroup = null;
  freehandSessionHasChanges = false;

  requestAnimationFrame(() => {
    ensureAllAnnotationMetadata();

    if (typeof refreshBibleAnnotationLayout === "function") {
      refreshBibleAnnotationLayout();
    }

    window.AnchoredAnnotations?.render?.();
  });

  setTimeout(() => {
    if (applyGeneration !== miniEditorApplyGeneration) return;
    miniEditorApplyingState = false;
    if (pendingMiniReadiness) void finishMiniEditorReadiness(pendingMiniReadiness);
  }, 120);
}

function getMiniEditorFlags(miniEditorJson) {
  const bibleTextHtml = miniEditorJson?.bibleTextHtml || "";
  const annotationLayerHtml = miniEditorJson?.annotationLayerHtml || "";
  const anchoredAnnotations = Array.isArray(
    miniEditorJson?.anchoredAnnotations
  )
    ? miniEditorJson.anchoredAnnotations
    : [];

  return {
    hasHighlights: bibleTextHtml.includes("highlight-"),
    hasDrawings:
      annotationLayerHtml.trim().length > 0 ||
      anchoredAnnotations.length > 0 ||
      bibleTextHtml.includes("anchored-inline-annotation"),
    hasTextFormats:
      bibleTextHtml.includes("bible-user-format bold") ||
      bibleTextHtml.includes("bible-user-format italic") ||
      bibleTextHtml.includes("bible-user-format underline") ||
      bibleTextHtml.includes("bible-user-format double-underline") ||
      bibleTextHtml.includes("bible-user-format overline-underline") ||
      bibleTextHtml.includes("bible-user-format strike-through") ||
      bibleTextHtml.includes("bible-user-format uppercase") ||
      bibleTextHtml.includes("text-grey") ||
      bibleTextHtml.includes("text-red") ||
      bibleTextHtml.includes("text-blue") ||
      bibleTextHtml.includes("text-green") ||
      bibleTextHtml.includes("text-purple") ||
      bibleTextHtml.includes("text-yellow") ||
      bibleTextHtml.includes("text-orange") ||
      bibleTextHtml.includes("text-black")
  };
}


// ----------------------------------------------------
// Mini-editor history (undo / redo)
// ----------------------------------------------------
const MINI_EDITOR_HISTORY_LIMIT = 50;
let miniEditorUndoStack = [];
let miniEditorRedoStack = [];
let miniEditorHistorySignature = "";
let miniEditorHistoryReady = false;
let miniEditorHistoryApplying = false;
let miniEditorHistorySaveTimer = null;

function getMiniEditorHistorySnapshot() {
  const bibleText = document.getElementById("bible-text");
  const annotationLayer = document.getElementById("bible-annotation-layer");

  if (!bibleText) return null;

  return {
    bibleTextHtml: bibleText.innerHTML,
    annotationLayerHtml: annotationLayer ? annotationLayer.innerHTML : "",
    anchoredAnnotations:
      window.AnchoredAnnotations?.getState?.() || []
  };
}

function getMiniEditorHistorySignature(snapshot) {
  if (!snapshot) return "";

  return [
    snapshot.bibleTextHtml || "",
    snapshot.annotationLayerHtml || "",
    JSON.stringify(snapshot.anchoredAnnotations || [])
  ].join("::");
}

function initializeMiniEditorHistory() {
  const snapshot = getMiniEditorHistorySnapshot();
  if (!snapshot) return;

  miniEditorUndoStack = [snapshot];
  miniEditorRedoStack = [];
  miniEditorHistorySignature = getMiniEditorHistorySignature(snapshot);
  miniEditorHistoryReady = true;
  updateMiniEditorHistoryControls();
}

function updateMiniEditorHistoryControls() {
  const canUndo =
    miniEditorHistoryReady &&
    miniEditorUndoStack.length > 1;

  const canRedo =
    miniEditorHistoryReady &&
    miniEditorRedoStack.length > 0;

  document
    .querySelectorAll(
      '[onclick*="undoMiniEditorChange"]'
    )
    .forEach((button) => {
      button.disabled = !canUndo;
      button.classList.toggle(
        "history-button-disabled",
        !canUndo
      );
      button.setAttribute(
        "aria-disabled",
        String(!canUndo)
      );
    });

  document
    .querySelectorAll(
      '[onclick*="redoMiniEditorChange"]'
    )
    .forEach((button) => {
      button.disabled = !canRedo;
      button.classList.toggle(
        "history-button-disabled",
        !canRedo
      );
      button.setAttribute(
        "aria-disabled",
        String(!canRedo)
      );
    });
}

function recordMiniEditorHistorySnapshot() {
  if (!editorToolsUnlocked) return;
  if (!miniEditorLoaded) return;
  if (miniEditorApplyingState) return;
  if (miniEditorHistoryApplying) return;

  const snapshot = getMiniEditorHistorySnapshot();
  if (!snapshot) return;

  const signature = getMiniEditorHistorySignature(snapshot);
  if (!signature || signature === miniEditorHistorySignature) return;

  miniEditorUndoStack.push(snapshot);

  if (miniEditorUndoStack.length > MINI_EDITOR_HISTORY_LIMIT) {
    miniEditorUndoStack.shift();
  }

  miniEditorRedoStack = [];
  miniEditorHistorySignature = signature;
  miniEditorHistoryReady = true;
  updateMiniEditorHistoryControls();
}

function scheduleMiniEditorSaveAfterHistoryApply() {
  clearTimeout(miniEditorHistorySaveTimer);

  miniEditorHistorySaveTimer = setTimeout(() => {
    if (!miniEditorHistoryApplying) {
      scheduleMiniEditorSave();
    }
  }, 80);
}

function applyMiniEditorHistorySnapshot(snapshot) {
  const bibleText = document.getElementById("bible-text");
  const annotationLayer = document.getElementById("bible-annotation-layer");

  if (!bibleText || !snapshot) return;

  miniEditorApplyingState = true;
  miniEditorHistoryApplying = true;

  bibleText.innerHTML = snapshot.bibleTextHtml || "";

  if (annotationLayer) {
    annotationLayer.innerHTML = snapshot.annotationLayerHtml || "";
  }

  window.AnchoredAnnotations?.setState?.(
    snapshot.anchoredAnnotations || []
  );

  selectedDrawnAnnotation = null;
  currentShape = null;
  currentFreehandGroup = null;
  freehandSessionHasChanges = false;

  requestAnimationFrame(() => {
    ensureAllAnnotationMetadata();
    resizeAnnotationLayer();
    updateAnnotationLayoutWarning();

    if (typeof updateBibleZoomLayout === "function") {
      updateBibleZoomLayout();
    }

    window.AnchoredAnnotations?.render?.();
  });

  setTimeout(() => {
    miniEditorApplyingState = false;
    miniEditorHistoryApplying = false;
    miniEditorHistorySignature = getMiniEditorHistorySignature(snapshot);
    updateMiniEditorHistoryControls();
    scheduleMiniEditorSaveAfterHistoryApply();
  }, 120);
}

function undoMiniEditorChange() {
  if (currentFreehandGroup) {
    finalizeFreehandGroup({ recordHistory: true });
  }

  if (!miniEditorHistoryReady) {
    initializeMiniEditorHistory();
  }

  if (miniEditorUndoStack.length <= 1) return;

  const currentSnapshot = miniEditorUndoStack.pop();
  const previousSnapshot = miniEditorUndoStack[miniEditorUndoStack.length - 1];

  miniEditorRedoStack.push(currentSnapshot);
  updateMiniEditorHistoryControls();
  applyMiniEditorHistorySnapshot(previousSnapshot);
}

function redoMiniEditorChange() {
  if (currentFreehandGroup) {
    finalizeFreehandGroup({ recordHistory: true });
  }

  if (!miniEditorHistoryReady || miniEditorRedoStack.length === 0) return;

  const nextSnapshot = miniEditorRedoStack.pop();
  miniEditorUndoStack.push(nextSnapshot);
  updateMiniEditorHistoryControls();
  applyMiniEditorHistorySnapshot(nextSnapshot);
}

function isQuillEditorTarget(target) {
  return Boolean(target?.closest?.(".ql-editor"));
}

function isTypingTarget(target) {
  if (!target) return false;

  const tagName = target.tagName?.toLowerCase();

  return (
    tagName === "input" ||
    tagName === "textarea" ||
    tagName === "select" ||
    (target.isContentEditable && !target.closest?.("#bible-text"))
  );
}

function hasBibleSelectionContext() {
  const bibleText = document.getElementById("bible-text");
  const selection = window.getSelection();

  if (
    bibleText &&
    selection &&
    selection.rangeCount &&
    !selection.isCollapsed &&
    bibleText.contains(selection.getRangeAt(0).commonAncestorContainer)
  ) {
    return true;
  }

  return Boolean(savedBibleSelectionOffsets);
}

function handleMiniEditorKeyboardShortcuts(event) {
  if (!editorToolsUnlocked || !miniEditorReady) return;
  if (!event.ctrlKey && !event.metaKey) return;
  if (event.altKey) return;

  const key = event.key.toLowerCase();
  const target = event.target;

  // Let Quill handle its own note-editor shortcuts/history.
  if (isQuillEditorTarget(target)) return;

  if (key === "z") {
    event.preventDefault();

    if (event.shiftKey) {
      redoMiniEditorChange();
    } else {
      undoMiniEditorChange();
    }

    return;
  }

  if (key === "y") {
    event.preventDefault();
    redoMiniEditorChange();
    return;
  }

  if (isTypingTarget(target)) return;

  if (key === "b" && hasBibleSelectionContext()) {
    event.preventDefault();
    applyBibleFormat("bold");
    return;
  }

  if (key === "i" && hasBibleSelectionContext()) {
    event.preventDefault();
    applyBibleFormat("italic");
    return;
  }

  if (key === "u" && hasBibleSelectionContext()) {
    event.preventDefault();
    applyBibleFormat("underline");
    return;
  }
}

document.addEventListener("keydown", handleMiniEditorKeyboardShortcuts);


async function mirrorServerMiniEditorPageLocally(
  serverPage,
  pageIdentity
) {
  if (
    !editorAuthenticatedUserId ||
    !window.UserData?.cacheMiniEditorPageFromServer
  ) {
    return;
  }

  try {
    const urlParams = new URLSearchParams(window.location.search);

    await window.UserData.cacheMiniEditorPageFromServer(
      editorAuthenticatedUserId,
      serverPage,
      {
        ...pageIdentity,
        pageUrl: window.location.pathname + window.location.search,
        bibleName:
          urlParams.get("bibleAbbr") ||
          urlParams.get("abbr") ||
          "",
        bookChapterLabel: getCurrentBookChapterLabel()
      }
    );
  } catch (error) {
    // The server remains authoritative here. A local mirror failure must not
    // turn a successful online annotation load/save into an editor failure.
    console.warn(
      "Could not mirror mini-editor state into UserOfflineDB:",
      error
    );
  }
}

async function removeLocalMiniEditorMirror(pageIdentity) {
  if (
    !editorAuthenticatedUserId ||
    !window.UserData?.deleteCachedMiniEditorPage
  ) {
    return;
  }

  try {
    await window.UserData.deleteCachedMiniEditorPage(
      editorAuthenticatedUserId,
      pageIdentity
    );
  } catch (error) {
    // Keep normal online deletion behavior intact if local cleanup fails.
    console.warn(
      "Could not remove local mini-editor mirror:",
      error
    );
  }
}


async function queueCurrentMiniEditorStateLocally(
  pageIdentity,
  miniEditorJson,
  flags
) {
  if (
    !editorAuthenticatedUserId ||
    !window.UserData?.queueMiniEditorPageForSync
  ) {
    throw new Error("Offline annotation storage is not available.");
  }

  return window.UserData.queueMiniEditorPageForSync(
    editorAuthenticatedUserId,
    {
      ...pageIdentity,
      pageKey: miniEditorStoragePageKey || pageIdentity.pageKey,
      pageUrl: window.location.pathname + window.location.search,
      bibleName: getCurrentBibleName(),
      bookChapterLabel: getCurrentBookChapterLabel(),
      editorFence: miniEditorFence,
      authorizationGeneration: miniEditorAuthorizationGeneration,
      miniEditorJson,
      hasHighlights: flags.hasHighlights,
      hasDrawings: flags.hasDrawings,
      hasTextFormats: flags.hasTextFormats,
      serverVersion: Number.isInteger(miniEditorVersion)
        ? miniEditorVersion
        : 0
    }
  );
}

async function queueCurrentMiniEditorDeleteLocally(pageIdentity) {
  if (
    !editorAuthenticatedUserId ||
    !window.UserData?.queueMiniEditorDeleteForSync
  ) {
    throw new Error("Offline annotation deletion storage is not available.");
  }

  return window.UserData.queueMiniEditorDeleteForSync(
    editorAuthenticatedUserId,
    {
      ...pageIdentity,
      pageKey: miniEditorStoragePageKey || pageIdentity.pageKey,
      pageUrl: window.location.pathname + window.location.search,
      bibleName: getCurrentBibleName(),
      bookChapterLabel: getCurrentBookChapterLabel(),
      editorFence: miniEditorFence,
      authorizationGeneration: miniEditorAuthorizationGeneration,
      serverVersion: Number.isInteger(miniEditorVersion)
        ? miniEditorVersion
        : 0
    }
  );
}

async function loadMiniEditorPageFromLocalCache(
  pageIdentity, context = null
) {
  context = context || { owner: String(editorAuthenticatedUserId || ""), pageKey: pageIdentity.pageKey,
    surface: "mini", editGeneration: miniLocalEditGeneration,
    authorizationGeneration: await window.UserOfflineDB.getAuthorizationGeneration() };
  if (!await editorLoadContextIsCurrent(context)) return;
  const cached =
    await window.UserData
      ?.getCachedMiniEditorPage?.(
        context.owner,
        pageIdentity
      );

  if (!await editorLoadContextIsCurrent(context)) return;
  const verifiedFence = await getEditorFenceForLoad(context, cached?.pageKey || pageIdentity.pageKey);
  if (!await editorLoadContextIsCurrent(context)) return;
  miniEditorFence = verifiedFence;
  miniEditorAuthorizationGeneration = context.authorizationGeneration;

  miniEditorVersion =
    Number(cached?.serverVersion) || 0;

  miniEditorStoragePageKey =
    cached?.pageKey ||
    pageIdentity.pageKey;

  if (
    cached &&
    cached.deleted !== true &&
    cached.miniEditorJson
  ) {
    applyMiniEditorState(
      cached.miniEditorJson
    );
  } else {
    clearSavedMiniEditorStateForRenderedChapter();
  }

  miniEditorLoaded = true;
  updateMiniEditorRecoveryControl(cached);
  void updateGroupedDeletionRecoveryControl(context, "mini_editor_page");
  initializeMiniEditorHistory();
  startBibleLayoutObservers();
  startMiniEditorObserver();
  await finishMiniEditorReadiness(context);
}

function updateMiniEditorRecoveryControl(record) {
  const status = getEditorSaveStatusElement();
  if (!status?.parentElement) return;
  let button = document.getElementById("mini-editor-retained-recovery");
  if (!record?.recoveryRequired) { button?.remove(); return; }
  if (!button) {
    button = document.createElement("button"); button.id = "mini-editor-retained-recovery";
    button.type = "button"; button.textContent = "Review saved annotations"; status.parentElement.appendChild(button);
  }
  setEditorSaveStatus("Annotations saved on this device only; recovery required before synchronization");
  const owner = editorAuthenticatedUserId, pageKey = record.pageKey;
  button.onclick = async () => {
    const stillCurrent = () => editorAuthenticatedUserId === owner && miniEditorStoragePageKey === pageKey;
    try {
      const review = await window.UserData.reviewRecoveredMiniEditor(owner, pageKey);
      if (!stillCurrent()) return;
      if (!window.AppConflictDialog?.show) throw new Error("The annotation review dialog is unavailable. Your edit remains saved on this device.");
      window.AppConflictDialog.show({ title: "Review saved annotations",
        message: review.serverPage ? `Your saved annotations are displayed on this page. Server version ${review.serverPage.version} contains: ${JSON.stringify(review.serverPage.mini_editor_json || {})}` : "Your saved annotations are displayed on this page. The server annotations were deleted.",
        detail: review.serverPage ? "Applying replaces the current server annotations with the saved annotations on this device. Choose Decide later to preserve both for review." : "Recreate these saved annotations, or keep them on this device for later. A new server record will not be overwritten.",
        primaryLabel: review.serverPage ? "Apply saved edit" : "Recreate saved edit", secondaryLabel: "Decide later",
        onPrimary: async () => {
          if (!stillCurrent()) return;
          try {
            await window.UserData.applyReviewedMiniEditor(owner, review);
            if (!stillCurrent()) return;
            if (review.serverPage) button.remove(); setEditorSaveStatus("Annotations saved on this device; waiting to synchronize");
          } catch (error) { if (stillCurrent()) setEditorSaveStatus(error.message || "Recovery failed; annotations remain saved on this device."); }
        }
      });
    } catch (error) { if (stillCurrent()) setEditorSaveStatus(error.message || "Annotations remain saved on this device."); }
  };
}

async function loadMiniEditorPage() {
  if (!editorToolsUnlocked) return;

  if (miniEmergencyDirty) {
    preserveVerseEmergencyBeforeClear(true);
    setEditorSaveStatus("Unsaved annotations remain in this window. Save them before loading other content.");
    return;
  }
  miniEditorReady = false;
  updateEditorReadiness();
  setEditorSaveStatus("Loading annotations...");

  if (editorStorageAtRisk && miniEmergencyDirty && !confirm("Your annotations may not be saved on this device. Leave them open to export a recovery snapshot? Choose Cancel to stay.")) return;

  const pageIdentity =
    getCurrentBiblePageIdentity();

  if (!pageIdentity) return;

  const loadContext = { owner: String(editorAuthenticatedUserId || ""), pageKey: pageIdentity.pageKey,
    surface: "mini", editGeneration: miniLocalEditGeneration,
    authorizationGeneration: await window.UserOfflineDB.getAuthorizationGeneration() };
  if (!await editorLoadContextIsCurrent(loadContext)) return;

  updateMiniEditorRecoveryControl(null);

  miniEditorConflictActive = false;
  miniEditorStoragePageKey =
    pageIdentity.pageKey;

  rememberPristineBibleTextForPage(
    pageIdentity
  );

  /*
   * Clear the previous chapter's annotation state before loading this chapter.
   * This keeps chapter data isolated even when the next chapter has no saved
   * annotation record.
   */
  clearSavedMiniEditorStateForRenderedChapter();

  if (editorShouldQueueLocally()) {
    await loadMiniEditorPageFromLocalCache(
      pageIdentity, loadContext
    );
    return;
  }

  const cachedMiniEditorPage =
    await window.UserData
      ?.getCachedMiniEditorPage?.(
        editorAuthenticatedUserId,
        pageIdentity
      );

  if (cachedMiniEditorPage && cachedMiniEditorPage.deleted !== true && cachedMiniEditorPage.miniEditorJson) {
    await loadMiniEditorPageFromLocalCache(pageIdentity, loadContext);
    if (!await editorLoadContextIsCurrent(loadContext)) return;
  }

  if (
    cachedMiniEditorPage?.syncStatus === "pending" ||
    cachedMiniEditorPage?.syncStatus === "conflict"
  ) {
    await loadMiniEditorPageFromLocalCache(
      pageIdentity, loadContext
    );

    if (
      cachedMiniEditorPage.syncStatus === "pending"
    ) {
      window.UserData?.scheduleFlush?.(0);
    }

    return;
  }

  try {
    const loadParams =
      new URLSearchParams({
        pageKey: pageIdentity.pageKey,
        bibleVersionID:
          pageIdentity.bibleVersionID,
        bibleChapterID:
          pageIdentity.bibleChapterID
      });

    if (!await editorLoadContextIsCurrent(loadContext)) return;
    const response = await window.UserData.studyOwnerFetch(loadContext.owner,
      `/api/mini-editor-page?${loadParams.toString()}`,
      {
        method: "GET",
        credentials: "include",
        cache: "no-store"
      }
    );

    const result = await response.json();

    if (!await editorLoadContextIsCurrent(loadContext)) return;
    if (result.page && (String(result.page.user_id || "") !== loadContext.owner ||
        (String(result.page.page_key || "") !== String(pageIdentity.pageKey) &&
          !(pageIdentity.bibleVersionID && pageIdentity.bibleChapterID &&
            String(result.page.bible_version_id || "") === String(pageIdentity.bibleVersionID) &&
            String(result.page.bible_chapter_id || "") === String(pageIdentity.bibleChapterID))))) {
      throw new Error("The annotations response does not match this owner and page.");
    }

    if (!response.ok) {
      throw new Error(
        result.message ||
        `Failed to load mini-editor page. Status: ${response.status}`
      );
    }

    const verifiedFence = await getEditorFenceForLoad(loadContext, result.page?.page_key || pageIdentity.pageKey);
    if (!await editorLoadContextIsCurrent(loadContext)) return;
    miniEditorFence = verifiedFence;
    miniEditorAuthorizationGeneration = loadContext.authorizationGeneration;

    miniEditorVersion =
      result.page?.version
        ? Number(result.page.version)
        : 0;

    miniEditorStoragePageKey =
      result.page?.page_key ||
      pageIdentity.pageKey;

    if (
      result.page &&
      result.page.mini_editor_json
    ) {
      const savedState =
        typeof result.page.mini_editor_json ===
          "string"
          ? JSON.parse(
              result.page.mini_editor_json
            )
          : result.page.mini_editor_json;

      applyMiniEditorState(savedState);
    }

    if (result.page) {
      await mirrorServerMiniEditorPageLocally(
        result.page,
        pageIdentity
      );
    }

    if (!await editorLoadContextIsCurrent(loadContext)) return;
    miniEditorLoaded = true;
    initializeMiniEditorHistory();
    startBibleLayoutObservers();
    startMiniEditorObserver();
    await finishMiniEditorReadiness(loadContext);
  } catch (error) {
    if (!await editorLoadContextIsCurrent(loadContext)) return;
    console.warn(
      "Using local mini-editor data because the server could not be reached:",
      error
    );

    await loadMiniEditorPageFromLocalCache(
      pageIdentity, loadContext
    );
  }
}

async function reloadMiniEditorPageAfterChapterRender() {
  if (!editorToolsUnlocked) return;

  if (miniEmergencyDirty) {
    preserveVerseEmergencyBeforeClear(true);
    setEditorSaveStatus("Unsaved annotations remain in this window. Save them before loading other content.");
    return;
  }
  miniEditorReady = false;
  updateEditorReadiness();

  clearTimeout(miniEditorSaveTimer);

  if (miniEditorObserver) {
    miniEditorObserver.disconnect();
    miniEditorObserver = null;
  }

  miniEditorLoaded = false;
  miniEditorVersion = 0;
  miniEditorStoragePageKey = "";
  miniEditorHistoryReady = false;
  miniEditorUndoStack = [];
  miniEditorRedoStack = [];
  miniEditorHistorySignature = "";

  await loadMiniEditorPage();
}

async function saveMiniEditorPage() {
  if (!editorToolsUnlocked) return;
  if (!miniEditorLoaded) return;

  const pageIdentity =
    getCurrentBiblePageIdentity();

  if (!pageIdentity) return;
  const localEditGeneration = miniLocalEditGeneration;
  const saveOwner = editorAuthenticatedUserId;

  const miniEditorJson =
    getMiniEditorState();

  if (!miniEditorJson) return;

  const flags =
    getMiniEditorFlags(miniEditorJson);

  try {
    const queueOnly =
      editorShouldQueueLocally();

    if (
      !flags.hasHighlights &&
      !flags.hasDrawings &&
      !flags.hasTextFormats
    ) {
      const queuedDelete =
        await queueCurrentMiniEditorDeleteLocally(
          pageIdentity
        );

      if (queuedDelete?.queued === false) {
        miniEditorVersion = 0;
        console.log(
          "Empty mini-editor state cleared locally"
        );
        setEditorSaveStatus("Saved");
        return;
      }

      if (queueOnly) {
        console.log(
          "Empty mini-editor state saved locally for later sync"
        );
        setEditorSaveStatus(
          "Saved on this device"
        );
        return;
      }

      await window.UserData.flushOutbox();

      const cachedAfterDelete =
        await window.UserData
          .getCachedMiniEditorPage(
            editorAuthenticatedUserId,
            {
              ...pageIdentity,
              pageKey:
                miniEditorStoragePageKey ||
                pageIdentity.pageKey
            }
          );

      if (
        cachedAfterDelete?.syncStatus ===
        "conflict"
      ) {
        const conflictError = new Error(
          "This Bible page changed on another device."
        );
        conflictError.code =
          "MINI_EDITOR_VERSION_CONFLICT";
        conflictError.data = {
          latestPage:
            cachedAfterDelete.conflictRemote ||
            null
        };
        throw conflictError;
      }

      if (
        cachedAfterDelete?.syncStatus ===
          "pending" ||
        cachedAfterDelete?.syncStatus ===
          "sending"
      ) {
        console.log(
          "Mini-editor delete remains queued for synchronization"
        );
        setEditorSaveStatus(
          "Saved on this device"
        );
        return;
      }

      if (cachedAfterDelete) {
        throw new Error(
          "The synchronized mini-editor delete did not clear the local mirror."
        );
      }

      miniEditorVersion = 0;
      console.log(
        "Empty mini-editor page deleted"
      );
      setEditorSaveStatus("Saved");
      return;
    }

    const localSave = await queueCurrentMiniEditorStateLocally(
      pageIdentity,
      miniEditorJson,
      flags
    );
    if (localSave?.staleEditorContext) {
      preserveVerseEmergencyBeforeClear(true);
      setEditorSaveStatus("These annotations were retained on this device for review because their editor context changed; they have not synchronized.");
      return;
    }
    if (localEditGeneration === miniLocalEditGeneration) miniEmergencyDirty = false;
    if (localSave?.recoveryRequired) updateMiniEditorRecoveryControl(localSave.page);

    if (queueOnly) {
      console.log(
        "Mini-editor state saved locally for later sync"
      );
      setEditorSaveStatus(
        localSave?.recoveryRequired ? "Annotations saved on this device only; recovery required before synchronization" : "Saved on this device"
      );
      return;
    }

    await window.UserData.flushOutbox();

    const cachedAfterSave =
      await window.UserData
        .getCachedMiniEditorPage(
          editorAuthenticatedUserId,
          {
            ...pageIdentity,
            pageKey:
              miniEditorStoragePageKey ||
              pageIdentity.pageKey
          }
        );

    if (
      cachedAfterSave?.syncStatus ===
      "conflict"
    ) {
      const conflictError = new Error(
        "This Bible page changed on another device."
      );
      conflictError.code =
        "MINI_EDITOR_VERSION_CONFLICT";
      conflictError.data = {
        latestPage:
          cachedAfterSave.conflictRemote ||
          null
      };
      throw conflictError;
    }

    if (
      cachedAfterSave?.syncStatus ===
        "pending" ||
      cachedAfterSave?.syncStatus ===
        "sending"
    ) {
      console.log(
        "Mini-editor state remains queued for synchronization"
      );
      setEditorSaveStatus(
        cachedAfterSave?.recoveryRequired ? "Annotations saved on this device only; recovery required before synchronization" : "Saved on this device"
      );
      return;
    }

    if (!cachedAfterSave) {
      throw new Error(
        "The synchronized mini-editor record is unavailable locally."
      );
    }

    miniEditorVersion =
      Number(
        cachedAfterSave.serverVersion
      ) || miniEditorVersion;

    miniEditorStoragePageKey =
      cachedAfterSave.pageKey ||
      miniEditorStoragePageKey ||
      pageIdentity.pageKey;

    console.log("Mini-editor page saved");
    setEditorSaveStatus("Saved");
  } catch (error) {
    if (["OWNER_AUTHORIZATION_CHANGED", "STUDY_OWNER_CONTEXT_CHANGED", "STUDY_OWNER_VERIFICATION_TIMEOUT"].includes(error?.code)) {
      if (editorAuthenticatedUserId === saveOwner) {
        preserveVerseEmergencyBeforeClear(true);
        setEditorSaveStatus("Authorization changed. Unsaved annotations remain in this window and are not confirmed saved.");
      }
      return;
    }
    window.UserOfflineDB?.reportStorageFailure?.(error);
    if (
      editorPageIsLeaving ||
      document.visibilityState === "hidden"
    ) {
      return;
    }

    console.error(
      "Save mini-editor page error:",
      error
    );

    if (
      error?.code ===
      "MINI_EDITOR_VERSION_CONFLICT"
    ) {
      miniEditorConflictActive = true;
      setEditorSaveStatus(
        "Conflict - newer updates exist"
      );
      showEditorVersionConflict({
        key:
          `mini:${pageIdentity.pageKey}:` +
          `${
            error?.data?.latestPage?.version ||
            "newer"
          }`,
        onLoadLatest: () => {
          reloadMiniEditorPageAfterChapterRender();
        }
      });
      return;
    }

    setEditorSaveStatus("Save failed");
  }
}

function scheduleMiniEditorSave() {
  if (!editorToolsUnlocked) return;
  if (miniEditorApplyingState) return;
  if (!miniEditorLoaded) {
    miniLocalEditGeneration += 1;
    miniEmergencyDirty = true;
    preserveVerseEmergencyBeforeClear(true);
    setEditorSaveStatus("Annotations are not saved and remain only in this window. Keep it open; plain-text copies cannot preserve drawings.");
    return;
  }
  if (miniEditorConflictActive) return;

  miniLocalEditGeneration += 1; miniEmergencyDirty = true;
  if (editorStorageAtRisk) window.dispatchEvent(new CustomEvent("user-offline-db-availability", { detail: window.UserOfflineDB?.getAvailability?.() || { status: "unavailable" } }));

  setEditorSaveStatus("Saving...");

  clearTimeout(miniEditorSaveTimer);

  miniEditorSaveTimer = setTimeout(() => {
    miniEditorSaveQueue = miniEditorSaveQueue.then(() => saveMiniEditorPage());
  }, 1200);
}

document.addEventListener("input", (event) => {
  if (!miniEditorLoaded && event.isTrusted && event.target?.closest?.("#bible-text")) {
    scheduleMiniEditorSave();
  }
});

function startMiniEditorObserver() {
  const bibleText = document.getElementById("bible-text");
  const annotationLayer = document.getElementById("bible-annotation-layer");

  if (!bibleText) {
    console.warn("Mini-editor target elements missing. Retrying...");
    return;
  }

  // Disconnect any active duplicate instance
  if (miniEditorObserver) {
    miniEditorObserver.disconnect();
  }

  miniEditorObserver = new MutationObserver((mutations) => {
    // Avoid triggering save if the change was programmatically applied via load
    if (miniEditorApplyingState) return;

    const hasSavableChange = mutations.some((mutation) => {
      // Ignore annotation-layer sizing performed by resizeAnnotationLayer().
      // These are layout-only changes and should not trigger autosave.
      if (
        mutation.type === "attributes" &&
        mutation.target === annotationLayer &&
        ["width", "height", "viewBox", "style", "preserveAspectRatio"].includes(
          mutation.attributeName
        )
      ) {
        return false;
      }

      // Ignore metadata updates added for layout warnings. These are internal
      // bookkeeping changes, not user edits, and must not start an autosave loop.
      if (isAnnotationMetadataOnlyMutation(mutation)) {
        return false;
      }

      if (isSelectionOnlyClassMutation(mutation)) {
        return false;
      }

      return true;
    });

    if (hasSavableChange) {
      scheduleMiniEditorSave();
    }
  });

  miniEditorObserver.observe(bibleText, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeOldValue: true,
    characterData: true
  });

  if (annotationLayer) {
    miniEditorObserver.observe(annotationLayer, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true
    });
  }
  console.log("Mini-editor mutation observers attached successfully.");
}

// ----------------------------------------------------
// Mini-editor selection memory
// ----------------------------------------------------
let savedBibleSelectionOffsets = null;
let savedBibleSelectionTimestamp = 0;

function getTextOffsetWithinElement(root, targetNode, targetOffset) {
  let offset = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

  while (walker.nextNode()) {
    const node = walker.currentNode;

    if (node === targetNode) {
      return offset + targetOffset;
    }

    offset += node.nodeValue.length;
  }

  return offset;
}

function getRangeFromTextOffsets(root, startOffset, endOffset) {
  const range = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

  let currentOffset = 0;
  let startSet = false;
  let endSet = false;

  while (walker.nextNode()) {
    const node = walker.currentNode;
    const nodeLength = node.nodeValue.length;
    const nodeStart = currentOffset;
    const nodeEnd = currentOffset + nodeLength;

    if (!startSet && startOffset >= nodeStart && startOffset <= nodeEnd) {
      range.setStart(node, startOffset - nodeStart);
      startSet = true;
    }

    if (!endSet && endOffset >= nodeStart && endOffset <= nodeEnd) {
      range.setEnd(node, endOffset - nodeStart);
      endSet = true;
      break;
    }

    currentOffset = nodeEnd;
  }

  return startSet && endSet ? range : null;
}

function saveBibleSelection() {
  const selection = window.getSelection();
  const bibleText = document.getElementById("bible-text");

  if (!selection || !selection.rangeCount || selection.isCollapsed || !bibleText) {
    return;
  }

  const range = selection.getRangeAt(0);

  if (!bibleText.contains(range.commonAncestorContainer)) {
    return;
  }

  const start = getTextOffsetWithinElement(
    bibleText,
    range.startContainer,
    range.startOffset
  );

  const end = getTextOffsetWithinElement(
    bibleText,
    range.endContainer,
    range.endOffset
  );

  if (start === end) {
    return;
  }

  savedBibleSelectionOffsets = { start, end };
  savedBibleSelectionTimestamp = Date.now();
}

function restoreBibleSelection() {
  const bibleText = document.getElementById("bible-text");

  if (!savedBibleSelectionOffsets || !bibleText) {
    return false;
  }

  const range = getRangeFromTextOffsets(
    bibleText,
    savedBibleSelectionOffsets.start,
    savedBibleSelectionOffsets.end
  );

  if (!range) {
    return false;
  }

  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);

  return true;
}

function rememberCurrentSelectionOffsets() {
  saveBibleSelection();
}

function clearSavedBibleSelection() {
  savedBibleSelectionOffsets = null;
  savedBibleSelectionTimestamp = 0;
}

function clearAllRememberedBibleSelections() {
  clearSavedBibleSelection();

  if (window.AnchoredAnnotations?.clearRememberedSelection) {
    window.AnchoredAnnotations.clearRememberedSelection();
  }
}

function getLiveBibleSelectionRange() {
  const selection = window.getSelection();
  const bibleText = document.getElementById("bible-text");

  if (!selection || !selection.rangeCount || selection.isCollapsed || !bibleText) {
    return null;
  }

  const range = selection.getRangeAt(0);

  if (!bibleText.contains(range.commonAncestorContainer)) {
    return null;
  }

  return range.cloneRange();
}

function getRecentSavedBibleSelectionRange(maxAgeMs = 60000) {
  const bibleText = document.getElementById("bible-text");

  if (!savedBibleSelectionOffsets || !bibleText) {
    return null;
  }

  if (Date.now() - savedBibleSelectionTimestamp > maxAgeMs) {
    return null;
  }

  const range = getRangeFromTextOffsets(
    bibleText,
    savedBibleSelectionOffsets.start,
    savedBibleSelectionOffsets.end
  );

  if (!range || range.collapsed) {
    return null;
  }

  return range;
}

function getClearTargetBibleSelectionRange() {
  return getLiveBibleSelectionRange() || getRecentSavedBibleSelectionRange();
}

document.addEventListener("selectionchange", saveBibleSelection);

// Selection memory is only a temporary bridge between visible Bible text and
// mini-toolbar controls. Clicking anywhere outside the mini-toolbar means the
// user has intentionally left that selection, so no formatting/drawing action
// may reuse an invisible old range.
document.addEventListener("pointerdown", (event) => {
  const target = event.target;

  if (!(target instanceof Element)) return;

  if (target.closest("#bible-mini-toolbar")) {
    return;
  }

  clearAllRememberedBibleSelections();
});

// ----------------------------------------------------
// Mini-editor text formatting
// ----------------------------------------------------
function applyBibleFormat(className) {
  if (!editorToolsUnlocked || !miniEditorReady) return;
  restoreBibleSelection();

  const selection = window.getSelection();
  const bibleText = document.getElementById("bible-text");

  if (!selection || !selection.rangeCount || selection.isCollapsed || !bibleText) {
    return;
  }

  const range = selection.getRangeAt(0);

  if (!bibleText.contains(range.commonAncestorContainer)) {
    return;
  }

  saveBibleSelection();
  wrapSelectedTextNodes(range, className);
  restoreBibleSelection();
  recordMiniEditorHistorySnapshot();
}

function wrapSelectedTextNodes(range, className) {
  const bibleText = document.getElementById("bible-text");
  if (!bibleText) return;

  const textNodes = [];
  const walker = document.createTreeWalker(
    bibleText,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (!node.nodeValue.trim() || !range.intersectsNode(node)) {
          return NodeFilter.FILTER_REJECT;
        }

        return NodeFilter.FILTER_ACCEPT;
      }
    }
  );

  while (walker.nextNode()) {
    textNodes.push(walker.currentNode);
  }

  textNodes.forEach((textNode) => {
    wrapTextNodePart(textNode, range, className);
  });
}

function wrapTextNodePart(textNode, range, className) {
  let startOffset = 0;
  let endOffset = textNode.nodeValue.length;

  if (textNode === range.startContainer) {
    startOffset = range.startOffset;
  }

  if (textNode === range.endContainer) {
    endOffset = range.endOffset;
  }

  if (startOffset >= endOffset) return;

  const selectedRange = document.createRange();
  selectedRange.setStart(textNode, startOffset);
  selectedRange.setEnd(textNode, endOffset);

  const span = document.createElement("span");
  span.classList.add("bible-user-format", className);
  selectedRange.surroundContents(span);
}

function clearBibleSelectionFormat() {
  const bibleText = document.getElementById("bible-text");
  const range = getClearTargetBibleSelectionRange();

  if (!bibleText || !range || range.collapsed) {
    return false;
  }

  const selectedOffsets = {
    start: getTextOffsetWithinElement(
      bibleText,
      range.startContainer,
      range.startOffset
    ),
    end: getTextOffsetWithinElement(
      bibleText,
      range.endContainer,
      range.endOffset
    )
  };

  let changed = false;

  if (window.AnchoredAnnotations?.clearIntersectingRange?.(range.cloneRange())) {
    changed = true;
  }

  const formattingRange = getRangeFromTextOffsets(
    bibleText,
    selectedOffsets.start,
    selectedOffsets.end
  );

  if (
    formattingRange &&
    removeBibleUserFormattingFromRange(formattingRange)
  ) {
    changed = true;
  }

  savedBibleSelectionOffsets = null;
  savedBibleSelectionTimestamp = 0;

  const selection = window.getSelection();

  if (selection) {
    selection.removeAllRanges();
  }

  if (changed) {
    recordMiniEditorHistorySnapshot();
    scheduleMiniEditorSave();
  }

  return changed;
}

function removeBibleUserFormattingFromRange(range) {
  const bibleText = document.getElementById("bible-text");

  if (!bibleText || !range || range.collapsed) {
    return false;
  }

  const formattedSpans = Array.from(
    bibleText.querySelectorAll(".bible-user-format")
  ).filter((span) => {
    try {
      return range.intersectsNode(span);
    } catch (error) {
      return false;
    }
  });

  if (!formattedSpans.length) {
    return false;
  }

  formattedSpans.forEach(unwrapElement);
  bibleText.normalize();

  return true;
}

function unwrapElement(element) {
  const parent = element.parentNode;
  if (!parent) return;

  while (element.firstChild) {
    parent.insertBefore(element.firstChild, element);
  }

  parent.removeChild(element);
  parent.normalize();
}

// ----------------------------------------------------
// Mini-editor drawing tools
// ----------------------------------------------------
let activeDrawingTool = null;
let isDrawing = false;
let startX = 0;
let startY = 0;
let currentShape = null;
let selectedDrawnAnnotation = null;
let freehandPoints = [];
let currentFreehandGroup = null;
let freehandSessionHasChanges = false;
let freehandGroupCounter = 0;
let activePointerId = null;
let activePointerType = null;

const ANCHORED_DRAWING_TOOL_LABELS = {
  circle: "Circle",
  square: "Square",
  bracket: "Bracket"
};

const ANCHORED_DRAWING_TOOLS =
  new Set(Object.keys(ANCHORED_DRAWING_TOOL_LABELS));

const FREEHAND_GROUP_TOUCH_PADDING = 10;
const FREEHAND_ACTIVE_SESSION_PADDING = 28;
const ANNOTATION_LAYOUT_WARNING_THRESHOLD = 40;
let annotationLayoutWarningDismissed = false;
let annotationLayoutBaselineWidth = null;
let annotationLayoutBaselineViewportWidth = null;
const LAYOUT_SENSITIVE_ANNOTATION_SELECTOR =
  ".freehand-group";

const ANNOTATION_METADATA_ATTRIBUTE_NAMES = new Set([
  "data-annotation-id",
  "data-annotation-type",
  "data-anchor-type",
  "data-created-width",
  "data-created-height",
  "data-created-viewport-width",
  "data-created-viewport-height",
  "data-created-pathname",
  "data-bounds-x",
  "data-bounds-y",
  "data-bounds-width",
  "data-bounds-height"
]);

function setDatasetValueIfChanged(element, key, value) {
  if (!element) return;

  const stringValue = String(value);

  if (element.dataset[key] !== stringValue) {
    element.dataset[key] = stringValue;
  }
}

function isAnnotationMetadataAttribute(attributeName) {
  return ANNOTATION_METADATA_ATTRIBUTE_NAMES.has(attributeName);
}

function isAnnotationMetadataOnlyMutation(mutation) {
  return (
    mutation.type === "attributes" &&
    isAnnotationMetadataAttribute(mutation.attributeName) &&
    mutation.target instanceof Element &&
    mutation.target.matches?.(LAYOUT_SENSITIVE_ANNOTATION_SELECTOR)
  );
}

const ANNOTATION_SELECTION_CLASS_NAMES = new Set([
  "selected-annotation",
  "anchored-inline-selected"
]);

function getClassSetFromValue(classValue = "") {
  return new Set(
    String(classValue)
      .split(/\s+/)
      .map((className) => className.trim())
      .filter(Boolean)
  );
}

function areClassSetsEqual(firstSet, secondSet) {
  if (firstSet.size !== secondSet.size) return false;

  for (const value of firstSet) {
    if (!secondSet.has(value)) return false;
  }

  return true;
}

function removeSelectionClassesFromSet(classSet) {
  const result = new Set(classSet);

  ANNOTATION_SELECTION_CLASS_NAMES.forEach((className) => {
    result.delete(className);
  });

  return result;
}

function isSelectionOnlyClassMutation(mutation) {
  if (
    mutation.type !== "attributes" ||
    mutation.attributeName !== "class" ||
    !(mutation.target instanceof Element)
  ) {
    return false;
  }

  const previousClasses = getClassSetFromValue(mutation.oldValue || "");
  const currentClasses = getClassSetFromValue(
    mutation.target.getAttribute("class") || ""
  );

  const previousWithoutSelection =
    removeSelectionClassesFromSet(previousClasses);
  const currentWithoutSelection =
    removeSelectionClassesFromSet(currentClasses);

  return areClassSetsEqual(previousWithoutSelection, currentWithoutSelection);
}

const drawingArea = document.getElementById("bible-drawing-area");
const annotationLayer = document.getElementById("bible-annotation-layer");

function getBibleTextLayoutMetrics() {
  const bibleText = document.getElementById("bible-text");

  if (!bibleText) {
    return { width: 0, height: 0 };
  }

  const rect = bibleText.getBoundingClientRect();

  return {
    width: Math.round(rect.width || bibleText.clientWidth || bibleText.scrollWidth || 0),
    height: Math.round(bibleText.scrollHeight || rect.height || bibleText.clientHeight || 0)
  };
}

function getAnnotationIdPrefix(type) {
  if (type === "freehand") return "freehand";
  if (type === "circle") return "circle";
  if (type === "square") return "square";
  return "annotation";
}

function createAnnotationId(type) {
  return `${getAnnotationIdPrefix(type)}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function getAnnotationType(element) {
  if (!element) return "annotation";
  if (element.classList.contains("freehand-group")) return "freehand";
  if (element.classList.contains("circle")) return "circle";
  if (element.classList.contains("square")) return "square";
  return element.dataset.annotationType || "annotation";
}

function addAnnotationMetadata(element, options = {}) {
  if (!element) return;

  const type = options.type || getAnnotationType(element);
  const metrics = getBibleTextLayoutMetrics();

  if (!element.dataset.annotationId) {
    setDatasetValueIfChanged(element, "annotationId", createAnnotationId(type));
  }

  setDatasetValueIfChanged(element, "annotationType", type);

  if (!element.dataset.anchorType) {
    setDatasetValueIfChanged(element, "anchorType", "chapter-canvas");
  }

  if (!element.dataset.createdWidth) {
    setDatasetValueIfChanged(element, "createdWidth", metrics.width);
  }

  if (!element.dataset.createdHeight) {
    setDatasetValueIfChanged(element, "createdHeight", metrics.height);
  }

  if (!element.dataset.createdViewportWidth) {
    setDatasetValueIfChanged(element, "createdViewportWidth", Math.round(window.innerWidth || 0));
  }

  if (!element.dataset.createdViewportHeight) {
    setDatasetValueIfChanged(element, "createdViewportHeight", Math.round(window.innerHeight || 0));
  }

  if (!element.dataset.createdPathname) {
    setDatasetValueIfChanged(element, "createdPathname", window.location.pathname);
  }

  updateAnnotationBoundsMetadata(element);
}

function updateAnnotationBoundsMetadata(element) {
  if (!element || typeof element.getBBox !== "function") return;

  try {
    const box = element.getBBox();

    if (!Number.isFinite(box.width) || !Number.isFinite(box.height)) return;

    setDatasetValueIfChanged(element, "boundsX", Math.round(box.x));
    setDatasetValueIfChanged(element, "boundsY", Math.round(box.y));
    setDatasetValueIfChanged(element, "boundsWidth", Math.round(box.width));
    setDatasetValueIfChanged(element, "boundsHeight", Math.round(box.height));
  } catch (error) {
    // getBBox can fail while an SVG object is detached or not rendered yet.
  }
}

function ensureAllAnnotationMetadata() {
  if (!annotationLayer) return;

  annotationLayer
    .querySelectorAll(LAYOUT_SENSITIVE_ANNOTATION_SELECTOR)
    .forEach((annotation) => {
      addAnnotationMetadata(annotation, {
        type: getAnnotationType(annotation)
      });
    });
}

function hasLayoutSensitiveAnnotations() {
  return Boolean(
    annotationLayer?.querySelector(LAYOUT_SENSITIVE_ANNOTATION_SELECTOR)
  );
}

function ensureAnnotationLayoutWarningElement() {
  let warning = document.getElementById("annotation-layout-warning");

  if (warning) return warning;

  warning = document.createElement("div");
  warning.id = "annotation-layout-warning";
  warning.className = "annotation-layout-warning";
  warning.setAttribute("role", "status");
  warning.setAttribute("aria-live", "polite");
  warning.hidden = true;

  const message = document.createElement("div");
  message.className = "annotation-layout-warning__message";
  message.textContent =
    "Visual annotations may not align at this display size. Return near the original window size for best alignment.";

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "annotation-layout-warning__close";
  closeButton.setAttribute("aria-label", "Dismiss annotation alignment warning");
  closeButton.textContent = "×";
  closeButton.addEventListener("click", () => {
    annotationLayoutWarningDismissed = true;
    warning.hidden = true;
  });

  warning.appendChild(message);
  warning.appendChild(closeButton);

  document.body.appendChild(warning);

  return warning;
}

function getMaxAnnotationLayoutDifference(currentWidth) {
  if (!annotationLayer) return 0;

  const currentViewportWidth = Math.round(window.innerWidth || 0);

  return Array.from(
    annotationLayer.querySelectorAll(LAYOUT_SENSITIVE_ANNOTATION_SELECTOR)
  ).reduce((maxDifference, annotation) => {
    const createdContentWidth = Number(annotation.dataset.createdWidth);
    const createdViewportWidth = Number(annotation.dataset.createdViewportWidth);

    const contentDifference =
      Number.isFinite(createdContentWidth) && createdContentWidth > 0
        ? Math.abs(currentWidth - createdContentWidth)
        : 0;

    const viewportDifference =
      Number.isFinite(createdViewportWidth) && createdViewportWidth > 0
        ? Math.abs(currentViewportWidth - createdViewportWidth)
        : 0;

    return Math.max(maxDifference, contentDifference, viewportDifference);
  }, 0);
}

function updateAnnotationLayoutWarning() {
  const warning = ensureAnnotationLayoutWarningElement();

  if (warning) {
    warning.hidden = true;
  }

  annotationLayoutWarningDismissed = false;
}

function getCurrentBibleZoom() {
  const zoom = Number(window.currentBibleZoom);
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
}

function getDrawingCoordinates(event) {
  const layer = document.getElementById("bible-annotation-layer");

  if (layer) {
    const rect = layer.getBoundingClientRect();
    const viewBox = layer.viewBox && layer.viewBox.baseVal;

    if (rect.width > 0 && rect.height > 0 && viewBox) {
      return {
        x: viewBox.x + ((event.clientX - rect.left) / rect.width) * viewBox.width,
        y: viewBox.y + ((event.clientY - rect.top) / rect.height) * viewBox.height
      };
    }
  }

  if (!drawingArea) {
    return { x: 0, y: 0 };
  }

  const rect = drawingArea.getBoundingClientRect();
  const zoom = getCurrentBibleZoom();

  return {
    x: (event.clientX - rect.left) / zoom,
    y: (event.clientY - rect.top) / zoom
  };
}

function getAnnotationBaseSize(currentWidth, currentHeight) {
  const layer = document.getElementById("bible-annotation-layer");

  if (!layer) {
    return { width: currentWidth, height: currentHeight };
  }

  const annotations = Array.from(
    layer.querySelectorAll(LAYOUT_SENSITIVE_ANNOTATION_SELECTOR)
  );

  const widths = annotations
    .map((annotation) => Number(annotation.dataset.createdWidth))
    .filter((value) => Number.isFinite(value) && value > 0);

  const heights = annotations
    .map((annotation) => Number(annotation.dataset.createdHeight))
    .filter((value) => Number.isFinite(value) && value > 0);

  return {
    width: Math.max(currentWidth, ...widths),
    height: Math.max(currentHeight, ...heights)
  };
}

function resizeAnnotationLayer() {
  const bibleText = document.getElementById("bible-text");
  const layer = document.getElementById("bible-annotation-layer");

  if (!bibleText || !layer) return;

  const rect = bibleText.getBoundingClientRect();
  const currentWidth = Math.ceil(rect.width || bibleText.clientWidth || bibleText.scrollWidth || 1);
  const currentHeight = Math.ceil(bibleText.scrollHeight || rect.height || 1);
  const baseSize = getAnnotationBaseSize(currentWidth, currentHeight);

  // The displayed SVG follows the Bible text box. The viewBox can remain at
  // the original annotation size so coordinate-based drawings scale back when
  // the viewport returns to the original size instead of drifting off-screen.
  layer.setAttribute("width", String(currentWidth));
  layer.setAttribute("height", String(currentHeight));
  layer.setAttribute("viewBox", `0 0 ${Math.ceil(baseSize.width)} ${Math.ceil(baseSize.height)}`);
  layer.setAttribute("preserveAspectRatio", "none");
  layer.style.width = `${currentWidth}px`;
  layer.style.height = `${currentHeight}px`;
}

// ----------------------------------------------------
// The rest of the drawing engine remains perfectly intact...
// ----------------------------------------------------
function getExpandedBBox(element, padding = 0) {
  const box = element.getBBox();

  return {
    x: box.x - padding,
    y: box.y - padding,
    width: box.width + padding * 2,
    height: box.height + padding * 2,
    right: box.x + box.width + padding,
    bottom: box.y + box.height + padding
  };
}

function boxesOverlap(a, b) {
  return !(
    a.right < b.x ||
    a.x > b.right ||
    a.bottom < b.y ||
    a.y > b.bottom
  );
}

function freehandPathTouchesActiveSession(path) {
  if (!path || !currentFreehandGroup) return false;

  try {
    const pathBox = getExpandedBBox(path, FREEHAND_ACTIVE_SESSION_PADDING);
    const groupBox = getExpandedBBox(currentFreehandGroup, FREEHAND_ACTIVE_SESSION_PADDING);
    return boxesOverlap(pathBox, groupBox);
  } catch (error) {
    return false;
  }
}

function findTouchingFreehandGroups(path) {
  if (!annotationLayer) return [];

  const pathBox = getExpandedBBox(path, FREEHAND_GROUP_TOUCH_PADDING);

  return Array.from(annotationLayer.querySelectorAll(".freehand-group")).filter(
    (group) => {
      if (group.contains(path)) return false;

      const groupBox = getExpandedBBox(group, FREEHAND_GROUP_TOUCH_PADDING);
      return boxesOverlap(pathBox, groupBox);
    }
  );
}

function createFreehandGroup() {
  const newGroup = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "g"
  );

  newGroup.classList.add("drawn-annotation", "freehand-group");
  newGroup.dataset.groupId = `freehand-${freehandGroupCounter++}`;
  addAnnotationMetadata(newGroup, { type: "freehand" });
  annotationLayer.appendChild(newGroup);

  return newGroup;
}

function mergeFreehandGroups(targetGroup, groupsToMerge) {
  groupsToMerge.forEach((group) => {
    while (group.firstChild) {
      targetGroup.appendChild(group.firstChild);
    }

    group.remove();
  });

  updateAnnotationBoundsMetadata(targetGroup);
}

function attachFreehandPathToGroup(path) {
  if (currentFreehandGroup && freehandPathTouchesActiveSession(path)) {
    currentFreehandGroup.appendChild(path);
    updateAnnotationBoundsMetadata(currentFreehandGroup);
    updateAnnotationLayoutWarning();
    freehandSessionHasChanges = true;
    return;
  }

  if (currentFreehandGroup) {
    finalizeFreehandGroup({ recordHistory: true });
  }

  const touchingGroups = findTouchingFreehandGroups(path);

  if (touchingGroups.length === 0) {
    const group = createFreehandGroup();
    group.appendChild(path);
    updateAnnotationBoundsMetadata(group);
    updateAnnotationLayoutWarning();
    currentFreehandGroup = group;
    freehandSessionHasChanges = true;
    return;
  }

  const targetGroup = touchingGroups[0];
  targetGroup.appendChild(path);

  if (touchingGroups.length > 1) {
    mergeFreehandGroups(targetGroup, touchingGroups.slice(1));
  }

  updateAnnotationBoundsMetadata(targetGroup);
  updateAnnotationLayoutWarning();
  currentFreehandGroup = targetGroup;
  freehandSessionHasChanges = true;
}

function finalizeFreehandGroup(options = {}) {
  const shouldRecordHistory = Boolean(options.recordHistory);

  if (currentFreehandGroup) {
    updateAnnotationBoundsMetadata(currentFreehandGroup);
  }

  currentFreehandGroup = null;
  updateAnnotationLayoutWarning();

  if (shouldRecordHistory && freehandSessionHasChanges) {
    freehandSessionHasChanges = false;
    recordMiniEditorHistorySnapshot();
  } else if (!currentFreehandGroup) {
    freehandSessionHasChanges = false;
  }
}

const FREEHAND_WARNING_STORAGE_KEY =
  "boi-hide-freehand-warning";

let pendingFreehandWarningTool = null;

function shouldShowFreehandWarning() {
  if (window.UserPreferences?.read) {
    return (
      window.UserPreferences.read()
        .freehandWarningEnabled !== false
    );
  }

  try {
    return (
      window.localStorage.getItem(
        FREEHAND_WARNING_STORAGE_KEY
      ) !== "true"
    );
  } catch (error) {
    return true;
  }
}

function rememberFreehandWarningChoice(shouldHide) {
  if (!shouldHide) return;

  if (window.UserPreferences?.write) {
    window.UserPreferences.write({
      freehandWarningEnabled: false
    });
  }

  try {
    window.localStorage.setItem(
      FREEHAND_WARNING_STORAGE_KEY,
      "true"
    );
  } catch (error) {
    console.warn(
      "Could not save freehand warning preference:",
      error
    );
  }
}

function closeFreehandWarningDialog() {
  const dialog =
    document.getElementById(
      "freehandWarningDialog"
    );

  if (dialog) {
    dialog.classList.remove("is-open");
    dialog.setAttribute("hidden", "hidden");
  }

  pendingFreehandWarningTool = null;
}

function ensureFreehandWarningDialog() {
  let dialog =
    document.getElementById(
      "freehandWarningDialog"
    );

  if (dialog) {
    return dialog;
  }

  dialog = document.createElement("div");
  dialog.id = "freehandWarningDialog";
  dialog.className = "freehand-warning-dialog";
  dialog.setAttribute("hidden", "hidden");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  dialog.setAttribute(
    "aria-labelledby",
    "freehandWarningTitle"
  );

  dialog.innerHTML = `
    <div class="freehand-warning-card">
      <button
        type="button"
        class="freehand-warning-close"
        aria-label="Close freehand warning"
      >
        ×
      </button>
      <h3 id="freehandWarningTitle">Freehand drawing</h3>
      <p>
        Freehand drawings work best on the screen size where they were created.
        Alignment may vary on other devices.
      </p>
      <label class="freehand-warning-check">
        <input type="checkbox" id="freehandWarningDontShowAgain" />
        <span>Do not show this again</span>
      </label>
      <div class="freehand-warning-actions">
        <button
          type="button"
          class="freehand-warning-cancel"
        >
          Cancel
        </button>
        <button
          type="button"
          class="freehand-warning-continue"
        >
          Continue
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(dialog);

  dialog
    .querySelector(".freehand-warning-close")
    ?.addEventListener("click", () => {
      closeFreehandWarningDialog();
    });

  dialog
    .querySelector(".freehand-warning-cancel")
    ?.addEventListener("click", () => {
      closeFreehandWarningDialog();
    });

  dialog
    .querySelector(".freehand-warning-continue")
    ?.addEventListener("click", () => {
      const dontShowAgain =
        dialog.querySelector(
          "#freehandWarningDontShowAgain"
        )?.checked;

      rememberFreehandWarningChoice(
        Boolean(dontShowAgain)
      );

      const toolToActivate =
        pendingFreehandWarningTool;

      closeFreehandWarningDialog();

      if (toolToActivate === "freehand") {
        setDrawingTool(
          "freehand",
          { skipFreehandWarning: true }
        );
      }
    });

  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      closeFreehandWarningDialog();
    }
  });

  return dialog;
}

function showFreehandWarningDialog() {
  const dialog = ensureFreehandWarningDialog();

  pendingFreehandWarningTool = "freehand";

  dialog.removeAttribute("hidden");
  dialog.classList.add("is-open");

  const checkbox =
    dialog.querySelector(
      "#freehandWarningDontShowAgain"
    );

  if (checkbox) {
    checkbox.checked = false;
  }

  const continueButton =
    dialog.querySelector(
      ".freehand-warning-continue"
    );

  continueButton?.focus();
}

function setDrawingTool(tool, options = {}) {
  if (!drawingArea) return;
  if (tool && (!editorToolsUnlocked || !miniEditorReady)) return;

  if (ANCHORED_DRAWING_TOOLS.has(tool)) {
    if (!window.AnchoredAnnotations?.createFromCurrentSelection) {
      window.alert(
        "The responsive annotation tool is not loaded yet. Please refresh the page and try again."
      );
      return;
    }

    window.AnchoredAnnotations?.rememberCurrentSelection?.();

    const anchoredResult =
      window.AnchoredAnnotations.createFromCurrentSelection(tool);

    if (!anchoredResult?.created) {
      const toolLabel =
        ANCHORED_DRAWING_TOOL_LABELS[tool] || "this tool";

      window.alert(
        `Select Bible text first, then click ${toolLabel}.`
      );

      activeDrawingTool = null;
      drawingArea.classList.remove("drawing-mode");

      document.querySelectorAll("[data-drawing-tool]").forEach((button) => {
        button.classList.remove("active-tool");
      });

      const textButton = document.querySelector(
        '[data-drawing-tool="text"]'
      );

      textButton?.classList.add("active-tool");

      closeDrawMenu();
      closeMobileToolbarMenus();
      return;
    }

    if (currentFreehandGroup) {
      finalizeFreehandGroup({ recordHistory: true });
    }

    activeDrawingTool = null;
    drawingArea.classList.remove("drawing-mode");

    document.querySelectorAll("[data-drawing-tool]").forEach((button) => {
      button.classList.remove("active-tool");
    });

    const textButton = document.querySelector(
      '[data-drawing-tool="text"]'
    );

    textButton?.classList.add("active-tool");

    closeDrawMenu();
    closeMobileToolbarMenus();
    recordMiniEditorHistorySnapshot();
    scheduleMiniEditorSave();
    return;
  }

  const skipFreehandWarning =
    Boolean(options.skipFreehandWarning);

  if (
    tool === "freehand" &&
    activeDrawingTool !== "freehand" &&
    !skipFreehandWarning &&
    shouldShowFreehandWarning()
  ) {
    showFreehandWarningDialog();
    return;
  }

  if (activeDrawingTool === "freehand" && tool !== "freehand") {
    finalizeFreehandGroup({ recordHistory: true });
  }

  activeDrawingTool = tool === "freehand" ? "freehand" : null;

  document.querySelectorAll("[data-drawing-tool]").forEach((button) => {
    button.classList.remove("active-tool");
  });

  if (tool) {
    drawingArea.classList.add("drawing-mode");

    const activeButton = document.querySelector(
      `[data-drawing-tool="${tool}"]`
    );

    activeButton?.classList.add("active-tool");
  } else {
    drawingArea.classList.remove("drawing-mode");

    const textButton = document.querySelector(
      '[data-drawing-tool="text"]'
    );

    textButton?.classList.add("active-tool");
  }
}

window.isBibleDrawingActive = function () {
  return Boolean(activeDrawingTool);
};

function clearSelectedDrawnAnnotation() {
  if (currentFreehandGroup) {
    finalizeFreehandGroup({ recordHistory: true });
  }

  if (!selectedDrawnAnnotation) {
    if (window.AnchoredAnnotations?.clearSelected?.()) {
      recordMiniEditorHistorySnapshot();
      scheduleMiniEditorSave();
      return true;
    }

    return false;
  }

  const annotationToRemove =
    selectedDrawnAnnotation.closest?.(".freehand-group") ||
    selectedDrawnAnnotation;

  annotationToRemove.remove();
  selectedDrawnAnnotation = null;
  updateAnnotationLayoutWarning();
  recordMiniEditorHistorySnapshot();
  scheduleMiniEditorSave();

  return true;
}

function clearSelectedBibleAnnotation() {
  if (clearBibleSelectionFormat()) {
    return true;
  }

  return clearSelectedDrawnAnnotation();
}

function clearDrawnAnnotations() {
  if (currentFreehandGroup) {
    finalizeFreehandGroup({ recordHistory: true });
  }

  if (!annotationLayer) return;

  annotationLayer.innerHTML = "";
  window.AnchoredAnnotations?.clear?.();

  selectedDrawnAnnotation = null;
  currentFreehandGroup = null;
  freehandSessionHasChanges = false;
  annotationLayoutWarningDismissed = false;
  updateAnnotationLayoutWarning();
  recordMiniEditorHistorySnapshot();
  scheduleMiniEditorSave();
}

function handleDrawingPointerDown(event) {
  if (!editorToolsUnlocked || !miniEditorReady) return;
  if (activeDrawingTool !== "freehand" || !drawingArea || !annotationLayer) {
    return;
  }

  if (event.pointerType === "mouse" && event.button !== 0) {
    return;
  }

  if (activePointerId !== null) {
    return;
  }

  event.preventDefault();

  activePointerId = event.pointerId;
  activePointerType = event.pointerType;

  try {
    drawingArea.setPointerCapture(event.pointerId);
  } catch (error) {
    console.warn("Could not capture pointer:", error);
  }

  isDrawing = true;
  selectedDrawnAnnotation = null;

  document
    .querySelectorAll(".drawn-annotation, .freehand-group")
    .forEach((shape) => {
      shape.classList.remove("selected-annotation");
    });

  const point = getDrawingCoordinates(event);
  startX = point.x;
  startY = point.y;
  freehandPoints = [`M ${startX} ${startY}`];

  currentShape = document.createElementNS(
    "http://www.w3.org/2000/svg",
    "path"
  );

  currentShape.classList.add("freehand");
  currentShape.setAttribute("d", freehandPoints.join(" "));
  annotationLayer.appendChild(currentShape);
}

function handleDrawingPointerMove(event) {
  if (!isDrawing || !currentShape) return;
  if (event.pointerId !== activePointerId) return;
  if (activeDrawingTool !== "freehand") return;

  event.preventDefault();

  const point = getDrawingCoordinates(event);
  freehandPoints.push(`L ${point.x} ${point.y}`);
  currentShape.setAttribute("d", freehandPoints.join(" "));
}

function releaseActivePointer(event) {
  if (
    drawingArea &&
    activePointerId !== null &&
    event &&
    drawingArea.hasPointerCapture(event.pointerId)
  ) {
    try {
      drawingArea.releasePointerCapture(event.pointerId);
    } catch (error) {
      console.warn("Could not release pointer capture:", error);
    }
  }

  activePointerId = null;
  activePointerType = null;
}

function finishDrawingStroke(event) {
  if (!isDrawing) return;

  if (
    event &&
    activePointerId !== null &&
    event.pointerId !== activePointerId
  ) {
    return;
  }

  const completedFreehandStroke = activeDrawingTool === "freehand" && currentShape;

  if (completedFreehandStroke) {
    attachFreehandPathToGroup(currentShape);
  } else if (currentShape) {
    updateAnnotationBoundsMetadata(currentShape);
    updateAnnotationLayoutWarning();
  }

  if (!completedFreehandStroke) {
    recordMiniEditorHistorySnapshot();
  }

  isDrawing = false;
  currentShape = null;
  freehandPoints = [];

  releaseActivePointer(event);
}

function cancelDrawingStroke(event) {
  if (
    activePointerId !== null &&
    event.pointerId !== activePointerId
  ) {
    return;
  }

  currentShape?.remove();
  updateAnnotationLayoutWarning();

  isDrawing = false;
  currentShape = null;
  freehandPoints = [];

  releaseActivePointer(event);
}

if (drawingArea && annotationLayer) {
  setDrawingTool(null);

  annotationLayer.addEventListener("click", function (event) {
    if (currentFreehandGroup) {
      finalizeFreehandGroup({ recordHistory: true });
    }

    const clickedAnnotation =
      event.target.closest(".drawn-annotation, .freehand-group") ||
      (event.target.classList?.contains("freehand") ? event.target : null);

    if (!clickedAnnotation) return;

    selectedDrawnAnnotation =
      clickedAnnotation.closest?.(".freehand-group") || clickedAnnotation;

    clearSavedBibleSelection();

    document
      .querySelectorAll(".drawn-annotation, .freehand-group, .freehand")
      .forEach((shape) => {
        shape.classList.remove("selected-annotation");
      });

    selectedDrawnAnnotation.classList.add("selected-annotation");
  });

  drawingArea.addEventListener("pointerdown", handleDrawingPointerDown);
  drawingArea.addEventListener("pointermove", handleDrawingPointerMove);
  drawingArea.addEventListener("pointerup", finishDrawingStroke);
  drawingArea.addEventListener("pointercancel", cancelDrawingStroke);

  drawingArea.addEventListener("lostpointercapture", function (event) {
    if (isDrawing && event.pointerId === activePointerId) {
      finishDrawingStroke(event);
    }
  });
}

// ----------------------------------------------------
// Mini-toolbar and dropdowns
// ----------------------------------------------------
const miniToolbar = document.getElementById("bible-mini-toolbar");

if (miniToolbar) {
  miniToolbar.addEventListener("pointerdown", function (event) {
    const control = event.target.closest("button, select");

    if (control) {
      rememberCurrentSelectionOffsets();
    }
  });
}

function toggleMenu(id) {
  document.getElementById(id)?.classList.toggle("show");
}

function closeMenu(id) {
  document.getElementById(id)?.classList.remove("show");
}

function toggleHighlightMenu() {
  toggleMenu("highlight-menu");
}

function closeHighlightMenu() {
  closeMenu("highlight-menu");
}

function toggleFontMenu() {
  toggleMenu("font-menu");
}

function closeFontMenu() {
  closeMenu("font-menu");
}

function toggleFontColorMenu() {
  toggleMenu("font-color-menu");
}

function closeFontColorMenu() {
  closeMenu("font-color-menu");
}

function toggleDrawMenu() {
  toggleMenu("draw-menu");
}

function closeDrawMenu() {
  closeMenu("draw-menu");
}

document.addEventListener("click", function (event) {
  const menuIds = [
    "font-menu",
    "highlight-menu",
    "font-color-menu",
    "draw-menu"
  ];

  menuIds.forEach((menuId) => {
    const menu = document.getElementById(menuId);
    const dropdown = menu?.closest(".toolbar-dropdown");

    if (dropdown && !dropdown.contains(event.target)) {
      closeMenu(menuId);
    }
  });
});


// ----------------------------------------------------
// Keep the fixed mini-toolbar below the sticky navbar
// ----------------------------------------------------
function updateStickyEditorLayoutVars() {
  const root = document.documentElement;
  const stickyHeader = document.getElementById("stickyHeader");
  const miniToolbar = document.getElementById("bible-mini-toolbar");

  if (stickyHeader) {
    const headerHeight = Math.ceil(stickyHeader.getBoundingClientRect().height);
    if (headerHeight > 0) {
      root.style.setProperty("--sticky-header-height", `${headerHeight}px`);
    }
  }

  if (miniToolbar) {
    const toolbarHeight = Math.ceil(miniToolbar.getBoundingClientRect().height);
    if (toolbarHeight > 0) {
      root.style.setProperty("--mini-toolbar-height", `${toolbarHeight}px`);
    }
  }
}

function scheduleStickyEditorLayoutUpdate() {
  requestAnimationFrame(updateStickyEditorLayoutVars);
}

window.addEventListener("load", scheduleStickyEditorLayoutUpdate);
window.addEventListener("resize", scheduleStickyEditorLayoutUpdate);
window.addEventListener("orientationchange", scheduleStickyEditorLayoutUpdate);

if (document.fonts?.ready) {
  document.fonts.ready.then(scheduleStickyEditorLayoutUpdate).catch(() => {});
}

if (typeof ResizeObserver !== "undefined") {
  const stickyEditorLayoutObserver = new ResizeObserver(scheduleStickyEditorLayoutUpdate);
  const stickyHeader = document.getElementById("stickyHeader");
  const miniToolbar = document.getElementById("bible-mini-toolbar");

  if (stickyHeader) stickyEditorLayoutObserver.observe(stickyHeader);
  if (miniToolbar) stickyEditorLayoutObserver.observe(miniToolbar);
}

scheduleStickyEditorLayoutUpdate();
setTimeout(scheduleStickyEditorLayoutUpdate, 250);
setTimeout(scheduleStickyEditorLayoutUpdate, 1000);


function closeMobileToolbarMenus() {
  const menus = document.querySelectorAll(".mobile-toolbar-menu");
  const toggles = document.querySelectorAll(".mobile-toolbar-toggle");

  menus.forEach((menu) => {
    menu.classList.remove("show");
  });

  toggles.forEach((toggle) => {
    toggle.setAttribute("aria-expanded", "false");
  });
}

function toggleMobileToolbarMenu(menuId) {
  const menu = document.getElementById(menuId);

  if (!menu) return;

  const wasOpen = menu.classList.contains("show");
  closeMobileToolbarMenus();

  if (!wasOpen) {
    menu.classList.add("show");

    const toggle = document.querySelector(
      `.mobile-toolbar-toggle[onclick*="${menuId}"]`
    );

    if (toggle) {
      toggle.setAttribute("aria-expanded", "true");
    }
  }
}

document.addEventListener("click", (event) => {
  const target = event.target;

  if (!(target instanceof Element)) return;

  if (!target.closest("#bible-mini-toolbar")) {
    closeMobileToolbarMenus();
  }
});

function isTypingOrFormTarget(target) {
  if (!(target instanceof Element)) {
    return false;
  }

  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], .ql-editor'
    )
  );
}

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeMobileToolbarMenus();
    closeFreehandWarningDialog();
    return;
  }

  if (event.key === "Delete") {
    if (isTypingOrFormTarget(event.target)) {
      return;
    }

    if (clearSelectedDrawnAnnotation()) {
      event.preventDefault();
    }
  }
});

// ----------------------------------------------------
// Expose functions used by inline HTML onclick attributes
// ----------------------------------------------------
window.setDrawingTool = setDrawingTool;
window.rememberCurrentSelectionOffsets = rememberCurrentSelectionOffsets;
window.getRememberedBibleSelectionRange = function () {
  const bibleText = document.getElementById("bible-text");

  if (!bibleText || !savedBibleSelectionOffsets) return null;
  if (Date.now() - savedBibleSelectionTimestamp > 120000) return null;

  return getRangeFromTextOffsets(
    bibleText,
    savedBibleSelectionOffsets.start,
    savedBibleSelectionOffsets.end
  );
};
window.clearSavedBibleSelection = clearSavedBibleSelection;
window.clearAllRememberedBibleSelections = clearAllRememberedBibleSelections;
window.clearBibleSelectionFormat = clearBibleSelectionFormat;
window.clearSelectedDrawnAnnotation = clearSelectedDrawnAnnotation;
window.clearSelectedBibleAnnotation = clearSelectedBibleAnnotation;
window.clearDrawnAnnotations = clearDrawnAnnotations;
window.applyBibleFormat = applyBibleFormat;
window.toggleHighlightMenu = toggleHighlightMenu;
window.closeHighlightMenu = closeHighlightMenu;
window.toggleFontMenu = toggleFontMenu;
window.closeFontMenu = closeFontMenu;
window.toggleFontColorMenu = toggleFontColorMenu;
window.closeFontColorMenu = closeFontColorMenu;
window.toggleDrawMenu = toggleDrawMenu;
window.closeDrawMenu = closeDrawMenu;
window.resizeAnnotationLayer = resizeAnnotationLayer;
window.refreshBibleAnnotationLayout = refreshBibleAnnotationLayout;
window.reloadMiniEditorPageAfterChapterRender = reloadMiniEditorPageAfterChapterRender;
window.clearPrivateEditorStateForLogout = clearPrivateEditorStateForLogout;
window.updateAnnotationLayoutWarning = updateAnnotationLayoutWarning;
window.undoMiniEditorChange = undoMiniEditorChange;
window.redoMiniEditorChange = redoMiniEditorChange;
window.toggleMobileToolbarMenu = toggleMobileToolbarMenu;
window.closeMobileToolbarMenus = closeMobileToolbarMenus;
window.canDeleteCurrentMyNotesGroup = (owner, pageKey) => {
  if (String(owner || "") !== editorAuthenticatedUserId || !editorToolsUnlocked) return false;
  const current = getCurrentBiblePageIdentity()?.pageKey || "";
  if (String(pageKey || "") !== current && String(pageKey || "") !== quillNotesStoragePageKey &&
      String(pageKey || "") !== miniEditorStoragePageKey) return true;
  if (!quillEmergencyDirty && !miniEmergencyDirty) return true;
  preserveVerseEmergencyBeforeClear(true);
  setEditorSaveStatus("Save or preserve the current edits before deleting these notes.");
  return false;
};

// ----------------------------------------------------
// Keep the open editor aligned with successful background synchronization
// ----------------------------------------------------
window.addEventListener("user-data-conflict", (event) => {
  const detail = event.detail || {}, page = getCurrentBiblePageIdentity();
  if (detail.recovered && detail.userId === editorAuthenticatedUserId && page &&
      [page.pageKey, quillNotesStoragePageKey, miniEditorStoragePageKey].includes(detail.entityKey)) {
    setEditorSaveStatus("Server content changed. The saved edit remains on this device for review and has not synchronized.");
  }
});

window.addEventListener("user-data-synced", (event) => {
  const detail = event.detail || {};
  const pageIdentity = getCurrentBiblePageIdentity();

  if (!pageIdentity) {
    return;
  }

  if (detail.recovered && detail.userId === editorAuthenticatedUserId &&
      [pageIdentity.pageKey, quillNotesStoragePageKey, miniEditorStoragePageKey].includes(detail.entityKey) &&
      !quillEmergencyDirty && !miniEmergencyDirty) {
    setEditorSaveStatus("The selected saved edit synchronized.");
    const surface = detail.entityType === "quill_note" ? "quill" : "mini";
    void window.UserOfflineDB.getAuthorizationGeneration().then(authorizationGeneration =>
      updateGroupedDeletionRecoveryControl({ owner: detail.userId, pageKey: detail.entityKey, surface,
        editGeneration: surface === "quill" ? quillLocalEditGeneration : miniLocalEditGeneration, authorizationGeneration }, detail.entityType)).catch(() => {});
  }

  if (detail.entityType === "my_notes_group" && detail.userId === editorAuthenticatedUserId &&
      [pageIdentity.pageKey, quillNotesStoragePageKey, miniEditorStoragePageKey].includes(detail.entityKey)) {
    if (quillEmergencyDirty || miniEmergencyDirty || detail.notePreserved || detail.pagePreserved) {
      preserveVerseEmergencyBeforeClear(true);
      setEditorSaveStatus("The saved notes were deleted, but local edits remain for review and have not synchronized.");
      return;
    }
    void Promise.allSettled([loadQuillNotes(), loadMiniEditorPage()]);
    return;
  }

  if (
    detail.entityType === "mini_editor_page" &&
    detail.entityKey ===
      (miniEditorStoragePageKey || pageIdentity.pageKey)
  ) {
    miniEditorVersion = detail.deleted
      ? 0
      : (
          Number(detail.version) > 0
            ? Number(detail.version)
            : miniEditorVersion
        );

    return;
  }

  if (
    detail.entityType === "quill_note" &&
    detail.entityKey ===
      (quillNotesStoragePageKey || pageIdentity.pageKey)
  ) {
    quillNotesVersion = detail.deleted
      ? 0
      : (
          Number(detail.version) > 0
            ? Number(detail.version)
            : quillNotesVersion
        );

  }
});

// ----------------------------------------------------
// Refresh the currently open chapter after safe remote catch-up
// ----------------------------------------------------
window.addEventListener("user-data-remote-change", (event) => {
  const detail = event.detail || {};
  const pageIdentity = getCurrentBiblePageIdentity();

  if (!pageIdentity) {
    return;
  }

  const currentSaveStatus =
    document
      .getElementById("editor-save-status")
      ?.textContent
      ?.trim() || "";

  /*
   * Do not repaint over a local edit that is still inside the autosave debounce
   * window. If a local save is already in progress, normal version protection
   * will resolve any stale-write situation instead of silently replacing work.
   */
  if (currentSaveStatus === "Saving...") {
    return;
  }

  if (
    detail.entityType === "mini_editor_page" &&
    detail.entityKey ===
      (miniEditorStoragePageKey || pageIdentity.pageKey)
  ) {
    if (miniEditorConflictActive) {
      return;
    }

    loadMiniEditorPageFromLocalCache(
      pageIdentity
    ).catch((error) => {
      console.warn(
        "Could not refresh the open mini-editor page after remote catch-up:",
        error
      );
    });

    return;
  }

  if (
    detail.entityType === "quill_note" &&
    detail.entityKey ===
      (quillNotesStoragePageKey || pageIdentity.pageKey)
  ) {
    if (quillConflictActive) {
      return;
    }

    loadQuillNotesFromLocalCache(
      pageIdentity
    ).catch((error) => {
      console.warn(
        "Could not refresh the open My Notes editor after remote catch-up:",
        error
      );
    });
  }
});

// ----------------------------------------------------
// Keep editor access aligned with the shared authentication state
// ----------------------------------------------------
async function applySharedEditorAuthState(
  detail = {}
) {
  const signedIn =
    detail.signedIn === true;
  const userId =
    String(detail.userId || "");

  if (!signedIn || !userId) {
    clearPrivateEditorStateForLogout();
    return;
  }

  if (editorAuthenticatedUserId === userId && !editorToolsUnlocked &&
      (quillEmergencyDirty || miniEmergencyDirty)) {
    unlockEditorTools();
    setEditorSaveStatus("Unsaved work remains in this window. Save or export your changes.");
    return;
  }

  const needsLoad =
    editorAuthenticatedUserId !== userId ||
    !editorToolsUnlocked ||
    !quillNotesLoaded ||
    !miniEditorLoaded;

  if (editorAuthenticatedUserId && editorAuthenticatedUserId !== userId) {
    if (!clearPrivateEditorStateForLogout()) return;
  }

  editorAuthenticatedUserId =
    userId;

  unlockEditorTools();

  if (!needsLoad) {
    return;
  }

  const loadingResults = await Promise.allSettled([
    loadQuillNotes(),
    (async () => {
      if (await waitForBibleTextContent()) await loadMiniEditorPage();
      else setEditorSaveStatus("Annotations are unavailable until the Bible text loads.");
    })()
  ]);
  if (loadingResults.some(result => result.status === "rejected") &&
      editorToolsUnlocked && editorAuthenticatedUserId === userId) {
    setEditorSaveStatus("Some editor content is unavailable. Keep this window open and retry when storage or connectivity is restored.");
  }
  showVerseEmergencyRestore(userId);
}

window.addEventListener(
  "auth-owner-transition-start",
  () => {
    setPrivateEditorHidden(true);
    preserveVerseEmergencyBeforeClear(true);
    clearTimeout(quillSaveTimer);
    clearTimeout(miniEditorSaveTimer);
    lockEditorTools();
  }
);

window.addEventListener(
  "auth-state-changed",
  (event) => {
    applySharedEditorAuthState(
      event.detail || {}
    ).catch((error) => {
      console.warn(
        "Could not apply shared editor authentication state:",
        error
      );
    });
  }
);

/*
 * If authentication completed before this module attached its listener,
 * reconcile once from the already-rendered shared state.
 */
Promise.resolve().then(async () => {
  const authState =
    window.getCurrentAuthUIState?.() ||
    document.documentElement.dataset.authState ||
    "";

  if (
    authState !== "signed-in-online" &&
    authState !== "signed-in-offline"
  ) {
    return;
  }

  const identity =
    await window.UserData
      ?.getIdentitySnapshot?.();

  const userId =
    identity?.liveUserId ||
    identity?.lastVerifiedUserId ||
    "";

  if (!userId) {
    return;
  }

  await applySharedEditorAuthState({
    signedIn: true,
    offline:
      authState ===
      "signed-in-offline",
    userId
  });
});

// ----------------------------------------------------
// Start editor auth check after all functions are loaded
// ----------------------------------------------------
window.addEventListener("user-offline-db-availability", (event) => {
  if (!["upgrade-pending", "upgrade-blocked", "incompatible", "unavailable", "write-failed"].includes(event.detail?.status)) return;
  editorStorageAtRisk = true;
  if (!quillEmergencyDirty && !miniEmergencyDirty) return;
  preserveVerseEmergencyBeforeClear();
  setEditorSaveStatus("Local storage unavailable. Unsaved work is only in this window.");
  const status = getEditorSaveStatusElement();
  if (!status?.parentElement) return;
  let button = document.getElementById("verse-emergency-export");
  if (!button) {
    button = document.createElement("button"); button.id = "verse-emergency-export"; button.type = "button";
    button.textContent = "Export editor recovery snapshot"; status.parentElement.appendChild(button);
  }
  button.onclick = async () => {
    const owner = String(editorAuthenticatedUserId || ""), page = getCurrentBiblePageIdentity(), notesGeneration = quillLocalEditGeneration, miniGeneration = miniLocalEditGeneration;
    try {
      await window.UserOfflineDB.exportEmergencySnapshot({ owner, editor: "verse-editors",
        authorized: () => Boolean(owner && editorToolsUnlocked && editorAuthenticatedUserId === owner &&
          notesGeneration === quillLocalEditGeneration && miniGeneration === miniLocalEditGeneration &&
          JSON.stringify(getCurrentBiblePageIdentity()) === JSON.stringify(page)),
        snapshot: () => ({ page, notes: quillNotesLoaded ? { delta: quill.getContents(), text: quill.getText() } : null,
          annotations: miniEditorLoaded ? getMiniEditorState() : null }) });
      if (editorAuthenticatedUserId === owner && editorToolsUnlocked) setEditorSaveStatus("Export requested. Verify the file before leaving; import is not yet verified.");
    } catch (error) { if (editorAuthenticatedUserId === owner && editorToolsUnlocked) setEditorSaveStatus(error.message || "Export failed. Keep this window open."); }
  };
});
// Run observer setup once content is ready
waitForBibleTextContent().then((ready) => {
  if (ready) {
    startMiniEditorObserver();
  }
});
