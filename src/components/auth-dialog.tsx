"use client";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { usernameSchema } from "@/lib/domain/schema";
import { api, ApiError, readableError } from "@/lib/client/api";
import { useSession, useNotify } from "./providers";
import { Modal, Field, Input, PasswordInput, Button, ErrorNotice } from "./ui";

const schema = z.object({
  email: z.string().trim().email("Enter a valid email address."),
  password: z.string().min(8, "Use at least 8 characters.").max(128),
  username: z.string(),
});
type Values = z.infer<typeof schema>;
export function AuthDialog({
  onClose,
  onSuccess,
}: {
  onClose: () => void;
  onSuccess?: () => void;
}) {
  const session = useSession();
  const notify = useNotify();
  const [registering, setRegistering] = useState(false);
  const [error, setError] = useState("");
  const [profileName, setProfileName] = useState("");
  const [completing, setCompleting] = useState(session.needsProfile);
  const [completeBusy, setCompleteBusy] = useState(false);
  const {
    register,
    handleSubmit,
    setError: fieldError,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { email: "", password: "", username: "" },
  });
  async function submit(values: Values) {
    setError("");
    let accountCreated = false;
    if (registering) {
      const parsed = usernameSchema.safeParse(values.username);
      if (!parsed.success) {
        fieldError("username", { message: parsed.error.issues[0].message }, { shouldFocus: true });
        return;
      }
    }
    try {
      if (session.mode === "demo")
        await api("auth", {
          method: "POST",
          body: {
            email: values.email,
            password: values.password,
            ...(registering ? { username: values.username } : {}),
          },
        });
      else {
        const [{ firebaseAuth }, auth] = await Promise.all([
          import("@/lib/client/firebase"),
          import("firebase/auth"),
        ]);
        if (registering) {
          await auth.createUserWithEmailAndPassword(firebaseAuth(), values.email, values.password);
          accountCreated = true;
          setProfileName(values.username);
          await api("profile", { method: "POST", body: { username: values.username } });
        } else {
          await auth.signInWithEmailAndPassword(firebaseAuth(), values.email, values.password);
          const info = await api<{ needsProfile: boolean }>("session");
          if (info.needsProfile) {
            setCompleting(true);
            return;
          }
        }
      }
      await session.refresh();
      notify(registering ? "Account created." : "You're signed in.");
      onClose();
      onSuccess?.();
    } catch (error) {
      if (accountCreated) {
        const expired = error instanceof ApiError && error.status === 401;
        setCompleting(!expired);
        if (expired) setRegistering(false);
      }
      setError(readableError(error));
      if (error instanceof ApiError)
        Object.entries(error.fields).forEach(([key, message]) => {
          if (["email", "password", "username"].includes(key))
            fieldError(key as keyof Values, { message }, { shouldFocus: true });
        });
    }
  }
  async function complete() {
    const parsed = usernameSchema.safeParse(profileName);
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    setCompleteBusy(true);
    setError("");
    try {
      await api("profile", { method: "POST", body: { username: parsed.data } });
      await session.refresh();
      notify("Your account is ready.");
      onClose();
      onSuccess?.();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setCompleting(false);
        setRegistering(false);
      }
      setError(readableError(error));
    } finally {
      setCompleteBusy(false);
    }
  }
  return (
    <Modal
      title={
        completing
          ? "Finish your account"
          : registering
            ? "Make room for your next trip"
            : "Welcome back"
      }
      description={
        completing
          ? "Choose a username to save and share trips."
          : registering
            ? "Save your plans and invite your travel companions."
            : "Sign in to pick up where you left off."
      }
      onClose={onClose}
      busy={isSubmitting || completeBusy}
    >
      {error ? <ErrorNotice message={error} /> : null}
      {completing ? (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void complete();
          }}
        >
          <Field label="Username" id="complete-username">
            <Input
              id="complete-username"
              value={profileName}
              onChange={(event) => setProfileName(event.target.value)}
              autoComplete="username"
              autoFocus
            />
          </Field>
          <div className="dialog-actions">
            <Button type="submit" busy={completeBusy}>
              Finish account
            </Button>
          </div>
        </form>
      ) : (
        <form noValidate onSubmit={handleSubmit(submit)} className="stack">
          {registering ? (
            <Field id="auth-username" label="Username" error={errors.username?.message}>
              <Input
                id="auth-username"
                autoComplete="username"
                aria-invalid={Boolean(errors.username)}
                aria-describedby={errors.username ? "auth-username-error" : undefined}
                {...register("username")}
              />
            </Field>
          ) : null}
          <Field id="auth-email" label="Email" error={errors.email?.message}>
            <Input
              id="auth-email"
              type="email"
              autoComplete="email"
              aria-invalid={Boolean(errors.email)}
              aria-describedby={errors.email ? "auth-email-error" : undefined}
              {...register("email")}
            />
          </Field>
          <Field id="auth-password" label="Password" error={errors.password?.message}>
            <PasswordInput
              id="auth-password"
              autoComplete={registering ? "new-password" : "current-password"}
              aria-invalid={Boolean(errors.password)}
              aria-describedby={errors.password ? "auth-password-error" : undefined}
              {...register("password")}
            />
          </Field>
          {session.mode === "demo" ? (
            <p className="field-hint">Local demo accounts are stored on this computer.</p>
          ) : null}
          <Button type="submit" busy={isSubmitting} className="full-width">
            {registering ? "Create account" : "Sign in"}
          </Button>
          <p className="auth-switch">
            {registering ? "Already have an account?" : "New to Voyager?"}{" "}
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setRegistering(!registering);
                setError("");
              }}
            >
              {registering ? "Sign in" : "Create an account"}
            </button>
          </p>
        </form>
      )}
    </Modal>
  );
}
