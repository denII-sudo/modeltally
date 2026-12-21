// Shared hash-route grammar (design §2.3) for the browser client and
// server-side selector validation comments. Dependency-free.
//
// Grammar: "#" + route + optional "?key=value[&key=value...]".
// Split path into segments before decoding (%2F stays one segment).
// Decode once; never reflect raw hash text anywhere — parse results
// carry validated fields only, and failures carry no raw input.

import {
  ARTIFACT_ID_RE, OPAQUE_ID_RE, decodeFormComponent, isoBoundsOrdered,
  isValidPageCursor, validIsoTimestampMs, validTokenValue,
} from "./selector-rules.js";

export type RouteName =
  | "quota" | "spend" | "models" | "modelCard" | "plan" | "rules"
  | "ruleDetail" | "status" | "transfer";

export interface ParsedRoute {
  readonly name: RouteName;
  /** Decoded path params: provider/model for modelCard, id for ruleDetail. */
  readonly pathParams: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
}

export type HashParse =
  | { readonly kind: "route"; readonly route: ParsedRoute }
  | { readonly kind: "not_found" }
  | { readonly kind: "invalid" };

export const ROUTE_QUERY_KEYS: Readonly<Record<RouteName, readonly string[]>> = {
  quota: [],
  spend: ["from", "to", "provider", "model", "device", "basis", "section", "id", "asOf", "clock"],
  models: ["provider", "page"],
  modelCard: ["asOf", "variant", "taskClass", "device"],
  plan: ["asOf", "provider", "tier"],
  rules: ["stored", "inEffect", "superseded", "conflict", "category", "provider", "model", "page", "asOf"],
  ruleDetail: ["asOf"],
  status: ["section", "id"],
  transfer: ["section", "id"],
};

const MALFORMED_PERCENT = /%(?![0-9A-Fa-f]{2})/;

function decodeSegment(raw: string): string | undefined {
  if (MALFORMED_PERCENT.test(raw)) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/** Spend hash-query combination rules (mirrored server-side). */
export function spendQueryComboValid(q: Readonly<Record<string, string>>): boolean {
  const has = (k: string) => q[k] !== undefined;
  const detail = has("section");
  if (has("id") && !detail) return false;
  if (detail && !has("id")) return false;
  if (detail && q["section"] !== "fact" && q["section"] !== "revision") return false;
  if (!detail && (has("asOf") || has("clock"))) return false;
  if (detail) {
    for (const k of ["from", "to", "provider", "model", "device", "basis"]) {
      if (has(k)) return false;
    }
  }
  return true;
}

/** Status hash-query combination rules (mirrored server-side). */
export function statusQueryComboValid(q: Readonly<Record<string, string>>): boolean {
  const has = (k: string) => q[k] !== undefined;
  if (has("id") && q["section"] !== "catalog") return false;
  return true;
}

/** Transfer hash-query combination rules (mirrored server-side). */
export function transferQueryComboValid(q: Readonly<Record<string, string>>): boolean {
  const has = (k: string) => q[k] !== undefined;
  const section = q["section"];
  if (section === undefined) return !has("id");
  if (section === "export") return !has("id");
  if (section === "import" || section === "report") return has("id");
  return false;
}

// --- Value validation (shared rules in selector-rules.ts, also
// used by the server selectors so client/server parity is exact).
// parseHash must never hand raw path/query values to a view: a
// route is only returned when every path parameter and query value
// passes the same shape rules the server enforces. Values are
// rejected as a whole (generic invalid), never echoed. ---
const STATUS_SECTION_VALUES = new Set([
  "source", "sidecar", "identity", "catalog", "ingest", "observations",
  "retention", "launches", "generations", "counts",
]);

function queryValuesValid(routeName: RouteName, query: Readonly<Record<string, string>>): boolean {
  for (const [key, value] of Object.entries(query)) {
    switch (key) {
      case "asOf":
      case "from":
      case "to":
        if (validIsoTimestampMs(value) === undefined) return false;
        break;
      case "provider":
      case "model":
      case "variant":
      case "taskClass":
      case "category":
      case "tier":
        if (!validTokenValue(value)) return false;
        break;
      case "device":
        if (!OPAQUE_ID_RE.test(value)) return false;
        break;
      case "id":
        if (routeName === "transfer") {
          if (!ARTIFACT_ID_RE.test(value)) return false;
        } else if (!OPAQUE_ID_RE.test(value)) return false;
        break;
      case "page":
        if (!isValidPageCursor(value)) return false;
        break;
      case "basis":
        if (!["at_time", "retroactive_estimate", "fallback_assumption", "no_usage"].includes(value)) return false;
        break;
      case "clock":
        if (value !== "accepted" && value !== "recorded") return false;
        break;
      case "stored":
        if (value !== "active" && value !== "imported_unverified") return false;
        break;
      case "inEffect":
      case "superseded":
      case "conflict":
        if (value !== "true" && value !== "false") return false;
        break;
      case "section":
        if (routeName === "status") {
          if (!STATUS_SECTION_VALUES.has(value)) return false;
        }
        // spend/transfer section values are enforced by combo rules.
        break;
      default:
        return false;
    }
  }
  // Spend bounds ordering mirrors the server selector exactly,
  // including its default `to` = read time: a `from` in the future
  // (without an explicit `to`) is invalid on both sides. The
  // client clock only approximates the server read time here; the
  // server remains authoritative for near-boundary values.
  const fromMs = query["from"] !== undefined ? validIsoTimestampMs(query["from"]) : undefined;
  const toMs = query["to"] !== undefined ? validIsoTimestampMs(query["to"]) : undefined;
  if (!isoBoundsOrdered(fromMs, toMs)) return false;
  if (routeName === "spend" && query["to"] === undefined && fromMs !== undefined &&
      fromMs >= Date.now()) return false;
  return true;
}

export function parseHash(hash: string): HashParse {
  if (hash === "" || hash === "#" || hash === "#/") {
    return { kind: "route", route: { name: "quota", pathParams: {}, query: {} } };
  }
  if (!hash.startsWith("#/")) return { kind: "invalid" };
  const rest = hash.slice(2);
  const qIndex = rest.indexOf("?");
  const pathPart = qIndex >= 0 ? rest.slice(0, qIndex) : rest;
  const queryPart = qIndex >= 0 ? rest.slice(qIndex + 1) : undefined;
  const rawSegments = pathPart.split("/");
  if (rawSegments.some((s) => s === "")) return { kind: "invalid" };
  const segments: string[] = [];
  for (const raw of rawSegments) {
    const decoded = decodeSegment(raw);
    if (decoded === undefined || decoded === "") return { kind: "invalid" };
    segments.push(decoded);
  }
  const query: Record<string, string> = {};
  if (queryPart !== undefined && queryPart !== "") {
    // Strict component decoding (shared with the server): invalid
    // UTF-8 or malformed percent sequences reject the whole hash.
    for (const pair of queryPart.split("&")) {
      const eq = pair.indexOf("=");
      const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
      const rawValue = eq >= 0 ? pair.slice(eq + 1) : "";
      const key = decodeFormComponent(rawKey);
      const value = decodeFormComponent(rawValue);
      if (key === undefined || value === undefined) return { kind: "invalid" };
      if (key in query) return { kind: "invalid" };
      query[key] = value;
    }
  }
  const [first, second, third] = segments;
  let route: ParsedRoute | undefined;
  if (segments.length === 1) {
    switch (first) {
      case "quota": route = { name: "quota", pathParams: {}, query }; break;
      case "spend": route = { name: "spend", pathParams: {}, query }; break;
      case "models": route = { name: "models", pathParams: {}, query }; break;
      case "plan": route = { name: "plan", pathParams: {}, query }; break;
      case "rules": route = { name: "rules", pathParams: {}, query }; break;
      case "status": route = { name: "status", pathParams: {}, query }; break;
      case "transfer": route = { name: "transfer", pathParams: {}, query }; break;
      default: return { kind: "not_found" };
    }
  } else if (segments.length === 2 && first === "rules" && second !== undefined) {
    route = { name: "ruleDetail", pathParams: { id: second }, query };
  } else if (segments.length === 3 && first === "models" && second !== undefined && third !== undefined) {
    route = { name: "modelCard", pathParams: { provider: second, model: third }, query };
  } else {
    return { kind: "not_found" };
  }
  const allowed = ROUTE_QUERY_KEYS[route.name];
  for (const key of Object.keys(query)) {
    if (!allowed.includes(key)) return { kind: "invalid" };
  }
  if (route.name === "spend" && !spendQueryComboValid(query)) return { kind: "invalid" };
  if (route.name === "status" && !statusQueryComboValid(query)) return { kind: "invalid" };
  if (route.name === "transfer" && !transferQueryComboValid(query)) return { kind: "invalid" };
  if (route.name === "quota" && Object.keys(query).length > 0) return { kind: "invalid" };
  // Values, not just names/combinations: rejected hashes never reach
  // a view, so no card, link or form field is built from raw input.
  if (route.name === "modelCard" &&
      (!validTokenValue(route.pathParams["provider"] ?? "") ||
       !validTokenValue(route.pathParams["model"] ?? ""))) {
    return { kind: "invalid" };
  }
  if (route.name === "ruleDetail" &&
      !OPAQUE_ID_RE.test(route.pathParams["id"] ?? "")) {
    return { kind: "invalid" };
  }
  if (!queryValuesValid(route.name, query)) return { kind: "invalid" };
  return { kind: "route", route };
}

/** Build a hash link from validated parts (values re-encoded). */
export function buildHash(
  pathSegments: readonly string[],
  query: Readonly<Record<string, string>> = {},
): string {
  const path = pathSegments.map((s) => encodeURIComponent(s)).join("/");
  const qs = new URLSearchParams(query).toString();
  return `#/${path}${qs === "" ? "" : `?${qs}`}`;
}
