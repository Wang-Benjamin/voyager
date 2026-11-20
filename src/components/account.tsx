"use client";
import { useState } from "react";
import { UserRound, Check } from "lucide-react";
import { initial, usernameSchema } from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { useSession, useNotify } from "./providers";
import { Input, Field, Button, PasswordInput, ErrorNotice, Spinner, EmptyState } from "./ui";
import { AuthDialog } from "./auth-dialog";
import { TripsList } from "./trips-list";

export function Account() {
  const session = useSession();
  const notify = useNotify();
  const [username, setUsername] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [authOpen, setAuthOpen] = useState(false);
  async function saveProfile() {
    const parsed = usernameSchema.safeParse(username ?? session.profile!.username);
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api("profile", { method: "PATCH", body: { username: parsed.data } });
      await session.refresh();
      setUsername(null);
      notify("Username updated.");
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(false);
    }
  }
  async function password() {
    if (next.length < 8 || next.length > 128 || !current) {
      setPasswordError("Enter your current password and a new password with 8–128 characters.");
      return;
    }
    setPasswordBusy(true);
    setPasswordError("");
    try {
      if (session.mode === "demo")
        await api("profile/password", {
          method: "PATCH",
          body: { currentPassword: current, newPassword: next },
        });
      else {
        const [{ firebaseAuth }, auth] = await Promise.all([
          import("@/lib/client/firebase"),
          import("firebase/auth"),
        ]);
        const user = firebaseAuth().currentUser;
        if (!user?.email) throw new Error("Sign in again to change your password.");
        await auth.reauthenticateWithCredential(
          user,
          auth.EmailAuthProvider.credential(user.email, current),
        );
        await auth.updatePassword(user, next);
      }
      setCurrent("");
      setNext("");
      notify("Password changed.");
    } catch (error) {
      setPasswordError(readableError(error));
    } finally {
      setPasswordBusy(false);
    }
  }
  if (session.loading)
    return (
      <div className="page page-loading">
        <Spinner label="Loading account" />
      </div>
    );
  if (!session.profile)
    return (
      <div className="page">
        <EmptyState
          icon={<UserRound size={30} />}
          title="A home for your travel plans"
          action={<Button onClick={() => setAuthOpen(true)}>Sign in</Button>}
        >
          Sign in to manage your account and saved trips.
        </EmptyState>
        {authOpen ? <AuthDialog onClose={() => setAuthOpen(false)} /> : null}
      </div>
    );
  return (
    <div className="page account-page">
      <div className="page-heading">
        <h1>Your account</h1>
        <p>A few details, all in one place.</p>
      </div>
      <div className="account-grid">
        <section className="account-panel">
          <div className="profile-heading">
            <span className="avatar avatar-large">{initial(session.profile.username)}</span>
            <div>
              <h2>{session.profile.username}</h2>
              <p>{session.profile.email}</p>
            </div>
          </div>
          {error ? <ErrorNotice message={error} /> : null}
          <form
            noValidate
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              void saveProfile();
            }}
          >
            <Field id="profile-username" label="Username">
              <Input
                id="profile-username"
                value={username ?? session.profile.username}
                onChange={(event) => setUsername(event.target.value)}
                autoComplete="username"
                maxLength={24}
              />
            </Field>
            <Button
              variant="secondary"
              type="submit"
              busy={busy}
              disabled={username === null || username === session.profile.username}
            >
              <Check size={16} />
              Save username
            </Button>
          </form>
        </section>
        <section className="account-panel">
          <h2>Change password</h2>
          <p className="muted">Confirm your current password to keep your account secure.</p>
          {passwordError ? <ErrorNotice message={passwordError} /> : null}
          <form
            noValidate
            className="stack"
            onSubmit={(event) => {
              event.preventDefault();
              void password();
            }}
          >
            <Field id="current-password" label="Current password">
              <PasswordInput
                id="current-password"
                autoComplete="current-password"
                value={current}
                onChange={(event) => setCurrent(event.target.value)}
              />
            </Field>
            <Field id="new-password" label="New password" hint="At least 8 characters.">
              <PasswordInput
                id="new-password"
                autoComplete="new-password"
                value={next}
                onChange={(event) => setNext(event.target.value)}
              />
            </Field>
            <Button variant="secondary" type="submit" busy={passwordBusy}>
              Change password
            </Button>
          </form>
        </section>
      </div>
      <TripsList compact />
    </div>
  );
}
