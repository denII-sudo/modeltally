// Datetime conversion for the spend period filters. The browser
// `datetime-local` input carries a wall time with no offset; the
// API requires an explicit offset (§4.6). Conversions therefore
// always attach the numeric UTC offset for the stated wall time,
// and converting an ISO instant back yields the same wall time —
// a deep link re-submitted from the form keeps its instant.

import { validIsoTimestampMs } from "./selector-rules.js";

/** Format an east-of-UTC offset in minutes as `±HH:MM` (or `Z`). */
export function formatUtcOffset(offsetEastMinutes: number): string {
  if (!Number.isSafeInteger(offsetEastMinutes) || Math.abs(offsetEastMinutes) > 14 * 60) {
    throw new RangeError("datetime: offset out of range");
  }
  if (offsetEastMinutes === 0) return "Z";
  const sign = offsetEastMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetEastMinutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(\.\d+)?$/;

/**
 * Attach an explicit offset to a `datetime-local` wall time.
 * The offset must be the offset in effect at that wall time in
 * the zone the user picked it in (the client derives it from
 * `Date` parsing of the same wall string).
 */
export function wallTimeToIso(wall: string, offsetEastMinutes: number): string {
  const m = WALL_RE.exec(wall);
  if (m === null) throw new RangeError("datetime: invalid wall time");
  const seconds = m[6] ?? "00";
  const frac = m[7] ?? "";
  const iso = `${wall.slice(0, 16)}:${seconds}${frac}${formatUtcOffset(offsetEastMinutes)}`;
  // Calendar validity and precision match the selector grammar. The
  // runtime-zone DST gap is detected by localOffsetEastMinutes instead.
  if (validIsoTimestampMs(iso) === undefined) throw new RangeError("datetime: invalid wall time");
  return iso;
}

/**
 * Render an ISO instant as a `datetime-local` wall time at the
 * given offset (default: the runtime local offset at that
 * instant). Seconds are kept when nonzero so a round trip
 * through the form preserves the instant exactly.
 */
export function isoToWallInput(iso: string, offsetEastMinutes?: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const offset = offsetEastMinutes ?? -new Date(ms).getTimezoneOffset();
  const shifted = new Date(ms + offset * 60_000);
  const year = shifted.getUTCFullYear();
  if (!Number.isInteger(year) || year < 1 || year > 9999) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const base = `${String(year).padStart(4, "0")}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
  const seconds = shifted.getUTCSeconds();
  const millis = shifted.getUTCMilliseconds();
  const withSeconds = seconds === 0 && millis === 0
    ? base
    : `${base}:${pad(seconds)}${millis === 0 ? "" : `.${String(millis).padStart(3, "0")}`}`;
  return withSeconds;
}

/**
 * Human local rendering of an instant: medium date + time with the
 * short zone name appended. NOTE: combining dateStyle/timeStyle
 * with timeZoneName in ONE Intl call throws "Invalid option" in
 * V8 (Chromium and Node) — that throw during render left every
 * view stuck on its loading fallback (live-browser regression).
 * Format styles first, then append the zone from formatToParts.
 * Falls back to the ISO string on any Intl failure.
 */
export function formatLocalWithZone(ms: number): string {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(ms);
  const iso = d.toISOString();
  try {
    const base = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium", timeStyle: "medium",
    }).format(d);
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
      .formatToParts(d).find((part) => part.type === "timeZoneName")?.value;
    return zone !== undefined ? `${base} (${zone})` : base;
  } catch {
    return iso;
  }
}

/** Runtime-local offset (east of UTC, minutes) for a wall time.
 * Returns NaN for wall times that do not exist in the runtime
 * zone (DST spring-forward gap): Date parsing silently shifts
 * them by an hour, which the local-fields round trip detects.
 * Ambiguous fall-back times exist (twice) and pass. */
export function localOffsetEastMinutes(wall: string): number {
  const parsed = new Date(wall.length === 16 ? `${wall}:00` : wall);
  if (!Number.isFinite(parsed.getTime())) return Number.NaN;
  const pad = (n: number) => String(n).padStart(2, "0");
  const rendered = `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
  if (rendered !== wall.slice(0, 16)) return Number.NaN;
  return -parsed.getTimezoneOffset();
}
