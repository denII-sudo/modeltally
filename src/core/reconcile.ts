// Reconciliation against provider usage, at account scope.
// Computed shares are derived from stored costs (native units) via
// catalog denominators; provider percents come from /usage. Coverage
// names which devices' data are included — an incomplete local sum is
// labelled, never presented as drift. All percents are scaled by 1e6
// (100% = 100_000_000). Tolerance is ±2 percentage points.

import type { DeviceId } from "../domain/identity.js";
import {
  planVersionAt,
  planVersionKind,
  type EntitlementKind,
  type Plan,
  type PlanVersion,
} from "../domain/plans.js";
import { catalogProviderIdFor, policyForProvider } from "./policy.js";

/** Provider window usage as normalized by usage adapters (e.g. Go /usage). */
export interface ProviderWindowUsage {
  readonly key: string;
  readonly status: string;
  readonly percent: number;
  readonly resetsAtMs?: number;
}

export interface ProviderUsageSnapshot {
  readonly capturedAtMs: number;
  readonly windows: readonly ProviderWindowUsage[];
}

/**
 * One floored provider percent, represented once (plugin design
 * §6.1): provider percents are floored integers upstream, so the
 * true used value lies in `[lower, upperExclusive)` percentage
 * points. For non-integer percents (the parser accepts them) the
 * interval degenerates to the point value. `remainingBoundScaled`
 * is the optimistic remaining bound `100% − percent` — an upper
 * bound on what remains, never an exact remainder.
 */
export interface FlooredPercent {
  readonly percent: number;
  readonly lowerScaled: bigint;
  readonly upperExclusiveScaled: bigint;
  readonly remainingBoundScaled: bigint;
}

/** Scaled (1e6) upper bound on remaining percent: `100% − percent`. */
export type RemainingBound = bigint;

export const FULL_PERCENT_SCALED_VALUE = 100_000_000n;

export function percentFloorScaled(percent: number): bigint {
  const scale = Number(PERCENT_SCALE);
  const scaled = Math.round(percent * scale);
  // Compare before accepting an upward-rounded value; this also keeps
  // exact scaled inputs whose multiplication lands slightly below an integer.
  return BigInt(scaled / scale > percent ? scaled - 1 : scaled);
}

export function flooredPercentOf(percent: number): FlooredPercent {
  // Round used down, so rounding cannot understate the remaining upper bound.
  const lowerScaled = percentFloorScaled(percent);
  const clampedLower =
    lowerScaled < 0n ? 0n : lowerScaled > FULL_PERCENT_SCALED_VALUE ? FULL_PERCENT_SCALED_VALUE : lowerScaled;
  return {
    percent,
    lowerScaled: clampedLower,
    upperExclusiveScaled: Number.isInteger(percent)
      ? clampedLower + PERCENT_SCALE
      : clampedLower,
    remainingBoundScaled: FULL_PERCENT_SCALED_VALUE - clampedLower,
  };
}
import {
  quotaSharePercentScaled,
  exactScaledToUsdMicrosRounded,
  priceMessage,
  hasExplicitZeroFactorAt,
  summarizeUnknownLines,
  type UnknownTokenLine,
  type UnknownTokenSummary,
} from "./pricing.js";
import type { TokenCount } from "../domain/tokens.js";
import type { CatalogSnapshot } from "./catalog.js";
import { resolveCatalogModel, snapshotInEffectAt } from "./catalog.js";

export const PERCENT_SCALE = 1_000_000n;
export const TOLERANCE_PERCENT_SCALED = 2n * PERCENT_SCALE;

export interface Coverage {
  readonly devicesIncluded: readonly DeviceId[];
  readonly complete: boolean;
}

export interface ModelShareRow {
  readonly providerId: string;
  readonly modelId: string;
  readonly computedSharePercentScaled: bigint;
  readonly providerSharePercentScaled?: bigint;
  readonly diffPercentScaled?: bigint;
  readonly withinTolerance?: boolean;
  /** True when coverage is incomplete: comparison is provisional, no tolerance verdict. */
  readonly provisional?: boolean;
}

export interface WindowReconcileRow {
  readonly windowKey: string;
  /** Absent when this window was not computed (never fabricated as 0). */
  readonly computedPercentScaled?: bigint;
  readonly providerPercentScaled?: bigint;
  /** Provider percents are floored integers upstream: true value in [lower, upper). */
  readonly providerPercentLowerScaled?: bigint;
  readonly providerPercentUpperExclusiveScaled?: bigint;
  readonly diffPercentScaled?: bigint;
  readonly withinTolerance?: boolean;
  readonly provisional?: boolean;
  readonly coverage: Coverage;
}

function absBigint(v: bigint): bigint {
  return v < 0n ? -v : v;
}

interface ShareFactBase {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly snapshotId?: string;
  readonly pricingBasis?: string;
  readonly planVersionId?: string;
  /** Message time; enables report-time plan attribution fallback. */
  readonly timestampMs?: number;
}

/**
 * Discriminated share fact (design §7.1): total-summing code must
 * narrow to the full variant before reading `exactScaledUsd`.
 * Absent `completeness` in synthetic literals reads as full.
 */
export type ShareFact = ShareFactBase & (
  | {
      readonly completeness?: "full";
      readonly exactScaledUsd: bigint;
      readonly unknownLines?: readonly [];
    }
  | {
      readonly completeness: "partial";
      readonly knownExactScaledUsd: bigint;
      readonly unknownLines?: readonly UnknownTokenLine[];
    }
);

export function isPartialShareFact(fact: ShareFact): boolean {
  return fact.completeness === "partial";
}

/**
 * True when this provider's requests are billed by the Go
 * subscription. Quota is Go-scoped: a fact from any other billing
 * provider is spend-only, whatever catalog priced it. Configured
 * aliases are honoured because the policy registry resolves them.
 */
export function isGoBilledProvider(providerId: string | undefined): boolean {
  return providerId !== undefined && policyForProvider(providerId).sourceKind === "go";
}

/** Exact total of a full fact; undefined for partial facts. */
export function fullShareExactScaledUsd(fact: ShareFact): bigint | undefined {
  return fact.completeness === "partial" ? undefined : fact.exactScaledUsd;
}

/**
 * Attributed plan version for a fact. The stamp recorded at pricing
 * time wins; when it is absent (fact priced before any plan was
 * recorded), attribution is resolved at report time from the
 * fact's timestamp and provider — recording a backdated episode
 * then covers already-priced history in reports without rewriting
 * immutable cost rows.
 */
function planVersionForFact(
  fact: ShareFact,
  plans: readonly Plan[] | undefined,
): PlanVersion | undefined {
  if (plans === undefined) return undefined;
  if (fact.planVersionId !== undefined) {
    for (const plan of plans) {
      for (const version of plan.versions) {
        if (version.id === fact.planVersionId) return version;
      }
    }
  }
  if (fact.timestampMs !== undefined && fact.providerId !== undefined) {
    let best: PlanVersion | undefined;
    for (const plan of plans) {
      if (plan.providerId !== fact.providerId) continue;
      const v = planVersionAt(plan, fact.timestampMs);
      if (
        v !== undefined &&
        (best === undefined ||
          v.effectiveFromMs > best.effectiveFromMs ||
          (v.effectiveFromMs === best.effectiveFromMs && v.version > best.version))
      ) {
        best = v;
      }
    }
    return best;
  }
  return undefined;
}

/**
 * Quota share of one fact against an explicit denominator. Same
 * guards as factQuotaShareScaled: fallback estimates never feed
 * quota, and only facts priced from their own Go-source snapshot
 * carry a share. The denominator itself is the caller's resolution
 * (own era, or a labelled counterfactual era for comparison).
 */
function shareWithDenominator(
  fact: ShareFact,
  snapshots: readonly CatalogSnapshot[],
  denominatorUsdMicros: bigint | undefined,
): bigint | undefined {
  // Partial known sums never enter quota (design §6).
  if (fact.completeness === "partial") return undefined;
  if (fact.pricingBasis === "fallback_assumption") return undefined;
  // Quota is Go-scoped: another billing provider's fact never carries
  // a share, even against an explicit Go-era denominator.
  if (!isGoBilledProvider(fact.providerId)) return undefined;
  const snapshot = snapshots.find((s) => s.id === fact.snapshotId);
  if (snapshot === undefined || snapshot.sourceKind !== "go") return undefined;
  if (denominatorUsdMicros === undefined || denominatorUsdMicros <= 0n) {
    return undefined;
  }
  return quotaSharePercentScaled(fact.exactScaledUsd, denominatorUsdMicros);
}

/**
 * Fact denominator resolution, shared by quota shares (here) and
 * read-only presentations (forms plan denominators): ONE rule set,
 * never two copies. `excluded` facts never enter quota at all (no
 * share, no row); `missing` facts are quota-relevant but no usable
 * denominator was applied. A recorded episode override always wins
 * over the catalog — including when it is unusable (0): falling
 * through to the catalog then would display a denominator the
 * share never used.
 */
export type FactDenominatorResolution =
  | {
      readonly kind: "excluded";
      readonly tierKey: string;
      readonly version?: PlanVersion;
    }
  | {
      readonly kind: "missing";
      readonly tierKey: string;
      readonly version?: PlanVersion;
      readonly snapshot?: CatalogSnapshot;
    }
  | {
      readonly kind: "episode_override";
      readonly tierKey: string;
      readonly version: PlanVersion;
      readonly snapshot: CatalogSnapshot;
      readonly denominatorUsdMicros: bigint;
    }
  | {
      readonly kind: "catalog_snapshot";
      readonly tierKey: string;
      readonly version?: PlanVersion;
      readonly snapshot: CatalogSnapshot;
      readonly denominatorUsdMicros: bigint;
    };

export function resolveFactDenominator(
  fact: ShareFact,
  snapshots: readonly CatalogSnapshot[],
  tierKey: string,
  plans?: readonly Plan[],
): FactDenominatorResolution {
  const version = planVersionForFact(fact, plans);
  const resolvedTier = version?.tierKey ?? tierKey;
  // Partial known sums and fallback estimates never enter quota,
  // whatever snapshot priced them.
  if (fact.completeness === "partial") {
    return { kind: "excluded", tierKey: resolvedTier, version };
  }
  if (fact.providerId === undefined || fact.modelId === undefined) {
    return { kind: "excluded", tierKey: resolvedTier, version };
  }
  if (fact.pricingBasis === "fallback_assumption") {
    return { kind: "excluded", tierKey: resolvedTier, version };
  }
  // Only Go-billed facts can consume Go quota. A model served by
  // another billing provider is spend-only even when a Go snapshot (or
  // a Go plan denominator override) happens to price it.
  if (!isGoBilledProvider(fact.providerId)) {
    return { kind: "excluded", tierKey: resolvedTier, version };
  }
  // No silent snapshot substitution: the fact's own snapshot must be
  // present, and only Go-source facts carry quota denominators.
  const snapshot = snapshots.find((s) => s.id === fact.snapshotId);
  if (snapshot === undefined || snapshot.sourceKind !== "go") {
    return {
      kind: "missing", tierKey: resolvedTier, version,
      ...(snapshot !== undefined ? { snapshot } : {}),
    };
  }
  // Denominator resolution: the attributed episode's operator-recorded
  // denominator for this model wins (trial tiers the catalog does not
  // publish); otherwise the catalog denominator for the episode tier.
  const override =
    version?.denominatorsByModelUsdMicros?.[fact.modelId as string];
  if (override !== undefined) {
    return override > 0n && version !== undefined
      ? {
          kind: "episode_override", tierKey: resolvedTier, version,
          snapshot, denominatorUsdMicros: override,
        }
      : { kind: "missing", tierKey: resolvedTier, version, snapshot };
  }
  const model = resolveCatalogModel(
    snapshot,
    catalogProviderIdFor(fact.providerId),
    fact.modelId,
  );
  const usage = model?.goMonthlyUsageUsdMicros?.[resolvedTier];
  return usage !== undefined && usage > 0n
    ? {
        kind: "catalog_snapshot", tierKey: resolvedTier, version,
        snapshot, denominatorUsdMicros: usage,
      }
    : { kind: "missing", tierKey: resolvedTier, version, snapshot };
}

/** Monthly-allowance share (percent scaled by 1e6) of one priced fact. */
export function factQuotaShareScaled(
  fact: ShareFact,
  snapshots: readonly CatalogSnapshot[],
  tierKey: string,
  plans?: readonly Plan[],
): bigint | undefined {
  // Partial known sums never enter quota (narrows exactScaledUsd).
  if (fact.completeness === "partial") return undefined;
  const resolution = resolveFactDenominator(fact, snapshots, tierKey, plans);
  if (resolution.kind !== "episode_override" &&
      resolution.kind !== "catalog_snapshot") {
    return undefined;
  }
  return quotaSharePercentScaled(
    fact.exactScaledUsd, resolution.denominatorUsdMicros,
  );
}

/**
 * Converts a monthly-allowance share to the percent of a capped window
 * consumed (window cap is `capPercent` of the monthly allowance).
 * Percent scaled by 1e6 throughout.
 */
export function windowPercentFromMonthlyShare(
  monthlySharePercentScaled: bigint,
  capPercent: number,
): bigint {
  const capScaled = BigInt(Math.round(capPercent * 1_000_000));
  if (capScaled <= 0n) throw new RangeError("reconcile: capPercent must be positive");
  // Round UP: any positive usage must never become 0% used (that would
  // overstate the remaining quota). Exact divisions are unchanged.
  const numerator = monthlySharePercentScaled * 100_000_000n;
  return numerator === 0n ? 0n : (numerator + capScaled - 1n) / capScaled;
}

/** Per-model computed quota shares from priced facts in a window. */
export function computedModelShares(input: {
  readonly facts: ReadonlyArray<ShareFact>;
  readonly snapshots: readonly CatalogSnapshot[];
  readonly tierKey: string;
  readonly plans?: readonly Plan[];
}): ModelShareRow[] {
  const byModel = new Map<string, bigint>();
  for (const fact of input.facts) {
    // A zero-cost fact consumes no quota: it is not a contributor.
    if (fact.completeness !== "partial" && fact.exactScaledUsd === 0n) continue;
    const share = factQuotaShareScaled(fact, input.snapshots, input.tierKey, input.plans);
    if (share === undefined) continue;
    const key = `${fact.providerId}\u0000${fact.modelId}`;
    byModel.set(key, (byModel.get(key) ?? 0n) + share);
  }
  const rows: ModelShareRow[] = [];
  for (const [key, share] of byModel) {
    const [providerId, modelId] = key.split("\u0000");
    rows.push({
      providerId: providerId as string,
      modelId: modelId as string,
      computedSharePercentScaled: share,
    });
  }
  rows.sort((a, b) => (a.computedSharePercentScaled > b.computedSharePercentScaled ? -1 : 1));
  return rows;
}

/**
 * Compares computed per-model shares with a provider per-model
 * breakdown (percent scaled by 1e6). Used by golden/synthetic checks
 * and any future provider that publishes per-model usage.
 */
export function reconcileModelShares(input: {
  readonly computed: readonly ModelShareRow[];
  readonly providerByModel: ReadonlyMap<string, bigint>;
  readonly coverage: Coverage;
}): ModelShareRow[] {
  return input.computed.map((row) => {
    const provider = input.providerByModel.get(`${row.providerId}\u0000${row.modelId}`);
    if (provider === undefined) return row;
    const diff = row.computedSharePercentScaled - provider;
    if (!input.coverage.complete) {
      // Incomplete coverage can never prove drift within tolerance.
      return {
        ...row,
        providerSharePercentScaled: provider,
        diffPercentScaled: diff,
        provisional: true,
      };
    }
    return {
      ...row,
      providerSharePercentScaled: provider,
      diffPercentScaled: diff,
      withinTolerance: absBigint(diff) <= TOLERANCE_PERCENT_SCALED,
    };
  });
}

/**
 * Compares computed window percents (account scope) with /usage
 * windows. Window keys map directly: rolling/weekly/monthly.
 */
export function reconcileWindows(input: {
  readonly computedByWindow: Readonly<Record<string, bigint>>;
  readonly provider: ProviderUsageSnapshot;
  readonly coverage: Coverage;
}): WindowReconcileRow[] {
  const rows: WindowReconcileRow[] = [];
  for (const window of input.provider.windows) {
    const providerScaled = BigInt(Math.round(window.percent * 1_000_000));
    // Go /usage percents are floored integers upstream: the true
    // value lies in [percent, percent+1) percentage points.
    const floored = flooredPercentOf(window.percent);
    const intervalFields = Number.isInteger(window.percent)
      ? {
          providerPercentLowerScaled: floored.lowerScaled,
          providerPercentUpperExclusiveScaled: floored.upperExclusiveScaled,
        }
      : {};
    if (!(window.key in input.computedByWindow)) {
      // Not computed: report provider-only, never a fabricated zero.
      rows.push({
        windowKey: window.key,
        providerPercentScaled: providerScaled,
        ...intervalFields,
        coverage: input.coverage,
      });
      continue;
    }
    const computed = input.computedByWindow[window.key] as bigint;
    const diff = computed - providerScaled;
    if (!input.coverage.complete) {
      rows.push({
        windowKey: window.key,
        computedPercentScaled: computed,
        providerPercentScaled: providerScaled,
        ...intervalFields,
        diffPercentScaled: diff,
        provisional: true,
        coverage: input.coverage,
      });
      continue;
    }
    rows.push({
      windowKey: window.key,
      computedPercentScaled: computed,
      providerPercentScaled: providerScaled,
      ...intervalFields,
      diffPercentScaled: diff,
      withinTolerance: absBigint(diff) <= TOLERANCE_PERCENT_SCALED,
      coverage: input.coverage,
    });
  }
  return rows;
}

/** Facts excluded from quota shares (no denominator / fallback / missing snapshot). */
export function countExcludedFromQuota(
  facts: readonly ShareFact[],
  snapshots: readonly CatalogSnapshot[],
  tierKey: string,
  plans?: readonly Plan[],
): number {
  let excluded = 0;
  for (const fact of facts) {
    if (factQuotaShareScaled(fact, snapshots, tierKey, plans) === undefined) excluded++;
  }
  return excluded;
}

/** Total computed monthly share (sum of per-model shares), percent scaled. */
export function totalComputedShare(rows: readonly ModelShareRow[]): bigint {
  let total = 0n;
  for (const row of rows) total += row.computedSharePercentScaled;
  return total;
}

/** A priced fact with the timestamps/devices era comparison needs. */
export type EraFact = ShareFact & {
  readonly timestampMs: number;
  readonly deviceId?: string;
};

export interface PlanEraRow {
  readonly providerId: string;
  readonly modelId: string;
  /** Episode kind of the attributed plan version; "unknown" when unattributed. */
  readonly kind: EntitlementKind | "unknown";
  readonly planVersionId?: string;
  readonly tierKey?: string;
  /** Subscription price/month of the era, native micros (0 for free periods). */
  readonly monthlyPriceUsdMicros?: bigint;
  readonly effectiveFromMs?: number;
  readonly effectiveToMs?: number;
  readonly facts: number;
  readonly firstFactMs: number;
  readonly lastFactMs: number;
  readonly devicesIncluded: readonly string[];
  /** List-price USD equivalent of the era's facts, rounded only here at presentation. */
  readonly listUsdMicrosRounded: bigint;
  /** Portion of the above from retroactive/fallback estimates (labelled estimate, not actual spend). */
  readonly estimatedListUsdMicrosRounded?: bigint;
  /** Share under the era's own denominator resolution; absent when no fact carries one. */
  readonly quotaSharePercentScaled?: bigint;
  readonly quotaFactsExcluded: number;
  /** Partial facts in this group (excluded from every total/quota above). */
  readonly partialFacts?: number;
  /** Known-lines sum of partial facts, rounded at presentation. Never
   * added to `listUsdMicrosRounded`. */
  readonly partialKnownListUsdMicrosRounded?: bigint;
  readonly quotaFactsExcludedPartial?: number;
  readonly unknownTokens?: readonly UnknownTokenSummary[];
  /**
   * Labelled counterfactual: the same facts priced against the
   * opposite era's denominator (latest paid era for a free group and
   * vice versa). This is an explicit assumption for comparison,
   * never a stored fact and never fed back into quota totals.
   */
  readonly counterfactual?: {
    readonly kind: EntitlementKind;
    readonly tierKey: string;
    readonly sharePercentScaled?: bigint;
    readonly factsExcluded: number;
  };
}

interface EraDescriptor {
  readonly providerId: string;
  readonly version: PlanVersion;
}

/**
 * Splits priced facts into entitlement eras per (provider, model) so
 * limit consumption in a free period can be compared with the paid
 * subscription era: each group carries its own-era quota share, the
 * list-USD equivalent, the era price/month, and a counterfactual
 * share of the same facts under the opposite era's denominator.
 * Facts without provider/model (zero-usage rows) are skipped — they
 * carry no limit consumption to compare.
 */
export function comparePlanEras(input: {
  readonly facts: readonly EraFact[];
  readonly snapshots: readonly CatalogSnapshot[];
  readonly tierKey: string;
  readonly plans?: readonly Plan[];
  readonly providerId?: string;
}): PlanEraRow[] {
  const plans = input.plans ?? [];
  const erasByProvider = new Map<string, EraDescriptor[]>();
  for (const plan of plans) {
    for (const version of plan.versions) {
      const list = erasByProvider.get(plan.providerId) ?? [];
      list.push({ providerId: plan.providerId, version });
      erasByProvider.set(plan.providerId, list);
    }
  }
  const counterpartFor = (
    providerId: string,
    kind: EntitlementKind | "unknown",
  ): EraDescriptor | undefined => {
    if (kind === "unknown") return undefined;
    const wanted: EntitlementKind = kind === "free_period" ? "subscription" : "free_period";
    const candidates = (erasByProvider.get(providerId) ?? [])
      .filter((e) => planVersionKind(e.version) === wanted)
      .sort(
        (a, b) =>
          b.version.effectiveFromMs - a.version.effectiveFromMs ||
          b.version.version - a.version.version,
      );
    return candidates[0];
  };

  interface Group {
    providerId: string;
    modelId: string;
    version: PlanVersion | undefined;
    facts: EraFact[];
  }
  const groups = new Map<string, Group>();
  for (const fact of input.facts) {
    if (fact.providerId === undefined || fact.modelId === undefined) continue;
    if (input.providerId !== undefined && fact.providerId !== input.providerId) continue;
    // Stored pricing-time stamp wins; otherwise report-time
    // resolution by timestamp+provider (backdated episodes recorded
    // after pricing still cover already-priced facts in reports).
    const version = planVersionForFact(fact, plans);
    const key = `${fact.providerId}\u0000${fact.modelId}\u0000${version?.id ?? ""}`;
    const g = groups.get(key) ?? {
      providerId: fact.providerId,
      modelId: fact.modelId,
      version,
      facts: [],
    };
    g.facts.push(fact);
    groups.set(key, g);
  }

  const rows: PlanEraRow[] = [];
  for (const g of groups.values()) {
    const kind: EntitlementKind | "unknown" =
      g.version !== undefined ? planVersionKind(g.version) : "unknown";
    let exactTotal = 0n;
    let exactEstimated = 0n;
    let partialKnownExact = 0n;
    let partialFacts = 0;
    let partialExcluded = 0;
    let shareTotal = 0n;
    let shareFacts = 0;
    let excluded = 0;
    for (const fact of g.facts) {
      const fullExact = fullShareExactScaledUsd(fact);
      if (fullExact !== undefined) {
        exactTotal += fullExact;
        if (
          fact.pricingBasis === "retroactive_estimate" ||
          fact.pricingBasis === "fallback_assumption"
        ) {
          exactEstimated += fullExact;
        }
      } else if (fact.completeness === "partial") {
        partialFacts++;
        partialKnownExact += fact.knownExactScaledUsd;
      }
      const share = factQuotaShareScaled(fact, input.snapshots, input.tierKey, plans);
      if (share === undefined) {
        excluded++;
        if (fact.completeness === "partial") partialExcluded++;
      } else {
        shareTotal += share;
        shareFacts++;
      }
    }
    const counterpart = counterpartFor(g.providerId, kind);
    let counterfactual: PlanEraRow["counterfactual"];
    if (counterpart !== undefined) {
      let cfTotal = 0n;
      let cfFacts = 0;
      let cfExcluded = 0;
      for (const fact of g.facts) {
        const snapshot = input.snapshots.find((s) => s.id === fact.snapshotId);
        const model =
          snapshot !== undefined
            ? resolveCatalogModel(
                snapshot,
                catalogProviderIdFor(g.providerId),
                g.modelId,
              )
            : undefined;
        const denominator =
          counterpart.version.denominatorsByModelUsdMicros?.[g.modelId] ??
          model?.goMonthlyUsageUsdMicros?.[counterpart.version.tierKey];
        const share = shareWithDenominator(fact, input.snapshots, denominator);
        if (share === undefined) cfExcluded++;
        else {
          cfTotal += share;
          cfFacts++;
        }
      }
      counterfactual = {
        kind: planVersionKind(counterpart.version),
        tierKey: counterpart.version.tierKey,
        ...(cfFacts > 0 ? { sharePercentScaled: cfTotal } : {}),
        factsExcluded: cfExcluded,
      };
    }
    rows.push({
      providerId: g.providerId,
      modelId: g.modelId,
      kind,
      ...(g.version !== undefined
        ? {
            planVersionId: g.version.id,
            tierKey: g.version.tierKey,
            monthlyPriceUsdMicros: g.version.monthlyPriceUsdMicros,
            effectiveFromMs: g.version.effectiveFromMs,
            ...(g.version.effectiveToMs !== undefined
              ? { effectiveToMs: g.version.effectiveToMs }
              : {}),
          }
        : {}),
      facts: g.facts.length,
      firstFactMs: g.facts.reduce(
        (acc, f) => Math.min(acc, f.timestampMs),
        Number.POSITIVE_INFINITY,
      ),
      lastFactMs: g.facts.reduce(
        (acc, f) => Math.max(acc, f.timestampMs),
        Number.NEGATIVE_INFINITY,
      ),
      devicesIncluded: [...new Set(g.facts.map((f) => f.deviceId ?? ""))].filter(
        (d) => d !== "",
      ).sort(),
      listUsdMicrosRounded: exactScaledToUsdMicrosRounded(exactTotal),
      ...(exactEstimated !== 0n
        ? { estimatedListUsdMicrosRounded: exactScaledToUsdMicrosRounded(exactEstimated) }
        : {}),
      ...(shareFacts > 0 ? { quotaSharePercentScaled: shareTotal } : {}),
      quotaFactsExcluded: excluded,
      ...(partialFacts > 0
        ? {
            partialFacts,
            partialKnownListUsdMicrosRounded: exactScaledToUsdMicrosRounded(partialKnownExact),
            quotaFactsExcludedPartial: partialExcluded,
            unknownTokens: summarizeUnknownLines(g.facts),
          }
        : {}),
      ...(counterfactual !== undefined ? { counterfactual } : {}),
    });
  }
  rows.sort(
    (a, b) =>
      a.providerId.localeCompare(b.providerId) ||
      a.modelId.localeCompare(b.modelId) ||
      (a.effectiveFromMs ?? Number.MAX_SAFE_INTEGER) -
        (b.effectiveFromMs ?? Number.MAX_SAFE_INTEGER) ||
      a.kind.localeCompare(b.kind),
  );
  return rows;
}

/** A priced fact plus its canonical token counts (model-era comparison). */
export type ModelEraFact = EraFact & {
  readonly tokens: readonly {
    readonly kind: string;
    readonly unit: string;
    readonly count: bigint;
  }[];
};

export type ModelEraKind = "free" | "paid" | "unknown";

export interface ModelEraRow {
  readonly providerId: string;
  readonly modelId: string;
  /**
   * Catalog pricing era of the model's snapshot at fact time:
   * "free" when a supported zero time factor applies; "paid" when
   * a rate is positive; "unknown" when rates are missing or all zero.
   * Zero rates alone do not prove that the entire catalog is complete.
   */
  readonly era: ModelEraKind;
  readonly snapshotIds: readonly string[];
  readonly snapshotFetchedAtMs: readonly number[];
  readonly facts: number;
  readonly zeroUsageFacts: number;
  readonly firstFactMs: number;
  readonly lastFactMs: number;
  readonly tokens: readonly { kind: string; unit: string; count: bigint }[];
  /**
   * List-USD spend from at-time priced facts only (0 while the
   * model is free). Absent when the era has no at-time facts.
   */
  readonly actualListUsdMicrosRounded?: bigint;
  /**
   * List-USD of retroactive/fallback-estimated facts, reported
   * separately so an estimate is never presented as actual spend.
   */
  readonly estimatedListUsdMicrosRounded?: bigint;
  /**
   * Free era only: what the same tokens would have cost at the
   * latest paid snapshot's base rates (no time/date multipliers) —
   * a labelled counterfactual estimate, never stored spend.
   */
  readonly counterfactualUsdMicrosRounded?: bigint;
  readonly counterfactualExcludedFacts: number;
  /** Partial facts in this group (excluded from actual/estimated above). */
  readonly partialFacts?: number;
  /** At-time partial facts' known-lines sums, rounded at presentation. */
  readonly partialActualListUsdMicrosRounded?: bigint;
  /** Retroactive/fallback partial facts' known-lines sums. */
  readonly partialEstimatedListUsdMicrosRounded?: bigint;
  readonly unknownTokens?: readonly UnknownTokenSummary[];
}

/**
 * Era of one fact resolved against its own pricing snapshot:
 * An explicit zero time factor establishes a free era. All-zero
 * retained rates alone cannot: an unsupported dimension may have
 * been discarded before or after snapshot storage. Otherwise a
 * positive rate indicates paid. Snapshot selection in pricing
 * already pinned the fact to its era's snapshot, so grouping by
 * resolved era does not borrow terms across eras.
 */
function modelEraKindOf(
  fact: ModelEraFact,
  snapshots: readonly CatalogSnapshot[],
): ModelEraKind {
  if (fact.providerId === undefined || fact.modelId === undefined) {
    return "unknown";
  }
  // Cross-source fallback pricing says nothing about this model's
  // own free/paid era. Retroactive estimates were priced by the
  // newest snapshot overall, so their era is the one in effect at
  // the message's own timestamp, not their pricing snapshot's era.
  if (fact.pricingBasis === "fallback_assumption") return "unknown";
  let snapshot: CatalogSnapshot | undefined;
  if (fact.pricingBasis === "retroactive_estimate") {
    const policy = policyForProvider(fact.providerId);
    snapshot = snapshotInEffectAt(
      snapshots.filter((s) => s.sourceKind === policy.sourceKind),
      fact.timestampMs,
    );
  } else {
    snapshot = snapshots.find((s) => s.id === fact.snapshotId);
  }
  if (snapshot === undefined) {
    return "unknown";
  }
  const model = resolveCatalogModel(
    snapshot,
    catalogProviderIdFor(fact.providerId),
    fact.modelId,
  );
  if (model === undefined || model.rates.length === 0) return "unknown";
  // Explicit zero factor first: it is published evidence of a free
  // period even when every retained rate is also zero.
  if (hasExplicitZeroFactorAt(model, fact.timestampMs)) return "free";
  if (model.rates.every((r) => r.usdMicrosPerMillionTokens === 0n)) return "unknown";
  return "paid";
}

/**
 * Compares a model's free launch era with its paid era: same model,
 * grouped by the catalog era that priced each fact. Token totals
 * are the consumption metric (a free era's quota share is
 * structurally 0 and says nothing); the free era also carries a
 * counterfactual would-be spend at the latest paid snapshot's base
 * rates. Only priced facts are covered — usage that priced unknown
 * during a free era stays in the unpriced counts, never invented.
 */
export function compareModelEras(input: {
  readonly facts: readonly ModelEraFact[];
  readonly snapshots: readonly CatalogSnapshot[];
  readonly providerId?: string;
}): ModelEraRow[] {
  interface Group {
    providerId: string;
    modelId: string;
    era: ModelEraKind;
    snapshotIds: Set<string>;
    fetchedAt: Map<string, number>;
    facts: ModelEraFact[];
  }
  const groups = new Map<string, Group>();
  const paidSnapshotFor = (providerId: string, modelId: string) => {
    const policy = policyForProvider(providerId);
    const candidates = [...input.snapshots]
      .filter((s) => s.sourceKind === policy.sourceKind)
      .sort((a, b) => b.fetchedAtMs - a.fetchedAtMs);
    for (const snap of candidates) {
      const model = resolveCatalogModel(snap, policy.catalogProviderId, modelId);
      if (model !== undefined && model.rates.some((r) => r.usdMicrosPerMillionTokens > 0n)) {
        return snap;
      }
    }
    return undefined;
  };

  for (const fact of input.facts) {
    if (fact.providerId === undefined || fact.modelId === undefined) continue;
    if (input.providerId !== undefined && fact.providerId !== input.providerId) continue;
    const era = modelEraKindOf(fact, input.snapshots);
    const key = `${fact.providerId}\u0000${fact.modelId}\u0000${era}`;
    const g = groups.get(key) ?? {
      providerId: fact.providerId,
      modelId: fact.modelId,
      era,
      snapshotIds: new Set<string>(),
      fetchedAt: new Map<string, number>(),
      facts: [],
    };
    g.facts.push(fact);
    if (fact.snapshotId !== undefined) {
      g.snapshotIds.add(fact.snapshotId);
      const snap = input.snapshots.find((s) => s.id === fact.snapshotId);
      if (snap !== undefined) g.fetchedAt.set(fact.snapshotId, snap.fetchedAtMs);
    }
    groups.set(key, g);
  }

  const rows: ModelEraRow[] = [];
  for (const g of groups.values()) {
    const tokenTotals = new Map<string, { kind: string; unit: string; count: bigint }>();
    let exactActual = 0n;
    let exactEstimated = 0n;
    let actualFacts = 0;
    let zeroUsageFacts = 0;
    let partialFacts = 0;
    let partialActualExact = 0n;
    let partialActualFacts = 0;
    let partialEstimatedExact = 0n;
    let partialEstimatedFacts = 0;
    for (const fact of g.facts) {
      const isEstimatedBasis =
        fact.pricingBasis === "retroactive_estimate" ||
        fact.pricingBasis === "fallback_assumption";
      const fullExact = fullShareExactScaledUsd(fact);
      if (fullExact !== undefined) {
        if (isEstimatedBasis) {
          exactEstimated += fullExact;
        } else {
          exactActual += fullExact;
          actualFacts++;
        }
      } else if (fact.completeness === "partial") {
        partialFacts++;
        if (isEstimatedBasis) {
          partialEstimatedExact += fact.knownExactScaledUsd;
          partialEstimatedFacts++;
        } else {
          partialActualExact += fact.knownExactScaledUsd;
          partialActualFacts++;
        }
      }
      if (fact.tokens.length === 0) zeroUsageFacts++;
      for (const t of fact.tokens) {
        const tk = `${t.kind}\u0000${t.unit}`;
        const cur = tokenTotals.get(tk) ?? { kind: t.kind, unit: t.unit, count: 0n };
        cur.count += t.count;
        tokenTotals.set(tk, cur);
      }
    }
    let counterfactualUsdMicrosRounded: bigint | undefined;
    let counterfactualExcludedFacts = 0;
    if (g.era === "free") {
      const paidSnap = paidSnapshotFor(g.providerId, g.modelId);
      if (paidSnap !== undefined) {
        const policy = policyForProvider(g.providerId);
        let cfExact = 0n;
        let cfPriced = 0;
        for (const fact of g.facts) {
          if (fact.tokens.length === 0) continue;
          const result = priceMessage({
            counts: fact.tokens as unknown as readonly TokenCount[],
            timestampMs: paidSnap.fetchedAtMs,
            providerId: g.providerId,
            modelId: g.modelId,
            snapshots: [paidSnap],
            options: {
              reasoningUsesOutputRate: policy.reasoningUsesOutputRate,
              reasoningStatus: policy.reasoningStatus,
              applyTimeMultipliers: false,
              catalogProviderId: policy.catalogProviderId,
              contextTierDefinition: policy.contextTierDefinition,
            },
          });
          if (result.status === "priced") {
            cfExact += result.exactScaledUsd;
            cfPriced++;
          } else {
            counterfactualExcludedFacts++;
          }
        }
        if (cfPriced > 0) {
          counterfactualUsdMicrosRounded =
            exactScaledToUsdMicrosRounded(cfExact);
        }
      }
    }
    rows.push({
      providerId: g.providerId,
      modelId: g.modelId,
      era: g.era,
      snapshotIds: [...g.snapshotIds].sort(),
      snapshotFetchedAtMs: [...g.fetchedAt.values()].sort((a, b) => a - b),
      facts: g.facts.length,
      zeroUsageFacts,
      firstFactMs: g.facts.reduce(
        (acc, f) => Math.min(acc, f.timestampMs),
        Number.POSITIVE_INFINITY,
      ),
      lastFactMs: g.facts.reduce(
        (acc, f) => Math.max(acc, f.timestampMs),
        Number.NEGATIVE_INFINITY,
      ),
      tokens: [...tokenTotals.values()].sort(
        (a, b) => a.kind.localeCompare(b.kind) || a.unit.localeCompare(b.unit),
      ),
      ...(actualFacts > 0
        ? { actualListUsdMicrosRounded: exactScaledToUsdMicrosRounded(exactActual) }
        : {}),
      ...(exactEstimated !== 0n
        ? { estimatedListUsdMicrosRounded: exactScaledToUsdMicrosRounded(exactEstimated) }
        : {}),
      ...(counterfactualUsdMicrosRounded !== undefined
        ? { counterfactualUsdMicrosRounded }
        : {}),
      counterfactualExcludedFacts,
      ...(partialFacts > 0
        ? {
            partialFacts,
            ...(partialActualFacts > 0
              ? { partialActualListUsdMicrosRounded: exactScaledToUsdMicrosRounded(partialActualExact) }
              : {}),
            ...(partialEstimatedFacts > 0
              ? {
                  partialEstimatedListUsdMicrosRounded:
                    exactScaledToUsdMicrosRounded(partialEstimatedExact),
                }
              : {}),
            unknownTokens: summarizeUnknownLines(g.facts),
          }
        : {}),
    });
  }
  rows.sort(
    (a, b) =>
      a.providerId.localeCompare(b.providerId) ||
      a.modelId.localeCompare(b.modelId) ||
      a.firstFactMs - b.firstFactMs,
  );
  return rows;
}

export { exactScaledToUsdMicrosRounded };
