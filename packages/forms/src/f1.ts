// F1 projections: quota + spend (design §3 F1, §4.6). Pure
// functions over one read snapshot (ReportInputs / detail rows);
// the HTTP layer owns parsing and transport. Residual rows come
// from persisted observations only — no live fetch, no gate, no
// host-limits — and reconciliation in standalone v1 is always
// provisional without a verdict.

import {
  countOf, exactCost, isOpaqueId, isTokenKind, isTokenUnit, listRate, percent,
  percentDelta,
  type BoundaryReasonCode, type DimensionCode,
  type FactLineView, type PricingBasis, type Provenance, type QuotaData,
  type ReconciliationRowView, type ResidualWindowView, type Section,
  type SpendDetailData, type SpendFactDetailData, type SpendGroupView,
  type SpendListData, type SpendModelShareView, type SpendResponseData,
  type SpendUnpricedDetailData, type TariffReportView, type ViewEnvelope,
} from "./contract.js";
import {
  aggregateEnvelope, knownSection, makeError, makeNotice, makeUnknown, partialSection,
  unknownSection, type EnvelopeOptions,
} from "./envelope.js";
import {
  computedModelShares, factQuotaShareScaled, flooredPercentOf, isGoBilledProvider,
  totalComputedShare, windowPercentFromMonthlyShare, FULL_PERCENT_SCALED_VALUE,
} from "../../../src/core/reconcile.js";
import {
  buildReportWindowSpecs, resolveReportTier,
} from "../../../src/core/report-read.js";
import { windowInterval } from "../../../src/domain/plans.js";
import type { CatalogSnapshot } from "../../../src/core/catalog.js";
import type { PricedFact } from "../../../src/core/ports.js";
import type {
  FactDetailRow, LatestResidualWindowRow, RevisionDetailRow,
} from "../../../src/adapters/sidecar/sidecar.js";
import {
  buildTariffReportFromInputs,
  type TariffReportReadInputs,
} from "../../../src/core/tariff-report-read.js";
import { isBoundedToken, type SpendSelectors } from "./selectors.js";
import type { ReportInputs } from "./read-facade.js";

const FULL_SCALED = FULL_PERCENT_SCALED_VALUE;
/**
 * Cap on fact ids carried in aggregate provenance (design §4.3):
 * the full set is unbounded on long histories, while snapshots,
 * bases and generations still identify the inputs. The first ids
 * in sorted order are kept deterministically, so links built from
 * a group's provenance keep working for the facts shown; fact
 * detail itself always carries its own single id.
 */
export const FACT_IDS_PROVENANCE_CAP = 100;
const PRICING_BASES: readonly string[] = [
  "at_time", "retroactive_estimate", "fallback_assumption", "no_usage",
];
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function safeProviderToken(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_TOKEN_RE.test(value) ? value : undefined;
}

function safeDisplayToken(value: string | undefined): string | undefined {
  return value !== undefined && isBoundedToken(value) ? value : undefined;
}

function validStamp(value: string | undefined, prefix: string): string | undefined {
  if (value === undefined) return undefined;
  return new RegExp(`^${prefix}-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`).test(value) ? value : undefined;
}

function isSafeMs(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

interface DeviceInfo {
  readonly devicesIncluded: readonly string[];
  readonly unattributed: boolean;
  readonly entries: NonNullable<Provenance["devices"]>;
}

function devicesInfo(
  deviceIds: Iterable<string | undefined>,
  localDeviceId: string | undefined,
): DeviceInfo {
  const ids = new Set<string>();
  let unattributed = false;
  for (const id of deviceIds) {
    if (!isOpaqueId(id)) { unattributed = true; continue; }
    ids.add(id);
  }
  const included = [...ids].sort();
  const entries: DeviceInfo["entries"][number][] = included.map((id) =>
    localDeviceId !== undefined && id === localDeviceId
      ? { deviceId: id, origin: "local" as const }
      : { deviceId: id, origin: "imported" as const, sourceDeviceId: id });
  if (unattributed) entries.push({ origin: "unknown" as const });
  return { devicesIncluded: included, unattributed, entries };
}

function snapshotProvenance(
  snapshots: readonly CatalogSnapshot[],
  ids: Iterable<string | undefined>,
): NonNullable<Provenance["snapshots"]> {
  const byId = new Map<string, CatalogSnapshot>();
  for (const s of snapshots) byId.set(s.id, s);
  const seen = new Set<string>();
  const out: NonNullable<Provenance["snapshots"]>[number][] = [];
  for (const id of ids) {
    if (id === undefined || id === "" || seen.has(id)) continue;
    seen.add(id);
    const snap = byId.get(id);
    if (snap === undefined || !isOpaqueId(snap.id) ||
        !["go", "zen", "modelsdev"].includes(snap.sourceKind) ||
        !isSafeMs(snap.fetchedAtMs)) continue;
    out.push({
      id: snap.id,
      sourceKind: snap.sourceKind,
      fetchedAtMs: snap.fetchedAtMs,
      ...(isSafeMs(snap.lastSeenAtMs) ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function factExact(fact: PricedFact): bigint {
  return fact.completeness === "full" ? fact.exactScaledUsd : fact.knownExactScaledUsd;
}

export function provenanceForFacts(
  facts: readonly PricedFact[],
  snapshots: readonly CatalogSnapshot[],
  localDeviceId: string | undefined,
): Provenance {
  const bases = new Set<PricingBasis>();
  const planIds = new Set<string>();
  const priceGens = new Set<string>();
  const normGens = new Set<string>();
  const factIds = new Set<string>();
  for (const f of facts) {
    if (f.factId !== undefined && isOpaqueId(f.factId)) factIds.add(f.factId);
    if (PRICING_BASES.includes(f.pricingBasis)) bases.add(f.pricingBasis as PricingBasis);
    if (f.planVersionId !== undefined && isOpaqueId(f.planVersionId)) planIds.add(f.planVersionId);
    const pg = validStamp(f.algoVersion, "pricegen");
    if (pg !== undefined) priceGens.add(pg);
    const ng = validStamp(f.normVersion, "normgen");
    if (ng !== undefined) normGens.add(ng);
  }
  const devices = devicesInfo(facts.map((f) => f.deviceId), localDeviceId);
  return {
    sourceKinds: ["sidecar"],
    snapshots: snapshotProvenance(snapshots, facts.map((f) => f.snapshotId)),
    planVersionIds: [...planIds].sort(),
    pricingBases: [...bases].sort(),
    priceGenerations: [...priceGens].sort(),
    normGenerations: [...normGens].sort(),
    factIds: [...factIds].sort().slice(0, FACT_IDS_PROVENANCE_CAP),
    devices: devices.entries,
  };
}

function sectionOpts(nowMs: number, extra: Partial<EnvelopeOptions> = {}): EnvelopeOptions {
  return {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    ...extra,
  };
}

// --- Quota ---

function floorIntervalOf(row: LatestResidualWindowRow): { lower: bigint; upperExclusive: bigint } | undefined {
  // Floor evidence: only an observed provider percent stored as an
  // integer in the payload proves the [lower, upper) reading. A
  // scaled integer alone does not establish floor semantics.
  if (row.kind !== "observed" || row.payloadPercent === undefined) return undefined;
  if (!Number.isInteger(row.payloadPercent)) return undefined;
  if (row.payloadPercent < 0 || row.payloadPercent > 100) return undefined;
  const floored = flooredPercentOf(row.payloadPercent);
  const upper = floored.upperExclusiveScaled > FULL_SCALED ? FULL_SCALED : floored.upperExclusiveScaled;
  if (upper <= floored.lowerScaled) return undefined;
  return { lower: floored.lowerScaled, upperExclusive: upper };
}

export function buildQuota(nowMs: number, inputs: ReportInputs): ViewEnvelope<QuotaData> {
  const observedRows = inputs.residuals.filter((row) => row.kind === "observed");
  let skippedWindows = 0;
  const windowRows: ResidualWindowView[] = [];
  const notices = [];
  for (const row of observedRows) {
    // An unsafe stored scope is an opaque label we cannot echo: show
    // the row under a generic scope instead of leaking or dropping it.
    const scope = safeProviderToken(row.accountScope) ?? "unknown-scope";
    const key = safeProviderToken(row.windowKey);
    if (key === undefined || !isSafeMs(row.observedAtMs) || row.observedAtMs > nowMs ||
        !isOpaqueId(row.observationId)) {
      skippedWindows++;
      continue;
    }
    const used = row.percentScaled !== undefined && row.percentScaled >= 0n && row.percentScaled <= FULL_SCALED
      ? percent(row.percentScaled) : undefined;
    if (row.percentScaled !== undefined && used === undefined) skippedWindows++;
    const resetPassed = row.resetsAtMs !== undefined ? row.resetsAtMs <= nowMs : undefined;
    if (resetPassed === true && row.resetsAtMs !== undefined) {
      notices.push(makeNotice("observation_reset_passed", "warning", { resetsAtMs: String(row.resetsAtMs) }));
    }
    windowRows.push({
      accountScope: scope,
      windowKey: key,
      observationId: row.observationId,
      observedAtMs: row.observedAtMs,
      status: row.status === "ok" ? "ok" : "unknown",
      ...(used !== undefined ? { usedPercent: used } : {}),
      ...(row.resetsAtMs !== undefined ? { resetsAtMs: row.resetsAtMs } : {}),
      ...(resetPassed !== undefined ? { resetPassed } : {}),
    });
  }
  const observedTimes = new Set(windowRows.map((r) => r.observedAtMs));
  // Age policy matches the plugin defaults: 5 min TTL, 1 h hard stale.
  // A week-old observation must never look current.
  const OBSERVATION_TTL_MS = 300_000;
  const OBSERVATION_HARD_STALE_MS = 3_600_000;
  const newestObservedAt = windowRows.reduce((max, r) => Math.max(max, r.observedAtMs), 0);
  const newestAgeMs = newestObservedAt > 0 ? nowMs - newestObservedAt : undefined;
  const windowsFreshness = windowRows.length === 0
    ? "not_applicable" as const
    : windowRows.some((r) => r.resetPassed === true) ? "may_be_stale" as const
    : newestAgeMs !== undefined && newestAgeMs > OBSERVATION_HARD_STALE_MS ? "stale" as const
    : newestAgeMs !== undefined && newestAgeMs > OBSERVATION_TTL_MS ? "may_be_stale" as const
    : "fresh" as const;
  const windowsOpts: EnvelopeOptions = {
    ...sectionOpts(nowMs, { provenance: { sourceKinds: ["provider_usage", "sidecar"] }, notices, freshness: windowsFreshness }),
    ...(observedTimes.size === 1 ? { observedAtMs: [...observedTimes][0] } : {}),
  };
  const windowsSection: Section<readonly ResidualWindowView[]> = skippedWindows > 0
    ? partialSection(windowRows, [makeUnknown("provider_window", "invalid_data")], windowsOpts)
    : knownSection(windowRows, windowsOpts);

  // Reconciliation (computed side from stored facts; v1 provisional).
  const tierInfo = resolveReportTier(inputs.plans, undefined, nowMs);
  const resetsByKey: Record<string, number | undefined> = {};
  for (const row of observedRows) {
    // Derived Go window grids anchor only on USABLE provider
    // observations: Go scope, status ok. A same-named window
    // from another scope does not supply the anchor.
    if (row.accountScope !== "opencode-go" ||
        row.status !== "ok" || !isOpaqueId(row.observationId) ||
        !isSafeMs(row.observedAtMs) || row.observedAtMs > nowMs) continue;
    const key = safeProviderToken(row.windowKey);
    if (key !== undefined && isSafeMs(row.resetsAtMs) &&
        row.resetsAtMs > row.observedAtMs && resetsByKey[key] === undefined) {
      resetsByKey[key] = row.resetsAtMs;
    }
  }
  const devices = devicesInfo(
    [...inputs.facts.map((f) => f.deviceId), ...(inputs.unpricedFacts ?? []).map((u) => u.deviceId)],
    inputs.deviceId,
  );
  const accountCoverage = {
    scope: "account" as const,
    devicesIncluded: devices.devicesIncluded,
    unattributed: devices.unattributed,
    complete: false,
  };
  let reconciliationSection: Section<readonly ReconciliationRowView[]>;
  try {
    const { specs, basis } = buildReportWindowSpecs({
      version: tierInfo.version,
      resetsByKey,
      hasProviderSnapshot: observedRows.length > 0,
      nowMs,
    });
    const computedByKey = new Map<string, { percentScaled: bigint; contributors: number; missing: number }>();
    const computeWindow = (
      spec: (typeof specs)[number],
      interval: { startMs: number; endMs: number },
      cutoffMs: number,
    ): { percentScaled: bigint; contributors: number; missing: number } => {
      const windowFacts = inputs.facts.filter(
        (f) => f.providerId === "opencode-go" &&
          f.timestampMs >= interval.startMs && f.timestampMs < interval.endMs &&
          f.timestampMs <= cutoffMs);
      const shares = computedModelShares({
        facts: windowFacts, snapshots: inputs.snapshots,
        tierKey: tierInfo.tier, plans: inputs.plans,
      });
      const missingPriced = windowFacts.filter((f) =>
        f.providerId === "opencode-go" &&
        factQuotaShareScaled(f, inputs.snapshots, tierInfo.tier, inputs.plans) === undefined).length;
      // Unpriced revisions in the window are missing contributors
      // too: a computed side over priced facts alone is a subtotal.
      const missingUnpriced = (inputs.unpricedFacts ?? []).filter((u) =>
        u.providerId === "opencode-go" &&
        u.timestampMs >= interval.startMs && u.timestampMs < interval.endMs &&
        u.timestampMs <= cutoffMs).length;
      const missing = missingPriced + missingUnpriced;
      return {
        percentScaled: windowPercentFromMonthlyShare(totalComputedShare(shares), spec.capPercent),
        contributors: shares.length,
        missing,
      };
    };
    for (const spec of specs) {
      const interval = basis === "all_history_no_plan"
        ? { startMs: 0, endMs: Number.MAX_SAFE_INTEGER }
        : windowInterval(spec, nowMs);
      computedByKey.set(spec.key, computeWindow(spec, interval, nowMs));
    }
    const specByKey = new Map(specs.map((s) => [s.key, s]));
    const rows: ReconciliationRowView[] = [];
    let incomparable = false;
    let anyMissing = inputs.unpricedTruncated === true;
    const residualKeys = new Set<string>();
    for (const row of observedRows) {
      const scope = safeProviderToken(row.accountScope) ?? "unknown-scope";
      const key = safeProviderToken(row.windowKey);
      if (key === undefined) continue;
      const spec = specByKey.get(key);
      // Comparable only when the same account scope, the same
      // window grid, and a matching reset all line up; the computed
      // side then uses the window containing the OBSERVATION time
      // and only facts recorded by then (never spend after it).
      const intervalAtObserved = spec !== undefined && isSafeMs(row.observedAtMs)
        ? windowInterval(spec, row.observedAtMs) : undefined;
      // An absent reset confirms nothing: boundary match requires
      // the stored reset to equal the grid window's end.
      const resetMatches = intervalAtObserved !== undefined &&
        row.resetsAtMs !== undefined && row.resetsAtMs === intervalAtObserved.endMs;
      // Unknown-status observations stay incomparable and never
      // supply a reported percent or delta.
      const observed = row.status === "ok" &&
        isOpaqueId(row.observationId) && isSafeMs(row.observedAtMs) && row.observedAtMs <= nowMs;
      const reported = observed && row.percentScaled !== undefined &&
        row.percentScaled >= 0n && row.percentScaled <= FULL_SCALED ? row.percentScaled : undefined;
      const usable = observed && scope === "opencode-go";
      const comparable = usable && spec !== undefined &&
        basis !== "all_history_no_plan" && intervalAtObserved !== undefined && resetMatches;
      // Only a COMPARABLE row suppresses the computed_only row for
      // its key: an incomparable (e.g. reset-mismatched) Go row and
      // the computed side are both shown, separately, no delta.
      if (comparable) residualKeys.add(key);
      let computedInfo: { percentScaled: bigint; contributors: number; missing: number } | undefined;
      if (comparable && spec !== undefined && intervalAtObserved !== undefined) {
        computedInfo = computeWindow(spec, intervalAtObserved, row.observedAtMs);
        if (computedInfo.missing > 0) anyMissing = true;
      }
      const hasComputed = comparable && computedInfo !== undefined && computedInfo.contributors > 0;
      const deltaReady = hasComputed && computedInfo !== undefined &&
        computedInfo.missing === 0 && !inputs.unpricedTruncated && reported !== undefined;
      const interval = floorIntervalOf(row);
      rows.push({
        accountScope: scope,
        windowKey: key,
        ...(isOpaqueId(row.observationId) ? { observationId: row.observationId } : {}),
        status: !comparable ? "incomparable" : "provisional",
        ...(hasComputed && computedInfo !== undefined ? { computed: percent(computedInfo.percentScaled) } : {}),
        ...(reported !== undefined ? { reported: percent(reported) } : {}),
        ...(interval !== undefined && comparable && interval.lower === reported
          ? { reportedInterval: { lower: percent(interval.lower), upperExclusive: percent(interval.upperExclusive) } }
          : {}),
        ...(deltaReady && computedInfo !== undefined && reported !== undefined
          ? { delta: percentDelta(computedInfo.percentScaled - reported) } : {}),
      });
      if (!comparable) incomparable = true;
    }
    for (const spec of specs) {
      if (residualKeys.has(spec.key)) continue;
      const info = computedByKey.get(spec.key);
      if (info === undefined) continue;
      // Missing contributors count even when nothing computable
      // exists in the window (unpriced-only windows are partial).
      if (info.missing > 0) anyMissing = true;
      if (info.contributors === 0) continue;
      rows.push({
        accountScope: "opencode-go",
        windowKey: spec.key,
        status: "computed_only",
        computed: percent(info.percentScaled),
      });
    }
    rows.sort((a, b) =>
      a.accountScope.localeCompare(b.accountScope) || a.windowKey.localeCompare(b.windowKey));
    const reconNotices = rows.length > 0
      ? [makeNotice("coverage_provisional", "warning")]
      : [];
    const reconOpts: EnvelopeOptions = {
      ...sectionOpts(nowMs, {
        provenance: {
          ...provenanceForFacts(inputs.facts, inputs.snapshots, inputs.deviceId),
          // Same priced+unpriced population as coverage above.
          devices: devices.entries,
          sourceKinds: ["sidecar", "go"],
        },
        coverage: accountCoverage,
        notices: reconNotices,
        freshness: "unknown",
      }),
    };
    const reconUnknowns = [
      ...(incomparable ? [makeUnknown("reconciliation", "incomparable_scope")] : []),
      ...(anyMissing ? [makeUnknown("share", "insufficient_evidence")] : []),
    ];
    reconciliationSection = reconUnknowns.length > 0
      ? partialSection(rows, reconUnknowns, reconOpts)
      : knownSection(rows, reconOpts);
  } catch {
    reconciliationSection = unknownSection(
      [makeUnknown("reconciliation", "request_failed")],
      {
        ...sectionOpts(nowMs, { coverage: accountCoverage, freshness: "unknown" }),
        error: makeError("internal_error"),
      },
    );
  }

  return aggregateEnvelope(
    { windows: windowsSection, reconciliation: reconciliationSection },
    [windowsSection, reconciliationSection],
    {
      asOfMs: nowMs,
      generatedAtMs: nowMs,
      provenance: {
        ...provenanceForFacts(inputs.facts, inputs.snapshots, inputs.deviceId),
        // Same priced+unpriced devices as the outer coverage below
        // (and as the reconciliation section): one set, both levels.
        devices: devices.entries,
        sourceKinds: ["provider_usage", "sidecar", "go"],
      },
      coverage: accountCoverage,
    },
  );
}

// --- Spend list ---

function monthKey(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) return "unknown";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

interface GroupAgg {
  facts: PricedFact[];
  fullSum: bigint;
  partialKnownSum: bigint;
  /** at_time-only subtotal (the "known" money): estimates
   * (retroactive/fallback) never mix into known sums. */
  atTimeFullSum: bigint;
  atTimePartialSum: bigint;
  atTimeCount: number;
  nonAtTimeCount: number;
  partialCount: number;
  invalid: boolean;
}

function aggregateGroup(facts: readonly PricedFact[]): GroupAgg {
  const agg: GroupAgg = {
    facts: [...facts], fullSum: 0n, partialKnownSum: 0n,
    atTimeFullSum: 0n, atTimePartialSum: 0n, atTimeCount: 0,
    nonAtTimeCount: 0, partialCount: 0, invalid: false,
  };
  for (const f of facts) {
    const exact = factExact(f);
    if (exact < 0n) { agg.invalid = true; continue; }
    const atTime = f.pricingBasis === "at_time";
    if (atTime) agg.atTimeCount++; else agg.nonAtTimeCount++;
    if (f.completeness === "partial") {
      agg.partialCount++;
      agg.partialKnownSum += exact;
      if (atTime) agg.atTimePartialSum += exact;
    } else {
      agg.fullSum += exact;
      if (atTime) agg.atTimeFullSum += exact;
    }
  }
  return agg;
}

export function buildSpendList(
  nowMs: number,
  inputs: ReportInputs,
  sel: Extract<SpendSelectors, { kind: "list" }>,
): ViewEnvelope<SpendResponseData> {
  const filtered = inputs.facts.filter((f) =>
    (sel.fromMs === undefined || f.timestampMs >= sel.fromMs) &&
    f.timestampMs < sel.toMs &&
    (sel.provider === undefined || f.providerId === sel.provider) &&
    (sel.model === undefined || f.modelId === sel.model) &&
    (sel.device === undefined || f.deviceId === sel.device) &&
    (sel.basis === undefined || f.pricingBasis === sel.basis));

  const groupDefs: readonly {
    groupBy: SpendGroupView["groupBy"];
    keyOf: (f: PricedFact) => string;
  }[] = [
    { groupBy: "window", keyOf: (f) => monthKey(f.timestampMs) },
    { groupBy: "model", keyOf: (f) => safeDisplayToken(f.modelId) ?? "unknown" },
    { groupBy: "provider", keyOf: (f) => safeProviderToken(f.providerId) ?? "unknown" },
    {
      groupBy: "basis",
      keyOf: (f) => (PRICING_BASES.includes(f.pricingBasis) ? f.pricingBasis : "unknown"),
    },
  ];

  const groups: SpendGroupView[] = [];
  let partialFacts = 0;
  let invalidFacts = false;
  // Known subtotal is at_time money only: estimates never mix in.
  let atTimeFullTotal = 0n;
  let atTimePartialTotal = 0n;
  let atTimeFactCount = 0;
  for (const f of filtered) {
    const exact = factExact(f);
    if (exact < 0n) { invalidFacts = true; continue; }
    // Present-but-unsafe model ids group under "unknown" and are
    // disclosed as invalid, never echoed (blocker G4).
    if (f.modelId !== undefined && safeDisplayToken(f.modelId) === undefined) {
      invalidFacts = true;
    }
    if (f.pricingBasis === "at_time") {
      atTimeFactCount++;
      if (f.completeness === "partial") { partialFacts++; atTimePartialTotal += exact; }
      else atTimeFullTotal += exact;
    } else if (f.completeness === "partial") {
      partialFacts++;
    }
  }
  for (const def of groupDefs) {
    const byKey = new Map<string, PricedFact[]>();
    for (const f of filtered) {
      const k = def.keyOf(f);
      const list = byKey.get(k) ?? [];
      list.push(f);
      byKey.set(k, list);
    }
    for (const key of [...byKey.keys()].sort()) {
      const agg = aggregateGroup(byKey.get(key) as PricedFact[]);
      // Basis groups are pure by construction (all-bases sum is
      // labelled by the key); window/model/provider amounts are
      // at_time-only known sums — estimates in those groups make
      // the row partial instead of mixing into the amount.
      const isBasisGroup = def.groupBy === "basis";
      const amountSum = isBasisGroup
        ? agg.fullSum + agg.partialKnownSum
        : agg.atTimeFullSum + agg.atTimePartialSum;
      const hasAmountFacts = isBasisGroup ? agg.facts.length > 0 : agg.atTimeCount > 0;
      groups.push({
        groupBy: def.groupBy,
        key,
        ...(agg.invalid || !hasAmountFacts ? {} : { amount: exactCost(amountSum) }),
        facts: countOf(agg.facts.length),
        completeness: agg.partialCount > 0 || (!isBasisGroup && agg.nonAtTimeCount > 0)
          ? "partial" : "full",
        provenance: provenanceForFacts(agg.facts, inputs.snapshots, inputs.deviceId),
      });
    }
  }

  const tierInfo = resolveReportTier(inputs.plans, undefined, nowMs);
  const shares = computedModelShares({
    facts: filtered, snapshots: inputs.snapshots,
    tierKey: tierInfo.tier, plans: inputs.plans,
  });
  const shareByModel = new Map(shares.map((s) => [`${s.providerId}\u0000${s.modelId}`, s.computedSharePercentScaled]));
  const modelAgg = new Map<string, { provider: string; model: string; fullSum: bigint; hasFull: boolean }>();
  for (const f of filtered) {
    const provider = safeProviderToken(f.providerId);
    const model = safeDisplayToken(f.modelId);
    if (provider === undefined || model === undefined) continue;
    const key = `${provider}\u0000${model}`;
    const cur = modelAgg.get(key) ?? { provider, model, fullSum: 0n, hasFull: false };
    if (f.completeness === "full" && f.pricingBasis === "at_time" && factExact(f) >= 0n) {
      cur.fullSum += factExact(f);
      cur.hasFull = true;
    }
    modelAgg.set(key, cur);
  }
  const models: SpendModelShareView[] = [...modelAgg.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model))
    .map((m) => {
      const share = shareByModel.get(`${m.provider}\u0000${m.model}`);
      return {
        provider: m.provider,
        model: m.model,
        ...(m.hasFull ? { amount: exactCost(m.fullSum) } : {}),
        ...(share !== undefined ? { share: percent(share) } : {}),
      };
    });

  const snapshotIds = new Set(inputs.snapshots.map((s) => s.id));
  const unresolvedSnapshots = filtered.some(
    (f) => f.snapshotId !== undefined && f.snapshotId !== "" && !snapshotIds.has(f.snapshotId));

  // Unpriced revisions in the selected period are missing
  // contributors, never an apparently empty known period.
  // A basis filter selects priced facts by pricing basis; unpriced
  // revisions have no basis and are outside that selection.
  const filteredUnpriced = sel.basis !== undefined
    ? []
    : (inputs.unpricedFacts ?? []).filter((u) =>
        (sel.fromMs === undefined || u.timestampMs >= sel.fromMs) &&
        u.timestampMs < sel.toMs &&
        (sel.provider === undefined || u.providerId === sel.provider) &&
        (sel.model === undefined || u.modelId === sel.model) &&
        (sel.device === undefined || u.deviceId === sel.device));
  // Go-billed full facts whose quota share could not be computed
  // (fallback basis, missing denominator/snapshot) are disclosed, not
  // silently share-less. Per-fact (not per-model-key): a model
  // aggregate can hide one non-computable fact behind another fact's
  // computable share. A non-Go fact is spend-only: its absent share
  // is expected.
  const shareMissing = filtered.some((f) =>
    f.completeness === "full" && isGoBilledProvider(f.providerId) &&
    factQuotaShareScaled(f, inputs.snapshots, tierInfo.tier, inputs.plans) === undefined);

  const devices = devicesInfo(
    [...filtered.map((f) => f.deviceId), ...filteredUnpriced.map((u) => u.deviceId)],
    inputs.deviceId,
  );
  // Provenance devices come from the same selected population as
  // coverage (priced + unpriced), never priced facts alone (G13).
  const provenance = { ...provenanceForFacts(filtered, inputs.snapshots, inputs.deviceId), devices: devices.entries };
  const data: SpendListData = {
    period: {
      clock: "message_time",
      ...(sel.fromMs !== undefined ? { fromMs: sel.fromMs } : {}),
      toMs: sel.toMs,
    },
    ...(atTimeFactCount > 0 && !invalidFacts
      ? { knownSubtotal: exactCost(atTimeFullTotal + atTimePartialTotal) }
      : {}),
    groups,
    models,
  };
  // Truncation of the unpriced population only breaks this
  // selection when unpriced revisions are part of it (no basis filter).
  const truncationInScope = inputs.unpricedTruncated && sel.basis === undefined;
  const unknowns = [];
  if (partialFacts > 0 || filteredUnpriced.length > 0 || truncationInScope) {
    unknowns.push(makeUnknown("facts", "insufficient_evidence"));
  }
  if (invalidFacts) unknowns.push(makeUnknown("facts", "invalid_data"));
  if (unresolvedSnapshots) unknowns.push(makeUnknown("rate", "insufficient_evidence"));
  if (shareMissing) unknowns.push(makeUnknown("share", "insufficient_evidence"));
  const listOpts: EnvelopeOptions = {
    ...sectionOpts(nowMs, {
      provenance,
      coverage: {
        scope: "selection",
        devicesIncluded: devices.devicesIncluded,
        unattributed: devices.unattributed,
        complete: !devices.unattributed && filteredUnpriced.length === 0 &&
          !truncationInScope,
      },
      freshness: "not_applicable",
      notices: partialFacts > 0
        ? [makeNotice("partial_facts_excluded", "warning", { count: String(partialFacts) })]
        : [],
    }),
  };
  const listSection: Section<SpendListData> = unknowns.length > 0
    ? partialSection(data, unknowns, listOpts)
    : knownSection(data, listOpts);
  return aggregateEnvelope({ list: listSection }, [listSection], {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance,
    coverage: listOpts.coverage,
  });
}

// --- Tariff report projection + details ---

const BOUNDARY_REASONS: readonly string[] = [
  "invalid_time", "clock_or_interval", "hidden_changes", "conflicting_evidence",
  "evidence_outside_interval", "insufficient_evidence", "unknown",
];
const PROJECTION_REASONS: readonly string[] = ["no_fact", "invalid_graph", "conflict", "invalid_basis"];
const LABEL_PROVENANCE: readonly string[] = ["official", "event", "launch", "estimate"];

function utcDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function buildTariffSection(
  nowMs: number,
  inputs: TariffReportReadInputs,
  revisionId: string,
  asOfMs: number,
  clock: "accepted" | "recorded",
): Section<TariffReportView> {
  const opts: EnvelopeOptions = {
    asOfMs, generatedAtMs: nowMs, freshness: "not_applicable",
    provenance: { sourceKinds: ["sidecar"] },
  };
  let report;
  try {
    report = buildTariffReportFromInputs({ revisionId, asOfMs, clock, inputs });
  } catch {
    return unknownSection([makeUnknown("tariff_report", "invalid_data")], opts);
  }
  let boundary: TariffReportView["boundary"];
  let label: TariffReportView["label"];
  if (report.boundary.status === "resolved") {
    const fromLabel = report.label;
    const date = fromLabel?.date ??
      ("date" in report.boundary ? report.boundary.date : utcDate(report.boundary.atMs));
    const provenanceRaw = fromLabel?.provenance ??
      (report.boundary.method === "midpoint" ? "estimate" : report.boundary.method);
    const precision = fromLabel?.precision ?? ("date" in report.boundary ? "date" as const : undefined);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && LABEL_PROVENANCE.includes(provenanceRaw)) {
      boundary = {
        status: "resolved", date,
        provenance: provenanceRaw as "official" | "event" | "launch" | "estimate",
        ...(precision === "date" ? { precision } : {}),
      };
      label = boundary;
    } else {
      boundary = { status: "unknown", reason: "insufficient_evidence" };
    }
  } else {
    const reason = report.boundary.reason;
    boundary = {
      status: "unknown",
      reason: (BOUNDARY_REASONS.includes(reason) ? reason : "unknown") as BoundaryReasonCode,
    };
  }
  let projection: TariffReportView["projection"];
  if (report.projection.status === "selected") {
    const { basis, factId } = report.projection.manifest;
    projection = PRICING_BASES.includes(basis) && isOpaqueId(factId)
      ? { status: "selected", basis: basis as PricingBasis, factId }
      : { status: "unknown", reason: PRICING_BASES.includes(basis) ? "invalid_graph" : "invalid_basis" };
  } else {
    projection = {
      status: "unknown",
      reason: (PROJECTION_REASONS.includes(report.projection.reason)
        ? report.projection.reason : "invalid_graph") as "no_fact" | "invalid_graph" | "conflict" | "invalid_basis",
    };
  }
  return knownSection<TariffReportView>(
    {
      asOfMs, clock, boundary, projection,
      ...(label !== undefined ? { label } : {}),
    },
    opts,
  );
}

/**
 * Map a stored unknown-line reason to the DTO dimension it
 * obscures. Token-semantics gaps hide token dimensions; a missing
 * snapshot/model hides the rate itself; a tariff-rule gap hides
 * the tariff report for the line. (Denominator gaps are a
 * share-level concern, not a fact-line dimension.)
 */
export function unknownLineDimension(reason: string): DimensionCode {
  switch (reason) {
    case "unknown_token_semantics": return "tokens";
    case "before_first_snapshot":
    case "unknown_model": return "rate";
    case "unknown_tariff_rule": return "tariff_report";
    default: return "facts";
  }
}

function mergeTariffUnknown(
  tariff: Section<TariffReportView>,
): { newcomers: ReturnType<typeof makeUnknown>[] } {
  if (tariff.completeness === "known") return { newcomers: [] };
  const first = tariff.unknown?.[0];
  return {
    newcomers: [makeUnknown(
      "tariff_report",
      first !== undefined ? first.reason : "insufficient_evidence",
    )],
  };
}

export function buildFactDetail(
  nowMs: number,
  row: FactDetailRow,
  tariff: Section<TariffReportView>,
  snapshots: readonly CatalogSnapshot[],
  localDeviceId: string | undefined,
): Section<SpendFactDetailData> {
  const opts: EnvelopeOptions = {
    ...sectionOpts(nowMs, { freshness: "not_applicable" }),
  };
  const basisOk = PRICING_BASES.includes(row.pricingBasis);
  const linesOk = row.linesInvalid !== true && row.lines.every((l) =>
    isTokenKind(l.kind) && isTokenUnit(l.unit) && l.count >= 0n &&
    l.rateUsdMicrosPerMillionTokens >= 0n && l.exactScaledUsd >= 0n);
  if (!basisOk || !linesOk || !isOpaqueId(row.factId) || !isOpaqueId(row.revisionId) ||
      row.exactScaledUsd < 0n) {
    return unknownSection([makeUnknown("facts", "invalid_data")], {
      ...opts, provenance: { sourceKinds: ["sidecar"] },
    });
  }
  const devices = devicesInfo([row.deviceId], localDeviceId);
  const snap = row.snapshotId !== undefined
    ? snapshotProvenance(snapshots, [row.snapshotId]) : [];
  const provenance: Provenance = {
    sourceKinds: ["sidecar"],
    ...(snap.length > 0 ? { snapshots: snap } : {}),
    ...(row.planVersionId !== undefined && isOpaqueId(row.planVersionId)
      ? { planVersionIds: [row.planVersionId] } : {}),
    pricingBases: [row.pricingBasis as PricingBasis],
    ...(validStamp(row.algoVersion, "pricegen") !== undefined
      ? { priceGenerations: [validStamp(row.algoVersion, "pricegen") as string] } : {}),
    ...(validStamp(row.normVersion, "normgen") !== undefined
      ? { normGenerations: [validStamp(row.normVersion, "normgen") as string] } : {}),
    factIds: [row.factId],
    devices: devices.entries,
    ...(isSafeMs(row.recordedAtMs) ? { recordedAtMs: row.recordedAtMs } : {}),
    ...(isSafeMs(row.acceptedAtMs) ? { acceptedAtMs: row.acceptedAtMs } : {}),
  };
  // Rates are shown only when the pricing snapshot itself is
  // available; the recorded exact amount stays known either way
  // (G3), with the missing snapshot disclosed as a rate unknown.
  const snapshotResolved = snap.length > 0;
  const lines: FactLineView[] = row.lines.map((l) => ({
    kind: l.kind,
    quantityUnit: l.unit,
    count: countOf(l.count),
    ...(snapshotResolved
      ? { rate: listRate(l.rateUsdMicrosPerMillionTokens, l.unit) } : {}),
    amount: exactCost(l.exactScaledUsd),
  }));
  const data: SpendFactDetailData = {
    section: "fact",
    factId: row.factId,
    revisionId: row.revisionId,
    ...(safeProviderToken(row.providerId) !== undefined ? { provider: safeProviderToken(row.providerId) } : {}),
    ...(safeDisplayToken(row.modelId) !== undefined ? { model: safeDisplayToken(row.modelId) } : {}),
    ...(safeDisplayToken(row.variant) !== undefined ? { variant: safeDisplayToken(row.variant) } : {}),
    pricingBasis: row.pricingBasis as PricingBasis,
    completeness: row.completeness,
    ...(row.completeness === "partial" ? { knownSubtotal: exactCost(row.exactScaledUsd) } : {}),
    unknownDimensions: [...new Set<DimensionCode>([
      ...(row.completeness === "partial"
        ? row.unknownLines.map((u) => unknownLineDimension(u.reason))
        : []),
      ...(!snapshotResolved && row.lines.length > 0 ? ["rate" as DimensionCode] : []),
    ])],
    lines,
    tariffReport: tariff,
    auditCommand: `modeltally tariff report --revision ${row.revisionId} --sidecar <sidecar> --db <db>`,
  };
  const unknowns = [
    ...(row.completeness === "partial"
      ? [...new Set(row.unknownLines.map((u) => unknownLineDimension(u.reason)))]
          .map((code) => makeUnknown(code, "insufficient_evidence"))
      : []),
    ...(!snapshotResolved && row.lines.length > 0
      ? [makeUnknown("rate", "insufficient_evidence")] : []),
    // A present-but-unsafe model id is omitted AND disclosed:
    // never silently dropped, never echoed (blocker G4).
    ...(row.modelId !== undefined && safeDisplayToken(row.modelId) === undefined
      ? [makeUnknown("facts", "invalid_data")] : []),
    ...mergeTariffUnknown(tariff).newcomers,
  ];
  const detailOpts: EnvelopeOptions = {
    ...opts,
    provenance,
    coverage: {
      scope: "selection",
      devicesIncluded: devices.devicesIncluded,
      unattributed: devices.unattributed,
      complete: !devices.unattributed,
    },
    notices: row.completeness === "partial"
      ? [makeNotice("partial_facts_excluded", "warning", { count: "1" })]
      : [],
  };
  return unknowns.length > 0
    ? partialSection(data, unknowns, detailOpts)
    : knownSection(data, detailOpts);
}

export function buildRevisionDetail(
  nowMs: number,
  revision: RevisionDetailRow,
  tariff: Section<TariffReportView>,
  localDeviceId: string | undefined,
): Section<SpendUnpricedDetailData> {
  const opts: EnvelopeOptions = {
    ...sectionOpts(nowMs, { freshness: "not_applicable" }),
  };
  if (!isOpaqueId(revision.revisionId)) {
    return unknownSection([makeUnknown("facts", "invalid_data")], {
      ...opts, provenance: { sourceKinds: ["sidecar"] },
    });
  }
  const devices = devicesInfo([revision.deviceId], localDeviceId);
  const data: SpendUnpricedDetailData = {
    section: "revision",
    revisionId: revision.revisionId,
    ...(safeProviderToken(revision.providerId) !== undefined ? { provider: safeProviderToken(revision.providerId) } : {}),
    ...(safeDisplayToken(revision.modelId) !== undefined ? { model: safeDisplayToken(revision.modelId) } : {}),
    ...(safeDisplayToken(revision.variant) !== undefined ? { variant: safeDisplayToken(revision.variant) } : {}),
    state: "unpriced",
    tariffReport: tariff,
  };
  const unknowns = mergeTariffUnknown(tariff).newcomers;
  const detailOpts: EnvelopeOptions = {
    ...opts,
    provenance: { sourceKinds: ["sidecar"], devices: devices.entries },
    coverage: {
      scope: "selection",
      devicesIncluded: devices.devicesIncluded,
      unattributed: devices.unattributed,
      complete: !devices.unattributed,
    },
  };
  return unknowns.length > 0
    ? partialSection(data, unknowns, detailOpts)
    : knownSection(data, detailOpts);
}

export function wrapDetail(
  nowMs: number,
  detail: Section<SpendDetailData>,
): ViewEnvelope<SpendResponseData> {
  return aggregateEnvelope<SpendResponseData>(
    { detail },
    [detail],
    {
      asOfMs: nowMs,
      generatedAtMs: nowMs,
      provenance: detail.provenance,
      ...(detail.coverage !== undefined ? { coverage: detail.coverage } : {}),
    },
  );
}
