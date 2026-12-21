// Pure read assembly shared by the CLI report/reconcile handler and
// the forms server: tier resolution for the Go-scoped report view
// and window-spec selection (stored plan wins; otherwise derive
// grids from provider resets, labelled; otherwise all-history).
// No fetching, persistence, printing or clock reads beyond the
// caller-supplied instant.

import { latestPlanVersionAt, type Plan, type PlanVersion, type WindowSpec } from "../domain/plans.js";

export function mondayAnchorMs(atMs: number): number {
  const d = new Date(atMs);
  const day = d.getUTCDay();
  const diff = (day + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diff);
}

export interface ReportTier {
  readonly tier: string;
  readonly tierAssumed: boolean;
  readonly version: PlanVersion | undefined;
}

/**
 * Report denominators/reconcile are Go-scoped: the latest plan
 * version effective now for the Go provider supplies the tier, so
 * another provider's more recent plan never supplies it. An
 * explicit caller tier always wins; without either, the tier is
 * the assumed default "go".
 */
export function resolveReportTier(
  plans: readonly Plan[],
  tierFlag: string | undefined,
  nowMs: number,
): ReportTier {
  const version: PlanVersion | undefined = latestPlanVersionAt(
    plans.filter((p) => p.providerId === "opencode-go"),
    nowMs,
  )?.version;
  return {
    tier: tierFlag ?? version?.tierKey ?? "go",
    tierAssumed: tierFlag === undefined && version === undefined,
    ...(version !== undefined ? { version } : { version: undefined }),
  };
}

export type ReportWindowBasis = "plan" | "derived_from_provider_resetsAt" | "all_history_no_plan";

export function buildReportWindowSpecs(input: {
  readonly version: PlanVersion | undefined;
  /** Provider-observed resets by window key, when a snapshot exists. */
  readonly resetsByKey: Readonly<Record<string, number | undefined>>;
  /** A provider snapshot exists at all (even without usable resets). */
  readonly hasProviderSnapshot: boolean;
  readonly nowMs: number;
}): { readonly specs: readonly WindowSpec[]; readonly basis: ReportWindowBasis } {
  const resetsOf = (key: string) => input.resetsByKey[key];
  let specs: readonly WindowSpec[];
  let basis: ReportWindowBasis;
  if (input.version !== undefined && input.version.windows.length > 0) {
    specs = input.version.windows;
    basis = "plan";
  } else if (input.hasProviderSnapshot) {
    specs = [
      { key: "rolling", kind: "fixed", lengthMs: 5 * 3600_000, anchorMs: resetsOf("rolling") ?? input.nowMs, capPercent: 20 },
      { key: "weekly", kind: "fixed", lengthMs: 7 * 24 * 3600_000, anchorMs: resetsOf("weekly") ?? mondayAnchorMs(input.nowMs), capPercent: 50 },
      { key: "monthly", kind: "calendarMonthly", anchorMs: resetsOf("monthly") ?? input.nowMs, capPercent: 100 },
    ];
    basis = "derived_from_provider_resetsAt";
  } else {
    specs = [{ key: "monthly", kind: "calendarMonthly", anchorMs: input.nowMs, capPercent: 100 }];
    basis = "all_history_no_plan";
  }
  // Rolling grid anchored at the provider's actual rolling reset
  // when known (plan-set time is not a provider window boundary).
  const rollingReset = resetsOf("rolling");
  if (rollingReset !== undefined) {
    specs = specs.map((s) =>
      s.key === "rolling" ? { ...s, anchorMs: rollingReset } : s,
    );
  }
  return { specs, basis };
}
