// F6 transfer artifacts (design §3 F6): launch-selected files are
// read exactly once at startup into memory and never re-read per
// request. Paths and filenames exist only in the operator's launch
// configuration — DTOs carry validated ids, fixed generic labels
// and allowlisted parsed summaries only. A failing artifact marks
// only its own section unknown with a safe error code; it never
// stops the server. Validation order is fixed (§3 F6): existence/
// readability, JSON + integer version, supported-version priority,
// header/payload shape + safe timestamps, checksum presence/format,
// checksum verification — then, and only then, a known preview.

import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";
import {
  countOf, isArtifactId, isOpaqueId,
  type ErrorCode, type ExportPreviewView, type ImportPreviewView,
  type ImportReportView, type Section,
} from "./contract.js";
import {
  knownSection, makeError, makeUnknown, partialSection,
  unknownSection, type EnvelopeOptions,
} from "./envelope.js";
import {
  buildExportEnvelope, verifyExportEnvelope,
  EXPORT_SCHEMA_VERSION, EXPORT_SCHEMA_VERSION_LEGACY,
  type ExportEnvelope,
} from "../../../src/core/export.js";

export const ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
export const ARTIFACT_LABELS: Readonly<Record<ArtifactKind, string>> = {
  envelope: "Transfer artifact",
  report: "Import report artifact",
};

export type ArtifactKind = "envelope" | "report";

export interface ArtifactSelection {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly path: string;
}

export interface LoadedArtifact {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly label: string;
  /** Set when launch loading or validation failed (safe code only). */
  readonly errorCode?: ErrorCode;
  readonly preview?: ImportPreviewView;
  readonly report?: ImportReportView;
  /** Report fields present but unusable and dropped (partial honesty). */
  readonly reportDroppedFields?: number;
}

/**
 * Validate launch selections collected from repeatable
 * `--transfer <id>=<path>` / `--report <id>=<path>` argv flags.
 * Ids must match the launch pattern and be unique across both
 * flags; failures throw generic messages (no path or value echo).
 */
export function validateArtifactSelections(
  selections: readonly ArtifactSelection[],
): readonly ArtifactSelection[] {
  const seen = new Set<string>();
  for (const sel of selections) {
    if (!isArtifactId(sel.id)) {
      throw new Error("forms serve: artifact id must match ^[a-z][a-z0-9_-]{0,31}$");
    }
    if (seen.has(sel.id)) {
      throw new Error("forms serve: artifact ids must be unique across --transfer and --report");
    }
    seen.add(sel.id);
    if (sel.path === "") {
      throw new Error("forms serve: artifact selection requires <id>=<path>");
    }
  }
  return selections;
}

/**
 * Collect repeatable `--transfer`/`--report` selections from raw
 * argv (both `--flag value` and `--flag=value` spellings; paths may
 * contain "="). Pure and argv-only by construction: no config file
 * or request body can select an artifact. Errors are generic and
 * never echo a path or value.
 */
export function collectArtifactSelections(
  argv: readonly string[],
): readonly ArtifactSelection[] {
  const selections: ArtifactSelection[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    for (const [flagName, kind] of [["transfer", "envelope"], ["report", "report"]] as const) {
      if (token === `--${flagName}`) {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) {
          throw new Error(`forms serve: --${flagName} requires <id>=<path>`);
        }
        selections.push(parseArtifactFlagValue(kind, value));
        i++;
      } else if (token.startsWith(`--${flagName}=`)) {
        selections.push(parseArtifactFlagValue(kind, token.slice(flagName.length + 3)));
      }
    }
  }
  return validateArtifactSelections(selections);
}

/** Parse one raw `<id>=<path>` flag value (path may contain "="). */
export function parseArtifactFlagValue(
  kind: ArtifactKind,
  raw: string,
): ArtifactSelection {
  const eq = raw.indexOf("=");
  if (eq <= 0 || eq === raw.length - 1) {
    throw new Error("forms serve: artifact selection requires <id>=<path>");
  }
  return validateArtifactSelections([
    { id: raw.slice(0, eq), kind, path: raw.slice(eq + 1) },
  ])[0] as ArtifactSelection;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Export payload entity allowlist: exactly the tables
 * `exportTables` can emit. Arbitrary payload keys are never echoed
 * into DTO counts (a checksum-valid hostile envelope must not be
 * able to smuggle path/secret-shaped entity names into a form).
 */
export const EXPORT_ENTITIES: ReadonlySet<string> = new Set([
  "meta", "src_session", "src_message_revision",
  "price_snapshot", "price_rate", "model_alias", "go_monthly_usage",
  "peak_multiplier", "model_privacy", "plan", "plan_version",
  "revision_norm", "token_count", "msg_cost", "pricing_attempt",
  "residual_observation", "residual_window", "decision_journal",
  "model_outcome", "payload_blob", "observation", "interpretation",
  "rule_assertion", "boundary_evidence", "launch",
]);
/**
 * Import-report table allowlist: the real importable export tables
 * plus `<table>_dropped_existing_snapshot` counters for exactly the
 * five snapshot-child tables import drops (sidecar importTables).
 * A regex alone would accept secret-shaped names
 * (`secret_password_abc`), so membership is explicit; a dropped
 * counter for any other table (e.g. `price_snapshot_...`) is dropped.
 */
const DROPPED_SNAPSHOT_TABLES = [
  "price_rate", "model_alias", "go_monthly_usage", "peak_multiplier", "model_privacy",
] as const;
// Derived from the REAL import counters (sidecar importTables):
// every table it counts (insertAll assignments) plus the five
// dropped-existing-snapshot counters. `meta` is an export-payload
// entity but the CLI import never emits a `meta` counter, so a
// report naming it is dropped as unrecognized, not accepted.
export const REPORT_TABLES: ReadonlySet<string> = new Set([
  ...[...EXPORT_ENTITIES].filter((t) => t !== "meta"),
  ...DROPPED_SNAPSHOT_TABLES.map((t) => `${t}_dropped_existing_snapshot`),
]);
/** Real cursors are rowid strings or opaque ids — never paths. */
const CURSOR_RE = /^[A-Za-z0-9_-]{1,128}$/;

function safeCountValue(v: unknown): string | undefined {
  if (typeof v === "number") {
    return Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
  }
  if (typeof v === "string" && /^(0|[1-9][0-9]*)$/.test(v)) return v;
  return undefined;
}

type EnvelopeValidation =
  | { readonly ok: true; readonly view: ImportPreviewView }
  | { readonly ok: false; readonly code: ErrorCode };

/**
 * Fixed-order envelope validation (§3 F6). Pure over the in-memory
 * artifact text; never touches the filesystem or the sidecar, and
 * never predicts an import result.
 */
export function validateEnvelopeText(text: string): EnvelopeValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, code: "artifact_invalid" };
  }
  if (!isRecord(parsed)) return { ok: false, code: "artifact_invalid" };
  const version = parsed["schemaVersion"];
  if (typeof version !== "number" || !Number.isSafeInteger(version)) {
    return { ok: false, code: "artifact_invalid" };
  }
  if (version !== EXPORT_SCHEMA_VERSION && version !== EXPORT_SCHEMA_VERSION_LEGACY) {
    // Unsupported versions are refused before any shape/checksum work.
    return { ok: false, code: "artifact_version_unsupported" };
  }
  const deviceId = parsed["deviceId"];
  const cursor = parsed["cursor"];
  const exportedAtMs = parsed["exportedAtMs"];
  const payload = parsed["payload"];
  if (typeof exportedAtMs !== "number" || !Number.isSafeInteger(exportedAtMs) ||
      exportedAtMs < 0) {
    return { ok: false, code: "artifact_unsafe_timestamp" };
  }
  if (typeof deviceId !== "string" || !isOpaqueId(deviceId) ||
      typeof cursor !== "string" || !CURSOR_RE.test(cursor) ||
      !isRecord(payload)) {
    return { ok: false, code: "artifact_invalid" };
  }
  const counts: { entity: string; count: string }[] = [];
  for (const [entity, rows] of Object.entries(payload)) {
    if (!EXPORT_ENTITIES.has(entity) || !Array.isArray(rows) ||
        rows.some((row) => !isRecord(row))) {
      // Table rows are objects: [null] (or any non-record row) is
      // a malformed payload even with a valid checksum shape.
      return { ok: false, code: "artifact_invalid" };
    }
    counts.push({ entity, count: String(rows.length) });
  }
  counts.sort((a, b) => a.entity.localeCompare(b.entity));
  const checksum = parsed["payloadChecksum"];
  if (checksum === undefined) return { ok: false, code: "artifact_checksum_missing" };
  if (typeof checksum !== "string" || !/^[0-9a-f]{64}$/.test(checksum)) {
    return { ok: false, code: "artifact_checksum_malformed" };
  }
  const envelope: ExportEnvelope = {
    schemaVersion: version,
    deviceId: deviceId as ExportEnvelope["deviceId"],
    cursor,
    exportedAtMs,
    payloadChecksum: checksum,
    payload,
  };
  if (!verifyExportEnvelope(envelope, sha256Hex)) {
    return { ok: false, code: "artifact_checksum_mismatch" };
  }
  return {
    ok: true,
    view: {
      schemaVersion: version as 2 | 3,
      sourceDeviceId: deviceId,
      cursor,
      exportedAtMs,
      counts,
      importCommand: "modeltally import --file <file> --sidecar <sidecar> --db <db>",
    },
  };
}

type ReportValidation =
  | { readonly ok: true; readonly view: ImportReportView; readonly droppedFields: number }
  | { readonly ok: false; readonly code: ErrorCode };

/**
 * CLI success-report projection: source device, cursor and the
 * inserted/dropped counts exactly as reported. No preview matching
 * is inferred from cursor or device equality.
 */
export function validateReportText(text: string): ReportValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { ok: false, code: "artifact_invalid" };
  }
  if (!isRecord(parsed)) return { ok: false, code: "artifact_invalid" };
  // Fields that are present but unusable are dropped and counted:
  // the section becomes partial (or unknown when nothing usable
  // remains) instead of silently presenting a truncated report.
  let droppedFields = 0;
  const sourceRaw = parsed["sourceDeviceId"];
  const sourceDeviceId = typeof sourceRaw === "string" && isOpaqueId(sourceRaw)
    ? sourceRaw : undefined;
  // Absent expected fields count too: a report carrying only one
  // field is partial, never silently known-complete.
  if (sourceDeviceId === undefined) droppedFields++;
  const cursorRaw = parsed["cursor"];
  const cursor = typeof cursorRaw === "string" && CURSOR_RE.test(cursorRaw)
    ? cursorRaw : undefined;
  if (cursor === undefined) droppedFields++;
  let imported: ImportReportView["imported"];
  if (parsed["imported"] !== undefined) {
    if (!isRecord(parsed["imported"])) return { ok: false, code: "artifact_invalid" };
    const valid: { table: string; count: string }[] = [];
    for (const [table, count] of Object.entries(parsed["imported"])) {
      const value = safeCountValue(count);
      if (!REPORT_TABLES.has(table) || value === undefined) {
        droppedFields++;
        continue;
      }
      valid.push({ table, count: value });
    }
    valid.sort((a, b) => a.table.localeCompare(b.table));
    if (valid.length > 0) imported = valid;
    else droppedFields++;
  } else {
    droppedFields++;
  }
  return {
    ok: true,
    droppedFields,
    view: {
      ...(sourceDeviceId !== undefined ? { sourceDeviceId } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(imported !== undefined ? { imported } : {}),
    },
  };
}

/**
 * Read each selected artifact exactly once. Launch-level failures
 * (missing, non-regular, wrong extension, oversized, unreadable)
 * become that artifact's safe error code; the server still starts.
 */
export function loadArtifacts(
  selections: readonly ArtifactSelection[],
): readonly LoadedArtifact[] {
  validateArtifactSelections(selections);
  return selections.map((sel): LoadedArtifact => {
    const base = { id: sel.id, kind: sel.kind, label: ARTIFACT_LABELS[sel.kind] };
    // One open descriptor per artifact: stat, size cap and content
    // all come from the same fd (no stat/read race). The open is
    // non-blocking where supported so a FIFO cannot hang startup;
    // I/O failures classify as unreadable, content failures as
    // invalid — never conflated. Every per-file failure is isolated
    // to this artifact's safe error code so startup never falls.
    let fd: number | undefined;
    let text: string;
    try {
      try {
        fd = openSync(
          sel.path,
          fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
        );
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        return {
          ...base,
          errorCode: code === "ENOENT" ? "artifact_missing" : "artifact_unreadable",
        };
      }
      let stat;
      try {
        stat = fstatSync(fd);
      } catch {
        return { ...base, errorCode: "artifact_unreadable" };
      }
      if (!stat.isFile()) return { ...base, errorCode: "artifact_unreadable" };
      if (extname(sel.path).toLowerCase() !== ".json") {
        return { ...base, errorCode: "artifact_invalid" };
      }
      if (stat.size > ARTIFACT_MAX_BYTES) {
        return { ...base, errorCode: "artifact_invalid" };
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const buffer = Buffer.alloc(64 * 1024);
      try {
        for (;;) {
          const read = readSync(fd, buffer, 0, buffer.length, null);
          if (read === 0) break;
          total += read;
          if (total > ARTIFACT_MAX_BYTES) {
            return { ...base, errorCode: "artifact_invalid" };
          }
          chunks.push(Buffer.from(buffer.subarray(0, read)));
        }
      } catch {
        return { ...base, errorCode: "artifact_unreadable" };
      }
      text = Buffer.concat(chunks).toString("utf8");
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* already closed */ }
      }
    }
    try {
      if (sel.kind === "envelope") {
        const result = validateEnvelopeText(text);
        return result.ok
          ? { ...base, preview: result.view }
          : { ...base, errorCode: result.code };
      }
      const result = validateReportText(text);
      return result.ok
        ? { ...base, report: result.view, reportDroppedFields: result.droppedFields }
        : { ...base, errorCode: "artifact_invalid" };
    } catch {
      return { ...base, errorCode: "artifact_invalid" };
    }
  });
}

export interface ExportCandidateInputs {
  readonly deviceId?: string | undefined;
  readonly cursor: string;
  readonly payload: Record<string, unknown>;
  /** Distinct device ids present in the export payload population. */
  readonly devices?: readonly {
    readonly deviceId?: string | undefined;
    readonly origin: "local" | "imported" | "unknown";
    readonly sourceDeviceId?: string | undefined;
  }[];
}

function sectionOpts(nowMs: number, extra: Partial<EnvelopeOptions> = {}): EnvelopeOptions {
  return {
    asOfMs: nowMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    freshness: "not_applicable",
    ...extra,
  };
}

/**
 * In-memory export candidate for one read snapshot. The payload
 * itself never leaves the server; only per-entity counts, the
 * candidate checksum and the fixed CLI template are projected.
 */
export function buildExportPreviewSection(
  nowMs: number,
  inputs: ExportCandidateInputs,
): Section<ExportPreviewView> {
  const counts = Object.entries(inputs.payload)
    .flatMap(([entity, rows]) =>
      EXPORT_ENTITIES.has(entity) && Array.isArray(rows)
        ? [{ entity, count: countOf(rows.length) }] : [])
    .sort((a, b) => a.entity.localeCompare(b.entity));
  const previewDevices = inputs.devices !== undefined && inputs.devices.length > 0
    ? inputs.devices
    : inputs.deviceId !== undefined && isOpaqueId(inputs.deviceId)
      ? [{ deviceId: inputs.deviceId, origin: "local" as const }]
      : [{ origin: "unknown" as const }];
  const previewCoverage = {
    scope: "selection" as const,
    devicesIncluded: previewDevices.flatMap((d) =>
      d.deviceId !== undefined && isOpaqueId(d.deviceId) ? [d.deviceId] : []),
    unattributed: previewDevices.some((d) => d.origin === "unknown"),
    complete: previewDevices.length > 0 &&
      previewDevices.every((d) => d.origin !== "unknown"),
  };
  if (inputs.deviceId === undefined || !isOpaqueId(inputs.deviceId)) {
    // Counts stay known without an initialized installation, but no
    // candidate envelope or checksum exists to show.
    return partialSection<ExportPreviewView>(
      { counts, previewAtMs: nowMs },
      [makeUnknown("artifact", "not_recorded")],
      sectionOpts(nowMs, {
        provenance: { sourceKinds: ["sidecar", "transfer_preview"], devices: previewDevices },
        coverage: previewCoverage,
      }),
    );
  }
  const envelope = buildExportEnvelope({
    deviceId: inputs.deviceId as ExportEnvelope["deviceId"],
    cursor: inputs.cursor,
    exportedAtMs: nowMs,
    payload: inputs.payload,
    hash: sha256Hex,
  });
  return knownSection<ExportPreviewView>({
    deviceId: inputs.deviceId,
    counts,
    cursor: inputs.cursor,
    previewAtMs: nowMs,
    payloadChecksum: envelope.payloadChecksum,
    exportCommand: "modeltally export --out <file> --sidecar <sidecar> --db <db>",
  }, sectionOpts(nowMs, {
    provenance: {
      sourceKinds: ["sidecar", "transfer_preview"],
      devices: previewDevices,
    },
    coverage: previewCoverage,
  }));
}

export function artifactErrorSection<T>(
  nowMs: number,
  artifactId: string,
  code: ErrorCode,
): Section<T> {
  return unknownSection([makeUnknown("artifact", "request_failed")], {
    ...sectionOpts(nowMs, { provenance: { sourceKinds: ["transfer_artifact"] } }),
    error: makeError(code, { artifactId }),
  });
}
