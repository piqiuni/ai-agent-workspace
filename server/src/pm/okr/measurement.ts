import type { Measurement, MetricInput } from "./types.js";

export function calculateMetric(input: MetricInput): Measurement {
  const invalid = (diagnostic: string): Measurement =>
    ({ state: "invalid", ratio: null, percentage: null, diagnostics: [diagnostic] });
  if (input.current === null) {
    return { state: "unmeasured", ratio: null, percentage: null, diagnostics: ["current_missing"] };
  }
  if (input.currentUnit !== undefined && input.currentUnit !== input.unit) return invalid("unit_mismatch");
  let baseline = input.baseline;
  let target = input.target;
  let current = input.current;
  if (input.kind === "boolean") {
    if (typeof baseline !== "boolean" || typeof target !== "boolean" || typeof current !== "boolean") {
      return invalid("boolean_value_required");
    }
    baseline = Number(baseline);
    target = Number(target);
    current = Number(current);
  }
  if ([baseline, target, current].some((value) => typeof value !== "number" || !Number.isFinite(value))) {
    return invalid("numeric_value_required");
  }
  const denominator = (target as number) - (baseline as number);
  if (denominator === 0) return invalid("zero_denominator");
  if (input.kind === "decreasing" && denominator > 0) return invalid("decreasing_target_required");
  const ratio = ((current as number) - (baseline as number)) / denominator;
  if (!Number.isFinite(ratio)) return invalid("non_finite_progress");
  return { state: "measured", ratio, percentage: Math.min(100, Math.max(0, ratio * 100)), diagnostics: [] };
}
