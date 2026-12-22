import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { asDeviceId, asUlid } from "../../src/domain/identity.js";
import { subscriptionPriceUsdMicros } from "../../src/domain/money.js";
import {
  latestPlanVersionAt,
  planVersionAt,
  planVersionKind,
  windowInterval,
  type Plan,
  type WindowSpec,
} from "../../src/domain/plans.js";
import {
  residualEstimated,
  residualFromProvider,
  tightestWindow,
  windowPace,
} from "../../src/core/plan.js";
import {
  compareModelEras,
  comparePlanEras,
  computedModelShares,
  factQuotaShareScaled,
  reconcileModelShares,
  reconcileWindows,
  totalComputedShare,
  windowPercentFromMonthlyShare,
  type Coverage,
} from "../../src/core/reconcile.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import { setCatalogProviderAliases } from "../../src/core/policy.js";
import {
  buildExportEnvelope,
  dedupeById,
  verifyExportEnvelope,
} from "../../src/core/export.js";
import { createHash } from "node:crypto";

const MONDAY_ANCHOR = Date.UTC(2026, 0, 5); // Monday 2026-01-05 00:00 UTC

describe("window intervals (UTC)", () => {
  const weekly: WindowSpec = {
    key: "weekly", kind: "fixed", lengthMs: 7 * 24 * 3600_000,
    anchorMs: MONDAY_ANCHOR, capPercent: 50,
  };

  test("fixed weekly interval aligns to Monday anchor", () => {
    const wed = windowInterval(weekly, Date.UTC(2026, 0, 7, 12));
    assert.equal(wed.startMs, MONDAY_ANCHOR);
    assert.equal(wed.endMs, MONDAY_ANCHOR + 7 * 24 * 3600_000);
    const nextMon = windowInterval(weekly, Date.UTC(2026, 0, 12, 0, 0, 0, 1));
    assert.equal(nextMon.startMs, MONDAY_ANCHOR + 7 * 24 * 3600_000);
  });

  test("calendar monthly clamps anchor day 31 in February", () => {
    const monthly: WindowSpec = {
      key: "monthly", kind: "calendarMonthly", anchorMs: Date.UTC(2026, 0, 31), capPercent: 100,
    };
    // Anchor day 31 clamps: the Feb interval is [Jan 31, Feb 28).
    const feb = windowInterval(monthly, Date.UTC(2026, 1, 15));
    assert.equal(feb.startMs, Date.UTC(2026, 0, 31));
    assert.equal(feb.endMs, Date.UTC(2026, 1, 28));
    const jan = windowInterval(monthly, Date.UTC(2026, 0, 31, 12));
    assert.equal(jan.startMs, Date.UTC(2026, 0, 31));
    assert.equal(jan.endMs, Date.UTC(2026, 1, 28));
  });

  test("calendar monthly preserves anchor time-of-day", () => {
    const anchor = Date.UTC(2027, 0, 12, 16, 21, 42);
    const monthly: WindowSpec = {
      key: "monthly", kind: "calendarMonthly", anchorMs: anchor, capPercent: 100,
    };
    const interval = windowInterval(monthly, Date.UTC(2026, 11, 20));
    assert.equal(interval.startMs, Date.UTC(2026, 11, 12, 16, 21, 42));
    assert.equal(interval.endMs, anchor);
  });

  test("invalid specs rejected", () => {
    assert.throws(
      () => windowInterval({ key: "x", kind: "fixed", anchorMs: 0, capPercent: 10 }, 0),
      RangeError,
    );
    assert.throws(
      () => windowInterval({ key: "x", kind: "fixed", lengthMs: 1000, anchorMs: 0, capPercent: 0 }, 0),
      RangeError,
    );
  });
});

describe("plan versions and caps", () => {
  const plan: Plan = {
    id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    providerId: "opencode-go",
    tierKey: "go",
    versions: [
      {
        id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV"), version: 1,
        monthlyPriceUsdMicros: subscriptionPriceUsdMicros(10_000_000),
        effectiveFromMs: 1000, tierKey: "go", windows: [],
      },
      {
        id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FCV"), version: 2,
        monthlyPriceUsdMicros: subscriptionPriceUsdMicros(20_000_000),
        effectiveFromMs: 5000, tierKey: "go-plus", windows: [],
      },
    ],
  };

  test("planVersionAt picks latest effective version", () => {
    assert.equal(planVersionAt(plan, 999), undefined);
    assert.equal(planVersionAt(plan, 1000)?.version, 1);
    assert.equal(planVersionAt(plan, 4999)?.version, 1);
    assert.equal(planVersionAt(plan, 5000)?.version, 2);
  });

  test("latestPlanVersionAt breaks ties across plans deterministically", () => {
    const make = (id: string, version: number, tier: string, fromMs = 1000): Plan => ({
      id: asUlid(id),
      providerId: "opencode-go",
      tierKey: tier,
      versions: [{
        id: asUlid(id), version,
        monthlyPriceUsdMicros: subscriptionPriceUsdMicros(1),
        effectiveFromMs: fromMs, tierKey: tier, windows: [],
      }],
    });
    const a = make("01ARZ3NDEKTSV4RRFFQ69G5FAV", 1, "go");
    const b = make("01ARZ3NDEKTSV4RRFFQ69G5FBV", 2, "go-plus");
    // Same start: higher version wins regardless of input order.
    assert.equal(latestPlanVersionAt([a, b], 1000)?.plan.id, b.id);
    assert.equal(latestPlanVersionAt([b, a], 1000)?.plan.id, b.id);
    // Same version: tier key, then plan id.
    const c = make("01ARZ3NDEKTSV4RRFFQ69G5FCV", 2, "go");
    assert.equal(latestPlanVersionAt([c, b], 1000)?.plan.id, b.id);
    assert.equal(latestPlanVersionAt([c, a], 1000)?.plan.id, c.id);
    // A later start always wins over version.
    const later = make("01ARZ3NDEKTSV4RRFFQ69G5FDV", 1, "go", 2000);
    assert.equal(latestPlanVersionAt([b, later], 2000)?.plan.id, later.id);
  });

});

describe("pace and residual", () => {
  const coverage: Coverage = { devicesIncluded: [asDeviceId("01ARZ3NDEKTSV4RRFFQ69G5FAV")], complete: false };

  test("pace sums usage inside the window and estimates exhaustion", () => {
    const spec: WindowSpec = {
      key: "rolling", kind: "fixed", lengthMs: 5 * 3600_000,
      anchorMs: Date.UTC(2026, 0, 5, 0), capPercent: 20,
    };
    const pace = windowPace({
      spec, atMs: Date.UTC(2026, 0, 5, 1),
      usage: [
        { timestampMs: Date.UTC(2026, 0, 5, 0, 30), sharePercentScaled: 5_000_000n },
        { timestampMs: Date.UTC(2026, 0, 4, 23, 0), sharePercentScaled: 9_000_000n }, // outside
      ],
    });
    assert.equal(pace.usedPercentScaled, 5_000_000n);
    assert.equal(pace.minutesToReset, 240);
    // 5% used in 60 min of a 20% cap -> 15% left at 5%/h -> 180 min
    assert.equal(pace.minutesToExhaustionAtPace, 180);
    assert.equal(tightestWindow([pace])?.spec.key, "rolling");
  });

  test("pace intervalOverride keeps all-history pace consistent with percent", () => {
    const spec: WindowSpec = {
      key: "monthly", kind: "calendarMonthly",
      anchorMs: Date.UTC(2027, 0, 12, 16, 21, 42), capPercent: 100,
    };
    const usage = [{ timestampMs: Date.UTC(2026, 0, 1), sharePercentScaled: 30_000_000n }];
    const grid = windowPace({ spec, atMs: Date.UTC(2026, 11, 14), usage });
    assert.equal(grid.usedPercentScaled, 0n); // January point outside current month grid
    const overridden = windowPace({
      spec, atMs: Date.UTC(2026, 11, 14), usage,
      intervalOverride: { startMs: 0, endMs: Date.UTC(2026, 11, 14) },
    });
    assert.equal(overridden.usedPercentScaled, 30_000_000n);
  });

  test("positive usage never truncates to 0% of the cap", () => {
    const spec: WindowSpec = {
      key: "rolling", kind: "fixed", lengthMs: 3600_000, anchorMs: 0, capPercent: 3,
    };
    const pace = windowPace({
      spec, atMs: 1000, usage: [{ timestampMs: 500, sharePercentScaled: 1n }],
    });
    // 1e8 / 3e6 rounds up to 34, not down to 33.
    assert.equal(pace.capUsedPercentScaled, 34n);
    assert.equal(windowPercentFromMonthlyShare(1n, 3), 34n);
    // Exact divisions are unchanged.
    assert.equal(windowPercentFromMonthlyShare(48_000_000n, 50), 96_000_000n);
  });

  test("fallback_assumption facts never contribute to quota share", () => {
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
        goMonthlyUsageUsdMicros: { go: 15_000_000n },
      }],
    };
    const base = {
      providerId: "opencode-go", modelId: "m1",
      exactScaledUsd: 1_500_000n * 10_000_000_000n, snapshotId: snapshot.id,
    };
    assert.equal(factQuotaShareScaled(base, [snapshot], "go"), 10_000_000n);
    assert.equal(
      factQuotaShareScaled({ ...base, pricingBasis: "fallback_assumption" }, [snapshot], "go"),
      undefined,
    );
  });

  test("residual observed from provider, estimated locally, unknown otherwise", () => {
    const provider = {
      capturedAtMs: 1234,
      windows: [
        { key: "monthly", status: "ok", percent: 30, resetsAtMs: 9999 },
      ],
    };
    const observed = residualFromProvider({ provider, windowKey: "monthly", coverage });
    assert.equal(observed.kind, "observed");
    if (observed.kind === "observed") {
      assert.equal(observed.remainingPercentScaled, 70_000_000n);
      assert.equal(observed.resetsAtMs, 9999);
      assert.equal(observed.windowKey, "monthly");
      assert.equal(observed.floored.lowerScaled, 30_000_000n);
      assert.equal(observed.floored.upperExclusiveScaled, 31_000_000n);
      assert.equal(observed.floored.remainingBoundScaled, 70_000_000n);
    }
    const missing = residualFromProvider({ provider, windowKey: "weekly", coverage });
    assert.equal(missing.kind, "unknown");
    const estimated = residualEstimated({
      computedUsedPercentScaled: 25_000_000n, coverage, atMs: 5000,
    });
    assert.equal(estimated.kind, "estimated");
    if (estimated.kind === "estimated") {
      assert.equal(estimated.remainingPercentScaled, 75_000_000n);
      assert.equal(estimated.coverage.complete, false);
    }
  });

  test("observed residual labels its window and degenerates interval for non-integer percents", () => {
    const provider = {
      capturedAtMs: 1234,
      windows: [{ key: "weekly", status: "ok", percent: 30.5 }],
    };
    const observed = residualFromProvider({ provider, windowKey: "weekly", coverage });
    assert.equal(observed.kind, "observed");
    if (observed.kind === "observed") {
      assert.equal(observed.windowKey, "weekly");
      assert.equal(observed.floored.upperExclusiveScaled, observed.floored.lowerScaled);
      assert.equal(observed.remainingPercentScaled, 69_500_000n);
      assert.equal(observed.floored.remainingBoundScaled, observed.remainingPercentScaled);
    }
  });
});

describe("reconcile (synthetic provider breakdown, 3 models)", () => {
  test("per-model shares within ±2pp pass, drift is flagged", () => {
    const coverage: Coverage = { devicesIncluded: [], complete: true };
    const computed = [
      { providerId: "opencode-go", modelId: "deepseek-v4.1-flash", computedSharePercentScaled: 10_000_000n },
      { providerId: "opencode-go", modelId: "glm-5.3", computedSharePercentScaled: 20_000_000n },
      { providerId: "opencode-go", modelId: "grok-4.7", computedSharePercentScaled: 5_500_000n },
    ];
    const providerByModel = new Map<string, bigint>([
      ["opencode-go\u0000deepseek-v4.1-flash", 11_000_000n], // +1pp
      ["opencode-go\u0000glm-5.3", 22_000_000n], // +2pp exactly
      ["opencode-go\u0000grok-4.7", 500_000n], // -5pp drift
    ]);
    const rows = reconcileModelShares({ computed, providerByModel, coverage });
    assert.equal(rows[0]?.withinTolerance, true);
    assert.equal(rows[1]?.withinTolerance, true);
    assert.equal(rows[2]?.withinTolerance, false);
    assert.equal(rows[2]?.diffPercentScaled, 5_000_000n);
    assert.equal(totalComputedShare(rows), 35_500_000n);
  });

  test("window reconcile against /usage-shape snapshot", () => {
    const rows = reconcileWindows({
      computedByWindow: { monthly: 31_000_000n, weekly: 12_000_000n },
      provider: {
        capturedAtMs: 1,
        windows: [
          { key: "monthly", status: "ok", percent: 30 },
          { key: "weekly", status: "ok", percent: 11 },
        ],
      },
      coverage: { devicesIncluded: [], complete: false },
    });
    // Incomplete coverage: no tolerance verdict, marked provisional.
    assert.equal(rows[0]?.withinTolerance, undefined);
    assert.equal(rows[0]?.provisional, true);
    assert.equal(rows[0]?.diffPercentScaled, 1_000_000n);
    assert.equal(rows[1]?.provisional, true);
    // Provider percent is floored upstream: true value in [30, 31).
    assert.equal(rows[0]?.providerPercentLowerScaled, 30_000_000n);
    assert.equal(rows[0]?.providerPercentUpperExclusiveScaled, 31_000_000n);
  });

  test("complete coverage yields a tolerance verdict", () => {
    const rows = reconcileWindows({
      computedByWindow: { monthly: 31_500_000n },
      provider: {
        capturedAtMs: 1,
        windows: [{ key: "monthly", status: "ok", percent: 30 }],
      },
      coverage: { devicesIncluded: [], complete: true },
    });
    assert.equal(rows[0]?.withinTolerance, true);
    assert.equal(rows[0]?.provisional, undefined);
  });

  test("uncomputed window is absent, never a fabricated zero or drift", () => {
    const rows = reconcileWindows({
      computedByWindow: { monthly: 31_000_000n },
      provider: {
        capturedAtMs: 1,
        windows: [
          { key: "weekly", status: "ok", percent: 96 },
          { key: "monthly", status: "ok", percent: 30 },
        ],
      },
      coverage: { devicesIncluded: [], complete: false },
    });
    const weekly = rows.find((r) => r.windowKey === "weekly");
    assert.equal(weekly?.computedPercentScaled, undefined);
    assert.equal(weekly?.diffPercentScaled, undefined);
    assert.equal(weekly?.withinTolerance, undefined);
    assert.equal(weekly?.providerPercentScaled, 96_000_000n);
  });

  test("window percent normalizes monthly share by the window cap", () => {
    // 10% of monthly allowance inside a 20% rolling cap = 50% of window
    assert.equal(windowPercentFromMonthlyShare(10_000_000n, 20), 50_000_000n);
    assert.equal(windowPercentFromMonthlyShare(10_000_000n, 100), 10_000_000n);
    assert.equal(windowPercentFromMonthlyShare(48_000_000n, 50), 96_000_000n);
  });

  test("per-fact plan version selects its tier denominator", () => {
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
        goMonthlyUsageUsdMicros: { go: 15_000_000n, "go-plus": 60_000_000n },
      }],
    };
    const goVersionId = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV");
    const plusVersionId = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FCV");
    const plans: Plan[] = [{
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FDV"),
      providerId: "opencode-go",
      tierKey: "go",
      versions: [
        {
          id: goVersionId, version: 1, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(10_000_000),
          effectiveFromMs: 0, tierKey: "go", windows: [],
        },
        {
          id: plusVersionId, version: 2, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(40_000_000),
          effectiveFromMs: 1000, tierKey: "go-plus", windows: [],
        },
      ],
    }];
    const cost = 1_500_000n * 10_000_000_000n;
    const rows = computedModelShares({
      facts: [
        { providerId: "opencode-go", modelId: "m1", exactScaledUsd: cost, snapshotId: snapshot.id, planVersionId: goVersionId },
        { providerId: "opencode-go", modelId: "m1", exactScaledUsd: cost, snapshotId: snapshot.id, planVersionId: plusVersionId },
      ],
      snapshots: [snapshot],
      tierKey: "go",
      plans,
    });
    // $1.50 at $15 denom = 10%; at $60 denom = 2.5%; total 12.5%.
    assert.equal(totalComputedShare(rows), 12_500_000n);
  });

  test("computed shares use catalog denominators per snapshot", () => {
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
        goMonthlyUsageUsdMicros: { go: 15_000_000n },
      }],
    };
    const rows = computedModelShares({
      facts: [{
        providerId: "opencode-go", modelId: "m1",
        exactScaledUsd: 1_500_000n * 10_000_000_000n, snapshotId: snapshot.id,
      }],
      snapshots: [snapshot],
      tierKey: "go",
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.computedSharePercentScaled, 10_000_000n);
  });

  test("mixed models with different denominators sum as allowance shares", () => {
    // $1.50 on a $15-limit model = 10%; $20 on a $200-limit model = 10%;
    // together 20% of the same monthly allowance (Go docs semantics).
    const snapshot: CatalogSnapshot = {
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
      models: [
        {
          providerId: "opencode-go", modelId: "small-limit", aliases: [], rates: [], timeMultipliers: [],
          goMonthlyUsageUsdMicros: { go: 15_000_000n },
        },
        {
          providerId: "opencode-go", modelId: "large-limit", aliases: [], rates: [], timeMultipliers: [],
          goMonthlyUsageUsdMicros: { go: 200_000_000n },
        },
      ],
    };
    const rows = computedModelShares({
      facts: [
        { providerId: "opencode-go", modelId: "small-limit", exactScaledUsd: 1_500_000n * 10_000_000_000n, snapshotId: snapshot.id },
        { providerId: "opencode-go", modelId: "large-limit", exactScaledUsd: 20_000_000n * 10_000_000_000n, snapshotId: snapshot.id },
      ],
      snapshots: [snapshot],
      tierKey: "go",
    });
    assert.equal(totalComputedShare(rows), 20_000_000n);
  });
});

describe("entitlement eras: free period vs paid subscription", () => {
  const snapshot: CatalogSnapshot = {
    id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    sourceKind: "go", sourceUrl: "x", fetchedAtMs: 0, contentHash: "h",
    models: [{
      providerId: "opencode-go", modelId: "m1", aliases: [], rates: [], timeMultipliers: [],
      goMonthlyUsageUsdMicros: { go: 15_000_000n, "go-plus": 60_000_000n },
    }],
  };
  const freeVersionId = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV");
  const paidVersionId = asUlid("01ARZ3NDEKTSV4RRFFQ69G5FCV");
  const plans: Plan[] = [{
    id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FDV"),
    providerId: "opencode-go",
    tierKey: "go",
    versions: [
      {
        id: freeVersionId, version: 1, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(0),
        effectiveFromMs: 0, effectiveToMs: 10_000, kind: "free_period",
        tierKey: "go", windows: [],
      },
      {
        id: paidVersionId, version: 2, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(40_000_000),
        effectiveFromMs: 20_000, kind: "subscription",
        tierKey: "go-plus", windows: [],
      },
    ],
  }];

  test("bounded free version ends exclusively; gap is unattributed", () => {
    assert.equal(planVersionAt(plans[0] as Plan, 0)?.id, freeVersionId);
    assert.equal(planVersionAt(plans[0] as Plan, 9_999)?.id, freeVersionId);
    assert.equal(planVersionAt(plans[0] as Plan, 10_000), undefined);
    assert.equal(planVersionAt(plans[0] as Plan, 19_999), undefined);
    assert.equal(planVersionAt(plans[0] as Plan, 20_000)?.id, paidVersionId);
    assert.equal(planVersionKind(plans[0]?.versions[0] as Plan["versions"][number]), "free_period");
    assert.equal(planVersionKind(plans[0]?.versions[1] as Plan["versions"][number]), "subscription");
  });

  test("pre-era version without kind defaults to subscription", () => {
    const legacy: Plan["versions"][number] = {
      id: freeVersionId, version: 1, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(20_000_000),
      effectiveFromMs: 0, tierKey: "go", windows: [],
    };
    assert.equal(planVersionKind(legacy), "subscription");
  });

  test("operator denominator override wins over catalog tier denominator", () => {
    const overridePlans: Plan[] = [{
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FDV"),
      providerId: "opencode-go", tierKey: "go-trial",
      versions: [{
        id: freeVersionId, version: 1, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(0),
        effectiveFromMs: 0, effectiveToMs: 10_000, kind: "free_period", tierKey: "go-trial",
        denominatorsByModelUsdMicros: { m1: 30_000_000n }, windows: [],
      }],
    }];
    const share = factQuotaShareScaled(
      {
        providerId: "opencode-go", modelId: "m1",
        exactScaledUsd: 1_500_000n * 10_000_000_000n,
        snapshotId: snapshot.id, planVersionId: freeVersionId,
      },
      [snapshot], "go", overridePlans,
    );
    // $1.50 of the $30 trial denominator = 5% (catalog "go" would be 10%).
    assert.equal(share, 5_000_000n);
    // Without the override, the unknown trial tier has no catalog denominator.
    const noOverride: Plan[] = [{
      ...overridePlans[0] as Plan,
      versions: [{ ...(overridePlans[0]?.versions[0] as Plan["versions"][number]), denominatorsByModelUsdMicros: undefined }],
    }];
    assert.equal(factQuotaShareScaled(
      {
        providerId: "opencode-go", modelId: "m1",
        exactScaledUsd: 1_500_000n * 10_000_000_000n,
        snapshotId: snapshot.id, planVersionId: freeVersionId,
      },
      [snapshot], "go", noOverride,
    ), undefined);
  });

  test("a non-Go billing provider never carries quota share, even with a Go snapshot and plan override", () => {
    const overridePlans: Plan[] = [{
      id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FDV"),
      providerId: "opencode-go", tierKey: "go-trial",
      versions: [{
        id: freeVersionId, version: 1, monthlyPriceUsdMicros: subscriptionPriceUsdMicros(0),
        effectiveFromMs: 0, effectiveToMs: 10_000, kind: "free_period", tierKey: "go-trial",
        denominatorsByModelUsdMicros: { m1: 30_000_000n }, windows: [],
      }],
    }];
    const openAiFact = {
      providerId: "openai", modelId: "m1",
      exactScaledUsd: 1_500_000n * 10_000_000_000n,
      snapshotId: snapshot.id, planVersionId: freeVersionId,
    };
    // The Go snapshot and the Go episode override both price this model,
    // but OpenAI is the billing provider: it is spend-only, no share.
    assert.equal(factQuotaShareScaled(openAiFact, [snapshot], "go", overridePlans), undefined);
    assert.deepEqual(
      computedModelShares({ facts: [openAiFact], snapshots: [snapshot], tierKey: "go", plans: overridePlans }),
      [],
    );
  });

  test("a configured alias to the Go provider keeps its quota share", () => {
    setCatalogProviderAliases({ "acme-go": "opencode-go" });
    try {
      const aliasedFact = {
        providerId: "acme-go", modelId: "m1",
        exactScaledUsd: 1_500_000n * 10_000_000_000n,
        snapshotId: snapshot.id,
      };
      assert.equal(factQuotaShareScaled(aliasedFact, [snapshot], "go"), 10_000_000n);
    } finally {
      setCatalogProviderAliases({});
    }
  });

  test("comparePlanEras splits free vs paid usage of the same model with counterfactual shares", () => {
    const rows = comparePlanEras({
      facts: [
        {
          providerId: "opencode-go", modelId: "m1", timestampMs: 5_000,
          exactScaledUsd: 1_500_000n * 10_000_000_000n,
          snapshotId: snapshot.id, planVersionId: freeVersionId,
        },
        {
          providerId: "opencode-go", modelId: "m1", timestampMs: 25_000,
          exactScaledUsd: 6_000_000n * 10_000_000_000n,
          snapshotId: snapshot.id, planVersionId: paidVersionId,
        },
        {
          providerId: "opencode-go", modelId: "m1", timestampMs: 15_000,
          exactScaledUsd: 3_000_000n * 10_000_000_000n,
          snapshotId: snapshot.id,
        },
      ],
      snapshots: [snapshot],
      tierKey: "go",
      plans,
    });
    assert.equal(rows.length, 3);
    const free = rows.find((r) => r.kind === "free_period");
    const paid = rows.find((r) => r.kind === "subscription");
    const gap = rows.find((r) => r.kind === "unknown");
    // Free era: $1.50 of $15 = 10%; counterfactual under paid $60 denom = 2.5%.
    assert.equal(free?.quotaSharePercentScaled, 10_000_000n);
    assert.equal(free?.counterfactual?.kind, "subscription");
    assert.equal(free?.counterfactual?.sharePercentScaled, 2_500_000n);
    assert.equal(free?.monthlyPriceUsdMicros, 0n);
    assert.equal(free?.listUsdMicrosRounded, 1_500_000n);
    // Paid era: $6 of $60 = 10%; counterfactual under free $15 denom = 40%.
    assert.equal(paid?.quotaSharePercentScaled, 10_000_000n);
    assert.equal(paid?.counterfactual?.kind, "free_period");
    assert.equal(paid?.counterfactual?.sharePercentScaled, 40_000_000n);
    // Gap fact: unattributed, no tier from a version, fallback tier share only.
    assert.equal(gap?.planVersionId, undefined);
    assert.equal(gap?.counterfactual, undefined);
    assert.equal(gap?.listUsdMicrosRounded, 3_000_000n);
  });

  test("report-time attribution resolves pre-plan facts by timestamp+provider (A4)", () => {
    const fact = {
      providerId: "opencode-go", modelId: "m1", timestampMs: 5_000,
      exactScaledUsd: 1_500_000n * 10_000_000_000n,
      snapshotId: snapshot.id,
      // no planVersionId: priced before the episode was recorded
    };
    // Denominator tier resolves to the free episode's "go" ($15),
    // not the caller's fallback "go-plus" ($60).
    assert.equal(
      factQuotaShareScaled(fact, [snapshot], "go-plus", plans),
      10_000_000n,
    );
    const rows = comparePlanEras({
      facts: [fact],
      snapshots: [snapshot],
      tierKey: "go-plus",
      plans,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.kind, "free_period");
    assert.equal(rows[0]?.tierKey, "go");
  });
});

describe("model launch eras: free model vs paid model", () => {
  const freeSnap: CatalogSnapshot = {
    id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
    sourceKind: "zen", sourceUrl: "x", fetchedAtMs: 0, contentHash: "free-hash",
    models: [{
      providerId: "opencode", modelId: "launch-model", aliases: [],
      rates: [
        { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: 0n as never, tierMinContextTokens: 0 },
        { kind: "output", unit: "tokens", usdMicrosPerMillionTokens: 0n as never, tierMinContextTokens: 0 },
      ],
      timeMultipliers: [],
    }],
  };
  const paidSnap: CatalogSnapshot = {
    id: asUlid("01ARZ3NDEKTSV4RRFFQ69G5FBV"),
    sourceKind: "zen", sourceUrl: "x", fetchedAtMs: 100_000, contentHash: "paid-hash",
    models: [{
      providerId: "opencode", modelId: "launch-model", aliases: [],
      rates: [
        { kind: "input", unit: "tokens", usdMicrosPerMillionTokens: 1_000_000n as never, tierMinContextTokens: 0 },
        { kind: "output", unit: "tokens", usdMicrosPerMillionTokens: 2_000_000n as never, tierMinContextTokens: 0 },
      ],
      timeMultipliers: [],
    }],
  };

  test("all-zero rates without proven completeness stay unknown; paid era remains paid", () => {
    const rows = compareModelEras({
      facts: [
        {
          providerId: "opencode", modelId: "launch-model", timestampMs: 5_000,
          exactScaledUsd: 0n, snapshotId: freeSnap.id, pricingBasis: "at_time",
          tokens: [
            { kind: "input", unit: "tokens", count: 1_000_000n },
            { kind: "output", unit: "tokens", count: 500_000n },
          ],
        },
        {
          providerId: "opencode", modelId: "launch-model", timestampMs: 6_000,
          exactScaledUsd: 0n, snapshotId: freeSnap.id, pricingBasis: "no_usage",
          tokens: [],
        },
        {
          providerId: "opencode", modelId: "launch-model", timestampMs: 150_000,
          exactScaledUsd: 1_000_000n * 500_000n * 10_000n,
          snapshotId: paidSnap.id, pricingBasis: "at_time",
          tokens: [{ kind: "input", unit: "tokens", count: 500_000n }],
        },
      ],
      snapshots: [freeSnap, paidSnap],
    });
    assert.equal(rows.length, 2);
    const unknown = rows.find((r) => r.era === "unknown");
    const paid = rows.find((r) => r.era === "paid");
    assert.equal(unknown?.facts, 2);
    assert.equal(unknown?.zeroUsageFacts, 1);
    assert.equal(unknown?.actualListUsdMicrosRounded, 0n);
    assert.equal(unknown?.counterfactualUsdMicrosRounded, undefined);
    assert.deepEqual(
      unknown?.tokens.map((t) => [t.kind, t.count]),
      [["input", 1_000_000n], ["output", 500_000n]],
    );
    assert.equal(paid?.facts, 1);
    assert.equal(paid?.actualListUsdMicrosRounded, 500_000n);
    assert.equal(paid?.counterfactualUsdMicrosRounded, undefined);
    assert.deepEqual(paid?.tokens.map((t) => t.count), [500_000n]);
    assert.deepEqual(unknown?.snapshotFetchedAtMs, [0]);
    assert.deepEqual(paid?.snapshotFetchedAtMs, [100_000]);
  });

  test("fact priced by an unresolvable snapshot lands in the unknown era, no counterfactual", () => {
    const rows = compareModelEras({
      facts: [{
        providerId: "opencode", modelId: "launch-model", timestampMs: 5_000,
        exactScaledUsd: 0n, pricingBasis: "at_time",
        tokens: [{ kind: "input", unit: "tokens", count: 10n }],
      }],
      snapshots: [freeSnap, paidSnap],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.era, "unknown");
    assert.equal(rows[0]?.counterfactualUsdMicrosRounded, undefined);
  });

  test("retroactive facts classify by the snapshot in effect at message time; fallback is unknown (A1)", () => {
    const rows = compareModelEras({
      facts: [
        {
          // Message inside the free era (t=50s < paid fetch at 100s)
          // but retroactively priced by the paid snapshot.
          providerId: "opencode", modelId: "launch-model", timestampMs: 50_000,
          exactScaledUsd: 1_000_000n * 1_000_000n * 10_000n,
          snapshotId: paidSnap.id, pricingBasis: "retroactive_estimate",
          tokens: [{ kind: "input", unit: "tokens", count: 1_000_000n }],
        },
        {
          providerId: "opencode", modelId: "launch-model", timestampMs: 150_000,
          exactScaledUsd: 0n, snapshotId: paidSnap.id, pricingBasis: "fallback_assumption",
          tokens: [{ kind: "input", unit: "tokens", count: 10n }],
        },
      ],
      snapshots: [freeSnap, paidSnap],
    });
    const unknown = rows.find((r) => r.era === "unknown");
    assert.equal(unknown?.facts, 2);
    // Retroactive $1 is an estimate, never actual spend of an unproven era.
    assert.equal(unknown?.actualListUsdMicrosRounded, undefined);
    assert.equal(unknown?.estimatedListUsdMicrosRounded, 1_000_000n);
    assert.equal(unknown?.counterfactualUsdMicrosRounded, undefined);
    assert.equal(rows.find((r) => r.era === "paid"), undefined);
  });
});

describe("export envelope", () => {
  const hash = (t: string) => createHash("sha256").update(t).digest("hex");

  test("build and verify, tamper detected", () => {
    const envelope = buildExportEnvelope({
      deviceId: asDeviceId("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
      cursor: "42",
      exportedAtMs: 1000,
      payload: { token_count: [{ id: "a" }] },
      hash,
    });
    assert.equal(envelope.schemaVersion, 3);
    assert.equal(verifyExportEnvelope(envelope, hash), true);
    const tampered = { ...envelope, payload: { token_count: [{ id: "b" }] } };
    assert.equal(verifyExportEnvelope(tampered, hash), false);
  });

  test("legacy v2 envelope still verifies (full-only payloads)", () => {
    const payload = { token_count: [{ id: "a" }] };
    const base = {
      schemaVersion: 2,
      deviceId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      cursor: "42",
      exportedAtMs: 1000,
      payload,
    };
    const checksum = hash(JSON.stringify(base));
    const envelope = { ...base, payloadChecksum: checksum };
    assert.equal(verifyExportEnvelope(envelope as never, hash), true);
    const wrongVersion = { ...envelope, schemaVersion: 99 };
    assert.equal(verifyExportEnvelope(wrongVersion as never, hash), false);
  });

  test("dedupeById keeps first and skips existing on re-import", () => {
    const records = [{ id: "a" }, { id: "b" }, { id: "a" }];
    assert.deepEqual(dedupeById(records, new Set(["b"])), [{ id: "a" }]);
    assert.deepEqual(dedupeById(records, new Set(["a", "b"])), []);
  });
});
