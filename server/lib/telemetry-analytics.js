const { db, stmts } = require("../db");
const {
  calculateCost,
  attributeOtelRowsWithTranscriptModels,
  getTranscriptAttributionRows,
} = require("../routes/pricing");

const PERIODS = {
  daily: 1,
  weekly: 7,
  monthly: 30,
};

function roundCost(value) {
  return Math.round((Number(value) || 0) * 10000) / 10000;
}

function parsePeriod(period) {
  return Object.prototype.hasOwnProperty.call(PERIODS, period) ? period : "daily";
}

function cutoffForPeriod(period) {
  const days = PERIODS[parsePeriod(period)];
  const cutoff = new Date();
  cutoff.setUTCHours(0, 0, 0, 0);
  cutoff.setUTCDate(cutoff.getUTCDate() - (days - 1));
  return cutoff.toISOString();
}

function tokenTypeColumn(tokenType) {
  if (tokenType === "input") return "input_tokens";
  if (tokenType === "output") return "output_tokens";
  if (tokenType === "cacheRead") return "cache_read_tokens";
  if (tokenType === "cacheCreation") return "cache_write_tokens";
  return null;
}

function emptyTotals() {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 0,
    observed_cost_usd: 0,
    local_pricing_cost_usd: 0,
    sessions: 0,
  };
}

function addTokens(target, row) {
  target.input_tokens += Number(row.input_tokens) || 0;
  target.output_tokens += Number(row.output_tokens) || 0;
  target.cache_read_tokens += Number(row.cache_read_tokens) || 0;
  target.cache_write_tokens += Number(row.cache_write_tokens) || 0;
  target.total_tokens =
    target.input_tokens +
    target.output_tokens +
    target.cache_read_tokens +
    target.cache_write_tokens;
}

function tokenTotal(row) {
  return (
    (Number(row.input_tokens) || 0) +
    (Number(row.output_tokens) || 0) +
    (Number(row.cache_read_tokens) || 0) +
    (Number(row.cache_write_tokens) || 0)
  );
}

function pricingRules() {
  return stmts.listPricing.all();
}

function getOtelSessionIds(cutoff) {
  return new Set(
    db
      .prepare(
        `SELECT DISTINCT session_id
         FROM otel_metric_points
         WHERE metric_name = 'claude_code.token.usage'
           AND session_id IS NOT NULL
           AND timestamp >= ?`
      )
      .all(cutoff)
      .map((row) => row.session_id)
  );
}

function getOtelTokenRows(cutoff) {
  const rows = db
    .prepare(
      `SELECT
        DATE(timestamp) as date,
        session_id,
        COALESCE(model, 'unknown') as model,
        SUM(CASE WHEN token_type = 'input' THEN value ELSE 0 END) as input_tokens,
        SUM(CASE WHEN token_type = 'output' THEN value ELSE 0 END) as output_tokens,
        SUM(CASE WHEN token_type = 'cacheRead' THEN value ELSE 0 END) as cache_read_tokens,
        SUM(CASE WHEN token_type = 'cacheCreation' THEN value ELSE 0 END) as cache_write_tokens
       FROM otel_metric_points
       WHERE metric_name = 'claude_code.token.usage'
         AND timestamp >= ?
       GROUP BY DATE(timestamp), session_id, COALESCE(model, 'unknown')
       ORDER BY date ASC`
    )
    .all(cutoff)
    .map((row) => ({
      ...row,
      input_tokens: Math.round(Number(row.input_tokens) || 0),
      output_tokens: Math.round(Number(row.output_tokens) || 0),
      cache_read_tokens: Math.round(Number(row.cache_read_tokens) || 0),
      cache_write_tokens: Math.round(Number(row.cache_write_tokens) || 0),
    }));
  const transcriptBySession = new Map();
  const attributed = [];
  for (const row of rows) {
    if (!row.session_id) {
      attributed.push(row);
      continue;
    }
    if (!transcriptBySession.has(row.session_id)) {
      transcriptBySession.set(row.session_id, getTranscriptAttributionRows(row.session_id));
    }
    attributed.push(
      ...attributeOtelRowsWithTranscriptModels([row], transcriptBySession.get(row.session_id))
    );
  }
  return attributed;
}

function getOtelCostRows(cutoff) {
  return db
    .prepare(
      `SELECT
        DATE(timestamp) as date,
        session_id,
        COALESCE(model, 'unknown') as model,
        SUM(observed_cost_usd) as observed_cost_usd
       FROM otel_metric_points
       WHERE metric_name = 'claude_code.cost.usage'
         AND timestamp >= ?
       GROUP BY DATE(timestamp), session_id, COALESCE(model, 'unknown')
       ORDER BY date ASC`
    )
    .all(cutoff)
    .map((row) => ({ ...row, observed_cost_usd: roundCost(row.observed_cost_usd) }));
}

function getTranscriptRows(cutoff, otelSessionIds) {
  const rows = db
    .prepare(
      `SELECT
        DATE(s.started_at) as date,
        s.id as session_id,
        s.model as session_model,
        tu.model,
        tu.input_tokens + tu.baseline_input as input_tokens,
        tu.output_tokens + tu.baseline_output as output_tokens,
        tu.cache_read_tokens + tu.baseline_cache_read as cache_read_tokens,
        tu.cache_write_tokens + tu.baseline_cache_write as cache_write_tokens
       FROM token_usage tu
       JOIN sessions s ON s.id = tu.session_id
       WHERE s.started_at >= ?
       ORDER BY date ASC`
    )
    .all(cutoff);

  return rows.filter((row) => !otelSessionIds.has(row.session_id));
}

function byDayEntry(map, date) {
  const key = date || "unknown";
  if (!map.has(key)) {
    map.set(key, {
      date: key,
      otel: emptyTotals(),
      transcript: emptyTotals(),
      total: emptyTotals(),
    });
  }
  return map.get(key);
}

function byModelEntry(map, model) {
  const key = model || "unknown";
  if (!map.has(key)) {
    map.set(key, {
      model: key,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 0,
      observed_cost_usd: 0,
      local_pricing_cost_usd: 0,
      source: "hybrid",
      sessions: new Set(),
    });
  }
  return map.get(key);
}

function finalizeTotals(total) {
  total.input_tokens = Math.round(total.input_tokens);
  total.output_tokens = Math.round(total.output_tokens);
  total.cache_read_tokens = Math.round(total.cache_read_tokens);
  total.cache_write_tokens = Math.round(total.cache_write_tokens);
  total.total_tokens =
    total.input_tokens + total.output_tokens + total.cache_read_tokens + total.cache_write_tokens;
  total.observed_cost_usd = roundCost(total.observed_cost_usd);
  total.local_pricing_cost_usd = roundCost(total.local_pricing_cost_usd);
  return total;
}

function getTelemetryRollup(periodInput = "daily") {
  const period = parsePeriod(periodInput);
  const days = PERIODS[period];
  const cutoff = cutoffForPeriod(period);
  const rules = pricingRules();
  const otelSessionIds = getOtelSessionIds(cutoff);
  const otelTokens = getOtelTokenRows(cutoff);
  const otelCosts = getOtelCostRows(cutoff);
  const transcriptRows = getTranscriptRows(cutoff, otelSessionIds);
  const byDay = new Map();
  const byModel = new Map();
  const totals = emptyTotals();
  const otelSessions = new Set();
  const transcriptSessions = new Set();

  const otelCostByDaySessionModel = new Map(
    otelCosts.map((row) => [
      `${row.date}\t${row.session_id || ""}\t${row.model}`,
      Number(row.observed_cost_usd) || 0,
    ])
  );
  const otelTokenTotalsByOriginalModel = new Map();
  for (const row of otelTokens) {
    const key = `${row.date}\t${row.session_id || ""}\t${row.otel_model || row.model}`;
    otelTokenTotalsByOriginalModel.set(
      key,
      (otelTokenTotalsByOriginalModel.get(key) || 0) + tokenTotal(row)
    );
  }

  for (const row of otelTokens) {
    const cost = calculateCost([row], rules).total_cost;
    const originalModel = row.otel_model || row.model;
    const originalKey = `${row.date}\t${row.session_id || ""}\t${originalModel}`;
    const originalObservedCost = otelCostByDaySessionModel.get(originalKey) || 0;
    const originalTokenTotal = otelTokenTotalsByOriginalModel.get(originalKey) || 0;
    const observedCost =
      originalTokenTotal > 0
        ? (originalObservedCost * tokenTotal(row)) / originalTokenTotal
        : originalObservedCost;
    const day = byDayEntry(byDay, row.date);
    const model = byModelEntry(byModel, row.model);
    addTokens(day.otel, row);
    addTokens(day.total, row);
    addTokens(totals, row);
    addTokens(model, row);
    day.otel.local_pricing_cost_usd += cost;
    day.total.local_pricing_cost_usd += cost;
    totals.local_pricing_cost_usd += cost;
    model.local_pricing_cost_usd += cost;
    day.otel.observed_cost_usd += observedCost;
    day.total.observed_cost_usd += observedCost;
    totals.observed_cost_usd += observedCost;
    model.observed_cost_usd += observedCost;
    if (row.session_id) {
      otelSessions.add(row.session_id);
      model.sessions.add(row.session_id);
    }
  }

  for (const row of transcriptRows) {
    const cost = calculateCost([row], rules).total_cost;
    const day = byDayEntry(byDay, row.date);
    const model = byModelEntry(byModel, row.model);
    addTokens(day.transcript, row);
    addTokens(day.total, row);
    addTokens(totals, row);
    addTokens(model, row);
    day.transcript.local_pricing_cost_usd += cost;
    day.total.local_pricing_cost_usd += cost;
    totals.local_pricing_cost_usd += cost;
    model.local_pricing_cost_usd += cost;
    if (row.session_id) {
      transcriptSessions.add(row.session_id);
      model.sessions.add(row.session_id);
    }
  }

  for (const row of otelCosts) {
    if (otelCostByDaySessionModel.has(`${row.date}\t${row.session_id || ""}\t${row.model}`)) {
      continue;
    }
    const day = byDayEntry(byDay, row.date);
    const model = byModelEntry(byModel, row.model);
    day.otel.observed_cost_usd += Number(row.observed_cost_usd) || 0;
    day.total.observed_cost_usd += Number(row.observed_cost_usd) || 0;
    totals.observed_cost_usd += Number(row.observed_cost_usd) || 0;
    model.observed_cost_usd += Number(row.observed_cost_usd) || 0;
    if (row.session_id) model.sessions.add(row.session_id);
  }

  totals.sessions = new Set([...otelSessions, ...transcriptSessions]).size;

  return {
    period,
    days,
    generated_at: new Date().toISOString(),
    cutoff,
    totals: finalizeTotals(totals),
    source_breakdown: {
      otel_sessions: otelSessions.size,
      transcript_sessions: transcriptSessions.size,
      otel_token_rows: otelTokens.length,
      transcript_token_rows: transcriptRows.length,
      otel_observed_cost_usd: roundCost(
        otelCosts.reduce((sum, row) => sum + (Number(row.observed_cost_usd) || 0), 0)
      ),
    },
    by_day: [...byDay.values()]
      .map((row) => ({
        date: row.date,
        otel: finalizeTotals(row.otel),
        transcript: finalizeTotals(row.transcript),
        total: finalizeTotals(row.total),
      }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    cost_by_model: [...byModel.values()]
      .map((row) => ({
        ...finalizeTotals(row),
        sessions: row.sessions.size,
        source:
          row.observed_cost_usd > 0 && row.local_pricing_cost_usd > 0
            ? "hybrid"
            : row.observed_cost_usd > 0
              ? "otel_observed"
              : "local_pricing",
      }))
      .sort((a, b) => {
        const aCost = Math.max(a.observed_cost_usd, a.local_pricing_cost_usd);
        const bCost = Math.max(b.observed_cost_usd, b.local_pricing_cost_usd);
        return bCost - aCost;
      }),
  };
}

function patternToRegExp(pattern) {
  return new RegExp(
    "^" +
      String(pattern)
        .split("%")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$"
  );
}

function getTelemetryHealth() {
  const pricing = pricingRules().sort((a, b) => b.model_pattern.length - a.model_pattern.length);
  const stats = db
    .prepare(
      `SELECT
        COUNT(*) as total_otel_points,
        MAX(timestamp) as last_metric_at,
        MAX(CASE WHEN metric_name = 'claude_code.token.usage' THEN timestamp END) as last_token_metric_at,
        MAX(CASE WHEN metric_name = 'claude_code.cost.usage' THEN timestamp END) as last_cost_metric_at,
        MAX(CASE WHEN metric_name = 'claude_code.session.count' THEN timestamp END) as last_session_count_metric_at,
        COUNT(DISTINCT CASE WHEN metric_name = 'claude_code.token.usage' THEN session_id END) as sessions_with_otel_tokens,
        COUNT(DISTINCT CASE WHEN metric_name = 'claude_code.cost.usage' THEN session_id END) as sessions_with_otel_cost
       FROM otel_metric_points`
    )
    .get();
  const models = db
    .prepare(
      `SELECT
        session_id,
        COALESCE(model, 'unknown') as model,
        COUNT(*) as token_points,
        MAX(timestamp) as last_metric_at
       FROM otel_metric_points
       WHERE metric_name = 'claude_code.token.usage'
       GROUP BY session_id, COALESCE(model, 'unknown')
       ORDER BY token_points DESC`
    )
    .all();
  const attributedModels = new Map();
  for (const row of models) {
    const attribution = row.session_id ? getTranscriptAttributionRows(row.session_id) : [];
    const displayRows = attributeOtelRowsWithTranscriptModels(
      [
        {
          model: row.model,
          input_tokens: 1,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
        },
      ],
      attribution
    );
    for (const displayRow of displayRows) {
      const model = displayRow.model || "unknown";
      const current = attributedModels.get(model) || {
        model,
        token_points: 0,
        session_ids: new Set(),
        last_metric_at: null,
      };
      current.token_points += Number(row.token_points) || 0;
      if (row.session_id) current.session_ids.add(row.session_id);
      if (!current.last_metric_at || String(row.last_metric_at).localeCompare(current.last_metric_at) > 0) {
        current.last_metric_at = row.last_metric_at;
      }
      attributedModels.set(model, current);
    }
  }
  const unmatchedModels = [...attributedModels.values()]
    .filter((row) => !pricing.some((rule) => patternToRegExp(rule.model_pattern).test(row.model)))
    .map((row) => ({
      model: row.model,
      token_points: Number(row.token_points) || 0,
      session_count: row.session_ids.size,
      last_metric_at: row.last_metric_at,
    }));

  return {
    generated_at: new Date().toISOString(),
    total_otel_points: Number(stats.total_otel_points) || 0,
    last_metric_at: stats.last_metric_at || null,
    last_token_metric_at: stats.last_token_metric_at || null,
    last_cost_metric_at: stats.last_cost_metric_at || null,
    last_session_count_metric_at: stats.last_session_count_metric_at || null,
    sessions_with_otel_tokens: Number(stats.sessions_with_otel_tokens) || 0,
    sessions_with_otel_cost: Number(stats.sessions_with_otel_cost) || 0,
    unmatched_model_count: unmatchedModels.length,
    unmatched_models: unmatchedModels.slice(0, 10),
  };
}

function prometheusEscape(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function gaugeLine(name, value, labels = {}) {
  const labelText = Object.entries(labels)
    .map(([key, val]) => `${key}="${prometheusEscape(val)}"`)
    .join(",");
  return `${name}${labelText ? `{${labelText}}` : ""} ${Number(value) || 0}`;
}

function renderPrometheusMetrics() {
  const health = getTelemetryHealth();
  const daily = getTelemetryRollup("daily");
  const lines = [
    "# HELP claude_monitor_otel_points_total Stored OTel metric points.",
    "# TYPE claude_monitor_otel_points_total gauge",
    gaugeLine("claude_monitor_otel_points_total", health.total_otel_points),
    "# HELP claude_monitor_sessions_with_otel_tokens Sessions that have OTel token metrics.",
    "# TYPE claude_monitor_sessions_with_otel_tokens gauge",
    gaugeLine("claude_monitor_sessions_with_otel_tokens", health.sessions_with_otel_tokens),
    "# HELP claude_monitor_sessions_with_otel_cost Sessions that have OTel cost metrics.",
    "# TYPE claude_monitor_sessions_with_otel_cost gauge",
    gaugeLine("claude_monitor_sessions_with_otel_cost", health.sessions_with_otel_cost),
    "# HELP claude_monitor_unmatched_otel_models OTel token models without a pricing rule match.",
    "# TYPE claude_monitor_unmatched_otel_models gauge",
    gaugeLine("claude_monitor_unmatched_otel_models", health.unmatched_model_count),
    "# HELP claude_monitor_daily_tokens Daily tokens by token type and source.",
    "# TYPE claude_monitor_daily_tokens gauge",
  ];

  for (const source of ["otel", "transcript"]) {
    const bucket = daily.by_day[daily.by_day.length - 1]?.[source] || emptyTotals();
    lines.push(gaugeLine("claude_monitor_daily_tokens", bucket.input_tokens, { source, type: "input" }));
    lines.push(gaugeLine("claude_monitor_daily_tokens", bucket.output_tokens, { source, type: "output" }));
    lines.push(
      gaugeLine("claude_monitor_daily_tokens", bucket.cache_read_tokens, {
        source,
        type: "cache_read",
      })
    );
    lines.push(
      gaugeLine("claude_monitor_daily_tokens", bucket.cache_write_tokens, {
        source,
        type: "cache_write",
      })
    );
  }

  lines.push(
    "# HELP claude_monitor_daily_cost_usd Daily cost by source.",
    "# TYPE claude_monitor_daily_cost_usd gauge",
    gaugeLine("claude_monitor_daily_cost_usd", daily.totals.observed_cost_usd, {
      source: "otel_observed",
    }),
    gaugeLine("claude_monitor_daily_cost_usd", daily.totals.local_pricing_cost_usd, {
      source: "local_pricing",
    })
  );

  return `${lines.join("\n")}\n`;
}

function formatTelemetryReport(periodInput = "daily") {
  const rollup = getTelemetryRollup(periodInput);
  const health = getTelemetryHealth();
  const lines = [
    `Claude Monitor ${rollup.period} report`,
    `Generated: ${rollup.generated_at}`,
    `Window: ${rollup.days} day(s) since ${rollup.cutoff}`,
    "",
    `Sessions: ${rollup.totals.sessions} (${rollup.source_breakdown.otel_sessions} OTel, ${rollup.source_breakdown.transcript_sessions} transcript)`,
    `Tokens: ${rollup.totals.total_tokens.toLocaleString()} input=${rollup.totals.input_tokens.toLocaleString()} output=${rollup.totals.output_tokens.toLocaleString()} cache_read=${rollup.totals.cache_read_tokens.toLocaleString()} cache_write=${rollup.totals.cache_write_tokens.toLocaleString()}`,
    `Observed OTel cost: $${rollup.totals.observed_cost_usd.toFixed(4)}`,
    `Local pricing estimate: $${rollup.totals.local_pricing_cost_usd.toFixed(4)}`,
    `Telemetry health: last_metric=${health.last_metric_at || "none"} token_sessions=${health.sessions_with_otel_tokens} cost_sessions=${health.sessions_with_otel_cost} unmatched_models=${health.unmatched_model_count}`,
    "",
    "Cost by model:",
  ];

  for (const row of rollup.cost_by_model.slice(0, 12)) {
    lines.push(
      `  ${row.model}: observed=$${row.observed_cost_usd.toFixed(4)} local=$${row.local_pricing_cost_usd.toFixed(4)} tokens=${row.total_tokens.toLocaleString()} sessions=${row.sessions}`
    );
  }

  if (rollup.cost_by_model.length === 0) lines.push("  no usage in this window");
  return `${lines.join("\n")}\n`;
}

module.exports = {
  parsePeriod,
  getTelemetryHealth,
  getTelemetryRollup,
  renderPrometheusMetrics,
  formatTelemetryReport,
  tokenTypeColumn,
};
