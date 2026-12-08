import { test as base, expect, type Page, type BrowserContext } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { randomUUID } from "node:crypto";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";
import { clock, localDate, minutes, toItinerary } from "../../src/lib/domain/itinerary";
import { dateAfter, localToday } from "../../src/lib/domain/planning";
import { type Itinerary, type Plan } from "../../src/lib/domain/schema";

const test = base.extend({
  extraHTTPHeaders: async ({ extraHTTPHeaders }, provideHeaders) => {
    // Keep independent tests from sharing localhost's per-IP authentication allowance.
    // All browser contexts within one test still share the same simulated client IP.
    const address = randomUUID().replaceAll("-", "").match(/.{4}/g)!.slice(0, 6).join(":");
    await provideHeaders({ ...extraHTTPHeaders, "X-Forwarded-For": `2001:db8:${address}` });
  },
});

const unique = () => `Traveler_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
async function register(context: BrowserContext, username = unique()) {
  const response = await context.request.post("/api/auth", {
    data: { username, email: `${username}@example.test`, password: "Disposable-test-12345" },
  });
  await expect(response, "Demo registration should succeed").toBeOK();
  return (await response.json()).profile as { uid: string; username: string };
}
async function saveFixture(context: BrowserContext, title?: string) {
  const itinerary = makeDemoTrip(defaultTripInput())!;
  if (title) itinerary.title = title;
  const response = await context.request.post("/api/plans", {
    data: { itinerary, mutationId: randomUUID() },
  });
  await expect(response).toBeOK();
  return (await response.json()).plan as Plan;
}
async function fillTrip(page: Page) {
  const earliest = dateAfter(localToday(), 7);
  const weekday = new Date(`${earliest}T12:00:00Z`).getUTCDay();
  const start = dateAfter(earliest, (8 - weekday) % 7);
  await page.getByLabel("Destination", { exact: true }).fill("Lisbon, Portugal");
  await page.getByLabel("Start date", { exact: true }).fill(start);
  await page.getByLabel("End date", { exact: true }).fill(dateAfter(start, 2));
}
async function sample(page: Page, currency?: Itinerary["input"]["currency"]) {
  await page.goto("/");
  await fillTrip(page);
  if (currency) {
    await page.getByRole("combobox", { name: "Currency", exact: true }).click();
    await page.getByRole("option", { name: currency, exact: true }).click();
  }
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Lisbon, at your pace", exact: true }),
  ).toBeVisible();
}
test("planner validation preserves input and offers a usable sample", async ({ page }) => {
  const external: string[] = [];
  page.on("request", (request) => {
    if (!new URL(request.url()).hostname.match(/^(127\.0\.0\.1|localhost)$/))
      external.push(request.url());
  });
  await page.goto("/");
  await page.getByLabel("Destination", { exact: true }).fill("");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(page.getByText("Enter a destination.", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Budget", { exact: true })).toHaveValue("450");
  await fillTrip(page);
  await page.getByLabel("Destination", { exact: true }).fill("Unknown sample city");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "local sample supports" })).toBeVisible();
  await page.getByLabel("Destination", { exact: true }).fill("Lisbon, Portugal");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Lisbon, at your pace", exact: true }),
  ).toBeVisible();
  expect(external).toEqual([]);
});
test("city suggestions support keyboard selection, clearing, and failure recovery", async ({
  page,
}) => {
  await page.goto("/");
  const city = page.getByRole("combobox", { name: "Destination", exact: true });
  await expect(city).toHaveValue("");
  await city.fill("Lis");
  await expect(page.getByRole("option", { name: "Lisbon, Portugal", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
      .violations,
  ).toEqual([]);
  await city.press("ArrowDown");
  await city.press("Enter");
  await expect(city).toHaveValue("Lisbon, Portugal");
  await expect(city).toBeFocused();
  await page.getByRole("button", { name: "Clear destination", exact: true }).click();
  await expect(city).toHaveValue("");
  await expect(city).toBeFocused();
  await page.route("**/api/destinations?*", (route) => route.abort());
  await city.fill("Paris");
  await expect(
    page.getByRole("status").filter({ hasText: "Suggestions are unavailable" }),
  ).toBeVisible();
  await expect(city).toHaveValue("Paris");
});
test("late city responses never replace newer suggestions", async ({ page }) => {
  let release!: () => void;
  let started!: () => void;
  let completed!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const firstComplete = new Promise<void>((resolve) => {
    completed = resolve;
  });
  await page.route("**/api/destinations?*", async (route) => {
    if (new URL(route.request().url()).searchParams.get("q") === "Li") {
      started();
      await hold;
      try {
        await route.fulfill({
          json: { suggestions: [{ id: "lisbon", label: "Lisbon, Portugal" }] },
        });
      } catch {
      } finally {
        completed();
      }
    } else await route.fulfill({ json: { suggestions: [{ id: "tokyo", label: "Tokyo, Japan" }] } });
  });
  await page.goto("/");
  const city = page.getByRole("combobox", { name: "Destination", exact: true });
  await city.fill("Li");
  await firstStarted;
  await city.fill("Tok");
  await expect(page.getByRole("option", { name: "Tokyo, Japan", exact: true })).toBeVisible();
  release();
  await firstComplete;
  await expect(page.getByRole("option", { name: "Lisbon, Portugal", exact: true })).toHaveCount(0);
  await expect(page.getByRole("option", { name: "Tokyo, Japan", exact: true })).toBeVisible();
});
test.describe("English trip dates", () => {
  test.use({ locale: "zh-CN" });

  test("start blank and constrain dates to today and fourteen days", async ({ page }) => {
    await page.clock.setFixedTime(new Date(2027, 5, 10, 12));
    await page.goto("/");
    const start = page.getByLabel("Start date", { exact: true });
    const end = page.getByLabel("End date", { exact: true });
    const startTrigger = page.getByRole("button", { name: "Choose start date", exact: true });
    const endTrigger = page.getByRole("button", { name: "Choose end date", exact: true });
    await expect(start).toHaveValue("");
    await expect(end).toHaveValue("");
    await expect(start).toHaveAttribute("placeholder", "MM/DD/YYYY");
    await expect(end).toHaveAttribute("placeholder", "MM/DD/YYYY");
    await expect(end).toBeDisabled();
    await expect(endTrigger).toBeDisabled();
    await expect(page.getByRole("combobox", { name: "Currency", exact: true })).toHaveText("USD");
    await expect(
      page.getByText("Make it yours, one stop at a time.", { exact: false }),
    ).toHaveCount(0);
    await page.getByLabel("Destination", { exact: true }).fill("Lisbon, Portugal");

    await startTrigger.press("Enter");
    const startPicker = page.getByRole("dialog", { name: "Choose start date", exact: true });
    await expect(startPicker.getByText("June 2027", { exact: true })).toBeVisible();
    const day = (dialog: typeof startPicker, iso: string) =>
      dialog.locator(`[data-day="${iso}"]`).getByRole("button");
    await expect(day(startPicker, "2027-06-09")).toBeDisabled();
    await day(startPicker, "2027-06-10").press("Enter");
    await expect(start).toHaveValue("06/10/2027");
    await expect(startTrigger).toBeFocused();

    await endTrigger.click();
    const endPicker = page.getByRole("dialog", { name: "Choose end date", exact: true });
    await expect(day(endPicker, "2027-06-09")).toBeDisabled();
    await expect(day(endPicker, "2027-06-24")).toBeDisabled();
    await day(endPicker, "2027-06-23").click();
    await expect(end).toHaveValue("06/23/2027");
    await end.fill("06/24/2027");
    await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
    await expect(page.getByText("Plan up to 14 days at a time.", { exact: true })).toBeVisible();
    await start.fill("06/09/2027");
    await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
    await expect(page.getByText("Choose today or a future date.", { exact: true })).toBeVisible();
  });
});
test("budget help is tucked into its label and empty amounts have readable errors", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByText("Choose your destination, dates, and travel preferences", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText("Try Lisbon, Paris, or Tokyo in the local demo.", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("Whole group", { exact: true })).toBeChecked();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.getByRole("button", { name: "What does the budget include?", exact: true }).hover();
  await expect(page.getByRole("tooltip")).toHaveText("Activities, meals, and local transport");
  await fillTrip(page);
  await page.getByLabel("Budget", { exact: true }).fill("");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(page.getByText("Enter a budget amount.", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Budget", { exact: true })).toBeFocused();
});
test("generation has an accessible animated journey and keeps inputs on failure", async ({
  page,
}) => {
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/api/planner/generate", async (route) => {
    await held;
    await route.fulfill({
      contentType: "application/x-ndjson",
      body:
        JSON.stringify({
          type: "error",
          status: 504,
          error: {
            code: "PROVIDER_TIMEOUT",
            message: "The travel service took too long. Try again in a moment.",
          },
        }) + "\n",
    });
  });
  await page.goto("/");
  await fillTrip(page);
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  const progress = page.getByRole("region", { name: "Itinerary generation progress", exact: true });
  await expect(progress).toBeVisible();
  await expect(progress.getByRole("status")).toContainText("Finding your stops");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(
    await page
      .locator(".journey-traveler")
      .evaluate((element) => getComputedStyle(element).animationName),
  ).toBe("none");
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
      .violations,
  ).toEqual([]);
  await page.screenshot({ path: "/tmp/voyager-generation.png", fullPage: true });
  finish();
  await expect(page.getByRole("alert").filter({ hasText: "took too long" })).toBeVisible();
  await expect(page.getByLabel("Destination", { exact: true })).toHaveValue("Lisbon, Portugal");
  await expect(page.getByLabel("Budget", { exact: true })).toHaveValue("450");
});
test("generation previews reset on repair, preserve inputs on failure, and can be cancelled", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = (input, init) => {
      if (String(input).endsWith("/api/planner/generate")) {
        let receive: (event: MessageEvent) => void;
        const body = new ReadableStream({
          start(controller) {
            receive = (message) => {
              if (message.data?.type !== "voyager-test-stream") return;
              controller.enqueue(
                new TextEncoder().encode(`${JSON.stringify(message.data.event)}\n`),
              );
              if (message.data.event.type === "error" || message.data.event.type === "result") {
                window.removeEventListener("message", receive);
                controller.close();
              }
            };
            window.addEventListener("message", receive);
          },
          cancel() {
            window.removeEventListener("message", receive);
          },
        });
        if (init?.signal)
          init.signal.addEventListener(
            "abort",
            () => {
              window.removeEventListener("message", receive);
            },
            { once: true },
          );
        return Promise.resolve(
          new Response(body, { headers: { "Content-Type": "application/x-ndjson" } }),
        );
      }
      return original(input, init);
    };
  });
  await page.goto("/");
  await fillTrip(page);
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  const progress = page.getByRole("region", { name: "Itinerary generation progress" });
  await expect(progress).toBeVisible();
  await expect(progress.getByRole("button", { name: "Stop planning", exact: true })).toBeFocused();
  const emit = (event: unknown) =>
    page.evaluate(
      (event) => window.postMessage({ type: "voyager-test-stream", event }, location.origin),
      event,
    );
  const date = dateAfter(localToday(), 7);
  await emit({ type: "progress", stage: "planning_days" });
  await emit({
    type: "preview",
    days: [
      {
        date,
        title: "A preview-only museum day",
        stops: [{ name: "A preview-only museum", startTime: "09:00" }],
      },
    ],
  });
  const preview = page.getByRole("region", { name: "Itinerary preview" });
  await expect(preview).toContainText("A preview-only museum");
  await expect(progress.getByRole("status")).toContainText("1 of 3 days");
  await page.screenshot({ path: "/tmp/voyager-progressive-preview-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
      .violations,
  ).toEqual([]);
  await page.screenshot({ path: "/tmp/voyager-progressive-preview.png", fullPage: true });
  await emit({ type: "preview", days: [] });
  await expect(preview).toHaveCount(0);
  await emit({
    type: "error",
    status: 504,
    error: {
      code: "PROVIDER_TIMEOUT",
      message: "The travel service took too long. Please try again.",
    },
  });
  await expect(page.getByRole("alert").filter({ hasText: "took too long" })).toBeVisible();
  await expect(page.getByLabel("Destination", { exact: true })).toHaveValue("Lisbon, Portugal");
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(progress).toBeVisible();
  await page.getByRole("button", { name: "Stop planning", exact: true }).click();
  await expect(progress).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Build my itinerary", exact: true })).toBeFocused();
  await emit({
    type: "preview",
    days: [{ date, title: "A late day", stops: [{ name: "A late stop", startTime: "09:00" }] }],
  });
  await expect(preview).toHaveCount(0);
  await expect(page.getByLabel("Budget", { exact: true })).toHaveValue("450");
});
test("basic itineraries stay labelled after saving, reopening and guest sharing", async ({
  page,
  context,
  browser,
}) => {
  await register(context);
  await page.route("**/api/planner/generate", async (route) => {
    const trip = makeDemoTrip(route.request().postDataJSON())!;
    trip.generationMethod = "basic";
    for (const day of trip.days)
      for (const activity of day.activities) {
        activity.cost = null;
        activity.costStatus = "unknown";
        activity.description = "";
      }
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: JSON.stringify({ type: "result", itinerary: trip }) + "\n",
    });
  });
  await sample(page);
  const notice = page.getByRole("status").filter({ hasText: "Basic itinerary" });
  await expect(notice).toBeVisible();
  await expect(
    page.getByText("Add a description to make this stop your own.", { exact: true }),
  ).toHaveCount(0);
  await expect(notice).toContainText("Review costs");
  await page.getByRole("button", { name: "Save trip", exact: true }).click();
  await expect(page).toHaveURL(/\/trips\//);
  await page.reload();
  await expect(notice).toBeVisible();
  const planId = new URL(page.url()).pathname.split("/").at(-1)!;
  const plan = (await (await context.request.get(`/api/plans/${planId}`)).json()).plan;
  expect(plan.generationMethod).toBe("basic");
  const guest = await browser.newContext({ baseURL: "http://127.0.0.1:3100" });
  try {
    const response = await context.request.post(`/api/plans/${planId}/links`, { data: {} });
    if (response.ok()) {
      const { token } = await response.json();
      const guestPage = await guest.newPage();
      await guestPage.goto(`/share#${token}`);
      await expect(
        guestPage.getByRole("status").filter({ hasText: "Basic itinerary" }),
      ).toBeVisible();
    } else throw new Error(`Share creation failed: ${response.status()}`);
  } finally {
    await guest.close();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(
    false,
  );
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
      .violations,
  ).toEqual([]);
  await page.screenshot({ path: "/tmp/voyager-basic-itinerary.png", fullPage: true });
});
test("unmatched Google listings offer a search, and only transient detail errors offer retry", async ({
  page,
}) => {
  let mode: "unmatched" | "configuration" | "transient" = "unmatched";
  let calls = 0;
  await page.route("**/api/places/details", async (route) => {
    calls++;
    if (mode !== "unmatched")
      return route.fulfill({
        status: mode === "configuration" ? 503 : 502,
        json: {
          error: {
            code: mode === "configuration" ? "PROVIDER_SETUP" : "PROVIDER_UNAVAILABLE",
            message: "Place information is unavailable right now.",
            retryable: mode === "transient",
          },
        },
      });
    const { activity } = route.request().postDataJSON();
    const maps = new URL("https://www.google.com/maps/search/");
    maps.searchParams.set("api", "1");
    maps.searchParams.set("query", `${activity.name}, ${activity.address}`);
    await route.fulfill({
      json: {
        placeId: null,
        name: activity.name,
        rating: null,
        ratingCount: null,
        hours: [],
        priceLevel: null,
        website: null,
        mapsUrl: maps.toString(),
        reviews: [],
        message:
          "We couldn't verify a matching Google listing. Search Google Maps to check this place.",
      },
    });
  });
  await sample(page);
  const stop = page.getByRole("button", { name: "Pastéis de Belém", exact: true });
  await stop.click();
  const dialog = page.getByRole("dialog");
  await expect(
    dialog.getByRole("link", { name: "Search Google Maps", exact: true }),
  ).toHaveAttribute("href", /^https:\/\/www\.google\.com\/maps\/search\//);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Read reviews", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(stop).toBeFocused();
  mode = "configuration";
  await stop.click();
  await expect(dialog.getByRole("alert")).toContainText("Place information is unavailable");
  await expect(dialog.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  mode = "transient";
  await stop.click();
  await expect(dialog.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
  mode = "unmatched";
  await dialog.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(dialog.getByRole("link", { name: "Search Google Maps", exact: true })).toBeVisible();
  expect(calls).toBe(4);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog.getByRole("link", { name: "Search Google Maps", exact: true })).toBeVisible();
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
      .violations,
  ).toEqual([]);
  await page.screenshot({ path: "/tmp/voyager-unmatched-google.png", fullPage: true });
});
test("manual activities can be added, moved between days, and removed", async ({ page }) => {
  await sample(page);
  await page.getByRole("button", { name: "Add activity", exact: true }).click();
  await page.getByLabel("Activity name", { exact: true }).fill("Sunset by the river");
  await page.getByLabel("Cost (USD)", { exact: true }).fill("12.50");
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Sunset by the river", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Verify location", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Options for Sunset by the river", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit or move", exact: true }).click();
  await page.getByRole("combobox", { name: "Travel day", exact: true }).click();
  await page.getByRole("option", { name: /Day 2/ }).click();
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sunset by the river", exact: true })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: /^Day 2\b/ }).click();
  await page.getByRole("button", { name: "Options for Sunset by the river", exact: true }).click();
  await page.getByRole("menuitem", { name: "Remove activity", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Remove activity", exact: true })
    .click();
  await expect(page.getByRole("button", { name: "Sunset by the river", exact: true })).toHaveCount(
    0,
  );
});
for (const width of [1440, 360]) {
  test(
    "review feedback stays beneath the adjustment input at " + width + "px",
    async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await sample(page);
      const field = page.getByLabel("What would you like to change?", { exact: true });
      const heading = page.getByRole("heading", { name: "Adjust your itinerary" });
      const titleBox = (await heading.boundingBox())!;
      const fieldBox = (await field.boundingBox())!;
      expect(titleBox.x + titleBox.width).toBeLessThan(fieldBox.x);
      expect(titleBox.y).toBeCloseTo(fieldBox.y, 0);
      const alert = page.locator(".revision-field").getByRole("alert");
      const submit = page.getByRole("button", { name: "Review changes", exact: true });
      await submit.click();
      await expect(alert).toContainText("Describe what");
      await field.fill("Change the afternoon stop");
      await expect(alert).toHaveCount(0);
      const reason = "Which day should include this stop? " + "Riverside".repeat(22);
      await page.route("**/api/planner/revise", (route) =>
        route.fulfill({ json: { kind: "clarification", message: reason } }),
      );
      await submit.click();
      await expect(alert).toHaveText(reason);
      await expect(page.getByText(reason, { exact: true })).toHaveCount(1);
      await expect(alert).toBeInViewport();
      const box = await alert.boundingBox(),
        input = await field.boundingBox();
      expect(box!.x).toBeCloseTo(input!.x, 0);
      expect(box!.y - input!.y - input!.height).toBeCloseTo(6, 0);
      expect(
        await alert.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth,
        ),
      ).toBe(true);
      if (width === 360)
        expect(
          await alert
            .locator("p")
            .evaluate((el) => el.clientHeight > parseFloat(getComputedStyle(el).lineHeight) * 2),
        ).toBe(true);
      await page.getByRole("button", { name: /^Day 2\b/ }).click();
      await expect(alert).toHaveCount(0);
      await page.unroute("**/api/planner/revise");
      await page.route("**/api/planner/revise", (route) => route.abort());
      await submit.click();
      await expect(alert).toContainText("Couldn't reach Voyager");
      await page.unroute("**/api/planner/revise");
      await field.fill("Delay the first stop by 15 minutes");
      await submit.click();
      await expect(page.getByRole("dialog")).toContainText("Requested start met");
      await expect(alert).toHaveCount(0);
    },
  );
}
test("quick suggestions fill the editable request and review uses the current dates", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await sample(page);
  const field = page.getByLabel("What would you like to change?", { exact: true });
  const suggestions = page.getByRole("group", { name: "Quick suggestions" });
  const submit = page.getByRole("button", { name: "Review changes", exact: true });
  const requests: { feedback: string; dayIds: string[] }[] = [];
  await page.route("**/api/planner/revise", async (route) => {
    const { feedback, dayIds } = route.request().postDataJSON();
    requests.push({ feedback, dayIds });
    await route.continue();
  });
  await submit.click();
  const alert = page.locator(".revision-field").getByRole("alert");
  await expect(alert).toBeVisible();
  expect((await suggestions.boundingBox())!.y).toBeGreaterThan(
    (await alert.boundingBox())!.y + (await alert.boundingBox())!.height,
  );
  for (const label of ["Reduce walking", "Find cheaper options", "Add coffee break"]) {
    await suggestions.getByRole("button", { name: label }).click();
    await expect(field).toHaveValue(label);
    await expect(field).toBeFocused();
    await expect(alert).toHaveCount(0);
  }
  expect(requests).toHaveLength(0);
  const buttons = suggestions.getByRole("button");
  expect((await buttons.last().boundingBox())!.y).toBeGreaterThan(
    (await buttons.first().boundingBox())!.y,
  );
  await page.getByRole("combobox", { name: "Revision scope" }).click();
  await page.getByRole("option", { name: "Selected days" }).click();
  await page.getByRole("checkbox", { name: "Day 2", exact: true }).check();
  const dayId = await page.evaluate(
    () => JSON.parse(sessionStorage.getItem("voyager:draft:v1")!).days[1].id,
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) {
      await field.fill("");
      await field.fill("Add coffee break");
    }
    await submit.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Coffee break");
    await expect(dialog).toContainText("No nearby café could be scheduled");
    expect(requests[attempt]).toEqual({ feedback: "Add coffee break", dayIds: [dayId] });
    await dialog.getByRole("button", { name: "Discard changes" }).click();
  }
  expect(requests).toHaveLength(2);
});
test("two coffee requests apply and undo removes only the second cafe", async ({ page }) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  const cafe = trip.days[0].activities.shift()!;
  trip.days[0].activities[1].startTime = "15:00";
  trip.days[0].activities[2].startTime = "18:00";
  await page.addInitScript(
    (t) => sessionStorage.setItem("voyager:draft:v1", JSON.stringify(t)),
    trip,
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Add coffee break", exact: true }).click();
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(cafe.name);
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  await expect(page.locator(".timeline-item").filter({ hasText: cafe.name })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp("Stop .*" + cafe.name) })).toBeVisible();
  const days = () =>
    page.evaluate(() => JSON.parse(sessionStorage.getItem("voyager:draft:v1")!).days);
  expect((await days())[0].activities).toContainEqual(
    expect.objectContaining({
      placeId: cafe.placeId,
      address: cafe.address,
      location: cafe.location,
    }),
  );
  const firstDays = await days();
  const firstCoffee = firstDays[0].activities.find(
    (a: Itinerary["days"][number]["activities"][number]) => a.placeId === cafe.placeId,
  );
  const second = {
    ...cafe,
    id: "second-coffee",
    placeId: "fixture-second-cafe",
    name: "Specialty Coffee Bar",
    startTime: "16:30",
    duration: 20,
  };
  await page.route(
    "**/api/planner/revise",
    async (route) => {
      const { itinerary, dayIds, feedback } = route.request().postDataJSON();
      expect(feedback).toBe("add a fancy coffee bar");
      expect(itinerary.days).toEqual(firstDays);
      expect(itinerary.days[0].activities).toContainEqual(firstCoffee);
      const activities = [...itinerary.days[0].activities, second].sort((a, b) =>
        a.startTime.localeCompare(b.startTime),
      );
      await route.fulfill({
        json: {
          kind: "proposal",
          proposal: {
            ...itinerary,
            days: [{ ...itinerary.days[0], activities }, ...itinerary.days.slice(1)],
          },
          dayIds,
          baseRevision: itinerary.revision,
          summary: "Coffee break at Specialty Coffee Bar at 16:30.",
        },
      });
    },
    { times: 1 },
  );
  await page
    .getByLabel("What would you like to change?", { exact: true })
    .fill("add a fancy coffee bar");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(dialog).toContainText(second.name);
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  await expect(page.locator(".timeline-item").filter({ hasText: second.name })).toBeVisible();
  await expect(page.locator(".timeline-item").filter({ hasText: cafe.name })).toBeVisible();
  await page.getByRole("button", { name: "Undo LLM changes" }).click();
  await expect.poll(days).toEqual(firstDays);
  await expect(page.locator(".timeline-item").filter({ hasText: second.name })).toHaveCount(0);
});
test("reviews cheaper options from the shortcut or manual input, then applies and undoes the swap", async ({
  page,
}) => {
  // Lisbon's demo prices are in EUR. A USD trip has no comparable estimates.
  await sample(page, "EUR");
  const stops = page.locator(".timeline-item");
  const original = await stops.allTextContents();
  const dialog = page.getByRole("dialog");
  const field = page.getByLabel("What would you like to change?", { exact: true });
  const submit = page.getByRole("button", { name: "Review changes", exact: true });
  const alert = page.locator(".revision-field").getByRole("alert");
  await page.getByRole("button", { name: "Reduce walking", exact: true }).click();
  await submit.click();
  await expect(alert).toContainText("could not be verified");
  await page.getByRole("button", { name: "Find cheaper options", exact: true }).click();
  await submit.click();
  await expect(dialog).toContainText("Group estimate");
  const comparison = await dialog.getByRole("table").innerText();
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  await field.fill("Reduce walking");
  await submit.click();
  await expect(alert).toContainText("could not be verified");
  await field.fill("Find cheaper options");
  await submit.click();
  await expect(dialog.getByRole("table")).toHaveText(comparison, { useInnerText: true });
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  await expect(page.getByRole("button", { name: "Undo LLM changes" })).toBeVisible();
  expect(await stops.allTextContents()).not.toEqual(original);
  await page.getByRole("button", { name: "Undo LLM changes" }).click();
  await expect(stops).toHaveText(original);
});
test("AI review is scoped, discardable, and preserves unaffected days", async ({ page }) => {
  await sample(page);
  await page
    .getByLabel("What would you like to change?", { exact: true })
    .fill("Delay the first stop by 15 minutes");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Current");
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page.locator(".timeline-item").first()).toContainText("09:00");
  await expect(page.locator(".timeline-item")).toHaveCount(4);
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await page.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(page.locator(".timeline-item").first()).toContainText("09:15");
  await page.getByRole("button", { name: /^Day 2\b/ }).click();
  await expect(page.locator(".timeline-item").first()).toContainText("09:00");
  await expect(page.locator(".timeline-item")).toHaveCount(4);
  await page.reload();
  await page.getByRole("button", { name: /^Day 1\b/ }).click();
  await expect(page.locator(".timeline-item").first()).toContainText("09:15");
});
async function mockDelayProposals(page: Page, times: number) {
  await page.route(
    "**/api/planner/revise",
    async (route) => {
      const {
        itinerary,
        dayIds,
        refinement,
      }: {
        itinerary: Itinerary;
        dayIds: string[];
        refinement?: { days: Itinerary["days"] };
      } = route.request().postDataJSON();
      const [dayId] = dayIds;
      const currentDay = refinement?.days.find((day) => day.id === dayId);
      if (currentDay)
        itinerary.days = itinerary.days.map((day) => (day.id === dayId ? currentDay : day));
      const first = itinerary.days.find((day) => day.id === dayId)!.activities[0];
      first.startTime = clock(minutes(first.startTime) + (refinement ? 5 : 15));
      await route.fulfill({
        json: {
          kind: "proposal",
          proposal: itinerary,
          dayIds,
          baseRevision: itinerary.revision,
          summary: "Review the new start time.",
          review: { [dayId]: { firstStart: true } },
        },
      });
    },
    { times },
  );
}
async function previewFixtureDelay(page: Page) {
  await mockDelayProposals(page, 1);
  await page
    .getByLabel("What would you like to change?", { exact: true })
    .fill("Delay the first stop by 15 minutes");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Requested start met");
}
async function applyDelay(page: Page) {
  await previewFixtureDelay(page);
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Apply changes", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}
async function previewDelay(page: Page) {
  await sample(page);
  await page
    .getByLabel("What would you like to change?", { exact: true })
    .fill("Delay the first stop by 15 minutes");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("09:00 → 09:15");
}
test("ambiguous requests stay beneath their input and retain the current preview", async ({
  page,
}) => {
  await sample(page);
  const question = "What would you like less of: walking, spending, or scheduled activities?";
  const field = page.getByLabel("What would you like to change?", { exact: true });
  const submit = page.getByRole("button", { name: "Review changes", exact: true });
  await field.fill("less");
  await submit.click();
  await expect(page.locator("#revision-message")).toHaveText(question);
  await expect(field).toHaveValue("less");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await field.fill("Delay the first stop by 15 minutes");
  await submit.click();
  const dialog = page.getByRole("dialog"),
    note = dialog.getByLabel("Refinement request");
  const comparison = await dialog.getByRole("table").innerText();
  await note.fill("even less");
  await dialog.getByRole("button", { name: "Refine suggestion" }).click();
  await expect(dialog.locator("#refine-message")).toHaveText(question);
  await expect(note).toHaveValue("even less");
  const reason = "The available prices do not establish a cheaper alternative.";
  await page.route("**/api/planner/revise", (route) =>
    route.fulfill({ json: { kind: "no_change", message: reason } }),
  );
  await note.fill("Find cheaper options");
  await dialog.getByRole("button", { name: "Refine suggestion" }).click();
  await expect(dialog.locator("#refine-message")).toHaveText(reason);
  await expect(note).toHaveValue("Find cheaper options");
  await expect(dialog.getByRole("table")).toHaveText(comparison, { useInnerText: true });
});
test("two refinements apply and undo as one edit", async ({ page }) => {
  await mockDelayProposals(page, 3);
  await previewDelay(page);
  const dialog = page.getByRole("dialog");
  for (const expected of ["09:20", "09:25"]) {
    await dialog.getByLabel("Refinement request").fill("Delay the first stop by 5 minutes");
    await dialog.getByRole("button", { name: "Refine suggestion" }).click();
    await expect(dialog).toContainText("09:00 → " + expected);
    await expect(page.locator(".timeline-item").first()).toContainText("09:00");
    await expect(page.getByRole("button", { name: "Undo LLM changes" })).toHaveCount(0);
  }
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  await expect(page.locator(".timeline-item").first()).toContainText("09:25");
  await page.getByRole("button", { name: "Undo LLM changes" }).click();
  await expect(page.locator(".timeline-item").first()).toContainText("09:00");
  await expect(page.getByRole("button", { name: "Undo LLM changes" })).toHaveCount(0);
});
test("Chicago refinement previews compare with the original and undo restores all trip days", async ({
  page,
}) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.destination = "Chicago";
  const day = trip.days[0];
  const [a, lunch, park, b] = day.activities;
  park.name = "Maggie Daley Park";
  lunch.name = "The Dearborn";
  lunch.startTime = "12:30";
  lunch.keepPlaceAndTime = true;
  const alternate = { ...park, id: "new-park", name: "Alternative park" };
  const versions = [
    [a, lunch, alternate, b],
    [
      { ...b, startTime: "09:00" },
      lunch,
      { ...a, startTime: "15:00" },
      { ...park, startTime: "17:00" },
    ],
  ];
  versions.push(versions[1].map((s, i) => (i ? s : { ...s, startTime: "09:05" })));
  const notes = [
    "Less walking on Day 1",
    "Keep Maggie Daley Park",
    "Delay the first stop by 5 minutes",
  ];
  await page.addInitScript(
    (t) => sessionStorage.setItem("voyager:draft:v1", JSON.stringify(t)),
    trip,
  );
  let round = 0;
  await page.route("**/api/planner/revise", async (route) => {
    const input = route.request().postDataJSON(),
      i = round++;
    expect(input.itinerary.days).toEqual(trip.days);
    expect(input.feedback).toBe(notes[i]);
    if (i) {
      expect(input.refinement.history).toEqual(notes.slice(0, i));
      expect(input.refinement.days[0].activities).toEqual(versions[i - 1]);
      expect(input.refinement.conditions[day.id]).toMatchObject({
        walking: true,
        fixed: [lunch.id],
      });
    }
    await route.fulfill({
      json: {
        kind: "proposal",
        proposal: { ...trip, days: [{ ...day, activities: versions[i] }, ...trip.days.slice(1)] },
        dayIds: [day.id],
        baseRevision: trip.revision,
        summary: "Review changes",
        review: {
          [day.id]: {
            fixed: [lunch.id],
            keptPlaces: i ? [park.id] : [],
            replacements: i ? [] : [{ from: park.id, to: alternate.id }],
            walking: {
              beforeMeters: 3000,
              afterMeters: i ? 2400 : 2100,
              beforeMinutes: 6,
              afterMinutes: 6,
            },
          },
        },
      },
    });
  });
  await page.goto("/");
  await page.getByLabel("What would you like to change?", { exact: true }).fill(notes[0]);
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Alternative park");
  for (const note of notes.slice(1)) {
    await dialog.getByLabel("Refinement request").fill(note);
    await dialog.getByRole("button", { name: "Refine suggestion" }).click();
    await expect(dialog.getByLabel("Refinement request")).toHaveValue("");
    await expect(dialog).toContainText("3,000 m → 2,400 m");
    await expect(dialog).toContainText("Kept The Dearborn at 12:30");
    await expect(dialog).not.toContainText("Alternative park");
  }
  const draftDays = () =>
    page.evaluate(() => JSON.parse(sessionStorage.getItem("voyager:draft:v1")!).days);
  expect(await draftDays()).toEqual(trip.days);
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  await expect.poll(async () => (await draftDays())[0].activities).toEqual(versions[2]);
  await page.getByRole("button", { name: "Undo LLM changes" }).click();
  await expect.poll(draftDays).toEqual(trip.days);
  await expect(page.getByRole("button", { name: "Undo LLM changes" })).toHaveCount(0);
});
test("failed refinement retains its preview and input until discarded", async ({ page }) => {
  await sample(page);
  const snapshot = await page.evaluate(() => sessionStorage.getItem("voyager:draft:v1"));
  expect(snapshot).toBeTruthy();
  await previewFixtureDelay(page);
  const dialog = page.getByRole("dialog");
  await page.route("**/api/planner/revise", (r) => r.abort());
  await dialog.getByLabel("Refinement request").fill("Move the park later");
  await dialog.getByRole("button", { name: "Refine suggestion" }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog).toContainText("09:00 → 09:15");
  await expect(dialog.getByLabel("Refinement request")).toHaveValue("Move the park later");
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  expect(await page.evaluate(() => sessionStorage.getItem("voyager:draft:v1"))).toEqual(snapshot);
  await expect(page.locator(".timeline-item").first()).toContainText("09:00");
  await expect(page.getByRole("button", { name: "Undo LLM changes" })).toHaveCount(0);
});
test("duplicate refinement submits once and a discarded response cannot reopen its preview", async ({
  page,
}) => {
  let calls = 0;
  let reviews = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route("**/api/planner/revise", async (route) => {
    const { itinerary, dayIds, refinement } = route.request().postDataJSON();
    if (!refinement) {
      reviews++;
      itinerary.days[0].activities[0].startTime = reviews === 1 ? "09:15" : "09:30";
      await route.fulfill({
        json: {
          kind: "proposal",
          proposal: itinerary,
          dayIds,
          baseRevision: itinerary.revision,
          summary: "Review the new start time.",
          review: { [dayIds[0]]: { firstStart: true } },
        },
      });
      return;
    }
    calls++;
    await gate;
    try {
      await route.fulfill({ json: { kind: "clarification", message: "Outdated refinement" } });
    } finally {
      finish();
    }
  });
  await previewDelay(page);
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Refinement request").fill("Delay the first stop by 5 minutes");
  await dialog.locator("form").evaluate((form) => {
    if (!(form instanceof HTMLFormElement)) throw new Error("Missing refinement form");
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect.poll(() => calls).toBe(1);
  await expect(dialog.getByRole("button", { name: "Apply changes" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Discard changes" }).click();
  await expect(dialog).toHaveCount(0);
  await page
    .getByLabel("What would you like to change?", { exact: true })
    .fill("Delay the first stop by 30 minutes");
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(dialog).toContainText("09:00 → 09:30");
  release();
  await finished;
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog).toContainText("09:00 → 09:30");
  expect(reviews).toBe(2);
  expect(calls).toBe(1);
});
test("appointment lock survives reopening, AI undo and manual edits", async ({ page, context }) => {
  await register(context, unique());
  const plan = await saveFixture(context);
  await page.goto("/trips/" + plan.id);
  const row = page.locator(".timeline-item").nth(1);
  const options = row.getByRole("button", { name: /Options for/ });
  await applyDelay(page);
  await options.click();
  await page.getByRole("menuitem", { name: "Keep place and time", exact: true }).click();
  await page.getByRole("button", { name: "Undo LLM changes" }).click();
  await expect(page.getByRole("button", { name: "Undo LLM changes" })).toHaveCount(0);
  await expect(row).toContainText("Place and time locked");
  await page.reload();
  await expect(row).toContainText("Place and time locked");
  await options.click();
  await page.getByRole("menuitem", { name: "Edit or move" }).click();
  await page.getByLabel("Activity name", { exact: true }).fill("My appointment");
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(row).toContainText("My appointment");
  await expect(row).toContainText("Place and time locked");
  await options.click();
  await page.getByRole("menuitem", { name: "Unlock place and time" }).click();
  await applyDelay(page);
  await page.reload();
  await expect(row).toContainText("My appointment");
  await expect(row).not.toContainText("Place and time locked");
});
test("Chicago revision comparisons fit a narrow dialog and explain missing estimates", async ({
  page,
}) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.destination = "Chicago";
  trip.input.currency = "USD";
  const day = trip.days[0];
  const [gallery, lunch, park, museum] = day.activities;
  gallery.name = "Gallery";
  lunch.name = "The Dearborn";
  lunch.startTime = "12:30";
  park.name = "Park";
  park.startTime = "15:00";
  museum.name = "Museum";
  museum.startTime = "17:00";
  await page.addInitScript(
    (t) => sessionStorage.setItem("voyager:draft:v1", JSON.stringify(t)),
    trip,
  );
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/");
  const dialog = page.getByRole("dialog");
  const review = async (feedback: string) => {
    await page.getByLabel("What would you like to change?", { exact: true }).fill(feedback);
    await page.getByRole("button", { name: "Review changes", exact: true }).click();
  };
  const replacement = { ...museum, id: "new-museum", name: "Design Museum" };
  const updated = {
    ...day,
    activities: [
      { ...park, startTime: gallery.startTime },
      lunch,
      { ...gallery, startTime: park.startTime },
      replacement,
    ],
  };
  await page.route("**/api/planner/revise", async (route) => {
    const budget = route.request().postDataJSON().feedback.includes("budget");
    await route.fulfill({
      json: {
        kind: "proposal",
        proposal: { ...trip, days: [updated, ...trip.days.slice(1)] },
        dayIds: [day.id],
        baseRevision: trip.revision,
        summary: "Review the selected day.",
        review: {
          [day.id]: {
            replacements: [{ from: museum.id, to: replacement.id }],
            ...(budget
              ? {
                  budget: {
                    before: { min: 2000, max: 3000, unknown: 0 },
                    after: { min: 0, max: null, unknown: 2 },
                  },
                }
              : {
                  walking: {
                    beforeMeters: 5000,
                    afterMeters: 4000,
                    beforeMinutes: 6,
                    afterMinutes: 6,
                  },
                  fixed: [lunch.id],
                }),
          },
        },
      },
    });
  });
  await page.getByRole("button", { name: "Reduce walking", exact: true }).click();
  await page.getByRole("button", { name: "Review changes", exact: true }).click();
  await expect(dialog).toContainText("5,000 m → 4,000 m (−1,000 m)");
  await expect(dialog).toContainText("6 min → 6 min (no change)");
  await expect(dialog).toContainText("Kept The Dearborn at 12:30");
  await expect(dialog.getByRole("row").filter({ hasText: "Design Museum" })).toContainText(
    "Replaced",
  );
  await expect(dialog.getByRole("row").filter({ hasText: "Gallery" })).toContainText(
    "Order changed",
  );
  expect(
    await dialog.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth,
    ),
  ).toBe(true);
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  const draftDays = () =>
    page.evaluate(() => JSON.parse(sessionStorage.getItem("voyager:draft:v1")!).days);
  await expect.poll(draftDays).toEqual([updated, ...trip.days.slice(1)]);
  await page.getByRole("button", { name: "Undo LLM changes" }).click();
  await expect.poll(draftDays).toEqual(trip.days);
  await review("Compare the budget");
  await expect(dialog).toContainText("Day estimate (USD)");
  await expect(dialog).toContainText(
    "Some prices are unavailable, so we can’t confirm the total savings.",
  );
  await dialog.getByText("Discard changes").click();
  await page.unroute("**/api/planner/revise");
  await previewFixtureDelay(page);
  await expect(dialog).toContainText("09:00 → 09:15");
  await expect(dialog).toContainText("Requested start met");
});
test("Undo LLM changes restores only the last apply and keeps a manual activity edit", async ({
  page,
}) => {
  await sample(page);
  const first = page.locator(".timeline-item").first();
  const undo = page.getByRole("button", { name: "Undo LLM changes", exact: true });
  await applyDelay(page);
  await undo.click();
  await expect(first).toContainText("09:00");
  await applyDelay(page);
  await applyDelay(page);
  await expect(first).toContainText("09:30");
  await page
    .locator(".timeline-item")
    .nth(1)
    .getByRole("button", { name: /Options for/ })
    .click();
  await page.getByRole("menuitem", { name: "Edit or move", exact: true }).click();
  await page.getByLabel("Activity name", { exact: true }).fill("My edited stop");
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await undo.click();
  await expect(first).toContainText("09:15");
  await expect(page.getByRole("button", { name: "My edited stop", exact: true })).toBeVisible();
  await expect(undo).toHaveCount(0);
});
test("Undo LLM changes uses saved mutations and belongs to one trip", async ({ page, context }) => {
  await register(context, unique());
  const first = await saveFixture(context),
    second = await saveFixture(context);
  const undo = page.getByRole("button", { name: "Undo LLM changes", exact: true });
  await page.goto("/trips/" + first.id);
  await applyDelay(page);
  await page.route("**/api/plans/" + first.id, async (route) => {
    if (route.request().method() === "PATCH") await route.abort();
    else await route.continue();
  });
  await undo.click();
  await expect(page.getByRole("button", { name: "Retry saving" })).toBeVisible();
  await page.unroute("**/api/plans/" + first.id);
  await page.getByRole("button", { name: "Retry saving" }).click();
  await expect(undo).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".timeline-item").first()).toContainText("09:00");
  await applyDelay(page);
  await page.goto("/trips/" + second.id);
  await expect(page.locator(".timeline-item").first()).toContainText("09:00");
  await expect(undo).toHaveCount(0);
  await previewFixtureDelay(page);
  await page.route("**/api/plans/" + second.id, (route) =>
    route.request().method() === "PATCH" ? route.abort() : route.continue(),
  );
  await page.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(undo).toHaveCount(0);
  await page.unroute("**/api/plans/" + second.id);
  await page.getByRole("button", { name: "Retry saving" }).click();
  await expect(undo).toBeVisible();
  await page.reload();
  await expect(page.locator(".timeline-item").first()).toContainText("09:15");
  await expect(undo).toHaveCount(0);
});
test("guest registration saves the same draft and renders an initial avatar", async ({ page }) => {
  await sample(page);
  await page.getByRole("button", { name: "Save trip", exact: true }).click();
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  const username = unique();
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Email", { exact: true }).fill(`${username}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Disposable-test-12345");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page).toHaveURL(/\/trips\/trip_/);
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toContainText("T");
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "My trips", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Lisbon", exact: true })).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
});
test("account registration and sign-in survive reopening and recover from incorrect credentials", async ({
  browser,
}) => {
  const context = await browser.newContext();
  let page = await context.newPage();
  const username = unique();
  await page.goto("/");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByRole("button", { name: "Create an account", exact: true }).click();
  await page.getByLabel("Username", { exact: true }).fill(username);
  await page.getByLabel("Email", { exact: true }).fill(`${username}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Disposable-test-12345");
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toBeVisible();
  const persisted = await context.storageState();
  await context.close();

  const reopened = await browser.newContext({ storageState: persisted });
  page = await reopened.newPage();
  await page.goto("/");
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toBeVisible();
  await expect(page.getByText(/Your session expired/)).toHaveCount(0);
  await page.getByLabel(`Account: ${username}`, { exact: true }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.getByLabel("Email", { exact: true }).fill(`${username}@example.test`);
  await page.getByLabel("Password", { exact: true }).fill("Incorrect-test-12345");
  await page.getByRole("button", { name: "Sign in", exact: true }).last().click();
  await expect(page.getByRole("dialog")).toContainText("The email or password doesn't match.");
  await page.getByLabel("Password", { exact: true }).fill("Disposable-test-12345");
  await page.getByLabel("Password", { exact: true }).press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await reopened.close();
});
test("sharing, live collaboration, guest viewing, and revocation work together", async ({
  browser,
}) => {
  const owner = await browser.newContext({ baseURL: "http://127.0.0.1:3100" });
  const editor = await browser.newContext({ baseURL: "http://127.0.0.1:3100" });
  const guest = await browser.newContext({ baseURL: "http://127.0.0.1:3100" });
  try {
    await register(owner);
    const companion = await register(editor);
    const plan = await saveFixture(owner);
    const ownerPage = await owner.newPage();
    await ownerPage.goto(`/trips/${plan.id}`);
    await ownerPage.getByRole("button", { name: "Share", exact: true }).click();
    await ownerPage.getByLabel("Their username", { exact: true }).fill(companion.username);
    await ownerPage.getByRole("combobox", { name: "Collaborator permission", exact: true }).click();
    await ownerPage.getByRole("option", { name: "Can edit", exact: true }).click();
    await ownerPage.getByRole("button", { name: "Invite editor", exact: true }).click();
    await expect(ownerPage.getByText(companion.username, { exact: true })).toBeVisible();
    await ownerPage.getByRole("button", { name: "Create view-only link", exact: true }).click();
    const link = await ownerPage.getByLabel("View-only sharing link", { exact: true }).inputValue();
    const guestPage = await guest.newPage();
    await guestPage.goto(link);
    await expect(guestPage.getByText("View only", { exact: true })).toBeVisible();
    await expect(guestPage.getByRole("button", { name: "Add activity", exact: true })).toHaveCount(
      0,
    );
    await ownerPage.getByRole("button", { name: "Close dialog", exact: true }).click();
    const editorPage = await editor.newPage();
    await editorPage.goto(`/trips/${plan.id}`);
    await editorPage.getByRole("button", { name: "Rename trip", exact: true }).click();
    await editorPage.getByLabel("Trip name", { exact: true }).fill("A Lisbon trip, together");
    await editorPage.getByRole("button", { name: "Save name", exact: true }).click();
    await expect(
      ownerPage.getByRole("heading", { name: "A Lisbon trip, together", exact: true }),
    ).toBeVisible();
    await ownerPage.getByRole("button", { name: "Share", exact: true }).click();
    await ownerPage.getByRole("button", { name: "Revoke all links", exact: true }).click();
    const revokeLinksDialog = ownerPage.getByRole("dialog", {
      name: "Revoke all view-only links?",
      exact: true,
    });
    await revokeLinksDialog.getByRole("button", { name: "Revoke access", exact: true }).click();
    await expect(revokeLinksDialog).toBeHidden();
    await expect(
      ownerPage.getByRole("button", { name: "Revoke all links", exact: true }),
    ).toHaveCount(0);
    await guestPage.reload();
    await expect(guestPage.getByRole("alert").filter({ hasText: "revoked" })).toBeVisible();
    const removeCompanion = ownerPage.getByRole("button", {
      name: `Remove access for ${companion.username}`,
      exact: true,
    });
    await removeCompanion.click();
    const revokeMemberDialog = ownerPage.getByRole("dialog", {
      name: `Remove ${companion.username}'s access?`,
      exact: true,
    });
    await revokeMemberDialog.getByRole("button", { name: "Revoke access", exact: true }).click();
    await expect(revokeMemberDialog).toBeHidden();
    await expect(removeCompanion).toHaveCount(0);
    expect((await editor.request.get(`/api/plans/${plan.id}`)).status()).toBe(404);
  } finally {
    await Promise.all([owner.close(), editor.close(), guest.close()]);
  }
});
test("Profile and My trips share the order of individually sortable trip cards", async ({
  page,
  context,
}) => {
  await register(context);
  await saveFixture(context);
  await saveFixture(context, "Weekend trip");
  await saveFixture(context, "Summer notes");
  await page.goto("/account");
  const list = page.getByRole("list", { name: "Trip list", exact: true });
  const headings = list.getByRole("heading");
  await expect(headings).toHaveCount(3);
  await expect(list.getByText("Your trip", { exact: true })).toHaveCount(0);
  await expect(list.getByRole("heading", { name: "Lisbon", exact: true })).toBeVisible();
  const [first, second, third] = await headings.allTextContents();

  const grip = list.getByRole("button", { name: `Reorder ${third}`, exact: true });
  const cardY = () =>
    grip.evaluate(
      (element) =>
        element.closest("li")!.getBoundingClientRect().top -
        element.closest("ul")!.getBoundingClientRect().top,
    );
  const beforeDrag = await cardY();
  await grip.press("Space");
  await expect(grip).toHaveAttribute("aria-pressed", "true");
  await grip.press("ArrowUp");
  await expect.poll(cardY).toBeLessThan(beforeDrag);
  await grip.press("Space");
  await expect(headings).toHaveText([first, third, second]);

  await page.goto("/trips");
  await expect(headings).toHaveText([first, third, second]);
  await list.getByRole("button", { name: `Options for ${third}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Move up", exact: true }).click();
  await expect(headings).toHaveText([third, first, second]);
  await page.reload();
  await expect(headings).toHaveText([third, first, second]);
});
test("a saved trip shows the day date in navigation without repeating it in the schedule", async ({
  page,
  context,
}) => {
  await register(context);
  const plan = await saveFixture(context);
  await page.goto(`/trips/${plan.id}`);
  const day = plan.days[2];
  const shortDate = localDate(day.date, { weekday: "short", month: "short", day: "numeric" });
  const longDate = localDate(day.date, { weekday: "long", month: "short", day: "numeric" });
  const tab = page.getByRole("button", { name: `Day 3 ${shortDate}`, exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-pressed", "true");
  const schedule = page.getByRole("region", { name: day.title, exact: true });
  await expect(schedule.getByRole("heading", { name: day.title, exact: true })).toBeVisible();
  await expect(schedule.getByText(longDate, { exact: true })).toHaveCount(0);
});
test("a lost save response can be retried without duplicating the edit", async ({
  page,
  context,
}) => {
  await register(context);
  const plan = await saveFixture(context);
  await page.goto(`/trips/${plan.id}`);
  let dropped = false;
  await page.route(`**/api/plans/${plan.id}`, async (route) => {
    if (route.request().method() === "PATCH" && !dropped) {
      dropped = true;
      await route.fetch();
      await route.abort("failed");
    } else await route.continue();
  });
  await page.getByRole("button", { name: "Rename trip", exact: true }).click();
  await page.getByLabel("Trip name", { exact: true }).fill("Recovered save");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Couldn't reach Voyager");
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("button", { name: "Retry saving", exact: true }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  const current = (await (await context.request.get(`/api/plans/${plan.id}`)).json()).plan;
  expect(current.revision).toBe(plan.revision + 1);
  expect(current.title).toBe("Recovered save");
});
test("concurrent changes show recovery instead of silently overwriting", async ({
  page,
  context,
}) => {
  await register(context);
  const plan = await saveFixture(context);
  await page.goto(`/trips/${plan.id}`);
  await page.getByRole("button", { name: "Rename trip", exact: true }).click();
  const response = await context.request.patch(`/api/plans/${plan.id}`, {
    data: {
      itinerary: { ...toItinerary(plan), title: "Changed on another device" },
      expectedRevision: plan.revision,
      mutationId: randomUUID(),
    },
  });
  expect(response.ok()).toBeTruthy();
  await page.getByLabel("Trip name", { exact: true }).fill("My stale edit");
  await page.getByRole("button", { name: "Save name", exact: true }).click();
  await page.getByRole("button", { name: "Close dialog", exact: true }).click();
  await page.getByRole("button", { name: "Review versions", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("Changed on another device");
  await page.getByRole("button", { name: "Use latest version", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Changed on another device", exact: true }),
  ).toBeVisible();
});
test("desktop and phone layouts remain accessible without overflow", async ({ page }) => {
  await page.goto("/");
  const plannerAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(plannerAudit.violations).toEqual([]);
  await fillTrip(page);
  await page.getByRole("button", { name: "Build my itinerary", exact: true }).click();
  await expect(page.locator(".timeline-item")).toHaveCount(4);
  await page.setViewportSize({ width: 1536, height: 1024 });
  await page.screenshot({ path: "/tmp/voyager-desktop.png", fullPage: true });
  const tripAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(tripAudit.violations).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: "/tmp/voyager-mobile.png", fullPage: true });
  const phoneAudit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(phoneAudit.violations).toEqual([]);
});
test("keyboard controls and dialog focus restore correctly", async ({ page }) => {
  await sample(page);
  const activity = page.getByRole("button", { name: "Pastéis de Belém", exact: true });
  await activity.click();
  await expect(page.getByRole("dialog")).toContainText("Place details");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(activity).toBeFocused();
  const mode = page.getByRole("combobox", { name: "Map travel mode", exact: true });
  await mode.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Walk", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Transit", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(mode).toContainText("Transit");
  await expect(mode).toBeFocused();
});
test("valid reorders apply immediately without place or AI lookups, and reuse displayed routes", async ({
  page,
}) => {
  await page.clock.install();
  const routeOrders: string[][] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/routes") {
      const body = request.postDataJSON() as { activities: { id: string }[] };
      routeOrders.push(body.activities.map((activity) => activity.id));
    }
  });
  await sample(page);
  await expect(page.getByText(/Illustrative route · travel times/).first()).toBeVisible();
  expect(routeOrders).toHaveLength(1);
  const originalOrder = routeOrders[0];
  const movedOrder = [originalOrder[1], originalOrder[0], ...originalOrder.slice(2)];
  const lookups: string[] = [];
  page.on("request", (request) => {
    if (/\/api\/(places\/|planner\/)/.test(request.url())) lookups.push(request.url());
  });
  await page.getByRole("button", { name: "Options for Pastéis de Belém", exact: true }).click();
  const movedRoute = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/routes" &&
      response.request().postDataJSON().activities[0].id === movedOrder[0],
  );
  await page.getByRole("menuitem", { name: "Move down", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".timeline-item .activity-name").first()).toHaveText(
    "Jerónimos Monastery",
  );
  await expect(page.locator(".timeline-item .activity-time").first()).toHaveText("09:00");
  // Finish the changed order's debounced request before testing the cached return.
  await page.clock.runFor(500);
  expect((await movedRoute).ok()).toBe(true);
  await expect(page.getByText(/Illustrative route · travel times/).first()).toBeVisible();
  expect(routeOrders).toEqual([originalOrder, movedOrder]);
  await page.getByRole("button", { name: "Options for Pastéis de Belém", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move up", exact: true }).click();
  await expect(page.locator(".timeline-item .activity-name").first()).toHaveText(
    "Pastéis de Belém",
  );
  // A cache miss would dispatch another request after the 250 ms debounce.
  await page.clock.runFor(500);
  await expect(page.getByText(/Illustrative route · travel times/).first()).toBeVisible();
  expect(routeOrders).toEqual([originalOrder, movedOrder]);
  expect(lookups).toEqual([]);
});
test("reorders warn only about scheduling conflicts and preserve the current order on cancel", async ({
  page,
}) => {
  await page.route("**/api/planner/generate", async (route) => {
    const trip = makeDemoTrip(route.request().postDataJSON())!;
    trip.days[0].activities[1].hours = [
      {
        weekday: new Date(`${trip.days[0].date}T12:00:00Z`).getUTCDay(),
        opens: "10:00",
        closes: "18:00",
      },
    ];
    trip.days.flatMap((day) => day.activities).forEach((activity) => (activity.cost = null));
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: JSON.stringify({ type: "result", itinerary: trip }) + "\n",
    });
  });
  await sample(page);
  await page.getByRole("button", { name: "Options for Pastéis de Belém", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move down", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Jerónimos Monastery is closed at 09:00");
  await expect(dialog).not.toContainText("no cost estimate");
  await expect(dialog).not.toContainText("Trip estimate");
  await expect(dialog).toHaveCSS("opacity", "1");
  await page.screenshot({ path: "/tmp/voyager-reorder-conflict.png" });
  await page.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(page.locator(".timeline-item .activity-name").first()).toHaveText(
    "Pastéis de Belém",
  );
  await page.getByRole("button", { name: "Options for Pastéis de Belém", exact: true }).click();
  await page.getByRole("menuitem", { name: "Move down", exact: true }).click();
  await page.getByRole("button", { name: "Apply changes", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".timeline-item .activity-name").first()).toHaveText(
    "Jerónimos Monastery",
  );
});
test("reported price ranges show group costs, persist through edits, and allow fixed ticket costs", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await page.route("**/api/planner/generate", async (route) => {
    const trip = makeDemoTrip(route.request().postDataJSON())!;
    trip.input.currency = "USD";
    trip.days
      .flatMap((day) => day.activities)
      .forEach((activity) => {
        activity.cost = null;
      });
    Object.assign(trip.days[0].activities[0], {
      costRange: { min: 2000, max: 3000, currency: "USD" },
      costStatus: "source",
      costBasis: "person",
    });
    Object.assign(trip.days[0].activities[1], {
      cost: 2500,
      costStatus: "user",
      costBasis: "person",
    });
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: JSON.stringify({ type: "result", itinerary: trip }) + "\n",
    });
  });
  await sample(page);
  await expect(page).toHaveTitle("Lisbon, at your pace · Voyager");
  const first = page.locator(".timeline-item").first();
  await expect(first).toContainText("$40.00–$60.00 est. · group of 2");
  await expect(page.locator(".budget-overview")).toContainText("$90.00–$110.00");
  await expect(first).toContainText("planned");
  await page.screenshot({ path: "/tmp/voyager-price-ranges-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "/tmp/voyager-price-ranges-mobile.png", fullPage: true });
  expect(
    (await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze())
      .violations,
  ).toEqual([]);
  await page.getByRole("button", { name: "Pastéis de Belém", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("$20.00–$30.00 USD per person");
  await page.getByRole("button", { name: "Edit activity", exact: true }).click();
  await page.getByLabel("Duration (minutes)", { exact: true }).fill("90");
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(first).toContainText("$40.00–$60.00 est. · group of 2");
  await page.getByRole("button", { name: "Options for Pastéis de Belém", exact: true }).click();
  await page.getByRole("menuitem", { name: "Edit or move", exact: true }).click();
  await page.getByLabel("Cost (USD)", { exact: true }).fill("25");
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(first).toContainText("$50.00 · group of 2");
  expect(consoleErrors).toEqual([]);
});
test("Profile edits the username and confirms password changes in a dialog", async ({
  page,
  context,
}) => {
  const profile = await register(context);
  await page.goto("/account");
  await expect(page.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Saved trips", level: 2 })).toBeVisible();
  await expect(page.getByText("No saved trips yet.", { exact: true })).toBeVisible();
  const settings = page.getByRole("region", { name: "Account settings" });
  await expect(settings.getByLabel("Username", { exact: true })).toHaveCount(0);
  await settings
    .getByRole("button", { name: `Edit username: ${profile.username}`, exact: true })
    .click();
  const username = `amber_${randomUUID().slice(0, 8)}`;
  const usernameInput = settings.getByLabel("Username", { exact: true });
  await expect(usernameInput).toBeFocused();
  await usernameInput.fill("UnsavedName");
  await usernameInput.press("Escape");
  const originalEdit = settings.getByRole("button", {
    name: `Edit username: ${profile.username}`,
    exact: true,
  });
  await expect(originalEdit).toBeFocused();
  await originalEdit.click();
  await usernameInput.fill(username);
  await usernameInput.press("Enter");
  await expect(page.getByLabel(`Account: ${username}`, { exact: true })).toContainText("A");
  await expect(
    settings.getByRole("button", { name: `Edit username: ${username}`, exact: true }),
  ).toBeFocused();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);

  const trigger = settings.getByRole("button", { name: "Change password", exact: true });
  const dialog = page.getByRole("dialog", { name: "Change password", exact: true });
  const currentPassword = dialog.getByLabel("Current password", { exact: true });
  const newPassword = dialog.getByLabel("New password", { exact: true });
  const confirmPassword = dialog.getByLabel("Confirm password", { exact: true });
  const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(dialog).toHaveCount(0);
  await trigger.click();
  await expect(confirmPassword).toBeVisible();
  await confirmPassword.fill("Unsaved-confirmation");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(confirmPassword).toHaveValue("");

  await currentPassword.fill("wrong-password");
  await newPassword.fill("Updated-disposable-12345");
  await confirmPassword.fill("Different-disposable-12345");
  await confirm.click();
  await expect(dialog.getByText("The new passwords don’t match.", { exact: true })).toBeVisible();
  await expect(confirmPassword).toBeFocused();
  await confirmPassword.fill("Updated-disposable-12345");
  await confirm.click();
  await expect(
    dialog.getByRole("alert").filter({ hasText: "current password doesn't match" }),
  ).toBeVisible();
  await currentPassword.fill("Disposable-test-12345");
  await confirm.click();
  await expect(page.getByText("Password changed.", { exact: true })).toBeVisible();
  await expect(dialog).toHaveCount(0);
});

test("Google stops keep canonical identity, attribution and reference-only draft recovery", async ({
  page,
}) => {
  let generated = makeDemoTrip(defaultTripInput())!;
  await page.route("**/api/planner/generate", async (route) => {
    generated = makeDemoTrip(route.request().postDataJSON())!;
    generated.days[0].activities[0] = {
      ...generated.days[0].activities[0],
      name: "Temple Court",
      address: "5 Beekman St, NY 10038",
      googlePlaceId: "canonical-google-id",
      placeId: "canonical-google-id",
      sources: [
        {
          provider: "google",
          id: "canonical-google-id",
          url: "https://www.google.com/maps",
          retrievedAt: new Date().toISOString(),
        },
      ],
    };
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: JSON.stringify({ type: "result", itinerary: generated }) + "\n",
    });
  });
  await sample(page);
  await expect(
    page.locator(".timeline-item").first().getByText("Google Maps", { exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => sessionStorage.getItem("voyager:draft:v1")))
    .toContain("Saved Google place");
  const stored = await page.evaluate(() => sessionStorage.getItem("voyager:draft:v1")!);
  expect(stored).not.toContain("Temple Court");
  expect(stored).not.toContain("5 Beekman");
  let refreshes = 0;
  await page.route("**/api/places/refresh", async (route) => {
    refreshes++;
    expect(route.request().postDataJSON().itinerary.days[0].activities[0]).toMatchObject({
      name: "Saved Google place",
      googlePlaceId: "canonical-google-id",
      location: null,
    });
    generated.days[0].activities[0].name = "Temple Court current listing";
    await route.fulfill({ json: { itinerary: generated } });
  });
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Temple Court current listing", exact: true }),
  ).toBeVisible();
  expect(refreshes).toBe(1);
  await page.route("**/api/places/resolve", (route) =>
    route.fulfill({
      json: {
        candidate: {
          id: "resolved-google-id",
          googlePlaceId: "resolved-google-id",
          name: "Canonical restaurant",
          category: "food",
          address: "Verified Google address",
          location: { lat: 38.7, lng: -9.1 },
          openingHours: null,
          hours: null,
          source: {
            provider: "google",
            id: "resolved-google-id",
            url: "https://www.google.com/maps",
            retrievedAt: new Date().toISOString(),
          },
        },
      },
    }),
  );
  await page.getByRole("button", { name: "Add activity", exact: true }).click();
  await page.getByLabel("Activity name", { exact: true }).fill("Old restaurant name");
  await page.getByLabel("Location or address", { exact: true }).fill("Some address");
  await page.getByRole("button", { name: "Find location", exact: true }).click();
  await expect(page.getByLabel("Activity name", { exact: true })).toHaveValue(
    "Canonical restaurant",
  );
  await expect(page.getByLabel("Location or address", { exact: true })).toHaveValue(
    "Verified Google address",
  );
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Canonical restaurant", exact: true }),
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: "test-results/google-first-mobile.png", fullPage: true });
  const audit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa"])
    .analyze();
  expect(audit.violations).toEqual([]);
});
