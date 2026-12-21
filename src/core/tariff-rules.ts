// Minimal, bounded execution of dated tariff rules stored as immutable
// rule_assertion rows. Only the documented multiplier/rate contract is
// interpreted here; unknown formats or conflicts stay unknown.
//
// Rule contract (category = "multiplier", ruleFormat = TARIFF_RULE_FORMAT):
//   scope_json: { providerId?, modelId?, sourceKind? }
//   value_json: {
//     factorScaled?: non-negative safe integer,
//     when?: TariffPredicate,
//     rateOverrides?: [{ kind, unit, usdMicrosPerMillionTokens,
//                        tierMinContextTokens? }]
//   }
//   effective_from / effective_to on the row bound the application window
//   (several rows with adjacent windows form a schedule).
// An applicable rule multiplies the catalog time/date multiplier once,
// with the same half-up x10,000 rounding; factorScaled 0 is an explicit
// free rule. A rate override supplies the exact list price for one
// (kind, unit) dimension, which is also how a non-token unit gets a
// proven per-million denominator. Conflicting applicable rules never
// pick a winner.

import type { TokenKind, TokenUnit } from "../domain/tokens.js";
import { TOKEN_KINDS, TOKEN_UNITS } from "../domain/tokens.js";
import type { RuleAssertionInput } from "./observations.js";
import {
  evaluateTariffPredicate,
  parseTariffPredicate,
  type Scalar,
  type TariffPredicate,
} from "./tariff-predicate.js";

export const TARIFF_RULE_FORMAT = "modeltally.tariff-rule.v1";

/** One exact rate supplied by a dated rule for a (kind, unit, tier). */
export interface TariffRateOverride {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  /** Exact list price per million `unit`, canonical decimal string. */
  readonly usdMicrosPerMillionTokens: string;
  readonly tierMinContextTokens: number;
  readonly ruleId: string;
}

export type TariffRuleFactor =
  | { readonly status: "none" }
  | {
      readonly status: "resolved";
      readonly factorScaled: number;
      readonly ruleId: string;
      /** Assertion that explicitly set the multiplier; absent when the
       * only matched rules were rate-only (factor is the neutral 10,000). */
      readonly factorRuleId?: string;
      readonly rateOverrides?: readonly TariffRateOverride[];
    }
  | { readonly status: "unknown"; readonly reason: string };

const MAX_RULES = 2048;
/** Bound on input rows scanned, not only on rules that end up relevant. */
const MAX_SCANNED_RULES = 10_000;
const MAX_RULE_JSON = 64 * 1024;
const MAX_RULE_ID = 4096;
const MAX_RATE_OVERRIDES = 256;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function parseJsonValue(text: string | undefined, label: string): unknown {
  if (text === undefined || text === "") return {};
  if (text.length > MAX_RULE_JSON) throw new Error(`${label}: exceeds size limit`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label}: invalid JSON`);
  }
  return parsed;
}

function parseScope(text: string | undefined): {
  providerId?: string;
  modelId?: string;
  sourceKind?: string;
} {
  const raw = parseJsonValue(text, "rule scope");
  if (!isRecord(raw)) throw new Error("rule scope must be an object");
  const out: { providerId?: string; modelId?: string; sourceKind?: string } = {};
  for (const [key, value] of Object.entries(raw)) {
    const field =
      key === "providerId" || key === "provider_id" || key === "provider"
        ? "providerId"
        : key === "modelId" || key === "model_id" || key === "model"
          ? "modelId"
          : key === "sourceKind" || key === "source_kind" || key === "source"
            ? "sourceKind"
            : undefined;
    if (field === undefined || typeof value !== "string" || value.length === 0 || value.length > 200) {
      throw new Error(`rule scope field ${key} is invalid`);
    }
    if (out[field] !== undefined) throw new Error(`rule scope field ${field} is duplicated`);
    out[field] = value;
  }
  return out;
}

interface ParsedRateOverride {
  readonly kind: TokenKind;
  readonly unit: TokenUnit;
  readonly usdMicros: string;
  readonly tierMinContextTokens: number;
}

interface ParsedRuleValue {
  readonly factorScaled: number;
  /** Whether the multiplier was written in the rule, as opposed to the
   * neutral default of a rate-only rule. Only explicit multipliers
   * participate in multiplier conflicts. */
  readonly factorExplicit: boolean;
  readonly when?: TariffPredicate;
  readonly rateOverrides?: readonly ParsedRateOverride[];
}

function parseRateAmount(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("rule rate must be a non-negative safe integer");
    }
    return BigInt(value).toString();
  }
  if (typeof value === "string" && /^\d{1,40}$/.test(value)) {
    return BigInt(value).toString();
  }
  throw new Error("rule rate must be a non-negative integer or decimal string");
}

function parseRateOverrides(value: unknown): readonly ParsedRateOverride[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RATE_OVERRIDES) {
    throw new Error("rule rateOverrides must be a non-empty bounded array");
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new Error(`rule rateOverrides[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (key !== "kind" && key !== "unit" && key !== "usdMicrosPerMillionTokens" &&
          key !== "tierMinContextTokens") {
        throw new Error(`rule rateOverrides[${index}] has unsupported field ${key}`);
      }
    }
    const kind = entry["kind"];
    const unit = entry["unit"];
    if (typeof kind !== "string" || !(TOKEN_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`rule rateOverrides[${index}].kind is not a known token kind`);
    }
    if (typeof unit !== "string" || !(TOKEN_UNITS as readonly string[]).includes(unit)) {
      throw new Error(`rule rateOverrides[${index}].unit is not a known token unit`);
    }
    // `null` is not an absent optional field: only undefined means the
    // documented default of 0.
    const tierRaw = entry["tierMinContextTokens"];
    const tier = tierRaw === undefined ? 0 : tierRaw;
    if (typeof tier !== "number" || !Number.isSafeInteger(tier) || tier < 0) {
      throw new Error(`rule rateOverrides[${index}].tierMinContextTokens must be a non-negative safe integer`);
    }
    const usdMicros = parseRateAmount(entry["usdMicrosPerMillionTokens"]);
    const key = `${kind}\u0000${unit}\u0000${tier}`;
    if (seen.has(key)) throw new Error(`rule rateOverrides[${index}] duplicates ${kind}/${unit}/${tier}`);
    seen.add(key);
    return { kind: kind as TokenKind, unit: unit as TokenUnit, usdMicros, tierMinContextTokens: tier };
  });
}

function parseValue(text: string | undefined): ParsedRuleValue {
  const raw = parseJsonValue(text, "rule value");
  if (!isRecord(raw)) throw new Error("rule value must be an object");
  const keys = Object.keys(raw);
  if (keys.some((key) => key !== "factorScaled" && key !== "when" && key !== "rateOverrides")) {
    throw new Error("rule value has unsupported fields");
  }
  const rateOverrides =
    raw["rateOverrides"] === undefined ? undefined : parseRateOverrides(raw["rateOverrides"]);
  // The predicate is parsed and validated for every rule shape: a
  // rate-only rule must never become unconditional just because it has
  // no multiplier.
  const when = raw["when"] === undefined ? undefined : parseTariffPredicate(raw["when"]);
  const factorScaled = raw["factorScaled"];
  if (factorScaled === undefined) {
    if (rateOverrides === undefined) throw new Error("rule value has neither factorScaled nor rateOverrides");
    return {
      factorScaled: 10_000,
      factorExplicit: false,
      ...(when !== undefined ? { when } : {}),
      ...(rateOverrides !== undefined ? { rateOverrides } : {}),
    };
  }
  if (
    typeof factorScaled !== "number" ||
    !Number.isSafeInteger(factorScaled) ||
    factorScaled < 0
  ) {
    throw new Error("rule factorScaled must be a non-negative safe integer");
  }
  return {
    factorScaled,
    factorExplicit: true,
    ...(when !== undefined ? { when } : {}),
    ...(rateOverrides !== undefined ? { rateOverrides } : {}),
  };
}

export function tariffRuleEffectiveAt(rule: RuleAssertionInput, atMs: number): boolean {
  if (rule.effectiveFromMs !== undefined && atMs < rule.effectiveFromMs) return false;
  if (rule.effectiveToMs !== undefined && atMs >= rule.effectiveToMs) return false;
  return true;
}

export function validateImportedTariffRule(rule: RuleAssertionInput): void {
  if (rule.id.length === 0 || rule.id.length > MAX_RULE_ID ||
      !Number.isSafeInteger(rule.recordedAtMs) || rule.recordedAtMs < 0 ||
      !Number.isSafeInteger(rule.acceptedAtMs) || rule.acceptedAtMs < 0 ||
      [rule.effectiveFromMs, rule.effectiveToMs].some((time) =>
        time !== undefined && (!Number.isSafeInteger(time) || time < 0)) ||
      (rule.effectiveFromMs !== undefined && rule.effectiveToMs !== undefined &&
        rule.effectiveFromMs >= rule.effectiveToMs)) {
    throw new Error("invalid rule identity or time");
  }
  if (rule.ruleFormat === TARIFF_RULE_FORMAT) {
    if (rule.category !== "multiplier") throw new Error("invalid tariff rule category");
    parseScope(rule.scopeJson);
    parseValue(rule.valueJson);
  } else {
    // Unknown formats can be archived; no interpreter is selected for them.
    parseJsonValue(rule.scopeJson, "rule scope");
    parseJsonValue(rule.valueJson, "rule value");
  }
}

export function resolveTariffRuleFactorAt(input: {
  readonly rules: readonly RuleAssertionInput[];
  readonly atMs: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly sourceKind: string;
  readonly predicateInputs?: Readonly<Record<string, Scalar | undefined>>;
}): TariffRuleFactor {
  if (!Number.isSafeInteger(input.atMs) || input.atMs < 0) {
    return { status: "unknown", reason: "invalid_time" };
  }
  if (input.rules.length > MAX_SCANNED_RULES) {
    return { status: "unknown", reason: "rule_limit" };
  }
  const suppliedIds = new Set(input.rules.map((row) => row.id));
  const relevant = new Map<string, RuleAssertionInput>();
  const matched = new Map<string, number>();
  const explicitFactors = new Map<string, number>();
  const overrides = new Map<string, TariffRateOverride>();
  for (const row of input.rules) {
    if ((row.status !== undefined && row.status !== "active") ||
        row.category !== "multiplier" || !tariffRuleEffectiveAt(row, input.atMs)) continue;
    let scope: ReturnType<typeof parseScope>;
    try {
      scope = parseScope(row.scopeJson);
    } catch {
      return { status: "unknown", reason: "invalid_scope" };
    }
    if (
      (scope.providerId !== undefined && scope.providerId !== input.providerId) ||
      (scope.modelId !== undefined && scope.modelId !== input.modelId) ||
      (scope.sourceKind !== undefined && scope.sourceKind !== input.sourceKind)
    ) {
      continue;
    }
    if (relevant.has(row.id) || row.id.length === 0 || row.id.length > MAX_RULE_ID) {
      return { status: "unknown", reason: "invalid_rule_graph" };
    }
    relevant.set(row.id, row);
    if (relevant.size > MAX_RULES) return { status: "unknown", reason: "rule_limit" };
  }
  const complete = new Set<string>();
  for (const row of relevant.values()) {
    const seen = new Set<string>();
    let node: RuleAssertionInput | undefined = row;
    while (node !== undefined && !complete.has(node.id)) {
      if (seen.has(node.id)) return { status: "unknown", reason: "invalid_rule_graph" };
      seen.add(node.id);
      if (
        node.supersedes !== undefined &&
        !relevant.has(node.supersedes) &&
        !suppliedIds.has(node.supersedes)
      ) {
        // A dangling correction reference is an incomplete graph, not
        // the end of the chain.
        return { status: "unknown", reason: "invalid_rule_graph" };
      }
      node = node.supersedes === undefined ? undefined : relevant.get(node.supersedes);
    }
    for (const id of [...seen].reverse()) complete.add(id);
  }
  const superseded = new Set<string>();
  for (const id of [...complete].reverse()) {
    const row = relevant.get(id)!;
    if (superseded.has(id)) {
      if (row.supersedes !== undefined) superseded.add(row.supersedes);
      continue;
    }
    if (row.ruleFormat !== TARIFF_RULE_FORMAT) {
      return { status: "unknown", reason: "unsupported_rule_format" };
    }
    let value: ReturnType<typeof parseValue>;
    try {
      value = parseValue(row.valueJson);
    } catch {
      return { status: "unknown", reason: "invalid_rule_value" };
    }
    if (value.when !== undefined) {
      // Caller inputs first: the canonical identity always wins, so a
      // predicate cannot be made to match another model/provider/source.
      const verdict = evaluateTariffPredicate(value.when, {
        ...(input.predicateInputs ?? {}),
        providerId: input.providerId,
        modelId: input.modelId,
        sourceKind: input.sourceKind,
      });
      if (verdict === "unknown") return { status: "unknown", reason: "predicate_unknown" };
      if (!verdict) continue;
    }
    matched.set(row.id, value.factorScaled);
    // A rate-only rule is neutral, not a multiplier claim: it must not
    // conflict with a separate explicit multiplier.
    if (value.factorExplicit) explicitFactors.set(row.id, value.factorScaled);
    for (const override of value.rateOverrides ?? []) {
      const key = `${override.kind}\u0000${override.unit}\u0000${override.tierMinContextTokens}`;
      const existing = overrides.get(key);
      if (existing !== undefined) {
        // Same dimension and tier: equal rates agree (keep the
        // deterministic smaller assertion ID), different rates never
        // pick a winner.
        if (existing.usdMicrosPerMillionTokens !== override.usdMicros) {
          return { status: "unknown", reason: "conflicting_rules" };
        }
        if (row.id < existing.ruleId) {
          overrides.set(key, { ...existing, ruleId: row.id });
        }
      } else {
        overrides.set(key, {
          kind: override.kind,
          unit: override.unit,
          usdMicrosPerMillionTokens: override.usdMicros,
          tierMinContextTokens: override.tierMinContextTokens,
          ruleId: row.id,
        });
      }
    }
    if (row.supersedes !== undefined) {
      if (superseded.has(row.supersedes)) return { status: "unknown", reason: "conflicting_rules" };
      superseded.add(row.supersedes);
    }
  }
  const heads = [...matched];
  if (heads.length === 0) return { status: "none" };
  const byId = <T,>(a: [string, T], b: [string, T]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const factorHeads = [...explicitFactors].sort(byId);
  const factors = new Set(factorHeads.map(([, factor]) => factor));
  if (factors.size > 1) return { status: "unknown", reason: "conflicting_rules" };
  // With no explicit multiplier the neutral factor is not a claim;
  // provenance then points at the deterministic first matched rule.
  const factor = factorHeads[0]?.[1] ?? 10_000;
  const [id] = heads.sort(byId)[0]!;
  const sortedOverrides = [...overrides.values()].sort((a, b) =>
    a.kind !== b.kind ? (a.kind < b.kind ? -1 : 1)
      : a.unit !== b.unit ? (a.unit < b.unit ? -1 : 1)
        : a.tierMinContextTokens - b.tierMinContextTokens);
  return {
    status: "resolved",
    factorScaled: factor,
    ruleId: id,
    ...(factorHeads.length > 0 ? { factorRuleId: factorHeads[0]![0] } : {}),
    ...(sortedOverrides.length > 0 ? { rateOverrides: sortedOverrides } : {}),
  };
}

/** Combines two x10,000 scaled factors with one half-up rounding. */
export function combineScaledFactors(a: number, b: number): number | undefined {
  if (
    !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0
  ) {
    return undefined;
  }
  if (a === 0 || b === 0) return 0;
  const rounded = (BigInt(a) * BigInt(b) + 5_000n) / 10_000n;
  if (rounded === 0n || rounded > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(rounded);
}
