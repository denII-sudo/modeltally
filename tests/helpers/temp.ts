// Temporary directories for tests, removed after this test file's suites
// finish. Everything lives under the project's Temp/opencode root
// (never scattered in the OS temp root) and must never touch a live
// sidecar or source database.
import { after } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const created: string[] = [];

after(() => {
  for (const dir of created) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  created.length = 0;
});

/** Create a temp directory under Temp/opencode, removed after this test file finishes. */
export function makeTempDir(prefix: string): string {
  const base = join(tmpdir(), "opencode");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  created.push(dir);
  return dir;
}
