// Optional user configuration file (JSONC). CLI flags and env vars
// take precedence; the file only fills gaps. Secrets never belong
// in this file (the Go API key resolves from env or the local
// OpenCode credential store, never from config).
import { existsSync, readFileSync } from "node:fs";
import {
  validatePrivacyPolicyConfig,
  type PrivacyPolicyConfig,
} from "../core/privacy.js";

export interface ModeltallyConfig {
  readonly paths?: {
    readonly opencodeDb?: string | null;
    readonly sidecarDb?: string | null;
  };
  readonly catalogs?: {
    readonly go?: string;
    readonly zen?: string;
    readonly modelsdev?: string;
    readonly maxAgeHours?: number;
  };
  readonly usage?: {
    readonly goUrl?: string;
    readonly apiKeyEnv?: string;
  };
  readonly ingest?: {
    readonly chunkSize?: number;
    readonly tailRecheck?: number;
  };
  readonly providerAliases?: Readonly<Record<string, string>>;
  /** Privacy eligibility policy for recommend (per-group levels). */
  readonly privacy?: PrivacyPolicyConfig;
  /**
   * Local-only identity labels (design §7.2). Kept raw here: the
   * forms projection validates it (version, closed keys, existing
   * planVersionId matches) and an invalid section is ignored with a
   * safe notice instead of failing every command. Labels never
   * enter the sidecar or an export.
   */
  readonly identity?: unknown;
  /** Payload retention; omitted fields keep the core defaults. */
  readonly retention?: {
    readonly payloadMaxBytes?: number;
    readonly payloadTtlDays?: number;
    readonly payloadBudgetBytes?: number;
    /** Drop raw message JSON older than this many days (default: keep). */
    readonly rawDataDays?: number;
  };
}

/** Strips // and /* *\/ comments outside string literals. */
function stripJsoncComments(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

export function parseConfigText(text: string): ModeltallyConfig {
  return JSON.parse(stripJsoncComments(text)) as ModeltallyConfig;
}

export function loadConfig(path: string | undefined): ModeltallyConfig {
  if (path === undefined) return {};
  if (!existsSync(path)) {
    // Generic message: never echo the config path into stderr/logs.
    throw new Error("config: file not found");
  }
  try {
    const parsed = parseConfigText(readFileSync(path, "utf8")) as ModeltallyConfig & { privacy?: unknown };
    if (parsed.privacy !== undefined) {
      const validated = validatePrivacyPolicyConfig(parsed.privacy);
      if ("error" in validated) throw new Error(`config: ${validated.error}`);
      parsed.privacy = validated;
    }
    if (parsed.retention !== undefined) {
      const raw: unknown = parsed.retention;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("config: retention must be an object");
      }
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (key !== "payloadMaxBytes" && key !== "payloadTtlDays" && key !== "payloadBudgetBytes" &&
            key !== "rawDataDays") {
          throw new Error(`config: retention: unknown key ${key}`);
        }
        if (!Number.isSafeInteger(value) || (value as number) < 0 ||
            (key !== "payloadBudgetBytes" && key !== "rawDataDays" && (value as number) === 0)) {
          throw new Error(`config: retention.${key} must be a ${key === "payloadBudgetBytes" || key === "rawDataDays" ? "non-negative" : "positive"} safe integer`);
        }
      }
      const days = (raw as { payloadTtlDays?: number }).payloadTtlDays;
      if (days !== undefined && days * 86_400_000 > Number.MAX_SAFE_INTEGER) {
        throw new Error("config: retention.payloadTtlDays is too large");
      }
    }
    return parsed;
  } catch (err) {
    // Never echo the config path; inner validation messages are ours.
    // (forms serve additionally maps these to one generic line.)
    throw new Error(
      `config: cannot parse: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
