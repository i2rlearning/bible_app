//****************************************************************************************
// This file runs the Node/Express backend for the Bible app.
// It handles authentication-protected API routes for saving and loading user notes, 
//   Bible page markings, Study Desk records, categories, and tags.
//****************************************************************************************

const express = require("express");
const path = require("path");
const { Pool } = require("pg");
const { clerkMiddleware, requireAuth } = require("@clerk/express");
const { parseScriptureReference } = require("./lib/scripture-reference");
require("dotenv").config();

const rawDatabaseUrl = process.env.DATABASE_URL;

if (!rawDatabaseUrl) {
  throw new Error("DATABASE_URL is not set");
}

const dbUrl = new URL(rawDatabaseUrl);
dbUrl.searchParams.delete("sslmode");

// Values are per application process; account for every production and
// staging replica when budgeting connections to their shared database.
function readPoolInteger(name, defaultValue, min, max) {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

// Allowed: DB_POOL_MAX 1-10 clients; DB_POOL_IDLE_TIMEOUT_MS 1000-300000;
// DB_POOL_CONNECTION_TIMEOUT_MS 100-60000. Timeouts are milliseconds.
const pool = new Pool({
  connectionString: dbUrl.toString(),
  max: readPoolInteger("DB_POOL_MAX", 3, 1, 10),
  idleTimeoutMillis: readPoolInteger("DB_POOL_IDLE_TIMEOUT_MS", 10000, 1000, 300000),
  connectionTimeoutMillis: readPoolInteger("DB_POOL_CONNECTION_TIMEOUT_MS", 5000, 100, 60000),
  ssl: {
    rejectUnauthorized: false
  }
});
pool.on("error", () => {
  console.error("Unexpected idle database connection error.");
});

// A checked-out client is never reusable while its transaction outcome is
// uncertain. Track transaction commands even when a helper performs COMMIT.
function trackTransactionClient(client) {
  let transactionState = "idle";
  let discard = false;
  let released = false;
  const query = client.query.bind(client);
  const release = client.release.bind(client);
  const trackedQuery = async (...args) => {
    const command = typeof args[0] === "string" ? args[0].trim().toUpperCase() : "";
    try {
      const result = await query(...args);
      if (command === "BEGIN") transactionState = "active";
      if (command === "COMMIT" || command === "ROLLBACK") transactionState = "idle";
      return result;
    } catch (error) {
      const code = String(error?.code || "");
      if (command === "BEGIN" || command === "COMMIT" || command === "ROLLBACK") {
        transactionState = "uncertain";
        discard = true;
      } else if (!/^[0-9A-Z]{5}$/.test(code) || code === "EPIPE" || code.startsWith("08") || code.startsWith("57P0")) {
        discard = true;
      }
      throw error;
    }
  };
  const trackedRelease = () => {
    if (released) return;
    released = true;
    release(discard || transactionState !== "idle" ? new Error("Unsafe database client") : undefined);
  };
  const rollbackAfterError = async () => {
    if (transactionState !== "active") return;
    try {
      await trackedQuery("ROLLBACK");
    } catch (_error) {
      console.error("Database transaction rollback failed; connection discarded.");
    }
  };
  return new Proxy(client, {
    get(target, property) {
      if (property === "query") return trackedQuery;
      if (property === "release") return trackedRelease;
      if (property === "rollbackAfterError") return rollbackAfterError;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

// Keep checkout failures separate from transaction handling: no client exists
// to roll back or release when acquisition fails. Do not log driver details.
async function acquireRouteClient(res) {
  try {
    return trackTransactionClient(await pool.connect());
  } catch (_error) {
    console.error("Database connection acquisition failed.");
    res.status(503).json({ ok: false, message: "Database temporarily unavailable." });
    return null;
  }
}

async function acquireSyncClient() {
  try {
    return trackTransactionClient(await pool.connect());
  } catch (_error) {
    throw new Error("Database connection acquisition failed.");
  }
}

const app = express();

app.use(express.json({ limit: "10mb" }));

app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

// Initialize the global Clerk middleware wrapper
app.use(clerkMiddleware({
  publishableKey: process.env.CLERK_PUBLISHABLE_KEY,
  secretKey: process.env.CLERK_SECRET_KEY
}));

// Optional for older clients; updated Study clients bind requests to the
// authenticated owner before any route handler performs database work.
app.use((req, res, next) => {
  if (!/^\/api\/(?:studies(?:\/|$)|study-(?:categories|tags|conflict-cases)(?:\/|$)|my-notes(?:\/|$)|quill-notes(?:\/|$)|mini-editor-page(?:\/|$)|sync\/(?:mutations|changes)(?:\/|$))/.test(req.path)) return next();
  const asserted = req.get("X-Study-Expected-Owner");
  const authenticated = String(req.auth?.userId || "");
  if (authenticated) res.set("X-Study-Authenticated-Owner", authenticated);
  if (asserted !== undefined && (!authenticated || asserted !== authenticated)) {
    return res.status(authenticated ? 403 : 401).json({ ok: false, code: "STUDY_OWNER_MISMATCH", message: "The authenticated Study owner does not match this request." });
  }
  return next();
});

// Helpers used by My Notes to keep Bible/book labels consistent across
// records created by older and newer reader URLs.
function getBibleAbbrFromPageUrl(pageUrl) {
  if (!pageUrl) return "";
  try {
    const url = new URL(pageUrl, "https://example.com");
    return (
      url.searchParams.get("bibleAbbr") ||
      url.searchParams.get("abbr") ||
      url.searchParams.get("bibleName") ||
      ""
    );
  } catch (error) {
    return "";
  }
}

function normalizeBookChapterLabel(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  // API.Bible chapter IDs such as REV.3 or 1CO.13 are valid aliases once
  // converted to the same space-separated form accepted by the parser.
  const candidate = raw.replace(/^([1-3]?[A-Za-z]{2,4})\.(\d+)$/, "$1 $2");
  const parsed = parseScriptureReference(candidate);

  if (parsed && parsed.startVerse === null && parsed.startChapter === parsed.endChapter) {
    return `${parsed.book} ${parsed.startChapter}`;
  }

  return raw;
}

function getBookChapterLabelFromPageUrl(pageUrl) {
  if (!pageUrl) return "";

  try {
    const url = new URL(pageUrl, "https://example.com");
    const bookName = String(url.searchParams.get("bookName") || "").trim();
    const chapterId = String(
      url.searchParams.get("chapter") || url.searchParams.get("chapterId") || ""
    ).trim();
    const chapterNumber = chapterId.includes(".")
      ? chapterId.split(".").pop()
      : chapterId;

    if (bookName && chapterNumber) {
      return `${bookName} ${chapterNumber}`;
    }

    const bookId = String(url.searchParams.get("book") || "").trim();

    if (bookId && chapterNumber) {
      return normalizeBookChapterLabel(`${bookId}.${chapterNumber}`);
    }

    return normalizeBookChapterLabel(chapterId);
  } catch (error) {
    return "";
  }
}

// Simple API health check
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    message: "Bible app API with Clerk is running"
  });
});

// Database connection test
app.get("/api/test-db", async (req, res) => {
  try {
    const result = await pool.query("SELECT NOW() AS current_time");
    res.json({
      ok: true,
      message: "Connected to PostgreSQL",
      database_time: result.rows[0].current_time
    });
  } catch (error) {
    console.error("Database test failed:", error);
    res.status(500).json({
      ok: false,
      message: "Database connection failed",
      error: error.message
    });
  }
});

app.get("/sign-in", (req, res) => {
  res.sendFile(path.join(__dirname, "sign-in.html"));
});

app.get("/sign-up", (req, res) => {
  res.sendFile(path.join(__dirname, "sign-up.html"));
});

// Public auth-state check for UI features that need to know whether the
// current browser session is signed in before calling protected APIs.
// This route intentionally does not use requireAuth(), so logged-out users
// always receive a small JSON response instead of an auth redirect/handshake.
app.get("/api/auth-status", (req, res) => {
  res.json({
    ok: true,
    signedIn: Boolean(req.auth?.userId)
  });
});

// Returns current user context back to your client-side auth handlers
app.get("/api/me", requireAuth(), (req, res) => {
  res.json({
    ok: true,
    user: { id: req.auth.userId }
  });
});

// ----------------------------------------------------
// Quill notes routes
// ----------------------------------------------------
app.get("/api/quill-notes", requireAuth(), async (req, res) => {
  try {
    const { pageKey, bibleVersionID = "", bibleChapterID = "" } = req.query;
    const userId = req.auth.userId;

    if (!pageKey) {
      return res.status(400).json({ ok: false, message: "Missing pageKey" });
    }

    const result = await pool.query(
      `
      SELECT
        id,
        user_id,
        bible_version_id,
        bible_chapter_id,
        page_key,
        quill_delta_json,
        quill_plain_text,
        version,
        created_at,
        updated_at
      FROM saved_quill_notes
      WHERE user_id = $1
        AND (
          page_key = $2
          OR (
            NULLIF($3, '') IS NOT NULL
            AND NULLIF($4, '') IS NOT NULL
            AND bible_version_id = $3
            AND bible_chapter_id = $4
          )
        )
      ORDER BY
        CASE WHEN page_key = $2 THEN 0 ELSE 1 END,
        updated_at DESC
      LIMIT 1
      `,
      [userId, pageKey, String(bibleVersionID || ""), String(bibleChapterID || "")]
    );

    if (result.rows.length === 0) {
      return res.json({ ok: true, note: null });
    }

    return res.json({ ok: true, note: result.rows[0] });
  } catch (error) {
    console.error("Get quill notes error:", error);
    return res.status(500).json({ ok: false, message: "Failed to load notes" });
  }
});

app.post("/api/quill-notes", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const {
      bibleVersionID,
      bibleChapterID,
      pageKey,
      pageUrl,
      quillDelta,
      plainText
    } = req.body;
    const expectedVersion = normalizeOptionalExpectedVersionAllowZero(req.body.expectedVersion);

    if (!bibleVersionID || !bibleChapterID || !pageKey) {
      return res.status(400).json({ ok: false, message: "Missing Bible page information" });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "QUILL_NOTE_VERSION_INVALID",
        message: "expectedVersion must be zero or a positive integer"
      });
    }


    if (requireExpectedVersion(
      res,
      expectedVersion,
      "QUILL_NOTE_VERSION_REQUIRED",
      "Reload My Notes before saving so the current version can be verified."
    )) return;
    const result = await pool.query(
      `
      INSERT INTO saved_quill_notes (
        user_id,
        bible_version_id,
        bible_chapter_id,
        page_key,
        page_url,
        quill_delta_json,
        quill_plain_text,
        created_at,
        updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
      ON CONFLICT (user_id, page_key)
      DO UPDATE SET
        bible_version_id = EXCLUDED.bible_version_id,
        bible_chapter_id = EXCLUDED.bible_chapter_id,
        page_url = EXCLUDED.page_url,
        quill_delta_json = EXCLUDED.quill_delta_json,
        quill_plain_text = EXCLUDED.quill_plain_text,
        version = saved_quill_notes.version + 1,
        updated_at = NOW()
      WHERE saved_quill_notes.version = $8
      RETURNING *
      `,
      [
        userId,
        bibleVersionID,
        bibleChapterID,
        pageKey,
        pageUrl || "",
        quillDelta,
        plainText || "",
        expectedVersion
      ]
    );

    if (!result.rows.length) {
      const latest = await pool.query(
        `
        SELECT *
        FROM saved_quill_notes
        WHERE user_id = $1 AND page_key = $2
        LIMIT 1
        `,
        [userId, pageKey]
      );

      return res.status(409).json({
        ok: false,
        code: "QUILL_NOTE_VERSION_CONFLICT",
        message: "These notes changed since they were loaded.",
        latestNote: latest.rows[0] || null
      });
    }

    return res.json({ ok: true, message: "Notes saved", note: result.rows[0] });
  } catch (error) {
    console.error("Save quill notes error:", error);
    return res.status(500).json({ ok: false, message: "Failed to save notes" });
  }
});

app.delete("/api/quill-notes", requireAuth(), async (req, res) => {
  try {
    const { pageKey } = req.query;
    const userId = req.auth.userId;
    const expectedVersion = normalizeOptionalExpectedVersionAllowZero(req.query.expectedVersion);

    if (!pageKey) {
      return res.status(400).json({ ok: false, message: "Missing pageKey" });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "QUILL_NOTE_VERSION_INVALID",
        message: "expectedVersion must be zero or a positive integer"
      });
    }


    if (requireExpectedVersion(
      res,
      expectedVersion,
      "QUILL_NOTE_VERSION_REQUIRED",
      "Reload My Notes before deleting so the current version can be verified."
    )) return;
    const result = await pool.query(
      `
      DELETE FROM saved_quill_notes
      WHERE user_id = $1
        AND page_key = $2
        AND version = $3
      RETURNING id
      `,
      [userId, pageKey, expectedVersion]
    );

    if (!result.rows.length && expectedVersion !== null) {
      const latest = await pool.query(
        `SELECT * FROM saved_quill_notes WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
        [userId, pageKey]
      );

      if (latest.rows.length) {
        return res.status(409).json({
          ok: false,
          code: "QUILL_NOTE_VERSION_CONFLICT",
          message: "These notes changed before they could be deleted.",
          latestNote: latest.rows[0]
        });
      }
    }

    return res.json({ ok: true, message: "Quill notes deleted" });
  } catch (error) {
    console.error("Delete quill notes error:", error);
    return res.status(500).json({ ok: false, message: "Failed to delete notes" });
  }
});


// ----------------------------------------------------
// Local-first synchronization
// ----------------------------------------------------
async function processQuillSyncMutation(userId, deviceId, mutation) {
  const mutationId = String(mutation?.mutationId || "").trim();
  const entityType = String(mutation?.entityType || "").trim();
  const entityKey = String(mutation?.entityKey || "").trim();
  const operation = String(mutation?.operation || "").trim();
  const baseVersion = Number(mutation?.baseVersion);
  const payload = mutation?.payload || null;

  if (!isUuid(mutationId)) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_MUTATION_ID_INVALID",
      message: "A valid mutationId is required."
    };
  }

  if (entityType !== "quill_note") {
    return {
      mutationId,
      status: "error",
      code: "SYNC_ENTITY_UNSUPPORTED",
      message: "This entity type is not supported by the sync endpoint yet."
    };
  }

  if (!entityKey) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_ENTITY_KEY_REQUIRED",
      message: "An entity key is required."
    };
  }

  if (!["create", "update", "delete"].includes(operation)) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_OPERATION_INVALID",
      message: "The sync operation is invalid."
    };
  }

  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_BASE_VERSION_INVALID",
      message: "A valid baseVersion is required."
    };
  }

  if (operation === "create" && baseVersion !== 0) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_CREATE_VERSION_INVALID",
      message: "A create mutation must begin at version zero."
    };
  }

  if (["update", "delete"].includes(operation) && baseVersion < 1) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_EXISTING_VERSION_REQUIRED",
      message: "An update or delete mutation requires an existing server version."
    };
  }

  const client = await acquireSyncClient();

  try {
    await client.query("BEGIN");

    const claim = await client.query(
      `
      INSERT INTO sync_mutations (
        user_id,
        mutation_id,
        device_id,
        entity_type,
        entity_key,
        operation,
        processed_at,
        result_version,
        result_json
      )
      VALUES ($1, $2, $3, $4, $5, $6, NOW(), NULL, NULL)
      ON CONFLICT (user_id, mutation_id)
      DO NOTHING
      RETURNING mutation_id
      `,
      [userId, mutationId, deviceId, entityType, entityKey, operation]
    );

    if (claim.rows.length === 0) {
      const previous = await client.query(
        `
        SELECT entity_type, result_version, result_json
        FROM sync_mutations
        WHERE user_id = $1 AND mutation_id = $2
        LIMIT 1
        `,
        [userId, mutationId]
      );

      if (previous.rows[0]?.entity_type === "my_notes_group") {
        await client.query("ROLLBACK");
        return { mutationId, status: "error", code: "SYNC_MUTATION_ID_MISMATCH", message: "This mutation identity belongs to another operation." };
      }
      await client.query("COMMIT");

      return {
        mutationId,
        status: "ok",
        duplicate: true,
        resultVersion: previous.rows[0]?.result_version ?? null,
        result: previous.rows[0]?.result_json || null
      };
    }

    let resultRow = null;
    let resultVersion = null;
    let resultJson = null;

    if (operation === "create") {
      if (
        !payload ||
        !payload.bibleVersionID ||
        !payload.bibleChapterID ||
        !payload.pageKey ||
        payload.pageKey !== entityKey
      ) {
        await client.query("ROLLBACK");
        return {
          mutationId,
          status: "error",
          code: "SYNC_QUILL_PAYLOAD_INVALID",
          message: "The My Notes payload is incomplete."
        };
      }

      const created = await client.query(
        `
        INSERT INTO saved_quill_notes (
          user_id,
          bible_version_id,
          bible_chapter_id,
          page_key,
          page_url,
          bible_name,
          book_chapter_label,
          quill_delta_json,
          quill_plain_text,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())
        ON CONFLICT (user_id, page_key)
        DO NOTHING
        RETURNING *
        `,
        [
          userId,
          payload.bibleVersionID,
          payload.bibleChapterID,
          entityKey,
          payload.pageUrl || "",
          payload.bibleName || null,
          payload.bookChapterLabel || null,
          payload.quillDelta || null,
          payload.plainText || ""
        ]
      );

      if (created.rows.length === 0) {
        const latest = await client.query(
          `SELECT * FROM saved_quill_notes WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
          [userId, entityKey]
        );

        await client.query("ROLLBACK");
        return {
          mutationId,
          status: "conflict",
          code: "QUILL_NOTE_VERSION_CONFLICT",
          message: "These notes changed since this device last synchronized.",
          latestNote: latest.rows[0] || null
        };
      }

      resultRow = created.rows[0];
      resultVersion = Number(resultRow.version) || 1;
      resultJson = { note: resultRow };
    }

    if (operation === "update") {
      if (
        !payload ||
        !payload.bibleVersionID ||
        !payload.bibleChapterID ||
        !payload.pageKey ||
        payload.pageKey !== entityKey
      ) {
        await client.query("ROLLBACK");
        return {
          mutationId,
          status: "error",
          code: "SYNC_QUILL_PAYLOAD_INVALID",
          message: "The My Notes payload is incomplete."
        };
      }

      const updated = await client.query(
        `
        UPDATE saved_quill_notes
        SET
          bible_version_id = $3,
          bible_chapter_id = $4,
          page_url = $5,
          bible_name = $6,
          book_chapter_label = $7,
          quill_delta_json = $8,
          quill_plain_text = $9,
          version = version + 1,
          updated_at = NOW()
        WHERE user_id = $1
          AND page_key = $2
          AND version = $10
        RETURNING *
        `,
        [
          userId,
          entityKey,
          payload.bibleVersionID,
          payload.bibleChapterID,
          payload.pageUrl || "",
          payload.bibleName || null,
          payload.bookChapterLabel || null,
          payload.quillDelta || null,
          payload.plainText || "",
          baseVersion
        ]
      );

      if (updated.rows.length === 0) {
        const latest = await client.query(
          `SELECT * FROM saved_quill_notes WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
          [userId, entityKey]
        );

        await client.query("ROLLBACK");
        return {
          mutationId,
          status: "conflict",
          code: "QUILL_NOTE_VERSION_CONFLICT",
          message: "These notes changed since this device last synchronized.",
          latestNote: latest.rows[0] || null
        };
      }

      resultRow = updated.rows[0];
      resultVersion = Number(resultRow.version) || baseVersion + 1;
      resultJson = { note: resultRow };
    }

    if (operation === "delete") {
      const deleted = await client.query(
        `
        DELETE FROM saved_quill_notes
        WHERE user_id = $1
          AND page_key = $2
          AND version = $3
        RETURNING page_key, version
        `,
        [userId, entityKey, baseVersion]
      );

      if (deleted.rows.length === 0) {
        const latest = await client.query(
          `SELECT * FROM saved_quill_notes WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
          [userId, entityKey]
        );

        if (latest.rows.length > 0) {
          await client.query("ROLLBACK");
          return {
            mutationId,
            status: "conflict",
            code: "QUILL_NOTE_VERSION_CONFLICT",
            message: "These notes changed since this device last synchronized.",
            latestNote: latest.rows[0]
          };
        }
      }

      resultJson = { deleted: true, pageKey: entityKey };
      resultVersion = null;
    }

    await client.query(
      `
      UPDATE sync_mutations
      SET result_version = $3, result_json = $4
      WHERE user_id = $1 AND mutation_id = $2
      `,
      [userId, mutationId, resultVersion, resultJson]
    );

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id,
        entity_type,
        entity_key,
        operation,
        resulting_version,
        source_device_id,
        source_mutation_id,
        changed_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      `,
      [
        userId,
        entityType,
        entityKey,
        operation,
        resultVersion,
        deviceId,
        mutationId
      ]
    );

    await client.query("COMMIT");

    return {
      mutationId,
      status: "ok",
      duplicate: false,
      resultVersion,
      result: resultJson
    };
  } catch (error) {
    await client?.rollbackAfterError();

    throw error;
  } finally {
    client.release();
  }
}


async function processMiniEditorSyncMutation(userId, deviceId, mutation) {
  const mutationId = String(mutation?.mutationId || "").trim();
  const entityType = String(mutation?.entityType || "").trim();
  const entityKey = String(mutation?.entityKey || "").trim();
  const operation = String(mutation?.operation || "").trim();
  const baseVersion = Number(mutation?.baseVersion);
  const payload = mutation?.payload || null;

  if (!isUuid(mutationId)) {
    return { mutationId, status: "error", code: "SYNC_MUTATION_ID_INVALID", message: "A valid mutationId is required." };
  }

  if (entityType !== "mini_editor_page") {
    return { mutationId, status: "error", code: "SYNC_ENTITY_UNSUPPORTED", message: "This entity type is not supported by the sync endpoint yet." };
  }

  if (!entityKey) {
    return { mutationId, status: "error", code: "SYNC_ENTITY_KEY_REQUIRED", message: "An entity key is required." };
  }

  if (!["create", "update", "delete"].includes(operation)) {
    return { mutationId, status: "error", code: "SYNC_OPERATION_INVALID", message: "The sync operation is invalid." };
  }

  if (!Number.isInteger(baseVersion) || baseVersion < 0) {
    return { mutationId, status: "error", code: "SYNC_BASE_VERSION_INVALID", message: "A valid baseVersion is required." };
  }

  if (operation === "create" && baseVersion !== 0) {
    return { mutationId, status: "error", code: "SYNC_CREATE_VERSION_INVALID", message: "A create mutation must begin at version zero." };
  }

  if (["update", "delete"].includes(operation) && baseVersion < 1) {
    return { mutationId, status: "error", code: "SYNC_EXISTING_VERSION_REQUIRED", message: "An update or delete mutation requires an existing server version." };
  }

  const client = await acquireSyncClient();

  try {
    await client.query("BEGIN");

    const claim = await client.query(
      `
      INSERT INTO sync_mutations (
        user_id, mutation_id, device_id, entity_type, entity_key, operation,
        processed_at, result_version, result_json
      )
      VALUES ($1, $2, $3, $4, $5, $6, NOW(), NULL, NULL)
      ON CONFLICT (user_id, mutation_id)
      DO NOTHING
      RETURNING mutation_id
      `,
      [userId, mutationId, deviceId, entityType, entityKey, operation]
    );

    if (claim.rows.length === 0) {
      const previous = await client.query(
        `
        SELECT entity_type, result_version, result_json
        FROM sync_mutations
        WHERE user_id = $1 AND mutation_id = $2
        LIMIT 1
        `,
        [userId, mutationId]
      );

      if (previous.rows[0]?.entity_type === "my_notes_group") {
        await client.query("ROLLBACK");
        return { mutationId, status: "error", code: "SYNC_MUTATION_ID_MISMATCH", message: "This mutation identity belongs to another operation." };
      }
      await client.query("COMMIT");
      return {
        mutationId,
        status: "ok",
        duplicate: true,
        resultVersion: previous.rows[0]?.result_version ?? null,
        result: previous.rows[0]?.result_json || null
      };
    }

    let resultRow = null;
    let resultVersion = null;
    let resultJson = null;

    if (operation === "create" || operation === "update") {
      if (
        !payload ||
        !payload.bibleVersionID ||
        !payload.bibleChapterID ||
        !payload.pageKey ||
        payload.pageKey !== entityKey ||
        !payload.miniEditorJson
      ) {
        await client.query("ROLLBACK");
        return {
          mutationId,
          status: "error",
          code: "SYNC_MINI_EDITOR_PAYLOAD_INVALID",
          message: "The annotation payload is incomplete."
        };
      }
    }

    if (operation === "create") {
      const created = await client.query(
        `
        INSERT INTO saved_mini_editor_pages (
          user_id,
          bible_version_id,
          bible_chapter_id,
          page_key,
          page_url,
          bible_name,
          book_chapter_label,
          mini_editor_json,
          has_highlights,
          has_drawings,
          has_text_formats,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW())
        ON CONFLICT (user_id, page_key)
        DO NOTHING
        RETURNING *
        `,
        [
          userId,
          payload.bibleVersionID,
          payload.bibleChapterID,
          entityKey,
          payload.pageUrl || "",
          payload.bibleName || "",
          payload.bookChapterLabel || "",
          payload.miniEditorJson,
          !!payload.hasHighlights,
          !!payload.hasDrawings,
          !!payload.hasTextFormats
        ]
      );

      if (created.rows.length === 0) {
        const latest = await client.query(
          `SELECT * FROM saved_mini_editor_pages WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
          [userId, entityKey]
        );
        await client.query("ROLLBACK");
        return {
          mutationId,
          status: "conflict",
          code: "MINI_EDITOR_VERSION_CONFLICT",
          message: "This Bible page changed since this device last synchronized.",
          latestPage: latest.rows[0] || null
        };
      }

      resultRow = created.rows[0];
      resultVersion = Number(resultRow.version) || 1;
      resultJson = { page: resultRow };
    }

    if (operation === "update") {
      const updated = await client.query(
        `
        UPDATE saved_mini_editor_pages
        SET
          bible_version_id = $3,
          bible_chapter_id = $4,
          page_url = $5,
          bible_name = $6,
          book_chapter_label = $7,
          mini_editor_json = $8,
          has_highlights = $9,
          has_drawings = $10,
          has_text_formats = $11,
          version = version + 1,
          updated_at = NOW()
        WHERE user_id = $1
          AND page_key = $2
          AND version = $12
        RETURNING *
        `,
        [
          userId,
          entityKey,
          payload.bibleVersionID,
          payload.bibleChapterID,
          payload.pageUrl || "",
          payload.bibleName || "",
          payload.bookChapterLabel || "",
          payload.miniEditorJson,
          !!payload.hasHighlights,
          !!payload.hasDrawings,
          !!payload.hasTextFormats,
          baseVersion
        ]
      );

      if (updated.rows.length === 0) {
        const latest = await client.query(
          `SELECT * FROM saved_mini_editor_pages WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
          [userId, entityKey]
        );
        await client.query("ROLLBACK");
        return {
          mutationId,
          status: "conflict",
          code: "MINI_EDITOR_VERSION_CONFLICT",
          message: "This Bible page changed since this device last synchronized.",
          latestPage: latest.rows[0] || null
        };
      }

      resultRow = updated.rows[0];
      resultVersion = Number(resultRow.version) || baseVersion + 1;
      resultJson = { page: resultRow };
    }

    if (operation === "delete") {
      const deleted = await client.query(
        `
        DELETE FROM saved_mini_editor_pages
        WHERE user_id = $1
          AND page_key = $2
          AND version = $3
        RETURNING page_key, version
        `,
        [userId, entityKey, baseVersion]
      );

      if (deleted.rows.length === 0) {
        const latest = await client.query(
          `SELECT * FROM saved_mini_editor_pages WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
          [userId, entityKey]
        );

        if (latest.rows.length > 0) {
          await client.query("ROLLBACK");
          return {
            mutationId,
            status: "conflict",
            code: "MINI_EDITOR_VERSION_CONFLICT",
            message: "This Bible page changed before it could be deleted.",
            latestPage: latest.rows[0]
          };
        }
      }

      resultJson = { deleted: true, pageKey: entityKey };
      resultVersion = null;
    }

    await client.query(
      `
      UPDATE sync_mutations
      SET result_version = $3, result_json = $4
      WHERE user_id = $1 AND mutation_id = $2
      `,
      [userId, mutationId, resultVersion, resultJson]
    );

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id,
        entity_type,
        entity_key,
        operation,
        resulting_version,
        source_device_id,
        source_mutation_id,
        changed_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      `,
      [userId, entityType, entityKey, operation, resultVersion, deviceId, mutationId]
    );

    await client.query("COMMIT");
    return {
      mutationId,
      status: "ok",
      duplicate: false,
      resultVersion,
      result: resultJson
    };
  } catch (error) {
    await client?.rollbackAfterError();
    throw error;
  } finally {
    client.release();
  }
}


async function processStudySyncMutation(userId, deviceId, mutation) {
  const mutationId = String(mutation?.mutationId || "").trim();
  const entityType = String(mutation?.entityType || "").trim();
  const entityKey = String(mutation?.entityKey || "").trim();
  const operation = String(mutation?.operation || "").trim();
  const baseVersion = Number(mutation?.baseVersion);
  const payload = mutation?.payload || null;

  if (!isUuid(mutationId)) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_MUTATION_ID_INVALID",
      message: "A valid mutationId is required."
    };
  }

  if (entityType !== "study") {
    return {
      mutationId,
      status: "error",
      code: "SYNC_ENTITY_UNSUPPORTED",
      message: "This entity type is not supported by the sync endpoint yet."
    };
  }

  if (!isUuid(entityKey)) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_ENTITY_KEY_INVALID",
      message: "A valid Study ID is required."
    };
  }

  if (!["create", "update", "delete"].includes(operation)) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_STUDY_OPERATION_UNSUPPORTED",
      message: "This Study operation is not supported by the sync endpoint yet."
    };
  }

  if (
    operation === "create" &&
    (!Number.isInteger(baseVersion) || baseVersion !== 0)
  ) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_NEW_VERSION_INVALID",
      message: "A new Study must start from server version 0."
    };
  }

  if (
    ["update", "delete"].includes(operation) &&
    (!Number.isInteger(baseVersion) || baseVersion < 1)
  ) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_EXISTING_VERSION_REQUIRED",
      message: "A Study update or delete requires an existing server version."
    };
  }

  const title = normalizeText(payload?.title);
  const categoryId = normalizeOptionalText(payload?.categoryId) || null;
  const contentHtml =
    typeof payload?.contentHtml === "string"
      ? payload.contentHtml
      : "";
  const previewText =
    normalizeOptionalText(payload?.previewText) ||
    buildPreviewText(contentHtml);

  if (
    operation !== "delete" &&
    (!payload || !title)
  ) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_STUDY_PAYLOAD_INVALID",
      message: "The Study payload is incomplete."
    };
  }

  const client = await acquireSyncClient();

  try {
    await client.query("BEGIN");

    const claim = await client.query(
      `
      INSERT INTO sync_mutations (
        user_id,
        mutation_id,
        device_id,
        entity_type,
        entity_key,
        operation,
        processed_at,
        result_version,
        result_json
      )
      VALUES ($1, $2, $3, $4, $5, $6, NOW(), NULL, NULL)
      ON CONFLICT (user_id, mutation_id)
      DO NOTHING
      RETURNING mutation_id
      `,
      [
        userId,
        mutationId,
        deviceId,
        entityType,
        entityKey,
        operation
      ]
    );

    if (claim.rows.length === 0) {
      const previous = await client.query(
        `
        SELECT entity_type, result_version, result_json
        FROM sync_mutations
        WHERE user_id = $1
          AND mutation_id = $2
        LIMIT 1
        `,
        [userId, mutationId]
      );

      if (previous.rows[0]?.entity_type === "my_notes_group") {
        await client.query("ROLLBACK");
        return { mutationId, status: "error", code: "SYNC_MUTATION_ID_MISMATCH", message: "This mutation identity belongs to another operation." };
      }
      await client.query("COMMIT");

      const previousResult = previous.rows[0]?.result_json || null;
      if (previousResult?._syncStatus === "conflict") {
        return {
          mutationId,
          status: "conflict",
          duplicate: true,
          code: previousResult.code || "STUDY_VERSION_CONFLICT",
          message: previousResult.message || "This Study has an unresolved synchronization conflict.",
          latestStudy: previousResult.latestStudy || null,
          remoteDeleted: previousResult.remoteDeleted === true,
          conflictCase: previousResult.conflictCase || null
        };
      }

      return {
        mutationId,
        status: "ok",
        duplicate: true,
        resultVersion:
          previous.rows[0]?.result_version ?? null,
        result:
          previous.rows[0]?.result_json || null
      };
    }

    let categoryName = "Study";

    if (operation !== "delete" && categoryId) {
      const categoryResult = await client.query(
        `
        SELECT name
        FROM user_study_categories
        WHERE user_id = $1
          AND id = $2
        LIMIT 1
        `,
        [userId, categoryId]
      );

      if (!categoryResult.rows.length) {
        await client.query("ROLLBACK");

        return {
          mutationId,
          status: "error",
          code: "SYNC_STUDY_CATEGORY_INVALID",
          message: "Selected category is not available."
        };
      }

      categoryName =
        categoryResult.rows[0].name || "Study";
    }

    let writtenVersion = 0;
    let resultVersion = null;
    let resultJson = null;

    if (operation === "create") {
      const created = await client.query(
        `
        INSERT INTO saved_studies (
          id,
          user_id,
          title,
          category_id,
          study_type,
          speaker,
          location,
          study_date,
          main_scripture,
          linked_scriptures,
          content_html,
          preview_text,
          created_at,
          updated_at
        )
        VALUES (
          $2,
          $1,
          $3,
          $4,
          $5,
          $6,
          $7,
          $8,
          $9,
          $10::jsonb,
          $11,
          $12,
          NOW(),
          NOW()
        )
        ON CONFLICT (id)
        DO NOTHING
        RETURNING id, version
        `,
        [
          userId,
          entityKey,
          title,
          categoryId,
          categoryName,
          normalizeOptionalText(payload.speaker),
          normalizeOptionalText(payload.location),
          normalizeStudyDate(payload.studyDate),
          normalizeOptionalText(payload.mainScripture),
          JSON.stringify(
            normalizeJsonArray(payload.linkedScriptures)
          ),
          contentHtml,
          previewText
        ]
      );

      if (!created.rows.length) {
        await client.query("ROLLBACK");

        return {
          mutationId,
          status: "conflict",
          code: "STUDY_CREATE_ID_CONFLICT",
          message:
            "This Study could not be created because its ID is already in use."
        };
      }

      writtenVersion =
        Number(created.rows[0]?.version) || 1;
    }

    if (operation === "update") {
      const updated = await client.query(
        `
        UPDATE saved_studies
        SET
          title = $3,
          category_id = $4,
          study_type = $5,
          speaker = $6,
          location = $7,
          study_date = $8,
          main_scripture = $9,
          linked_scriptures = $10::jsonb,
          content_html = $11,
          preview_text = $12,
          version = version + 1,
          updated_at = NOW()
        WHERE user_id = $1
          AND id = $2
          AND version = $13
        RETURNING id, version
        `,
        [
          userId,
          entityKey,
          title,
          categoryId,
          categoryName,
          normalizeOptionalText(payload.speaker),
          normalizeOptionalText(payload.location),
          normalizeStudyDate(payload.studyDate),
          normalizeOptionalText(payload.mainScripture),
          JSON.stringify(
            normalizeJsonArray(payload.linkedScriptures)
          ),
          contentHtml,
          previewText,
          baseVersion
        ]
      );

      if (!updated.rows.length) {
        const latestStudy = await getStudyById(
          userId,
          entityKey,
          client
        );
        const conflictCase = await openOrRefreshStudyConflictCase(client, {
          userId,
          studyId: entityKey,
          deviceId,
          mutationId,
          operation,
          baseVersion,
          baseStudy: payload?.baseStudy,
          payload,
          remoteStudy: latestStudy
        });

        if (conflictCase) {
          return await completeStudySyncConflict(client, {
            userId,
            mutationId,
            message: latestStudy
              ? "This Study changed since this device last synchronized."
              : "This Study was deleted on another device while this device had local changes.",
            latestStudy,
            conflictCase
          });
        }

        await client.query("ROLLBACK");

        if (!latestStudy) {
          return {
            mutationId,
            status: "error",
            code: "SYNC_STUDY_NOT_FOUND",
            message: "Study not found."
          };
        }

        return {
          mutationId,
          status: "conflict",
          code: "STUDY_VERSION_CONFLICT",
          message:
            "This Study changed since this device last synchronized.",
          latestStudy
        };
      }

      writtenVersion =
        Number(updated.rows[0]?.version) ||
        baseVersion + 1;
    }

    if (operation === "delete") {
      const deleted = await client.query(
        `
        DELETE FROM saved_studies
        WHERE user_id = $1
          AND id = $2
          AND version = $3
        RETURNING id, version
        `,
        [
          userId,
          entityKey,
          baseVersion
        ]
      );

      if (!deleted.rows.length) {
        const latestStudy = await getStudyById(
          userId,
          entityKey,
          client
        );

        if (latestStudy) {
          const conflictCase = await openOrRefreshStudyConflictCase(client, {
            userId,
            studyId: entityKey,
            deviceId,
            mutationId,
            operation,
            baseVersion,
            baseStudy: payload?.baseStudy,
            payload,
            remoteStudy: latestStudy
          });

          if (conflictCase) {
            return await completeStudySyncConflict(client, {
              userId,
              mutationId,
              message: "This Study changed before it could be deleted.",
              latestStudy,
              conflictCase
            });
          }

          await client.query("ROLLBACK");

          return {
            mutationId,
            status: "conflict",
            code: "STUDY_VERSION_CONFLICT",
            message:
              "This Study changed before it could be deleted.",
            latestStudy
          };
        }
      }

      resultVersion = null;
      resultJson = {
        deleted: true,
        studyId: entityKey
      };
    } else {
      await replaceStudyTags(
        client,
        userId,
        entityKey,
        payload.tagIds
      );

      const study = await getStudyById(
        userId,
        entityKey,
        client
      );

      resultVersion =
        Number(study?.version) ||
        writtenVersion;

      resultJson = { study };
    }

    await client.query(
      `
      UPDATE sync_mutations
      SET
        result_version = $3,
        result_json = $4
      WHERE user_id = $1
        AND mutation_id = $2
      `,
      [
        userId,
        mutationId,
        resultVersion,
        resultJson
      ]
    );

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id,
        entity_type,
        entity_key,
        operation,
        resulting_version,
        source_device_id,
        source_mutation_id,
        changed_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
      `,
      [
        userId,
        entityType,
        entityKey,
        operation,
        resultVersion,
        deviceId,
        mutationId
      ]
    );

    await client.query("COMMIT");

    return {
      mutationId,
      status: "ok",
      duplicate: false,
      resultVersion,
      result: resultJson
    };
  } catch (error) {
    await client?.rollbackAfterError();

    throw error;
  } finally {
    client.release();
  }
}


async function processStudyCategorySyncMutation(
  userId,
  deviceId,
  mutation
) {
  const mutationId =
    String(mutation?.mutationId || "").trim();
  const entityType =
    String(mutation?.entityType || "").trim();
  const entityKey =
    String(mutation?.entityKey || "").trim();
  const operation =
    String(mutation?.operation || "").trim();
  const baseVersion =
    Number(mutation?.baseVersion);
  const payload =
    mutation?.payload || null;

  if (!isUuid(mutationId)) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_MUTATION_ID_INVALID",
      message: "A valid mutationId is required."
    };
  }

  if (entityType !== "study_category") {
    return {
      mutationId,
      status: "error",
      code: "SYNC_ENTITY_UNSUPPORTED",
      message:
        "This entity type is not supported by the sync endpoint yet."
    };
  }

  if (!isUuid(entityKey)) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_ENTITY_KEY_INVALID",
      message: "A valid Study Category ID is required."
    };
  }

  if (
    !["create", "update", "delete"].includes(
      operation
    )
  ) {
    return {
      mutationId,
      status: "error",
      code:
        "SYNC_STUDY_CATEGORY_OPERATION_UNSUPPORTED",
      message:
        "This Study Category operation is not supported by the sync endpoint yet."
    };
  }

  if (
    operation === "create" &&
    (
      !Number.isInteger(baseVersion) ||
      baseVersion !== 0
    )
  ) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_NEW_VERSION_INVALID",
      message:
        "A new Study Category must start from server version 0."
    };
  }

  if (
    ["update", "delete"].includes(operation) &&
    (
      !Number.isInteger(baseVersion) ||
      baseVersion < 1
    )
  ) {
    return {
      mutationId,
      status: "error",
      code: "SYNC_EXISTING_VERSION_REQUIRED",
      message:
        "A Study Category update or delete requires an existing server version."
    };
  }

  const name =
    normalizeText(payload?.name);

  if (
    operation !== "delete" &&
    (!payload || !name)
  ) {
    return {
      mutationId,
      status: "error",
      code:
        "SYNC_STUDY_CATEGORY_PAYLOAD_INVALID",
      message:
        "The Study Category payload is incomplete."
    };
  }

  const client =
    await acquireSyncClient();

  try {
    await client.query("BEGIN");

    const claim =
      await client.query(
        `
        INSERT INTO sync_mutations (
          user_id,
          mutation_id,
          device_id,
          entity_type,
          entity_key,
          operation,
          processed_at,
          result_version,
          result_json
        )
        VALUES (
          $1, $2, $3, $4, $5, $6,
          NOW(), NULL, NULL
        )
        ON CONFLICT (
          user_id,
          mutation_id
        )
        DO NOTHING
        RETURNING mutation_id
        `,
        [
          userId,
          mutationId,
          deviceId,
          entityType,
          entityKey,
          operation
        ]
      );

    if (!claim.rows.length) {
      const previous =
        await client.query(
          `
          SELECT
            entity_type,
            result_version,
            result_json
          FROM sync_mutations
          WHERE user_id = $1
            AND mutation_id = $2
          LIMIT 1
          `,
          [
            userId,
            mutationId
          ]
        );

      if (previous.rows[0]?.entity_type === "my_notes_group") {
        await client.query("ROLLBACK");
        return { mutationId, status: "error", code: "SYNC_MUTATION_ID_MISMATCH", message: "This mutation identity belongs to another operation." };
      }
      await client.query("COMMIT");

      return {
        mutationId,
        status: "ok",
        duplicate: true,
        resultVersion:
          previous.rows[0]?.result_version ??
          null,
        result:
          previous.rows[0]?.result_json ||
          null
      };
    }

    let resultVersion = null;
    let resultJson = null;

    if (operation === "create") {
      const duplicateName =
        await client.query(
          `
          SELECT *
          FROM user_study_categories
          WHERE user_id = $1
            AND LOWER(name) = LOWER($2)
          LIMIT 1
          `,
          [
            userId,
            name
          ]
        );

      if (duplicateName.rows.length) {
        await client.query("ROLLBACK");

        return {
          mutationId,
          status: "conflict",
          code:
            "STUDY_CATEGORY_NAME_CONFLICT",
          message:
            "A Study Category with this name already exists.",
          latestCategory:
            mapCategoryRow(
              duplicateName.rows[0]
            )
        };
      }

      const created =
        await client.query(
          `
          INSERT INTO user_study_categories (
            id,
            user_id,
            name,
            sort_order,
            is_default,
            created_at,
            updated_at
          )
          VALUES (
            $2,
            $1,
            $3,
            $4,
            FALSE,
            NOW(),
            NOW()
          )
          ON CONFLICT (id)
          DO NOTHING
          RETURNING *
          `,
          [
            userId,
            entityKey,
            name,
            normalizeSortOrder(
              payload.sortOrder,
              100
            )
          ]
        );

      if (!created.rows.length) {
        await client.query("ROLLBACK");

        return {
          mutationId,
          status: "conflict",
          code:
            "STUDY_CATEGORY_CREATE_ID_CONFLICT",
          message:
            "This Study Category could not be created because its ID is already in use."
        };
      }

      const category =
        mapCategoryRow(
          created.rows[0]
        );

      resultVersion =
        category.version;

      resultJson = {
        category
      };
    }

    if (operation === "update") {
      const duplicateName =
        await client.query(
          `
          SELECT *
          FROM user_study_categories
          WHERE user_id = $1
            AND id <> $2
            AND LOWER(name) = LOWER($3)
          LIMIT 1
          `,
          [
            userId,
            entityKey,
            name
          ]
        );

      if (duplicateName.rows.length) {
        await client.query("ROLLBACK");

        return {
          mutationId,
          status: "conflict",
          code:
            "STUDY_CATEGORY_NAME_CONFLICT",
          message:
            "A Study Category with this name already exists.",
          latestCategory:
            mapCategoryRow(
              duplicateName.rows[0]
            )
        };
      }

      const updated =
        await client.query(
          `
          UPDATE user_study_categories
          SET
            name = $3,
            sort_order = $4,
            version = version + 1,
            updated_at = NOW()
          WHERE user_id = $1
            AND id = $2
            AND version = $5
          RETURNING *
          `,
          [
            userId,
            entityKey,
            name,
            normalizeSortOrder(
              payload.sortOrder
            ),
            baseVersion
          ]
        );

      if (!updated.rows.length) {
        const latest =
          await client.query(
            `
            SELECT *
            FROM user_study_categories
            WHERE user_id = $1
              AND id = $2
            LIMIT 1
            `,
            [
              userId,
              entityKey
            ]
          );

        await client.query("ROLLBACK");

        if (!latest.rows.length) {
          return {
            mutationId,
            status: "conflict",
            code:
              "STUDY_CATEGORY_REMOTE_DELETE_CONFLICT",
            message:
              "This Study Category was deleted on another device while this device had local changes.",
            latestCategory: null,
            remoteDeleted: true
          };
        }

        return {
          mutationId,
          status: "conflict",
          code:
            "STUDY_CATEGORY_VERSION_CONFLICT",
          message:
            "This Study Category changed since this device last synchronized.",
          latestCategory:
            mapCategoryRow(
              latest.rows[0]
            )
        };
      }

      const category =
        mapCategoryRow(
          updated.rows[0]
        );

      resultVersion =
        category.version;

      resultJson = {
        category
      };
    }

    if (operation === "delete") {
      const current =
        await client.query(
          `
          SELECT *
          FROM user_study_categories
          WHERE user_id = $1
            AND id = $2
          FOR UPDATE
          `,
          [
            userId,
            entityKey
          ]
        );

      if (!current.rows.length) {
        resultVersion = null;
        resultJson = {
          deleted: true,
          categoryId: entityKey
        };
      } else {
        const category =
          mapCategoryRow(
            current.rows[0]
          );

        if (
          category.version !==
          baseVersion
        ) {
          await client.query("ROLLBACK");

          return {
            mutationId,
            status: "conflict",
            code:
              "STUDY_CATEGORY_VERSION_CONFLICT",
            message:
              "This Study Category changed before it could be deleted.",
            latestCategory:
              category
          };
        }

        const affectedStudies =
          await client.query(
            `
            UPDATE saved_studies
            SET
              category_id = NULL,
              version = version + 1,
              updated_at = NOW()
            WHERE user_id = $1
              AND category_id = $2
            RETURNING id, version
            `,
            [
              userId,
              entityKey
            ]
          );

        for (
          const studyRow
          of affectedStudies.rows
        ) {
          await client.query(
            `
            INSERT INTO sync_change_log (
              user_id,
              entity_type,
              entity_key,
              operation,
              resulting_version,
              source_device_id,
              source_mutation_id,
              changed_at
            )
            VALUES (
              $1, 'study', $2, 'update',
              $3, $4, $5, NOW()
            )
            `,
            [
              userId,
              studyRow.id,
              Number(studyRow.version) ||
                null,
              deviceId,
              mutationId
            ]
          );
        }

        await client.query(
          `
          DELETE FROM user_study_categories
          WHERE user_id = $1
            AND id = $2
          `,
          [
            userId,
            entityKey
          ]
        );

        resultVersion = null;
        resultJson = {
          deleted: true,
          categoryId: entityKey,
          affectedStudyIds:
            affectedStudies.rows.map(
              (row) =>
                String(row.id)
            )
        };
      }
    }

    await client.query(
      `
      UPDATE sync_mutations
      SET
        result_version = $3,
        result_json = $4
      WHERE user_id = $1
        AND mutation_id = $2
      `,
      [
        userId,
        mutationId,
        resultVersion,
        resultJson
      ]
    );

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id,
        entity_type,
        entity_key,
        operation,
        resulting_version,
        source_device_id,
        source_mutation_id,
        changed_at
      )
      VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, NOW()
      )
      `,
      [
        userId,
        entityType,
        entityKey,
        operation,
        resultVersion,
        deviceId,
        mutationId
      ]
    );

    await client.query("COMMIT");

    return {
      mutationId,
      status: "ok",
      duplicate: false,
      resultVersion,
      result: resultJson
    };
  } catch (error) {
    await client?.rollbackAfterError();

    throw error;
  } finally {
    client.release();
  }
}


function normalizeConflictSnapshot(snapshot, studyId, expectedVersion = null) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return null;
  }

  if (String(snapshot.id || "") !== String(studyId || "")) {
    return null;
  }

  const snapshotVersion = Number(snapshot.version);
  if (
    expectedVersion !== null &&
    (!Number.isInteger(snapshotVersion) || snapshotVersion !== expectedVersion)
  ) {
    return null;
  }

  try {
    return JSON.parse(JSON.stringify(snapshot));
  } catch (_error) {
    return null;
  }
}

function buildConflictSnapshotFromMutation(payload, studyId, version, deleted = false) {
  if (deleted) {
    return {
      id: String(studyId),
      version: Number.isInteger(Number(version)) ? Number(version) : null,
      deleted: true
    };
  }

  return {
    id: String(studyId),
    version: Number(version) || 0,
    title: String(payload?.title || ""),
    categoryId: payload?.categoryId || null,
    speaker: String(payload?.speaker || ""),
    location: String(payload?.location || ""),
    studyDate: payload?.studyDate || null,
    mainScripture: String(payload?.mainScripture || ""),
    tagIds: normalizeUuidArray(payload?.tagIds),
    linkedScriptures: normalizeJsonArray(payload?.linkedScriptures),
    contentHtml: String(payload?.contentHtml || ""),
    previewText: String(payload?.previewText || "")
  };
}

function buildConflictRemoteTombstone(studyId) {
  return {
    id: String(studyId),
    version: null,
    deleted: true
  };
}

async function insertStudyRevision(
  client,
  userId,
  studyId,
  revisionKind,
  snapshot,
  sourceDeviceId = null,
  sourceMutationId = null
) {
  const result = await client.query(
    `
    INSERT INTO study_revisions (
      user_id, study_id, revision_kind, snapshot,
      source_device_id, source_mutation_id, created_at
    )
    VALUES ($1, $2, $3, $4::jsonb, $5, $6, NOW())
    RETURNING id, created_at
    `,
    [
      userId,
      studyId,
      revisionKind,
      JSON.stringify(snapshot),
      sourceDeviceId,
      sourceMutationId
    ]
  );

  return result.rows[0];
}

async function getStudyConflictCase(userId, caseId, client = pool) {
  const result = await client.query(
    `
    SELECT
      c.id,
      c.user_id,
      c.study_id,
      c.status,
      c.case_version,
      c.opened_by_mutation_id,
      c.resolved_by_operation_id,
      c.opened_at,
      c.deferred_at,
      c.resolved_at,
      c.updated_at,
      base.snapshot AS base_snapshot,
      local.snapshot AS local_snapshot,
      remote.snapshot AS remote_snapshot,
      resolution.snapshot AS resolution_snapshot
    FROM study_conflict_cases c
    INNER JOIN study_revisions base
      ON base.user_id = c.user_id AND base.id = c.base_revision_id
    INNER JOIN study_revisions local
      ON local.user_id = c.user_id AND local.id = c.local_revision_id
    INNER JOIN study_revisions remote
      ON remote.user_id = c.user_id AND remote.id = c.remote_revision_id
    LEFT JOIN study_revisions resolution
      ON resolution.user_id = c.user_id AND resolution.id = c.resolution_revision_id
    WHERE c.user_id = $1 AND c.id = $2
    LIMIT 1
    `,
    [userId, caseId]
  );

  if (!result.rows.length) return null;

  const row = result.rows[0];
  let resolutionStudy = row.resolution_snapshot || null;
  let resolutionDuplicateStudy = null;

  /*
   * Keep Both now stores original-Study resolution evidence. Preserve the
   * strict client boundary for an older immutable ledger entry that stored
   * the created copy as that evidence: only a matching, owner-scoped Keep
   * Both operation may be re-serialized into the explicit duplicate field.
   */
  if (
    resolutionStudy?.id &&
    String(resolutionStudy.id) !== String(row.study_id || "") &&
    row.resolved_by_operation_id
  ) {
    const legacyOperation = await client.query(
      `
      SELECT operation_type, result_json
      FROM study_conflict_resolution_operations
      WHERE user_id = $1 AND case_id = $2 AND operation_id = $3
      LIMIT 1
      `,
      [row.user_id, row.id, row.resolved_by_operation_id]
    );
    const legacyRow = legacyOperation.rows[0];
    const legacyDuplicate =
      legacyRow?.result_json?.duplicateStudy ||
      legacyRow?.result_json?.study ||
      null;

    if (
      legacyRow?.operation_type === "keep_both" &&
      legacyDuplicate?.id &&
      String(legacyDuplicate.id) === String(resolutionStudy.id) &&
      String(legacyDuplicate.userId || "") === String(row.user_id)
    ) {
      resolutionDuplicateStudy = legacyDuplicate;
      resolutionStudy = row.remote_snapshot || null;
    }
  }

  const historyResult = await client.query(
    `
    SELECT r.id, r.revision_kind, r.snapshot, r.source_device_id,
           r.source_mutation_id, r.created_at
    FROM study_conflict_case_revisions cr
    INNER JOIN study_revisions r
      ON r.user_id = cr.user_id AND r.id = cr.revision_id
    WHERE cr.user_id = $1 AND cr.case_id = $2
    ORDER BY cr.attached_at ASC, r.created_at ASC
    `,
    [userId, caseId]
  );
  return {
    id: row.id,
    userId: row.user_id,
    studyId: row.study_id,
    status: row.status,
    caseVersion: Number(row.case_version),
    openedByMutationId: row.opened_by_mutation_id,
    resolvedByOperationId: row.resolved_by_operation_id,
    openedAt: row.opened_at,
    deferredAt: row.deferred_at,
    resolvedAt: row.resolved_at,
    updatedAt: row.updated_at,
    baseStudy: row.base_snapshot,
    localStudy: row.local_snapshot,
    remoteStudy: row.remote_snapshot,
    resolutionStudy,
    resolutionDuplicateStudy,
    resolutionDuplicateStudyId: resolutionDuplicateStudy?.id || null,
    revisionHistory: historyResult.rows.map((revision) => ({
      id: revision.id,
      revisionKind: revision.revision_kind,
      snapshot: revision.snapshot,
      sourceDeviceId: revision.source_device_id,
      sourceMutationId: revision.source_mutation_id,
      createdAt: revision.created_at
    }))
  };
}

async function attachStudyConflictRevisions(client, userId, caseId, studyId, revisionIds) {
  for (const revisionId of revisionIds) {
    await client.query(
      `
      INSERT INTO study_conflict_case_revisions (
        user_id, case_id, study_id, revision_id, attached_at
      )
      VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (user_id, case_id, revision_id) DO NOTHING
      `,
      [userId, caseId, studyId, revisionId]
    );
  }
}

async function writeStudyConflictChangeLog(
  client,
  userId,
  caseId,
  operation,
  caseVersion,
  sourceMutationId = null
) {
  await client.query(
    `
    INSERT INTO sync_change_log (
      user_id, entity_type, entity_key, operation,
      resulting_version, source_device_id, source_mutation_id, changed_at
    )
    VALUES ($1, 'study_conflict_case', $2, $3, $4, NULL, $5, NOW())
    `,
    [userId, caseId, operation, caseVersion, sourceMutationId]
  );
}

async function openOrRefreshStudyConflictCase(client, input) {
  const userId = String(input.userId || "");
  const studyId = String(input.studyId || "");
  const baseStudy = normalizeConflictSnapshot(
    input.baseStudy,
    studyId,
    Number(input.baseVersion)
  );

  if (!userId || !isUuid(studyId) || !baseStudy) {
    return null;
  }

  const localStudy = buildConflictSnapshotFromMutation(
    input.payload,
    studyId,
    input.baseVersion,
    input.operation === "delete"
  );
  const remoteStudy = input.remoteStudy
    ? normalizeConflictSnapshot(input.remoteStudy, studyId)
    : buildConflictRemoteTombstone(studyId);

  if (!remoteStudy) return null;

  // Serializes case creation/refresh for one owner and Study without a live
  // saved_studies row (which may have been deleted remotely).
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
    [`study-conflict:${userId}:${studyId}`]
  );

  const existingResult = await client.query(
    `
    SELECT id, case_version
    FROM study_conflict_cases
    WHERE user_id = $1
      AND study_id = $2
      AND status IN ('open', 'deferred')
    FOR UPDATE
    `,
    [userId, studyId]
  );

  const baseRevision = await insertStudyRevision(
    client,
    userId,
    studyId,
    "base",
    baseStudy,
    input.deviceId,
    input.mutationId
  );
  const localRevision = await insertStudyRevision(
    client,
    userId,
    studyId,
    "local",
    localStudy,
    input.deviceId,
    input.mutationId
  );
  const remoteRevision = await insertStudyRevision(
    client,
    userId,
    studyId,
    "remote",
    remoteStudy,
    null,
    null
  );

  let caseId;
  let caseVersion;
  let changeOperation;

  if (existingResult.rows.length) {
    caseId = existingResult.rows[0].id;
    caseVersion = Number(existingResult.rows[0].case_version) + 1;
    changeOperation = "update";
    await client.query(
      `
      UPDATE study_conflict_cases
      SET
        status = 'open',
        case_version = $3,
        base_revision_id = $4,
        local_revision_id = $5,
        remote_revision_id = $6,
        deferred_at = NULL,
        updated_at = NOW()
      WHERE user_id = $1 AND id = $2
      `,
      [
        userId,
        caseId,
        caseVersion,
        baseRevision.id,
        localRevision.id,
        remoteRevision.id
      ]
    );
  } else {
    changeOperation = "create";
    const created = await client.query(
      `
      INSERT INTO study_conflict_cases (
        user_id, study_id, status, case_version,
        base_revision_id, local_revision_id, remote_revision_id,
        opened_by_mutation_id, opened_at, updated_at
      )
      VALUES ($1, $2, 'open', 1, $3, $4, $5, $6, NOW(), NOW())
      RETURNING id, case_version
      `,
      [
        userId,
        studyId,
        baseRevision.id,
        localRevision.id,
        remoteRevision.id,
        input.mutationId
      ]
    );
    caseId = created.rows[0].id;
    caseVersion = Number(created.rows[0].case_version);
  }

  await attachStudyConflictRevisions(client, userId, caseId, studyId, [
    baseRevision.id,
    localRevision.id,
    remoteRevision.id
  ]);

  await writeStudyConflictChangeLog(
    client,
    userId,
    caseId,
    changeOperation,
    caseVersion,
    input.mutationId
  );

  return getStudyConflictCase(userId, caseId, client);
}

async function completeStudySyncConflict(client, input) {
  const result = {
    _syncStatus: "conflict",
    code: "STUDY_VERSION_CONFLICT",
    message: input.message,
    latestStudy: input.latestStudy || null,
    remoteDeleted: !input.latestStudy,
    conflictCase: input.conflictCase
  };

  await client.query(
    `
    UPDATE sync_mutations
    SET result_version = NULL, result_json = $3::jsonb
    WHERE user_id = $1 AND mutation_id = $2
    `,
    [input.userId, input.mutationId, JSON.stringify(result)]
  );
  await client.query("COMMIT");

  return {
    mutationId: input.mutationId,
    status: "conflict",
    code: result.code,
    message: result.message,
    latestStudy: result.latestStudy,
    remoteDeleted: result.remoteDeleted,
    conflictCase: result.conflictCase
  };
}

function getSnapshotTagIds(snapshot) {
  if (Array.isArray(snapshot?.tagIds)) {
    return normalizeUuidArray(snapshot.tagIds);
  }

  if (Array.isArray(snapshot?.tags)) {
    return normalizeUuidArray(snapshot.tags.map((tag) => tag?.id));
  }

  return [];
}

async function writeResolvedStudySnapshot(client, userId, studyId, snapshot, options = {}) {
  const normalized = normalizeConflictSnapshot(snapshot, studyId);
  if (!normalized || normalized.deleted === true || !normalizeText(normalized.title)) {
    const error = new Error("The selected Study revision is incomplete.");
    error.code = "STUDY_CONFLICT_REVISION_INVALID";
    throw error;
  }

  const categoryId = normalizeOptionalText(normalized.categoryId) || null;
  if (categoryId && !(await categoryBelongsToUser(userId, categoryId, client))) {
    const error = new Error("The selected revision references an unavailable Study Category.");
    error.code = "STUDY_CONFLICT_CATEGORY_INVALID";
    throw error;
  }

  const current = await client.query(
    `
    SELECT id, version
    FROM saved_studies
    WHERE user_id = $1 AND id = $2
    FOR UPDATE
    `,
    [userId, studyId]
  );
  const expectedRemoteVersion = Number(options.expectedRemoteVersion);
  let persistedStudyId = studyId;
  let persistedVersion = null;
  let changeOperation = "update";

  if (options.createDuplicate) {
    if (
      !Number.isInteger(expectedRemoteVersion) ||
      !current.rows.length ||
      Number(current.rows[0].version) !== expectedRemoteVersion
    ) {
      const error = new Error("The synchronized Study changed while this conflict was being resolved.");
      error.code = "STUDY_CONFLICT_REMOTE_CHANGED";
      throw error;
    }
    persistedStudyId = null;
  }

  if (current.rows.length && !options.createDuplicate) {
    if (
      !Number.isInteger(expectedRemoteVersion) ||
      Number(current.rows[0].version) !== expectedRemoteVersion
    ) {
      const error = new Error("The synchronized Study changed while this conflict was being resolved.");
      error.code = "STUDY_CONFLICT_REMOTE_CHANGED";
      throw error;
    }

    const updated = await client.query(
      `
      UPDATE saved_studies
      SET
        title = $3,
        category_id = $4,
        study_type = $5,
        speaker = $6,
        location = $7,
        study_date = $8,
        main_scripture = $9,
        linked_scriptures = $10::jsonb,
        content_html = $11,
        preview_text = $12,
        version = version + 1,
        updated_at = NOW()
      WHERE user_id = $1 AND id = $2
      RETURNING id, version
      `,
      [
        userId,
        studyId,
        normalizeText(normalized.title),
        categoryId,
        normalizeOptionalText(normalized.studyType) || "Study",
        normalizeOptionalText(normalized.speaker),
        normalizeOptionalText(normalized.location),
        normalizeStudyDate(normalized.studyDate),
        normalizeOptionalText(normalized.mainScripture),
        JSON.stringify(normalizeJsonArray(normalized.linkedScriptures)),
        String(normalized.contentHtml || ""),
        normalizeOptionalText(normalized.previewText) || buildPreviewText(normalized.contentHtml)
      ]
    );
    persistedVersion = Number(updated.rows[0].version);
  } else {
    if (
      !options.createDuplicate &&
      Number.isInteger(expectedRemoteVersion) &&
      expectedRemoteVersion >= 1
    ) {
      const error = new Error("The synchronized Study is no longer available for this resolution.");
      error.code = "STUDY_CONFLICT_REMOTE_CHANGED";
      throw error;
    }

    const created = await client.query(
      `
      INSERT INTO saved_studies (
        id, user_id, title, category_id, study_type, speaker, location,
        study_date, main_scripture, linked_scriptures, content_html,
        preview_text, created_at, updated_at
      )
      VALUES (
        COALESCE($2::uuid, gen_random_uuid()), $1, $3, $4, $5, $6, $7,
        $8, $9, $10::jsonb, $11, $12, NOW(), NOW()
      )
      RETURNING id, version
      `,
      [
        userId,
        persistedStudyId,
        normalizeText(normalized.title),
        categoryId,
        normalizeOptionalText(normalized.studyType) || "Study",
        normalizeOptionalText(normalized.speaker),
        normalizeOptionalText(normalized.location),
        normalizeStudyDate(normalized.studyDate),
        normalizeOptionalText(normalized.mainScripture),
        JSON.stringify(normalizeJsonArray(normalized.linkedScriptures)),
        String(normalized.contentHtml || ""),
        normalizeOptionalText(normalized.previewText) || buildPreviewText(normalized.contentHtml)
      ]
    );
    persistedStudyId = created.rows[0].id;
    persistedVersion = Number(created.rows[0].version);
    changeOperation = "create";
  }

  await replaceStudyTags(client, userId, persistedStudyId, getSnapshotTagIds(normalized));
  const study = await getStudyById(userId, persistedStudyId, client);
  return { study, changeOperation, version: persistedVersion };
}

async function loadStudyConflictCaseForUpdate(client, userId, caseId) {
  const locked = await client.query(
    `
    SELECT id, case_version, status
    FROM study_conflict_cases
    WHERE user_id = $1 AND id = $2
    FOR UPDATE
    `,
    [userId, caseId]
  );
  if (!locked.rows.length) return null;
  return getStudyConflictCase(userId, caseId, client);
}

async function getDuplicateResolutionOperation(client, userId, operationId, request) {
  const result = await client.query(
    `
    SELECT case_id, expected_case_version, operation_type, request_json,
           request_json = $3::jsonb AS request_matches,
           status, result_json, resulting_case_version, error_code
    FROM study_conflict_resolution_operations
    WHERE user_id = $1 AND operation_id = $2
    LIMIT 1
    `,
    [userId, operationId, JSON.stringify(request)]
  );
  return result.rows[0] || null;
}

async function writeResolutionOperation(client, input) {
  await client.query(
    `
    INSERT INTO study_conflict_resolution_operations (
      user_id, operation_id, case_id, expected_case_version, operation_type,
      request_json, status, result_json, resulting_case_version, completed_at
    )
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'completed', $7::jsonb, $8, NOW())
    `,
    [
      input.userId,
      input.operationId,
      input.caseId,
      input.expectedCaseVersion,
      input.operationType,
      JSON.stringify(input.request),
      JSON.stringify(input.result),
      input.resultingCaseVersion
    ]
  );
}

app.post("/api/sync/mutations", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const deviceId = String(req.body?.deviceId || "").trim();
    const mutations = Array.isArray(req.body?.mutations) ? req.body.mutations : [];

    if (!isUuid(deviceId)) {
      return res.status(400).json({
        ok: false,
        code: "SYNC_DEVICE_ID_INVALID",
        message: "A valid deviceId is required."
      });
    }

    if (mutations.length === 0 || mutations.length > 100) {
      return res.status(400).json({
        ok: false,
        code: "SYNC_MUTATIONS_INVALID",
        message: "Provide between 1 and 100 mutations."
      });
    }

    const results = [];

    for (const mutation of mutations) {
      if (mutation?.entityType === "quill_note") {
        results.push(await processQuillSyncMutation(userId, deviceId, mutation));
        continue;
      }

      if (mutation?.entityType === "mini_editor_page") {
        results.push(await processMiniEditorSyncMutation(userId, deviceId, mutation));
        continue;
      }

      if (mutation?.entityType === "study") {
        results.push(await processStudySyncMutation(userId, deviceId, mutation));
        continue;
      }

      if (mutation?.entityType === "study_category") {
        results.push(
          await processStudyCategorySyncMutation(
            userId,
            deviceId,
            mutation
          )
        );
        continue;
      }

      results.push({
        mutationId: String(mutation?.mutationId || ""),
        status: "error",
        code: "SYNC_ENTITY_UNSUPPORTED",
        message: "This entity type is not supported by the sync endpoint yet."
      });
    }

    return res.json({ ok: true, results });
  } catch (error) {
    console.error("Sync mutations error:");
    return res.status(500).json({
      ok: false,
      message: "Failed to synchronize local changes"
    });
  }
});

// ----------------------------------------------------
// Ordered synchronization history for authenticated device catch-up
// ----------------------------------------------------
app.get("/api/sync/changes", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const after = String(req.query.after ?? "0").trim();
    const requestedLimit = Number(req.query.limit ?? 100);

    if (!/^\d+$/.test(after)) {
      return res.status(400).json({
        ok: false,
        code: "SYNC_CURSOR_INVALID",
        message: "after must be a non-negative change sequence."
      });
    }

    if (
      !Number.isInteger(requestedLimit) ||
      requestedLimit < 1 ||
      requestedLimit > 100
    ) {
      return res.status(400).json({
        ok: false,
        code: "SYNC_LIMIT_INVALID",
        message: "limit must be an integer between 1 and 100."
      });
    }

    const [changesResult, latestResult] = await Promise.all([
      pool.query(
        `
        SELECT
          change_sequence::text AS change_sequence,
          entity_type,
          entity_key,
          operation,
          resulting_version,
          source_device_id,
          source_mutation_id,
          changed_at
        FROM sync_change_log
        WHERE user_id = $1
          AND change_sequence > $2::bigint
        ORDER BY change_sequence ASC
        LIMIT $3
        `,
        [userId, after, requestedLimit]
      ),
      pool.query(
        `
        SELECT
          COALESCE(MAX(change_sequence), 0)::text AS latest_sequence
        FROM sync_change_log
        WHERE user_id = $1
        `,
        [userId]
      )
    ]);

    const changes = changesResult.rows.map((row) => ({
      changeSequence: row.change_sequence,
      entityType: row.entity_type,
      entityKey: row.entity_key,
      operation: row.operation,
      resultingVersion: row.resulting_version,
      sourceDeviceId: row.source_device_id,
      sourceMutationId: row.source_mutation_id,
      changedAt: row.changed_at
    }));

    const latestSequence =
      latestResult.rows[0]?.latest_sequence || "0";

    const nextCursor =
      changes.length > 0
        ? changes[changes.length - 1].changeSequence
        : after;

    return res.json({
      ok: true,
      after,
      nextCursor,
      latestSequence,
      hasMore:
        changes.length === requestedLimit &&
        BigInt(nextCursor) < BigInt(latestSequence),
      changes
    });
  } catch (error) {
    console.error("Sync changes error:", error);
    return res.status(500).json({
      ok: false,
      message: "Failed to load synchronization changes"
    });
  }
});

// ----------------------------------------------------
// Durable Study conflict cases and idempotent resolutions
// ----------------------------------------------------
app.get("/api/study-conflict-cases", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const result = await pool.query(
      `
      SELECT id
      FROM study_conflict_cases
      WHERE user_id = $1 AND status IN ('open', 'deferred')
      ORDER BY updated_at DESC
      `,
      [userId]
    );
    const cases = [];
    for (const row of result.rows) {
      const conflictCase = await getStudyConflictCase(userId, row.id);
      if (conflictCase) cases.push(conflictCase);
    }
    return res.json({ ok: true, cases });
  } catch (error) {
    console.error("List Study conflict cases error:", error);
    return res.status(500).json({ ok: false, message: "Failed to load Study conflicts." });
  }
});

app.get("/api/study-conflict-cases/:caseId", requireAuth(), async (req, res) => {
  const userId = req.auth.userId;
  const caseId = String(req.params.caseId || "");
  if (!isUuid(caseId)) {
    return res.status(400).json({ ok: false, code: "STUDY_CONFLICT_CASE_ID_INVALID", message: "A valid conflict case ID is required." });
  }

  try {
    const conflictCase = await getStudyConflictCase(userId, caseId);
    if (!conflictCase) {
      return res.status(404).json({ ok: false, message: "Study conflict case not found." });
    }
    return res.json({ ok: true, conflictCase });
  } catch (error) {
    console.error("Get Study conflict case error:", error);
    return res.status(500).json({ ok: false, message: "Failed to load Study conflict." });
  }
});

function normalizeStudyConflictOperationType(value) {
  const raw = String(value || "").trim();
  const aliases = {
    decide_later: "defer",
    use_other_version: "use_remote",
    keep_my_changes: "keep_local",
    keep_both: "keep_both",
    merge_changes: "merge"
  };
  return aliases[raw] || raw;
}

app.post("/api/study-conflict-cases/:caseId/operations", requireAuth(), async (req, res) => {
  const userId = req.auth.userId;
  const caseId = String(req.params.caseId || "");
  const operationId = String(req.body?.operationId || "");
  const expectedCaseVersion = Number(req.body?.expectedCaseVersion);
  const operationType = normalizeStudyConflictOperationType(req.body?.operation);

  if (!isUuid(caseId) || !isUuid(operationId)) {
    return res.status(400).json({ ok: false, code: "STUDY_CONFLICT_OPERATION_ID_INVALID", message: "Valid conflict case and operation IDs are required." });
  }
  if (!Number.isInteger(expectedCaseVersion) || expectedCaseVersion < 1) {
    return res.status(400).json({ ok: false, code: "STUDY_CONFLICT_CASE_VERSION_INVALID", message: "A valid expected conflict case version is required." });
  }
  if (!['defer', 'use_remote', 'keep_local', 'keep_both', 'merge'].includes(operationType)) {
    return res.status(400).json({ ok: false, code: "STUDY_CONFLICT_OPERATION_INVALID", message: "The requested Study conflict operation is not supported." });
  }

  const request = {
    operation: operationType,
    keepBothTitle: normalizeOptionalText(req.body?.keepBothTitle) || null,
    mergedStudy: req.body?.mergedStudy || null
  };
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    await client.query("BEGIN");
    // The ledger has a composite key, but locking this key before the first
    // read also makes two simultaneous same-key requests return one durable
    // result instead of racing past an initially empty ledger row.
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`study-conflict-operation:${userId}:${operationId}`]
    );
    const duplicate = await getDuplicateResolutionOperation(client, userId, operationId, request);
    if (duplicate) {
      if (
        duplicate.case_id !== caseId ||
        Number(duplicate.expected_case_version) !== expectedCaseVersion ||
        duplicate.operation_type !== operationType ||
        duplicate.request_matches !== true
      ) {
        await client.query("ROLLBACK");
        return res.status(409).json({ ok: false, code: "STUDY_CONFLICT_OPERATION_KEY_REUSED", message: "This operation ID was already used for a different request." });
      }
      await client.query("COMMIT");
      return res.json({
        ok: true,
        duplicate: true,
        operationId,
        result: duplicate.result_json,
        resultingCaseVersion: duplicate.resulting_case_version
      });
    }

    const conflictCase = await loadStudyConflictCaseForUpdate(client, userId, caseId);
    if (!conflictCase) {
      await client.query("ROLLBACK");
      return res.status(404).json({ ok: false, message: "Study conflict case not found." });
    }
    if (!['open', 'deferred'].includes(conflictCase.status)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, code: "STUDY_CONFLICT_CASE_CLOSED", message: "This Study conflict is already resolved." });
    }
    if (conflictCase.caseVersion !== expectedCaseVersion) {
      await client.query("ROLLBACK");
      return res.status(409).json({ ok: false, code: "STUDY_CONFLICT_CASE_STALE", message: "This Study conflict changed. Review the latest versions before resolving it.", conflictCase });
    }

    let resultingCaseVersion = conflictCase.caseVersion + 1;
    let resolutionStudy = null;
    let duplicateStudy = null;
    let studyChange = null;

    if (operationType === "defer") {
      await client.query(
        `
        UPDATE study_conflict_cases
        SET status = 'deferred', case_version = $3, deferred_at = NOW(), updated_at = NOW()
        WHERE user_id = $1 AND id = $2
        `,
        [userId, caseId, resultingCaseVersion]
      );
    } else {
      let selectedSnapshot = null;
      if (operationType === "use_remote") {
        selectedSnapshot = conflictCase.remoteStudy;
      } else if (operationType === "keep_local") {
        selectedSnapshot = conflictCase.localStudy;
      } else if (operationType === "keep_both") {
        if (!request.keepBothTitle) {
          await client.query("ROLLBACK");
          return res.status(400).json({ ok: false, code: "STUDY_CONFLICT_KEEP_BOTH_TITLE_REQUIRED", message: "Keep Both requires an explicit title for the additional Study." });
        }
        selectedSnapshot = { ...conflictCase.localStudy, title: request.keepBothTitle };
      } else {
        selectedSnapshot = normalizeConflictSnapshot(request.mergedStudy, conflictCase.studyId);
        if (!selectedSnapshot || selectedSnapshot.deleted === true) {
          await client.query("ROLLBACK");
          return res.status(400).json({ ok: false, code: "STUDY_CONFLICT_MERGE_INVALID", message: "Merge Changes requires a complete Study snapshot for this conflict." });
        }
      }

      if (operationType !== "use_remote") {
        const write = await writeResolvedStudySnapshot(
          client,
          userId,
          conflictCase.studyId,
          selectedSnapshot,
          {
            expectedRemoteVersion: Number(conflictCase.remoteStudy?.version),
            createDuplicate: operationType === "keep_both"
          }
        );
        resolutionStudy = write.study;
        studyChange = write;
        if (operationType === "keep_both") {
          /*
           * The copy is a separate Study and is returned separately below.
           * The case's resolution revision must remain evidence for the
           * original Study, which Keep Both leaves at its remote version.
           */
          duplicateStudy = resolutionStudy;
          selectedSnapshot = conflictCase.remoteStudy;
        } else {
          selectedSnapshot = resolutionStudy;
        }
      }

      const resolutionRevision = await insertStudyRevision(
        client,
        userId,
        conflictCase.studyId,
        "resolution",
        selectedSnapshot,
        null,
        operationId
      );
      await attachStudyConflictRevisions(client, userId, caseId, conflictCase.studyId, [
        resolutionRevision.id
      ]);
      await client.query(
        `
        UPDATE study_conflict_cases
        SET
          status = 'resolved',
          case_version = $3,
          resolution_revision_id = $4,
          resolved_by_operation_id = $5,
          resolved_at = NOW(),
          updated_at = NOW()
        WHERE user_id = $1 AND id = $2
        `,
        [userId, caseId, resultingCaseVersion, resolutionRevision.id, operationId]
      );
    }

    const resolvedCase = await getStudyConflictCase(userId, caseId, client);
    const result = {
      conflictCase: resolvedCase,
      study: operationType === "keep_both" ? null : resolutionStudy,
      duplicateStudy,
      duplicateStudyId: duplicateStudy?.id || null,
      deferred: operationType === "defer"
    };
    await writeResolutionOperation(client, {
      userId,
      operationId,
      caseId,
      expectedCaseVersion,
      operationType,
      request,
      result,
      resultingCaseVersion
    });
    await writeStudyConflictChangeLog(
      client,
      userId,
      caseId,
      "update",
      resultingCaseVersion,
      operationId
    );
    if (studyChange) {
      await client.query(
        `
        INSERT INTO sync_change_log (
          user_id, entity_type, entity_key, operation,
          resulting_version, source_device_id, source_mutation_id, changed_at
        )
        VALUES ($1, 'study', $2, $3, $4, NULL, $5, NOW())
        `,
        [userId, studyChange.study.id, studyChange.changeOperation, studyChange.version, operationId]
      );
    }
    await client.query("COMMIT");
    return res.json({ ok: true, duplicate: false, operationId, result, resultingCaseVersion });
  } catch (error) {
    await client?.rollbackAfterError();
    if (error?.code === "STUDY_CONFLICT_REMOTE_CHANGED" || error?.code === "STUDY_CONFLICT_CATEGORY_INVALID") {
      return res.status(409).json({ ok: false, code: error.code, message: error.message });
    }
    console.error("Resolve Study conflict error:");
    return res.status(500).json({ ok: false, message: "Failed to resolve Study conflict." });
  } finally {
    client.release();
  }
});

// ----------------------------------------------------
// Mini-editor page routes
// ----------------------------------------------------
app.get("/api/mini-editor-page", requireAuth(), async (req, res) => {
  try {
    const { pageKey, bibleVersionID = "", bibleChapterID = "" } = req.query;
    const userId = req.auth.userId;

    if (!pageKey) {
      return res.status(400).json({ ok: false, message: "Missing pageKey" });
    }

    const result = await pool.query(
      `
      SELECT
        id,
        user_id,
        bible_version_id,
        bible_chapter_id,
        page_key,
        page_url,
        bible_name,
        book_chapter_label,
        mini_editor_json,
        has_highlights,
        has_drawings,
        has_text_formats,
        version,
        created_at,
        updated_at
      FROM saved_mini_editor_pages
      WHERE user_id = $1
        AND (
          page_key = $2
          OR (
            NULLIF($3, '') IS NOT NULL
            AND NULLIF($4, '') IS NOT NULL
            AND bible_version_id = $3
            AND bible_chapter_id = $4
          )
        )
      ORDER BY
        CASE WHEN page_key = $2 THEN 0 ELSE 1 END,
        updated_at DESC
      LIMIT 1
      `,
      [userId, pageKey, String(bibleVersionID || ""), String(bibleChapterID || "")]
    );

    if (result.rows.length === 0) {
      return res.json({ ok: true, page: null });
    }

    return res.json({ ok: true, page: result.rows[0] });
  } catch (error) {
    console.error("Get mini-editor page error:", error);
    return res.status(500).json({ ok: false, message: "Failed to load mini-editor page" });
  }
});

app.post("/api/mini-editor-page", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const {
      bibleVersionID,
      bibleChapterID,
      pageKey,
      pageUrl,
      bibleName,
      bookChapterLabel,
      miniEditorJson,
      hasHighlights,
      hasDrawings,
      hasTextFormats
    } = req.body;
    const expectedVersion = normalizeOptionalExpectedVersionAllowZero(req.body.expectedVersion);

    if (!bibleVersionID || !bibleChapterID || !pageKey || !miniEditorJson) {
      return res.status(400).json({ ok: false, message: "Missing mini-editor page information" });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "MINI_EDITOR_VERSION_INVALID",
        message: "expectedVersion must be zero or a positive integer"
      });
    }


    if (requireExpectedVersion(
      res,
      expectedVersion,
      "MINI_EDITOR_VERSION_REQUIRED",
      "Reload this Bible page before saving annotations so the current version can be verified."
    )) return;
    const result = await pool.query(
      `
      INSERT INTO saved_mini_editor_pages (
        user_id,
        bible_version_id,
        bible_chapter_id,
        page_key,
        page_url,
        bible_name,
        book_chapter_label,
        mini_editor_json,
        has_highlights,
        has_drawings,
        has_text_formats,
        created_at,
        updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW())
      ON CONFLICT (user_id, page_key)
      DO UPDATE SET
        bible_version_id = EXCLUDED.bible_version_id,
        bible_chapter_id = EXCLUDED.bible_chapter_id,
        page_url = EXCLUDED.page_url,
        bible_name = EXCLUDED.bible_name,
        book_chapter_label = EXCLUDED.book_chapter_label,
        mini_editor_json = EXCLUDED.mini_editor_json,
        has_highlights = EXCLUDED.has_highlights,
        has_drawings = EXCLUDED.has_drawings,
        has_text_formats = EXCLUDED.has_text_formats,
        version = saved_mini_editor_pages.version + 1,
        updated_at = NOW()
      WHERE saved_mini_editor_pages.version = $12
      RETURNING *
      `,
      [
        userId,
        bibleVersionID,
        bibleChapterID,
        pageKey,
        pageUrl || "",
        bibleName || "",
        bookChapterLabel || "",
        miniEditorJson,
        !!hasHighlights,
        !!hasDrawings,
        !!hasTextFormats,
        expectedVersion
      ]
    );

    if (!result.rows.length) {
      const latest = await pool.query(
        `SELECT * FROM saved_mini_editor_pages WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
        [userId, pageKey]
      );

      return res.status(409).json({
        ok: false,
        code: "MINI_EDITOR_VERSION_CONFLICT",
        message: "This Bible page changed since it was loaded.",
        latestPage: latest.rows[0] || null
      });
    }

    return res.json({ ok: true, message: "Mini-editor page saved", page: result.rows[0] });
  } catch (error) {
    console.error("Save mini-editor page error:", error);

    return res.status(500).json({
      ok: false,
      message: "Failed to save mini-editor page",
      error: error.message,
      code: error.code || null,
      detail: error.detail || null
    });
  }
});

app.delete("/api/mini-editor-page", requireAuth(), async (req, res) => {
  try {
    const { pageKey } = req.query;
    const userId = req.auth.userId;
    const expectedVersion = normalizeOptionalExpectedVersionAllowZero(req.query.expectedVersion);

    if (!pageKey) {
      return res.status(400).json({ ok: false, message: "Missing pageKey" });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "MINI_EDITOR_VERSION_INVALID",
        message: "expectedVersion must be zero or a positive integer"
      });
    }


    if (requireExpectedVersion(
      res,
      expectedVersion,
      "MINI_EDITOR_VERSION_REQUIRED",
      "Reload this Bible page before deleting annotations so the current version can be verified."
    )) return;
    const result = await pool.query(
      `
      DELETE FROM saved_mini_editor_pages
      WHERE user_id = $1
        AND page_key = $2
        AND version = $3
      RETURNING id
      `,
      [userId, pageKey, expectedVersion]
    );

    if (!result.rows.length && expectedVersion !== null) {
      const latest = await pool.query(
        `SELECT * FROM saved_mini_editor_pages WHERE user_id = $1 AND page_key = $2 LIMIT 1`,
        [userId, pageKey]
      );

      if (latest.rows.length) {
        return res.status(409).json({
          ok: false,
          code: "MINI_EDITOR_VERSION_CONFLICT",
          message: "This Bible page changed before it could be deleted.",
          latestPage: latest.rows[0]
        });
      }
    }

    return res.json({ ok: true, message: "Mini-editor page deleted" });
  } catch (error) {
    console.error("Delete mini-editor page error:", error);
    return res.status(500).json({ ok: false, message: "Failed to delete mini-editor page" });
  }
});

// ----------------------------------------------------
// My Notes route
// ----------------------------------------------------
app.get("/api/my-notes", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;

    const result = await pool.query(
      `
      SELECT
        COALESCE(q.page_key, m.page_key) AS page_key,
        COALESCE(q.bible_version_id, m.bible_version_id) AS bible_version_id,
        COALESCE(q.bible_chapter_id, m.bible_chapter_id) AS bible_chapter_id,
        COALESCE(q.page_url, m.page_url) AS page_url,
        m.bible_name,
        COALESCE(m.book_chapter_label, q.bible_chapter_id, m.bible_chapter_id) AS book_chapter_label,
        CASE
          WHEN q.quill_plain_text IS NOT NULL AND btrim(q.quill_plain_text) <> ''
          THEN TRUE
          ELSE FALSE
        END AS has_quill_notes,
        COALESCE(m.has_highlights, FALSE) AS has_highlights,
        COALESCE(m.has_drawings, FALSE) AS has_drawings,
        COALESCE(m.has_text_formats, FALSE) AS has_text_formats,
        COALESCE(q.quill_plain_text, '') AS preview,
        q.id::text AS quill_record_id,
        m.id::text AS mini_editor_record_id,
        q.version AS quill_version,
        m.version AS mini_editor_version,
        GREATEST(
          COALESCE(q.updated_at, '1970-01-01'::timestamptz),
          COALESCE(m.updated_at, '1970-01-01'::timestamptz)
        ) AS updated_at
      FROM saved_quill_notes q
      FULL OUTER JOIN saved_mini_editor_pages m
        ON m.user_id = q.user_id
        AND m.page_key = q.page_key
      WHERE COALESCE(q.user_id, m.user_id) = $1
      ORDER BY updated_at DESC
      `,
      [userId]
    );

    const notes = result.rows.map((row) => ({
      pageKey: row.page_key,
      bibleVersionID: row.bible_version_id,
      bibleChapterID: row.bible_chapter_id,
      bibleName: getBibleAbbrFromPageUrl(row.page_url) || row.bible_name || "",
      bookChapterLabel:
        getBookChapterLabelFromPageUrl(row.page_url) ||
        normalizeBookChapterLabel(row.book_chapter_label) ||
        normalizeBookChapterLabel(row.bible_chapter_id) ||
        "",
      pageUrl: row.page_url,
      hasQuillNotes: !!row.has_quill_notes,
      hasHighlights: !!row.has_highlights,
      hasDrawings: !!row.has_drawings,
      hasTextFormats: !!row.has_text_formats,
      preview: row.preview || "",
      quillRecordId: row.quill_record_id || null,
      miniEditorRecordId: row.mini_editor_record_id || null,
      quillVersion: row.quill_version === null ? null : Number(row.quill_version) || 1,
      miniEditorVersion: row.mini_editor_version === null ? null : Number(row.mini_editor_version) || 1,
      updatedAt: row.updated_at
    }));

    res.json({ ok: true, notes });
  } catch (error) {
    console.error("Get my notes error:", error);
    res.status(500).json({ ok: false, message: "Failed to load my notes" });
  }
});

app.delete("/api/my-notes/:pageKey", requireAuth(), async (req, res) => {
  const { pageKey } = req.params;
  const userId = req.auth.userId;
  const mutationId = String(req.query.mutationId || "").toLowerCase();
  const deviceId = String(req.query.deviceId || "").toLowerCase();
  const quillId = String(req.query.quillRecordId || "");
  const miniId = String(req.query.miniEditorRecordId || "");
  const quillVersion = normalizeOptionalExpectedVersionAllowZero(req.query.quillVersion);
  const miniEditorVersion = normalizeOptionalExpectedVersionAllowZero(req.query.miniEditorVersion);
  if (!isUuid(mutationId) || !isUuid(deviceId)) {
    return res.status(428).json({ ok: false, code: "MY_NOTES_UPGRADE_REQUIRED", message: "Update the application before deleting saved notes." });
  }
  if (!/^(0|[1-9][0-9]*)$/.test(quillId) || !/^(0|[1-9][0-9]*)$/.test(miniId) ||
      quillVersion === null || miniEditorVersion === null || Number.isNaN(quillVersion) || Number.isNaN(miniEditorVersion) ||
      (quillId === "0") !== (quillVersion === 0) || (miniId === "0") !== (miniEditorVersion === 0)) {
    return res.status(400).json({ ok: false, code: "MY_NOTES_IDENTITY_INVALID", message: "Reload the saved notes before deleting them." });
  }
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    await client.query("BEGIN");
    const requestDetails = { pageKey, deviceId, quillId, quillVersion, miniId, miniEditorVersion };
    const claim = await client.query(
      `INSERT INTO sync_mutations (user_id, mutation_id, device_id, entity_type, entity_key, operation, result_json)
       VALUES ($1, $2, $3, 'my_notes_group', $4, 'delete', NULL)
       ON CONFLICT (user_id, mutation_id) DO NOTHING RETURNING mutation_id`,
      [userId, mutationId, deviceId, pageKey]
    );
    if (!claim.rows.length) {
      const previous = await client.query(
        `SELECT device_id::text, entity_type, entity_key, operation, result_json FROM sync_mutations WHERE user_id = $1 AND mutation_id = $2`,
        [userId, mutationId]
      );
      const row = previous.rows[0], old = row?.result_json?.request;
      if (row?.entity_type !== 'my_notes_group' || row?.operation !== 'delete' || row?.entity_key !== pageKey ||
          row?.device_id !== deviceId || !old || Object.keys(requestDetails).some(key => old[key] !== requestDetails[key])) {
        await client.query("ROLLBACK");
        return res.status(409).json({ ok: false, code: "MY_NOTES_MUTATION_MISMATCH", message: "The deletion identity was already used for a different request." });
      }
      await client.query("COMMIT");
      if (row.result_json?._syncStatus === "conflict") {
        return res.status(409).json({ ok: false, duplicate: true, code: "MY_NOTES_VERSION_CONFLICT", message: "This note changed before it could be deleted." });
      }
      return res.json({ ok: true, duplicate: true, result: row.result_json });
    }
    const quillCurrent = await client.query(`SELECT id::text, version FROM saved_quill_notes WHERE user_id = $1 AND page_key = $2 FOR UPDATE`, [userId, pageKey]);
    const miniCurrent = await client.query(`SELECT id::text, version FROM saved_mini_editor_pages WHERE user_id = $1 AND page_key = $2 FOR UPDATE`, [userId, pageKey]);
    const q = quillCurrent.rows[0], m = miniCurrent.rows[0];
    if (String(q?.id || "0") !== quillId || Number(q?.version || 0) !== quillVersion ||
        String(m?.id || "0") !== miniId || Number(m?.version || 0) !== miniEditorVersion) {
      await client.query(`UPDATE sync_mutations SET result_json = $3 WHERE user_id = $1 AND mutation_id = $2`,
        [userId, mutationId, { request: requestDetails, _syncStatus: "conflict" }]);
      await client.query("COMMIT");
      return res.status(409).json({ ok: false, code: "MY_NOTES_VERSION_CONFLICT", message: "This note changed before it could be deleted." });
    }
    if (q) await client.query(`DELETE FROM saved_quill_notes WHERE user_id = $1 AND page_key = $2 AND id::text = $3 AND version = $4`, [userId, pageKey, quillId, quillVersion]);
    if (m) await client.query(`DELETE FROM saved_mini_editor_pages WHERE user_id = $1 AND page_key = $2 AND id::text = $3 AND version = $4`, [userId, pageKey, miniId, miniEditorVersion]);
    for (const entityType of [q && "quill_note", m && "mini_editor_page"].filter(Boolean)) {
      await client.query(`INSERT INTO sync_change_log (user_id, entity_type, entity_key, operation, resulting_version, source_device_id, source_mutation_id, changed_at)
        VALUES ($1, $2, $3, 'delete', NULL, $4, $5, NOW())`, [userId, entityType, pageKey, deviceId, mutationId]);
    }
    const result = { request: requestDetails, deletedQuill: Boolean(q), deletedMiniEditor: Boolean(m) };
    await client.query(`UPDATE sync_mutations SET result_json = $3 WHERE user_id = $1 AND mutation_id = $2`, [userId, mutationId, result]);
    await client.query("COMMIT");
    return res.json({ ok: true, duplicate: false, result });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Delete full note error:");
    res.status(500).json({ ok: false, message: "Failed to delete note" });
  } finally {
    client.release();
  }
});

// ----------------------------------------------------
// Study Desk routes
// ----------------------------------------------------
const DEFAULT_CATEGORY_FALLBACKS = [
  { name: "Studies", sortOrder: 10 },
  { name: "Sermon", sortOrder: 20 },
  { name: "Lesson", sortOrder: 30 },
  { name: "Teaching", sortOrder: 40 },
  { name: "Personal Study", sortOrder: 50 },
  { name: "Prayer", sortOrder: 60 }
];

const DEFAULT_TAG_COLORS = [
  "#dbeafe",
  "#dcfce7",
  "#ede9fe",
  "#fef3c7",
  "#fce7f3",
  "#ccfbf1",
  "#fee2e2",
  "#e5e7eb"
];

function normalizeText(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\s+/g, " ");
}

// Keyword names are stored in Proper Case regardless of which UI created them.
// Examples: "holy spirit" -> "Holy Spirit", "GOD'S GRACE" -> "God's Grace".
function properCaseKeywordName(value) {
  return normalizeText(value)
    .toLocaleLowerCase("en-US")
    .replace(/(^|[\s\-\/(])([\p{L}])/gu, (match, prefix, letter) => {
      return `${prefix}${letter.toLocaleUpperCase("en-US")}`;
    });
}

function normalizeOptionalText(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

function normalizeColor(value, fallback = "#dbeafe") {
  if (typeof value !== "string") return fallback;
  const color = value.trim();
  return /^#[0-9a-f]{6}$/i.test(color) ? color : fallback;
}

function normalizeSortOrder(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function normalizeOptionalExpectedVersion(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const version = Number(value);
  return Number.isInteger(version) && version >= 1 ? version : NaN;
}

function normalizeOptionalExpectedVersionAllowZero(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const version = Number(value);
  return Number.isInteger(version) && version >= 0 ? version : NaN;
}

function requireExpectedVersion(res, expectedVersion, code, message) {
  if (expectedVersion !== null) return false;

  res.status(428).json({
    ok: false,
    code,
    message
  });

  return true;
}

function normalizeJsonArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeStudyDate(value) {
  if (!value) return null;
  if (typeof value !== "string") return null;
  return value;
}

function normalizeUuidArray(value) {
  if (!Array.isArray(value)) return [];

  const seen = new Set();

  return value
    .filter((item) => typeof item === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(item))
    .filter((item) => {
      const key = item.toLowerCase();

      if (seen.has(key)) {
        return false;
      }

      seen.add(key);
      return true;
    });
}

function buildPreviewText(value) {
  if (typeof value !== "string") return "";

  return value
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

function mapCategoryRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    sortOrder: row.sort_order || 0,
    isDefault: !!row.is_default,
    version: Number(row.version) || 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapTagRow(row) {
  const tag = {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    color: normalizeColor(row.color),
    sortOrder: row.sort_order || 0,
    version: Number(row.version) || 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };

  if (row.scripture_count !== undefined) {
    tag.scriptureCount = Math.max(0, Number(row.scripture_count) || 0);
  }

  return tag;
}

function mapTagScriptureRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    tagId: row.tag_id,
    scriptureReferenceId: row.scripture_reference_id,
    reference: row.normalized_reference,
    normalizedReference: row.normalized_reference,
    book: row.book,
    startChapter: row.start_chapter,
    startVerse: row.start_verse,
    endChapter: row.end_chapter,
    endVerse: row.end_verse,
    note: row.note || "",
    sortOrder: Number(row.sort_order) || 0,
    version: Number(row.version) || 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function isUuid(value) {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function tagBelongsToUser(client, userId, tagId) {
  if (!isUuid(tagId)) {
    return false;
  }

  const result = await client.query(
    `
    SELECT id
    FROM user_tags
    WHERE user_id = $1
      AND id = $2
    LIMIT 1
    `,
    [userId, tagId]
  );

  return result.rows.length > 0;
}

async function getOrCreateScriptureReference(client, parsedReference) {
  const result = await client.query(
    `
    INSERT INTO scripture_references (
      normalized_reference,
      book,
      start_chapter,
      start_verse,
      end_chapter,
      end_verse,
      created_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, NOW())
    ON CONFLICT (normalized_reference)
    DO UPDATE SET
      normalized_reference = EXCLUDED.normalized_reference
    RETURNING *
    `,
    [
      parsedReference.normalizedReference,
      parsedReference.book,
      parsedReference.startChapter,
      parsedReference.startVerse,
      parsedReference.endChapter,
      parsedReference.endVerse
    ]
  );

  return result.rows[0];
}

async function tagScriptureReferenceExists(
  client,
  userId,
  tagId,
  scriptureReferenceId,
  excludeRelationshipId = null
) {
  const values = [userId, tagId, scriptureReferenceId];
  let excludeClause = "";

  if (excludeRelationshipId) {
    values.push(excludeRelationshipId);
    excludeClause = "AND id <> $4";
  }

  const result = await client.query(
    `
    SELECT 1
    FROM tag_scripture_references
    WHERE user_id = $1
      AND tag_id = $2
      AND scripture_reference_id = $3
      ${excludeClause}
    LIMIT 1
    `,
    values
  );

  return result.rows.length > 0;
}

async function getTagScriptureById(client, userId, tagId, relationshipId) {
  const result = await client.query(
    `
    SELECT
      tsr.id,
      tsr.user_id,
      tsr.tag_id,
      tsr.scripture_reference_id,
      tsr.note,
      tsr.sort_order,
      tsr.version,
      tsr.created_at,
      tsr.updated_at,
      sr.normalized_reference,
      sr.book,
      sr.start_chapter,
      sr.start_verse,
      sr.end_chapter,
      sr.end_verse
    FROM tag_scripture_references tsr
    INNER JOIN scripture_references sr
      ON sr.id = tsr.scripture_reference_id
    WHERE tsr.user_id = $1
      AND tsr.tag_id = $2
      AND tsr.id = $3
    LIMIT 1
    `,
    [userId, tagId, relationshipId]
  );

  return result.rows.length ? result.rows[0] : null;
}

function mapStudyRow(row) {
  const tags = Array.isArray(row.tags) ? row.tags : [];

  const category = row.category_id
    ? {
        id: row.category_id,
        name: row.category_name || ""
      }
    : null;

  return {
    id: row.id,
    version: Number(row.version) || 1,
    userId: row.user_id,
    title: row.title,
    categoryId: row.category_id || null,
    category,
    studyType: row.category_name || row.study_type || "Study",
    speaker: row.speaker || "",
    location: row.location || "",
    studyDate: row.study_date,
    mainScripture: row.main_scripture || "",
    tags,
    linkedScriptures: row.linked_scriptures || [],
    contentHtml: row.content_html || "",
    previewText: row.preview_text || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

async function ensureUserStudyCategories(userId) {
  const existing = await pool.query(
    `SELECT COUNT(*)::int AS count FROM user_study_categories WHERE user_id = $1`,
    [userId]
  );

  if (existing.rows[0].count > 0) return;

  const templates = await pool.query(
    `
    SELECT name, sort_order
    FROM study_category_templates
    WHERE is_active = TRUE
    ORDER BY sort_order, name
    `
  );

  const sourceRows = templates.rows.length
    ? templates.rows.map((row) => ({
        name: row.name,
        sortOrder: row.sort_order
      }))
    : DEFAULT_CATEGORY_FALLBACKS;

  for (const row of sourceRows) {
    await pool.query(
      `
      INSERT INTO user_study_categories (
        user_id,
        name,
        sort_order,
        is_default,
        created_at,
        updated_at
      )
      VALUES ($1, $2, $3, TRUE, NOW(), NOW())
      ON CONFLICT (user_id, name) DO NOTHING
      `,
      [userId, row.name, normalizeSortOrder(row.sortOrder)]
    );
  }
}

async function getUserCategories(userId) {
  await ensureUserStudyCategories(userId);

  const result = await pool.query(
    `
    SELECT
      id,
      user_id,
      name,
      sort_order,
      is_default,
      version,
      created_at,
      updated_at
    FROM user_study_categories
    WHERE user_id = $1
    ORDER BY sort_order, name
    `,
    [userId]
  );

  return result.rows.map(mapCategoryRow);
}

async function getUserTags(userId) {
  const result = await pool.query(
    `
    SELECT
      ut.id,
      ut.user_id,
      ut.name,
      ut.color,
      ut.sort_order,
      ut.version,
      ut.created_at,
      ut.updated_at,
      COUNT(tsr.id)::int AS scripture_count
    FROM user_tags ut
    LEFT JOIN tag_scripture_references tsr
      ON tsr.user_id = ut.user_id
      AND tsr.tag_id = ut.id
    WHERE ut.user_id = $1
    GROUP BY ut.id
    ORDER BY ut.sort_order, ut.name
    `,
    [userId]
  );

  return result.rows.map(mapTagRow);
}

async function categoryBelongsToUser(userId, categoryId, client = pool) {
  if (!categoryId) return true;

  const result = await client.query(
    `
    SELECT id
    FROM user_study_categories
    WHERE user_id = $1
      AND id = $2
    LIMIT 1
    `,
    [userId, categoryId]
  );

  return result.rows.length > 0;
}

async function replaceStudyTags(client, userId, studyId, tagIds) {
  const cleanTagIds = normalizeUuidArray(tagIds);

  await client.query(
    `
    DELETE FROM saved_study_tags
    WHERE user_id = $1
      AND study_id = $2
    `,
    [userId, studyId]
  );

  if (!cleanTagIds.length) {
    return;
  }

  const ownedTags = await client.query(
    `
    SELECT id
    FROM user_tags
    WHERE user_id = $1
      AND id = ANY($2::uuid[])
    `,
    [userId, cleanTagIds]
  );

  for (const row of ownedTags.rows) {
    await client.query(
      `
      INSERT INTO saved_study_tags (
        user_id,
        study_id,
        tag_id,
        created_at
      )
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (user_id, study_id, tag_id) DO NOTHING
      `,
      [userId, studyId, row.id]
    );
  }
}

async function getStudyById(userId, id, client = pool) {
  const result = await client.query(
    `
    SELECT
      s.id,
      s.version,
      s.user_id,
      s.title,
      s.study_type,
      s.speaker,
      s.location,
      s.study_date,
      s.main_scripture,
      s.category_id,
      c.name AS category_name,
      s.linked_scriptures,
      s.content_html,
      s.preview_text,
      s.created_at,
      s.updated_at,
      COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'id', t.id,
            'name', t.name,
            'color', t.color,
            'sortOrder', t.sort_order
          )
          ORDER BY t.sort_order, t.name
        ) FILTER (WHERE t.id IS NOT NULL),
        '[]'::jsonb
      ) AS tags
    FROM saved_studies s
    LEFT JOIN user_study_categories c
      ON c.user_id = s.user_id
      AND c.id = s.category_id
    LEFT JOIN saved_study_tags st
      ON st.user_id = s.user_id
      AND st.study_id = s.id
    LEFT JOIN user_tags t
      ON t.user_id = st.user_id
      AND t.id = st.tag_id
    WHERE s.user_id = $1
      AND s.id = $2
    GROUP BY s.id, c.id
    LIMIT 1
    `,
    [userId, id]
  );

  return result.rows.length
    ? mapStudyRow(result.rows[0])
    : null;
}

app.get("/api/study-categories", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const categories = await getUserCategories(userId);

    res.json({
      ok: true,
      categories
    });
  } catch (error) {
    console.error("Get study categories error:", error);

    res.status(500).json({
      ok: false,
      message: "Failed to load categories"
    });
  }
});

app.post("/api/study-categories", requireAuth(), async (req, res) => {
  let client = null;
  try {
    const userId = req.auth.userId;
    const name = normalizeText(req.body.name);

    if (!name) {
      return res.status(400).json({
        ok: false,
        message: "Category name is required"
      });
    }

    client = await acquireRouteClient(res);
    if (!client) return;
    await client.query("BEGIN");

    const inserted = await client.query(
      `
      INSERT INTO user_study_categories (
        user_id,
        name,
        sort_order,
        is_default,
        created_at,
        updated_at
      )
      VALUES ($1, $2, $3, FALSE, NOW(), NOW())
      ON CONFLICT (user_id, name) DO NOTHING
      RETURNING *
      `,
      [userId, name, normalizeSortOrder(req.body.sortOrder, 100)]
    );

    let categoryRow = inserted.rows[0];

    if (categoryRow) {
      /*
       * Every direct Category write must enter the change history so other
       * devices can catch up even when this legacy endpoint is used.
       */
      await client.query(
        `
        INSERT INTO sync_change_log (
          user_id, entity_type, entity_key, operation,
          resulting_version, changed_at
        )
        VALUES ($1, 'study_category', $2, 'create', $3, NOW())
        `,
        [userId, categoryRow.id, Number(categoryRow.version) || 1]
      );
    } else {
      // Existing names retain their previous ID and version without a new write.
      const existing = await client.query(
        `
        SELECT *
        FROM user_study_categories
        WHERE user_id = $1 AND name = $2
        LIMIT 1
        `,
        [userId, name]
      );
      categoryRow = existing.rows[0];
    }

    if (!categoryRow) {
      throw new Error("The saved Study Category could not be retrieved.");
    }

    await client.query("COMMIT");
    res.status(201).json({
      ok: true,
      category: mapCategoryRow(categoryRow)
    });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Create study category error:");
    res.status(500).json({
      ok: false,
      message: "Failed to save category"
    });
  } finally {
    client?.release();
  }
});

app.put("/api/study-categories/:id", requireAuth(), async (req, res) => {
  let client = null;
  try {
    const userId = req.auth.userId;
    const { id } = req.params;
    const name = normalizeText(req.body.name);
    const expectedVersion = normalizeOptionalExpectedVersion(req.body.expectedVersion);

    if (!name) {
      return res.status(400).json({
        ok: false,
        message: "Category name is required"
      });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "CATEGORY_VERSION_INVALID",
        message: "expectedVersion must be a positive integer"
      });
    }

    if (requireExpectedVersion(
      res,
      expectedVersion,
      "CATEGORY_VERSION_REQUIRED",
      "Reload Categories before changing this category so the current version can be verified."
    )) return;

    client = await acquireRouteClient(res);
    if (!client) return;
    await client.query("BEGIN");

    const result = await client.query(
      `
      UPDATE user_study_categories
      SET
        name = $3,
        sort_order = $4,
        version = version + 1,
        updated_at = NOW()
      WHERE user_id = $1
        AND id = $2
        AND version = $5
      RETURNING *
      `,
      [
        userId,
        id,
        name,
        normalizeSortOrder(req.body.sortOrder),
        expectedVersion
      ]
    );

    if (!result.rows.length) {
      const latest = await client.query(
        `SELECT * FROM user_study_categories WHERE user_id = $1 AND id = $2 LIMIT 1`,
        [userId, id]
      );
      await client.query("ROLLBACK");

      if (!latest.rows.length) {
        return res.status(404).json({ ok: false, message: "Category not found" });
      }

      return res.status(409).json({
        ok: false,
        code: "CATEGORY_VERSION_CONFLICT",
        message: "This category changed since it was loaded.",
        latestCategory: mapCategoryRow(latest.rows[0])
      });
    }

    const updated = mapCategoryRow(result.rows[0]);

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id, entity_type, entity_key, operation,
        resulting_version, changed_at
      )
      VALUES ($1, 'study_category', $2, 'update', $3, NOW())
      `,
      [userId, id, updated.version]
    );

    await client.query("COMMIT");
    res.json({ ok: true, category: updated });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Update study category error:");
    res.status(500).json({
      ok: false,
      message: "Failed to update category"
    });
  } finally {
    client?.release();
  }
});

app.delete("/api/study-categories/:id", requireAuth(), async (req, res) => {
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    const userId = req.auth.userId;
    const { id } = req.params;
    const expectedVersion = normalizeOptionalExpectedVersion(req.query.expectedVersion);

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "CATEGORY_VERSION_INVALID",
        message: "expectedVersion must be a positive integer"
      });
    }

    if (requireExpectedVersion(
      res,
      expectedVersion,
      "CATEGORY_VERSION_REQUIRED",
      "Reload Categories before deleting this category so the current version can be verified."
    )) return;

    await client.query("BEGIN");

    const affectedStudies = await client.query(
      `
      UPDATE saved_studies
      SET
        category_id = NULL,
        version = version + 1,
        updated_at = NOW()
      WHERE user_id = $1
        AND category_id = $2
      RETURNING id, version
      `,
      [userId, id]
    );

    const result = await client.query(
      `
      DELETE FROM user_study_categories
      WHERE user_id = $1
        AND id = $2
        AND version = $3
      RETURNING id
      `,
      [userId, id, expectedVersion]
    );

    if (!result.rows.length) {
      const latest = await client.query(
        `SELECT * FROM user_study_categories WHERE user_id = $1 AND id = $2 LIMIT 1`,
        [userId, id]
      );

      await client.query("ROLLBACK");

      if (!latest.rows.length) {
        return res.status(404).json({ ok: false, message: "Category not found" });
      }

      return res.status(409).json({
        ok: false,
        code: "CATEGORY_VERSION_CONFLICT",
        message: "This category changed before it could be deleted.",
        latestCategory: mapCategoryRow(latest.rows[0])
      });
    }

    for (const study of affectedStudies.rows) {
      await client.query(
        `
        INSERT INTO sync_change_log (
          user_id, entity_type, entity_key, operation,
          resulting_version, changed_at
        )
        VALUES ($1, 'study', $2, 'update', $3, NOW())
        `,
        [userId, study.id, Number(study.version) || 1]
      );
    }

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id, entity_type, entity_key, operation,
        resulting_version, changed_at
      )
      VALUES ($1, 'study_category', $2, 'delete', NULL, NOW())
      `,
      [userId, id]
    );

    await client.query("COMMIT");
    res.json({
      ok: true,
      message: "Category deleted"
    });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Delete study category error:");

    res.status(500).json({
      ok: false,
      message: "Failed to delete category"
    });
  } finally {
    client.release();
  }
});

app.get("/api/study-tags", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const tags = await getUserTags(userId);

    res.json({
      ok: true,
      tags
    });
  } catch (error) {
    console.error("Get study tags error:", error);

    res.status(500).json({
      ok: false,
      message: "Failed to load tags"
    });
  }
});

app.post("/api/study-tags", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const name = properCaseKeywordName(req.body.name);

    if (!name) {
      return res.status(400).json({
        ok: false,
        message: "Keyword name is required"
      });
    }

    const existing = await pool.query(
      `
      SELECT *
      FROM user_tags
      WHERE user_id = $1
        AND LOWER(name) = LOWER($2)
      LIMIT 1
      `,
      [userId, name]
    );

    if (existing.rows.length) {
      return res.status(409).json({
        ok: false,
        code: "TAG_DUPLICATE",
        message: "Keyword already exists.",
        existingTag: mapTagRow(existing.rows[0])
      });
    }

    const color = normalizeColor(req.body.color);

    const result = await pool.query(
      `
      INSERT INTO user_tags (
        user_id,
        name,
        color,
        sort_order,
        created_at,
        updated_at
      )
      VALUES ($1, $2, $3, $4, NOW(), NOW())
      RETURNING *
      `,
      [
        userId,
        name,
        color,
        normalizeSortOrder(req.body.sortOrder, 100)
      ]
    );

    res.status(201).json({
      ok: true,
      tag: mapTagRow(result.rows[0])
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        ok: false,
        code: "TAG_DUPLICATE",
        message: "Keyword already exists."
      });
    }

    console.error("Create study tag error:", error);

    res.status(500).json({
      ok: false,
      message: "Failed to save Keyword"
    });
  }
});


app.put("/api/study-tags/:id", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const { id } = req.params;
    const name = properCaseKeywordName(req.body.name);
    const expectedVersion = normalizeOptionalExpectedVersion(req.body.expectedVersion);

    if (!name) {
      return res.status(400).json({
        ok: false,
        message: "Tag name is required"
      });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "TAG_VERSION_INVALID",
        message: "expectedVersion must be a positive integer"
      });
    }


    if (requireExpectedVersion(
      res,
      expectedVersion,
      "TAG_VERSION_REQUIRED",
      "Reload Keywords before changing this Keyword so the current version can be verified."
    )) return;
    const result = await pool.query(
      `
      UPDATE user_tags
      SET
        name = $3,
        color = $4,
        sort_order = $5,
        version = version + 1,
        updated_at = NOW()
      WHERE user_id = $1
        AND id = $2
        AND version = $6
      RETURNING *
      `,
      [
        userId,
        id,
        name,
        normalizeColor(req.body.color),
        normalizeSortOrder(req.body.sortOrder),
        expectedVersion
      ]
    );

    if (!result.rows.length) {
      const latest = await pool.query(
        `SELECT * FROM user_tags WHERE user_id = $1 AND id = $2 LIMIT 1`,
        [userId, id]
      );

      if (!latest.rows.length) {
        return res.status(404).json({ ok: false, message: "Tag not found" });
      }

      return res.status(409).json({
        ok: false,
        code: "TAG_VERSION_CONFLICT",
        message: "This Keyword changed since it was loaded.",
        latestTag: mapTagRow(latest.rows[0])
      });
    }

    res.json({
      ok: true,
      tag: mapTagRow(result.rows[0])
    });
  } catch (error) {
    if (error.code === "23505") {
      return res.status(409).json({
        ok: false,
        code: "TAG_DUPLICATE",
        message: "Keyword already exists."
      });
    }

    console.error("Update study tag error:", error);

    res.status(500).json({
      ok: false,
      message: "Failed to update tag"
    });
  }
});

app.delete("/api/study-tags/:id", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const { id } = req.params;
    const expectedVersion = normalizeOptionalExpectedVersion(req.query.expectedVersion);

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "TAG_VERSION_INVALID",
        message: "expectedVersion must be a positive integer"
      });
    }


    if (requireExpectedVersion(
      res,
      expectedVersion,
      "TAG_VERSION_REQUIRED",
      "Reload Keywords before deleting this Keyword so the current version can be verified."
    )) return;
    const result = await pool.query(
      `
      DELETE FROM user_tags
      WHERE user_id = $1
        AND id = $2
        AND version = $3
      RETURNING id
      `,
      [userId, id, expectedVersion]
    );

    if (!result.rows.length) {
      const latest = await pool.query(
        `SELECT * FROM user_tags WHERE user_id = $1 AND id = $2 LIMIT 1`,
        [userId, id]
      );

      if (!latest.rows.length) {
        return res.status(404).json({ ok: false, message: "Tag not found" });
      }

      return res.status(409).json({
        ok: false,
        code: "TAG_VERSION_CONFLICT",
        message: "This Keyword changed before it could be deleted.",
        latestTag: mapTagRow(latest.rows[0])
      });
    }

    res.json({
      ok: true,
      message: "Tag deleted"
    });
  } catch (error) {
    console.error("Delete study tag error:", error);
    return res.status(500).json({
      ok: false,
      message: "Failed to delete tag"
    });
  }
});

// ----------------------------------------------------
// Tag Scripture relationship routes
// ----------------------------------------------------
app.get("/api/study-tags/:id/scriptures", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const tagId = req.params.id;

    if (!(await tagBelongsToUser(pool, userId, tagId))) {
      return res.status(404).json({
        ok: false,
        message: "Tag not found"
      });
    }

    const result = await pool.query(
      `
      SELECT
        tsr.id,
        tsr.user_id,
        tsr.tag_id,
        tsr.scripture_reference_id,
        tsr.note,
        tsr.sort_order,
        tsr.version,
        tsr.created_at,
        tsr.updated_at,
        sr.normalized_reference,
        sr.book,
        sr.start_chapter,
        sr.start_verse,
        sr.end_chapter,
        sr.end_verse
      FROM tag_scripture_references tsr
      INNER JOIN scripture_references sr
        ON sr.id = tsr.scripture_reference_id
      WHERE tsr.user_id = $1
        AND tsr.tag_id = $2
      ORDER BY tsr.sort_order, tsr.created_at, tsr.id
      `,
      [userId, tagId]
    );

    return res.json({
      ok: true,
      scriptures: result.rows.map(mapTagScriptureRow)
    });
  } catch (error) {
    console.error("Get tag Scriptures error:", error);
    return res.status(500).json({
      ok: false,
      message: "Failed to load tag Scriptures"
    });
  }
});

app.post("/api/study-tags/:id/scriptures", requireAuth(), async (req, res) => {
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    const userId = req.auth.userId;
    const tagId = req.params.id;
    const parsedReference = parseScriptureReference(req.body.reference);

    if (!parsedReference) {
      return res.status(400).json({
        ok: false,
        code: "INVALID_SCRIPTURE_REFERENCE",
        message: "Enter a valid Scripture reference"
      });
    }

    await client.query("BEGIN");

    if (!(await tagBelongsToUser(client, userId, tagId))) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        ok: false,
        message: "Tag not found"
      });
    }

    const scriptureReference = await getOrCreateScriptureReference(
      client,
      parsedReference
    );

    if (
      await tagScriptureReferenceExists(
        client,
        userId,
        tagId,
        scriptureReference.id
      )
    ) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        ok: false,
        code: "TAG_SCRIPTURE_DUPLICATE",
        message: "This Scripture reference is already connected to this tag"
      });
    }

    let sortOrder;

    if (req.body.sortOrder === undefined || req.body.sortOrder === null) {
      const sortResult = await client.query(
        `
        SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_sort_order
        FROM tag_scripture_references
        WHERE user_id = $1
          AND tag_id = $2
        `,
        [userId, tagId]
      );

      sortOrder = Number(sortResult.rows[0].next_sort_order) || 0;
    } else {
      sortOrder = normalizeSortOrder(req.body.sortOrder);
    }

    const result = await client.query(
      `
      INSERT INTO tag_scripture_references (
        user_id,
        tag_id,
        scripture_reference_id,
        note,
        sort_order,
        created_at,
        updated_at
      )
      VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
      RETURNING id
      `,
      [
        userId,
        tagId,
        scriptureReference.id,
        normalizeOptionalText(req.body.note),
        sortOrder
      ]
    );

    const relationship = await getTagScriptureById(
      client,
      userId,
      tagId,
      result.rows[0].id
    );

    await client.query("COMMIT");

    return res.status(201).json({
      ok: true,
      scripture: mapTagScriptureRow(relationship)
    });
  } catch (error) {
    await client?.rollbackAfterError();

    if (error.code === "23505") {
      return res.status(409).json({
        ok: false,
        code: "TAG_SCRIPTURE_DUPLICATE",
        message: "This Scripture reference is already connected to this tag"
      });
    }

    console.error("Add tag Scripture error:");
    return res.status(500).json({
      ok: false,
      message: "Failed to add Scripture to tag"
    });
  } finally {
    client.release();
  }
});

app.put("/api/study-tags/:id/scriptures/reorder", requireAuth(), async (req, res) => {
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    const userId = req.auth.userId;
    const tagId = req.params.id;
    const orderedItems = Array.isArray(req.body.orderedItems)
      ? req.body.orderedItems
      : null;
    const orderedIds = orderedItems
      ? orderedItems.map((item) => item?.id)
      : (Array.isArray(req.body.orderedIds) ? req.body.orderedIds : []);

    if (!orderedIds.every(isUuid) || new Set(orderedIds.map((id) => id.toLowerCase())).size !== orderedIds.length) {
      return res.status(400).json({
        ok: false,
        message: "orderedIds must contain unique relationship IDs"
      });
    }

    const expectedVersions = new Map();

    if (orderedItems) {
      for (const item of orderedItems) {
        const expectedVersion = normalizeOptionalExpectedVersion(item?.expectedVersion);

        if (!item || !isUuid(item.id) || Number.isNaN(expectedVersion) || expectedVersion === null) {
          return res.status(400).json({
            ok: false,
            code: "TAG_SCRIPTURE_VERSION_INVALID",
            message: "Each reordered Scripture must include a valid expectedVersion"
          });
        }

        expectedVersions.set(String(item.id).toLowerCase(), expectedVersion);
      }
    }

    await client.query("BEGIN");

    if (!(await tagBelongsToUser(client, userId, tagId))) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        ok: false,
        message: "Tag not found"
      });
    }

    const existing = await client.query(
      `
      SELECT id, version
      FROM tag_scripture_references
      WHERE user_id = $1
        AND tag_id = $2
      ORDER BY sort_order, created_at, id
      `,
      [userId, tagId]
    );

    if (existing.rows.length !== orderedIds.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        message: "orderedIds must include every Scripture relationship for this tag"
      });
    }

    const existingIds = new Set(existing.rows.map((row) => String(row.id).toLowerCase()));

    if (!orderedIds.every((id) => existingIds.has(id.toLowerCase()))) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        message: "One or more Scripture relationships are not available for this tag"
      });
    }

    for (let index = 0; index < orderedIds.length; index += 1) {
      const relationshipId = orderedIds[index];
      const expectedVersion = expectedVersions.get(String(relationshipId).toLowerCase()) ?? null;
      const updateResult = await client.query(
        `
        UPDATE tag_scripture_references
        SET
          sort_order = $4,
          version = version + 1,
          updated_at = NOW()
        WHERE user_id = $1
          AND tag_id = $2
          AND id = $3
          AND ($5::integer IS NULL OR version = $5)
        RETURNING id
        `,
        [userId, tagId, relationshipId, index, expectedVersion]
      );

      if (!updateResult.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          ok: false,
          code: "TAG_SCRIPTURE_REORDER_VERSION_CONFLICT",
          message: "Scripture order changed on another device. Refresh and try again."
        });
      }
    }

    const updated = await client.query(
      `
      SELECT id, sort_order, version
      FROM tag_scripture_references
      WHERE user_id = $1
        AND tag_id = $2
      ORDER BY sort_order, created_at, id
      `,
      [userId, tagId]
    );

    await client.query("COMMIT");

    return res.json({
      ok: true,
      message: "Scripture order updated",
      scriptures: updated.rows.map((row) => ({
        id: row.id,
        sortOrder: Number(row.sort_order) || 0,
        version: Number(row.version) || 1
      }))
    });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Reorder tag Scriptures error:");
    return res.status(500).json({
      ok: false,
      message: "Failed to reorder tag Scriptures"
    });
  } finally {
    client.release();
  }
});

app.put("/api/study-tags/:id/scriptures/:relationshipId", requireAuth(), async (req, res) => {
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    const userId = req.auth.userId;
    const tagId = req.params.id;
    const { relationshipId } = req.params;
    const expectedVersion = normalizeOptionalExpectedVersion(req.body.expectedVersion);

    if (!isUuid(tagId) || !isUuid(relationshipId)) {
      return res.status(404).json({
        ok: false,
        message: "Scripture relationship not found"
      });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "TAG_SCRIPTURE_VERSION_INVALID",
        message: "expectedVersion must be a positive integer"
      });
    }

    await client.query("BEGIN");

    const existing = await getTagScriptureById(
      client,
      userId,
      tagId,
      relationshipId
    );

    if (!existing) {
      await client.query("ROLLBACK");
      return res.status(404).json({
        ok: false,
        message: "Scripture relationship not found"
      });
    }

    const referenceValue = Object.prototype.hasOwnProperty.call(req.body, "reference")
      ? req.body.reference
      : existing.normalized_reference;
    const parsedReference = parseScriptureReference(referenceValue);

    if (!parsedReference) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        ok: false,
        code: "INVALID_SCRIPTURE_REFERENCE",
        message: "Enter a valid Scripture reference"
      });
    }

    const scriptureReference = await getOrCreateScriptureReference(
      client,
      parsedReference
    );

    if (
      await tagScriptureReferenceExists(
        client,
        userId,
        tagId,
        scriptureReference.id,
        relationshipId
      )
    ) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        ok: false,
        code: "TAG_SCRIPTURE_DUPLICATE",
        message: "This Scripture reference is already connected to this tag"
      });
    }

    const note = Object.prototype.hasOwnProperty.call(req.body, "note")
      ? normalizeOptionalText(req.body.note)
      : existing.note || "";
    const sortOrder = Object.prototype.hasOwnProperty.call(req.body, "sortOrder")
      ? normalizeSortOrder(req.body.sortOrder, existing.sort_order)
      : existing.sort_order;

    const updateResult = await client.query(
      `
      UPDATE tag_scripture_references
      SET
        scripture_reference_id = $4,
        note = $5,
        sort_order = $6,
        version = version + 1,
        updated_at = NOW()
      WHERE user_id = $1
        AND tag_id = $2
        AND id = $3
        AND ($7::integer IS NULL OR version = $7)
      RETURNING id
      `,
      [
        userId,
        tagId,
        relationshipId,
        scriptureReference.id,
        note,
        sortOrder,
        expectedVersion
      ]
    );

    if (!updateResult.rows.length) {
      const latest = await getTagScriptureById(client, userId, tagId, relationshipId);
      await client.query("ROLLBACK");

      return res.status(409).json({
        ok: false,
        code: "TAG_SCRIPTURE_VERSION_CONFLICT",
        message: "This Keyword Scripture changed since it was loaded.",
        latestScripture: latest ? mapTagScriptureRow(latest) : null
      });
    }

    const relationship = await getTagScriptureById(
      client,
      userId,
      tagId,
      relationshipId
    );

    await client.query("COMMIT");

    return res.json({
      ok: true,
      scripture: mapTagScriptureRow(relationship)
    });
  } catch (error) {
    await client?.rollbackAfterError();

    if (error.code === "23505") {
      return res.status(409).json({
        ok: false,
        code: "TAG_SCRIPTURE_DUPLICATE",
        message: "This Scripture reference is already connected to this tag"
      });
    }

    console.error("Update tag Scripture error:");
    return res.status(500).json({
      ok: false,
      message: "Failed to update tag Scripture"
    });
  } finally {
    client.release();
  }
});

app.delete("/api/study-tags/:id/scriptures/:relationshipId", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const tagId = req.params.id;
    const { relationshipId } = req.params;
    const expectedVersion = normalizeOptionalExpectedVersion(req.query.expectedVersion);

    if (!isUuid(tagId) || !isUuid(relationshipId)) {
      return res.status(404).json({
        ok: false,
        message: "Scripture relationship not found"
      });
    }

    if (Number.isNaN(expectedVersion)) {
      return res.status(400).json({
        ok: false,
        code: "TAG_SCRIPTURE_VERSION_INVALID",
        message: "expectedVersion must be a positive integer"
      });
    }

    const result = await pool.query(
      `
      DELETE FROM tag_scripture_references
      WHERE user_id = $1
        AND tag_id = $2
        AND id = $3
        AND ($4::integer IS NULL OR version = $4)
      RETURNING id
      `,
      [userId, tagId, relationshipId, expectedVersion]
    );

    if (!result.rows.length) {
      const latest = await getTagScriptureById(pool, userId, tagId, relationshipId);

      if (!latest) {
        return res.status(404).json({ ok: false, message: "Scripture relationship not found" });
      }

      return res.status(409).json({
        ok: false,
        code: "TAG_SCRIPTURE_VERSION_CONFLICT",
        message: "This Keyword Scripture changed before it could be deleted.",
        latestScripture: mapTagScriptureRow(latest)
      });
    }

    return res.json({
      ok: true,
      message: "Scripture removed from tag"
    });
  } catch (error) {
    console.error("Delete tag Scripture error:", error);
    return res.status(500).json({
      ok: false,
      message: "Failed to remove Scripture from tag"
    });
  }
});

app.get("/api/scripture-references/tags/chapter", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const parsedChapter = parseScriptureReference(req.query.reference);

    if (
      !parsedChapter ||
      parsedChapter.startVerse !== null ||
      parsedChapter.startChapter !== parsedChapter.endChapter
    ) {
      return res.status(400).json({
        ok: false,
        code: "INVALID_SCRIPTURE_CHAPTER",
        message: "Enter a valid Bible chapter"
      });
    }

    const chapterNumber = parsedChapter.startChapter;

    const result = await pool.query(
      `
      SELECT
        sr.normalized_reference,
        sr.book,
        sr.start_chapter,
        sr.start_verse,
        sr.end_chapter,
        sr.end_verse,
        t.id,
        t.user_id,
        t.name,
        t.color,
        t.sort_order,
        t.version,
        t.created_at,
        t.updated_at,
        tsr.id AS relationship_id,
        tsr.note AS relationship_note,
        tsr.sort_order AS relationship_sort_order,
        tsr.version AS relationship_version
      FROM scripture_references sr
      INNER JOIN tag_scripture_references tsr
        ON tsr.scripture_reference_id = sr.id
      INNER JOIN user_tags t
        ON t.id = tsr.tag_id
        AND t.user_id = tsr.user_id
      WHERE sr.book = $1
        AND sr.start_chapter <= $2
        AND sr.end_chapter >= $2
        AND tsr.user_id = $3
      ORDER BY
        COALESCE(sr.start_verse, 0),
        COALESCE(sr.end_verse, 0),
        t.sort_order,
        t.name
      `,
      [parsedChapter.book, chapterNumber, userId]
    );

    const referenceMap = new Map();

    result.rows.forEach((row) => {
      const key = row.normalized_reference;
      let entry = referenceMap.get(key);

      if (!entry) {
        entry = {
          reference: row.normalized_reference,
          startChapter: Number(row.start_chapter),
          startVerse: row.start_verse === null ? null : Number(row.start_verse),
          endChapter: Number(row.end_chapter),
          endVerse: row.end_verse === null ? null : Number(row.end_verse),
          tags: []
        };
        referenceMap.set(key, entry);
      }

      entry.tags.push({
        ...mapTagRow(row),
        relationshipId: row.relationship_id,
        relationshipVersion: Number(row.relationship_version) || 1,
        note: row.relationship_note || "",
        relationshipSortOrder: Number(row.relationship_sort_order) || 0
      });
    });

    return res.json({
      ok: true,
      chapterReference: parsedChapter.normalizedReference,
      references: Array.from(referenceMap.values())
    });
  } catch (error) {
    console.error("Get chapter Scripture tags error:", error);
    return res.status(500).json({
      ok: false,
      message: "Failed to load chapter Scripture Keywords"
    });
  }
});

app.get("/api/scripture-references/tags", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const parsedReference = parseScriptureReference(req.query.reference);

    if (!parsedReference) {
      return res.status(400).json({
        ok: false,
        code: "INVALID_SCRIPTURE_REFERENCE",
        message: "Enter a valid Scripture reference"
      });
    }

    const result = await pool.query(
      `
      SELECT
        t.id,
        t.user_id,
        t.name,
        t.color,
        t.sort_order,
        t.version,
        t.created_at,
        t.updated_at,
        tsr.id AS relationship_id,
        tsr.note AS relationship_note,
        tsr.sort_order AS relationship_sort_order,
        tsr.version AS relationship_version
      FROM scripture_references sr
      INNER JOIN tag_scripture_references tsr
        ON tsr.scripture_reference_id = sr.id
      INNER JOIN user_tags t
        ON t.id = tsr.tag_id
        AND t.user_id = tsr.user_id
      WHERE sr.normalized_reference = $1
        AND tsr.user_id = $2
      ORDER BY t.sort_order, t.name
      `,
      [parsedReference.normalizedReference, userId]
    );

    return res.json({
      ok: true,
      reference: parsedReference.normalizedReference,
      tags: result.rows.map((row) => ({
        ...mapTagRow(row),
        relationshipId: row.relationship_id,
        relationshipVersion: Number(row.relationship_version) || 1,
        note: row.relationship_note || "",
        relationshipSortOrder: Number(row.relationship_sort_order) || 0
      }))
    });
  } catch (error) {
    console.error("Get Scripture tags error:", error);
    return res.status(500).json({
      ok: false,
      message: "Failed to load Scripture tags"
    });
  }
});

app.get("/api/studies", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;

    await ensureUserStudyCategories(userId);

    const result = await pool.query(
      `
      SELECT
        s.id,
        s.version,
        s.user_id,
        s.title,
        s.study_type,
        s.speaker,
        s.location,
        s.study_date,
        s.main_scripture,
        s.category_id,
        c.name AS category_name,
        s.linked_scriptures,
        s.content_html,
        s.preview_text,
        s.created_at,
        s.updated_at,
        COALESCE(
          jsonb_agg(
            jsonb_build_object(
              'id', t.id,
              'name', t.name,
              'color', t.color,
              'sortOrder', t.sort_order
            )
            ORDER BY t.sort_order, t.name
          ) FILTER (WHERE t.id IS NOT NULL),
          '[]'::jsonb
        ) AS tags
      FROM saved_studies s
      LEFT JOIN user_study_categories c
        ON c.user_id = s.user_id
        AND c.id = s.category_id
      LEFT JOIN saved_study_tags st
        ON st.user_id = s.user_id
        AND st.study_id = s.id
      LEFT JOIN user_tags t
        ON t.user_id = st.user_id
        AND t.id = st.tag_id
      WHERE s.user_id = $1
      GROUP BY s.id, c.id
      ORDER BY s.updated_at DESC
      `,
      [userId]
    );

    res.json({
      ok: true,
      studies: result.rows.map(mapStudyRow)
    });
  } catch (error) {
    console.error("Get studies error:", error);

    res.status(500).json({
      ok: false,
      message: "Failed to load studies"
    });
  }
});

app.get("/api/studies/:id/related-scriptures", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const studyId = req.params.id;

    const studyResult = await pool.query(
      `
      SELECT id
      FROM saved_studies
      WHERE user_id = $1
        AND id = $2
      LIMIT 1
      `,
      [userId, studyId]
    );

    if (!studyResult.rows.length) {
      return res.status(404).json({
        ok: false,
        message: "Study not found"
      });
    }

    const result = await pool.query(
      `
      SELECT
        sr.id AS scripture_reference_id,
        sr.normalized_reference,
        sr.book,
        sr.start_chapter,
        sr.start_verse,
        sr.end_chapter,
        sr.end_verse,
        tsr.id AS relationship_id,
        tsr.note,
        tsr.sort_order AS relationship_sort_order,
        t.id AS tag_id,
        t.name AS tag_name,
        t.color AS tag_color,
        t.sort_order AS tag_sort_order
      FROM saved_study_tags sst
      INNER JOIN user_tags t
        ON t.id = sst.tag_id
        AND t.user_id = sst.user_id
      INNER JOIN tag_scripture_references tsr
        ON tsr.tag_id = t.id
        AND tsr.user_id = t.user_id
      INNER JOIN scripture_references sr
        ON sr.id = tsr.scripture_reference_id
      WHERE sst.user_id = $1
        AND sst.study_id = $2
      ORDER BY
        t.sort_order,
        t.name,
        tsr.sort_order,
        tsr.created_at,
        sr.normalized_reference
      `,
      [userId, studyId]
    );

    const grouped = new Map();

    for (const row of result.rows) {
      const key = String(row.scripture_reference_id);

      if (!grouped.has(key)) {
        grouped.set(key, {
          scriptureReferenceId: row.scripture_reference_id,
          reference: row.normalized_reference,
          normalizedReference: row.normalized_reference,
          book: row.book,
          startChapter: row.start_chapter,
          startVerse: row.start_verse,
          endChapter: row.end_chapter,
          endVerse: row.end_verse,
          connections: []
        });
      }

      grouped.get(key).connections.push({
        relationshipId: row.relationship_id,
        tagId: row.tag_id,
        tagName: row.tag_name,
        tagColor: normalizeColor(row.tag_color),
        note: row.note || "",
        sortOrder: Number(row.relationship_sort_order) || 0
      });
    }

    return res.json({
      ok: true,
      scriptures: Array.from(grouped.values())
    });
  } catch (error) {
    console.error("Get related Scriptures error:", error);
    return res.status(500).json({
      ok: false,
      message: "Failed to load related Scriptures"
    });
  }
});

app.get("/api/studies/:id", requireAuth(), async (req, res) => {
  try {
    const userId = req.auth.userId;
    const { id } = req.params;

    const study = await getStudyById(userId, id);

    if (!study) {
      return res.status(404).json({
        ok: false,
        message: "Study not found"
      });
    }

    res.json({
      ok: true,
      study
    });
  } catch (error) {
    console.error("Get study error:", error);

    res.status(500).json({
      ok: false,
      message: "Failed to load study"
    });
  }
});

app.post("/api/studies", requireAuth(), async (req, res) => {
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    const userId = req.auth.userId;
    const title = normalizeText(req.body.title);
    const categoryId = normalizeOptionalText(req.body.categoryId) || null;
    const contentHtml = typeof req.body.contentHtml === "string"
      ? req.body.contentHtml
      : "";

    const previewText =
      normalizeOptionalText(req.body.previewText) ||
      buildPreviewText(contentHtml);

    if (!title) {
      return res.status(400).json({
        ok: false,
        message: "Study title is required"
      });
    }

    if (!(await categoryBelongsToUser(userId, categoryId, client))) {
      return res.status(400).json({
        ok: false,
        message: "Selected category is not available"
      });
    }

    await client.query("BEGIN");

    const categoryName = categoryId
      ? (
          await client.query(
            `
            SELECT name
            FROM user_study_categories
            WHERE user_id = $1
              AND id = $2
            LIMIT 1
            `,
            [userId, categoryId]
          )
        ).rows[0]?.name || "Study"
      : "Study";

    const result = await client.query(
      `
      INSERT INTO saved_studies (
        user_id,
        title,
        category_id,
        study_type,
        speaker,
        location,
        study_date,
        main_scripture,
        linked_scriptures,
        content_html,
        preview_text,
        created_at,
        updated_at
      )
      VALUES (
        $1,
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8,
        $9::jsonb,
        $10,
        $11,
        NOW(),
        NOW()
      )
      RETURNING id
      `,
      [
        userId,
        title,
        categoryId,
        categoryName,
        normalizeOptionalText(req.body.speaker),
        normalizeOptionalText(req.body.location),
        normalizeStudyDate(req.body.studyDate),
        normalizeOptionalText(req.body.mainScripture),
        JSON.stringify(normalizeJsonArray(req.body.linkedScriptures)),
        contentHtml,
        previewText
      ]
    );

    const studyId = result.rows[0].id;

    await replaceStudyTags(
      client,
      userId,
      studyId,
      req.body.tagIds
    );

    const study = await getStudyById(
      userId,
      studyId,
      client
    );

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id, entity_type, entity_key, operation,
        resulting_version, changed_at
      )
      VALUES ($1, 'study', $2, 'create', $3, NOW())
      `,
      [userId, studyId, Number(study?.version) || 1]
    );

    await client.query("COMMIT");

    res.status(201).json({
      ok: true,
      message: "Study saved",
      study
    });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Create study error:");

    res.status(500).json({
      ok: false,
      message: "Failed to save study"
    });
  } finally {
    client.release();
  }
});

app.put("/api/studies/:id", requireAuth(), async (req, res) => {
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    const userId = req.auth.userId;
    const { id } = req.params;

    const title = normalizeText(req.body.title);
    const categoryId = normalizeOptionalText(req.body.categoryId) || null;

    const contentHtml = typeof req.body.contentHtml === "string"
      ? req.body.contentHtml
      : "";

    const previewText =
      normalizeOptionalText(req.body.previewText) ||
      buildPreviewText(contentHtml);

    const expectedVersion = Number(req.body.expectedVersion);

    if (!title) {
      return res.status(400).json({
        ok: false,
        message: "Study title is required"
      });
    }

    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      return res.status(428).json({
        ok: false,
        code: "STUDY_VERSION_REQUIRED",
        message: "This study must be reloaded before it can be saved."
      });
    }

    if (!(await categoryBelongsToUser(userId, categoryId, client))) {
      return res.status(400).json({
        ok: false,
        message: "Selected category is not available"
      });
    }

    await client.query("BEGIN");

    const categoryName = categoryId
      ? (
          await client.query(
            `
            SELECT name
            FROM user_study_categories
            WHERE user_id = $1
              AND id = $2
            LIMIT 1
            `,
            [userId, categoryId]
          )
        ).rows[0]?.name || "Study"
      : "Study";

    const result = await client.query(
      `
      UPDATE saved_studies
      SET
        title = $3,
        category_id = $4,
        study_type = $5,
        speaker = $6,
        location = $7,
        study_date = $8,
        main_scripture = $9,
        linked_scriptures = $10::jsonb,
        content_html = $11,
        preview_text = $12,
        version = version + 1,
        updated_at = NOW()
      WHERE user_id = $1
        AND id = $2
        AND version = $13
      RETURNING id, version
      `,
      [
        userId,
        id,
        title,
        categoryId,
        categoryName,
        normalizeOptionalText(req.body.speaker),
        normalizeOptionalText(req.body.location),
        normalizeStudyDate(req.body.studyDate),
        normalizeOptionalText(req.body.mainScripture),
        JSON.stringify(normalizeJsonArray(req.body.linkedScriptures)),
        contentHtml,
        previewText,
        expectedVersion
      ]
    );

    if (!result.rows.length) {
      const latestStudy = await getStudyById(
        userId,
        id,
        client
      );

      await client.query("ROLLBACK");

      if (!latestStudy) {
        return res.status(404).json({
          ok: false,
          message: "Study not found"
        });
      }

      return res.status(409).json({
        ok: false,
        code: "STUDY_VERSION_CONFLICT",
        message: "This study was updated in another window or device.",
        latestStudy
      });
    }

    await replaceStudyTags(
      client,
      userId,
      id,
      req.body.tagIds
    );

    const study = await getStudyById(
      userId,
      id,
      client
    );

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id, entity_type, entity_key, operation,
        resulting_version, changed_at
      )
      VALUES ($1, 'study', $2, 'update', $3, NOW())
      `,
      [userId, id, Number(study?.version) || null]
    );

    await client.query("COMMIT");

    res.json({
      ok: true,
      message: "Study updated",
      study
    });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Update study error:");

    res.status(500).json({
      ok: false,
      message: "Failed to update study"
    });
  } finally {
    client.release();
  }
});

app.delete("/api/studies/:id", requireAuth(), async (req, res) => {
  const client = await acquireRouteClient(res);
  if (!client) return;

  try {
    const userId = req.auth.userId;
    const { id } = req.params;
    const expectedVersion = Number(req.query.expectedVersion);

    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      return res.status(428).json({
        ok: false,
        code: "STUDY_VERSION_REQUIRED",
        message: "This study must be reloaded before it can be deleted."
      });
    }

    await client.query("BEGIN");

    const result = await client.query(
      `
      DELETE FROM saved_studies
      WHERE user_id = $1
        AND id = $2
        AND version = $3
      RETURNING id
      `,
      [
        userId,
        id,
        expectedVersion
      ]
    );

    if (result.rows.length === 0) {
      const latestStudy = await getStudyById(
        userId,
        id,
        client
      );

      await client.query("ROLLBACK");

      if (!latestStudy) {
        return res.status(404).json({
          ok: false,
          message: "Study not found"
        });
      }

      return res.status(409).json({
        ok: false,
        code: "STUDY_VERSION_CONFLICT",
        message: "This study changed before it could be deleted.",
        latestStudy
      });
    }

    await client.query(
      `
      INSERT INTO sync_change_log (
        user_id, entity_type, entity_key, operation,
        resulting_version, changed_at
      )
      VALUES ($1, 'study', $2, 'delete', $3, NOW())
      `,
      [userId, id, null]
    );

    await client.query("COMMIT");

    res.json({
      ok: true,
      message: "Study deleted"
    });
  } catch (error) {
    await client?.rollbackAfterError();
    console.error("Delete study error:");

    res.status(500).json({
      ok: false,
      message: "Failed to delete study"
    });
  } finally {
    client.release();
  }
});

// Serve your existing static files
app.use(express.static(__dirname));

// Default page
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

const PORT = process.env.PORT || 8080;

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Bible app running on port ${PORT}`);
});
