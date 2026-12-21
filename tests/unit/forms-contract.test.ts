import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  countOf, exactCost, listRate, percent, percentDelta,
} from "../../packages/forms/src/contract.js";
import {
  aggregateEnvelope, knownSection, makeError, makeNotice, makeUnknown,
  partialSection, unknownSection, validateViewEnvelope,
} from "../../packages/forms/src/envelope.js";
import {
  RESOURCE_CODES, SELECTOR_FIELDS, validateMessageParams,
} from "../../packages/forms/src/messages.js";

const OPTS = {
  asOfMs: 1000, generatedAtMs: 1000,
  provenance: { sourceKinds: ["sidecar"] as const },
};

describe("forms DTO value types", () => {
  test("money/percent are unit strings, never numbers or floats", () => {
    assert.deepEqual(exactCost(42n), { unit: "exact_scaled_usd", value: "42" });
    assert.deepEqual(percent("100000000"), { unit: "percent_scaled", value: "100000000" });
    assert.deepEqual(percentDelta(-5n), { unit: "percentage_points_scaled", value: "-5" });
    assert.deepEqual(listRate(10n, "seconds"), {
      unit: "list_USD_micros_per_million", perUnit: "seconds", value: "10",
    });
    assert.equal(countOf(7), "7");
    assert.throws(() => exactCost(-1n));
    assert.throws(() => exactCost("01"));
    assert.throws(() => exactCost("1.5"));
    assert.throws(() => percentDelta("-0"));
    assert.throws(() => countOf(1.5));
    assert.throws(() => listRate(1n, "bogus" as never));
  });
});

describe("forms envelope invariants", () => {
  test("known carries data and omits unknown/error", () => {
    const s = knownSection({ a: 1 }, OPTS);
    assert.equal(s.completeness, "known");
    assert.equal(validateViewEnvelope(s), true);
  });
  test("partial needs nonempty unknown and usable data", () => {
    const s = partialSection({ a: 1 }, [makeUnknown("facts", "insufficient_evidence")], OPTS);
    assert.equal(validateViewEnvelope(s), true);
    assert.throws(() => partialSection({ a: 1 }, [], OPTS));
  });
  test("unknown omits data and needs reasons", () => {
    const s = unknownSection([makeUnknown("view", "request_failed")], {
      ...OPTS, error: makeError("invalid_selector", { field: "section" }),
    });
    assert.equal("data" in s, false);
    assert.equal(validateViewEnvelope(s), true);
    assert.throws(() => unknownSection([], OPTS));
  });
  test("outer aggregation: all known -> known; mixed -> partial; none usable -> unknown without data", () => {
    const k = knownSection({ a: 1 }, OPTS);
    const p = partialSection({ b: 2 }, [makeUnknown("tokens", "insufficient_evidence")], OPTS);
    const u = unknownSection([makeUnknown("source", "no_source")], OPTS);
    const all = aggregateEnvelope({ x: 1 }, [k], OPTS);
    assert.equal(all.completeness, "known");
    assert.equal(validateViewEnvelope(all), true);
    const mixed = aggregateEnvelope({ x: 1 }, [p, u], OPTS);
    assert.equal(mixed.completeness, "partial");
    assert.deepEqual(mixed.unknown?.map((x) => x.code).sort(), ["source", "tokens"]);
    assert.equal(mixed.error, undefined);
    const none = aggregateEnvelope({ x: 1 }, [u], OPTS);
    assert.equal(none.completeness, "unknown");
    assert.equal("data" in none, false);
    assert.equal(validateViewEnvelope(none), true);
  });
  test("failed request at section scope carries error + request_failed reason", () => {
    const s = unknownSection([makeUnknown("sidecar", "request_failed")], {
      ...OPTS, error: makeError("sidecar_missing"),
    });
    assert.equal(s.error?.code, "sidecar_missing");
    assert.equal(validateViewEnvelope(s), true);
  });
});

describe("forms message table", () => {
  test("closed shapes: params must match the table exactly", () => {
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", { field: "section" }), true);
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", { field: "/etc/passwd" }), false);
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", {}), false);
    assert.equal(validateMessageParams("error", "invalid_selector", "error.invalid_selector", { field: "section", extra: "x" }), false);
    assert.equal(validateMessageParams("error", "sidecar_missing", "error.sidecar_missing", { field: "section" }), false);
    assert.equal(validateMessageParams("error", "not_found", "error.not_found", { resource: "spend_fact" }), true);
    assert.equal(validateMessageParams("error", "not_found", "error.not_found", { resource: "C:\\secret.db" }), false);
    assert.equal(validateMessageParams("notice", "observation_reset_passed", "notice.observation_reset_passed", { resetsAtMs: "123" }), true);
    assert.equal(validateMessageParams("notice", "observation_reset_passed", "notice.observation_reset_passed", { resetsAtMs: "12.5" }), false);
    assert.equal(validateMessageParams("unknown", "no_source", "unknown.no_source", undefined), true);
    assert.equal(validateMessageParams("unknown", "no_source", "unknown.no_source", { x: "1" }), false);
    assert.equal(validateMessageParams("error", "bogus", "error.bogus", undefined), false);
    assert.equal(validateMessageParams("error", "sidecar_missing", "notice.sidecar_missing", undefined), false);
  });
  test("partial never carries error; notices require a closed severity", () => {
    const partial = partialSection({ a: 1 }, [makeUnknown("facts", "insufficient_evidence")], OPTS);
    assert.equal("error" in partial, false);
    const withError = { ...partial, error: makeError("internal_error") } as unknown;
    assert.equal(validateViewEnvelope(withError), false);
    const badSeverity = {
      ...knownSection({ a: 1 }, OPTS),
      notices: [{ code: "coverage_provisional", severity: "bogus", messageKey: "notice.coverage_provisional" }],
    } as unknown;
    assert.equal(validateViewEnvelope(badSeverity), false);
    const goodSeverity = {
      ...knownSection({ a: 1 }, OPTS),
      notices: [makeNotice("coverage_provisional", "warning")],
    } as unknown;
    assert.equal(validateViewEnvelope(goodSeverity), true);
  });

  test("amount validation rejects numeric values, missing allowance metadata and extra fields", () => {
    const valid = (data: unknown) => validateViewEnvelope(knownSection(data, OPTS));
    assert.equal(valid({ amt: { unit: "exact_scaled_usd", value: "42" } }), true);
    assert.equal(valid({ amt: { unit: "percent_scaled", value: 42 } }), false);
    assert.equal(valid({ amt: { unit: "exact_scaled_usd", value: "42", perUnit: "tokens" } }), false);
    assert.equal(valid({ amt: { unit: "list_USD_micros_per_million", value: "42" } }), false);
    assert.equal(valid({ amt: { unit: "list_USD_micros_per_million", perUnit: "bogus", value: "42" } }), false);
    assert.equal(valid({ amt: { unit: "list_USD_micros_per_million", perUnit: "tokens", value: "42" } }), true);
    assert.equal(valid({ amt: { unit: "allowance_units", value: "5", planVersionId: "pv1", quantityUnit: "tokens" } }), false);
    assert.equal(valid({ amt: { unit: "allowance_units", value: "5", quantityUnit: "tokens", kind: "input" } }), false);
    assert.equal(valid({ amt: { unit: "allowance_units", value: "5", planVersionId: "pv1", kind: "input" } }), false);
    assert.equal(valid({ amt: { unit: "allowance_units", value: "5", planVersionId: "pv1", quantityUnit: "tokens", kind: "input" } }), true);
    assert.equal(valid({ amt: { unit: "allowance_units", value: "5", planVersionId: "pv1", quantityUnit: "plan_points", kind: "input" } }), false);
    assert.equal(valid({ amt: { unit: "allowance_units", value: "5", planVersionId: "pv1", quantityUnit: "plan_points" } }), true);
    assert.equal(valid({ amt: { unit: "percent_scaled", value: "-1" } }), false);
  });

  test("aggregate freshness is consistent: uniform passes through, stale dominates, mixed is unknown", () => {
    const sec = (freshness: "fresh" | "stale" | "may_be_stale" | "unknown" | "not_applicable") =>
      knownSection({ a: 1 }, { ...OPTS, freshness });
    assert.equal(aggregateEnvelope({}, [sec("fresh"), sec("fresh")], OPTS).freshness, "fresh");
    assert.equal(aggregateEnvelope({}, [sec("not_applicable"), sec("not_applicable")], OPTS).freshness, "not_applicable");
    assert.equal(aggregateEnvelope({}, [sec("stale"), sec("fresh")], OPTS).freshness, "stale");
    assert.equal(aggregateEnvelope({}, [sec("may_be_stale"), sec("fresh")], OPTS).freshness, "may_be_stale");
    assert.equal(aggregateEnvelope({}, [sec("fresh"), sec("not_applicable")], OPTS).freshness, "unknown");
    assert.equal(aggregateEnvelope({}, [sec("fresh"), sec("unknown")], OPTS).freshness, "unknown");
  });

  test("closed field/resource code sets match the registered design table", () => {
    assert.deepEqual([...SELECTOR_FIELDS].sort(), [
      "asOf", "basis", "category", "clock", "conflict", "device", "from", "host",
      "id", "inEffect", "method", "model", "origin", "page", "provider",
      "section", "selector", "stored", "superseded", "taskClass", "tier", "to",
      "variant",
    ]);
    assert.deepEqual([...RESOURCE_CODES].sort(), [
      "catalog_snapshot", "model", "plan", "quota", "report_artifact",
      "revision", "route", "rule", "rules", "spend", "spend_fact", "status",
      "transfer_artifact", "view",
    ]);
  });

  test("negative DTO shapes: known+unknown[], negative counts, rate/unit mismatch, error without request_failed, nested invalid", () => {
    const known = knownSection({ a: 1 }, OPTS);
    // known must omit unknown entirely, even as an empty array.
    assert.equal(validateViewEnvelope({ ...known, unknown: [] }), false);
    // Negative or non-string counts anywhere in data.
    assert.equal(validateViewEnvelope(knownSection({ revisions: "-1" }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ total: -3 }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ revisions: "3" }, OPTS)), true);
    // Fact-line rate denominated in a different unit than the line.
    assert.equal(validateViewEnvelope(knownSection({
      lines: [{
        kind: "input", quantityUnit: "tokens", count: "1",
        rate: { unit: "list_USD_micros_per_million", perUnit: "seconds", value: "1" },
      }],
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      lines: [{
        kind: "input", quantityUnit: "tokens", count: "1",
        rate: { unit: "list_USD_micros_per_million", perUnit: "tokens", value: "1" },
      }],
    }, OPTS)), true);
    // An error must be paired with a request_failed unknown reason.
    const wrongReason = {
      ...unknownSection([makeUnknown("view", "no_source")], OPTS),
      error: makeError("io_failed"),
    };
    assert.equal(validateViewEnvelope(wrongReason), false);
    const rightReason = unknownSection(
      [makeUnknown("view", "request_failed")],
      { ...OPTS, error: makeError("io_failed") },
    );
    assert.equal(validateViewEnvelope(rightReason), true);
    // Nested section envelopes are validated recursively.
    const innerBad = { ...knownSection({ a: 1 }, OPTS), unknown: [] };
    assert.equal(validateViewEnvelope(knownSection({ inner: innerBad }, OPTS)), false);
    const innerGood = knownSection({ a: 1 }, OPTS);
    assert.equal(validateViewEnvelope(knownSection({ inner: innerGood }, OPTS)), true);
    // Null counts and wrong-major nested envelopes are rejected.
    assert.equal(validateViewEnvelope(knownSection({ total: null }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      inner: { ...knownSection({ a: 1 }, OPTS), v: 2 },
    }, OPTS)), false);
    // A Percent shape in an ExactCost field (and vice versa).
    assert.equal(validateViewEnvelope(knownSection({
      amount: { unit: "percent_scaled", value: "100" },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      share: { unit: "exact_scaled_usd", value: "100" },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      amount: { unit: "exact_scaled_usd", value: "100" },
    }, OPTS)), true);
    // Misshapen typed fields are rejected, not skipped.
    assert.equal(validateViewEnvelope(knownSection({ amount: 7 }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ amount: { value: "4" } }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ count: true }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ total: true }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ share: null }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ amount: null }, OPTS)), false);
    // Percent shape in a ListRate field (and valid rate passes).
    assert.equal(validateViewEnvelope(knownSection({
      rate: { unit: "percent_scaled", value: "100" },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      rate: { unit: "list_USD_micros_per_million", perUnit: "tokens", value: "100" },
    }, OPTS)), true);
    // Misshapen counts: objects/arrays where a scalar Count belongs.
    assert.equal(validateViewEnvelope(knownSection({ count: {} }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ count: [] }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ total: {} }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ successes: [] }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      successes: "3",
    }, OPTS)), true);
    // Ambiguous keys keep their collection reading.
    assert.equal(validateViewEnvelope(knownSection({
      models: [{ providerId: "p", modelId: "m" }],
    }, OPTS)), true);
    assert.equal(validateViewEnvelope(knownSection({ models: {} }, OPTS)), false);
    // delta is a PercentDelta, never a plain Percent.
    assert.equal(validateViewEnvelope(knownSection({
      delta: { unit: "percent_scaled", value: "100" },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      delta: { unit: "percentage_points_scaled", value: "-100" },
    }, OPTS)), true);
    // Contextual DTO shapes (Terra major): counts.models is a scalar
    // Count inside the snapshot counts object, never a collection.
    assert.equal(validateViewEnvelope(knownSection({
      counts: { models: [], rates: "1", multipliers: "2" },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      counts: { models: "3", rates: "2", multipliers: "1" },
    }, OPTS)), true);
    // A completeness-shaped record without v is NOT a nested
    // envelope: launches stays a scalar-check failure there, while
    // the real collection reading passes.
    assert.equal(validateViewEnvelope(knownSection({
      launches: { completeness: "known", data: [] },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      launches: [{ runId: "run-1" }],
    }, OPTS)), true);
    assert.equal(validateViewEnvelope(knownSection({
      facts: { completeness: "known", data: [] },
    }, OPTS)), false);
    // Device-activity shape: facts/launches are scalar Counts.
    assert.equal(validateViewEnvelope(knownSection({
      revisions: "1", facts: [], outcomes: "2", launches: "3",
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      revisions: "1", facts: "4", outcomes: "2", launches: [],
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      revisions: "1", facts: "4", outcomes: "2", launches: "3",
    }, OPTS)), true);
    // reportedInterval bounds are Percents, both of them.
    assert.equal(validateViewEnvelope(knownSection({
      reportedInterval: {
        lower: { unit: "exact_scaled_usd", value: "1" },
        upperExclusive: { unit: "percent_scaled", value: "2" },
      },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      reportedInterval: {
        lower: { unit: "percent_scaled", value: "1" },
        upperExclusive: { unit: "exact_scaled_usd", value: "2" },
      },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      reportedInterval: {
        lower: { unit: "percent_scaled", value: "1" },
        upperExclusive: { unit: "percent_scaled", value: "2" },
      },
    }, OPTS)), true);
    // An interval missing a bound is malformed.
    assert.equal(validateViewEnvelope(knownSection({ reportedInterval: {} }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({ reportedInterval: [] }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      reportedInterval: { lower: { unit: "percent_scaled", value: "1" } },
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      reportedInterval: { upperExclusive: { unit: "percent_scaled", value: "2" } },
    }, OPTS)), false);
    // Spend-list shape: models is a collection there, not a Count.
    assert.equal(validateViewEnvelope(knownSection({
      groups: [], models: "1",
    }, OPTS)), false);
    assert.equal(validateViewEnvelope(knownSection({
      groups: [], models: [{ provider: "p", model: "m" }],
    }, OPTS)), true);
    // freshness is a closed enum and required on built envelopes.
    const badFreshness = { ...knownSection({ a: 1 }, OPTS), freshness: "bogus" };
    assert.equal(validateViewEnvelope(badFreshness), false);
    const noFreshness = { ...knownSection({ a: 1 }, OPTS) } as Record<string, unknown>;
    delete noFreshness["freshness"];
    assert.equal(validateViewEnvelope(noFreshness), false);
    for (const ok of ["fresh", "may_be_stale", "stale", "unknown", "not_applicable"]) {
      assert.equal(validateViewEnvelope({ ...knownSection({ a: 1 }, OPTS), freshness: ok }), true);
    }
  });

  test("builders refuse unregistered code/param combinations", () => {
    assert.throws(() => makeError("sidecar_missing", { field: "section" }));
    assert.throws(() => makeNotice("coverage_provisional", "warning", { count: "1" }));
    assert.throws(() => makeUnknown("facts", "not_recorded", { detail: "raw" }));
    assert.deepEqual(makeError("internal_error"), { code: "internal_error", messageKey: "error.internal_error" });
  });
});
