// SQLite sidecar adapter: implements SidecarStoragePort (driver port)
// and the core store ports. The storage layout is the single current
// one, pinned by meta.layout; a mismatch fails explicitly (rebuild
// from source) — there are no schema migrations. Pricing/norm
// generations are data stamps inside the layout, not schema versions.
// Scaled-integer money columns are TEXT so sums stay exact beyond
// 64-bit in JS bigint arithmetic.

import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createUlid, asDeviceId, type DeviceId, type EntityId } from "../../domain/identity.js";
import type { Plan, PlanVersion } from "../../domain/plans.js";
import {
  sanitizeRecordedUrl,
  type CatalogModel,
  type CatalogSnapshot,
  type RateEntry,
  type TimeMultiplierRule,
} from "../../core/catalog.js";
import type {
  CostRowInput,
  PricingAttemptInput,
  DecisionEventInput,
  OutcomeInput,
  StoredDecisionEvent,
  StoredOutcome,
  IngestState,
  MessageRevisionInput,
  PricedFact,
  ResidualObservationInput,
  SidecarStorePort,
  SourceSessionRow,
  StoredRevision,
  PartialByProviderRow,
  UnpricedByProviderRow,
  UserMessageFactInput,
  UserMessageFact,
  AssistantSignalFact,
} from "../../core/ports.js";
import type {
  RetentionLimits,
  SidecarDatabase,
  SidecarStorageOptions,
  SidecarStoragePort,
  SqlRow,
  SqlValue,
  StorageTransaction,
} from "../../storage/port.js";
import {
  PRICE_GENERATION,
  parseCostLinesJson,
  type ParsedCostLines,
  type PricedLine,
  type UnknownTokenLine,
} from "../../core/pricing.js";
import { NORM_GENERATION } from "../../core/token-shape-go.js";
import type {
  ObserverLaunch,
  ObserverObservation,
  ObserverSessionEvent,
  ObserverWritePort,
} from "../../core/observer.js";
import {
  OBSERVATION_PROVENANCE_KEYS,
  PAYLOAD_BLOB_MAX_BYTES,
  PAYLOAD_BLOB_TTL_MS,
  planPayloadBlobEvictions,
  validateObservationProvenanceValue,
  type BoundaryEvidenceInput,
  type InterpretationInput,
  type LaunchInput,
  type ObservationInput,
  type PayloadBlobInput,
  type PayloadBlobRecord,
  type RuleAssertionInput,
} from "../../core/observations.js";
import { validateImportedTariffRule, TARIFF_RULE_FORMAT } from "../../core/tariff-rules.js";

/** The one and only supported storage schema: current. There are no
 * schema versions to migrate between — incompatible sidecars are
 * rebuilt from the source. This is about the SCHEMA only: pricing/
 * norm generations inside the data are a different thing (useful,
 * immutable tariff-era stamps — see PRICE_GENERATION) and are
 * never deleted or rewritten by opening the sidecar. */
export const SIDECAR_LAYOUT = "current";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ingest_state (
  device_id TEXT PRIMARY KEY, cursor_rowid INTEGER NOT NULL,
  updated_watermark_ms INTEGER NOT NULL DEFAULT 0,
  identity_json TEXT NOT NULL DEFAULT '{}', change_json TEXT NOT NULL DEFAULT '{}',
  last_full_resync_at INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS src_session (
  device_id TEXT NOT NULL, id TEXT NOT NULL, project_id TEXT, parent_id TEXT,
  fork_session_id TEXT, fork_boundary TEXT,
  title TEXT, directory TEXT, agent TEXT, model_json TEXT,
  time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  PRIMARY KEY (device_id, id)
);
CREATE TABLE IF NOT EXISTS src_message_revision (
  revision_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, message_id TEXT NOT NULL,
  src_rowid INTEGER NOT NULL, session_id TEXT NOT NULL, source_type TEXT NOT NULL,
  seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  provider_id TEXT, model_id TEXT, variant TEXT, stored_cost_text TEXT,
  raw_data TEXT NOT NULL, raw_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  UNIQUE (device_id, message_id, raw_hash)
);
CREATE INDEX IF NOT EXISTS src_msg_revision_message_idx
  ON src_message_revision (device_id, message_id);
CREATE INDEX IF NOT EXISTS src_msg_revision_session_idx
  ON src_message_revision (device_id, session_id);
CREATE TABLE IF NOT EXISTS revision_norm (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  norm_version TEXT NOT NULL, norm_status TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (revision_id, norm_version)
);
CREATE TABLE IF NOT EXISTS token_count (
  revision_id TEXT NOT NULL, norm_version TEXT NOT NULL,
  kind TEXT NOT NULL, unit TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (revision_id, norm_version, kind, unit),
  FOREIGN KEY (revision_id, norm_version) REFERENCES revision_norm(revision_id, norm_version)
);
CREATE TABLE IF NOT EXISTS price_snapshot (
  id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_url TEXT NOT NULL,
  fetched_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, content_hash TEXT NOT NULL,
  UNIQUE (source_kind, content_hash),
  CHECK (last_seen_at >= fetched_at)
);
CREATE TABLE IF NOT EXISTS price_rate (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, kind TEXT NOT NULL,
  unit TEXT NOT NULL, usd_micros_per_million INTEGER NOT NULL,
  tier_min_context INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (snapshot_id, provider_id, model_id, kind, unit, tier_min_context)
);
CREATE TABLE IF NOT EXISTS model_alias (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, owner_model_id TEXT NOT NULL, alias TEXT NOT NULL,
  canonical_model_id TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, provider_id, owner_model_id, alias)
);
CREATE TABLE IF NOT EXISTS go_monthly_usage (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, plan_tier TEXT NOT NULL,
  usd_micros INTEGER NOT NULL,
  PRIMARY KEY (snapshot_id, provider_id, model_id, plan_tier)
);
CREATE TABLE IF NOT EXISTS peak_multiplier (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
  factor_scaled INTEGER NOT NULL CHECK (factor_scaled >= 0),
  utc_days TEXT NOT NULL, utc_windows TEXT NOT NULL,
  rule_kind TEXT NOT NULL CHECK (rule_kind IN ('time', 'date')),
  date_from INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from),
  CHECK ((rule_kind = 'time' AND date_from = 0) OR (rule_kind = 'date' AND utc_days = '' AND utc_windows = ''))
);
CREATE TABLE IF NOT EXISTS model_privacy (
  snapshot_id TEXT NOT NULL REFERENCES price_snapshot(id),
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL,
  training INTEGER, zdr INTEGER, limited_regions INTEGER,
  PRIMARY KEY (snapshot_id, provider_id, model_id)
);
CREATE TABLE IF NOT EXISTS plan (
  id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, tier_key TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS plan_provider_tier_key ON plan(provider_id, tier_key);
CREATE TABLE IF NOT EXISTS plan_version (
  plan_id TEXT NOT NULL REFERENCES plan(id), id TEXT NOT NULL, version INTEGER NOT NULL,
  monthly_price_usd_micros TEXT NOT NULL, effective_from INTEGER NOT NULL,
  tier_key TEXT NOT NULL, windows_json TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'subscription'
    CHECK (kind IN ('subscription', 'free_period')),
  effective_to INTEGER, denominators_json TEXT,
  PRIMARY KEY (plan_id, version)
);
CREATE TABLE IF NOT EXISTS msg_cost (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  norm_version TEXT NOT NULL, algo_version TEXT NOT NULL,
  snapshot_id TEXT NOT NULL DEFAULT '', plan_version_id TEXT,
  exact_scaled_usd TEXT NOT NULL, lines_json TEXT,
  pricing_basis TEXT NOT NULL DEFAULT 'at_time',
  priced_at INTEGER NOT NULL,
  accepted_at INTEGER NOT NULL DEFAULT 0
    CHECK(typeof(accepted_at) = 'integer' AND accepted_at BETWEEN 0 AND 9007199254740991),
  fact_id TEXT NOT NULL DEFAULT '', idempotency_key TEXT NOT NULL DEFAULT '',
  supersedes_fact_id TEXT, correction_op_id TEXT,
  -- fact_id is part of the identity: a correction under the same
  -- revision/generation/snapshot/basis appends instead of colliding.
  PRIMARY KEY (revision_id, norm_version, algo_version, snapshot_id, pricing_basis, fact_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS msg_cost_fact_id_key
  ON msg_cost(fact_id) WHERE fact_id <> '';
CREATE INDEX IF NOT EXISTS msg_cost_supersedes_idx ON msg_cost(supersedes_fact_id);
CREATE TABLE IF NOT EXISTS pricing_attempt (
  revision_id TEXT NOT NULL REFERENCES src_message_revision(revision_id),
  norm_version TEXT NOT NULL, algo_version TEXT NOT NULL,
  snapshot_id TEXT NOT NULL DEFAULT '', pricing_basis TEXT NOT NULL DEFAULT 'at_time',
  reason TEXT NOT NULL, attempted_at INTEGER NOT NULL,
  attempt_id TEXT NOT NULL DEFAULT '',
  supersedes_fact_id TEXT,
  -- Every collection attempt is its own immutable row.
  PRIMARY KEY (revision_id, norm_version, algo_version, snapshot_id, pricing_basis, attempt_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS pricing_attempt_id_key
  ON pricing_attempt(attempt_id) WHERE attempt_id <> '';
CREATE TABLE IF NOT EXISTS residual_observation (
  id TEXT PRIMARY KEY, account_scope TEXT NOT NULL, kind TEXT NOT NULL,
  observed_at INTEGER NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS residual_observation_time_idx
  ON residual_observation (observed_at);
CREATE TABLE IF NOT EXISTS residual_window (
  observation_id TEXT NOT NULL REFERENCES residual_observation(id),
  window_key TEXT NOT NULL, percent_scaled INTEGER NOT NULL,
  resets_at INTEGER, status TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (observation_id, window_key)
);
CREATE INDEX IF NOT EXISTS residual_window_key_idx
  ON residual_window (window_key, observation_id);
CREATE TABLE IF NOT EXISTS decision_journal (
  id TEXT PRIMARY KEY, shown_at INTEGER NOT NULL, provider_id TEXT, model_id TEXT,
  variant TEXT, task_class TEXT, recommendation_json TEXT NOT NULL,
  reaction TEXT, source TEXT NOT NULL, reason TEXT,
  device_id TEXT, message_id TEXT, session_id TEXT
);
CREATE TABLE IF NOT EXISTS model_outcome (
  id TEXT PRIMARY KEY, recorded_at INTEGER NOT NULL,
  device_id TEXT, message_id TEXT, session_id TEXT, decision_id TEXT,
  provider_id TEXT NOT NULL, model_id TEXT NOT NULL, variant TEXT, task_class TEXT,
  verdict TEXT NOT NULL CHECK (verdict IN ('success', 'failure')),
  source TEXT NOT NULL CHECK (source IN ('manual', 'automatic')),
  signal TEXT NOT NULL DEFAULT 'manual_mark'
    CHECK (signal IN ('manual_mark', 'auto_repeat_request', 'auto_rework', 'auto_steps', 'auto_tool_error')),
  reason TEXT
);
CREATE INDEX IF NOT EXISTS model_outcome_key_idx
  ON model_outcome (provider_id, model_id, variant, task_class);
CREATE UNIQUE INDEX IF NOT EXISTS model_outcome_message_signal_key
  ON model_outcome (COALESCE(device_id, ''), message_id, signal, verdict)
  WHERE message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS src_user_message (
  device_id TEXT NOT NULL, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
  seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
  text_hash TEXT NOT NULL, word_count INTEGER NOT NULL, char_len INTEGER NOT NULL,
  rework_marker INTEGER NOT NULL DEFAULT 0, stop_continuation INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, message_id)
);
CREATE TABLE IF NOT EXISTS payload_blob (
  id TEXT PRIMARY KEY, content_hash TEXT NOT NULL UNIQUE,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  media_type TEXT NOT NULL,
  redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1)),
  data BLOB,
  created_at INTEGER NOT NULL, retention_expires_at INTEGER
);
CREATE TABLE IF NOT EXISTS observation (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, source_kind TEXT NOT NULL,
  source_url TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '',
  observed_at INTEGER NOT NULL, accepted_at INTEGER NOT NULL,
  request_started_at INTEGER, request_ended_at INTEGER, http_status INTEGER,
  payload_blob_id TEXT REFERENCES payload_blob(id), content_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'partial', 'unavailable')),
  completeness TEXT NOT NULL DEFAULT 'unknown',
  provenance_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS observation_time_idx ON observation (observed_at);
CREATE TABLE IF NOT EXISTS interpretation (
  id TEXT PRIMARY KEY,
  observation_id TEXT NOT NULL REFERENCES observation(id),
  interpreter TEXT NOT NULL, interpreted_at INTEGER NOT NULL,
  inventory_status TEXT NOT NULL DEFAULT 'unknown',
  prices_status TEXT NOT NULL DEFAULT 'unknown',
  attributes_status TEXT NOT NULL DEFAULT 'unknown',
  result_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS interpretation_observation_idx
  ON interpretation (observation_id);
CREATE TABLE IF NOT EXISTS rule_assertion (
  id TEXT PRIMARY KEY, category TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}', value_json TEXT NOT NULL DEFAULT '{}',
  effective_from INTEGER, effective_to INTEGER,
  recorded_at INTEGER NOT NULL, accepted_at INTEGER NOT NULL,
  corrects TEXT, supersedes TEXT,
  rule_format TEXT NOT NULL, interpreter_stamp TEXT NOT NULL,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to > effective_from)
);
CREATE INDEX IF NOT EXISTS rule_assertion_scope_idx
  ON rule_assertion (category, recorded_at);
CREATE TABLE IF NOT EXISTS boundary_evidence (
  id TEXT PRIMARY KEY, category TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  observed_before INTEGER, observed_after INTEGER,
  claimed_effective_at INTEGER, estimated_effective_at INTEGER,
  method TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '[]',
  recorded_at INTEGER NOT NULL,
  CHECK (observed_before IS NULL OR observed_after IS NULL OR observed_after >= observed_before)
);
CREATE INDEX IF NOT EXISTS boundary_evidence_time_idx
  ON boundary_evidence (category, recorded_at);
CREATE TABLE IF NOT EXISTS launch (
  id TEXT PRIMARY KEY, device_id TEXT, run_id TEXT NOT NULL,
  anchor TEXT NOT NULL, source TEXT NOT NULL, launched_at INTEGER NOT NULL,
  refresh_status TEXT NOT NULL DEFAULT 'unknown',
  heartbeat_at INTEGER, closed_at INTEGER,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (device_id, run_id)
);
`;

/** Current DDL text, exported for the one-time dev-DB converter
 * (applied to copies only; product opens never migrate in place). */
export const SIDECAR_SCHEMA_DDL = SCHEMA;

/** Structural allowlist for interpretation results. */
const INTERPRETATION_RESULT_KEYS = new Set([
  "inventory", "prices", "attributes", "modelCount", "dimensions",
  "units", "parserVersion", "descriptor", "notes", "unknownReasons",
]);

// `notes` is free text: it may stay local but never leaves in an export.
const EXPORT_INTERPRETATION_RESULT_KEYS = new Set(
  [...INTERPRETATION_RESULT_KEYS].filter((key) => key !== "notes"),
);

const STRUCTURAL_JSON_MAX_BYTES = 8 * 1024;

/**
 * Parses a structural JSON object, enforces the key allowlist and
 * keeps values to primitives or flat arrays of primitives (bounded).
 * Arbitrary nested JSON, private payloads and oversized text are
 * rejected, never stored or exported.
 */
function parseStructuralJson(
  text: string,
  allowed: ReadonlySet<string>,
  label: string,
  valueCheck?: (key: string, value: unknown) => void,
): Record<string, unknown> {
  if (text.length > STRUCTURAL_JSON_MAX_BYTES) {
    throw new Error(`${label}: exceeds ${STRUCTURAL_JSON_MAX_BYTES} bytes`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label}: not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label}: must be a JSON object`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!allowed.has(key)) throw new Error(`${label}: key ${JSON.stringify(key)} is not allowed`);
    const primitive =
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean";
    const flatArray =
      Array.isArray(value) &&
      value.length <= 64 &&
      value.every(
        (v) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
      );
    if (!primitive && !flatArray) {
      throw new Error(`${label}: value of ${JSON.stringify(key)} must be primitive or a flat array`);
    }
    if (typeof value === "string" && value.length > 1024) {
      throw new Error(`${label}: string value of ${JSON.stringify(key)} is too long`);
    }
    if (valueCheck !== undefined) valueCheck(key, value);
    out[key] = value;
  }
  return out;
}

function canonicalProvenance(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...record };
  for (const key of ["etag", "lastModified"] as const) {
    const value = out[key];
    if (typeof value === "string" && !/^sha256:[0-9a-f]{64}$/.test(value)) {
      out[key] = `sha256:${createHash("sha256").update(value).digest("hex")}`;
    }
  }
  return out;
}

function canonicalJsonText(text: string): string | undefined {
  try {
    const sortDeep = (x: unknown): unknown => {
      if (Array.isArray(x)) return x.map(sortDeep);
      if (x !== null && typeof x === "object") {
        const entries = Object.entries(x as Record<string, unknown>).sort(
          ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
        );
        return Object.fromEntries(entries.map(([k, val]) => [k, sortDeep(val)]));
      }
      return x;
    };
    return JSON.stringify(sortDeep(JSON.parse(text) as unknown));
  } catch {
    return undefined;
  }
}

/**
 * Immutable fact identity from the full resolved inputs and the
 * correction operation. The calculation idempotency key is derived
 * from the same inputs under a distinct domain prefix; neither is
 * ever a collection attempt identity (pricing_attempt.attempt_id).
 */
export function computeFactIdentity(input: {
  readonly revisionId: string;
  readonly normVersion: string;
  readonly algoVersion: string;
  readonly snapshotId?: string;
  readonly planVersionId?: string | null;
  readonly pricingBasis?: string;
  readonly exactScaledUsd: bigint;
  readonly linesJson?: string | null;
  readonly supersedesFactId?: string | null;
  readonly correctionOpId?: string | null;
}): { readonly factId: string; readonly idempotencyKey: string } {
  const canonicalLines =
    input.linesJson != null && input.linesJson !== ""
      ? (canonicalJsonText(input.linesJson) ?? input.linesJson)
      : "";
  const base = JSON.stringify([
    input.revisionId,
    input.normVersion,
    input.algoVersion,
    input.snapshotId ?? "",
    input.planVersionId ?? "",
    input.pricingBasis ?? "at_time",
    input.exactScaledUsd.toString(),
    canonicalLines,
    input.supersedesFactId ?? "",
    input.correctionOpId ?? "",
  ]);
  return {
    factId: createHash("sha256").update(`fact:${base}`).digest("hex"),
    idempotencyKey: createHash("sha256").update(`idem:${base}`).digest("hex"),
  };
}

// ---- Export-boundary projections ----
// Imported archives are untrusted: JSON/free-text columns are re-emitted
// only through these allowlists, never as stored. Unknown keys are
// dropped (export must never leak); known keys keep validated values.
const EXPORT_WORD_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const EXPORT_ID_RE = /^[A-Za-z0-9._:/+@-]{1,200}$/;
const EXPORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EXPORT_TASK_CLASS_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const EXPORT_MAX_ARRAY = 100;

function exportWord(value: unknown): string | undefined {
  return typeof value === "string" && EXPORT_WORD_RE.test(value) ? value : undefined;
}

function exportId(value: unknown, max = 200): string | undefined {
  return typeof value === "string" && value.length <= max && EXPORT_ID_RE.test(value)
    ? value
    : undefined;
}

function exportTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function exportIdList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > EXPORT_MAX_ARRAY) return undefined;
  const out = value.map((v) => exportId(v));
  return out.every((v): v is string => v !== undefined) ? out : undefined;
}

function parseExportRecord(text: unknown): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(String(text ?? ""));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function projectBoundaryEvidence(text: unknown): string {
  // Legacy evidence was an array of reference markers. Preserve the one
  // known marker: collapsing it to {} would turn an explicit "clock
  // reference missing" into "no clock concern" on re-import.
  try {
    const legacy: unknown = JSON.parse(String(text ?? ""));
    if (Array.isArray(legacy)) {
      return JSON.stringify(legacy.filter((entry) => entry === "missing-clock-reference"));
    }
  } catch {
    return "{}";
  }
  const rec = parseExportRecord(text);
  if (rec === undefined) return "{}";
  const out: Record<string, unknown> = {};
  const date = typeof rec["effectiveDate"] === "string" && EXPORT_DATE_RE.test(rec["effectiveDate"])
    ? rec["effectiveDate"] : undefined;
  if (date !== undefined) out["effectiveDate"] = date;
  const ids = exportIdList(rec["observationIds"]);
  if (ids !== undefined) out["observationIds"] = ids;
  const kind = exportWord(rec["kind"]);
  if (kind !== undefined) out["kind"] = kind;
  for (const key of ["errorType", "modelId", "previousModelId"]) {
    const value = exportId(rec[key]);
    if (value !== undefined) out[key] = value;
  }
  for (const key of ["timeCreatedMs", "timeUpdatedMs", "completedAtMs", "errorStatus"]) {
    const value = exportTime(rec[key]);
    if (value !== undefined) out[key] = value;
  }
  return JSON.stringify(out);
}

function projectRuleEvidence(text: unknown): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(text ?? "[]"));
  } catch {
    return "[]";
  }
  if (!Array.isArray(parsed)) return "[]";
  const out: Array<Record<string, unknown>> = [];
  for (const entry of parsed.slice(0, EXPORT_MAX_ARRAY)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const kept: Record<string, unknown> = {};
    const kind = exportWord(rec["kind"]);
    if (kind !== undefined) kept["kind"] = kind;
    for (const key of ["approvedRuleId", "ruleId"]) {
      const value = exportId(rec[key], 512);
      if (value !== undefined) kept[key] = value;
    }
    const at = exportTime(rec["approvedAtMs"]);
    if (at !== undefined) kept["approvedAtMs"] = at;
    const ids = exportIdList(rec["observationIds"]);
    if (ids !== undefined) kept["observationIds"] = ids;
    const date = typeof rec["effectiveDate"] === "string" && EXPORT_DATE_RE.test(rec["effectiveDate"])
      ? rec["effectiveDate"] : undefined;
    if (date !== undefined) kept["effectiveDate"] = date;
    const source = exportWord(rec["source"]);
    if (source !== undefined) kept["source"] = source;
    if (Object.keys(kept).length > 0) out.push(kept);
  }
  return JSON.stringify(out);
}

function projectResidualPayload(text: unknown): string {
  const rec = parseExportRecord(text);
  if (rec === undefined) return "{}";
  const out: Record<string, unknown> = {};
  const captured = exportTime(rec["capturedAtMs"]);
  if (captured !== undefined) out["capturedAtMs"] = captured;
  if (Array.isArray(rec["windows"])) {
    const windows: Array<Record<string, unknown>> = [];
    for (const entry of rec["windows"].slice(0, 50)) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const w = entry as Record<string, unknown>;
      const key = exportWord(w["key"]);
      const percent = typeof w["percent"] === "number" && Number.isFinite(w["percent"]) &&
        w["percent"] >= 0 && w["percent"] <= 100 ? w["percent"] : undefined;
      if (key === undefined || percent === undefined) continue;
      const resets = exportTime(w["resetsAtMs"]);
      const status = exportWord(w["status"]);
      windows.push({
        key, percent,
        ...(resets !== undefined ? { resetsAtMs: resets } : {}),
        ...(status !== undefined ? { status } : {}),
      });
    }
    if (windows.length > 0) out["windows"] = windows;
  }
  return JSON.stringify(out);
}

function projectPredicate(value: unknown, depth = 0): unknown | undefined {
  if (depth > 32 || value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const op = rec["op"];
  if (op === "all" || op === "any") {
    if (!Array.isArray(rec["args"]) || rec["args"].length === 0) return undefined;
    const args = rec["args"].map((arg) => projectPredicate(arg, depth + 1));
    return args.some((arg) => arg === undefined) ? undefined : { op, args };
  }
  if (op === "not") {
    const arg = projectPredicate(rec["arg"], depth + 1);
    return arg === undefined ? undefined : { op, arg };
  }
  if (op === "eq") {
    const field = rec["field"];
    const v = rec["value"];
    const scalarOk =
      v === null || typeof v === "boolean" ||
      (typeof v === "string" && v.length <= 4096) ||
      (typeof v === "number" && Number.isSafeInteger(v));
    return typeof field === "string" && field.length > 0 && field.length <= 200 && scalarOk
      ? { op, field, value: v }
      : undefined;
  }
  return undefined;
}

function projectRateOverrides(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 256) return undefined;
  const out: unknown[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const rec = entry as Record<string, unknown>;
    const kind = exportWord(rec["kind"]);
    const unit = exportWord(rec["unit"]);
    const rate = rec["usdMicrosPerMillionTokens"];
    const rateOk =
      (typeof rate === "number" && Number.isSafeInteger(rate) && rate >= 0) ||
      (typeof rate === "string" && /^\d{1,40}$/.test(rate));
    const tier = rec["tierMinContextTokens"] === undefined ? 0 : rec["tierMinContextTokens"];
    if (kind === undefined || unit === undefined || !rateOk ||
        typeof tier !== "number" || !Number.isSafeInteger(tier) || tier < 0) {
      return undefined;
    }
    out.push({ kind, unit, usdMicrosPerMillionTokens: rate, tierMinContextTokens: tier });
  }
  return out;
}

function projectRuleScope(text: unknown): string {
  const rec = parseExportRecord(text);
  if (rec === undefined) return "{}";
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rec)) {
    const field =
      key === "providerId" || key === "provider_id" || key === "provider" ? "providerId"
        : key === "modelId" || key === "model_id" || key === "model" ? "modelId"
          : key === "sourceKind" || key === "source_kind" || key === "source" ? "sourceKind"
            : undefined;
    const id = exportId(value);
    if (field === undefined || id === undefined) return "{}"; // withhold all
    out[field] = id;
  }
  return JSON.stringify(out);
}

function projectRuleValue(text: unknown): string {
  const rec = parseExportRecord(text);
  if (rec === undefined) return "{}";
  const out: Record<string, unknown> = {};
  if (rec["factorScaled"] !== undefined) {
    const factor = rec["factorScaled"];
    if (typeof factor !== "number" || !Number.isSafeInteger(factor) || factor < 0) return "{}";
    out["factorScaled"] = factor;
  }
  if (rec["when"] !== undefined) {
    const when = projectPredicate(rec["when"]);
    if (when === undefined) return "{}";
    out["when"] = when;
  }
  if (rec["rateOverrides"] !== undefined) {
    const overrides = projectRateOverrides(rec["rateOverrides"]);
    if (overrides === undefined) return "{}";
    out["rateOverrides"] = overrides;
  }
  return JSON.stringify(out);
}

function projectRecommendation(text: unknown): string {
  const rec = parseExportRecord(text);
  if (rec === undefined) return "{}";
  const out: Record<string, unknown> = {};
  for (const key of ["providerId", "modelId", "variant"]) {
    const value = exportId(rec[key]);
    if (value !== undefined) out[key] = value;
  }
  const taskClass = rec["taskClass"];
  if (typeof taskClass === "string" && EXPORT_TASK_CLASS_RE.test(taskClass)) {
    out["taskClass"] = taskClass;
  }
  return JSON.stringify(out);
}

type AnyRow = Record<string, SqlValue>;

/** Latest stored residual window (forms F1 read; server-side only —
 * the payload percent stays here and never enters a DTO raw). */
export interface LatestResidualWindowRow {
  readonly observationId: string;
  readonly accountScope: string;
  readonly kind: string;
  readonly observedAtMs: number;
  readonly windowKey: string;
  readonly percentScaled: bigint | undefined;
  readonly resetsAtMs: number | undefined;
  readonly status: string;
  /** Provider percent as parsed from the stored payload, when usable. */
  readonly payloadPercent: number | undefined;
}

/** One immutable priced fact with its typed lines (forms F1 detail). */
export interface FactDetailRow {
  readonly factId: string;
  readonly revisionId: string;
  readonly deviceId: string;
  readonly providerId: string | undefined;
  readonly modelId: string | undefined;
  readonly variant: string | undefined;
  readonly timestampMs: number;
  readonly pricingBasis: string;
  readonly completeness: "full" | "partial";
  readonly exactScaledUsd: bigint;
  readonly lines: readonly PricedLine[];
  readonly unknownLines: readonly UnknownTokenLine[];
  /** Stored lines_json failed strict parsing; lines are not usable. */
  readonly linesInvalid?: boolean;
  readonly snapshotId: string | undefined;
  readonly planVersionId: string | undefined;
  readonly algoVersion: string;
  readonly normVersion: string;
  readonly recordedAtMs: number;
  /** Absent when the stored row has no acceptance timestamp (0). */
  readonly acceptedAtMs: number | undefined;
}

/** One stored revision identity for unpriced-detail reads (no raw data). */
export interface RevisionDetailRow {
  readonly revisionId: string;
  readonly deviceId: string;
  readonly providerId: string | undefined;
  readonly modelId: string | undefined;
  readonly variant: string | undefined;
  readonly timestampMs: number;
}

export class SqliteSidecar implements SidecarStorePort, ObserverWritePort {
  constructor(
    private readonly db: DatabaseSync,
    private readonly retention: RetentionLimits = {},
  ) {
    for (const [name, value] of Object.entries(retention)) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new RangeError(`sidecar: retention ${name} must be a non-negative safe integer`);
      }
    }
  }

  private all(tx: StorageTransaction, sql: string, params: readonly SqlValue[] = []): AnyRow[] {
    return tx.query(sql, params, (row) => ({ ...row }));
  }

  private one(tx: StorageTransaction, sql: string, params: readonly SqlValue[] = []): AnyRow | undefined {
    return tx.queryOne(sql, params, (row) => ({ ...row }));
  }

  deviceId(tx: StorageTransaction): DeviceId | undefined {
    const row = this.one(tx, "SELECT value FROM meta WHERE key = 'device_id'");
    return row !== undefined ? asDeviceId(String(row["value"])) : undefined;
  }

  setDeviceId(tx: StorageTransaction, deviceId: DeviceId): void {
    tx.execute(
      "INSERT INTO meta(key, value) VALUES ('device_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [deviceId],
    );
  }

  getIngestState(tx: StorageTransaction, deviceId: DeviceId): IngestState | undefined {
    const row = this.one(
      tx,
      `SELECT cursor_rowid, updated_watermark_ms, identity_json, change_json, last_full_resync_at
       FROM ingest_state WHERE device_id = ?`,
      [deviceId],
    );
    if (row === undefined) return undefined;
    return {
      cursorRowid: Number(row["cursor_rowid"]),
      updatedWatermarkMs: Number(row["updated_watermark_ms"] ?? 0),
      identityJson: String(row["identity_json"] ?? "{}"),
      changeJson: String(row["change_json"] ?? "{}"),
      lastFullResyncAt:
        row["last_full_resync_at"] != null ? Number(row["last_full_resync_at"]) : null,
    };
  }

  setIngestState(tx: StorageTransaction, deviceId: DeviceId, state: IngestState): void {
    tx.execute(
      `INSERT INTO ingest_state(device_id, cursor_rowid, updated_watermark_ms, identity_json, change_json, last_full_resync_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET cursor_rowid = excluded.cursor_rowid,
         updated_watermark_ms = excluded.updated_watermark_ms,
         identity_json = excluded.identity_json, change_json = excluded.change_json,
         last_full_resync_at = COALESCE(excluded.last_full_resync_at, ingest_state.last_full_resync_at),
         updated_at = excluded.updated_at`,
      [
        deviceId, state.cursorRowid, state.updatedWatermarkMs,
        state.identityJson, state.changeJson, state.lastFullResyncAt ?? null, Date.now(),
      ],
    );
  }

  insertRevision(tx: StorageTransaction, revision: MessageRevisionInput): boolean {
    const revisionId = createUlid(Date.now(), randomBytes(10));
    const res = tx.execute(
      `INSERT OR IGNORE INTO src_message_revision(
         revision_id, device_id, message_id, src_rowid, session_id, source_type, seq,
         time_created, time_updated, provider_id, model_id, variant, stored_cost_text,
         raw_data, raw_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        revisionId, revision.deviceId, revision.messageId, revision.srcRowid,
        revision.sessionId, revision.sourceType, revision.seq, revision.timeCreatedMs,
        revision.timeUpdatedMs, revision.providerId ?? null, revision.modelId ?? null,
        revision.variant ?? null, revision.storedCostText ?? null, revision.rawDataJson,
        revision.rawHash, Date.now(),
      ],
    );
    const inserted = Number(res.changes) !== 0;
    const existing = inserted ? undefined : this.one(
      tx,
      "SELECT revision_id FROM src_message_revision WHERE device_id = ? AND message_id = ? AND raw_hash = ?",
      [revision.deviceId, revision.messageId, revision.rawHash],
    );
    const normRevisionId = inserted ? revisionId : String(existing?.["revision_id"] ?? "");
    if (normRevisionId === "") throw new Error("sidecar: existing revision not found");
    const norm = tx.execute(
      "INSERT OR IGNORE INTO revision_norm(revision_id, norm_version, norm_status, created_at) VALUES (?, ?, ?, ?)",
      [normRevisionId, revision.normVersion, revision.normStatus, Date.now()],
    );
    for (const tc of Number(norm.changes) === 0 ? [] : revision.tokenCounts) {
      tx.execute(
        "INSERT OR IGNORE INTO token_count(revision_id, norm_version, kind, unit, count) VALUES (?, ?, ?, ?, ?)",
        [normRevisionId, revision.normVersion, tc.kind, tc.unit, tc.count],
      );
    }
    return inserted;
  }

  insertNormForRevision(
    tx: StorageTransaction,
    revisionId: string,
    normVersion: string,
    normStatus: "ok" | "error",
    tokenCounts: ReadonlyArray<{ kind: string; unit: string; count: bigint }>,
  ): boolean {
    const norm = tx.execute(
      "INSERT OR IGNORE INTO revision_norm(revision_id, norm_version, norm_status, created_at) VALUES (?, ?, ?, ?)",
      [revisionId, normVersion, normStatus, Date.now()],
    );
    if (Number(norm.changes) === 0) return false;
    for (const tc of tokenCounts) {
      tx.execute(
        "INSERT OR IGNORE INTO token_count(revision_id, norm_version, kind, unit, count) VALUES (?, ?, ?, ?, ?)",
        [revisionId, normVersion, tc.kind, tc.unit, tc.count],
      );
    }
    return true;
  }

  latestRawHash(tx: StorageTransaction, deviceId: DeviceId, messageId: string): string | undefined {
    const row = this.one(
      tx,
      `SELECT raw_hash FROM src_message_revision
       WHERE device_id = ? AND message_id = ? ORDER BY rowid DESC LIMIT 1`,
      [deviceId, messageId],
    );
    return row !== undefined ? String(row["raw_hash"]) : undefined;
  }

  upsertSession(tx: StorageTransaction, deviceId: DeviceId, session: SourceSessionRow): void {
    tx.execute(
      `INSERT INTO src_session(device_id, id, project_id, parent_id, fork_session_id, fork_boundary, title, directory, agent, model_json, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id, id) DO UPDATE SET project_id = excluded.project_id,
         parent_id = excluded.parent_id, fork_session_id = excluded.fork_session_id,
         fork_boundary = excluded.fork_boundary, title = excluded.title,
         directory = excluded.directory, agent = excluded.agent, model_json = excluded.model_json,
         time_created = excluded.time_created, time_updated = excluded.time_updated`,
      [
        deviceId, session.id, session.projectId, session.parentId ?? null,
        session.forkSessionId ?? null, session.forkBoundary ?? null,
        session.title ?? null, session.directory ?? null, session.agent ?? null,
        session.modelJson ?? null, session.timeCreatedMs, session.timeUpdatedMs,
      ],
    );
  }

  revokeMissingRevisions(
    tx: StorageTransaction,
    deviceId: DeviceId,
    keys: readonly { readonly messageId: string; readonly srcRowid: number }[],
    revokedAtMs: number,
  ): number {
    tx.execute(
      "CREATE TEMP TABLE IF NOT EXISTS revocation_keys(message_id TEXT NOT NULL, src_rowid INTEGER NOT NULL, PRIMARY KEY(message_id, src_rowid)) WITHOUT ROWID",
    );
    tx.execute("DELETE FROM revocation_keys");
    try {
      const CHUNK = 250;
      for (let i = 0; i < keys.length; i += CHUNK) {
        const slice = keys.slice(i, i + CHUNK);
        const placeholders = slice.map(() => "(?, ?)").join(", ");
        const params: SqlValue[] = [];
        for (const k of slice) params.push(k.messageId, k.srcRowid);
        tx.execute(`INSERT INTO revocation_keys(message_id, src_rowid) VALUES ${placeholders}`, params);
      }
      const res = tx.execute(
        `UPDATE src_message_revision SET revoked_at = ?
         WHERE device_id = ? AND revoked_at IS NULL AND NOT EXISTS (
           SELECT 1 FROM revocation_keys k
           WHERE k.message_id = src_message_revision.message_id
             AND k.src_rowid = src_message_revision.src_rowid)`,
        [revokedAtMs, deviceId],
      );
      return Number(res.changes);
    } finally {
      tx.execute("DROP TABLE IF EXISTS revocation_keys");
    }
  }

  listRevisionsMissingNorm(
    tx: StorageTransaction,
    deviceId: DeviceId,
    normVersion: string,
    afterRevisionId: string,
    limit: number,
  ): Array<{
    revisionId: string;
    messageId: string;
    srcRowid: number;
    sessionId: string;
    sourceType: string;
    seq: number;
    timeCreatedMs: number;
    timeUpdatedMs: number;
    rawDataJson: string;
  }> {
    return this.all(
      tx,
      `SELECT r.revision_id, r.message_id, r.src_rowid, r.session_id, r.source_type,
              r.seq, r.time_created, r.time_updated, r.raw_data
       FROM src_message_revision r
       WHERE r.device_id = ? AND r.revision_id > ?
         AND NOT EXISTS (
           SELECT 1 FROM revision_norm n
           WHERE n.revision_id = r.revision_id AND n.norm_version = ?)
       ORDER BY r.revision_id ASC LIMIT ?`,
      [deviceId, afterRevisionId, normVersion, limit],
    ).map((r) => ({
      revisionId: String(r["revision_id"]),
      messageId: String(r["message_id"]),
      srcRowid: Number(r["src_rowid"] ?? 0),
      sessionId: String(r["session_id"]),
      sourceType: String(r["source_type"]),
      seq: Number(r["seq"] ?? 0),
      timeCreatedMs: Number(r["time_created"] ?? 0),
      timeUpdatedMs: Number(r["time_updated"] ?? 0),
      rawDataJson: String(r["raw_data"] ?? "{}"),
    }));
  }

  evictRawData(tx: StorageTransaction, cutoffMs: number): number {
    if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0) {
      throw new RangeError("sidecar: raw-data cutoff must be a non-negative safe integer");
    }
    const res = tx.execute(
      `UPDATE src_message_revision SET raw_data = ''
       WHERE raw_data <> '' AND time_created < ?
         AND EXISTS (
           SELECT 1 FROM revision_norm n
           WHERE n.revision_id = src_message_revision.revision_id
             AND n.norm_version = ? AND n.norm_status = 'ok')`,
      [cutoffMs, NORM_GENERATION],
    );
    return Number(res.changes);
  }

  countRevisions(tx: StorageTransaction): number {
    const row = this.one(tx, "SELECT COUNT(*) AS c FROM src_message_revision");
    return Number(row?.["c"] ?? 0);
  }

  countRevokedRevisions(tx: StorageTransaction): number {
    const row = this.one(
      tx,
      "SELECT COUNT(*) AS c FROM src_message_revision WHERE revoked_at IS NOT NULL",
    );
    return Number(row?.["c"] ?? 0);
  }

  countActiveRevisions(tx: StorageTransaction, deviceId: DeviceId): number {
    const row = this.one(
      tx,
      "SELECT COUNT(*) AS c FROM src_message_revision WHERE device_id = ? AND revoked_at IS NULL",
      [deviceId],
    );
    return Number(row?.["c"] ?? 0);
  }

  vacuum(): void {
    this.db.exec("VACUUM");
  }

  listRevisionsForPricing(
    tx: StorageTransaction,
    afterRevisionId: string,
    limit: number,
  ): StoredRevision[] {
    const rows = this.all(
      tx,
      `SELECT r.revision_id, r.device_id, r.message_id, r.provider_id, r.model_id,
              r.time_created, rn.norm_status
       FROM src_message_revision r
       LEFT JOIN revision_norm rn
         ON rn.revision_id = r.revision_id AND rn.norm_version = ?
       WHERE r.revision_id > ? ORDER BY r.revision_id ASC LIMIT ?`,
      [NORM_GENERATION, afterRevisionId, limit],
    );
    const out: StoredRevision[] = [];
    for (const row of rows) {
      const revisionId = String(row["revision_id"]) as EntityId;
      const tcs = this.all(
        tx,
        "SELECT kind, unit, count FROM token_count WHERE revision_id = ? AND norm_version = ?",
        [revisionId, NORM_GENERATION],
      );
      out.push({
        revisionId,
        deviceId: asDeviceId(String(row["device_id"])),
        messageId: String(row["message_id"]),
        ...(row["provider_id"] != null ? { providerId: String(row["provider_id"]) } : {}),
        ...(row["model_id"] != null ? { modelId: String(row["model_id"]) } : {}),
        timeCreatedMs: Number(row["time_created"]),
        normStatus: String(row["norm_status"]) === "ok" ? "ok" : "error",
        tokenCounts: tcs.map((t) => ({
          kind: String(t["kind"]),
          unit: String(t["unit"]),
          count: BigInt(String(t["count"])),
        })),
      });
    }
    return out;
  }

  /** Classify one msg_cost row's completeness from lines_json.
   * Strict for the partial-capable generation / explicit-completeness
   * rows; legacy rows without the field are opaque full (see
   * parseCostLinesJson). */
  private classifyCostRow(
    linesJson: unknown,
    algoVersion: string,
    exactScaledUsd?: bigint,
  ): ParsedCostLines {
    return parseCostLinesJson(
      linesJson === null || linesJson === undefined ? null : String(linesJson),
      {
        algoVersion,
        ...(exactScaledUsd !== undefined ? { expectedExactScaledUsd: exactScaledUsd } : {}),
      },
    );
  }

  private static basisRank(basis: string): number {
    return basis === "at_time" ? 0 : basis === "retroactive_estimate" ? 1 : 2;
  }

  /**
   * Fact ids hidden by a later fact or by a retraction attempt.
   * Computed once per read instead of a correlated NOT EXISTS per row:
   * `pricing_attempt.supersedes_fact_id` has no index, so the per-row
   * form scanned the whole attempts table for every cost row.
   */
  private supersededFactIds(tx: StorageTransaction): Set<string> {
    const ids = new Set<string>();
    for (const row of this.all(
      tx, "SELECT supersedes_fact_id AS id FROM msg_cost WHERE supersedes_fact_id IS NOT NULL")) {
      ids.add(String(row["id"]));
    }
    for (const row of this.all(
      tx, "SELECT supersedes_fact_id AS id FROM pricing_attempt WHERE supersedes_fact_id IS NOT NULL")) {
      ids.add(String(row["id"]));
    }
    return ids;
  }

  /** Current-generation cost-row classification scan (JS-side because
   * completeness lives in lines_json, not a column). */
  private currentGenClassification(tx: StorageTransaction): {
    byRevision: Map<
      string,
      {
        hasFull: boolean;
        partialEntries: Array<{
          unknownLines: readonly UnknownTokenLine[];
          pricingBasis: string;
          pricedAt: number;
          rowid: number;
        }>;
      }
    >;
    fullRows: number;
    partialRows: number;
  } {
    // Superseded facts stay stored as history but are not active.
    const rows = this.all(
      tx,
      `SELECT revision_id, pricing_basis, lines_json, exact_scaled_usd, priced_at,
              rowid AS cost_rowid, fact_id
       FROM msg_cost c WHERE algo_version = ? AND norm_version = ?`,
      [PRICE_GENERATION, NORM_GENERATION],
    );
    const superseded = this.supersededFactIds(tx);
    const byRevision = new Map<
      string,
      {
        hasFull: boolean;
        partialEntries: Array<{
          unknownLines: readonly UnknownTokenLine[];
          pricingBasis: string;
          pricedAt: number;
          rowid: number;
        }>;
      }
    >();
    let fullRows = 0;
    let partialRows = 0;
    for (const row of rows) {
      if (superseded.has(String(row["fact_id"]))) continue;
      const revisionId = String(row["revision_id"]);
      const parsed = this.classifyCostRow(
        row["lines_json"],
        PRICE_GENERATION,
        BigInt(String(row["exact_scaled_usd"] ?? "0")),
      );
      const entry = byRevision.get(revisionId) ?? { hasFull: false, partialEntries: [] };
      if (parsed.completeness === "full") {
        entry.hasFull = true;
        fullRows++;
      } else {
        partialRows++;
        entry.partialEntries.push({
          unknownLines: parsed.unknownLines,
          pricingBasis: String(row["pricing_basis"] ?? "at_time"),
          pricedAt: Number(row["priced_at"] ?? 0),
          rowid: Number(row["cost_rowid"] ?? 0),
        });
      }
      byRevision.set(revisionId, entry);
    }
    return { byRevision, fullRows, partialRows };
  }

  pricedRevisionKeys(
    tx: StorageTransaction,
    normVersion: string,
    algoVersion: string,
    bases?: readonly string[],
  ): Set<string> {
    // Only FULL priced rows skip repricing; partial rows are retryable
    // (a later snapshot may complete them), unknown rows likewise.
    const baseSql =
      `SELECT revision_id, lines_json, exact_scaled_usd, fact_id FROM msg_cost c
       WHERE norm_version = ? AND algo_version = ?`;
    const rows =
      bases !== undefined && bases.length > 0
        ? this.all(
            tx,
            `${baseSql} AND pricing_basis IN (${bases.map(() => "?").join(", ")})`,
            [normVersion, algoVersion, ...bases],
          )
        : this.all(tx, baseSql, [normVersion, algoVersion]);
    const keys = new Set<string>();
    const superseded = this.supersededFactIds(tx);
    for (const row of rows) {
      if (superseded.has(String(row["fact_id"]))) continue;
      const parsed = this.classifyCostRow(
        row["lines_json"],
        algoVersion,
        BigInt(String(row["exact_scaled_usd"] ?? "0")),
      );
      if (parsed.completeness === "full") keys.add(String(row["revision_id"]));
    }
    return keys;
  }

  insertCostRow(tx: StorageTransaction, row: CostRowInput): boolean {
    const recordedAt = row.recordedAtMs ?? Date.now();
    const acceptedAt = row.acceptedAtMs ?? recordedAt;
    if ([recordedAt, acceptedAt].some((time) => !Number.isSafeInteger(time) || time < 0)) {
      throw new Error("sidecar: invalid cost fact clock");
    }
    const identity = computeFactIdentity(row);
    const factId = row.factId ?? identity.factId;
    const idempotencyKey = row.idempotencyKey ?? identity.idempotencyKey;
    if (row.supersedesFactId !== undefined) {
      this.requireFactScope(tx, row.supersedesFactId, row.revisionId, row.pricingBasis ?? "at_time");
      const competing = this.one(tx, `SELECT fact_id FROM msg_cost
        WHERE supersedes_fact_id = ? AND fact_id <> ? LIMIT 1`, [row.supersedesFactId, factId]);
      if (row.supersedesFactId === factId || competing !== undefined) {
        throw new Error("sidecar: cycle or fork in cost corrections");
      }
    }
    const res = tx.execute(
      `INSERT OR IGNORE INTO msg_cost(
         revision_id, norm_version, algo_version, snapshot_id, plan_version_id,
         exact_scaled_usd, lines_json, pricing_basis, priced_at, accepted_at,
         fact_id, idempotency_key, supersedes_fact_id, correction_op_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.revisionId, row.normVersion, row.algoVersion, row.snapshotId ?? "",
        row.planVersionId ?? null,
        row.exactScaledUsd.toString(),
        row.linesJson ?? null, row.pricingBasis ?? "at_time",
        recordedAt, acceptedAt,
        factId, idempotencyKey, row.supersedesFactId ?? null, row.correctionOpId ?? null,
      ],
    );
    if (Number(res.changes) > 0) return true;
    // Same primary key or fact id already stored: identical content
    // is an idempotent no-op; different content is a conflict error,
    // never a silent skip (generation rows are immutable history).
    const existing = this.one(
        tx,
        `SELECT * FROM msg_cost WHERE revision_id = ? AND norm_version = ? AND algo_version = ?
           AND snapshot_id = ? AND pricing_basis = ? AND fact_id = ?`,
        [row.revisionId, row.normVersion, row.algoVersion, row.snapshotId ?? "", row.pricingBasis ?? "at_time", factId],
      );
    if (existing === undefined) throw new Error("sidecar: msg_cost identity conflict");
    const linesDiffer = ((): boolean => {
      const a = String(existing["lines_json"] ?? "");
      const b = row.linesJson ?? "";
      if (a === b) return false;
      const ca = canonicalJsonText(a);
      const cb = canonicalJsonText(b);
      return ca === undefined || cb === undefined || ca !== cb;
    })();
    const differs =
      String(existing["exact_scaled_usd"]) !== row.exactScaledUsd.toString() ||
      String(existing["plan_version_id"] ?? "") !== String(row.planVersionId ?? "") ||
      String(existing["fact_id"] ?? "") !== factId ||
      String(existing["supersedes_fact_id"] ?? "") !== String(row.supersedesFactId ?? "") ||
      String(existing["correction_op_id"] ?? "") !== String(row.correctionOpId ?? "") ||
      (row.recordedAtMs !== undefined && Number(existing["priced_at"] ?? 0) !== row.recordedAtMs) ||
      (row.acceptedAtMs !== undefined && Number(existing["accepted_at"] ?? 0) !== row.acceptedAtMs) ||
      linesDiffer;
    if (differs) {
      throw new Error(
        `sidecar: msg_cost conflict for revision ${row.revisionId} (same key, different content)`,
      );
    }
    return false;
  }

  private requireFactScope(
    tx: StorageTransaction, factId: string, revisionId: string, basis: string,
  ): void {
    const target = factId === "" ? undefined : this.one(tx,
      "SELECT revision_id, pricing_basis FROM msg_cost WHERE fact_id = ?", [factId]);
    if (target === undefined) {
      throw new Error(`sidecar: supersedes_fact_id ${factId} not found`);
    }
    if (target["revision_id"] !== revisionId || target["pricing_basis"] !== basis) {
      throw new Error(`sidecar: supersedes_fact_id ${factId} does not match revision and basis`);
    }
  }

  private validateImportedFactGraph(tx: StorageTransaction): void {
    const facts = this.all(tx, `SELECT fact_id, revision_id, pricing_basis, supersedes_fact_id
      FROM msg_cost WHERE fact_id <> '' OR supersedes_fact_id IS NOT NULL`, []);
    const byId = new Map(facts.filter((fact) => fact["fact_id"] !== "")
      .map((fact) => [String(fact["fact_id"]), fact]));
    const childByParent = new Set<string>();
    const checkScope = (row: AnyRow): void => {
      const target = byId.get(String(row["supersedes_fact_id"]));
      if (target === undefined || target["revision_id"] !== row["revision_id"] ||
          target["pricing_basis"] !== row["pricing_basis"]) {
        throw new Error("import: supersedes_fact_id does not match revision and basis");
      }
    };
    for (const fact of facts) {
      if (fact["supersedes_fact_id"] == null) continue;
      checkScope(fact);
      const parent = String(fact["supersedes_fact_id"]);
      if (fact["fact_id"] === "" || childByParent.has(parent)) {
        throw new Error("import: invalid identity or fork in cost corrections");
      }
      childByParent.add(parent);
    }
    const complete = new Set<string>();
    for (const fact of facts) {
      const seen = new Set<string>();
      let node: AnyRow | undefined = fact;
      while (node !== undefined && !complete.has(String(node["fact_id"]))) {
        const id = String(node["fact_id"]);
        if (seen.has(id)) throw new Error("import: cycle in cost corrections");
        seen.add(id);
        node = byId.get(String(node["supersedes_fact_id"] ?? ""));
      }
      for (const id of seen) complete.add(id);
    }
    for (const attempt of this.all(tx, `SELECT revision_id, pricing_basis, supersedes_fact_id
      FROM pricing_attempt WHERE supersedes_fact_id IS NOT NULL`, [])) checkScope(attempt);
  }

  insertPricingAttempt(tx: StorageTransaction, attempt: PricingAttemptInput): boolean {
    if (attempt.supersedesFactId !== undefined) {
      this.requireFactScope(tx, attempt.supersedesFactId, attempt.revisionId, attempt.pricingBasis ?? "at_time");
    }
    const res = tx.execute(
      `INSERT OR IGNORE INTO pricing_attempt(
         revision_id, norm_version, algo_version, snapshot_id, pricing_basis, reason, attempted_at,
         attempt_id, supersedes_fact_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        attempt.revisionId, attempt.normVersion, attempt.algoVersion,
        attempt.snapshotId ?? "", attempt.pricingBasis ?? "at_time",
        attempt.reason, Date.now(),
        // Deterministic attempt identity: an identical retry is a no-op,
        // a different reason/input appends a distinct attempt row.
        attempt.attemptId ??
          createHash("sha256")
            .update(
              JSON.stringify([
                attempt.revisionId, attempt.normVersion, attempt.algoVersion,
                attempt.snapshotId ?? "", attempt.pricingBasis ?? "at_time",
                attempt.reason, attempt.supersedesFactId ?? "",
              ]),
            )
            .digest("hex"),
        attempt.supersedesFactId ?? null,
      ],
    );
    return Number(res.changes) > 0;
  }

  retractedFactId(
    tx: StorageTransaction,
    revisionId: string,
    pricingBasis: string,
    algoVersion?: string,
  ): string | undefined {
    const row = this.one(
      tx,
      `SELECT pa.supersedes_fact_id FROM pricing_attempt pa
       WHERE pa.revision_id = ? AND pa.pricing_basis = ? AND pa.supersedes_fact_id IS NOT NULL
         ${algoVersion !== undefined ? "AND pa.algo_version = ?" : ""}
         AND NOT EXISTS (SELECT 1 FROM msg_cost c WHERE c.supersedes_fact_id = pa.supersedes_fact_id)
       ORDER BY pa.rowid DESC LIMIT 1`,
      [revisionId, pricingBasis, ...(algoVersion !== undefined ? [algoVersion] : [])],
    );
    return row === undefined ? undefined : String(row["supersedes_fact_id"]);
  }

  activeFact(
    tx: StorageTransaction,
    revisionId: string,
    pricingBasis: string,
    algoVersion?: string,
  ):
    | {
        readonly factId: string;
        readonly exactScaledUsd: bigint;
        readonly linesJson?: string;
        readonly snapshotId?: string;
        readonly planVersionId?: string;
      }
    | undefined {
    const rows = this.all(
      tx,
      `SELECT c.fact_id, c.exact_scaled_usd, c.lines_json, c.snapshot_id, c.plan_version_id
       FROM msg_cost c
       WHERE c.revision_id = ? AND c.pricing_basis = ? AND c.fact_id <> ''
         ${algoVersion !== undefined ? "AND c.algo_version = ?" : ""}
         AND NOT EXISTS (SELECT 1 FROM msg_cost s WHERE s.supersedes_fact_id = c.fact_id)
         AND NOT EXISTS (SELECT 1 FROM pricing_attempt pa WHERE pa.supersedes_fact_id = c.fact_id)
       ORDER BY c.rowid ASC`,
      [revisionId, pricingBasis, ...(algoVersion !== undefined ? [algoVersion] : [])],
    );
    if (rows.length === 0) return undefined;
    if (rows.length > 1) {
      // Two active heads for one revision/basis means a broken
      // supersede chain: report it, never pick one silently.
      throw new Error(
        `sidecar: conflicting active facts for revision ${revisionId} basis ${pricingBasis}: ${rows
          .map((r) => String(r["fact_id"]))
          .join(", ")}`,
      );
    }
    const row = rows[0] as AnyRow;
    return {
      factId: String(row["fact_id"]),
      exactScaledUsd: BigInt(String(row["exact_scaled_usd"] ?? "0")),
      ...(row["lines_json"] != null ? { linesJson: String(row["lines_json"]) } : {}),
      ...(row["snapshot_id"] != null && row["snapshot_id"] !== ""
        ? { snapshotId: String(row["snapshot_id"]) }
        : {}),
      ...(row["plan_version_id"] != null && row["plan_version_id"] !== ""
        ? { planVersionId: String(row["plan_version_id"]) }
        : {}),
    };
  }

  countUnpricedRevisions(tx: StorageTransaction): number {
    // Current norm/algo only: revisions with no FULL current-gen row.
    // Partial-only revisions count as unpriced (they have no total).
    const { byRevision } = this.currentGenClassification(tx);
    const totalRow = this.one(tx, "SELECT COUNT(*) AS c FROM src_message_revision");
    const total = Number(totalRow?.["c"] ?? 0);
    let fullRevisions = 0;
    for (const entry of byRevision.values()) if (entry.hasFull) fullRevisions++;
    return total - fullRevisions;
  }

  countPartialRevisions(tx: StorageTransaction): number {
    const { byRevision } = this.currentGenClassification(tx);
    let n = 0;
    for (const entry of byRevision.values()) {
      if (!entry.hasFull && entry.partialEntries.length > 0) n++;
    }
    return n;
  }

  /** Latest revision per (device, message) with provider — the
   * by-provider breakdown scope. */
  private latestRevisionsForBreakdown(
    tx: StorageTransaction,
  ): Array<{ revisionId: string; providerId: string }> {
    return this.all(
      tx,
      `SELECT r.revision_id, COALESCE(r.provider_id, '') AS provider_id
       FROM src_message_revision r
       WHERE NOT EXISTS (
         SELECT 1 FROM src_message_revision newer
         WHERE newer.device_id = r.device_id AND newer.message_id = r.message_id
           AND newer.rowid > r.rowid)`,
      [],
    ).map((r) => ({
      revisionId: String(r["revision_id"]),
      providerId: String(r["provider_id"] ?? ""),
    }));
  }

  private latestAttemptReasonByRevision(tx: StorageTransaction): Map<string, string> {
    const rows = this.all(
      tx,
      "SELECT revision_id, reason FROM pricing_attempt ORDER BY rowid ASC",
      [],
    );
    const map = new Map<string, string>();
    for (const row of rows) map.set(String(row["revision_id"]), String(row["reason"]));
    return map;
  }

  countUnpricedByProvider(tx: StorageTransaction): UnpricedByProviderRow[] {
    // True unknowns only (precedence full > partial > attempt):
    // latest revisions with neither a full nor a partial
    // current-gen row, grouped by provider + latest attempt reason.
    const { byRevision } = this.currentGenClassification(tx);
    const reasons = this.latestAttemptReasonByRevision(tx);
    const groups = new Map<string, { providerId: string; reason: string; count: number }>();
    for (const rev of this.latestRevisionsForBreakdown(tx)) {
      const entry = byRevision.get(rev.revisionId);
      if (entry !== undefined && (entry.hasFull || entry.partialEntries.length > 0)) continue;
      const reason = reasons.get(rev.revisionId) ?? "no_cost_row";
      const key = `${rev.providerId}\u0000${reason}`;
      const group = groups.get(key) ?? { providerId: rev.providerId, reason, count: 0 };
      group.count++;
      groups.set(key, group);
    }
    return [...groups.values()].sort(
      (a, b) => b.count - a.count || a.providerId.localeCompare(b.providerId) || a.reason.localeCompare(b.reason),
    );
  }

  countPartialByProvider(tx: StorageTransaction): PartialByProviderRow[] {
    const { byRevision } = this.currentGenClassification(tx);
    const reasons = this.latestAttemptReasonByRevision(tx);
    interface GroupAcc {
      providerId: string;
      count: number;
      unknown: Map<string, { kind: string; unit: string; reason: string; count: bigint }>;
      attempts: Map<string, number>;
    }
    const groups = new Map<string, GroupAcc>();
    for (const rev of this.latestRevisionsForBreakdown(tx)) {
      const entry = byRevision.get(rev.revisionId);
      if (entry === undefined || entry.hasFull || entry.partialEntries.length === 0) continue;
      const group =
        groups.get(rev.providerId) ??
        ({ providerId: rev.providerId, count: 0, unknown: new Map(), attempts: new Map() } satisfies GroupAcc);
      group.count++;
      // Representative partial row: best basis, then latest priced.
      const sorted = [...entry.partialEntries].sort(
        (a, b) =>
          SqliteSidecar.basisRank(a.pricingBasis) - SqliteSidecar.basisRank(b.pricingBasis) ||
          b.pricedAt - a.pricedAt ||
          b.rowid - a.rowid,
      );
      const rep = sorted[0] as (typeof sorted)[number];
      for (const u of rep.unknownLines) {
        const key = `${u.kind}\u0000${u.unit}\u0000${u.reason}`;
        const cur = group.unknown.get(key) ?? { kind: u.kind, unit: u.unit, reason: u.reason, count: 0n };
        cur.count += u.count;
        group.unknown.set(key, cur);
      }
      const attemptReason = reasons.get(rev.revisionId);
      if (attemptReason !== undefined) {
        group.attempts.set(attemptReason, (group.attempts.get(attemptReason) ?? 0) + 1);
      }
      groups.set(rev.providerId, group);
    }
    return [...groups.values()]
      .sort((a, b) => b.count - a.count || a.providerId.localeCompare(b.providerId))
      .map((g) => ({
        providerId: g.providerId,
        count: g.count,
        unknownTokens: [...g.unknown.values()].sort(
          (a, b) =>
            a.kind.localeCompare(b.kind) || a.unit.localeCompare(b.unit) || a.reason.localeCompare(b.reason),
        ),
        attemptReasons: [...g.attempts.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => a.reason.localeCompare(b.reason)),
      }));
  }

  countCostRows(tx: StorageTransaction, status?: "priced" | "partial" | "unknown"): number {
    // Priced facts live in msg_cost, failed attempts in
    // pricing_attempt. Counts are for the CURRENT algo/norm only:
    // after an algo/policy bump, stale rows must not masquerade as
    // priced history (sync uses countCostRows("priced") === 0 to
    // trigger retroactive reprice — partial rows must not suppress
    // that bootstrap, so "priced" counts FULL rows only).
    if (status === "unknown") {
      const row = this.one(
        tx,
        "SELECT COUNT(*) AS c FROM pricing_attempt WHERE algo_version = ? AND norm_version = ?",
        [PRICE_GENERATION, NORM_GENERATION],
      );
      return Number(row?.["c"] ?? 0);
    }
    const { fullRows, partialRows } = this.currentGenClassification(tx);
    return status === "partial" ? partialRows : fullRows;
  }

  saveSnapshot(tx: StorageTransaction, snapshot: CatalogSnapshot): boolean {
    const archived = this.one(tx,
      `SELECT p.id FROM price_snapshot p JOIN meta m ON m.key = 'snapshot_archive:' || p.id
       WHERE p.source_kind = ? AND p.content_hash = ?`,
      [snapshot.sourceKind, snapshot.contentHash]);
    if (archived !== undefined) {
      throw new Error("catalog: matching imported snapshot is archived; explicitly trust it first");
    }
    const res = tx.execute(
      `INSERT OR IGNORE INTO price_snapshot(id, source_kind, source_url, fetched_at, last_seen_at, content_hash)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        snapshot.id, snapshot.sourceKind, snapshot.sourceUrl, snapshot.fetchedAtMs,
        snapshot.lastSeenAtMs ?? snapshot.fetchedAtMs, snapshot.contentHash,
      ],
    );
    if (Number(res.changes) === 0) {
      // Same content refetched: refresh last_seen_at only — fetched_at
      // is the snapshot-in-effect key and must never move forward.
      tx.execute(
        `UPDATE price_snapshot SET last_seen_at = ?
         WHERE source_kind = ? AND content_hash = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
        [snapshot.lastSeenAtMs ?? snapshot.fetchedAtMs, snapshot.sourceKind, snapshot.contentHash, snapshot.lastSeenAtMs ?? snapshot.fetchedAtMs],
      );
      return false;
    }
    for (const model of snapshot.models) {
      for (const rate of model.rates) {
        tx.execute(
          `INSERT OR IGNORE INTO price_rate(snapshot_id, provider_id, model_id, kind, unit, usd_micros_per_million, tier_min_context)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            snapshot.id, model.providerId, model.modelId, rate.kind, rate.unit,
            rate.usdMicrosPerMillionTokens, rate.tierMinContextTokens,
          ],
        );
      }
      if (model.canonicalId !== undefined) {
        tx.execute(
          "INSERT OR IGNORE INTO model_alias(snapshot_id, provider_id, owner_model_id, alias, canonical_model_id) VALUES (?, ?, ?, ?, ?)",
          [snapshot.id, model.providerId, model.modelId, model.modelId, model.canonicalId],
        );
      }
      for (const alias of model.aliases) {
        if (alias !== model.modelId) {
          tx.execute(
            "INSERT OR IGNORE INTO model_alias(snapshot_id, provider_id, owner_model_id, alias, canonical_model_id) VALUES (?, ?, ?, ?, ?)",
            [snapshot.id, model.providerId, model.modelId, alias, model.canonicalId ?? model.modelId],
          );
        }
      }
      if (model.goMonthlyUsageUsdMicros !== undefined) {
        for (const [tier, micros] of Object.entries(model.goMonthlyUsageUsdMicros)) {
          tx.execute(
            "INSERT OR IGNORE INTO go_monthly_usage(snapshot_id, provider_id, model_id, plan_tier, usd_micros) VALUES (?, ?, ?, ?, ?)",
            [snapshot.id, model.providerId, model.modelId, tier, micros],
          );
        }
      }
      if (model.multiplierUnknown === true) {
        // One marker row: the time-rule schema cannot carry "unknown", so
        // an empty day list means exactly that on hydration. It never
        // matches a time window, but blocks any override from pricing.
        tx.execute(
          "INSERT OR IGNORE INTO peak_multiplier(snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from) VALUES (?, ?, ?, 10000, '', '[{\"start\":\"00:00\",\"end\":\"00:00\"}]', 'time', 0)",
          [snapshot.id, model.providerId, model.modelId],
        );
      }
      for (const rule of model.timeMultipliers) {
        tx.execute(
          "INSERT OR IGNORE INTO peak_multiplier(snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from) VALUES (?, ?, ?, ?, ?, ?, 'time', 0)",
          [
            snapshot.id, model.providerId, model.modelId, rule.factorScaled,
            rule.utcDays.join(","), JSON.stringify(rule.utcWindows),
          ],
        );
      }
      for (const rule of model.dateMultipliers ?? []) {
        tx.execute(
          "INSERT OR IGNORE INTO peak_multiplier(snapshot_id, provider_id, model_id, factor_scaled, utc_days, utc_windows, rule_kind, date_from) VALUES (?, ?, ?, ?, '', '', 'date', ?)",
          [snapshot.id, model.providerId, model.modelId, rule.factorScaled, rule.fromMs],
        );
      }
      if (model.privacy !== undefined) {
        const boolToInt = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
        tx.execute(
          "INSERT OR IGNORE INTO model_privacy(snapshot_id, provider_id, model_id, training, zdr, limited_regions) VALUES (?, ?, ?, ?, ?, ?)",
          [
            snapshot.id, model.providerId, model.modelId,
            boolToInt(model.privacy.training), boolToInt(model.privacy.zdr),
            boolToInt(model.privacy.limitedRegions),
          ],
        );
      }
    }
    return true;
  }

  listSnapshots(tx: StorageTransaction): CatalogSnapshot[] {
    const snaps = this.all(
      tx,
      `SELECT id, source_kind, source_url, fetched_at, last_seen_at, content_hash FROM price_snapshot p
       WHERE NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'snapshot_archive:' || p.id)
       ORDER BY fetched_at ASC`,
    );
    return this.hydrateSnapshots(tx, snaps);
  }

  listArchivedSnapshots(tx: StorageTransaction): CatalogSnapshot[] {
    return this.hydrateSnapshots(tx, this.all(tx,
      `SELECT p.id, p.source_kind, p.source_url, p.fetched_at, p.last_seen_at, p.content_hash
       FROM price_snapshot p JOIN meta m ON m.key = 'snapshot_archive:' || p.id ORDER BY p.fetched_at ASC`));
  }

  trustSnapshot(tx: StorageTransaction, id: string): CatalogSnapshot {
    const snapshot = this.listArchivedSnapshots(tx).find((s) => s.id === id);
    if (snapshot === undefined) throw new Error("catalog trust: archived snapshot not found");
    tx.execute("DELETE FROM meta WHERE key = ?", [`snapshot_archive:${id}`]);
    return snapshot;
  }

  listLatestSnapshots(tx: StorageTransaction): CatalogSnapshot[] {
    const picked = this.all(
      tx,
      `SELECT id FROM (
         SELECT id, ROW_NUMBER() OVER (
           PARTITION BY source_kind
           ORDER BY COALESCE(last_seen_at, fetched_at) DESC, fetched_at DESC, id DESC
          ) AS rn FROM price_snapshot p
          WHERE NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'snapshot_archive:' || p.id)
       ) WHERE rn = 1`,
    );
    if (picked.length === 0) return [];
    const ids = picked.map((r) => String(r["id"]));
    const snaps = this.all(
      tx,
      `SELECT id, source_kind, source_url, fetched_at, last_seen_at, content_hash
       FROM price_snapshot WHERE id IN (${ids.map(() => "?").join(", ")}) ORDER BY fetched_at ASC`,
      ids,
    );
    return this.hydrateSnapshots(tx, snaps);
  }

  private hydrateSnapshots(
    tx: StorageTransaction,
    snaps: ReadonlyArray<Record<string, SqlValue>>,
  ): CatalogSnapshot[] {
    const out: CatalogSnapshot[] = [];
    for (const snap of snaps) {
      const snapshotId = String(snap["id"]) as EntityId;
      const rateRows = this.all(tx, "SELECT * FROM price_rate WHERE snapshot_id = ?", [snapshotId]);
      const aliasRows = this.all(tx, "SELECT * FROM model_alias WHERE snapshot_id = ?", [snapshotId]);
      const usageRows = this.all(tx, "SELECT * FROM go_monthly_usage WHERE snapshot_id = ?", [snapshotId]);
      const multRows = this.all(tx, "SELECT * FROM peak_multiplier WHERE snapshot_id = ?", [snapshotId]);
      const privRows = this.all(tx, "SELECT * FROM model_privacy WHERE snapshot_id = ?", [snapshotId]);
      const key = (p: unknown, m: unknown) => `${p}\u0000${m}`;
      const modelMap = new Map<string, CatalogModel>();
      const ensure = (providerId: string, modelId: string): CatalogModel => {
        const k = key(providerId, modelId);
        let existing = modelMap.get(k);
        if (existing === undefined) {
          // canonicalId is assigned after all rows are built (see
          // below): a single alias->target map would overwrite it
          // when one model's id is also another model's alias.
          existing = {
            providerId, modelId,
            aliases: [],
            rates: [],
            timeMultipliers: [],
          };
          modelMap.set(k, existing);
        }
        return existing;
      };
      const ratesByModel = new Map<string, RateEntry[]>();
      for (const r of rateRows) {
        const k = key(r["provider_id"], r["model_id"]);
        const rate: RateEntry = {
          kind: String(r["kind"]) as RateEntry["kind"],
          unit: String(r["unit"]) as RateEntry["unit"],
          usdMicrosPerMillionTokens: BigInt(String(r["usd_micros_per_million"])) as RateEntry["usdMicrosPerMillionTokens"],
          tierMinContextTokens: Number(r["tier_min_context"]),
        };
        const list = ratesByModel.get(k) ?? [];
        list.push(rate);
        ratesByModel.set(k, list);
        ensure(String(r["provider_id"]), String(r["model_id"]));
      }
      for (const [k, rates] of ratesByModel) {
        const model = modelMap.get(k) as CatalogModel;
        modelMap.set(k, { ...model, rates });
      }
      for (const u of usageRows) {
        const k = key(u["provider_id"], u["model_id"]);
        const model = ensure(String(u["provider_id"]), String(u["model_id"]));
        modelMap.set(k, {
          ...model,
          goMonthlyUsageUsdMicros: {
            ...(model.goMonthlyUsageUsdMicros ?? {}),
            [String(u["plan_tier"])]: BigInt(String(u["usd_micros"])),
          },
        });
      }
      for (const mrow of multRows) {
        const k = key(mrow["provider_id"], mrow["model_id"]);
        const model = ensure(String(mrow["provider_id"]), String(mrow["model_id"]));
        if (String(mrow["rule_kind"] ?? "") === "date" || Number(mrow["date_from"] ?? 0) > 0) {
          const dateRules = [...(model.dateMultipliers ?? [])];
          dateRules.push({
            factorScaled: Number(mrow["factor_scaled"]),
            fromMs: Number(mrow["date_from"]),
          });
          modelMap.set(k, { ...model, dateMultipliers: dateRules });
          continue;
        }
        if (String(mrow["utc_days"] ?? "") === "") {
          // Marker: an unrepresentable multiplier withheld the price.
          modelMap.set(k, { ...model, multiplierUnknown: true });
          continue;
        }
        const rule: TimeMultiplierRule = {
          factorScaled: Number(mrow["factor_scaled"]),
          utcDays: String(mrow["utc_days"]).split(",").filter((s) => s !== "").map(Number),
          utcWindows: JSON.parse(String(mrow["utc_windows"])) as TimeMultiplierRule["utcWindows"],
        };
        modelMap.set(k, { ...model, timeMultipliers: [...model.timeMultipliers, rule] });
      }
      for (const p of privRows) {
        const k = key(p["provider_id"], p["model_id"]);
        const model = ensure(String(p["provider_id"]), String(p["model_id"]));
        const toBool = (v: SqlValue | undefined) => (v === null || v === undefined ? undefined : Number(v) === 1);
        modelMap.set(k, {
          ...model,
          privacy: {
            ...(toBool(p["training"]) !== undefined ? { training: toBool(p["training"]) } : {}),
            ...(toBool(p["zdr"]) !== undefined ? { zdr: toBool(p["zdr"]) } : {}),
            ...(toBool(p["limited_regions"]) !== undefined
              ? { limitedRegions: toBool(p["limited_regions"]) }
              : {}),
          },
        });
      }
      // Alias rows are owner-stamped: (owner, alias, canonical).
      // The row with alias == owner carries the owner's
      // canonicalId; every other row adds the alias to the
      // owner's aliases. An owner-stamped row whose owner has no
      // other attributes still materializes a minimal entry for
      // that owner (no invented rates/privacy/usage/multiplier):
      // dropping it would let an alias shared with an
      // attribute-less model resolve unambiguously to the other
      // owner. Ownerless rows never create a model from the
      // canonical target. Existing owners are updated in place, so
      // pricing keeps returning the rate-carrying entry and a
      // canonicalId target is never materialized as a separate
      // model.
      for (const a of aliasRows) {
        const stampedOwner = a["owner_model_id"];
        const ownerId = String(stampedOwner ?? a["canonical_model_id"]);
        const providerId = String(a["provider_id"]);
        const ownerKey = key(providerId, ownerId);
        let owner = modelMap.get(ownerKey);
        if (owner === undefined) {
          if (stampedOwner === undefined || stampedOwner === null) continue;
          owner = ensure(providerId, ownerId);
        }
        const alias = String(a["alias"]);
        if (alias === owner.modelId) {
          const canonicalId = String(a["canonical_model_id"]);
          if (canonicalId !== owner.modelId && owner.canonicalId !== canonicalId) {
            modelMap.set(ownerKey, { ...modelMap.get(ownerKey)!, canonicalId });
          }
        } else if (!owner.aliases.includes(alias)) {
          modelMap.set(ownerKey, {
            ...modelMap.get(ownerKey)!,
            aliases: [...modelMap.get(ownerKey)!.aliases, alias],
          });
        }
      }
      out.push({
        id: snapshotId,
        sourceKind: String(snap["source_kind"]) as CatalogSnapshot["sourceKind"],
        sourceUrl: String(snap["source_url"]),
        fetchedAtMs: Number(snap["fetched_at"]),
        ...(snap["last_seen_at"] != null
          ? { lastSeenAtMs: Number(snap["last_seen_at"]) }
          : {}),
        contentHash: String(snap["content_hash"]),
        // Deterministic order across storage paths. Ambiguous
        // alias resolution in pricing is first-match, so it
        // follows this order; privacy stays strict regardless.
        models: [...modelMap.values()].sort(
          (x, y) => x.providerId.localeCompare(y.providerId) || x.modelId.localeCompare(y.modelId),
        ),
      });
    }
    return out;
  }

  countSnapshots(tx: StorageTransaction): number {
    // Same set as listSnapshots: archived snapshots are history.
    const row = this.one(
      tx,
      `SELECT COUNT(*) AS c FROM price_snapshot p
       WHERE NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'snapshot_archive:' || p.id)`,
    );
    return Number(row?.["c"] ?? 0);
  }

  savePlan(tx: StorageTransaction, plan: Plan): boolean {
    // Write-side validation: a corrupt version (bad kind, inverted
    // bounds, negative denominator) must never reach storage, where
    // planVersionCovers would later throw inside unrelated reports.
    for (const version of plan.versions) {
      const kind = version.kind ?? "subscription";
      if (kind !== "subscription" && kind !== "free_period") {
        throw new Error(`sidecar: plan_version ${String(version.id)} has invalid kind ${JSON.stringify(kind)}`);
      }
      if (version.monthlyPriceUsdMicros < 0n) {
        throw new Error(
          `sidecar: plan_version ${String(version.id)} monthly price must not be negative`,
        );
      }
      if (kind === "free_period" && version.monthlyPriceUsdMicros !== 0n) {
        throw new Error(
          `sidecar: plan_version ${String(version.id)} free_period must have zero monthly price`,
        );
      }
      if (
        version.effectiveToMs !== undefined &&
        version.effectiveToMs <= version.effectiveFromMs
      ) {
        throw new Error(
          `sidecar: plan_version ${String(version.id)} effective_to must be after effective_from`,
        );
      }
      for (const [modelId, micros] of Object.entries(
        version.denominatorsByModelUsdMicros ?? {},
      )) {
        if (micros < 0n) {
          throw new Error(
            `sidecar: plan_version ${String(version.id)} denominator for ${modelId} must not be negative`,
          );
        }
      }
    }
    tx.execute(
      "INSERT OR IGNORE INTO plan(id, provider_id, tier_key) VALUES (?, ?, ?)",
      [plan.id, plan.providerId, plan.tierKey],
    );
    let inserted = false;
    for (const version of plan.versions) {
      const res = tx.execute(
        `INSERT OR IGNORE INTO plan_version(plan_id, id, version, monthly_price_usd_micros, effective_from, tier_key, windows_json, kind, effective_to, denominators_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          plan.id, version.id, version.version,
          version.monthlyPriceUsdMicros.toString(), version.effectiveFromMs,
          version.tierKey, JSON.stringify(version.windows),
          version.kind ?? "subscription",
          version.effectiveToMs ?? null,
          version.denominatorsByModelUsdMicros !== undefined
            ? JSON.stringify(version.denominatorsByModelUsdMicros, (_k, v: unknown) =>
                typeof v === "bigint" ? v.toString() : v)
            : null,
        ],
      );
      if (Number(res.changes) > 0) inserted = true;
    }
    return inserted;
  }

  listPlans(tx: StorageTransaction): Plan[] {
    const plans = this.all(tx, "SELECT id, provider_id, tier_key FROM plan ORDER BY id");
    const out: Plan[] = [];
    for (const p of plans) {
      const planId = String(p["id"]);
      const vrows = this.all(
        tx,
        "SELECT id, version, monthly_price_usd_micros, effective_from, tier_key, windows_json, kind, effective_to, denominators_json FROM plan_version WHERE plan_id = ? ORDER BY version ASC",
        [planId],
      );
      const versions: PlanVersion[] = vrows.map((v) => {
        const kindRaw = v["kind"] == null ? "subscription" : String(v["kind"]);
        if (kindRaw !== "subscription" && kindRaw !== "free_period") {
          throw new Error(`sidecar: plan_version ${String(v["id"])} has invalid kind ${JSON.stringify(kindRaw)}`);
        }
        let denominators: Record<string, bigint> | undefined;
        if (v["denominators_json"] != null) {
          const parsed = JSON.parse(String(v["denominators_json"])) as Record<string, string>;
          denominators = {};
          for (const [modelId, micros] of Object.entries(parsed)) {
            if (!/^\d+$/.test(String(micros))) {
              throw new Error(`sidecar: plan_version ${String(v["id"])} denominator for ${modelId} is not a non-negative integer`);
            }
            denominators[modelId] = BigInt(String(micros));
          }
        }
        return {
          id: String(v["id"]) as EntityId,
          version: Number(v["version"]),
          monthlyPriceUsdMicros: BigInt(String(v["monthly_price_usd_micros"])) as PlanVersion["monthlyPriceUsdMicros"],
          effectiveFromMs: Number(v["effective_from"]),
          ...(v["effective_to"] != null ? { effectiveToMs: Number(v["effective_to"]) } : {}),
          kind: kindRaw,
          tierKey: String(v["tier_key"]),
          windows: JSON.parse(String(v["windows_json"])) as PlanVersion["windows"],
          ...(denominators !== undefined ? { denominatorsByModelUsdMicros: denominators } : {}),
        };
      });
      out.push({
        id: planId as EntityId,
        providerId: String(p["provider_id"]),
        tierKey: String(p["tier_key"]),
        versions,
      });
    }
    return out;
  }



  saveResidualObservation(tx: StorageTransaction, row: ResidualObservationInput): boolean {
    const res = tx.execute(
      "INSERT OR IGNORE INTO residual_observation(id, account_scope, kind, observed_at, payload_json) VALUES (?, ?, ?, ?, ?)",
      [row.id, row.accountScope, row.kind, row.observedAtMs, row.payloadJson],
    );
    if (Number(res.changes) > 0) {
      // Structured windows alongside the raw payload audit copy.
      try {
        const parsed = JSON.parse(row.payloadJson) as {
          windows?: Array<{ key?: unknown; percent?: unknown; resetsAtMs?: unknown; status?: unknown }>;
        };
        for (const w of parsed.windows ?? []) {
          if (typeof w.key !== "string" || typeof w.percent !== "number") continue;
          tx.execute(
            "INSERT OR IGNORE INTO residual_window(observation_id, window_key, percent_scaled, resets_at, status) VALUES (?, ?, ?, ?, ?)",
            [
              row.id, w.key, Math.round(w.percent * 1_000_000),
              typeof w.resetsAtMs === "number" ? w.resetsAtMs : null,
              typeof w.status === "string" ? w.status : "",
            ],
          );
        }
      } catch {
        // Payload that is not a provider snapshot shape: observation
        // kept as audit raw only, no structured windows claimed.
      }
    }
    return Number(res.changes) > 0;
  }

  /**
   * Latest provider-observed residual per account scope, with its
   * structured windows. Read-only forms input: the payload is
   * parsed here only to recover the provider percent (floor
   * evidence for integer percents); raw payload never leaves the
   * adapter through this shape beyond that numeric percent.
   */
  listLatestObservedResidualWindows(tx: StorageTransaction): LatestResidualWindowRow[] {
    const observations = this.all(
      tx,
      `SELECT id, account_scope, kind, observed_at, payload_json
       FROM residual_observation WHERE kind = 'observed'
       ORDER BY observed_at DESC, id DESC`,
    );
    const latestByScope = new Map<string, AnyRow>();
    for (const row of observations) {
      const scope = String(row["account_scope"] ?? "");
      if (!latestByScope.has(scope)) latestByScope.set(scope, row);
    }
    const out: LatestResidualWindowRow[] = [];
    for (const obs of latestByScope.values()) {
      const observationId = String(obs["id"]);
      let payloadByKey = new Map<string, number>();
      try {
        const parsed = JSON.parse(String(obs["payload_json"] ?? "{}")) as {
          windows?: Array<{ key?: unknown; percent?: unknown }>;
        };
        for (const w of parsed.windows ?? []) {
          if (typeof w?.key === "string" && typeof w.percent === "number" && Number.isFinite(w.percent)) {
            payloadByKey.set(w.key, w.percent);
          }
        }
      } catch { payloadByKey = new Map(); }
      const windows = this.all(
        tx,
        `SELECT window_key, percent_scaled, resets_at, status
         FROM residual_window WHERE observation_id = ? ORDER BY window_key ASC`,
        [observationId],
      );
      for (const w of windows) {
        const windowKey = String(w["window_key"] ?? "");
        const rawPercent = w["percent_scaled"];
        let percentScaled: bigint | undefined;
        if (rawPercent !== null && rawPercent !== undefined && rawPercent !== "") {
          try { percentScaled = BigInt(String(rawPercent)); } catch { percentScaled = undefined; }
        }
        const rawResets = w["resets_at"];
        const resetsAtMs = rawResets !== null && rawResets !== undefined &&
          Number.isSafeInteger(Number(rawResets)) && Number(rawResets) >= 0
          ? Number(rawResets) : undefined;
        out.push({
          observationId,
          accountScope: String(obs["account_scope"] ?? ""),
          kind: String(obs["kind"] ?? ""),
          observedAtMs: Number(obs["observed_at"]),
          windowKey,
          percentScaled,
          resetsAtMs,
          status: typeof w["status"] === "string" ? w["status"] : String(w["status"] ?? ""),
          payloadPercent: payloadByKey.get(windowKey),
        });
      }
    }
    out.sort((a, b) =>
      a.accountScope.localeCompare(b.accountScope) || a.windowKey.localeCompare(b.windowKey));
    return out;
  }

  /**
   * One active (not superseded) priced fact by fact id, with typed
   * lines. Superseded facts are history, not current spend, and
   * are reported as absent here; the tariff-report read still
   * sees the full chain for audit assembly.
   */
  factDetailByFactId(tx: StorageTransaction, factId: string): FactDetailRow | undefined {
    const row = this.one(
      tx,
      `SELECT c.fact_id, c.revision_id, c.pricing_basis, c.exact_scaled_usd,
              c.lines_json, c.snapshot_id, c.plan_version_id, c.algo_version,
              c.norm_version, c.priced_at, c.accepted_at,
              r.device_id, r.provider_id, r.model_id, r.variant, r.time_created
       FROM msg_cost c JOIN src_message_revision r ON r.revision_id = c.revision_id
       WHERE c.fact_id = ?`,
      [factId],
    );
    if (row === undefined) return undefined;
    if (this.supersededFactIds(tx).has(factId)) return undefined;
    const exactScaledUsd = BigInt(String(row["exact_scaled_usd"] ?? "0"));
    let parsed: ParsedCostLines;
    let linesInvalid = false;
    try {
      parsed = this.classifyCostRow(
        row["lines_json"], String(row["algo_version"] ?? ""), exactScaledUsd,
      );
    } catch {
      linesInvalid = true;
      parsed = { completeness: "full", lines: [], unknownLines: [], retroactive: false };
    }
    const recordedAtMs = Number(row["priced_at"] ?? 0);
    const acceptedRaw = Number(row["accepted_at"] ?? 0);
    return {
      factId: String(row["fact_id"]),
      revisionId: String(row["revision_id"]),
      deviceId: String(row["device_id"] ?? ""),
      providerId: row["provider_id"] != null ? String(row["provider_id"]) : undefined,
      modelId: row["model_id"] != null ? String(row["model_id"]) : undefined,
      variant: row["variant"] != null ? String(row["variant"]) : undefined,
      timestampMs: Number(row["time_created"]),
      pricingBasis: String(row["pricing_basis"] ?? "at_time"),
      completeness: parsed.completeness,
      exactScaledUsd,
      lines: linesInvalid ? [] : parsed.lines,
      unknownLines: parsed.unknownLines,
      ...(linesInvalid ? { linesInvalid: true } : {}),
      snapshotId: row["snapshot_id"] != null && String(row["snapshot_id"]) !== ""
        ? String(row["snapshot_id"]) : undefined,
      planVersionId: row["plan_version_id"] != null && String(row["plan_version_id"]) !== ""
        ? String(row["plan_version_id"]) : undefined,
      algoVersion: String(row["algo_version"] ?? ""),
      normVersion: String(row["norm_version"] ?? ""),
      recordedAtMs,
      // A missing acceptance stamp (stored 0) is omitted, never
      // silently replaced by the recorded/priced time.
      acceptedAtMs: acceptedRaw === 0 ? undefined : acceptedRaw,
    };
  }

  /** Revision identity for unpriced-detail reads (never raw data). */
  revisionDetail(tx: StorageTransaction, revisionId: string): RevisionDetailRow | undefined {
    const row = this.one(
      tx,
      `SELECT revision_id, device_id, provider_id, model_id, variant, time_created
       FROM src_message_revision WHERE revision_id = ?`,
      [revisionId],
    );
    if (row === undefined) return undefined;
    return {
      revisionId: String(row["revision_id"]),
      deviceId: String(row["device_id"] ?? ""),
      providerId: row["provider_id"] != null ? String(row["provider_id"]) : undefined,
      modelId: row["model_id"] != null ? String(row["model_id"]) : undefined,
      variant: row["variant"] != null ? String(row["variant"]) : undefined,
      timestampMs: Number(row["time_created"]),
    };
  }

  // ---- Phase ii observations (payload_blob/observation/…) ----

  /** True when every expected field matches the stored row;
   * *_json fields compare canonically (key order insignificant). */
  private rowMatches(
    existing: AnyRow,
    expected: Readonly<Record<string, string | number | null | undefined>>,
  ): boolean {
    for (const [col, want] of Object.entries(expected)) {
      const got = existing[col];
      const wantText = want === null || want === undefined ? "" : String(want);
      const gotText = got === null || got === undefined ? "" : String(got);
      if (wantText === gotText) continue;
      if (col.endsWith("_json")) {
        const a = canonicalJsonText(gotText);
        const b = canonicalJsonText(wantText);
        if (a !== undefined && b !== undefined && a === b) continue;
      }
      return false;
    }
    return true;
  }

  /** Observation blob references are local availability, not durable
   * provenance. A 304 retry can also move between success/unavailable
   * as local bytes are evicted or restored. */
  private observationMatches(
    existing: AnyRow,
    expected: Readonly<Record<string, string | number | null | undefined>>,
  ): boolean {
    const comparable: Record<string, string | number | null | undefined> = {
      ...expected,
    };
    delete comparable["payload_blob_id"];
    const existingStatus = String(existing["status"] ?? "");
    const expectedStatus = String(expected["status"] ?? "");
    const isBlobAvailabilityTransition =
      String(expected["http_status"] ?? existing["http_status"] ?? "") === "304" &&
      ((existingStatus === "success" && expectedStatus === "unavailable") ||
        (existingStatus === "unavailable" && expectedStatus === "success"));
    if (isBlobAvailabilityTransition) delete comparable["status"];
    if (this.rowMatches(existing, comparable)) return true;
    // Copies may contain validators written before hashing was introduced.
    // Compare their canonical form without rewriting the historical row.
    try {
      const provenance = canonicalProvenance(parseStructuralJson(
        String(existing["provenance_json"] ?? "{}"),
        OBSERVATION_PROVENANCE_KEYS,
        "observation.provenance_json",
        validateObservationProvenanceValue,
      ));
      return this.rowMatches({ ...existing, provenance_json: JSON.stringify(provenance) }, comparable);
    } catch {
      return false;
    }
  }

  insertPayloadBlob(tx: StorageTransaction, input: PayloadBlobInput): boolean {
    const maxBlobBytes = this.retention.maxBlobBytes ?? PAYLOAD_BLOB_MAX_BYTES;
    const ttlMs = this.retention.ttlMs ?? PAYLOAD_BLOB_TTL_MS;
    if (input.bytes.length > maxBlobBytes) {
      throw new Error(`sidecar: payload blob exceeds ${maxBlobBytes} bytes`);
    }
    const digest = createHash("sha256").update(input.bytes).digest("hex");
    if (digest !== input.contentHash) {
      throw new Error("sidecar: payload blob content hash does not match stored bytes");
    }
    const existing = this.one(tx, "SELECT * FROM payload_blob WHERE id = ?", [input.contentHash]);
    if (existing !== undefined) {
      const same =
        String(existing["content_hash"]) === input.contentHash &&
        Number(existing["byte_size"]) === input.bytes.length &&
        String(existing["media_type"]) === input.mediaType &&
        Number(existing["redacted"] ?? 0) === (input.redacted === true ? 1 : 0);
      if (!same) {
        throw new Error(`sidecar: payload_blob ${input.contentHash} already exists with different content`);
      }
      if (existing["data"] === null || existing["data"] === undefined) {
        // Metadata-only row (e.g. from import): filling the actual
        // bytes (hash-checked above) makes it validated payload.
        const restoredAt = Date.now();
        const expiresAt = input.retentionExpiresAtMs ?? restoredAt + ttlMs;
        if (expiresAt <= restoredAt) return false;
        tx.execute(
          "UPDATE payload_blob SET data = ?, created_at = ?, retention_expires_at = ? WHERE id = ?",
          [input.bytes, restoredAt, expiresAt, input.contentHash],
        );
        this.evictPayloadBlobs(tx, restoredAt);
        return this.one(
          tx,
          "SELECT id FROM payload_blob WHERE id = ? AND data IS NOT NULL",
          [input.contentHash],
        ) !== undefined;
      }
      return false;
    }
    const expiresAt = input.retentionExpiresAtMs ?? input.createdAtMs + ttlMs;
    tx.execute(
      `INSERT INTO payload_blob(id, content_hash, byte_size, media_type, redacted, data, created_at, retention_expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.contentHash, input.contentHash, input.bytes.length, input.mediaType,
        input.redacted === true ? 1 : 0, input.bytes, input.createdAtMs, expiresAt,
      ],
    );
    this.evictPayloadBlobs(tx, input.createdAtMs);
    return this.one(
      tx,
      "SELECT id FROM payload_blob WHERE id = ? AND data IS NOT NULL",
      [input.contentHash],
    ) !== undefined;
  }

  getPayloadBlob(
    tx: StorageTransaction,
    contentHash: string,
  ): { readonly record: PayloadBlobRecord; readonly bytes?: Uint8Array } | undefined {
    const row = this.one(tx, "SELECT * FROM payload_blob WHERE id = ?", [contentHash]);
    if (row === undefined) return undefined;
    const record: PayloadBlobRecord = {
      id: String(row["id"]),
      contentHash: String(row["content_hash"]),
      byteSize: Number(row["byte_size"]),
      mediaType: String(row["media_type"]),
      redacted: Number(row["redacted"] ?? 0) === 1,
      createdAtMs: Number(row["created_at"]),
      ...(row["retention_expires_at"] != null
        ? { retentionExpiresAtMs: Number(row["retention_expires_at"]) }
        : {}),
    };
    const data = row["data"];
    return {
      record,
      ...(data instanceof Uint8Array ? { bytes: data } : {}),
    };
  }

  /** Evicts expired/oldest payload blobs; observation provenance
   * (hash, status) survives with the blob reference nulled. */
  evictPayloadBlobs(tx: StorageTransaction, nowMs: number): number {
    const rows = this.all(
      tx,
      `SELECT id, CASE WHEN data IS NULL THEN 0 ELSE byte_size END AS byte_size,
              created_at, retention_expires_at
       FROM payload_blob`,
    );
    const metas = rows.map((r) => ({
      id: String(r["id"]),
      byteSize: Number(r["byte_size"]),
      createdAtMs: Number(r["created_at"]),
      ...(r["retention_expires_at"] != null
        ? { retentionExpiresAtMs: Number(r["retention_expires_at"]) }
        : {}),
    }));
    const evict = planPayloadBlobEvictions(metas, nowMs,
      this.retention.budgetBytes !== undefined ? { budgetBytes: this.retention.budgetBytes } : undefined);
    for (const id of evict) {
      tx.execute("UPDATE observation SET payload_blob_id = NULL WHERE payload_blob_id = ?", [id]);
      tx.execute("DELETE FROM payload_blob WHERE id = ?", [id]);
    }
    return evict.length;
  }

  insertObservation(
    tx: StorageTransaction,
    input: ObservationInput,
  ): { readonly inserted: boolean; readonly bound: boolean } {
    let blobId: string | null = null;
    let blobContentHash: string | null = null;
    let bound = false;
    const wantedHash = input.contentHash ?? input.payloadBlobId;
    if (wantedHash !== undefined) {
      // Only blobs with locally stored bytes count as validated;
      // metadata-only rows (imported provenance) never bind.
      const blob = this.one(
        tx,
        "SELECT id, content_hash FROM payload_blob WHERE (id = ? OR content_hash = ?) AND data IS NOT NULL",
        [wantedHash, wantedHash],
      );
      if (blob !== undefined) {
        if (input.contentHash !== undefined && String(blob["content_hash"]) !== input.contentHash) {
          throw new Error("sidecar: observation content hash does not match payload blob");
        }
        blobId = String(blob["id"]);
        blobContentHash = String(blob["content_hash"]);
        bound = true;
      }
    }
    const url = sanitizeRecordedUrl(input.sourceUrl);
    const parsedProvenance = canonicalProvenance(parseStructuralJson(
      input.provenanceJson ?? "{}",
      OBSERVATION_PROVENANCE_KEYS,
      "observation.provenance_json",
      validateObservationProvenanceValue,
    ));
    const provenanceJson = JSON.stringify(parsedProvenance);
    const existing = this.one(tx, "SELECT * FROM observation WHERE id = ?", [input.id]);
    // A 304 only revalidates the SAME source/URL/scope that previously
    // stored this blob, and only when the request validator (ETag or
    // Last-Modified) matches that prior observation's validator. A bare
    // hash match across scopes or a mismatched validator is not evidence.
    if (input.httpStatus === 304 && bound && blobId !== null) {
      const priorRows = this.all(
        tx,
        `SELECT provenance_json FROM observation
         WHERE payload_blob_id = ? AND source_kind = ? AND source_url = ? AND scope = ?
           AND status = 'success' AND http_status = 200
           AND observed_at <= ? AND accepted_at <= ?`,
        [blobId, input.sourceKind, url, input.scope ?? "", input.observedAtMs, input.acceptedAtMs],
      );
      const priorProvenances = priorRows.flatMap((row) => {
        try {
          return [canonicalProvenance(parseStructuralJson(
            String(row["provenance_json"] ?? "{}"),
            OBSERVATION_PROVENANCE_KEYS,
            "observation.provenance_json",
            validateObservationProvenanceValue,
          ))];
        } catch {
          return [];
        }
      });
      const validatorKeys = (["etag", "lastModified"] as const).filter(
        (key) => parsedProvenance[key] !== undefined,
      );
      const validatorMatches =
        validatorKeys.length > 0 &&
        priorProvenances.some((prior) =>
          validatorKeys.every((key) => prior[key] === parsedProvenance[key]),
        );
      if (!validatorMatches) {
        bound = false;
        blobId = null;
      }
    }
    let status = input.status;
    if (input.httpStatus === 304 && !bound) {
      // A 304 without a previously validated blob is not a successful
      // content observation and claims no boundary.
      status = "unavailable";
    } else if (existing === undefined && wantedHash !== undefined && !bound && status === "success") {
      throw new Error(`sidecar: observation payload blob ${wantedHash} not found`);
    }
    const contentHash = input.contentHash ?? blobContentHash ?? wantedHash ?? null;
    if (existing !== undefined) {
      const same = this.observationMatches(existing, {
        kind: input.kind,
        source_kind: input.sourceKind,
        source_url: url,
        scope: input.scope ?? "",
        observed_at: input.observedAtMs,
        accepted_at: input.acceptedAtMs,
        request_started_at: input.requestStartedAtMs ?? null,
        request_ended_at: input.requestEndedAtMs ?? null,
        http_status: input.httpStatus ?? null,
        content_hash: contentHash,
        status,
        completeness: input.completeness ?? "unknown",
        provenance_json: provenanceJson,
      });
      if (!same) throw new Error(`sidecar: observation ${input.id} already exists with different content`);
      return { inserted: false, bound: existing["payload_blob_id"] != null };
    }
    tx.execute(
      `INSERT INTO observation(id, kind, source_kind, source_url, scope, observed_at, accepted_at,
         request_started_at, request_ended_at, http_status, payload_blob_id, content_hash,
         status, completeness, provenance_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id, input.kind, input.sourceKind, url, input.scope ?? "",
        input.observedAtMs, input.acceptedAtMs,
        input.requestStartedAtMs ?? null, input.requestEndedAtMs ?? null,
        input.httpStatus ?? null, blobId, contentHash,
        status, input.completeness ?? "unknown", provenanceJson,
      ],
    );
    return { inserted: true, bound };
  }

  insertInterpretation(tx: StorageTransaction, input: InterpretationInput): boolean {
    const obs = this.one(tx, "SELECT id FROM observation WHERE id = ?", [input.observationId]);
    if (obs === undefined) throw new Error(`sidecar: observation ${input.observationId} not found`);
    const resultJson = JSON.stringify(
      parseStructuralJson(
        input.resultJson ?? "{}",
        INTERPRETATION_RESULT_KEYS,
        "interpretation.result_json",
      ),
    );
    const existing = this.one(tx, "SELECT * FROM interpretation WHERE id = ?", [input.id]);
    if (existing !== undefined) {
      const same = this.rowMatches(existing, {
        observation_id: input.observationId,
        interpreter: input.interpreter,
        interpreted_at: input.interpretedAtMs,
        inventory_status: input.inventoryStatus ?? "unknown",
        prices_status: input.pricesStatus ?? "unknown",
        attributes_status: input.attributesStatus ?? "unknown",
        result_json: resultJson,
      });
      if (!same) throw new Error(`sidecar: interpretation ${input.id} already exists with different content`);
      return false;
    }
    tx.execute(
      `INSERT INTO interpretation(id, observation_id, interpreter, interpreted_at,
         inventory_status, prices_status, attributes_status, result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id, input.observationId, input.interpreter, input.interpretedAtMs,
        input.inventoryStatus ?? "unknown", input.pricesStatus ?? "unknown",
        input.attributesStatus ?? "unknown", resultJson,
      ],
    );
    return true;
  }

  insertRuleAssertion(tx: StorageTransaction, input: RuleAssertionInput): boolean {
    if (
      input.effectiveFromMs !== undefined &&
      input.effectiveToMs !== undefined &&
      input.effectiveToMs <= input.effectiveFromMs
    ) {
      throw new Error("sidecar: rule_assertion effective_to must be after effective_from");
    }
    const existing = this.one(tx, "SELECT * FROM rule_assertion WHERE id = ?", [input.id]);
    if (existing !== undefined) {
      const same = this.rowMatches(existing, {
        category: input.category,
        scope_json: input.scopeJson ?? "{}",
        value_json: input.valueJson ?? "{}",
        effective_from: input.effectiveFromMs ?? null,
        effective_to: input.effectiveToMs ?? null,
        recorded_at: input.recordedAtMs,
        accepted_at: input.acceptedAtMs,
        corrects: input.corrects ?? null,
        supersedes: input.supersedes ?? null,
        rule_format: input.ruleFormat,
        interpreter_stamp: input.interpreterStamp,
        evidence_json: input.evidenceJson ?? "[]",
        status: input.status ?? "active",
      });
      if (!same) throw new Error(`sidecar: rule_assertion ${input.id} already exists with different content`);
      return false;
    }
    tx.execute(
      `INSERT INTO rule_assertion(id, category, scope_json, value_json, effective_from, effective_to,
         recorded_at, accepted_at, corrects, supersedes, rule_format, interpreter_stamp,
         evidence_json, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id, input.category, input.scopeJson ?? "{}", input.valueJson ?? "{}",
        input.effectiveFromMs ?? null, input.effectiveToMs ?? null,
        input.recordedAtMs, input.acceptedAtMs, input.corrects ?? null,
        input.supersedes ?? null, input.ruleFormat, input.interpreterStamp,
        input.evidenceJson ?? "[]", input.status ?? "active",
      ],
    );
    return true;
  }

  listRuleAssertions(tx: StorageTransaction): RuleAssertionInput[] {
    return this.all(
      tx,
      `SELECT id, category, scope_json, value_json, effective_from, effective_to,
              recorded_at, accepted_at, corrects, supersedes, rule_format, interpreter_stamp,
              evidence_json, status
       FROM rule_assertion ORDER BY recorded_at ASC, id ASC`,
    ).map((r) => ({
      id: String(r["id"]),
      category: String(r["category"]),
      ...(r["scope_json"] != null ? { scopeJson: String(r["scope_json"]) } : {}),
      ...(r["value_json"] != null ? { valueJson: String(r["value_json"]) } : {}),
      ...(r["effective_from"] != null ? { effectiveFromMs: Number(r["effective_from"]) } : {}),
      ...(r["effective_to"] != null ? { effectiveToMs: Number(r["effective_to"]) } : {}),
      recordedAtMs: Number(r["recorded_at"]),
      acceptedAtMs: Number(r["accepted_at"]),
      ...(r["corrects"] != null ? { corrects: String(r["corrects"]) } : {}),
      ...(r["supersedes"] != null ? { supersedes: String(r["supersedes"]) } : {}),
      ruleFormat: String(r["rule_format"]),
      interpreterStamp: String(r["interpreter_stamp"]),
      ...(r["evidence_json"] != null ? { evidenceJson: String(r["evidence_json"]) } : {}),
      ...(r["status"] != null ? { status: String(r["status"]) } : {}),
    }));
  }

  insertBoundaryEvidence(tx: StorageTransaction, input: BoundaryEvidenceInput): boolean {
    let evidenceJson = input.evidenceJson ?? "[]";
    if (input.claimedEffectiveDate !== undefined) {
      const date = input.claimedEffectiveDate;
      if (input.claimedEffectiveAtMs !== undefined || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ||
          new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) {
        throw new Error("sidecar: invalid date-only boundary");
      }
      const existingEvidence: unknown = JSON.parse(evidenceJson);
      if (existingEvidence !== null && typeof existingEvidence === "object" && !Array.isArray(existingEvidence)) {
        evidenceJson = JSON.stringify({ ...existingEvidence, effectiveDate: date });
      } else if (Array.isArray(existingEvidence) && existingEvidence.length === 0) {
        evidenceJson = JSON.stringify({ effectiveDate: date });
      } else throw new Error("sidecar: date-only evidence must be an object");
    }
    if (
      input.observedBeforeMs !== undefined &&
      input.observedAfterMs !== undefined &&
      input.observedAfterMs < input.observedBeforeMs
    ) {
      throw new Error("sidecar: boundary_evidence observed_after must be >= observed_before");
    }
    const existing = this.one(tx, "SELECT * FROM boundary_evidence WHERE id = ?", [input.id]);
    if (existing !== undefined) {
      const same = this.rowMatches(existing, {
        category: input.category,
        scope_json: input.scopeJson ?? "{}",
        observed_before: input.observedBeforeMs ?? null,
        observed_after: input.observedAfterMs ?? null,
        claimed_effective_at: input.claimedEffectiveAtMs ?? null,
        estimated_effective_at: input.estimatedEffectiveAtMs ?? null,
        method: input.method,
        evidence_json: evidenceJson,
        recorded_at: input.recordedAtMs,
      });
      if (!same) throw new Error(`sidecar: boundary_evidence ${input.id} already exists with different content`);
      return false;
    }
    tx.execute(
      `INSERT INTO boundary_evidence(id, category, scope_json, observed_before, observed_after,
         claimed_effective_at, estimated_effective_at, method, evidence_json, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id, input.category, input.scopeJson ?? "{}",
        input.observedBeforeMs ?? null, input.observedAfterMs ?? null,
        input.claimedEffectiveAtMs ?? null, input.estimatedEffectiveAtMs ?? null,
        input.method, evidenceJson, input.recordedAtMs,
      ],
    );
    return true;
  }

  insertLaunch(tx: StorageTransaction, input: LaunchInput): boolean {
    const existing = this.one(tx, "SELECT * FROM launch WHERE id = ?", [input.id]);
    if (existing !== undefined) {
      const same = this.rowMatches(existing, {
        device_id: input.deviceId ?? null,
        run_id: input.runId,
        anchor: input.anchor,
        source: input.source,
        launched_at: input.launchedAtMs,
        refresh_status: input.refreshStatus ?? "unknown",
        heartbeat_at: input.heartbeatAtMs ?? null,
        closed_at: input.closedAtMs ?? null,
        provenance_json: input.provenanceJson ?? "{}",
      });
      if (!same) throw new Error(`sidecar: launch ${input.id} already exists with different content`);
      return false;
    }
    const byRun = this.one(
      tx,
      "SELECT id FROM launch WHERE device_id IS ? AND run_id = ?",
      [input.deviceId ?? null, input.runId],
    );
    if (byRun !== undefined) {
      throw new Error(`sidecar: launch run ${input.runId} already exists as ${String(byRun["id"])}`);
    }
    tx.execute(
      `INSERT INTO launch(id, device_id, run_id, anchor, source, launched_at, refresh_status,
         heartbeat_at, closed_at, provenance_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.id, input.deviceId ?? null, input.runId, input.anchor, input.source,
        input.launchedAtMs, input.refreshStatus ?? "unknown",
        input.heartbeatAtMs ?? null, input.closedAtMs ?? null, input.provenanceJson ?? "{}",
      ],
    );
    return true;
  }

  listPricedFacts(
    tx: StorageTransaction,
    generation?: { algoVersion?: string; normVersion?: string },
  ): PricedFact[] {
    // Era-aware display: every stored generation row stays forever.
    // Per revision we pick the representative of the generation that
    // first priced it at the best available basis quality
    // (at_time > retroactive_estimate > other), except when the best
    // available quality is retroactive-only, where the latest
    // generation wins (bootstrap estimates are superseded by better
    // estimates). Completeness is secondary to basis at both stages
    // (basis-primary composite rank): full beats partial only within
    // equal basis quality. Stamps travel with the fact so generations
    // can be compared explicitly instead of silently replacing history.
    const rawRows = this.all(
      tx,
      `SELECT r.revision_id, r.device_id, r.message_id, r.provider_id, r.model_id, r.time_created,
              c.rowid AS cost_rowid, c.exact_scaled_usd, c.snapshot_id, c.pricing_basis,
              c.plan_version_id, c.algo_version, c.norm_version, c.priced_at, c.lines_json,
              c.fact_id, c.supersedes_fact_id
       FROM msg_cost c JOIN src_message_revision r ON r.revision_id = c.revision_id
       WHERE 1 = 1
         -- NOTE: superseded facts are filtered in JS from one set
         -- (supersededFactIds), not by a correlated scan per row.
         -- NOTE: revoked (deleted-in-source) revisions intentionally
         -- REMAIN in quota facts: the provider already billed them;
         -- revocation marks active-content divergence, not spend.
         AND NOT EXISTS (
           -- Fork guard: pre-fork copies inside a forked session are
           -- history duplicates, not new spend (upstream stats agree).
           SELECT 1 FROM src_session s
           WHERE s.device_id = r.device_id AND s.id = r.session_id
             AND s.fork_session_id IS NOT NULL AND r.time_created < s.time_created)
         AND NOT EXISTS (
           -- Latest revision per (device, message) only: a message
           -- ingested mid-stream may have several priced revisions,
           -- and counting all of them would double-count its usage.
           SELECT 1 FROM src_message_revision newer
           WHERE newer.device_id = r.device_id AND newer.message_id = r.message_id
             AND newer.rowid > r.rowid)
       ORDER BY r.time_created ASC, c.priced_at ASC, c.rowid ASC`,
      [],
    );
    type CostRow = (typeof rawRows)[number] & {
      parsedCompleteness: "full" | "partial";
      parsedUnknownLines: readonly UnknownTokenLine[];
    };
    const superseded = this.supersededFactIds(tx);
    const rows: CostRow[] = rawRows
      .filter((row) => !superseded.has(String(row["fact_id"])))
      .map((row) => {
      const parsed = this.classifyCostRow(
        row["lines_json"],
        String(row["algo_version"] ?? ""),
        BigInt(String(row["exact_scaled_usd"] ?? "0")),
      );
      return {
        ...row,
        parsedCompleteness: parsed.completeness,
        parsedUnknownLines: parsed.unknownLines,
      } as unknown as CostRow;
    });
    const basisRank = (basis: string): number =>
      basis === "at_time" ? 0 : basis === "retroactive_estimate" ? 1 : 2;
    const completenessRank = (row: CostRow): number => (row.parsedCompleteness === "full" ? 0 : 1);
    const byRevision = new Map<string, CostRow[]>();
    for (const row of rows) {
      const key = String(row["revision_id"]);
      const group = byRevision.get(key) ?? [];
      group.push(row);
      byRevision.set(key, group);
    }
    const facts: PricedFact[] = [];
    for (const group of byRevision.values()) {
      const filtered =
        generation === undefined
          ? group
          : group.filter(
              (r) =>
                (generation.algoVersion === undefined ||
                  String(r["algo_version"]) === generation.algoVersion) &&
                (generation.normVersion === undefined ||
                  String(r["norm_version"]) === generation.normVersion),
            );
      if (filtered.length === 0) continue;
      const generations = new Map<string, { firstPricedAt: number; rows: CostRow[] }>();
      for (const row of filtered) {
        const genKey = `${String(row["algo_version"])}|${String(row["norm_version"])}`;
        const gen = generations.get(genKey) ?? { firstPricedAt: Number.MAX_SAFE_INTEGER, rows: [] };
        gen.firstPricedAt = Math.min(gen.firstPricedAt, Number(row["priced_at"] ?? 0));
        gen.rows.push(row);
        generations.set(genKey, gen);
      }
      const representatives = [...generations.values()].map((gen) => {
        const sorted = [...gen.rows].sort(
          (a, b) =>
            basisRank(String(a["pricing_basis"])) - basisRank(String(b["pricing_basis"])) ||
            completenessRank(a) - completenessRank(b) ||
            Number(b["priced_at"] ?? 0) - Number(a["priced_at"] ?? 0) ||
            Number(b["cost_rowid"] ?? 0) - Number(a["cost_rowid"] ?? 0),
        );
        return { firstPricedAt: gen.firstPricedAt, row: sorted[0] as CostRow };
      });
      const bestRank = Math.min(
        ...representatives.map((rep) => basisRank(String(rep.row["pricing_basis"]))),
      );
      const candidates = representatives.filter(
        (rep) => basisRank(String(rep.row["pricing_basis"])) === bestRank,
      );
      candidates.sort((a, b) =>
        completenessRank(a.row) - completenessRank(b.row) ||
        (bestRank === 1
          ? b.firstPricedAt - a.firstPricedAt ||
            Number(b.row["priced_at"] ?? 0) - Number(a.row["priced_at"] ?? 0)
          : a.firstPricedAt - b.firstPricedAt ||
            Number(b.row["priced_at"] ?? 0) - Number(a.row["priced_at"] ?? 0)),
      );
      const r = candidates[0]?.row as CostRow;
      const baseFact = {
        revisionId: String(r["revision_id"]) as EntityId,
        ...(r["fact_id"] != null && String(r["fact_id"]) !== ""
          ? { factId: String(r["fact_id"]) } : {}),
        deviceId: asDeviceId(String(r["device_id"])),
        messageId: String(r["message_id"]),
        ...(r["provider_id"] != null ? { providerId: String(r["provider_id"]) } : {}),
        ...(r["model_id"] != null ? { modelId: String(r["model_id"]) } : {}),
        timestampMs: Number(r["time_created"]),
        ...(r["snapshot_id"] != null && r["snapshot_id"] !== ""
          ? { snapshotId: String(r["snapshot_id"]) as EntityId }
          : {}),
        pricingBasis: String(r["pricing_basis"] ?? "at_time"),
        algoVersion: String(r["algo_version"] ?? ""),
        normVersion: String(r["norm_version"] ?? ""),
        ...(r["plan_version_id"] != null && r["plan_version_id"] !== ""
          ? { planVersionId: String(r["plan_version_id"]) as EntityId }
          : {}),
      };
      const exact = BigInt(String(r["exact_scaled_usd"] ?? "0"));
      if (r.parsedCompleteness === "partial") {
        facts.push({
          ...baseFact,
          completeness: "partial",
          knownExactScaledUsd: exact,
          unknownLines: r.parsedUnknownLines,
        });
      } else {
        facts.push({
          ...baseFact,
          completeness: "full",
          exactScaledUsd: exact,
          unknownLines: [],
        });
      }
    }
    return facts;
  }

  generationBreakdown(
    tx: StorageTransaction,
  ): Array<{
    algoVersion: string;
    normVersion: string;
    rows: number;
    revisions: number;
    firstPricedAtMs: number;
    lastPricedAtMs: number;
    fullRows: number;
    partialRows: number;
    partialRevisions: number;
  }> {
    const rows = this.all(
      tx,
      `SELECT algo_version, norm_version, revision_id, priced_at, lines_json, exact_scaled_usd
       FROM msg_cost ORDER BY algo_version, norm_version`,
      [],
    );
    interface Acc {
      algoVersion: string;
      normVersion: string;
      rows: number;
      revisions: Set<string>;
      firstPricedAtMs: number;
      lastPricedAtMs: number;
      fullRows: number;
      partialRows: number;
      partialRevisionSet: Set<string>;
    }
    const groups = new Map<string, Acc>();
    for (const row of rows) {
      const algoVersion = String(row["algo_version"]);
      const normVersion = String(row["norm_version"]);
      const key = `${algoVersion}\u0000${normVersion}`;
      const pricedAt = Number(row["priced_at"] ?? 0);
      const acc =
        groups.get(key) ??
        ({
          algoVersion,
          normVersion,
          rows: 0,
          revisions: new Set<string>(),
          firstPricedAtMs: Number.POSITIVE_INFINITY,
          lastPricedAtMs: Number.NEGATIVE_INFINITY,
          fullRows: 0,
          partialRows: 0,
          partialRevisionSet: new Set<string>(),
        } satisfies Acc);
      acc.rows++;
      acc.revisions.add(String(row["revision_id"]));
      acc.firstPricedAtMs = Math.min(acc.firstPricedAtMs, pricedAt);
      acc.lastPricedAtMs = Math.max(acc.lastPricedAtMs, pricedAt);
      const parsed = this.classifyCostRow(
        row["lines_json"],
        algoVersion,
        BigInt(String(row["exact_scaled_usd"] ?? "0")),
      );
      if (parsed.completeness === "partial") {
        acc.partialRows++;
        acc.partialRevisionSet.add(String(row["revision_id"]));
      } else {
        acc.fullRows++;
      }
      groups.set(key, acc);
    }
    return [...groups.values()]
      .sort((a, b) => a.algoVersion.localeCompare(b.algoVersion) || a.normVersion.localeCompare(b.normVersion))
      .map((g) => ({
        algoVersion: g.algoVersion,
        normVersion: g.normVersion,
        rows: g.rows,
        revisions: g.revisions.size,
        firstPricedAtMs: g.firstPricedAtMs === Number.POSITIVE_INFINITY ? 0 : g.firstPricedAtMs,
        lastPricedAtMs: g.lastPricedAtMs === Number.NEGATIVE_INFINITY ? 0 : g.lastPricedAtMs,
        fullRows: g.fullRows,
        partialRows: g.partialRows,
        partialRevisions: g.partialRevisionSet.size,
      }));
  }

  getMetaValue(tx: StorageTransaction, key: string): string | undefined {
    const row = this.one(tx, "SELECT value FROM meta WHERE key = ?", [key]);
    return row === undefined ? undefined : String(row["value"]);
  }

  setMetaValue(tx: StorageTransaction, key: string, value: string): void {
    tx.execute(
      `INSERT INTO meta(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  reconcileUserMessages(
    tx: StorageTransaction,
    deviceId: DeviceId,
    rows: readonly UserMessageFactInput[],
  ): { upserted: number; deleted: number } {
    const keep = new Set(rows.map((r) => r.messageId));
    const existing = this.all(
      tx,
      "SELECT message_id FROM src_user_message WHERE device_id = ?",
      [deviceId],
    ).map((r) => String(r["message_id"]));
    const stale = existing.filter((id) => !keep.has(id));
    let deleted = 0;
    const CHUNK = 500;
    for (let i = 0; i < stale.length; i += CHUNK) {
      const slice = stale.slice(i, i + CHUNK);
      const res = tx.execute(
        `DELETE FROM src_user_message WHERE device_id = ? AND message_id IN (${slice.map(() => "?").join(", ")})`,
        [deviceId, ...slice],
      );
      deleted += Number(res.changes);
    }
    for (const row of rows) {
      tx.execute(
        `INSERT INTO src_user_message(
           device_id, message_id, session_id, seq, time_created, time_updated,
           text_hash, word_count, char_len, rework_marker, stop_continuation,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id, message_id) DO UPDATE SET
           session_id = excluded.session_id, seq = excluded.seq,
           time_created = excluded.time_created, time_updated = excluded.time_updated,
           text_hash = excluded.text_hash, word_count = excluded.word_count,
           char_len = excluded.char_len, rework_marker = excluded.rework_marker,
           stop_continuation = excluded.stop_continuation, updated_at = excluded.updated_at`,
        [
          row.deviceId, row.messageId, row.sessionId, row.seq,
          row.timeCreatedMs, row.timeUpdatedMs, row.textHash, row.wordCount,
          row.charLen, row.reworkMarker ? 1 : 0, row.stopContinuation ? 1 : 0,
          Date.now(), Date.now(),
        ],
      );
    }
    return { upserted: rows.length, deleted };
  }

  deleteAutomaticOutcomes(
    tx: StorageTransaction,
    deviceId: DeviceId,
    messageIds: readonly string[],
  ): number {
    if (messageIds.length === 0) return 0;
    tx.execute(
      "CREATE TEMP TABLE IF NOT EXISTS auto_signal_keys(message_id TEXT NOT NULL)",
    );
    tx.execute("DELETE FROM auto_signal_keys");
    try {
      const CHUNK = 500;
      for (let i = 0; i < messageIds.length; i += CHUNK) {
        const slice = messageIds.slice(i, i + CHUNK);
        tx.execute(
          `INSERT INTO auto_signal_keys(message_id) VALUES ${slice.map(() => "(?)").join(", ")}`,
          [...slice],
        );
      }
      const res = tx.execute(
        `DELETE FROM model_outcome
         WHERE source = 'automatic' AND device_id = ?
           AND message_id IN (SELECT message_id FROM auto_signal_keys)`,
        [deviceId],
      );
      return Number(res.changes);
    } finally {
      tx.execute("DROP TABLE IF EXISTS auto_signal_keys");
    }
  }

  listUserMessages(
    tx: StorageTransaction,
    deviceId: DeviceId,
  ): UserMessageFact[] {
    const rows = this.all(
      tx,
      `SELECT u.message_id, u.session_id, u.seq, u.time_created, u.time_updated,
              u.text_hash, u.word_count, u.char_len, u.rework_marker, u.stop_continuation,
              CASE WHEN s.fork_session_id IS NOT NULL AND u.time_created < s.time_created
                   THEN 1 ELSE 0 END AS pre_fork
       FROM src_user_message u
       LEFT JOIN src_session s ON s.device_id = u.device_id AND s.id = u.session_id
       WHERE u.device_id = ?
       ORDER BY u.session_id ASC, u.seq ASC, u.time_created ASC, u.message_id ASC`,
      [deviceId],
    );
    return rows.map((r) => ({
      deviceId,
      messageId: String(r["message_id"]),
      sessionId: String(r["session_id"]),
      seq: Number(r["seq"]),
      timeCreatedMs: Number(r["time_created"]),
      timeUpdatedMs: Number(r["time_updated"]),
      textHash: String(r["text_hash"]),
      wordCount: Number(r["word_count"]),
      charLen: Number(r["char_len"]),
      reworkMarker: Number(r["rework_marker"]) !== 0,
      stopContinuation: Number(r["stop_continuation"]) !== 0,
      preForkCopy: Number(r["pre_fork"]) !== 0,
    }));
  }

  listAssistantMessagesForSignals(
    tx: StorageTransaction,
    deviceId: DeviceId,
  ): AssistantSignalFact[] {
    const rows = this.all(
      tx,
      `SELECT r.message_id, r.session_id, r.source_type, r.revoked_at,
              r.seq, r.time_created, r.provider_id, r.model_id, r.variant,
              CASE WHEN s.fork_session_id IS NOT NULL AND r.time_created < s.time_created
                   THEN 1 ELSE 0 END AS pre_fork
       FROM (
         SELECT r.*, ROW_NUMBER() OVER (
           PARTITION BY r.device_id, r.message_id ORDER BY r.rowid DESC) AS rn
         FROM src_message_revision r
         WHERE r.device_id = ? AND r.source_type IN ('assistant', 'compaction')
       ) r
       LEFT JOIN src_session s ON s.device_id = ? AND s.id = r.session_id
       WHERE r.rn = 1
       ORDER BY r.session_id ASC, r.seq ASC, r.time_created ASC, r.message_id ASC`,
      [deviceId, deviceId],
    );
    return rows.map((r) => ({
      messageId: String(r["message_id"]),
      sessionId: String(r["session_id"]),
      sourceType: String(r["source_type"]),
      revoked: r["revoked_at"] != null,
      seq: Number(r["seq"]),
      timeCreatedMs: Number(r["time_created"]),
      ...(r["provider_id"] != null ? { providerId: String(r["provider_id"]) } : {}),
      ...(r["model_id"] != null ? { modelId: String(r["model_id"]) } : {}),
      ...(r["variant"] != null ? { variant: String(r["variant"]) } : {}),
      preForkCopy: Number(r["pre_fork"]) !== 0,
    }));
  }

  listTokenCountsByRevision(
    tx: StorageTransaction,
    revisionIds: readonly string[],
  ): Array<{
    readonly revisionId: string;
    readonly normVersion: string;
    readonly kind: string;
    readonly unit: string;
    readonly count: bigint;
  }> {
    const out: Array<{
      revisionId: string; normVersion: string; kind: string; unit: string; count: bigint;
    }> = [];
    const CHUNK = 500;
    for (let i = 0; i < revisionIds.length; i += CHUNK) {
      const chunk = revisionIds.slice(i, i + CHUNK);
      if (chunk.length === 0) continue;
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.all(
        tx,
        `SELECT revision_id, norm_version, kind, unit, count FROM token_count
         WHERE revision_id IN (${placeholders})`,
        [...chunk],
      );
      for (const r of rows) {
        out.push({
          revisionId: String(r["revision_id"]),
          normVersion: String(r["norm_version"]),
          kind: String(r["kind"]),
          unit: String(r["unit"]),
          count: BigInt(String(r["count"] ?? "0")),
        });
      }
    }
    return out;
  }

  integrityReport(tx: StorageTransaction): {
    integrityOk: boolean;
    foreignKeyViolations: number;
  } {
    const integrityRows = this.all(tx, "PRAGMA integrity_check");
    const integrityOk =
      integrityRows.length === 1 &&
      String(Object.values(integrityRows[0] as Record<string, unknown>)[0]) === "ok";
    const fkRows = this.all(tx, "PRAGMA foreign_key_check");
    return { integrityOk, foreignKeyViolations: fkRows.length };
  }

  countStaleSnapshots(tx: StorageTransaction, cutoffMs: number): number {
    const row = this.one(
      tx,
      `SELECT COUNT(*) AS c FROM price_snapshot p
       WHERE COALESCE(last_seen_at, fetched_at) < ?
         AND NOT EXISTS (SELECT 1 FROM meta m WHERE m.key = 'snapshot_archive:' || p.id)`,
      [cutoffMs],
    );
    return Number(row?.["c"] ?? 0);
  }

  deleteAllData(tx: StorageTransaction): Record<string, number> {
    const order = [
      "interpretation", "boundary_evidence", "rule_assertion", "launch",
      "observation", "payload_blob",
      "src_user_message", "token_count", "revision_norm", "pricing_attempt", "msg_cost",
      "residual_window", "residual_observation", "decision_journal",
      "plan_version", "peak_multiplier", "model_privacy", "go_monthly_usage",
      "model_alias", "price_rate", "plan", "price_snapshot", "model_outcome",
      "src_message_revision", "src_session", "ingest_state",
    ];
    const counts: Record<string, number> = {};
    for (const table of order) {
      const res = tx.execute(`DELETE FROM ${table}`);
      counts[table] = Number(res.changes);
    }
    // Signal cursors/markers/secret must not survive a wipe: a stale
    // user cursor would skip re-ingestion, and a stale computed-at
    // marker would keep reporting autoSignals=collected on empty data.
    tx.execute(
      "DELETE FROM meta WHERE key IN ('user_cursor_rowid', 'user_cursor_source', 'auto_signals_computed_at', 'signal_hmac_secret')",
    );
    tx.execute(
      `DELETE FROM meta WHERE key LIKE 'observer_attempt:%'
         OR key LIKE 'observer_lease%' OR key = 'observer_fence'`,
    );
    tx.execute("DELETE FROM meta WHERE key LIKE 'snapshot\\_archive:%' ESCAPE '\\'");
    return counts;
  }

  backupTo(path: string): void {
    const escaped = path.replaceAll("'", "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  // ---- Observer write port (Phase iv): typed, append-only ----

  appendLaunch(tx: StorageTransaction, launch: ObserverLaunch): string {
    // The local device is what makes launch authority comparable with
    // the facts' device later; it comes from the sidecar's own meta.
    const deviceId = this.deviceId(tx);
    this.insertLaunch(tx, {
      id: launch.launchId,
      ...(deviceId !== undefined ? { deviceId } : {}),
      runId: launch.runId,
      // The validated anchor is persisted (not replaced by "setup").
      anchor: launch.anchor,
      source: launch.source,
      launchedAtMs: launch.atMs,
      // Server setup is server lifecycle only: it never declares a
      // client launch, so it stays uncovered rather than "started".
      refreshStatus: launch.source === "client" ? "started" : "uncovered",
    });
    return launch.launchId;
  }

  heartbeat(tx: StorageTransaction, launchId: string, atMs: number): void {
    // A heartbeat proves the window is alive, NOT that the startup refresh
    // completed. Promoting refresh_status here would also rewrite what a
    // past as-of report sees. Only an explicit refresh completion may
    // confirm it.
    const res = tx.execute(
      `UPDATE launch SET heartbeat_at = ?
       WHERE id = ? AND (heartbeat_at IS NULL OR heartbeat_at < ?)`,
      [atMs, launchId, atMs],
    );
    if (Number(res.changes) === 0) {
      const exists = this.one(tx, "SELECT id FROM launch WHERE id = ?", [launchId]);
      if (exists !== undefined) throw new Error(`observer: heartbeat for ${launchId} is not newer`);
    }
  }

  appendObservation(tx: StorageTransaction, observation: ObserverObservation): string {
    const result = this.insertObservation(tx, {
      id: observation.observationId,
      kind: observation.kind,
      sourceKind: observation.sourceKind,
      sourceUrl: observation.sourceUrl,
      observedAtMs: observation.observedAtMs,
      acceptedAtMs: Date.now(),
      ...(observation.httpStatus !== undefined ? { httpStatus: observation.httpStatus } : {}),
      ...(observation.contentHash !== undefined ? { contentHash: observation.contentHash } : {}),
      status: observation.status,
      ...(observation.provenance !== undefined
        ? { provenanceJson: JSON.stringify(observation.provenance) }
        : {}),
    });
    return result.inserted ? observation.observationId : "";
  }

  appendSessionEvent(tx: StorageTransaction, event: ObserverSessionEvent): string {
    // Structural allowlist evidence only, stored as a boundary-evidence
    // record: never a claimed price or a boundary on its own.
    const id = `event:${event.kind}:${event.timeCreatedMs}:${event.timeUpdatedMs}`;
    this.insertBoundaryEvidence(tx, {
      id,
      category: "session-event",
      observedBeforeMs: event.timeCreatedMs,
      observedAfterMs: event.completedAtMs ?? event.timeUpdatedMs,
      method: "event",
      evidenceJson: JSON.stringify(event),
      recordedAtMs: Date.now(),
    });
    return id;
  }

  closeLaunch(
    tx: StorageTransaction,
    launchId: string,
    atMs: number,
    state: "closed" | "interrupted",
  ): void {
    // Close keeps the refresh confirmation: only an interrupted run
    // replaces it, a normal close just records the end.
    tx.execute(
      `UPDATE launch SET closed_at = ?,
         refresh_status = CASE WHEN ? = 'interrupted' THEN 'interrupted' ELSE refresh_status END
       WHERE id = ? AND closed_at IS NULL`,
      [atMs, state, launchId],
    );
  }

  observerLease(
    tx: StorageTransaction,
    input: { readonly owner: string; readonly nowMs: number; readonly ttlMs: number },
  ): { readonly fence: number } | undefined {
    const currentOwner = this.getMetaValue(tx, "observer_lease_owner");
    const untilMs = Number(this.getMetaValue(tx, "observer_lease_until") ?? 0);
    // One owner per sidecar: a live different owner blocks us.
    if (untilMs > input.nowMs && currentOwner !== undefined && currentOwner !== input.owner) {
      return undefined;
    }
    let fence = Number(this.getMetaValue(tx, "observer_fence") ?? 0);
    // New ownership includes an expired lease re-acquired by the same
    // owner: attempts from before the pause must not keep the old fence.
    if (currentOwner !== input.owner || untilMs <= input.nowMs) {
      fence += 1;
      this.setMetaValue(tx, "observer_fence", String(fence));
    }
    this.setMetaValue(tx, "observer_lease_owner", input.owner);
    this.setMetaValue(tx, "observer_lease_until", String(input.nowMs + input.ttlMs));
    return { fence };
  }

  observerCommitAttempt(
    tx: StorageTransaction,
    input: {
      readonly attemptId: string;
      readonly fence: number;
      readonly nowMs: number;
      readonly state: string;
    },
  ): void {
    const currentFence = Number(this.getMetaValue(tx, "observer_fence") ?? 0);
    const untilMs = Number(this.getMetaValue(tx, "observer_lease_until") ?? 0);
    // Re-checked at publish time: a stale owner never commits.
    if (input.fence !== currentFence || untilMs < input.nowMs) {
      throw new Error("observer: stale fence or expired lease");
    }
    const key = `observer_attempt:${input.attemptId}`;
    const previousRaw = this.getMetaValue(tx, key);
    if (previousRaw !== undefined) {
      try {
        const previous = JSON.parse(previousRaw) as { state?: string };
        // Terminal attempts are immutable: a repeated attempt id is
        // reported as a failed repeat, never silently recommitted.
        if (previous.state === "committed") {
          throw new Error(`observer: attempt ${input.attemptId} already committed`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes("already committed")) throw err;
        throw new Error(`observer: corrupt attempt record ${input.attemptId}`);
      }
    }
    this.setMetaValue(
      tx,
      key,
      JSON.stringify({ state: input.state, atMs: input.nowMs, fence: input.fence }),
    );
    // Bounded bookkeeping: committed attempt markers are terminal and
    // never read again, so keep only the newest 256. In-progress markers
    // are never pruned: recovery still needs them.
    const committed: Array<{ key: string; atMs: number }> = [];
    for (const row of this.all(tx, "SELECT key, value FROM meta WHERE key LIKE 'observer_attempt:%'")) {
      try {
        const parsed = JSON.parse(String(row["value"])) as { state?: string; atMs?: number };
        if (parsed.state === "committed") {
          committed.push({ key: String(row["key"]), atMs: Number(parsed.atMs ?? 0) });
        }
      } catch {
        // A corrupt marker is not ours to prune.
      }
    }
    committed.sort((a, b) => b.atMs - a.atMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const old of committed.slice(256)) {
      tx.execute("DELETE FROM meta WHERE key = ?", [old.key]);
    }
  }

  observerInterruptedAttempts(
    tx: StorageTransaction,
    olderThanMs: number,
  ): readonly string[] {
    const rows = this.all(
      tx,
      "SELECT key, value FROM meta WHERE key LIKE 'observer_attempt:%'",
    );
    const out: string[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row["value"])) as { state?: string; atMs?: number };
        if (parsed.state === "in_progress" && Number(parsed.atMs ?? 0) < olderThanMs) {
          out.push(String(row["key"]).slice("observer_attempt:".length));
        }
      } catch {
        // Corrupt attempt marker: not an attempt we can recover.
      }
    }
    return out.sort();
  }

  tariffReportInputs(
    tx: StorageTransaction,
    revisionId: string,
    asOfMs = Number.MAX_SAFE_INTEGER,
  ) {
    const factRows = this.all(
      tx,
      `SELECT fact_id, revision_id, pricing_basis, priced_at, accepted_at, supersedes_fact_id,
              lines_json, exact_scaled_usd, algo_version,
              (SELECT MIN(pa.attempted_at) FROM pricing_attempt pa
                WHERE pa.supersedes_fact_id = msg_cost.fact_id) AS retracted_at
       FROM msg_cost WHERE revision_id = ? ORDER BY rowid ASC`,
      [revisionId],
    );
    const facts = factRows.map((r) => {
      const parsed = this.classifyCostRow(
        r["lines_json"],
        String(r["algo_version"] ?? ""),
        BigInt(String(r["exact_scaled_usd"] ?? "0")),
      );
      const recordedAtMs = Number(r["priced_at"] ?? 0);
      const acceptedRaw = Number(r["accepted_at"] ?? 0);
      return {
        factId: String(r["fact_id"]),
        revisionId: String(r["revision_id"]),
        basis: String(r["pricing_basis"] ?? "at_time"),
        recordedAtMs,
        acceptedAtMs: acceptedRaw === 0 && r["fact_id"] === "" ? recordedAtMs : acceptedRaw,
        ...(r["retracted_at"] != null ? { retractedAtMs: Number(r["retracted_at"]) } : {}),
        ...(r["supersedes_fact_id"] != null
          ? { supersedesId: String(r["supersedes_fact_id"]) }
          : {}),
        completeness: parsed.completeness,
      };
    });
    const revision = this.one(
      tx,
      "SELECT device_id, provider_id, model_id FROM src_message_revision WHERE revision_id = ?",
      [revisionId],
    );
    const ALLOWED_SCOPE_KEYS = new Set([
      "provider", "providerId", "provider_id",
      "model", "modelId", "model_id",
      "device", "deviceId", "device_id",
    ]);
    const scopeMatches = (scopeJson: unknown): boolean => {
      let scope: unknown;
      try {
        scope = JSON.parse(String(scopeJson ?? "{}"));
      } catch {
        return false;
      }
      if (scope === null || typeof scope !== "object" || Array.isArray(scope)) return false;
      const s = scope as Record<string, unknown>;
      for (const [key, expected] of Object.entries(s)) {
        if (!ALLOWED_SCOPE_KEYS.has(key)) {
          // Unknown scope restriction: never broaden it to global evidence.
          return false;
        }
        if (typeof expected !== "string") return false;
      }
      const check = (keys: readonly string[], actual: unknown): boolean => {
        for (const key of keys) {
          const expected = s[key];
          if (expected !== undefined && String(expected) !== String(actual ?? "")) return false;
        }
        return true;
      };
      return (
        check(["provider", "providerId", "provider_id"], revision?.["provider_id"]) &&
        check(["model", "modelId", "model_id"], revision?.["model_id"]) &&
        check(["device", "deviceId", "device_id"], revision?.["device_id"])
      );
    };
    const boundary = this.all(
      tx,
      `SELECT category, scope_json, observed_before, observed_after, claimed_effective_at,
              estimated_effective_at, method, evidence_json
       FROM boundary_evidence WHERE recorded_at <= ? ORDER BY recorded_at ASC, id ASC`,
      [asOfMs],
    ).filter((r) => scopeMatches(r["scope_json"])).map((r) => {
      let metadata: Record<string, unknown> = {};
      let legacyReferences: unknown[] = [];
      try {
        const parsed: unknown = JSON.parse(String(r["evidence_json"] ?? "[]"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
        else if (Array.isArray(parsed)) legacyReferences = parsed;
      } catch { /* malformed metadata is not evidence */ }
      const references = Array.isArray(metadata["observationIds"]) ? metadata["observationIds"] : legacyReferences;
      const observationIds = references.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200);
      const clockQualities = observationIds.map((id) => {
        const observation = this.one(tx, "SELECT provenance_json FROM observation WHERE id = ? AND accepted_at <= ?", [id, asOfMs]);
        try {
          const provenance = JSON.parse(String(observation?.["provenance_json"] ?? "{}")) as Record<string, unknown>;
          return typeof provenance["clockQuality"] === "string" ? provenance["clockQuality"] : "unknown";
        } catch { return "unknown"; }
      });
      if (observationIds.length !== references.length) clockQualities.push("unknown");
      if (metadata["observationIds"] !== undefined && !Array.isArray(metadata["observationIds"])) clockQualities.push("unknown");
      return {
      category: String(r["category"]),
      ...(r["observed_before"] != null ? { observedBeforeMs: Number(r["observed_before"]) } : {}),
      ...(r["observed_after"] != null ? { observedAfterMs: Number(r["observed_after"]) } : {}),
      ...(r["claimed_effective_at"] != null
        ? { claimedEffectiveAtMs: Number(r["claimed_effective_at"]) }
        : {}),
      ...(r["estimated_effective_at"] != null
        ? { estimatedEffectiveAtMs: Number(r["estimated_effective_at"]) }
        : {}),
      method: String(r["method"]),
      ...(typeof metadata["effectiveDate"] === "string" ? { claimedEffectiveDate: metadata["effectiveDate"] } : {}),
      clockQualities,
    };
    });
    // An unattributed launch cannot establish authority for this revision.
    const launchColumns = "SELECT launched_at, source, refresh_status FROM launch";
    const launchRow = revision?.["device_id"] != null
      ? this.one(
          tx,
          `${launchColumns} WHERE device_id = ? AND launched_at <= ?
           ORDER BY launched_at DESC, id DESC LIMIT 1`,
          [String(revision["device_id"]), asOfMs],
        )
      : undefined;
    const launch =
      launchRow === undefined
        ? undefined
        : {
            atMs: Number(launchRow["launched_at"]),
            // Launch authority: only a client-part setup/launcher.
            covered: String(launchRow["source"]) === "client",
            // "started" only says a refresh began; it does not confirm
            // that the launch-anchored refresh completed.
            refreshConfirmed: ["confirmed", "completed"].includes(
              String(launchRow["refresh_status"]),
            ),
          };
    return { facts, boundary, ...(launch !== undefined ? { launch } : {}) };
  }

  insertDecisionEvent(tx: StorageTransaction, event: DecisionEventInput): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO decision_journal(
         id, shown_at, provider_id, model_id, variant, task_class, recommendation_json, reaction, source, reason,
         device_id, message_id, session_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.id, event.shownAtMs, event.providerId ?? null, event.modelId ?? null,
        event.variant ?? null, event.taskClass ?? null, event.recommendationJson,
        event.reaction ?? null, event.source, event.reason ?? null,
        event.deviceId ?? null, event.messageId ?? null, event.sessionId ?? null,
      ],
    );
    return Number(res.changes) > 0;
  }

  listDecisionEvents(tx: StorageTransaction, limit: number): StoredDecisionEvent[] {
    const rows = this.all(
      tx,
      `SELECT id, shown_at, provider_id, model_id, variant, task_class,
              recommendation_json, reaction, source, reason, device_id, message_id, session_id
       FROM decision_journal ORDER BY shown_at DESC, id DESC LIMIT ?`,
      [limit],
    );
    return rows.map((r) => ({
      id: String(r["id"]) as EntityId,
      shownAtMs: Number(r["shown_at"]),
      ...(r["device_id"] != null
        ? { deviceId: asDeviceId(String(r["device_id"])) }
        : {}),
      ...(r["message_id"] != null ? { messageId: String(r["message_id"]) } : {}),
      ...(r["session_id"] != null ? { sessionId: String(r["session_id"]) } : {}),
      ...(r["provider_id"] != null ? { providerId: String(r["provider_id"]) } : {}),
      ...(r["model_id"] != null ? { modelId: String(r["model_id"]) } : {}),
      ...(r["variant"] != null ? { variant: String(r["variant"]) } : {}),
      ...(r["task_class"] != null ? { taskClass: String(r["task_class"]) } : {}),
      recommendationJson: String(r["recommendation_json"]),
      ...(r["reaction"] != null ? { reaction: String(r["reaction"]) } : {}),
      source: String(r["source"]) === "automatic" ? "automatic" : "manual",
      ...(r["reason"] != null ? { reason: String(r["reason"]) } : {}),
    }));
  }

  recordOutcome(tx: StorageTransaction, outcome: OutcomeInput): boolean {
    const res = tx.execute(
      `INSERT OR IGNORE INTO model_outcome(
         id, recorded_at, device_id, message_id, session_id, decision_id, provider_id, model_id,
         variant, task_class, verdict, source, signal, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        outcome.id, outcome.recordedAtMs, outcome.deviceId ?? "",
        outcome.messageId ?? null, outcome.sessionId ?? null,
        outcome.decisionId ?? null,
        outcome.providerId, outcome.modelId, outcome.variant ?? null,
        outcome.taskClass ?? null, outcome.verdict, outcome.source,
        outcome.signal ?? "manual_mark", outcome.reason ?? null,
      ],
    );
    return Number(res.changes) > 0;
  }

  listOutcomes(tx: StorageTransaction, limit: number): StoredOutcome[] {
    const rows = this.all(
      tx,
      `SELECT id, recorded_at, device_id, message_id, session_id, decision_id, provider_id, model_id,
              variant, task_class, verdict, source, signal, reason
       FROM model_outcome ORDER BY recorded_at DESC, id DESC LIMIT ?`,
      [limit],
    );
    return rows.map((r) => ({
      id: String(r["id"]) as EntityId,
      recordedAtMs: Number(r["recorded_at"]),
      ...(r["device_id"] != null && String(r["device_id"]) !== ""
        ? { deviceId: asDeviceId(String(r["device_id"])) }
        : {}),
      ...(r["message_id"] != null ? { messageId: String(r["message_id"]) } : {}),
      ...(r["session_id"] != null ? { sessionId: String(r["session_id"]) } : {}),
      ...(r["decision_id"] != null ? { decisionId: String(r["decision_id"]) } : {}),
      providerId: String(r["provider_id"]),
      modelId: String(r["model_id"]),
      ...(r["variant"] != null ? { variant: String(r["variant"]) } : {}),
      ...(r["task_class"] != null ? { taskClass: String(r["task_class"]) } : {}),
      verdict: String(r["verdict"]) === "failure" ? "failure" : "success",
      source: String(r["source"]) === "automatic" ? "automatic" : "manual",
      signal: String(r["signal"] ?? "manual_mark"),
      ...(r["reason"] != null ? { reason: String(r["reason"]) } : {}),
    }));
  }

  exportTables(tx: StorageTransaction): Record<string, unknown[]> {
    // Sanitized, self-contained export surface: raw message payloads,
    // session titles/directories and machine-local ingest state never
    // leave the local database; revision identity rows are included
    // (without raw_data) so token_count/msg_cost references resolve.
    const out: Record<string, unknown[]> = {
      meta: this.all(tx, "SELECT key, value FROM meta WHERE key = 'layout'"),
      // Sanitized session identity only (no title/directory): needed
      // so the fork guard keeps working after import on another device.
      src_session: this.all(
        tx,
        `SELECT device_id, id, project_id, parent_id, fork_session_id, fork_boundary,
                time_created, time_updated
         FROM src_session ORDER BY device_id, id`,
      ),
      src_message_revision: this.all(
        tx,
        `SELECT revision_id, device_id, message_id, src_rowid, session_id, source_type,
                seq, time_created, time_updated, provider_id, model_id, variant,
                stored_cost_text, raw_hash, created_at, revoked_at
         FROM src_message_revision ORDER BY revision_id`,
      ),
    };
    const tables = [
      "price_snapshot", "price_rate", "model_alias", "go_monthly_usage",
      "peak_multiplier", "model_privacy", "plan", "plan_version", "revision_norm",
      "token_count", "msg_cost", "pricing_attempt",
      "residual_observation", "residual_window", "decision_journal", "model_outcome",
      "payload_blob", "observation", "interpretation", "rule_assertion",
      "boundary_evidence", "launch",
    ];
    for (const table of tables) {
      out[table] = this.all(tx, `SELECT * FROM ${table}`);
    }
    // Free-text reasons/linkage are local-only: blank them in exports
    // (they can carry secrets pasted by hand); structured ids stay.
    if (Array.isArray(out["model_outcome"])) {
      out["model_outcome"] = (out["model_outcome"] as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        ...("reason" in row ? { reason: "" } : {}),
        reaction: "",
        ...("task_class" in row
          ? {
              task_class:
                typeof row["task_class"] === "string" &&
                EXPORT_TASK_CLASS_RE.test(row["task_class"])
                  ? row["task_class"]
                  : "",
            }
          : {}),
      }));
    }
    if (Array.isArray(out["decision_journal"])) {
      out["decision_journal"] = (out["decision_journal"] as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        ...("reason" in row ? { reason: "" } : {}),
        ...("reaction" in row ? { reaction: "" } : {}),
        recommendation_json: projectRecommendation(row["recommendation_json"]),
      }));
    }
    // Payload bytes never export by default: blob metadata and
    // provenance travel, the stored bytes stay local (§4.1).
    if (Array.isArray(out["payload_blob"])) {
      out["payload_blob"] = (out["payload_blob"] as Array<Record<string, unknown>>).map((row) => {
        const rest = { ...row };
        delete rest["data"];
        return { ...rest, data_available: false };
      });
    }
    const filteredStructural = (
      text: unknown,
      allowed: ReadonlySet<string>,
      valueCheck?: (key: string, value: unknown) => void,
      transform?: (record: Record<string, unknown>) => Record<string, unknown>,
    ): string => {
      try {
        const parsed = parseStructuralJson(String(text ?? "{}"), allowed, "export", valueCheck);
        return JSON.stringify(transform === undefined ? parsed : transform(parsed));
      } catch {
        // Arbitrary/legacy JSON never leaves: only the empty structure.
        return "{}";
      }
    };
    if (Array.isArray(out["observation"])) {
      out["observation"] = (out["observation"] as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        ...(typeof row["source_url"] === "string"
          ? { source_url: sanitizeRecordedUrl(row["source_url"]) }
          : {}),
        provenance_json: filteredStructural(
          row["provenance_json"],
          OBSERVATION_PROVENANCE_KEYS,
          validateObservationProvenanceValue,
          canonicalProvenance,
        ),
      }));
    }
    if (Array.isArray(out["interpretation"])) {
      out["interpretation"] = (out["interpretation"] as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        result_json: filteredStructural(row["result_json"], EXPORT_INTERPRETATION_RESULT_KEYS),
      }));
    }
    // Rows stored before URL sanitization may carry query secrets:
    // strip them at the export boundary regardless.
    if (Array.isArray(out["price_snapshot"])) {
      out["price_snapshot"] = (out["price_snapshot"] as Array<Record<string, unknown>>).map(
        (row) => ({
          ...row,
          ...(typeof row["source_url"] === "string"
            ? { source_url: sanitizeRecordedUrl(row["source_url"]) }
            : {}),
        }),
      );
    }
    if (Array.isArray(out["boundary_evidence"])) {
      out["boundary_evidence"] = (out["boundary_evidence"] as Array<Record<string, unknown>>).map((row) => {
        const scope = parseExportRecord(row["scope_json"]);
        const safeScope: Record<string, unknown> = {};
        for (const key of ["provider", "providerId", "provider_id", "model", "modelId", "model_id", "device", "deviceId", "device_id"]) {
          const value = exportId(scope?.[key]);
          if (value !== undefined) safeScope[key] = value;
        }
        return {
          ...row,
          scope_json: JSON.stringify(safeScope),
          evidence_json: projectBoundaryEvidence(row["evidence_json"]),
        };
      });
    }
    if (Array.isArray(out["rule_assertion"])) {
      out["rule_assertion"] = (out["rule_assertion"] as Array<Record<string, unknown>>).map((row) => {
        // Opaque formats have no contract: their contents are withheld.
        const known = String(row["rule_format"] ?? "") === TARIFF_RULE_FORMAT;
        return {
          ...row,
          scope_json: known ? projectRuleScope(row["scope_json"]) : "{}",
          value_json: known ? projectRuleValue(row["value_json"]) : "{}",
          evidence_json: projectRuleEvidence(row["evidence_json"]),
        };
      });
    }
    if (Array.isArray(out["launch"])) {
      // No product-written provenance keys exist; imported text never leaves.
      out["launch"] = (out["launch"] as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        provenance_json: "{}",
      }));
    }
    if (Array.isArray(out["residual_observation"])) {
      out["residual_observation"] = (out["residual_observation"] as Array<Record<string, unknown>>).map((row) => ({
        ...row,
        payload_json: projectResidualPayload(row["payload_json"]),
      }));
    }
    return out;
  }

  importTables(
    tx: StorageTransaction,
    payload: Record<string, unknown[]>,
  ): Record<string, number> {
    // Idempotent import with natural-key remapping: snapshots match by
    // (source_kind, content_hash), plans by (provider_id, tier_key),
    // revisions by (device_id, message_id, raw_hash); child rows are
    // rewritten to local ids. Conflicting content under the same
    // natural key is an explicit error, never silent OR IGNORE.
    // meta is never imported (layout/device_id are local).
    // Imported revisions carry raw_data='' (sanitized exports never
    // contain raw payloads by design) — derived facts are restored,
    // raw messages are not.
    const counts: Record<string, number> = {};
    const toSqlValue = (v: unknown): SqlValue => {
      if (v === null || v === undefined) return null;
      if (typeof v === "boolean") return v ? 1 : 0;
      if (typeof v === "number" || typeof v === "string" || typeof v === "bigint") return v;
      return String(v);
    };
    const asRows = (table: string): Array<Record<string, unknown>> =>
      Array.isArray(payload[table])
        ? (payload[table] as unknown[]).filter(
            (r): r is Record<string, unknown> => r !== null && typeof r === "object",
          )
        : [];
    const columnsOf = (table: string): Set<string> =>
      new Set(
        this.all(tx, `PRAGMA table_info(${JSON.stringify(table)})`).map((r) =>
          String(r["name"]),
        ),
      );
    const GENERATION_TABLES = new Set([
      "revision_norm", "token_count", "msg_cost", "pricing_attempt",
      "payload_blob", "observation", "interpretation", "rule_assertion",
      "boundary_evidence", "launch",
    ]);
    const insertRow = (
      table: string,
      row: Record<string, unknown>,
    ): number => {
      const allowed = columnsOf(table);
      const cols = Object.keys(row).filter((c) => allowed.has(c));
      if (cols.length === 0) return 0;
      // Current-generation msg_cost rows must carry lines_json (the
      // per-column strict check below only runs when the column is
      // present and non-empty; a NULL current-gen row would otherwise
      // bypass completeness and partition validation entirely).
      if (
        table === "msg_cost" &&
        String(row["algo_version"] ?? "") === PRICE_GENERATION &&
        (row["lines_json"] === null || row["lines_json"] === undefined || String(row["lines_json"]) === "")
      ) {
        throw new Error("import: msg_cost lines_json required for partial-capable generation");
      }
      // Value validation: envelopes are untrusted input. Column
      // whitelist stops identifier injection; these checks stop
      // poisoned money/count values from entering aggregates.
      const INTEGER_COLS = new Set([
        "count", "factor_scaled", "percent_scaled", "usd_micros",
        "usd_micros_per_million", "exact_scaled_usd", "tier_min_context",
        "seq", "src_rowid", "date_from", "effective_to", "effective_from",
        "byte_size", "created_at", "retention_expires_at", "observed_at",
        "accepted_at", "request_started_at", "request_ended_at", "http_status",
        "interpreted_at", "recorded_at", "claimed_effective_at",
        "estimated_effective_at", "observed_before", "observed_after",
        "launched_at", "heartbeat_at", "closed_at",
        // Time columns that drove pricing/selection when left unchecked:
        // a NaN/string timestamp silently made a snapshot or fact
        // ineligible instead of failing the import.
        "time_created", "time_updated", "updated_at", "fetched_at", "last_seen_at",
        "priced_at", "attempted_at", "shown_at", "resets_at", "enqueued_seq",
      ]);
      for (const col of cols) {
        const v = row[col];
        if (col === "raw_data" && typeof v === "string" && v !== "") {
          throw new Error("import: raw_data must be empty in sanitized envelopes");
        }
        if (table === "payload_blob" && col === "data" && v !== null && v !== undefined && String(v) !== "") {
          throw new Error("import: payload_blob bytes are never imported (raw is not exported)");
        }
        // Privacy flags are tri-state: absent/null or exactly 0/1.
        // Anything else must not be coerced (2 -> true would flip a
        // classification toward "advise").
        if (
          table === "model_privacy" &&
          (col === "training" || col === "zdr" || col === "limited_regions") &&
          v !== null && v !== undefined &&
          !(v === 0 || v === 1 || v === "0" || v === "1")
        ) {
          throw new Error(`import: model_privacy.${col} must be 0, 1 or null, got ${JSON.stringify(v)}`);
        }
        if (
          table === "peak_multiplier" && col === "utc_windows" &&
          v !== null && v !== undefined && String(v) !== ""
        ) {
          let parsedWindows: unknown;
          try {
            parsedWindows = JSON.parse(String(v));
          } catch {
            throw new Error("import: peak_multiplier.utc_windows is not valid JSON");
          }
          if (
            !Array.isArray(parsedWindows) ||
            !parsedWindows.every(
              (w) =>
                w !== null && typeof w === "object" &&
                /^\d{2}:\d{2}$/.test(String((w as Record<string, unknown>)["start"])) &&
                /^\d{2}:\d{2}$/.test(String((w as Record<string, unknown>)["end"])),
            )
          ) {
            throw new Error("import: peak_multiplier.utc_windows must be [{start:'HH:MM', end:'HH:MM'}]");
          }
        }
        if (table === "plan_version" && col === "kind" && v !== null && v !== undefined) {
          if (v !== "subscription" && v !== "free_period") {
            throw new Error(`import: plan_version.kind must be subscription|free_period, got ${JSON.stringify(v)}`);
          }
        }
        if (table === "plan_version" && col === "monthly_price_usd_micros" && v !== null && v !== undefined) {
          if (!/^\d+$/.test(String(v))) {
            throw new Error("import: plan_version.monthly_price_usd_micros must be a non-negative integer string");
          }
          if (row["kind"] === "free_period" && String(v) !== "0") {
            throw new Error("import: free_period plan_version must have zero monthly price");
          }
        }
        if (table === "plan_version" && col === "effective_to" && v !== null && v !== undefined) {
          const from = row["effective_from"];
          if (from !== null && from !== undefined && Number(v) <= Number(from)) {
            throw new Error("import: plan_version.effective_to must be after effective_from");
          }
        }
        if (table === "plan_version" && col === "denominators_json" && v !== null && v !== undefined) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(String(v));
          } catch {
            throw new Error("import: plan_version.denominators_json is not valid JSON");
          }
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("import: plan_version.denominators_json must be an object");
          }
          for (const micros of Object.values(parsed as Record<string, unknown>)) {
            if (!/^\d+$/.test(String(micros))) {
              throw new Error("import: plan_version denominators must be non-negative integer strings");
            }
          }
        }
        if (table === "msg_cost" && col === "lines_json" && v !== null && v !== undefined && String(v) !== "") {
          // Strict rows (explicit completeness, or current partial-capable
          // generation) are parser-validated and must partition the
          // revision's positive token counts (design §§4.1/10).
          let rawObj: unknown;
          try {
            rawObj = JSON.parse(String(v));
          } catch {
            rawObj = undefined;
          }
          const strict =
            String(row["algo_version"] ?? "") === PRICE_GENERATION ||
            (rawObj !== null && typeof rawObj === "object" && !Array.isArray(rawObj) && "completeness" in (rawObj as Record<string, unknown>));
          let parsedLines: ReturnType<typeof parseCostLinesJson>;
          try {
            parsedLines = this.classifyCostRow(
              v,
              String(row["algo_version"] ?? ""),
              BigInt(String(row["exact_scaled_usd"] ?? "0")),
            );
          } catch (err) {
            throw new Error(`import: msg_cost lines_json invalid: ${err instanceof Error ? err.message : String(err)}`);
          }
          if (strict) {
            const tokenRows = this.all(
              tx,
              "SELECT kind, unit, count FROM token_count WHERE revision_id = ? AND norm_version = ?",
              [String(row["revision_id"]), String(row["norm_version"])],
            );
            const expected = new Map<string, bigint>();
            for (const t of tokenRows) {
              const c = BigInt(String(t["count"] ?? "0"));
              if (c > 0n) expected.set(`${String(t["kind"])}\u0000${String(t["unit"])}`, c);
            }
            const actual = new Map<string, bigint>();
            for (const l of parsedLines.lines) {
              const key = `${l.kind}\u0000${l.unit}`;
              actual.set(key, (actual.get(key) ?? 0n) + l.count);
            }
            for (const u of parsedLines.unknownLines) {
              const key = `${u.kind}\u0000${u.unit}`;
              actual.set(key, (actual.get(key) ?? 0n) + u.count);
            }
            const partitions =
              expected.size === actual.size &&
              [...expected.entries()].every(([k, c]) => actual.get(k) === c);
            if (!partitions) {
              throw new Error(
                `import: msg_cost lines do not partition token_count for revision ${String(row["revision_id"])} norm ${String(row["norm_version"])}`,
              );
            }
          }
        }
        if (INTEGER_COLS.has(col) && v !== null && v !== undefined) {
          const s = String(v);
          if (!/^-?\d+$/.test(s)) {
            throw new Error(`import: column ${table}.${col} must be an integer, got ${JSON.stringify(s)}`);
          }
          const n = BigInt(s);
          // Every integer column here is a non-negative quantity or a
          // time: -1 is never a valid "missing" marker.
          if (n < 0n) throw new Error(`import: ${table}.${col} must not be negative`);
          // Time columns are consumed as JS numbers: beyond 2^53-1 they
          // silently lose precision (money/count columns are bigint).
          const TIME_COLS = new Set([
            "created_at", "retention_expires_at", "observed_at", "accepted_at",
            "request_started_at", "request_ended_at", "interpreted_at", "recorded_at",
            "claimed_effective_at", "estimated_effective_at", "observed_before",
            "observed_after", "launched_at", "heartbeat_at", "closed_at",
            "time_created", "time_updated", "updated_at", "fetched_at", "last_seen_at",
            "priced_at", "attempted_at", "shown_at", "resets_at",
            "date_from", "effective_to", "effective_from",
          ]);
          if (TIME_COLS.has(col) && n > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new Error(`import: ${table}.${col} exceeds the safe time range`);
          }
          // Zero is an explicit published free factor for peak_multiplier.
          if (col === "percent_scaled" && n > 100_000_000n) {
            throw new Error(`import: ${table}.percent_scaled out of range`);
          }
        }
      }
      const res = tx.execute(
        `INSERT OR IGNORE INTO ${table}(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        cols.map((c) => toSqlValue(row[c])),
      );
      const changes = Number(res.changes);
      // Generation rows are immutable history: a same-key row with
      // different content is a conflict, never a silent skip.
      if (changes === 0 && GENERATION_TABLES.has(table)) {
        const pkCols = tx
          .query(`PRAGMA table_info(${JSON.stringify(table)})`, [], (r) => ({
            name: String(r["name"]),
            pk: Number(r["pk"] ?? 0),
          }))
          .filter((c) => c.pk > 0)
          .map((c) => c.name);
        // Unique keys beyond the PK (fact_id, attempt_id, launch
        // device+run): INSERT OR IGNORE also drops those silently, so
        // they are checked with the same conflict rule.
        const uniqueKeys: Array<{ label: string; cols: string[] }> = [];
        if (pkCols.length > 0) uniqueKeys.push({ label: `PK(${pkCols.join(",")})`, cols: pkCols });
        for (const ix of tx.query(
          `PRAGMA index_list(${JSON.stringify(table)})`,
          [],
          (r) => ({ name: String(r["name"]), unique: Number(r["unique"] ?? 0) }),
        )) {
          if (ix.unique !== 1) continue;
          const ixCols = tx
            .query(`PRAGMA index_info(${JSON.stringify(ix.name)})`, [], (r) => ({
              name: String(r["name"]),
              seqno: Number(r["seqno"] ?? 0),
            }))
            .sort((a, b) => a.seqno - b.seqno)
            .map((c) => c.name);
          if (ixCols.length > 0) {
            uniqueKeys.push({ label: `UNIQUE(${ix.name}:${ixCols.join(",")})`, cols: ixCols });
          }
        }
        const canonicalJsonText = (text: string): string | undefined => {
          try {
            const sortDeep = (x: unknown): unknown => {
              if (Array.isArray(x)) return x.map(sortDeep);
              if (x !== null && typeof x === "object") {
                const entries = Object.entries(x as Record<string, unknown>).sort(
                  ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
                );
                return Object.fromEntries(entries.map(([k, val]) => [k, sortDeep(val)]));
              }
              return x;
            };
            return JSON.stringify(sortDeep(JSON.parse(text) as unknown));
          } catch {
            return undefined;
          }
        };
        for (const key of uniqueKeys) {
          // A key column absent from the envelope takes its column
          // default ('' for the text fact/attempt ids), never SQL NULL.
          const values = key.cols.map((c): SqlValue =>
            row[c] === undefined ? "" : toSqlValue(row[c]),
          );
          const existing = tx.queryOne(
            `SELECT * FROM "${table}" WHERE ${key.cols.map((c) => `"${c}" IS ?`).join(" AND ")}`,
            values,
            (r) => r,
          );
          if (existing === undefined) continue;
          for (const col of cols) {
            const existingText = String(existing[col] ?? "");
            const incomingText = String(toSqlValue(row[col]) ?? "");
            let differs = existingText !== incomingText;
            if (differs && table === "msg_cost" && col === "lines_json") {
              // Semantic compare: key order/whitespace alone is not a conflict.
              const a = canonicalJsonText(existingText);
              const b = canonicalJsonText(incomingText);
              if (a !== undefined && b !== undefined) differs = a !== b;
            }
            if (differs) {
              throw new Error(
                `import: conflicting ${table} row on ${key.label} (${key.cols
                  .map((c) => `${c}=${String(row[c])}`)
                  .join(", ")})`,
              );
            }
          }
        }
      }
      return changes;
    };
    const insertAll = (
      table: string,
      rows: Array<Record<string, unknown>>,
      transform?: (row: Record<string, unknown>) => Record<string, unknown>,
    ): void => {
      let inserted = 0;
      for (const row of rows) {
        inserted += insertRow(table, transform !== undefined ? transform(row) : row);
      }
      counts[table] = inserted;
    };

    // 1) Snapshots: remap by (source_kind, content_hash).
    const snapshotMap = new Map<string, string>();
    const existingSnapshots = new Set<string>();
    {
      let inserted = 0;
      for (const row of asRows("price_snapshot")) {
        const existing = this.one(
          tx,
          "SELECT id, fetched_at, last_seen_at FROM price_snapshot WHERE source_kind = ? AND content_hash = ?",
          [String(row["source_kind"]), String(row["content_hash"])],
        );
        const exportedId = String(row["id"]);
        if (existing !== undefined) {
          snapshotMap.set(exportedId, String(existing["id"]));
          existingSnapshots.add(exportedId);
        } else {
          const added = insertRow("price_snapshot", row);
          if (added !== 1) throw new Error("import: snapshot id collision");
          inserted += added;
          snapshotMap.set(exportedId, exportedId);
          this.setMetaValue(tx, `snapshot_archive:${exportedId}`, "1");
        }
      }
      counts["price_snapshot"] = inserted;
    }
    const snapId = (v: unknown): string => {
      const s = v === null || v === undefined ? "" : String(v);
      if (s === "") return "";
      const mapped = snapshotMap.get(s);
      if (mapped === undefined) {
        throw new Error(`import: snapshot_id ${s} not in payload snapshots (broken envelope)`);
      }
      return mapped;
    };

    // 2) Plans: remap by (provider_id, tier_key).
    const planMap = new Map<string, string>();
    {
      let inserted = 0;
      for (const row of asRows("plan")) {
        const existing = this.one(
          tx,
          "SELECT id FROM plan WHERE provider_id = ? AND tier_key = ?",
          [String(row["provider_id"]), String(row["tier_key"])],
        );
        const exportedId = String(row["id"]);
        if (existing !== undefined) {
          planMap.set(exportedId, String(existing["id"]));
        } else {
          inserted += insertRow("plan", row);
          planMap.set(exportedId, exportedId);
        }
      }
      counts["plan"] = inserted;
    }

    // 2b) Sessions (sanitized identity; fork lineage must survive
    // import). Conflicting fork/time metadata for an existing
    // session is an explicit error, not a silent ignore.
    {
      let inserted = 0;
      for (const row of asRows("src_session")) {
        const existing = this.one(
          tx,
          "SELECT fork_session_id, fork_boundary, time_created FROM src_session WHERE device_id = ? AND id = ?",
          [String(row["device_id"]), String(row["id"])],
        );
        if (existing !== undefined) {
          const differs =
            String(existing["fork_session_id"] ?? "") !== String(row["fork_session_id"] ?? "") ||
            String(existing["fork_boundary"] ?? "") !== String(row["fork_boundary"] ?? "") ||
            Number(existing["time_created"]) !== Number(row["time_created"]);
          if (differs) {
            throw new Error(
              `import: src_session conflict for ${String(row["device_id"])}/${String(row["id"])}`,
            );
          }
          continue;
        }
        inserted += insertRow("src_session", row);
      }
      counts["src_session"] = inserted;
    }

    // 3) Revisions: remap by (device_id, message_id, raw_hash).
    const revisionMap = new Map<string, string>();
    {
      let inserted = 0;
      for (const row of asRows("src_message_revision")) {
        const existing = this.one(
          tx,
          `SELECT revision_id, provider_id, model_id, time_created
           FROM src_message_revision
           WHERE device_id = ? AND message_id = ? AND raw_hash = ?`,
          [String(row["device_id"]), String(row["message_id"]), String(row["raw_hash"])],
        );
        const exportedId = String(row["revision_id"]);
        if (existing !== undefined) {
          const localSame =
            String(existing["provider_id"] ?? "") === String(row["provider_id"] ?? "") &&
            String(existing["model_id"] ?? "") === String(row["model_id"] ?? "") &&
            Number(existing["time_created"]) === Number(row["time_created"]);
          if (!localSame) {
            throw new Error(
              `import: revision conflict for ${String(row["device_id"])}/${String(row["message_id"])} (same natural key, different content)`,
            );
          }
          revisionMap.set(exportedId, String(existing["revision_id"]));
        } else {
          inserted += insertRow("src_message_revision", {
            ...row,
            raw_data: typeof row["raw_data"] === "string" ? row["raw_data"] : "",
          });
          revisionMap.set(exportedId, exportedId);
        }
      }
      counts["src_message_revision"] = inserted;
    }
    const revId = (v: unknown): string => {
      const s = String(v);
      const mapped = revisionMap.get(s);
      if (mapped === undefined) {
        throw new Error(`import: revision_id ${s} not in payload revisions (broken envelope)`);
      }
      return mapped;
    };

    // 4) Snapshot children (snapshot_id remapped).
    for (const table of ["price_rate", "model_alias", "go_monthly_usage", "peak_multiplier", "model_privacy"]) {
      let rows = asRows(table);
      // These rows are deliberately not merged into an existing local
      // snapshot, even if they are identical. Report every omitted row,
      // including aliases without an owner stamp, separately from inserts.
      counts[`${table}_dropped_existing_snapshot`] = rows.filter(
        (row) => existingSnapshots.has(String(row["snapshot_id"])),
      ).length;
      if (table === "model_alias") {
        // Pre-owner-stamp rows carry no provenance: guessing an
        // owner can resurrect the unsafe alias-to-canonical
        // assignment, so drop them (aliases re-resolve as absent,
        // the conservative direction). Conflicting rows for the
        // same (provider, owner, alias) are an explicit error,
        // never silently first-wins.
        rows = rows.filter((r) => r["owner_model_id"] !== undefined);
        const seenCanonical = new Map<string, string>();
        for (const row of rows) {
          // Per REMAPPED snapshot: the same alias may legitimately
          // point at a different canonical in another snapshot,
          // but two exported ids mapping to one local snapshot
          // (same natural key) must not smuggle a conflict past.
          const mappedSnapshotId = snapId(row["snapshot_id"]);
          const k = `${mappedSnapshotId}\u0000${row["provider_id"]}\u0000${row["owner_model_id"]}\u0000${row["alias"]}`;
          const canonical = String(row["canonical_model_id"]);
          const prev = seenCanonical.get(k);
          if (prev !== undefined && prev !== canonical) {
            throw new Error(
              `import: conflicting model_alias rows for ${String(row["provider_id"])}/${String(row["owner_model_id"])}/${String(row["alias"])} (${prev} vs ${canonical})`,
            );
          }
          seenCanonical.set(k, canonical);
          const existing = this.one(
            tx,
            "SELECT canonical_model_id FROM model_alias WHERE snapshot_id = ? AND provider_id = ? AND owner_model_id = ? AND alias = ?",
            [mappedSnapshotId, String(row["provider_id"]), String(row["owner_model_id"]), String(row["alias"])],
          );
          if (existing !== undefined && String(existing["canonical_model_id"]) !== canonical) {
            throw new Error(
              `import: conflicting model_alias rows for ${String(row["provider_id"])}/${String(row["owner_model_id"])}/${String(row["alias"])} (${String(existing["canonical_model_id"])} vs ${canonical})`,
            );
          }
        }
      }
      insertAll(table, rows.filter((row) => !existingSnapshots.has(String(row["snapshot_id"]))), (row) => ({
        ...row,
        snapshot_id: snapId(row["snapshot_id"]),
      }));
    }
    // 5) Plan versions (plan_id remapped; conflicting version = error).
    const planVersionMap = new Map<string, string>();
    {
      let inserted = 0;
      for (const row of asRows("plan_version")) {
        const out: Record<string, unknown> = {
          ...row,
          plan_id: planMap.get(String(row["plan_id"])) ?? String(row["plan_id"]),
        };
        const existing = this.one(
          tx,
          `SELECT id, monthly_price_usd_micros, effective_from, tier_key, windows_json, kind, effective_to, denominators_json
           FROM plan_version WHERE plan_id = ? AND version = ?`,
          [String(out["plan_id"]), Number(out["version"])],
        );
        if (existing !== undefined) {
          const normKind = (v: unknown): string =>
            v === null || v === undefined || v === "" ? "subscription" : String(v);
          const normInt = (v: unknown): string =>
            v === null || v === undefined || v === "" ? "" : String(Number(v));
          const normJson = (v: unknown): string =>
            v === null || v === undefined || v === "" ? "" : String(v);
          // Canonical JSON compare: key order in stored JSON text
          // must not manufacture a conflict on re-import.
          const canonicalJson = (v: unknown): string => {
            const text = normJson(v);
            if (text === "") return "";
            try {
              const sortDeep = (x: unknown): unknown => {
                if (Array.isArray(x)) return x.map(sortDeep);
                if (x !== null && typeof x === "object") {
                  const entries = Object.entries(x as Record<string, unknown>).sort(
                    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
                  );
                  return Object.fromEntries(entries.map(([k, val]) => [k, sortDeep(val)]));
                }
                return x;
              };
              return JSON.stringify(sortDeep(JSON.parse(text) as unknown));
            } catch {
              return text;
            }
          };
          const differs =
            String(existing["monthly_price_usd_micros"]) !== String(out["monthly_price_usd_micros"]) ||
            Number(existing["effective_from"]) !== Number(out["effective_from"]) ||
            String(existing["tier_key"]) !== String(out["tier_key"]) ||
            canonicalJson(existing["windows_json"]) !== canonicalJson(out["windows_json"]) ||
            normKind(existing["kind"]) !== normKind(out["kind"]) ||
            normInt(existing["effective_to"]) !== normInt(out["effective_to"]) ||
            canonicalJson(existing["denominators_json"]) !== canonicalJson(out["denominators_json"]);
          if (differs) {
            throw new Error(
              `import: plan_version conflict for plan ${String(out["plan_id"])} version ${String(out["version"])}`,
            );
          }
          planVersionMap.set(String(row["id"]), String(existing["id"]));
          continue;
        }
        inserted += insertRow("plan_version", out);
        planVersionMap.set(String(row["id"]), String(out["id"]));
      }
      counts["plan_version"] = inserted;
    }
    // 6) Revision children.
    insertAll("revision_norm", asRows("revision_norm"), (row) => ({
      ...row,
      revision_id: revId(row["revision_id"]),
    }));
    insertAll("token_count", asRows("token_count"), (row) => ({
      ...row,
      revision_id: revId(row["revision_id"]),
    }));
    // 7) Cost facts and attempts.
    insertAll("msg_cost", asRows("msg_cost"), (row) => {
      const historicalWithoutId = String(row["fact_id"] ?? "") === "";
      const accepted = row["accepted_at"];
      if ((!historicalWithoutId || accepted != null) &&
          (accepted == null || !/^\d+$/.test(String(accepted)) ||
            !Number.isSafeInteger(Number(accepted)))) {
        throw new Error("import: msg_cost.accepted_at must be a non-negative safe integer");
      }
      return {
        ...row,
        revision_id: revId(row["revision_id"]),
        snapshot_id: snapId(row["snapshot_id"]),
        plan_version_id:
          row["plan_version_id"] === null || row["plan_version_id"] === undefined || row["plan_version_id"] === ""
            ? null
            : (() => {
                const mapped = planVersionMap.get(String(row["plan_version_id"]));
                if (mapped === undefined) {
                  throw new Error(
                    `import: plan_version_id ${String(row["plan_version_id"])} not in payload plan_versions (broken envelope)`,
                  );
                }
                return mapped;
              })(),
      };
    });
     insertAll("pricing_attempt", asRows("pricing_attempt"), (row) => ({
      ...row,
      revision_id: revId(row["revision_id"]),
      snapshot_id: snapId(row["snapshot_id"]),
     }));
    if (asRows("msg_cost").length > 0 || asRows("pricing_attempt").length > 0) {
      this.validateImportedFactGraph(tx);
    }
    // 7b) Phase ii observations: blob metadata (never bytes), then
    // observations/interpretations and immutable assertions/evidence.
    // Observation rows whose blob is absent locally keep their
    // content_hash provenance with a null blob reference.
    insertAll("payload_blob", asRows("payload_blob").map((row) => {
      // `data` is deliberately NOT stripped here: insertRow rejects
      // any non-empty payload bytes in an import envelope.
      const rest = { ...row };
      delete rest["data_available"];
      return rest;
    }));
    {
      let inserted = 0;
      for (const row of asRows("observation")) {
        const parsedProvenance = canonicalProvenance(parseStructuralJson(
          String(row["provenance_json"] ?? "{}"),
          OBSERVATION_PROVENANCE_KEYS,
          "import observation.provenance_json",
          validateObservationProvenanceValue,
        ));
        const imported: Record<string, unknown> = {
          ...row,
          provenance_json: JSON.stringify(parsedProvenance),
          ...(typeof row["source_url"] === "string"
            ? { source_url: sanitizeRecordedUrl(row["source_url"]) }
            : {}),
          // A portable observation is historical metadata, never a local
          // validation, even when identical bytes already exist here.
          payload_blob_id: null,
        };
        const existing = this.one(tx, "SELECT * FROM observation WHERE id = ?", [
          String(row["id"]),
        ]);
        if (existing !== undefined) {
          const expected: Record<string, string | number | null | undefined> = {};
          for (const [col, value] of Object.entries(imported)) {
            if (col === "payload_blob_id") continue;
            const sqlValue = toSqlValue(value);
            expected[col] =
              sqlValue === null
                ? null
                : typeof sqlValue === "number"
                  ? sqlValue
                  : String(sqlValue);
          }
          if (!this.observationMatches(existing, expected)) {
            throw new Error(
              `sidecar: observation ${String(row["id"])} already exists with different content`,
            );
          }
          continue;
        }
        inserted += insertRow("observation", imported);
      }
      counts["observation"] = inserted;
    }
    insertAll("interpretation", asRows("interpretation"), (row) => {
      parseStructuralJson(
        String(row["result_json"] ?? "{}"),
        INTERPRETATION_RESULT_KEYS,
        "import interpretation.result_json",
      );
      return row;
    });
    insertAll("rule_assertion", asRows("rule_assertion"), (row) => {
      const text = (column: string): string | undefined =>
        row[column] == null ? undefined : String(row[column]);
      const from = text("effective_from");
      const to = text("effective_to");
      const scope = text("scope_json");
      const value = text("value_json");
      validateImportedTariffRule({
        id: text("id") ?? "",
        category: text("category") ?? "",
        ruleFormat: text("rule_format") ?? "",
        interpreterStamp: text("interpreter_stamp") ?? "",
        recordedAtMs: Number(text("recorded_at") ?? NaN),
        acceptedAtMs: Number(text("accepted_at") ?? NaN),
        ...(from !== undefined ? { effectiveFromMs: Number(from) } : {}),
        ...(to !== undefined ? { effectiveToMs: Number(to) } : {}),
        ...(scope !== undefined ? { scopeJson: scope } : {}),
        ...(value !== undefined ? { valueJson: value } : {}),
      });
      if (row["status"] != null && row["status"] !== "active" &&
          row["status"] !== "imported_unverified") return row;
      const existing = this.one(tx, "SELECT status FROM rule_assertion WHERE id = ?", [String(row["id"])]);
      return { ...row, status: existing?.["status"] === "active" ? "active" : "imported_unverified" };
    });
    insertAll("boundary_evidence", asRows("boundary_evidence"));
    insertAll("launch", asRows("launch"));
    // 8) Residual + journal.
    insertAll("residual_observation", asRows("residual_observation"));
    insertAll("residual_window", asRows("residual_window"));
    insertAll("decision_journal", asRows("decision_journal"));
    // Outcomes: explicit natural-key conflict checks. A row whose
    // (device,message,signal,verdict) already exists with different
    // provider/model/etc. is a conflict error, never a silent
    // INSERT OR IGNORE drop. `reason` is excluded from comparison
    // (exports blank it by design).
    {
      let inserted = 0;
      const cmp = (a: unknown, b: unknown): boolean =>
        String(a ?? "") === String(b ?? "");
      const outcomeDiffers = (
        existing: Record<string, unknown>,
        row: Record<string, unknown>,
      ): boolean =>
        !cmp(existing["provider_id"], row["provider_id"]) ||
        !cmp(existing["model_id"], row["model_id"]) ||
        !cmp(existing["variant"], row["variant"]) ||
        !cmp(existing["task_class"], row["task_class"]) ||
        !cmp(existing["verdict"], row["verdict"]) ||
        !cmp(existing["source"], row["source"]) ||
        !cmp(existing["session_id"], row["session_id"]) ||
        !cmp(existing["decision_id"], row["decision_id"]);
      for (const row of asRows("model_outcome")) {
        const byId = this.one(
          tx,
          "SELECT provider_id, model_id, variant, task_class, verdict, source, session_id, decision_id FROM model_outcome WHERE id = ?",
          [String(row["id"])],
        );
        if (byId !== undefined) {
          if (outcomeDiffers(byId, row)) {
            throw new Error(
              `import: model_outcome id ${String(row["id"])} already exists with different content`,
            );
          }
          continue; // identical re-import: idempotent no-op
        }
        if (row["message_id"] !== null && row["message_id"] !== undefined) {
          const signal = String(row["signal"] ?? "manual_mark");
          const byKey = this.one(
            tx,
            `SELECT provider_id, model_id, variant, task_class, verdict, source, session_id, decision_id
             FROM model_outcome
             WHERE COALESCE(device_id, '') = COALESCE(?, '') AND message_id = ? AND signal = ? AND verdict = ?`,
            [
              row["device_id"] == null ? null : String(row["device_id"]),
              String(row["message_id"]),
              signal,
              String(row["verdict"]),
            ],
          );
          if (byKey !== undefined) {
            if (outcomeDiffers(byKey, row)) {
              throw new Error(
                `import: model_outcome conflict for device ${String(row["device_id"] ?? "")} message ${String(row["message_id"])} signal ${signal} verdict ${String(row["verdict"])} (same natural key, different content)`,
              );
            }
            continue; // same mark under a different ULID: duplicate, skip
          }
        }
        inserted += insertRow("model_outcome", row);
      }
      counts["model_outcome"] = inserted;
    }
    return counts;
  }
}

class DatabaseAdapter implements SidecarDatabase {
  private depth = 0;
  constructor(
    private readonly db: DatabaseSync,
    private readonly readOnly = false,
  ) {}

  transaction<T>(work: (tx: StorageTransaction) => T): T {
    if (this.depth > 0) {
      throw new Error("sidecar: nested transactions are not supported");
    }
    this.depth++;
    try {
      // Read-only connections take a deferred transaction: any write
      // attempt inside fails at the SQLite layer instead of silently
      // persisting (dry-run previews must truly write nothing).
      this.db.exec(this.readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
      try {
        const result = work(new TxAdapter(this.db));
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
    } finally {
      this.depth--;
    }
  }

  close(): void {
    this.db.close();
  }
}

class TxAdapter implements StorageTransaction {
  constructor(private readonly db: DatabaseSync) {}

  execute(sql: string, params: readonly SqlValue[] = []): { changes: number | bigint } {
    const stmt = this.db.prepare(sql);
    const info = stmt.run(...(params as Array<string | number | bigint | null | Uint8Array>));
    return { changes: info.changes };
  }

  query<Row>(sql: string, params: readonly SqlValue[], mapRow: (row: SqlRow) => Row): Row[] {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...(params as Array<SqlValue>)) as Array<Record<string, SqlValue>>;
    return rows.map((r) => mapRow(r));
  }

  queryOne<Row>(
    sql: string,
    params: readonly SqlValue[],
    mapRow: (row: SqlRow) => Row,
  ): Row | undefined {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...(params as Array<SqlValue>)) as Record<string, SqlValue> | undefined;
    return row === undefined ? undefined : mapRow(row);
  }
}

export interface OpenedSidecar {
  readonly database: SidecarDatabase;
  readonly store: SqliteSidecar;
  readonly port: SidecarStoragePort;
}


function hasTable(db: DatabaseSync, table: string): boolean {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}


function readLayout(db: DatabaseSync): string | undefined {
  if (!hasTable(db, "meta")) return undefined;
  const row = db
    .prepare("SELECT value FROM meta WHERE key = 'layout'")
    .get() as { value: string } | undefined;
  return row?.value;
}

/** True when the file already holds a sidecar-like database without a
 * layout stamp (pre-layout DBs): such files must be rejected, never
 * silently adopted as current by inserting the stamp. */
function hasExistingSidecarContent(db: DatabaseSync): boolean {
  const tables = db
    .prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name NOT IN ('meta', 'sqlite_sequence')",
    )
    .get() as { c: number } | undefined;
  if (Number(tables?.c ?? 0) > 0) return true;
  if (!hasTable(db, "meta")) return false;
  const legacy = db
    .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  return legacy !== undefined;
}

function unsupportedLayoutError(layout: string): Error {
  return new Error(
    `sidecar: unsupported layout ${layout}; export data first, then rebuild the sidecar from source (manual outcomes, plans and snapshots are not in the source)`,
  );
}

/**
 * Execute a statement that only needs the database lock, retrying
 * briefly on SQLITE_BUSY. journal_mode changes and BEGIN IMMEDIATE
 * on a just-created file can report "locked" even with busy_timeout
 * set when two processes initialize the same sidecar at once.
 */
function execWithBusyRetry(db: DatabaseSync, sql: string): void {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      db.exec(sql);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/locked|busy/i.test(message) || attempt === 49) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

const REQUIRED_SHAPE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["meta", ["key", "value"]],
  ["ingest_state", ["device_id", "cursor_rowid", "updated_watermark_ms", "identity_json", "change_json", "last_full_resync_at", "updated_at"]],
  ["src_session", ["device_id", "id", "project_id", "parent_id", "fork_session_id", "fork_boundary", "title", "directory", "agent", "model_json", "time_created", "time_updated"]],
  ["src_message_revision", ["revision_id", "device_id", "message_id", "src_rowid", "session_id", "source_type", "seq", "time_created", "time_updated", "provider_id", "model_id", "variant", "stored_cost_text", "raw_data", "raw_hash", "created_at", "revoked_at"]],
  ["revision_norm", ["revision_id", "norm_version", "norm_status", "created_at"]],
  ["token_count", ["revision_id", "norm_version", "kind", "unit", "count"]],
  ["price_snapshot", ["id", "source_kind", "source_url", "fetched_at", "last_seen_at", "content_hash"]],
  ["price_rate", ["snapshot_id", "provider_id", "model_id", "kind", "unit", "usd_micros_per_million", "tier_min_context"]],
  ["model_alias", ["snapshot_id", "provider_id", "owner_model_id", "alias", "canonical_model_id"]],
  ["go_monthly_usage", ["snapshot_id", "provider_id", "model_id", "plan_tier", "usd_micros"]],
  ["peak_multiplier", ["snapshot_id", "provider_id", "model_id", "factor_scaled", "utc_days", "utc_windows", "rule_kind", "date_from"]],
  ["model_privacy", ["snapshot_id", "provider_id", "model_id", "training", "zdr", "limited_regions"]],
  ["plan", ["id", "provider_id", "tier_key"]],
  ["plan_version", ["plan_id", "id", "version", "monthly_price_usd_micros", "effective_from", "tier_key", "windows_json", "kind", "effective_to", "denominators_json"]],
  ["msg_cost", ["revision_id", "norm_version", "algo_version", "snapshot_id", "plan_version_id", "exact_scaled_usd", "lines_json", "pricing_basis", "priced_at", "accepted_at", "fact_id", "idempotency_key", "supersedes_fact_id", "correction_op_id"]],
  ["pricing_attempt", ["revision_id", "norm_version", "algo_version", "snapshot_id", "pricing_basis", "reason", "attempted_at", "attempt_id", "supersedes_fact_id"]],
  ["residual_observation", ["id", "account_scope", "kind", "observed_at", "payload_json"]],
  ["residual_window", ["observation_id", "window_key", "percent_scaled", "resets_at", "status"]],
  ["decision_journal", ["id", "shown_at", "provider_id", "model_id", "variant", "task_class", "recommendation_json", "reaction", "source", "reason", "device_id", "message_id", "session_id"]],
  ["model_outcome", ["id", "recorded_at", "device_id", "message_id", "session_id", "decision_id", "provider_id", "model_id", "variant", "task_class", "verdict", "source", "signal", "reason"]],
  ["src_user_message", ["device_id", "message_id", "session_id", "seq", "time_created", "time_updated", "text_hash", "word_count", "char_len", "rework_marker", "stop_continuation", "created_at", "updated_at"]],
  ["payload_blob", ["id", "content_hash", "byte_size", "media_type", "redacted", "data", "created_at", "retention_expires_at"]],
  ["observation", ["id", "kind", "source_kind", "source_url", "scope", "observed_at", "accepted_at", "request_started_at", "request_ended_at", "http_status", "payload_blob_id", "content_hash", "status", "completeness", "provenance_json"]],
  ["interpretation", ["id", "observation_id", "interpreter", "interpreted_at", "inventory_status", "prices_status", "attributes_status", "result_json"]],
  ["rule_assertion", ["id", "category", "scope_json", "value_json", "effective_from", "effective_to", "recorded_at", "accepted_at", "corrects", "supersedes", "rule_format", "interpreter_stamp", "evidence_json", "status"]],
  ["boundary_evidence", ["id", "category", "scope_json", "observed_before", "observed_after", "claimed_effective_at", "estimated_effective_at", "method", "evidence_json", "recorded_at"]],
  ["launch", ["id", "device_id", "run_id", "anchor", "source", "launched_at", "refresh_status", "heartbeat_at", "closed_at", "provenance_json"]],
];

const REQUIRED_ID_PKS = ["payload_blob", "observation", "interpretation", "rule_assertion", "boundary_evidence", "launch", "price_snapshot"];

/**
 * Validates the actual table shape (tables, columns, Phase ii id
 * primary keys) — the `layout=current` stamp alone does not prove
 * compatibility. Incompatible sidecars are refused here and must
 * be rebuilt or converted by the one-time converter, never
 * silently adopted.
 */
function validateSidecarShape(db: DatabaseSync): void {
  const missing: string[] = [];
  for (const [table, columns] of REQUIRED_SHAPE) {
    const rows = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{
      name: string;
      pk?: number;
    }>;
    if (rows.length === 0) {
      missing.push(table);
      continue;
    }
    const present = new Set(rows.map((r) => r.name));
    for (const col of columns) {
      if (!present.has(col)) missing.push(`${table}.${col}`);
    }
    if (REQUIRED_ID_PKS.includes(table)) {
      const idRow = rows.find((r) => r.name === "id");
      if (idRow === undefined || Number(idRow.pk ?? 0) < 1) missing.push(`${table}.id(PK)`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `sidecar: incompatible shape (missing ${missing.join(", ")}); export data first, then rebuild or convert the sidecar`,
    );
  }
  // Column names alone don't prove compatibility: identity keys,
  // nullability and the critical UNIQUE/FK constraints are checked too.
  const problems: string[] = [];
  const costSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'msg_cost'").get()?.["sql"] ?? "");
  if (!/CHECK\s*\(\s*typeof\s*\(\s*accepted_at\s*\)\s*=\s*'integer'\s+AND\s+accepted_at\s+BETWEEN\s+0\s+AND\s+9007199254740991\s*\)/i.test(costSql)) {
    problems.push("msg_cost lacks accepted_at integer range constraint");
  }
  const tableInfo = (t: string): Array<{ name: string; notnull: number; pk: number }> =>
    db.prepare(`PRAGMA table_info(${JSON.stringify(t)})`).all() as Array<{
      name: string;
      notnull: number;
      pk: number;
    }>;
  for (const [table, expected] of [
    ["msg_cost", 6],
    ["pricing_attempt", 6],
  ] as const) {
    const actual = tableInfo(table).filter((r) => Number(r.pk) > 0).length;
    if (actual !== expected) problems.push(`${table} PK columns ${actual} != ${expected}`);
  }
  for (const [table, column] of [
    ["payload_blob", "content_hash"],
    ["observation", "observed_at"],
    ["observation", "status"],
    ["msg_cost", "fact_id"],
    ["msg_cost", "accepted_at"],
    ["pricing_attempt", "attempt_id"],
    ["rule_assertion", "recorded_at"],
    ["launch", "run_id"],
  ] as const) {
    const row = tableInfo(table).find((r) => r.name === column);
    if (row !== undefined && Number(row.notnull) !== 1 && Number(row.pk) === 0) {
      problems.push(`${table}.${column} is nullable`);
    }
  }
  const hasUniqueIndex = (table: string, columns: readonly string[]): boolean => {
    const indexes = db.prepare(`PRAGMA index_list(${JSON.stringify(table)})`).all() as Array<{
      name: string;
      unique: number;
    }>;
    for (const ix of indexes) {
      if (Number(ix.unique) !== 1) continue;
      const names = (
        db.prepare(`PRAGMA index_info(${JSON.stringify(ix.name)})`).all() as Array<{ name: string }>
      ).map((r) => r.name);
      if (names.length === columns.length && columns.every((c) => names.includes(c))) return true;
    }
    return false;
  };
  if (!hasUniqueIndex("price_snapshot", ["source_kind", "content_hash"])) {
    problems.push("price_snapshot lacks UNIQUE(source_kind, content_hash)");
  }
  const foreignKeyTargets = (table: string): string[] =>
    (db.prepare(`PRAGMA foreign_key_list(${JSON.stringify(table)})`).all() as Array<{ table: string }>)
      .map((r) => r.table);
  for (const [table, target] of [
    ["token_count", "revision_norm"],
    ["interpretation", "observation"],
    ["observation", "payload_blob"],
    ["msg_cost", "src_message_revision"],
  ] as const) {
    if (!foreignKeyTargets(table).includes(target)) {
      problems.push(`${table} lacks FK to ${target}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `sidecar: incompatible constraints (${problems.join("; ")}); export data first, then rebuild or convert the sidecar`,
    );
  }
}

export function openSidecar(path: string, options: SidecarStorageOptions): OpenedSidecar {
  if (options.create) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path, {
    readOnly: options.readOnly ?? false,
    open: true,
  });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // No schema migrations, no legacy compatibility: only the current
    // schema is supported. Older sidecars are rebuilt from the source
    // (all sidecar content is derived except snapshots/plans/outcomes,
    // which live in the current schema going forward).
    let existingVersion = readLayout(db);
    if (existingVersion === undefined && hasExistingSidecarContent(db)) {
      // A concurrent first-opener may have committed the layout
      // between the two reads; re-read before declaring it missing.
      existingVersion = readLayout(db);
      if (existingVersion === undefined) {
        throw unsupportedLayoutError("<missing>");
      }
    }
    if (existingVersion !== undefined && existingVersion !== SIDECAR_LAYOUT) {
      throw unsupportedLayoutError(existingVersion);
    }
    if (!options.create && existingVersion === undefined) {
      throw new Error("sidecar: schema not initialized (open with create first)");
    }
    if (existingVersion !== undefined) {
      // Refuse an incompatible existing shape BEFORE any schema
      // writes: the gate must not mutate a drifted database.
      validateSidecarShape(db);
    }
    if (options.create) {
      if (existingVersion !== undefined) validateSidecarShape(db);
      execWithBusyRetry(db, "PRAGMA journal_mode = WAL");
      db.exec("PRAGMA foreign_keys = OFF");
      execWithBusyRetry(db, "BEGIN IMMEDIATE");
      try {
        // Re-read the version INSIDE the write transaction: a
        // concurrent initializer may have inserted the schema version
        // while we waited for the lock.
        const freshVersion = readLayout(db) ?? existingVersion;
        if (freshVersion !== undefined && freshVersion !== SIDECAR_LAYOUT) {
          throw unsupportedLayoutError(freshVersion);
        }
        db.exec(SCHEMA);
        // Derived pricing/norm rows are immutable historical facts,
        // stamped with the algo/norm generation that produced them.
        // Opening a sidecar NEVER deletes generations: different
        // tariff eras can legitimately carry different generations,
        // and current-generation views filter by stamp instead.
        // A generation bump appends new rows; old rows stay.
        if (freshVersion === undefined) {
          db.prepare("INSERT INTO meta(key, value) VALUES ('layout', ?)").run(
            SIDECAR_LAYOUT,
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw err;
      }
    }
    validateSidecarShape(db);
    db.exec("PRAGMA foreign_keys = ON");
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
    if (fkRow.foreign_keys !== 1) {
      throw new Error("sidecar: failed to enable foreign_keys enforcement");
    }
    const database = new DatabaseAdapter(db, options.readOnly === true);
    const store = new SqliteSidecar(db, options.retention);
    if (options.readOnly !== true) {
      // Owner-only file mode where the platform has one (Windows keeps
      // inherited ACLs and ignores this).
      if (process.platform !== "win32") chmodSync(path, 0o600);
      // Retention is enforced on every write-open, not only when a new
      // blob happens to be inserted (the observer opens with create:false).
      database.transaction((tx) => store.evictPayloadBlobs(tx, Date.now()));
    }
    const port: SidecarStoragePort = {
      open: (p, o) => openSidecar(p, o).database,
    };
    return { database, store, port };
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Convenience: open with create=true and run schema init (for CLI/tests). */
export function createSidecar(path: string): OpenedSidecar {
  return openSidecar(path, { create: true });
}
