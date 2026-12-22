// Narrow read-only boundary for the forms server (design §2.2): one
// read-only open attempt (create:false, readOnly:true), no retry loop,
// no writes, no paths in diagnostics. The facade wraps the concrete
// sidecar store but exposes read methods only; the HTTP layer never
// sees write-capable helpers or CLI dispatch.
//
// SQLite honesty note: opening an existing WAL database read-only
// may create or leave `-shm`/`-wal` recovery files at the SQLite
// layer. That is not a data write — the `.db` file bytes/mtime are
// unchanged and no journal or new database is created — but the
// directory may gain those recovery files. Tests assert exactly
// that on real WAL fixtures instead of hiding it.

import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  openSidecar,
  type FactDetailRow,
  type LatestResidualWindowRow,
  type OpenedSidecar,
  type RevisionDetailRow,
} from "../../../src/adapters/sidecar/sidecar.js";
import type { PricedFact, StoredOutcome } from "../../../src/core/ports.js";
import { parseCostLinesJson } from "../../../src/core/pricing.js";
import type { TokenKind, TokenUnit } from "../../../src/domain/tokens.js";
import type { CatalogSnapshot } from "../../../src/core/catalog.js";
import type { Plan, PlanVersion } from "../../../src/domain/plans.js";
import type { RuleAssertionInput } from "../../../src/core/observations.js";
import type { PrivacyPolicyConfig } from "../../../src/core/privacy.js";
import type { TariffReportReadInputs } from "../../../src/core/tariff-report-read.js";
import type { StorageTransaction } from "../../../src/storage/port.js";
import {
  SchemaGateError, schemaGate,
} from "../../../src/adapters/opencode-db/reader.js";
import { isOpaqueId, type Section, type SidecarStatusData, type SourceStatusData } from "./contract.js";
import type { ExportCandidateInputs } from "./transfer.js";
import {
  knownSection, makeError, makeUnknown, unknownSection,
} from "./envelope.js";

export type SidecarDiagnosticCode =
  | "sidecar_missing" | "sidecar_busy" | "unsupported_layout" | "io_failed";

/** Map an open failure to a safe diagnostic code (never echo text). */
export function classifySidecarOpenError(err: unknown, fileExists: boolean): SidecarDiagnosticCode {
  if (!fileExists) return "sidecar_missing";
  const message = err instanceof Error ? err.message : "";
  if (/locked|busy/i.test(message)) return "sidecar_busy";
  if (/unsupported layout|incompatible/i.test(message)) return "unsupported_layout";
  if (/schema not initialized/i.test(message)) return "io_failed";
  if (/unable to open|no such file|does not exist|ENOENT/i.test(message)) return "sidecar_missing";
  return "io_failed";
}

type SourceCheck =
  | { readonly kind: "not_configured" }
  | { readonly kind: "passed" }
  | { readonly kind: "failed"; readonly code: "source_missing" | "schema_gate_failed" | "io_failed" };

function checkSource(sourcePath: string | undefined, configured: boolean): SourceCheck {
  if (!configured || sourcePath === undefined) return { kind: "not_configured" };
  if (!existsSync(sourcePath)) return { kind: "failed", code: "source_missing" };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sourcePath, { readOnly: true, open: true });
    schemaGate(db);
    return { kind: "passed" };
  } catch (err) {
    if (err instanceof SchemaGateError) return { kind: "failed", code: "schema_gate_failed" };
    return { kind: "failed", code: "io_failed" };
  } finally {
    db?.close();
  }
}

/** One consistent read snapshot for report-shaped projections. */
export interface ReportInputs {
  readonly facts: readonly PricedFact[];
  readonly snapshots: readonly CatalogSnapshot[];
  readonly plans: readonly Plan[];
  readonly residuals: readonly LatestResidualWindowRow[];
  readonly deviceId: string | undefined;
  /** Candidate-population revisions without a selected priced fact. */
  readonly unpricedFacts: readonly UnpricedRevision[];
  readonly unpricedTruncated: boolean;
}

/** One stored priced line of a selected fact (overview token bars).
 *  Amounts/counts are the stored line values, parsed with the same
 *  strict parser as fact detail — never recomputed here. */
export interface FactLineRow {
  readonly factId: string;
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  readonly count: bigint;
  readonly exactScaledUsd: bigint;
}

/** ReportInputs plus stored lines for the selected facts. */
export interface OverviewReadInputs extends ReportInputs {
  readonly factLines: readonly FactLineRow[];
  /** Some at_time full facts had no usable stored lines; their
   *  token components are unknown, never zero. */
  readonly factLinesMissing: boolean;
}

export interface UnpricedRevision {
  readonly revisionId: string;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly deviceId?: string;
  readonly timestampMs: number;
}

/** Raw catalog-observation row (projection allowlists every field). */
export interface CatalogObservationRow {
  readonly id: string;
  readonly kind: string;
  readonly sourceKind: string;
  readonly status: string;
  readonly completeness?: string;
  readonly httpStatus?: number;
  readonly observedAtMs?: number;
  readonly acceptedAtMs?: number;
  readonly payloadBlobId?: string;
  /** From the payload_blob JOIN (not the bounded recent-blobs list). */
  readonly payloadExists?: boolean;
  readonly payloadPresent?: boolean;
  readonly payloadExpiresAtMs?: number;
}
export interface InterpretationRow {
  readonly id: string;
  readonly observationId: string;
  readonly interpreter: string;
  readonly interpretedAtMs?: number;
  readonly inventoryStatus?: string;
  readonly pricesStatus?: string;
  readonly attributesStatus?: string;
}
export interface ResidualObservationRow {
  readonly id: string;
  readonly accountScope: string;
  readonly kind: string;
  readonly observedAtMs: number;
  readonly hasPayload: boolean;
  readonly windows: readonly LatestResidualWindowRow[];
}
export interface LaunchRow {
  readonly runId: string;
  readonly deviceId?: string;
  readonly anchor?: string;
  readonly source?: string;
  readonly launchedAtMs?: number;
  readonly heartbeatAtMs?: number;
  readonly closedAtMs?: number;
  readonly refreshStatus?: string;
}
export interface DeviceActivityRow {
  readonly deviceId?: string;
  readonly revisions: number;
  readonly facts: number;
  readonly outcomes: number;
  readonly launches: number;
  readonly firstActivityMs?: number;
  readonly lastActivityMs?: number;
}
export interface RetentionSettings {
  readonly payloadMaxBytes?: number;
  readonly payloadTtlMs?: number;
  readonly payloadBudgetBytes?: number;
  readonly rawDataDays?: number;
}

/** Everything the F5 status sections project, in one transaction. */
export interface StatusReadInputs {
  readonly deviceId: string | undefined;
  readonly plans: readonly Plan[];
  readonly invalidPlanVersionIds: readonly string[];
  readonly trustedSnapshots: readonly CatalogSnapshot[];
  readonly archivedSnapshots: readonly CatalogSnapshot[];
  readonly ingest: {
    readonly cursorRowid?: number;
    readonly watermarkMs?: number;
    readonly lastFullResyncMs?: number;
    readonly updatedAtMs?: number;
  } | undefined;
  /** Bounded-list overflow flags (LIMIT + count): a truncated list
   * must never masquerade as a complete known list. */
  readonly truncated: {
    readonly catalogObservations: boolean;
    readonly interpretations: boolean;
    readonly residualObservations: boolean;
    readonly payloadBlobs: boolean;
    readonly launches: boolean;
  };
  /** A stored residual percent was not an integer string (omitted). */
  readonly residualPercentInvalid: boolean;
  /** listPricedFacts failed (e.g. corrupt exact amount): counts only. */
  readonly factsFailed: boolean;
  /** Sections whose underlying read failed (isolated, never fatal). */
  readonly failedSections: readonly string[];
  readonly catalogObservations: readonly CatalogObservationRow[];
  readonly interpretations: readonly InterpretationRow[];
  readonly residualObservations: readonly ResidualObservationRow[];
  readonly payloadBlobs: readonly {
    readonly id: string;
    readonly expiresAtMs?: number;
    readonly present: boolean;
  }[];
  readonly launches: readonly LaunchRow[];
  readonly normGenerations: readonly { readonly stamp: string; readonly rows: number }[];
  readonly priceGenerations: readonly { readonly stamp: string; readonly rows: number }[];
  readonly revisionsCount: number;
  readonly facts: readonly PricedFact[];
  readonly unpricedByProvider: readonly { readonly providerId: string; readonly count: number }[];
  readonly pricingAttempts: number;
  readonly devices: readonly DeviceActivityRow[];
  readonly unattributedActivity: boolean;
  readonly identityRaw: unknown;
  readonly retentionSettings: RetentionSettings;
}

export interface ModelReadInputs {
  readonly trustedSnapshots: readonly CatalogSnapshot[];
  readonly archivedSnapshots: readonly CatalogSnapshot[];
  readonly latestSnapshots: readonly CatalogSnapshot[];
  readonly facts: readonly PricedFact[];
  readonly plans: readonly Plan[];
  readonly invalidPlanVersionIds: readonly string[];
  readonly outcomes: readonly StoredOutcome[];
  /** The outcome list was cut at the read bound; counts and ranking
   *  over it may miss older evidence. */
  readonly outcomesTruncated: boolean;
  /** Distinct `provider\0model` pairs over ALL outcomes (unbounded
   *  by the ranking limit): card existence must not depend on the
   *  ranking sample. Optional for synthetic test inputs. */
  readonly outcomeModelKeys?: readonly string[];
  readonly residuals: readonly LatestResidualWindowRow[];
  readonly deviceId: string | undefined;
  readonly privacyLayers: readonly PrivacyPolicyConfig[];
  readonly unpricedFacts: readonly UnpricedRevision[];
  readonly unpricedTruncated: boolean;
}

export interface PlanReadInputs {
  readonly facts: readonly PricedFact[];
  readonly snapshots: readonly CatalogSnapshot[];
  readonly plans: readonly Plan[];
  readonly invalidPlanVersionIds: readonly string[];
  /** Versions whose stored monthly price is not a valid non-negative integer string. */
  readonly invalidPriceVersionIds: readonly string[];
  /** Versions whose stored kind text is not subscription|free_period. */
  readonly invalidKindVersionIds: readonly string[];
  /** Candidate-population revisions with no selected priced fact
   * (missing contributors): latest revision per (device, message)
   * with the same fork guard as listPricedFacts, so superseded
   * pre-fork/older copies never double-count as separate spend. */
  readonly unpricedFacts: readonly UnpricedRevision[];
  /** The unpriced candidate list was cut at the configured bound. */
  readonly unpricedTruncated: boolean;
  readonly residuals: readonly LatestResidualWindowRow[];
  /** The residual observation list was cut at the read bound; a usable
   *  reset may be missing from the derived windows. */
  readonly residualsTruncated: boolean;
  readonly deviceId: string | undefined;
}

export interface FormsReadPort {
  /** Safe diagnostic cause when the sidecar could not be opened. */
  readonly sidecarError: SidecarDiagnosticCode | undefined;
  sourceSection(nowMs: number): Section<SourceStatusData>;
  sidecarSection(nowMs: number): Section<SidecarStatusData>;
  /** F1 inputs in one transaction; requires an opened sidecar. */
  reportInputs(): ReportInputs;
  /** Overview inputs in one transaction (report facts + stored
   *  lines of the selected facts); requires an opened sidecar. */
  overviewInputs(): OverviewReadInputs;
  factDetail(factId: string): FactDetailRow | undefined;
  revisionDetail(revisionId: string): RevisionDetailRow | undefined;
  tariffInputs(revisionId: string, asOfMs: number): TariffReportReadInputs;
  /** F5 status inputs in one transaction; requires an opened sidecar. */
  statusInputs(): StatusReadInputs;
  /** F2 model inputs in one transaction; requires an opened sidecar. */
  modelInputs(): ModelReadInputs;
  /** F4 plan inputs (lenient plan hydration); requires an opened sidecar. */
  planInputs(asOfMs?: number, provider?: string): PlanReadInputs;
  /** F3 rule rows; requires an opened sidecar. */
  ruleInputs(): { readonly rules: readonly RuleAssertionInput[] };
  /** F6 export-candidate inputs (sanitized payload, never serialized). */
  transferCandidateInputs(): ExportCandidateInputs;
  close(): void;
}

export interface OpenFormsReadOptions {
  readonly sidecarPath: string;
  readonly sourcePath?: string;
  /** True when a source was explicitly configured (flag/config). */
  readonly sourceConfigured: boolean;
  /** Raw local `identity` config section; validated in the projection. */
  readonly identityRaw?: unknown;
  /** Operator payload-retention settings from config (absent = omitted). */
  readonly retention?: {
    readonly payloadMaxBytes?: number;
    readonly payloadTtlDays?: number;
    readonly payloadBudgetBytes?: number;
    readonly rawDataDays?: number;
  };
  /** Owner privacy policy layers for the F2 applied level. */
  readonly privacy?: PrivacyPolicyConfig;
  /** Bound for the F4 unpriced-candidate list (default 100000). */
  readonly unpricedLimit?: number;
  /** Bound for the outcome list feeding F2 (default 100000). */
  readonly outcomesLimit?: number;
  /** Optional bound for the observations supplying the selected F4 resets. */
  readonly residualObservationLimit?: number;
}

function safeCount(value: unknown): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}
function safeMs(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

type AnyRow = Readonly<Record<string, unknown>>;

function queryAll(
  tx: StorageTransaction,
  sql: string,
  params: readonly (string | number)[] = [],
): AnyRow[] {
  return tx.query(sql, params, (row) => ({ ...row }) as AnyRow);
}

/**
 * Lenient plan hydration for the forms read path: an invalid
 * windows/denominators JSON marks only that version (its id is
 * returned for the invalid-block state) instead of failing the
 * whole report, and never substitutes an assumed grid.
 */
/**
 * Structural validation of one stored window spec. JSON validity
 * alone is not enough: a structurally broken element (wrong types,
 * fixed without a positive length, cap outside (0, 100], unknown
 * keys/kind) marks the whole version's window block invalid.
 */
function isValidWindowSpec(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  const keys = Object.keys(spec);
  const allowed = new Set(["key", "kind", "lengthMs", "anchorMs", "capPercent"]);
  if (keys.some((k) => !allowed.has(k))) return false;
  if (typeof spec["key"] !== "string" || spec["key"].length === 0 ||
      spec["key"].length > 128 || spec["key"] !== spec["key"].trim()) return false;
  for (const ch of spec["key"]) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || ch === "\\") return false;
  }
  if (typeof spec["anchorMs"] !== "number" || !Number.isSafeInteger(spec["anchorMs"]) ||
      (spec["anchorMs"] as number) < 0) return false;
  if (typeof spec["capPercent"] !== "number" || !Number.isFinite(spec["capPercent"]) ||
      (spec["capPercent"] as number) <= 0 || (spec["capPercent"] as number) > 100) return false;
  if (spec["kind"] === "fixed") {
    return typeof spec["lengthMs"] === "number" && Number.isSafeInteger(spec["lengthMs"]) &&
      (spec["lengthMs"] as number) > 0;
  }
  if (spec["kind"] === "calendarMonthly") {
    return spec["lengthMs"] === undefined;
  }
  return false;
}

function lenientPlans(
  tx: StorageTransaction,
): {
  readonly plans: Plan[];
  readonly invalidPlanVersionIds: string[];
  readonly invalidPriceVersionIds: string[];
  readonly invalidKindVersionIds: string[];
} {
  const invalid = new Set<string>();
  const invalidPrice = new Set<string>();
  const invalidKind = new Set<string>();
  const plans: Plan[] = [];
  for (const p of queryAll(tx, "SELECT id, provider_id, tier_key FROM plan ORDER BY id")) {
    const planId = String(p["id"]);
    const versions: PlanVersion[] = [];
    for (
      const v of queryAll(
        tx,
        `SELECT id, version, monthly_price_usd_micros, effective_from, tier_key,
                windows_json, kind, effective_to, denominators_json
         FROM plan_version WHERE plan_id = ? ORDER BY version ASC`,
        [planId],
      )
    ) {
      const versionId = String(v["id"]);
      let windows: PlanVersion["windows"] = [];
      try {
        const parsed: unknown = JSON.parse(String(v["windows_json"] ?? "[]"));
        if (!Array.isArray(parsed)) throw new Error("windows must be an array");
        if (!parsed.every(isValidWindowSpec)) throw new Error("window spec structurally invalid");
        windows = parsed as PlanVersion["windows"];
      } catch {
        invalid.add(versionId);
      }
      let denominators: Record<string, bigint> | undefined;
      if (v["denominators_json"] != null) {
        try {
          const parsed = JSON.parse(String(v["denominators_json"])) as Record<string, unknown>;
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("denominators must be an object");
          }
          denominators = {};
          for (const [modelId, micros] of Object.entries(parsed)) {
            if (!/^\d+$/.test(String(micros))) throw new Error("bad denominator");
            denominators[modelId] = BigInt(String(micros));
          }
        } catch {
          invalid.add(versionId);
          denominators = undefined;
        }
      }
      const kindRaw = v["kind"] == null ? "subscription" : String(v["kind"]);
      // Unknown kind text is never coerced to subscription: the
      // version is marked invalid (windows block invalid, episode
      // omitted downstream) instead of being relabelled.
      if (kindRaw !== "subscription" && kindRaw !== "free_period") {
        invalidKind.add(versionId);
        invalid.add(versionId);
      }
      const priceRaw = String(v["monthly_price_usd_micros"] ?? "");
      // A broken price is omitted downstream (never coerced to a
      // free 0); the placeholder below is flagged per version.
      if (!/^\d+$/.test(priceRaw)) invalidPrice.add(versionId);
      versions.push({
        id: versionId as PlanVersion["id"],
        version: Number(v["version"]),
        monthlyPriceUsdMicros: (/^\d+$/.test(priceRaw) ? BigInt(priceRaw) : 0n) as PlanVersion["monthlyPriceUsdMicros"],
        effectiveFromMs: Number(v["effective_from"]),
        ...(safeMs(v["effective_to"]) !== undefined ? { effectiveToMs: safeMs(v["effective_to"]) } : {}),
        kind: kindRaw === "free_period" ? "free_period" : "subscription",
        tierKey: String(v["tier_key"]),
        windows,
        ...(denominators !== undefined ? { denominatorsByModelUsdMicros: denominators } : {}),
      });
    }
    plans.push({
      id: planId as Plan["id"],
      providerId: String(p["provider_id"]),
      tierKey: String(p["tier_key"]),
      versions,
    });
  }
  return {
    plans,
    invalidPlanVersionIds: [...invalid],
    invalidPriceVersionIds: [...invalidPrice],
    invalidKindVersionIds: [...invalidKind],
  };
}

const SELECTED_REVISION = `NOT EXISTS (
  SELECT 1 FROM src_session s
  WHERE s.device_id = r.device_id AND s.id = r.session_id
    AND s.fork_session_id IS NOT NULL AND r.time_created < s.time_created
) AND NOT EXISTS (
  SELECT 1 FROM src_message_revision newer
  WHERE newer.device_id = r.device_id AND newer.message_id = r.message_id
    AND newer.rowid > r.rowid
)`;

/**
 * Candidate-population revisions with no selected priced fact:
 * latest revision per (device, message) with the same fork guard
 * as listPricedFacts, so older copies and pre-fork duplicates never
 * reappear as separate contributions. Fetches limit+1 rows so
 * truncation is detected instead of silently dropping late
 * missing contributors.
 */
function unpricedCandidates(
  tx: StorageTransaction,
  pricedFacts: readonly PricedFact[],
  limitOption: number | undefined,
): { readonly facts: UnpricedRevision[]; readonly truncated: boolean } {
  const pricedRevisionIds = new Set(pricedFacts.map((f) => String(f.revisionId)));
  const limit =
    limitOption !== undefined && Number.isSafeInteger(limitOption) && limitOption > 0
      ? limitOption : 100_000;
  // Fetch enough candidates to surface `limit` UNPRICED rows after
  // priced exclusion (priced candidates can occupy at most
  // pricedFacts.length slots), with one extra row to detect truncation.
  const fetchCap = limit + pricedFacts.length + 1;
  const candidateRows = queryAll(
    tx,
    `SELECT r.revision_id, r.provider_id, r.model_id, r.device_id, r.time_created
     FROM src_message_revision r
      WHERE ${SELECTED_REVISION}
     ORDER BY r.time_created ASC, r.rowid ASC LIMIT ${fetchCap}`,
  );
  const facts = candidateRows.flatMap((r) => {
    if (pricedRevisionIds.has(String(r["revision_id"]))) return [];
    const timestampMs = safeMs(r["time_created"]);
    if (timestampMs === undefined) return [];
    return [{
      revisionId: String(r["revision_id"]),
      ...(typeof r["provider_id"] === "string" ? { providerId: r["provider_id"] } : {}),
      ...(typeof r["model_id"] === "string" ? { modelId: r["model_id"] } : {}),
      ...(typeof r["device_id"] === "string" && r["device_id"] !== ""
        ? { deviceId: r["device_id"] } : {}),
      timestampMs,
    }];
  });
  const truncated = facts.length > limit || candidateRows.length >= fetchCap;
  return { facts: facts.slice(0, limit), truncated };
}

export function openFormsReadPort(options: OpenFormsReadOptions): FormsReadPort {
  const source = checkSource(options.sourcePath, options.sourceConfigured);
  let opened: OpenedSidecar | undefined;
  let sidecarError: SidecarDiagnosticCode | undefined;
  try {
    opened = openSidecar(options.sidecarPath, { create: false, readOnly: true });
  } catch (err) {
    sidecarError = classifySidecarOpenError(err, existsSync(options.sidecarPath));
  }

  const port: FormsReadPort = {
    sidecarError,
    sourceSection(nowMs) {
      const opts = {
        asOfMs: nowMs, generatedAtMs: nowMs,
        provenance: { sourceKinds: ["local_config"] as const },
      };
      if (source.kind === "passed") {
        return knownSection(
          { sourceLabel: "OpenCode database", schemaGate: "passed" },
          { ...opts, freshness: "not_applicable" },
        );
      }
      if (source.kind === "failed") {
        return unknownSection(
          [makeUnknown("source", "request_failed")],
          { ...opts, error: makeError(source.code) },
        );
      }
      return unknownSection([makeUnknown("source", "no_source")], opts);
    },
    sidecarSection(nowMs) {
      const opts = {
        asOfMs: nowMs, generatedAtMs: nowMs,
        provenance: { sourceKinds: ["sidecar"] as const },
      };
      if (opened === undefined || sidecarError !== undefined) {
        return unknownSection(
          [makeUnknown("sidecar", "request_failed")],
          { ...opts, error: makeError(sidecarError ?? "io_failed") },
        );
      }
      // A corrupt meta.device_id fails ONLY the sidecar section:
      // source/catalog/transfer must stay readable (Major 7).
      let deviceId: string | undefined;
      try {
        deviceId = opened.database.transaction((tx) => opened.store.deviceId(tx));
      } catch {
        return unknownSection(
          [makeUnknown("sidecar", "request_failed")],
          { ...opts, error: makeError("internal_error") },
        );
      }
      let sizeBytes: string | undefined;
      try {
        sizeBytes = String(statSync(options.sidecarPath).size);
      } catch { /* size is optional */ }
      return knownSection<SidecarStatusData>(
        {
          layout: "current",
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          ...(deviceId !== undefined && isOpaqueId(deviceId) ? { deviceId } : {}),
          integrityCheck: "not_checked",
          foreignKeyCheck: "not_checked",
        },
        { ...opts, freshness: "not_applicable" },
      );
    },
    reportInputs() {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx): ReportInputs => {
        const facts = current.store.listPricedFacts(tx);
        const unpriced = unpricedCandidates(tx, facts, options.unpricedLimit);
        return {
          facts,
          snapshots: current.store.listSnapshots(tx),
          plans: current.store.listPlans(tx),
          residuals: current.store.listLatestObservedResidualWindows(tx),
          deviceId: current.store.deviceId(tx),
          unpricedFacts: unpriced.facts,
          unpricedTruncated: unpriced.truncated,
        };
      });
    },
    overviewInputs() {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx): OverviewReadInputs => {
        const facts = current.store.listPricedFacts(tx);
        const unpriced = unpricedCandidates(tx, facts, options.unpricedLimit);
        // Stored lines for exactly the selected facts, fetched in
        // chunks and parsed with the fact-detail parser. A fact
        // whose lines fail strict parsing contributes no lines and
        // is disclosed via factLinesMissing, never as zeros.
        const factIds = facts.flatMap((f) => (f.factId !== undefined ? [String(f.factId)] : []));
        const factLines: FactLineRow[] = [];
        let factLinesMissing = facts.some((f) => f.factId === undefined);
        const seenFactIds = new Set<string>();
        for (let i = 0; i < factIds.length; i += 500) {
          const chunk = factIds.slice(i, i + 500);
          const placeholders = chunk.map(() => "?").join(", ");
          for (const row of queryAll(tx,
            `SELECT fact_id, lines_json, algo_version, exact_scaled_usd
             FROM msg_cost WHERE fact_id IN (${placeholders})`, chunk)) {
            const factId = String(row["fact_id"]);
            seenFactIds.add(factId);
            let exact: bigint;
            try {
              exact = BigInt(String(row["exact_scaled_usd"] ?? "0"));
            } catch {
              factLinesMissing = true;
              continue;
            }
            try {
              const parsed = parseCostLinesJson(
                row["lines_json"] === null || row["lines_json"] === undefined
                  ? null : String(row["lines_json"]),
                { algoVersion: String(row["algo_version"] ?? ""), expectedExactScaledUsd: exact },
              );
              for (const line of parsed.lines) {
                factLines.push({
                  factId, kind: line.kind, unit: line.unit,
                  count: line.count, exactScaledUsd: line.exactScaledUsd,
                });
              }
            } catch {
              factLinesMissing = true;
            }
          }
        }
        if (seenFactIds.size < new Set(factIds).size) factLinesMissing = true;
        return {
          facts,
          snapshots: current.store.listSnapshots(tx),
          plans: current.store.listPlans(tx),
          residuals: current.store.listLatestObservedResidualWindows(tx),
          deviceId: current.store.deviceId(tx),
          unpricedFacts: unpriced.facts,
          unpricedTruncated: unpriced.truncated,
          factLines,
          factLinesMissing,
        };
      });
    },
    factDetail(factId) {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx) => {
        const row = current.store.factDetailByFactId(tx, factId);
        if (row === undefined) return undefined;
        // ONE selection with the list guards: a fact the spend
        // list excludes (superseded, not the latest revision of its
        // message, fork-guarded, non-representative generation)
        // must not open by id either.
        const selected = new Set(
          current.store.listPricedFacts(tx).map((f) => String(f.factId)),
        );
        return selected.has(row.factId) ? row : undefined;
      });
    },
    revisionDetail(revisionId) {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx) => {
        // Same selection as the unpriced population in the list:
        // only a currently-unpriced latest revision opens here. An
        // older revision of the same message (whose fact the list
        // excluded or replaced) is 404, never "unpriced".
        const selected = tx.queryOne(
          `SELECT r.time_created FROM src_message_revision r
           WHERE r.revision_id = ? AND ${SELECTED_REVISION}`,
          [revisionId], (row) => safeMs(row["time_created"]),
        );
        if (selected === undefined ||
            current.store.listPricedFacts(tx).some((fact) => fact.revisionId === revisionId)) return undefined;
        return current.store.revisionDetail(tx, revisionId);
      });
    },
    tariffInputs(revisionId, asOfMs) {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx) =>
        current.store.tariffReportInputs(tx, revisionId, asOfMs));
    },
    statusInputs() {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      const retentionSettings: RetentionSettings = {
        ...(options.retention?.payloadMaxBytes !== undefined &&
        Number.isSafeInteger(options.retention.payloadMaxBytes) && options.retention.payloadMaxBytes >= 0
          ? { payloadMaxBytes: options.retention.payloadMaxBytes } : {}),
        ...(options.retention?.payloadTtlDays !== undefined &&
        Number.isSafeInteger(options.retention.payloadTtlDays) && options.retention.payloadTtlDays >= 0 &&
        options.retention.payloadTtlDays * 86_400_000 <= Number.MAX_SAFE_INTEGER
          ? { payloadTtlMs: options.retention.payloadTtlDays * 86_400_000 } : {}),
        ...(options.retention?.payloadBudgetBytes !== undefined &&
        Number.isSafeInteger(options.retention.payloadBudgetBytes) && options.retention.payloadBudgetBytes >= 0
          ? { payloadBudgetBytes: options.retention.payloadBudgetBytes } : {}),
        ...(options.retention?.rawDataDays !== undefined &&
        Number.isSafeInteger(options.retention.rawDataDays) && options.retention.rawDataDays >= 0
          ? { rawDataDays: options.retention.rawDataDays } : {}),
      };
      return current.database.transaction((tx): StatusReadInputs => {
        // Per-section read isolation: a failing group marks only its
        // own section(s) failed instead of throwing the whole read.
        const failedSections = new Set<string>();
        const guarded = <T,>(
          names: string | readonly string[],
          fn: () => T,
          fallback: T,
        ): T => {
          try {
            return fn();
          } catch {
            for (const n of typeof names === "string" ? [names] : names) failedSections.add(n);
            return fallback;
          }
        };
        const deviceId = guarded(
          ["identity", "ingest"],
          () => current.store.deviceId(tx) ?? undefined,
          undefined,
        );
        const { plans, invalidPlanVersionIds } = guarded(
          "identity",
          () => lenientPlans(tx),
          { plans: [] as Plan[], invalidPlanVersionIds: [] as string[], invalidPriceVersionIds: [] as string[], invalidKindVersionIds: [] as string[] },
        );
        const ingestRow = deviceId !== undefined
          ? guarded("ingest", () => tx.queryOne(
              `SELECT cursor_rowid, updated_watermark_ms, last_full_resync_at, updated_at
               FROM ingest_state WHERE device_id = ?`,
              [deviceId],
              (row) => ({ ...row }) as AnyRow,
            ), undefined)
          : undefined;
        // Residual observations with their windows (payload bytes and
        // payload_json contents never enter the projection).
        let residualPercentInvalid = false;
        const residualObservations: ResidualObservationRow[] = guarded("observations", () => {
        const windowRows = queryAll(
          tx,
          "SELECT observation_id, window_key, percent_scaled, resets_at, status FROM residual_window",
        );
        const windowsByObs = new Map<string, LatestResidualWindowRow[]>();
        for (const w of windowRows) {
          const obsId = String(w["observation_id"]);
          const list = windowsByObs.get(obsId) ?? [];
          // A corrupt percent_scaled must never fail every status
          // section: omit the percent (the row stays, percent unknown).
          let percentScaled: bigint | undefined;
          if (w["percent_scaled"] !== null && w["percent_scaled"] !== undefined) {
            try {
              percentScaled = BigInt(String(w["percent_scaled"]));
            } catch {
              percentScaled = undefined;
              residualPercentInvalid = true;
            }
          }
          list.push({
            accountScope: "",
            windowKey: String(w["window_key"]),
            observationId: obsId,
            observedAtMs: 0,
            kind: "observed",
            status: String(w["status"] ?? ""),
            ...(percentScaled !== undefined ? { percentScaled } : {}),
            ...(safeMs(w["resets_at"]) !== undefined ? { resetsAtMs: safeMs(w["resets_at"]) } : {}),
          } as LatestResidualWindowRow);
          windowsByObs.set(obsId, list);
        }
        return queryAll(
          tx,
          `SELECT id, account_scope, kind, observed_at, payload_json
           FROM residual_observation ORDER BY observed_at DESC, id DESC LIMIT 50`,
        ).flatMap((r) => {
          const obsId = String(r["id"]);
          const observedAtMs = safeMs(r["observed_at"]);
          if (observedAtMs === undefined) return [];
          const wins = (windowsByObs.get(obsId) ?? []).map((w) => ({
            ...w,
            accountScope: String(r["account_scope"]),
            observedAtMs,
            kind: String(r["kind"]),
          }));
          return [{
            id: obsId,
            accountScope: String(r["account_scope"]),
            kind: String(r["kind"]),
            observedAtMs,
            hasPayload: String(r["payload_json"] ?? "").length > 2,
            windows: wins,
          }];
        });
        }, [] as ResidualObservationRow[]);
        // Per-device activity aggregates (counts + first/last only).
        const deviceMap = new Map<string, {
          deviceId?: string; revisions: number; facts: number; outcomes: number; launches: number;
          firstActivityMs?: number; lastActivityMs?: number;
        }>();
        let unattributedActivity = false;
        const bump = (
          device: unknown, field: "revisions" | "facts" | "outcomes" | "launches",
          count: number, first: unknown, last: unknown,
        ) => {
          const id = device === null || device === undefined || String(device) === ""
            ? undefined : String(device);
          // Unattributed rows accumulate into their own entry (no id)
          // with their real counts instead of being dropped to zeros.
          if (id === undefined) unattributedActivity = true;
          const key = id ?? "";
          const cur = deviceMap.get(key) ?? {
            ...(id !== undefined ? { deviceId: id } : {}),
            revisions: 0, facts: 0, outcomes: 0, launches: 0,
          };
          cur[field] += count;
          const f = safeMs(first), l = safeMs(last);
          if (f !== undefined) cur.firstActivityMs = cur.firstActivityMs === undefined ? f : Math.min(cur.firstActivityMs, f);
          if (l !== undefined) cur.lastActivityMs = cur.lastActivityMs === undefined ? l : Math.max(cur.lastActivityMs, l);
          deviceMap.set(key, cur);
        };
        try {
        for (const r of queryAll(tx,
          "SELECT device_id, COUNT(*) AS c, MIN(created_at) AS f, MAX(created_at) AS l FROM src_message_revision GROUP BY device_id")) {
          bump(r["device_id"], "revisions", safeCount(r["c"]), r["f"], r["l"]);
        }
        for (const r of queryAll(tx,
          `SELECT r.device_id AS device_id, COUNT(*) AS c, MIN(m.priced_at) AS f, MAX(m.priced_at) AS l
           FROM msg_cost m JOIN src_message_revision r ON r.revision_id = m.revision_id GROUP BY r.device_id`)) {
          bump(r["device_id"], "facts", safeCount(r["c"]), r["f"], r["l"]);
        }
        for (const r of queryAll(tx,
          "SELECT device_id, COUNT(*) AS c, MIN(recorded_at) AS f, MAX(recorded_at) AS l FROM model_outcome GROUP BY device_id")) {
          bump(r["device_id"], "outcomes", safeCount(r["c"]), r["f"], r["l"]);
        }
        for (const r of queryAll(tx,
          "SELECT device_id, COUNT(*) AS c, MIN(launched_at) AS f, MAX(launched_at) AS l FROM launch GROUP BY device_id")) {
          bump(r["device_id"], "launches", safeCount(r["c"]), r["f"], r["l"]);
        }
        } catch {
          failedSections.add("counts");
          failedSections.add("identity");
        }
        const unpricedAgg = new Map<string, number>();
        // A corrupt fact row must not take down every status section:
        // isolate the facts read and flag it for the counts section.
        let factsFailed = false;
        let factsList: PricedFact[] = [];
        try {
          factsList = current.store.listPricedFacts(tx);
        } catch {
          factsFailed = true;
        }
        try {
          for (const u of current.store.countUnpricedByProvider(tx)) {
            unpricedAgg.set(u.providerId, (unpricedAgg.get(u.providerId) ?? 0) + u.count);
          }
        } catch {
          factsFailed = true;
        }
        // Bounded lists below are LIMITed; compare full table counts
        // so an overflow is disclosed as partial, never as complete.
        // Counts run on every status read (not only at the limit)
        // because fetched lengths are post-filter: a table can exceed
        // its limit while invalid rows keep the kept list shorter.
        const tableCount = (table: string): number =>
          safeCount(queryAll(tx, `SELECT COUNT(*) AS c FROM ${table}`)[0]?.["c"]);
        // Each truncation count is guarded by the section(s) that
        // depend on it only: a broken interpretation table must not
        // fail retention/launches.
        const truncated = {
          ...guarded("observations", () => ({
            catalogObservations: tableCount("observation") > 200,
            interpretations: tableCount("interpretation") > 200,
            residualObservations: tableCount("residual_observation") > 50,
          }), {
            catalogObservations: false, interpretations: false,
            residualObservations: false,
          }),
          payloadBlobs: guarded(
            "retention", () => tableCount("payload_blob") > 200, false,
          ),
          launches: guarded(
            "launches", () => tableCount("launch") > 200, false,
          ),
        };
        return {
          deviceId: deviceId ?? undefined,
          plans,
          invalidPlanVersionIds,
          trustedSnapshots: guarded("catalog", () => current.store.listSnapshots(tx), [] as CatalogSnapshot[]),
          archivedSnapshots: guarded("catalog", () => current.store.listArchivedSnapshots(tx), [] as CatalogSnapshot[]),
          ingest: ingestRow === undefined ? undefined : {
            ...(safeMs(ingestRow["cursor_rowid"]) !== undefined
              ? { cursorRowid: safeMs(ingestRow["cursor_rowid"]) } : {}),
            ...(safeMs(ingestRow["updated_watermark_ms"]) !== undefined
              ? { watermarkMs: safeMs(ingestRow["updated_watermark_ms"]) } : {}),
            ...(safeMs(ingestRow["last_full_resync_at"]) !== undefined
              ? { lastFullResyncMs: safeMs(ingestRow["last_full_resync_at"]) } : {}),
            ...(safeMs(ingestRow["updated_at"]) !== undefined
              ? { updatedAtMs: safeMs(ingestRow["updated_at"]) } : {}),
          },
          catalogObservations: guarded("observations", () => queryAll(tx,
            `SELECT o.id, o.kind, o.source_kind, o.status, o.completeness, o.http_status,
                    o.observed_at, o.accepted_at, o.payload_blob_id,
                    (b.id IS NOT NULL) AS blob_exists,
                    (b.data IS NOT NULL) AS has_data,
                    b.retention_expires_at AS blob_expires_at
             FROM observation o
             LEFT JOIN payload_blob b ON b.id = o.payload_blob_id
             ORDER BY o.observed_at DESC, o.id DESC LIMIT 200`,
          ).map((r) => ({
            id: String(r["id"]),
            kind: String(r["kind"]),
            sourceKind: String(r["source_kind"]),
            status: String(r["status"]),
            ...(typeof r["completeness"] === "string" ? { completeness: r["completeness"] } : {}),
            ...(typeof r["http_status"] === "number" && Number.isSafeInteger(r["http_status"])
              ? { httpStatus: r["http_status"] } : {}),
            ...(safeMs(r["observed_at"]) !== undefined ? { observedAtMs: safeMs(r["observed_at"]) } : {}),
            ...(safeMs(r["accepted_at"]) !== undefined ? { acceptedAtMs: safeMs(r["accepted_at"]) } : {}),
            ...(r["payload_blob_id"] != null ? { payloadBlobId: String(r["payload_blob_id"]) } : {}),
            payloadExists: Number(r["blob_exists"] ?? 0) !== 0,
            payloadPresent: Number(r["has_data"] ?? 0) !== 0,
            ...(safeMs(r["blob_expires_at"]) !== undefined
              ? { payloadExpiresAtMs: safeMs(r["blob_expires_at"]) } : {}),
          })), [] as CatalogObservationRow[]),
          interpretations: guarded("observations", () => queryAll(tx,
            `SELECT id, observation_id, interpreter, interpreted_at,
                    inventory_status, prices_status, attributes_status
             FROM interpretation ORDER BY interpreted_at DESC, id DESC LIMIT 200`,
          ).map((r) => ({
            id: String(r["id"]),
            observationId: String(r["observation_id"]),
            interpreter: String(r["interpreter"]),
            ...(safeMs(r["interpreted_at"]) !== undefined
              ? { interpretedAtMs: safeMs(r["interpreted_at"]) } : {}),
            ...(typeof r["inventory_status"] === "string" ? { inventoryStatus: r["inventory_status"] } : {}),
            ...(typeof r["prices_status"] === "string" ? { pricesStatus: r["prices_status"] } : {}),
            ...(typeof r["attributes_status"] === "string" ? { attributesStatus: r["attributes_status"] } : {}),
          })), [] as InterpretationRow[]),
          residualObservations,
          payloadBlobs: guarded("retention", () => queryAll(tx,
            `SELECT id, retention_expires_at, (data IS NOT NULL) AS has_data
             FROM payload_blob ORDER BY created_at DESC, id DESC LIMIT 200`,
          ).map((r) => ({
            id: String(r["id"]),
            ...(safeMs(r["retention_expires_at"]) !== undefined
              ? { expiresAtMs: safeMs(r["retention_expires_at"]) } : {}),
            present: Number(r["has_data"] ?? 0) !== 0,
          })), [] as StatusReadInputs["payloadBlobs"]),
          launches: guarded("launches", () => queryAll(tx,
            `SELECT run_id, device_id, anchor, source, launched_at, heartbeat_at, closed_at, refresh_status
             FROM launch ORDER BY launched_at DESC, id DESC LIMIT 200`,
          ).map((r) => ({
            runId: String(r["run_id"]),
            ...(r["device_id"] != null ? { deviceId: String(r["device_id"]) } : {}),
            ...(typeof r["anchor"] === "string" ? { anchor: r["anchor"] } : {}),
            ...(typeof r["source"] === "string" ? { source: r["source"] } : {}),
            ...(safeMs(r["launched_at"]) !== undefined ? { launchedAtMs: safeMs(r["launched_at"]) } : {}),
            ...(safeMs(r["heartbeat_at"]) !== undefined ? { heartbeatAtMs: safeMs(r["heartbeat_at"]) } : {}),
            ...(safeMs(r["closed_at"]) !== undefined ? { closedAtMs: safeMs(r["closed_at"]) } : {}),
            ...(typeof r["refresh_status"] === "string" ? { refreshStatus: r["refresh_status"] } : {}),
          })), [] as LaunchRow[]),
          normGenerations: guarded("generations", () => queryAll(tx,
            "SELECT norm_version AS stamp, COUNT(*) AS c FROM revision_norm GROUP BY norm_version ORDER BY stamp",
          ).map((r) => ({ stamp: String(r["stamp"]), rows: safeCount(r["c"]) })), [] as StatusReadInputs["normGenerations"]),
          priceGenerations: guarded("generations", () => queryAll(tx,
            "SELECT algo_version AS stamp, COUNT(*) AS c FROM msg_cost GROUP BY algo_version ORDER BY stamp",
          ).map((r) => ({ stamp: String(r["stamp"]), rows: safeCount(r["c"]) })), [] as StatusReadInputs["priceGenerations"]),
          revisionsCount: guarded("counts", () => safeCount(
            queryAll(tx, "SELECT COUNT(*) AS c FROM src_message_revision")[0]?.["c"]), 0),
          facts: factsList,
          factsFailed,
          unpricedByProvider: [...unpricedAgg.entries()]
            .map(([providerId, count]) => ({ providerId, count }))
            .sort((a, b) => a.providerId.localeCompare(b.providerId)),
          pricingAttempts: guarded("counts", () => safeCount(
            queryAll(tx, "SELECT COUNT(*) AS c FROM pricing_attempt")[0]?.["c"]), 0),
          devices: [...deviceMap.values()]
            .sort((a, b) => String(a.deviceId).localeCompare(String(b.deviceId))),
          unattributedActivity,
          truncated,
          residualPercentInvalid,
          failedSections: [...failedSections],
          identityRaw: options.identityRaw,
          retentionSettings,
        };
      });
    },
    modelInputs() {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx): ModelReadInputs => {
        const { plans, invalidPlanVersionIds } = lenientPlans(tx);
        const facts = current.store.listPricedFacts(tx);
        const unpriced = unpricedCandidates(tx, facts, options.unpricedLimit);
        // One extra row detects the bound instead of silently dropping
        // older outcomes from ranking and per-device counts.
        const outcomeLimit = Number.isSafeInteger(options.outcomesLimit) && (options.outcomesLimit ?? 0) > 0
          ? options.outcomesLimit! : 100_000;
        const outcomeRows = current.store.listOutcomes(tx, outcomeLimit + 1);
        const outcomeModelKeys = queryAll(
          tx,
          "SELECT DISTINCT provider_id, model_id FROM model_outcome",
        ).flatMap((r) => {
          const p = r["provider_id"], m = r["model_id"];
          return typeof p === "string" && typeof m === "string" && p !== "" && m !== ""
            ? [`${p}\u0000${m}`] : [];
        });
        return {
          trustedSnapshots: current.store.listSnapshots(tx),
          archivedSnapshots: current.store.listArchivedSnapshots(tx),
          latestSnapshots: current.store.listLatestSnapshots(tx),
          facts,
          plans,
          invalidPlanVersionIds,
          outcomes: outcomeRows.slice(0, outcomeLimit),
          outcomesTruncated: outcomeRows.length > outcomeLimit,
          outcomeModelKeys,
          residuals: current.store.listLatestObservedResidualWindows(tx),
          deviceId: current.store.deviceId(tx) ?? undefined,
          privacyLayers: options.privacy !== undefined ? [options.privacy] : [],
          unpricedFacts: unpriced.facts,
          unpricedTruncated: unpriced.truncated,
        };
      });
    },
    planInputs(asOfMs = Date.now(), provider = "opencode-go") {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx): PlanReadInputs => {
        const { plans, invalidPlanVersionIds, invalidPriceVersionIds, invalidKindVersionIds } =
          lenientPlans(tx);
        // Select the latest usable reset for each supported grid AT the
        // selected instant, before limiting results. Later observations,
        // other providers and unusable resets cannot hide historical rows.
        const resetRows = ["rolling", "weekly", "monthly"].flatMap((key) => queryAll(tx,
          `SELECT o.id, w.window_key, o.observed_at, w.resets_at
           FROM residual_observation o INDEXED BY residual_observation_time_idx
           CROSS JOIN residual_window w ON w.observation_id = o.id AND w.window_key = ?
           WHERE o.account_scope = ? AND o.kind = 'observed' AND w.status = 'ok'
             AND typeof(o.observed_at) = 'integer' AND o.observed_at BETWEEN 0 AND ?
             AND typeof(w.resets_at) = 'integer' AND w.resets_at > ?
             AND w.resets_at <= 9007199254740991
             AND length(o.id) BETWEEN 1 AND 128 AND o.id NOT GLOB '*[^A-Za-z0-9_-]*'
           ORDER BY o.observed_at DESC, o.id DESC LIMIT 1`,
          [key, provider, asOfMs, asOfMs],
        )).sort((a, b) => Number(b["observed_at"]) - Number(a["observed_at"]) ||
          (String(b["id"]) < String(a["id"]) ? -1 : String(b["id"]) > String(a["id"]) ? 1 : 0));
        const residualLimit = options.residualObservationLimit;
        const selectedIds = [...new Set(resetRows.map((row) => row["id"]))];
        const limit = residualLimit !== undefined && Number.isSafeInteger(residualLimit) &&
          residualLimit > 0 ? residualLimit : selectedIds.length;
        const included = new Set(selectedIds.slice(0, limit));
        const residuals: LatestResidualWindowRow[] = resetRows.filter((row) => included.has(row["id"])).map((r) => ({
          observationId: String(r["id"]),
          accountScope: provider,
          kind: "observed",
          observedAtMs: Number(r["observed_at"]),
          windowKey: String(r["window_key"]),
          percentScaled: undefined,
          resetsAtMs: Number(r["resets_at"]),
          status: "ok",
          payloadPercent: undefined,
        }));
        const selectedFacts = current.store.listPricedFacts(tx);
        const unpriced = unpricedCandidates(tx, selectedFacts, options.unpricedLimit);
        return {
          facts: selectedFacts,
          snapshots: current.store.listSnapshots(tx),
          plans,
          invalidPlanVersionIds,
          invalidPriceVersionIds,
          invalidKindVersionIds,
          residuals,
          residualsTruncated: selectedIds.length > limit,
          unpricedFacts: unpriced.facts,
          unpricedTruncated: unpriced.truncated,
          deviceId: current.store.deviceId(tx) ?? undefined,
        };
      });
    },
    ruleInputs() {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx) => ({
        rules: current.store.listRuleAssertions(tx),
      }));
    },
    transferCandidateInputs() {
      if (opened === undefined) throw new Error("forms read: sidecar unavailable");
      const current = opened;
      return current.database.transaction((tx): ExportCandidateInputs => {
        const deviceId = current.store.deviceId(tx);
        const payload = current.store.exportTables(tx) as Record<string, unknown>;
        const cursor = deviceId !== undefined
          ? String(current.store.getIngestState(tx, deviceId)?.cursorRowid ?? 0)
          : "0";
        // Devices from every population the export payload aggregates
        // (revisions, outcomes, launches) — not revisions alone, so
        // launch-only/outcome-only devices are not lost (G13).
        const deviceIds = queryAll(
          tx,
          `SELECT device_id FROM (
             SELECT device_id FROM src_message_revision
             UNION SELECT device_id FROM model_outcome
             UNION SELECT device_id FROM launch
           ) WHERE device_id IS NOT NULL AND device_id <> ''`,
        ).flatMap((r) => {
          const id = r["device_id"];
          return typeof id === "string" && id !== "" ? [id] : [];
        }).sort();
        const hasUnattributed = deviceIds.some((id) => !isOpaqueId(id)) || queryAll(
          tx,
          `SELECT
             (EXISTS(SELECT 1 FROM model_outcome WHERE device_id IS NULL OR device_id = '')
              OR EXISTS(SELECT 1 FROM launch WHERE device_id IS NULL OR device_id = '')) AS e`,
        ).some((r) => Number(r["e"] ?? 0) !== 0);
        return {
          ...(deviceId !== undefined ? { deviceId } : {}),
          cursor,
          payload,
          devices: [
            ...deviceIds.filter(isOpaqueId).map((id) => ({
              deviceId: id,
              origin: (deviceId !== undefined && id === deviceId
                ? "local" : "imported") as "local" | "imported",
              ...(deviceId === undefined || id !== deviceId ? { sourceDeviceId: id } : {}),
            })),
            ...(hasUnattributed ? [{ origin: "unknown" as const }] : []),
          ],
        };
      });
    },
    close() {
      try { opened?.database.close(); } catch { /* already closed */ }
    },
  };
  return port;
}
