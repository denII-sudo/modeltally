/* eslint-disable @typescript-eslint/no-explicit-any -- envelope is untyped JSON here */
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import {
  assertNoSecrets, getJson, seedMain, startForms, tmpRoot,
} from "../helpers/formsSeed.js";

// HTTP surface for the human-first overview (forms v2): GET-only,
// loopback, persisted observations + priced facts only.
describe("forms v2 overview endpoint", () => {
  let started: Awaited<ReturnType<typeof startForms>> | undefined;

  after(async () => {
    await started?.started.close();
    started?.readPort.close();
  });

  test("GET /api/v1/overview answers windows, hint and model cards from the seed", async () => {
    const sidecarPath = join(tmpRoot(), "sidecar.db");
    seedMain(sidecarPath);
    started = await startForms(sidecarPath);

    const { status, body, env } = await getJson(started.started.origin, "/api/v1/overview");
    assert.equal(status, 200);
    assertNoSecrets(body);
    assert.equal(env.v, 1);

    const windows = env.data.windows.data;
    const monthly = windows.find((w: any) => w.windowKey === "monthly");
    assert.equal(monthly.usedPercent.value, "42000000");
    assert.equal(monthly.remainingUpperBoundPercent.value, "58000000");

    assert.equal(env.data.hint.data.kind, "ok");

    const cardA = env.data.models.data.find((m: any) => m.model === "model-a");
    assert.ok(cardA !== undefined);
    assert.equal(cardA.hostAllowed, "unreported");
    assert.ok(cardA.share !== undefined);
    const input = cardA.components.find((c: any) => c.bucket === "input");
    assert.equal(input.tokens, "2000000"); // two seeded facts x 1M input tokens

    // Reconciliation drill-down rides along unchanged.
    assert.ok(Array.isArray(env.data.reconciliation.data));
  });

  test("overview rejects query selectors and non-GET like the quota route", async () => {
    const res = await fetch(`${started?.started.origin}/api/v1/overview?bogus=1`);
    assert.equal(res.status, 400);
    const post = await fetch(`${started?.started.origin}/api/v1/overview`, { method: "POST" });
    assert.equal(post.status, 405);
  });

  test("unknown sidecar path stays a diagnostic envelope, never fake data", async () => {
    const missing = await startForms(join(tmpRoot(), "does-not-exist.db"));
    try {
      const { status, env } = await getJson(missing.started.origin, "/api/v1/overview");
      assert.equal(status, 200);
      assert.equal(env.completeness, "unknown");
      assert.equal(env.data, undefined);
      assert.equal(env.error.code, "sidecar_missing");
    } finally {
      await missing.started.close();
      missing.readPort.close();
    }
  });
});
