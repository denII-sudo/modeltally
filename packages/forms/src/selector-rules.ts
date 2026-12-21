// Shared dependency-free selector value rules (design §4.6),
// used by BOTH the browser route parser (routes.ts) and the server
// selectors (selectors.ts) so client and server can never disagree
// on whether a value is acceptable. The server remains the
// authority; the client mirrors these shapes to reject invalid
// links before any view is built from raw hash values.

export const CONTROL_RE = /[\u0000-\u001f\u007f]/;
export const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const ARTIFACT_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const PAGE_TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Bounded decoded token: no edge whitespace, controls or backslash.
 * Slash values are validated SEGMENT by segment (shared client/
 * server grammar): empty, '.' and '..' segments reject, so paths
 * can never pose as ids and URL normalization cannot smuggle them;
 * vendor/model-a stays valid. */
export function validTokenValue(value: string): boolean {
  if (value.length === 0 || value.length > 256 || value !== value.trim() ||
      CONTROL_RE.test(value) || value.includes("\\") || value.startsWith("~") ||
      /^[A-Za-z]:/.test(value) || value.includes("://")) return false;
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Strict ISO 8601 timestamp with explicit offset -> safe UTC ms.
 * Rejects normalized dates (2026-02-30), missing offsets, unsafe or
 * pre-epoch values, and sub-millisecond precision.
 */
export function validIsoTimestampMs(value: string): number | undefined {
  const m = ISO_TIMESTAMP_RE.exec(value);
  if (m === null) return undefined;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) {
    return undefined;
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const d = new Date(utcMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day ||
      d.getUTCHours() !== hour || d.getUTCMinutes() !== minute || d.getUTCSeconds() !== second) {
    return undefined;
  }
  const offset = m[8] as string;
  let offsetMs = 0;
  if (offset !== "Z") {
    const sign = offset.startsWith("-") ? -1 : 1;
    const oh = Number(offset.slice(1, 3)), om = Number(offset.slice(4, 6));
    if (oh > 23 || om > 59) return undefined;
    offsetMs = sign * (oh * 3_600_000 + om * 60_000);
  }
  let fracMs = 0;
  if (m[7] !== undefined) {
    const digits = m[7].slice(1);
    fracMs = Number(digits.slice(0, 3).padEnd(3, "0"));
    if (digits.length > 3 && /[1-9]/.test(digits.slice(3))) return undefined;
  }
  const result = utcMs - offsetMs + fracMs;
  if (!Number.isSafeInteger(result) || result < 0) return undefined;
  return result;
}

/** Spend bounds ordering shared by client routes and server selectors. */
export function isoBoundsOrdered(fromMs: number | undefined, toMs: number | undefined): boolean {
  return fromMs === undefined || toMs === undefined || fromMs < toMs;
}

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Decode an opaque page cursor (`v1:<offset>` base64url) without
 * Buffer/atob assumptions, so browser and server agree exactly.
 */
export function decodePageCursorValue(value: string): number | undefined {
  if (!PAGE_TOKEN_RE.test(value) || value.length > 64) return undefined;
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const ch of value) {
    const idx = BASE64URL_ALPHABET.indexOf(ch);
    if (idx < 0) return undefined;
    accumulator = (accumulator << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  let text = "";
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return undefined;
  }
  const m = /^v1:(0|[1-9][0-9]*)$/.exec(text);
  if (m === null) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : undefined;
}

export function isValidPageCursor(value: string): boolean {
  return decodePageCursorValue(value) !== undefined;
}

/**
 * Strict form-query component decoding: `+` becomes space, then
 * percent-decoding must be well-formed UTF-8. URLSearchParams and
 * decodeURI silently replace invalid sequences with U+FFFD, which
 * would let client and server disagree on the value; both parsers
 * use this instead and reject the whole component on failure.
 */
export function decodeFormComponent(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return undefined;
  }
}
