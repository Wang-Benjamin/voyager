import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { requestUser } from "@/lib/server/session";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  profile: vi.fn(),
  admin: vi.fn(),
  auth: vi.fn(),
}));
vi.mock("firebase-admin/auth", () => ({ getAuth: mocks.auth }));
vi.mock("@/lib/server/repository", () => ({
  adminApp: mocks.admin,
  repository: () => ({ get: mocks.profile }),
}));

const request = () =>
  new NextRequest("http://localhost:3000/api/session", {
    headers: { Authorization: "Bearer private-test-token" },
  });

beforeEach(() => {
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("FIREBASE_PROJECT_ID", "diagnostic-project");
  vi.stubEnv("NEXT_PUBLIC_FIREBASE_PROJECT_ID", "diagnostic-project");
  vi.stubEnv("FIREBASE_CLIENT_EMAIL", "private@diagnostic-project.iam.gserviceaccount.com");
  vi.stubEnv("FIREBASE_PRIVATE_KEY", "private invalid key material");
  vi.stubEnv("NEXT_PUBLIC_APP_MODE", "connected");
  mocks.auth.mockReset().mockReturnValue({ verifyIdToken: mocks.verify });
  mocks.admin.mockReset().mockResolvedValue({});
  mocks.verify.mockReset().mockResolvedValue({ uid: "traveler" });
  mocks.profile.mockReset().mockResolvedValue(null);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllEnvs());

describe("connected account sessions", () => {
  it("verifies revocation and permits interrupted profile setup to resume", async () => {
    await expect(requestUser(request())).resolves.toEqual({
      uid: "traveler",
      guest: false,
      profile: null,
    });
    expect(mocks.verify).toHaveBeenCalledWith("private-test-token", true);
    expect(mocks.profile).toHaveBeenCalledWith("users", "traveler");
  });

  it("distinguishes an expired ID token that can be refreshed", async () => {
    mocks.verify.mockRejectedValue({ code: "auth/id-token-expired" });
    await expect(requestUser(request())).rejects.toMatchObject({
      status: 401,
      code: "TOKEN_EXPIRED",
    });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it.each([
    "auth/id-token-revoked",
    "auth/invalid-id-token",
    "auth/argument-error",
    "auth/user-disabled",
    "auth/user-not-found",
  ])("requires reauthentication for %s", async (code) => {
    mocks.verify.mockRejectedValue({ code });
    await expect(requestUser(request())).rejects.toMatchObject({
      status: 401,
      code: "SESSION_EXPIRED",
    });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it.each(["auth/insufficient-permission", "app/invalid-credential", "auth/internal-error"])(
    "does not sign users out for a backend failure: %s",
    async (code) => {
      mocks.verify.mockRejectedValue({ code, message: "private-test-token private@example.test" });
      await expect(requestUser(request())).rejects.toMatchObject({
        status: 503,
        code: "ACCOUNT_UNAVAILABLE",
        retryable: true,
      });
      expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toMatchObject({
        event: "account_service_failed",
        stage: "verify_identity",
        phase: "verify_id_token",
        code,
      });
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(
        /private-test-token|private@example\.test|private invalid key material|private@diagnostic-project/,
      );
    },
  );

  it("reports profile storage failures separately from token failures", async () => {
    mocks.profile.mockRejectedValue({ code: 14, message: "private database details" });
    await expect(requestUser(request())).rejects.toMatchObject({
      status: 503,
      code: "ACCOUNT_UNAVAILABLE",
    });
    expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toMatchObject({
      event: "account_service_failed",
      stage: "load_profile",
      phase: "load_profile",
      code: 14,
    });
  });

  it("does not turn a malformed server credential into an expired user session", async () => {
    mocks.admin.mockRejectedValue(new Error("private key configuration"));
    await expect(requestUser(request())).rejects.toMatchObject({
      status: 503,
      code: "ACCOUNT_UNAVAILABLE",
    });
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toMatchObject({
      phase: "initialize_admin",
      errorType: "Error",
      code: "UNCLASSIFIED",
      configuration: { privateKeyStatus: "invalid", projectIdsMatch: true },
    });
  });

  it("identifies Auth service initialization errors and correlates them with the response", async () => {
    mocks.auth.mockImplementation(() => {
      throw new TypeError("firebaseApp.getOrInitService is not a function; private-test-token");
    });
    const requestId = "97df20d5-561d-4822-9d43-51cf157df6ad";
    await expect(requestUser(request(), requestId)).rejects.toMatchObject({
      status: 503,
      code: "ACCOUNT_UNAVAILABLE",
    });
    expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toMatchObject({
      stage: "verify_identity",
      phase: "initialize_auth",
      requestId,
      errorType: "TypeError",
      reason: "incompatible_admin_app",
      runtime: process.version,
    });
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private-test-token");
  });

  it("preserves runtime codes previously lost from backend diagnostics", async () => {
    mocks.admin.mockRejectedValue(
      Object.assign(new Error("private file path"), { code: "ERR_MODULE_NOT_FOUND" }),
    );
    await expect(requestUser(request())).rejects.toMatchObject({ status: 503 });
    expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toMatchObject({
      phase: "initialize_admin",
      code: "ERR_MODULE_NOT_FOUND",
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("private file path");
  });

  it("uses the failed API response's request ID in server-only diagnostics", async () => {
    const { GET } = await import("@/app/api/[...path]/route");
    mocks.verify.mockRejectedValue(
      Object.assign(new Error("private provider details"), { code: "ENOTFOUND" }),
    );
    const response = await GET(request());
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toMatchObject({
      requestId: body.error.requestId,
      code: "ENOTFOUND",
      phase: "verify_id_token",
    });
    expect(body.error.requestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(JSON.stringify(body)).not.toMatch(
      /configuration|publicKeyFingerprint|private provider details/,
    );
  });
});
