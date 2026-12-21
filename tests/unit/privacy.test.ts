import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  classifyPrivacy,
  computeEligibleRecommendations,
  computeHostRecommendations,
  privacyAttributesConsensus,
  privacyAttributesFor,
  resolvePrivacyPolicy,
  validatePrivacyPolicyConfig,
  type PrivacyClassification,
} from "../../src/core/privacy.js";
import type { CatalogSnapshot } from "../../src/core/catalog.js";
import type { StoredOutcome } from "../../src/core/ports.js";
import { createUlid } from "../../src/domain/identity.js";

const NOW = 1_700_000_000_000;
let seq = 0;

function outcome(partial: Partial<StoredOutcome>): StoredOutcome {
  seq += 1;
  return {
    id: `id-${seq}` as StoredOutcome["id"],
    recordedAtMs: NOW - 1000,
    providerId: "opencode-go",
    modelId: "m-zdrplus",
    verdict: "success",
    source: "manual",
    signal: "manual_mark",
    taskClass: "coding",
    ...partial,
  };
}

function snapshot(partial: {
  readonly id: string;
  readonly sourceKind?: CatalogSnapshot["sourceKind"];
  readonly fetchedAtMs?: number;
  readonly lastSeenAtMs?: number;
  readonly models: CatalogSnapshot["models"];
}): CatalogSnapshot {
  const seed = partial.id.split("").reduce((acc, c) => acc + c.charCodeAt(0) % 256, 0) % 255 + 1;
  return {
    id: createUlid(partial.fetchedAtMs ?? NOW - 1000, new Uint8Array(10).fill(seed)),
    sourceKind: partial.sourceKind ?? "go",
    sourceUrl: "test://privacy",
    fetchedAtMs: partial.fetchedAtMs ?? NOW - 1000,
    ...(partial.lastSeenAtMs !== undefined ? { lastSeenAtMs: partial.lastSeenAtMs } : {}),
    contentHash: `hash-${partial.id}`,
    models: partial.models,
  };
}

function goSnapshot(id: string, fetchedAtMs: number, privacy: { training?: boolean; zdr?: boolean }) {
  return snapshot({
    id,
    fetchedAtMs,
    models: [{
      providerId: "opencode-go",
      modelId: "m-zdrplus",
      aliases: [],
      rates: [],
      timeMultipliers: [],
      privacy,
    }],
  });
}

const twoSuccesses = (modelId: string) => [outcome({ modelId }), outcome({ modelId })];

describe("privacyAttributesConsensus", () => {
  const sharedModel = (providerId: string, privacy: { training?: boolean; zdr?: boolean }) => ({
    providerId,
    modelId: "shared",
    aliases: [],
    rates: [],
    timeMultipliers: [],
    privacy,
  });
  test("agreement across providers wins", () => {
    // Two unknown providers both resolve against the modelsdev source.
    const snapshots = [
      snapshot({ id: "md", sourceKind: "modelsdev", models: [
        sharedModel("custom", { training: false, zdr: true }),
        sharedModel("other", { training: false, zdr: true }),
      ] }),
    ];
    assert.equal(privacyAttributesConsensus(snapshots, "custom", "shared").group, "ZDR+");
  });
  test("disagreement is an explicit unknown, never an arbitrary pick", () => {
    const snapshots = [
      snapshot({ id: "go", sourceKind: "go", models: [
        sharedModel("opencode-go", { training: false, zdr: true }),
      ] }),
      snapshot({ id: "md", sourceKind: "modelsdev", models: [
        sharedModel("custom", { training: true, zdr: false }),
      ] }),
    ];
    const result = privacyAttributesConsensus(snapshots, "opencode-go", "shared");
    assert.equal(result.group, "UNK");
    assert.equal(result.classificationReason, "alias_ambiguous");
  });
  test("an alias removed from the newest snapshot stops poisoning consensus", () => {
    const aliased = (providerId: string, modelId: string, privacy: { training?: boolean; zdr?: boolean }) => ({
      ...sharedModel(providerId, privacy), modelId, aliases: ["shared"],
    });
    const old = snapshot({
      id: "old", sourceKind: "go", fetchedAtMs: NOW - 2000,
      models: [
        aliased("opencode-go", "m1", { training: false, zdr: true }),
        aliased("custom", "c1", { training: true, zdr: false }),
      ],
    });
    const fresh = snapshot({
      id: "fresh", sourceKind: "go", fetchedAtMs: NOW - 1000,
      models: [aliased("opencode-go", "m1", { training: false, zdr: true })],
    });
    // The custom provider only listed the alias in the old snapshot.
    assert.equal(privacyAttributesConsensus([old, fresh], "opencode-go", "shared").group, "ZDR+");
  });
  test("no provider data stays unknown", () => {
    const result = privacyAttributesConsensus([], "opencode-go", "missing");
    assert.equal(result.group, "UNK");
    assert.equal(result.classificationReason, "no_snapshot");
  });
});

describe("classifyPrivacy", () => {
  test("training/zdr table incl. missing axes -> UNK", () => {
    assert.equal(classifyPrivacy({ training: false, zdr: true }).group, "ZDR+");
    assert.equal(classifyPrivacy({ training: false, zdr: false }).group, "ZDR-");
    assert.equal(classifyPrivacy({ training: true, zdr: true }).group, "TRN");
    assert.equal(classifyPrivacy({ training: true }).group, "TRN");
    const noZdr = classifyPrivacy({ training: false });
    assert.equal(noZdr.group, "UNK");
    assert.deepEqual(noZdr.missingAttributes, ["zdr"]);
    const noTrain = classifyPrivacy({ zdr: true });
    assert.equal(noTrain.group, "UNK");
    assert.deepEqual(noTrain.missingAttributes, ["training"]);
    assert.equal(classifyPrivacy(undefined).group, "UNK");
    assert.equal(classifyPrivacy({}).group, "UNK");
  });

  test("limitedRegions is informational, never changes the group", () => {
    const c = classifyPrivacy({ training: false, zdr: true, limitedRegions: true });
    assert.equal(c.group, "ZDR+");
    assert.equal(c.limitedRegions, true);
  });
});

describe("privacyAttributesFor (snapshot selection)", () => {
  test("newest snapshot of the provider source wins; older TRN cannot leak", () => {
    const snaps = [
      goSnapshot("snap-old", NOW - 5000, { training: true, zdr: false }),
      goSnapshot("snap-new", NOW - 1000, { training: false, zdr: true }),
    ];
    assert.equal(privacyAttributesFor(snaps, "opencode-go", "m-zdrplus").group, "ZDR+");
  });

  test("refetched older content (lastSeen newer) beats newer fetchedAt (Terra)", () => {
    // A: TRN content first fetched at t-5000, seen again at t-1000.
    // B: ZDR+ content fetched at t-3000. Current catalog is A.
    const a = snapshot({
      id: "snap-a", fetchedAtMs: NOW - 5000, lastSeenAtMs: NOW - 1000,
      models: [{ providerId: "opencode-go", modelId: "m-zdrplus", aliases: [], rates: [], timeMultipliers: [], privacy: { training: true, zdr: false } }],
    });
    const b = goSnapshot("snap-b", NOW - 3000, { training: false, zdr: true });
    const c = privacyAttributesFor([b, a], "opencode-go", "m-zdrplus");
    assert.equal(c.group, "TRN");
    assert.equal(c.snapshot?.lastSeenAtMs, NOW - 1000);
  });

  test("equal seen/fetched tie-break is deterministic by snapshot id", () => {
    const a = snapshot({
      id: "snap-a", fetchedAtMs: NOW - 1000, lastSeenAtMs: NOW - 1000,
      models: [{ providerId: "opencode-go", modelId: "m-zdrplus", aliases: [], rates: [], timeMultipliers: [], privacy: { training: false, zdr: true } }],
    });
    const b = snapshot({
      id: "snap-b", fetchedAtMs: NOW - 1000, lastSeenAtMs: NOW - 1000,
      models: [{ providerId: "opencode-go", modelId: "m-zdrplus", aliases: [], rates: [], timeMultipliers: [], privacy: { training: true, zdr: false } }],
    });
    assert.equal(privacyAttributesFor([a, b], "opencode-go", "m-zdrplus").group, "TRN");
    assert.equal(privacyAttributesFor([b, a], "opencode-go", "m-zdrplus").group, "TRN");
  });

  test("model absent from newest snapshot -> UNK, no older fallback", () => {
    const older = goSnapshot("snap-old", NOW - 5000, { training: false, zdr: true });
    const newer = snapshot({
      id: "snap-new",
      fetchedAtMs: NOW - 1000,
      models: [{ providerId: "opencode-go", modelId: "other", aliases: [], rates: [], timeMultipliers: [] }],
    });
    const c = privacyAttributesFor([older, newer], "opencode-go", "m-zdrplus");
    assert.equal(c.group, "UNK");
    assert.equal(c.classificationReason, "model_absent");
  });

  test("no snapshots -> UNK/no_snapshot; other sources never borrowed", () => {
    assert.equal(privacyAttributesFor([], "opencode-go", "m").classificationReason, "no_snapshot");
    const modelsdev = snapshot({
      id: "snap-md",
      sourceKind: "modelsdev",
      models: [{
        providerId: "opencode-go", modelId: "m-zdrplus", aliases: [], rates: [], timeMultipliers: [],
        privacy: { training: false, zdr: true },
      }],
    });
    assert.equal(
      privacyAttributesFor([modelsdev], "opencode-go", "m-zdrplus").classificationReason,
      "no_snapshot",
    );
  });

  test("alias resolves; ambiguous alias -> UNK/alias_ambiguous", () => {
    const aliased = snapshot({
      id: "snap-a",
      models: [{
        providerId: "opencode-go", modelId: "canonical", canonicalId: "m-zdrplus",
        aliases: ["m-zdrplus"], rates: [], timeMultipliers: [], privacy: { training: false, zdr: true },
      }],
    });
    assert.equal(privacyAttributesFor([aliased], "opencode-go", "m-zdrplus").group, "ZDR+");
    const ambiguous = snapshot({
      id: "snap-b",
      models: [
        { providerId: "opencode-go", modelId: "c1", aliases: ["dup"], rates: [], timeMultipliers: [], privacy: { training: false, zdr: true } },
        { providerId: "opencode-go", modelId: "c2", aliases: ["dup"], rates: [], timeMultipliers: [], privacy: { training: false, zdr: true } },
      ],
    });
    assert.equal(privacyAttributesFor([ambiguous], "opencode-go", "dup").classificationReason, "alias_ambiguous");
  });
});

describe("resolvePrivacyPolicy", () => {
  const cls = (group: PrivacyClassification["group"]): PrivacyClassification => ({
    group, label: group, missingAttributes: [],
  });

  test("built-ins when nothing configured", () => {
    const p = resolvePrivacyPolicy([], []);
    assert.deepEqual(p.levelFor("ZDR+"), { level: "advise", source: "builtin" });
    assert.deepEqual(p.levelFor("ZDR-"), { level: "shadow", source: "builtin" });
    assert.deepEqual(p.levelFor("TRN"), { level: "deny", source: "builtin" });
    assert.deepEqual(p.levelFor("UNK"), { level: "deny", source: "builtin" });
  });

  test("explicit group beats default; default beats inference", () => {
    const p = resolvePrivacyPolicy(
      [{ default: "deny", groups: { "ZDR+": "advise" } }],
      [cls("ZDR-"), cls("ZDR-")],
    );
    assert.deepEqual(p.levelFor("ZDR+"), { level: "advise", source: "explicit" });
    assert.deepEqual(p.levelFor("ZDR-"), { level: "deny", source: "default" });
  });

  test("most-numerous inference tightens but never loosens past built-in", () => {
    // ZDR- explicitly deny and most numerous -> ZDR+ (unset) inherits deny.
    const p = resolvePrivacyPolicy(
      [{ groups: { "ZDR-": "deny" } }],
      [cls("ZDR-"), cls("ZDR-"), cls("ZDR+")],
    );
    assert.deepEqual(p.levelFor("ZDR+"), { level: "deny", source: "most_numerous" });
    // ZDR+ explicitly advise and most numerous -> UNK stays deny (floor).
    const p2 = resolvePrivacyPolicy(
      [{ groups: { "ZDR+": "advise" } }],
      [cls("ZDR+"), cls("ZDR+"), cls("UNK")],
    );
    assert.deepEqual(p2.levelFor("UNK"), { level: "deny", source: "builtin" });
    assert.deepEqual(p2.levelFor("ZDR-"), { level: "shadow", source: "builtin" });
  });

  test("inference ties resolve by fixed group order (ZDR+ first)", () => {
    const p = resolvePrivacyPolicy(
      [{ groups: { "ZDR+": "deny", "ZDR-": "shadow" } }],
      [cls("ZDR+"), cls("ZDR-")],
    );
    assert.deepEqual(p.levelFor("TRN"), { level: "deny", source: "most_numerous" });
  });

  test("exact ZDR30 label key beats the ZDR<n> family key", () => {
    const p = resolvePrivacyPolicy(
      [{ groups: { "ZDR<n>": "deny", ZDR30: "advise" } }],
      [],
    );
    assert.deepEqual(p.levelFor("ZDR<n>", "ZDR30"), { level: "advise", source: "explicit" });
    assert.deepEqual(p.levelFor("ZDR<n>", "ZDR7"), { level: "deny", source: "explicit" });
  });

  test("explicit UNK advise is honoured", () => {
    const p = resolvePrivacyPolicy([{ groups: { UNK: "advise" } }], []);
    assert.deepEqual(p.levelFor("UNK"), { level: "advise", source: "explicit" });
  });

  test("later layers win per key", () => {
    const p = resolvePrivacyPolicy(
      [{ groups: { "ZDR+": "deny" } }, { groups: { "ZDR+": "shadow" } }],
      [],
    );
    assert.deepEqual(p.levelFor("ZDR+"), { level: "shadow", source: "explicit" });
  });
});

describe("validatePrivacyPolicyConfig", () => {
  test("accepts valid shapes incl. ZDR<n> family and exact ZDR30 keys", () => {
    assert.equal(
      "error" in validatePrivacyPolicyConfig({ default: "shadow", groups: { "ZDR+": "advise", "ZDR<n>": "deny", ZDR30: "shadow" } }),
      false,
    );
    assert.equal("error" in validatePrivacyPolicyConfig({}), false);
  });

  test("rejects unknown keys, groups and levels loudly", () => {
    assert.equal("error" in validatePrivacyPolicyConfig("nope"), true);
    assert.equal("error" in validatePrivacyPolicyConfig({ byTaskClass: {} }), true);
    assert.equal("error" in validatePrivacyPolicyConfig({ groups: { "ZDR?": "deny" } }), true);
    assert.equal("error" in validatePrivacyPolicyConfig({ groups: { TRN: "allow" } }), true);
    assert.equal("error" in validatePrivacyPolicyConfig({ default: true }), true);
  });
});

describe("computeEligibleRecommendations", () => {
  const snapsZdrPlus = [goSnapshot("snap-1", NOW - 1000, { training: false, zdr: true })];
  const snapsTrn = [goSnapshot("snap-1", NOW - 1000, { training: true, zdr: false })];
  const snapsZdrMinus = [goSnapshot("snap-1", NOW - 1000, { training: false, zdr: false })];

  test("ZDR+ passes ranking advise through with privacy info", () => {
    const r = computeEligibleRecommendations(twoSuccesses("m-zdrplus"), NOW, { snapshots: snapsZdrPlus });
    assert.equal(r.groups.length, 1);
    assert.equal(r.groups[0]?.status, "advise");
    assert.equal(r.groups[0]?.privacy?.group, "ZDR+");
    assert.equal(r.groups[0]?.privacy?.level, "advise");
    assert.equal(r.deniedGroups.length, 0);
  });

  test("TRN builtin deny splits the group out, ranking preserved", () => {
    const r = computeEligibleRecommendations(twoSuccesses("m-zdrplus"), NOW, { snapshots: snapsTrn });
    assert.equal(r.groups.length, 0);
    assert.equal(r.deniedGroups.length, 1);
    assert.equal(r.deniedGroups[0]?.status, "denied");
    assert.equal(r.deniedGroups[0]?.privacy?.rankingStatus, "advise");
  });

  test("ZDR- builtin shadow demotes ranking advise with reason", () => {
    const r = computeEligibleRecommendations(twoSuccesses("m-zdrplus"), NOW, { snapshots: snapsZdrMinus });
    assert.equal(r.groups[0]?.status, "shadow");
    assert.equal(r.groups[0]?.privacy?.reason, "policy_shadow");
    assert.equal(r.groups[0]?.privacy?.rankingStatus, "advise");
  });

  test("no snapshots -> UNK denied, never silent ranking-only", () => {
    const r = computeEligibleRecommendations(twoSuccesses("m-zdrplus"), NOW, { snapshots: [] });
    assert.equal(r.groups.length, 0);
    assert.equal(r.deniedGroups[0]?.privacy?.classificationReason, "no_snapshot");
    assert.equal(r.deniedGroups[0]?.privacy?.group, "UNK");
  });

  test("untagged group needs an explicit level to advise", () => {
    const untagged = [outcome({ taskClass: undefined }), outcome({ taskClass: undefined })];
    const builtin = computeEligibleRecommendations(untagged, NOW, { snapshots: snapsZdrPlus });
    assert.equal(builtin.groups[0]?.status, "shadow");
    assert.equal(builtin.groups[0]?.privacy?.reason, "untagged_requires_explicit_default");
    const explicit = computeEligibleRecommendations(untagged, NOW, {
      snapshots: snapsZdrPlus,
      privacyLayers: [{ groups: { "ZDR+": "advise" } }],
    });
    assert.equal(explicit.groups[0]?.status, "advise");
    const explicitDefault = computeEligibleRecommendations(untagged, NOW, {
      snapshots: snapsZdrPlus,
      privacyLayers: [{ default: "advise" }],
    });
    assert.equal(explicitDefault.groups[0]?.status, "advise");
    assert.equal(explicitDefault.groups[0]?.privacy?.source, "default");
  });

  test("inference population counts each distinct model once across variants", () => {
    const snaps = [snapshot({
      id: "snap-multi",
      models: [
        { providerId: "opencode-go", modelId: "m-zdrminus", aliases: [], rates: [], timeMultipliers: [], privacy: { training: false, zdr: false } },
        { providerId: "opencode-go", modelId: "m-zdrplus", aliases: [], rates: [], timeMultipliers: [], privacy: { training: false, zdr: true } },
        { providerId: "opencode-go", modelId: "m-trn", aliases: [], rates: [], timeMultipliers: [], privacy: { training: true, zdr: false } },
      ],
    })];
    const outcomes = [
      outcome({ modelId: "m-zdrminus", variant: "v1" }), outcome({ modelId: "m-zdrminus", variant: "v1" }),
      outcome({ modelId: "m-zdrminus", variant: "v2" }), outcome({ modelId: "m-zdrminus", variant: "v2" }),
      ...twoSuccesses("m-zdrplus"),
      ...twoSuccesses("m-trn"),
    ];
    const r = computeEligibleRecommendations(outcomes, NOW, {
      snapshots: snaps,
      privacyLayers: [{ groups: { "ZDR+": "deny", "ZDR-": "shadow" } }],
    });
    // Deduped counts tie 1-1-1; fixed order makes ZDR+ (deny) the
    // inference source, so TRN is denied via most_numerous.
    // Without dedupe ZDR- (2 variants) would win and TRN would be shadow.
    const trn = r.deniedGroups.find((g) => g.modelId === "m-trn");
    assert.equal(trn?.privacy?.source, "most_numerous");
    assert.equal(trn?.privacy?.level, "deny");
    assert.ok(r.groups.filter((g) => g.modelId === "m-zdrminus").every(
      (g) => g.privacy?.group === "ZDR-" && g.status === "shadow",
    ));
  });

  test("privacyPopulation resolves inference even when ranking is filtered to one model", () => {
    const snaps = [snapshot({
      id: "snap-pop",
      models: [
        { providerId: "opencode-go", modelId: "m-zdrminus", aliases: [], rates: [], timeMultipliers: [], privacy: { training: false, zdr: false } },
        { providerId: "opencode-go", modelId: "m-trn", aliases: [], rates: [], timeMultipliers: [], privacy: { training: true, zdr: false } },
      ],
    })];
    const all = [...twoSuccesses("m-zdrminus"), ...twoSuccesses("m-trn")];
    const targetOnly = twoSuccesses("m-zdrminus");
    const privacyLayers = [{ groups: { TRN: "deny" as const } }];
    const withoutPopulation = computeEligibleRecommendations(targetOnly, NOW, {
      snapshots: snaps,
      privacyLayers,
    });
    const withPopulation = computeEligibleRecommendations(targetOnly, NOW, {
      snapshots: snaps,
      privacyLayers,
      privacyPopulation: all,
    });
    // Target-only population: TRN has no models, so no inference applies.
    assert.equal(withoutPopulation.groups[0]?.privacy?.source, "builtin");
    // Full population: TRN (deny) is the inference source and tightens ZDR-.
    const target = [...withPopulation.groups, ...withPopulation.deniedGroups][0];
    assert.equal(target?.privacy?.source, "most_numerous");
    assert.equal(target?.privacy?.level, "deny");
  });

  test("explicit UNK advise honoured end-to-end", () => {
    const r = computeEligibleRecommendations(twoSuccesses("m-zdrplus"), NOW, {
      snapshots: [],
      privacyLayers: [{ groups: { UNK: "advise" } }],
    });
    assert.equal(r.groups[0]?.status, "advise");
    assert.equal(r.groups[0]?.privacy?.source, "explicit");
  });

  test("host catalog marks allowed models and denies the rest", () => {
    const snaps = [snapshot({
      id: "snap-host",
      models: [
        { providerId: "opencode-go", modelId: "m-zdrplus", aliases: [], rates: [], timeMultipliers: [], privacy: { training: false, zdr: true } },
        { providerId: "opencode-go", modelId: "m-other", aliases: [], rates: [], timeMultipliers: [], privacy: { training: false, zdr: true } },
      ],
    })];
    const outcomes = [...twoSuccesses("m-zdrplus"), ...twoSuccesses("m-other")];
    const r = computeEligibleRecommendations(outcomes, NOW, {
      snapshots: snaps,
      hostAllowedModels: [{ providerId: "opencode-go", modelId: "m-zdrplus" }],
    });
    assert.equal(r.groups.find((g) => g.modelId === "m-zdrplus")?.hostAllowed, true);
    const denied = r.deniedGroups.find((g) => g.modelId === "m-other");
    assert.equal(denied?.hostAllowed, false);
    assert.equal(denied?.hostRestriction, "not_in_host_catalog");
  });

  test("without a host catalog no hostAllowed claim is emitted", () => {
    const r = computeHostRecommendations(twoSuccesses("m-zdrplus"), NOW, { snapshots: snapsZdrPlus });
    assert.equal(r.groups[0]?.hostAllowed, undefined);
    assert.equal(r.groups[0]?.privacy?.group, "ZDR+");
  });

  test("untagged aggregate stays diagnostic under eligibility", () => {
    const outcomes = [
      ...twoSuccesses("m-zdrplus"),
      outcome({ modelId: "m-zdrplus", taskClass: undefined, source: "automatic", signal: "auto_tool_error", verdict: "failure" }),
    ];
    const r = computeEligibleRecommendations(outcomes, NOW, { snapshots: snapsZdrPlus });
    assert.equal(r.untaggedFailures.length, 1);
    assert.equal(r.groups[0]?.status, "advise");
  });
});
