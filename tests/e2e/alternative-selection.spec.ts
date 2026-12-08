import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";
import type { ActivityAlternative, Itinerary, Plan } from "../../src/lib/domain/schema";

function parkTrip(): Itinerary {
  const trip = makeDemoTrip({
    ...defaultTripInput(),
    destination: "Tokyo, Japan",
    currency: "JPY",
  })!;
  const day = trip.days[0];
  day.activities = day.activities.slice(0, 3).map((activity, index) => ({
    ...activity,
    startTime: ["09:00", "10:30", "12:00"][index],
    duration: 60,
    hours: null,
    openingHours: null,
    location: { lat: 35.67 + index * 0.001, lng: 139.69 },
    keepPlaceAndTime: index === 2,
  }));
  const target = day.activities[0];
  target.name = "Yoyogi Park";
  target.category = "nature";
  target.placeId = "original-park";
  target.googlePlaceId = null;
  const { id, startTime, duration, alternatives, keepPlaceAndTime, ...place } = target;
  void id;
  void startTime;
  void duration;
  void alternatives;
  void keepPlaceAndTime;
  const option = (placeId: string, name: string, lat: number): ActivityAlternative => ({
    ...place,
    placeId,
    name,
    location: { lat, lng: 139.69 },
    cost: 900,
    costRange: null,
    priceLevel: null,
    costStatus: "estimated",
    recommendationReason: "Another nearby park for this visit.",
  });
  target.alternatives = [
    option("new-park", "Shinjuku Gyoen", 35.6705),
    option("another-park", "Meiji Jingu gardens", 35.6708),
    option(day.activities[1].placeId!, day.activities[1].name, 35.671),
  ];
  return trip;
}

async function openDraft(page: Page, trip: Itinerary) {
  await page.addInitScript((value) => {
    if (!sessionStorage.getItem("voyager:draft:v1"))
      sessionStorage.setItem("voyager:draft:v1", JSON.stringify(value));
  }, trip);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: trip.title, exact: true })).toBeVisible();
}
async function openPicker(page: Page, name: string) {
  await page.getByRole("button", { name: `Options for ${name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Find an alternative", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Choose an alternative", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("choosing a saved park replaces exactly one activity without an AI revision and persists", async ({
  page,
  context,
}, testInfo) => {
  const trip = parkTrip();
  const before = structuredClone(trip.days[0]);
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/planner/revise") || request.url().endsWith("/api/routes"))
      requests.push(request.url());
  });
  const username = `Picker_${randomUUID().replaceAll("-", "").slice(0, 9)}`;
  const signup = await context.request.post("/api/auth", {
    headers: { "X-Forwarded-For": "198.51.100.83" },
    data: { username, email: `${username}@example.test`, password: "Disposable-test-12345" },
  });
  expect(signup.ok()).toBe(true);
  await openDraft(page, trip);
  let dialog = await openPicker(page, "Yoyogi Park");
  await expect(dialog.getByRole("radio")).toHaveCount(3);
  await expect(
    dialog.getByRole("button", { name: "Apply replacement", exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("radio", { name: new RegExp(before.activities[1].name) }),
  ).toBeDisabled();
  await dialog.getByRole("radio", { name: /Shinjuku Gyoen/ }).check();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Yoyogi Park", exact: true })).toBeVisible();

  dialog = await openPicker(page, "Yoyogi Park");
  await dialog.getByRole("radio", { name: /Shinjuku Gyoen/ }).check();
  await dialog.getByRole("button", { name: "Apply replacement", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Shinjuku Gyoen", exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Yoyogi Park", exact: true })).toHaveCount(0);
  expect(requests).toEqual([]);
  await page.getByRole("button", { name: "Save trip", exact: true }).click();
  await expect(page).toHaveURL(/\/trips\//);
  const planId = new URL(page.url()).pathname.split("/").at(-1)!;
  const response = await context.request.get(`/api/plans/${planId}`);
  const { plan } = (await response.json()) as { plan: Plan };
  const after = plan.days[0];
  expect(after.activities.map((activity) => activity.id)).toEqual(
    before.activities.map((activity) => activity.id),
  );
  expect(after.activities[0]).toMatchObject({
    name: "Shinjuku Gyoen",
    placeId: "new-park",
    duration: 60,
    startTime: "09:00",
    cost: 900,
  });
  expect(after.activities.slice(1)).toEqual(before.activities.slice(1));
  expect(
    after.activities[0].alternatives?.some((option) => option.placeId === "original-park"),
  ).toBe(true);
  await page.reload();
  await expect(page.getByRole("button", { name: "Shinjuku Gyoen", exact: true })).toHaveCount(1);
  await page.setViewportSize({ width: 375, height: 812 });
  dialog = await openPicker(page, "Shinjuku Gyoen");
  await dialog.getByRole("radio", { name: /Yoyogi Park/ }).check();
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("alternative-picker-phone.png") });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(requests).toEqual([]);
});

test("older trips without saved alternatives show an empty picker without calling AI", async ({
  page,
}) => {
  const trip = parkTrip();
  delete trip.days[0].activities[0].alternatives;
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/planner/revise")) requests.push(request.url());
  });
  await openDraft(page, trip);
  const dialog = await openPicker(page, "Yoyogi Park");
  await expect(dialog.getByText(/No saved alternatives/)).toBeVisible();
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  expect(requests).toEqual([]);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Yoyogi Park", exact: true })).toBeVisible();
});
