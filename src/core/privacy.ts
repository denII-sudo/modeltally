// Privacy eligibility for recommendations (architecture.md privacy
// decisions, owner 2026-12-16): models are classified into groups
// by retention x training axes from catalog snapshot attributes;
// the owner configures per-group levels (advise/shadow/deny),
// applied only within the host-allowed model set (OpenCode's own
// workspace/app/policy restrictions always come first and are
// never duplicated here).
//
// Classification is snapshot-scoped fact reading: the newest
// snapshot of the provider's authoritative source, evaluated at
// recommend time. Missing attributes classify as UNK — never a
// permissive default. Price plays no part in grouping.

import { policyForProvider, sourceKindForProvider } from "./policy.js";
import type {
  CatalogModel,
  CatalogSnapshot,
  CatalogSourceKind,
} from "./catalog.js";
import {
  computeRecommendations,
  type RecommendGroup,
  type RecommendResult,
} from "./recommend.js";
import type { StoredOutcome } from "./ports.js";
import type { EntityId } from "../domain/identity.js";

export type PrivacyGroupKind = "ZDR+" | "ZDR<n>" | "ZDR-" | "TRN" | "UNK";
export type PrivacyLevel = "advise" | "shadow" | "deny";

export const PRIVACY_GROUP_ORDER: readonly PrivacyGroupKind[] = [
  "ZDR+",
  "ZDR<n>",
  "ZDR-",
  "TRN",
  "UNK",
];

/** Built-in levels when the owner configured nothing for a group. */
export const PRIVACY_BUILTIN_LEVELS: Readonly<Record<PrivacyGroupKind, PrivacyLevel>> = {
  "ZDR+": "advise",
  "ZDR<n>": "shadow",
  "ZDR-": "shadow",
  TRN: "deny",
  UNK: "deny",
};

export interface PrivacyPolicyConfig {
  readonly default?: PrivacyLevel;
  readonly groups?: Readonly<Partial<Record<string, PrivacyLevel>>>;
}

export type PrivacyPolicySource = "explicit" | "default" | "most_numerous" | "builtin";

export type PrivacyClassificationReason =
  | "no_snapshot"
  | "model_absent"
  | "alias_ambiguous"
  | "host_allowed_unavailable";

export interface PrivacyClassification {
  readonly group: PrivacyGroupKind;
  /** Display label; equals group today (no retention-days attribute yet). */
  readonly label: string;
  readonly missingAttributes: readonly ("training" | "zdr")[];
  readonly limitedRegions?: boolean;
  readonly classificationReason?: PrivacyClassificationReason;
  readonly snapshot?: {
    readonly id: EntityId;
    readonly sourceKind: CatalogSourceKind;
    readonly fetchedAtMs: number;
    readonly lastSeenAtMs?: number;
  };
}

export interface PrivacyInfo {
  readonly group: PrivacyGroupKind;
  readonly label: string;
  readonly level: PrivacyLevel;
  readonly source: PrivacyPolicySource;
  /** Eligibility demotion reason (policy_shadow / untagged rule). */
  readonly reason?: "policy_shadow" | "untagged_requires_explicit_default";
  readonly classificationReason?: PrivacyClassificationReason;
  readonly missingAttributes?: readonly ("training" | "zdr")[];
  readonly limitedRegions?: boolean;
  readonly snapshot?: PrivacyClassification["snapshot"];
  /** Ranking status before eligibility, when eligibility changed it. */
  readonly rankingStatus?: "advise" | "shadow";
}

export type DeniedRecommendGroup = Omit<RecommendGroup, "status"> & {
  readonly status: "denied";
  /** Set when the host's own catalog does not list the model. */
  readonly hostRestriction?: "not_in_host_catalog";
};

export interface EligibleRecommendResult extends RecommendResult {
  readonly deniedGroups: readonly DeniedRecommendGroup[];
}

const LEVELS: ReadonlySet<string> = new Set(["advise", "shadow", "deny"]);
const GROUP_KEY = /^(ZDR\+|ZDR<n>|ZDR-|TRN|UNK|ZDR\d+)$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Strict shared validator for CLI config and plugin options. */
export function validatePrivacyPolicyConfig(
  raw: unknown,
): PrivacyPolicyConfig | { readonly error: string } {
  if (!isRecord(raw)) return { error: "privacy must be an object" };
  for (const key of Object.keys(raw)) {
    if (key !== "default" && key !== "groups") return { error: `privacy: unknown key ${key}` };
  }
  const defaultRaw = raw["default"];
  if (defaultRaw !== undefined && (typeof defaultRaw !== "string" || !LEVELS.has(defaultRaw))) {
    return { error: "privacy.default must be advise|shadow|deny" };
  }
  const groupsRaw = raw["groups"];
  const groups: Record<string, PrivacyLevel> = {};
  if (groupsRaw !== undefined) {
    if (!isRecord(groupsRaw)) return { error: "privacy.groups must be an object" };
    for (const [key, value] of Object.entries(groupsRaw)) {
      if (!GROUP_KEY.test(key)) return { error: `privacy.groups: unknown group ${key}` };
      if (typeof value !== "string" || !LEVELS.has(value)) {
        return { error: `privacy.groups.${key} must be advise|shadow|deny` };
      }
      groups[key] = value as PrivacyLevel;
    }
  }
  return {
    ...(defaultRaw !== undefined ? { default: defaultRaw as PrivacyLevel } : {}),
    ...(Object.keys(groups).length > 0 ? { groups } : {}),
  };
}

/**
 * Classify one model's privacy attributes. Training wins over
 * retention; missing either axis is UNK (never a partial group).
 */
export function classifyPrivacy(
  privacy: CatalogModel["privacy"],
): Omit<PrivacyClassification, "snapshot" | "classificationReason"> {
  const missing: ("training" | "zdr")[] = [];
  if (privacy?.training === undefined) missing.push("training");
  if (privacy?.zdr === undefined) missing.push("zdr");
  const base = {
    missingAttributes: missing,
    ...(privacy?.limitedRegions !== undefined ? { limitedRegions: privacy.limitedRegions } : {}),
  };
  if (privacy?.training === true) return { ...base, group: "TRN", label: "TRN" };
  if (privacy?.training === false && privacy.zdr === true) {
    return { ...base, group: "ZDR+", label: "ZDR+" };
  }
  if (privacy?.training === false && privacy.zdr === false) {
    return { ...base, group: "ZDR-", label: "ZDR-" };
  }
  return { ...base, group: "UNK", label: "UNK" };
}

/** Strict model resolution: ambiguous alias matches never pick one. */
function strictResolve(
  snapshot: CatalogSnapshot,
  catalogProviderId: string,
  modelIdOrAlias: string,
): CatalogModel | "ambiguous" | undefined {
  const exact: CatalogModel[] = [];
  const aliased: CatalogModel[] = [];
  for (const model of snapshot.models) {
    if (model.providerId !== catalogProviderId) continue;
    if (model.modelId === modelIdOrAlias) exact.push(model);
    else if (model.canonicalId === modelIdOrAlias || model.aliases.includes(modelIdOrAlias)) {
      aliased.push(model);
    }
  }
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return "ambiguous";
  if (aliased.length === 1) return aliased[0];
  return aliased.length > 1 ? "ambiguous" : undefined;
}

function unk(reason: PrivacyClassificationReason): PrivacyClassification {
  // The reason explains the UNK; do not also claim both attributes
  // are missing when the cause is resolution, not attribute absence.
  return {
    group: "UNK",
    label: "UNK",
    missingAttributes: [],
    classificationReason: reason,
  };
}

function snapshotProvenance(best: CatalogSnapshot): PrivacyClassification["snapshot"] {
  return {
    id: best.id,
    sourceKind: best.sourceKind,
    fetchedAtMs: best.fetchedAtMs,
    ...(best.lastSeenAtMs !== undefined ? { lastSeenAtMs: best.lastSeenAtMs } : {}),
  };
}

/**
 * Privacy classification for one (provider, model) from the most
 * recently observed snapshot of the provider's authoritative
 * source. "Newest" is by lastSeenAtMs (when this exact catalog
 * content was last seen; refetching identical content refreshes
 * it without moving fetchedAtMs, the snapshot-in-effect key used
 * by pricing), then fetchedAtMs, then id. Never borrows another
 * source and never falls back to older snapshots.
 */
export function privacyAttributesFor(
  snapshots: readonly CatalogSnapshot[],
  providerId: string,
  modelId: string,
): PrivacyClassification {
  const policy = policyForProvider(providerId);
  const sourceKind = sourceKindForProvider(providerId);
  const seenOf = (s: CatalogSnapshot) => s.lastSeenAtMs ?? s.fetchedAtMs;
  let best: CatalogSnapshot | undefined;
  for (const s of snapshots) {
    if (s.sourceKind !== sourceKind) continue;
    if (
      best === undefined ||
      seenOf(s) > seenOf(best) ||
      (seenOf(s) === seenOf(best) &&
        (s.fetchedAtMs > best.fetchedAtMs ||
          (s.fetchedAtMs === best.fetchedAtMs && s.id > best.id)))
    ) {
      best = s;
    }
  }
  if (best === undefined) return unk("no_snapshot");
  const resolved = strictResolve(best, policy.catalogProviderId, modelId);
  if (resolved === "ambiguous") {
    return { ...unk("alias_ambiguous"), snapshot: snapshotProvenance(best) };
  }
  if (resolved === undefined) {
    return { ...unk("model_absent"), snapshot: snapshotProvenance(best) };
  }
  return {
    ...classifyPrivacy(resolved.privacy),
    snapshot: snapshotProvenance(best),
  };
}

/**
 * Privacy classification across every provider that publishes the
 * model in the loaded catalog (direct id, canonical id or alias).
 * Deterministic data-driven replacement for a caller-supplied alias
 * map: agreement wins, disagreement is an explicit unknown (never an
 * arbitrary pick), and no provider data is unknown. CLI and plugin
 * both call this, so their answers cannot diverge.
 */
export function privacyAttributesConsensus(
  snapshots: readonly CatalogSnapshot[],
  providerId: string,
  modelId: string,
): PrivacyClassification {
  // A provider is a candidate only from its newest authoritative
  // snapshot: an alias removed later must not keep contributing UNK and
  // turn an agreed classification into alias_ambiguous.
  const newestBySource = new Map<CatalogSourceKind, CatalogSnapshot>();
  const seenOf = (s: CatalogSnapshot) => s.lastSeenAtMs ?? s.fetchedAtMs;
  for (const s of snapshots) {
    const best = newestBySource.get(s.sourceKind);
    if (
      best === undefined ||
      seenOf(s) > seenOf(best) ||
      (seenOf(s) === seenOf(best) &&
        (s.fetchedAtMs > best.fetchedAtMs ||
          (s.fetchedAtMs === best.fetchedAtMs && s.id > best.id)))
    ) {
      newestBySource.set(s.sourceKind, s);
    }
  }
  const providerIds = new Set<string>([providerId]);
  for (const s of newestBySource.values()) {
    for (const m of s.models) {
      if (m.modelId === modelId || m.canonicalId === modelId || m.aliases.includes(modelId)) {
        providerIds.add(m.providerId);
      }
    }
  }
  let agreed: PrivacyClassification | undefined;
  for (const candidate of [...providerIds].sort()) {
    const classification = privacyAttributesFor(snapshots, candidate, modelId);
    if (agreed === undefined) {
      agreed = classification;
      continue;
    }
    if (agreed.group !== classification.group) return unk("alias_ambiguous");
  }
  return agreed ?? unk("no_snapshot");
}

const LEVEL_RANK: Readonly<Record<PrivacyLevel, number>> = { deny: 0, shadow: 1, advise: 2 };

export interface ResolvedPrivacyPolicy {
  readonly levelFor: (group: PrivacyGroupKind, label?: string) => {
    readonly level: PrivacyLevel;
    readonly source: PrivacyPolicySource;
  };
}

/**
 * Resolve owner layers (least to most specific) plus the
 * most-numerous fallback: a group with no explicit setting and no
 * explicit default inherits the level of the most numerous
 * explicitly configured group in the population (counted once
 * per distinct provider/model), but inference may only tighten,
 * never loosen past the built-in level — UNK stays denied unless
 * the owner sets it explicitly.
 */
export function resolvePrivacyPolicy(
  layers: readonly PrivacyPolicyConfig[],
  population: readonly PrivacyClassification[],
): ResolvedPrivacyPolicy {
  const mergedGroups = new Map<string, PrivacyLevel>();
  let mergedDefault: PrivacyLevel | undefined;
  for (const layer of layers) {
    if (layer.default !== undefined) mergedDefault = layer.default;
    for (const [key, value] of Object.entries(layer.groups ?? {})) {
      if (value !== undefined) mergedGroups.set(key, value);
    }
  }
  const counts = new Map<PrivacyGroupKind, number>();
  for (const c of population) counts.set(c.group, (counts.get(c.group) ?? 0) + 1);
  let inferenceSource: PrivacyGroupKind | undefined;
  let inferenceCount = 0;
  for (const group of PRIVACY_GROUP_ORDER) {
    if (!mergedGroups.has(group)) continue;
    const count = counts.get(group) ?? 0;
    if (count > inferenceCount) {
      inferenceCount = count;
      inferenceSource = group;
    }
  }
  const lookup = (group: PrivacyGroupKind, label?: string): PrivacyLevel | undefined => {
    if (label !== undefined && mergedGroups.has(label)) return mergedGroups.get(label);
    return mergedGroups.get(group);
  };
  return {
    levelFor: (group, label) => {
      const explicit = lookup(group, label);
      if (explicit !== undefined) return { level: explicit, source: "explicit" };
      if (mergedDefault !== undefined) return { level: mergedDefault, source: "default" };
      const builtin = PRIVACY_BUILTIN_LEVELS[group];
      if (inferenceSource !== undefined && inferenceCount > 0) {
        const inferred = mergedGroups.get(inferenceSource)!;
        // Safety floor: inference may tighten, never loosen past built-in.
        if (LEVEL_RANK[inferred] <= LEVEL_RANK[builtin]) {
          return { level: inferred, source: "most_numerous" };
        }
      }
      return { level: builtin, source: "builtin" };
    },
  };
}

function modelKeyOf(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

export function resolveRecommendationPrivacy(
  models: readonly Pick<StoredOutcome, "providerId" | "modelId">[],
  snapshots: readonly CatalogSnapshot[],
  layers: readonly PrivacyPolicyConfig[],
  hostAllowedUnavailable = false,
) {
  const classifications = new Map<string, PrivacyClassification>();
  for (const { providerId, modelId } of models) {
    const key = modelKeyOf(providerId, modelId);
    if (!classifications.has(key)) {
      classifications.set(key, hostAllowedUnavailable
        ? unk("host_allowed_unavailable")
        : privacyAttributesConsensus(snapshots, providerId, modelId));
    }
  }
  return {
    classifications,
    policy: resolvePrivacyPolicy(layers, [...classifications.values()]),
  };
}

/**
 * Rank outcomes, classify each distinct (provider, model) from
 * the snapshots, resolve the owner's policy layers, then apply
 * eligibility: denied groups split out, shadow-policy groups
 * are demoted (ranking status preserved), and untagged groups
 * may advise only from an explicitly configured level.
 */
export function computeEligibleRecommendations(
  outcomes: readonly StoredOutcome[],
  nowMs: number,
  opts: {
    readonly snapshots: readonly CatalogSnapshot[];
    readonly privacyLayers?: readonly PrivacyPolicyConfig[];
    readonly taskClass?: string;
    readonly manualOnly?: boolean;
    /** Outcomes used only to resolve the privacy policy population. */
    readonly privacyPopulation?: readonly StoredOutcome[];
    /** The host's own model catalog: models it currently allows. */
    readonly hostAllowedModels?: readonly {
      readonly providerId: string;
      readonly modelId: string;
    }[];
    readonly hostAllowedUnavailable?: boolean;
  },
): EligibleRecommendResult {
  const ranked = computeRecommendations(outcomes, nowMs, {
    ...(opts.taskClass !== undefined ? { taskClass: opts.taskClass } : {}),
    ...(opts.manualOnly === true ? { manualOnly: true } : {}),
  });
  const population = opts.privacyPopulation ?? outcomes;
  const populationRanked = population === outcomes
    ? ranked
    : computeRecommendations(population, nowMs);
  const { classifications, policy } = resolveRecommendationPrivacy(
    populationRanked === ranked ? ranked.groups : [...populationRanked.groups, ...ranked.groups],
    opts.snapshots, opts.privacyLayers ?? [], opts.hostAllowedUnavailable,
  );
  const hostCatalog = opts.hostAllowedModels !== undefined
    ? new Set(opts.hostAllowedModels.map((m) => modelKeyOf(m.providerId, m.modelId)))
    : undefined;
  const groups: RecommendGroup[] = [];
  const deniedGroups: DeniedRecommendGroup[] = [];
  for (const g of ranked.groups) {
    const classification = classifications.get(modelKeyOf(g.providerId, g.modelId))!;
    const { level, source } = policy.levelFor(classification.group, classification.label);
    const hostAllowed = hostCatalog === undefined
      ? undefined
      : hostCatalog.has(modelKeyOf(g.providerId, g.modelId));
    const base: Omit<RecommendGroup, "status"> = {
      ...g,
      ...(hostAllowed !== undefined ? { hostAllowed } : {}),
      privacy: {
        group: classification.group,
        label: classification.label,
        level,
        source,
        ...(classification.classificationReason !== undefined
          ? { classificationReason: classification.classificationReason }
          : {}),
        ...(classification.missingAttributes.length > 0
          ? { missingAttributes: classification.missingAttributes }
          : {}),
        ...(classification.limitedRegions !== undefined
          ? { limitedRegions: classification.limitedRegions }
          : {}),
        ...(classification.snapshot !== undefined ? { snapshot: classification.snapshot } : {}),
      },
    };
    if (hostAllowed === false) {
      // The host will not run this model: never recommend it, even
      // when its privacy class and ranking would allow it.
      deniedGroups.push({
        ...base,
        status: "denied",
        hostRestriction: "not_in_host_catalog",
        privacy: { ...base.privacy!, rankingStatus: g.status },
      });
      continue;
    }
    if (level === "deny") {
      deniedGroups.push({
        ...base,
        status: "denied",
        privacy: { ...base.privacy!, rankingStatus: g.status },
      });
      continue;
    }
    if (level === "advise" && g.status === "advise" && (g.taskClass === undefined || g.taskClass === "")) {
      if (source === "most_numerous" || source === "builtin") {
        groups.push({
          ...base,
          status: "shadow",
          privacy: {
            ...base.privacy!,
            reason: "untagged_requires_explicit_default",
            rankingStatus: "advise",
          },
        });
        continue;
      }
    }
    if (level === "shadow" && g.status === "advise") {
      groups.push({
        ...base,
        status: "shadow",
        privacy: { ...base.privacy!, reason: "policy_shadow", rankingStatus: "advise" },
      });
      continue;
    }
    groups.push({ ...base, status: g.status });
  }
  return { groups, deniedGroups, untaggedFailures: ranked.untaggedFailures };
}

/**
 * Both entry points (CLI and plugin) use this one function, so the
 * privacy answer is derived only from catalog data through the
 * provider consensus algorithm. Host eligibility is a separate claim:
 * it is set only from the host's own model catalog when the caller
 * passes one (`hostAllowedModels`), never inferred from an alias or a
 * price catalog. Callers without a host leave it unreported/unknown.
 */
export function computeHostRecommendations(
  outcomes: readonly StoredOutcome[],
  nowMs: number,
  opts: {
    readonly snapshots: readonly CatalogSnapshot[];
    readonly privacyLayers?: readonly PrivacyPolicyConfig[];
    readonly taskClass?: string;
    readonly manualOnly?: boolean;
    /** Outcomes used only to resolve the privacy policy population. */
    readonly privacyPopulation?: readonly StoredOutcome[];
    /** The host's own model catalog, when the caller has a host. */
    readonly hostAllowedModels?: readonly {
      readonly providerId: string;
      readonly modelId: string;
    }[];
  },
): EligibleRecommendResult {
  // Host eligibility is claimed only from the host's own catalog:
  // without it no hostAllowed field is emitted, and it is never
  // inferred from a price catalog or a provider alias.
  return computeEligibleRecommendations(outcomes, nowMs, opts);
}
