export type RouteState = {
  status: "local" | "loading" | "ready" | "error" | "unavailable";
  message?: string;
};
