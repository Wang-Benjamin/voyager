"use client";

import { useRef, useState } from "react";
import { api, readableError } from "@/lib/client/api";
import { useNotify, useSession } from "./providers";
import { Button, ErrorNotice, Field, Modal, PasswordInput } from "./ui";

type PasswordFields = { current: string; next: string; confirm: string };

export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const { mode } = useSession();
  const notify = useNotify();
  const form = useRef<HTMLFormElement>(null);
  const [values, setValues] = useState<PasswordFields>({ current: "", next: "", confirm: "" });
  const [errors, setErrors] = useState<Partial<PasswordFields>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  function change(field: keyof PasswordFields, value: string) {
    setValues((previous) => ({ ...previous, [field]: value }));
    setErrors((previous) => ({
      ...previous,
      [field]: undefined,
      ...(field === "next" ? { confirm: undefined } : {}),
    }));
    setError("");
  }

  async function savePassword() {
    if (busy) return;
    setError("");
    const { current, next, confirm } = values;
    const invalid: Partial<PasswordFields> = {};
    if (!current) invalid.current = "Enter your current password.";
    if (next.length < 8 || next.length > 128)
      invalid.next = "Use 8–128 characters for your new password.";
    if (!confirm) invalid.confirm = "Confirm your new password.";
    else if (next !== confirm) invalid.confirm = "The new passwords don’t match.";
    setErrors(invalid);
    if (invalid.current || invalid.next || invalid.confirm) {
      const first = invalid.current ? "current" : invalid.next ? "next" : "confirm";
      form.current?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
      return;
    }
    setBusy(true);
    try {
      if (mode === "demo") {
        await api("profile/password", {
          method: "PATCH",
          body: { currentPassword: current, newPassword: next },
        });
      } else {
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
      notify("Password changed.");
      onClose();
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Change password" onClose={onClose} busy={busy}>
      <form
        ref={form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void savePassword();
        }}
      >
        <fieldset className="stack" disabled={busy}>
          {error ? <ErrorNotice message={error} /> : null}
          <Field id="current-password" label="Current password" error={errors.current}>
            <PasswordInput
              id="current-password"
              name="current"
              autoComplete="current-password"
              required
              maxLength={128}
              value={values.current}
              onChange={(event) => change("current", event.target.value)}
            />
          </Field>
          <Field
            id="new-password"
            label="New password"
            hint="At least 8 characters."
            error={errors.next}
          >
            <PasswordInput
              id="new-password"
              name="next"
              autoComplete="new-password"
              required
              maxLength={128}
              value={values.next}
              onChange={(event) => change("next", event.target.value)}
            />
          </Field>
          <Field id="confirm-password" label="Confirm password" error={errors.confirm}>
            <PasswordInput
              id="confirm-password"
              name="confirm"
              autoComplete="new-password"
              required
              maxLength={128}
              value={values.confirm}
              onChange={(event) => change("confirm", event.target.value)}
            />
          </Field>
        </fieldset>
        <div className="dialog-actions">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" busy={busy}>
            Confirm
          </Button>
        </div>
      </form>
    </Modal>
  );
}
