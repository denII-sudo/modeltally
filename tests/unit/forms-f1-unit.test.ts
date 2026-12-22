import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { FactDetailRow } from "../../src/adapters/sidecar/sidecar.js";
import type { TariffReportReadInputs } from "../../src/core/tariff-report-read.js";
import type { Plan } from "../../src/domain/plans.js";
import type { PricedFact } from "../../src/core/ports.js";
import { windowInterval } from "../../src/domain/plans.js";
import {
  buildFactDetail, buildQuota, buildSpendList, buildTariffSection,
  FACT_IDS_PROVENANCE_CAP, unknownLineDimension,
} from "../../packages/forms/src/f1.js";
import { buildModelCard, modelCardExists } from "../../packages/forms/src/f2.js";
import type { ReportInputs } from "../../packages/forms/src/read-facade.js";

const NOW = Date.UTC(2026, 0, 15, 12);
const T0 = Date.UTC(2026, 0, 5, 12);

describe("unknown line dimension mapping", () => {
  test("reasons map to rate/tokens/tariff_report dimensions, never a hardcoded tokens", () => {
    assert.equal(unknownLineDimension("unknown_token_semantics"), "tokens");
    assert.equal(unknownLineDimension("before_first_snapshot"), "rate");
    assert.equal(unknownLineDimension("unknown_model"), "rate");
    assert.equal(unknownLineDimension("unknown_tariff_rule"), "tariff_report");
    assert.equal(unknownLineDimension("something_else"), "facts");
  });
});

function factRow(overrides: Partial<FactDetailRow>): FactDetailRow {
  return {
    factId: "factunit0001",
    revisionId: "rev-unit-1",
    deviceId: "device-unit-1",
    providerId: "opencode-go",
    modelId: "model-a",
    variant: undefined,
    timestampMs: T0,
    pricingBasis: "at_time",
    completeness: "partial",
    exactScaledUsd: 500n,
    lines: [{
      kind: "input", unit: "tokens", count: 10n,
      rateUsdMicrosPerMillionTokens: 100n, tierMinContextTokens: 0,
      factorScaled: 10_000, exactScaledUsd: 500n,
    }],
    unknownLines: [],
    snapshotId: undefined,
    planVersionId: undefined,
    algoVersion: "pricegen-test",
    normVersion: "normgen-test",
    recordedAtMs: T0,
    acceptedAtMs: undefined,
    ...overrides,
  };
}

describe("fact detail dimensions and provenance", () => {
  test("unknown rate lines surface the rate dimension and omit acceptedAtMs", () => {
    const tariffInputs: TariffReportReadInputs = { facts: [], boundary: [] };
    const tariff = buildTariffSection(NOW, tariffInputs, "rev-unit-1", NOW, "accepted");
    const row = factRow({
      unknownLines: [
        { kind: "output", unit: "tokens", count: 5n, reason: "unknown_model" },
        { kind: "cache_write", unit: "tokens", count: 7n, reason: "unknown_tariff_rule" },
      ],
    });
    const detail = buildFactDetail(NOW, row, tariff, [], undefined);
    assert.equal(detail.completeness, "partial");
    assert.deepEqual(detail.data?.unknownDimensions, ["rate", "tariff_report"]);
    assert.ok(detail.unknown?.some((u) => u.code === "rate"));
    assert.equal(detail.data?.knownSubtotal?.value, "500");
    assert.equal("acceptedAtMs" in detail.provenance, false);
    assert.equal(detail.provenance.recordedAtMs, T0);
  });
});

describe("reconciliation failure shape", () => {
  test("invalid window spec yields unknown section with request_failed + internal_error", () => {
    const plans: Plan[] = [{
      id: "plan-unit-1" as never,
      providerId: "opencode-go",
      tierKey: "go",
      versions: [{
        id: "pv-unit-1" as never,
        version: 1,
        monthlyPriceUsdMicros: 0n as never,
        effectiveFromMs: 0,
        windows: [{
          key: "monthly", kind: "fixed", lengthMs: 0, anchorMs: 0, capPercent: 100,
        }],
        tierKey: "go",
      }],
    }];
    const inputs: ReportInputs = {
      facts: [], snapshots: [], plans, residuals: [], deviceId: undefined,
      unpricedFacts: [], unpricedTruncated: false,
    };
    const env = buildQuota(NOW, inputs);
    const recon = env.data?.reconciliation;
    assert.equal(recon?.completeness, "unknown");
    assert.equal(recon?.error?.code, "internal_error");
    assert.ok(recon?.unknown?.some((u) => u.code === "reconciliation" && u.reason === "request_failed"));
    assert.equal(env.data?.windows.completeness, "known");
    assert.equal(env.completeness, "partial");
  });

  test("unpriced-only window without observation is partial, devices from unpriced population (Sol major 2)", () => {
    const MONTH = 30 * 24 * 3_600_000;
    const plans: Plan[] = [{
      id: "plan-unit-2" as never,
      providerId: "opencode-go",
      tierKey: "go",
      versions: [{
        id: "pv-unit-2" as never,
        version: 1,
        monthlyPriceUsdMicros: 1_000_000n as never,
        effectiveFromMs: 0,
        windows: [{ key: "monthly", kind: "fixed", lengthMs: MONTH, anchorMs: 0, capPercent: 100 }],
        tierKey: "go",
      }],
    }];
    const inputs: ReportInputs = {
      facts: [], snapshots: [], plans, residuals: [], deviceId: "device-unit-1",
      unpricedFacts: [{
        revisionId: "rev-unpriced-1", deviceId: "device-unit-2",
        providerId: "opencode-go", modelId: "model-a", timestampMs: NOW - 1000,
      }],
      unpricedTruncated: false,
    } as never;
    const env = buildQuota(NOW, inputs);
    const recon = env.data?.reconciliation;
    assert.equal(recon?.completeness, "partial");
    assert.ok(recon?.unknown?.some((u) => u.code === "share" && u.reason === "insufficient_evidence"));
    assert.equal((recon?.data ?? []).some((r) => r.status === "computed_only"), false);
    assert.ok(recon?.coverage?.devicesIncluded.includes("device-unit-2"));
    assert.ok(recon?.provenance.devices?.some(
      (d) => d.deviceId === "device-unit-2" && d.origin === "imported"));
    // Outer Quota level: same devices set in coverage AND provenance.
    assert.ok(env.coverage?.devicesIncluded.includes("device-unit-2"));
    assert.ok(env.provenance.devices?.some(
      (d) => d.deviceId === "device-unit-2" && d.origin === "imported"));
  });
});

describe("aggregate provenance factIds cap", () => {
  function syntheticFact(index: number): PricedFact {
    return {
      revisionId: `rev-unit-${index}` as never,
      factId: `fact-${String(index).padStart(4, "0")}`,
      deviceId: "device-unit-1" as never,
      messageId: `msg-unit-${index}`,
      providerId: "opencode-go",
      modelId: "model-a",
      timestampMs: T0,
      pricingBasis: "at_time",
      completeness: "full",
      exactScaledUsd: 0n,
      unknownLines: [],
    } as PricedFact;
  }

  test("provenance factIds are capped deterministically; small sets stay whole", () => {
    const many: PricedFact[] = Array.from(
      { length: FACT_IDS_PROVENANCE_CAP + 50 },
      (_, i) => syntheticFact(i),
    );
    const env = buildSpendList(NOW, {
      facts: many, snapshots: [], plans: [], residuals: [], deviceId: undefined,
      unpricedFacts: [], unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    // No snapshots -> no computable quota shares: partial, with the
    // factIds provenance still capped (the point of this test).
    assert.equal(list?.completeness, "partial");
    assert.ok(list?.unknown?.some((u) => u.code === "share"));
    const basisGroup = list?.data?.groups.find((g) => g.groupBy === "basis");
    const ids = basisGroup?.provenance.factIds ?? [];
    assert.equal(ids.length, FACT_IDS_PROVENANCE_CAP);
    assert.equal(ids[0], "fact-0000");
    assert.deepEqual(ids, [...ids].sort());
    assert.equal(new Set(ids).size, FACT_IDS_PROVENANCE_CAP);

    const few = buildSpendList(NOW, {
      facts: [syntheticFact(0), syntheticFact(1)],
      snapshots: [], plans: [], residuals: [], deviceId: undefined,
      unpricedFacts: [], unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const fewList = few.data !== undefined && "list" in few.data ? few.data.list : undefined;
    const fewIds = fewList?.data?.groups
      .find((g) => g.groupBy === "basis")?.provenance.factIds ?? [];
    assert.deepEqual(fewIds, ["fact-0000", "fact-0001"]);
  });
});

describe("reconciliation window binding (Sol major)", () => {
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
        goMonthlyUsageUsdMicros: {}, timeMultipliers: [],
      },
    ],
  } as never;
  const spec = { key: "monthly", kind: "calendarMonthly", anchorMs: T0, capPercent: 100 } as const;
  const plans = [{
    id: "plan-1", providerId: "opencode-go", tierKey: "go",
    versions: [{
      id: "pv-1", version: 1, monthlyPriceUsdMicros: 0n,
      effectiveFromMs: T0, tierKey: "go", windows: [spec],
    }],
  }] as never;
  const EXACT_10PCT = 1_000_000n * 1_000_000n * 10_000n; // 1_000_000 USD micros = 10% of denominator
  const qFact = (overrides: Record<string, unknown>): PricedFact => ({
    revisionId: "rev-q1", factId: "fact-q000001", deviceId: "device-unit-1",
    messageId: "msg-q1", providerId: "opencode-go", modelId: "model-a",
    timestampMs: T0 + 1000, snapshotId: "snap-go-0001",
    pricingBasis: "at_time", completeness: "full",
    exactScaledUsd: EXACT_10PCT, unknownLines: [],
    algoVersion: "pricegen-test", normVersion: "normgen-test",
    ...overrides,
  } as never);
  const residual = (overrides: Record<string, unknown> = {}): never => ({
    observationId: "obs-q-0001", accountScope: "opencode-go", kind: "observed",
    observedAtMs: T0 + 86_400_000, windowKey: "monthly",
    percentScaled: 10_000_000n,
    resetsAtMs: windowInterval(spec, T0 + 86_400_000).endMs,
    status: "ok", payloadPercent: undefined,
    ...overrides,
  } as never);
  const quotaInputs = (facts: PricedFact[], residuals: unknown[]): ReportInputs => ({
    facts, snapshots: [goSnapshot], plans, residuals: residuals as never,
    deviceId: "device-unit-1" as never,
    unpricedFacts: [], unpricedTruncated: false,
  });

  test("exact match: delta is canonical 0, no verdict anywhere", () => {
    const env = buildQuota(NOW, quotaInputs([qFact({})], [residual()]));
    const row = env.data?.reconciliation.data?.[0];
    assert.equal(row?.status, "provisional");
    assert.equal(row?.delta?.value, "0");
    assert.equal("verdict" in (row ?? {}), false);
    assert.equal(env.data?.reconciliation.completeness, "known");
  });

  test("facts after the observation are excluded from its computed side", () => {
    const env = buildQuota(NOW, quotaInputs([
      qFact({}),
      qFact({
        revisionId: "rev-q2", factId: "fact-q000002", messageId: "msg-q2",
        timestampMs: T0 + 2 * 86_400_000,
      }),
    ], [residual()]));
    const row = env.data?.reconciliation.data?.[0];
    assert.equal(row?.delta?.value, "0");
  });

  test("other account scope: no computed value or delta leaks onto its row", () => {
    const env = buildQuota(NOW, quotaInputs([qFact({})], [
      residual({ accountScope: "aaa-other" }),
    ]));
    const row = env.data?.reconciliation.data?.[0];
    assert.equal(row?.status, "incomparable");
    assert.equal("computed" in (row ?? {}), false);
    assert.equal("delta" in (row ?? {}), false);
  });

  test("missing denominator: computed omitted, section partial with share unknown", () => {
    const env = buildQuota(NOW, quotaInputs([
      qFact({ modelId: "model-b" }),
    ], [residual()]));
    const recon = env.data?.reconciliation;
    assert.equal(recon?.completeness, "partial");
    assert.ok(recon?.unknown?.some((u) => u.code === "share" && u.reason === "insufficient_evidence"));
    const row = recon?.data?.[0];
    assert.equal("computed" in (row ?? {}), false);
  });

  test("unpriced revision inside the observed window blocks delta; after it does not; truncation is partial", () => {
    const base = quotaInputs([qFact({})], [residual()]);
    const withUnpriced = (ts: number) => ({
      ...base,
      unpricedFacts: [{ revisionId: "rev-uq", providerId: "opencode-go", modelId: "model-a", deviceId: "device-unit-1", timestampMs: ts }],
    });
    const before = buildQuota(NOW, withUnpriced(T0 + 2000));
    const beforeRow = before.data?.reconciliation.data?.[0];
    assert.equal(before.data?.reconciliation.completeness, "partial");
    assert.equal("delta" in (beforeRow ?? {}), false);
    assert.ok(before.data?.reconciliation.unknown?.some((u) => u.code === "share"));

    const after = buildQuota(NOW, withUnpriced(T0 + 2 * 86_400_000));
    assert.equal(after.data?.reconciliation.data?.[0]?.delta?.value, "0");

    const truncated = buildQuota(NOW, { ...base, unpricedTruncated: true });
    assert.equal(truncated.data?.reconciliation.completeness, "partial");
    assert.equal("delta" in (truncated.data?.reconciliation.data?.[0] ?? {}), false);
  });

  test("one non-computable fact makes the model share partial (fallback basis)", () => {
    const env = buildSpendList(NOW, {
      facts: [
        qFact({}),
        qFact({
          revisionId: "rev-fb", factId: "fact-fb000001", messageId: "msg-fb",
          pricingBasis: "fallback_assumption", timestampMs: T0 + 2000,
        }),
      ],
      snapshots: [goSnapshot], plans, residuals: [], deviceId: "device-unit-1",
      unpricedFacts: [], unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    assert.equal(list?.completeness, "partial");
    assert.ok(list?.unknown?.some((u) => u.code === "share"));
    // The computable fact's share is still shown as a subtotal share.
    assert.equal(list?.data?.models[0]?.share?.value, "10000000");
  });

  test("spend provenance.devices matches coverage population incl. unpriced device", () => {
    const env = buildSpendList(NOW, {
      facts: [qFact({})],
      snapshots: [goSnapshot], plans, residuals: [], deviceId: "device-unit-1",
      unpricedFacts: [{
        revisionId: "rev-u2", providerId: "opencode-go", modelId: "model-a",
        deviceId: "device-unit-2", timestampMs: T0 + 5000,
      }],
      unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    assert.ok(env.coverage?.devicesIncluded.includes("device-unit-2"));
    const origins = new Map((env.provenance.devices ?? []).map((d) => [d.deviceId, d.origin]));
    assert.equal(origins.get("device-unit-1"), "local");
    assert.equal(origins.get("device-unit-2"), "imported");
  });

  test("spend period with only unpriced revisions is partial, never known-empty", () => {
    const env = buildSpendList(NOW, {
      facts: [], snapshots: [], plans: [], residuals: [], deviceId: undefined,
      unpricedFacts: [{
        revisionId: "rev-u1", providerId: "opencode-go", modelId: "model-b",
        deviceId: "device-unit-1", timestampMs: T0,
      }],
      unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    assert.equal(list?.completeness, "partial");
    assert.equal(list?.data?.knownSubtotal, undefined);
    assert.ok(list?.unknown?.some((u) => u.code === "facts"));
  });

  test("fact detail with lost snapshot: exact stays known, rate omitted and disclosed", () => {
    const tariffInputs: TariffReportReadInputs = { facts: [], boundary: [] };
    const tariff = buildTariffSection(NOW, tariffInputs, "rev-unit-1", NOW, "accepted");
    const row = factRow({ snapshotId: "snap-missing-1" as never });
    const detail = buildFactDetail(NOW, row, tariff, [], undefined);
    assert.equal(detail.completeness, "partial");
    assert.equal(detail.data?.lines[0]?.rate, undefined);
    assert.equal(detail.data?.knownSubtotal?.value, "500");
    assert.ok(detail.data?.unknownDimensions.includes("rate"));
  });
});

describe("reconciliation usable observations (Sol major 1)", () => {
  const MONTH = 30 * 24 * 3_600_000;
  const snap = {
    id: "snap-unit-1", sourceKind: "go", sourceUrl: "https://example.invalid/x",
    fetchedAtMs: T0, contentHash: "h",
    models: [{
      providerId: "opencode-go", modelId: "model-a", aliases: [], rates: [],
      goMonthlyUsageUsdMicros: { go: 10_000_000n }, timeMultipliers: [],
    }],
  } as never;
  const plans: Plan[] = [{
    id: "plan-unit-3" as never,
    providerId: "opencode-go",
    tierKey: "go",
    versions: [{
      id: "pv-unit-3" as never,
      version: 1,
      monthlyPriceUsdMicros: 1_000_000n as never,
      effectiveFromMs: 0,
      windows: [{ key: "monthly", kind: "fixed", lengthMs: MONTH, anchorMs: 0, capPercent: 100 }],
      tierKey: "go",
    }],
  }];
  const fact = {
    revisionId: "rev-rec-1", factId: "factrec00001", deviceId: "device-unit-1",
    messageId: "msg-rec", providerId: "opencode-go", modelId: "model-a",
    timestampMs: NOW - 1000, snapshotId: "snap-unit-1",
    pricingBasis: "at_time", completeness: "full",
    exactScaledUsd: 1_000_000n, unknownLines: [],
  } as never;
  const observedAt = NOW - 500;
  const windowEnd = windowInterval(
    { key: "monthly", kind: "fixed", lengthMs: MONTH, anchorMs: 0, capPercent: 100 } as never,
    observedAt,
  ).endMs;
  const residual = (overrides: Record<string, unknown>) => ({
    accountScope: "opencode-go",
    windowKey: "monthly",
    observationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    observedAtMs: observedAt,
    kind: "observed",
    status: "ok",
    percentScaled: 42_000_000n,
    resetsAtMs: windowEnd,
    payloadPercent: 42,
    ...overrides,
  });

  test("an estimated residual is outside quota and leaves only the computed side", () => {
    const inputs: ReportInputs = {
      facts: [fact], snapshots: [snap], plans,
      residuals: [residual({ kind: "estimated" }) as never],
      deviceId: "device-unit-1", unpricedFacts: [], unpricedTruncated: false,
    };
    const quota = buildQuota(NOW, inputs).data;
    assert.equal(quota?.windows.completeness, "known");
    assert.deepEqual(quota?.windows.data, []);
    assert.deepEqual(quota?.reconciliation.data?.map((row) => row.status), ["computed_only"]);
    assert.ok(quota?.reconciliation.data?.[0]?.computed !== undefined);
    const withoutEstimate = buildQuota(NOW, { ...inputs, residuals: [] }).data;
    assert.deepEqual(quota, withoutEstimate);
  });

  test("reset-mismatched observed row does not suppress computed_only", () => {
    const inputs: ReportInputs = {
      facts: [fact], snapshots: [snap], plans,
      residuals: [residual({ resetsAtMs: windowEnd + 1000 }) as never],
      deviceId: "device-unit-1", unpricedFacts: [], unpricedTruncated: false,
    };
    const recon = buildQuota(NOW, inputs).data?.reconciliation;
    const rows = recon?.data ?? [];
    assert.ok(rows.some((r) => r.status === "incomparable"));
    assert.ok(rows.some((r) => r.status === "computed_only" && r.computed !== undefined));
    assert.equal(rows.some((r) => r.delta !== undefined), false);
  });

  test("usable observed row with matching reset reconciles with delta", () => {
    const inputs: ReportInputs = {
      facts: [fact], snapshots: [snap], plans,
      residuals: [residual({}) as never],
      deviceId: "device-unit-1", unpricedFacts: [], unpricedTruncated: false,
    };
    const recon = buildQuota(NOW, inputs).data?.reconciliation;
    const rows = recon?.data ?? [];
    const row = rows.find((r) => r.windowKey === "monthly");
    assert.equal(row?.status, "provisional");
    assert.ok(row?.delta !== undefined);
    assert.equal(rows.some((r) => r.status === "computed_only"), false);
  });
});

describe("spend basis split (Sol major 2)", () => {
  const mkFact = (overrides: Record<string, unknown>) => ({
    revisionId: `rev-b-${String(overrides["factId"])}`,
    deviceId: "device-unit-1", messageId: `msg-b-${String(overrides["factId"])}`,
    providerId: "opencode-go", modelId: "model-a", timestampMs: T0,
    pricingBasis: "at_time", completeness: "full",
    exactScaledUsd: 100n, unknownLines: [], snapshotId: undefined,
    ...overrides,
  }) as never;
  test("knownSubtotal and window/model groups are at_time-only; estimates disclose instead of mixing", () => {
    const env = buildSpendList(NOW, {
      facts: [
        mkFact({ factId: "fact-basis-a", exactScaledUsd: 100n }),
        mkFact({
          revisionId: "rev-b-2", factId: "fact-basis-b", messageId: "msg-b-2",
          pricingBasis: "fallback_assumption", exactScaledUsd: 50n,
        }),
        mkFact({
          revisionId: "rev-b-3", factId: "fact-basis-c", messageId: "msg-b-3",
          pricingBasis: "retroactive_estimate", completeness: "partial",
          exactScaledUsd: undefined, knownExactScaledUsd: 30n,
        }),
      ],
      snapshots: [], plans: [], residuals: [], deviceId: undefined,
      unpricedFacts: [], unpricedTruncated: false,
    }, { kind: "list", toMs: NOW });
    const list = env.data !== undefined && "list" in env.data ? env.data.list : undefined;
    assert.equal(list?.data?.knownSubtotal?.value, "100");
    const windowGroup = list?.data?.groups.find((g) => g.groupBy === "window");
    assert.equal(windowGroup?.amount?.value, "100");
    assert.equal(windowGroup?.completeness, "partial");
    const modelGroup = list?.data?.groups.find((g) => g.groupBy === "model");
    assert.equal(modelGroup?.amount?.value, "100");
    const basisGroups = list?.data?.groups.filter((g) => g.groupBy === "basis") ?? [];
    assert.equal(basisGroups.find((g) => g.key === "fallback_assumption")?.amount?.value, "50");
    assert.equal(basisGroups.find((g) => g.key === "at_time")?.amount?.value, "100");
  });
});

describe("model card existence, coverage and plan denominator (Sol majors 3-4)", () => {
  const snapModels = (extra: unknown[] = []) => [{
    id: "snap-unit-9", sourceKind: "go", sourceUrl: "https://example.invalid/x",
    fetchedAtMs: T0, contentHash: "h",
    models: [
      {
        providerId: "opencode-go", modelId: "model-t", aliases: [], rates: [],
        goMonthlyUsageUsdMicros: { go: 10_000_000n }, timeMultipliers: [],
        privacy: { training: false, zdr: false },
      },
      {
        providerId: "opencode-go", modelId: "model-z", aliases: [], rates: [],
        goMonthlyUsageUsdMicros: { go: 10_000_000n }, timeMultipliers: [],
        privacy: { training: false, zdr: true },
      },
      ...extra,
    ],
  }] as never;
  const unkModel = (id: string) => ({
    providerId: "opencode-go", modelId: id, aliases: [], rates: [],
    goMonthlyUsageUsdMicros: {}, timeMultipliers: [],
  });
  const outcome = (modelId: string) => ({
    providerId: "opencode-go", modelId, deviceId: "device-unit-1",
    recordedAtMs: NOW - 1000, success: true, taskClass: "coding",
  } as never);

  test("existence via distinct outcome pairs beyond the ranking sample", () => {
    const inputs = {
      trustedSnapshots: [], archivedSnapshots: [], latestSnapshots: [],
      facts: [], plans: [], invalidPlanVersionIds: [],
      outcomes: [], outcomesTruncated: true,
      outcomeModelKeys: ["opencode-go\u0000model-x"],
      residuals: [], deviceId: undefined, privacyLayers: [],
      unpricedFacts: [], unpricedTruncated: false,
    } as never;
    assert.equal(modelCardExists(inputs, "opencode-go", "model-x"), true);
    assert.equal(modelCardExists(inputs, "opencode-go", "model-y"), false);
  });

  test("zero episode override is recorded-unusable, never the catalog value", () => {
    const plans = [{
      id: "plan-unit-9", providerId: "opencode-go", tierKey: "go",
      versions: [{
        id: "pv-unit-9", version: 1, monthlyPriceUsdMicros: 1_000_000n,
        effectiveFromMs: 0, kind: "subscription", tierKey: "go", windows: [],
        denominatorsByModelUsdMicros: { "model-t": 0n },
      }],
    }] as never;
    const inputs = {
      trustedSnapshots: snapModels(), archivedSnapshots: [], latestSnapshots: snapModels(),
      facts: [], plans, invalidPlanVersionIds: [],
      outcomes: [outcome("model-t")], outcomesTruncated: false,
      outcomeModelKeys: [], residuals: [], deviceId: "device-unit-1",
      privacyLayers: [], unpricedFacts: [], unpricedTruncated: false,
    } as never;
    const env = buildModelCard(NOW, inputs, "opencode-go", "model-t",
      { kind: "ok", asOfMs: NOW } as never);
    const coverage = env.data?.planCoverage.data;
    assert.equal(coverage?.denominator, undefined);
    assert.equal(coverage?.denominatorSource, undefined);
    assert.equal(coverage?.denominatorRecordedUnusable, true);
  });

  const sharePlan = () => [{
    id: "plan-unit-9", providerId: "opencode-go", tierKey: "go",
    versions: [{
      id: "pv-unit-9", version: 1, monthlyPriceUsdMicros: 1_000_000n,
      effectiveFromMs: 0, kind: "subscription", tierKey: "go", windows: [],
    }],
  }] as never;
  const shareFact = (overrides: Record<string, unknown> = {}) => ({
    factId: "factunit0009",
    revisionId: "rev-unit-9",
    deviceId: "device-unit-1",
    messageId: "msg-unit-9",
    providerId: "opencode-go",
    modelId: "model-t",
    timestampMs: T0,
    snapshotId: "snap-unit-9",
    pricingBasis: "at_time",
    completeness: "full",
    exactScaledUsd: 500_000n * 10_000_000_000n,
    unknownLines: [],
    algoVersion: "pricegen-test",
    normVersion: "normgen-test",
    ...overrides,
  });
  const shareInputs = (facts: unknown[]) => ({
    trustedSnapshots: snapModels(), archivedSnapshots: [], latestSnapshots: snapModels(),
    facts, plans: sharePlan(), invalidPlanVersionIds: [],
    outcomes: [], outcomesTruncated: false, outcomeModelKeys: [], residuals: [],
    deviceId: "device-unit-1", privacyLayers: [],
    unpricedFacts: [], unpricedTruncated: false,
  }) as never;

  test("plan coverage carries the model's computed share when the denominator resolves", () => {
    const env = buildModelCard(NOW, shareInputs([shareFact()]), "opencode-go", "model-t",
      { kind: "ok", asOfMs: NOW } as never);
    // $0.50 of a $10 monthly allowance = 5%.
    assert.equal(env.data?.planCoverage.data?.share?.value, "5000000");
  });

  test("plan coverage omits share (never zero) when it cannot be computed", () => {
    // The fact has no snapshot, so its quota share does not resolve.
    const env = buildModelCard(NOW, shareInputs([shareFact({ snapshotId: undefined })]),
      "opencode-go", "model-t", { kind: "ok", asOfMs: NOW } as never);
    assert.equal(env.data?.planCoverage.data?.share, undefined);
  });

  test("privacy and recommendation share the outcomes population; outer coverage never exceeds spend", () => {
    const plans = [{
      id: "plan-unit-9", providerId: "opencode-go", tierKey: "go",
      versions: [{
        id: "pv-unit-9", version: 1, monthlyPriceUsdMicros: 1_000_000n,
        effectiveFromMs: 0, kind: "subscription", tierKey: "go", windows: [],
      }],
    }] as never;
    const inputs = {
      trustedSnapshots: snapModels([unkModel("model-u1"), unkModel("model-u2"), unkModel("model-u3")]),
      archivedSnapshots: [],
      latestSnapshots: snapModels([unkModel("model-u1"), unkModel("model-u2"), unkModel("model-u3")]),
      facts: [], plans, invalidPlanVersionIds: [],
      outcomes: [outcome("model-z"), outcome("model-z"), outcome("model-t")],
      outcomesTruncated: false, outcomeModelKeys: [], residuals: [],
      deviceId: "device-unit-1",
      privacyLayers: [{ groups: { "ZDR+": "shadow", UNK: "deny" } }],
      unpricedFacts: [{
        revisionId: "rev-u-1", deviceId: "device-unit-2",
        providerId: "opencode-go", modelId: "model-t", timestampMs: NOW - 1000,
      }],
      unpricedTruncated: false,
    } as never;
    const env = buildModelCard(NOW, inputs, "opencode-go", "model-t",
      { kind: "ok", asOfMs: NOW } as never);
    // Outcomes population: inference from ZDR+ (shadow). The old
    // catalog population (3 UNK models) inferred deny instead.
    assert.equal(env.data?.privacy.data?.appliedLevel, "shadow");
    assert.notEqual(env.data?.recommendation.data?.status, "denied");
    // Spend is incomplete (unpriced revision in scope): outer too.
    assert.equal(env.data?.spend.coverage?.complete, false);
    assert.equal(env.coverage?.complete, false);
  });
});
