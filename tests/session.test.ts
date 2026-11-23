import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { requestUser } from "@/lib/server/session";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), profile: vi.fn(), admin: vi.fn() }));
vi.mock("firebase-admin/auth", () => ({ getAuth: () => ({ verifyIdToken: mocks.verify }) }));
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
      expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toEqual({
        event: "account_service_failed",
        stage: "verify_identity",
        code,
      });
      expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(/private/);
    },
  );

  it("reports profile storage failures separately from token failures", async () => {
    mocks.profile.mockRejectedValue({ code: 14, message: "private database details" });
    await expect(requestUser(request())).rejects.toMatchObject({
      status: 503,
      code: "ACCOUNT_UNAVAILABLE",
    });
    expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0])).toEqual({
      event: "account_service_failed",
      stage: "load_profile",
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
  });
});
