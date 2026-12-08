import { test, expect } from "@playwright/test";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";

test("shows stored meal prices immediately for the current activity and alternatives", async ({
  page,
}) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.currency = "CAD";
  trip.input.travelers = 2;
  const day = trip.days[0];
  const primary = day.activities.find((activity) => activity.alternatives?.length)!;
  const alternative = primary.alternatives![0];
  day.activities = [primary];
  primary.alternatives = [alternative];
  const primarySource = "https://restaurant.example/menu";
  const alternativeSource = "https://alternative.example/lunch";
  for (const [index, place] of [primary, alternative].entries()) {
    place.category = "food";
    place.googlePlaceId = `restaurant_${index}`;
    place.cost = null;
    place.costRange = null;
    place.priceLevel = null;
    place.costStatus = "unknown";
  }
  primary.officialTicket = {
    amount: 2500,
    currency: "CAD",
    kind: "set-meal",
    evidence: "Set lunch: CAD 25 per person",
    sourceUrl: primarySource,
    checkedAt: "2026-12-07T12:00:00Z",
    visitDate: day.date,
  };
  alternative.priceEstimate = {
    min: 1500,
    max: 1500,
    currency: "CAD",
    basis: "person",
    method: "ai",
    scope: "official-menu",
    sourceUrl: alternativeSource,
    estimatedAt: "2026-12-07T12:00:00Z",
  };
  const requests: string[] = [];
  const initialDraft = JSON.stringify(trip);

  await page.route("**/api/session", (route) =>
    route.fulfill({ json: { mode: "connected", profile: null, needsProfile: false } }),
  );
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { mode: "connected", mapsKey: null, mapId: null } }),
  );
  await page.route("**/api/places/photo", (route) => route.fulfill({ json: { photo: null } }));
  await page.route("**/api/places/details", (route) =>
    route.fulfill({
      json: {
        placeId: primary.googlePlaceId,
        name: primary.name,
        rating: null,
        ratingCount: null,
        hours: [],
        priceLevel: null,
        website: "https://restaurant.example/",
        mapsUrl: null,
        reviews: [],
      },
    }),
  );
  page.on("request", (request) => {
    if (request.url().includes("/api/places/ticket-price")) requests.push(request.url());
  });
  await page.addInitScript(
    (draft) => sessionStorage.setItem("voyager:draft:v1", draft),
    initialDraft,
  );

  await page.goto("/");
  await expect(page.locator(".budget-overview")).toContainText("50.00");
  await page.getByRole("button", { name: primary.name, exact: true }).click();
  const details = page.getByRole("dialog", { name: primary.name, exact: true });
  await expect(details.getByText("Published set meal: CA$25.00 CAD per person")).toBeVisible();
  await expect(details.locator(`a[href="${primarySource}"]`)).toBeVisible();
  await expect(details.getByRole("button", { name: "Check official ticket price" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();

  await page.getByRole("button", { name: `Options for ${primary.name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Find an alternative", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Choose an alternative" });
  await expect(picker.getByText("CA$30.00 menu estimate · group of 2")).toBeVisible();
  await expect(picker.getByRole("link", { name: "View official menu" })).toHaveAttribute(
    "href",
    alternativeSource,
  );
  await expect(picker.getByRole("button", { name: "Check official ticket price" })).toHaveCount(0);
  await expect(
    picker.getByRole("radio", { name: alternative.name, exact: true }),
  ).not.toBeChecked();
  await picker.getByRole("radio", { name: alternative.name, exact: true }).check();
  await expect(picker.getByText("Replacement preview", { exact: true })).toBeVisible();
  await picker.getByRole("button", { name: "Apply replacement", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(page.locator(".budget-overview")).toContainText("30.00");
  expect(requests).toEqual([]);
});
