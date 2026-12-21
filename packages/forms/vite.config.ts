import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

const here = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: join(here, "client"),
  plugins: [solid()],
  build: {
    outDir: join(here, "dist"),
    emptyOutDir: true,
  },
});
