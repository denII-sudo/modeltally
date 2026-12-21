/* eslint-disable @typescript-eslint/no-explicit-any -- shared forms-F5/F2/F4/F3 seed helpers */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asDeviceId, asUlid, createUlid } from "../../src/domain/identity.js";
import type { ListUsdMicrosPerMillionTokens } from "../../src/domain/money.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import { PRICE_GENERATION, serializeCostLines, type PricedLine } from "../../src/core/pricing.js";
import { openFormsReadPort } from "../../packages/forms/src/read-facade.js";
import { startFormsServer, type StartedFormsServer } from "../../packages/forms/src/server.js";
import { makeTempDir } from "./temp.js";

export const T0 = Date.UTC(2026, 0, 5, 12); // Monday
export const DAY = 86_400_000;
export const NOW = T0 + 40 * DAY;
export const DEVICE = asDeviceId(createUlid(T0, new Uint8Array(10).fill(7)));
export const DEVICE2 = asDeviceId(createUlid(T0, new Uint8Array(10).fill(8)));
export const SNAPSHOT_ID = asUlid(createUlid(T0, new Uint8Array(10).fill(3)));
export const ARCHIVED_ID = asUlid(createUlid(T0, new Uint8Array(10).fill(9)));
export const PLAN_ID = asUlid(createUlid(T0, new Uint8Array(10).fill(11)));
export const PV1 = asUlid(createUlid(T0, new Uint8Array(10).fill(12)));
export const PV2 = asUlid(createUlid(T0, new Uint8Array(10).fill(13)));
export const PV3 = asUlid(createUlid(T0, new Uint8Array(10).fill(14)));
export const RULE_IMPORTED = "rule-imported-0001";
export const RULE_ACTIVE = "rule-active-00001";
export const RULE_UNSUPPORTED = "rule-unsupported1";
export const RULE_INVALID = "rule-invalid-0001";
export const RULE_CONFLICT_B = "rule-conflict-b01";
export const OBS_ID = createUlid(NOW - 3_600_000, new Uint8Array(10).fill(4));

export function tmpRoot(): string {
  // Temp/opencode root (design §6.1) with cleanup via the shared
  // makeTempDir after-hook (PR #42): no forms-* dirs survive a run.
  mkdirSync(join(tmpdir(), "opencode"), { recursive: true });
  return makeTempDir("forms-f2345-");
}

export function rate(kind: string, micros: bigint): any {
  return {
    kind, unit: "tokens",
    usdMicrosPerMillionTokens: micros as ListUsdMicrosPerMillionTokens,
    tierMinContextTokens: 0,
  };
}

export function snapshot(id: string, fetchedAtMs: number, hash: string): CatalogSnapshot {
  return {
    id: id as never,
    sourceKind: "go",
    sourceUrl: "https://example.invalid/go/models?token=SECRET_SOURCE_URL",
    fetchedAtMs,
    lastSeenAtMs: fetchedAtMs,
    contentHash: hash,
    models: [
      {
        providerId: "opencode-go",
        modelId: "model-a",
        aliases: ["shared-alias"],
        rates: [rate("input", 1_000_000n), rate("output", 2_000_000n)],
        goMonthlyUsageUsdMicros: { go: 10_000_000n },
        timeMultipliers: [],
        privacy: { training: false, zdr: true, limitedRegions: true },
      },
      {
        providerId: "opencode-go",
        modelId: "model-b",
        aliases: ["shared-alias"],
        rates: [rate("input", 0n)],
        goMonthlyUsageUsdMicros: {},
        timeMultipliers: [{ factorScaled: 0, utcDays: [1], utcWindows: [{ start: "00:00", end: "06:00" }] }],
        // privacy attributes missing entirely
      },
      {
        providerId: "opencode-go",
        modelId: "model-c",
        aliases: ["model-c-alias"],
        rates: [rate("input", 0n)],
        goMonthlyUsageUsdMicros: {},
        timeMultipliers: [],
        // ZDR- (no retention): used by the most_numerous policy test.
        privacy: { training: false, zdr: false },
      },
    ],
  };
}

export function pricedLine(count: bigint, exact: bigint): PricedLine {
  return {
    kind: "input", unit: "tokens", count,
    rateUsdMicrosPerMillionTokens: 1_000_000n,
    tierMinContextTokens: 0, factorScaled: 10_000, exactScaledUsd: exact,
  };
}
export const FULL_EXACT = 1_000_000n * 1_000_000n * 10_000n;

export function seedRevision(
  tx: any, opened: any, revisionId: string, deviceId: string,
  modelId: string, atMs: number, factId: string,
): void {
  tx.execute(
    `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
       session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
       variant, stored_cost_text, raw_data, raw_hash, created_at)
     VALUES (?, ?, ?, 1, 'sess-secret', 'assistant', 1, ?, ?, 'opencode-go', ?, NULL,
       NULL, '{"prompt":"SECRET_RAW"}', 'rawhash-secret', ?)`,
    [revisionId, deviceId, `msg-${revisionId}`, atMs, atMs, modelId, atMs],
  );
  tx.execute(
    "INSERT INTO revision_norm(revision_id, norm_version, norm_status, created_at) VALUES (?, 'normgen-test1', 'ok', ?)",
    [revisionId, atMs],
  );
  opened.store.insertCostRow(tx, {
    revisionId: revisionId as never,
    normVersion: "normgen-test1", algoVersion: PRICE_GENERATION,
    snapshotId: SNAPSHOT_ID, exactScaledUsd: FULL_EXACT,
    linesJson: serializeCostLines({
      completeness: "full", lines: [pricedLine(1_000_000n, FULL_EXACT)], unknownLines: [],
    }),
    pricingBasis: "at_time", factId,
    recordedAtMs: atMs + 1000, acceptedAtMs: atMs + 2000,
  });
}

export function seedMain(path: string): void {
  const opened = openSidecar(path, { create: true });
  try {
    opened.database.transaction((tx) => {
      opened.store.setDeviceId(tx, DEVICE);
      opened.store.saveSnapshot(tx, snapshot(SNAPSHOT_ID, T0, "hash-a"));
      opened.store.saveSnapshot(tx, snapshot(ARCHIVED_ID, T0 + DAY, "hash-b"));
      tx.execute("INSERT INTO meta(key, value) VALUES (?, '1')", [`snapshot_archive:${ARCHIVED_ID}`]);
      seedRevision(tx, opened, "rev-a-paid", DEVICE, "model-a", T0 + 1000, "fact-a-paid0001");
      seedRevision(tx, opened, "rev-a-free", DEVICE, "model-a", T0 + 35 * DAY, "fact-a-free0001");
      seedRevision(tx, opened, "rev-b", DEVICE2, "model-b", T0 + 2000, "fact-b-00000001");
      opened.store.savePlan(tx, {
        id: PLAN_ID, providerId: "opencode-go", tierKey: "go",
        versions: [
          {
            id: PV1, version: 1, monthlyPriceUsdMicros: 1_000_000n as never,
            effectiveFromMs: T0, effectiveToMs: T0 + 10 * DAY, kind: "subscription",
            tierKey: "go",
            windows: [{ key: "monthly", kind: "calendarMonthly", anchorMs: T0, capPercent: 100 }],
            denominatorsByModelUsdMicros: { "model-a": 20_000_000n },
          },
          {
            id: PV2, version: 2, monthlyPriceUsdMicros: 1_000_000n as never,
            effectiveFromMs: T0 + 20 * DAY, kind: "subscription", tierKey: "go",
            windows: [{ key: "rolling", kind: "fixed", lengthMs: 5 * 3_600_000, anchorMs: T0, capPercent: 20 }],
            denominatorsByModelUsdMicros: { "model-a": 20_000_000n },
          },
          {
            id: PV3, version: 3, monthlyPriceUsdMicros: 0n as never,
            effectiveFromMs: T0 + 30 * DAY, kind: "free_period", tierKey: "go",
            windows: [],
            denominatorsByModelUsdMicros: { "model-a": 20_000_000n },
          },
        ],
      });
      opened.store.saveResidualObservation(tx, {
        id: OBS_ID, accountScope: "opencode-go", kind: "observed",
        observedAtMs: NOW - 3_600_000,
        payloadJson: JSON.stringify({
          windows: [
            { key: "monthly", percent: 42, resetsAtMs: NOW + DAY, status: "ok" },
            { key: "rolling", percent: 10, resetsAtMs: NOW + 3_600_000, status: "ok" },
            { key: "weekly", percent: 20, resetsAtMs: NOW + 2 * DAY, status: "ok" },
          ],
        }),
      });
      // outcomes: 2 manual successes (local), 1 automatic untagged failure (imported device)
      opened.store.recordOutcome(tx, {
        id: "out-1" as never, recordedAtMs: NOW - 5000, deviceId: DEVICE,
        providerId: "opencode-go", modelId: "model-a", verdict: "success",
        source: "manual", signal: "manual_mark", reason: "SECRET_REASON",
      });
      opened.store.recordOutcome(tx, {
        id: "out-2" as never, recordedAtMs: NOW - 4000, deviceId: DEVICE,
        providerId: "opencode-go", modelId: "model-a", verdict: "success",
        source: "manual", signal: "manual_mark",
      });
      opened.store.recordOutcome(tx, {
        id: "out-3" as never, recordedAtMs: NOW - 3000, deviceId: DEVICE2,
        providerId: "opencode-go", modelId: "model-a", verdict: "failure",
        source: "automatic", signal: "auto_steps", reason: "SECRET_REASON_2",
      });
      // Catalog observation and interpretation linked to payload metadata.
      const blobBytes = new Uint8Array([1, 2, 3]);
      const blobHash = createHash("sha256").update(blobBytes).digest("hex");
      opened.store.insertPayloadBlob(tx, {
        contentHash: blobHash, mediaType: "application/json",
        bytes: blobBytes, createdAtMs: T0,
        retentionExpiresAtMs: T0 + 90 * DAY,
      });
      const blob = tx.queryOne("SELECT id FROM payload_blob WHERE content_hash = ?",
        [blobHash], (r: any) => String(r["id"])) ?? "";
      opened.store.insertObservation(tx, {
        id: "obs-cat-1", kind: "catalog", sourceKind: "go",
        sourceUrl: "https://example.invalid/x?token=SECRET_URL",
        observedAtMs: T0, acceptedAtMs: T0 + 10, payloadBlobId: blob,
        status: "success", completeness: "complete",
      });
      // Metadata-only representation used by transfer imports.
      tx.execute("UPDATE payload_blob SET data = NULL WHERE id = ?", [blob]);
      opened.store.insertInterpretation(tx, {
        id: "interp-1", observationId: "obs-cat-1", interpreter: "go-catalog-v1",
        interpretedAtMs: T0 + 20, inventoryStatus: "complete",
        pricesStatus: "partial", attributesStatus: "unknown",
      });
      opened.store.insertLaunch(tx, {
        id: "launch-1", deviceId: DEVICE, runId: "run-1", anchor: "window",
        source: "client", launchedAtMs: T0, refreshStatus: "started",
        heartbeatAtMs: T0 + 1000,
      });
      opened.store.insertLaunch(tx, {
        id: "launch-2", deviceId: DEVICE2, runId: "run-2", anchor: "server",
        source: "server", launchedAtMs: T0 - 5000, refreshStatus: "uncovered",
      });
      // F3 rules
      opened.store.insertRuleAssertion(tx, {
        id: RULE_IMPORTED, category: "multiplier",
        scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-b" }),
        valueJson: JSON.stringify({ factorScaled: 0 }),
        effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 5,
        ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
        evidenceJson: JSON.stringify([
          { kind: "observation", id: OBS_ID },
          { kind: "evil-kind-SECRET", id: "SECRET_EVIDENCE_ID" },
        ]),
        status: "imported_unverified",
      });
      opened.store.insertRuleAssertion(tx, {
        id: RULE_ACTIVE, category: "multiplier",
        scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-b" }),
        valueJson: JSON.stringify({ factorScaled: 20_000 }),
        effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 6,
        supersedes: RULE_IMPORTED,
        ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
        evidenceJson: "[]", status: "active",
      });
      opened.store.insertRuleAssertion(tx, {
        id: RULE_CONFLICT_B, category: "multiplier",
        scopeJson: JSON.stringify({ providerId: "opencode-go", modelId: "model-b" }),
        valueJson: JSON.stringify({ factorScaled: 30_000 }),
        effectiveFromMs: T0, recordedAtMs: T0, acceptedAtMs: T0 + 7,
        ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
        evidenceJson: "[]", status: "active",
      });
      opened.store.insertRuleAssertion(tx, {
        id: RULE_UNSUPPORTED, category: "multiplier",
        scopeJson: JSON.stringify({ providerId: "opencode-go", secret: "SECRET_SCOPE" }),
        valueJson: JSON.stringify({ factorScaled: 0, secret: "SECRET_VALUE" }),
        recordedAtMs: T0, acceptedAtMs: T0 + 8,
        ruleFormat: "vendor.unknown.v9", interpreterStamp: "vendor-v9",
        evidenceJson: "[]", status: "weird free-form SECRET_STATUS",
      });
      opened.store.insertRuleAssertion(tx, {
        id: RULE_INVALID, category: "multiplier",
        scopeJson: JSON.stringify({ providerId: "opencode-go" }),
        valueJson: JSON.stringify({ factorScaled: -5 }),
        recordedAtMs: T0, acceptedAtMs: T0 + 9,
        ruleFormat: "modeltally.tariff-rule.v1", interpreterStamp: "test-v1",
        evidenceJson: "[]", status: "imported_unverified",
      });
    });
  } finally {
    opened.database.close();
  }
}

export function seedDerived(path: string): void {
  const opened = openSidecar(path, { create: true });
  try {
    opened.database.transaction((tx) => {
      opened.store.setDeviceId(tx, DEVICE);
      opened.store.saveSnapshot(tx, snapshot(SNAPSHOT_ID, T0, "hash-a"));
      opened.store.saveResidualObservation(tx, {
        id: OBS_ID, accountScope: "opencode-go", kind: "observed",
        observedAtMs: NOW - 3_600_000,
        payloadJson: JSON.stringify({
          windows: [
            { key: "rolling", percent: 5, resetsAtMs: NOW + 3_600_000, status: "ok" },
            { key: "weekly", percent: 9, resetsAtMs: NOW + DAY, status: "ok" },
            { key: "monthly", percent: 12, resetsAtMs: NOW + 2 * DAY, status: "ok" },
          ],
        }),
      });
    });
  } finally {
    opened.database.close();
  }
}

export function seedAllHistory(path: string): void {
  const opened = openSidecar(path, { create: true });
  try {
    opened.database.transaction((tx) => {
      opened.store.setDeviceId(tx, DEVICE);
      opened.store.saveSnapshot(tx, snapshot(SNAPSHOT_ID, T0, "hash-a"));
      seedRevision(tx, opened, "rev-hist", DEVICE, "model-a", T0 + 1000, "fact-hist000001");
    });
  } finally {
    opened.database.close();
  }
}

export function seedInvalidWindows(path: string): void {
  const opened = openSidecar(path, { create: true });
  try {
    opened.database.transaction((tx) => {
      opened.store.setDeviceId(tx, DEVICE);
      tx.execute("INSERT INTO plan(id, provider_id, tier_key) VALUES (?, 'opencode-go', 'go')", [PLAN_ID]);
      tx.execute(
        `INSERT INTO plan_version(plan_id, id, version, monthly_price_usd_micros,
           effective_from, tier_key, windows_json, kind, effective_to, denominators_json)
         VALUES (?, ?, 1, '1000000', ?, 'go', '{"broken":', 'subscription', NULL, NULL)`,
        [PLAN_ID, PV1, T0],
      );
    });
  } finally {
    opened.database.close();
  }
}

export async function startForms(
  sidecarPath: string,
  extra: {
    identityRaw?: unknown; retention?: any; privacy?: any;
    limits?: { outcomes?: number; residuals?: number };
  } = {},
): Promise<{ started: StartedFormsServer; readPort: ReturnType<typeof openFormsReadPort> }> {
  const readPort = openFormsReadPort({
    sidecarPath, sourceConfigured: false,
    ...(extra.identityRaw !== undefined ? { identityRaw: extra.identityRaw } : {}),
    ...(extra.retention !== undefined ? { retention: extra.retention } : {}),
    ...(extra.privacy !== undefined ? { privacy: extra.privacy } : {}),
    ...(extra.limits?.outcomes !== undefined ? { outcomesLimit: extra.limits.outcomes } : {}),
    ...(extra.limits?.residuals !== undefined
      ? { residualObservationLimit: extra.limits.residuals } : {}),
  });
  const started = await startFormsServer({ readPort, port: 0, now: () => NOW });
  return { started, readPort };
}

export async function getJson(origin: string, path: string): Promise<{ status: number; body: string; env: any }> {
  const res = await fetch(`${origin}${path}`);
  const body = await res.text();
  return { status: res.status, body, env: JSON.parse(body) as any };
}

export const FORBIDDEN = [
  "SECRET_RAW", "SECRET_SOURCE_URL", "SECRET_REASON", "SECRET_STATUS",
  "SECRET_SCOPE", "SECRET_VALUE", "SECRET_EVIDENCE_ID", "evil-kind-SECRET",
  "rawhash-secret", "blobhash-secret",
];
export function assertNoSecrets(body: string): void {
  for (const s of FORBIDDEN) assert.equal(body.includes(s), false, `leaked ${s}`);
}
