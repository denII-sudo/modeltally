/* eslint-disable @typescript-eslint/no-explicit-any -- JSON envelope navigation in tests */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { asDeviceId, asUlid, createUlid } from "../../src/domain/identity.js";
import type { ListUsdMicrosPerMillionTokens } from "../../src/domain/money.js";
import { openSidecar } from "../../src/adapters/sidecar/sidecar.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import {
  PRICE_GENERATION, serializeCostLines, type PricedLine, type UnknownTokenLine,
} from "../../src/core/pricing.js";
import { openFormsReadPort } from "../../packages/forms/src/read-facade.js";
import { startFormsServer, type StartedFormsServer } from "../../packages/forms/src/server.js";
import { makeTempDir } from "../helpers/temp.js";

const T0 = Date.UTC(2026, 0, 5, 12); // Monday
const NOW = Date.UTC(2026, 0, 15, 12);
const DEVICE = asDeviceId(createUlid(T0, new Uint8Array(10).fill(7)));
const DEVICE2 = asDeviceId(createUlid(T0, new Uint8Array(10).fill(8)));
const SNAPSHOT_ID = asUlid(createUlid(T0, new Uint8Array(10).fill(3)));
const OBS_ID = createUlid(NOW - 3_600_000, new Uint8Array(10).fill(4));
const HOSTILE_OBS_ID = createUlid(NOW - 3_600_000, new Uint8Array(10).fill(5));
const OTHER_OBS_ID = createUlid(NOW - 1_800_000, new Uint8Array(10).fill(6));

const FULL_EXACT = 1_000_000n * 1_000_000n * 10_000n;
const PARTIAL_KNOWN = 1_000_000n * 500_000n * 10_000n;

function tmpRoot(): string {
  // Temp/opencode root with shared makeTempDir cleanup (PR #42).
  mkdirSync(join(tmpdir(), "opencode"), { recursive: true });
  return makeTempDir("forms-f1-");
}

function snapshot(): CatalogSnapshot {
  return {
    id: SNAPSHOT_ID,
    sourceKind: "go",
    sourceUrl: "https://example.invalid/go/models?token=SECRET_SOURCE_URL",
    fetchedAtMs: T0,
    lastSeenAtMs: T0,
    contentHash: "fixture-hash",
    models: [{
      providerId: "opencode-go",
      modelId: "model-a",
      aliases: [],
      rates: [{
        kind: "input", unit: "tokens",
        usdMicrosPerMillionTokens: 1_000_000n as ListUsdMicrosPerMillionTokens,
        tierMinContextTokens: 0,
      }],
      goMonthlyUsageUsdMicros: { go: 10_000_000n },
      timeMultipliers: [],
    }],
  };
}

function pricedLine(count: bigint, exact: bigint): PricedLine {
  return {
    kind: "input", unit: "tokens", count,
    rateUsdMicrosPerMillionTokens: 1_000_000n,
    tierMinContextTokens: 0, factorScaled: 10_000, exactScaledUsd: exact,
  };
}

function seedSidecar(path: string): void {
  const opened = openSidecar(path, { create: true });
  try {
    opened.database.transaction((tx) => {
      opened.store.setDeviceId(tx, DEVICE);
      opened.store.saveSnapshot(tx, snapshot());
      const insertRevision = (
        revisionId: string, deviceId: string, messageId: string,
        providerId: string, modelId: string, variant: string | undefined,
      ) => {
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
             variant, stored_cost_text, raw_data, raw_hash, created_at)
           VALUES (?, ?, ?, ?, 'sess-hostile-title-SECRET', 'assistant', 1, ?, ?, ?, ?, ?,
             'Bearer SECRET_COST', '{"prompt":"SECRET_RAW_PROMPT"}', 'rawhash-secret', ?)`,
          [revisionId, deviceId, messageId, 1, T0, T0, providerId, modelId, variant ?? null, T0],
        );
      };
      insertRevision("rev-full", DEVICE, "msg-full", "opencode-go", "model-a", "high");
      insertRevision("rev-partial", DEVICE2, "msg-partial", "opencode-go", "model-a", undefined);
      insertRevision("rev-unpriced", DEVICE, "msg-unpriced", "opencode-go", "model-b", undefined);

      opened.store.insertCostRow(tx, {
        revisionId: "rev-full" as never,
        normVersion: "normgen-test1", algoVersion: PRICE_GENERATION,
        snapshotId: SNAPSHOT_ID, exactScaledUsd: FULL_EXACT,
        linesJson: serializeCostLines({
          completeness: "full", lines: [pricedLine(1_000_000n, FULL_EXACT)], unknownLines: [],
        }),
        pricingBasis: "at_time", factId: "factfull0001",
        recordedAtMs: T0 + 1000, acceptedAtMs: T0 + 2000,
      });
      const unknownLines: UnknownTokenLine[] = [{
        kind: "cache_write", unit: "tokens", count: 12_345n, reason: "unknown_token_semantics",
      }];
      opened.store.insertCostRow(tx, {
        revisionId: "rev-partial" as never,
        normVersion: "normgen-test1", algoVersion: PRICE_GENERATION,
        snapshotId: SNAPSHOT_ID, exactScaledUsd: PARTIAL_KNOWN,
        linesJson: serializeCostLines({
          completeness: "partial",
          lines: [pricedLine(500_000n, PARTIAL_KNOWN)],
          unknownLines,
        }),
        pricingBasis: "at_time", factId: "factpartial001",
        recordedAtMs: T0 + 3000, acceptedAtMs: T0 + 4000,
      });

      opened.store.saveResidualObservation(tx, {
        id: OBS_ID, accountScope: "opencode-go", kind: "observed",
        observedAtMs: NOW - 3_600_000,
        payloadJson: JSON.stringify({
          capturedAtMs: NOW - 3_600_000,
          windows: [
            { key: "monthly", percent: 42, resetsAtMs: NOW + 86_400_000, status: "ok" },
            { key: "rolling", percent: 10.5, resetsAtMs: NOW - 1000, status: "weird-status-SECRET" },
          ],
        }),
      });
      opened.store.saveResidualObservation(tx, {
        id: HOSTILE_OBS_ID, accountScope: "/home/user/secret-acct", kind: "observed",
        observedAtMs: NOW - 3_600_000,
        payloadJson: JSON.stringify({
          windows: [{ key: "monthly", percent: 1, status: "ok-secret-path" }],
        }),
      });
      // A second account scope with the same monthly windowKey and
      // an earlier (day-10) reset: derived Go anchors must come
      // only from the opencode-go scope, never from this one.
      opened.store.saveResidualObservation(tx, {
        id: OTHER_OBS_ID, accountScope: "aaa-other", kind: "observed",
        observedAtMs: NOW - 1_800_000,
        payloadJson: JSON.stringify({
          windows: [{
            key: "monthly", percent: 99, resetsAtMs: Date.UTC(2026, 0, 10), status: "ok",
          }],
        }),
      });
      opened.store.insertBoundaryEvidence(tx, {
        id: "ev-secret", category: "price", method: "official",
        scopeJson: JSON.stringify({ provider: "opencode-go", model: "model-a" }),
        claimedEffectiveAtMs: T0 + 50_000,
        evidenceJson: JSON.stringify({ observationIds: [], note: "SECRET_EVIDENCE" }),
        recordedAtMs: T0,
      });
    });
  } finally {
    opened.database.close();
  }
  // Fixtures stay in production WAL mode; no-write tests assert the
  // honest recovery-file behavior instead of hiding it.
}

async function startForms(sidecarPath: string): Promise<{
  started: StartedFormsServer;
  readPort: ReturnType<typeof openFormsReadPort>;
}> {
  const readPort = openFormsReadPort({ sidecarPath, sourceConfigured: false });
  const started = await startFormsServer({ readPort, port: 0, now: () => NOW });
  return { started, readPort };
}

async function getJson(origin: string, path: string): Promise<{ status: number; body: string; env: any }> {
  const res = await fetch(`${origin}${path}`);
  const body = await res.text();
  return { status: res.status, body, env: JSON.parse(body) as any };
}

const FORBIDDEN = [
  "SECRET_RAW_PROMPT", "Bearer SECRET_COST", "sess-hostile-title-SECRET",
  "weird-status-SECRET", "secret-acct", "ok-secret-path", "SECRET_EVIDENCE",
  "SECRET_SOURCE_URL", "rawhash-secret",
];

describe("forms F1 quota", () => {
  test("a newer estimate does not hide the latest provider observation", async () => {
    const sidecarPath = join(tmpRoot(), "sidecar.db");
    seedSidecar(sidecarPath);
    const estimateId = createUlid(NOW - 1000, new Uint8Array(10).fill(6));
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.saveResidualObservation(tx, {
          id: estimateId, accountScope: "opencode-go", kind: "estimated", observedAtMs: NOW - 1000,
          payloadJson: JSON.stringify({
            windows: [{ key: "monthly", percent: 80, resetsAtMs: NOW + 86_400_000, status: "ok" }],
          }),
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const { status, body, env } = await getJson(started.origin, "/api/v1/quota");
      assert.equal(status, 200);
      assert.equal(env.data.windows.completeness, "known");
      const monthly = env.data.windows.data.find((w: any) =>
        w.accountScope === "opencode-go" && w.windowKey === "monthly");
      assert.equal(monthly?.observationId, OBS_ID);
      assert.equal(body.includes(estimateId), false);

      const observations = await getJson(started.origin, "/api/v1/status?section=observations");
      const stored = observations.env.data.result.data.residualObservations.find((r: any) =>
        r.observationId === estimateId);
      assert.equal(stored?.kind, "estimated");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("stored residuals only: ok/unknown status mapping, floor interval only with evidence, provisional reconciliation without verdict", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedSidecar(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const { status, body, env } = await getJson(started.origin, "/api/v1/quota");
      assert.equal(status, 200);
      for (const secret of FORBIDDEN) assert.equal(body.includes(secret), false, secret);
      const windows = env.data.windows;
      assert.equal(windows.completeness, "known");
      const monthly = windows.data.find((w: any) => w.windowKey === "monthly" && w.accountScope === "opencode-go");
      assert.equal(monthly.status, "ok");
      assert.equal(monthly.usedPercent.value, "42000000");
      assert.equal(monthly.usedPercent.unit, "percent_scaled");
      assert.equal(monthly.resetPassed, false);
      const rolling = windows.data.find((w: any) => w.windowKey === "rolling");
      assert.equal(rolling.status, "unknown");
      assert.equal(rolling.resetPassed, true);
      const hostile = windows.data.find((w: any) => w.accountScope === "unknown-scope");
      assert.ok(hostile !== undefined, "hostile account scope is genericized");

      const recon = env.data.reconciliation;
      const monthlyRow = recon.data.find((r: any) => r.windowKey === "monthly" && r.accountScope === "opencode-go");
      assert.equal(monthlyRow.status, "provisional");
      assert.equal(monthlyRow.computed.value, "10000000");
      assert.equal(monthlyRow.reported.value, "42000000");
      // A partial fact in the window is a missing contributor: the
      // computed side is a subtotal, so no delta is claimed.
      assert.equal("delta" in monthlyRow, false);
      assert.ok(recon.unknown.some((u: any) => u.code === "share"));
      assert.deepEqual(monthlyRow.reportedInterval, {
        lower: { unit: "percent_scaled", value: "42000000" },
        upperExclusive: { unit: "percent_scaled", value: "43000000" },
      });
      assert.equal("verdict" in monthlyRow, false);
      const rollingRow = recon.data.find((r: any) => r.windowKey === "rolling" && r.accountScope === "opencode-go");
      assert.equal("reportedInterval" in rollingRow, false, "non-integer percent has no floor interval");
      const hostileRow = recon.data.find((r: any) => r.accountScope === "unknown-scope");
      assert.equal(hostileRow.status, "incomparable");
      assert.equal("delta" in hostileRow, false);
      const otherRow = recon.data.find((r: any) => r.accountScope === "aaa-other");
      assert.equal(otherRow.status, "incomparable");
      assert.equal(recon.completeness, "partial");
      assert.equal(env.coverage.complete, false);
      assert.ok(env.provenance.devices.length >= 2);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("quota rejects selectors; diagnostic mode returns honest unknown", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedSidecar(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const bad = await getJson(started.origin, "/api/v1/quota?from=2026-01-01T00%3A00%3A00Z");
      assert.equal(bad.status, 400);
      assert.equal(bad.env.error.code, "invalid_selector");
      assert.equal(bad.env.error.params.field, "from");
    } finally {
      await started.close();
      readPort.close();
    }
    const missing = await startForms(join(root, "absent", "sidecar.db"));
    try {
      const diag = await getJson(missing.started.origin, "/api/v1/quota");
      assert.equal(diag.status, 200);
      assert.equal(diag.env.completeness, "unknown");
      assert.equal(diag.env.error.code, "sidecar_missing");
      assert.equal("data" in diag.env, false);
    } finally {
      await missing.started.close();
      missing.readPort.close();
    }
  });
});

describe("forms F1 spend", () => {
  test("list: partial facts give knownSubtotal + unknown dimensions, groups/models, share excludes partial", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedSidecar(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const { status, body, env } = await getJson(started.origin, "/api/v1/spend");
      assert.equal(status, 200);
      for (const secret of FORBIDDEN) assert.equal(body.includes(secret), false, secret);
      const list = env.data.list;
      assert.equal(list.completeness, "partial");
      assert.equal(list.data.knownSubtotal.value, (FULL_EXACT + PARTIAL_KNOWN).toString());
      assert.equal(list.data.knownSubtotal.unit, "exact_scaled_usd");
      assert.equal("total" in list.data, false);
      assert.ok(list.unknown.some((u: any) => u.code === "facts" && u.reason === "insufficient_evidence"));
      assert.ok(list.notices.some((n: any) => n.code === "partial_facts_excluded" && n.params?.count === "1"));
      const basis = list.data.groups.find((g: any) => g.groupBy === "basis" && g.key === "at_time");
      assert.equal(basis.completeness, "partial");
      assert.equal(basis.facts, "2");
      const modelGroup = list.data.groups.find((g: any) => g.groupBy === "model" && g.key === "model-a");
      assert.equal(modelGroup.completeness, "partial");
      const modelRow = list.data.models.find((m: any) => m.model === "model-a");
      assert.equal(modelRow.amount.value, FULL_EXACT.toString());
      assert.equal(modelRow.share.value, "10000000");
      assert.equal(modelRow.share.unit, "percent_scaled");
      assert.equal(env.coverage.scope, "selection");
      assert.equal(env.coverage.devicesIncluded.length, 2);
      const origins = env.provenance.devices.map((d: any) => d.origin).sort();
      assert.deepEqual(origins, ["imported", "local"]);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("list filters: basis/period/provider/device selections and empty known results", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedSidecar(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const byBasis = await getJson(started.origin, "/api/v1/spend?basis=retroactive_estimate");
      assert.equal(byBasis.env.data.list.completeness, "known");
      assert.deepEqual(byBasis.env.data.list.data.groups, []);
      assert.equal("knownSubtotal" in byBasis.env.data.list.data, false);

      const byDevice = await getJson(started.origin, `/api/v1/spend?device=${DEVICE2}`);
      assert.equal(byDevice.env.data.list.data.knownSubtotal.value, PARTIAL_KNOWN.toString());

      const narrow = await getJson(
        started.origin,
        "/api/v1/spend?from=2026-01-01T00%3A00%3A00Z&to=2026-01-02T00%3A00%3A00Z",
      );
      assert.deepEqual(narrow.env.data.list.data.groups, []);

      const badBasis = await getJson(started.origin, "/api/v1/spend?basis=banana-secret");
      assert.equal(badBasis.status, 400);
      assert.equal(badBasis.env.error.params.field, "basis");
      assert.equal(badBasis.body.includes("banana-secret"), false);

      const badRange = await getJson(
        started.origin,
        "/api/v1/spend?from=2026-02-01T00%3A00%3A00Z&to=2026-01-01T00%3A00%3A00Z",
      );
      assert.equal(badRange.status, 400);

      for (const path of [
        "/api/v1/spend?section=fact",
        "/api/v1/spend?id=factfull0001",
        "/api/v1/spend?clock=recorded",
        "/api/v1/spend?section=fact&id=factfull0001&from=2026-01-01T00%3A00%3A00Z",
        "/api/v1/spend?section=bogus&id=x",
        "/api/v1/spend?unknown=1",
        "/api/v1/spend?from=2026-01-01T00%3A00%3A00Z&from=2026-01-02T00%3A00%3A00Z",
      ]) {
        const r = await getJson(started.origin, path);
        assert.equal(r.status, 400, path);
        assert.equal(r.env.error.code, "invalid_selector", path);
      }
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("fact detail: typed lines, tariff projection safe fields, audit command uses --revision; partial shows knownSubtotal only", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedSidecar(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const full = await getJson(started.origin, "/api/v1/spend?section=fact&id=factfull0001");
      assert.equal(full.status, 200);
      for (const secret of FORBIDDEN) assert.equal(full.body.includes(secret), false, secret);
      const detail = full.env.data.detail;
      assert.equal(detail.completeness, "known");
      assert.equal(detail.data.section, "fact");
      assert.equal(detail.data.revisionId, "rev-full");
      assert.equal(detail.data.pricingBasis, "at_time");
      assert.equal(detail.data.lines.length, 1);
      assert.deepEqual(detail.data.lines[0].rate, {
        unit: "list_USD_micros_per_million", perUnit: "tokens", value: "1000000",
      });
      assert.equal(detail.data.lines[0].amount.value, FULL_EXACT.toString());
      assert.ok(detail.data.auditCommand.includes("--revision rev-full"));
      assert.equal(detail.data.auditCommand.includes("factfull0001"), false);
      assert.equal(detail.data.auditCommand.includes(sidecarPath), false);
      const tariff = detail.data.tariffReport;
      assert.equal(tariff.completeness, "known");
      assert.equal(tariff.data.clock, "accepted");
      assert.equal(tariff.data.asOfMs, NOW);
      assert.deepEqual(tariff.data.projection, {
        status: "selected", basis: "at_time", factId: "factfull0001",
      });

      const partial = await getJson(started.origin, "/api/v1/spend?section=fact&id=factpartial001");
      const pDetail = partial.env.data.detail;
      assert.equal(pDetail.completeness, "partial");
      assert.equal(pDetail.data.knownSubtotal.value, PARTIAL_KNOWN.toString());
      assert.deepEqual(pDetail.data.unknownDimensions, ["tokens"]);
      assert.equal("total" in pDetail.data, false);

      const withClock = await getJson(
        started.origin,
        "/api/v1/spend?section=fact&id=factfull0001&asOf=2026-01-06T00%3A00%3A00Z&clock=recorded",
      );
      assert.equal(withClock.env.data.detail.data.tariffReport.data.clock, "recorded");
      assert.equal(withClock.env.data.detail.data.tariffReport.data.asOfMs, Date.UTC(2026, 0, 6));

      const missing = await getJson(started.origin, "/api/v1/spend?section=fact&id=factmissing01");
      assert.equal(missing.status, 404);
      assert.equal(missing.env.error.code, "not_found");
      assert.equal(missing.env.error.params.resource, "spend_fact");

      const badId = await getJson(started.origin, "/api/v1/spend?section=fact&id=bad%20id");
      assert.equal(badId.status, 400);
      assert.equal(badId.env.error.params.field, "id");
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("unpriced revision detail has no invented factId; priced revision is not_found under revision selector", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedSidecar(sidecarPath);
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const unpriced = await getJson(started.origin, "/api/v1/spend?section=revision&id=rev-unpriced");
      assert.equal(unpriced.status, 200);
      const data = unpriced.env.data.detail.data;
      assert.equal(data.section, "revision");
      assert.equal(data.state, "unpriced");
      assert.equal("factId" in data, false);
      assert.equal(data.tariffReport.data.projection.status, "unknown");
      assert.equal(data.tariffReport.data.projection.reason, "no_fact");

      const priced = await getJson(started.origin, "/api/v1/spend?section=revision&id=rev-full");
      assert.equal(priced.status, 404);
      assert.equal(priced.env.error.params.resource, "revision");

      const missing = await getJson(started.origin, "/api/v1/spend?section=revision&id=rev-missing1");
      assert.equal(missing.status, 404);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("F1 reads do not write: bytes/mtime/entries unchanged across quota+spend routes", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    seedSidecar(sidecarPath);
    const digest = (p: string) => ({
      hash: createHash("sha256").update(readFileSync(p)).digest("hex"),
      mtimeMs: statSync(p).mtimeMs,
    });
    const before = digest(sidecarPath);
    const beforeEntries = readdirSync(root).sort();
    const { started, readPort } = await startForms(sidecarPath);
    try {
      // All nine routes plus Part 3-4 resources/selectors, valid and
      // invalid combinations, against the seeded sidecar.
      for (const path of [
        "/", "/api/v1/quota", "/api/v1/spend", "/api/v1/spend?basis=banana",
        "/api/v1/spend?section=fact&id=factfull0001",
        "/api/v1/spend?section=revision&id=rev-unpriced",
        "/api/v1/spend?section=fact&id=missingfact1",
        "/api/v1/status",
        ...["source", "sidecar", "identity", "catalog", "ingest", "observations",
          "retention", "launches", "generations", "counts"]
          .map((s) => `/api/v1/status?section=${s}`),
        `/api/v1/status?section=catalog&id=${SNAPSHOT_ID}`,
        "/api/v1/status?section=catalog&id=missing-snap-0001",
        "/api/v1/status?section=bogus",
        "/api/v1/models", "/api/v1/models?provider=opencode-go",
        "/api/v1/models?page=garbage123",
        "/api/v1/models/opencode-go/model-a",
        `/api/v1/models/opencode-go/model-a?asOf=2026-01-06T00%3A00%3A00Z&variant=high&taskClass=code&device=${DEVICE}`,
        "/api/v1/models/opencode-go/model-a?asOf=garbage999",
        "/api/v1/models/opencode-go/model-a?device=bad%20device",
        "/api/v1/models/opencode-go/missing-model",
        "/api/v1/plan",
        "/api/v1/plan?asOf=2026-01-06T00%3A00%3A00Z&provider=opencode-go&tier=go",
        "/api/v1/plan?asOf=garbage999", "/api/v1/plan?bogus=1",
        "/api/v1/rules",
        "/api/v1/rules?stored=active&inEffect=true&superseded=false&conflict=false&category=multiplier&provider=opencode-go&model=model-a",
        "/api/v1/rules?stored=bogus999", "/api/v1/rules?conflict=maybe999",
        "/api/v1/rules?page=garbage123",
        "/api/v1/rules/missing0000000000000001", "/api/v1/rules/bad%20id999",
        "/api/v1/transfer",
      ]) {
        await (await fetch(`${started.origin}${path}`)).text();
      }
    } finally {
      await started.close();
      readPort.close();
    }
    assert.deepEqual(digest(sidecarPath), before);
    const afterEntries = readdirSync(root).sort();
    for (const entry of afterEntries) {
      if (!beforeEntries.includes(entry)) {
        assert.ok(
          entry === "sidecar.db-shm" || entry === "sidecar.db-wal",
          `unexpected new file: ${entry}`,
        );
      }
      assert.equal(entry.endsWith(".journal"), false);
    }
    const walPath = join(root, "sidecar.db-wal");
    if (existsSync(walPath)) assert.equal(statSync(walPath).size, 0);
  });

  test("fact without acceptance stamp omits acceptedAtMs in provenance", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        opened.store.saveSnapshot(tx, snapshot());
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
             variant, raw_data, raw_hash, created_at)
           VALUES ('rev-acc0', ?, 'msg-acc0', 1, 'sess', 'assistant', 1, ?, ?, 'opencode-go',
             'model-a', NULL, '{}', 'h', ?)`,
          [DEVICE, T0, T0, T0],
        );
        opened.store.insertCostRow(tx, {
          revisionId: "rev-acc0" as never,
          normVersion: "normgen-test1", algoVersion: PRICE_GENERATION,
          snapshotId: SNAPSHOT_ID, exactScaledUsd: FULL_EXACT,
          linesJson: serializeCostLines({
            completeness: "full", lines: [pricedLine(1_000_000n, FULL_EXACT)], unknownLines: [],
          }),
          pricingBasis: "at_time", factId: "factacc00001",
          recordedAtMs: T0 + 5000, acceptedAtMs: 0,
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const detail = await getJson(started.origin, "/api/v1/spend?section=fact&id=factacc00001");
      assert.equal(detail.status, 200);
      const provenance = detail.env.data.detail.provenance;
      assert.equal(provenance.recordedAtMs, T0 + 5000);
      assert.equal("acceptedAtMs" in provenance, false);
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("path-shaped model id never reaches spend list or fact detail (blocker G4)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        opened.store.saveSnapshot(tx, snapshot());
        tx.execute(
          `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
             session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
             variant, stored_cost_text, raw_data, raw_hash, created_at)
           VALUES ('rev-hostile-model', ?, 'msg-hostile-model', 1, 'sess-a', 'assistant', 1, ?, ?, 'opencode-go',
             'private/../../fixture.json', NULL, NULL, '{}', 'hash-hm', ?)`,
          [DEVICE, T0, T0, T0],
        );
        opened.store.insertCostRow(tx, {
          revisionId: "rev-hostile-model" as never,
          normVersion: "normgen-test1", algoVersion: PRICE_GENERATION,
          snapshotId: SNAPSHOT_ID, exactScaledUsd: FULL_EXACT,
          linesJson: serializeCostLines({
            completeness: "full", lines: [pricedLine(1_000_000n, FULL_EXACT)], unknownLines: [],
          }),
          pricingBasis: "at_time", factId: "facthostile01",
          recordedAtMs: T0 + 1000, acceptedAtMs: T0 + 2000,
        });
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const list = await getJson(started.origin, "/api/v1/spend");
      assert.equal(list.status, 200);
      assert.equal(list.body.includes("fixture.json"), false);
      assert.equal(list.body.includes("private/"), false);
      const modelGroup = list.env.data.list.data.groups
        .find((g: any) => g.groupBy === "model");
      assert.equal(modelGroup.key, "unknown");
      const detail = await getJson(started.origin,
        "/api/v1/spend?section=fact&id=facthostile01");
      assert.equal(detail.status, 200);
      assert.equal(detail.body.includes("fixture.json"), false);
      assert.equal(detail.env.data.detail.completeness, "partial");
      assert.ok(detail.env.data.detail.unknown.some(
        (u: any) => u.code === "facts" && u.reason === "invalid_data"));
    } finally {
      await started.close();
      readPort.close();
    }
  });

  test("superseded-by-new-revision fact and revision are 404 everywhere (Major 2)", async () => {
    const root = tmpRoot();
    const sidecarPath = join(root, "sidecar.db");
    const opened = openSidecar(sidecarPath, { create: true });
    try {
      opened.database.transaction((tx) => {
        opened.store.setDeviceId(tx, DEVICE);
        opened.store.saveSnapshot(tx, snapshot());
        const insertDup = (revisionId: string, atMs: number, factId: string) => {
          tx.execute(
            `INSERT INTO src_message_revision(revision_id, device_id, message_id, src_rowid,
               session_id, source_type, seq, time_created, time_updated, provider_id, model_id,
               variant, stored_cost_text, raw_data, raw_hash, created_at)
             VALUES (?, ?, 'msg-dup', 1, 'sess-a', 'assistant', 1, ?, ?, 'opencode-go',
               'model-a', NULL, NULL, '{}', ?, ?)`,
            [revisionId, DEVICE, atMs, atMs, `hash-${revisionId}`, atMs],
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
        };
        insertDup("rev-old-dup", T0, "factolddup001");
        insertDup("rev-new-dup", T0 + 5000, "factnewdup001");
      });
    } finally {
      opened.database.close();
    }
    const { started, readPort } = await startForms(sidecarPath);
    try {
      const oldFact = await getJson(started.origin,
        "/api/v1/spend?section=fact&id=factolddup001");
      assert.equal(oldFact.status, 404);
      const newFact = await getJson(started.origin,
        "/api/v1/spend?section=fact&id=factnewdup001");
      assert.equal(newFact.status, 200);
      const oldRevision = await getJson(started.origin,
        "/api/v1/spend?section=revision&id=rev-old-dup");
      assert.equal(oldRevision.status, 404);
    } finally {
      await started.close();
      readPort.close();
    }
  });
});
