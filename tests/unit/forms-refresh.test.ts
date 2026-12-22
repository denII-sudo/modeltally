import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { AUTO_REFRESH_MS, shouldRefreshOnTick } from "../../packages/forms/client/src/refresh.js";

describe("forms auto-refresh cadence", () => {
  test("re-reads every 60 seconds (owner preference)", () => {
    assert.equal(AUTO_REFRESH_MS, 60_000);
  });

  test("a tick refreshes only a visible tab; hidden waits for visibilitychange", () => {
    assert.equal(shouldRefreshOnTick("visible"), true);
    assert.equal(shouldRefreshOnTick("hidden"), false);
    assert.equal(shouldRefreshOnTick("prerender"), false);
  });
});
