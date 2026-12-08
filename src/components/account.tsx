"use client";
import { useCallback, useRef, useState } from "react";
import { Check, KeyRound, Pencil, UserRound, X } from "lucide-react";
import { initial, usernameSchema } from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { useSession, useNotify } from "./providers";
import { Input, Button, Spinner, EmptyState } from "./ui";
import { AuthDialog } from "./auth-dialog";
import { ChangePasswordDialog } from "./change-password-dialog";
import { TripsList } from "./trips-list";

export function Account() {
  const session = useSession();
  const notify = useNotify();
  const [username, setUsername] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const restoreEditFocus = useRef(false);
  const focusEditButton = useCallback((button: HTMLButtonElement | null) => {
    if (button && restoreEditFocus.current) {
      restoreEditFocus.current = false;
      button.focus();
    }
  }, []);
  const focusUsernameInput = useCallback((input: HTMLInputElement | null) => {
    input?.focus();
    input?.select();
  }, []);

  function closeUsernameEditor() {
    restoreEditFocus.current = true;
    setUsername(null);
    setError("");
  }

  async function saveProfile() {
    if (busy || username === null || !session.profile) return;
    const parsed = usernameSchema.safeParse(username);
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    if (parsed.data === session.profile.username) {
      closeUsernameEditor();
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api("profile", { method: "PATCH", body: { username: parsed.data } });
      await session.refresh();
      closeUsernameEditor();
      notify("Username updated.");
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(false);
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
          title="Sign in to see your profile"
          action={<Button onClick={() => setAuthOpen(true)}>Sign in</Button>}
        />
        {authOpen ? <AuthDialog onClose={() => setAuthOpen(false)} /> : null}
      </div>
    );
  const profile = session.profile;
  return (
    <div className="page account-page">
      <div className="page-heading">
        <h1>Profile</h1>
      </div>
      <section className="account-panel" aria-label="Account settings">
        <span className="avatar avatar-large" aria-hidden="true">
          {initial(profile.username)}
        </span>
        <p className="account-email" title={profile.email}>
          {profile.email}
        </p>
        <div className="account-profile-controls">
          {username === null ? (
            <div className="account-username-display">
              <span>{profile.username}</span>
              <button
                type="button"
                ref={focusEditButton}
                className="icon-button account-username-action"
                aria-label={`Edit username: ${profile.username}`}
                title="Edit username"
                onClick={() => setUsername(profile.username)}
              >
                <Pencil size={17} aria-hidden="true" />
              </button>
            </div>
          ) : (
            <form
              className="account-username-editor"
              noValidate
              aria-busy={busy || undefined}
              onSubmit={(event) => {
                event.preventDefault();
                void saveProfile();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !busy) {
                  event.preventDefault();
                  closeUsernameEditor();
                }
              }}
            >
              <div className="account-username-row">
                <Input
                  className="account-username-input"
                  ref={focusUsernameInput}
                  aria-label="Username"
                  aria-invalid={Boolean(error)}
                  aria-describedby={
                    error ? "username-edit-help username-edit-error" : "username-edit-help"
                  }
                  value={username}
                  onChange={(event) => {
                    setUsername(event.target.value);
                    setError("");
                  }}
                  autoComplete="username"
                  enterKeyHint="done"
                  maxLength={24}
                  readOnly={busy}
                />
                <button
                  type="submit"
                  className="icon-button account-username-action"
                  aria-label="Save username"
                  title="Save username"
                  disabled={busy}
                >
                  {busy ? (
                    <Spinner label="Saving username" />
                  ) : (
                    <Check size={20} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="icon-button account-username-action"
                  aria-label="Cancel username edit"
                  title="Cancel username edit"
                  onClick={closeUsernameEditor}
                  disabled={busy}
                >
                  <X size={20} aria-hidden="true" />
                </button>
              </div>
              <span id="username-edit-help" className="sr-only">
                Click the check mark or press Enter to save. Click the close sign or press Escape to
                cancel.
              </span>
              {error ? (
                <p id="username-edit-error" className="field-error" role="alert">
                  {error}
                </p>
              ) : null}
            </form>
          )}
          <Button
            variant="secondary"
            aria-haspopup="dialog"
            onClick={() => setPasswordOpen(true)}
            disabled={busy}
          >
            <KeyRound size={17} aria-hidden="true" />
            Change password
          </Button>
        </div>
      </section>
      {passwordOpen ? <ChangePasswordDialog onClose={() => setPasswordOpen(false)} /> : null}
      <TripsList compact />
    </div>
  );
}
