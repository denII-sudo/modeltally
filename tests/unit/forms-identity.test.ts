import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { validLocalLabel } from "../../packages/forms/src/identity.js";

describe("local identity labels", () => {
  test("plain display labels are accepted", () => {
    for (const label of ["laptop", "work laptop", "домашний", "Go (personal)"]) {
      assert.equal(validLocalLabel(label), label);
    }
  });

  test("paths, URLs, e-mails and credential-shaped labels are rejected", () => {
    for (const label of [
      "C:\\Users\\alice",
      "/home/alice",
      "https://example.com/x",
      "user@example.com",
      "sk-live-abcdef",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "AIzaSy" + "G".repeat(33),
      "AKIA" + "A".repeat(16),
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig",
      "0123456789abcdef0123456789abcdef",
      "password=hunter2",
      "Password: hunter2",
      "api_key=abc123",
      "secret-token=xyz",
    ]) {
      assert.equal(validLocalLabel(label), undefined, label);
    }
  });
});
