/**
 * @file Express router for analytics endpoints, providing aggregated statistics on token usage, tool usage, daily events/sessions, agent types, and more. It queries the database for various metrics and returns them in a structured JSON format for frontend consumption.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

const { Router } = require("express");
const { stmts, db } = require("../db");

const { calculateCost } = require("./pricing");

const router = Router();

router.get("/", (_req, res) => {
  const tokenTotals = stmts.getTokenTotals.get();
  const tokensByModel = db
    .prepare(
      `SELECT
        model,
        COALESCE(SUM(input_tokens + baseline_input), 0) as input_tokens,
        COALESCE(SUM(output_tokens + baseline_output), 0) as output_tokens,
        COALESCE(SUM(cache_read_tokens + baseline_cache_read), 0) as cache_read_tokens,
        COALESCE(SUM(cache_write_tokens + baseline_cache_write), 0) as cache_write_tokens
       FROM token_usage
       GROUP BY model
       ORDER BY (
        COALESCE(SUM(input_tokens + baseline_input), 0) +
        COALESCE(SUM(output_tokens + baseline_output), 0) +
        COALESCE(SUM(cache_read_tokens + baseline_cache_read), 0) +
        COALESCE(SUM(cache_write_tokens + baseline_cache_write), 0)
       ) DESC`
    )
    .all();
  const toolUsage = stmts.toolUsageCounts.all();
  const dailyEvents = stmts.dailyEventCounts.all();
  const dailySessions = stmts.dailySessionCounts.all();
  const agentTypes = stmts.agentTypeDistribution.all();
  const overview = stmts.stats.get();
  const agentsByStatus = stmts.agentStatusCounts.all();
  const sessionsByStatus = stmts.sessionStatusCounts.all();
  const totalSubagents = stmts.totalSubagentCount.get();
  const eventTypes = stmts.eventTypeCounts.all();
  const avgEvents = stmts.avgEventsPerSession.get();

  // Calculate total cost across all sessions
  const pricingRules = stmts.listPricing.all();
  const allTokenUsage = db.prepare("SELECT * FROM token_usage").all();

  let totalCost = 0;
  for (const usage of allTokenUsage) {
    const { total_cost } = calculateCost([usage], pricingRules);
    totalCost += total_cost;
  }

  res.json({
    tokens: {
      total_input: tokenTotals?.total_input ?? 0,
      total_output: tokenTotals?.total_output ?? 0,
      total_cache_read: tokenTotals?.total_cache_read ?? 0,
      total_cache_write: tokenTotals?.total_cache_write ?? 0,
    },
    tokens_by_model: tokensByModel,
    total_cost: totalCost,
    tool_usage: toolUsage,
    daily_events: dailyEvents,
    daily_sessions: dailySessions,
    agent_types: agentTypes,
    event_types: eventTypes,
    avg_events_per_session: avgEvents?.avg ?? 0,
    total_subagents: totalSubagents?.count ?? 0,
    overview,
    agents_by_status: Object.fromEntries(agentsByStatus.map((r) => [r.status, r.count])),
    sessions_by_status: Object.fromEntries(sessionsByStatus.map((r) => [r.status, r.count])),
  });
});

module.exports = router;
