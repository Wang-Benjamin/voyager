// @vitest-environment jsdom
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ConnectedMap } from "@/components/connected-map";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import type { RouteResult } from "@/lib/domain/schema";

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  useMap: vi.fn(),
  marker: vi.fn(),
  fitBounds: vi.fn(),
  extend: vi.fn(),
  polyline: vi.fn(),
  setMap: vi.fn(),
  markerThrows: false,
  tilesLoaded: undefined as (() => void) | undefined,
}));
vi.mock("@/lib/client/api", async (original) => ({
  ...(await original<typeof import("@/lib/client/api")>()),
  api: mocks.api,
}));
vi.mock("@vis.gl/react-google-maps", () => ({
  APIProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Map: ({ children, onTilesLoaded }: { children: ReactNode; onTilesLoaded?: () => void }) => {
    mocks.tilesLoaded = onTilesLoaded;
    return (
      <div role="region" aria-label="Google map canvas">
        {children}
      </div>
    );
  },
  AdvancedMarker: ({
    children,
    title,
    onClick,
  }: {
    children: ReactNode;
    title: string;
    onClick?: () => void;
  }) => {
    mocks.marker(title);
    if (mocks.markerThrows) throw new Error("Marker cannot attach to the map");
    return (
      <button type="button" aria-label={`Marker ${title}`} onClick={onClick}>
        {children}
      </button>
    );
  },
  useMap: mocks.useMap,
}));

const activities = makeDemoTrip(defaultTripInput())!.days[0].activities.slice(0, 2);
const route: RouteResult = {
  status: "live",
  path: activities.map((activity) => activity.location!),
  legs: [{ fromId: activities[0].id, toId: activities[1].id, meters: 800, minutes: 12 }],
};
const originalAuthFailure = window.gm_authFailure;

beforeEach(() => {
  mocks.api
    .mockReset()
    .mockImplementation((path) =>
      Promise.resolve(
        path === "config" ? { mapsKey: "test-browser-key", mapId: "test-map-id" } : { ok: true },
      ),
    );
  mocks.useMap.mockReset().mockReturnValue({ fitBounds: mocks.fitBounds });
  for (const mock of [mocks.marker, mocks.fitBounds, mocks.extend, mocks.polyline, mocks.setMap])
    mock.mockReset();
  mocks.markerThrows = false;
  mocks.tilesLoaded = undefined;
  window.gm_authFailure = undefined;
  vi.stubGlobal("google", {
    maps: {
      LatLngBounds: class {
        extend(location: unknown) {
          mocks.extend(location);
        }
      },
      Polyline: class {
        constructor(options: unknown) {
          mocks.polyline(options);
        }
        setMap(map: unknown) {
          mocks.setMap(map);
        }
      },
    },
  });
});
afterEach(() => {
  cleanup();
  window.gm_authFailure = originalAuthFailure;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function workspace() {
  const onSelect = vi.fn();
  const onEdit = vi.fn();
  const view = render(
    <>
      <button type="button" onClick={onEdit}>
        Keep editing itinerary
      </button>
      <ConnectedMap activities={activities} route={route} selectedId={null} onSelect={onSelect} />
    </>,
  );
  return { ...view, onSelect, onEdit };
}

describe("connected map isolation", () => {
  it("handles Google authorization failure without mounting markers or disabling the itinerary", async () => {
    const previous = vi.fn();
    window.gm_authFailure = previous;
    const { onEdit, unmount } = workspace();
    await screen.findByRole("region", { name: "Google map canvas" });
    const lateTilesLoaded = mocks.tilesLoaded!;
    expect(mocks.marker).not.toHaveBeenCalled();
    expect(mocks.useMap).not.toHaveBeenCalled();
    act(() => window.gm_authFailure?.());
    expect(screen.getByRole("alert").textContent).toContain(
      "Google Maps couldn't authorize this website",
    );
    expect(previous).toHaveBeenCalledOnce();
    act(() => lateTilesLoaded());
    expect(mocks.marker).not.toHaveBeenCalled();
    expect(mocks.fitBounds).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing itinerary" }));
    expect(onEdit).toHaveBeenCalledOnce();
    unmount();
    expect(window.gm_authFailure).toBe(previous);
  });

  it("mounts markers and geometry only after tiles load and keeps marker selection working", async () => {
    const { onSelect, unmount } = workspace();
    await screen.findByRole("region", { name: "Google map canvas" });
    expect(mocks.marker).not.toHaveBeenCalled();
    expect(mocks.useMap).not.toHaveBeenCalled();
    act(() => mocks.tilesLoaded?.());
    expect(screen.getAllByRole("button", { name: /^Marker / })).toHaveLength(2);
    expect(mocks.extend).toHaveBeenCalledTimes(activities.length);
    expect(mocks.fitBounds).toHaveBeenCalledWith(expect.any(Object), 70);
    expect(mocks.polyline).toHaveBeenCalledWith(
      expect.objectContaining({ path: route.path, strokeOpacity: 0.9 }),
    );
    fireEvent.click(screen.getByRole("button", { name: `Marker ${activities[0].name}` }));
    expect(onSelect).toHaveBeenCalledWith(activities[0]);
    expect(mocks.api.mock.calls.map(([path]) => path)).toEqual(["config", "maps/authorize"]);
    unmount();
    expect(mocks.setMap).toHaveBeenCalledWith(null);
    expect(window.gm_authFailure).toBeUndefined();
  });

  it("contains a marker render failure inside the map and leaves sibling controls usable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { onEdit } = workspace();
    await screen.findByRole("region", { name: "Google map canvas" });
    mocks.markerThrows = true;
    act(() => mocks.tilesLoaded?.());
    expect(screen.getByRole("alert").textContent).toContain(
      "The map couldn't load. Your itinerary is still available.",
    );
    expect(screen.queryByRole("region", { name: "Google map canvas" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing itinerary" }));
    expect(onEdit).toHaveBeenCalledOnce();
  });

  it("aborts map setup on unmount without overwriting a newer authorization hook", () => {
    mocks.api.mockReturnValue(new Promise(() => {}));
    const { unmount } = workspace();
    const signal = mocks.api.mock.calls[0][1].signal as AbortSignal;
    const newer = vi.fn();
    window.gm_authFailure = newer;
    unmount();
    expect(signal.aborted).toBe(true);
    expect(window.gm_authFailure).toBe(newer);
    expect(mocks.marker).not.toHaveBeenCalled();
  });
});
