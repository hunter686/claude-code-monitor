/**
 * @file Express router for managing pricing rules and calculating costs based on token usage. It provides endpoints to list, create/update, and delete pricing rules, as well as calculate total costs across all sessions or for a specific session. The cost calculation matches token usage against the most specific applicable pricing rule based on model patterns.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { Router } = require("express");
const fs = require("fs");
const path = require("path");
const { stmts, db } = require("../db");

const router = Router();

function parsePricingMultiplierEnv(name, fallback) {
  const parsed = Number.parseFloat(process.env[name] || "");
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

const AWS_BEDROCK_REGIONAL_MULTIPLIER = parsePricingMultiplierEnv(
  "AWS_BEDROCK_REGIONAL_PRICING_MULTIPLIER",
  1.1
);

function isClaude45OrNewer(model) {
  const match = String(model || "").match(/claude-(opus|sonnet|haiku)-(\d+)-(\d+)/);
  if (!match) return false;
  const major = Number.parseInt(match[2], 10);
  const minor = Number.parseInt(match[3], 10);
  return major > 4 || (major === 4 && minor >= 5);
}

function bedrockPricingModifier(row) {
  if (!isClaude45OrNewer(row.model)) return null;

  const sessionModel = String(row.session_model || row.provider_model || "");
  if (!sessionModel) return null;
  const lower = sessionModel.toLowerCase();
  if (lower.includes("global.anthropic.")) return null;

  const isBedrockArn = lower.startsWith("arn:aws:bedrock:");
  const isRegionalBedrockModel = /^(us|eu|jp|apac)\.anthropic\./.test(lower);
  if (!isBedrockArn && !isRegionalBedrockModel) return null;

  return {
    type: "aws_bedrock_regional",
    multiplier: AWS_BEDROCK_REGIONAL_MULTIPLIER,
    session_model: sessionModel,
  };
}

function isBedrockProfileModel(model) {
  const lower = String(model || "").toLowerCase();
  return (
    lower.startsWith("arn:aws:bedrock:") ||
    lower.includes(":application-inference-profile/") ||
    lower.includes(":inference-profile/") ||
    /^(us|eu|jp|apac)\.anthropic\./.test(lower)
  );
}

function tokenTotal(row) {
  return (
    (Number(row.input_tokens) || 0) +
    (Number(row.output_tokens) || 0) +
    (Number(row.cache_read_tokens) || 0) +
    (Number(row.cache_write_tokens) || 0)
  );
}

function getTranscriptAttributionRows(sessionId) {
  if (!sessionId) return [];
  return db
    .prepare(
      `SELECT
        s.model as session_model,
        tu.model,
        tu.input_tokens + tu.baseline_input as input_tokens,
        tu.output_tokens + tu.baseline_output as output_tokens,
        tu.cache_read_tokens + tu.baseline_cache_read as cache_read_tokens,
        tu.cache_write_tokens + tu.baseline_cache_write as cache_write_tokens
       FROM token_usage tu
       JOIN sessions s ON s.id = tu.session_id
       WHERE tu.session_id = ?`
    )
    .all(sessionId)
    .filter((row) => row.model && !isBedrockProfileModel(row.model));
}

function distributeValue(value, weights) {
  const numeric = Math.round(Number(value) || 0);
  if (numeric === 0 || weights.length === 0) return weights.map(() => 0);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  if (totalWeight <= 0) {
    const base = Math.floor(numeric / weights.length);
    const values = weights.map(() => base);
    values[values.length - 1] += numeric - base * weights.length;
    return values;
  }

  let assigned = 0;
  const values = weights.map((weight, index) => {
    if (index === weights.length - 1) return 0;
    const next = Math.round((numeric * weight) / totalWeight);
    assigned += next;
    return next;
  });
  values[values.length - 1] = numeric - assigned;
  return values;
}

function attributionWeights(transcriptRows, column) {
  const weights = transcriptRows.map((row) => Number(row[column]) || 0);
  if (weights.some((weight) => weight > 0)) return weights;
  return transcriptRows.map(tokenTotal);
}

function attributeOtelRowsWithTranscriptModels(otelRows, transcriptRows) {
  const attributionRows = transcriptRows.filter((row) => row.model && !isBedrockProfileModel(row.model));
  if (attributionRows.length === 0) return otelRows;

  const attributed = [];
  for (const row of otelRows) {
    if (!isBedrockProfileModel(row.model)) {
      attributed.push(row);
      continue;
    }

    const input = distributeValue(row.input_tokens, attributionWeights(attributionRows, "input_tokens"));
    const output = distributeValue(
      row.output_tokens,
      attributionWeights(attributionRows, "output_tokens")
    );
    const cacheRead = distributeValue(
      row.cache_read_tokens,
      attributionWeights(attributionRows, "cache_read_tokens")
    );
    const cacheWrite = distributeValue(
      row.cache_write_tokens,
      attributionWeights(attributionRows, "cache_write_tokens")
    );

    attributionRows.forEach((source, index) => {
      attributed.push({
        ...row,
        model: source.model,
        session_model: row.session_model || source.session_model || row.model,
        provider_model: row.model,
        otel_model: row.model,
        model_attribution_source: "transcript_model",
        input_tokens: input[index],
        output_tokens: output[index],
        cache_read_tokens: cacheRead[index],
        cache_write_tokens: cacheWrite[index],
      });
    });
  }

  return attributed;
}

// Calculate cost for a set of token rows against pricing rules
function calculateCost(tokenRows, pricingRules) {
  let totalCost = 0;
  const breakdownByModel = new Map();

  // Sort by pattern length descending so specific patterns (e.g. claude-opus-4-5%)
  // match before catch-all patterns (e.g. claude-opus-4%)
  const sortedRules = [...pricingRules].sort(
    (a, b) => b.model_pattern.length - a.model_pattern.length
  );

  for (const row of tokenRows) {
    const rule = sortedRules.find((p) => {
      const pattern = p.model_pattern.replace(/%/g, ".*");
      return new RegExp("^" + pattern + "$").test(row.model);
    });

    const rates = rule || {
      input_per_mtok: 0,
      output_per_mtok: 0,
      cache_read_per_mtok: 0,
      cache_write_per_mtok: 0,
    };
    const cost =
      (row.input_tokens / 1e6) * rates.input_per_mtok +
      (row.output_tokens / 1e6) * rates.output_per_mtok +
      (row.cache_read_tokens / 1e6) * rates.cache_read_per_mtok +
      (row.cache_write_tokens / 1e6) * rates.cache_write_per_mtok;
    const pricingModifier = bedrockPricingModifier(row);
    const adjustedCost = cost * (pricingModifier?.multiplier || 1);

    totalCost += adjustedCost;
    const existing = breakdownByModel.get(row.model);
    const pricingModifierKey = JSON.stringify(pricingModifier || null);
    if (existing) {
      existing.input_tokens += row.input_tokens;
      existing.output_tokens += row.output_tokens;
      existing.cache_read_tokens += row.cache_read_tokens;
      existing.cache_write_tokens += row.cache_write_tokens;
      existing.cost += adjustedCost;
      if (existing.session_model !== (row.session_model || null)) existing.session_model = null;
      if (existing.matched_rule !== (rule?.model_pattern || null)) existing.matched_rule = null;
      if (existing.pricing_modifier_key !== pricingModifierKey) {
        existing.pricing_modifier = null;
        existing.pricing_modifier_key = null;
      }
    } else {
      breakdownByModel.set(row.model, {
        model: row.model,
        session_model: row.session_model || null,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        cache_read_tokens: row.cache_read_tokens,
        cache_write_tokens: row.cache_write_tokens,
        cost: adjustedCost,
        matched_rule: rule?.model_pattern || null,
        pricing_modifier: pricingModifier,
        pricing_modifier_key: pricingModifierKey,
      });
    }
  }

  const breakdown = [...breakdownByModel.values()]
    .map(({ pricing_modifier_key, ...row }) => ({
      ...row,
      cost: Math.round(row.cost * 10000) / 10000,
    }))
    .sort((a, b) => b.cost - a.cost);

  return { total_cost: Math.round(totalCost * 10000) / 10000, breakdown };
}

function calculateDailyCosts(dailyTokenRows, pricingRules) {
  const rowsByDate = new Map();
  for (const row of dailyTokenRows) {
    const rows = rowsByDate.get(row.date) || [];
    rows.push({
      model: row.model,
      session_model: row.session_model,
      input_tokens: row.input_tokens,
      output_tokens: row.output_tokens,
      cache_read_tokens: row.cache_read_tokens,
      cache_write_tokens: row.cache_write_tokens,
    });
    rowsByDate.set(row.date, rows);
  }

  return [...rowsByDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rows]) => ({ date, cost: calculateCost(rows, pricingRules).total_cost }));
}

function parseSessionMetadata(metadata) {
  if (!metadata) return {};
  try {
    return JSON.parse(metadata);
  } catch {
    return {};
  }
}

function getClaudeCostSnapshot(session) {
  const meta = parseSessionMetadata(session?.metadata);
  const snapshot = meta.claude_cost;
  if (!snapshot || typeof snapshot !== "object") return null;
  const total = Number(snapshot.total_cost_usd);
  if (!Number.isFinite(total) || total <= 0) return null;
  return {
    total_cost_usd: Math.round(total * 10000) / 10000,
    captured_at: snapshot.captured_at || null,
    usage: snapshot.usage || null,
  };
}

function getClaudeCostSyncStatus(session) {
  const meta = parseSessionMetadata(session?.metadata);
  return meta.claude_cost_sync || null;
}

function withCostSource(result, session) {
  if (session?.has_otel_metrics) {
    const otelCost = getOtelObservedCost(session.id || session.session_id);
    const displayedCost = otelCost?.total_cost_usd ?? result.total_cost;
    return {
      ...result,
      total_cost: displayedCost,
      cost_source: "otel_metrics",
      estimated_cost: result.total_cost,
      claude_cost: null,
      claude_cost_sync: getClaudeCostSyncStatus(session),
      claude_code_otel_cost: otelCost,
    };
  }

  const claudeCost = getClaudeCostSnapshot(session);
  const syncStatus = getClaudeCostSyncStatus(session);
  if (!claudeCost) {
    return {
      ...result,
      cost_source: "estimated_pricing",
      estimated_cost: result.total_cost,
      claude_cost: null,
      claude_cost_sync: syncStatus,
    };
  }

  return {
    ...result,
    total_cost: claudeCost.total_cost_usd,
    cost_source: "claude_cost_command",
    estimated_cost: result.total_cost,
    claude_cost: claudeCost,
    claude_cost_sync: syncStatus,
  };
}

function getOtelObservedCost(sessionId) {
  if (!sessionId) return null;
  const value = Number(stmts.getOtelObservedCostBySession.get(sessionId)?.observed_cost_usd || 0);
  if (!Number.isFinite(value) || value <= 0) return null;
  return {
    total_cost_usd: Math.round(value * 10000) / 10000,
    source: "claude_code.cost.usage",
  };
}

function hasOtelTokenMetrics(sessionId) {
  return Number(stmts.countOtelTokenRowsBySession.get(sessionId)?.count || 0) > 0;
}

function getPreferredTokenRowsBySession(sessionId) {
  if (hasOtelTokenMetrics(sessionId)) {
    const transcriptAttribution = getTranscriptAttributionRows(sessionId);
    const otelRows = stmts.getOtelTokenRowsBySession.all(sessionId).map((row) => ({
      ...row,
      input_tokens: Math.round(Number(row.input_tokens) || 0),
      output_tokens: Math.round(Number(row.output_tokens) || 0),
      cache_read_tokens: Math.round(Number(row.cache_read_tokens) || 0),
      cache_write_tokens: Math.round(Number(row.cache_write_tokens) || 0),
    }));
    return {
      source: "otel_metrics",
      rows: attributeOtelRowsWithTranscriptModels(otelRows, transcriptAttribution),
    };
  }

  const rows = db
    .prepare(
      `SELECT
        s.model as session_model,
        tu.model,
        tu.input_tokens + tu.baseline_input as input_tokens,
        tu.output_tokens + tu.baseline_output as output_tokens,
        tu.cache_read_tokens + tu.baseline_cache_read as cache_read_tokens,
        tu.cache_write_tokens + tu.baseline_cache_write as cache_write_tokens
      FROM token_usage tu
      JOIN sessions s ON s.id = tu.session_id
      WHERE tu.session_id = ?`
    )
    .all(sessionId);
  return { source: "transcript_deduped", rows };
}

function getOtelHourlyRows(sessionId, cutoffMs) {
  const transcriptAttribution = getTranscriptAttributionRows(sessionId);
  const rows = db
    .prepare(
      `SELECT
        strftime('%Y-%m-%dT%H:00:00.000Z', omp.timestamp) as hour,
        s.model as session_model,
        omp.model,
        SUM(CASE WHEN token_type = 'input' THEN value ELSE 0 END) as input_tokens,
        SUM(CASE WHEN token_type = 'output' THEN value ELSE 0 END) as output_tokens,
        SUM(CASE WHEN token_type = 'cacheRead' THEN value ELSE 0 END) as cache_read_tokens,
        SUM(CASE WHEN token_type = 'cacheCreation' THEN value ELSE 0 END) as cache_write_tokens
      FROM otel_metric_points omp
      LEFT JOIN sessions s ON s.id = omp.session_id
      WHERE omp.session_id = ?
        AND omp.metric_name = 'claude_code.token.usage'
        AND omp.timestamp >= ?
      GROUP BY hour, s.model, omp.model
      ORDER BY hour ASC`
    )
    .all(sessionId, new Date(cutoffMs).toISOString())
    .map((row) => ({
      ...row,
      input_tokens: Math.round(Number(row.input_tokens) || 0),
      output_tokens: Math.round(Number(row.output_tokens) || 0),
      cache_read_tokens: Math.round(Number(row.cache_read_tokens) || 0),
      cache_write_tokens: Math.round(Number(row.cache_write_tokens) || 0),
    }));
  return attributeOtelRowsWithTranscriptModels(rows, transcriptAttribution);
}

function getOtelHourlyCostMap(sessionId, cutoffMs) {
  const rows = db
    .prepare(
      `SELECT
        strftime('%Y-%m-%dT%H:00:00.000Z', timestamp) as hour,
        SUM(observed_cost_usd) as observed_cost_usd
      FROM otel_metric_points
      WHERE session_id = ?
        AND metric_name = 'claude_code.cost.usage'
        AND timestamp >= ?
      GROUP BY hour`
    )
    .all(sessionId, new Date(cutoffMs).toISOString());

  return new Map(
    rows.map((row) => [
      row.hour,
      Math.round((Number(row.observed_cost_usd) || 0) * 10000) / 10000,
    ])
  );
}

function parseLookbackHours(value) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 24;
  return Math.min(parsed, 24 * 90);
}

function hourKey(dateValue) {
  const date = new Date(dateValue);
  if (Number.isNaN(date.getTime())) return null;
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

function usageKey(message) {
  if (!message?.id) return null;
  return `${message.model || ""}:${message.id}`;
}

function findTranscriptPath(sessionId) {
  const eventPath = db
    .prepare(
      `SELECT json_extract(data, '$.transcript_path') as transcript_path
       FROM events
       WHERE session_id = ?
         AND json_extract(data, '$.transcript_path') IS NOT NULL
       ORDER BY id DESC
       LIMIT 1`
    )
    .get(sessionId)?.transcript_path;
  if (eventPath && fs.existsSync(eventPath)) return eventPath;

  const projectsDir = path.join(
    process.env.HOME || process.env.USERPROFILE || "",
    ".claude",
    "projects"
  );
  if (!fs.existsSync(projectsDir)) return null;
  try {
    const projectDirs = fs.readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of projectDirs) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(projectsDir, entry.name, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function parseTranscriptHourlyRows(transcriptPath, fallbackStartedAt, cutoffMs) {
  const buckets = new Map();
  const seenUsageKeys = new Set();
  let foundUsage = false;
  let content;
  try {
    content = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return [];
  }

  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const msg = entry.message || entry;
    if (!msg.model || msg.model === "<synthetic>" || !msg.usage) continue;
    const uniqueUsageKey = usageKey(msg);
    const shouldCountResponseUsage = !uniqueUsageKey || !seenUsageKeys.has(uniqueUsageKey);
    if (uniqueUsageKey) {
      if (shouldCountResponseUsage) seenUsageKeys.add(uniqueUsageKey);
    }

    const timestamp = entry.timestamp || fallbackStartedAt;
    const key = hourKey(timestamp);
    if (!key || Date.parse(key) < cutoffMs) continue;

    foundUsage = true;
    const bucketKey = `${key}\t${msg.model}`;
    const current = buckets.get(bucketKey) || {
      hour: key,
      model: msg.model,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    };
    current.input_tokens += msg.usage.input_tokens || 0;
    if (shouldCountResponseUsage) {
      current.output_tokens += msg.usage.output_tokens || 0;
      current.cache_read_tokens += msg.usage.cache_read_input_tokens || 0;
      current.cache_write_tokens += msg.usage.cache_creation_input_tokens || 0;
    }
    buckets.set(bucketKey, current);
  }

  return foundUsage ? [...buckets.values()] : [];
}

function buildHourlyCostRows(hours, pricingRules, sessionIdFilter = null) {
  const now = new Date();
  now.setUTCMinutes(0, 0, 0);
  const cutoff = new Date(now);
  cutoff.setUTCHours(cutoff.getUTCHours() - (hours - 1));
  const cutoffMs = cutoff.getTime();

  const tokenRows = db
    .prepare(
      `SELECT
        s.id as session_id,
        s.name as session_name,
        s.cwd,
        s.started_at,
        s.model as session_model,
        s.metadata,
        tu.model,
        tu.input_tokens + tu.baseline_input as input_tokens,
        tu.output_tokens + tu.baseline_output as output_tokens,
        tu.cache_read_tokens + tu.baseline_cache_read as cache_read_tokens,
        tu.cache_write_tokens + tu.baseline_cache_write as cache_write_tokens
       FROM token_usage tu
       JOIN sessions s ON s.id = tu.session_id
       WHERE (? IS NULL OR s.id = ?)`
    )
    .all(sessionIdFilter, sessionIdFilter);

  const sessions = new Map();
  for (const row of tokenRows) {
    const session = sessions.get(row.session_id) || {
      session_id: row.session_id,
      session_name: row.session_name || `Session ${row.session_id.slice(0, 8)}`,
      cwd: row.cwd,
      started_at: row.started_at,
      metadata: row.metadata,
      aggregateRows: [],
      session_model: row.session_model,
    };
    session.aggregateRows.push(row);
    sessions.set(row.session_id, session);
  }

  const otelSessions = db
    .prepare(
      `SELECT DISTINCT
        s.id as session_id,
        s.name as session_name,
        s.cwd,
        s.started_at,
        s.model as session_model,
        s.metadata
       FROM otel_metric_points omp
       JOIN sessions s ON s.id = omp.session_id
       WHERE omp.metric_name = 'claude_code.token.usage'
         AND (? IS NULL OR s.id = ?)`
    )
    .all(sessionIdFilter, sessionIdFilter);
  for (const row of otelSessions) {
    if (!sessions.has(row.session_id)) {
      sessions.set(row.session_id, {
        session_id: row.session_id,
        session_name: row.session_name || `Session ${row.session_id.slice(0, 8)}`,
        cwd: row.cwd,
        started_at: row.started_at,
        metadata: row.metadata,
        aggregateRows: [],
        session_model: row.session_model,
      });
    }
  }

  const hourlyBySession = new Map();
  for (const session of sessions.values()) {
    const otelRows = getOtelHourlyRows(session.session_id, cutoffMs);
    const otelHourlyCosts = otelRows.length > 0
      ? getOtelHourlyCostMap(session.session_id, cutoffMs)
      : new Map();
    const transcriptPath = otelRows.length > 0 ? null : findTranscriptPath(session.session_id);
    const transcriptRows = transcriptPath
      ? parseTranscriptHourlyRows(transcriptPath, session.started_at, cutoffMs)
      : [];

    let rowsByHour = new Map();
    let source = "session_start_fallback";

    if (otelRows.length > 0) {
      source = "otel_metrics";
      for (const row of otelRows) {
        const rows = rowsByHour.get(row.hour) || [];
        rows.push({ ...row, session_model: row.session_model || session.session_model || null });
        rowsByHour.set(row.hour, rows);
      }
    } else if (transcriptRows.length > 0) {
      source = "transcript_deduped";
      for (const row of transcriptRows) {
        const rows = rowsByHour.get(row.hour) || [];
        rows.push({ ...row, session_model: session.aggregateRows[0]?.session_model || null });
        rowsByHour.set(row.hour, rows);
      }
    } else {
      const fallbackHour = hourKey(session.started_at);
      if (!fallbackHour || Date.parse(fallbackHour) < cutoffMs) continue;
      rowsByHour.set(fallbackHour, session.aggregateRows);
    }

    const buckets = [];
    let sessionTotal = 0;
    for (const [hour, rows] of rowsByHour.entries()) {
      const cost = calculateCost(rows, pricingRules);
      const observedOtelCost = source === "otel_metrics" ? otelHourlyCosts.get(hour) || 0 : 0;
      const displayCost = observedOtelCost > 0 ? observedOtelCost : cost.total_cost;
      const tokens = rows.reduce(
        (sum, row) =>
          sum +
          row.input_tokens +
          row.output_tokens +
          row.cache_read_tokens +
          row.cache_write_tokens,
        0
      );
      if (displayCost <= 0 && tokens <= 0) continue;
      sessionTotal += displayCost;
      buckets.push({
        hour,
        cost: displayCost,
        estimated_cost: cost.total_cost,
        claude_code_otel_cost:
          observedOtelCost > 0
            ? { total_cost_usd: observedOtelCost, source: "claude_code.cost.usage" }
            : null,
        tokens,
        breakdown: cost.breakdown,
      });
    }

    if (buckets.length === 0) continue;
    buckets.sort((a, b) => a.hour.localeCompare(b.hour));
    hourlyBySession.set(session.session_id, {
      session_id: session.session_id,
      session_name: session.session_name,
      cwd: session.cwd,
      started_at: session.started_at,
      total_cost: Math.round(sessionTotal * 10000) / 10000,
      cost_source: source === "otel_metrics" ? "otel_metrics" : "estimated_pricing",
      session_cost_source: source === "otel_metrics"
        ? "otel_metrics"
        : getClaudeCostSnapshot(session)
        ? "claude_cost_command"
        : "estimated_pricing",
      claude_cost: getClaudeCostSnapshot(session),
      claude_code_otel_cost: getOtelObservedCost(session.session_id),
      session_cost_sync: getClaudeCostSyncStatus(session),
      source,
      buckets,
    });
  }

  return [...hourlyBySession.values()].sort((a, b) => b.total_cost - a.total_cost);
}

// GET /api/pricing - List all pricing rules
router.get("/", (_req, res) => {
  const rules = stmts.listPricing.all();
  res.json({ pricing: rules });
});

// PUT /api/pricing - Create or update a pricing rule
router.put("/", (req, res) => {
  const {
    model_pattern,
    display_name,
    input_per_mtok,
    output_per_mtok,
    cache_read_per_mtok,
    cache_write_per_mtok,
  } = req.body;
  if (!model_pattern || !display_name) {
    return res.status(400).json({
      error: { code: "INVALID_INPUT", message: "model_pattern and display_name are required" },
    });
  }

  stmts.upsertPricing.run(
    model_pattern,
    display_name,
    input_per_mtok ?? 0,
    output_per_mtok ?? 0,
    cache_read_per_mtok ?? 0,
    cache_write_per_mtok ?? 0
  );

  const rule = stmts.getPricing.get(model_pattern);
  res.json({ pricing: rule });
});

// DELETE /api/pricing/:pattern - Delete a pricing rule
router.delete("/:pattern", (req, res) => {
  const pattern = decodeURIComponent(req.params.pattern);
  const existing = stmts.getPricing.get(pattern);
  if (!existing) {
    return res
      .status(404)
      .json({ error: { code: "NOT_FOUND", message: "Pricing rule not found" } });
  }
  stmts.deletePricing.run(pattern);
  res.json({ ok: true });
});

// GET /api/pricing/cost - Get total cost across all sessions
router.get("/cost", (_req, res) => {
  const transcriptTokens = db
    .prepare(
      `SELECT
        s.model as session_model,
        s.id as session_id,
        s.metadata,
        DATE(s.started_at) as date,
        tu.model as model,
        SUM(tu.input_tokens + tu.baseline_input) as input_tokens,
        SUM(tu.output_tokens + tu.baseline_output) as output_tokens,
        SUM(tu.cache_read_tokens + tu.baseline_cache_read) as cache_read_tokens,
        SUM(tu.cache_write_tokens + tu.baseline_cache_write) as cache_write_tokens
      FROM token_usage tu
      JOIN sessions s ON s.id = tu.session_id
      GROUP BY s.id, s.model, tu.model`
    )
    .all();
  const rules = stmts.listPricing.all();
  const sessions = new Map();
  for (const row of transcriptTokens) {
    const session = sessions.get(row.session_id) || {
      id: row.session_id,
      metadata: row.metadata,
      date: row.date,
      rows: [],
      has_otel_metrics: false,
    };
    session.rows.push(row);
    sessions.set(row.session_id, session);
  }

  const otelSessionIds = db
    .prepare(
      `SELECT DISTINCT session_id
       FROM otel_metric_points
       WHERE session_id IS NOT NULL AND metric_name = 'claude_code.token.usage'`
    )
    .all()
    .map((row) => row.session_id);
  for (const sessionId of otelSessionIds) {
    const sessionRow = db
      .prepare("SELECT id, metadata, DATE(started_at) as date FROM sessions WHERE id = ?")
      .get(sessionId);
    if (!sessionRow) continue;
    const preferred = getPreferredTokenRowsBySession(sessionId);
    sessions.set(sessionId, {
      id: sessionId,
      metadata: sessionRow.metadata,
      date: sessionRow.date,
      rows: preferred.rows,
      has_otel_metrics: true,
    });
  }

  const dailyCosts = new Map();
  const estimatedDailyCosts = new Map();
  let totalCost = 0;
  let estimatedCost = 0;
  let exactSessions = 0;
  let otelSessions = 0;
  const allRows = [];
  for (const session of sessions.values()) {
    const estimated = calculateCost(session.rows, rules).total_cost;
    const sourced = withCostSource({ total_cost: estimated }, session);
    estimatedCost += estimated;
    totalCost += sourced.total_cost;
    allRows.push(...session.rows);
    if (sourced.cost_source === "claude_cost_command") exactSessions++;
    if (sourced.cost_source === "otel_metrics") otelSessions++;
    dailyCosts.set(session.date, (dailyCosts.get(session.date) || 0) + sourced.total_cost);
    estimatedDailyCosts.set(
      session.date,
      (estimatedDailyCosts.get(session.date) || 0) + estimated
    );
  }
  const result = calculateCost(allRows, rules);

  const daily_costs = [...dailyCosts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, cost]) => ({ date, cost: Math.round(cost * 10000) / 10000 }));
  const estimated_daily_costs = [...estimatedDailyCosts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, cost]) => ({ date, cost: Math.round(cost * 10000) / 10000 }));

  res.json({
    ...result,
    total_cost: Math.round(totalCost * 10000) / 10000,
    cost_source: exactSessions > 0 || otelSessions > 0 ? "hybrid" : "estimated_pricing",
    estimated_cost: Math.round(estimatedCost * 10000) / 10000,
    exact_sessions: exactSessions,
    otel_sessions: otelSessions,
    daily_costs,
    estimated_daily_costs,
  });
});

// GET /api/pricing/hourly?hours=24 - Session costs grouped by hour
router.get("/hourly", (req, res) => {
  const hours = parseLookbackHours(req.query.hours);
  const rules = stmts.listPricing.all();
  const sessions = buildHourlyCostRows(hours, rules);
  const total_cost =
    Math.round(sessions.reduce((sum, session) => sum + session.total_cost, 0) * 10000) / 10000;
  res.json({
    hours,
    generated_at: new Date().toISOString(),
    total_cost,
    sessions,
  });
});

// GET /api/pricing/hourly/:sessionId?hours=24 - One session grouped by hour
router.get("/hourly/:sessionId", (req, res) => {
  const hours = parseLookbackHours(req.query.hours);
  const rules = stmts.listPricing.all();
  const sessions = buildHourlyCostRows(hours, rules, req.params.sessionId);
  const total_cost =
    Math.round(sessions.reduce((sum, session) => sum + session.total_cost, 0) * 10000) / 10000;
  res.json({
    hours,
    generated_at: new Date().toISOString(),
    total_cost,
    sessions,
  });
});

// GET /api/pricing/cost/:sessionId - Get cost for a specific session
router.get("/cost/:sessionId", (req, res) => {
  const preferred = getPreferredTokenRowsBySession(req.params.sessionId);
  const tokenRows = preferred.rows;
  const rules = stmts.listPricing.all();
  const estimated = calculateCost(tokenRows, rules);
  const session = db
    .prepare("SELECT id, metadata, DATE(started_at) as date FROM sessions WHERE id = ?")
    .get(req.params.sessionId);
  const result = withCostSource(estimated, {
    ...session,
    has_otel_metrics: preferred.source === "otel_metrics",
  });
  const daily_costs = session ? [{ date: session.date, cost: result.total_cost }] : [];
  res.json({ ...result, daily_costs });
});

module.exports = router;
module.exports.calculateCost = calculateCost;
module.exports.buildHourlyCostRows = buildHourlyCostRows;
module.exports.attributeOtelRowsWithTranscriptModels = attributeOtelRowsWithTranscriptModels;
module.exports.getTranscriptAttributionRows = getTranscriptAttributionRows;
module.exports.isBedrockProfileModel = isBedrockProfileModel;
