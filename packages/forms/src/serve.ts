// CLI-facing launch helper for `modeltally forms serve`. Path
// resolution (flags/config/env/defaults) stays with the CLI adapter;
// this helper owns startup, the printed origin, signal shutdown and
// closing the single read-only sidecar open.

import { openFormsReadPort, type OpenFormsReadOptions } from "./read-facade.js";
import { startFormsServer } from "./server.js";
import { loadArtifacts, type ArtifactSelection } from "./transfer.js";

export interface ServeFormsOptions {
  readonly sidecarPath: string;
  readonly sourcePath?: string;
  readonly sourceConfigured: boolean;
  readonly port?: number;
  readonly staticDir?: string;
  readonly print?: (line: string) => void;
  readonly now?: () => number;
  /** Raw local `identity` config section (validated in the projection). */
  readonly identityRaw?: unknown;
  readonly retention?: OpenFormsReadOptions["retention"];
  readonly privacy?: OpenFormsReadOptions["privacy"];
  /** Launch-selected --transfer/--report artifacts (read once here). */
  readonly artifactSelections?: readonly ArtifactSelection[];
}

export async function serveFormsCommand(options: ServeFormsOptions): Promise<void> {
  const print = options.print ?? ((line: string) => process.stdout.write(`${line}\n`));
  const readPort = openFormsReadPort({
    sidecarPath: options.sidecarPath,
    ...(options.sourcePath !== undefined ? { sourcePath: options.sourcePath } : {}),
    sourceConfigured: options.sourceConfigured,
    ...(options.identityRaw !== undefined ? { identityRaw: options.identityRaw } : {}),
    ...(options.retention !== undefined ? { retention: options.retention } : {}),
    ...(options.privacy !== undefined ? { privacy: options.privacy } : {}),
  });
  // Artifacts are read exactly once at startup into memory and are
  // never re-read per request (design §3 F6).
  const artifacts = loadArtifacts(options.artifactSelections ?? []);
  const started = await startFormsServer({
    readPort,
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.staticDir !== undefined ? { staticDir: options.staticDir } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    artifacts,
  });
  print(started.origin);
  try {
    await new Promise<void>((resolvePromise) => {
      const onSignal = () => resolvePromise();
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    });
  } finally {
    await started.close();
    readPort.close();
  }
}
