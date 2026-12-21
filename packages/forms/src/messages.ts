// Single localization table (design §4.1): per code the allowlisted
// parameter names. The server sends only codes/keys/params, never
// prose; clients own the localized strings. A new code/param/key pair
// requires a change here plus a test.

import {
  ERROR_CODES, NOTICE_CODES, UNKNOWN_REASON_CODES, isOpaqueId, isArtifactId,
  type ErrorCode, type MessageParams, type NoticeCode, type UnknownReasonCode,
} from "./contract.js";

export const SELECTOR_FIELDS = [
  "section", "id", "from", "to", "asOf", "clock", "basis", "provider",
  "model", "device", "page", "variant", "taskClass", "stored", "inEffect",
  "superseded", "conflict", "category", "tier", "selector", "host",
  "origin", "method",
] as const;
export type SelectorField = (typeof SELECTOR_FIELDS)[number];
export function isSelectorField(value: unknown): value is SelectorField {
  return typeof value === "string" && (SELECTOR_FIELDS as readonly string[]).includes(value);
}

export const RESOURCE_CODES = [
  "view", "route", "status", "catalog_snapshot", "quota", "spend",
  "spend_fact", "revision", "model", "plan", "rules", "rule",
  "transfer_artifact", "report_artifact",
] as const;
export type ResourceCode = (typeof RESOURCE_CODES)[number];
export function isResourceCode(value: unknown): value is ResourceCode {
  return typeof value === "string" && (RESOURCE_CODES as readonly string[]).includes(value);
}

/** Param names per `group.code` key. Codes not listed take no params. */
export const MESSAGE_PARAMS: Readonly<Record<string, readonly string[]>> = {
  "error.invalid_selector": ["field"],
  "error.not_found": ["resource"],
  "error.artifact_missing": ["artifactId"],
  "error.artifact_unreadable": ["artifactId"],
  "error.artifact_invalid": ["artifactId"],
  "error.artifact_checksum_missing": ["artifactId"],
  "error.artifact_checksum_malformed": ["artifactId"],
  "error.artifact_checksum_mismatch": ["artifactId"],
  "error.artifact_version_unsupported": ["artifactId"],
  "error.artifact_unsafe_timestamp": ["artifactId"],
  "notice.snapshot_archived": ["snapshotId"],
  "notice.rule_unverified": ["ruleId"],
  "notice.observation_stale": ["observedAtMs"],
  "notice.observation_reset_passed": ["resetsAtMs"],
  "notice.catalog_stale": ["snapshotId"],
  "notice.identity_config_invalid": ["count"],
  "notice.payload_evicted": ["count"],
  "notice.partial_facts_excluded": ["count"],
};

const DECIMAL_INT_RE = /^(0|[1-9][0-9]*)$/;

function paramValueOk(name: string, value: string): boolean {
  switch (name) {
    case "field": return isSelectorField(value);
    case "resource": return isResourceCode(value);
    case "artifactId": return isArtifactId(value);
    case "snapshotId":
    case "ruleId": return isOpaqueId(value);
    case "count":
    case "observedAtMs":
    case "resetsAtMs":
      return DECIMAL_INT_RE.test(value) && Number.isSafeInteger(Number(value));
    default: return false;
  }
}

/**
 * True when `messageKey` matches its code group, the code is in the
 * closed v1 set, and `params` exactly matches the table entry
 * (names and value kinds). Unknown dimensions take no params.
 */
export function validateMessageParams(
  group: "error" | "notice" | "unknown",
  code: string,
  messageKey: string,
  params: MessageParams | undefined,
): boolean {
  if (messageKey !== `${group}.${code}`) return false;
  const known =
    group === "error" ? (ERROR_CODES as readonly string[]).includes(code)
    : group === "notice" ? (NOTICE_CODES as readonly string[]).includes(code)
    : (UNKNOWN_REASON_CODES as readonly string[]).includes(code);
  if (!known) return false;
  const allowed = MESSAGE_PARAMS[messageKey] ?? [];
  const provided = params ?? {};
  const names = Object.keys(provided).sort();
  const expected = [...allowed].sort();
  if (names.length !== expected.length || names.some((n, i) => n !== expected[i])) return false;
  return allowed.every((n) => paramValueOk(n, provided[n] as string));
}

export function errorMessageKey(code: ErrorCode): `error.${ErrorCode}` {
  return `error.${code}`;
}
export function noticeMessageKey(code: NoticeCode): `notice.${NoticeCode}` {
  return `notice.${code}`;
}
export function unknownMessageKey(code: UnknownReasonCode): `unknown.${UnknownReasonCode}` {
  return `unknown.${code}`;
}
