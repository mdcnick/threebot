// Built-in SQLite (WAL) storage for Projects board, Rooms, Routine History, and Action Audit Log.
// Uses Node 22.18+'s built-in `node:sqlite` (zero native dependencies).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SnapshotName = "rooms" | "projects";

export type BotApiSession = {
  botSlug: string;
  sessionId: string;
  threadId: string;
  environmentId: string;
  createdAt: number;
  updatedAt: number;
};

export type AuditEntry = {
  id: number;
  at: string;
  botSlug: string | null;
  action: string;
  target: string | null;
  status: "ok" | "error" | "denied";
  runId: string | null;
  threadId: string | null;
  details: Record<string, unknown> | null;
};

export type AuditInput = {
  at?: string;
  botSlug?: string | null;
  action: string;
  target?: string | null;
  status?: "ok" | "error" | "denied";
  runId?: string | null;
  threadId?: string | null;
  details?: Record<string, unknown> | null;
};

export type FeedbackProposalRow = {
  id: string;
  threadId: string;
  botSlug: string | null;
  botName: string | null;
  kind: "bug" | "feature" | "feedback";
  title: string;
  body: string;
  repo: string;
  status: "pending" | "sent" | "dismissed";
  issueUrl: string | null;
  issueNumber: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** The Threebot version the user runs that first contained the fix for `issueNumber`. */
  shippedInVersion?: string | null;
  shippedNotifiedAt?: string | null;
  shippedAck?: FeedbackShippedAck | null;
  /** The fix commit (abbreviated) behind `shippedInVersion`, from the manifest. */
  shippedSha?: string | null;
  /** Open issues that looked like the same report when it was proposed (JSON-decoded). */
  duplicates?: FeedbackDuplicate[] | null;
};

export type FeedbackShippedAck = "fixed" | "still_broken" | "dismissed";
export type FeedbackDuplicate = { number: number; title: string; url: string };

const FEEDBACK_ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["shipped_in_version", "TEXT"],
  ["shipped_notified_at", "TEXT"],
  ["shipped_ack", "TEXT"],
  ["shipped_sha", "TEXT"],
  ["duplicates", "TEXT"],
];

export function createDatabase(dbPath: string) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS kv_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT,
      area TEXT,
      archived INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_items_archived_updated ON projects_items (archived, updated_at);

    CREATE TABLE IF NOT EXISTS projects_activity (
      seq INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      item_id TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_activity_item ON projects_activity (item_id);

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS routine_history (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      at TEXT NOT NULL,
      status TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      thread_id TEXT,
      run_id TEXT,
      source TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_routine_history_task_at ON routine_history (task_id, at DESC);

    CREATE TABLE IF NOT EXISTS bot_api_sessions (
      bot_slug TEXT NOT NULL,
      session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL UNIQUE,
      environment_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (bot_slug, session_id)
    );
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      delivery_id TEXT NOT NULL UNIQUE,
      bot_slug TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      event TEXT,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      receipt_mode TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (bot_slug, idempotency_key)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      bot_slug TEXT,
      action TEXT NOT NULL,
      target TEXT,
      status TEXT NOT NULL,
      run_id TEXT,
      thread_id TEXT,
      details TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_log_bot_at ON audit_log (bot_slug, at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log (at DESC);

    CREATE TABLE IF NOT EXISTS feedback_proposals (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      bot_slug TEXT,
      bot_name TEXT,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      repo TEXT NOT NULL,
      status TEXT NOT NULL,
      issue_url TEXT,
      issue_number INTEGER,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_proposals_thread_updated ON feedback_proposals (thread_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_feedback_proposals_status_updated ON feedback_proposals (status, updated_at DESC);
  `);
  migrateFeedbackColumns();

  // Additive, idempotent: columns newer releases added to feedback_proposals. Older releases ignore them.
  function migrateFeedbackColumns() {
    const have = new Set((db.prepare("PRAGMA table_info(feedback_proposals)").all() as Array<{ name: string }>).map((col) => col.name));
    for (const [name, type] of FEEDBACK_ADDED_COLUMNS) {
      if (have.has(name)) continue;
      try {
        db.exec(`ALTER TABLE feedback_proposals ADD COLUMN ${name} ${type}`);
      } catch (error) {
        // Another process may have added it between the check and the ALTER.
        if (!/duplicate column/i.test(String((error as Error)?.message))) throw error;
      }
    }
  }

  function transaction<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw error;
    }
  }

  function getMeta(key: string): string | null {
    const row = db.prepare("SELECT value FROM kv_meta WHERE key = ?").get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  function setMeta(key: string, value: string) {
    db.prepare("INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // Written in the same transaction as the rows. A later manifest can recover the JSON after a restart.
  function recordSnapshotTime(name: SnapshotName, incoming?: number) {
    const key = `snapshot:${name}`;
    const stamp = incoming ?? Math.max(Date.now(), Number(getMeta(key)) + 1);
    setMeta(key, String(stamp));
    return stamp;
  }

  function recordAudit(input: AuditInput): AuditEntry {
    const at = input.at ?? new Date().toISOString();
    const botSlug = input.botSlug ?? null;
    const target = input.target ?? null;
    const status = input.status ?? "ok";
    const runId = input.runId ?? null;
    const threadId = input.threadId ?? null;
    const details = input.details ?? null;
    const result = db.prepare(
      "INSERT INTO audit_log (at, bot_slug, action, target, status, run_id, thread_id, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(at, botSlug, input.action, target, status, runId, threadId, details ? JSON.stringify(details) : null);
    return {
      id: Number(result.lastInsertRowid),
      at,
      botSlug,
      action: input.action,
      target,
      status,
      runId,
      threadId,
      details,
    };
  }

  function listAudit({ botSlug, limit = 100, beforeId }: { botSlug?: string; limit?: number; beforeId?: number } = {}): AuditEntry[] {
    const capped = Math.max(1, Math.min(500, Number(limit) || 100));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (botSlug) {
      clauses.push("bot_slug = ?");
      params.push(botSlug);
    }
    if (typeof beforeId === "number" && Number.isFinite(beforeId)) {
      clauses.push("id < ?");
      params.push(beforeId);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(capped);
    const rows = db.prepare(`SELECT id, at, bot_slug, action, target, status, run_id, thread_id, details FROM audit_log ${where} ORDER BY id DESC LIMIT ?`).all(...params) as Array<{
      id: number; at: string; bot_slug: string | null; action: string; target: string | null;
      status: "ok" | "error" | "denied"; run_id: string | null; thread_id: string | null; details: string | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      at: row.at,
      botSlug: row.bot_slug,
      action: row.action,
      target: row.target,
      status: row.status,
      runId: row.run_id,
      threadId: row.thread_id,
      details: row.details ? JSON.parse(row.details) as Record<string, unknown> : null,
    }));
  }

  function migrateFromJson(appDir: string) {
    // Keep the original JSON snapshots readable if the updater rolls back to a pre-SQLite release.
    // The migration markers commit with the imported rows and prevent re-import on normal restarts.
    // 1. Projects
    const projectsFile = path.join(appDir, "projects.json");
    if (existsSync(projectsFile) && !getMeta("snapshot:projects") && !getMeta("migrated:projects")) {
      const raw = JSON.parse(readFileSync(projectsFile, "utf8")) as {
        version?: number;
        seq?: number;
        items?: Record<string, { id: string; kind: string; title: string; status?: string; area?: string; archived?: boolean; pinned?: boolean; updatedAt?: string }>;
        activity?: Array<{ seq: number; at: string; itemId: string }>;
      };
      transaction(() => {
        setMeta("projects:version", String(Number(raw.version) || 1));
        setMeta("projects:seq", String(Number(raw.seq) || 0));
        const insertItem = db.prepare(
          "INSERT OR REPLACE INTO projects_items (id, kind, title, status, area, archived, pinned, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        for (const item of Object.values(raw.items ?? {})) {
          if (!item || typeof item.id !== "string") continue;
          insertItem.run(item.id, item.kind ?? "task", item.title ?? "", item.status ?? null, item.area ?? null, item.archived ? 1 : 0, item.pinned ? 1 : 0, item.updatedAt ?? "", JSON.stringify(item));
        }
        const insertAct = db.prepare("INSERT OR REPLACE INTO projects_activity (seq, at, item_id, data) VALUES (?, ?, ?, ?)");
        for (const entry of raw.activity ?? []) {
          if (!entry || typeof entry.seq !== "number") continue;
          insertAct.run(entry.seq, entry.at ?? "", entry.itemId ?? "", JSON.stringify(entry));
        }
        setMeta("migrated:projects", new Date().toISOString());
      });
    }

    // 2. Rooms
    const roomsFile = path.join(appDir, "rooms.json");
    if (existsSync(roomsFile) && !getMeta("snapshot:rooms") && !getMeta("migrated:rooms")) {
      const raw = JSON.parse(readFileSync(roomsFile, "utf8")) as {
        rooms?: Array<{ id: string; name?: string; pinned?: boolean }>;
      };
      transaction(() => {
        const insertRoom = db.prepare("INSERT OR REPLACE INTO rooms (id, name, pinned, data) VALUES (?, ?, ?, ?)");
        for (const room of raw.rooms ?? []) {
          if (!room || typeof room.id !== "string") continue;
          insertRoom.run(room.id, room.name ?? "", room.pinned ? 1 : 0, JSON.stringify(room));
        }
        setMeta("migrated:rooms", new Date().toISOString());
      });
    }

    // 3. Routine history
    const historyFile = path.join(appDir, "routine-history.json");
    if (existsSync(historyFile) && !getMeta("migrated:routine-history")) {
      const raw = JSON.parse(readFileSync(historyFile, "utf8")) as {
        observingSince?: string;
        rows?: Array<{ id: string; taskId: string; at: string; status: string; trigger: string; threadId?: string | null; runId?: string | null; source: string }>;
      };
      transaction(() => {
        if (raw.observingSince) setMeta("routine_history:observing_since", raw.observingSince);
        const insertRow = db.prepare(
          "INSERT OR REPLACE INTO routine_history (id, task_id, at, status, trigger_type, thread_id, run_id, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        );
        for (const row of raw.rows ?? []) {
          if (!row || typeof row.id !== "string") continue;
          insertRow.run(row.id, row.taskId, row.at, row.status, row.trigger, row.threadId ?? null, row.runId ?? null, row.source);
        }
        setMeta("migrated:routine-history", new Date().toISOString());
      });
    }
  }

  type RawFeedbackRow = {
    id: string; thread_id: string; bot_slug: string | null; bot_name: string | null;
    kind: "bug" | "feature" | "feedback"; title: string; body: string; repo: string;
    status: "pending" | "sent" | "dismissed"; issue_url: string | null; issue_number: number | null;
    error: string | null; created_at: string; updated_at: string;
    shipped_in_version?: string | null; shipped_notified_at?: string | null; shipped_ack?: string | null; shipped_sha?: string | null; duplicates?: string | null;
  };
  const SHIPPED_ACKS = new Set<FeedbackShippedAck>(["fixed", "still_broken", "dismissed"]);
  const parseDuplicates = (raw: string | null | undefined): FeedbackDuplicate[] | null => {
    if (!raw) return null;
    try {
      const list = JSON.parse(raw) as unknown;
      return Array.isArray(list) ? list.filter((d): d is FeedbackDuplicate => Boolean(d) && typeof d.number === "number" && typeof d.title === "string" && typeof d.url === "string").slice(0, 5) : null;
    } catch {
      return null;
    }
  };
  const mapFeedbackRow = (row: RawFeedbackRow): FeedbackProposalRow => ({
    id: row.id,
    threadId: row.thread_id,
    botSlug: row.bot_slug,
    botName: row.bot_name,
    kind: row.kind,
    title: row.title,
    body: row.body,
    repo: row.repo,
    status: row.status,
    issueUrl: row.issue_url,
    issueNumber: row.issue_number,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    shippedInVersion: row.shipped_in_version ?? null,
    shippedNotifiedAt: row.shipped_notified_at ?? null,
    shippedSha: row.shipped_sha ?? null,
    shippedAck: row.shipped_ack && SHIPPED_ACKS.has(row.shipped_ack as FeedbackShippedAck) ? row.shipped_ack as FeedbackShippedAck : null,
    duplicates: parseDuplicates(row.duplicates),
  });

  function saveFeedbackProposal(row: FeedbackProposalRow): FeedbackProposalRow {
    db.prepare(`
      INSERT INTO feedback_proposals (id, thread_id, bot_slug, bot_name, kind, title, body, repo, status, issue_url, issue_number, error, created_at, updated_at, duplicates)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        status = excluded.status,
        issue_url = excluded.issue_url,
        issue_number = excluded.issue_number,
        error = excluded.error,
        updated_at = excluded.updated_at
    `).run(
      row.id, row.threadId, row.botSlug, row.botName, row.kind, row.title, row.body, row.repo,
      row.status, row.issueUrl, row.issueNumber, row.error, row.createdAt, row.updatedAt,
      row.duplicates?.length ? JSON.stringify(row.duplicates.slice(0, 5)) : null,
    );
    return row;
  }

  function getFeedbackProposal(id: string): FeedbackProposalRow | null {
    const row = db.prepare("SELECT * FROM feedback_proposals WHERE id = ?").get(id) as RawFeedbackRow | undefined;
    return row ? mapFeedbackRow(row) : null;
  }

  function listFeedbackProposals({ threadId, includeDismissed = false, limit = 50 }: { threadId?: string; includeDismissed?: boolean; limit?: number } = {}): FeedbackProposalRow[] {
    const capped = Math.max(1, Math.min(200, Number(limit) || 50));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (threadId) {
      clauses.push("thread_id = ?");
      params.push(threadId);
    }
    if (!includeDismissed) {
      clauses.push("status != 'dismissed'");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(capped);
    const rows = db.prepare(`SELECT * FROM feedback_proposals ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params) as RawFeedbackRow[];
    return rows.map(mapFeedbackRow);
  }

  /** Every proposal filed as a GitHub issue (a hidden "Filed" receipt included): the candidates for "shipped". */
  function listFiledFeedback(limit = 500): FeedbackProposalRow[] {
    const capped = Math.max(1, Math.min(2000, Number(limit) || 500));
    const rows = db.prepare("SELECT * FROM feedback_proposals WHERE issue_number IS NOT NULL ORDER BY updated_at DESC LIMIT ?").all(capped) as RawFeedbackRow[];
    return rows.map(mapFeedbackRow);
  }

  /** Shipped reports the user hasn't answered yet, newest first; one thread's, or all of them. */
  function listShippedFeedback({ threadId, limit = 50 }: { threadId?: string; limit?: number } = {}): FeedbackProposalRow[] {
    const capped = Math.max(1, Math.min(200, Number(limit) || 50));
    const params: Array<string | number> = [];
    let where = "issue_number IS NOT NULL AND shipped_in_version IS NOT NULL AND shipped_ack IS NULL";
    if (threadId) {
      where += " AND thread_id = ?";
      params.push(threadId);
    }
    params.push(capped);
    const rows = db.prepare(`SELECT * FROM feedback_proposals WHERE ${where} ORDER BY shipped_notified_at DESC, updated_at DESC LIMIT ?`).all(...params) as RawFeedbackRow[];
    return rows.map(mapFeedbackRow);
  }

  /**
   * Record that the user's build contains the fix. Fires once: a report that already has a version keeps
   * it, unless the user said it was still broken and a new fix commit landed since (then it asks again).
   * The same commit reappearing under another version (a Nightly fix promoted to Stable, a pruned Nightly
   * tag) is not a new fix.
   */
  function markFeedbackShipped(id: string, version: string, sha: string | null = null, at: string = new Date().toISOString()): boolean {
    const result = db.prepare(`
      UPDATE feedback_proposals
      SET shipped_in_version = ?, shipped_sha = ?, shipped_notified_at = ?, shipped_ack = NULL
      WHERE id = ? AND (shipped_in_version IS NULL OR (shipped_ack = 'still_broken' AND ? IS NOT NULL AND shipped_sha IS NOT ?))
    `).run(version, sha, at, id, sha, sha);
    return Number(result.changes) > 0;
  }

  function ackFeedbackShipped(id: string, ack: FeedbackShippedAck, at: string = new Date().toISOString()): FeedbackProposalRow | null {
    if (!SHIPPED_ACKS.has(ack)) throw Object.assign(new Error("Unknown answer."), { status: 400 });
    db.prepare("UPDATE feedback_proposals SET shipped_ack = ?, updated_at = ? WHERE id = ? AND shipped_in_version IS NOT NULL").run(ack, at, id);
    return getFeedbackProposal(id);
  }

  function dismissAllPendingFeedback(updatedAt: string = new Date().toISOString()) {
    db.prepare("UPDATE feedback_proposals SET status = 'dismissed', updated_at = ? WHERE status = 'pending'").run(updatedAt);
  }

  const sessionQuery = `SELECT bot_slug AS botSlug, session_id AS sessionId, thread_id AS threadId,
    environment_id AS environmentId, created_at AS createdAt, updated_at AS updatedAt
    FROM bot_api_sessions WHERE bot_slug=? AND`;

  function botApiSession(slug: string, sessionId: string) {
    return db.prepare(`${sessionQuery} session_id=?`).get(slug, sessionId) as BotApiSession | undefined;
  }

  function botApiThread(slug: string, threadId: string) {
    return db.prepare(`${sessionQuery} thread_id=?`).get(slug, threadId) as BotApiSession | undefined;
  }

  function countBotApiSessions(slug: string) {
    const row = db.prepare("SELECT COUNT(*) AS count FROM bot_api_sessions WHERE bot_slug=?").get(slug) as { count: number };
    return row.count;
  }

  function insertBotApiSession(input: Omit<BotApiSession, "createdAt" | "updatedAt">) {
    const { botSlug, sessionId, threadId, environmentId } = input;
    const now = Date.now();
    db.prepare(`INSERT INTO bot_api_sessions
      (bot_slug, session_id, thread_id, environment_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(bot_slug, session_id) DO NOTHING`)
      .run(botSlug, sessionId, threadId, environmentId, now, now);
    return botApiSession(botSlug, sessionId)!;
  }

  function touchBotApiSession({ botSlug, sessionId }: BotApiSession) {
    db.prepare("UPDATE bot_api_sessions SET updated_at=? WHERE bot_slug=? AND session_id=?")
      .run(Date.now(), botSlug, sessionId);
  }

  function webhookDelivery(slug: string, key: string) {
    return db.prepare(`SELECT delivery_id AS deliveryId, thread_id AS threadId, run_id AS runId,
      status, claimed_at AS claimedAt FROM webhook_deliveries WHERE bot_slug=? AND idempotency_key=?`)
      .get(slug, key) as { deliveryId: string; threadId: string; runId: string | null; status: string; claimedAt: number } | undefined;
  }

  function claimWebhook(input: {
    slug: string; key: string; deliveryId: string; threadId: string; event: string | null; mode: string;
  }) {
    const { slug, key, deliveryId, threadId, event, mode } = input;
    return transaction(() => {
      const old = webhookDelivery(slug, key);
      const now = Date.now();
      if (!old) {
        db.prepare(`INSERT INTO webhook_deliveries
          (delivery_id, bot_slug, idempotency_key, event, thread_id, receipt_mode, status, created_at, claimed_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(deliveryId, slug, key, event, threadId, mode, now, now);
        return { duplicate: false, deliveryId, threadId, runId: null };
      }
      // Keep the T3 command ID after a timeout or a gateway restart.
      if (old.status === "ok" || (old.status === "pending" && now - old.claimedAt < 60_000)) {
        return { duplicate: true, ...old };
      }
      db.prepare("UPDATE webhook_deliveries SET status='pending', claimed_at=? WHERE delivery_id=?")
        .run(now, old.deliveryId);
      return { duplicate: false, ...old };
    });
  }

  function finishWebhook(deliveryId: string, runId: string | null, status: "ok" | "error") {
    db.prepare("UPDATE webhook_deliveries SET run_id=?, status=? WHERE delivery_id=? AND status='pending'")
      .run(runId, status, deliveryId);
  }

  return {
    botApiSession, botApiThread, countBotApiSessions, insertBotApiSession, touchBotApiSession,
    webhookDelivery, claimWebhook, finishWebhook,
    raw: db,
    transaction,
    getMeta,
    setMeta,
    recordSnapshotTime,
    recordAudit,
    listAudit,
    saveFeedbackProposal,
    getFeedbackProposal,
    listFeedbackProposals,
    listFiledFeedback,
    listShippedFeedback,
    markFeedbackShipped,
    ackFeedbackShipped,
    dismissAllPendingFeedback,
    migrateFromJson,
    close: () => db.close(),
  };
}

export type ThreebotDb = ReturnType<typeof createDatabase>;
