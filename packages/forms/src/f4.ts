// F4 plan, windows and limits projection (design §3 F4, §4.6).
// Episodes are [from, to) intervals and unattributed gaps stay
// gaps. Windows are a discriminated union: real plan specs,
// provider-reset-derived grids (assumed fields named), or
// all-history aggregation with no spec/reset/pace at all —
// windowPace is never called for the all-history form, even
// though the CLI supports an interval override there.

import {
  exactCost, isOpaqueId, percent,
  type DenominatorRowView, type EraRowView, type Percent, type PlanData,
  type PlanEpisodeView, type PlanGapView, type PlanWindowView, type Section,
  type SubscriptionMonthlyPrice, type ViewEnvelope, type WindowPaceView, type WindowSpecView,
} from "./contract.js";
import {
  aggregateEnvelope, knownSection, makeNotice, makeUnknown, partialSection,
  unknownSection, type EnvelopeOptions,
} from "./envelope.js";
import type { PlanReadInputs } from "./read-facade.js";
import type { PlanSelectors } from "./selectors.js";
import {
  buildReportWindowSpecs, resolveReportTier,
} from "../../../src/core/report-read.js";
import { windowPace, type UsagePoint } from "../../../src/core/plan.js";
import {
  comparePlanEras, computedModelShares, factQuotaShareScaled,
  resolveFactDenominator, totalComputedShare,
} from "../../../src/core/reconcile.js";
import {
  planVersionAt, planVersionKind,
  type Plan, type PlanVersion, type WindowSpec,
} from "../../../src/domain/plans.js";

const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function safeToken(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_TOKEN_RE.test(value) ? value : undefined;
}
/** Display token for provider/model ids: like safeToken but '/'
 * (present in real model ids and aliases) is allowed. Slash ids
 * are validated SEGMENT by segment: empty, '.' and '..' segments
 * are rejected so a path like private/../../fixture.json can never
 * pose as a model id (the regex already excludes '\' and controls). */
const SAFE_MODEL_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
function safeModelToken(value: string | undefined): string | undefined {
  if (value === undefined || !SAFE_MODEL_TOKEN_RE.test(value)) return undefined;
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return undefined;
  }
  return value;
}
function safeMs(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function windowSpecView(spec: WindowSpec): WindowSpecView | undefined {
  if (safeToken(spec.key) === undefined) return undefined;
  if (!safeMs(spec.anchorMs)) return undefined;
  if (!(spec.capPercent > 0) || spec.capPercent > 100) return undefined;
  const capPercent: Percent = percent(BigInt(Math.round(spec.capPercent * 1_000_000)));
  if (spec.kind === "fixed") {
    if (!safeMs(spec.lengthMs) || (spec.lengthMs as number) <= 0) return undefined;
    return {
      key: spec.key,
      kind: "fixed",
      lengthMs: spec.lengthMs as number,
      anchorMs: spec.anchorMs,
      capPercent,
    };
  }
  if (spec.kind === "calendarMonthly") {
    return { key: spec.key, kind: "calendarMonthly", anchorMs: spec.anchorMs, capPercent };
  }
  return undefined;
}

interface ResolvedEpisode {
  readonly plan: Plan;
  readonly version: PlanVersion;
}

function episodesOf(
  plans: readonly Plan[],
  provider: string | undefined,
  tier: string | undefined,
): ResolvedEpisode[] {
  const out: ResolvedEpisode[] = [];
  for (const plan of plans) {
    if (provider !== undefined && plan.providerId !== provider) continue;
    for (const version of plan.versions) {
      if (tier !== undefined && version.tierKey !== tier) continue;
      out.push({ plan, version });
    }
  }
  out.sort((a, b) =>
    a.version.effectiveFromMs - b.version.effectiveFromMs ||
    a.plan.providerId.localeCompare(b.plan.providerId) ||
    a.version.tierKey.localeCompare(b.version.tierKey));
  return out;
}

function buildPaceSection(
  nowMs: number,
  asOfMs: number,
  spec: WindowSpec,
  usagePoints: readonly UsagePoint[],
  missingShareTimestamps: readonly number[],
  completeCoverage: boolean,
  devicesIncluded: readonly string[],
  unattributed: boolean,
  localDeviceId?: string,
  unpricedTruncated = false,
): Section<WindowPaceView> {
  const paceOpts = (complete: boolean): EnvelopeOptions => ({
    asOfMs,
    generatedAtMs: nowMs,
    provenance: {
      sourceKinds: ["sidecar"],
      devices: [
        ...devicesIncluded.map((id) => ({
          deviceId: id,
          origin: (localDeviceId !== undefined && id === localDeviceId
            ? "local" : "imported") as "local" | "imported",
          ...(localDeviceId === undefined || id !== localDeviceId
            ? { sourceDeviceId: id } : {}),
        })),
        ...(unattributed ? [{ origin: "unknown" as const }] : []),
      ],
    },
    freshness: "not_applicable",
    coverage: {
      scope: "selection",
      devicesIncluded: [...devicesIncluded],
      unattributed,
      complete,
    },
  });
  try {
    const pace = windowPace({ spec, atMs: asOfMs, usage: usagePoints });
    // Facts whose quota share could not be computed (missing
    // snapshot/denominator, partial, fallback) are missing
    // contributors, not zeros: an incomplete sum is unknown here,
    // never a known 0% and never exhaustion-bearing.
    const missingInWindow = unpricedTruncated || missingShareTimestamps.some((t) =>
      t >= pace.interval.startMs && t < pace.interval.endMs);
    if (missingInWindow) {
      return unknownSection(
        [makeUnknown("share", "insufficient_evidence")],
        paceOpts(false),
      );
    }
    const inWindow = usagePoints.filter((p) =>
      p.timestampMs >= pace.interval.startMs && p.timestampMs < pace.interval.endMs);
    const bounded = pace.interval.endMs > pace.interval.startMs &&
      Number.isSafeInteger(pace.interval.endMs);
    const exhaustion = completeCoverage && bounded && inWindow.length > 0 &&
      pace.minutesToExhaustionAtPace !== undefined
      ? asOfMs + pace.minutesToExhaustionAtPace * 60_000 : undefined;
    return knownSection<WindowPaceView>({
      interval: pace.interval,
      usedSharePercent: percent(pace.usedPercentScaled),
      capUsedPercent: percent(pace.capUsedPercentScaled),
      resetsAtMs: pace.interval.endMs,
      ...(exhaustion !== undefined && safeMs(exhaustion) ? { exhaustionEstimateMs: exhaustion } : {}),
    }, paceOpts(completeCoverage));
  } catch {
    return unknownSection([makeUnknown("plan", "invalid_data")], paceOpts(false));
  }
}

export function buildPlan(
  nowMs: number,
  inputs: PlanReadInputs,
  sel: Extract<PlanSelectors, { kind: "ok" }>,
): ViewEnvelope<PlanData> {
  const asOfMs = sel.asOfMs;
  const invalidVersions = new Set(inputs.invalidPlanVersionIds);
  const episodes = episodesOf(inputs.plans, sel.provider, sel.tier);

  const sectionOpts = (extra: Partial<EnvelopeOptions> = {}): EnvelopeOptions => ({
    asOfMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    freshness: "not_applicable",
    ...extra,
  });

  const invalidPriceVersions = new Set(inputs.invalidPriceVersionIds);
  const invalidKindVersions = new Set(inputs.invalidKindVersionIds);

  // Episodes. A broken stored price is omitted (never shown as a
  // free 0) and marks the episodes section partial below.
  const episodeViews: PlanEpisodeView[] = [];
  let episodeInvalidPrice = false;
  for (const { plan, version } of episodes) {
    if (!isOpaqueId(version.id) || !isOpaqueId(plan.id)) continue;
    // Unknown stored kind text: omit the episode entirely (the
    // length mismatch below marks the section partial); never
    // relabel it as a subscription.
    if (invalidKindVersions.has(version.id)) continue;
    const providerTok = safeToken(plan.providerId);
    const tierTok = safeToken(version.tierKey);
    if (providerTok === undefined || tierTok === undefined || !safeMs(version.effectiveFromMs)) continue;
    if (invalidPriceVersions.has(version.id)) episodeInvalidPrice = true;
    const price: SubscriptionMonthlyPrice | undefined =
      !invalidPriceVersions.has(version.id) && version.monthlyPriceUsdMicros >= 0n
        ? { unit: "subscription_USD_micros_per_month", value: version.monthlyPriceUsdMicros.toString() }
        : undefined;
    episodeViews.push({
      id: plan.id,
      planVersionId: version.id,
      provider: providerTok,
      tier: tierTok,
      kind: planVersionKind(version),
      ...(price !== undefined ? { price } : {}),
      fromMs: version.effectiveFromMs,
      ...(safeMs(version.effectiveToMs) ? { toMs: version.effectiveToMs } : {}),
    });
  }
  const episodesSection: Section<readonly PlanEpisodeView[]> =
    episodes.length - episodeViews.length > 0 || episodeInvalidPrice
      ? partialSection(episodeViews, [makeUnknown("plan", "invalid_data")], sectionOpts())
      : knownSection(episodeViews, sectionOpts());

  // Gaps per provider timeline: an unattributed gap stays a gap.
  const gaps: PlanGapView[] = [];
  const byProvider = new Map<string, { from: number; to?: number }[]>();
  for (const { plan, version } of episodes) {
    if (!safeMs(version.effectiveFromMs)) continue;
    const list = byProvider.get(plan.providerId) ?? [];
    list.push({
      from: version.effectiveFromMs,
      ...(safeMs(version.effectiveToMs) ? { to: version.effectiveToMs } : {}),
    });
    byProvider.set(plan.providerId, list);
  }
  for (const list of byProvider.values()) {
    list.sort((a, b) => a.from - b.from);
    let coveredUntil: number | undefined;
    for (const ep of list) {
      if (coveredUntil !== undefined && ep.from > coveredUntil) {
        gaps.push({ fromMs: coveredUntil, toMs: ep.from });
      }
      coveredUntil = ep.to === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(coveredUntil ?? 0, ep.to);
    }
  }
  gaps.sort((a, b) => a.fromMs - b.fromMs);
  const gapsSection: Section<readonly PlanGapView[]> = knownSection(gaps, sectionOpts());

  // Windows: resolve the episode covering asOf for the selected
  // provider/tier (default: Go current, assumed tier labelled).
  const tierInfo = resolveReportTier(
    inputs.plans.filter((p) => sel.provider === undefined || p.providerId === sel.provider),
    sel.tier,
    asOfMs,
  );
  const selectedProvider = sel.provider ?? "opencode-go";
  let covering: ResolvedEpisode | undefined;
  for (const ep of episodes) {
    if (ep.plan.providerId !== selectedProvider) continue;
    if (sel.tier !== undefined && ep.version.tierKey !== sel.tier) continue;
    let covers = false;
    try {
      covers = planVersionAt({ ...ep.plan, versions: [ep.version] }, asOfMs) !== undefined;
    } catch { covers = false; }
    if (covers) covering = ep;
  }
  const coveringVersion = covering?.version;

  // Usage points for pace measures (own-era quota shares only),
  // scoped to the selected provider and to facts at or before asOf.
  // Facts in scope whose share cannot be computed are tracked as
  // missing contributors per window (never silently dropped).
  const usagePoints: UsagePoint[] = [];
  const missingShareTimestamps: number[] = [];
  let unattributed = false;
  const deviceSet = new Set<string>();
  for (const f of inputs.facts) {
    if (!safeMs(f.timestampMs) || f.timestampMs > asOfMs) continue;
    if (f.providerId !== selectedProvider) continue;
    if (f.deviceId === undefined) unattributed = true;
    else if (isOpaqueId(String(f.deviceId))) deviceSet.add(String(f.deviceId));
    const share = factQuotaShareScaled(f, inputs.snapshots, tierInfo.tier, inputs.plans);
    if (share === undefined) {
      missingShareTimestamps.push(f.timestampMs);
      continue;
    }
    usagePoints.push({ timestampMs: f.timestampMs, sharePercentScaled: share });
  }
  for (const u of inputs.unpricedFacts) {
    if (u.providerId === selectedProvider && u.timestampMs <= asOfMs) {
      missingShareTimestamps.push(u.timestampMs);
      if (u.deviceId !== undefined && isOpaqueId(u.deviceId)) deviceSet.add(u.deviceId);
      else if (u.deviceId === undefined) unattributed = true;
    }
  }
  const devicesIncluded = [...deviceSet].sort();
  const coverageComplete = !unattributed && usagePoints.length > 0;

  // Union scope for outer/eras/denominators coverage: denominators
  // and eras aggregate every provider, so their coverage and
  // provenance.devices must name the actual union of device inputs
  // (not only the selected provider's), with missing contributors
  // from any provider breaking completeness.
  const unionSet = new Set<string>();
  let unionUnattributed = false;
  let unionMissing = 0;
  for (const f of inputs.facts) {
    if (!safeMs(f.timestampMs) || f.timestampMs > asOfMs) continue;
    // Union scope follows the requested provider filter: with an
    // explicit provider, other providers' contributions never claim
    // or break this view's coverage. Without a filter, the union is
    // every provider actually present in the sections above.
    if (sel.provider !== undefined && f.providerId !== sel.provider) continue;
    if (f.deviceId === undefined) unionUnattributed = true;
    else if (isOpaqueId(String(f.deviceId))) unionSet.add(String(f.deviceId));
    if (factQuotaShareScaled(f, inputs.snapshots, tierInfo.tier, inputs.plans) === undefined) {
      unionMissing++;
    }
  }
  for (const u of inputs.unpricedFacts) {
    if (u.timestampMs > asOfMs) continue;
    if (sel.provider !== undefined && u.providerId !== sel.provider) continue;
    unionMissing++;
    if (u.deviceId !== undefined && isOpaqueId(u.deviceId)) unionSet.add(u.deviceId);
    else if (u.deviceId === undefined) unionUnattributed = true;
  }
  const unionDevices = [...unionSet].sort();
  const unionComplete = !unionUnattributed && unionMissing === 0 && !inputs.unpricedTruncated;
  const unionDeviceEntries = [
    ...unionDevices.map((id) => ({
      deviceId: id,
      origin: (inputs.deviceId !== undefined && id === String(inputs.deviceId)
        ? "local" : "imported") as "local" | "imported",
      ...(inputs.deviceId === undefined || id !== String(inputs.deviceId)
        ? { sourceDeviceId: id } : {}),
    })),
    ...(unionUnattributed ? [{ origin: "unknown" as const }] : []),
  ];

  // A derived grid needs a usable stored reset per window key:
  // recognized status, an observation available at asOf
  // (observedAtMs <= asOfMs — never a future observation for a
  // historical slice), and a reset still ahead of asOf. An expired
  // reset is historical evidence at most, not a live countdown:
  // without a usable reset the view falls back to all-history.
  // The facade selects the latest usable row per key at asOf.
  // A bounded selection can still show its supported grids, marked partial.
  const residualsForScope = inputs.residuals.filter(
    (r) => r.accountScope === selectedProvider,
  );
  const usableResetByKey = new Map<string, (typeof residualsForScope)[number]>();
  for (const r of residualsForScope) {
    if (r.kind !== "observed" || r.status !== "ok") continue;
    if (!safeMs(r.resetsAtMs) || !safeMs(r.observedAtMs)) continue;
    if (r.observedAtMs > asOfMs) continue;
    if (r.resetsAtMs <= asOfMs) continue;
    if (!isOpaqueId(r.observationId)) continue;
    if (!usableResetByKey.has(r.windowKey)) usableResetByKey.set(r.windowKey, r);
  }
  const resetsByKey: Record<string, number | undefined> = {};
  for (const [key, row] of usableResetByKey) resetsByKey[key] = row.resetsAtMs;
  const hasUsableReset = usableResetByKey.size > 0;

  let windowsSection: Section<readonly PlanWindowView[]>;
  const planVersionInvalid = coveringVersion !== undefined && invalidVersions.has(coveringVersion.id);
  const validPlanSpecs = coveringVersion !== undefined && !planVersionInvalid
    ? (coveringVersion.windows ?? []).flatMap((s) => {
        const v = windowSpecView(s);
        return v === undefined ? [] : [{ spec: s, view: v }];
      })
    : [];
  const planSpecsInvalid = coveringVersion !== undefined &&
    (planVersionInvalid || !isOpaqueId(coveringVersion.id) ||
      validPlanSpecs.length !== (coveringVersion.windows?.length ?? 0));

  if (coveringVersion !== undefined && planVersionInvalid) {
    // Invalid windows JSON is an invalid block, never an empty plan
    // and never a silently substituted assumed grid. This branch
    // wins over derived/all-history fallbacks below.
    windowsSection = unknownSection(
      [makeUnknown("plan", "invalid_data")], sectionOpts(),
    );
  } else if (coveringVersion !== undefined && coveringVersion.windows.length > 0 &&
      validPlanSpecs.length > 0) {
    const views: PlanWindowView[] = validPlanSpecs.map(({ spec, view }) => ({
      basis: "plan" as const,
      // Stored ids are validated before projection: a non-opaque
      // planVersionId is omitted (section partial invalid_data
      // above), never echoed into the DTO (blocker G4).
      ...(isOpaqueId(coveringVersion.id) ? { planVersionId: coveringVersion.id } : {}),
      spec: view,
      pace: buildPaceSection(nowMs, asOfMs, spec, usagePoints, missingShareTimestamps, coverageComplete, devicesIncluded, unattributed, inputs.deviceId, inputs.unpricedTruncated),
    }));
    windowsSection = planSpecsInvalid
      ? partialSection(views, [makeUnknown("plan", "invalid_data")], sectionOpts())
      : knownSection(views, sectionOpts());
  } else if (hasUsableReset) {
    const { specs } = buildReportWindowSpecs({
      version: undefined,
      resetsByKey,
      hasProviderSnapshot: true,
      nowMs: asOfMs,
    });
    const views: PlanWindowView[] = [];
    let anyInvalid = false;
    for (const spec of specs) {
      // Only keys with a usable stored reset get a derived row;
      // each row references the observation that supplied its reset.
      const row = usableResetByKey.get(spec.key);
      const view = windowSpecView(spec);
      if (row === undefined) continue;
      if (view === undefined || !isOpaqueId(row.observationId)) {
        anyInvalid = true;
        continue;
      }
      views.push({
        basis: "derived_from_provider_resetsAt",
        observationId: row.observationId,
        observedAtMs: row.observedAtMs,
        spec: view,
        assumedFields: spec.kind === "fixed" ? ["lengthMs", "capPercent"] : ["capPercent"],
        pace: buildPaceSection(nowMs, asOfMs, spec, usagePoints, missingShareTimestamps, coverageComplete, devicesIncluded, unattributed, inputs.deviceId, inputs.unpricedTruncated),
      });
    }
    windowsSection = views.length === 0
      ? unknownSection([makeUnknown("plan", "invalid_data")], sectionOpts())
      : anyInvalid
        ? partialSection(views, [makeUnknown("plan", "invalid_data")], sectionOpts())
        : inputs.residualsTruncated
          ? partialSection(views, [makeUnknown("observations", "insufficient_evidence")], sectionOpts())
          : knownSection(views, sectionOpts({
            notices: [makeNotice("assumption_used", "warning")],
          }));
  } else {
    // all_history_no_plan: aggregation bounds + known computed sums
    // only. No spec, reset, countdown or pace is shown.
    const providerFacts = inputs.facts.filter((f) =>
      f.providerId === selectedProvider && safeMs(f.timestampMs) && f.timestampMs <= asOfMs);
    // History bounds cover the whole selected population, including
    // unpriced revisions (an earlier unpriced row must not fall
    // outside the window the completeness check then ignores).
    const unpricedInScope = inputs.unpricedFacts.filter((u) =>
      u.providerId === selectedProvider && u.timestampMs <= asOfMs);
    // Loop minimum: spreading 100k+ timestamps into Math.min throws
    // RangeError on long histories.
    let minBound = Number.MAX_SAFE_INTEGER;
    for (const f of providerFacts) if (f.timestampMs < minBound) minBound = f.timestampMs;
    for (const u of unpricedInScope) if (u.timestampMs < minBound) minBound = u.timestampMs;
    const fromMs = minBound === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, minBound);
    const shares = computedModelShares({
      facts: providerFacts, snapshots: inputs.snapshots,
      tierKey: tierInfo.tier, plans: inputs.plans,
    });
    const views: PlanWindowView[] = [{
      basis: "all_history_no_plan",
      fromMs,
      toMs: asOfMs,
      ...(shares.length > 0 ? { computedShare: percent(totalComputedShare(shares)) } : {}),
    }];
    // A partial computed share over an incomplete fact set is
    // disclosed, never presented as a complete known total.
    const missingInHistory = inputs.unpricedTruncated ||
      missingShareTimestamps.some((t) => t >= fromMs);
    const historyUnknowns = [
      ...(missingInHistory ? [makeUnknown("share", "insufficient_evidence")] : []),
      ...(inputs.residualsTruncated
        ? [makeUnknown("observations", "insufficient_evidence")] : []),
    ];
    windowsSection = historyUnknowns.length > 0
      ? partialSection(views, historyUnknowns, sectionOpts())
      : knownSection(views, sectionOpts());
  }

  // A pace subsection that is unknown makes the windows section
  // partial as a whole — never a known section hiding unknown pace.
  if (windowsSection.completeness === "known" && windowsSection.data !== undefined) {
    const paceUnknowns = windowsSection.data.flatMap((w) =>
      "pace" in w ? (w.pace.unknown ?? []) : []);
    if (paceUnknowns.length > 0) {
      windowsSection = partialSection(windowsSection.data, paceUnknowns, sectionOpts());
    }
  }

  // Denominators resolve PER FACT exactly as factQuotaShareScaled
  // does: the fact's stamped episode (else its timestamp+provider
  // episode) supplies tier + override, and the fact's OWN snapshot
  // supplies the catalog denominator. Rows group by the actually
  // applied (provider, tier, model, source, version/snapshot), so
  // the displayed denominator is always the one the share used.
  const planVersionForFactF4 = (
    f: (typeof inputs.facts)[number],
  ): PlanVersion | undefined => {
    if (f.planVersionId !== undefined) {
      for (const plan of inputs.plans) {
        const found = plan.versions.find((v) => v.id === f.planVersionId);
        if (found !== undefined) return found;
      }
    }
    if (f.providerId === undefined || !safeMs(f.timestampMs)) return undefined;
    let best: PlanVersion | undefined;
    for (const plan of inputs.plans) {
      if (plan.providerId !== f.providerId) continue;
      const v = planVersionAt(plan, f.timestampMs);
      if (v !== undefined &&
          (best === undefined || v.effectiveFromMs > best.effectiveFromMs ||
           (v.effectiveFromMs === best.effectiveFromMs && v.version > best.version))) {
        best = v;
      }
    }
    return best;
  };
  const denominatorRows: DenominatorRowView[] = [];
  let denominatorInvalidTier = false;
  {
    const rowByKey = new Map<string, DenominatorRowView>();
    const addRow = (row: DenominatorRowView) => {
      const key = [
        row.provider, row.tier, row.model, row.source,
        row.denominator?.value ?? "", row.planVersionId ?? "", row.snapshotId ?? "",
      ].join("\u0000");
      if (!rowByKey.has(key)) rowByKey.set(key, row);
    };
    for (const f of inputs.facts) {
      if (!safeMs(f.timestampMs) || f.timestampMs > asOfMs) continue;
      // Display tokens allow '/' (real model ids/aliases contain
      // it); resolution itself always uses the RAW ids (core).
      const provider = safeModelToken(f.providerId);
      const model = safeModelToken(f.modelId);
      if (provider === undefined || model === undefined) continue;
      if (sel.provider !== undefined && f.providerId !== sel.provider) continue;
      // ONE resolver shared with factQuotaShareScaled: a recorded
      // but unusable (0) override is "missing", never the catalog
      // denominator the share did not use.
      const resolution = resolveFactDenominator(
        f as never, inputs.snapshots, tierInfo.tier, inputs.plans,
      );
      if (resolution.kind === "excluded") continue;
      // Tier is a stored string (plan_version.tier_key via the
      // facade, or the resolved default): never project it raw.
      // An unsafe tier drops the row and marks the section partial
      // (invalid_data) instead of echoing the value (Sol blocker).
      const tier = safeToken(resolution.tierKey);
      if (tier === undefined) {
        denominatorInvalidTier = true;
        continue;
      }
      const assumedTier = resolution.version === undefined && tierInfo.tierAssumed;
      if (resolution.kind === "episode_override") {
        addRow({
          provider, tier, model,
          denominator: {
            unit: "go_denominator_USD_micros",
            value: resolution.denominatorUsdMicros.toString(),
          },
          source: "episode_override",
          ...(isOpaqueId(resolution.version.id)
            ? { planVersionId: resolution.version.id } : {}),
        });
      } else if (resolution.kind === "catalog_snapshot") {
        addRow({
          provider, tier, model,
          denominator: {
            unit: "go_denominator_USD_micros",
            value: resolution.denominatorUsdMicros.toString(),
          },
          source: "catalog_snapshot",
          ...(isOpaqueId(resolution.snapshot.id)
            ? { snapshotId: resolution.snapshot.id } : {}),
          ...(assumedTier ? { assumedTier: true } : {}),
        });
      } else {
        addRow({
          provider, tier, model,
          source: "missing",
          ...(assumedTier ? { assumedTier: true } : {}),
        });
      }
    }
    denominatorRows.push(
      ...[...rowByKey.values()].sort((a, b) =>
        a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model) ||
        a.tier.localeCompare(b.tier) || a.source.localeCompare(b.source)),
    );
  }
  const denomOpts = sectionOpts({
    coverage: {
      scope: "selection",
      devicesIncluded: unionDevices,
      unattributed: unionUnattributed,
      complete: unionComplete,
    },
    provenance: { sourceKinds: ["sidecar"], devices: unionDeviceEntries },
  });
  const denomUnknowns = [
    ...(denominatorRows.some((r) => r.source === "missing")
      ? [makeUnknown("denominator" as const, "insufficient_evidence" as const)] : []),
    ...(denominatorInvalidTier
      ? [makeUnknown("denominator" as const, "invalid_data" as const)] : []),
  ];
  const denominatorsSection: Section<readonly DenominatorRowView[]> =
    denomUnknowns.length > 0
      ? partialSection(denominatorRows, denomUnknowns, denomOpts)
      : knownSection(denominatorRows, denomOpts);

  // Eras: counterfactual shares are labelled comparison assumptions
  // and never feed the quota/window totals above.
  let hasCounterfactual = false;
  // Unpriced revisions in the era population are missing era
  // contributions even without any truncation (Sol major 5).
  let anyEraExcluded = inputs.unpricedTruncated ||
    inputs.unpricedFacts.some((u) =>
      u.timestampMs <= asOfMs && (sel.provider === undefined || u.providerId === sel.provider));
  const eraViews: EraRowView[] = [];
  try {
    const eraFacts = inputs.facts.flatMap((f) => {
      if (!Number.isSafeInteger(f.timestampMs) || f.timestampMs < 0 || f.timestampMs > asOfMs) return [];
      return [{ ...f, timestampMs: f.timestampMs, deviceId: f.deviceId !== undefined ? String(f.deviceId) : undefined }];
    });
    const rows = comparePlanEras({
      facts: eraFacts,
      snapshots: inputs.snapshots,
      tierKey: tierInfo.tier,
      plans: inputs.plans,
      ...(sel.provider !== undefined ? { providerId: sel.provider } : {}),
    });
    // Exact (unrounded) list totals per era group: the core exposes
    // only rounded micros, which must never be re-labelled exact.
    const exactTotals = new Map<string, bigint>();
    for (const f of eraFacts) {
      if (f.completeness === "partial") continue;
      if (f.providerId === undefined || f.modelId === undefined) continue;
      const exact = (f as { exactScaledUsd?: bigint }).exactScaledUsd;
      if (exact === undefined) continue;
      const version = planVersionForFactF4(f as never);
      const key = `${f.providerId}\u0000${f.modelId}\u0000${version?.id ?? ""}`;
      exactTotals.set(key, (exactTotals.get(key) ?? 0n) + exact);
    }
    for (const row of rows) {
      const providerTok = safeModelToken(row.providerId) ?? "unknown";
      const modelTok = safeModelToken(row.modelId) ?? "unknown";
      if (row.counterfactual?.sharePercentScaled !== undefined) hasCounterfactual = true;
      const eraPrice: SubscriptionMonthlyPrice | undefined =
        row.monthlyPriceUsdMicros !== undefined && row.monthlyPriceUsdMicros >= 0n &&
        !(row.planVersionId !== undefined && invalidPriceVersions.has(row.planVersionId))
          ? { unit: "subscription_USD_micros_per_month", value: row.monthlyPriceUsdMicros.toString() }
          : undefined;
      if (row.quotaFactsExcluded > 0 || (row.partialFacts ?? 0) > 0) anyEraExcluded = true;
      const exactTotal = exactTotals.get(
        `${row.providerId}\u0000${row.modelId}\u0000${row.planVersionId ?? ""}`,
      );
      eraViews.push({
        eraId: `${providerTok}/${modelTok}/${
          row.planVersionId !== undefined && isOpaqueId(row.planVersionId)
            ? row.planVersionId : "unattributed"}`,
        kind: row.planVersionId !== undefined && invalidKindVersions.has(row.planVersionId)
          ? "unknown"
          : row.kind === "unknown" ? "unknown" : row.kind,
        ...(row.quotaSharePercentScaled !== undefined
          ? { ownShare: percent(row.quotaSharePercentScaled) } : {}),
        ...(row.counterfactual?.sharePercentScaled !== undefined
          ? { counterfactualShare: percent(row.counterfactual.sharePercentScaled) } : {}),
        // The exact scaled total is carried as-is (even below one
        // USD micro); rounding to whole micros is a UI concern,
        // never a reason to drop a known sum silently.
        ...(exactTotal !== undefined
          ? { listUsdEquivalent: exactCost(exactTotal) } : {}),
        ...(eraPrice !== undefined ? { eraPrice } : {}),
        devicesIncluded: row.devicesIncluded.filter((d) => isOpaqueId(d)),
      });
    }
  } catch {
    // Era comparison failure stays section-local below.
  }
  const eraOpts = sectionOpts({
    notices: hasCounterfactual ? [makeNotice("counterfactual_excluded", "warning")] : [],
    coverage: {
      scope: "selection",
      devicesIncluded: unionDevices,
      unattributed: unionUnattributed,
      complete: unionComplete,
    },
    provenance: { sourceKinds: ["sidecar"], devices: unionDeviceEntries },
  });
  const erasSection: Section<readonly EraRowView[]> = eraViews.length === 0 && inputs.facts.length > 0
    ? unknownSection([makeUnknown("plan", "insufficient_evidence")], sectionOpts())
    : anyEraExcluded
      ? partialSection(eraViews, [makeUnknown("share", "insufficient_evidence")], eraOpts)
      : knownSection(eraViews, eraOpts);

  const sections = [episodesSection, gapsSection, windowsSection, denominatorsSection, erasSection];
  const data: PlanData = {
    episodes: episodesSection,
    gaps: gapsSection,
    windows: windowsSection,
    denominators: denominatorsSection,
    eras: erasSection,
  };
  // Outer provenance names the actual device inputs (local vs
  // imported vs unattributed), matching the coverage block (G13).
  return aggregateEnvelope(data, sections, {
    asOfMs,
    generatedAtMs: nowMs,
    provenance: {
      sourceKinds: ["sidecar"],
      devices: unionDeviceEntries,
    },
    coverage: {
      scope: "selection",
      devicesIncluded: unionDevices,
      unattributed: unionUnattributed,
      complete: unionComplete,
    },
  });
}
