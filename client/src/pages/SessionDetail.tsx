/**
 * @file SessionDetail.tsx
 * @description Displays detailed information about a specific session, including its agents, events, and cost breakdown, with real-time updates and an expandable agent hierarchy view.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

import { useEffect, useState, useCallback } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  Bot,
  Clock,
  FolderOpen,
  Cpu,
  RefreshCw,
  DollarSign,
  ChevronDown,
  ChevronRight,
  GitBranch,
} from "lucide-react";
import { api } from "../lib/api";
import { eventBus } from "../lib/eventBus";
import {
  bucketDisplayCost,
  bucketModelCost,
  COST_SOURCE_LOCAL,
  COST_SOURCE_OTEL,
  type CostSourceMode,
} from "../lib/costSource";
import { AgentCard } from "../components/AgentCard";
import { SessionStatusBadge, AgentStatusBadge } from "../components/StatusBadge";
import { formatDateTime, formatDuration, fmtCost, fmtCostFull, timeAgo } from "../lib/format";
import type {
  Session,
  Agent,
  DashboardEvent,
  SessionStatus,
  CostResult,
  HourlyCostResult,
  HourlySessionCost,
} from "../lib/types";

const EVENT_PREVIEW_LIMIT = 200;
const HOURLY_COST_OPTIONS = [24, 48, 168];
const ALL_MODELS = "__all__";

function localDateKey(date: Date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatDayLabel(date: string) {
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
    new Date(`${date}T12:00:00`)
  );
}

function formatHourLabel(hour: string) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
  }).format(new Date(hour));
}

function sessionFromHourly(result: HourlyCostResult | null): HourlySessionCost | null {
  return result?.sessions[0] ?? null;
}

export function SessionDetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { t } = useTranslation("sessions");
  const [session, setSession] = useState<Session | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [events, setEvents] = useState<DashboardEvent[]>([]);
  const [eventsTotal, setEventsTotal] = useState(0);
  const [cost, setCost] = useState<CostResult | null>(null);
  const [dailyCost, setDailyCost] = useState<HourlyCostResult | null>(null);
  const [hourlyCost, setHourlyCost] = useState<HourlyCostResult | null>(null);
  const [hourlyCostHours, setHourlyCostHours] = useState(24);
  const [selectedCostModel, setSelectedCostModel] = useState(ALL_MODELS);
  const [selectedCostSource, setSelectedCostSource] =
    useState<CostSourceMode>(COST_SOURCE_OTEL);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedAgents, setExpandedAgents] = useState<Set<string>>(() => {
    return new Set<string>();
  });
  const goBack = useCallback(() => {
    const historyState =
      typeof window !== "undefined" ? (window.history.state as { idx?: number } | null) : null;
    if ((historyState?.idx ?? 0) > 0) {
      navigate(-1);
      return;
    }
    navigate("/sessions");
  }, [navigate]);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const [data, costData, dailyCostData, hourlyCostData] = await Promise.all([
        api.sessions.get(id, { event_limit: EVENT_PREVIEW_LIMIT }),
        api.pricing.sessionCost(id).catch(() => null),
        api.pricing.sessionHourly(id, 24 * 30).catch(() => null),
        api.pricing.sessionHourly(id, hourlyCostHours).catch(() => null),
      ]);
      setSession(data.session);
      setAgents(data.agents);
      setEvents(data.events);
      setEventsTotal(data.events_total ?? data.events.length);
      setCost(costData);
      setDailyCost(dailyCostData);
      setHourlyCost(hourlyCostData);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("detail.failedLoad"));
    } finally {
      setLoading(false);
    }
  }, [hourlyCostHours, id, t]);

  useEffect(() => {
    load();
  }, [load]);

  // Auto-expand agents that have working subagents (at any depth)
  useEffect(() => {
    const parentsWithActiveChildren = new Set<string>();
    for (const a of agents) {
      if (a.parent_agent_id && (a.status === "working" || a.status === "connected")) {
        parentsWithActiveChildren.add(a.parent_agent_id);
      }
    }
    if (parentsWithActiveChildren.size > 0) {
      const agentMap = new Map(agents.map((a) => [a.id, a]));
      const toExpand = new Set<string>();
      for (const pid of parentsWithActiveChildren) {
        let cur = pid;
        while (cur) {
          toExpand.add(cur);
          const parent = agentMap.get(cur);
          cur = parent?.parent_agent_id ?? "";
        }
      }
      setExpandedAgents((prev) => new Set([...prev, ...toExpand]));
    }
  }, [agents]);

  useEffect(() => {
    return eventBus.subscribe((msg) => {
      if (
        msg.type === "agent_created" ||
        msg.type === "agent_updated" ||
        msg.type === "session_updated" ||
        msg.type === "new_event"
      ) {
        load();
      }
    });
  }, [load]);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64 text-gray-500">
        {t("detail.loading")}
      </div>
    );
  }

  if (error || !session) {
    return (
      <div className="text-center py-20">
        <p className="text-red-400 mb-2">{error || t("detail.notFound")}</p>
        <button onClick={goBack} className="btn-ghost mt-4">
          <ArrowLeft className="w-4 h-4" /> {t("detail.backToSessions")}
        </button>
      </div>
    );
  }

  const visibleCost = cost
    ? selectedCostSource === COST_SOURCE_LOCAL
      ? cost.estimated_cost ?? cost.breakdown.reduce((sum, row) => sum + row.cost, 0)
      : cost.total_cost > 0
        ? cost.total_cost
        : cost.claude_code_otel_cost?.total_cost_usd || 0
    : 0;
  const costSourceLabel =
    selectedCostSource === COST_SOURCE_LOCAL
      ? t("detail.costSourceLocal")
      : cost?.cost_source === "otel_metrics"
      ? t("detail.costSourceOtel")
      : cost?.cost_source === "claude_cost_command"
        ? t("detail.costSourceClaude")
        : t("detail.costSourceLocal");
  const dailySessionCost = sessionFromHourly(dailyCost);
  const hourlySessionCost = sessionFromHourly(hourlyCost);
  const costModelOptions = [
    ...new Set(
      [
        ...(cost?.breakdown ?? []).map((row) => row.model),
        ...(dailySessionCost?.buckets ?? []).flatMap((bucket) =>
          bucket.breakdown.map((row) => row.model)
        ),
        ...(hourlySessionCost?.buckets ?? []).flatMap((bucket) =>
          bucket.breakdown.map((row) => row.model)
        ),
      ].filter(Boolean)
    ),
  ].sort((a, b) => a.localeCompare(b));
  const dailyCostMap = new Map<string, number>();
  for (const bucket of dailySessionCost?.buckets ?? []) {
    const bucketCost =
      selectedCostModel === ALL_MODELS
        ? bucketDisplayCost(bucket, selectedCostSource)
        : bucketModelCost(bucket, selectedCostModel, selectedCostSource);
    const key = localDateKey(new Date(bucket.hour));
    dailyCostMap.set(key, (dailyCostMap.get(key) ?? 0) + bucketCost);
  }
  const today = new Date();
  const dailyCostRows = Array.from({ length: 30 }, (_, index) => {
    const date = new Date(today);
    date.setDate(today.getDate() - (29 - index));
    const key = localDateKey(date);
    return { date: key, cost: Math.round((dailyCostMap.get(key) ?? 0) * 10000) / 10000 };
  });
  const maxDailyCost = Math.max(...dailyCostRows.map((row) => row.cost), 0);
  const totalDailyCost = dailyCostRows.reduce((sum, row) => sum + row.cost, 0);
  const dailyAxisValues =
    maxDailyCost > 0
      ? [maxDailyCost, maxDailyCost / 2, 0].map(
          (value) => Math.round(value * 10000) / 10000
        )
      : [];
  const hourlyCostRows = [...(hourlySessionCost?.buckets ?? [])]
    .map((bucket) => {
      const bucketCost =
        selectedCostModel === ALL_MODELS
          ? bucketDisplayCost(bucket, selectedCostSource)
          : bucketModelCost(bucket, selectedCostModel, selectedCostSource);
      const tokens =
        selectedCostModel === ALL_MODELS
          ? bucket.tokens
          : bucket.breakdown
              .filter((row) => row.model === selectedCostModel)
              .reduce(
                (sum, row) =>
                  sum +
                  row.input_tokens +
                  row.output_tokens +
                  row.cache_read_tokens +
                  row.cache_write_tokens,
                0
              );
      return { ...bucket, cost: bucketCost, tokens };
    })
    .filter((row) => row.cost > 0 || row.tokens > 0)
    .sort((a, b) => b.hour.localeCompare(a.hour));
  const maxHourlyCost = Math.max(...hourlyCostRows.map((row) => row.cost), 0);
  const localBreakdownTotal = cost?.breakdown.reduce((sum, row) => sum + row.cost, 0) ?? 0;
  const costBreakdownRows = (cost?.breakdown ?? []).map((row) => ({
    ...row,
    cost:
      selectedCostSource === COST_SOURCE_LOCAL || localBreakdownTotal <= 0
        ? row.cost
        : (visibleCost * row.cost) / localBreakdownTotal,
  }));

  return (
    <div className="animate-fade-in space-y-8">
      {/* Header */}
      <div className="flex items-start gap-4">
        <button onClick={goBack} className="btn-ghost mt-1">
          <ArrowLeft className="w-4 h-4" />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-3 mb-2">
            <h2 className="text-xl font-semibold text-gray-100">
              {session.name || `${t("defaultName")}${session.id.slice(0, 8)}`}
            </h2>
            <SessionStatusBadge status={session.status as SessionStatus} />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1">
            <span className="inline-flex items-center gap-1.5 text-xs text-gray-500 font-mono bg-surface-2 px-2 py-1 rounded">
              {session.id.slice(0, 16)}
            </span>
            {session.model && (
              <span className="inline-flex items-center gap-1.5 text-xs text-gray-400 bg-surface-2 px-2 py-1 rounded">
                <Cpu className="w-3 h-3 text-gray-500" />
                {session.model}
              </span>
            )}
            <span className="inline-flex items-center gap-1.5 text-xs text-gray-400 bg-surface-2 px-2 py-1 rounded">
              <Clock className="w-3 h-3 text-gray-500" />
              {events.length > 0 && events[0]
                ? formatDateTime(events[0].created_at)
                : formatDateTime(session.started_at)}
              {session.ended_at && (
                <span className="text-gray-500 ml-1">
                  ({formatDuration(session.started_at, session.ended_at)})
                </span>
              )}
            </span>
            {cost && visibleCost > 0 && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400 bg-emerald-500/10 px-2 py-1 rounded">
                <DollarSign className="w-3 h-3" />
                {fmtCostFull(visibleCost).slice(1)}
              </span>
            )}
          </div>
          {session.cwd && (
            <div className="flex items-center gap-1.5 text-xs text-gray-500 mt-2">
              <FolderOpen className="w-3 h-3 flex-shrink-0" />
              <span className="font-mono truncate">{session.cwd}</span>
            </div>
          )}
        </div>
        <button onClick={load} className="btn-ghost">
          <RefreshCw className="w-4 h-4" />
        </button>
      </div>

      {/* Agents */}
      <div>
        <h3 className="text-sm font-medium text-gray-300 mb-4 flex items-center gap-2">
          <Bot className="w-4 h-4" />
          {t("detail.agents")} ({agents.length})
        </h3>
        {agents.length === 0 ? (
          <p className="text-sm text-gray-500">{t("detail.noAgents")}</p>
        ) : (
          <div className="space-y-2">
            {(() => {
              const agentMap = new Map(agents.map((a) => [a.id, a]));
              const childrenByParent = new Map<string, Agent[]>();
              const rootAgents: Agent[] = [];
              for (const a of agents) {
                if (a.parent_agent_id && agentMap.has(a.parent_agent_id)) {
                  const list = childrenByParent.get(a.parent_agent_id) || [];
                  list.push(a);
                  childrenByParent.set(a.parent_agent_id, list);
                } else if (!a.parent_agent_id || !agentMap.has(a.parent_agent_id)) {
                  rootAgents.push(a);
                }
              }

              function countDescendants(id: string): number {
                const kids = childrenByParent.get(id) || [];
                return kids.reduce((sum, k) => sum + 1 + countDescendants(k.id), 0);
              }

              function renderAgentNode(agent: Agent, depth: number) {
                const children = childrenByParent.get(agent.id) || [];
                const isExpanded = expandedAgents.has(agent.id);
                const hasChildren = children.length > 0;
                const isSubagent = depth > 0;
                const totalDesc = hasChildren ? countDescendants(agent.id) : 0;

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
                        onClick={() => setExpandedAgents((prev) => new Set([...prev, agent.id]))}
                        className="ml-7 mt-1 text-[11px] text-violet-400 hover:text-violet-300 transition-colors"
                      >
                        {t("common:subagent_label", { count: totalDesc })}
                      </button>
                    )}
                  </div>
                );
              }

              const orphans = rootAgents.filter(
                (a) =>
                  a.type === "subagent" && a.parent_agent_id && !agentMap.has(a.parent_agent_id)
              );
              const roots = rootAgents.filter(
                (a) =>
                  !(a.type === "subagent" && a.parent_agent_id && !agentMap.has(a.parent_agent_id))
              );

              return (
                <>
                  {roots.map((agent) => renderAgentNode(agent, 0))}

                  {orphans.length > 0 && (
                    <div className="mt-4">
                      <p className="text-[11px] text-gray-500 mb-2 uppercase tracking-wider">
                        {t("detail.unparented")}
                      </p>
                      <div className="space-y-1">
                        {orphans.map((agent) => renderAgentNode(agent, 1))}
                      </div>
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        )}
      </div>

      {/* Cost Dashboard */}
      {cost && visibleCost > 0 && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-medium text-gray-300">{t("detail.costModelFilter")}</h3>
              <p className="text-xs text-gray-600">
                {selectedCostModel === ALL_MODELS
                  ? t("detail.costModelFilterAllDesc")
                  : t("detail.costModelFilterDesc", { model: selectedCostModel })}
              </p>
            </div>
            <select
              value={selectedCostModel}
              onChange={(e) => setSelectedCostModel(e.target.value)}
              className="bg-surface-2 border border-border rounded-md px-3 py-2 text-sm text-gray-200 min-w-[260px] focus:outline-none focus:ring-2 focus:ring-accent/40"
            >
              <option value={ALL_MODELS}>{t("detail.allModels")}</option>
              {costModelOptions.map((model) => (
                <option key={model} value={model}>
                  {model}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-medium text-gray-300">{t("detail.costSourceFilter")}</h3>
              <p className="text-xs text-gray-600">
                {selectedCostSource === COST_SOURCE_LOCAL
                  ? t("detail.costSourceLocalDesc")
                  : t("detail.costSourceOtelDesc")}
              </p>
            </div>
            <select
              value={selectedCostSource}
              onChange={(e) => setSelectedCostSource(e.target.value as CostSourceMode)}
              className="bg-surface-2 border border-border rounded-md px-3 py-2 text-sm text-gray-200 min-w-[260px] focus:outline-none focus:ring-2 focus:ring-accent/40"
            >
              <option value={COST_SOURCE_OTEL}>{t("detail.costSourceOtelOption")}</option>
              <option value={COST_SOURCE_LOCAL}>{t("detail.costSourceLocalOption")}</option>
            </select>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            <div className="card p-5">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div>
                  <h3 className="text-sm font-medium text-gray-300 flex items-center gap-2">
                    <DollarSign className="w-4 h-4" />
                    {t("detail.dailyCostTitle")}
                  </h3>
                  <p className="text-[11px] text-gray-600 mt-1">
                    {t("detail.dailyCostSubtitle")}
                  </p>
                </div>
                <span className="text-sm text-emerald-400 font-mono">
                  {fmtCostFull(totalDailyCost, 4)}
                </span>
              </div>
              {totalDailyCost <= 0 ? (
                <p className="text-sm text-gray-500">{t("detail.noCostTimeline")}</p>
              ) : (
                <>
                  <div className="grid grid-cols-[52px_minmax(0,1fr)] gap-3">
                    <div className="h-40 flex flex-col justify-between text-[10px] text-gray-600 font-mono text-right py-1">
                      {dailyAxisValues.map((value) => (
                        <span key={value}>{fmtCost(value)}</span>
                      ))}
                    </div>
                    <div className="h-40 flex items-end gap-1 border-l border-b border-border/70 pl-2 pb-1">
                      {dailyCostRows.map((row) => (
                        <div
                          key={row.date}
                          className="flex-1 min-w-0 h-full flex flex-col justify-end items-center gap-1"
                        >
                          {row.cost > 0 && (
                            <span className="text-[10px] text-gray-500 font-mono leading-none [writing-mode:vertical-rl] rotate-180">
                              {fmtCost(row.cost)}
                            </span>
                          )}
                          <div
                            className="w-full rounded-t bg-emerald-400/80 hover:bg-emerald-300 transition-colors"
                            title={`${formatDayLabel(row.date)} ${fmtCostFull(row.cost, 4)}`}
                            style={{
                              height:
                                row.cost > 0 && maxDailyCost > 0
                                  ? `${Math.max(6, Math.round((row.cost / maxDailyCost) * 104))}px`
                                  : "2px",
                              opacity: row.cost > 0 ? 1 : 0.18,
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className="flex justify-between text-[11px] text-gray-600 mt-2">
                    <span>{formatDayLabel(dailyCostRows[0]?.date ?? "")}</span>
                    <span>
                      {formatDayLabel(dailyCostRows[dailyCostRows.length - 1]?.date ?? "")}
                    </span>
                  </div>
                </>
              )}
            </div>

            <div className="card p-5">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div>
                  <h3 className="text-sm font-medium text-gray-300 flex items-center gap-2">
                    <Clock className="w-4 h-4" />
                    {t("detail.hourlyCostTitle")}
                  </h3>
                  <p className="text-[11px] text-gray-600 mt-1">
                    {t("detail.hourlyCostSubtitle", { hours: hourlyCostHours })}
                  </p>
                </div>
                <div className="flex gap-1 bg-surface-2 rounded-lg p-1">
                  {HOURLY_COST_OPTIONS.map((hours) => (
                    <button
                      key={hours}
                      onClick={() => setHourlyCostHours(hours)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                        hourlyCostHours === hours
                          ? "bg-surface-4 text-gray-200"
                          : "text-gray-500 hover:text-gray-300"
                      }`}
                    >
                      {hours < 168
                        ? t("detail.hourWindow", { count: hours })
                        : t("detail.dayWindow", { count: 7 })}
                    </button>
                  ))}
                </div>
              </div>
              {hourlyCostRows.length === 0 ? (
                <p className="text-sm text-gray-500">{t("detail.noCostTimeline")}</p>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {hourlyCostRows.map((row) => (
                    <div
                      key={row.hour}
                      className="grid grid-cols-[minmax(0,1fr)_80px] gap-3 items-center text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center justify-between gap-3 mb-1">
                          <span className="text-gray-400 truncate">
                            {formatHourLabel(row.hour)}
                          </span>
                          <span className="text-gray-600 font-mono">
                            {row.tokens.toLocaleString()} {t("detail.tokens")}
                          </span>
                        </div>
                        <div className="h-2 rounded bg-surface-2 overflow-hidden">
                          <div
                            className="h-full rounded bg-emerald-400"
                            style={{
                              width:
                                row.cost > 0 && maxHourlyCost > 0
                                  ? `${Math.max(2, Math.round((row.cost / maxHourlyCost) * 100))}%`
                                  : "0%",
                            }}
                          />
                        </div>
                      </div>
                      <span className="text-right text-emerald-400 font-mono">
                        {fmtCost(row.cost)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Cost Breakdown */}
      {cost && cost.breakdown.length > 0 && visibleCost > 0 && (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <h3 className="text-sm font-medium text-gray-300 flex items-center gap-2">
              <DollarSign className="w-4 h-4" />
              {t("detail.costBreakdown")}
            </h3>
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="text-emerald-400 bg-emerald-500/10 px-2 py-1 rounded">
                {costSourceLabel}: {fmtCostFull(visibleCost, 4)}
              </span>
              {selectedCostSource !== COST_SOURCE_LOCAL &&
                cost.claude_code_otel_cost &&
                cost.estimated_cost !== undefined && (
                  <span className="text-gray-500 bg-surface-2 px-2 py-1 rounded">
                    {t("detail.localPricingEstimate")}: {fmtCostFull(cost.estimated_cost, 4)}
                  </span>
                )}
            </div>
          </div>
          <div className="card overflow-x-auto">
            <table className="w-full min-w-[600px]">
              <thead>
                <tr className="border-b border-border text-left">
                  <th className="px-5 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                    {t("common:cost.model")}
                  </th>
                  <th className="px-5 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider text-right">
                    {t("common:token.input")}
                  </th>
                  <th className="px-5 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider text-right">
                    {t("common:token.output")}
                  </th>
                  <th className="px-5 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider text-right">
                    {t("common:token.cacheRead")}
                  </th>
                  <th className="px-5 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider text-right">
                    {t("common:token.cacheWrite")}
                  </th>
                  <th className="px-5 py-2.5 text-[11px] font-semibold text-gray-500 uppercase tracking-wider text-right">
                    {t("common:cost.cost")}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {costBreakdownRows.map((row) => (
                  <tr key={row.model} className="hover:bg-surface-4 transition-colors">
                    <td className="px-5 py-2.5 text-sm font-mono text-gray-300">{row.model}</td>
                    <td className="px-5 py-2.5 text-sm text-gray-400 text-right font-mono">
                      {row.input_tokens.toLocaleString()}
                    </td>
                    <td className="px-5 py-2.5 text-sm text-gray-400 text-right font-mono">
                      {row.output_tokens.toLocaleString()}
                    </td>
                    <td className="px-5 py-2.5 text-sm text-gray-400 text-right font-mono">
                      {row.cache_read_tokens.toLocaleString()}
                    </td>
                    <td className="px-5 py-2.5 text-sm text-gray-400 text-right font-mono">
                      {row.cache_write_tokens.toLocaleString()}
                    </td>
                    <td className="px-5 py-2.5 text-sm text-emerald-400 text-right font-mono font-medium">
                      {fmtCostFull(row.cost, 4)}
                    </td>
                  </tr>
                ))}
                <tr className="bg-surface-2">
                  <td className="px-5 py-2.5 text-sm font-medium text-gray-200" colSpan={5}>
                    {selectedCostSource !== COST_SOURCE_LOCAL && cost.claude_code_otel_cost
                      ? t("detail.otelObservedCost")
                      : t("common:total")}
                  </td>
                  <td className="px-5 py-2.5 text-sm text-emerald-400 text-right font-mono font-semibold">
                    {fmtCostFull(visibleCost, 4)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Event Timeline */}
      <div>
        <h3 className="text-sm font-medium text-gray-300 mb-4">
          {t("detail.eventTimeline")} ({eventsTotal || events.length})
        </h3>
        {events.length === 0 ? (
          <p className="text-sm text-gray-500">{t("detail.noEvents")}</p>
        ) : (
          <div className="card overflow-hidden">
            <div className="divide-y divide-border max-h-[600px] overflow-y-auto overflow-x-auto">
              {events.map((event, i) => (
                <div
                  key={event.id ?? i}
                  className="px-5 py-3 flex items-center gap-4 hover:bg-surface-4 transition-colors min-w-0"
                >
                  <div className="w-16 text-[11px] text-gray-600 font-mono flex-shrink-0">
                    {timeAgo(event.created_at)}
                  </div>
                  <AgentStatusBadge
                    status={
                      event.event_type === "Stop" || event.event_type === "Compaction"
                        ? "completed"
                        : event.event_type === "PreToolUse"
                          ? "working"
                          : event.event_type === "error"
                            ? "error"
                            : "connected"
                    }
                  />
                  <span className="text-sm text-gray-300 flex-1 truncate">
                    {event.summary || event.event_type}
                  </span>
                  {event.tool_name && (
                    <span className="text-[11px] px-2 py-0.5 bg-surface-2 rounded text-gray-500 font-mono">
                      {event.tool_name}
                    </span>
                  )}
                </div>
              ))}
            </div>
            {eventsTotal > events.length && (
              <div className="border-t border-border px-5 py-2 text-[11px] text-gray-500">
                {t("detail.showingLatestEvents", {
                  shown: events.length.toLocaleString(),
                  total: eventsTotal.toLocaleString(),
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
