// Dependency-free DTO contract for the standalone forms app (design
// §4). No imports on purpose (like packages/pill/src/contract.ts):
// server, browser client and tests must all be able to consume it.
// Money/percent values are integer strings with a unit, never floats.

export type Completeness = "known" | "partial" | "unknown";
export type Freshness = "fresh" | "may_be_stale" | "stale" | "unknown" | "not_applicable";
export type MessageParams = Readonly<Record<string, string>>;

export type DimensionCode =
  | "view" | "source" | "sidecar" | "facts" | "tokens" | "rate" | "denominator"
  | "share" | "coverage" | "provider_window" | "reconciliation" | "spend"
  | "host_catalog" | "privacy" | "outcomes" | "plan" | "catalog" | "rules"
  | "observations" | "ingest" | "retention" | "launches" | "generations"
  | "counts" | "artifact" | "report" | "tariff_report" | "identity";

export type UnknownReasonCode =
  | "not_recorded" | "no_source" | "insufficient_evidence"
  | "incomparable_scope" | "unsupported" | "invalid_data" | "request_failed";

export type NoticeCode =
  | "coverage_provisional" | "snapshot_archived" | "rule_unverified"
  | "observation_stale" | "observation_reset_passed" | "catalog_stale"
  | "identity_config_invalid" | "payload_evicted" | "partial_facts_excluded"
  | "report_unmatched" | "privacy_policy_applied" | "counterfactual_excluded"
  | "assumption_used";

export type ErrorCode =
  | "invalid_selector" | "not_found" | "sidecar_missing" | "source_missing"
  | "unsupported_layout" | "schema_gate_failed" | "sidecar_busy" | "io_failed"
  | "artifact_missing" | "artifact_unreadable" | "artifact_invalid"
  | "artifact_checksum_missing" | "artifact_checksum_malformed"
  | "artifact_checksum_mismatch" | "artifact_version_unsupported"
  | "artifact_unsafe_timestamp" | "internal_error";

export const DIMENSION_CODES: readonly DimensionCode[] = [
  "view", "source", "sidecar", "facts", "tokens", "rate", "denominator",
  "share", "coverage", "provider_window", "reconciliation", "spend",
  "host_catalog", "privacy", "outcomes", "plan", "catalog", "rules",
  "observations", "ingest", "retention", "launches", "generations",
  "counts", "artifact", "report", "tariff_report", "identity",
];
export const UNKNOWN_REASON_CODES: readonly UnknownReasonCode[] = [
  "not_recorded", "no_source", "insufficient_evidence", "incomparable_scope",
  "unsupported", "invalid_data", "request_failed",
];
export const NOTICE_CODES: readonly NoticeCode[] = [
  "coverage_provisional", "snapshot_archived", "rule_unverified",
  "observation_stale", "observation_reset_passed", "catalog_stale",
  "identity_config_invalid", "payload_evicted", "partial_facts_excluded",
  "report_unmatched", "privacy_policy_applied", "counterfactual_excluded",
  "assumption_used",
];
export const ERROR_CODES: readonly ErrorCode[] = [
  "invalid_selector", "not_found", "sidecar_missing", "source_missing",
  "unsupported_layout", "schema_gate_failed", "sidecar_busy", "io_failed",
  "artifact_missing", "artifact_unreadable", "artifact_invalid",
  "artifact_checksum_missing", "artifact_checksum_malformed",
  "artifact_checksum_mismatch", "artifact_version_unsupported",
  "artifact_unsafe_timestamp", "internal_error",
];

export interface ErrorInfo {
  readonly code: ErrorCode;
  readonly messageKey: `error.${ErrorCode}`;
  readonly params?: MessageParams;
}

export interface UnknownDimension {
  readonly code: DimensionCode;
  readonly reason: UnknownReasonCode;
  readonly messageKey: `unknown.${UnknownReasonCode}`;
  readonly params?: MessageParams;
}

export interface Notice {
  readonly code: NoticeCode;
  readonly severity: "info" | "warning" | "danger";
  readonly messageKey: `notice.${NoticeCode}`;
  readonly params?: MessageParams;
}

export interface Provenance {
  readonly sourceKinds?: readonly (
    | "go" | "zen" | "modelsdev" | "host" | "gate" | "provider_usage"
    | "sidecar" | "local_config" | "transfer_preview" | "transfer_artifact"
  )[];
  readonly snapshots?: readonly {
    readonly id: string;
    readonly sourceKind: "go" | "zen" | "modelsdev";
    readonly fetchedAtMs: number;
    readonly lastSeenAtMs?: number;
  }[];
  readonly planVersionIds?: readonly string[];
  readonly pricingBases?: readonly ("at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage")[];
  readonly priceGenerations?: readonly string[];
  readonly normGenerations?: readonly string[];
  readonly ruleAssertionIds?: readonly string[];
  readonly factIds?: readonly string[];
  readonly devices?: readonly {
    readonly deviceId?: string;
    readonly origin: "local" | "imported" | "mixed" | "unknown";
    readonly sourceDeviceId?: string;
  }[];
  readonly recordedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly label?: {
    readonly date: string;
    readonly provenance: "official" | "event" | "launch" | "estimate";
    readonly precision?: "date";
  };
}

export interface ViewEnvelope<T> {
  readonly v: 1;
  readonly completeness: Completeness;
  readonly freshness: Freshness;
  readonly asOfMs: number;
  readonly generatedAtMs: number;
  readonly observedAtMs?: number;
  readonly staleAgeMs?: number;
  readonly ttlMs?: number;
  readonly hardStaleMs?: number;
  readonly coverage?: {
    readonly scope: "selection" | "account";
    readonly devicesIncluded: readonly string[];
    readonly unattributed: boolean;
    readonly complete: boolean;
  };
  readonly notices: readonly Notice[];
  readonly provenance: Provenance;
  readonly data?: T;
  readonly unknown?: readonly UnknownDimension[];
  readonly error?: ErrorInfo;
}

export type Section<T> = ViewEnvelope<T>;

// --- Value types (design §4.2). ScaledInt never a JS number. ---
export const SCALED_INT_RE = /^(0|[1-9][0-9]*)$/;
export const SIGNED_SCALED_INT_RE = /^(0|-?[1-9][0-9]*)$/;

export type ScaledInt = string;
export type SignedScaledInt = string;
export type Count = ScaledInt;

export function isScaledInt(value: unknown): value is ScaledInt {
  return typeof value === "string" && SCALED_INT_RE.test(value);
}
export function isSignedScaledInt(value: unknown): value is SignedScaledInt {
  return typeof value === "string" && SIGNED_SCALED_INT_RE.test(value);
}
export function isCount(value: unknown): value is Count {
  return isScaledInt(value);
}

// Token kinds/units mirror src/domain/tokens.ts without importing it
// (dependency-free contract); keep in sync with that module.
export const TOKEN_KINDS = [
  "input", "output", "reasoning", "cache_read", "cache_write", "image",
  "audio", "pdf", "audio_output", "image_output", "video_output",
  "pdf_output", "tool_output",
] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];
export const TOKEN_UNITS = [
  "tokens", "seconds", "items", "character", "minute", "second", "image",
] as const;
export type TokenUnit = (typeof TOKEN_UNITS)[number];
export function isTokenKind(value: unknown): value is TokenKind {
  return typeof value === "string" && (TOKEN_KINDS as readonly string[]).includes(value);
}
export function isTokenUnit(value: unknown): value is TokenUnit {
  return typeof value === "string" && (TOKEN_UNITS as readonly string[]).includes(value);
}

export interface SubscriptionMonthlyPrice {
  readonly unit: "subscription_USD_micros_per_month";
  readonly value: ScaledInt;
}
export interface BalanceAmount {
  readonly unit: "balance_USD_micros";
  readonly value: ScaledInt;
}
export interface QuotaDenominator {
  readonly unit: "go_denominator_USD_micros";
  readonly value: ScaledInt;
}
export interface ExactCost {
  readonly unit: "exact_scaled_usd";
  readonly value: ScaledInt;
}
export interface ListRate {
  readonly unit: "list_USD_micros_per_million";
  readonly perUnit: TokenUnit;
  readonly value: ScaledInt;
}
export type AllowanceAmount =
  | {
      readonly unit: "allowance_units";
      readonly value: ScaledInt;
      readonly planVersionId: string;
      readonly quantityUnit: TokenUnit;
      readonly kind: TokenKind;
    }
  | {
      readonly unit: "allowance_units";
      readonly value: ScaledInt;
      readonly planVersionId: string;
      readonly quantityUnit: "plan_points";
    };
export type Amount =
  | SubscriptionMonthlyPrice | BalanceAmount | QuotaDenominator
  | ExactCost | ListRate | AllowanceAmount;

export interface Percent {
  readonly unit: "percent_scaled";
  readonly value: ScaledInt;
}
export interface PercentDelta {
  readonly unit: "percentage_points_scaled";
  readonly value: SignedScaledInt;
}

export const FULL_PERCENT_SCALED = "100000000";

function scaledString(value: bigint | string, signed: boolean): string {
  const text = typeof value === "bigint" ? value.toString() : value;
  const ok = signed ? isSignedScaledInt(text) : isScaledInt(text);
  if (!ok) throw new RangeError("contract: scaled integer string required");
  return text;
}

export function exactCost(value: bigint | string): ExactCost {
  return { unit: "exact_scaled_usd", value: scaledString(value, false) };
}
export function percent(value: bigint | string): Percent {
  return { unit: "percent_scaled", value: scaledString(value, false) };
}
export function percentDelta(value: bigint | string): PercentDelta {
  // Canonical zero ("0" / 0n) is a legitimate exact-match delta;
  // the signed regex already rejects the non-canonical "-0".
  return { unit: "percentage_points_scaled", value: scaledString(value, true) };
}
export function listRate(value: bigint | string, perUnit: TokenUnit): ListRate {
  if (!isTokenUnit(perUnit)) throw new RangeError("contract: unknown token unit");
  return { unit: "list_USD_micros_per_million", perUnit, value: scaledString(value, false) };
}
export function countOf(value: bigint | number | string): Count {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    throw new RangeError("contract: count must be a safe integer");
  }
  return scaledString(typeof value === "bigint" ? value : String(value), false) as Count;
}

export type OpaqueId = string;
export const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export function isOpaqueId(value: unknown): value is OpaqueId {
  return typeof value === "string" && OPAQUE_ID_RE.test(value);
}
export const ARTIFACT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export function isArtifactId(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_ID_RE.test(value);
}

// --- Status sections implemented by the shell slice (F5 adds more). ---
export type StatusSectionName =
  | "source" | "sidecar" | "identity" | "catalog" | "ingest" | "observations"
  | "retention" | "launches" | "generations" | "counts";
export const STATUS_SECTION_NAMES: readonly StatusSectionName[] = [
  "source", "sidecar", "identity", "catalog", "ingest", "observations",
  "retention", "launches", "generations", "counts",
];

export interface SourceStatusData {
  readonly sourceLabel: string;
  readonly schemaGate: "passed" | "not_checked";
}
export interface SidecarStatusData {
  readonly layout: "current";
  readonly sizeBytes?: ScaledInt;
  readonly deviceId?: OpaqueId;
  readonly integrityCheck: "pass" | "fail" | "not_checked";
  readonly foreignKeyCheck: "pass" | "fail" | "not_checked";
}
// --- F5 status sections (design §4.6): every section is its own
// typed envelope; all ten names are the closed v1 set. ---
export interface DeviceSeenView {
  readonly deviceId?: OpaqueId;
  readonly origin: "local" | "imported" | "mixed" | "unknown";
  readonly sourceDeviceId?: OpaqueId;
  readonly localLabel?: string;
  readonly revisions: Count;
  readonly facts: Count;
  readonly outcomes: Count;
  readonly launches: Count;
  readonly firstActivityMs?: number;
  readonly lastActivityMs?: number;
}
export interface SubscriptionLabelView {
  readonly provider: string;
  readonly tier: string;
  readonly planVersionId?: OpaqueId;
  readonly localLabel?: string;
  readonly localOwnerLabel?: string;
}
export interface IdentityStatusData {
  readonly installationInitialized: boolean;
  readonly installation?: { readonly deviceId: OpaqueId; readonly localLabel?: string };
  readonly subscriptions: readonly SubscriptionLabelView[];
  readonly devices: readonly DeviceSeenView[];
}
export interface CatalogSnapshotView {
  readonly id: OpaqueId;
  readonly sourceKind: "go" | "zen" | "modelsdev";
  readonly fetchedAtMs: number;
  readonly lastSeenAtMs?: number;
  readonly counts: { readonly models: Count; readonly rates: Count; readonly multipliers: Count };
  readonly trustState: "trusted" | "archived" | "unknown";
  readonly freshness: Freshness;
}
export interface CatalogStatusData {
  readonly snapshots: readonly CatalogSnapshotView[];
}
export interface CatalogSnapshotDetailData {
  readonly snapshot: CatalogSnapshotView;
}
export interface IngestStatusData {
  readonly cursorRowid?: ScaledInt;
  readonly watermark?: string;
  readonly lastStateUpdateMs?: number;
  readonly lastFullResyncMs?: number;
  // Change flags are not stored in the sidecar (change_json is a
  // source fingerprint) and are never projected: omitted, not faked.
}
export interface CatalogObservationView {
  readonly id: OpaqueId;
  readonly kind: string;
  readonly sourceKind: string;
  readonly status: "success" | "failed" | "partial" | "unavailable";
  readonly completeness: "complete" | "partial" | "unknown";
  readonly httpStatus?: number;
  readonly observedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly payloadState: "present" | "evicted" | "missing" | "unknown";
  readonly payloadExpiresAtMs?: number;
}
export interface InterpretationView {
  readonly id: OpaqueId;
  readonly observationId: OpaqueId;
  readonly interpreter: string;
  readonly interpretedAtMs?: number;
  readonly inventoryStatus: "complete" | "partial" | "unknown";
  readonly pricesStatus: "complete" | "partial" | "unknown";
  readonly attributesStatus: "complete" | "partial" | "unknown";
}
export interface ResidualObservationView {
  readonly observationId: OpaqueId;
  readonly accountScope: string;
  readonly kind: string;
  readonly observedAtMs: number;
  readonly windows: readonly ResidualWindowView[];
  readonly payloadState: "present" | "evicted" | "missing" | "unknown";
  readonly payloadExpiresAtMs?: number;
}
export interface ObservationsStatusData {
  readonly catalogObservations: readonly CatalogObservationView[];
  readonly interpretations: readonly InterpretationView[];
  readonly residualObservations: readonly ResidualObservationView[];
}
export interface RetentionStatusData {
  readonly payloadMaxBytes?: ScaledInt;
  readonly payloadTtlMs?: ScaledInt;
  readonly payloadBudgetBytes?: ScaledInt;
  readonly rawDataDays?: ScaledInt;
  readonly observerCommittedMarkerCap?: ScaledInt;
  readonly payloadExpiries?: readonly { readonly id: OpaqueId; readonly expiresAtMs?: number }[];
}
export interface LaunchView {
  readonly runId: OpaqueId;
  readonly deviceId?: OpaqueId;
  readonly anchor?: string;
  readonly source?: string;
  readonly launchedAtMs?: number;
  readonly heartbeatAtMs?: number;
  readonly closedAtMs?: number;
  readonly refreshStatus?: string;
  readonly covered: boolean | null;
}
export interface LaunchesStatusData { readonly launches: readonly LaunchView[] }
export interface GenerationCountView {
  readonly stamp: string;
  readonly rows: Count;
}
export interface GenerationsStatusData {
  readonly normGenerations: readonly GenerationCountView[];
  readonly priceGenerations: readonly GenerationCountView[];
}
export interface ProviderCountView {
  readonly provider: string;
  readonly fullFacts: Count;
  readonly partialFacts: Count;
  readonly unpricedRevisions: Count;
}
export interface CountsStatusData {
  readonly revisions: Count;
  readonly pricedByProvider: readonly ProviderCountView[];
  readonly pricingAttempts: Count;
  readonly populations: readonly {
    readonly code: "revisions" | "full_facts" | "partial_facts" | "unpriced_revisions" | "pricing_attempts";
    readonly count: Count;
  }[];
}
export interface StatusSectionMap {
  source: SourceStatusData;
  sidecar: SidecarStatusData;
  identity: IdentityStatusData;
  catalog: CatalogStatusData;
  ingest: IngestStatusData;
  observations: ObservationsStatusData;
  retention: RetentionStatusData;
  launches: LaunchesStatusData;
  generations: GenerationsStatusData;
  counts: CountsStatusData;
}
export type StatusSummaryData = {
  readonly [K in StatusSectionName]: Section<StatusSectionMap[K]>;
};
export type StatusSectionResult = {
  [K in StatusSectionName]: { readonly section: K; readonly result: Section<StatusSectionMap[K]> };
}[StatusSectionName];
export type StatusDetailResult = {
  readonly section: "catalog";
  readonly id: OpaqueId;
  readonly result: Section<CatalogSnapshotDetailData>;
};
export type StatusResponseData = StatusSummaryData | StatusSectionResult | StatusDetailResult;

// --- F2 model list and card (design §4.6). ---
export interface ModelListItemView {
  readonly provider: string;
  readonly model: string;
  readonly era: "free" | "paid" | "unknown";
  readonly hostAllowed: "allowed" | "denied" | "unreported";
  readonly hostRestriction?: "not_in_host_catalog";
  /** Base-tier catalog prices per 1M (forms v2 list columns). */
  readonly prices?: readonly { readonly kind: TokenKind; readonly rate: ListRate }[];
  /** Monthly denominator when all computable facts agree on one. */
  readonly denominator?: QuotaDenominator;
  /** Known at_time full-fact subtotal over all selected facts. */
  readonly amount?: ExactCost;
  /** Computed monthly-allowance share over all selected facts. */
  readonly share?: Percent;
  readonly facts: Count;
}
export interface ModelListData {
  readonly items: Section<readonly ModelListItemView[]>;
  readonly nextPage?: string;
}
export interface ModelAliasView {
  readonly alias: string;
  readonly canonicalModelId?: string;
  readonly ambiguous: boolean;
}
export interface ModelIdentityView {
  readonly provider: string;
  readonly model: string;
  readonly aliases?: readonly ModelAliasView[];
}
export interface PeakMultiplierView {
  readonly ruleKind: "time" | "date";
  readonly factorScaled: ScaledInt;
  readonly utcDays?: readonly string[];
  readonly utcWindows?: readonly { readonly start: string; readonly end: string }[];
  readonly dateFromMs?: number;
}
export interface ModelRateView {
  readonly kind: TokenKind;
  readonly rate: ListRate;
  readonly tierMinContextTokens: ScaledInt;
}
export interface ModelTermsView {
  readonly asOfMs: number;
  readonly era: "free" | "paid" | "unknown";
  readonly rates: readonly ModelRateView[];
  readonly multipliers: readonly PeakMultiplierView[];
  readonly provenance: Provenance;
}
export type PrivacyClassificationReason =
  | "no_snapshot" | "model_absent" | "alias_ambiguous" | "host_allowed_unavailable";
export interface ModelPrivacyView {
  readonly group: "ZDR+" | "ZDR<n>" | "ZDR-" | "TRN" | "UNK";
  /** Why the classifier landed on UNK, when that is resolution-driven. */
  readonly classificationReason?: PrivacyClassificationReason;
  readonly missingAttributes: readonly string[];
  readonly limitedRegions?: boolean;
  readonly appliedLevel: "advise" | "shadow" | "deny";
  readonly policySource: "builtin" | "owner" | "unknown";
  // Demotion reasons are read-time outcomes of the CURRENT
  // recommendation (ModelRecommendationView), never of this dated
  // classification — intentionally absent here.
  readonly provenance: Provenance;
}
export interface ModelRecommendationView {
  readonly status: "advise" | "shadow" | "denied";
  /** Current-policy demotion reasons (closed codes), read-time only. */
  readonly demotionReasons: readonly string[];
  readonly successRate?: Percent;
  readonly total: Count;
  readonly outcomesSeen: Count;
  readonly manual: Count;
  readonly automatic: Count;
  readonly untaggedFailures: Count;
  readonly noPositiveEvidence?: boolean;
}
export interface DeviceOutcomeCountView {
  readonly deviceId?: OpaqueId;
  readonly origin: "local" | "imported" | "mixed" | "unknown";
  readonly sourceDeviceId?: OpaqueId;
  readonly successes: Count;
  readonly failures: Count;
  readonly total: Count;
}
export interface PlanCoverageView {
  readonly provider: string;
  readonly episodeId?: OpaqueId;
  readonly episodeFromMs?: number;
  readonly denominator?: QuotaDenominator;
  /** Where the shown denominator comes from. This is an
   *  EPISODE-level potential condition, not proof a denominator
   *  was applied to any specific fact. */
  readonly denominatorSource?: "episode_override" | "catalog_snapshot";
  /** An episode override is recorded but unusable (e.g. 0): the
   *  core resolver treats it as missing — never falls through to
   *  the catalog denominator. */
  readonly denominatorRecordedUnusable?: boolean;
  /** This model's computed share of the monthly allowance over the
   *  selected facts (same rules as the overview: only when the
   *  denominator is computable, never a fabricated 0). */
  readonly share?: Percent;
}
export interface ModelCardData {
  readonly identity: Section<ModelIdentityView>;
  readonly terms: Section<ModelTermsView>;
  readonly privacy: Section<ModelPrivacyView>;
  readonly hostAllowed: Section<{
    readonly status: "allowed" | "denied" | "unreported";
    readonly reason?: "not_in_host_catalog";
  }>;
  readonly recommendation: Section<ModelRecommendationView>;
  readonly perDeviceOutcomes: Section<readonly DeviceOutcomeCountView[]>;
  readonly spend: Section<SpendListData>;
  readonly planCoverage: Section<PlanCoverageView>;
}

// --- F4 plan, windows and limits (design §4.6). ---
export type WindowSpecView =
  | { readonly key: string; readonly kind: "fixed"; readonly lengthMs: number; readonly anchorMs: number; readonly capPercent: Percent }
  | { readonly key: string; readonly kind: "calendarMonthly"; readonly anchorMs: number; readonly capPercent: Percent };
export interface WindowPaceView {
  readonly interval: { readonly startMs: number; readonly endMs: number };
  readonly usedSharePercent: Percent;
  readonly capUsedPercent: Percent;
  readonly resetsAtMs?: number;
  readonly exhaustionEstimateMs?: number;
}
export type PlanWindowView =
  | { readonly basis: "plan"; readonly planVersionId?: OpaqueId; readonly spec: WindowSpecView; readonly pace: Section<WindowPaceView> }
  | {
      readonly basis: "derived_from_provider_resetsAt";
      readonly observationId: OpaqueId;
      readonly observedAtMs: number;
      readonly spec: WindowSpecView;
      readonly assumedFields: readonly ("anchorMs" | "lengthMs" | "capPercent")[];
      readonly pace: Section<WindowPaceView>;
    }
  | { readonly basis: "all_history_no_plan"; readonly fromMs: number; readonly toMs: number; readonly computedShare?: Percent };
export interface PlanEpisodeView {
  readonly id: OpaqueId;
  readonly planVersionId: OpaqueId;
  readonly provider: string;
  readonly tier: string;
  readonly kind: "subscription" | "free_period";
  readonly price?: SubscriptionMonthlyPrice;
  readonly fromMs: number;
  readonly toMs?: number;
}
export interface PlanGapView { readonly fromMs: number; readonly toMs: number }
export interface DenominatorRowView {
  readonly provider: string;
  readonly tier: string;
  readonly model: string;
  readonly denominator?: QuotaDenominator;
  readonly source: "episode_override" | "catalog_snapshot" | "missing";
  readonly planVersionId?: OpaqueId;
  readonly snapshotId?: OpaqueId;
  readonly assumedTier?: boolean;
}
export interface EraRowView {
  readonly eraId: string;
  readonly kind: "subscription" | "free_period" | "unknown";
  readonly ownShare?: Percent;
  readonly counterfactualShare?: Percent;
  readonly listUsdEquivalent?: ExactCost;
  readonly eraPrice?: SubscriptionMonthlyPrice;
  readonly devicesIncluded: readonly OpaqueId[];
}
export interface PlanData {
  readonly episodes: Section<readonly PlanEpisodeView[]>;
  readonly gaps: Section<readonly PlanGapView[]>;
  readonly windows: Section<readonly PlanWindowView[]>;
  readonly denominators: Section<readonly DenominatorRowView[]>;
  readonly eras: Section<readonly EraRowView[]>;
}

// --- F3 rules and approval (design §4.6). ---
export type RuleStoredStatus = "active" | "imported_unverified" | "unknown";
export interface RuleDerivedStates {
  readonly asOfMs: number;
  readonly superseded: boolean | null;
  readonly inEffect: boolean | null;
  readonly conflict: boolean | null;
}
export interface RuleListItemView {
  readonly id: OpaqueId;
  readonly category: string;
  readonly storedStatus: RuleStoredStatus;
  readonly derived: RuleDerivedStates;
  readonly effectiveFromMs?: number;
  readonly effectiveToMs?: number;
}
export interface RuleListData {
  readonly items: Section<readonly RuleListItemView[]>;
  readonly nextPage?: string;
}
export interface RuleScopeView {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly sourceKind?: string;
}
export type RulePredicateView =
  | { readonly op: "all" | "any"; readonly args: readonly RulePredicateView[] }
  | { readonly op: "not"; readonly arg: RulePredicateView }
  | { readonly op: "eq"; readonly field: string; readonly value: string | number | boolean };
export interface RuleRateOverrideView {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  readonly usdMicrosPerMillionTokens: string;
  readonly tierMinContextTokens: ScaledInt;
}
export interface RuleValueView {
  readonly factorScaled?: ScaledInt;
  readonly when?: RulePredicateView;
  readonly rateOverrides?: readonly RuleRateOverrideView[];
}
export type RuleEvidenceRef =
  | { readonly kind: "observation" | "boundary_evidence" | "interpretation"; readonly id: OpaqueId }
  | { readonly kind: "unknown" };
export interface RuleDetailData {
  readonly id: OpaqueId;
  readonly category: string;
  readonly format: "modeltally.tariff-rule.v1" | "unsupported" | "invalid";
  readonly storedStatus: RuleStoredStatus;
  readonly derived: RuleDerivedStates;
  readonly scope?: RuleScopeView;
  readonly effectiveFromMs?: number;
  readonly effectiveToMs?: number;
  readonly recordedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly supersedes?: OpaqueId;
  readonly corrects?: OpaqueId;
  readonly value: Section<RuleValueView>;
  readonly evidence: Section<readonly RuleEvidenceRef[]>;
  readonly approvalCommand?: string;
  readonly approvalDryRunCommand?: string;
}

// --- F1 quota/spend (design §4.6). ---
export type PricingBasis = "at_time" | "retroactive_estimate" | "fallback_assumption" | "no_usage";
export type FundedClock = "accepted" | "recorded";
export interface PercentInterval {
  readonly lower: Percent;
  readonly upperExclusive: Percent;
}

export interface ResidualWindowView {
  readonly accountScope: string;
  readonly windowKey: string;
  readonly observationId: OpaqueId;
  readonly observedAtMs: number;
  readonly status: "ok" | "unknown";
  readonly usedPercent?: Percent;
  readonly resetsAtMs?: number;
  readonly resetPassed?: boolean;
}
export interface ReconciliationRowView {
  readonly accountScope: string;
  readonly windowKey: string;
  readonly observationId?: OpaqueId;
  readonly status: "provisional" | "incomparable" | "computed_only";
  readonly computed?: Percent;
  readonly reported?: Percent;
  readonly reportedInterval?: PercentInterval;
  readonly delta?: PercentDelta;
  readonly verdict?: "within_2pp" | "outside_2pp";
}
export interface QuotaData {
  readonly windows: Section<readonly ResidualWindowView[]>;
  readonly reconciliation: Section<readonly ReconciliationRowView[]>;
}

export interface SpendPeriodView {
  readonly clock: "message_time";
  readonly fromMs?: number;
  readonly toMs: number;
}
export interface SpendGroupView {
  readonly groupBy: "window" | "model" | "provider" | "basis";
  readonly key: string;
  readonly amount?: ExactCost;
  readonly facts: Count;
  readonly completeness: "full" | "partial";
  readonly provenance: Provenance;
}
export interface SpendModelShareView {
  readonly provider: string;
  readonly model: string;
  readonly amount?: ExactCost;
  readonly share?: Percent;
}
export interface SpendListData {
  readonly period: SpendPeriodView;
  readonly knownSubtotal?: ExactCost;
  readonly groups: readonly SpendGroupView[];
  readonly models: readonly SpendModelShareView[];
}
export interface FactLineView {
  readonly kind: TokenKind;
  readonly quantityUnit: TokenUnit;
  readonly count: Count;
  readonly rate?: ListRate;
  readonly amount?: ExactCost;
}
export type BoundaryReasonCode =
  | "invalid_time" | "clock_or_interval" | "hidden_changes"
  | "conflicting_evidence" | "evidence_outside_interval"
  | "insufficient_evidence" | "unknown";
export interface TariffReportView {
  readonly asOfMs: number;
  readonly clock: FundedClock;
  readonly boundary:
    | {
        readonly status: "resolved";
        readonly date: string;
        readonly provenance: "official" | "event" | "launch" | "estimate";
        readonly precision?: "date";
      }
    | { readonly status: "unknown"; readonly reason: BoundaryReasonCode };
  readonly projection:
    | { readonly status: "selected"; readonly basis: PricingBasis; readonly factId: OpaqueId }
    | { readonly status: "unknown"; readonly reason: "no_fact" | "invalid_graph" | "conflict" | "invalid_basis" };
  readonly label?: {
    readonly date: string;
    readonly provenance: "official" | "event" | "launch" | "estimate";
    readonly precision?: "date";
  };
  readonly newTariffApplies?: boolean;
}
export interface SpendFactDetailData {
  readonly section: "fact";
  readonly factId: OpaqueId;
  readonly revisionId: OpaqueId;
  readonly provider?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly pricingBasis: PricingBasis;
  readonly completeness: "full" | "partial";
  readonly knownSubtotal?: ExactCost;
  readonly unknownDimensions: readonly DimensionCode[];
  readonly lines: readonly FactLineView[];
  readonly tariffReport: Section<TariffReportView>;
  readonly auditCommand?: string;
}
export interface SpendUnpricedDetailData {
  readonly section: "revision";
  readonly revisionId: OpaqueId;
  readonly provider?: string;
  readonly model?: string;
  readonly variant?: string;
  readonly state: "unpriced";
  readonly tariffReport: Section<TariffReportView>;
}
export type SpendDetailData = SpendFactDetailData | SpendUnpricedDetailData;
export type SpendResponseData =
  | { readonly list: Section<SpendListData> }
  | { readonly detail: Section<SpendDetailData> };

// --- Human-first overview (forms v2 primary screen). One screen
// answering, in order: remaining quota per window (upper bounds from
// persisted observations only), what is burning it (per-model computed
// share cards with token-component buckets), and a cautious hint.
// Additions only: every pre-existing DTO above is unchanged. ---
export type OverviewBucket = "input" | "cache_read" | "cache_write" | "output" | "other";
export const OVERVIEW_BUCKETS: readonly OverviewBucket[] = [
  "input", "cache_read", "cache_write", "output", "other",
];
export interface OverviewWindowView {
  readonly accountScope: string;
  readonly windowKey: string;
  readonly observationId: OpaqueId;
  readonly observedAtMs: number;
  readonly status: "ok" | "unknown";
  readonly usedPercent?: Percent;
  /** Upper bound on what remains: 100% minus the reported used
   *  percent of the same observation (never an exact remainder,
   *  never live quota). Absent exactly when usedPercent is. */
  readonly remainingUpperBoundPercent?: Percent;
  readonly resetsAtMs?: number;
  readonly resetPassed?: boolean;
}
export type OverviewHintKind =
  | "no_data" | "stale" | "observation_old" | "partial" | "reset_soon" | "tight" | "ok";
export interface OverviewHintView {
  readonly kind: OverviewHintKind;
  readonly windowKey?: string;
  readonly accountScope?: string;
  /** Tightest-window remaining upper bound, when one is usable. */
  readonly remainingUpperBoundPercent?: Percent;
  readonly tightLevel?: "warn" | "block";
  readonly resetsAtMs?: number;
  readonly observedAtMs?: number;
}
export interface OverviewComponentView {
  readonly bucket: OverviewBucket;
  /** Token count summed over lines priced in whole tokens only;
   *  omitted when any line in the bucket uses another unit. */
  readonly tokens?: Count;
  /** Exact-cost amount of the bucket's known lines (at_time full
   *  facts only); omitted when no line of the bucket is known. */
  readonly amount?: ExactCost;
}
export type OverviewBarSegmentView =
  | {
      readonly kind: "model";
      readonly provider: string;
      readonly model: string;
      /** Percent of the window cap consumed by this model. */
      readonly shareOfCapPercent: Percent;
      /** Monthly-allowance share behind it (percent of month). */
      readonly shareOfMonthPercent?: Percent;
      /** Exact cost over the same facts as the share (never unknown
       *  while the share is known); `amountIncludesEstimates` marks a
       *  sum that includes non-at_time estimates. */
      readonly amount?: ExactCost;
      readonly amountIncludesEstimates?: boolean;
      readonly facts: Count;
    }
  | {
      /** Contributors that are known to exist but not quantified
       *  (unpriced/partial/missing-share facts in the window), or
       *  the unobserved rest when there is no provider percent. */
      readonly kind: "unknown";
      readonly shareOfCapPercent: Percent;
    }
  | {
      readonly kind: "remainder";
      readonly shareOfCapPercent: Percent;
    };
export interface OverviewWindowBarView {
  readonly windowKey: string;
  readonly accountScope?: string;
  /** Window cap as a percent of the monthly allowance. */
  readonly capPercent: Percent;
  /** Provider-reported used percent of this window, when observed. */
  readonly observedUsedPercent?: Percent;
  /** Computed used percent of the cap (sum of model segments). */
  readonly computedUsedPercentOfCap?: Percent;
  readonly intervalStartMs: number;
  readonly intervalEndMs: number;
  readonly resetsAtMs?: number;
  readonly segments: readonly OverviewBarSegmentView[];
  /** True when in-window contributors are not fully quantified. */
  readonly incomplete: boolean;
}
export interface OverviewOtherAmountView {
  /**
   * "estimate": exact sum of full facts priced on one non-at_time
   * basis (retroactive or fallback) outside the share population —
   * explicit, but never a total.
   * "partial_estimate": known-line sum of partial facts on a
   * non-at_time basis — a partial estimate, not a guaranteed floor.
   * "known_subtotal": known-line sum of partial at_time facts —
   * a lower bound, shown as "не менее".
   */
  readonly kind: "estimate" | "partial_estimate" | "known_subtotal";
  readonly basis: string;
  readonly amount: ExactCost;
  readonly facts: Count;
}
export interface OverviewModelView {
  readonly provider: string;
  readonly model: string;
  /** Catalog era at read time (all-zero rates = free). */
  readonly era?: "free" | "paid" | "unknown";
  /** Catalog list prices per 1M for the kinds the model carries,
   *  from the latest snapshot containing it. */
  readonly prices?: readonly { readonly kind: TokenKind; readonly rate: ListRate }[];
  /** Monthly denominator ("100% quota here = $X") when every
   *  computable fact of the model resolves to the same value. */
  readonly denominator?: QuotaDenominator;
  /** Host-allowed restrictions are primary: always present, first
   *  on the card. Standalone v2 has no host catalog input, so this
   *  is "unreported" until a same-server host adapter supplies one. */
  readonly hostAllowed: "allowed" | "denied" | "unreported";
  readonly hostRestriction?: "not_in_host_catalog";
  /** Computed share of the monthly allowance over all selected
   *  facts (core computation; partial/fallback facts excluded by
   *  the core). Absent when no denominator resolves. */
  readonly share?: Percent;
  /** Known at_time full-fact subtotal for this model. */
  readonly amount?: ExactCost;
  /** Exact cost over the same facts as `share`: the population the
   *  share was computed from. Present whenever `share` is. */
  readonly shareAmount?: ExactCost;
  /** `shareAmount` includes non-at_time (retroactive/fallback) estimates. */
  readonly shareAmountIncludesEstimates?: boolean;
  /** Known money that is not a total, per basis and completeness:
   *  full non-at_time estimates and partial known-line subtotals.
   *  Never merged into `amount`. */
  readonly otherAmounts?: readonly OverviewOtherAmountView[];
  readonly facts: Count;
  readonly components: readonly OverviewComponentView[];
}
export interface OverviewData {
  /** Plan header for the primary screen (provider/tier as recorded). */
  readonly planProvider?: string;
  readonly planTier?: string;
  readonly windows: Section<readonly OverviewWindowView[]>;
  readonly hint: Section<OverviewHintView>;
  readonly windowBar: Section<OverviewWindowBarView>;
  readonly models: Section<readonly OverviewModelView[]>;
  readonly reconciliation: Section<readonly ReconciliationRowView[]>;
}

// --- F6 transfer preview/report (design §4.6). Artifact ids use the
// stricter launch-ID pattern; labels are fixed generic strings
// derived from id/kind, never filenames or paths. ---
export interface ArtifactSummaryView {
  readonly id: OpaqueId;
  readonly kind: "envelope" | "report";
  readonly label: string;
}
export interface ExportPreviewView {
  readonly deviceId?: OpaqueId;
  readonly counts: readonly { readonly entity: string; readonly count: Count }[];
  readonly cursor?: string;
  readonly previewAtMs: number;
  readonly payloadChecksum?: string;
  readonly exportCommand?: string;
}
export interface ImportPreviewView {
  readonly schemaVersion: 2 | 3;
  readonly sourceDeviceId: OpaqueId;
  readonly cursor?: string;
  /** Artifact header export time (validated safe integer). */
  readonly exportedAtMs: number;
  readonly counts: readonly { readonly entity: string; readonly count: Count }[];
  readonly importCommand: string;
}
export interface ImportReportView {
  readonly sourceDeviceId?: OpaqueId;
  readonly cursor?: string;
  readonly imported?: readonly { readonly table: string; readonly count: Count }[];
}
export interface TransferSummaryData {
  readonly artifacts: Section<readonly ArtifactSummaryView[]>;
  readonly exportPreview: Section<ExportPreviewView>;
}
export type TransferResponseData =
  | TransferSummaryData
  | { readonly section: "export"; readonly result: Section<ExportPreviewView> }
  | { readonly section: "import"; readonly id: OpaqueId; readonly result: Section<ImportPreviewView> }
  | { readonly section: "report"; readonly id: OpaqueId; readonly result: Section<ImportReportView> };
