// Local-only identity config validation (design §7.2). The raw
// `identity` section arrives from the operator's config file; it is
// parsed here before any DTO is built. Labels live only in config:
// they never enter the sidecar or an export, and the invalid notice
// carries only a safe count, never a rejected value.

import { isBoundedToken } from "./selectors.js";
import { isOpaqueId } from "./contract.js";
import type { Plan } from "../../../src/domain/plans.js";

export interface ValidatedSubscription {
  readonly provider: string;
  readonly tier: string;
  readonly planVersionId: string;
  readonly label: string;
  readonly ownerLabel?: string;
}

export interface IdentityValidation {
  /** deviceId -> trimmed local label (unknown device ids stay inert). */
  readonly installationLabels: Readonly<Record<string, string>>;
  readonly subscriptions: readonly ValidatedSubscription[];
  /** Dropped section/entry count for the identity_config_invalid notice. */
  readonly invalidCount: number;
  readonly present: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Trimmed 1-64 printable characters, no control chars or newlines.
 *  A label is a display name, not a path or a secret: path-, URL-,
 *  e-mail- and credential-shaped values are rejected. */
const LABEL_REJECT: readonly RegExp[] = [
  /[\\/]/, // path separators
  /^[A-Za-z]:/, // drive letter
  /^\.\.?$/, // dot segments
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/, // e-mail
  /(?:^|[-_])(?:sk|pk|ghp|gho|ghs|github_pat|xox[abprs])[-_]/i, // token prefixes
  /AIza[0-9A-Za-z_-]{35}/, // Google API key
  /AKIA[0-9A-Z]{16}/, // AWS access key id
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./, // JWT
  /[A-Fa-f0-9]{32,}/, // long hex token
  /^[A-Za-z0-9_-]{40,}$/, // long opaque token
  /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|credential)\s*[:=]/i, // secret key=value
];

export function validLocalLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > 64) return undefined;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  if (LABEL_REJECT.some((re) => re.test(trimmed))) return undefined;
  return trimmed;
}

const SECTION_KEYS = new Set(["version", "installationLabels", "subscriptions"]);
const SUBSCRIPTION_KEYS = new Set(["provider", "tier", "planVersionId", "label", "ownerLabel"]);

interface CandidateSubscription extends ValidatedSubscription {
  readonly dupKey: string;
}

/**
 * Validate the raw identity section against the locally stored
 * plans. A malformed section (wrong version, unknown keys, wrong
 * container shapes) is ignored as a whole with count 1. Individual
 * invalid entries are dropped and counted; all duplicates for the
 * same provider/tier/planVersionId are dropped together so the
 * result never depends on entry order. Subscription entries accept
 * no interval fields: the plan version owns the episode interval.
 */
export function validateIdentityConfig(
  raw: unknown,
  plans: readonly Plan[],
): IdentityValidation {
  if (raw === undefined) {
    return { installationLabels: {}, subscriptions: [], invalidCount: 0, present: false };
  }
  const wholeInvalid: IdentityValidation = {
    installationLabels: {}, subscriptions: [], invalidCount: 1, present: true,
  };
  if (!isRecord(raw)) return wholeInvalid;
  if (Object.keys(raw).some((k) => !SECTION_KEYS.has(k))) return wholeInvalid;
  if (raw["version"] !== 1) return wholeInvalid;
  const labelsRaw = raw["installationLabels"];
  const subsRaw = raw["subscriptions"];
  if (labelsRaw !== undefined && !isRecord(labelsRaw)) return wholeInvalid;
  if (subsRaw !== undefined && !Array.isArray(subsRaw)) return wholeInvalid;

  let invalidCount = 0;
  const installationLabels: Record<string, string> = {};
  if (labelsRaw !== undefined) {
    for (const [deviceId, value] of Object.entries(labelsRaw)) {
      // Unknown device ids stay inert (no assignment is inferred);
      // an unusable label value drops only that entry.
      const label = validLocalLabel(value);
      if (label === undefined || !isOpaqueId(deviceId)) {
        invalidCount++;
        continue;
      }
      installationLabels[deviceId] = label;
    }
  }

  const planIndex = new Map<string, { readonly provider: string; readonly tier: string }>();
  for (const plan of plans) {
    for (const version of plan.versions) {
      planIndex.set(version.id, { provider: plan.providerId, tier: version.tierKey });
    }
  }

  const candidates: CandidateSubscription[] = [];
  if (subsRaw !== undefined) {
    for (const entry of subsRaw as unknown[]) {
      const parsed = parseSubscriptionEntry(entry, planIndex);
      if (parsed === undefined) {
        invalidCount++;
        continue;
      }
      candidates.push(parsed);
    }
  }
  // Duplicates for the same provider/tier/plan version are ignored
  // together: keeping any one of them would make the label depend
  // on entry order.
  const keyCounts = new Map<string, number>();
  for (const c of candidates) keyCounts.set(c.dupKey, (keyCounts.get(c.dupKey) ?? 0) + 1);
  const subscriptions: ValidatedSubscription[] = [];
  for (const c of candidates) {
    if ((keyCounts.get(c.dupKey) ?? 0) > 1) {
      invalidCount++;
      continue;
    }
    subscriptions.push({
      provider: c.provider,
      tier: c.tier,
      planVersionId: c.planVersionId,
      label: c.label,
      ...(c.ownerLabel !== undefined ? { ownerLabel: c.ownerLabel } : {}),
    });
  }
  subscriptions.sort((a, b) =>
    a.provider.localeCompare(b.provider) || a.tier.localeCompare(b.tier) ||
    a.planVersionId.localeCompare(b.planVersionId));
  return { installationLabels, subscriptions, invalidCount, present: true };
}

function parseSubscriptionEntry(
  entry: unknown,
  planIndex: ReadonlyMap<string, { readonly provider: string; readonly tier: string }>,
): CandidateSubscription | undefined {
  if (!isRecord(entry)) return undefined;
  // Closed keys: interval fields (effectiveFrom, fromMs, ...) and any
  // other surprise make this entry invalid, individually.
  if (Object.keys(entry).some((k) => !SUBSCRIPTION_KEYS.has(k))) return undefined;
  const provider = entry["provider"];
  const tier = entry["tier"];
  const planVersionId = entry["planVersionId"];
  const label = validLocalLabel(entry["label"]);
  const ownerLabelRaw = entry["ownerLabel"];
  const ownerLabel = ownerLabelRaw === undefined ? undefined : validLocalLabel(ownerLabelRaw);
  if (typeof provider !== "string" || !isBoundedToken(provider)) return undefined;
  if (typeof tier !== "string" || !isBoundedToken(tier)) return undefined;
  if (typeof planVersionId !== "string" || !isOpaqueId(planVersionId)) return undefined;
  if (label === undefined) return undefined;
  if (ownerLabelRaw !== undefined && ownerLabel === undefined) return undefined;
  // The referenced plan version must exist locally and match the
  // declared provider/tier; a missing/mismatched reference is inert
  // (no label, no interval guess), never repaired.
  const plan = planIndex.get(planVersionId);
  if (plan === undefined || plan.provider !== provider || plan.tier !== tier) return undefined;
  return {
    provider,
    tier,
    planVersionId,
    label,
    ...(ownerLabel !== undefined ? { ownerLabel } : {}),
    dupKey: `${provider}\u0000${tier}\u0000${planVersionId}`,
  };
}
