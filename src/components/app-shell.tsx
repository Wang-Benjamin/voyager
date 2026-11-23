"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import { Compass, Plus, Map, ChevronDown, UserRound, LogOut } from "lucide-react";
import { initial } from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { useSession, useNotify } from "./providers";
import { Button, ErrorNotice } from "./ui";
import { AuthDialog } from "./auth-dialog";

export function AppShell({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const path = usePathname();
  const notify = useNotify();
  const [authOpen, setAuthOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  async function signOut() {
    setSigningOut(true);
    try {
      if (session.mode === "connected") {
        const [{ firebaseAuth }, auth] = await Promise.all([
          import("@/lib/client/firebase"),
          import("firebase/auth"),
        ]);
        await auth.signOut(firebaseAuth());
      }
      await api("logout", { method: "POST", body: {} });
      sessionStorage.removeItem("voyager:draft:v1");
      sessionStorage.removeItem("voyager:pending:v1");
      // Clear private itinerary state from client memory after sign-out.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      window.location.assign("/");
    } catch (error) {
      notify(readableError(error), "error");
      setSigningOut(false);
    }
  }
  return (
    <>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <header className="app-header">
        <div className="header-inner">
          <Link href="/" className="brand" aria-label="Voyager home">
            <Compass size={31} strokeWidth={1.8} />
            <span>Voyager</span>
          </Link>
          <nav aria-label="Main navigation">
            <Link
              href="/trips"
              aria-label="My trips"
              className={`nav-link ${path === "/trips" ? "active" : ""}`}
            >
              <Map size={18} />
              <span>My trips</span>
            </Link>
            <Link href="/?new=1" aria-label="New trip" className="nav-link">
              <Plus size={19} />
              <span>New trip</span>
            </Link>
          </nav>
          <div className="header-account">
            {session.mode === "demo" ? <span className="demo-label">Local demo</span> : null}
            {session.profile ? (
              <Dropdown.Root>
                <Dropdown.Trigger
                  className="account-trigger"
                  aria-label={`Account: ${session.profile.username}`}
                >
                  <span className="avatar">{initial(session.profile.username)}</span>
                  <ChevronDown size={15} />
                </Dropdown.Trigger>
                <Dropdown.Portal>
                  <Dropdown.Content className="dropdown-content" align="end" sideOffset={10}>
                    <div className="dropdown-heading">{session.profile.username}</div>
                    <Dropdown.Item asChild>
                      <Link className="dropdown-item" href="/account">
                        <UserRound size={16} />
                        Your account
                      </Link>
                    </Dropdown.Item>
                    <Dropdown.Separator className="dropdown-separator" />
                    <Dropdown.Item
                      className="dropdown-item"
                      onSelect={() => void signOut()}
                      disabled={signingOut}
                    >
                      <LogOut size={16} />
                      Sign out
                    </Dropdown.Item>
                  </Dropdown.Content>
                </Dropdown.Portal>
              </Dropdown.Root>
            ) : (
              <Button
                variant="secondary"
                onClick={() => setAuthOpen(true)}
                disabled={session.loading}
              >
                Sign in
              </Button>
            )}
          </div>
        </div>
      </header>
      {session.error ? (
        <div className="shell-error">
          <ErrorNotice
            message={session.error}
            action="Try again"
            onAction={() => void session.refresh().catch(() => {})}
          />
        </div>
      ) : null}
      <main id="main" className="app-main" tabIndex={-1}>
        {children}
      </main>
      <footer className="app-footer">
        <div className="footer-links">
          <span>Voyager</span>
          <Link href="/privacy">Privacy</Link>
          <Link href="/terms">Service terms</Link>
        </div>
        <span>Check estimates and opening hours before you go.</span>
      </footer>
      {authOpen ? <AuthDialog onClose={() => setAuthOpen(false)} /> : null}
    </>
  );
}
