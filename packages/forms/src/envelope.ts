// Envelope builders and invariant validation (design §4.1). Every
// envelope the server emits goes through these builders, which refuse
// code/param combinations outside the message table.

import {
  DIMENSION_CODES, ERROR_CODES, NOTICE_CODES, UNKNOWN_REASON_CODES,
  isSignedScaledInt, isTokenKind, isTokenUnit, SCALED_INT_RE,
  type Completeness, type DimensionCode, type ErrorCode, type ErrorInfo,
  type Freshness, type MessageParams, type Notice, type NoticeCode,
  type Provenance, type Section, type UnknownDimension, type UnknownReasonCode,
  type ViewEnvelope,
} from "./contract.js";
import {
  errorMessageKey, noticeMessageKey, unknownMessageKey, validateMessageParams,
} from "./messages.js";

export interface EnvelopeOptions {
  readonly asOfMs: number;
  readonly generatedAtMs: number;
  readonly freshness?: Freshness;
  readonly provenance: Provenance;
  readonly coverage?: ViewEnvelope<unknown>["coverage"];
  readonly observedAtMs?: number;
  readonly staleAgeMs?: number;
  readonly ttlMs?: number;
  readonly hardStaleMs?: number;
  readonly notices?: readonly Notice[];
}

function checkTimes(opts: EnvelopeOptions): void {
  for (const [name, value] of [
    ["asOfMs", opts.asOfMs], ["generatedAtMs", opts.generatedAtMs],
    ["observedAtMs", opts.observedAtMs], ["staleAgeMs", opts.staleAgeMs],
    ["ttlMs", opts.ttlMs], ["hardStaleMs", opts.hardStaleMs],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new RangeError(`envelope: ${name} must be a safe non-negative integer`);
    }
  }
}

export function makeError(code: ErrorCode, params?: MessageParams): ErrorInfo {
  const key = errorMessageKey(code);
  if (!validateMessageParams("error", code, key, params)) {
    throw new RangeError(`envelope: invalid error params for ${code}`);
  }
  return params === undefined ? { code, messageKey: key } : { code, messageKey: key, params };
}

export function makeNotice(
  code: NoticeCode,
  severity: Notice["severity"],
  params?: MessageParams,
): Notice {
  const key = noticeMessageKey(code);
  if (!validateMessageParams("notice", code, key, params)) {
    throw new RangeError(`envelope: invalid notice params for ${code}`);
  }
  return params === undefined
    ? { code, severity, messageKey: key }
    : { code, severity, messageKey: key, params };
}

export function makeUnknown(
  code: DimensionCode,
  reason: UnknownReasonCode,
  params?: MessageParams,
): UnknownDimension {
  const key = unknownMessageKey(reason);
  if (!validateMessageParams("unknown", reason, key, params)) {
    throw new RangeError(`envelope: invalid unknown params for ${reason}`);
  }
  return params === undefined
    ? { code, reason, messageKey: key }
    : { code, reason, messageKey: key, params };
}

function base<T>(completeness: Completeness, opts: EnvelopeOptions): ViewEnvelope<T> {
  checkTimes(opts);
  return {
    v: 1,
    completeness,
    freshness: opts.freshness ?? "unknown",
    asOfMs: opts.asOfMs,
    generatedAtMs: opts.generatedAtMs,
    ...(opts.observedAtMs !== undefined ? { observedAtMs: opts.observedAtMs } : {}),
    ...(opts.staleAgeMs !== undefined ? { staleAgeMs: opts.staleAgeMs } : {}),
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    ...(opts.hardStaleMs !== undefined ? { hardStaleMs: opts.hardStaleMs } : {}),
    ...(opts.coverage !== undefined ? { coverage: opts.coverage } : {}),
    notices: opts.notices ?? [],
    provenance: opts.provenance,
  };
}

export function knownSection<T>(data: T, opts: EnvelopeOptions): Section<T> {
  return { ...base<T>("known", opts), data };
}

export function partialSection<T>(
  data: T,
  unknown: readonly UnknownDimension[],
  opts: EnvelopeOptions,
): Section<T> {
  // A partial section has usable data; a failed read is unknown.
  // `error` therefore never belongs on a partial envelope (§4.1):
  // section failures that leave usable data are expressed in
  // unknown[] only, and the validator rejects partial+error.
  if (unknown.length === 0) throw new RangeError("envelope: partial needs unknown[]");
  return {
    ...base<T>("partial", opts),
    data,
    unknown,
  };
}

export function unknownSection<T>(
  unknown: readonly UnknownDimension[],
  opts: EnvelopeOptions & { readonly error?: ErrorInfo },
): Section<T> {
  if (unknown.length === 0) throw new RangeError("envelope: unknown needs unknown[]");
  return {
    ...base<T>("unknown", opts),
    unknown,
    ...(opts.error !== undefined ? { error: opts.error } : {}),
  };
}

function aggregateFreshness(sections: readonly Section<unknown>[]): Freshness {
  const values = sections.map((s) => s.freshness);
  if (values.every((f) => f === values[0])) return values[0] ?? "unknown";
  if (values.includes("stale")) return "stale";
  if (values.includes("may_be_stale")) return "may_be_stale";
  // Mixed fresh/not_applicable/unknown has no single freshness
  // claim; the honest aggregate is unknown.
  return "unknown";
}

function dedupeUnknown(
  sections: readonly Section<unknown>[],
): UnknownDimension[] {
  const seen = new Set<string>();
  const out: UnknownDimension[] = [];
  for (const s of sections) {
    for (const u of s.unknown ?? []) {
      const key = `${u.code}|${u.reason}|${JSON.stringify(u.params ?? {})}`;
      if (!seen.has(key)) { seen.add(key); out.push(u); }
    }
  }
  return out;
}

function dedupeNotices(sections: readonly Section<unknown>[]): Notice[] {
  const seen = new Set<string>();
  const out: Notice[] = [];
  for (const s of sections) {
    for (const n of s.notices) {
      const key = `${n.code}|${n.severity}|${JSON.stringify(n.params ?? {})}`;
      if (!seen.has(key)) { seen.add(key); out.push(n); }
    }
  }
  return out;
}

/**
 * Outer envelope over the required sections only (§4.1): known iff
 * every section is known; partial (with deduped unknown union, no
 * outer error) iff some section is usable and some is not; unknown
 * (no data) iff none is usable. Pass `error` only for a whole-request
 * failure, which forces the unknown shape via `wholeFailure`.
 */
export function aggregateEnvelope<T>(
  data: T,
  sections: readonly Section<unknown>[],
  opts: EnvelopeOptions,
): ViewEnvelope<T> {
  const usable = sections.some((s) => s.completeness !== "unknown");
  const allKnown = sections.every((s) => s.completeness === "known");
  const freshness = aggregateFreshness(sections);
  const merged: EnvelopeOptions = {
    ...opts,
    freshness,
    notices: dedupeNotices(sections),
  };
  if (!usable) {
    const unknown = dedupeUnknown(sections);
    // No section survived to carry its error inside data. When every
    // failing section failed for the same diagnostic cause (e.g.
    // sidecar diagnostic mode), that cause is the whole response's
    // failure and is surfaced once at the outer level (§2.2); mixed
    // causes stay section-level only, visible in the unknown union.
    const errors = sections.flatMap((s) => (s.error !== undefined ? [s.error] : []));
    const soleCause = errors.length > 0 &&
      errors.every((e) => e.code === (errors[0] as ErrorInfo).code &&
        JSON.stringify(e.params ?? {}) === JSON.stringify((errors[0] as ErrorInfo).params ?? {}))
      ? (errors[0] as ErrorInfo)
      : undefined;
    return unknownSection<T>(
      unknown.length > 0 ? unknown : [makeUnknown("view", "request_failed")],
      soleCause !== undefined ? { ...merged, error: soleCause } : merged,
    );
  }
  if (allKnown) return knownSection<T>(data, merged);
  return partialSection<T>(data, dedupeUnknown(sections), merged);
}

/** Whole-request failure: outer unknown + error, no data. */
export function wholeFailure<T>(
  unknown: readonly UnknownDimension[],
  error: ErrorInfo,
  opts: EnvelopeOptions,
): ViewEnvelope<T> {
  return unknownSection<T>(unknown, { ...opts, error });
}

// --- Invariant validation (server defense + tests). ---
const DIMENSION_SET = new Set<string>(DIMENSION_CODES);
const REASON_SET = new Set<string>(UNKNOWN_REASON_CODES);
const NOTICE_SET = new Set<string>(NOTICE_CODES);
const ERROR_SET = new Set<string>(ERROR_CODES);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validUnknown(u: unknown): boolean {
  if (!isRecord(u)) return false;
  return typeof u["code"] === "string" && DIMENSION_SET.has(u["code"]) &&
    typeof u["reason"] === "string" && REASON_SET.has(u["reason"]) &&
    validateMessageParams("unknown", u["reason"], String(u["messageKey"] ?? ""),
      u["params"] as MessageParams | undefined);
}
const SEVERITIES = new Set(["info", "warning", "danger"]);

function validNotice(n: unknown): boolean {
  if (!isRecord(n)) return false;
  return typeof n["code"] === "string" && NOTICE_SET.has(n["code"]) &&
    typeof n["severity"] === "string" && SEVERITIES.has(n["severity"]) &&
    validateMessageParams("notice", n["code"], String(n["messageKey"] ?? ""),
      n["params"] as MessageParams | undefined);
}
function validError(e: unknown): boolean {
  if (!isRecord(e)) return false;
  return typeof e["code"] === "string" && ERROR_SET.has(e["code"]) &&
    validateMessageParams("error", e["code"], String(e["messageKey"] ?? ""),
      e["params"] as MessageParams | undefined);
}

function hasExactKeys(v: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(v).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((k, i) => k === expected[i]);
}

function validAmount(v: unknown): boolean {
  if (!isRecord(v) || typeof v["value"] !== "string") return false;
  const unit = v["unit"];
  const plainUnits = [
    "exact_scaled_usd", "percent_scaled", "subscription_USD_micros_per_month",
    "balance_USD_micros", "go_denominator_USD_micros",
  ];
  if (typeof unit === "string" && plainUnits.includes(unit)) {
    // ExactCost and friends carry no perUnit/kind extras.
    return hasExactKeys(v, ["unit", "value"]) && SCALED_INT_RE.test(v["value"]);
  }
  if (unit === "list_USD_micros_per_million") {
    return hasExactKeys(v, ["unit", "perUnit", "value"]) &&
      SCALED_INT_RE.test(v["value"]) && isTokenUnit(v["perUnit"]);
  }
  if (unit === "percentage_points_scaled") {
    return hasExactKeys(v, ["unit", "value"]) && isSignedScaledInt(v["value"]);
  }
  if (unit === "allowance_units") {
    if (typeof v["planVersionId"] !== "string" || v["planVersionId"] === "") return false;
    if (v["quantityUnit"] === "plan_points") {
      // plan_points allowances carry no token kind/unit dimension.
      return hasExactKeys(v, ["unit", "value", "planVersionId", "quantityUnit"]) &&
        SCALED_INT_RE.test(v["value"]);
    }
    return hasExactKeys(v, ["unit", "value", "planVersionId", "quantityUnit", "kind"]) &&
      SCALED_INT_RE.test(v["value"]) &&
      isTokenUnit(v["quantityUnit"]) && isTokenKind(v["kind"]);
  }
  return false;
}

/**
 * Count-typed keys that are ALWAYS scalar Count strings in every DTO
 * (never collections): any present value — number, boolean, null,
 * object or array — must be a non-negative integer string.
 */
const SCALAR_COUNT_KEYS = new Set([
  "count", "tokens", "rows", "revisions", "outcomes", "fullFacts", "partialFacts",
  "unpricedRevisions", "pricingAttempts", "successes", "failures", "total",
  "manual", "automatic", "untaggedFailures", "outcomesSeen",
  "tierMinContextTokens", "sizeBytes", "payloadMaxBytes", "payloadTtlMs",
  "payloadBudgetBytes", "rawDataDays", "observerCommittedMarkerCap",
  "cursorRowid",
]);

/**
 * Keys that are Count in some DTOs and collections (or a nested
 * section envelope) in others, by context: an array value is the
 * collection reading and is left alone; any other present value
 * must be a scalar Count string (envelope-shaped records are
 * validated recursively as sections, not as counts).
 */
const AMBIGUOUS_COUNT_KEYS = new Set([
  "models", "rates", "multipliers", "facts", "launches",
]);

/** Field name -> the single amount unit that field may carry. */
const FIELD_UNIT_EXPECTATIONS: Readonly<Record<string, string>> = {
  amount: "exact_scaled_usd",
  knownSubtotal: "exact_scaled_usd",
  listUsdEquivalent: "exact_scaled_usd",
  usedPercent: "percent_scaled",
  remainingUpperBoundPercent: "percent_scaled",
  shareOfCapPercent: "percent_scaled",
  shareOfMonthPercent: "percent_scaled",
  observedUsedPercent: "percent_scaled",
  computedUsedPercentOfCap: "percent_scaled",
  computed: "percent_scaled",
  reported: "percent_scaled",
  share: "percent_scaled",
  ownShare: "percent_scaled",
  counterfactualShare: "percent_scaled",
  computedShare: "percent_scaled",
  usedSharePercent: "percent_scaled",
  capUsedPercent: "percent_scaled",
  successRate: "percent_scaled",
  capPercent: "percent_scaled",
  delta: "percentage_points_scaled",
  lower: "percent_scaled",
  upperExclusive: "percent_scaled",
  rate: "list_USD_micros_per_million",
  denominator: "go_denominator_USD_micros",
  price: "subscription_USD_micros_per_month",
  eraPrice: "subscription_USD_micros_per_month",
};

function scanAmounts(v: unknown, out: boolean[]): void {
  if (Array.isArray(v)) { for (const x of v) scanAmounts(x, out); return; }
  if (!isRecord(v)) return;
  if ("unit" in v && "value" in v) out.push(validAmount(v));
  // Nested section envelopes must satisfy the same invariants
  // (any envelope-shaped object, including a wrong major version).
  if ("v" in v && "completeness" in v) out.push(validateViewEnvelope(v));
  // Count-typed fields are non-negative integer strings, never
  // negative numbers, signed strings, null, objects or arrays.
  // Scalar-only keys are always checked. Ambiguous keys are checked
  // by DTO CONTEXT (parent shape), not by value shape alone:
  // - the snapshot counts object {models,rates,multipliers}: all
  //   three are scalar Counts there, never collections;
  // - the device-activity entry {revisions,facts,outcomes,launches}:
  //   facts/launches are scalar Counts there;
  // - elsewhere an array value is the collection reading, and a
  //   record carrying v+completeness is a nested section envelope
  //   (validated recursively above — completeness WITHOUT v is not
  //   an envelope and fails the scalar check).
  const isCountsShape = "models" in v && "rates" in v && "multipliers" in v;
  const isDeviceActivityShape = "revisions" in v && "outcomes" in v;
  if ("reportedInterval" in v && v["reportedInterval"] !== undefined) {
    const interval = v["reportedInterval"];
    out.push(isRecord(interval) && hasExactKeys(interval, ["lower", "upperExclusive"]) &&
      [interval["lower"], interval["upperExclusive"]].every(
        (bound) => isRecord(bound) && bound["unit"] === "percent_scaled" && validAmount(bound),
      ));
  }
  for (const [key, value] of Object.entries(v)) {
    if (value === undefined) continue;
    if (SCALAR_COUNT_KEYS.has(key)) {
      out.push(typeof value === "string" && SCALED_INT_RE.test(value));
    } else if (AMBIGUOUS_COUNT_KEYS.has(key)) {
      // Spend-list shape {groups, models}: models is the share
      // collection there — a scalar string is malformed.
      if (key === "models" && "groups" in v) {
        out.push(Array.isArray(value));
        continue;
      }
      const contextualScalar =
        (isCountsShape && (key === "models" || key === "rates" || key === "multipliers")) ||
        (isDeviceActivityShape && (key === "facts" || key === "launches"));
      if (contextualScalar) {
        out.push(typeof value === "string" && SCALED_INT_RE.test(value));
      } else if (!Array.isArray(value) &&
          !(isRecord(value) && "v" in value && "completeness" in value)) {
        out.push(typeof value === "string" && SCALED_INT_RE.test(value));
      }
    }
  }
  // Amount fields have exactly one expected unit each (G1): a
  // Percent in an ExactCost field (or vice versa) is invalid even
  // though both are {unit,value} shapes. Present-but-misshapen
  // values (number, unit-less object, null) are invalid too —
  // the check is not skipped just because the shape is wrong.
  for (const [key, value] of Object.entries(v)) {
    const expected = FIELD_UNIT_EXPECTATIONS[key];
    if (expected !== undefined && value !== undefined) {
      out.push(isRecord(value) && value["unit"] === expected && validAmount(value));
    }
  }
  // A fact line's rate must be denominated in the line's own unit.
  const quantityUnit = v["quantityUnit"];
  const rate = v["rate"];
  if (typeof quantityUnit === "string" && isRecord(rate)) {
    out.push(rate["perUnit"] === quantityUnit);
  }
  for (const x of Object.values(v)) scanAmounts(x, out);
}

const FRESHNESS_VALUES: ReadonlySet<string> = new Set([
  "fresh", "may_be_stale", "stale", "unknown", "not_applicable",
]);

/** Structural §4.1/§4.2 invariants for one envelope (outer or section). */
export function validateViewEnvelope(env: unknown): boolean {
  if (!isRecord(env) || env["v"] !== 1) return false;
  const completeness = env["completeness"];
  if (completeness !== "known" && completeness !== "partial" && completeness !== "unknown") return false;
  // freshness is a closed enum and always present on envelopes
  // this codebase builds (base() defaults it) — arbitrary strings
  // or a missing field are invalid.
  if (typeof env["freshness"] !== "string" || !FRESHNESS_VALUES.has(env["freshness"])) return false;
  for (const k of ["asOfMs", "generatedAtMs"] as const) {
    const val = env[k];
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) return false;
  }
  if (!Array.isArray(env["notices"]) || !(env["notices"] as unknown[]).every(validNotice)) return false;
  if (!isRecord(env["provenance"])) return false;
  const hasData = "data" in env && env["data"] !== undefined;
  const unknown = env["unknown"];
  const hasUnknown = Array.isArray(unknown) && unknown.length > 0;
  if (completeness === "known") {
    // Known carries data and omits unknown entirely (even []).
    if (!hasData || "unknown" in env || "error" in env) return false;
  } else if (completeness === "partial") {
    if (!hasData || !hasUnknown) return false;
    if (!(unknown as unknown[]).every(validUnknown)) return false;
    // error belongs to failed (unknown) scopes only.
    if ("error" in env) return false;
  } else {
    if (hasData || !hasUnknown) return false;
    if (!(unknown as unknown[]).every(validUnknown)) return false;
    if ("error" in env && !validError(env["error"])) return false;
  }
  if (hasUnknown && !(unknown as unknown[]).every(validUnknown)) return false;
  // An error at this scope means a failed request/read/validation:
  // it must be paired with a request_failed unknown dimension.
  if ("error" in env) {
    if (!hasUnknown) return false;
    if (!(unknown as unknown[]).some(
      (u) => isRecord(u) && u["reason"] === "request_failed",
    )) return false;
  }
  const amounts: boolean[] = [];
  if (hasData) scanAmounts(env["data"], amounts);
  return amounts.every(Boolean);
}
