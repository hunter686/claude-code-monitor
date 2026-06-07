/**
 * @file Dashboard.tsx
 * @description Main dashboard page showing real-time stats, active agents, and recent activity feed for Claude Code sessions.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { useEffect, useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  LayoutDashboard,
  FolderOpen,
  Bot,
  Zap,
  DollarSign,
  Activity,
  ArrowRight,
  RefreshCw,
  GitBranch,
  ChevronDown,
  ChevronRight,
  BarChart3,
  Clock,
} from "lucide-react";
import { api } from "../lib/api";
import { eventBus } from "../lib/eventBus";
import {
  bucketCostShareForRow,
  bucketDisplayCost,
  costResultTotal,
  COST_SOURCE_LOCAL,
  COST_SOURCE_OTEL,
  type CostSourceMode,
} from "../lib/costSource";
import { StatCard } from "../components/StatCard";
import { AgentCard } from "../components/AgentCard";
import { AgentStatusBadge } from "../components/StatusBadge";
import { EmptyState } from "../components/EmptyState";
import { timeAgo, fmt, fmtCost } from "../lib/format";
import type { Stats, Agent, DashboardEvent, HourlyCostResult, WSMessage, CostResult } from "../lib/types";
import type { TelemetryHealth, TelemetryRollup } from "../lib/types";

const COST_LOOKBACK_OPTIONS = [24, 48, 168, 720];

function formatHourLabel(hour: string) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
  }).format(new Date(hour));
}

function folderLabel(cwd: string | null, sessionId: string) {
  if (!cwd) return `Session ${sessionId.slice(0, 8)}`;
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function optionalSessionName(sessionName: string | null, sessionId: string, folder: string) {
  if (!sessionName) return null;
  const defaultName = `Session ${sessionId.slice(0, 8)}`;
  if (sessionName === defaultName || sessionName === folder) return null;
  return sessionName;
}

function emptyTokenTotals() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

function emptyCostTotals() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
}

function addTokenTotals(
  totals: ReturnType<typeof emptyTokenTotals>,
  row: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  }
) {
  totals.input += row.input_tokens;
  totals.output += row.output_tokens;
  totals.cacheRead += row.cache_read_tokens;
  totals.cacheWrite += row.cache_write_tokens;
}

function addCostTotals(
  totals: ReturnType<typeof emptyCostTotals>,
  row: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    cost: number;
  }
) {
  const tokenTotal =
    row.input_tokens + row.output_tokens + row.cache_read_tokens + row.cache_write_tokens;
  if (tokenTotal <= 0 || row.cost <= 0) return;
  totals.input += (row.cost * row.input_tokens) / tokenTotal;
  totals.output += (row.cost * row.output_tokens) / tokenTotal;
  totals.cacheRead += (row.cost * row.cache_read_tokens) / tokenTotal;
  totals.cacheWrite += (row.cost * row.cache_write_tokens) / tokenTotal;
}

function modelSummary(models: Map<string, number>) {
  return [...models.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([model]) => model)
    .join(", ");
}

function MetricCell({ tokens, cost }: { tokens: number; cost: number }) {
  return (
    <div className="font-mono">
      <div className="text-sm text-gray-300">{tokens.toLocaleString()}</div>
      <div className="text-[11px] text-emerald-400">{fmtCost(cost)}</div>
    </div>
  );
}

export function Dashboard() {
  const navigate = useNavigate();
  const { t } = useTranslation("dashboard");
  const [activeTab, setActiveTab] = useState<"overview" | "hourlyCost" | "telemetry">("overview");
  const [costLookbackHours, setCostLookbackHours] = useState(24);
  const [selectedCostHour, setSelectedCostHour] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [activeAgents, setActiveAgents] = useState<Agent[]>([]);
  const [recentEvents, setRecentEvents] = useState<DashboardEvent[]>([]);
  const [totalCost, setTotalCost] = useState<CostResult | null>(null);
  const [hourlyCost, setHourlyCost] = useState<HourlyCostResult | null>(null);
  const [selectedCostSource, setSelectedCostSource] =
    useState<CostSourceMode>(COST_SOURCE_OTEL);
  const [telemetryHealth, setTelemetryHealth] = useState<TelemetryHealth | null>(null);
  const [telemetryRollup, setTelemetryRollup] = useState<TelemetryRollup | null>(null);
  const [allSubagents, setAllSubagents] = useState<Agent[]>([]);
  const [expandedAgents, setExpandedAgents] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [
        statsRes,
        workingRes,
        connectedRes,
        idleRes,
        eventsRes,
        costRes,
        hourlyCostRes,
        telemetryHealthRes,
        telemetryRollupRes,
      ] =
        await Promise.all([
          api.stats.get(),
          api.agents.list({ status: "working", limit: 20 }),
          api.agents.list({ status: "connected", limit: 20 }),
          api.agents.list({ status: "idle", limit: 20 }),
          api.events.list({ limit: 15 }),
          api.pricing.totalCost(),
          activeTab === "hourlyCost"
            ? api.pricing.hourly(costLookbackHours)
            : Promise.resolve(null),
          activeTab === "telemetry" ? api.telemetry.health() : Promise.resolve(null),
          activeTab === "telemetry" ? api.telemetry.rollup("monthly") : Promise.resolve(null),
        ]);
      setStats(statsRes);
      const active = [...workingRes.agents, ...connectedRes.agents, ...idleRes.agents];
      setActiveAgents(active);
      setRecentEvents(eventsRes.events);
      setTotalCost(costRes);
      if (hourlyCostRes) setHourlyCost(hourlyCostRes);
      if (telemetryHealthRes) setTelemetryHealth(telemetryHealthRes);
      if (telemetryRollupRes) setTelemetryRollup(telemetryRollupRes);
      setError(null);

      // Fetch all subagents for each active main agent's session
      const activeSessionIds = [
        ...new Set(active.filter((a) => a.type === "main").map((a) => a.session_id)),
      ];
      const subagentResults = await Promise.all(
        activeSessionIds.map((sid) => api.agents.list({ session_id: sid, limit: 100 }))
      );
      const subs = subagentResults.flatMap((r) => r.agents).filter((a) => a.type === "subagent");
      setAllSubagents(subs);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("failedLoad"));
    }
  }, [activeTab, costLookbackHours, t]);

  useEffect(() => {
    load();
    const interval = setInterval(load, 10000);
    return () => clearInterval(interval);
  }, [load]);

  useEffect(() => {
    setSelectedCostHour(null);
  }, [costLookbackHours]);

  // Auto-expand agents with active subagents (walk up the full parent chain)
  useEffect(() => {
    const parentsWithActive = new Set<string>();
    for (const a of allSubagents) {
      if (a.parent_agent_id && (a.status === "working" || a.status === "connected")) {
        parentsWithActive.add(a.parent_agent_id);
      }
    }
    if (parentsWithActive.size > 0) {
      const subMap = new Map(allSubagents.map((a) => [a.id, a]));
      const toExpand = new Set<string>();
      for (const pid of parentsWithActive) {
        let cur = pid;
        while (cur) {
          toExpand.add(cur);
          const parent = subMap.get(cur);
          cur = parent?.parent_agent_id ?? "";
        }
      }
      setExpandedAgents((prev) => new Set([...prev, ...toExpand]));
    }
  }, [allSubagents]);

  useEffect(() => {
    return eventBus.subscribe((msg: WSMessage) => {
      if (
        msg.type === "agent_created" ||
        msg.type === "agent_updated" ||
        msg.type === "session_created" ||
        msg.type === "session_updated"
      ) {
        load();
      }
      if (msg.type === "new_event") {
        setRecentEvents((prev) => [msg.data as DashboardEvent, ...prev.slice(0, 14)]);
      }
    });
  }, [load]);

  if (error) {
    return (
      <div className="text-center py-20">
        <p className="text-red-400 mb-2">{t("failedConnect")}</p>
        <p className="text-sm text-gray-500">{error}</p>
        <button onClick={load} className="btn-primary mt-4">
          {t("common:retry")}
        </button>
      </div>
    );
  }

  const displayedTotalCost = costResultTotal(totalCost, selectedCostSource);

  const hourlyRows = (() => {
    if (!hourlyCost) return [];
    const byHour = new Map<
      string,
      {
        hour: string;
        cost: number;
        tokens: number;
        tokenTotals: ReturnType<typeof emptyTokenTotals>;
        costTotals: ReturnType<typeof emptyCostTotals>;
        models: Map<string, number>;
        sessions: Array<{
          session_id: string;
          session_name: string;
          cwd: string | null;
          source: string;
          cost_source: string;
          session_cost_source?: string;
          session_cost_sync?: {
            last_status?: string;
            sync_method?: string;
          } | null;
          cost: number;
          tokens: number;
          tokenTotals: ReturnType<typeof emptyTokenTotals>;
          costTotals: ReturnType<typeof emptyCostTotals>;
          models: Map<string, number>;
          modelRows: Array<{
            model: string;
            cost: number;
            tokens: number;
            tokenTotals: ReturnType<typeof emptyTokenTotals>;
            costTotals: ReturnType<typeof emptyCostTotals>;
          }>;
        }>;
      }
    >();

    for (const session of hourlyCost.sessions) {
      for (const bucket of session.buckets) {
        const bucketCost = bucketDisplayCost(bucket, selectedCostSource);
        const row = byHour.get(bucket.hour) || {
          hour: bucket.hour,
          cost: 0,
          tokens: 0,
          tokenTotals: emptyTokenTotals(),
          costTotals: emptyCostTotals(),
          models: new Map<string, number>(),
          sessions: [],
        };
        const sessionTokenTotals = emptyTokenTotals();
        const sessionCostTotals = emptyCostTotals();
        const sessionModels = new Map<string, number>();
        const sessionModelRows = new Map<
          string,
          {
            model: string;
            cost: number;
            tokens: number;
            tokenTotals: ReturnType<typeof emptyTokenTotals>;
            costTotals: ReturnType<typeof emptyCostTotals>;
          }
        >();
        for (const item of bucket.breakdown) {
          const itemCost = bucketCostShareForRow(bucket, item, selectedCostSource);
          const costItem = { ...item, cost: itemCost };
          addTokenTotals(row.tokenTotals, item);
          addTokenTotals(sessionTokenTotals, item);
          addCostTotals(row.costTotals, costItem);
          addCostTotals(sessionCostTotals, costItem);
          const modelTokens =
            item.input_tokens +
            item.output_tokens +
            item.cache_read_tokens +
            item.cache_write_tokens;
          row.models.set(item.model, (row.models.get(item.model) ?? 0) + modelTokens);
          sessionModels.set(item.model, (sessionModels.get(item.model) ?? 0) + modelTokens);
          const modelRow = sessionModelRows.get(item.model) || {
            model: item.model,
            cost: 0,
            tokens: 0,
            tokenTotals: emptyTokenTotals(),
            costTotals: emptyCostTotals(),
          };
          modelRow.cost += itemCost;
          modelRow.tokens += modelTokens;
          addTokenTotals(modelRow.tokenTotals, item);
          addCostTotals(modelRow.costTotals, costItem);
          sessionModelRows.set(item.model, modelRow);
        }
        row.cost += bucketCost;
        row.tokens += bucket.tokens;
        row.sessions.push({
          session_id: session.session_id,
          session_name: session.session_name,
          cwd: session.cwd,
          source: session.source,
          cost_source: session.cost_source,
          session_cost_source: session.session_cost_source,
          session_cost_sync: session.session_cost_sync,
          cost: bucketCost,
          tokens: bucket.tokens,
          tokenTotals: sessionTokenTotals,
          costTotals: sessionCostTotals,
          models: sessionModels,
          modelRows: [...sessionModelRows.values()].sort((a, b) => b.cost - a.cost),
        });
        byHour.set(bucket.hour, row);
      }
    }

    return [...byHour.values()]
      .map((row) => ({
        ...row,
        cost: Math.round(row.cost * 10000) / 10000,
        sessions: row.sessions.sort((a, b) => b.cost - a.cost),
      }))
      .sort((a, b) => b.hour.localeCompare(a.hour));
  })();
  const selectedHourRow = selectedCostHour
    ? hourlyRows.find((row) => row.hour === selectedCostHour) || null
    : null;

  return (
    <div className="space-y-8 animate-fade-in">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-accent/15 flex items-center justify-center">
            <LayoutDashboard className="w-4.5 h-4.5 text-accent" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-gray-100">{t("title")}</h1>
            <p className="text-xs text-gray-500">{t("subtitle")}</p>
          </div>
        </div>
        <button onClick={load} className="btn-ghost flex-shrink-0">
          <RefreshCw className="w-4 h-4" /> {t("common:refresh")}
        </button>
      </div>

      <div className="flex gap-1 bg-surface-2 rounded-lg p-1 w-fit">
        {[
          { key: "overview" as const, label: t("tabs.overview") },
          { key: "hourlyCost" as const, label: t("tabs.hourlyCost") },
          { key: "telemetry" as const, label: t("tabs.telemetry") },
        ].map(({ key, label }) => (
          <button
            key={key}
            onClick={() => setActiveTab(key)}
            className={`px-4 py-1.5 text-xs font-medium rounded-md transition-colors ${
              activeTab === key ? "bg-surface-4 text-gray-200" : "text-gray-500 hover:text-gray-300"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {(activeTab === "overview" || activeTab === "hourlyCost") && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-medium text-gray-300">{t("costSource.title")}</h3>
            <p className="text-xs text-gray-600">
              {selectedCostSource === COST_SOURCE_LOCAL
                ? t("costSource.localDesc")
                : t("costSource.otelDesc")}
            </p>
          </div>
          <select
            value={selectedCostSource}
            onChange={(e) => setSelectedCostSource(e.target.value as CostSourceMode)}
            className="bg-surface-2 border border-border rounded-md px-3 py-2 text-sm text-gray-200 min-w-[260px] focus:outline-none focus:ring-2 focus:ring-accent/40"
          >
            <option value={COST_SOURCE_OTEL}>{t("costSource.otel")}</option>
            <option value={COST_SOURCE_LOCAL}>{t("costSource.local")}</option>
          </select>
        </div>
      )}

      {activeTab === "overview" && (
        <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
          <StatCard
            label={t("totalSessions")}
            value={stats ? fmt(stats.total_sessions) : "-"}
            raw={stats ? stats.total_sessions.toLocaleString() : undefined}
            icon={FolderOpen}
            trend={stats ? `${stats.active_sessions}${t("activeTrend")}` : undefined}
          />
          <StatCard
            label={t("activeAgents")}
            value={stats?.active_agents ?? "-"}
            icon={Bot}
            accentColor="text-emerald-400"
          />
          <StatCard
            label={t("activeSubagents")}
            value={
              allSubagents.filter((a) => a.status === "working" || a.status === "connected").length
            }
            icon={GitBranch}
            accentColor="text-violet-400"
            trend={`${allSubagents.length}${t("totalTrend")}`}
          />
          <StatCard
            label={t("eventsToday")}
            value={stats ? fmt(stats.events_today) : "-"}
            raw={stats ? stats.events_today.toLocaleString() : undefined}
            icon={Zap}
            accentColor="text-yellow-400"
          />
          <StatCard
            label={t("totalEvents")}
            value={stats ? fmt(stats.total_events) : "-"}
            raw={stats ? stats.total_events.toLocaleString() : undefined}
            icon={Activity}
            accentColor="text-violet-400"
          />
          <StatCard
            label={t("totalCost")}
            value={totalCost !== null ? fmtCost(displayedTotalCost) : "-"}
            raw={
              totalCost !== null
                ? `$${displayedTotalCost.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                : undefined
            }
            icon={DollarSign}
            accentColor="text-emerald-400"
          />
        </div>
      )}

      {activeTab === "hourlyCost" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-medium text-gray-300">{t("hourlyCost.title")}</h3>
              <p className="text-xs text-gray-500">
                {t("hourlyCost.subtitle", { hours: hourlyCost?.hours ?? costLookbackHours })}
              </p>
            </div>
            <div className="flex gap-1 bg-surface-2 rounded-lg p-1">
              {COST_LOOKBACK_OPTIONS.map((hours) => (
                <button
                  key={hours}
                  onClick={() => setCostLookbackHours(hours)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                    costLookbackHours === hours
                      ? "bg-surface-4 text-gray-200"
                      : "text-gray-500 hover:text-gray-300"
                  }`}
                >
                  {hours < 168
                    ? t("hourlyCost.hours", { count: hours })
                    : t("hourlyCost.days", { count: Math.round(hours / 24) })}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <StatCard
              label={t("hourlyCost.windowCost")}
              value={hourlyCost ? fmtCost(hourlyRows.reduce((sum, row) => sum + row.cost, 0)) : "-"}
              icon={DollarSign}
              accentColor="text-emerald-400"
            />
            <StatCard
              label={t("hourlyCost.sessions")}
              value={hourlyCost ? fmt(hourlyCost.sessions.length) : "-"}
              icon={FolderOpen}
              accentColor="text-blue-400"
            />
            <StatCard
              label={t("hourlyCost.lookback")}
              value={hourlyCost ? `${hourlyCost.hours}${t("hourlyCost.hourSuffix")}` : "-"}
              icon={Clock}
              accentColor="text-violet-400"
            />
          </div>

          {!hourlyCost || hourlyRows.length === 0 ? (
            <EmptyState
              icon={BarChart3}
              title={t("hourlyCost.noData")}
              description={t("hourlyCost.noDataDesc")}
            />
          ) : selectedHourRow ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <button
                    onClick={() => setSelectedCostHour(null)}
                    className="btn-ghost text-xs mb-2"
                  >
                    <ChevronRight className="w-3 h-3 rotate-180" />
                    {t("hourlyCost.backToHours")}
                  </button>
                  <h4 className="text-sm font-medium text-gray-300">
                    {formatHourLabel(selectedHourRow.hour)}
                  </h4>
                  <p className="text-xs text-gray-500">
                    {t("hourlyCost.hourDetail", {
                      count: selectedHourRow.sessions.length,
                      cost: fmtCost(selectedHourRow.cost),
                    })}
                  </p>
                </div>
              </div>

              <div className="card overflow-x-auto">
                <table className="w-full min-w-[1180px]">
                  <thead>
                    <tr className="border-b border-border text-left">
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.session")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.cost")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.tokens")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.inputTokens")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.outputTokens")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.cacheRead")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.cacheWrite")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.models")}
                      </th>
                      <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                        {t("hourlyCost.source")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {selectedHourRow.sessions.flatMap((session) =>
                      (() => {
                        const folder = folderLabel(session.cwd, session.session_id);
                        const sessionName = optionalSessionName(
                          session.session_name,
                          session.session_id,
                          folder
                        );
                        const costSourceLabel =
                          session.session_cost_source === "otel_metrics"
                            ? t("hourlyCost.otelCost")
                            : session.session_cost_source === "claude_cost_command"
                              ? t("hourlyCost.claudeCostAvailable")
                              : session.session_cost_sync?.last_status === "zero_result"
                                ? t("hourlyCost.claudeCostZero")
                                : t("hourlyCost.estimatedCost");
                        const sourceLabel =
                          session.source === "otel_metrics"
                            ? t("hourlyCost.otelSource")
                            : session.source === "transcript" ||
                                session.source === "transcript_deduped"
                              ? t("hourlyCost.transcriptDedupedSource")
                              : t("hourlyCost.fallbackSource");
                        return session.modelRows.map((modelRow) => {
                          const displayModelCost = modelRow.cost;
                          return (
                            <tr
                              key={`${session.session_id}-${modelRow.model}`}
                              className="hover:bg-surface-4 transition-colors cursor-pointer"
                              onClick={() => navigate(`/sessions/${session.session_id}`)}
                            >
                            <td className="px-5 py-4">
                              <p className="text-sm font-medium text-gray-200 truncate max-w-[360px]">
                                {folder}
                              </p>
                              {sessionName && (
                                <p className="text-[11px] text-gray-500 truncate max-w-[360px]">
                                  {sessionName}
                                </p>
                              )}
                              <p className="text-[11px] text-gray-600 font-mono">
                                {modelRow.model}
                              </p>
                            </td>
                            <td className="px-5 py-4 text-sm text-emerald-400 font-mono">
                              {fmtCost(displayModelCost)}
                            </td>
                            <td className="px-5 py-4 text-sm text-gray-400 font-mono">
                              {modelRow.tokens.toLocaleString()}
                            </td>
                            <td className="px-5 py-4">
                              <MetricCell
                                tokens={modelRow.tokenTotals.input}
                                cost={modelRow.costTotals.input}
                              />
                            </td>
                            <td className="px-5 py-4">
                              <MetricCell
                                tokens={modelRow.tokenTotals.output}
                                cost={modelRow.costTotals.output}
                              />
                            </td>
                            <td className="px-5 py-4">
                              <MetricCell
                                tokens={modelRow.tokenTotals.cacheRead}
                                cost={modelRow.costTotals.cacheRead}
                              />
                            </td>
                            <td className="px-5 py-4">
                              <MetricCell
                                tokens={modelRow.tokenTotals.cacheWrite}
                                cost={modelRow.costTotals.cacheWrite}
                              />
                            </td>
                            <td className="px-5 py-4 text-[11px] text-gray-400 font-mono">
                              {modelRow.model}
                            </td>
                            <td className="px-5 py-4">
                              <span className="block text-[11px] text-gray-500">{sourceLabel}</span>
                              <span className="block text-[11px] text-gray-600">
                                {costSourceLabel}
                              </span>
                            </td>
                            </tr>
                          );
                        });
                      })()
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="card overflow-x-auto">
              <table className="w-full min-w-[1180px]">
                <thead>
                  <tr className="border-b border-border text-left">
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.hour")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.total")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.sessions")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.tokens")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.inputTokens")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.outputTokens")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.cacheRead")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.cacheWrite")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.models")}
                    </th>
                    <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                      {t("hourlyCost.topSessions")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {hourlyRows.slice(0, 72).map((hour) => (
                    <tr
                      key={hour.hour}
                      className="hover:bg-surface-4 transition-colors cursor-pointer"
                      onClick={() => setSelectedCostHour(hour.hour)}
                    >
                      <td className="px-5 py-4">
                        <p className="text-sm font-medium text-gray-200">
                          {formatHourLabel(hour.hour)}
                        </p>
                        <p className="text-[11px] text-gray-600 font-mono">{hour.hour}</p>
                      </td>
                      <td className="px-5 py-4 text-sm text-emerald-400 font-mono">
                        {fmtCost(hour.cost)}
                      </td>
                      <td className="px-5 py-4 text-sm text-gray-400 font-mono">
                        {hour.sessions.length}
                      </td>
                      <td className="px-5 py-4 text-sm text-gray-400 font-mono">
                        {hour.tokens.toLocaleString()}
                      </td>
                      <td className="px-5 py-4">
                        <MetricCell tokens={hour.tokenTotals.input} cost={hour.costTotals.input} />
                      </td>
                      <td className="px-5 py-4">
                        <MetricCell
                          tokens={hour.tokenTotals.output}
                          cost={hour.costTotals.output}
                        />
                      </td>
                      <td className="px-5 py-4">
                        <MetricCell
                          tokens={hour.tokenTotals.cacheRead}
                          cost={hour.costTotals.cacheRead}
                        />
                      </td>
                      <td className="px-5 py-4">
                        <MetricCell
                          tokens={hour.tokenTotals.cacheWrite}
                          cost={hour.costTotals.cacheWrite}
                        />
                      </td>
                      <td className="px-5 py-4 text-[11px] text-gray-400 font-mono">
                        {modelSummary(hour.models) || "-"}
                      </td>
                      <td className="px-5 py-4">
                        <div className="flex items-center justify-between gap-4">
                          <div className="min-w-0">
                            {hour.sessions.slice(0, 3).map((session) => {
                              const folder = folderLabel(session.cwd, session.session_id);
                              const sessionName = optionalSessionName(
                                session.session_name,
                                session.session_id,
                                folder
                              );
                              return (
                                <div
                                  key={session.session_id}
                                  className="text-[11px] text-gray-500 truncate max-w-[360px]"
                                >
                                  <span className="text-gray-400">{folder}</span>
                                  {sessionName && (
                                    <span className="text-gray-600 ml-1">({sessionName})</span>
                                  )}
                                  <span className="font-mono text-emerald-400 ml-2">
                                    {fmtCost(session.cost)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                          <ChevronRight className="w-4 h-4 text-gray-600 flex-shrink-0" />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === "telemetry" && (
        <div className="space-y-4">
          <div>
            <h3 className="text-sm font-medium text-gray-300">{t("telemetry.title")}</h3>
            <p className="text-xs text-gray-500">{t("telemetry.subtitle")}</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <StatCard
              label={t("telemetry.lastMetric")}
              value={
                telemetryHealth?.last_metric_at ? timeAgo(telemetryHealth.last_metric_at) : "-"
              }
              icon={Activity}
              accentColor="text-emerald-400"
            />
            <StatCard
              label={t("telemetry.tokenSessions")}
              value={telemetryHealth ? fmt(telemetryHealth.sessions_with_otel_tokens) : "-"}
              icon={FolderOpen}
              accentColor="text-blue-400"
            />
            <StatCard
              label={t("telemetry.costSessions")}
              value={telemetryHealth ? fmt(telemetryHealth.sessions_with_otel_cost) : "-"}
              icon={DollarSign}
              accentColor="text-emerald-400"
            />
            <StatCard
              label={t("telemetry.unmatchedModels")}
              value={telemetryHealth ? fmt(telemetryHealth.unmatched_model_count) : "-"}
              icon={BarChart3}
              accentColor={
                telemetryHealth && telemetryHealth.unmatched_model_count > 0
                  ? "text-yellow-400"
                  : "text-violet-400"
              }
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            <StatCard
              label={t("telemetry.monthTokens")}
              value={telemetryRollup ? fmt(telemetryRollup.totals.total_tokens) : "-"}
              raw={telemetryRollup?.totals.total_tokens.toLocaleString()}
              icon={Zap}
              accentColor="text-blue-400"
            />
            <StatCard
              label={t("telemetry.observedCost")}
              value={telemetryRollup ? fmtCost(telemetryRollup.totals.observed_cost_usd) : "-"}
              icon={DollarSign}
              accentColor="text-emerald-400"
            />
            <StatCard
              label={t("telemetry.localCost")}
              value={
                telemetryRollup ? fmtCost(telemetryRollup.totals.local_pricing_cost_usd) : "-"
              }
              icon={DollarSign}
              accentColor="text-violet-400"
            />
            <StatCard
              label={t("telemetry.hybridSessions")}
              value={telemetryRollup ? fmt(telemetryRollup.totals.sessions) : "-"}
              icon={FolderOpen}
              accentColor="text-gray-300"
              trend={
                telemetryRollup
                  ? `${telemetryRollup.source_breakdown.otel_sessions} ${t("telemetry.otelShort")} · ${telemetryRollup.source_breakdown.transcript_sessions} ${t("telemetry.transcriptShort")}`
                  : undefined
              }
            />
          </div>

          {!telemetryRollup || telemetryRollup.totals.total_tokens === 0 ? (
            <EmptyState
              icon={BarChart3}
              title={t("telemetry.noData")}
              description={t("telemetry.noDataDesc")}
            />
          ) : (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
              <div className="min-w-0">
                <h4 className="text-sm font-medium text-gray-300 mb-3">
                  {t("telemetry.costByModel")}
                </h4>
                <div className="card overflow-x-auto">
                  <table className="w-full min-w-[720px]">
                    <thead>
                      <tr className="border-b border-border text-left">
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.model")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.observed")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.localEstimate")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.tokens")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.sessions")}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {telemetryRollup.cost_by_model.slice(0, 12).map((row) => (
                        <tr key={row.model} className="hover:bg-surface-4 transition-colors">
                          <td className="px-5 py-4 text-[11px] text-gray-300 font-mono max-w-[320px] truncate">
                            {row.model}
                          </td>
                          <td className="px-5 py-4 text-sm text-emerald-400 font-mono">
                            {fmtCost(row.observed_cost_usd)}
                          </td>
                          <td className="px-5 py-4 text-sm text-violet-300 font-mono">
                            {fmtCost(row.local_pricing_cost_usd)}
                          </td>
                          <td className="px-5 py-4 text-sm text-gray-400 font-mono">
                            {row.total_tokens.toLocaleString()}
                          </td>
                          <td className="px-5 py-4 text-sm text-gray-400 font-mono">
                            {row.sessions}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="min-w-0">
                <h4 className="text-sm font-medium text-gray-300 mb-3">
                  {t("telemetry.dailyUsage")}
                </h4>
                <div className="card overflow-x-auto">
                  <table className="w-full min-w-[760px]">
                    <thead>
                      <tr className="border-b border-border text-left">
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.date")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.totalTokens")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.otelShort")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.transcriptShort")}
                        </th>
                        <th className="px-5 py-3 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                          {t("telemetry.observedCost")}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {[...telemetryRollup.by_day].reverse().slice(0, 30).map((row) => (
                        <tr key={row.date} className="hover:bg-surface-4 transition-colors">
                          <td className="px-5 py-4 text-sm text-gray-300 font-mono">{row.date}</td>
                          <td className="px-5 py-4 text-sm text-gray-400 font-mono">
                            {row.total.total_tokens.toLocaleString()}
                          </td>
                          <td className="px-5 py-4 text-sm text-blue-300 font-mono">
                            {row.otel.total_tokens.toLocaleString()}
                          </td>
                          <td className="px-5 py-4 text-sm text-violet-300 font-mono">
                            {row.transcript.total_tokens.toLocaleString()}
                          </td>
                          <td className="px-5 py-4 text-sm text-emerald-400 font-mono">
                            {fmtCost(row.total.observed_cost_usd)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {telemetryHealth && telemetryHealth.unmatched_models.length > 0 && (
            <div>
              <h4 className="text-sm font-medium text-gray-300 mb-3">
                {t("telemetry.unmatchedModelList")}
              </h4>
              <div className="card divide-y divide-border">
                {telemetryHealth.unmatched_models.map((row) => (
                  <div key={row.model} className="px-4 py-3 flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-[11px] text-gray-300 font-mono truncate">{row.model}</p>
                      <p className="text-[11px] text-gray-600">
                        {row.session_count} {t("telemetry.sessions")} · {row.token_points}{" "}
                        {t("telemetry.points")}
                      </p>
                    </div>
                    <span className="text-[11px] text-gray-500 flex-shrink-0">
                      {row.last_metric_at ? timeAgo(row.last_metric_at) : "-"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === "overview" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 min-w-0">
          {/* Active agents */}
          <div className="min-w-0 overflow-hidden">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-medium text-gray-300">{t("activeAgentsSection")}</h3>
              <button onClick={() => navigate("/kanban")} className="btn-ghost text-xs">
                {t("viewBoard")} <ArrowRight className="w-3 h-3" />
              </button>
            </div>
            {activeAgents.length === 0 ? (
              <EmptyState icon={Bot} title={t("noAgents")} description={t("noAgentsDesc")} />
            ) : (
              <div className="space-y-2">
                {(() => {
                  // Build parent→children map across all subagents for recursive rendering
                  const childrenByParent = new Map<string, Agent[]>();
                  for (const a of allSubagents) {
                    if (a.parent_agent_id) {
                      const list = childrenByParent.get(a.parent_agent_id) || [];
                      list.push(a);
                      childrenByParent.set(a.parent_agent_id, list);
                    }
                  }

                  function countDescendants(id: string): number {
                    const kids = childrenByParent.get(id) || [];
                    return kids.reduce((sum, k) => sum + 1 + countDescendants(k.id), 0);
                  }

                  function countActiveDescendants(id: string): number {
                    const kids = childrenByParent.get(id) || [];
                    return kids.reduce(
                      (sum, k) =>
                        sum +
                        (k.status === "working" || k.status === "connected" ? 1 : 0) +
                        countActiveDescendants(k.id),
                      0
                    );
                  }

                  function renderAgentNode(agent: Agent, depth: number) {
                    const children = childrenByParent.get(agent.id) || [];
                    const isExpanded = expandedAgents.has(agent.id);
                    const hasChildren = children.length > 0;
                    const isSubagent = depth > 0;
                    const totalDesc = hasChildren ? countDescendants(agent.id) : 0;
                    const activeDesc = hasChildren ? countActiveDescendants(agent.id) : 0;

                    return (
                      <div key={agent.id}>
                        <div className="flex items-center gap-1 min-w-0">
                          {hasChildren && (
                            <button
                              onClick={() =>
                                setExpandedAgents((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(agent.id)) next.delete(agent.id);
                                  else next.add(agent.id);
                                  return next;
                                })
                              }
                              className="p-1 text-gray-500 hover:text-gray-300 transition-colors flex-shrink-0"
                            >
                              {isExpanded ? (
                                <ChevronDown className="w-4 h-4" />
                              ) : (
                                <ChevronRight className="w-4 h-4" />
                              )}
                            </button>
                          )}
                          {isSubagent && !hasChildren && <span className="w-6 flex-shrink-0" />}
                          {isSubagent && (
                            <GitBranch className="w-3 h-3 text-violet-400 flex-shrink-0" />
                          )}
                          <div className="flex-1 min-w-0">
                            <AgentCard agent={agent} />
                          </div>
                        </div>

                        {hasChildren && isExpanded && (
                          <div className="ml-6 mt-1 space-y-1 border-l-2 border-violet-500/20 pl-3">
                            {children.map((child) => renderAgentNode(child, depth + 1))}
                          </div>
                        )}

                        {hasChildren && !isExpanded && (
                          <button
                            onClick={() =>
                              setExpandedAgents((prev) => new Set([...prev, agent.id]))
                            }
                            className="ml-7 mt-1 text-[11px] text-violet-400 hover:text-violet-300 transition-colors"
                          >
                            {totalDesc} {t("common:subagent", { count: totalDesc })}
                            {activeDesc > 0 && (
                              <span className="text-emerald-400 ml-1">
                                ({activeDesc} {t("common:active")})
                              </span>
                            )}
                          </button>
                        )}
                      </div>
                    );
                  }

                  return (
                    <>
                      {activeAgents
                        .filter((a) => a.type === "main")
                        .slice(0, 5)
                        .map((main) => renderAgentNode(main, 0))}
                      {/* Show active subagents without a main agent in the active list */}
                      {activeAgents
                        .filter((a) => a.type === "subagent")
                        .map((agent) => (
                          <div key={agent.id}>
                            <AgentCard agent={agent} />
                          </div>
                        ))}
                    </>
                  );
                })()}
              </div>
            )}
          </div>

          {/* Recent activity */}
          <div className="min-w-0 overflow-hidden">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-medium text-gray-300">{t("recentActivity")}</h3>
              <button onClick={() => navigate("/activity")} className="btn-ghost text-xs">
                {t("viewAll")} <ArrowRight className="w-3 h-3" />
              </button>
            </div>
            {recentEvents.length === 0 ? (
              <EmptyState
                icon={Activity}
                title={t("noActivity")}
                description={t("noActivityDesc")}
              />
            ) : (
              <div className="card divide-y divide-border">
                {recentEvents.slice(0, 8).map((event, i) => (
                  <div
                    key={event.id ?? i}
                    className="px-4 py-3 flex items-center gap-3 hover:bg-surface-4 transition-colors cursor-pointer"
                    onClick={() => navigate(`/sessions/${event.session_id}`)}
                  >
                    <AgentStatusBadge
                      status={
                        event.event_type === "Stop"
                          ? "completed"
                          : event.event_type === "PreToolUse"
                            ? "working"
                            : "connected"
                      }
                    />
                    <span className="text-sm text-gray-300 truncate flex-1">
                      {event.summary || event.event_type}
                    </span>
                    {event.tool_name && (
                      <span className="text-[11px] text-gray-500 font-mono">{event.tool_name}</span>
                    )}
                    <span className="text-[11px] text-gray-600 flex-shrink-0">
                      {timeAgo(event.created_at)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
