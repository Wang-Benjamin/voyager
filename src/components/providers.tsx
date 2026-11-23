"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check, X, AlertCircle } from "lucide-react";
import { type Profile } from "@/lib/domain/schema";
import { api, ApiError, readableError } from "@/lib/client/api";

type SessionState = {
  profile: Profile | null;
  loading: boolean;
  error: string;
  needsProfile: boolean;
  mode: "demo" | "connected";
  refresh: () => Promise<void>;
};
const SessionContext = createContext<SessionState | null>(null);
const NotificationContext = createContext<
  (message: string, tone?: "success" | "error" | "info") => void
>(() => {});
export function useSession() {
  const context = useContext(SessionContext);
  if (!context) throw new Error("Session provider is missing");
  return context;
}
export function useNotify() {
  return useContext(NotificationContext);
}
export function Providers({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Omit<SessionState, "refresh">>({
    profile: null,
    loading: true,
    error: "",
    needsProfile: false,
    mode: process.env.NEXT_PUBLIC_APP_MODE === "connected" ? "connected" : "demo",
  });
  const [notification, setNotification] = useState<{
    message: string;
    tone: "success" | "error" | "info";
  } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const result = await api<{
        profile: Profile | null;
        needsProfile: boolean;
        mode: "demo" | "connected";
      }>("session");
      if (request === sequence.current) setState({ ...result, loading: false, error: "" });
    } catch (error) {
      if (request === sequence.current)
        setState((previous) => ({
          ...previous,
          ...(error instanceof ApiError && error.status === 401
            ? { profile: null, needsProfile: false }
            : {}),
          loading: false,
          error: readableError(error),
        }));
      throw error;
    }
  }, []);
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let active = true;
    if (process.env.NEXT_PUBLIC_APP_MODE === "connected") {
      void Promise.all([import("@/lib/client/firebase"), import("firebase/auth")])
        .then(([client, auth]) => {
          if (active)
            unsubscribe = auth.onIdTokenChanged(client.firebaseAuth(), () => {
              void refresh().catch(() => {});
            });
        })
        .catch((error) => {
          if (active)
            setState((previous) => ({ ...previous, loading: false, error: readableError(error) }));
        });
    } else void refresh().catch(() => {});
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [refresh]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const notify = useCallback((message: string, tone: "success" | "error" | "info" = "success") => {
    if (timer.current) clearTimeout(timer.current);
    setNotification({ message, tone });
    timer.current = setTimeout(() => setNotification(null), 5500);
  }, []);
  return (
    <SessionContext.Provider value={{ ...state, refresh }}>
      <NotificationContext.Provider value={notify}>
        {children}
        <div className="notification-region" aria-live="polite" aria-atomic="true">
          {notification ? (
            <div className={`notification notification-${notification.tone}`}>
              {notification.tone === "error" ? <AlertCircle size={19} /> : <Check size={19} />}
              <span>{notification.message}</span>
              <button
                type="button"
                className="icon-button"
                aria-label="Dismiss notification"
                onClick={() => setNotification(null)}
              >
                <X size={17} />
              </button>
            </div>
          ) : null}
        </div>
      </NotificationContext.Provider>
    </SessionContext.Provider>
  );
}
