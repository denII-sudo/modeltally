import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { PricedFact } from "../../src/core/ports.js";
import { buildOverview } from "../../packages/forms/src/overview.js";
import { validateViewEnvelope } from "../../packages/forms/src/envelope.js";
import type { FactLineRow, OverviewReadInputs } from "../../packages/forms/src/read-facade.js";

const NOW = Date.UTC(2026, 0, 15, 12);
const T0 = Date.UTC(2026, 0, 5, 12);
const EXACT_10PCT = 1_000_000n * 1_000_000n * 10_000n;

const goSnapshot = {
  id: "snap-go-0001", sourceKind: "go", sourceUrl: "https://example.invalid/x",
  fetchedAtMs: T0, contentHash: "h",
  models: [
    {
      providerId: "opencode-go", modelId: "model-a", aliases: [],
      rates: [{
        kind: "input", unit: "tokens",
        usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
      }],
      goMonthlyUsageUsdMicros: { go: 10_000_000n }, timeMultipliers: [],
    },
    {
      providerId: "opencode-go", modelId: "model-b", aliases: [],
      rates: [{
        kind: "input", unit: "tokens",
        usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
      }],
      goMonthlyUsageUsdMicros: { go: 100_000_000n }, timeMultipliers: [],
    },
  ],
} as never;

const modelsDevSnapshot = {
  id: "snap-md-0001", sourceKind: "modelsdev", sourceUrl: "https://example.invalid/md",
  fetchedAtMs: T0, contentHash: "hm",
  models: [{
    providerId: "openai", modelId: "gpt-6.2-sol", canonicalId: "openai/gpt-6.2-sol",
    aliases: [], timeMultipliers: [],
    rates: [{
      kind: "input", unit: "tokens",
      usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
    }],
  }],
} as never;

function fact(overrides: Record<string, unknown>): PricedFact {
  return {
    revisionId: "rev-o1", factId: "fact-o0000001", deviceId: "device-unit-1",
    messageId: "msg-o1", providerId: "opencode-go", modelId: "model-a",
    timestampMs: T0 + 1000, snapshotId: "snap-go-0001",
    pricingBasis: "at_time", completeness: "full",
    exactScaledUsd: EXACT_10PCT, unknownLines: [],
    algoVersion: "pricegen-test", normVersion: "normgen-test",
    ...overrides,
  } as never;
}

function line(factId: string, kind: string, tokens: bigint, amount: bigint,
  unit = "tokens"): FactLineRow {
  return { factId, kind: kind as never, unit: unit as never, count: tokens, exactScaledUsd: amount };
}

function residual(overrides: Record<string, unknown> = {}): never {
  return {
    observationId: "obs-o-0001", accountScope: "opencode-go", kind: "observed",
    observedAtMs: NOW - 60_000, windowKey: "monthly",
    percentScaled: 42_000_000n, // 42%
    resetsAtMs: NOW + 86_400_000,
    status: "ok", payloadPercent: undefined,
    ...overrides,
  } as never;
}

function inputs(overrides: Partial<OverviewReadInputs> = {}): OverviewReadInputs {
  return {
    facts: [fact({})],
    snapshots: [goSnapshot],
    plans: [],
    residuals: [residual()],
    deviceId: "device-unit-1",
    unpricedFacts: [],
    unpricedTruncated: false,
    factLines: [
      line("fact-o0000001", "input", 100n, 10n),
      line("fact-o0000001", "cache_read", 1_000n, 20n),
      line("fact-o0000001", "cache_write", 5n, 1n),
      line("fact-o0000001", "output", 50n, 30n),
      line("fact-o0000001", "reasoning", 25n, 15n),
    ],
    factLinesMissing: false,
    ...overrides,
  };
}

describe("overview windows: upper bounds, never live quota", () => {
  test("remaining upper bound is 100% minus reported used; envelope validates", () => {
    const env = buildOverview(NOW, inputs());
    assert.equal(validateViewEnvelope(env), true);
    const win = env.data?.windows.data?.[0];
    assert.equal(win?.usedPercent?.value, "42000000");
    assert.equal(win?.remainingUpperBoundPercent?.value, "58000000");
    assert.equal(win?.remainingUpperBoundPercent?.unit, "percent_scaled");
  });

  test("unknown used percent yields no remaining bound (never zero)", () => {
    const env = buildOverview(NOW, inputs({ residuals: [residual({ percentScaled: undefined })] }));
    const win = env.data?.windows.data?.[0];
    assert.equal("usedPercent" in (win ?? {}), false);
    assert.equal("remainingUpperBoundPercent" in (win ?? {}), false);
  });
});

describe("overview hint: cautious, integrity suppresses advice", () => {
  test("healthy observation -> ok with driver window facts", () => {
    const env = buildOverview(NOW, inputs());
    const hint = env.data?.hint.data;
    assert.equal(hint?.kind, "ok");
    assert.equal(hint?.windowKey, "monthly");
    assert.equal(hint?.remainingUpperBoundPercent?.value, "58000000");
  });

  test("aged observation -> data notice, never advice", () => {
    const env = buildOverview(NOW, inputs({
      residuals: [residual({ observedAtMs: NOW - 2 * 3_600_000 })],
    }));
    const hint = env.data?.hint.data;
    assert.equal(hint?.kind, "observation_old");
    assert.equal("tightLevel" in (hint ?? {}), false);
    assert.equal(env.data?.windows.freshness, "stale");
  });

  test("no observations -> no_data", () => {
    const env = buildOverview(NOW, inputs({ residuals: [] }));
    assert.equal(env.data?.hint.data?.kind, "no_data");
  });

  test("all resets passed -> stale, no advice fields beyond kind", () => {
    const env = buildOverview(NOW, inputs({
      residuals: [residual({ resetsAtMs: NOW - 1000 })],
    }));
    const hint = env.data?.hint.data;
    assert.equal(hint?.kind, "stale");
    assert.equal("remainingUpperBoundPercent" in (hint ?? {}), false);
  });

  test("tight remaining -> tight with block level at <=5%", () => {
    const env = buildOverview(NOW, inputs({
      residuals: [residual({ percentScaled: 97_000_000n })],
    }));
    const hint = env.data?.hint.data;
    assert.equal(hint?.kind, "tight");
    assert.equal(hint?.tightLevel, "block");
    assert.equal(hint?.remainingUpperBoundPercent?.value, "3000000");
  });

  test("tight + reset within 15 minutes -> reset_soon", () => {
    const env = buildOverview(NOW, inputs({
      residuals: [residual({ percentScaled: 90_000_000n, resetsAtMs: NOW + 5 * 60_000 })],
    }));
    const hint = env.data?.hint.data;
    assert.equal(hint?.kind, "reset_soon");
    assert.equal(hint?.tightLevel, "warn");
  });

  test("unknown percent in driver scope suppresses advice -> partial", () => {
    const env = buildOverview(NOW, inputs({
      residuals: [
        residual(),
        residual({ windowKey: "weekly", percentScaled: undefined, observationId: "obs-o-0002" }),
      ],
    }));
    assert.equal(env.data?.hint.data?.kind, "partial");
    assert.equal(env.data?.hint.completeness, "partial");
  });
});

describe("overview models: share cards with token buckets", () => {
  test("reasoning folds into output bucket; tokens and amounts sum per bucket", () => {
    const env = buildOverview(NOW, inputs());
    const models = env.data?.models;
    assert.equal(models?.completeness, "known");
    const card = models?.data?.[0];
    assert.equal(card?.model, "model-a");
    assert.equal(card?.hostAllowed, "unreported");
    assert.equal(card?.amount?.value, EXACT_10PCT.toString());
    assert.equal(card?.share?.value, "10000000"); // 10% of the $10 denominator
    const byBucket = new Map((card?.components ?? []).map((c) => [c.bucket, c]));
    assert.equal(byBucket.get("input")?.tokens, "100");
    assert.equal(byBucket.get("cache_read")?.tokens, "1000");
    assert.equal(byBucket.get("cache_write")?.tokens, "5");
    assert.equal(byBucket.get("output")?.tokens, "75");
    assert.equal(byBucket.get("output")?.amount?.value, "45");
    assert.equal(byBucket.has("other"), false);
  });

  test("cards sort by quota share descending, not by dollars", () => {
    const env = buildOverview(NOW, inputs({
      facts: [
        fact({}),
        fact({
          revisionId: "rev-o2", factId: "fact-o0000002", messageId: "msg-o2",
          modelId: "model-b", exactScaledUsd: EXACT_10PCT * 5n, timestampMs: T0 + 2000,
        }),
      ],
      factLines: [
        line("fact-o0000001", "input", 100n, 10n),
        line("fact-o0000002", "input", 500n, 50n),
      ],
    }));
    const cards = env.data?.models.data ?? [];
    // model-a: EXACT/10USD = 10%; model-b: 5*EXACT/100USD = 5%.
    assert.deepEqual(cards.map((c) => c.model), ["model-a", "model-b"]);
    assert.equal(cards[1]?.amount?.value, (EXACT_10PCT * 5n).toString());
  });

  test("partial facts are excluded from amounts/components and disclosed", () => {
    const env = buildOverview(NOW, inputs({
      facts: [
        fact({}),
        fact({
          revisionId: "rev-o3", factId: "fact-o0000003", messageId: "msg-o3",
          completeness: "partial", knownExactScaledUsd: 999n, exactScaledUsd: undefined,
          unknownLines: [{ kind: "input", unit: "tokens", count: 1n, reason: "unknown_model" }],
          timestampMs: T0 + 3000,
        } as Record<string, unknown>),
      ],
      factLines: [
        line("fact-o0000001", "input", 100n, 10n),
        line("fact-o0000003", "input", 777n, 999n),
      ],
    }));
    const models = env.data?.models;
    assert.equal(models?.completeness, "partial");
    assert.ok(models?.unknown?.some((u) => u.code === "facts"));
    const card = models?.data?.[0];
    assert.equal(card?.amount?.value, EXACT_10PCT.toString());
    assert.equal(card?.components[0]?.tokens, "100");
  });

  test("unpriced revisions make the section partial, never a clean total", () => {
    const env = buildOverview(NOW, inputs({
      unpricedFacts: [{
        revisionId: "rev-u1", providerId: "opencode-go", modelId: "model-a",
        deviceId: "device-unit-1", timestampMs: T0 + 4000,
      }],
    }));
    assert.equal(env.data?.models.completeness, "partial");
    assert.ok(env.data?.models.unknown?.some((u) => u.code === "facts"));
  });

  test("non-token unit line keeps bucket amount but drops bucket tokens", () => {
    const env = buildOverview(NOW, inputs({
      factLines: [line("fact-o0000001", "audio", 12n, 3n, "seconds")],
    }));
    const card = env.data?.models.data?.[0];
    const other = (card?.components ?? []).find((c) => c.bucket === "other");
    assert.equal(other?.amount?.value, "3");
    assert.equal("tokens" in (other ?? {}), false);
  });

  test("missing stored lines disclose tokens unknown instead of zero buckets", () => {
    const env = buildOverview(NOW, inputs({ factLines: [], factLinesMissing: true }));
    const models = env.data?.models;
    assert.equal(models?.completeness, "partial");
    assert.ok(models?.unknown?.some((u) => u.code === "tokens"));
    assert.deepEqual(models?.data?.[0]?.components, []);
  });

  test("card carries era, base price and single denominator for the price/limit lines", () => {
    const env = buildOverview(NOW, inputs());
    const card = env.data?.models.data?.[0];
    assert.equal(card?.era, "paid");
    assert.equal(card?.denominator?.value, "10000000");
    assert.equal(card?.denominator?.unit, "go_denominator_USD_micros");
    assert.deepEqual(card?.prices, [{
      kind: "input",
      rate: { unit: "list_USD_micros_per_million", perUnit: "tokens", value: "1000000" },
    }]);
  });

  test("unsafe model identity is omitted and disclosed, never echoed", () => {
    const env = buildOverview(NOW, inputs({
      facts: [fact({ modelId: "bad\\SECRETmodel" })],
      factLines: [],
    }));
    const models = env.data?.models;
    assert.equal(models?.data?.length, 0);
    assert.equal(models?.completeness, "partial");
    assert.ok(models?.unknown?.some((u) => u.code === "facts" && u.reason === "invalid_data"));
    assert.equal(JSON.stringify(env).includes("SECRET"), false);
  });

  test("share carries the spend over the same fact population, labelled when estimated", () => {
    const env = buildOverview(NOW, inputs({
      facts: [fact({ pricingBasis: "retroactive_estimate" })],
    }));
    const card = env.data?.models.data?.[0];
    assert.equal(card?.share?.value, "10000000");
    assert.equal(card?.shareAmount?.value, EXACT_10PCT.toString());
    assert.equal(card?.shareAmountIncludesEstimates, true);
    assert.equal(card?.amount, undefined);
    // The share amount already covers those facts: no duplicate estimate row.
    assert.equal(card?.otherAmounts, undefined);
  });

  test("retroactive-only non-Go fact is an explicit estimate, never a total", () => {
    const env = buildOverview(NOW, inputs({
      facts: [fact({
        revisionId: "rev-o2", factId: "fact-o0000002", messageId: "msg-o2",
        providerId: "openai", modelId: "gpt-6.2-sol", snapshotId: "snap-md-0001",
        pricingBasis: "retroactive_estimate",
      })],
      snapshots: [goSnapshot, modelsDevSnapshot],
      factLines: [line("fact-o0000002", "input", 10n, 10n)],
    }));
    const models = env.data?.models;
    assert.equal(models?.completeness, "known");
    const card = models?.data?.[0];
    assert.equal(card?.amount, undefined);
    assert.equal(card?.share, undefined);
    assert.deepEqual(
      (card?.otherAmounts ?? []).map((o) => [o.kind, o.basis, o.amount.value]),
      [["estimate", "retroactive_estimate", EXACT_10PCT.toString()]],
    );
  });

  test("partial known subtotal is a lower bound, not a total", () => {
    const env = buildOverview(NOW, inputs({
      facts: [fact({
        completeness: "partial", knownExactScaledUsd: 999n, exactScaledUsd: undefined,
        unknownLines: [{ kind: "input", unit: "tokens", count: 1n, reason: "unknown_model" }],
      } as Record<string, unknown>)],
      factLines: [],
    }));
    const card = env.data?.models.data?.[0];
    assert.equal(card?.amount, undefined);
    assert.deepEqual(
      (card?.otherAmounts ?? []).map((o) => [o.kind, o.amount.value]),
      [["known_subtotal", "999"]],
    );
  });

  test("a partial non-at_time sum is a partial estimate, never a guaranteed floor", () => {
    const env = buildOverview(NOW, inputs({
      facts: [fact({
        completeness: "partial", knownExactScaledUsd: 999n, exactScaledUsd: undefined,
        pricingBasis: "retroactive_estimate",
        unknownLines: [{ kind: "input", unit: "tokens", count: 1n, reason: "unknown_model" }],
      } as Record<string, unknown>)],
      factLines: [],
    }));
    const card = env.data?.models.data?.[0];
    assert.deepEqual(
      (card?.otherAmounts ?? []).map((o) => [o.kind, o.basis, o.amount.value]),
      [["partial_estimate", "retroactive_estimate", "999"]],
    );
  });

  test("an estimate outside the share population stays visible next to a share", () => {
    const env = buildOverview(NOW, inputs({
      facts: [
        fact({}),
        fact({
          revisionId: "rev-o2", factId: "fact-o0000002", messageId: "msg-o2",
          pricingBasis: "fallback_assumption", timestampMs: T0 + 2000,
        }),
      ],
    }));
    const card = env.data?.models.data?.[0];
    assert.equal(card?.share?.value, "10000000");
    assert.equal(card?.shareAmount?.value, EXACT_10PCT.toString());
    assert.equal(card?.shareAmountIncludesEstimates, undefined);
    assert.deepEqual(
      (card?.otherAmounts ?? []).map((o) => [o.kind, o.basis, o.amount.value]),
      [["estimate", "fallback_assumption", EXACT_10PCT.toString()]],
    );
  });

  test("a priced zero adds no estimate and no lower bound", () => {
    const env = buildOverview(NOW, inputs({
      facts: [fact({ pricingBasis: "no_usage", exactScaledUsd: 0n })],
    }));
    const card = env.data?.models.data?.[0];
    assert.equal(card?.amount, undefined);
    assert.equal(card?.share, undefined);
    assert.equal(card?.otherAmounts, undefined);
  });
});

describe("overview window bar: segments + rest = 100% of cap", () => {
  test("complete window: model segment plus remainder sums to the full cap", () => {
    const env = buildOverview(NOW, inputs());
    const bar = env.data?.windowBar;
    assert.equal(bar?.completeness, "known");
    const data = bar?.data;
    assert.equal(data?.windowKey, "monthly");
    assert.equal(data?.capPercent.value, "100000000");
    assert.equal(data?.observedUsedPercent?.value, "42000000");
    const sum = (data?.segments ?? []).reduce(
      (acc, s) => acc + BigInt(s.shareOfCapPercent.value), 0n);
    assert.equal(sum, 100_000_000n);
    const modelSeg = (data?.segments ?? []).find((s) => s.kind === "model");
    assert.equal(modelSeg?.kind === "model" ? modelSeg.shareOfCapPercent.value : "", "10000000");
    assert.equal(data?.segments.some((s) => s.kind === "remainder"), true);
    assert.equal(data?.incomplete, false);
  });

  test("unpriced contributor: visible unknown segment sized by the observed gap", () => {
    const env = buildOverview(NOW, inputs({
      unpricedFacts: [{
        revisionId: "rev-u9", providerId: "opencode-go", modelId: "model-a",
        deviceId: "device-unit-1", timestampMs: T0 + 5000,
      }],
    }));
    const bar = env.data?.windowBar;
    assert.equal(bar?.completeness, "partial");
    const data = bar?.data;
    assert.equal(data?.incomplete, true);
    const unknownSeg = (data?.segments ?? []).find((s) => s.kind === "unknown");
    // observed 42% of cap, computed 10% -> unknown gap 32%, remainder 58%.
    assert.equal(unknownSeg?.kind === "unknown" ? unknownSeg.shareOfCapPercent.value : "", "32000000");
    const sum = (data?.segments ?? []).reduce(
      (acc, s) => acc + BigInt(s.shareOfCapPercent.value), 0n);
    assert.equal(sum, 100_000_000n);
  });

  test("non-Go fact never enters the bar or makes it incomplete", () => {
    const env = buildOverview(NOW, inputs({
      facts: [
        fact({}),
        fact({
          revisionId: "rev-o2", factId: "fact-o0000002", messageId: "msg-o2",
          providerId: "openai", modelId: "gpt-6.2-sol", snapshotId: "snap-md-0001",
        }),
      ],
      snapshots: [goSnapshot, modelsDevSnapshot],
    }));
    const data = env.data?.windowBar.data;
    assert.equal(data?.incomplete, false);
    assert.equal((data?.segments ?? []).some((s) => s.kind === "unknown"), false);
    assert.equal(
      (data?.segments ?? []).some((s) => s.kind === "model" && s.provider === "openai"),
      false,
    );
  });

  test("a zero-share model is not a quota contributor", () => {
    const env = buildOverview(NOW, inputs({
      facts: [
        fact({}),
        fact({
          revisionId: "rev-o2", factId: "fact-o0000002", messageId: "msg-o2",
          modelId: "model-b", exactScaledUsd: 0n,
        }),
      ],
    }));
    const data = env.data?.windowBar.data;
    assert.equal(
      (data?.segments ?? []).some((s) => s.kind === "model" && s.model === "model-b"),
      false,
    );
  });
});
