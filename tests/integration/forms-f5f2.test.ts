/* eslint-disable @typescript-eslint/no-explicit-any -- JSON envelope navigation in tests */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, test } from "node:test";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import { knownSection, validateViewEnvelope } from "../../packages/forms/src/envelope.js";
import { T0, DAY, NOW, DEVICE, DEVICE2, ARCHIVED_ID, PV1, PV2, SNAPSHOT_ID, FULL_EXACT, tmpRoot, seedMain, startForms, getJson, assertNoSecrets } from "../helpers/formsSeed.js";

describe("F5 data status", () => {
  test("summary has all ten sections; section request returns only it; catalog detail", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath, {
      identityRaw: {
        version: 1,
        installationLabels: { [DEVICE]: "laptop" },
        subscriptions: [{
          provider: "opencode-go", tier: "go", planVersionId: PV1,
          label: "main-sub", ownerLabel: "owner-one",
        }],
      },
      retention: { payloadMaxBytes: 4096, payloadTtlDays: 7 },
    });
    try {
      const summary = await getJson(started.origin, "/api/v1/status");
      assert.equal(summary.status, 200);
      assertNoSecrets(summary.body);
      const names = Object.keys(summary.env.data).sort();
      assert.deepEqual(names, [
        "catalog", "counts", "generations", "identity", "ingest",
        "launches", "observations", "retention", "sidecar", "source",
      ]);
      const identity = summary.env.data.identity.data;
      assert.equal(identity.installationInitialized, true);
      assert.equal(identity.installation.deviceId, DEVICE);
      assert.equal(identity.installation.localLabel, "laptop");
      assert.equal(identity.subscriptions[0].localLabel, "main-sub");
      assert.ok(summary.env.data.identity.provenance.devices.some((d: any) =>
        d.deviceId === DEVICE && d.origin === "local"));
      assert.ok(summary.env.data.launches.coverage.devicesIncluded.includes(DEVICE));
      assert.deepEqual(summary.env.data.counts.data.populations.map((p: any) => p.code),
        ["revisions", "full_facts", "partial_facts", "unpriced_revisions", "pricing_attempts"]);
      assert.ok(summary.env.data.generations.data.priceGenerations
        .some((g: any) => g.stamp.startsWith("pricegen-")));
      assert.ok(summary.env.data.generations.data.normGenerations
        .some((g: any) => g.stamp === "normgen-test1"));

      const one = await getJson(started.origin, "/api/v1/status?section=counts");
      assert.equal(one.env.data.section, "counts");
      assert.deepEqual(Object.keys(one.env.data).sort(), ["result", "section"]);

      const detail = await getJson(started.origin,
        `/api/v1/status?section=catalog&id=${ARCHIVED_ID}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.env.data.result.data.snapshot.trustState, "archived");
      assert.ok(detail.env.data.result.notices.some((n: any) => n.code === "snapshot_archived"));
      const missing = await getJson(started.origin,
        "/api/v1/status?section=catalog&id=nope000000000000000000001");
      assert.equal(missing.status, 404);
      assert.equal(missing.env.error.code, "not_found");

      const badCombo = await getJson(started.origin, "/api/v1/status?section=counts&id=abc");
      assert.equal(badCombo.status, 400);
      assert.equal(badCombo.env.error.params.field, "id");

      const obs = summary.env.data.observations.data;
      assert.equal(obs.catalogObservations[0].payloadState, "missing");
      assert.equal(summary.env.data.observations.notices.some((n: any) => n.code === "payload_evicted"), false);
      assert.equal(obs.interpretations[0].pricesStatus, "partial");
      assert.equal(obs.residualObservations.length, 1);
      const launches = summary.env.data.launches.data.launches;
      assert.equal(launches[0].covered, true);
      // An explicitly recorded server launch is uncovered.
      assert.ok(launches.some((l: any) => l.runId === "run-2" && l.covered === false));
      assert.equal(summary.env.data.sidecar.data.integrityCheck, "not_checked");
      assert.equal(summary.env.data.retention.data.payloadMaxBytes, "4096");
      assert.equal(summary.env.data.retention.data.payloadTtlMs, String(7 * 86_400_000));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("identity: invalid section ignored whole with safe count; duplicates dropped together", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const bad = await startForms(sidecarPath, {
      identityRaw: { version: 2, installationLabels: { [DEVICE]: "laptop" } },
    });
    try {
      const r = await getJson(bad.started.origin, "/api/v1/status?section=identity");
      assert.equal(r.env.data.result.data.installation.localLabel, undefined);
      assert.ok(r.env.data.result.notices.some((n: any) =>
        n.code === "identity_config_invalid" && n.params.count === "1"));
      assert.equal(r.body.includes("laptop"), false);
    } finally {
      await bad.started.close();
      bad.readPort.close();
    }
    const dup = await startForms(sidecarPath, {
      identityRaw: {
        version: 1,
        subscriptions: [
          { provider: "opencode-go", tier: "go", planVersionId: PV1, label: "one" },
          { provider: "opencode-go", tier: "go", planVersionId: PV1, label: "two" },
          { provider: "opencode-go", tier: "go", planVersionId: PV2, label: "kept",
            effectiveFromMs: 123 },
          { provider: "opencode-go", tier: "go", planVersionId: "missing-pv-00000000001", label: "ghost" },
        ],
      },
    });
    try {
      const r = await getJson(dup.started.origin, "/api/v1/status?section=identity");
      // duplicate pair dropped together; interval-field entry and unknown
      // planVersionId entry dropped individually: nothing kept.
      assert.equal(r.env.data.result.data.subscriptions.length, 0);
      assert.ok(r.env.data.result.notices.some((n: any) => n.code === "identity_config_invalid"));
      assert.equal(r.body.includes("kept"), false);
      assert.equal(r.body.includes("ghost"), false);
    } finally {
      await dup.started.close();
      dup.readPort.close();
    }
  });

  test("unsupported layout diagnostic: shell+status with safe error, no path", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    opened.database.transaction((tx) => {
      tx.execute("UPDATE meta SET value = 'NOT_CURRENT' WHERE key = 'layout'");
    });
    opened.database.close();
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=counts");
      // Single failing section: outer envelope is unknown without data,
      // with the diagnostic cause surfaced once at the outer level.
      assert.equal(r.env.completeness, "unknown");
      assert.equal(r.env.error.code, "unsupported_layout");
      assert.equal(r.env.data, undefined);
      assert.equal(r.body.includes(root), false);
      assertNoSecrets(r.body);
    } finally {
      await started.close();
      readPort.close();
    }
  });
});

describe("F2 model list and card", () => {
  test("list current catalog; card terms/privacy/host/recommendation", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const list = await getJson(started.origin, "/api/v1/models");
      assert.equal(list.status, 200);
      assertNoSecrets(list.body);
      const items = list.env.data.items.data;
      // The list is a usage view: catalog models with no facts are not
      // listed (the snapshot carries thousands of them).
      assert.equal(items.length, 2);
      const byModel = new Map<string, any>(items.map((i: any) => [i.model, i]));
      assert.equal(byModel.get("model-a").era, "paid");
      assert.equal(byModel.get("model-b").era, "free");
      assert.equal(byModel.get("model-a").hostAllowed, "unreported");
      // v2 list columns: price, spend, share, facts, single denominator.
      // Two full at_time facts on model-a, both under a $20 denominator.
      assert.equal(byModel.get("model-a").facts, "2");
      assert.equal(byModel.get("model-a").amount.value, (2n * FULL_EXACT).toString());
      assert.equal(byModel.get("model-a").share.value, "10000000");
      assert.equal(byModel.get("model-a").denominator.value, "20000000");
      assert.deepEqual(byModel.get("model-a").prices.map((p: any) => p.kind), ["input", "output"]);
      assert.equal(byModel.get("model-a").prices[0].rate.value, "1000000");
      assert.equal(byModel.get("model-b").facts, "1");
      assert.equal(byModel.has("model-c"), false);

      const card = await getJson(started.origin, "/api/v1/models/opencode-go/model-a");
      assert.equal(card.status, 200);
      assertNoSecrets(card.body);
      assert.equal(card.env.data.hostAllowed.data.status, "unreported");
      const terms = card.env.data.terms.data;
      assert.equal(terms.era, "paid");
      assert.equal(terms.rates.length, 2);
      assert.deepEqual(terms.rates[0].rate, {
        unit: "list_USD_micros_per_million", perUnit: "tokens", value: "1000000",
      });
      assert.equal(terms.rates[0].tierMinContextTokens, "0");
      const privacy = card.env.data.privacy.data;
      assert.equal(privacy.group, "ZDR+");
      assert.equal(privacy.appliedLevel, "advise");
      const rec = card.env.data.recommendation.data;
      assert.ok(["advise", "shadow"].includes(rec.status));
      assert.equal(rec.manual, "2");
      assert.equal(rec.untaggedFailures, "1");
      assert.ok(card.env.data.recommendation.provenance.devices.some((d: any) =>
        d.deviceId === DEVICE && d.origin === "local"));
      const perDevice = card.env.data.perDeviceOutcomes.data;
      assert.equal(perDevice.length, 2);
      assert.ok(perDevice.some((d: any) => d.origin === "local" && d.successes === "2"));
      assert.ok(perDevice.some((d: any) => d.origin === "imported" && d.sourceDeviceId === DEVICE2));

      // alias ambiguity: shared-alias is claimed by both models
      const aliases = card.env.data.identity.data.aliases;
      assert.ok(aliases.some((a: any) => a.alias === "shared-alias" && a.ambiguous === true));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("card: x0 multiplier, missing privacy attrs -> UNK, asOf snapshot selection, selectors", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const cardB = await getJson(started.origin, "/api/v1/models/opencode-go/model-b");
      assert.equal(cardB.status, 200);
      const termsB = cardB.env.data.terms.data;
      assert.equal(termsB.era, "free");
      assert.equal(termsB.multipliers[0].factorScaled, "0");
      assert.equal(termsB.multipliers[0].ruleKind, "time");
      const privacyB = cardB.env.data.privacy.data;
      assert.equal(privacyB.group, "UNK");
      assert.deepEqual(privacyB.missingAttributes.sort(), ["training", "zdr"]);
      assert.equal(privacyB.appliedLevel, "deny");

      const before = await getJson(started.origin,
        `/api/v1/models/opencode-go/model-a?asOf=${new Date(T0 - DAY).toISOString()}`);
      assert.equal(before.env.data.terms.completeness, "unknown");
      assert.equal(before.env.data.terms.data, undefined);

      const deviceFiltered = await getJson(started.origin,
        `/api/v1/models/opencode-go/model-a?device=${DEVICE2}`);
      assert.equal(deviceFiltered.env.data.recommendation.data.total, "1");
      assert.equal(deviceFiltered.env.data.perDeviceOutcomes.data.length, 1);

      const missing = await getJson(started.origin, "/api/v1/models/opencode-go/no-such-model");
      assert.equal(missing.status, 404);
      assert.equal(missing.env.error.code, "not_found");

      const bad = await getJson(started.origin, "/api/v1/models/opencode-go/model-a?bogus=1");
      assert.equal(bad.status, 400);
      assert.equal(bad.env.error.code, "invalid_selector");
      assert.equal(bad.body.includes("bogus"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("reserved ZDR<n> group survives envelope validation", () => {
    const env = knownSection({
      group: "ZDR<n>", missingAttributes: [], appliedLevel: "shadow",
      policySource: "builtin", demotionReasons: [],
      provenance: { sourceKinds: ["sidecar"] },
    }, {
      asOfMs: NOW, generatedAtMs: NOW, provenance: { sourceKinds: ["sidecar"] },
    });
    assert.equal(validateViewEnvelope(env), true);
  });
});

describe("F5/F2 acceptance fixes (round 3)", () => {
  test("privacy demotionReasons come from the core reason; most_numerous is unknown source; no_snapshot is visible", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const plain = await startForms(sidecarPath);
    try {
      const card = await getJson(plain.started.origin, "/api/v1/models/opencode-go/model-a");
      // Demotion reasons live on the current recommendation (read
      // time), not inside the dated privacy classification.
      assert.deepEqual(card.env.data.recommendation.data.demotionReasons,
        ["untagged_requires_explicit_default"]);
      assert.equal(card.env.data.privacy.data.demotionReasons, undefined);

      const beforeAll = await getJson(plain.started.origin,
        `/api/v1/models/opencode-go/model-a?asOf=${new Date(T0 - DAY).toISOString()}`);
      assert.equal(beforeAll.env.data.privacy.data.group, "UNK");
      assert.equal(beforeAll.env.data.privacy.data.classificationReason, "no_snapshot");
    } finally {
      await plain.started.close();
      plain.readPort.close();
    }

    const defaultLayer = await startForms(sidecarPath, {
      privacy: { default: "shadow" },
    });
    try {
      const cardDefault = await getJson(defaultLayer.started.origin,
        "/api/v1/models/opencode-go/model-a");
      // An owner default layer is still an owner declaration.
      assert.equal(cardDefault.env.data.privacy.data.policySource, "owner");
      assert.equal(cardDefault.env.data.privacy.data.appliedLevel, "shadow");
    } finally {
      await defaultLayer.started.close();
      defaultLayer.readPort.close();
    }

    const layered = await startForms(sidecarPath, {
      privacy: { groups: { "ZDR+": "deny" } },
    });
    try {
      const cardC = await getJson(layered.started.origin, "/api/v1/models/opencode-go/model-c");
      assert.equal(cardC.status, 200);
      // ZDR- has no explicit layer; the most-numerous inference from
      // the explicit ZDR+ deny tightens it, but that is not an owner
      // declaration for this model: policySource stays unknown.
      assert.equal(cardC.env.data.privacy.data.policySource, "unknown");
      assert.equal(cardC.env.data.privacy.data.appliedLevel, "deny");
    } finally {
      await layered.started.close();
      layered.readPort.close();
    }
  });

  test("identity unattributed rows carry real counts, never fabricated zeros", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.recordOutcome(tx, {
          id: "out-unattr" as never, recordedAtMs: NOW - 1000,
          providerId: "opencode-go", modelId: "model-a", verdict: "failure",
          source: "automatic", signal: "auto_steps",
        });
        opened.store.insertLaunch(tx, {
          id: "launch-unattr", runId: "run-unattr", anchor: "setup",
          source: "observer", launchedAtMs: NOW - 2000,
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=identity");
      const devices = r.env.data.result.data.devices;
      const unattributed = devices.find((d: any) => d.origin === "unknown");
      assert.ok(unattributed !== undefined, "unattributed device row must exist");
      assert.equal("deviceId" in unattributed, false);
      assert.equal(unattributed.outcomes, "1");
      assert.equal(unattributed.launches, "1");
      // Unattributed aggregate always sorts last (never as "").
      assert.equal(devices[devices.length - 1]?.deviceId, undefined);
      assert.equal(devices[devices.length - 1]?.origin, "unknown");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("status lists over their bound are partial, never complete-known", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        for (let i = 0; i < 55; i++) {
          opened.store.saveResidualObservation(tx, {
            id: `resobs-${String(i).padStart(4, "0")}` as never,
            accountScope: "opencode-go", kind: "observed",
            observedAtMs: T0 + i * 1000,
            payloadJson: JSON.stringify({
              windows: [{ key: "monthly", percent: 1, status: "ok" }],
            }),
          });
        }
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=observations");
      assert.equal(r.status, 200);
      assert.equal(r.env.data.result.completeness, "partial");
      assert.ok(r.env.data.result.unknown.some((u: any) =>
        u.code === "observations" && u.reason === "insufficient_evidence"));
      assert.equal(r.env.data.result.data.residualObservations.length, 50);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("corrupt residual percent does not fail status sections with a 500", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        tx.execute(
          "INSERT INTO residual_observation(id, account_scope, kind, observed_at, payload_json) VALUES ('res-garbage-1', 'opencode-go', 'observed', ?, '{}')",
          [T0],
        );
        tx.execute(
          "INSERT INTO residual_window(observation_id, window_key, percent_scaled, resets_at, status) VALUES ('res-garbage-1', 'monthly', 'garbage', NULL, 'ok')",
          [],
        );
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status");
      assert.equal(r.status, 200);
      const observations = r.env.data.observations;
      assert.ok(observations.data !== undefined);
      // The corrupt percent is disclosed, not silently dropped (nit 1).
      assert.equal(observations.completeness, "partial");
      assert.ok(observations.unknown.some((u: any) =>
        u.code === "observations" && u.reason === "invalid_data"));
      const wins = observations.data.residualObservations[0].windows;
      assert.equal(wins.length, 1);
      assert.equal("usedPercent" in wins[0], false);
      assert.equal(r.env.data.counts.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("outer coverage and provenance.devices on status summary and model card (G13)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const summary = await getJson(started.origin, "/api/v1/status");
      assert.ok(summary.env.coverage.devicesIncluded.includes(DEVICE));
      assert.ok(summary.env.provenance.devices.some((d: any) =>
        d.deviceId === DEVICE && d.origin === "local"));
      const counts = await getJson(started.origin, "/api/v1/status?section=counts");
      assert.ok(counts.env.data.result.coverage.devicesIncluded.includes(DEVICE));

      const card = await getJson(started.origin, "/api/v1/models/opencode-go/model-a");
      assert.ok(card.env.coverage.devicesIncluded.includes(DEVICE));
      assert.ok(card.env.coverage.devicesIncluded.includes(DEVICE2));
      assert.ok(card.env.provenance.devices.length >= 2);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("refetch of old catalog content does not resurrect a removed model in list or card", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const { snapshot: makeSnapshot } = await import("../helpers/formsSeed.js");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        // A: model-a paid. B (later fetch): model removed.
        opened.store.saveSnapshot(tx, {
          ...makeSnapshot("snap-a-0001", T0, "hash-a"),
          models: (makeSnapshot("snap-a-0001", T0, "hash-a").models as any[])
            .filter((m: any) => m.modelId === "model-a"),
        });
        opened.store.saveSnapshot(tx, {
          ...makeSnapshot("snap-b-0002", T0 + 10 * DAY, "hash-b"),
          models: [],
        });
        // Refetch of A's content: same hash, fetched_at must not move,
        // only last_seen_at refreshes.
        opened.store.saveSnapshot(tx, {
          ...makeSnapshot("snap-a-0001", T0, "hash-a"),
          lastSeenAtMs: T0 + 20 * DAY,
          models: (makeSnapshot("snap-a-0001", T0, "hash-a").models as any[])
            .filter((m: any) => m.modelId === "model-a"),
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const list = await getJson(started.origin, "/api/v1/models");
      assert.equal(list.env.data.items.data.some((m: any) => m.model === "model-a"), false);
      const card = await getJson(started.origin, "/api/v1/models/opencode-go/model-a");
      assert.equal(card.env.data.terms.completeness, "unknown");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("hostile F5 code strings collapse to unknown/omitted, never echoed (blocker 2)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.insertObservation(tx, {
          id: "obs-hostile-01", kind: "SECRET_KIND_XYZ", sourceKind: "evil-source",
          sourceUrl: "https://example.invalid/x",
          observedAtMs: T0, acceptedAtMs: T0 + 10,
          status: "success", completeness: "complete",
        });
        opened.store.insertLaunch(tx, {
          id: "launch-hostile", deviceId: DEVICE, runId: "run-hostile-1",
          anchor: "SECRET_ANCHOR_XYZ", source: "evil-source",
          launchedAtMs: T0, refreshStatus: "SECRET_REFRESH_XYZ",
        });
        opened.store.insertInterpretation(tx, {
          id: "interp-hostile", observationId: "obs-hostile-01",
          interpreter: "SECRET_INTERP_XYZ", interpretedAtMs: T0 + 20,
          inventoryStatus: "SECRET_STATUS_XYZ" as never, pricesStatus: "complete",
          attributesStatus: "complete",
        });
        opened.store.saveResidualObservation(tx, {
          id: "res-hostile-01" as never, accountScope: "/private/scope",
          kind: "SECRET_RESID_XYZ" as never, observedAtMs: T0,
          payloadJson: JSON.stringify({
            windows: [{ key: "/private/key", percent: 1, status: "ok" }],
          }),
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const obs = await getJson(started.origin, "/api/v1/status?section=observations");
      assert.equal(obs.env.data.result.completeness, "partial");
      assert.ok(obs.env.data.result.unknown.some((d: any) => d.reason === "invalid_data"));
      const row = obs.env.data.result.data.catalogObservations
        .find((o: any) => o.id === "obs-hostile-01");
      assert.equal(row.kind, "unknown");
      assert.equal(row.sourceKind, "unknown");
      assert.equal(obs.body.includes("SECRET_KIND_XYZ"), false);
      assert.equal(obs.body.includes("evil-source"), false);
      const launches = await getJson(started.origin, "/api/v1/status?section=launches");
      assert.equal(launches.env.data.result.completeness, "partial");
      const launch = launches.env.data.result.data.launches
        .find((l: any) => l.runId === "run-hostile-1");
      assert.equal("anchor" in launch, false);
      assert.equal("source" in launch, false);
      assert.equal("refreshStatus" in launch, false);
      assert.equal(launch.covered, null);
      assert.equal(launches.body.includes("SECRET_ANCHOR_XYZ"), false);
      assert.equal(launches.body.includes("SECRET_REFRESH_XYZ"), false);
      const interp = obs.env.data.result.data.interpretations
        .find((i: any) => i.id === "interp-hostile");
      assert.equal(interp.interpreter, "unknown");
      assert.equal(interp.inventoryStatus, "unknown");
      assert.equal(obs.body.includes("SECRET_INTERP_XYZ"), false);
      const resid = obs.env.data.result.data.residualObservations
        .find((r: any) => r.observationId === "res-hostile-01");
      assert.equal(resid.kind, "unknown");
      assert.equal(resid.accountScope, "unknown-scope");
      assert.deepEqual(resid.windows, []);
      assert.equal(obs.body.includes("/private/"), false);
      assert.equal(obs.body.includes("SECRET_RESID_XYZ"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("historical privacy uses the snapshot in effect at asOf, current uses today's", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const { snapshot: makeSnapshot } = await import("../helpers/formsSeed.js");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        const withPrivacy = (m: any, privacy: any) => ({ ...m, privacy });
        const base = makeSnapshot("snap-p1-001", T0, "hash-p1");
        opened.store.saveSnapshot(tx, {
          ...base,
          models: (base.models as any[]).map((m: any) =>
            m.modelId === "model-a" ? withPrivacy(m, { training: false, zdr: true }) : m),
        });
        const newer = makeSnapshot("snap-p2-002", T0 + 10 * DAY, "hash-p2");
        opened.store.saveSnapshot(tx, {
          ...newer,
          models: (newer.models as any[]).map((m: any) =>
            m.modelId === "model-a" ? withPrivacy(m, undefined) : m),
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const historical = await getJson(started.origin,
        `/api/v1/models/opencode-go/model-a?asOf=${new Date(T0 + 5 * DAY).toISOString()}`);
      assert.equal(historical.env.data.privacy.data.group, "ZDR+");
      const current = await getJson(started.origin, "/api/v1/models/opencode-go/model-a");
      assert.equal(current.env.data.privacy.data.group, "UNK");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("corrupt fact rows isolate to counts; source/sidecar/catalog stay readable", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
             variant, stored_cost_text, raw_data, raw_hash, created_at)
           VALUES ('rev-corrupt', ?, 'msg-corrupt', 9, 'sess-a', 'assistant', 1, ?, ?, 'opencode-go', 'model-a', NULL, NULL, '{}', 'hash-corrupt', ?)`,
          [DEVICE, T0, T0, T0],
        );
        tx.execute(
          `INSERT INTO msg_cost(revision_id, norm_version, algo_version, snapshot_id,
             exact_scaled_usd, pricing_basis, priced_at, accepted_at, fact_id)
           VALUES ('rev-corrupt', 'normgen-test1', 'pricegen-corrupt', '', 'garbage', 'at_time', ?, ?, 'fact-corrupt-1')`,
          [T0, T0],
        );
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const source = await getJson(started.origin, "/api/v1/status?section=source");
      assert.equal(source.status, 200);
      // No source configured: outer unknown without data (section-level
      // unknown only), and crucially not a 500 from the corrupt facts.
      assert.equal(source.env.completeness, "unknown");
      assert.ok(source.env.unknown.some((u: any) => u.code === "source"));
      const sidecar = await getJson(started.origin, "/api/v1/status?section=sidecar");
      assert.equal(sidecar.env.data.result.completeness, "known");
      const catalog = await getJson(started.origin, "/api/v1/status?section=catalog");
      assert.equal(catalog.env.data.result.completeness, "known");
      const counts = await getJson(started.origin, "/api/v1/status?section=counts");
      assert.equal(counts.env.completeness, "unknown");
      assert.equal(counts.env.error.code, "internal_error");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("counts read failure does not hide catalog/observations/sidecar (Terra major 2)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    // Drop after opening (as in Terra's repro): the already-open
    // read-only connection must isolate the failure to counts.
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute("DROP TABLE pricing_attempt", []);
      });
    } finally {
      opened.database.close();
    }
    try {
      const catalog = await getJson(started.origin, "/api/v1/status?section=catalog");
      assert.equal(catalog.status, 200);
      assert.equal(catalog.env.data.result.completeness, "known");
      const observations = await getJson(started.origin, "/api/v1/status?section=observations");
      assert.equal(observations.status, 200);
      assert.ok(observations.env.data.result.data !== undefined);
      const counts = await getJson(started.origin, "/api/v1/status?section=counts");
      assert.equal(counts.env.completeness, "unknown");
      assert.equal(counts.env.error.code, "internal_error");
      const sidecar = await getJson(started.origin, "/api/v1/status?section=sidecar");
      assert.equal(sidecar.env.data.result.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("plan read failure does not hide catalog/observations (Sol major 6)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute("DROP TABLE plan_version", []);
      });
    } finally {
      opened.database.close();
    }
    try {
      const catalog = await getJson(started.origin, "/api/v1/status?section=catalog");
      assert.equal(catalog.status, 200);
      assert.equal(catalog.env.data.result.completeness, "known");
      const observations = await getJson(started.origin, "/api/v1/status?section=observations");
      assert.equal(observations.status, 200);
      assert.ok(observations.env.data.result.data !== undefined);
      const identity = await getJson(started.origin, "/api/v1/status?section=identity");
      assert.equal(identity.env.completeness, "unknown");
      assert.equal(identity.env.error.code, "internal_error");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("interpretation truncation failure does not fail retention/launches (Terra minor)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath, {
      retention: { payloadMaxBytes: 4096, payloadTtlDays: 7 },
    });
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute("DROP TABLE interpretation", []);
      });
    } finally {
      opened.database.close();
    }
    try {
      const observations = await getJson(started.origin, "/api/v1/status?section=observations");
      assert.equal(observations.status, 200);
      assert.equal(observations.env.completeness, "unknown");
      const retention = await getJson(started.origin, "/api/v1/status?section=retention");
      assert.equal(retention.status, 200);
      assert.equal(retention.env.data.result.completeness, "known");
      const launches = await getJson(started.origin, "/api/v1/status?section=launches");
      assert.equal(launches.status, 200);
      assert.equal(launches.env.data.result.completeness, "known");
      const catalog = await getJson(started.origin, "/api/v1/status?section=catalog");
      assert.equal(catalog.env.data.result.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("launch table failure does not fail observations/retention (Sol major 7)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath, {
      retention: { payloadMaxBytes: 4096, payloadTtlDays: 7 },
    });
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute("DROP TABLE launch", []);
      });
    } finally {
      opened.database.close();
    }
    try {
      const observations = await getJson(started.origin, "/api/v1/status?section=observations");
      assert.equal(observations.status, 200);
      assert.ok(observations.env.data.result.data !== undefined);
      const retention = await getJson(started.origin, "/api/v1/status?section=retention");
      assert.equal(retention.status, 200);
      assert.equal(retention.env.data.result.completeness, "known");
      const launches = await getJson(started.origin, "/api/v1/status?section=launches");
      assert.equal(launches.env.completeness, "unknown");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("utcWindows project only validated start/end fields (blocker G4)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const { snapshot: makeSnapshot } = await import("../helpers/formsSeed.js");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        const snap = makeSnapshot(SNAPSHOT_ID, T0, "hash-utcwin") as any;
        snap.models = snap.models.map((m: any) => m.modelId === "model-b"
          ? {
              ...m,
              timeMultipliers: [{
                factorScaled: 0, utcDays: [1],
                utcWindows: [{ start: "00:00", end: "06:00", evil: "SECRET_WINDOW_FIELD" }],
              }],
            }
          : m);
        opened.store.saveSnapshot(tx, snap);
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const card = await getJson(started.origin,
        `/api/v1/models/opencode-go/model-b?asOf=${new Date(T0 + DAY).toISOString()}`);
      assert.equal(card.status, 200);
      assert.equal(card.body.includes("SECRET_WINDOW_FIELD"), false);
      const multipliers = card.env.data.terms.data.multipliers;
      const timed = multipliers.find((m: any) => m.ruleKind === "time");
      assert.deepEqual(Object.keys(timed.utcWindows[0]).sort(), ["end", "start"]);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("invalid snapshot source kind is disclosed without projecting the raw value", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute(
          `INSERT INTO price_snapshot(id, source_kind, source_url, fetched_at, last_seen_at, content_hash)
           VALUES ('snap-evil-001', 'evil-kind-secret', 'https://example.invalid/x', ?, ?, 'hash-evil')`,
          [T0, T0],
        );
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const catalog = await getJson(started.origin, "/api/v1/status?section=catalog");
      assert.equal(catalog.status, 200);
      assert.equal(catalog.env.data.result.completeness, "partial");
      const invalid = [{ code: "catalog", reason: "invalid_data", messageKey: "unknown.invalid_data" }];
      assert.deepEqual(catalog.env.data.result.unknown, invalid);
      assert.equal(catalog.body.includes("evil-kind-secret"), false);
      assert.equal(catalog.body.includes("snap-evil-001"), false);
      const detail = await getJson(started.origin,
        "/api/v1/status?section=catalog&id=snap-evil-001");
      assert.equal(detail.status, 200);
      assert.equal(detail.env.completeness, "unknown");
      assert.deepEqual(detail.env.unknown, invalid);
      assert.equal("data" in detail.env, false);
      assert.equal("error" in detail.env, false);
      assert.equal(detail.body.includes("evil-kind-secret"), false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("invalid meta.device_id fails only the sidecar section (Sol major 7)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        tx.execute("UPDATE meta SET value = 'bad device!!' WHERE key = 'device_id'", []);
      });
    } finally {
      opened.database.close();
    }
    try {
      const source = await getJson(started.origin, "/api/v1/status?section=source");
      assert.equal(source.status, 200);
      assert.notEqual(source.env.error?.code, "internal_error");
      const catalog = await getJson(started.origin, "/api/v1/status?section=catalog");
      assert.equal(catalog.status, 200);
      assert.equal(catalog.env.data.result.completeness, "known");
      const sidecar = await getJson(started.origin, "/api/v1/status?section=sidecar");
      assert.equal(sidecar.status, 200);
      assert.equal(sidecar.env.completeness, "unknown");
      const transfer = await getJson(started.origin, "/api/v1/transfer");
      assert.equal(transfer.status, 200);
      assert.equal(transfer.env.data.artifacts.completeness, "known");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("blob availability comes from the join, not the bounded recent list", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    let firstBlobId = "";
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        for (let i = 0; i < 205; i++) {
          const bytes = new TextEncoder().encode(`blob-${i}`);
          const hash = createHash("sha256").update(bytes).digest("hex");
          opened.store.insertPayloadBlob(tx, {
            contentHash: hash, mediaType: "application/json", bytes,
            createdAtMs: T0 + i * 1000, retentionExpiresAtMs: T0 + 90 * DAY,
          });
          if (i === 0) {
            firstBlobId = tx.queryOne(
              "SELECT id FROM payload_blob WHERE content_hash = ?",
              [hash], (r: any) => String(r["id"]),
            ) ?? "";
          }
        }
        opened.store.insertObservation(tx, {
          id: "obs-blob-0001", kind: "catalog", sourceKind: "go",
          sourceUrl: "https://example.invalid/x",
          observedAtMs: T0, acceptedAtMs: T0 + 10,
          payloadBlobId: firstBlobId,
          status: "success", completeness: "complete",
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=observations");
      const obs = r.env.data.result.data.catalogObservations
        .find((o: any) => o.id === "obs-blob-0001");
      assert.equal(obs.payloadState, "present");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("real retention eviction removes the blob and the link; state reads missing, not guessed evicted", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        const bytes = new TextEncoder().encode("evict-me");
        const hash = createHash("sha256").update(bytes).digest("hex");
        opened.store.insertPayloadBlob(tx, {
          contentHash: hash, mediaType: "application/json", bytes,
          createdAtMs: T0, retentionExpiresAtMs: T0 + 1000,
        });
        const blobId = tx.queryOne(
          "SELECT id FROM payload_blob WHERE content_hash = ?",
          [hash], (r: any) => String(r["id"]),
        ) ?? "";
        opened.store.insertObservation(tx, {
          id: "obs-evict-0001", kind: "catalog", sourceKind: "go",
          sourceUrl: "https://example.invalid/x",
          observedAtMs: T0, acceptedAtMs: T0 + 10,
          payloadBlobId: blobId,
          status: "success", completeness: "complete",
        });
        // Real eviction path (not a manual UPDATE): deletes the blob
        // row and nulls the observation link, after expiry.
        opened.store.evictPayloadBlobs(tx, T0 + 2000);
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const r = await getJson(started.origin, "/api/v1/status?section=observations");
      const obs = r.env.data.result.data.catalogObservations
        .find((o: any) => o.id === "obs-evict-0001");
      assert.ok(obs !== undefined, "observation row itself survives eviction");
      assert.equal(obs.payloadState, "missing");
    } finally {
      await started.close();
      readPort.close();
    }
  });
});

describe("bounded outcome reads", () => {
  test("a trusted snapshot proves canonical card existence when its alias outcomes are outside the bound", async () => {
    const sidecarPath = join(tmpRoot(), "sidecar.db");
    seedMain(sidecarPath);
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.recordOutcome(tx, {
          id: "out-old-alias" as never, recordedAtMs: T0, deviceId: DEVICE,
          providerId: "opencode-go", modelId: "model-c-alias", verdict: "success",
          source: "manual", signal: "manual_mark",
        });
      });
    } finally { opened.database.close(); }
    const { started, readPort } = await startForms(sidecarPath, { limits: { outcomes: 1 } });
    try {
      const inputs = readPort.modelInputs();
      assert.equal(inputs.outcomesTruncated, true);
      assert.equal(inputs.outcomes.some((o) => o.modelId === "model-c-alias"), false);
      assert.equal(inputs.facts.some((f) => f.modelId === "model-c"), false);
      const card = await getJson(started.origin, "/api/v1/models/opencode-go/model-c");
      assert.equal(card.status, 200);
      assert.equal(card.env.data.identity.data.model, "model-c");
      assert.deepEqual(card.env.data.identity.data.aliases,
        [{ alias: "model-c-alias", canonicalModelId: "model-c", ambiguous: false }]);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("outcome read bound is disclosed as partial, never a silent drop", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedMain(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath, { limits: { outcomes: 2 } });
    try {
      const card = await getJson(started.origin, "/api/v1/models/opencode-go/model-a");
      assert.equal(card.status, 200);
      assert.equal(card.env.data.recommendation.completeness, "partial");
      assert.ok(card.env.data.recommendation.unknown.some((u: any) => u.code === "outcomes"));
      assert.equal(card.env.data.perDeviceOutcomes.completeness, "partial");
      assert.equal(card.env.coverage.complete, false);
    } finally {
      await started.close();
      readPort.close();
    }
  });
});
