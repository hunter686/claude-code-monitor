/**
 * Local OTLP/HTTP JSON metrics ingestion for Claude Code usage metrics.
 */

const { Router } = require("express");
const crypto = require("crypto");
const { db, stmts } = require("../db");

const router = Router();

const ACCEPTED_METRICS = new Set([
  "claude_code.token.usage",
  "claude_code.cost.usage",
  "claude_code.session.count",
]);

function otlpValue(value) {
  if (!value || typeof value !== "object") return value;
  if (Object.prototype.hasOwnProperty.call(value, "stringValue")) return value.stringValue;
  if (Object.prototype.hasOwnProperty.call(value, "intValue")) return Number(value.intValue);
  if (Object.prototype.hasOwnProperty.call(value, "doubleValue")) return Number(value.doubleValue);
  if (Object.prototype.hasOwnProperty.call(value, "boolValue")) return Boolean(value.boolValue);
  if (Object.prototype.hasOwnProperty.call(value, "bytesValue")) return value.bytesValue;
  if (value.arrayValue?.values) return value.arrayValue.values.map(otlpValue);
  if (value.kvlistValue?.values) return attributesToMap(value.kvlistValue.values);
  return value;
}

function attributesToMap(attributes) {
  const map = {};
  if (!Array.isArray(attributes)) return map;
  for (const attr of attributes) {
    if (!attr?.key) continue;
    map[attr.key] = otlpValue(attr.value);
  }
  return map;
}

function pointNumber(point) {
  const raw =
    point?.asDouble ?? point?.asInt ?? point?.doubleValue ?? point?.intValue ?? point?.value;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function timestampFromNano(value) {
  if (value === undefined || value === null || value === "") return null;
  try {
    const nanos = BigInt(String(value));
    if (nanos <= 0n) return null;
    return new Date(Number(nanos / 1000000n)).toISOString();
  } catch {
    return null;
  }
}

function pointTimestamp(point) {
  return (
    timestampFromNano(point?.timeUnixNano) ||
    timestampFromNano(point?.startTimeUnixNano) ||
    new Date().toISOString()
  );
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function pointId(metricName, point, attrs, value) {
  return crypto
    .createHash("sha256")
    .update(
      stableJson({
        metricName,
        timeUnixNano: point?.timeUnixNano || null,
        startTimeUnixNano: point?.startTimeUnixNano || null,
        attrs,
        value,
      })
    )
    .digest("hex");
}

function normalizeMetricPoints(metric) {
  if (metric?.sum?.dataPoints) return metric.sum.dataPoints;
  if (metric?.gauge?.dataPoints) return metric.gauge.dataPoints;
  return [];
}

function ensureSession(sessionId, model) {
  if (!sessionId || stmts.getSession.get(sessionId)) return;
  stmts.insertSession.run(
    sessionId,
    `Session ${String(sessionId).slice(0, 8)}`,
    "active",
    null,
    model || null,
    JSON.stringify({ source: "otel_metrics" })
  );
}

function extractPoints(payload) {
  const rows = [];
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.resourceMetrics)) {
    throw new Error("resourceMetrics must be an array");
  }

  for (const resourceMetric of payload.resourceMetrics) {
    const resourceAttrs = attributesToMap(resourceMetric?.resource?.attributes);
    for (const scopeMetric of resourceMetric.scopeMetrics || []) {
      const scopeAttrs = attributesToMap(scopeMetric?.scope?.attributes);
      for (const metric of scopeMetric.metrics || []) {
        if (!ACCEPTED_METRICS.has(metric?.name)) continue;
        for (const point of normalizeMetricPoints(metric)) {
          const value = pointNumber(point);
          if (value === null) continue;

          const attrs = {
            ...resourceAttrs,
            ...scopeAttrs,
            ...attributesToMap(point.attributes),
          };
          const sessionId = attrs["session.id"] ? String(attrs["session.id"]) : null;
          const model = attrs.model ? String(attrs.model) : null;
          const tokenType = attrs.type ? String(attrs.type) : null;

          rows.push({
            point_id: pointId(metric.name, point, attrs, value),
            metric_name: metric.name,
            timestamp: pointTimestamp(point),
            session_id: sessionId,
            model,
            token_type: tokenType,
            value,
            observed_cost_usd: metric.name === "claude_code.cost.usage" ? value : null,
            query_source: attrs.query_source ? String(attrs.query_source) : null,
            agent_name: attrs["agent.name"] ? String(attrs["agent.name"]) : null,
            skill_name: attrs["skill.name"] ? String(attrs["skill.name"]) : null,
            plugin_name: attrs["plugin.name"] ? String(attrs["plugin.name"]) : null,
            mcp_server_name: attrs["mcp_server.name"] ? String(attrs["mcp_server.name"]) : null,
            mcp_tool_name: attrs["mcp_tool.name"] ? String(attrs["mcp_tool.name"]) : null,
            attributes: JSON.stringify(attrs),
          });
        }
      }
    }
  }

  return rows;
}

router.post("/metrics", (req, res) => {
  let rows;
  try {
    rows = extractPoints(req.body);
  } catch (err) {
    return res.status(400).json({
      error: { code: "INVALID_OTLP", message: err.message || "Invalid OTLP payload" },
    });
  }

  const insert = db.transaction((points) => {
    let inserted = 0;
    for (const row of points) {
      ensureSession(row.session_id, row.model);
      const result = stmts.insertOtelMetricPoint.run(
        row.point_id,
        row.metric_name,
        row.timestamp,
        row.session_id,
        row.model,
        row.token_type,
        row.value,
        row.observed_cost_usd,
        row.query_source,
        row.agent_name,
        row.skill_name,
        row.plugin_name,
        row.mcp_server_name,
        row.mcp_tool_name,
        row.attributes
      );
      inserted += result.changes;
    }
    return inserted;
  });

  const inserted = insert(rows);
  res.json({ ok: true, accepted: rows.length, inserted, duplicate: rows.length - inserted });
});

module.exports = router;
module.exports.extractPoints = extractPoints;
