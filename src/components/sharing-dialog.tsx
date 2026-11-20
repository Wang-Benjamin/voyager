"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Copy, Link2, Users, Check, X, ShieldCheck } from "lucide-react";
import { type Plan, usernameSchema, initial } from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { useNotify, useSession } from "./providers";
import { Modal, Field, Input, AppSelect, Button, ErrorNotice, ConfirmDialog } from "./ui";

export function SharingDialog({
  plan,
  onUpdated,
  onClose,
}: {
  plan: Plan;
  onUpdated: (plan: Plan) => void;
  onClose: () => void;
}) {
  const notify = useNotify();
  const session = useSession();
  const [username, setUsername] = useState("");
  const [role, setRole] = useState("viewer");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [activeLinks, setActiveLinks] = useState(0);
  const [confirm, setConfirm] = useState<
    { kind: "links" } | { kind: "member"; username: string; uid: string } | null
  >(null);
  const mutation = useRef<{ key: string; id: string } | null>(null);
  const loadLinks = useCallback(async () => {
    try {
      const result = await api<{ links: { revoked: boolean; expiresAt: number }[] }>(
        `plans/${plan.id}/links`,
      );
      setActiveLinks(
        result.links.filter((item) => !item.revoked && item.expiresAt > Date.now()).length,
      );
    } catch (error) {
      setError(readableError(error));
    }
  }, [plan.id]);
  useEffect(() => {
    void loadLinks();
  }, [loadLinks]);
  async function access(name: string, nextRole: "viewer" | "editor" | "remove", memberId?: string) {
    const parsed = usernameSchema.safeParse(name);
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    setBusy(true);
    setError("");
    const key = `${plan.id}:${plan.revision}:${memberId ?? name}:${nextRole}`;
    if (mutation.current?.key !== key) mutation.current = { key, id: crypto.randomUUID() };
    try {
      const result = await api<{ plan: Plan }>(`plans/${plan.id}/access`, {
        method: "PATCH",
        body: {
          ...(memberId ? { memberId } : { username: name }),
          role: nextRole,
          expectedRevision: plan.revision,
          mutationId: mutation.current.id,
        },
      });
      onUpdated(result.plan);
      setUsername("");
      setConfirm(null);
      mutation.current = null;
      notify(nextRole === "remove" ? "Access removed." : "Trip access updated.");
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(false);
    }
  }
  async function createLink() {
    setBusy(true);
    setError("");
    try {
      const result = await api<{ token: string }>(`plans/${plan.id}/links`, {
        method: "POST",
        body: {},
      });
      setLink(`${window.location.origin}/share#${result.token}`);
      setCopied(false);
      await loadLinks();
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      notify("View-only link copied.");
    } catch {
      setError("Couldn't copy automatically. Select the link below and copy it manually.");
    }
  }
  async function revokeLinks() {
    setBusy(true);
    setError("");
    try {
      await api(`plans/${plan.id}/links`, { method: "DELETE", body: { all: true } });
      setLink("");
      setConfirm(null);
      const result = await api<{ plan: Plan }>(`plans/${plan.id}`);
      onUpdated(result.plan);
      await loadLinks();
      notify("All view-only links revoked.");
    } catch (error) {
      setError(readableError(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Modal
        title="Good trips are better together"
        description={plan.title}
        onClose={onClose}
        busy={busy}
      >
        {error ? <ErrorNotice message={error} /> : null}
        <section className="share-section">
          <h3>
            <Users size={18} />
            Invite a travel companion
          </h3>
          <form
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void access(username, role as "viewer" | "editor");
            }}
          >
            <div className="invite-fields">
              <Field id="invite-username" label="Their username">
                <Input
                  id="invite-username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  placeholder="Registered username"
                  autoComplete="off"
                />
              </Field>
              <Field id="invite-role" label="Permission">
                <AppSelect
                  id="invite-role"
                  label="Collaborator permission"
                  value={role}
                  onChange={setRole}
                  options={[
                    { value: "viewer", label: "Can view" },
                    { value: "editor", label: "Can edit" },
                  ]}
                />
              </Field>
            </div>
            <p className="field-hint">
              {role === "editor"
                ? "Editors can change activities and the itinerary. Sharing stays under your control."
                : "Viewers can open the trip and see updates."}
            </p>
            <Button type="submit" variant="secondary" busy={busy} disabled={!username.trim()}>
              Invite {role}
            </Button>
          </form>
        </section>
        <section className="share-section">
          <h3>People with access</h3>
          <ul className="members-list">
            {Object.values(plan.members).map((member) => (
              <li key={member.uid}>
                <span className="avatar avatar-small">
                  {initial(
                    member.uid === session.profile?.uid
                      ? session.profile.username
                      : member.username,
                  )}
                </span>
                <span className="member-name">
                  {member.uid === session.profile?.uid ? session.profile.username : member.username}
                  {member.role === "owner" ? <small>Owner</small> : null}
                </span>
                {member.role === "owner" ? (
                  <ShieldCheck size={18} className="muted" />
                ) : (
                  <>
                    <AppSelect
                      value={member.role}
                      label={`Permission for ${member.username}`}
                      disabled={busy}
                      onChange={(value) =>
                        void access(member.username, value as "viewer" | "editor", member.uid)
                      }
                      options={[
                        { value: "viewer", label: "Viewer" },
                        { value: "editor", label: "Editor" },
                      ]}
                    />
                    <button
                      className="icon-button"
                      type="button"
                      aria-label={`Remove access for ${member.username}`}
                      onClick={() =>
                        setConfirm({ kind: "member", username: member.username, uid: member.uid })
                      }
                      disabled={busy}
                    >
                      <X size={17} />
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
        <section className="share-section share-link-section">
          <h3>
            <Link2 size={18} />
            Share a view-only link
          </h3>
          <p>
            Anyone with the link can view this trip for 7 days. Private planning notes are excluded.
          </p>
          {link ? (
            <div className="copy-link">
              <Input
                aria-label="View-only sharing link"
                value={link}
                readOnly
                onFocus={(event) => event.target.select()}
              />
              <Button variant="secondary" onClick={() => void copy()}>
                {copied ? <Check size={17} /> : <Copy size={17} />}
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
          ) : (
            <Button variant="secondary" onClick={() => void createLink()} busy={busy}>
              <Link2 size={16} />
              Create view-only link
            </Button>
          )}
          {activeLinks ? (
            <div className="active-links">
              <span>
                {activeLinks} active {activeLinks === 1 ? "link" : "links"}
              </span>
              <button
                type="button"
                className="text-button danger-text"
                onClick={() => setConfirm({ kind: "links" })}
                disabled={busy}
              >
                Revoke all links
              </button>
            </div>
          ) : null}
        </section>
      </Modal>
      {confirm ? (
        <ConfirmDialog
          title={
            confirm.kind === "links"
              ? "Revoke all view-only links?"
              : `Remove ${confirm.username}'s access?`
          }
          description={
            confirm.kind === "links"
              ? "Existing links will stop opening this trip. Invited collaborators keep their access."
              : "They will no longer be able to open this trip through their account."
          }
          action="Revoke access"
          onClose={() => setConfirm(null)}
          onConfirm={() =>
            void (confirm.kind === "links"
              ? revokeLinks()
              : access(confirm.username, "remove", confirm.uid))
          }
          busy={busy}
          error={error}
        />
      ) : null}
    </>
  );
}
