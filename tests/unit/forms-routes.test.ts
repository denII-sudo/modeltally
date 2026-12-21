import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildHash, parseHash } from "../../packages/forms/src/routes.js";
import {
  parseIsoTimestampMs, parseModelListSelectors, parsePlanSelectors,
  parseRulesListSelectors, parseSpendSelectors, parseStatusSelectors,
} from "../../packages/forms/src/selectors.js";
import { encodePageCursor } from "../../packages/forms/src/selectors.js";

describe("hash route parser", () => {
  test("empty fragment opens quota; nine routes parse", () => {
    assert.deepEqual(parseHash("").kind, "route");
    const quota = parseHash("#/quota");
    assert.equal(quota.kind === "route" && quota.route.name, "quota");
    for (const [hash, name] of [
      ["#/spend", "spend"], ["#/models", "models"], ["#/plan", "plan"],
      ["#/rules", "rules"], ["#/status", "status"], ["#/transfer", "transfer"],
    ] as const) {
      const p = parseHash(hash);
      assert.equal(p.kind, "route", hash);
      if (p.kind === "route") assert.equal(p.route.name, name);
    }
    const card = parseHash("#/models/opencode-go/deepseek%2Fflash?asOf=2026-01-01T00%3A00%3A00Z");
    assert.equal(card.kind, "route");
    if (card.kind === "route") {
      assert.equal(card.route.name, "modelCard");
      assert.equal(card.route.pathParams["model"], "deepseek/flash");
    }
    // Dot segments are not model/provider ids (shared grammar):
    // '..' as a model is invalid before any view is built, while a
    // legitimate slash model (vendor/model-a) stays valid.
    assert.equal(parseHash("#/models/opencode-go/..").kind, "invalid");
    assert.equal(parseHash("#/models/../model-a").kind, "invalid");
    assert.equal(parseHash("#/models/opencode-go/%2E%2E").kind, "invalid");
    assert.equal(parseHash("#/models/opencode-go/C%3A%2Fprivate%2Fmodel.json").kind, "invalid");
    assert.equal(parseHash("#/models/opencode-go/vendor%2Fmodel-a").kind, "route");
    const rule = parseHash("#/rules/01ARZ3NDEKTSV4RRFFQ69G5FAV");
    assert.equal(rule.kind === "route" && rule.route.name, "ruleDetail");
  });
  test("unknown route is not_found; malformed/unknown/repeated keys are invalid without raw echo", () => {
    assert.equal(parseHash("#/nope").kind, "not_found");
    assert.equal(parseHash("#/models/onlyprovider").kind, "not_found");
    assert.equal(parseHash("#/quota?x=1").kind, "invalid");
    assert.equal(parseHash("#/spend?from=1&from=2").kind, "invalid");
    assert.equal(parseHash("#/spend?bogus=<script>").kind, "invalid");
    assert.equal(parseHash("#/models/%ZZ/x").kind, "invalid");
    assert.equal(parseHash("#/spend?section=fact").kind, "invalid");
    assert.equal(parseHash("#/spend?id=abc").kind, "invalid");
    assert.equal(parseHash("#/spend?section=fact&id=abc&from=2026-01-01T00%3A00%3A00Z").kind, "invalid");
    assert.equal(parseHash("#/status?id=abc").kind, "invalid");
    assert.equal(parseHash("#/status?section=identity&id=abc").kind, "invalid");
    const okDetail = parseHash("#/spend?section=revision&id=rev-1&clock=recorded");
    assert.equal(okDetail.kind, "route");
    const invalid = parseHash("#/spend?bogus=<script>alert(1)</script>");
    assert.equal(invalid.kind, "invalid");
    assert.equal(JSON.stringify(invalid).includes("<script>"), false);
  });
  test("quota-to-status links use validated fixed section params", () => {
    // The quota view links window rows to the residual observations
    // section and to the catalog status section (design §3 F1
    // Navigation) exclusively through buildHash with fixed values.
    assert.equal(
      buildHash(["status"], { section: "observations" }),
      "#/status?section=observations",
    );
    assert.equal(
      buildHash(["status"], { section: "catalog" }),
      "#/status?section=catalog",
    );
    for (const section of ["observations", "catalog"]) {
      const parsed = parseHash(buildHash(["status"], { section }));
      assert.equal(parsed.kind, "route");
      if (parsed.kind === "route") {
        assert.equal(parsed.route.name, "status");
        assert.equal(parsed.route.query["section"], section);
      }
    }
  });
  test("model-card and plan links use validated fixed params", () => {
    // Snapshot detail from the model card terms provenance.
    const snap = buildHash(["status"], { section: "catalog", id: "snap-1" });
    assert.equal(snap, "#/status?section=catalog&id=snap-1");
    const snapParsed = parseHash(snap);
    assert.equal(snapParsed.kind === "route" && snapParsed.route.query["id"], "snap-1");
    // Scoped rules from the model card identity.
    const rules = buildHash(["rules"], { provider: "opencode-go", model: "a/b c" });
    assert.equal(rules, "#/rules?provider=opencode-go&model=a%2Fb+c");
    const rulesParsed = parseHash(rules);
    assert.equal(rulesParsed.kind === "route" && rulesParsed.route.query["model"], "a/b c");
    // Episode facts in spend (message-time bounds as ISO timestamps).
    const spend = buildHash(["spend"], {
      from: "2026-01-05T12:00:00.000Z",
      to: "2026-01-15T12:00:00.000Z",
    });
    const spendParsed = parseHash(spend);
    assert.equal(spendParsed.kind, "route");
    if (spendParsed.kind === "route") {
      assert.equal(spendParsed.route.name, "spend");
      assert.equal(spendParsed.route.query["from"], "2026-01-05T12:00:00.000Z");
      assert.equal(spendParsed.route.query["to"], "2026-01-15T12:00:00.000Z");
    }
    // Derived-window residual observation link.
    assert.equal(
      buildHash(["status"], { section: "observations" }),
      "#/status?section=observations",
    );
  });
  test("invalid path/query VALUES are rejected whole, without echoing raw input", () => {
    const invalidHashes = [
      "#/models/p/%5Csecret", // backslash model
      "#/models/%5Csecret/model-a", // backslash provider
      "#/models/p/a%20b", // whitespace inside model token is fine? no: trimmed check only edges; space inside fails control? (space is not control) -> see below
      "#/rules/bad%20id999",
      "#/rules/ok-id-1?asOf=garbage999",
      "#/models/p/m?device=bad%20device",
      "#/models/p/m?asOf=2026-02-30T00%3A00%3A00Z",
      "#/models?page=garbage%20page",
      "#/rules?inEffect=maybe999",
      "#/rules?stored=bogus999",
      "#/plan?asOf=2026-01-01",
      "#/plan?tier=%5Cbad",
      "#/spend?basis=banana",
      "#/spend?section=fact&id=bad%20id",
      "#/status?section=bogus999",
      "#/transfer?section=import&id=Bad_Id999",
      "#/models/p/m?variant=%5Cbad",
    ];
    for (const hash of invalidHashes) {
      // One entry above (space inside a token) is actually valid per
      // the bounded-token rule; drop it from the invalid set here.
      if (hash.includes("a%20b")) continue;
      const parsed = parseHash(hash);
      assert.equal(parsed.kind, "invalid", hash);
      assert.equal(JSON.stringify(parsed).includes("secret"), false, hash);
      assert.equal(JSON.stringify(parsed).includes("bad"), false, hash);
    }
    // A space inside a token is display-safe and stays a valid route;
    // the server applies the same bounded-token rule.
    assert.equal(parseHash("#/models/p/a%20b").kind, "route");
  });
  test("client/server parity: page cursor shape, pre-epoch asOf, spend bounds order", () => {
    const m = (entries: [string, string][]) => new Map(entries);
    // Garbage page cursor: client and server both reject.
    assert.equal(parseHash("#/models?page=secret_password_abc").kind, "invalid");
    assert.equal(parseModelListSelectors(m([["page", "secret_password_abc"]])).kind, "invalid");
    assert.equal(parseRulesListSelectors(m([["page", "secret_password_abc"]]), 1000).kind, "invalid");
    // Real cursor round-trips on both sides.
    const cursor = encodePageCursor(50);
    assert.equal(parseHash(`#/models?page=${cursor}`).kind, "route");
    assert.equal(parseModelListSelectors(m([["page", cursor]])).kind, "ok");
    // Pre-epoch asOf: rejected by both (no negative ms).
    assert.equal(parseHash("#/plan?asOf=1960-01-01T00%3A00%3A00Z").kind, "invalid");
    assert.equal(parsePlanSelectors(m([["asOf", "1960-01-01T00:00:00Z"]]), 1000).kind, "invalid");
    assert.equal(parseIsoTimestampMs("1960-01-01T00:00:00Z"), undefined);
    // Spend bounds order: from >= to rejected by both.
    const badBounds = "#/spend?from=2026-02-01T00%3A00%3A00Z&to=2026-01-01T00%3A00%3A00Z";
    assert.equal(parseHash(badBounds).kind, "invalid");
    assert.equal(parseSpendSelectors(m([
      ["from", "2026-02-01T00:00:00Z"], ["to", "2026-01-01T00:00:00Z"],
    ]), Date.UTC(2026, 5, 1)).kind, "invalid");
    const goodBounds = "#/spend?from=2026-01-01T00%3A00%3A00Z&to=2026-02-01T00%3A00%3A00Z";
    assert.equal(parseHash(goodBounds).kind, "route");
    // Future `from` without explicit `to`: server defaults `to` to
    // read time and rejects; the client mirrors with its clock.
    assert.equal(parseHash("#/spend?from=2099-01-01T00%3A00%3A00Z&provider=secret").kind, "invalid");
    assert.equal(parseSpendSelectors(m([
      ["from", "2099-01-01T00:00:00Z"], ["provider", "secret"],
    ]), Date.UTC(2026, 5, 1)).kind, "invalid");
    // Backslash tokens: rejected identically on both sides.
    assert.equal(parseHash("#/plan?provider=p%5Cx").kind, "invalid");
    assert.equal(parsePlanSelectors(m([["provider", "p\\x"]]), 1000).kind, "invalid");
    assert.equal(parseHash("#/models/p%5Cx/model-a").kind, "invalid");
  });
  test("buildHash re-encodes segments and query values", () => {
    assert.equal(buildHash(["models", "prov", "a/b c"]), "#/models/prov/a%2Fb%20c");
    assert.equal(buildHash(["spend"], { provider: "a+b c" }), "#/spend?provider=a%2Bb+c");
    const round = parseHash(buildHash(["spend"], { provider: "a+b c" }));
    assert.equal(round.kind === "route" && round.route.query["provider"], "a+b c");
  });
});

describe("selector validation", () => {
  test("ISO timestamps need explicit offset, real dates, safe range", () => {
    assert.equal(parseIsoTimestampMs("2026-01-01T00:00:00Z"), Date.UTC(2026, 0, 1));
    assert.equal(parseIsoTimestampMs("2026-01-01T03:00:00+03:00"), Date.UTC(2026, 0, 1));
    assert.equal(parseIsoTimestampMs("2026-01-01T00:00:00.500Z"), Date.UTC(2026, 0, 1) + 500);
    assert.equal(parseIsoTimestampMs("2026-01-01T00:00:00"), undefined);
    assert.equal(parseIsoTimestampMs("2026-02-30T00:00:00Z"), undefined);
    assert.equal(parseIsoTimestampMs("garbage"), undefined);
    assert.equal(parseIsoTimestampMs("1960-01-01T00:00:00Z"), undefined);
    assert.equal(parseIsoTimestampMs("2026-01-01T00:00:00.0001Z"), undefined);
  });
  test("status selectors: summary/section/detail/invalid", () => {
    const m = (entries: [string, string][]) => new Map(entries);
    assert.deepEqual(parseStatusSelectors(m([])), { kind: "summary" });
    assert.deepEqual(parseStatusSelectors(m([["section", "source"]])), { kind: "section", section: "source" });
    assert.deepEqual(parseStatusSelectors(m([["section", "bogus"]])), { kind: "invalid", field: "section" });
    assert.deepEqual(parseStatusSelectors(m([["id", "abc"]])), { kind: "invalid", field: "id" });
    assert.deepEqual(parseStatusSelectors(m([["section", "catalog"], ["id", "snap-1"]])), { kind: "catalogDetail", id: "snap-1" });
    assert.deepEqual(parseStatusSelectors(m([["section", "catalog"], ["id", "bad id!"]])), { kind: "invalid", field: "id" });
    assert.deepEqual(parseStatusSelectors(m([["wat", "1"]])), { kind: "invalid", field: "selector" });
  });
});
