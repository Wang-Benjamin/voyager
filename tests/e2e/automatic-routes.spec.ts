import { test, expect, type Page } from "@playwright/test";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";
import type { Itinerary } from "../../src/lib/domain/schema";

async function connectedDraft(page: Page, trip: Itinerary) {
  await page.route("**/api/session", (route) =>
    route.fulfill({ json: { mode: "connected", profile: null, needsProfile: false } }),
  );
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { mode: "connected", mapsKey: null, mapId: null } }),
  );
  await page.addInitScript((value) => {
    if (!sessionStorage.getItem("voyager:draft:v1"))
      sessionStorage.setItem("voyager:draft:v1", JSON.stringify(value));
  }, trip);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: trip.title, exact: true })).toBeVisible();
}

type RouteInput = {
  activities: { id: string; location: { lat: number; lng: number } }[];
  mode: string;
};
function googleResult(input: RouteInput) {
  return {
    status: "live",
    path: input.activities.map((activity) => activity.location),
    legs: input.activities.slice(0, -1).map((activity, index) => ({
      fromId: activity.id,
      toId: input.activities[index + 1].id,
      meters: input.mode === "drive" ? 2500 : 1400,
      minutes: input.mode === "drive" ? 9 : 17,
    })),
  };
}

test("connected trips automatically show Google travel times on the left and reuse visited routes", async ({
  page,
}) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.days.forEach((day) => {
    day.activities = day.activities.slice(0, 3);
  });
  const [first, second] = trip.days[0].activities;
  const calls: RouteInput[] = [];
  const writes: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let hold = true;
  await page.route("**/api/routes", async (route) => {
    const input = route.request().postDataJSON() as RouteInput;
    calls.push(input);
    if (hold) await held;
    await route.fulfill({ json: googleResult(input) });
  });
  page.on("request", (request) => {
    if (request.url().includes("/api/plans") && ["POST", "PATCH"].includes(request.method()))
      writes.push(request.url());
  });
  await connectedDraft(page, trip);
  const transfer = page.getByRole("group", {
    name: `Travel from ${first.name} to ${second.name}`,
    exact: true,
  });
  await expect(transfer.getByText(/Calculating Google Maps travel time/)).toBeVisible();
  await expect(transfer.getByText(/^Estimated /)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Calculate road route", exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "Fit travel times", exact: true })).toBeDisabled();
  await expect.poll(() => calls.length).toBe(1);
  hold = false;
  release();
  await expect(
    transfer.getByText("Google Maps route estimate 1.4 km · 17 min travel"),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Fit travel times", exact: true })).toBeEnabled();
  const displayed = (await page.evaluate(() =>
    JSON.parse(sessionStorage.getItem("voyager:draft:v1")!),
  )) as Itinerary;
  expect(displayed.revision).toBe(trip.revision);
  expect(displayed.days[0].activities.map((activity) => activity.startTime)).toEqual(
    trip.days[0].activities.map((activity) => activity.startTime),
  );
  expect(writes).toEqual([]);

  await transfer.getByRole("combobox").click();
  await page.getByRole("option", { name: "Drive", exact: true }).click();
  await expect(
    transfer.getByText("Google Maps route estimate 2.5 km · 9 min travel"),
  ).toBeVisible();
  await expect.poll(() => calls.length).toBe(3);
  await page.getByRole("button", { name: /^Day 2\b/ }).click();
  await expect(
    page.getByText("Google Maps route estimate 1.4 km · 17 min travel").first(),
  ).toBeVisible();
  await expect.poll(() => calls.length).toBe(4);
  await page.getByRole("button", { name: /^Day 1\b/ }).click();
  await expect(
    transfer.getByText("Google Maps route estimate 2.5 km · 9 min travel"),
  ).toBeVisible();
  await page.waitForTimeout(400);
  expect(calls).toHaveLength(4);
});

test("automatic route failures hide local numbers until an explicit retry succeeds", async ({
  page,
}) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.days[0].activities = trip.days[0].activities.slice(0, 2);
  let calls = 0;
  await page.route("**/api/routes", async (route) => {
    calls++;
    if (calls === 1)
      return route.fulfill({
        status: 502,
        json: {
          error: {
            code: "ROUTE_UNAVAILABLE",
            message: "Google route temporarily unavailable.",
            retryable: true,
          },
        },
      });
    return route.fulfill({ json: googleResult(route.request().postDataJSON()) });
  });
  await connectedDraft(page, trip);
  const [first, second] = trip.days[0].activities;
  const transfer = page.getByRole("group", {
    name: `Travel from ${first.name} to ${second.name}`,
    exact: true,
  });
  await expect(transfer.getByText("Google Maps travel time unavailable.")).toBeVisible();
  await expect(transfer.getByText(/^Estimated /)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Fit travel times", exact: true })).toBeDisabled();
  await page.waitForTimeout(400);
  expect(calls).toBe(1);
  await page.getByRole("button", { name: "Retry route", exact: true }).click();
  await expect(
    transfer.getByText("Google Maps route estimate 1.4 km · 17 min travel"),
  ).toBeVisible();
  expect(calls).toBe(2);
});
