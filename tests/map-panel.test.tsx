// @vitest-environment jsdom
import { StrictMode, useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MapPanel } from "@/components/map-panel";
import { ApiError } from "@/lib/client/api";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { commuteSignature, dayCommutes } from "@/lib/domain/commute";
import type { Activity, RouteResult } from "@/lib/domain/schema";

const mocks = vi.hoisted(() => ({ calculate: vi.fn() }));
vi.mock("@/lib/client/commute-routes", () => ({ calculateCommuteRoute: mocks.calculate }));
vi.mock("@/components/providers", () => ({ useSession: () => ({ mode: "connected" }) }));
vi.mock("next/dynamic", () => ({
  default: () =>
    function ConnectedMapStub({ route }: { route: RouteResult | null }) {
      return <div data-testid="connected-map" data-route-source={route?.status} />;
    },
}));
vi.mock("@/components/ui", async (original) => ({
  ...(await original<typeof import("@/components/ui")>()),
  AppSelect: ({
    value,
    onChange,
    options,
    label,
    disabled,
  }: {
    value: string;
    onChange: (value: string) => void;
    options: { value: string; label: string }[];
    label: string;
    disabled?: boolean;
  }) => (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  const activities = trip.days[0].activities.slice(0, 3);
  return {
    activities,
    initialMode: "walk" as const,
    commutes: dayCommutes({ activities }, "walk"),
    editable: true,
    busy: false,
    selectedId: null,
    onTransportChange: vi.fn(),
    onSelect: vi.fn(),
    onRoute: vi.fn(),
  };
}
function roadRoute(activities: Activity[]): RouteResult {
  return {
    status: "live",
    path: activities.map((activity) => activity.location!),
    legs: activities.slice(0, -1).map((activity, index) => ({
      fromId: activity.id,
      toId: activities[index + 1].id,
      meters: 2000,
      minutes: 20,
    })),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  mocks.calculate.mockReset();
});
afterEach(cleanup);

describe("on-demand map route calculation", () => {
  it("publishes local estimates without querying and stays stable when the parent stores them", async () => {
    const props = fixture();
    function WorkspaceHarness() {
      const [reported, setReported] = useState<{
        route: RouteResult | null;
        signature: string;
      } | null>(null);
      const onRoute = useCallback((route: RouteResult | null, signature: string) => {
        props.onRoute(route, signature);
        setReported({ route, signature });
      }, []);
      return (
        <>
          <MapPanel {...props} onRoute={onRoute} />
          <output data-testid="reported">{reported?.route?.status}</output>
        </>
      );
    }
    render(
      <StrictMode>
        <WorkspaceHarness />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByTestId("reported").textContent).toBe("illustrative"));
    expect(mocks.calculate).not.toHaveBeenCalled();
    expect(props.onRoute.mock.calls.length).toBeLessThanOrEqual(2);
    expect(screen.getByText(/Travel totals exclude the extra 5-minute buffer/)).toBeTruthy();
  });

  it("recalculates local estimates when transport changes without calling the route service", () => {
    const props = fixture();
    const { rerender } = render(<MapPanel {...props} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Map travel mode" }), {
      target: { value: "transit" },
    });
    expect(props.onTransportChange).toHaveBeenCalledWith("transit");
    const commutes = dayCommutes({ activities: props.activities }, "transit");
    rerender(<MapPanel {...props} commutes={commutes} />);
    expect(mocks.calculate).not.toHaveBeenCalled();
    expect(props.onRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({
        status: "illustrative",
        legs: commutes.map((leg) => ({
          fromId: leg.fromId,
          toId: leg.toId,
          minutes: leg.minutes,
          meters: leg.meters,
        })),
      }),
      commuteSignature(props.activities, ["transit", "transit"]),
    );
  });

  it("only queries after an explicit click and publishes the calculated route", async () => {
    const props = fixture();
    const job = deferred<RouteResult>();
    mocks.calculate.mockReturnValue(job.promise);
    render(<MapPanel {...props} />);
    expect(mocks.calculate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Calculate road route" }));
    expect(mocks.calculate).toHaveBeenCalledOnce();
    expect(mocks.calculate.mock.calls[0].slice(0, 2)).toEqual([props.activities, props.commutes]);
    expect(screen.getByRole("status", { name: "Calculating route" })).toBeTruthy();
    const result = roadRoute(props.activities);
    await act(async () => job.resolve(result));
    expect(screen.getByTestId("connected-map").getAttribute("data-route-source")).toBe("live");
    expect(props.onRoute).toHaveBeenLastCalledWith(
      result,
      commuteSignature(props.activities, ["walk", "walk"]),
    );
    expect(screen.getByText("40 min travel")).toBeTruthy();
    expect(screen.getByText(/Google route estimate/)).toBeTruthy();
  });

  it("aborts a pending query and ignores its stale result after switching modes", async () => {
    const props = fixture();
    const job = deferred<RouteResult>();
    mocks.calculate.mockReturnValue(job.promise);
    const { rerender } = render(<MapPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Calculate road route" }));
    const signal = mocks.calculate.mock.calls[0][2] as AbortSignal;
    const commutes = dayCommutes({ activities: props.activities }, "bicycle");
    rerender(<MapPanel {...props} commutes={commutes} />);
    expect(signal.aborted).toBe(true);
    await act(async () => job.resolve(roadRoute(props.activities)));
    expect(screen.getByTestId("connected-map").getAttribute("data-route-source")).toBe(
      "illustrative",
    );
    expect(props.onRoute).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "illustrative" }),
      commuteSignature(props.activities, ["bicycle", "bicycle"]),
    );
    expect(mocks.calculate).toHaveBeenCalledOnce();
    expect(
      (screen.getByRole("button", { name: "Calculate road route" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("reuses a calculated result when returning to the same ordered places and modes", async () => {
    const props = fixture();
    const result = roadRoute(props.activities);
    mocks.calculate.mockResolvedValue(result);
    const { rerender } = render(<MapPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Calculate road route" }));
    await waitFor(() =>
      expect(screen.getByTestId("connected-map").getAttribute("data-route-source")).toBe("live"),
    );
    rerender(
      <MapPanel {...props} commutes={dayCommutes({ activities: props.activities }, "drive")} />,
    );
    expect(screen.getByTestId("connected-map").getAttribute("data-route-source")).toBe(
      "illustrative",
    );
    rerender(<MapPanel {...props} />);
    expect(screen.getByTestId("connected-map").getAttribute("data-route-source")).toBe("live");
    expect(mocks.calculate).toHaveBeenCalledOnce();
  });

  it("keeps local estimates after a query fails and allows an explicit retry", async () => {
    const props = fixture();
    mocks.calculate.mockRejectedValue(new ApiError("Road route is unavailable."));
    render(<MapPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Calculate road route" }));
    await screen.findByText("Road route is unavailable.");
    expect(screen.getByTestId("connected-map").getAttribute("data-route-source")).toBe(
      "illustrative",
    );
    expect(props.onRoute.mock.calls.every(([route]) => route.status === "illustrative")).toBe(true);
    mocks.calculate.mockResolvedValue(roadRoute(props.activities));
    fireEvent.click(screen.getByRole("button", { name: "Retry route" }));
    await waitFor(() =>
      expect(screen.getByTestId("connected-map").getAttribute("data-route-source")).toBe("live"),
    );
    expect(mocks.calculate).toHaveBeenCalledTimes(2);
  });

  it("does not offer road route calculation when a transfer lacks coordinates", () => {
    const props = fixture();
    const activities = props.activities.map((activity, index) =>
      index === 1 ? { ...activity, location: null } : activity,
    );
    render(
      <MapPanel
        {...props}
        activities={activities}
        commutes={dayCommutes({ activities }, "walk")}
      />,
    );
    expect(
      (screen.getByRole("button", { name: "Calculate road route" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      screen.getByText(/Travel estimates unavailable without verified coordinates/),
    ).toBeTruthy();
    expect(mocks.calculate).not.toHaveBeenCalled();
  });

  it("prevents read-only users from changing stored transport while allowing route inspection", () => {
    const props = fixture();
    render(<MapPanel {...props} editable={false} />);
    expect(
      (screen.getByRole("combobox", { name: "Map travel mode" }) as HTMLSelectElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Calculate road route" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(props.onTransportChange).not.toHaveBeenCalled();
  });

  it("aborts an active query when the map is closed", async () => {
    const props = fixture();
    const job = deferred<RouteResult>();
    mocks.calculate.mockReturnValue(job.promise);
    const { unmount } = render(<MapPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Calculate road route" }));
    const signal = mocks.calculate.mock.calls[0][2] as AbortSignal;
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => job.resolve(roadRoute(props.activities)));
    expect(props.onRoute.mock.calls.every(([route]) => route.status === "illustrative")).toBe(true);
  });
});
