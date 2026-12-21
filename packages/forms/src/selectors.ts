// Server-side selector validation (design §4.6 table). The server
// validates names, presence, bounds, syntax and combinations
// independently of the browser; failures never echo raw values.

import { isArtifactId, isOpaqueId, type OpaqueId } from "./contract.js";
import {
  decodeFormComponent, decodePageCursorValue, validIsoTimestampMs, validTokenValue,
} from "./selector-rules.js";
import { isSelectorField, type SelectorField } from "./messages.js";
import { STATUS_SECTION_NAMES, type StatusSectionName } from "./contract.js";
import {
  spendQueryComboValid, statusQueryComboValid, transferQueryComboValid,
} from "./routes.js";

export type QueryParse =
  | { readonly ok: true; readonly params: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly field: SelectorField };

/** Parse a raw query string; repeated keys are invalid. Decoding is
 * strict (shared decodeFormComponent): malformed percent sequences
 * and invalid UTF-8 reject instead of being silently replaced. */
export function parseRawQuery(rawSearch: string): QueryParse {
  const raw = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  const params = new Map<string, string>();
  if (raw === "") return { ok: true, params };
  for (const pair of raw.split("&")) {
    const eq = pair.indexOf("=");
    const key = decodeFormComponent(eq >= 0 ? pair.slice(0, eq) : pair);
    const value = decodeFormComponent(eq >= 0 ? pair.slice(eq + 1) : "");
    if (key === undefined || value === undefined) {
      return { ok: false, field: "selector" };
    }
    if (params.has(key)) {
      return { ok: false, field: isSelectorField(key) ? key : "selector" };
    }
    params.set(key, value);
  }
  return { ok: true, params };
}

export function fieldForKey(key: string): SelectorField {
  return isSelectorField(key) ? key : "selector";
}

/** First key outside the allowed set, mapped to a closed field code. */
export function firstUnknownKey(
  params: ReadonlyMap<string, string>,
  allowed: readonly string[],
): SelectorField | undefined {
  for (const key of params.keys()) {
    if (!allowed.includes(key)) return fieldForKey(key);
  }
  return undefined;
}

/**
 * Bounded token shared with the client route parser
 * (selector-rules): no edge whitespace, controls, or backslash —
 * client and server accept exactly the same token values.
 */
export function isBoundedToken(value: string): boolean {
  return validTokenValue(value);
}

/**
 * Strict ISO 8601 timestamp with explicit offset -> safe UTC ms.
 * Delegates to the shared selector-rules implementation so the
 * browser route parser and the server can never disagree.
 */
export function parseIsoTimestampMs(value: string): number | undefined {
  return validIsoTimestampMs(value);
}

export function parseOpaqueIdParam(
  params: ReadonlyMap<string, string>,
  name: string,
): { readonly ok: true; readonly value: OpaqueId } | { readonly ok: false; readonly field: SelectorField } {
  const value = params.get(name);
  if (value === undefined || !isOpaqueId(value)) {
    return { ok: false, field: fieldForKey(name) };
  }
  return { ok: true, value };
}

export type StatusSelectors =
  | { readonly kind: "summary" }
  | { readonly kind: "section"; readonly section: StatusSectionName }
  | { readonly kind: "catalogDetail"; readonly id: OpaqueId }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parseStatusSelectors(params: ReadonlyMap<string, string>): StatusSelectors {
  const unknown = firstUnknownKey(params, ["section", "id"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const asRecord: Record<string, string> = {};
  for (const [k, v] of params) asRecord[k] = v;
  if (!statusQueryComboValid(asRecord)) {
    return { kind: "invalid", field: params.has("id") ? "id" : "section" };
  }
  const section = params.get("section");
  if (section === undefined) return { kind: "summary" };
  if (!(STATUS_SECTION_NAMES as readonly string[]).includes(section)) {
    return { kind: "invalid", field: "section" };
  }
  const name = section as StatusSectionName;
  const id = params.get("id");
  if (id !== undefined) {
    if (!isOpaqueId(id)) return { kind: "invalid", field: "id" };
    return { kind: "catalogDetail", id };
  }
  return { kind: "section", section: name };
}

export { spendQueryComboValid, transferQueryComboValid };

const SPEND_KEYS = ["from", "to", "provider", "model", "device", "basis", "section", "id", "asOf", "clock"] as const;
const PRICING_BASES = ["at_time", "retroactive_estimate", "fallback_assumption", "no_usage"] as const;

export type SpendSelectors =
  | {
      readonly kind: "list";
      readonly fromMs?: number;
      readonly toMs: number;
      readonly provider?: string;
      readonly model?: string;
      readonly device?: string;
      readonly basis?: string;
    }
  | {
      readonly kind: "detail";
      readonly section: "fact" | "revision";
      readonly id: OpaqueId;
      readonly asOfMs?: number;
      readonly clock: "accepted" | "recorded";
    }
  | { readonly kind: "invalid"; readonly field: SelectorField };

function comboInvalidField(params: ReadonlyMap<string, string>): SelectorField {
  if (params.has("id") && !params.has("section")) return "id";
  if (params.has("section") && !params.has("id")) return "id";
  const section = params.get("section");
  if (section !== undefined && section !== "fact" && section !== "revision") return "section";
  if (!params.has("section")) {
    if (params.has("clock")) return "clock";
    if (params.has("asOf")) return "asOf";
  }
  if (section !== undefined) {
    for (const k of ["from", "to", "provider", "model", "device", "basis"]) {
      if (params.has(k)) return fieldForKey(k);
    }
  }
  return "selector";
}

export function parseSpendSelectors(
  params: ReadonlyMap<string, string>,
  nowMs: number,
): SpendSelectors {
  const unknown = firstUnknownKey(params, SPEND_KEYS);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const record: Record<string, string> = {};
  for (const [k, v] of params) record[k] = v;
  if (!spendQueryComboValid(record)) {
    return { kind: "invalid", field: comboInvalidField(params) };
  }
  const section = params.get("section");
  if (section !== undefined) {
    const id = parseOpaqueIdParam(params, "id");
    if (!id.ok) return { kind: "invalid", field: id.field };
    let asOfMs: number | undefined;
    const asOf = params.get("asOf");
    if (asOf !== undefined) {
      asOfMs = parseIsoTimestampMs(asOf);
      if (asOfMs === undefined) return { kind: "invalid", field: "asOf" };
    }
    const clockRaw = params.get("clock");
    if (clockRaw !== undefined && clockRaw !== "accepted" && clockRaw !== "recorded") {
      return { kind: "invalid", field: "clock" };
    }
    return {
      kind: "detail",
      section: section as "fact" | "revision",
      id: id.value,
      ...(asOfMs !== undefined ? { asOfMs } : {}),
      clock: (clockRaw as "accepted" | "recorded" | undefined) ?? "accepted",
    };
  }
  let fromMs: number | undefined;
  const from = params.get("from");
  if (from !== undefined) {
    fromMs = parseIsoTimestampMs(from);
    if (fromMs === undefined) return { kind: "invalid", field: "from" };
  }
  let toMs = nowMs;
  const to = params.get("to");
  if (to !== undefined) {
    const parsedTo = parseIsoTimestampMs(to);
    if (parsedTo === undefined) return { kind: "invalid", field: "to" };
    toMs = parsedTo;
  }
  if (fromMs !== undefined && fromMs >= toMs) return { kind: "invalid", field: "to" };
  for (const name of ["provider", "model"] as const) {
    const v = params.get(name);
    if (v !== undefined && !isBoundedToken(v)) return { kind: "invalid", field: name };
  }
  const device = params.get("device");
  if (device !== undefined && !isOpaqueId(device)) return { kind: "invalid", field: "device" };
  const basis = params.get("basis");
  if (basis !== undefined && !(PRICING_BASES as readonly string[]).includes(basis)) {
    return { kind: "invalid", field: "basis" };
  }
  return {
    kind: "list",
    ...(fromMs !== undefined ? { fromMs } : {}),
    toMs,
    ...(params.get("provider") !== undefined ? { provider: params.get("provider") } : {}),
    ...(params.get("model") !== undefined ? { model: params.get("model") } : {}),
    ...(device !== undefined ? { device } : {}),
    ...(basis !== undefined ? { basis } : {}),
  };
}

/** Opaque page cursor: base64url of `v1:<offset>`; size is server-fixed. */
export function encodePageCursor(offset: number): string {
  return Buffer.from(`v1:${offset}`, "utf8").toString("base64url");
}
export function decodePageCursor(value: string): number | undefined {
  return decodePageCursorValue(value);
}

export const PAGE_SIZE = 50;

function parseAsOf(
  params: ReadonlyMap<string, string>,
  nowMs: number,
): { readonly ok: true; readonly asOfMs: number } | { readonly ok: false; readonly field: SelectorField } {
  const raw = params.get("asOf");
  if (raw === undefined) return { ok: true, asOfMs: nowMs };
  const parsed = parseIsoTimestampMs(raw);
  if (parsed === undefined) return { ok: false, field: "asOf" };
  return { ok: true, asOfMs: parsed };
}

export type ModelListSelectors =
  | { readonly kind: "ok"; readonly provider?: string; readonly pageOffset: number }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parseModelListSelectors(params: ReadonlyMap<string, string>): ModelListSelectors {
  const unknown = firstUnknownKey(params, ["provider", "page"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const provider = params.get("provider");
  if (provider !== undefined && !isBoundedToken(provider)) return { kind: "invalid", field: "provider" };
  let pageOffset = 0;
  const page = params.get("page");
  if (page !== undefined) {
    const decoded = decodePageCursor(page);
    if (decoded === undefined) return { kind: "invalid", field: "page" };
    pageOffset = decoded;
  }
  return {
    kind: "ok",
    ...(provider !== undefined ? { provider } : {}),
    pageOffset,
  };
}

export type ModelCardSelectors =
  | {
      readonly kind: "ok";
      readonly asOfMs: number;
      readonly variant?: string;
      readonly taskClass?: string;
      readonly device?: string;
    }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parseModelCardSelectors(
  params: ReadonlyMap<string, string>,
  nowMs: number,
): ModelCardSelectors {
  const unknown = firstUnknownKey(params, ["asOf", "variant", "taskClass", "device"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const asOf = parseAsOf(params, nowMs);
  if (!asOf.ok) return { kind: "invalid", field: asOf.field };
  for (const name of ["variant", "taskClass"] as const) {
    const v = params.get(name);
    if (v !== undefined && !isBoundedToken(v)) return { kind: "invalid", field: name };
  }
  const device = params.get("device");
  if (device !== undefined && !isOpaqueId(device)) return { kind: "invalid", field: "device" };
  return {
    kind: "ok",
    asOfMs: asOf.asOfMs,
    ...(params.get("variant") !== undefined ? { variant: params.get("variant") } : {}),
    ...(params.get("taskClass") !== undefined ? { taskClass: params.get("taskClass") } : {}),
    ...(device !== undefined ? { device } : {}),
  };
}

export type PlanSelectors =
  | {
      readonly kind: "ok";
      readonly asOfMs: number;
      readonly provider?: string;
      readonly tier?: string;
    }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parsePlanSelectors(
  params: ReadonlyMap<string, string>,
  nowMs: number,
): PlanSelectors {
  const unknown = firstUnknownKey(params, ["asOf", "provider", "tier"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const asOf = parseAsOf(params, nowMs);
  if (!asOf.ok) return { kind: "invalid", field: asOf.field };
  for (const name of ["provider", "tier"] as const) {
    const v = params.get(name);
    if (v !== undefined && !isBoundedToken(v)) return { kind: "invalid", field: name };
  }
  return {
    kind: "ok",
    asOfMs: asOf.asOfMs,
    ...(params.get("provider") !== undefined ? { provider: params.get("provider") } : {}),
    ...(params.get("tier") !== undefined ? { tier: params.get("tier") } : {}),
  };
}

export type RulesListSelectors =
  | {
      readonly kind: "ok";
      readonly asOfMs: number;
      readonly stored?: "active" | "imported_unverified";
      readonly inEffect?: boolean;
      readonly superseded?: boolean;
      readonly conflict?: boolean;
      readonly category?: string;
      readonly provider?: string;
      readonly model?: string;
      readonly pageOffset: number;
    }
  | { readonly kind: "invalid"; readonly field: SelectorField };

function parseTriState(
  params: ReadonlyMap<string, string>,
  name: string,
): { readonly ok: true; readonly value?: boolean } | { readonly ok: false } {
  const raw = params.get(name);
  if (raw === undefined) return { ok: true };
  if (raw === "true") return { ok: true, value: true };
  if (raw === "false") return { ok: true, value: false };
  return { ok: false };
}

export function parseRulesListSelectors(
  params: ReadonlyMap<string, string>,
  nowMs: number,
): RulesListSelectors {
  const unknown = firstUnknownKey(params,
    ["stored", "inEffect", "superseded", "conflict", "category", "provider", "model", "page", "asOf"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const asOf = parseAsOf(params, nowMs);
  if (!asOf.ok) return { kind: "invalid", field: asOf.field };
  const stored = params.get("stored");
  if (stored !== undefined && stored !== "active" && stored !== "imported_unverified") {
    return { kind: "invalid", field: "stored" };
  }
  const tri: Record<string, boolean | undefined> = {};
  for (const name of ["inEffect", "superseded", "conflict"] as const) {
    const parsed = parseTriState(params, name);
    if (!parsed.ok) return { kind: "invalid", field: name };
    tri[name] = parsed.value;
  }
  for (const name of ["category", "provider", "model"] as const) {
    const v = params.get(name);
    if (v !== undefined && !isBoundedToken(v)) return { kind: "invalid", field: name };
  }
  let pageOffset = 0;
  const page = params.get("page");
  if (page !== undefined) {
    const decoded = decodePageCursor(page);
    if (decoded === undefined) return { kind: "invalid", field: "page" };
    pageOffset = decoded;
  }
  return {
    kind: "ok",
    asOfMs: asOf.asOfMs,
    ...(stored !== undefined ? { stored: stored as "active" | "imported_unverified" } : {}),
    ...(tri["inEffect"] !== undefined ? { inEffect: tri["inEffect"] } : {}),
    ...(tri["superseded"] !== undefined ? { superseded: tri["superseded"] } : {}),
    ...(tri["conflict"] !== undefined ? { conflict: tri["conflict"] } : {}),
    ...(params.get("category") !== undefined ? { category: params.get("category") } : {}),
    ...(params.get("provider") !== undefined ? { provider: params.get("provider") } : {}),
    ...(params.get("model") !== undefined ? { model: params.get("model") } : {}),
    pageOffset,
  };
}

export type RuleDetailSelectors =
  | { readonly kind: "ok"; readonly asOfMs: number }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parseRuleDetailSelectors(
  params: ReadonlyMap<string, string>,
  nowMs: number,
): RuleDetailSelectors {
  const unknown = firstUnknownKey(params, ["asOf"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const asOf = parseAsOf(params, nowMs);
  if (!asOf.ok) return { kind: "invalid", field: asOf.field };
  return { kind: "ok", asOfMs: asOf.asOfMs };
}

export type TransferSelectors =
  | { readonly kind: "summary" }
  | { readonly kind: "export" }
  | { readonly kind: "import"; readonly id: string }
  | { readonly kind: "report"; readonly id: string }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parseTransferSelectors(params: ReadonlyMap<string, string>): TransferSelectors {
  const unknown = firstUnknownKey(params, ["section", "id"]);
  if (unknown !== undefined) return { kind: "invalid", field: unknown };
  const record: Record<string, string> = {};
  for (const [k, v] of params) record[k] = v;
  if (!transferQueryComboValid(record)) {
    return { kind: "invalid", field: params.has("id") && !params.has("section") ? "id" : "section" };
  }
  const section = params.get("section");
  if (section === undefined) return { kind: "summary" };
  if (section === "export") return { kind: "export" };
  if (section !== "import" && section !== "report") {
    return { kind: "invalid", field: "section" };
  }
  const id = params.get("id");
  if (id === undefined || !isArtifactId(id)) {
    return { kind: "invalid", field: "id" };
  }
  return section === "import" ? { kind: "import", id } : { kind: "report", id };
}

export type QuotaSelectors =
  | { readonly kind: "ok" }
  | { readonly kind: "invalid"; readonly field: SelectorField };

export function parseQuotaSelectors(params: ReadonlyMap<string, string>): QuotaSelectors {
  const first = params.keys().next();
  if (!first.done) return { kind: "invalid", field: fieldForKey(first.value) };
  return { kind: "ok" };
}
