/**
 * Periodically asks Claude Code for active-session /cost snapshots.
 * This is best-effort: Claude CLI may return zero for resumed sessions, so zero
 * results never overwrite local pricing estimates.
 */

const fs = require("fs");
const { execFile } = require("child_process");

function parseJsonResult(stdout) {
  if (!stdout || typeof stdout !== "string") return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const line = trimmed
      .split("\n")
      .reverse()
      .find((candidate) => candidate.trim().startsWith("{"));
    if (!line) return null;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }
}

function normalizeCostSnapshot(result) {
  if (!result || typeof result !== "object") return null;
  const total = Number(result.total_cost_usd);
  if (!Number.isFinite(total) || total <= 0) return null;

  return {
    total_cost_usd: Math.round(total * 10000) / 10000,
    captured_at: new Date().toISOString(),
    source: "claude_cost_command",
    sync_method: "claude_print_resume",
    claude_session_id: result.session_id || null,
    usage: result.usage || null,
    modelUsage: result.modelUsage || null,
  };
}

function readMetadata(session) {
  if (!session?.metadata) return {};
  try {
    return JSON.parse(session.metadata);
  } catch {
    return {};
  }
}

function saveSnapshot(dbModule, session, snapshot) {
  const meta = readMetadata(session);
  meta.cost_source = "claude_cost_command";
  meta.claude_cost = snapshot;
  meta.claude_cost_sync = {
    last_checked_at: snapshot.captured_at,
    last_status: "captured",
    last_total_cost_usd: snapshot.total_cost_usd,
    sync_method: "claude_print_resume",
  };
  dbModule.stmts.updateSession.run(null, null, null, JSON.stringify(meta), session.id);
}

function saveSyncAttempt(dbModule, session, attempt) {
  const meta = readMetadata(session);
  meta.cost_source = meta.cost_source || "estimated_pricing";
  meta.claude_cost_sync = {
    last_checked_at: new Date().toISOString(),
    sync_method: "claude_print_resume",
    ...attempt,
  };
  dbModule.stmts.updateSession.run(null, null, null, JSON.stringify(meta), session.id);
}

function runClaudeCost(session, options = {}) {
  const execFileImpl = options.execFile || execFile;
  const command = options.command || process.env.CLAUDE_COST_COMMAND || "claude";
  const timeoutMs =
    options.timeoutMs ?? Number.parseInt(process.env.CLAUDE_COST_TIMEOUT_MS || "15000", 10);
  const maxBudgetUsd = process.env.CLAUDE_COST_MAX_BUDGET_USD || "0.01";

  return new Promise((resolve) => {
    execFileImpl(
      command,
      [
        "-p",
        "/cost",
        "--resume",
        session.id,
        "--output-format",
        "json",
        "--max-budget-usd",
        maxBudgetUsd,
      ],
      {
        cwd: session.cwd,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout) => {
        if (error) {
          resolve({ ok: false, error: error.message });
          return;
        }
        const parsed = parseJsonResult(stdout);
        const snapshot = normalizeCostSnapshot(parsed);
        resolve({
          ok: !!snapshot,
          snapshot,
          raw_total_cost_usd: Number(parsed?.total_cost_usd) || 0,
          raw_session_id: parsed?.session_id || null,
        });
      }
    );
  });
}

async function syncActiveSessionCosts(dbModule, options = {}) {
  const limit =
    options.limit ?? Number.parseInt(process.env.CLAUDE_COST_MAX_SESSIONS_PER_SWEEP || "1000", 10);
  const rows = dbModule.db
    .prepare(
      `SELECT id, cwd, metadata
       FROM sessions
       WHERE status = 'active'
         AND cwd IS NOT NULL
       ORDER BY updated_at DESC
       LIMIT ?`
    )
    .all(limit);

  let checked = 0;
  let updated = 0;
  let skipped = 0;

  for (const session of rows) {
    if (!session.cwd || !fs.existsSync(session.cwd) || !fs.statSync(session.cwd).isDirectory()) {
      skipped++;
      continue;
    }

    checked++;
    const result = await runClaudeCost(session, options);
    if (!result.ok || !result.snapshot) {
      saveSyncAttempt(dbModule, session, {
        last_status: result.error ? "error" : "zero_result",
        last_error: result.error || null,
        last_total_cost_usd: result.raw_total_cost_usd ?? null,
        claude_session_id: result.raw_session_id || null,
      });
      continue;
    }

    saveSnapshot(dbModule, session, result.snapshot);
    updated++;
    if (options.broadcast) {
      options.broadcast("session_updated", dbModule.stmts.getSession.get(session.id));
    }
  }

  return { checked, updated, skipped };
}

function shouldEnableClaudeCostSync() {
  return process.env.CLAUDE_COST_CHECK_ENABLED !== "0";
}

module.exports = {
  parseJsonResult,
  normalizeCostSnapshot,
  runClaudeCost,
  saveSnapshot,
  syncActiveSessionCosts,
  shouldEnableClaudeCostSync,
};
