// F3 rules and approval projections (design §3 F3, §4.6). Stored
// status is projected only for the recognized codes — the raw
// free-form `status` text is never echoed. Derived tri-state
// fields (superseded/inEffect/conflict) are independent of the
// stored status and evaluated at asOf. Unknown formats expose
// safe metadata plus an unknown value, never raw JSON. The GUI
// shows approval command templates only; there is no Run button.

import {
  isOpaqueId, isTokenKind, isTokenUnit, countOf,
  type RuleDetailData, type RuleDerivedStates, type RuleEvidenceRef,
  type RuleListItemView, type RulePredicateView, type RuleScopeView,
  type RuleStoredStatus, type RuleValueView, type Section, type ViewEnvelope,
} from "./contract.js";
import {
  aggregateEnvelope, knownSection, makeNotice, makeUnknown,
  unknownSection, type EnvelopeOptions,
} from "./envelope.js";
import {
  TARIFF_RULE_FORMAT, tariffRuleEffectiveAt, validateImportedTariffRule,
} from "../../../src/core/tariff-rules.js";
import { parseTariffPredicate, type TariffPredicate } from "../../../src/core/tariff-predicate.js";
import type { RuleAssertionInput } from "../../../src/core/observations.js";
import { encodePageCursor, PAGE_SIZE, type RulesListSelectors } from "./selectors.js";

const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_RULE_JSON = 64 * 1024;

function safeToken(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_TOKEN_RE.test(value) ? value : undefined;
}
/** Slash-safe identifier for scope/predicate model+provider ids:
 * '/' is allowed (vendor/model-a is a legitimate model id the
 * core applies), but empty, '.' and '..' segments are rejected
 * so path-shaped values can never pose as ids. */
const SAFE_SLASH_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
function safeSlashToken(value: string | undefined): string | undefined {
  if (value === undefined || !SAFE_SLASH_TOKEN_RE.test(value)) return undefined;
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return undefined;
  }
  return value;
}
function safeMs(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}
function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function storedStatusOf(rule: RuleAssertionInput): RuleStoredStatus {
  return rule.status === "active" ? "active"
    : rule.status === "imported_unverified" ? "imported_unverified"
    : "unknown";
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined || text === "") return {};
  if (text.length > MAX_RULE_JSON) throw new Error("too large");
  return JSON.parse(text) as unknown;
}

/** Typed scope for the supported rule format; undefined when invalid. */
function parseScopeView(rule: RuleAssertionInput): RuleScopeView | undefined {
  let raw: unknown;
  try {
    raw = parseJson(rule.scopeJson);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  const out: { providerId?: string; modelId?: string; sourceKind?: string } = {};
  const seen = new Set<string>();
  for (const [key, value] of Object.entries(raw)) {
    const field =
      key === "providerId" || key === "provider_id" || key === "provider" ? "providerId"
      : key === "modelId" || key === "model_id" || key === "model" ? "modelId"
      : key === "sourceKind" || key === "source_kind" || key === "source" ? "sourceKind"
      : undefined;
    if (field === undefined || typeof value !== "string") return undefined;
    if (seen.has(field)) return undefined;
    seen.add(field);
    // sourceKind is a closed catalog-source enum everywhere it
    // appears (scope as well as predicates): token-shaped unknowns
    // like secret_password_abc are rejected, never echoed.
    if (field === "sourceKind" && !SOURCE_KINDS.has(value)) return undefined;
    // provider/model ids may contain '/' segments (vendor/model-a
    // is applied by the core); validate segment-wise like F4.
    const tok = field === "sourceKind" ? safeToken(value) : safeSlashToken(value);
    if (tok === undefined) return undefined;
    out[field] = tok;
  }
  return out;
}

/**
 * Predicate display allowlist: only the fields the core actually
 * supplies (canonical identity + contextTokens from pricing) may
 * be shown, with values validated per field. Anything else makes
 * the whole value view invalid (safe unknown), never echoed —
 * the core predicate accepts arbitrary field names and strings.
 */
const PREDICATE_FIELDS = new Set(["providerId", "modelId", "sourceKind", "contextTokens"]);
const SECRET_SHAPED_RE = /secret|password|passwd|api[_-]?key|cookie|bearer/i;

const SOURCE_KINDS = new Set(["go", "zen", "modelsdev"]);

function predicateStringValue(field: string, value: string): string | undefined {
  if (!PREDICATE_FIELDS.has(field)) return undefined;
  if (field === "contextTokens") return undefined;
  // sourceKind is a closed catalog-source enum, not a free token:
  // token-shaped unknowns (secret_password_abc) must not pass.
  if (field === "sourceKind") return SOURCE_KINDS.has(value) ? value : undefined;
  if (SECRET_SHAPED_RE.test(value)) return undefined;
  return safeSlashToken(value);
}

function predicateView(p: TariffPredicate): RulePredicateView | undefined {
  if (p.op === "eq") {
    // eq values may be null in the core predicate; the DTO admits
    // only string | number | boolean, so a null invalidates the view.
    if (p.value === null || !PREDICATE_FIELDS.has(p.field)) return undefined;
    if (p.field === "contextTokens") {
      return typeof p.value === "number" && Number.isSafeInteger(p.value) && p.value >= 0
        ? { op: "eq", field: p.field, value: p.value } : undefined;
    }
    if (typeof p.value !== "string") return undefined;
    const shown = predicateStringValue(p.field, p.value);
    return shown === undefined ? undefined : { op: "eq", field: p.field, value: shown };
  }
  if (p.op === "all" || p.op === "any") {
    const args = p.args.flatMap((a) => {
      const v = predicateView(a);
      return v === undefined ? [] : [v];
    });
    return args.length === p.args.length ? { op: p.op, args } : undefined;
  }
  if (p.op === "not") {
    const arg = predicateView(p.arg);
    return arg === undefined ? undefined : { op: "not", arg };
  }
  return undefined;
}

interface ParsedValue {
  readonly view: RuleValueView;
}

function parseValueView(rule: RuleAssertionInput): ParsedValue | undefined {
  let raw: unknown;
  try {
    raw = parseJson(rule.valueJson);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  if (Object.keys(raw).some((k) =>
    k !== "factorScaled" && k !== "when" && k !== "rateOverrides")) return undefined;
  const hasFactor = raw["factorScaled"] !== undefined;
  const hasOverrides = raw["rateOverrides"] !== undefined;
  if (!hasFactor && !hasOverrides) return undefined;
  let factorScaled: string | undefined;
  if (hasFactor) {
    const f = raw["factorScaled"];
    if (typeof f !== "number" || !Number.isSafeInteger(f) || f < 0) return undefined;
    factorScaled = String(f);
  }
  let when: RulePredicateView | undefined;
  if (raw["when"] !== undefined) {
    let pred: TariffPredicate;
    try {
      pred = parseTariffPredicate(raw["when"]);
    } catch {
      return undefined;
    }
    const view = predicateView(pred);
    if (view === undefined) return undefined;
    when = view;
  }
  let rateOverrides: RuleValueView["rateOverrides"];
  if (hasOverrides) {
    const list = raw["rateOverrides"];
    if (!Array.isArray(list) || list.length === 0 || list.length > 256) return undefined;
    const seen = new Set<string>();
    const out: NonNullable<RuleValueView["rateOverrides"]>[number][] = [];
    for (const entry of list) {
      if (!isRecord(entry)) return undefined;
      if (Object.keys(entry).some((k) =>
        k !== "kind" && k !== "unit" && k !== "usdMicrosPerMillionTokens" &&
        k !== "tierMinContextTokens")) return undefined;
      const kind = entry["kind"];
      const unit = entry["unit"];
      if (typeof kind !== "string" || !isTokenKind(kind)) return undefined;
      if (typeof unit !== "string" || !isTokenUnit(unit)) return undefined;
      const tierRaw = entry["tierMinContextTokens"];
      const tier = tierRaw === undefined ? 0 : tierRaw;
      if (typeof tier !== "number" || !Number.isSafeInteger(tier) || tier < 0) return undefined;
      const amountRaw = entry["usdMicrosPerMillionTokens"];
      let amount: string;
      if (typeof amountRaw === "number") {
        if (!Number.isSafeInteger(amountRaw) || amountRaw < 0) return undefined;
        amount = BigInt(amountRaw).toString();
      } else if (typeof amountRaw === "string" && /^\d{1,40}$/.test(amountRaw)) {
        amount = BigInt(amountRaw).toString();
      } else {
        return undefined;
      }
      const key = `${kind}\u0000${unit}\u0000${tier}`;
      if (seen.has(key)) return undefined;
      seen.add(key);
      out.push({
        kind,
        unit,
        usdMicrosPerMillionTokens: amount,
        tierMinContextTokens: countOf(tier),
      });
    }
    rateOverrides = out;
  }
  return {
    view: {
      ...(factorScaled !== undefined ? { factorScaled } : {}),
      ...(when !== undefined ? { when } : {}),
      ...(rateOverrides !== undefined ? { rateOverrides } : {}),
    },
  };
}

/** "valid" supported format, "invalid" supported-but-malformed, else "unsupported". */
function ruleFormatOf(rule: RuleAssertionInput): RuleDetailData["format"] {
  if (rule.ruleFormat !== TARIFF_RULE_FORMAT) return "unsupported";
  try {
    validateImportedTariffRule(rule);
  } catch {
    return "invalid";
  }
  if (parseScopeView(rule) === undefined || parseValueView(rule) === undefined) return "invalid";
  return "modeltally.tariff-rule.v1";
}

/**
 * Scope overlap by core matching semantics: a rule matches a model
 * when each present scope field equals the model's value. Two
 * scopes overlap when no present field disagrees — a provider-wide
 * rule and a model-specific rule for that provider both apply to
 * the model, so their values can conflict there. Unparseable
 * scopes yield undefined (unknown overlap).
 */
function scopesOverlap(
  a: RuleScopeView | undefined,
  b: RuleScopeView | undefined,
): boolean | undefined {
  if (a === undefined || b === undefined) return undefined;
  for (const key of ["providerId", "modelId", "sourceKind"] as const) {
    const av = a[key];
    const bv = b[key];
    if (av !== undefined && bv !== undefined && av !== bv) return false;
  }
  return true;
}
function inEffectAt(rule: RuleAssertionInput, asOfMs: number): boolean | null {
  const from = rule.effectiveFromMs;
  const to = rule.effectiveToMs;
  if ((from !== undefined && !safeMs(from)) || (to !== undefined && !safeMs(to))) return null;
  if (from !== undefined && to !== undefined && to <= from) return null;
  return tariffRuleEffectiveAt(rule, asOfMs);
}

/** Semantic conflict between two valid supported values (core rules):
 * explicit multipliers disagree, or the same rate-override dimension
 * (kind/unit/tier) carries different prices. Rate-only rules never
 * conflict with multiplier rules, disjoint override keys never
 * conflict, and equal values agree. */
function valuesConflict(
  a: RuleValueView,
  b: RuleValueView,
): boolean {
  if (a.factorScaled !== undefined && b.factorScaled !== undefined &&
      a.factorScaled !== b.factorScaled) {
    return true;
  }
  const bByKey = new Map(
    (b.rateOverrides ?? []).map((o) => [`${o.kind}\u0000${o.unit}\u0000${o.tierMinContextTokens}`, o]),
  );
  for (const o of a.rateOverrides ?? []) {
    const other = bByKey.get(`${o.kind}\u0000${o.unit}\u0000${o.tierMinContextTokens}`);
    if (other !== undefined && other.usdMicrosPerMillionTokens !== o.usdMicrosPerMillionTokens) {
      return true;
    }
  }
  return false;
}

export function derivedStatesOf(
  rule: RuleAssertionInput,
  all: readonly RuleAssertionInput[],
  asOfMs: number,
): RuleDerivedStates {
  if (!isOpaqueId(rule.id)) {
    return { asOfMs, superseded: null, inEffect: null, conflict: null };
  }
  const inEffect = inEffectAt(rule, asOfMs);
  const rulesById = new Map(all.map((candidate) => [candidate.id, candidate]));
  const replacementsById = new Map<string, RuleAssertionInput[]>();
  for (const candidate of all) {
    if (candidate.supersedes === undefined) continue;
    const replacements = replacementsById.get(candidate.supersedes) ?? [];
    replacements.push(candidate);
    replacementsById.set(candidate.supersedes, replacements);
  }
  // Follow the same applicable links as pricing. A replacement supersedes
  // the old rule only once the replacement itself is applicable at
  // asOf (accepted AND effective). A future-effective replacement
  // leaves the old rule in effect until its effectiveFrom.
  const supersededByAsOf = (target: RuleAssertionInput): boolean | null => {
    const targetScope = parseScopeView(target);
    let applicable = 0;
    let uncertain = false;
    for (const candidate of replacementsById.get(target.id) ?? []) {
      if (candidate.category !== target.category ||
          (candidate.status !== undefined && candidate.status !== "active") ||
          (safeMs(candidate.acceptedAtMs) && candidate.acceptedAtMs > asOfMs) ||
          inEffectAt(candidate, asOfMs) === false) continue;
      const scope = parseScopeView(candidate);
      if (scopesOverlap(targetScope, scope) === false) continue;
      const coversTarget = targetScope !== undefined && scope !== undefined &&
        (["providerId", "modelId", "sourceKind"] as const).every(
          (field) => scope[field] === undefined || scope[field] === targetScope[field],
        );
      if (!coversTarget || inEffectAt(candidate, asOfMs) !== true ||
          candidate.id === target.id || !isOpaqueId(candidate.id) ||
          ruleFormatOf(candidate) !== TARIFF_RULE_FORMAT ||
          parseValueView(candidate)?.view.when !== undefined) {
        uncertain = true;
      } else {
        applicable++;
      }
    }
    if (uncertain || applicable > 1) return null;
    if (applicable === 1) {
      // Pricing cannot resolve a cycle or a dangling target. If a
      // link's scope or timing makes it ambiguous, don't assert a winner.
      const visited = new Set<string>();
      let node: RuleAssertionInput | undefined = target;
      while (node?.supersedes !== undefined) {
        if (visited.has(node.id)) return null;
        visited.add(node.id);
        const previous = rulesById.get(node.supersedes);
        if (previous === undefined) return null;
        if ((previous.status !== undefined && previous.status !== "active") ||
            previous.category !== target.category || inEffectAt(previous, asOfMs) === false ||
            (safeMs(previous.acceptedAtMs) && previous.acceptedAtMs > asOfMs) ||
            scopesOverlap(targetScope, parseScopeView(previous)) === false) break;
        node = previous;
      }
    }
    return applicable === 1;
  };
  const superseded = supersededByAsOf(rule);
  let conflict: boolean | null = false;
  if (inEffect !== true) {
    conflict = inEffect === false ? false : null;
  } else if (!superseded) {
    const myScope = parseScopeView(rule);
    const myStored = storedStatusOf(rule);
    const mineValid = ruleFormatOf(rule) === "modeltally.tariff-rule.v1";
    const myParsed = mineValid ? parseValueView(rule) : undefined;
    // A lone conditional rule cannot be proven conflict-free: its
    // applicability needs pricing inputs this projection lacks.
    if (superseded === null || myParsed === undefined || myParsed.view.when !== undefined) conflict = null;
    for (const other of all) {
      if (other.id === rule.id) continue;
      if (other.category !== rule.category) continue;
      // Assertions accepted after asOf are not in the graph yet,
      // and already-superseded assertions no longer compete.
      if (!safeMs(other.acceptedAtMs) || other.acceptedAtMs > asOfMs) continue;
      const otherSuperseded = supersededByAsOf(other);
      if (otherSuperseded === true) continue;
      if (inEffectAt(other, asOfMs) !== true) continue;
      const overlap = scopesOverlap(myScope, parseScopeView(other));
      if (overlap === undefined) {
        conflict = null;
        continue;
      }
      if (!overlap) continue;
      // A conflicting value at equal authority makes the resolution
      // unknown; a differently-authoritative assertion does not.
      if (storedStatusOf(other) !== myStored) continue;
      const otherValid = ruleFormatOf(other) === "modeltally.tariff-rule.v1";
      if (!mineValid || !otherValid) {
        conflict = null;
        continue;
      }
      const otherParsed = parseValueView(other);
      if (myParsed === undefined || otherParsed === undefined) {
        conflict = null;
        continue;
      }
      // Predicates cannot be evaluated without pricing inputs in
      // this projection: applicability (hence conflict) is unknown.
      if (superseded === null || otherSuperseded === null ||
          myParsed.view.when !== undefined || otherParsed.view.when !== undefined) {
        conflict = null;
        continue;
      }
      if (valuesConflict(myParsed.view, otherParsed.view)) {
        conflict = true;
        break;
      }
    }
  }
  return { asOfMs, superseded, inEffect, conflict };
}

function evidenceRefs(rule: RuleAssertionInput): RuleEvidenceRef[] | undefined {
  if (rule.evidenceJson === undefined || rule.evidenceJson === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rule.evidenceJson) as unknown;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return [{ kind: "unknown" }];
  return parsed.map((item): RuleEvidenceRef => {
    if (!isRecord(item)) return { kind: "unknown" };
    const kind = item["kind"];
    const idRaw = item["id"] ??
      (kind === "observation" ? item["observationId"] : undefined) ??
      (kind === "boundary_evidence" ? item["boundaryEvidenceId"] : undefined) ??
      (kind === "interpretation" ? item["interpretationId"] : undefined);
    if ((kind === "observation" || kind === "boundary_evidence" ||
        kind === "interpretation") &&
        typeof idRaw === "string" && isOpaqueId(idRaw)) {
      return { kind, id: idRaw };
    }
    return { kind: "unknown" };
  });
}

function listItem(
  rule: RuleAssertionInput,
  derived: RuleDerivedStates,
): RuleListItemView {
  return {
    id: rule.id,
    category: safeToken(rule.category) ?? "unknown",
    storedStatus: storedStatusOf(rule),
    derived,
    ...(safeMs(rule.effectiveFromMs) ? { effectiveFromMs: rule.effectiveFromMs } : {}),
    ...(safeMs(rule.effectiveToMs) ? { effectiveToMs: rule.effectiveToMs } : {}),
  };
}

function scopeMatches(
  rule: RuleAssertionInput,
  provider: string | undefined,
  model: string | undefined,
): boolean {
  if (provider === undefined && model === undefined) return true;
  const scope = parseScopeView(rule);
  if (scope !== undefined) {
    if (provider !== undefined && scope.providerId !== provider) return false;
    if (model !== undefined && scope.modelId !== model) return false;
    return true;
  }
  // Best-effort lenient scope read for unsupported formats; only
  // plain bounded tokens ever match, raw text never leaves.
  try {
    const raw = parseJson(rule.scopeJson);
    if (!isRecord(raw)) return false;
    const p = raw["providerId"] ?? raw["provider_id"] ?? raw["provider"];
    const m = raw["modelId"] ?? raw["model_id"] ?? raw["model"];
    if (provider !== undefined && (typeof p !== "string" || safeSlashToken(p) !== provider)) return false;
    if (model !== undefined && (typeof m !== "string" || safeSlashToken(m) !== model)) return false;
    return true;
  } catch {
    return false;
  }
}

export function buildRulesList(
  nowMs: number,
  rules: readonly RuleAssertionInput[],
  sel: Extract<RulesListSelectors, { kind: "ok" }>,
): ViewEnvelope<{ items: Section<readonly RuleListItemView[]>; nextPage?: string }> {
  const asOfMs = sel.asOfMs;
  const filtered = rules.flatMap((rule) => {
    if (!isOpaqueId(rule.id)) return [];
    const stored = storedStatusOf(rule);
    if (sel.stored !== undefined && stored !== sel.stored) return [];
    if (sel.category !== undefined && rule.category !== sel.category) return [];
    if (!scopeMatches(rule, sel.provider, sel.model)) return [];
    const derived = derivedStatesOf(rule, rules, asOfMs);
    if (sel.inEffect !== undefined && derived.inEffect !== sel.inEffect) return [];
    if (sel.superseded !== undefined && derived.superseded !== sel.superseded) return [];
    if (sel.conflict !== undefined && derived.conflict !== sel.conflict) return [];
    return [listItem(rule, derived)];
  });
  filtered.sort((a, b) => a.id.localeCompare(b.id));
  const pageItems = filtered.slice(sel.pageOffset, sel.pageOffset + PAGE_SIZE);
  const nextOffset = sel.pageOffset + PAGE_SIZE;
  const itemsSection: Section<readonly RuleListItemView[]> = knownSection(pageItems, {
    asOfMs,
    generatedAtMs: nowMs,
    freshness: "not_applicable",
    provenance: { sourceKinds: ["sidecar"] },
    notices: pageItems
      .filter((i) => i.storedStatus === "imported_unverified")
      .map((i) => makeNotice("rule_unverified", "warning", { ruleId: i.id })),
  });
  const data = {
    items: itemsSection,
    ...(nextOffset < filtered.length ? { nextPage: encodePageCursor(nextOffset) } : {}),
  };
  return aggregateEnvelope(data, [itemsSection], {
    asOfMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
  });
}

export function buildRuleDetail(
  nowMs: number,
  rules: readonly RuleAssertionInput[],
  target: RuleAssertionInput,
  asOfMs: number,
): ViewEnvelope<RuleDetailData> {
  const sectionOpts = (extra: Partial<EnvelopeOptions> = {}): EnvelopeOptions => ({
    asOfMs,
    generatedAtMs: nowMs,
    provenance: { sourceKinds: ["sidecar"] },
    freshness: "not_applicable",
    ...extra,
  });
  const format = ruleFormatOf(target);
  const stored = storedStatusOf(target);
  const derived = derivedStatesOf(target, rules, asOfMs);
  const scope = format === "modeltally.tariff-rule.v1" ? parseScopeView(target) : undefined;

  let valueSection: Section<RuleValueView>;
  if (format === "modeltally.tariff-rule.v1") {
    const parsed = parseValueView(target);
    valueSection = parsed !== undefined
      ? knownSection(parsed.view, sectionOpts())
      : unknownSection([makeUnknown("rules", "invalid_data")], sectionOpts());
  } else if (format === "invalid") {
    valueSection = unknownSection([makeUnknown("rules", "invalid_data")], sectionOpts());
  } else {
    valueSection = unknownSection([makeUnknown("rules", "unsupported")], sectionOpts());
  }

  const refs = evidenceRefs(target);
  const evidenceSection: Section<readonly RuleEvidenceRef[]> = refs !== undefined
    ? knownSection(refs, sectionOpts())
    : unknownSection([makeUnknown("rules", "invalid_data")], sectionOpts());

  const hasActiveSuperseder = rules.some((r) =>
    r.supersedes === target.id && storedStatusOf(r) === "active");
  const eligible = stored === "imported_unverified" && format === "modeltally.tariff-rule.v1" &&
    !hasActiveSuperseder && isOpaqueId(target.id);

  const detail: RuleDetailData = {
    id: target.id,
    category: safeToken(target.category) ?? "unknown",
    format,
    storedStatus: stored,
    derived,
    ...(scope !== undefined ? { scope } : {}),
    ...(safeMs(target.effectiveFromMs) ? { effectiveFromMs: target.effectiveFromMs } : {}),
    ...(safeMs(target.effectiveToMs) ? { effectiveToMs: target.effectiveToMs } : {}),
    ...(safeMs(target.recordedAtMs) ? { recordedAtMs: target.recordedAtMs } : {}),
    ...(safeMs(target.acceptedAtMs) ? { acceptedAtMs: target.acceptedAtMs } : {}),
    ...(target.supersedes !== undefined && isOpaqueId(target.supersedes)
      ? { supersedes: target.supersedes } : {}),
    ...(target.corrects !== undefined && isOpaqueId(target.corrects)
      ? { corrects: target.corrects } : {}),
    value: valueSection,
    evidence: evidenceSection,
    ...(eligible
      ? {
          approvalCommand: `modeltally tariff approve --rule ${target.id} --sidecar <sidecar> --db <db>`,
          approvalDryRunCommand: `modeltally tariff approve --rule ${target.id} --dry-run --sidecar <sidecar> --db <db>`,
        }
      : {}),
  };
  const notices = stored === "imported_unverified"
    ? [makeNotice("rule_unverified", "warning", { ruleId: target.id })]
    : [];
  // Outer data is the detail object itself; its value/evidence
  // sections drive outer completeness aggregation.
  return aggregateEnvelope(detail, [valueSection, evidenceSection], {
    ...sectionOpts({ notices }),
    provenance: {
      sourceKinds: ["sidecar"],
      ...(isOpaqueId(target.id) ? { ruleAssertionIds: [target.id] } : {}),
    },
  });
}
