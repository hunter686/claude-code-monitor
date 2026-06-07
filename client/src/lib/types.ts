/**
 * @file types.ts
 * @description Defines TypeScript types and interfaces for the agent dashboard application, including data structures for sessions, agents, events, statistics, analytics, model pricing, cost breakdowns, WebSocket messages, and workflow-related data. These types provide a clear contract for the shape of data used throughout the application and facilitate type safety when interacting with the backend API and managing state within the frontend components.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

export type SessionStatus = "active" | "completed" | "error" | "abandoned";
export type AgentStatus = "idle" | "connected" | "working" | "completed" | "error";
export type AgentType = "main" | "subagent";

export interface Session {
  id: string;
  name: string | null;
  status: SessionStatus;
  cwd: string | null;
  model: string | null;
  started_at: string;
  ended_at: string | null;
  metadata: string | null;
  agent_count?: number;
  last_activity?: string;
  cost?: number;
}

export interface Agent {
  id: string;
  session_id: string;
  name: string;
  type: AgentType;
  subagent_type: string | null;
  status: AgentStatus;
  task: string | null;
  current_tool: string | null;
  started_at: string;
  ended_at: string | null;
  updated_at: string;
  parent_agent_id: string | null;
  metadata: string | null;
}

export interface DashboardEvent {
  id: number;
  session_id: string;
  agent_id: string | null;
  event_type: string;
  tool_name: string | null;
  summary: string | null;
  data: string | null;
  created_at: string;
}

export interface Stats {
  total_sessions: number;
  active_sessions: number;
  active_agents: number;
  total_agents: number;
  total_events: number;
  events_today: number;
  ws_connections: number;
  agents_by_status: Record<string, number>;
  sessions_by_status: Record<string, number>;
}

export interface Analytics {
  tokens: {
    total_input: number;
    total_output: number;
    total_cache_read: number;
    total_cache_write: number;
  };
  tokens_by_model: Array<{
    model: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  }>;
  tool_usage: Array<{ tool_name: string; count: number }>;
  daily_events: Array<{ date: string; count: number }>;
  daily_sessions: Array<{ date: string; count: number }>;
  agent_types: Array<{ subagent_type: string; count: number }>;
  event_types: Array<{ event_type: string; count: number }>;
  avg_events_per_session: number;
  total_subagents: number;
  overview: {
    total_sessions: number;
    active_sessions: number;
    active_agents: number;
    total_agents: number;
    total_events: number;
  };
  agents_by_status: Record<string, number>;
  sessions_by_status: Record<string, number>;
}

export interface ModelPricing {
  model_pattern: string;
  display_name: string;
  input_per_mtok: number;
  output_per_mtok: number;
  cache_read_per_mtok: number;
  cache_write_per_mtok: number;
  updated_at: string;
}

export interface CostBreakdown {
  model: string;
  session_model?: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost: number;
  matched_rule: string | null;
  pricing_modifier?: {
    type: "aws_bedrock_regional";
    multiplier: number;
    session_model: string;
  } | null;
}

export interface CostResult {
  total_cost: number;
  cost_source?: "estimated_pricing" | "claude_cost_command" | "otel_metrics" | "hybrid";
  estimated_cost?: number;
  exact_sessions?: number;
  otel_sessions?: number;
  claude_cost?: {
    total_cost_usd: number;
    captured_at: string | null;
    usage: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    } | null;
  } | null;
  claude_code_otel_cost?: {
    total_cost_usd: number;
    source: "claude_code.cost.usage";
  } | null;
  claude_cost_sync?: {
    last_checked_at?: string;
    last_status?: "captured" | "zero_result" | "error";
    last_error?: string | null;
    last_total_cost_usd?: number | null;
    sync_method?: string;
    claude_session_id?: string | null;
  } | null;
  breakdown: CostBreakdown[];
  daily_costs: Array<{ date: string; cost: number }>;
  estimated_daily_costs?: Array<{ date: string; cost: number }>;
}

export interface HourlyCostBucket {
  hour: string;
  cost: number;
  estimated_cost?: number;
  claude_code_otel_cost?: CostResult["claude_code_otel_cost"];
  tokens: number;
  breakdown: CostBreakdown[];
}

export interface HourlySessionCost {
  session_id: string;
  session_name: string;
  cwd: string | null;
  started_at: string;
  total_cost: number;
  cost_source: "estimated_pricing" | "otel_metrics";
  session_cost_source?: "estimated_pricing" | "claude_cost_command" | "otel_metrics";
  claude_cost?: CostResult["claude_cost"];
  claude_code_otel_cost?: CostResult["claude_code_otel_cost"];
  session_cost_sync?: CostResult["claude_cost_sync"];
  source: "otel_metrics" | "transcript_deduped" | "transcript" | "session_start_fallback";
  buckets: HourlyCostBucket[];
}

export interface HourlyCostResult {
  hours: number;
  generated_at: string;
  total_cost: number;
  sessions: HourlySessionCost[];
}

export interface TelemetryHealth {
  generated_at: string;
  total_otel_points: number;
  last_metric_at: string | null;
  last_token_metric_at: string | null;
  last_cost_metric_at: string | null;
  last_session_count_metric_at: string | null;
  sessions_with_otel_tokens: number;
  sessions_with_otel_cost: number;
  unmatched_model_count: number;
  unmatched_models: Array<{
    model: string;
    token_points: number;
    session_count: number;
    last_metric_at: string | null;
  }>;
}

export interface TelemetryTotals {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  observed_cost_usd: number;
  local_pricing_cost_usd: number;
  sessions: number;
}

export interface TelemetryRollup {
  period: "daily" | "weekly" | "monthly";
  days: number;
  generated_at: string;
  cutoff: string;
  totals: TelemetryTotals;
  source_breakdown: {
    otel_sessions: number;
    transcript_sessions: number;
    otel_token_rows: number;
    transcript_token_rows: number;
    otel_observed_cost_usd: number;
  };
  by_day: Array<{
    date: string;
    otel: TelemetryTotals;
    transcript: TelemetryTotals;
    total: TelemetryTotals;
  }>;
  cost_by_model: Array<TelemetryTotals & {
    model: string;
    source: "otel_observed" | "local_pricing" | "hybrid";
  }>;
}

export interface ImportProgressMessage {
  importId?: string;
  phase: "start" | "scan" | "extract" | "parse" | "complete" | "error" | "extract_error";
  source?: "default" | "path" | "upload";
  processed?: number;
  total?: number;
  current?: string;
  path?: string;
  error?: string;
  counters?: Record<string, number>;
}

export interface WSMessage {
  type:
    | "session_created"
    | "session_updated"
    | "agent_created"
    | "agent_updated"
    | "new_event"
    | "import.progress";
  data: Session | Agent | DashboardEvent | ImportProgressMessage;
  timestamp: string;
}

// ── Workflow types ──

export interface WorkflowStats {
  totalSessions: number;
  totalAgents: number;
  totalSubagents: number;
  avgSubagents: number;
  successRate: number;
  avgDepth: number;
  avgDurationSec: number;
  totalCompactions: number;
  avgCompactions: number;
  topFlow: { source: string; target: string; count: number } | null;
}

export interface OrchestrationEdge {
  source: string;
  target: string;
  weight: number;
}

export interface OrchestrationData {
  sessionCount: number;
  mainCount: number;
  subagentTypes: Array<{ subagent_type: string; count: number; completed: number; errors: number }>;
  edges: OrchestrationEdge[];
  outcomes: Array<{ status: string; count: number }>;
  compactions: { total: number; sessions: number };
}

export interface ToolFlowTransition {
  source: string;
  target: string;
  value: number;
}

export interface ToolFlowData {
  transitions: ToolFlowTransition[];
  toolCounts: Array<{ tool_name: string; count: number }>;
}

export interface SubagentEffectivenessItem {
  subagent_type: string;
  total: number;
  completed: number;
  errors: number;
  sessions: number;
  successRate: number;
  avgDuration: number | null;
  trend: number[];
}

export interface WorkflowPattern {
  steps: string[];
  count: number;
  percentage: number;
}

export interface WorkflowPatternsData {
  patterns: WorkflowPattern[];
  soloSessionCount: number;
  soloPercentage: number;
}

export interface ModelDelegationData {
  mainModels: Array<{ model: string; agent_count: number; session_count: number }>;
  subagentModels: Array<{ model: string; agent_count: number }>;
  tokensByModel: Array<{
    model: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
  }>;
}

export interface ErrorPropagationData {
  byDepth: Array<{ depth: number; count: number }>;
  byType: Array<{ subagent_type: string; count: number }>;
  eventErrors: Array<{ summary: string; count: number }>;
  sessionsWithErrors: number;
  totalSessions: number;
  errorRate: number;
}

export interface ConcurrencyLane {
  name: string;
  avgStart: number;
  avgEnd: number;
  count: number;
}

export interface ConcurrencyData {
  aggregateLanes: ConcurrencyLane[];
}

export interface SessionComplexityItem {
  id: string;
  name: string | null;
  status: string;
  duration: number;
  agentCount: number;
  subagentCount: number;
  totalTokens: number;
  model: string | null;
}

export interface CompactionImpactData {
  totalCompactions: number;
  tokensRecovered: number;
  perSession: Array<{ session_id: string; compactions: number }>;
  sessionsWithCompactions: number;
  totalSessions: number;
}

export interface WorkflowData {
  stats: WorkflowStats;
  orchestration: OrchestrationData;
  toolFlow: ToolFlowData;
  effectiveness: SubagentEffectivenessItem[];
  patterns: WorkflowPatternsData;
  modelDelegation: ModelDelegationData;
  errorPropagation: ErrorPropagationData;
  concurrency: ConcurrencyData;
  complexity: SessionComplexityItem[];
  compaction: CompactionImpactData;
  cooccurrence: Array<{ source: string; target: string; weight: number }>;
}

export interface SessionDrillIn {
  session: Session;
  tree: Array<{
    id: string;
    name: string;
    type: string;
    subagent_type: string | null;
    status: string;
    task: string | null;
    started_at: string;
    ended_at: string | null;
    children: SessionDrillIn["tree"];
  }>;
  toolTimeline: Array<{
    id: number;
    tool_name: string;
    event_type: string;
    agent_id: string | null;
    created_at: string;
    summary: string | null;
  }>;
  swimLanes: Array<{
    id: string;
    name: string;
    type: string;
    subagent_type: string | null;
    status: string;
    started_at: string;
    ended_at: string | null;
    parent_agent_id: string | null;
  }>;
  events: DashboardEvent[];
}

export const STATUS_CONFIG: Record<
  AgentStatus,
  { labelKey: string; color: string; bg: string; dot: string }
> = {
  idle: {
    labelKey: "common:status.idle",
    color: "text-gray-400",
    bg: "bg-gray-500/10 border-gray-500/20",
    dot: "bg-gray-400",
  },
  connected: {
    labelKey: "common:status.connected",
    color: "text-blue-400",
    bg: "bg-blue-500/10 border-blue-500/20",
    dot: "bg-blue-400",
  },
  working: {
    labelKey: "common:status.working",
    color: "text-emerald-400",
    bg: "bg-emerald-500/10 border-emerald-500/20",
    dot: "bg-emerald-400",
  },
  completed: {
    labelKey: "common:status.completed",
    color: "text-violet-400",
    bg: "bg-violet-500/10 border-violet-500/20",
    dot: "bg-violet-400",
  },
  error: {
    labelKey: "common:status.error",
    color: "text-red-400",
    bg: "bg-red-500/10 border-red-500/20",
    dot: "bg-red-400",
  },
};

export const SESSION_STATUS_CONFIG: Record<
  SessionStatus,
  { labelKey: string; color: string; bg: string }
> = {
  active: {
    labelKey: "common:status.active",
    color: "text-emerald-400",
    bg: "bg-emerald-500/10 border-emerald-500/20",
  },
  completed: {
    labelKey: "common:status.completed",
    color: "text-violet-400",
    bg: "bg-violet-500/10 border-violet-500/20",
  },
  error: {
    labelKey: "common:status.error",
    color: "text-red-400",
    bg: "bg-red-500/10 border-red-500/20",
  },
  abandoned: {
    labelKey: "common:status.abandoned",
    color: "text-yellow-400",
    bg: "bg-yellow-500/10 border-yellow-500/20",
  },
};
