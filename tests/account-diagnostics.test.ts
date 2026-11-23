import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import {
  accountConfiguration,
  accountFailureCode,
  accountFailureDetails,
} from "@/lib/server/account-diagnostics";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 1024,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const configurationNames = [
  "FIREBASE_PROJECT_ID",
  "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
  "FIREBASE_CLIENT_EMAIL",
  "FIREBASE_PRIVATE_KEY",
  "NEXT_PUBLIC_APP_MODE",
  "FIREBASE_AUTH_EMULATOR_HOST",
  "FIRESTORE_EMULATOR_HOST",
] as const;
beforeEach(() => configurationNames.forEach((name) => vi.stubEnv(name, "")));
afterEach(() => vi.unstubAllEnvs());

describe("secret-free account configuration diagnostics", () => {
  it("reports missing configuration without treating absent project IDs as a match", () => {
    expect(accountConfiguration()).toMatchObject({
      projectIdPresent: false,
      publicProjectIdPresent: false,
      projectIdsMatch: null,
      clientEmailPresent: false,
      serviceAccountProjectMatches: null,
      privateKeyStatus: "missing",
      privateKeyIsRsa: null,
      publicKeyFingerprint: null,
    });
  });

  it("compares project settings and produces the same public fingerprint for literal and escaped newlines", () => {
    vi.stubEnv("FIREBASE_PROJECT_ID", "private-project");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", "private-project");
    vi.stubEnv("FIREBASE_CLIENT_EMAIL", "private@private-project.iam.gserviceaccount.com");
    vi.stubEnv("NEXT_PUBLIC_APP_MODE", "connected");
    vi.stubEnv("FIREBASE_PRIVATE_KEY", privateKey);
    const literal = accountConfiguration();
    vi.stubEnv("FIREBASE_PRIVATE_KEY", privateKey.replaceAll("\n", "\\n"));
    const escaped = accountConfiguration();
    expect(escaped).toEqual(literal);
    expect(literal).toMatchObject({
      projectIdPresent: true,
      projectIdsMatch: true,
      serviceAccountProjectMatches: true,
      privateKeyStatus: "parseable",
      privateKeyIsRsa: true,
      publicModeConnected: true,
    });
    expect(literal.publicKeyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    const serialized = JSON.stringify(literal);
    expect(serialized).not.toContain("private-project");
    expect(serialized).not.toContain("private@");
    expect(serialized).not.toContain(privateKey);
    expect(serialized).not.toContain(publicKey);
  });

  it("detects inconsistent projects, malformed key material, and accidental emulator settings", () => {
    vi.stubEnv("FIREBASE_PROJECT_ID", "project-a");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", "project-b");
    vi.stubEnv("FIREBASE_CLIENT_EMAIL", "private@project-b.iam.gserviceaccount.com");
    vi.stubEnv("FIREBASE_PRIVATE_KEY", "private malformed key");
    vi.stubEnv("FIREBASE_AUTH_EMULATOR_HOST", "private-auth-host:9099");
    vi.stubEnv("FIRESTORE_EMULATOR_HOST", "private-database-host:8080");
    const result = accountConfiguration();
    expect(result).toMatchObject({
      projectIdsMatch: false,
      serviceAccountProjectMatches: false,
      privateKeyStatus: "invalid",
      publicKeyFingerprint: null,
      authEmulatorConfigured: true,
      firestoreEmulatorConfigured: true,
    });
    expect(JSON.stringify(result)).not.toMatch(
      /private malformed|private-auth-host|private-database-host/,
    );
  });
});

describe("bounded exception diagnostics", () => {
  it.each(["SERVICE_NOT_CONFIGURED", "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ENOTFOUND"])(
    "preserves the diagnostic code %s",
    (code) => expect(accountFailureCode({ code })).toBe(code),
  );

  it("retains a nested network code without exposing exception messages or arbitrary names/codes", () => {
    const error = Object.assign(new Error("private-token private@example.test"), {
      name: "private-name",
      code: "private-code",
      cause: { code: "ECONNRESET", message: "private details" },
    });
    expect(accountFailureDetails(error)).toEqual({
      code: "UNCLASSIFIED",
      errorType: "OtherError",
      causeCode: "ECONNRESET",
      reason: "unclassified",
    });
    expect(JSON.stringify(accountFailureDetails(error))).not.toContain("private");
  });

  it("identifies a missing SDK export without copying the TypeError message", () => {
    expect(
      accountFailureDetails(new TypeError("getAuth is not a function: private-token")),
    ).toMatchObject({
      errorType: "TypeError",
      reason: "auth_export_unavailable",
    });
    expect(
      JSON.stringify(
        accountFailureDetails(new TypeError("getAuth is not a function: private-token")),
      ),
    ).not.toContain("private-token");
  });
});
