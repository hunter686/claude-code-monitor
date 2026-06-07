#!/usr/bin/env node

/**
 * Clears all sessions, agents, events, and token usage from the database.
 * Useful for removing seed/demo data before using the real dashboard.
 *
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

let Database;
try {
  Database = require("better-sqlite3");
} catch {
  try {
    Database = require("../server/compat-sqlite");
  } catch {
    console.error(
      "Error: No SQLite backend available. Upgrade to Node.js 22+ or install build tools."
    );
    process.exit(1);
  }
}
const path = require("path");

const DB_PATH = process.env.DASHBOARD_DB_PATH || path.join(__dirname, "..", "data", "dashboard.db");

const db = new Database(DB_PATH);
db.pragma("foreign_keys = OFF");

function tableExists(name) {
  return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

const hasOtelMetricPoints = tableExists("otel_metric_points");

const counts = {
  otel_metric_points: hasOtelMetricPoints
    ? db.prepare("SELECT COUNT(*) as n FROM otel_metric_points").get()?.n ?? 0
    : 0,
  token_usage: db.prepare("SELECT COUNT(*) as n FROM token_usage").get()?.n ?? 0,
  events: db.prepare("SELECT COUNT(*) as n FROM events").get()?.n ?? 0,
  agents: db.prepare("SELECT COUNT(*) as n FROM agents").get()?.n ?? 0,
  sessions: db.prepare("SELECT COUNT(*) as n FROM sessions").get()?.n ?? 0,
};

db.exec(
  `${hasOtelMetricPoints ? "DELETE FROM otel_metric_points; " : ""}DELETE FROM token_usage; DELETE FROM events; DELETE FROM agents; DELETE FROM sessions;`
);

db.pragma("foreign_keys = ON");
db.close();

console.log("Database cleared:");
console.log(`  Sessions: ${counts.sessions}`);
console.log(`  Agents:   ${counts.agents}`);
console.log(`  Events:   ${counts.events}`);
console.log(`  Tokens:   ${counts.token_usage}`);
console.log(`  OTel:     ${counts.otel_metric_points}`);
console.log("");
console.log("Ready for real Claude Code sessions.");
