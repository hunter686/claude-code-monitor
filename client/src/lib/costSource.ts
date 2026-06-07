import type { CostBreakdown, CostResult, HourlyCostBucket } from "./types";

export const COST_SOURCE_OTEL = "otel_preferred";
export const COST_SOURCE_LOCAL = "local_pricing";

export type CostSourceMode = typeof COST_SOURCE_OTEL | typeof COST_SOURCE_LOCAL;

export function costResultTotal(cost: CostResult | null, source: CostSourceMode) {
  if (!cost) return 0;
  if (source === COST_SOURCE_LOCAL) {
    return cost.estimated_cost ?? sumBreakdownCost(cost.breakdown) ?? cost.total_cost;
  }
  return cost.total_cost > 0 ? cost.total_cost : cost.claude_code_otel_cost?.total_cost_usd || 0;
}

export function sumBreakdownCost(rows: CostBreakdown[]) {
  return Math.round(rows.reduce((sum, row) => sum + row.cost, 0) * 10000) / 10000;
}

export function bucketDisplayCost(bucket: HourlyCostBucket, source: CostSourceMode) {
  if (source === COST_SOURCE_LOCAL) {
    return bucket.estimated_cost ?? sumBreakdownCost(bucket.breakdown);
  }
  return bucket.cost;
}

export function bucketModelCost(
  bucket: HourlyCostBucket,
  model: string,
  source: CostSourceMode
) {
  const matchingRows = bucket.breakdown.filter((row) => row.model === model);
  const localCost = matchingRows.reduce((sum, row) => sum + row.cost, 0);
  if (source === COST_SOURCE_LOCAL) return Math.round(localCost * 10000) / 10000;

  const totalLocalCost = bucket.breakdown.reduce((sum, row) => sum + row.cost, 0);
  if (!bucket.claude_code_otel_cost || totalLocalCost <= 0) {
    return Math.round(localCost * 10000) / 10000;
  }
  return Math.round(((bucket.cost * localCost) / totalLocalCost) * 10000) / 10000;
}

export function bucketCostShareForRow(
  bucket: HourlyCostBucket,
  row: CostBreakdown,
  source: CostSourceMode
) {
  if (source === COST_SOURCE_LOCAL) return row.cost;
  const totalLocalCost = bucket.breakdown.reduce((sum, item) => sum + item.cost, 0);
  if (!bucket.claude_code_otel_cost || totalLocalCost <= 0) return row.cost;
  return (bucket.cost * row.cost) / totalLocalCost;
}
