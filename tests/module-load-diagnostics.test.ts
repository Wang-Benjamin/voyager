import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authModuleLoadDiagnostics } from "@/lib/server/module-load-diagnostics";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "voyager-module-diagnostics-"));
  const sdk = join(root, "node_modules", "firebase-admin");
  mkdirSync(join(sdk, "lib", "auth"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"diagnostic-fixture","type":"module"}');
  writeFileSync(
    join(sdk, "package.json"),
    JSON.stringify({
      name: "firebase-admin",
      version: "14.5.1",
      exports: {
        ".": "./lib/index.js",
        "./auth": { require: "./lib/auth/index.js", import: "./lib/esm/auth/index.js" },
        "./app": "./lib/app/index.js",
      },
    }),
  );
  // Resolution must never evaluate these files.
  writeFileSync(join(sdk, "lib", "index.js"), 'throw new Error("SDK code must not execute")');
  writeFileSync(
    join(sdk, "lib", "auth", "index.js"),
    'throw new Error("SDK code must not execute")',
  );
  mkdirSync(join(root, ".next", "node_modules"), { recursive: true });
  symlinkSync(
    sdk,
    join(root, ".next", "node_modules", "firebase-admin-0123456789abcdef"),
    process.platform === "win32" ? "junction" : "dir",
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  for (const name of [
    "FIREBASE_PROJECT_ID",
    "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
    "FIREBASE_CLIENT_EMAIL",
    "FIREBASE_PRIVATE_KEY",
    "CUSTOM_AUTH_SECRET",
    "SESSION_SECRET",
    "OPENROUTER_API_KEY",
  ])
    vi.stubEnv(name, "");
});
afterEach(() => vi.unstubAllEnvs());

function capture(error: unknown, sensitiveValues: string[] = []) {
  const result = authModuleLoadDiagnostics(error, { root, sensitiveValues });
  if ("captureFailed" in result) throw new Error("Diagnostic capture unexpectedly failed");
  return result;
}

describe("Firebase Auth module-load diagnostics", () => {
  it("preserves the meaningful part of a Turbopack-wrapped missing-module failure", () => {
    const error = new Error(
      "Failed to load external module firebase-admin/auth: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'jose' imported from /var/task/node_modules/jwks-rsa/src/index.js",
    );
    error.stack =
      error.message +
      "\n    at externalImport (" +
      process.cwd() +
      "/.next/server/chunks/runtime.js:123:4)\n    at async requestUser (/var/task/session.js:65:2)";
    const result = capture(error);
    expect(result.errorChain[0]).toMatchObject({
      code: "UNCLASSIFIED",
      wrappedCode: "ERR_MODULE_NOT_FOUND",
      wrappedErrorType: "Error",
    });
    expect(result.errorChain[0].message).toContain("Cannot find package 'jose'");
    expect(result.errorChain[0].stackFrames).toEqual([
      "    at externalImport (<app>/.next/server/chunks/runtime.js:123:4)",
      "    at async requestUser (/var/task/session.js:65:2)",
    ]);
    expect(result.specifier).toBe("firebase-admin/auth");
  });

  it("finds a missing ESM wrapper even when native CommonJS resolution succeeds", () => {
    const result = capture(new Error("Failed to load external module firebase-admin/auth"));
    const resolution = result.nativeResolution;
    if ("captureFailed" in resolution) throw new Error("Resolution probe failed");
    expect(resolution).toMatchObject({
      mode: "require.resolve",
      sdkVersion: "14.5.1",
      authImportExport: { target: "./lib/esm/auth/index.js", exists: false },
      authRequireExport: { target: "./lib/auth/index.js", exists: true },
    });
    expect(resolution.packages).toContainEqual(
      expect.objectContaining({
        specifier: "firebase-admin/auth",
        state: "resolved",
        version: "14.5.1",
        entry: "<node_modules>/firebase-admin/lib/auth/index.js",
      }),
    );
    expect(resolution.packages).toContainEqual(
      expect.objectContaining({
        specifier: "jsonwebtoken",
        state: "unresolved",
        code: "MODULE_NOT_FOUND",
      }),
    );
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("distinguishes a missing generated alias from a resolvable canonical SDK", () => {
    const result = capture(
      new Error(
        "Failed to load external module firebase-admin-fedcba9876543210/auth: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'firebase-admin-fedcba9876543210'",
      ),
    );
    const resolution = result.nativeResolution;
    if ("captureFailed" in resolution) throw new Error("Resolution probe failed");
    expect(resolution.externalModule).toMatchObject({
      specifier: "firebase-admin-fedcba9876543210/auth",
      context: "server_chunks",
      state: "unresolved",
      code: "MODULE_NOT_FOUND",
    });
    expect(resolution.packages[0]).toMatchObject({
      specifier: "firebase-admin/auth",
      state: "resolved",
    });
  });

  it("resolves generated aliases from the server-chunk context without loading SDK code", () => {
    const result = capture(
      new Error(
        "Failed to load external module firebase-admin-0123456789abcdef/auth: TypeError: diagnostic failure",
      ),
    );
    const resolution = result.nativeResolution;
    if ("captureFailed" in resolution) throw new Error("Resolution probe failed");
    expect(resolution.externalModule).toMatchObject({
      specifier: "firebase-admin-0123456789abcdef/auth",
      state: "resolved",
      entry: "<node_modules>/firebase-admin/lib/auth/index.js",
    });
  });

  it("redacts known credentials, newline/JSON/URL encodings, request tokens, and unrelated personal data", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nprivate-key-material\n-----END PRIVATE KEY-----";
    const secret = "literal.secret+with[regex](metacharacters)$";
    const requestToken = "request-only-sensitive-value";
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.c2lnbmF0dXJl";
    vi.stubEnv("FIREBASE_PRIVATE_KEY", pem.replaceAll("\n", "\\n"));
    vi.stubEnv("CUSTOM_AUTH_SECRET", secret);
    vi.stubEnv("FIREBASE_CLIENT_EMAIL", "account@private-project.iam.gserviceaccount.com");
    vi.stubEnv("FIREBASE_PROJECT_ID", "private-project");
    const parts = [
      "Failed to load external module firebase-admin/auth: Cannot find package 'jose'",
      pem,
      pem.replaceAll("\n", "\\n"),
      JSON.stringify(pem),
      encodeURIComponent(secret),
      secret,
      requestToken,
      "Bearer unrelated-header-value",
      jwt,
      "someone-else@example.test",
      "https://login-user:unlisted-password@host.example/module.js?credential=unlisted-query#unlisted-fragment",
      "password=another-unlisted-password",
    ];
    const error = new Error(parts.join("\n"));
    error.stack = error.message + "\n    at loader (/var/task/" + requestToken + ".js:1:2)";
    const result = capture(error, [requestToken]);
    const text = JSON.stringify(result);
    expect(result.errorChain[0].message).toContain("Cannot find package 'jose'");
    expect(text).toContain("[REDACTED]");
    for (const value of [
      "private-key-material",
      "literal.secret",
      "metacharacters",
      "request-only-sensitive",
      "unrelated-header-value",
      jwt,
      "someone-else@example.test",
      "unlisted-password",
      "unlisted-query",
      "unlisted-fragment",
      "another-unlisted-password",
      "private-project",
    ])
      expect(text).not.toContain(value);
  });

  it("redacts unknown PEM blocks, token-like values, and URL credentials before truncating", () => {
    const secret = "A".repeat(72);
    const error = new Error(
      "Cannot find package 'jose'\n-----BEGIN RSA PRIVATE KEY-----\nunknown-key-material\n-----END RSA PRIVATE KEY-----\n" +
        secret +
        "\npostgresql://unknown-user:unknown-password@db.example/path?secret=unknown-query",
    );
    const result = capture(error);
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/unknown-key-material|unknown-user|unknown-password|unknown-query/);
    expect(text).not.toContain(secret);
    expect(result.errorChain[0].message).toContain("Cannot find package 'jose'");
  });

  it("preserves nested causes and identifies a wrapped TypeError", () => {
    const cause = Object.assign(new Error("Cannot find package 'jose'"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    const error = new Error(
      "Failed to load external module firebase-admin/auth: TypeError: Cannot read properties of undefined (reading 'prototype')",
      { cause },
    );
    const result = capture(error);
    expect(result.errorChain).toHaveLength(2);
    expect(result.errorChain[0].wrappedErrorType).toBe("TypeError");
    expect(result.errorChain[1].code).toBe("ERR_MODULE_NOT_FOUND");
  });

  it("preserves missing chunk errors and the underlying filesystem failure", () => {
    const cause = Object.assign(
      new Error("ENOENT: no such file, open '/var/task/.next/server/chunks/auth.js'"),
      { code: "ENOENT" },
    );
    const error = new Error("Failed to load chunk server/chunks/auth.js", { cause });
    error.name = "ChunkLoadError";
    const result = capture(error);
    expect(result.errorChain[0].errorType).toBe("ChunkLoadError");
    expect(result.errorChain[1]).toMatchObject({
      code: "ENOENT",
      wrappedCode: "ENOENT",
      message: expect.stringContaining("server/chunks/auth.js"),
    });
  });

  it("bounds stack frames, messages, and cause chains", () => {
    const rootError = new Error("Cannot find package 'jose': " + "payload ".repeat(800));
    rootError.stack =
      "Error\n" +
      Array.from({ length: 30 }, (_, i) => "    at frame" + i + " (/var/task/loader.js:1:1)").join(
        "\n",
      );
    let current = rootError;
    for (let i = 0; i < 10; i++) {
      const cause = new Error("nested " + i);
      current.cause = cause;
      current = cause;
    }
    const result = capture(rootError);
    expect(result.errorChain).toHaveLength(3);
    expect(result.errorChain[0].message?.length).toBeLessThan(1600);
    expect(result.errorChain[0].message).toContain("[TRUNCATED]");
    expect(result.errorChain[0].stackFrames).toHaveLength(4);
    expect(result.causesTruncated).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(16000);
  });

  it("omits oversized input instead of emitting a partial secret", () => {
    const error = new Error("private ".repeat(10000));
    const result = capture(error);
    expect(result.errorChain[0].message).toBe("[OMITTED: oversized diagnostic text]");
    expect(result.errorChain[0].stackFrames).toEqual([]);
  });

  it("detects cyclic causes", () => {
    const error = new Error("module failure");
    error.cause = error;
    const result = capture(error);
    expect(result.errorChain).toHaveLength(1);
    expect(result.causeCycleDetected).toBe(true);
    expect(result.causesTruncated).toBe(false);
  });

  it("handles thrown strings and keeps the original error when resolution diagnostics fail", () => {
    expect(capture("Cannot find package 'jose'").errorChain[0].message).toContain("'jose'");
    const result = authModuleLoadDiagnostics(new Error("Original loader failure"), {
      root: "relative-path",
    });
    if ("captureFailed" in result) throw new Error("Original error was lost");
    expect(result.errorChain[0].message).toBe("Original loader failure");
    expect(result.nativeResolution).toMatchObject({ captureFailed: true });
  });
});
