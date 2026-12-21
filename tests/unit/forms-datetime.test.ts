import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  formatLocalWithZone, formatUtcOffset, isoToWallInput, localOffsetEastMinutes,
  wallTimeToIso,
} from "../../packages/forms/src/datetime.js";
import { parseIsoTimestampMs } from "../../packages/forms/src/selectors.js";

describe("spend filter datetime conversion", () => {
  test("offset formatting: UTC+3, negative and half-hour offsets", () => {
    assert.equal(formatUtcOffset(180), "+03:00");
    assert.equal(formatUtcOffset(-300), "-05:00");
    assert.equal(formatUtcOffset(330), "+05:30");
    assert.equal(formatUtcOffset(0), "Z");
    assert.throws(() => formatUtcOffset(900));
  });

  test("wall time at UTC+3 converts to the correct instant, never a silent UTC shift", () => {
    const iso = wallTimeToIso("2026-01-15T12:00", 180);
    assert.equal(iso, "2026-01-15T12:00:00+03:00");
    assert.equal(parseIsoTimestampMs(iso), Date.UTC(2026, 0, 15, 9));
    const negative = wallTimeToIso("2026-01-15T12:00", -300);
    assert.equal(parseIsoTimestampMs(negative), Date.UTC(2026, 0, 15, 17));
  });

  test("deep-link round trip: ISO -> wall input -> ISO keeps the instant", () => {
    for (const iso of [
      "2026-01-15T09:00:00+03:00",
      "2026-06-01T00:30:00-05:00",
      "2026-01-15T12:00:00Z",
      "2026-01-15T12:00:30+03:00",
    ]) {
      const offsetMatch = /([+-])(\d{2}):(\d{2})$/.exec(iso);
      const offsetEast = offsetMatch !== null
        ? (offsetMatch[1] === "-" ? -1 : 1) * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3]))
        : 0;
      const wall = isoToWallInput(iso, offsetEast);
      const back = wallTimeToIso(wall, offsetEast);
      assert.equal(parseIsoTimestampMs(back), parseIsoTimestampMs(iso), iso);
    }
    // The +03:00 deep link renders as its own wall time (09:00 in
    // that zone) and submits back to the same instant — no drift.
    const wall = isoToWallInput("2026-01-15T09:00:00+03:00", 180);
    assert.equal(wall, "2026-01-15T09:00");
    assert.equal(wallTimeToIso(wall, 180), "2026-01-15T09:00:00+03:00");
    // The same instant at UTC reads 06:00.
    assert.equal(isoToWallInput("2026-01-15T09:00:00+03:00", 0), "2026-01-15T06:00");
  });

  test("invalid wall times are refused", () => {
    assert.throws(() => wallTimeToIso("2026-01-15 12:00", 0));
    assert.throws(() => wallTimeToIso("garbage", 0));
    assert.throws(() => wallTimeToIso("2026-02-30T12:00", 0));
    assert.throws(() => wallTimeToIso("2026-01-15T12:00:00.0001", 0));
  });

  // Regression (live-browser blocker): V8 throws "Invalid option"
  // when dateStyle/timeStyle combine with timeZoneName in one Intl
  // call; that throw during render froze every view on Loading.
  // formatLocalWithZone must never throw and must keep the zone.
  test("millisecond instants survive the wall-input round trip exactly", () => {
    const wall = isoToWallInput("2026-01-15T12:00:00.500Z", 0);
    assert.equal(wall, "2026-01-15T12:00:00.500");
    assert.equal(
      parseIsoTimestampMs(wallTimeToIso(wall, 0)),
      Date.UTC(2026, 0, 15, 12, 0, 0, 500),
    );
    // Out-of-Date-range values never throw in the formatter.
    assert.equal(formatLocalWithZone(9_000_000_000_000_000), "9000000000000000");
  });

  test("DST spring-gap wall times are rejected, ambiguous fall-back times pass", () => {
    const previousTimezone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    try {
      const gap = "2026-03-08T02:30";
      const gapOffset = localOffsetEastMinutes(gap);
      assert.ok(Number.isNaN(gapOffset));
      assert.throws(() => wallTimeToIso(gap, gapOffset), RangeError);
      const repeated = "2026-11-01T01:30";
      assert.equal(wallTimeToIso(repeated, localOffsetEastMinutes(repeated)), `${repeated}:00-04:00`);
      assert.equal(isoToWallInput(`${repeated}:00-05:00`), repeated);
    } finally {
      if (previousTimezone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = previousTimezone;
    }
  });

  test("formatLocalWithZone never throws in V8 and keeps date, time and zone", () => {
    for (const ms of [0, Date.UTC(2026, 0, 15, 12), Date.UTC(2026, 6, 1, 23, 59, 59)]) {
      const rendered = formatLocalWithZone(ms);
      assert.equal(typeof rendered, "string");
      assert.ok(rendered.length > 0);
      assert.match(rendered, /\d{4}|\d{1,2}:\d{2}/);
      assert.ok(rendered.includes("(") && rendered.includes(")"), rendered);
    }
  });
});
