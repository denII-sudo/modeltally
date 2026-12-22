// F2 model list and card projections (design §3 F2, §4.6). Dated
// terms/privacy cut over by snapshot-in-effect at asOf; host
// eligibility is always `unreported` in standalone v1 (no host
// catalog input exists and no --host-models flag is added);
// recommendation/per-device/spend blocks are current read-time
// blocks, labelled as such by the envelope times.

import {
  countOf, exactCost, isOpaqueId, isTokenKind, isTokenUnit, listRate, percent,
  type DeviceOutcomeCountView, type ModelAliasView, type ModelCardData,
  type ModelListData, type ModelListItemView, type ModelPrivacyView, type ModelRateView,
  type ModelRecommendationView, type ModelTermsView, type PeakMultiplierView,
  type Percent, type PlanCoverageView, type Provenance, type QuotaDenominator, type Section,
  type TokenKind,
} from "./contract.js";
import {
  computedModelShares, resolveFactDenominator,
} from "../../../src/core/reconcile.js";
import { resolveReportTier } from "../../../src/core/report-read.js";
import {
  aggregateEnvelope, knownSection, makeNotice, makeUnknown, partialSection,
  unknownSection, type EnvelopeOptions,
} from "./envelope.js";
import {
  snapshotInEffectAt, isSnapshotStale,
  type CatalogModel, type CatalogSnapshot, type CatalogSourceKind,
} from "../../../src/core/catalog.js";
import { policyForProvider } from "../../../src/core/policy.js";
import {
  computeHostRecommendations, privacyAttributesConsensus, resolveRecommendationPrivacy,
} from "../../../src/core/privacy.js";
import { computeRecommendations } from "../../../src/core/recommend.js";
import { latestPlanVersionAt } from "../../../src/domain/plans.js";
import { buildSpendList } from "./f1.js";
import type { ModelReadInputs } from "./read-facade.js";
import { encodePageCursor, PAGE_SIZE, type ModelCardSelectors, type ModelListSelectors } from "./selectors.js";
import { validTokenValue } from "./selector-rules.js";
import type { StoredOutcome } from "../../../src/core/ports.js";

const CATALOG_MAX_AGE_MS = 24 * 3_600_000;
const MULTIPLIER_WINDOW_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

function safeMs(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Display-safe catalog identifier: bounded, no controls, backslashes,
 * URL schemes or leading path markers. Slash-containing model ids
 * stay valid; path-like hostile ids are dropped, never echoed.
 */
function safeDisplayId(value: string | undefined): string | undefined {
  return value !== undefined && validTokenValue(value) ? value : undefined;
}

export function eraOfModel(model: CatalogModel | undefined): "free" | "paid" | "unknown" {
  if (model === undefined || model.multiplierUnknown === true) return "unknown";
  if (model.rates.length === 0) return "unknown";
  return model.rates.some((r) => r.usdMicrosPerMillionTokens > 0n) ? "paid" : "free";
}

/** Per-source snapshot in effect at asOf (trusted snapshots only). */
function snapshotsInEffectAt(
  trusted: readonly CatalogSnapshot[],
  asOfMs: number,
): CatalogSnapshot[] {
  const out: CatalogSnapshot[] = [];
  for (const kind of ["go", "zen", "modelsdev"] as const satisfies readonly CatalogSourceKind[]) {
    const snap = snapshotInEffectAt(trusted.filter((s) => s.sourceKind === kind), asOfMs);
    if (snap !== undefined) out.push(snap);
  }
  return out;
}

function resolveModel(
  snap: CatalogSnapshot,
  catalogProviderId: string,
  modelId: string,
): CatalogModel | "ambiguous" | undefined {
  const exact: CatalogModel[] = [];
  const aliased: CatalogModel[] = [];
  for (const m of snap.models) {
    if (m.providerId !== catalogProviderId) continue;
    if (m.modelId === modelId) exact.push(m);
    else if (m.canonicalId === modelId || m.aliases.includes(modelId)) aliased.push(m);
  }
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return "ambiguous";
  if (aliased.length === 1) return aliased[0];
  return aliased.length > 1 ? "ambiguous" : undefined;
}

function outcomeMatches(
  outcome: StoredOutcome,
  provider: string,
  model: string,
  catalogProviderId: string,
  snapshots: readonly CatalogSnapshot[],
): boolean {
  if (outcome.providerId !== provider) return false;
  if (outcome.modelId === model) return true;
  // Alias/canonical outcome ids resolve to the requested catalog
  // model within the current snapshots of the catalog provider.
  for (const snap of snapshots) {
    const resolved = resolveModel(snap, catalogProviderId, outcome.modelId);
    if (resolved !== undefined && resolved !== "ambiguous" && resolved.modelId === model) {
      return true;
    }
  }
  return false;
}

/** True when the model is known to any trusted snapshot, outcome or fact. */
export function modelCardExists(
  inputs: ModelReadInputs,
  provider: string,
  model: string,
): boolean {
  const catalogProviderId = policyForProvider(provider).catalogProviderId;
  // A canonical ID reached by resolving an outcome alias in a
  // current trusted snapshot is already covered by this check.
  for (const snap of inputs.trustedSnapshots) {
    if (resolveModel(snap, catalogProviderId, model) !== undefined) return true;
  }
  if (inputs.outcomes.some((o) =>
    outcomeMatches(o, provider, model, catalogProviderId, inputs.latestSnapshots))) {
    return true;
  }
  // Existence must not depend on the bounded ranking sample: the
  // facade supplies distinct outcome (provider, model) pairs from
  // the whole table, so a model whose outcomes fell beyond the
  // ranking limit still exists (never a false 404).
  if ((inputs.outcomeModelKeys ?? []).includes(`${provider}\u0000${model}`)) return true;
  return inputs.facts.some((f) => f.providerId === provider && f.modelId === model);
}

// --- List ---

export function buildModelList(
  nowMs: number,
  inputs: ModelReadInputs,
  sel: Extract<ModelListSelectors, { kind: "ok" }>,
): ReturnType<typeof aggregateEnvelope<ModelListData>> {
  // Current list uses the same fetched-at semantics as the card's
  // terms (snapshot in effect at read time per source), never
  // last_seen_at: a refetch of old content refreshes last_seen_at
  // only and must not resurrect a model a newer snapshot removed.
  const currentSnapshots = snapshotsInEffectAt(inputs.trustedSnapshots, nowMs);

  // Per-model spend, share and denominator over the selected facts:
  // the same rules as the overview cards and the spend list. Amounts
  // count only full at_time facts; a share needs a computable
  // denominator, so it is omitted (never zero) when unknown.
  const tierInfo = resolveReportTier(inputs.plans, undefined, nowMs);
  const selectedFacts = inputs.facts.filter((f) => f.timestampMs <= nowMs);
  let shareByModel = new Map<string, bigint>();
  try {
    const shares = computedModelShares({
      facts: selectedFacts, snapshots: inputs.trustedSnapshots,
      tierKey: tierInfo.tier, plans: inputs.plans,
    });
    shareByModel = new Map(shares.map((s) => [`${s.providerId}\u0000${s.modelId}`, s.computedSharePercentScaled]));
  } catch {
    shareByModel = new Map();
  }
  interface ListAgg {
    facts: number;
    amount: bigint;
    hasAmount: boolean;
    denominators: Set<string>;
  }
  const aggByKey = new Map<string, ListAgg>();
  for (const f of selectedFacts) {
    if (f.providerId === undefined || f.modelId === undefined) continue;
    const key = `${f.providerId}\u0000${f.modelId}`;
    const agg = aggByKey.get(key) ?? {
      facts: 0, amount: 0n, hasAmount: false, denominators: new Set<string>(),
    };
    agg.facts++;
    const deno = resolveFactDenominator(f, inputs.trustedSnapshots, tierInfo.tier, inputs.plans);
    if (deno.kind === "episode_override" || deno.kind === "catalog_snapshot") {
      agg.denominators.add(deno.denominatorUsdMicros.toString());
    }
    if (f.completeness === "full" && f.pricingBasis === "at_time") {
      agg.amount += f.exactScaledUsd;
      agg.hasAmount = true;
    }
    aggByKey.set(key, agg);
  }

  // Base-tier price per (kind, unit): the list column is the entry
  // price; the full tier ladder lives on the model card.
  const pricesOf = (m: CatalogModel): { kind: TokenKind; rate: ReturnType<typeof listRate> }[] => {
    const byKind = new Map<string, { kind: TokenKind; micros: bigint; unit: ReturnType<typeof listRate>["perUnit"]; tier: number }>();
    for (const r of m.rates) {
      const k = `${r.kind}\u0000${r.unit}`;
      const cur = byKind.get(k);
      if (cur === undefined || r.tierMinContextTokens < cur.tier) {
        byKind.set(k, { kind: r.kind, micros: r.usdMicrosPerMillionTokens, unit: r.unit, tier: r.tierMinContextTokens });
      }
    }
    return [...byKind.values()]
      .sort((a, b) => a.kind.localeCompare(b.kind))
      .map((p) => ({ kind: p.kind, rate: listRate(p.micros, p.unit) }));
  };

  const byKey = new Map<string, { item: ModelListItemView; fetchedAtMs: number; used: boolean }>();
  for (const snap of currentSnapshots) {
    for (const m of snap.models) {
      if (sel.provider !== undefined && m.providerId !== sel.provider) continue;
      if (safeDisplayId(m.providerId) === undefined || safeDisplayId(m.modelId) === undefined) {
        continue;
      }
      const key = `${m.providerId}\u0000${m.modelId}`;
      const existing = byKey.get(key);
      if (existing !== undefined && existing.fetchedAtMs >= snap.fetchedAtMs) continue;
      const agg = aggByKey.get(key);
      const singleDenominator = agg !== undefined && agg.denominators.size === 1
        ? ([...agg.denominators][0] as string) : undefined;
      const share = shareByModel.get(key);
      const prices = pricesOf(m);
      byKey.set(key, {
        fetchedAtMs: snap.fetchedAtMs,
        // The list is a usage view, not a mirror of the whole catalog:
        // the snapshot carries thousands of models with no facts.
        used: agg !== undefined || share !== undefined,
        item: {
          provider: m.providerId,
          model: m.modelId,
          era: eraOfModel(m),
          hostAllowed: "unreported",
          ...(prices.length > 0 ? { prices } : {}),
          ...(singleDenominator !== undefined
            ? { denominator: { unit: "go_denominator_USD_micros", value: singleDenominator } satisfies QuotaDenominator }
            : {}),
          ...(share !== undefined ? { share: percent(share) } : {}),
          ...(agg !== undefined && agg.hasAmount ? { amount: exactCost(agg.amount) } : {}),
          facts: countOf(agg?.facts ?? 0),
        },
      });
    }
  }
  const all = [...byKey.values()]
    .filter((e) => e.used)
    .map((e) => e.item)
    .sort((a, b) =>
      a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  const pageItems = all.slice(sel.pageOffset, sel.pageOffset + PAGE_SIZE);
  const nextOffset = sel.pageOffset + PAGE_SIZE;
  const itemsSection: Section<readonly ModelListItemView[]> = knownSection(pageItems, {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    freshness: "unknown",
    provenance: {
      sourceKinds: ["sidecar"],
      snapshots: currentSnapshots.flatMap((s) => snapshotProvenance(s).snapshots ?? []),
    },
  });
  const data = {
    items: itemsSection,
    ...(nextOffset < all.length ? { nextPage: encodePageCursor(nextOffset) } : {}),
  };
  return aggregateEnvelope(data, [itemsSection], {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
  });
}

// --- Card sections ---

function opts(
  nowMs: number,
  asOfMs: number,
  extra: Partial<EnvelopeOptions> = {},
): EnvelopeOptions {
  return {
    asOfMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    freshness: "not_applicable",
    ...extra,
  };
}

function snapshotProvenance(snap: CatalogSnapshot | undefined): Provenance {
  return snap === undefined || !isOpaqueId(snap.id) || !safeMs(snap.fetchedAtMs)
    ? { sourceKinds: ["sidecar"] }
    : {
        sourceKinds: ["sidecar", snap.sourceKind],
        snapshots: [{
          id: snap.id,
          sourceKind: snap.sourceKind,
          fetchedAtMs: snap.fetchedAtMs,
          ...(safeMs(snap.lastSeenAtMs) ? { lastSeenAtMs: snap.lastSeenAtMs } : {}),
        }],
      };
}

function buildAliases(
  selected: readonly CatalogSnapshot[],
  catalogProviderId: string,
  model: string,
): ModelAliasView[] {
  // Count every owner claiming each alias within the provider, so
  // an alias shared by two models is ambiguous instead of picking
  // the requested model silently.
  const ownersByAlias = new Map<string, Set<string>>();
  const claimantsOfModel = new Set<string>();
  for (const snap of selected) {
    for (const m of snap.models) {
      if (m.providerId !== catalogProviderId) continue;
      for (const alias of m.aliases) {
        const set = ownersByAlias.get(alias) ?? new Set<string>();
        set.add(m.modelId);
        ownersByAlias.set(alias, set);
      }
      if (m.canonicalId === model || m.aliases.includes(model)) {
        claimantsOfModel.add(m.modelId);
      }
    }
  }
  const byAlias = new Map<string, ModelAliasView>();
  const addEntry = (alias: string) => {
    if (safeDisplayId(alias) === undefined) return;
    const owners = ownersByAlias.get(alias) ?? new Set<string>();
    const canonical = owners.size === 1 ? safeDisplayId([...owners][0]) : undefined;
    byAlias.set(alias, {
      alias,
      ambiguous: owners.size > 1,
      ...(canonical !== undefined ? { canonicalModelId: canonical } : {}),
    });
  };
  for (const snap of selected) {
    for (const m of snap.models) {
      if (m.providerId !== catalogProviderId || m.modelId !== model) continue;
      for (const alias of m.aliases) addEntry(alias);
    }
  }
  if (claimantsOfModel.size > 0 && safeDisplayId(model) !== undefined) {
    const canonical = claimantsOfModel.size === 1
      ? safeDisplayId([...claimantsOfModel][0]) : undefined;
    byAlias.set(model, {
      alias: model,
      ambiguous: claimantsOfModel.size > 1,
      ...(canonical !== undefined ? { canonicalModelId: canonical } : {}),
    });
  }
  return [...byAlias.values()].sort((a, b) => a.alias.localeCompare(b.alias));
}

function buildTerms(
  nowMs: number,
  asOfMs: number,
  inputs: ModelReadInputs,
  provider: string,
  model: string,
): Section<ModelTermsView> {
  const policy = policyForProvider(provider);
  const snap = snapshotInEffectAt(
    inputs.trustedSnapshots.filter((s) => s.sourceKind === policy.sourceKind),
    asOfMs,
  );
  const resolved = snap !== undefined
    ? resolveModel(snap, policy.catalogProviderId, model) : undefined;
  if (snap === undefined || resolved === undefined) {
    return unknownSection([makeUnknown("rate", "insufficient_evidence")],
      opts(nowMs, asOfMs, { provenance: snapshotProvenance(snap) }));
  }
  if (resolved === "ambiguous") {
    return unknownSection([makeUnknown("rate", "invalid_data")],
      opts(nowMs, asOfMs, { provenance: snapshotProvenance(snap) }));
  }
  let invalid = false;
  const rates: ModelRateView[] = [];
  for (const r of resolved.rates) {
    if (!isTokenKind(r.kind) || !isTokenUnit(r.unit) ||
        !Number.isSafeInteger(r.tierMinContextTokens) || r.tierMinContextTokens < 0 ||
        r.usdMicrosPerMillionTokens < 0n) {
      invalid = true;
      continue;
    }
    rates.push({
      kind: r.kind,
      rate: listRate(r.usdMicrosPerMillionTokens, r.unit),
      tierMinContextTokens: countOf(r.tierMinContextTokens),
    });
  }
  const multipliers: PeakMultiplierView[] = [];
  for (const t of resolved.timeMultipliers) {
    if (!Number.isSafeInteger(t.factorScaled) || t.factorScaled < 0) { invalid = true; continue; }
    const days = t.utcDays.filter((d) => Number.isSafeInteger(d) && d >= 0 && d <= 6);
    if (days.length !== t.utcDays.length) invalid = true;
    // Project ONLY the validated fields: raw stored window objects
    // may carry arbitrary extra members that must never reach a DTO.
    if (!Array.isArray(t.utcWindows)) { invalid = true; continue; }
    const windows = t.utcWindows.flatMap((w) =>
      w !== null && typeof w?.start === "string" && typeof w.end === "string" &&
      MULTIPLIER_WINDOW_RE.test(w.start) && MULTIPLIER_WINDOW_RE.test(w.end)
        ? [{ start: w.start, end: w.end }] : []);
    if (windows.length !== t.utcWindows.length || days.length !== t.utcDays.length) {
      invalid = true;
      continue;
    }
    multipliers.push({
      ruleKind: "time",
      factorScaled: String(t.factorScaled),
      ...(days.length > 0 ? { utcDays: days.map(String) } : {}),
      ...(windows.length > 0 ? { utcWindows: windows } : {}),
    });
  }
  for (const d of resolved.dateMultipliers ?? []) {
    if (!Number.isSafeInteger(d.factorScaled) || d.factorScaled < 0 || !safeMs(d.fromMs)) {
      invalid = true;
      continue;
    }
    multipliers.push({
      ruleKind: "date",
      factorScaled: String(d.factorScaled),
      dateFromMs: d.fromMs,
    });
  }
  const historical = asOfMs < nowMs;
  const freshness = historical
    ? "not_applicable" as const
    : isSnapshotStale(snap, nowMs, CATALOG_MAX_AGE_MS) ? "stale" as const : "fresh" as const;
  const data: ModelTermsView = {
    asOfMs,
    era: eraOfModel(resolved),
    rates,
    multipliers,
    provenance: snapshotProvenance(snap),
  };
  const sectionOpts = opts(nowMs, asOfMs, {
    provenance: snapshotProvenance(snap),
    freshness,
    notices: freshness === "stale" && isOpaqueId(snap.id)
      ? [makeNotice("catalog_stale", "warning", { snapshotId: snap.id })] : [],
  });
  return invalid
    ? partialSection(data, [makeUnknown("rate", "invalid_data")], sectionOpts)
    : knownSection(data, sectionOpts);
}

function buildPrivacy(
  nowMs: number,
  asOfMs: number,
  inputs: ModelReadInputs,
  provider: string,
  model: string,
  selected: readonly CatalogSnapshot[],
  recommendationPrivacy: EligibleGroup["privacy"],
): Section<ModelPrivacyView> {
  const currentPrivacy = asOfMs === nowMs ? recommendationPrivacy : undefined;
  const classification = currentPrivacy ?? privacyAttributesConsensus(
    asOfMs === nowMs ? inputs.latestSnapshots : selected, provider, model,
  );
  // The target's attributes are dated; the policy comes from today's
  // same outcome population and snapshot inputs as recommendations.
  const population = currentPrivacy === undefined && inputs.privacyLayers.length > 0
    ? computeRecommendations(inputs.outcomes, nowMs).groups : [];
  const applied = currentPrivacy ?? resolveRecommendationPrivacy(
    population, inputs.latestSnapshots, inputs.privacyLayers,
  ).policy.levelFor(classification.group, classification.label);
  // most_numerous inference is not an owner declaration for this
  // model: it surfaces as unknown rather than owner (design §4.6).
  const source: ModelPrivacyView["policySource"] =
    applied.source === "builtin" ? "builtin"
    : applied.source === "explicit" || applied.source === "default" ? "owner" : "unknown";
  const provenance: Provenance = classification.snapshot !== undefined &&
      isOpaqueId(classification.snapshot.id) && safeMs(classification.snapshot.fetchedAtMs)
    ? {
        sourceKinds: ["sidecar", classification.snapshot.sourceKind],
        snapshots: [classification.snapshot],
      }
    : { sourceKinds: ["sidecar"] };
  const data: ModelPrivacyView = {
    group: classification.group,
    ...(classification.classificationReason !== undefined
      ? { classificationReason: classification.classificationReason } : {}),
    missingAttributes: [...(classification.missingAttributes ?? [])],
    ...(classification.limitedRegions !== undefined
      ? { limitedRegions: classification.limitedRegions } : {}),
    appliedLevel: applied.level,
    policySource: source,
    provenance,
  };
  return knownSection(data, opts(nowMs, asOfMs, {
    provenance,
    notices: source === "owner" ? [makeNotice("privacy_policy_applied", "info")] : [],
  }));
}

type EligibleGroup = ReturnType<typeof computeHostRecommendations>["groups"][number] |
  ReturnType<typeof computeHostRecommendations>["deniedGroups"][number];

interface RecommendationLookup {
  readonly group: EligibleGroup;
  readonly untaggedFailures: number;
  readonly filtered: readonly StoredOutcome[];
  /** Closed safe demotion codes derived from core PrivacyInfo.reason. */
  readonly demotionReasons: readonly string[];
}

const DEMOTION_REASON_ALLOWLIST = new Set([
  "policy_shadow",
  "untagged_requires_explicit_default",
]);

type RecommendationResult =
  | ({ readonly kind: "found" } & RecommendationLookup)
  | { readonly kind: "missing"; readonly hadOutcomes: boolean };

function lookupRecommendation(
  nowMs: number,
  inputs: ModelReadInputs,
  provider: string,
  model: string,
  sel: Extract<ModelCardSelectors, { kind: "ok" }>,
): RecommendationResult {
  const catalogProviderId = policyForProvider(provider).catalogProviderId;
  const filtered = inputs.outcomes.filter((o) =>
    outcomeMatches(o, provider, model, catalogProviderId, inputs.latestSnapshots) &&
    (sel.variant === undefined || o.variant === sel.variant) &&
    (sel.device === undefined || o.deviceId === sel.device));
  if (filtered.length === 0) {
    // A truncated outcome list cannot prove this model had no outcomes:
    // its older rows may have been cut.
    return { kind: "missing", hadOutcomes: inputs.outcomesTruncated };
  }
  const result = computeHostRecommendations(filtered, nowMs, {
    snapshots: inputs.latestSnapshots,
    privacyLayers: inputs.privacyLayers,
    privacyPopulation: inputs.outcomes,
    ...(sel.taskClass !== undefined ? { taskClass: sel.taskClass } : {}),
  });
  const all = [...result.groups, ...result.deniedGroups];
  const candidates = all.filter((g) =>
    (sel.variant === undefined || g.variant === sel.variant) &&
    (sel.taskClass === undefined || g.taskClass === sel.taskClass));
  if (candidates.length === 0) return { kind: "missing", hadOutcomes: true };
  candidates.sort((a, b) =>
    b.total - a.total ||
    (a.variant ?? "").localeCompare(b.variant ?? "") ||
    (a.taskClass ?? "").localeCompare(b.taskClass ?? ""));
  const group = candidates[0] as EligibleGroup;
  const untagged = result.untaggedFailures.find((u) =>
    u.providerId === provider && u.modelId === model &&
    (sel.variant === undefined || u.variant === sel.variant));
  const reason = group.privacy?.reason;
  return {
    kind: "found",
    group,
    untaggedFailures: group.untaggedFailures?.failures ?? untagged?.failures ?? 0,
    filtered,
    demotionReasons: reason !== undefined && DEMOTION_REASON_ALLOWLIST.has(reason)
      ? [reason] : [],
  };
}

function buildRecommendation(
  nowMs: number,
  lookup: RecommendationResult,
  localDeviceId?: string,
  truncated = false,
): Section<ModelRecommendationView> {
  if (lookup.kind === "missing") {
    return unknownSection(
      [makeUnknown("outcomes", lookup.hadOutcomes ? "insufficient_evidence" : "not_recorded")],
      opts(nowMs, nowMs, truncated
        ? {
            coverage: {
              scope: "selection", devicesIncluded: [], unattributed: false,
              complete: false,
            },
          }
        : {}),
    );
  }
  const { group, filtered } = lookup;
  const data: ModelRecommendationView = {
    status: group.status,
    demotionReasons: [...lookup.demotionReasons],
    ...(group.total > 0 ? { successRate: percent(group.successRatePercentScaled) } : {}),
    total: countOf(group.total),
    outcomesSeen: countOf(group.outcomesSeen),
    manual: countOf(group.sources.manual),
    automatic: countOf(group.sources.automatic),
    untaggedFailures: countOf(lookup.untaggedFailures),
    ...(group.noPositiveEvidence === true ? { noPositiveEvidence: true } : {}),
  };
  const recDevices = [...new Set(
    filtered.flatMap((o) => (o.deviceId !== undefined ? [String(o.deviceId)] : [])),
  )].sort();
  const recUnattributed = filtered.some((o) => o.deviceId === undefined);
  const envOpts = opts(nowMs, nowMs, {
    provenance: {
      sourceKinds: ["sidecar"],
      devices: [
        ...recDevices.map((id) => ({
          deviceId: id,
          origin: (localDeviceId !== undefined && id === localDeviceId
            ? "local" : "imported") as "local" | "imported",
          ...(localDeviceId === undefined || id !== localDeviceId
            ? { sourceDeviceId: id } : {}),
        })),
        ...(recUnattributed ? [{ origin: "unknown" as const }] : []),
      ],
    },
    coverage: {
      scope: "selection",
      devicesIncluded: recDevices,
      unattributed: recUnattributed,
      complete: !truncated && filtered.every((o) => o.deviceId !== undefined),
    },
  });
  return truncated
    ? partialSection(data, [makeUnknown("outcomes", "insufficient_evidence")], envOpts)
    : knownSection(data, envOpts);
}

function buildPerDeviceOutcomes(
  nowMs: number,
  inputs: ModelReadInputs,
  provider: string,
  model: string,
  sel: Extract<ModelCardSelectors, { kind: "ok" }>,
): Section<readonly DeviceOutcomeCountView[]> {
  const catalogProviderId = policyForProvider(provider).catalogProviderId;
  const groups = new Map<string, DeviceOutcomeCountView & { successesN: number; failuresN: number }>();
  for (const o of inputs.outcomes) {
    if (!outcomeMatches(o, provider, model, catalogProviderId, inputs.latestSnapshots)) continue;
    if (sel.variant !== undefined && o.variant !== sel.variant) continue;
    if (sel.taskClass !== undefined && o.taskClass !== sel.taskClass) continue;
    if (sel.device !== undefined && o.deviceId !== sel.device) continue;
    const key = o.deviceId !== undefined ? String(o.deviceId) : "";
    const isLocal = o.deviceId !== undefined && inputs.deviceId !== undefined &&
      String(o.deviceId) === inputs.deviceId;
    const cur = groups.get(key) ?? {
      ...(o.deviceId !== undefined && isOpaqueId(String(o.deviceId))
        ? { deviceId: String(o.deviceId) } : {}),
      origin: o.deviceId === undefined ? "unknown" as const
        : isLocal ? "local" as const : "imported" as const,
      ...(o.deviceId !== undefined && !isLocal && isOpaqueId(String(o.deviceId))
        ? { sourceDeviceId: String(o.deviceId) } : {}),
      successes: countOf(0), failures: countOf(0), total: countOf(0),
      successesN: 0, failuresN: 0,
    };
    if (o.verdict === "success") cur.successesN++; else cur.failuresN++;
    groups.set(key, cur);
  }
  const rows: DeviceOutcomeCountView[] = [...groups.values()]
    .sort((a, b) => String(a.deviceId ?? "").localeCompare(String(b.deviceId ?? "")))
    .map((g) => ({
      ...(g.deviceId !== undefined ? { deviceId: g.deviceId } : {}),
      origin: g.origin,
      ...(g.sourceDeviceId !== undefined ? { sourceDeviceId: g.sourceDeviceId } : {}),
      successes: countOf(g.successesN),
      failures: countOf(g.failuresN),
      total: countOf(g.successesN + g.failuresN),
    }));
  const envOpts = opts(nowMs, nowMs, {
    provenance: {
      sourceKinds: ["sidecar"],
      devices: rows.map((r) => ({
        ...(r.deviceId !== undefined ? { deviceId: r.deviceId } : {}),
        origin: r.origin,
        ...(r.sourceDeviceId !== undefined ? { sourceDeviceId: r.sourceDeviceId } : {}),
      })),
    },
    coverage: {
      scope: "selection",
      devicesIncluded: rows.flatMap((r) => (r.deviceId !== undefined ? [r.deviceId] : [])),
      unattributed: rows.some((r) => r.deviceId === undefined),
      complete: !inputs.outcomesTruncated && rows.every((r) => r.deviceId !== undefined),
    },
  });
  return inputs.outcomesTruncated
    ? partialSection(rows, [makeUnknown("outcomes", "insufficient_evidence")], envOpts)
    : knownSection(rows, envOpts);
}

function buildPlanCoverage(
  nowMs: number,
  asOfMs: number,
  inputs: ModelReadInputs,
  provider: string,
  model: string,
): Section<PlanCoverageView> {
  // Deterministic episode choice: the latest version covering
  // asOf for this provider (latestPlanVersionAt tie-breaks by
  // effectiveFrom, version, tier, plan id), never input order.
  const covering = latestPlanVersionAt(
    inputs.plans.filter((p) => p.providerId === provider),
    asOfMs,
  )?.version;
  if (covering === undefined) {
    return unknownSection([makeUnknown("plan", "not_recorded")], opts(nowMs, asOfMs));
  }
  const tier = covering.tierKey;
  const override = covering.denominatorsByModelUsdMicros?.[model];
  let denominator: QuotaDenominator | undefined;
  let denominatorSource: PlanCoverageView["denominatorSource"] | undefined;
  let catalogSnap: CatalogSnapshot | undefined;
  // Same resolver semantics as the core: a RECORDED override wins
  // even when unusable (0) — it is shown as recorded-unusable,
  // never silently replaced by the catalog value (Major 4).
  const recordedUnusable = override !== undefined && override <= 0n;
  if (override !== undefined && override > 0n) {
    denominator = { unit: "go_denominator_USD_micros", value: override.toString() };
    denominatorSource = "episode_override";
  } else if (!recordedUnusable && tier !== undefined) {
    const policy = policyForProvider(provider);
    const snap = snapshotInEffectAt(
      inputs.trustedSnapshots.filter((s) => s.sourceKind === policy.sourceKind),
      asOfMs,
    );
    const resolved = snap !== undefined
      ? resolveModel(snap, policy.catalogProviderId, model) : undefined;
    const usage = resolved !== undefined && resolved !== "ambiguous"
      ? resolved.goMonthlyUsageUsdMicros?.[tier] : undefined;
    if (usage !== undefined && usage > 0n) {
      denominator = { unit: "go_denominator_USD_micros", value: usage.toString() };
      denominatorSource = "catalog_snapshot";
      catalogSnap = snap;
    }
  }
  // Share next to spend, by the overview's rules: computed over the
  // selected facts (same to-now cutoff as the list and spend), only
  // when a denominator is computable, and absent (never zero) when
  // the core cannot resolve this model's share.
  let share: Percent | undefined;
  if (denominator !== undefined) {
    try {
      const rows = computedModelShares({
        facts: inputs.facts.filter((f) => f.timestampMs <= nowMs),
        snapshots: inputs.trustedSnapshots,
        tierKey: tier,
        plans: inputs.plans,
      });
      const row = rows.find((r) => r.providerId === provider && r.modelId === model);
      if (row !== undefined) share = percent(row.computedSharePercentScaled);
    } catch {
      share = undefined;
    }
  }
  return knownSection<PlanCoverageView>({
    provider,
    ...(isOpaqueId(covering.id) ? { episodeId: covering.id } : {}),
    ...(safeMs(covering.effectiveFromMs) ? { episodeFromMs: covering.effectiveFromMs } : {}),
    ...(denominator !== undefined ? { denominator } : {}),
    ...(denominatorSource !== undefined ? { denominatorSource } : {}),
    ...(recordedUnusable ? { denominatorRecordedUnusable: true } : {}),
    ...(share !== undefined ? { share } : {}),
  }, opts(nowMs, asOfMs, {
    provenance: {
      ...snapshotProvenance(catalogSnap),
      ...(isOpaqueId(covering.id) ? { planVersionIds: [covering.id] } : {}),
    },
  }));
}

export function buildModelCard(
  nowMs: number,
  inputs: ModelReadInputs,
  provider: string,
  model: string,
  sel: Extract<ModelCardSelectors, { kind: "ok" }>,
): ReturnType<typeof aggregateEnvelope<ModelCardData>> {
  const asOfMs = sel.asOfMs;
  const policy = policyForProvider(provider);
  const selected = snapshotsInEffectAt(inputs.trustedSnapshots, asOfMs);
  const aliases = buildAliases(selected, policy.catalogProviderId, model);
  const identity: Section<ModelCardData["identity"]["data"]> = knownSection({
    provider,
    model,
    ...(aliases.length > 0 ? { aliases } : {}),
  }, opts(nowMs, asOfMs));
  const terms = buildTerms(nowMs, asOfMs, inputs, provider, model);
  // The current card shares its recommendation's policy decision.
  // A dated card still classifies using the snapshot in effect then.
  const lookup = lookupRecommendation(nowMs, inputs, provider, model, sel);
  const privacy = buildPrivacy(nowMs, asOfMs, inputs, provider, model, selected,
    lookup.kind === "found" ? lookup.group.privacy : undefined);
  const hostAllowed = knownSection({ status: "unreported" as const }, opts(nowMs, nowMs, {
    provenance: { sourceKinds: ["sidecar"] },
  }));
  const recommendation = buildRecommendation(nowMs, lookup, inputs.deviceId, inputs.outcomesTruncated);
  const perDeviceOutcomes = buildPerDeviceOutcomes(nowMs, inputs, provider, model, sel);
  const spendEnv = buildSpendList(nowMs, {
    facts: inputs.facts,
    snapshots: inputs.trustedSnapshots,
    plans: inputs.plans,
    residuals: inputs.residuals,
    deviceId: inputs.deviceId,
    unpricedFacts: inputs.unpricedFacts,
    unpricedTruncated: inputs.unpricedTruncated,
  }, {
    kind: "list",
    toMs: nowMs,
    provider,
    model,
    ...(sel.device !== undefined ? { device: sel.device } : {}),
  });
  const spend = (spendEnv.data as { list: Section<ModelCardData["spend"]["data"]> }).list as ModelCardData["spend"];
  const planCoverage = buildPlanCoverage(nowMs, asOfMs, inputs, provider, model);
  const sections = [
    identity, terms, privacy, hostAllowed, recommendation,
    perDeviceOutcomes, spend, planCoverage,
  ];
  const data: ModelCardData = {
    identity: identity as ModelCardData["identity"],
    terms,
    privacy,
    hostAllowed,
    recommendation,
    perDeviceOutcomes,
    spend,
    planCoverage,
  };
  // Outer coverage/devices (G13): the card aggregates device-scoped
  // outcomes and facts, so the outer envelope names them too —
  // merged from the per-device outcomes and the spend provenance.
  const deviceEntries = new Map<string, NonNullable<Provenance["devices"]>[number]>();
  let outerUnattributed = false;
  for (const row of perDeviceOutcomes.data ?? []) {
    if (row.deviceId === undefined) {
      outerUnattributed = true;
      continue;
    }
    deviceEntries.set(row.deviceId, {
      deviceId: row.deviceId,
      origin: row.origin,
      ...(row.sourceDeviceId !== undefined ? { sourceDeviceId: row.sourceDeviceId } : {}),
    });
  }
  for (const entry of spend.provenance.devices ?? []) {
    if (entry.deviceId === undefined) {
      outerUnattributed = true;
      continue;
    }
    if (!deviceEntries.has(entry.deviceId)) deviceEntries.set(entry.deviceId, entry);
  }
  const devicesIncluded = [...deviceEntries.keys()].sort();
  return aggregateEnvelope(data, sections, {
    asOfMs,
    generatedAtMs: nowMs,
    provenance: {
      sourceKinds: ["sidecar"],
      devices: [
        ...devicesIncluded.map((id) => deviceEntries.get(id) as NonNullable<Provenance["devices"]>[number]),
        ...(outerUnattributed ? [{ origin: "unknown" as const }] : []),
      ],
    },
    coverage: {
      scope: "selection",
      devicesIncluded,
      unattributed: outerUnattributed,
      // Outer completeness never exceeds the sections': a card
      // whose spend coverage is incomplete is not complete here.
      complete: !outerUnattributed && !inputs.outcomesTruncated &&
        spend.coverage?.complete === true,
    },
  });
}
