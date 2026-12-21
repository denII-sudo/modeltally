import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**"],
  },
  ...tseslint.configs.recommended,
  {
    // Forms read-boundary guard: the forms package must never import
    // CLI dispatch or the recovery-capable plugin RPC surface.
    files: ["packages/forms/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "src/cli/",
              message:
                "packages/forms must not import CLI dispatch (src/cli/*); the CLI is a thin adapter over the read facade",
            },
            {
              regex: "observer-rpc|rpc-contract|credential-worker|quota-indicator",
              message:
                "packages/forms must not import the recovery-capable RPC surface",
            },
          ],
        },
      ],
    },
  },
  {
    // Browser client: no Node builtins, no adapters/core/driver code;
    // only the dependency-free contract/routes modules.
    files: ["packages/forms/client/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^node:",
              message: "the forms browser client must not import Node builtins",
            },
            {
              regex: "src/(adapters|core|storage|cli)/",
              message:
                "the forms browser client may only import the DTO contract and route parser",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["packages/forms/client/**/*.tsx"],
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
  },
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      // Domain purity guard: src/domain may only import relatively
      // within itself — no fs/network/process builtins and no imports
      // from adapters, core, storage or any outer layer.
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^(?!\\.\\.?/)",
              message:
                "src/domain must only import relatively within the domain (no fs/network/process modules, no outer layers)",
            },
          ],
        },
      ],
    },
  },
);
