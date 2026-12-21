/* eslint-disable @typescript-eslint/no-explicit-any -- JSON envelope navigation in tests */
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, test } from "node:test";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { T0, DAY, NOW, DEVICE, DEVICE2, PLAN_ID, PV1, PV2, SNAPSHOT_ID, RULE_IMPORTED, RULE_UNSUPPORTED, RULE_INVALID, RULE_CONFLICT_B, OBS_ID, tmpRoot, seedMain, seedDerived, seedAllHistory, seedInvalidWindows, snapshot as seedSnapshot, pricedLine, startForms, getJson, assertNoSecrets } from "../helpers/formsSeed.js";
import { buildPlan } from "../../packages/forms/src/f4.js";
import { derivedStatesOf } from "../../packages/forms/src/f3.js";
import { factQuotaShareScaled } from "../../src/core/reconcile.js";
import { resolveTariffRuleFactorAt } from "../../src/core/tariff-rules.js";
import type { RuleAssertionInput } from "../../src/core/observations.js";
import { openFormsReadPort } from "../../packages/forms/src/read-facade.js";
import { PRICE_GENERATION, serializeCostLines } from "../../src/core/pricing.js";

describe("F4 plan, windows and limits", () => {
  test("episodes, gaps, plan windows with pace, denominators, eras", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const plan = await getJson(started.origin,
        `/api/v1/plan?asOf=${new Date(T0 + DAY).toISOString()}`);
      assert.equal(plan.status, 200);
      assertNoSecrets(plan.body);
      const episodes = plan.env.data.episodes.data;
      assert.equal(episodes.length, 3);
      assert.equal(episodes[0].kind, "subscription");
      assert.equal(episodes[0].toMs, T0 + 10 * DAY);
      const gaps = plan.env.data.gaps.data;
      assert.ok(gaps.some((g: any) => g.fromMs === T0 + 10 * DAY && g.toMs === T0 + 20 * DAY));
      const windows = plan.env.data.windows.data;
      assert.equal(windows[0].basis, "plan");
      assert.equal(windows[0].spec.kind, "calendarMonthly");
      assert.equal("lengthMs" in windows[0].spec, false);
      // model-b has no denominator: its fact is a missing contributor,
      // so the pace sum is unknown — never a known zero (Major 3).
      assert.equal(windows[0].pace.completeness, "unknown");
      assert.equal(windows[0].pace.data, undefined);
      assert.ok(windows[0].pace.unknown.some((u: any) =>
        u.code === "share" && u.reason === "insufficient_evidence"));
      assert.ok((windows[0].pace.provenance.devices ?? []).length >= 1);
      const denoms = plan.env.data.denominators.data;
      const denomA = denoms.find((r: any) => r.model === "model-a");
      assert.equal(denomA.source, "episode_override");
      assert.equal(denomA.denominator.value, "20000000");
      const denomB = denoms.find((r: any) => r.model === "model-b");
      assert.equal(denomB.source, "missing");
      assert.equal("denominator" in denomB, false);
      const eras = plan.env.data.eras.data;
      assert.ok(eras.length > 0);
      assert.ok(eras.some((e: any) => e.counterfactualShare !== undefined));
      assert.ok(plan.env.data.eras.notices.some((n: any) => n.code === "counterfactual_excluded"));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("derived windows without plan; all-history has no pace; invalid windows JSON is invalid block", async () => {
    const root = tmpRoot();
    const derivedPath = join(root, "derived.db");
    seedDerived(derivedPath);
    const d = await startForms(derivedPath);
    try {
      const plan = await getJson(d.started.origin, "/api/v1/plan");
      const windows = plan.env.data.windows.data;
      assert.ok(windows.some((w: any) => w.basis === "derived_from_provider_resetsAt"));
      const derived = windows.find((w: any) => w.basis === "derived_from_provider_resetsAt");
      assert.ok(derived.assumedFields.includes("lengthMs"));
      assert.ok(derived.observationId !== undefined);
    } finally {
      await d.started.close();
      d.readPort.close();
    }

    const histPath = join(root, "hist.db");
    seedAllHistory(histPath);
    const h = await startForms(histPath);
    try {
      const plan = await getJson(h.started.origin, "/api/v1/plan");
      const windows = plan.env.data.windows.data;
      assert.equal(windows[0].basis, "all_history_no_plan");
      assert.equal(plan.body.includes('"pace"'), false);
      assert.equal(plan.body.includes('"spec"'), false);
      assert.equal(plan.body.includes("resetsAtMs"), false);
    } finally {
      await h.started.close();
      h.readPort.close();
    }

    const invPath = join(root, "invalid.db");
    seedInvalidWindows(invPath);
    const inv = await startForms(invPath);
    try {
      const plan = await getJson(inv.started.origin, "/api/v1/plan");
      assert.equal(plan.env.data.windows.completeness, "unknown");
      assert.ok(plan.env.data.windows.unknown.some((u: any) =>
        u.code === "plan" && u.reason === "invalid_data"));
      assert.equal(plan.env.data.episodes.data.length, 1);
    } finally {
      await inv.started.close();
      inv.readPort.close();
    }
  });
});

describe("F3 rules and approval", () => {
  test("list filters, stored vs derived separation, free-form status never echoed", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const all = await getJson(started.origin, "/api/v1/rules");
      assert.equal(all.status, 200);
      assertNoSecrets(all.body);
      const items = all.env.data.items.data;
      assert.equal(items.length, 5);
      const unsupported = items.find((i: any) => i.id === RULE_UNSUPPORTED);
      assert.equal(unsupported.storedStatus, "unknown");
      const imported = items.find((i: any) => i.id === RULE_IMPORTED);
      assert.equal(imported.storedStatus, "imported_unverified");
      assert.equal(imported.derived.superseded, true);
      assert.equal(imported.derived.inEffect, true);
      const conflictB = items.find((i: any) => i.id === RULE_CONFLICT_B);
      assert.equal(conflictB.derived.conflict, true);

      const stored = await getJson(started.origin, "/api/v1/rules?stored=imported_unverified");
      assert.equal(stored.env.data.items.data.length, 2);
      const notInEffect = await getJson(started.origin, "/api/v1/rules?inEffect=false");
      assert.equal(notInEffect.env.data.items.data.length, 0);
      const badStored = await getJson(started.origin, "/api/v1/rules?stored=bogus");
      assert.equal(badStored.status, 400);
      assert.equal(badStored.env.error.params.field, "stored");
      const badTri = await getJson(started.origin, "/api/v1/rules?inEffect=maybe");
      assert.equal(badTri.status, 400);
      assert.equal(badTri.env.error.params.field, "inEffect");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("detail: typed scope/value, evidence allowlist, approval eligibility", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const imported = await getJson(started.origin, `/api/v1/rules/${RULE_IMPORTED}`);
      assert.equal(imported.status, 200);
      assertNoSecrets(imported.body);
      const d = imported.env.data;
      assert.equal(d.format, "modeltally.tariff-rule.v1");
      assert.equal(d.scope.modelId, "model-b");
      assert.equal(d.value.data.factorScaled, "0");
      const refs = d.evidence.data;
      assert.deepEqual(refs[0], { kind: "observation", id: OBS_ID });
      assert.deepEqual(refs[1], { kind: "unknown" });
      // An active assertion already supersedes it: no approval command.
      assert.equal(d.approvalCommand, undefined);

      const eligibleSeed = await getJson(started.origin, `/api/v1/rules/${RULE_INVALID}`);
      assert.equal(eligibleSeed.env.data.format, "invalid");
      assert.equal(eligibleSeed.env.data.approvalCommand, undefined);
      assert.equal(eligibleSeed.env.data.value.completeness, "unknown");

      const unsupported = await getJson(started.origin, `/api/v1/rules/${RULE_UNSUPPORTED}`);
      assert.equal(unsupported.env.data.format, "unsupported");
      assert.equal(unsupported.env.data.value.completeness, "unknown");
      assert.equal(unsupported.env.data.approvalCommand, undefined);

      const missing = await getJson(started.origin, "/api/v1/rules/rule-absent-0000001");
      assert.equal(missing.status, 404);
      const badId = await getJson(started.origin, "/api/v1/rules/not%20valid");
      assert.equal(badId.status, 400);
      assert.equal(badId.env.error.params.field, "id");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("eligible imported rule shows approval commands (no active superseder)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.insertRuleAssertion(tx, {
          id: RULE_IMPORTED, category: "multiplier",
          scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-a" }),
          valueJson: JSON.stringify({
            factorScaled: 5000,
            when: { op: "eq", field: "providerId", value: "opencode-go" },
            rateOverrides: [{
              kind: "input", unit: "tokens",
              usdMicrosPerMillionTokens: "123", tierMinContextTokens: 0,
            }],
          }),
          effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 5,
          ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
          evidenceJson: "[]", status: "imported_unverified",
        });
        // An unverified replacement neither supersedes the rule nor blocks approval.
        opened.store.insertRuleAssertion(tx, {
          id: "rule-imported-0002", category: "multiplier",
          scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-a" }),
          valueJson: JSON.stringify({ factorScaled: 6000 }),
          effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 6,
          supersedes: RULE_IMPORTED,
          ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
          evidenceJson: "[]", status: "imported_unverified",
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, `/api/v1/rules/${RULE_IMPORTED}`);
      assert.equal(r.env.data.format, "modeltally.tariff-rule.v1");
      assert.equal(r.env.data.value.data.factorScaled, "5000");
      assert.equal(r.env.data.value.data.when.op, "eq");
      assert.equal(r.env.data.value.data.rateOverrides[0].usdMicrosPerMillionTokens, "123");
      assert.equal(r.env.data.derived.superseded, false);
      assert.ok(r.env.data.approvalCommand.includes(`--rule ${RULE_IMPORTED}`));
      assert.ok(r.env.data.approvalDryRunCommand.includes("--dry-run"));
      assert.ok(r.env.data.approvalCommand.includes("<sidecar>"));
      assert.equal(r.body.includes(root), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });
});

describe("F4/F3 acceptance fixes (round 3)", () => {
  function seedPlanVersion(path: string, windowsJson: string, price: string): void {
    const opened = openSidecar(path, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        tx.execute("INSERT INTO plan(id, provider_id, tier_key) VALUES (?, 'opencode-go', 'go')", [PLAN_ID]);
        tx.execute(
          `INSERT INTO plan_version(plan_id, id, version, monthly_price_usd_micros,
             effective_from, tier_key, windows_json, kind, effective_to, denominators_json)
           VALUES (?, ?, 1, ?, ?, 'go', ?, 'subscription', NULL, NULL)`,
          [PLAN_ID, PV1, price, T0, windowsJson],
        );
      });
    } finally {
      opened.database.close();
    }
  }

  test("structurally broken window spec (valid JSON) invalidates the block; no derived grid appears", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedPlanVersion(sidecarPath, '[{"key":123}]', "1000000");
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const plan = await getJson(started.origin, "/api/v1/plan");
      assert.equal(plan.status, 200);
      assert.equal(plan.env.data.windows.completeness, "unknown");
      assert.equal(plan.env.data.windows.data, undefined);
      assert.ok(plan.env.data.windows.unknown.some((u: any) =>
        u.code === "plan" && u.reason === "invalid_data"));
      assert.equal(plan.body.includes("derived_from_provider_resetsAt"), false);
      assert.equal(plan.env.data.episodes.data.length, 1);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("broken monthly price is omitted (never a free 0); valid windows stay plan basis", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedPlanVersion(
      sidecarPath,
      JSON.stringify([{
        key: "rolling", kind: "fixed", lengthMs: 18_000_000, anchorMs: T0, capPercent: 20,
      }]),
      "not-a-price",
    );
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const plan = await getJson(started.origin, "/api/v1/plan");
      assert.equal(plan.status, 200);
      const episode = plan.env.data.episodes.data[0];
      assert.equal("price" in episode, false);
      assert.equal(plan.env.data.episodes.completeness, "partial");
      assert.equal(plan.env.data.windows.data[0].basis, "plan");
      assert.equal(plan.body.includes("derived_from_provider_resetsAt"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("unknown stored kind text is invalid/omitted, never coerced to subscription", async () => {
    // The current schema CHECKs kind, so a bogus value can only be
    // exercised at the projection boundary (defense in depth for
    // rows a future writer might produce): build the plan view
    // directly with the facade's invalid-kind marker present.
    const { buildPlan } = await import("../../packages/forms/src/f4.js");
    const env = buildPlan(NOW, {
      facts: [],
      snapshots: [],
      plans: [{
        id: PLAN_ID,
        providerId: "opencode-go",
        tierKey: "go",
        versions: [{
          id: PV1,
          version: 1,
          monthlyPriceUsdMicros: 1_000_000n as never,
          effectiveFromMs: T0,
          kind: "bogus-kind" as never,
          tierKey: "go",
          windows: [{
            key: "rolling", kind: "fixed", lengthMs: 18_000_000, anchorMs: T0, capPercent: 20,
          }],
        }],
      }],
      invalidPlanVersionIds: [PV1],
      invalidPriceVersionIds: [],
      invalidKindVersionIds: [PV1],
      unpricedFacts: [],
      unpricedTruncated: false,
      residuals: [],
      residualsTruncated: false,
      deviceId: DEVICE,
    }, { kind: "ok", asOfMs: NOW });
    assert.equal(env.data?.episodes.data?.length, 0);
    assert.equal(env.data?.windows.completeness, "unknown");
    const body = JSON.stringify(env);
    assert.equal(body.includes("bogus-kind"), false);
    assert.equal(body.includes("derived_from_provider_resetsAt"), false);
  });

  test("rules page cursor walks all rows; garbage cursor is invalid_selector without echo", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        for (let i = 0; i < 55; i++) {
          opened.store.insertRuleAssertion(tx, {
            id: `rule-page-${String(i).padStart(4, "0")}`,
            category: "multiplier",
            scopeJson: "{}", valueJson: "{}",
            recordedAtMs: T0, acceptedAtMs: T0,
            ruleFormat: "vendor.unknown.v9", interpreterStamp: "test-v9",
            evidenceJson: "[]", status: "active",
          });
        }
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const page1 = await getJson(started.origin, "/api/v1/rules");
      assert.equal(page1.status, 200);
      assert.equal(page1.env.data.items.data.length, 50);
      assert.ok(typeof page1.env.data.nextPage === "string" && page1.env.data.nextPage.length > 0);
      const page2 = await getJson(started.origin,
        `/api/v1/rules?page=${encodeURIComponent(page1.env.data.nextPage)}`);
      assert.equal(page2.status, 200);
      assert.equal(page2.env.data.items.data.length, 5);
      assert.equal(page2.env.data.nextPage, undefined);
      const ids = new Set([
        ...page1.env.data.items.data.map((i: any) => i.id),
        ...page2.env.data.items.data.map((i: any) => i.id),
      ]);
      assert.equal(ids.size, 55);

      const garbage = await getJson(started.origin, "/api/v1/rules?page=garbage123");
      assert.equal(garbage.status, 400);
      assert.equal(garbage.env.error.code, "invalid_selector");
      assert.equal(garbage.env.error.params.field, "page");
      assert.equal(garbage.body.includes("garbage123"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("tri-state filters are exact: conflict unknown (null) is excluded by both true and false", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        opened.store.insertRuleAssertion(tx, {
          id: "rule-pair-valid1", category: "multiplier",
          scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-x" }),
          valueJson: JSON.stringify({ factorScaled: 10_000 }),
          recordedAtMs: T0, acceptedAtMs: T0,
          ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
          evidenceJson: "[]", status: "active",
        });
        opened.store.insertRuleAssertion(tx, {
          id: "rule-pair-invalid", category: "multiplier",
          scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-x" }),
          valueJson: JSON.stringify({ factorScaled: -5 }),
          recordedAtMs: T0, acceptedAtMs: T0,
          ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
          evidenceJson: "[]", status: "active",
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const all = await getJson(started.origin, "/api/v1/rules");
      const pair = all.env.data.items.data.filter((i: any) => i.id.startsWith("rule-pair-"));
      assert.equal(pair.length, 2);
      assert.ok(pair.every((i: any) => i.derived.conflict === null));
      assert.ok(pair.every((i: any) => i.derived.inEffect === true));

      const conflictTrue = await getJson(started.origin, "/api/v1/rules?conflict=true");
      assert.equal(conflictTrue.env.data.items.data.length, 0);
      const conflictFalse = await getJson(started.origin, "/api/v1/rules?conflict=false");
      assert.equal(conflictFalse.env.data.items.data.length, 0);
      const inEffectTrue = await getJson(started.origin, "/api/v1/rules?inEffect=true");
      assert.equal(inEffectTrue.env.data.items.data.length, 2);
      const supersededFalse = await getJson(started.origin, "/api/v1/rules?superseded=false");
      assert.equal(supersededFalse.env.data.items.data.length, 2);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("derived grid needs a usable reset; residual without reset stays all-history", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        opened.store.saveResidualObservation(tx, {
          id: "res-noreset-001" as never, accountScope: "opencode-go", kind: "observed",
          observedAtMs: NOW - 3_600_000,
          payloadJson: JSON.stringify({
            windows: [{ key: "monthly", percent: 12, status: "ok" }],
          }),
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const plan = await getJson(started.origin, "/api/v1/plan");
      assert.equal(plan.env.data.windows.data[0].basis, "all_history_no_plan");
      assert.equal(plan.body.includes("derived_from_provider_resetsAt"), false);
      assert.equal(plan.body.includes('"pace"'), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("derived rows reference the observation that supplied each reset", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        opened.store.saveResidualObservation(tx, {
          id: "res-rolling-01" as never, accountScope: "opencode-go", kind: "observed",
          observedAtMs: NOW - 7_200_000,
          payloadJson: JSON.stringify({
            windows: [{ key: "rolling", percent: 5, resetsAtMs: NOW + 3_600_000, status: "ok" }],
          }),
        });
        opened.store.saveResidualObservation(tx, {
          id: "res-monthly-01" as never, accountScope: "opencode-go", kind: "observed",
          observedAtMs: NOW - 3_600_000,
          payloadJson: JSON.stringify({
            windows: [{ key: "monthly", percent: 12, resetsAtMs: NOW + 2 * DAY, status: "ok" }],
          }),
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const plan = await getJson(started.origin, "/api/v1/plan");
      const derived = plan.env.data.windows.data
        .filter((w: any) => w.basis === "derived_from_provider_resetsAt");
      assert.equal(derived.length, 2);
      const byKey = new Map<string, any>(derived.map((w: any) => [w.spec.key, w]));
      assert.equal(byKey.get("rolling")?.observationId, "res-rolling-01");
      assert.equal(byKey.get("monthly")?.observationId, "res-monthly-01");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("asOf cutoff excludes later facts from eras; outer provenance.devices matches coverage", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const early = await getJson(started.origin,
        `/api/v1/plan?asOf=${new Date(T0 + DAY).toISOString()}`);
      const earlyEras = early.env.data.eras.data;
      // The free-era fact (T0+35d) is after the asOf cutoff: no
      // free_period era row may appear in the early view.
      assert.ok(earlyEras.every((e: any) => e.kind !== "free_period"));
      // Outer coverage and provenance.devices agree (G13).
      const devicesIncluded = early.env.coverage.devicesIncluded as string[];
      const provenanceIds = (early.env.provenance.devices ?? [])
        .map((d: any) => d.deviceId).filter((id: any) => id !== undefined).sort();
      assert.deepEqual([...devicesIncluded].sort(), provenanceIds);
      assert.ok(early.env.provenance.devices.some((d: any) =>
        d.deviceId === DEVICE && d.origin === "local"));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  // Direct buildPlan units for Terra scenarios that the seeded
  // fixtures cannot express (missing snapshots, second provider,
  // historical resets) without fighting schema CHECKs.
  const goSnapshot = {
    id: "snap-go-0001", sourceKind: "go", sourceUrl: "https://example.invalid/x",
    fetchedAtMs: T0, contentHash: "h",
    models: [{
      providerId: "opencode-go", modelId: "model-a", aliases: [],
      rates: [{
        kind: "input", unit: "tokens",
        usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
      }],
      goMonthlyUsageUsdMicros: { go: 10_000_000n },
      timeMultipliers: [],
    }],
  } as never;
  const unitFact = (overrides: Record<string, unknown>): never => ({
    revisionId: "rev-unit-x", factId: "fact-unit-x", deviceId: DEVICE,
    messageId: "msg-unit-x", providerId: "opencode-go", modelId: "model-a",
    timestampMs: T0 + 1000, snapshotId: "snap-go-0001",
    pricingBasis: "at_time", completeness: "full",
    exactScaledUsd: 10_000_000_000n, unknownLines: [],
    algoVersion: "pricegen-test", normVersion: "normgen-test",
    ...overrides,
  } as never);
  const unitInputs = (overrides: Record<string, unknown>): never => ({
    facts: [], snapshots: [goSnapshot], plans: [],
    invalidPlanVersionIds: [], invalidPriceVersionIds: [], invalidKindVersionIds: [],
    residuals: [], unpricedFacts: [], deviceId: DEVICE,
    ...overrides,
  } as never);

  test("all-history: missing snapshot, partial fact and unpriced revision make it partial, never complete", () => {
    const env = buildPlan(NOW, unitInputs({
      facts: [
        unitFact({}),
        unitFact({ revisionId: "rev-missing", factId: "fact-missing1", snapshotId: "snap-missing-1", timestampMs: T0 + 2000 }),
        unitFact({
          revisionId: "rev-partial", factId: "fact-partial1",
          completeness: "partial", knownExactScaledUsd: 5_000_000_000n,
          exactScaledUsd: undefined, timestampMs: T0 + 3000,
        }),
      ],
      unpricedFacts: [{ providerId: "opencode-go", timestampMs: T0 + 4000 }],
    }), { kind: "ok", asOfMs: NOW });
    assert.equal(env.data?.windows.data?.[0]?.basis, "all_history_no_plan");
    assert.equal(env.data?.windows.completeness, "partial");
    assert.ok(env.data?.windows.unknown?.some((u) =>
      u.code === "share" && u.reason === "insufficient_evidence"));
    assert.equal(env.coverage?.complete, false);
  });

  test("two providers: outer coverage/provenance name the union, complete stays false", () => {
    const env = buildPlan(NOW, unitInputs({
      facts: [
        unitFact({}),
        unitFact({
          revisionId: "rev-zen-1", factId: "fact-zen-00001",
          deviceId: DEVICE2, providerId: "opencode", modelId: "zen-model",
          snapshotId: "snap-zen-missing", timestampMs: T0 + 2000,
        }),
      ],
    }), { kind: "ok", asOfMs: NOW });
    const included = [...(env.coverage?.devicesIncluded ?? [])].sort();
    assert.deepEqual(included, [DEVICE, DEVICE2].sort());
    assert.equal(env.coverage?.complete, false);
    const devices = env.provenance.devices ?? [];
    assert.ok(devices.some((d) => d.deviceId === DEVICE && d.origin === "local"));
    assert.ok(devices.some((d) => d.deviceId === DEVICE2 && d.origin === "imported" &&
      d.sourceDeviceId === DEVICE2));
    const zenEra = env.data?.eras.data?.find((e) => e.eraId.startsWith("opencode/zen-model/"));
    assert.ok(zenEra !== undefined && zenEra.devicesIncluded.includes(DEVICE2));
  });

  test("derived resets must be observed by asOf and still ahead of asOf", () => {
    const residual = (observedAtMs: number, resetsAtMs: number, id: string): never => ({
      observationId: id, accountScope: "opencode-go", kind: "observed",
      observedAtMs, windowKey: "monthly", percentScaled: 10_000_000n,
      resetsAtMs, status: "ok", payloadPercent: undefined,
    } as never);
    // Observation in the future relative to the historical slice.
    const future = buildPlan(NOW, unitInputs({
      residuals: [residual(3000, 4000, "obs-future-001")],
    }), { kind: "ok", asOfMs: 2000 });
    assert.equal(future.data?.windows.data?.[0]?.basis, "all_history_no_plan");
    // Reset already passed at the slice time: not a live grid.
    const expired = buildPlan(NOW, unitInputs({
      residuals: [residual(1000, 1500, "obs-expired-01")],
    }), { kind: "ok", asOfMs: 2000 });
    assert.equal(expired.data?.windows.data?.[0]?.basis, "all_history_no_plan");
    // Observed before the slice, reset still ahead of it: derived.
    const usable = buildPlan(NOW, unitInputs({
      residuals: [residual(1000, 5000, "obs-usable-001")],
    }), { kind: "ok", asOfMs: 3000 });
    const derived = (usable.data?.windows.data ?? []).find(
      (w) => w.basis === "derived_from_provider_resetsAt",
    );
    assert.equal(derived?.basis, "derived_from_provider_resetsAt");
    assert.equal(derived?.observationId, "obs-usable-001");
  });

  test("all-history bounds include earlier unpriced revisions (partial, not known)", () => {
    const env = buildPlan(NOW, unitInputs({
      facts: [unitFact({ timestampMs: T0 + 2000 })],
      unpricedFacts: [{ providerId: "opencode-go", deviceId: DEVICE, timestampMs: T0 - DAY }],
    }), { kind: "ok", asOfMs: NOW });
    assert.equal(env.data?.windows.data?.[0]?.basis, "all_history_no_plan");
    assert.equal(env.data?.windows.completeness, "partial");
    assert.ok(env.data?.windows.data?.[0]?.computedShare !== undefined);
  });

  test("explicit provider filter scopes union coverage (other provider ignored)", () => {
    const env = buildPlan(NOW, unitInputs({
      facts: [
        unitFact({}),
        unitFact({
          revisionId: "rev-zen-2", factId: "fact-zen-00002",
          deviceId: DEVICE2, providerId: "opencode", modelId: "zen-model",
          snapshotId: "snap-zen-missing", timestampMs: T0 + 2000,
        }),
      ],
      unpricedFacts: [{ providerId: "opencode", deviceId: DEVICE2, timestampMs: T0 + 3000 }],
    }), { kind: "ok", asOfMs: NOW, provider: "opencode-go" });
    assert.deepEqual([...(env.coverage?.devicesIncluded ?? [])], [DEVICE]);
    assert.equal(env.coverage?.complete, true);
    assert.equal((env.provenance.devices ?? []).some((d) => d.deviceId === DEVICE2), false);
  });

  test("hostile predicate field/value in a supported rule is never echoed (blocker 2)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.insertRuleAssertion(tx, {
          id: "rule-hostile-pred1", category: "multiplier",
          scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-a" }),
          valueJson: JSON.stringify({
            factorScaled: 10_000,
            when: { op: "eq", field: "secretPathField", value: "/home/SECRET_TOKEN_XYZ" },
          }),
          recordedAtMs: T0, acceptedAtMs: T0,
          ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
          evidenceJson: "[]", status: "active",
        } as never);
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/rules/rule-hostile-pred1");
      assert.equal(r.status, 200);
      assert.equal(r.env.data.format, "invalid");
      assert.equal(r.env.data.value.completeness, "unknown");
      assert.equal(r.body.includes("SECRET_TOKEN_XYZ"), false);
      assert.equal(r.body.includes("secretPathField"), false);
      assert.equal(r.body.includes("/home/"), false);

      // scope.sourceKind is the same closed enum (Terra major 1):
      // a token-shaped unknown is invalid, never echoed.
      const opened2 = openSidecar(sidecarPath, { create: true });
      try {
        opened2.database.transaction((tx) => {
          opened2.store.insertRuleAssertion(tx, {
            id: "rule-hostile-scope1", category: "multiplier",
            scopeJson: JSON.stringify({ providerId: "opencode-go", sourceKind: "secret_password_abc" }),
            valueJson: JSON.stringify({ factorScaled: 10_000 }),
            recordedAtMs: T0, acceptedAtMs: T0,
            ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
            evidenceJson: "[]", status: "active",
          } as never);
        });
      } finally {
        opened2.database.close();
      }
      const scoped = await getJson(started.origin, "/api/v1/rules/rule-hostile-scope1");
      assert.equal(scoped.env.data.format, "invalid");
      assert.equal(scoped.body.includes("secret_password_abc"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("denominators resolve per fact episode/snapshot (Sol major 5)", () => {
    const snap1 = goSnapshot;
    const snap2 = {
      ...(goSnapshot as never as Record<string, unknown>),
      id: "snap-go-0002",
      models: [{
        providerId: "opencode-go", modelId: "model-a", aliases: [],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
        }],
        goMonthlyUsageUsdMicros: { go: 3_000_000n }, timeMultipliers: [],
      }],
    } as never;
    const plans2 = [{
      id: PLAN_ID, providerId: "opencode-go", tierKey: "go",
      versions: [
        {
          id: PV1, version: 1, monthlyPriceUsdMicros: 1_000_000n as never,
          effectiveFromMs: T0, effectiveToMs: T0 + 10 * DAY, kind: "subscription",
          tierKey: "go", windows: [],
          denominatorsByModelUsdMicros: { "model-a": 2_000_000n },
        },
        {
          id: PV2, version: 2, monthlyPriceUsdMicros: 1_000_000n as never,
          effectiveFromMs: T0 + 10 * DAY, kind: "subscription", tierKey: "go",
          windows: [],
        },
      ],
    }] as never;
    const env = buildPlan(NOW, unitInputs({
      facts: [
        unitFact({ planVersionId: PV1, snapshotId: "snap-go-0001" }),
        unitFact({
          revisionId: "rev-p2", factId: "fact-p200001", messageId: "msg-p2",
          planVersionId: PV2, snapshotId: "snap-go-0002", timestampMs: T0 + 11 * DAY,
        }),
        // Override episode but the fact's snapshot is gone: the
        // override was recorded, never applied to any share.
        unitFact({
          revisionId: "rev-p3", factId: "fact-p300001", messageId: "msg-p3",
          planVersionId: PV1, snapshotId: "snap-missing-9", timestampMs: T0 + 3000,
        }),
      ],
      snapshots: [snap1, snap2],
      plans: plans2,
    }), { kind: "ok", asOfMs: NOW });
    const rows = env.data?.denominators.data ?? [];
    const overrideRow = rows.find((r) => r.source === "episode_override");
    assert.equal(overrideRow?.denominator?.value, "2000000");
    assert.equal(overrideRow?.planVersionId, PV1);
    const catalogRow = rows.find((r) => r.source === "catalog_snapshot");
    assert.equal(catalogRow?.denominator?.value, "3000000");
    assert.equal(catalogRow?.snapshotId, "snap-go-0002");
    // The snapshot-less fact contributes a missing row, not a second
    // (falsely "applied") override row.
    assert.ok(rows.some((r) => r.source === "missing" && r.model === "model-a"));
    assert.equal(rows.filter((r) => r.source === "episode_override").length, 1);
  });

  test("fallback/partial facts never claim an applied denominator (Terra minor)", () => {
    const plansFb = [{
      id: PLAN_ID, providerId: "opencode-go", tierKey: "go",
      versions: [{
        id: PV1, version: 1, monthlyPriceUsdMicros: 1_000_000n as never,
        effectiveFromMs: T0, kind: "subscription", tierKey: "go", windows: [],
        denominatorsByModelUsdMicros: { "model-a": 2_000_000n },
      }],
    }] as never;
    const env = buildPlan(NOW, unitInputs({
      facts: [
        unitFact({ planVersionId: PV1, pricingBasis: "fallback_assumption" }),
        unitFact({
          revisionId: "rev-fb-p", factId: "fact-fbp00001", messageId: "msg-fbp",
          planVersionId: PV1, completeness: "partial", exactScaledUsd: undefined,
          knownExactScaledUsd: 5_000_000_000n, timestampMs: T0 + 2000,
        }),
      ],
      plans: plansFb,
    }), { kind: "ok", asOfMs: NOW });
    const rows = env.data?.denominators.data ?? [];
    assert.equal(rows.some((r) => r.source === "episode_override"), false);
    assert.equal(rows.some((r) => r.denominator !== undefined), false);
  });

  test("path-shaped model ids never reach denominator rows (Sol blocker)", () => {
    for (const hostile of [
      "private/../../fixture.json", "../model-a", "a//b", "a/./b", "/abs/model", "trailing/",
    ]) {
      const env = buildPlan(NOW, unitInputs({
        facts: [unitFact({ modelId: hostile })],
        snapshots: [],
        plans: [],
      }), { kind: "ok", asOfMs: NOW });
      const rows = env.data?.denominators.data ?? [];
      assert.equal(rows.some((r) => r.model === hostile), false, hostile);
      assert.equal(JSON.stringify(env).includes("fixture.json"), false, hostile);
    }
  });

  test("hostile tierKey never reaches denominator DTO; section partial invalid_data (Terra blocker)", () => {
    const plansHostileTier = [{
      id: PLAN_ID, providerId: "opencode-go", tierKey: "go",
      versions: [{
        id: PV1, version: 1, monthlyPriceUsdMicros: 1_000_000n as never,
        effectiveFromMs: T0, kind: "subscription",
        tierKey: "private/../../fixture.json", windows: [],
      }],
    }] as never;
    const env = buildPlan(NOW, unitInputs({
      facts: [unitFact({ planVersionId: PV1 })],
      plans: plansHostileTier,
    }), { kind: "ok", asOfMs: NOW });
    const rows = env.data?.denominators.data ?? [];
    assert.equal(rows.some((r) => r.tier.includes("fixture")), false);
    assert.equal(rows.length, 0);
    assert.equal(env.data?.denominators.completeness, "partial");
    assert.ok(env.data?.denominators.unknown?.some(
      (u: any) => u.code === "denominator" && u.reason === "invalid_data"));
    const serialized = JSON.stringify(env);
    assert.equal(serialized.includes("fixture.json"), false);
    assert.equal(serialized.includes("private/"), false);
  });

  test("non-opaque planVersionId omitted from window rows and eraIds (blocker G4)", () => {
    const plansBadId = [{
      id: PLAN_ID, providerId: "opencode-go", tierKey: "go",
      versions: [{
        id: "bad/../../id", version: 1, monthlyPriceUsdMicros: 1_000_000n as never,
        effectiveFromMs: T0, kind: "subscription", tierKey: "go",
        windows: [{ key: "monthly", kind: "fixed", lengthMs: 30 * DAY, anchorMs: T0, capPercent: 100 }],
      }],
    }] as never;
    const env = buildPlan(NOW, unitInputs({
      facts: [unitFact({ planVersionId: "bad/../../id" })],
      plans: plansBadId,
    }), { kind: "ok", asOfMs: NOW });
    const serialized = JSON.stringify(env);
    assert.equal(serialized.includes("bad/"), false);
    const windows = env.data?.windows.data ?? [];
    for (const w of windows) {
      if (w.basis === "plan") assert.equal("planVersionId" in w, false);
    }
    for (const era of env.data?.eras.data ?? []) {
      assert.equal(era.eraId.includes("bad"), false);
    }
  });

  test("all-history bounds over 145k facts do not overflow (Sol major 6)", () => {
    const many = Array.from({ length: 145_000 }, (_, i) => unitFact({
      revisionId: `rev-many-${i}`, factId: `fact-many-${i}`, messageId: `msg-many-${i}`,
      timestampMs: T0 + (145_000 - i) * 1000,
    }));
    const env = buildPlan(NOW, unitInputs({ facts: many, plans: [] }),
      { kind: "ok", asOfMs: NOW });
    const view = env.data?.windows.data?.[0];
    assert.equal(view?.basis, "all_history_no_plan");
    if (view?.basis === "all_history_no_plan") {
      assert.equal(view.fromMs, T0 + 1000);
    }
  });

  test("slash model ids survive in era rows (Sol minor)", () => {
    const snapSlashEra = {
      id: "snap-go-0001", sourceKind: "go", sourceUrl: "https://example.invalid/x",
      fetchedAtMs: T0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "model-a", aliases: ["vendor/model-a"],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
        }],
        goMonthlyUsageUsdMicros: { go: 10_000_000n },
        timeMultipliers: [],
      }],
    } as never;
    const env = buildPlan(NOW, unitInputs({
      facts: [unitFact({ modelId: "vendor/model-a" })],
      snapshots: [snapSlashEra],
    }), { kind: "ok", asOfMs: NOW });
    const era = env.data?.eras.data?.[0];
    assert.ok(era?.eraId.includes("vendor/model-a"), era?.eraId);
  });

  test("zero override never falls through to the catalog denominator (Terra major)", () => {
    const plansZero = [{
      id: PLAN_ID, providerId: "opencode-go", tierKey: "go",
      versions: [{
        id: PV1, version: 1, monthlyPriceUsdMicros: 1_000_000n as never,
        effectiveFromMs: T0, kind: "subscription", tierKey: "go", windows: [],
        denominatorsByModelUsdMicros: { "model-a": 0n },
      }],
    }] as never;
    const fact = unitFact({ planVersionId: PV1 });
    // Core: recorded override 0 wins, share is unknown.
    assert.equal(factQuotaShareScaled(
      fact as never, [goSnapshot] as never, "go", plansZero as never,
    ), undefined);
    const env = buildPlan(NOW, unitInputs({
      facts: [fact],
      plans: plansZero,
    }), { kind: "ok", asOfMs: NOW });
    const rows = env.data?.denominators.data ?? [];
    assert.equal(rows.some((r) => r.source === "catalog_snapshot"), false);
    assert.equal(rows.some((r) => r.source === "episode_override"), false);
    assert.ok(rows.some((r) => r.source === "missing" && r.model === "model-a"));
  });

  test("slash alias denominator row resolves like the core; unpriced makes eras partial (Sol majors 4-5)", () => {
    const snapSlash = {
      id: "snap-go-0001", sourceKind: "go", sourceUrl: "https://example.invalid/x",
      fetchedAtMs: T0, contentHash: "h",
      models: [{
        providerId: "opencode-go", modelId: "model-a", aliases: ["vendor/model-a"],
        rates: [{
          kind: "input", unit: "tokens",
          usdMicrosPerMillionTokens: 1_000_000n, tierMinContextTokens: 0,
        }],
        goMonthlyUsageUsdMicros: { go: 10_000_000n },
        timeMultipliers: [],
      }],
    } as never;
    const plansSlash = [{
      id: PLAN_ID, providerId: "opencode-go", tierKey: "go",
      versions: [{
        id: PV1, version: 1, monthlyPriceUsdMicros: 1_000_000n as never,
        effectiveFromMs: T0, kind: "subscription", tierKey: "go", windows: [],
      }],
    }] as never;
    const env = buildPlan(NOW, unitInputs({
      facts: [unitFact({
        modelId: "vendor/model-a", planVersionId: PV1,
      })],
      snapshots: [snapSlash],
      plans: plansSlash,
      unpricedFacts: [{ providerId: "opencode-go", timestampMs: T0 + 5000 }],
      unpricedTruncated: false,
    }), { kind: "ok", asOfMs: NOW });
    const rows = env.data?.denominators.data ?? [];
    const slashRow = rows.find((r) => r.model === "vendor/model-a");
    assert.ok(slashRow !== undefined, "slash-alias fact must produce a denominator row");
    assert.equal(slashRow.source, "catalog_snapshot");
    assert.equal(slashRow.denominator?.value, "10000000");
    // Known unpriced revision (no truncation) still makes eras partial.
    assert.equal(env.data?.eras.completeness, "partial");
  });

  test("eras: exact scaled totals carried unrounded (UI rounds); partial facts make eras partial", () => {
    const fractional = buildPlan(NOW, unitInputs({
      facts: [unitFact({ exactScaledUsd: 15_000_000_000n })],
    }), { kind: "ok", asOfMs: NOW });
    const fracRow = fractional.data?.eras.data?.[0];
    // Sub-micro fractions stay present as exact scaled values.
    assert.equal(fracRow?.listUsdEquivalent?.value, "15000000000");

    const whole = buildPlan(NOW, unitInputs({
      facts: [unitFact({ exactScaledUsd: 20_000_000_000n })],
    }), { kind: "ok", asOfMs: NOW });
    assert.equal(whole.data?.eras.data?.[0]?.listUsdEquivalent?.value, "20000000000");

    const partialOnly = buildPlan(NOW, unitInputs({
      facts: [unitFact({
        completeness: "partial", exactScaledUsd: undefined,
        knownExactScaledUsd: 5_000_000_000n,
      })],
    }), { kind: "ok", asOfMs: NOW });
    assert.equal(partialOnly.data?.eras.completeness, "partial");
  });

  test("F3 semantic conflicts: rate-only vs multiplier, disjoint overrides, same-key clash, replacement timing", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        const rule = (
          id: string, modelId: string, value: unknown, extra: Record<string, unknown> = {},
        ) => opened.store.insertRuleAssertion(tx, {
          id: id as never, category: "multiplier",
          scopeJson: JSON.stringify({ providerId: "opencode-go", modelId }),
          valueJson: JSON.stringify(value),
          effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 10,
          ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
          evidenceJson: "[]", status: "active",
          ...extra,
        } as never);
        opened.store.setDeviceId(tx, DEVICE);
        // Pair 1: multiplier vs rate-only (core combines both).
        rule("rule-m1-factor", "model-m1", { factorScaled: 10_000 });
        rule("rule-m1-rate", "model-m1", {
          rateOverrides: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "5", tierMinContextTokens: 0 }],
        });
        // Pair 2: disjoint override keys.
        rule("rule-m2-a", "model-m2", {
          rateOverrides: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "5", tierMinContextTokens: 0 }],
        });
        rule("rule-m2-b", "model-m2", {
          rateOverrides: [{ kind: "output", unit: "tokens", usdMicrosPerMillionTokens: "7", tierMinContextTokens: 0 }],
        });
        // Pair 3: same override key, different price.
        rule("rule-m3-a", "model-m3", {
          rateOverrides: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "5", tierMinContextTokens: 0 }],
        });
        rule("rule-m3-b", "model-m3", {
          rateOverrides: [{ kind: "input", unit: "tokens", usdMicrosPerMillionTokens: "7", tierMinContextTokens: 0 }],
        });
        // Pair 4: replacement accepted later than the first asOf.
        rule("rule-m4-old", "model-m4", { factorScaled: 10_000 });
        rule("rule-m4-new", "model-m4", { factorScaled: 20_000 }, {
          supersedes: "rule-m4-old", acceptedAtMs: T0 + 10 * DAY,
        });
        // Overlapping scopes (Terra major 3): provider-wide vs
        // model-specific, disjoint providers, and cross scopes.
        const rawRule = (id: string, scope: unknown, factor: number) =>
          opened.store.insertRuleAssertion(tx, {
            id: id as never, category: "multiplier",
            scopeJson: JSON.stringify(scope),
            valueJson: JSON.stringify({ factorScaled: factor }),
            effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 10,
            ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
            evidenceJson: "[]", status: "active",
          } as never);
        rawRule("rule-m5-wide", { providerId: "prov-m5" }, 10_000);
        rawRule("rule-m5-specific", { providerId: "prov-m5", modelId: "model-m5" }, 20_000);
        rawRule("rule-m6-a", { providerId: "prov-a" }, 10_000);
        rawRule("rule-m6-b", { providerId: "prov-b" }, 20_000);
        rawRule("rule-m7-a", { providerId: "prov-m7", modelId: "model-m7" }, 10_000);
        rawRule("rule-m7-b", { providerId: "prov-m7", sourceKind: "go" }, 20_000);
        // Lone conditional rule: applicability needs pricing inputs
        // this projection lacks, so conflict is unknown even alone.
        rule("rule-m8-lone", "model-m8", {
          factorScaled: 10_000,
          when: { op: "eq", field: "contextTokens", value: 100_000 },
        });
        // Slash model id pair (Sol major 5): the core applies both;
        // forms must see the conflict too, not null.
        rule("rule-m9-a", "vendor/model-a", { factorScaled: 10_000 });
        rule("rule-m9-b", "vendor/model-a", { factorScaled: 20_000 });
        // Future-effective replacement (Sol major 5): accepted now,
        // effective T0+10d — the old rule stays in effect until then.
        rule("rule-m10-old", "model-m10", { factorScaled: 10_000 });
        rule("rule-m10-new", "model-m10", { factorScaled: 20_000 }, {
          supersedes: "rule-m10-old", acceptedAtMs: T0 + 10,
          effectiveFromMs: T0 + 10 * DAY,
        });
        // Conditional target against a conflicting unconditional rule:
        // the target's applicability is unknown, so conflict stays
        // unknown for both (never a certain true).
        rule("rule-m9-cond", "model-m9", {
          factorScaled: 10_000,
          when: { op: "eq", field: "contextTokens", value: 100_000 },
        });
        rule("rule-m9-plain", "model-m9", { factorScaled: 20_000 });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const at = async (asOfMs: number) => {
        const r = await getJson(started.origin,
          `/api/v1/rules?asOf=${new Date(asOfMs).toISOString()}`);
        return new Map<string, any>(r.env.data.items.data.map((i: any) => [i.id, i.derived]));
      };
      const early = await at(T0 + DAY);
      assert.equal(early.get("rule-m1-factor")?.conflict, false);
      assert.equal(early.get("rule-m1-rate")?.conflict, false);
      assert.equal(early.get("rule-m2-a")?.conflict, false);
      assert.equal(early.get("rule-m3-a")?.conflict, true);
      assert.equal(early.get("rule-m3-b")?.conflict, true);
      assert.equal(early.get("rule-m4-old")?.superseded, false);
      assert.equal(early.get("rule-m4-old")?.conflict, false);
      assert.equal(early.get("rule-m5-wide")?.conflict, true);
      assert.equal(early.get("rule-m5-specific")?.conflict, true);
      assert.equal(early.get("rule-m6-a")?.conflict, false);
      assert.equal(early.get("rule-m6-b")?.conflict, false);
      assert.equal(early.get("rule-m8-lone")?.conflict, null);
      assert.equal(early.get("rule-m9-a")?.conflict, true);
      assert.equal(early.get("rule-m9-b")?.conflict, true);
      assert.equal(early.get("rule-m10-old")?.superseded, false);
      assert.equal(early.get("rule-m9-cond")?.conflict, null);
      assert.equal(early.get("rule-m9-plain")?.conflict, null);
      assert.equal(early.get("rule-m7-a")?.conflict, true);
      assert.equal(early.get("rule-m7-b")?.conflict, true);
      const late = await at(T0 + 20 * DAY);
      assert.equal(late.get("rule-m4-old")?.superseded, true);
      assert.equal(late.get("rule-m4-old")?.conflict, false);
      assert.equal(late.get("rule-m4-new")?.conflict, false);
      assert.equal(late.get("rule-m10-old")?.superseded, true);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("per-key latest residual survives the global recent bound (Sol major 6)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedDerived(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        // Three NEWER observations for an unrelated key push the
        // monthly-bearing observation beyond the recent bound.
        for (let i = 0; i < 3; i++) {
          opened.store.saveResidualObservation(tx, {
            id: `obs-weekly-new-${i}` as never, accountScope: "opencode-go",
            kind: "observed", observedAtMs: NOW - 1000 + i * 1000,
            payloadJson: JSON.stringify({
              windows: [{ key: "weekly", percent: 9, resetsAtMs: NOW + DAY, status: "ok" }],
            }),
          } as never);
        }
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath, {
      limits: { residuals: 2 },
    } as never);
    try {
      const plan = await getJson(started.origin,
        `/api/v1/plan?asOf=${new Date(NOW).toISOString()}`);
      assert.equal(plan.status, 200);
      const windows = plan.env.data.windows.data ?? [];
      assert.ok(windows.some((w: any) =>
        w.basis === "derived_from_provider_resetsAt" && w.spec.key === "monthly"));
      assert.equal(plan.env.data.windows.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("as-of selects the usable reset even when newer rows for the same key fill the history", async () => {
    const sidecarPath = join(tmpRoot(), "sidecar.db");
    seedDerived(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        for (const [id, at, kind] of [
          ["next-observed", NOW + 1000, "observed"],
          ["next-estimated", NOW, "estimated"],
          ["later-next", NOW + 2000, "observed"],
        ] as const) {
          opened.store.saveResidualObservation(tx, {
            id: id as never, accountScope: "opencode-go", kind, observedAtMs: at,
            payloadJson: JSON.stringify({
              windows: [{ key: "monthly", percent: 9, resetsAtMs: NOW + 3 * DAY, status: "ok" }],
            }),
          });
        }
      });
    } finally { opened.database.close(); }
    const { started, readPort } = await startForms(sidecarPath, { limits: { residuals: 2 } });
    try {
      const response = await getJson(started.origin, `/api/v1/plan?asOf=${new Date(NOW).toISOString()}`);
      const row = response.env.data.windows.data.find((w: any) =>
        w.basis === "derived_from_provider_resetsAt" && w.spec.key === "monthly");
      assert.ok(row);
      assert.ok(row.observedAtMs < NOW);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("rule supersession matches pricing for open-start, expired and unverified replacements", () => {
    const original: RuleAssertionInput = {
      id: "open-start-original", category: "multiplier", recordedAtMs: T0, acceptedAtMs: T0,
      ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
      scopeJson: '{"modelId":"vendor/model-a"}',
      valueJson: '{"factorScaled":10000}', status: "active",
    };
    const replacement = {
      ...original, id: "open-start-replacement", supersedes: original.id,
      valueJson: '{"factorScaled":20000}',
    };
    for (const [rule, superseded] of [
      [replacement, true],
      [{ ...replacement, effectiveFromMs: T0, effectiveToMs: NOW }, false],
      [{ ...replacement, effectiveFromMs: T0, status: "imported_unverified" }, false],
    ] as const) {
      const rules = [original, rule];
      const resolved = resolveTariffRuleFactorAt({
        rules, atMs: NOW, providerId: "opencode-go", modelId: "vendor/model-a", sourceKind: "go",
      });
      assert.equal(resolved.status === "resolved" && resolved.factorScaled, superseded ? 20_000 : 10_000);
      const derived = derivedStatesOf(original, rules, NOW);
      assert.equal(derived.superseded, superseded);
      assert.equal(derived.conflict, false);
    }
    const narrower = { ...replacement, scopeJson: '{"providerId":"opencode-go","modelId":"vendor/model-a"}' };
    assert.equal(derivedStatesOf(original, [original, narrower], NOW).superseded, null);
    const conditional = { ...replacement, valueJson: '{"factorScaled":20000,"when":{"op":"eq","field":"contextTokens","value":2}}' };
    assert.equal(derivedStatesOf(original, [original, conditional], NOW).superseded, null);
    for (const invalid of [
      { ...replacement, valueJson: '{"factorScaled":-1}' },
      { ...replacement, ruleFormat: "unsupported-v2" },
      { ...replacement, id: original.id },
    ]) {
      const derived = derivedStatesOf(original, [original, invalid], NOW);
      assert.equal(derived.superseded, null);
      assert.equal(derived.conflict, null);
    }
    const cycle = { ...original, supersedes: replacement.id };
    assert.equal(derivedStatesOf(cycle, [cycle, replacement], NOW).superseded, null);
  });

  test("facade unpriced population: latest-per-message, fork guard, truncation, device", () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        opened.store.saveSnapshot(tx, seedSnapshot(SNAPSHOT_ID, T0, "hash-facade"));
        const insertRevision = (
          revisionId: string, deviceId: string, messageId: string,
          sessionId: string, atMs: number,
        ) => {
          tx.execute(
            `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
               session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
               variant, stored_cost_text, raw_data, raw_hash, created_at)
             VALUES (?, ?, ?, 1, ?, 'assistant', 1, ?, ?, 'opencode-go', 'model-a', NULL,
               NULL, '{}', ?, ?)`,
            [revisionId, deviceId, messageId, sessionId, atMs, atMs, `hash-${revisionId}`, atMs],
          );
        };
        tx.execute(
          `INSERT INTO src_session(device_id, id, fork_session_id, time_created, time_updated)
           VALUES (?, 'sess-a', NULL, ?, ?)`,
          [DEVICE, T0, T0],
        );
        tx.execute(
          `INSERT INTO src_session(device_id, id, fork_session_id, time_created, time_updated)
           VALUES (?, 'sess-fork', 'parent-1', ?, ?)`,
          [DEVICE, T0 + 5000, T0 + 5000],
        );
        // Older revision of a priced message: not a separate contribution.
        insertRevision("rev-old", DEVICE, "msg-pair", "sess-a", T0);
        insertRevision("rev-new", DEVICE, "msg-pair", "sess-a", T0 + 1000);
        opened.store.insertCostRow(tx, {
          revisionId: "rev-new" as never,
          normVersion: "normgen-test1", algoVersion: PRICE_GENERATION,
          snapshotId: SNAPSHOT_ID, exactScaledUsd: 1_000_000n * 1_000_000n * 10_000n,
          linesJson: serializeCostLines({
            completeness: "full",
            lines: [pricedLine(1_000_000n, 1_000_000n * 1_000_000n * 10_000n)],
            unknownLines: [],
          }),
          pricingBasis: "at_time", factId: "fact-facade-001",
          recordedAtMs: T0 + 1100, acceptedAtMs: T0 + 1200,
        });
        // Pre-fork duplicate revision: excluded by the fork guard.
        insertRevision("rev-fork", DEVICE, "msg-fork", "sess-fork", T0 + 2000);
        // Genuinely unpriced latest revisions on the second device.
        insertRevision("rev-unpriced", DEVICE2, "msg-lonely", "sess-a", T0 + 3000);
        insertRevision("rev-unpriced-2", DEVICE2, "msg-lonely-2", "sess-a", T0 + 4000);
      });
    } finally {
      opened.database.close();
    }
    const port = openFormsReadPort({ sidecarPath, sourceConfigured: false });
    try {
      const inputs = port.planInputs();
      assert.deepEqual(inputs.unpricedFacts.map((u) => u.timestampMs), [T0 + 3000, T0 + 4000]);
      assert.equal(inputs.unpricedFacts[0]?.deviceId, DEVICE2);
      assert.equal(inputs.unpricedTruncated, false);
    } finally {
      port.close();
    }
    const limited = openFormsReadPort({
      sidecarPath, sourceConfigured: false, unpricedLimit: 1,
    });
    try {
      const inputs = limited.planInputs();
      assert.equal(inputs.unpricedTruncated, true);
      assert.equal(limited.revisionDetail("rev-unpriced-2")?.revisionId, "rev-unpriced-2");
    } finally {
      limited.close();
    }
  });

  test("bounded reset selection keeps supported grids and discloses missing keys", async () => {
    const { buildPlan } = await import("../../packages/forms/src/f4.js");
    const env = buildPlan(NOW, {
      facts: [],
      snapshots: [],
      plans: [],
      invalidPlanVersionIds: [],
      invalidPriceVersionIds: [],
      invalidKindVersionIds: [],
      unpricedFacts: [],
      unpricedTruncated: false,
      residuals: [{
        accountScope: "opencode-go",
        windowKey: "monthly",
        observationId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        observedAtMs: NOW - 1000,
        kind: "observed",
        status: "ok",
        percentScaled: 42_000_000n,
        payloadPercent: undefined,
        resetsAtMs: NOW + DAY,
      }],
      residualsTruncated: true,
      deviceId: DEVICE,
    }, { kind: "ok", asOfMs: NOW });
    // A usable reset exists: the derived grid IS claimed from it,
    // but truncation is disclosed (another key's reset may be
    // missing) instead of blanking the grid.
    assert.equal(env.data?.windows.completeness, "partial");
    assert.ok(env.data?.windows.unknown?.some((u) => u.code === "observations"));
    assert.equal(env.data?.windows.data?.[0]?.basis, "derived_from_provider_resetsAt");
  });
});
