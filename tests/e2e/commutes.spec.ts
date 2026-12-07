import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";
import { dayCommutes, setTransferMode } from "../../src/lib/domain/commute";
import { rescheduleCommutes } from "../../src/lib/domain/commute-schedule";
import type { Itinerary, Plan } from "../../src/lib/domain/schema";

async function openDraft(page: Page, trip: Itinerary) {
  await page.addInitScript((value) => {
    if (!sessionStorage.getItem("voyager:draft:v1"))
      sessionStorage.setItem("voyager:draft:v1", JSON.stringify(value));
  }, trip);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: trip.title, exact: true })).toBeVisible();
}

async function chooseMode(page: Page, from: string, to: string, label: string) {
  const control = page.getByRole("combobox", {
    name: `Transport from ${from} to ${to}`,
    exact: true,
  });
  await control.click();
  await page.getByRole("option", { name: label, exact: true }).click();
  await expect(control).toContainText(label);
}

function tightTrip() {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.days[0].activities = trip.days[0].activities.slice(0, 3).map((activity, index) => ({
    ...activity,
    startTime: ["09:00", "09:46", "11:17"][index],
    hours: null,
    openingHours: null,
    keepPlaceAndTime: false,
  }));
  return trip;
}

test("segment modes immediately recalculate downstream visits and survive saving and reopening", async ({
  page,
  context,
}, testInfo) => {
  const trip = makeDemoTrip({
    ...defaultTripInput(),
    destination: "Tokyo, Japan",
    currency: "JPY",
    budget: 45000,
  })!;
  const [first, second, third] = trip.days[0].activities;
  third.startTime = "12:10";
  const originalStarts = trip.days[0].activities.map((activity) => activity.startTime);
  const durations = trip.days[0].activities.map((activity) => activity.duration);
  const transitDay = setTransferMode(trip.days[0], first.id, second.id, "transit");
  const afterTransit = rescheduleCommutes(
    transitDay,
    dayCommutes(transitDay, trip.input.transport),
  );
  const bicycleDay = setTransferMode(afterTransit, second.id, third.id, "bicycle");
  const afterBicycle = rescheduleCommutes(
    bicycleDay,
    dayCommutes(bicycleDay, trip.input.transport),
    1,
  );
  const starts = afterBicycle.activities.map((activity) => activity.startTime);
  const routeRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/routes") routeRequests.push(request.url());
  });
  await openDraft(page, trip);
  const initialRouteRequests = routeRequests.length;
  await chooseMode(page, first.name, second.name, "Public transit");
  expect(await page.locator(".timeline-item .activity-time").allTextContents()).toEqual(
    afterTransit.activities.map((activity) => activity.startTime),
  );
  const lunch = page
    .locator(".timeline-item")
    .filter({ has: page.getByRole("button", { name: "Asakusa lunch", exact: true }) });
  await expect(lunch.locator(".activity-time")).not.toHaveText("12:10");
  await chooseMode(page, second.name, third.name, "Bicycle");
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${first.name} to ${second.name}`,
      exact: true,
    }),
  ).toContainText("Public transit");
  expect(await page.locator(".timeline-item .activity-time").allTextContents()).toEqual(starts);
  expect(starts[0]).toBe(originalStarts[0]);
  expect(starts[1]).toBe(afterTransit.activities[1].startTime);
  await expect(
    page.getByRole("group", { name: `Travel from ${first.name} to ${second.name}`, exact: true }),
  ).toContainText("Rough public transit estimate");

  await page.getByRole("button", { name: "Save trip", exact: true }).click();
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  const username = `Commute_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Email", { exact: true }).fill(`${username}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Disposable-test-12345");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page).toHaveURL(/\/trips\//);
  const planId = new URL(page.url()).pathname.split("/").at(-1)!;
  const response = await context.request.get(`/api/plans/${planId}`);
  expect(response.ok()).toBe(true);
  const { plan } = (await response.json()) as { plan: Plan };
  expect(plan.days[0].transferModes).toEqual([
    { fromId: first.id, toId: second.id, mode: "transit" },
    { fromId: second.id, toId: third.id, mode: "bicycle" },
  ]);
  expect(plan.days[0].activities.map((activity) => activity.startTime)).toEqual(starts);
  expect(plan.days[0].activities.map((activity) => activity.duration)).toEqual(durations);
  await page.reload();
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${first.name} to ${second.name}`,
      exact: true,
    }),
  ).toContainText("Public transit");
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${second.name} to ${third.name}`,
      exact: true,
    }),
  ).toContainText("Bicycle");
  expect(await page.locator(".timeline-item .activity-time").allTextContents()).toEqual(starts);
  expect(routeRequests).toHaveLength(initialRouteRequests);

  await page.screenshot({ path: testInfo.outputPath("commutes-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(
    page.getByRole("group", { name: `Travel from ${first.name} to ${second.name}`, exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: testInfo.outputPath("commutes-phone.png"), fullPage: true });
});

test("reordering drops modes for broken adjacent pairs and retains an unchanged pair", async ({
  page,
}) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  const [first, second, third, fourth] = trip.days[0].activities;
  trip.days[0].activities.forEach((activity) => {
    activity.hours = null;
    activity.openingHours = null;
    activity.keepPlaceAndTime = false;
  });
  trip.days[0].transferModes = [
    { fromId: first.id, toId: second.id, mode: "transit" },
    { fromId: third.id, toId: fourth.id, mode: "bicycle" },
  ];
  const routeRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/routes") routeRequests.push(request.url());
  });
  await openDraft(page, trip);
  await page.getByRole("button", { name: `Options for ${first.name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Move down", exact: true }).click();
  await expect(page.locator(".timeline-item .activity-name").first()).toHaveText(second.name);
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${second.name} to ${first.name}`,
      exact: true,
    }),
  ).toContainText("Walk");
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${first.name} to ${third.name}`,
      exact: true,
    }),
  ).toContainText("Walk");
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${third.name} to ${fourth.name}`,
      exact: true,
    }),
  ).toContainText("Bicycle");
  const draft = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem("voyager:draft:v1")!) as Itinerary,
  );
  expect(draft.days[0].transferModes).toEqual([
    { fromId: third.id, toId: fourth.id, mode: "bicycle" },
  ]);
  expect(routeRequests).toEqual([]);
});

test("fitting travel times previews later starts, supports discard, and preserves visits and modes on save", async ({
  page,
  context,
}) => {
  const trip = tightTrip();
  const [first, second] = trip.days[0].activities;
  trip.days[0].transferModes = [{ fromId: first.id, toId: second.id, mode: "transit" }];
  const originalStarts = trip.days[0].activities.map((activity) => activity.startTime);
  const originalDurations = trip.days[0].activities.map((activity) => activity.duration);
  const username = `Fit_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const signup = await context.request.post("/api/auth", {
    data: { username, email: `${username}@example.test`, password: "Disposable-test-12345" },
  });
  expect(signup.ok()).toBe(true);
  await openDraft(page, trip);
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${first.name} to ${second.name}`,
      exact: true,
    }),
  ).toContainText("Public transit");
  expect(await page.locator(".timeline-item .activity-time").allTextContents()).toEqual(
    originalStarts,
  );

  await page.getByRole("button", { name: "Fit travel times", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review travel times", exact: true });
  await expect(review).toBeVisible();
  expect(await page.locator(".timeline-item .activity-time").allTextContents()).toEqual(
    originalStarts,
  );
  await review.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(review).toHaveCount(0);
  expect(await page.locator(".timeline-item .activity-time").allTextContents()).toEqual(
    originalStarts,
  );

  await page.getByRole("button", { name: "Fit travel times", exact: true }).click();
  await expect(review).toBeVisible();
  await review.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(review).toHaveCount(0);
  const fittedStarts = await page.locator(".timeline-item .activity-time").allTextContents();
  expect(fittedStarts[0]).toBe(originalStarts[0]);
  expect(fittedStarts[1] > originalStarts[1]).toBe(true);
  expect(fittedStarts[2] > originalStarts[2]).toBe(true);
  await expect(
    page.getByRole("combobox", {
      name: `Transport from ${first.name} to ${second.name}`,
      exact: true,
    }),
  ).toContainText("Public transit");

  await page.getByRole("button", { name: "Save trip", exact: true }).click();
  await expect(page).toHaveURL(/\/trips\//);
  const planId = new URL(page.url()).pathname.split("/").at(-1)!;
  const response = await context.request.get(`/api/plans/${planId}`);
  expect(response.ok()).toBe(true);
  const { plan } = (await response.json()) as { plan: Plan };
  expect(plan.days[0].activities.map((activity) => activity.startTime)).toEqual(fittedStarts);
  expect(plan.days[0].activities.map((activity) => activity.duration)).toEqual(originalDurations);
  expect(plan.days[0].transferModes).toEqual([
    { fromId: first.id, toId: second.id, mode: "transit" },
  ]);
});

test("an unreachable locked visit rejects a transport change and preserves its previous mode and schedule", async ({
  page,
}) => {
  const trip = tightTrip();
  const [first, second] = trip.days[0].activities;
  second.keepPlaceAndTime = true;
  const starts = trip.days[0].activities.map((activity) => activity.startTime);
  await openDraft(page, trip);
  const control = page.getByRole("combobox", {
    name: `Transport from ${first.name} to ${second.name}`,
    exact: true,
  });
  await control.click();
  await page.getByRole("option", { name: "Public transit", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "is locked at 09:46 and cannot be reached" }),
  ).toBeVisible();
  await expect(control).toContainText("Walk");
  await expect(page.getByRole("dialog", { name: "Review travel times", exact: true })).toHaveCount(
    0,
  );
  expect(await page.locator(".timeline-item .activity-time").allTextContents()).toEqual(starts);
});
