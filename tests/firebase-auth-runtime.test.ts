import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("loads Firebase Auth and validates JWKS without CommonJS require(ESM) support", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--no-experimental-require-module",
      fileURLToPath(new URL("./fixtures/firebase-auth-runtime.mjs", import.meta.url)),
    ],
    { encoding: "utf8", timeout: 10000, env: { ...process.env, NODE_OPTIONS: "" } },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Firebase Auth loads; JWKS signatures, expiry and unknown keys");
});
