// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApiError } from "@/lib/client/api";
import { Providers, useSession } from "@/components/providers";
import { AuthDialog } from "@/components/auth-dialog";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  signIn: vi.fn(),
  create: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
}));
vi.mock("@/lib/client/api", async (original) => ({
  ...(await original<typeof import("@/lib/client/api")>()),
  api: mocks.api,
}));
vi.mock("@/lib/client/firebase", () => ({ firebaseAuth: () => ({}) }));
vi.mock("firebase/auth", () => ({
  signInWithEmailAndPassword: mocks.signIn,
  createUserWithEmailAndPassword: mocks.create,
  onIdTokenChanged: mocks.subscribe,
}));

const outage = () =>
  new ApiError("Couldn't connect to your account. Try again.", "ACCOUNT_UNAVAILABLE", 503);
const signedOut = { mode: "connected", profile: null, needsProfile: false };
const signedIn = {
  ...signedOut,
  profile: {
    uid: "traveler",
    username: "Traveler",
    email: "traveler@example.test",
    createdAt: "2026-11-22T00:00:00Z",
  },
};

function SessionProbe() {
  const session = useSession();
  return (
    <span data-testid="session">
      {session.loading ? "loading" : (session.profile?.username ?? "guest")}
    </span>
  );
}

async function openDialog() {
  const onClose = vi.fn();
  const onSuccess = vi.fn();
  render(
    <Providers>
      <SessionProbe />
      <AuthDialog onClose={onClose} onSuccess={onSuccess} />
    </Providers>,
  );
  await waitFor(() => expect(screen.getByTestId("session").textContent).toBe("guest"));
  return { onClose, onSuccess };
}

function fillCredentials() {
  fireEvent.change(screen.getByLabelText("Email", { exact: true }), {
    target: { value: "traveler@example.test" },
  });
  fireEvent.change(screen.getByLabelText("Password", { exact: true }), {
    target: { value: "Disposable-test-12345" },
  });
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_APP_MODE", "connected");
  mocks.api.mockReset().mockResolvedValue(signedOut);
  mocks.create.mockReset().mockResolvedValue({});
  mocks.signIn.mockReset().mockResolvedValue({});
  mocks.subscribe.mockReset().mockImplementation((_auth, callback) => {
    queueMicrotask(() => callback(null));
    return mocks.unsubscribe;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("account session confirmation", () => {
  it("returns a newly created account to sign-in when its session can no longer be refreshed", async () => {
    const { onSuccess } = await openDialog();
    fireEvent.click(screen.getByRole("button", { name: "Create an account" }));
    fillCredentials();
    fireEvent.change(screen.getByLabelText("Username", { exact: true }), {
      target: { value: "Traveler" },
    });
    mocks.api.mockRejectedValueOnce(new ApiError("Sign in again.", "SESSION_EXPIRED", 401));
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    await screen.findByRole("heading", { name: "Welcome back" });
    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(onSuccess).not.toHaveBeenCalled();

    mocks.api.mockResolvedValueOnce({ ...signedOut, needsProfile: true });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { name: "Finish your account" });
    expect(screen.getByLabelText("Username", { exact: true })).toHaveProperty("value", "Traveler");
    mocks.api.mockResolvedValue(signedIn);
    fireEvent.click(screen.getByRole("button", { name: "Finish account" }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it("keeps sign-in open and reports an error if Voyager cannot confirm the session", async () => {
    const { onClose, onSuccess } = await openDialog();
    mocks.api.mockResolvedValueOnce(signedIn).mockRejectedValueOnce(outage());
    fillCredentials();
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText("Couldn't connect to your account. Try again.");
    expect(onClose).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.queryByText("You're signed in.")).toBeNull();
    expect(screen.getByLabelText("Email", { exact: true })).toHaveProperty(
      "value",
      "traveler@example.test",
    );

    mocks.api.mockResolvedValue(signedIn);
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.getByTestId("session").textContent).toBe("Traveler");
    expect(screen.getByText("You're signed in.")).toBeTruthy();
  });

  it.each(["profile write", "session confirmation"])(
    "resumes a created account after a failed %s without creating it again",
    async (stage) => {
      const { onClose, onSuccess } = await openDialog();
      fireEvent.click(screen.getByRole("button", { name: "Create an account" }));
      fillCredentials();
      fireEvent.change(screen.getByLabelText("Username", { exact: true }), {
        target: { value: "Traveler" },
      });
      if (stage === "profile write") mocks.api.mockRejectedValueOnce(outage());
      else
        mocks.api
          .mockResolvedValueOnce({ profile: signedIn.profile })
          .mockRejectedValueOnce(outage());
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));
      await screen.findByRole("heading", { name: "Finish your account" });
      expect(screen.getByLabelText("Username", { exact: true })).toHaveProperty(
        "value",
        "Traveler",
      );
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      mocks.api.mockResolvedValue(signedIn);
      fireEvent.click(screen.getByRole("button", { name: "Finish account" }));
      await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
      expect(mocks.create).toHaveBeenCalledOnce();
      expect(screen.getByTestId("session").textContent).toBe("Traveler");
    },
  );
});
