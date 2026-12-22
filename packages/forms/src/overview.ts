// Human-first overview projection (forms v2 primary screen).
// Pure function over one read snapshot; windows and reconciliation
// come from the F1 quota builder unchanged, per-model shares from
// the core computation, token components from stored priced lines.
// Nothing here fetches live quota, recomputes pricing, or merges
// host-limits: remaining values are upper bounds of persisted
// observations, partial/unknown is never rendered as zero.

import {
  countOf, exactCost, listRate, percent,
  type OverviewBarSegmentView, type OverviewBucket, type OverviewComponentView,
  type OverviewData, type OverviewHintView, type OverviewModelView,
  type OverviewWindowBarView, type OverviewWindowView,
  type Percent, type QuotaDenominator, type ResidualWindowView, type Section,
  type TokenKind,
} from "./contract.js";
import {
  aggregateEnvelope, knownSection, makeUnknown, partialSection,
  unknownSection, type EnvelopeOptions,
} from "./envelope.js";
import { buildQuota, provenanceForFacts } from "./f1.js";
import {
  computedModelShares, factQuotaShareScaled, isGoBilledProvider, resolveFactDenominator,
  FULL_PERCENT_SCALED_VALUE,
} from "../../../src/core/reconcile.js";
import { buildReportWindowSpecs, resolveReportTier } from "../../../src/core/report-read.js";
import { resolveCatalogModel } from "../../../src/core/catalog.js";
import { catalogProviderIdFor } from "../../../src/core/policy.js";
import { windowInterval, type WindowSpec } from "../../../src/domain/plans.js";
import { eraOfModel } from "./f2.js";
import { isOpaqueId } from "./contract.js";
import { isBoundedToken } from "./selectors.js";
import type { OverviewReadInputs } from "./read-facade.js";

// Pill default remaining thresholds (quota-indicator defaults):
// warn at <=20% remaining, block at <=5% remaining.
const WARN_REMAINING_SCALED = 20_000_000n;
const BLOCK_REMAINING_SCALED = 5_000_000n;
const RESET_SOON_MS = 15 * 60_000;
const FULL_SCALED = FULL_PERCENT_SCALED_VALUE;

const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function bucketOf(kind: TokenKind): OverviewBucket {
  switch (kind) {
    case "input": return "input";
    case "cache_read": return "cache_read";
    case "cache_write": return "cache_write";
    // Reasoning is billed as output and stays in context as output;
    // the *_output kinds are output-side metering of the same kind.
    case "output": case "reasoning": case "audio_output":
    case "image_output": case "video_output": case "pdf_output":
    case "tool_output":
      return "output";
    default: return "other";
  }
}

/** Farthest-reset tie-break order for the driver window. */
function windowOrder(key: string): number {
  return key === "rolling" ? 0 : key === "weekly" ? 1 : key === "monthly" ? 2 : 3;
}

function buildHint(
  nowMs: number,
  windows: Section<readonly ResidualWindowView[]>,
): Section<OverviewHintView> {
  const opts: EnvelopeOptions = {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["provider_usage", "sidecar"] },
    freshness: windows.freshness,
  };
  if (windows.completeness === "unknown" || windows.data === undefined) {
    return unknownSection([makeUnknown("provider_window", "request_failed")], opts);
  }
  const rows = windows.data;
  const hintSection = (
    hint: OverviewHintView,
    partial: boolean,
  ): Section<OverviewHintView> => partial
    ? partialSection(hint, [makeUnknown("provider_window", "insufficient_evidence")], opts)
    : knownSection(hint, opts);
  if (rows.length === 0) {
    return hintSection({ kind: "no_data" }, false);
  }
  const usable = rows.filter((r) =>
    r.status === "ok" && r.usedPercent !== undefined && r.resetPassed !== true);
  if (usable.length === 0) {
    const allResetPassed = rows.every((r) => r.resetPassed === true);
    return hintSection(
      { kind: allResetPassed ? "stale" : "partial" },
      !allResetPassed,
    );
  }
  // Driver window: lowest remaining bound, farthest reset, then
  // rolling -> weekly -> monthly (pill driver rule, adapted).
  const driver = [...usable].sort((a, b) => {
    const ra = FULL_SCALED - BigInt((a.usedPercent as Percent).value);
    const rb = FULL_SCALED - BigInt((b.usedPercent as Percent).value);
    if (ra !== rb) return ra < rb ? -1 : 1;
    const ta = a.resetsAtMs ?? Number.MAX_SAFE_INTEGER;
    const tb = b.resetsAtMs ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return tb - ta;
    return windowOrder(a.windowKey) - windowOrder(b.windowKey);
  })[0] as ResidualWindowView;
  const remaining = FULL_SCALED - BigInt((driver.usedPercent as Percent).value);
  const base: OverviewHintView = {
    kind: "ok",
    windowKey: driver.windowKey,
    accountScope: driver.accountScope,
    remainingUpperBoundPercent: percent(remaining),
    ...(driver.resetsAtMs !== undefined ? { resetsAtMs: driver.resetsAtMs } : {}),
    observedAtMs: driver.observedAtMs,
  };
  // Data integrity suppresses advice (pill rule): an aged observation
  // is a data notice, not a reason to switch or wait.
  if (windows.freshness === "stale" || windows.freshness === "may_be_stale") {
    return hintSection({ ...base, kind: "observation_old" }, false);
  }
  // Data integrity suppresses advice (pill rule): an unknown window
  // in the driver's scope means the picture is partial.
  const scopePartial = rows.some((r) =>
    r.accountScope === driver.accountScope &&
    (r.status !== "ok" || r.usedPercent === undefined));
  if (scopePartial || windows.completeness === "partial") {
    return hintSection({ ...base, kind: "partial" }, true);
  }
  const resetSoon = driver.resetsAtMs !== undefined &&
    driver.resetsAtMs > nowMs && driver.resetsAtMs - nowMs <= RESET_SOON_MS;
  if (remaining <= WARN_REMAINING_SCALED) {
    const tightLevel = remaining <= BLOCK_REMAINING_SCALED ? "block" as const : "warn" as const;
    return hintSection(
      { ...base, kind: resetSoon ? "reset_soon" : "tight", tightLevel },
      false,
    );
  }
  return hintSection(base, false);
}

/** Percent-of-cap from a monthly-allowance share (both scaled by
 *  1e6; 100% = FULL_SCALED). Half-up so a positive share never
 *  floors to an invisible exactly-zero segment. */
function shareOfCap(monthlyScaled: bigint, capPercent: number): bigint {
  const capScaled = BigInt(Math.round(capPercent * 1_000_000));
  if (capScaled <= 0n) return 0n;
  return (monthlyScaled * FULL_SCALED + capScaled / 2n) / capScaled;
}

interface BarComputation {
  readonly spec: WindowSpec;
  readonly segments: OverviewBarSegmentView[];
  readonly totalOfCap: bigint;
  readonly incomplete: boolean;
  readonly overflow: boolean;
  readonly observedUsed?: bigint;
  readonly factsInWindow: OverviewReadInputs["facts"][number][];
}

function computeBar(
  nowMs: number,
  inputs: OverviewReadInputs,
  spec: WindowSpec,
  allHistory: boolean,
  observedUsed: bigint | undefined,
  tierKey: string,
): BarComputation {
  const interval = allHistory
    ? { startMs: 0, endMs: Number.MAX_SAFE_INTEGER }
    : windowInterval(spec, nowMs);
  const inWindow = inputs.facts.filter((f) =>
    f.timestampMs <= nowMs && f.timestampMs >= interval.startMs && f.timestampMs < interval.endMs);
  const shares = computedModelShares({
    facts: inWindow, snapshots: inputs.snapshots, tierKey, plans: inputs.plans,
  });
  const amountByModel = new Map<string, { amount: bigint; includesEstimates: boolean }>();
  const countByModel = new Map<string, number>();
  for (const f of inWindow) {
    if (f.providerId === undefined || f.modelId === undefined) continue;
    const key = `${f.providerId}\u0000${f.modelId}`;
    if (f.completeness === "partial") continue;
    const share = factQuotaShareScaled(f, inputs.snapshots, tierKey, inputs.plans);
    if (share === undefined) continue;
    // The amount next to a share covers the SAME facts the share did,
    // so it is never "unknown" while the share is known. A basis other
    // than at_time is labelled as an estimate, never merged silently.
    const known = amountByModel.get(key) ?? { amount: 0n, includesEstimates: false };
    known.amount += f.exactScaledUsd;
    if (f.pricingBasis !== "at_time") known.includesEstimates = true;
    amountByModel.set(key, known);
    countByModel.set(key, (countByModel.get(key) ?? 0) + 1);
  }
  const segments: OverviewBarSegmentView[] = [];
  let total = 0n;
  for (const s of shares) {
    const key = `${s.providerId}\u0000${s.modelId}`;
    const ofCap = shareOfCap(s.computedSharePercentScaled, spec.capPercent);
    total += ofCap;
    const known = amountByModel.get(key);
    segments.push({
      kind: "model",
      provider: s.providerId,
      model: s.modelId,
      shareOfCapPercent: percent(ofCap),
      shareOfMonthPercent: percent(s.computedSharePercentScaled),
      ...(known !== undefined ? { amount: exactCost(known.amount) } : {}),
      ...(known?.includesEstimates === true ? { amountIncludesEstimates: true } : {}),
      facts: countOf(countByModel.get(key) ?? 0),
    });
  }
  const unpricedInWindow = (inputs.unpricedFacts ?? []).some((u) =>
    isGoBilledProvider(u.providerId) &&
    u.timestampMs <= nowMs && u.timestampMs >= interval.startMs && u.timestampMs < interval.endMs);
  const partialInWindow = inWindow.some((f) =>
    f.completeness === "partial" && isGoBilledProvider(f.providerId));
  // Only a Go-billed full fact can be quota-relevant but unresolved:
  // another provider's fact is spend-only and never makes the bar
  // incomplete. A fallback-basis Go fact is still a real contributor
  // with an unknown exact share.
  const shareMissingInWindow = inWindow.some((f) =>
    f.completeness === "full" && isGoBilledProvider(f.providerId) &&
    factQuotaShareScaled(f, inputs.snapshots, tierKey, inputs.plans) === undefined);
  const incomplete = partialInWindow || unpricedInWindow || shareMissingInWindow ||
    inputs.unpricedTruncated;
  return { spec, segments, totalOfCap: total, incomplete, overflow: total > FULL_SCALED, observedUsed, factsInWindow: inWindow };
}

function buildWindowBar(
  nowMs: number,
  inputs: OverviewReadInputs,
  windowRows: readonly ResidualWindowView[],
  tierKey: string,
  version: ReturnType<typeof resolveReportTier>["version"],
): Section<OverviewWindowBarView> {
  const opts: EnvelopeOptions = {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["provider_usage", "sidecar", "go"] },
    freshness: "unknown",
  };
  try {
    const resetsByKey: Record<string, number | undefined> = {};
    for (const row of inputs.residuals) {
      if (row.kind !== "observed" || row.accountScope !== "opencode-go") continue;
      if (row.status !== "ok" || !isOpaqueId(row.observationId)) continue;
      if (!Number.isSafeInteger(row.observedAtMs) || row.observedAtMs > nowMs) continue;
      const key = SAFE_TOKEN_RE.test(row.windowKey) ? row.windowKey : undefined;
      if (key !== undefined && row.resetsAtMs !== undefined &&
          Number.isSafeInteger(row.resetsAtMs) && row.resetsAtMs > row.observedAtMs &&
          resetsByKey[key] === undefined) {
        resetsByKey[key] = row.resetsAtMs;
      }
    }
    const { specs, basis } = buildReportWindowSpecs({
      version,
      resetsByKey,
      hasProviderSnapshot: inputs.residuals.some((r) => r.kind === "observed"),
      nowMs,
    });
    const allHistory = basis === "all_history_no_plan";
    const observedFor = (key: string): ResidualWindowView | undefined =>
      windowRows
        .filter((w) => w.windowKey === key && w.status === "ok" && w.usedPercent !== undefined)
        .sort((a, b) => b.observedAtMs - a.observedAtMs)[0];
    // Selected window: tightest usable observed window (driver rule),
    // else the spec with the largest computed cap use, else monthly.
    let chosen: BarComputation | undefined;
    const usableObserved = windowRows.filter((w) =>
      w.status === "ok" && w.usedPercent !== undefined && w.resetPassed !== true &&
      specs.some((s) => s.key === w.windowKey));
    if (usableObserved.length > 0 && !allHistory) {
      const driver = [...usableObserved].sort((a, b) => {
        const ra = FULL_SCALED - BigInt((a.usedPercent as Percent).value);
        const rb = FULL_SCALED - BigInt((b.usedPercent as Percent).value);
        if (ra !== rb) return ra < rb ? -1 : 1;
        const ta = a.resetsAtMs ?? Number.MAX_SAFE_INTEGER;
        const tb = b.resetsAtMs ?? Number.MAX_SAFE_INTEGER;
        if (ta !== tb) return tb - ta;
        return windowOrder(a.windowKey) - windowOrder(b.windowKey);
      })[0] as ResidualWindowView;
      const spec = specs.find((s) => s.key === driver.windowKey) as WindowSpec;
      chosen = computeBar(nowMs, inputs, spec, false, BigInt(driver.usedPercent?.value as string), tierKey);
    } else {
      let best: BarComputation | undefined;
      for (const spec of specs) {
        const obs = observedFor(spec.key);
        const c = computeBar(nowMs, inputs, spec, allHistory,
          obs?.usedPercent !== undefined ? BigInt(obs.usedPercent.value) : undefined, tierKey);
        if (best === undefined || c.totalOfCap > best.totalOfCap) best = c;
      }
      chosen = best ?? computeBar(nowMs, inputs, specs[0] as WindowSpec, allHistory, undefined, tierKey);
      if (chosen.totalOfCap === 0n) {
        const monthly = specs.find((s) => s.key === "monthly");
        if (monthly !== undefined && monthly.key !== chosen.spec.key) {
          const obs = observedFor(monthly.key);
          chosen = computeBar(nowMs, inputs, monthly, allHistory,
            obs?.usedPercent !== undefined ? BigInt(obs.usedPercent.value) : undefined, tierKey);
        }
      }
    }

    const segments: OverviewBarSegmentView[] = [...chosen.segments];
    let remainder = 0n;
    let unknown = 0n;
    if (!chosen.overflow) {
      const rest = FULL_SCALED - chosen.totalOfCap;
      if (chosen.observedUsed !== undefined) {
        const gap = chosen.observedUsed - chosen.totalOfCap;
        unknown = chosen.incomplete && gap > 0n ? gap : 0n;
        remainder = rest > unknown ? rest - unknown : 0n;
      } else if (chosen.incomplete) {
        unknown = rest;
      } else {
        remainder = rest;
      }
    }
    if (unknown > 0n) segments.push({ kind: "unknown", shareOfCapPercent: percent(unknown) });
    if (remainder > 0n) segments.push({ kind: "remainder", shareOfCapPercent: percent(remainder) });
    const interval = allHistory
      ? { startMs: 0, endMs: Number.MAX_SAFE_INTEGER }
      : windowInterval(chosen.spec, nowMs);
    const data: OverviewWindowBarView = {
      windowKey: chosen.spec.key,
      accountScope: "opencode-go",
      capPercent: percent(BigInt(Math.round(chosen.spec.capPercent * 1_000_000))),
      ...(chosen.observedUsed !== undefined
        ? { observedUsedPercent: percent(chosen.observedUsed) } : {}),
      ...(chosen.segments.length > 0 ? { computedUsedPercentOfCap: percent(chosen.totalOfCap) } : {}),
      intervalStartMs: interval.startMs,
      intervalEndMs: Math.min(interval.endMs, Number.MAX_SAFE_INTEGER),
      ...(observedFor(chosen.spec.key)?.resetsAtMs !== undefined
        ? { resetsAtMs: observedFor(chosen.spec.key)?.resetsAtMs } : {}),
      segments,
      incomplete: chosen.incomplete,
    };
    const barOpts: EnvelopeOptions = {
      ...opts,
      provenance: {
        ...provenanceForFacts(chosen.factsInWindow, inputs.snapshots, inputs.deviceId),
        sourceKinds: ["provider_usage", "sidecar", "go"],
      },
    };
    const unknowns = [
      ...(chosen.incomplete ? [makeUnknown("share", "insufficient_evidence")] : []),
      ...(chosen.overflow ? [makeUnknown("share", "invalid_data")] : []),
    ];
    return unknowns.length > 0 ? partialSection(data, unknowns, barOpts) : knownSection(data, barOpts);
  } catch {
    return unknownSection([makeUnknown("provider_window", "not_recorded")], opts);
  }
}

export function buildOverview(
  nowMs: number,
  inputs: OverviewReadInputs,
): import("./contract.js").ViewEnvelope<OverviewData> {
  const quota = buildQuota(nowMs, inputs);
  const quotaData = quota.data as NonNullable<typeof quota.data>;
  const windowsSection = quotaData.windows;
  const reconciliationSection = quotaData.reconciliation;

  const overviewWindows: OverviewWindowView[] = (windowsSection.data ?? []).map((w) => ({
    accountScope: w.accountScope,
    windowKey: w.windowKey,
    observationId: w.observationId,
    observedAtMs: w.observedAtMs,
    status: w.status,
    ...(w.usedPercent !== undefined ? { usedPercent: w.usedPercent } : {}),
    ...(w.usedPercent !== undefined
      ? { remainingUpperBoundPercent: percent(FULL_SCALED - BigInt(w.usedPercent.value)) }
      : {}),
    ...(w.resetsAtMs !== undefined ? { resetsAtMs: w.resetsAtMs } : {}),
    ...(w.resetPassed !== undefined ? { resetPassed: w.resetPassed } : {}),
  }));
  const windowsOpts: EnvelopeOptions = {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: windowsSection.provenance,
    freshness: windowsSection.freshness,
    ...(windowsSection.observedAtMs !== undefined ? { observedAtMs: windowsSection.observedAtMs } : {}),
    ...(windowsSection.notices.length > 0 ? { notices: windowsSection.notices } : {}),
  };
  const overviewWindowsSection: Section<readonly OverviewWindowView[]> =
    windowsSection.completeness === "unknown"
      ? unknownSection(windowsSection.unknown ?? [makeUnknown("provider_window", "request_failed")], windowsOpts)
      : windowsSection.completeness === "partial"
        ? partialSection(overviewWindows, windowsSection.unknown ?? [makeUnknown("provider_window", "insufficient_evidence")], windowsOpts)
        : knownSection(overviewWindows, windowsOpts);

  const hintSection = buildHint(nowMs, windowsSection);

  // --- Per-model cards -------------------------------------------------
  const tierInfo = resolveReportTier(inputs.plans, undefined, nowMs);
  const selectedFacts = inputs.facts.filter((f) => f.timestampMs <= nowMs);
  let shareByModel = new Map<string, bigint>();
  try {
    const shares = computedModelShares({
      facts: selectedFacts, snapshots: inputs.snapshots,
      tierKey: tierInfo.tier, plans: inputs.plans,
    });
    shareByModel = new Map(shares.map((s) => [`${s.providerId}\u0000${s.modelId}`, s.computedSharePercentScaled]));
  } catch {
    shareByModel = new Map();
  }

  const linesByFact = new Map<string, OverviewReadInputs["factLines"][number][]>();
  for (const line of inputs.factLines ?? []) {
    const list = linesByFact.get(line.factId) ?? [];
    list.push(line);
    linesByFact.set(line.factId, list);
  }

  interface ModelAgg {
    provider: string;
    model: string;
    facts: number;
    amount: bigint;
    hasAmount: boolean;
    shareAmount: bigint;
    shareAmountIncludesEstimates: boolean;
    otherAmounts: Map<string, { kind: "estimate" | "partial_estimate" | "known_subtotal"; basis: string; amount: bigint; facts: number }>;
    denominators: Set<string>;
    buckets: Map<OverviewBucket, { tokens: bigint; tokensKnown: boolean; amount: bigint; hasAmount: boolean }>;
  }
  const models = new Map<string, ModelAgg>();
  let partialFacts = 0;
  let unsafeIdentity = false;
  let linesMissing = inputs.factLinesMissing === true;
  const shareMissingFor = (provider: string, model: string): boolean =>
    selectedFacts.some((f) =>
      f.providerId === provider && f.modelId === model &&
      f.completeness === "full" && isGoBilledProvider(f.providerId) &&
      factQuotaShareScaled(f, inputs.snapshots, tierInfo.tier, inputs.plans) === undefined);

  for (const f of selectedFacts) {
    const providerOk = f.providerId !== undefined && SAFE_TOKEN_RE.test(f.providerId);
    const modelOk = f.modelId !== undefined && isBoundedToken(f.modelId);
    if (!providerOk || !modelOk) {
      if (f.providerId !== undefined || f.modelId !== undefined) unsafeIdentity = true;
      continue;
    }
    const provider = f.providerId as string;
    const model = f.modelId as string;
    const key = `${provider}\u0000${model}`;
    const agg = models.get(key) ?? {
      provider, model, facts: 0, amount: 0n, hasAmount: false,
      shareAmount: 0n, shareAmountIncludesEstimates: false,
      otherAmounts: new Map(),
      denominators: new Set<string>(),
      buckets: new Map(),
    };
    agg.facts++;
    const deno = resolveFactDenominator(f, inputs.snapshots, tierInfo.tier, inputs.plans);
    if (deno.kind === "episode_override" || deno.kind === "catalog_snapshot") {
      agg.denominators.add(deno.denominatorUsdMicros.toString());
    }
    // Money is never one mixed total: the at_time subtotal, the
    // share population and every other known basis stay separate.
    const addOther = (
      kind: "estimate" | "partial_estimate" | "known_subtotal",
      basis: string,
      amount: bigint,
    ): void => {
      if (amount === 0n) return; // a zero is not a subtotal to show
      const k = `${kind}\u0000${basis}`;
      const cur = agg.otherAmounts.get(k) ?? { kind, basis, amount: 0n, facts: 0 };
      cur.amount += amount;
      cur.facts++;
      agg.otherAmounts.set(k, cur);
    };
    const share = f.completeness === "partial"
      ? undefined
      : factQuotaShareScaled(f, inputs.snapshots, tierInfo.tier, inputs.plans);
    if (f.completeness === "partial") {
      partialFacts++;
      const basis = f.pricingBasis ?? "unknown";
      // A partial known-line sum is a guaranteed lower bound only within
      // the at_time basis; on a retroactive/fallback basis it is a
      // partial estimate that can sit above or below the real amount.
      addOther(
        basis === "at_time" ? "known_subtotal" : "partial_estimate",
        basis,
        f.knownExactScaledUsd,
      );
    } else if (f.pricingBasis === "at_time") {
      // Full at_time is the known-money population (same rule as
      // the spend list): estimates never mix into amounts.
      agg.amount += f.exactScaledUsd;
      agg.hasAmount = true;
      const lines = f.factId !== undefined ? linesByFact.get(String(f.factId)) : undefined;
      if (lines === undefined || lines.length === 0) {
        linesMissing = true;
      } else {
        for (const line of lines) {
          const bucket = bucketOf(line.kind);
          const cur = agg.buckets.get(bucket) ?? { tokens: 0n, tokensKnown: true, amount: 0n, hasAmount: false };
          cur.amount += line.exactScaledUsd;
          cur.hasAmount = true;
          if (line.unit === "tokens") {
            cur.tokens += line.count;
          } else {
            cur.tokensKnown = false;
          }
          agg.buckets.set(bucket, cur);
        }
      }
    } else if (f.pricingBasis !== "no_usage" && share === undefined) {
      // A non-at_time full sum (retroactive or fallback) is an
      // estimate: shown on its own basis, never as a total. When the
      // fact did contribute to the share, shareAmount already covers
      // it and repeating it here would double-count the same money.
      addOther("estimate", f.pricingBasis, f.exactScaledUsd);
    }
    if (f.completeness !== "partial" && share !== undefined) {
      agg.shareAmount += f.exactScaledUsd;
      if (f.pricingBasis !== "at_time") agg.shareAmountIncludesEstimates = true;
    }
    models.set(key, agg);
  }

  const bucketOrder: readonly OverviewBucket[] = ["input", "cache_read", "cache_write", "output", "other"];
  const priceSnapshotIds = new Set<string>();
  const catalogFor = (provider: string, model: string) => {
    let best: { fetchedAtMs: number; id: string; model: ReturnType<typeof resolveCatalogModel> } | undefined;
    for (const snap of inputs.snapshots) {
      const resolved = resolveCatalogModel(snap, catalogProviderIdFor(provider), model);
      if (resolved === undefined) continue;
      if (best === undefined || snap.fetchedAtMs > best.fetchedAtMs ||
          (snap.fetchedAtMs === best.fetchedAtMs && String(snap.id) > best.id)) {
        best = { fetchedAtMs: snap.fetchedAtMs, id: String(snap.id), model: resolved };
      }
    }
    if (best !== undefined) priceSnapshotIds.add(best.id);
    return best?.model;
  };
  const modelViews: OverviewModelView[] = [...models.values()].map((agg) => {
    const share = shareByModel.get(`${agg.provider}\u0000${agg.model}`);
    const components: OverviewComponentView[] = bucketOrder.flatMap((bucket) => {
      const cur = agg.buckets.get(bucket);
      if (cur === undefined) return [];
      return [{
        bucket,
        ...(cur.tokensKnown ? { tokens: countOf(cur.tokens) } : {}),
        ...(cur.hasAmount ? { amount: exactCost(cur.amount) } : {}),
      }];
    });
    const catalogModel = catalogFor(agg.provider, agg.model);
    const era = eraOfModel(catalogModel);
    // Base-tier price per (kind, unit): the card price line is the
    // entry price; the full tier ladder lives on the model card.
    const priceByKind = new Map<string, { kind: TokenKind; micros: bigint; unit: "tokens" | "seconds" | "items" | "character" | "minute" | "second" | "image"; tier: number }>();
    for (const r of catalogModel?.rates ?? []) {
      const k = `${r.kind}\u0000${r.unit}`;
      const cur = priceByKind.get(k);
      if (cur === undefined || r.tierMinContextTokens < cur.tier) {
        priceByKind.set(k, { kind: r.kind, micros: r.usdMicrosPerMillionTokens, unit: r.unit, tier: r.tierMinContextTokens });
      }
    }
    const prices = [...priceByKind.values()]
      .sort((a, b) => a.kind.localeCompare(b.kind))
      .map((p) => ({ kind: p.kind, rate: listRate(p.micros, p.unit) }));
    const singleDenominator = agg.denominators.size === 1
      ? ([...agg.denominators][0] as string) : undefined;
    const otherAmounts = [...agg.otherAmounts.values()]
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.basis.localeCompare(b.basis))
      .map((o) => ({ kind: o.kind, basis: o.basis, amount: exactCost(o.amount), facts: countOf(o.facts) }));
    return {
      provider: agg.provider,
      model: agg.model,
      ...(era !== "unknown" ? { era } : {}),
      ...(prices.length > 0 ? { prices } : {}),
      ...(singleDenominator !== undefined
        ? { denominator: { unit: "go_denominator_USD_micros", value: singleDenominator } satisfies QuotaDenominator }
        : {}),
      // Standalone v2 has no host catalog input: unreported, never
      // guessed. The field stays in the DTO; the primary screen
      // surfaces it only when a restriction is actually reported.
      hostAllowed: "unreported" as const,
      ...(share !== undefined ? { share: percent(share) } : {}),
      ...(share !== undefined ? { shareAmount: exactCost(agg.shareAmount) } : {}),
      ...(share !== undefined && agg.shareAmountIncludesEstimates
        ? { shareAmountIncludesEstimates: true } : {}),
      ...(agg.hasAmount ? { amount: exactCost(agg.amount) } : {}),
      ...(otherAmounts.length > 0 ? { otherAmounts } : {}),
      facts: countOf(agg.facts),
      components,
    };
  }).sort((a, b) => {
    const sa = a.share !== undefined ? BigInt(a.share.value) : undefined;
    const sb = b.share !== undefined ? BigInt(b.share.value) : undefined;
    if (sa !== undefined && sb !== undefined && sa !== sb) return sa > sb ? -1 : 1;
    if (sa !== undefined && sb === undefined) return -1;
    if (sa === undefined && sb !== undefined) return 1;
    const aa = a.amount !== undefined ? BigInt(a.amount.value)
      : a.shareAmount !== undefined ? BigInt(a.shareAmount.value) : 0n;
    const ab = b.amount !== undefined ? BigInt(b.amount.value)
      : b.shareAmount !== undefined ? BigInt(b.shareAmount.value) : 0n;
    if (aa !== ab) return aa > ab ? -1 : 1;
    return a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model);
  });

  const selectedUnpriced = (inputs.unpricedFacts ?? []).filter((u) => u.timestampMs <= nowMs);
  const anyShareMissing = modelViews.some((m) => shareMissingFor(m.provider, m.model));
  const modelsUnknowns = [
    ...(partialFacts > 0 || selectedUnpriced.length > 0 || inputs.unpricedTruncated
      ? [makeUnknown("facts", "insufficient_evidence")] : []),
    ...(linesMissing ? [makeUnknown("tokens", "insufficient_evidence")] : []),
    ...(anyShareMissing ? [makeUnknown("share", "insufficient_evidence")] : []),
    ...(unsafeIdentity ? [makeUnknown("facts", "invalid_data")] : []),
  ];
  const factProvenance = provenanceForFacts(selectedFacts, inputs.snapshots, inputs.deviceId);
  const provenanceSnapshots = new Map<string, NonNullable<typeof factProvenance.snapshots>[number]>();
  for (const s of factProvenance.snapshots ?? []) provenanceSnapshots.set(s.id, s);
  for (const snap of inputs.snapshots) {
    if (!priceSnapshotIds.has(String(snap.id)) || !isOpaqueId(snap.id)) continue;
    provenanceSnapshots.set(snap.id, {
      id: snap.id,
      sourceKind: snap.sourceKind,
      fetchedAtMs: snap.fetchedAtMs,
      ...(snap.lastSeenAtMs !== undefined ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
    });
  }
  const modelsOpts: EnvelopeOptions = {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: {
      ...factProvenance,
      snapshots: [...provenanceSnapshots.values()].sort((a, b) => a.id.localeCompare(b.id)),
      sourceKinds: ["sidecar", "go"],
    },
    coverage: quota.coverage ?? {
      scope: "selection",
      devicesIncluded: [],
      unattributed: false,
      complete: false,
    },
    freshness: "not_applicable",
  };
  const modelsSection: Section<readonly OverviewModelView[]> = modelsUnknowns.length > 0
    ? partialSection(modelViews, modelsUnknowns, modelsOpts)
    : knownSection(modelViews, modelsOpts);

  const windowBarSection = buildWindowBar(
    nowMs, inputs, windowsSection.data ?? [], tierInfo.tier, tierInfo.version,
  );
  const planProvider = tierInfo.version !== undefined
    ? inputs.plans.find((p) => p.versions.some((v) => v.id === tierInfo.version?.id))?.providerId
    : undefined;
  const data: OverviewData = {
    ...(planProvider !== undefined ? { planProvider } : {}),
    ...(tierInfo.version !== undefined ? { planTier: tierInfo.tier } : {}),
    windows: overviewWindowsSection,
    hint: hintSection,
    windowBar: windowBarSection,
    models: modelsSection,
    reconciliation: reconciliationSection,
  };
  return aggregateEnvelope(data, [overviewWindowsSection, hintSection, windowBarSection, modelsSection, reconciliationSection], {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: quota.provenance,
    ...(quota.coverage !== undefined ? { coverage: quota.coverage } : {}),
  });
}
