import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, readableError } from "@/lib/client/api";

const mocks = vi.hoisted(() => {
  const user = { uid: "traveler", getIdToken: vi.fn() };
  const auth = {
    currentUser: user as typeof user | null,
    authStateReady: vi.fn(),
    signOut: vi.fn(),
  };
  return { user, auth, fetch: vi.fn() };
});
vi.mock("@/lib/client/firebase", () => ({ firebaseAuth: () => mocks.auth }));
const expired = (code = "TOKEN_EXPIRED") =>
  Response.json(
    { error: { code, message: "Session expired.", retryable: false } },
    { status: 401 },
  );

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_MODE", "connected");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.fetch.mockReset();
  mocks.auth.currentUser = mocks.user;
  mocks.auth.authStateReady.mockReset().mockResolvedValue(undefined);
  mocks.auth.signOut.mockReset().mockImplementation(async () => {
    mocks.auth.currentUser = null;
  });
  mocks.user.getIdToken.mockReset().mockResolvedValue("current-token");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("client session recovery", () => {
  it("waits for the persisted Firebase user before sending a session request", async () => {
    mocks.auth.currentUser = null;
    let ready!: () => void;
    mocks.auth.authStateReady.mockImplementation(
      () => new Promise<void>((resolve) => (ready = resolve)),
    );
    mocks.fetch.mockResolvedValue(Response.json({ profile: { uid: "traveler" } }));
    const result = api("session");
    await vi.waitFor(() => expect(mocks.auth.authStateReady).toHaveBeenCalledOnce());
    expect(mocks.fetch).not.toHaveBeenCalled();
    mocks.auth.currentUser = mocks.user;
    ready();
    await result;
    expect(mocks.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer current-token");
  });

  it("refreshes a genuinely expired token once and retries the rejected profile creation", async () => {
    const tokens: string[] = [];
    mocks.user.getIdToken.mockResolvedValueOnce("old-token").mockResolvedValueOnce("fresh-token");
    mocks.fetch.mockImplementation(async (_url, options) => {
      tokens.push(options.headers.Authorization);
      return tokens.length === 1 ? expired() : Response.json({ profile: { uid: "traveler" } });
    });
    await expect(
      api("profile", { method: "POST", body: { username: "Traveler" } }),
    ).resolves.toEqual({ profile: { uid: "traveler" } });
    expect(tokens).toEqual(["Bearer old-token", "Bearer fresh-token"]);
    expect(mocks.user.getIdToken.mock.calls).toEqual([[], [true]]);
    expect(mocks.fetch.mock.calls.map((call) => call[1].body)).toEqual([
      '{"username":"Traveler"}',
      '{"username":"Traveler"}',
    ]);
    expect(mocks.auth.signOut).not.toHaveBeenCalled();
  });

  it("stops retrying and clears an unusable persisted login", async () => {
    mocks.fetch.mockImplementation(async () => expired());
    await expect(api("session")).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 401 });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.auth.signOut).toHaveBeenCalledOnce();
    expect(mocks.auth.currentUser).toBeNull();
  });

  it("clears a revoked session without attempting to refresh it", async () => {
    mocks.fetch.mockResolvedValue(expired("SESSION_EXPIRED"));
    await expect(api("session")).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.user.getIdToken).toHaveBeenCalledOnce();
    expect(mocks.auth.signOut).toHaveBeenCalledOnce();
  });

  it("keeps the login and never replays requests during an account service outage", async () => {
    mocks.fetch.mockResolvedValue(
      Response.json(
        { error: { code: "ACCOUNT_UNAVAILABLE", message: "Try again.", retryable: true } },
        { status: 503 },
      ),
    );
    await expect(
      api("profile", { method: "POST", body: { username: "Traveler" } }),
    ).rejects.toMatchObject({
      code: "ACCOUNT_UNAVAILABLE",
      status: 503,
    });
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.auth.signOut).not.toHaveBeenCalled();
  });

  it("does not sign out a different account after an earlier request fails", async () => {
    mocks.fetch.mockImplementation(async () => {
      mocks.auth.currentUser = { ...mocks.user, uid: "another-traveler" };
      return expired("SESSION_EXPIRED");
    });
    await expect(api("session")).rejects.toMatchObject({ status: 401 });
    expect(mocks.auth.signOut).not.toHaveBeenCalled();
  });

  it("does not replay a mutation if the account changes during token refresh", async () => {
    mocks.fetch.mockResolvedValue(expired());
    mocks.user.getIdToken.mockResolvedValueOnce("old-token").mockImplementationOnce(async () => {
      mocks.auth.currentUser = { ...mocks.user, uid: "another-traveler" };
      return "fresh-token";
    });
    await expect(
      api("profile", { method: "POST", body: { username: "Traveler" } }),
    ).rejects.toMatchObject({
      code: "SESSION_CHANGED",
      status: 409,
    });
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.auth.signOut).not.toHaveBeenCalled();
  });

  it("clears a login that Firebase itself can no longer refresh", async () => {
    mocks.user.getIdToken
      .mockResolvedValueOnce("old-token")
      .mockRejectedValueOnce(
        Object.assign(new Error("Refresh token expired"), { code: "auth/user-token-expired" }),
      );
    mocks.fetch.mockResolvedValue(expired());
    await expect(api("session")).rejects.toMatchObject({ code: "SESSION_EXPIRED", status: 401 });
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(mocks.auth.signOut).toHaveBeenCalledOnce();
  });

  it("keeps Firebase connection errors distinct from Voyager network errors", async () => {
    const error = Object.assign(new Error("Firebase unavailable"), {
      code: "auth/network-request-failed",
    });
    mocks.user.getIdToken.mockRejectedValue(error);
    await expect(api("session")).rejects.toBe(error);
    expect(readableError(error)).toContain("Couldn't reach account services");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
