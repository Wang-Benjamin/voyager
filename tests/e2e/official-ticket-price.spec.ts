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

test("keeps free park admission separate from a paid amenity when applying an alternative", async ({
  page,
}) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.input.destination = "Chicago, USA";
  trip.input.currency = "USD";
  trip.input.travelers = 2;
  const day = trip.days[0];
  const primary = day.activities.find(
    (activity) => activity.category !== "food" && activity.alternatives?.length,
  )!;
  const alternative = primary.alternatives![0];
  trip.days = [day];
  trip.input.endDate = day.date;
  day.activities = [primary];
  primary.alternatives = [alternative];
  primary.name = "Lincoln Park public grounds";
  primary.description = "Walk through the public park grounds.";
  primary.category = "nature";
  primary.placeId = "lincoln_park_grounds";
  primary.googlePlaceId = "lincoln_park_grounds";
  primary.startTime = "09:00";
  primary.duration = 60;
  alternative.name = "Maggie Daley Park climbing wall";
  alternative.description = "A ticketed climbing-wall session with its own admission fee.";
  alternative.recommendationReason = "A paid activity instead of a general park walk.";
  alternative.category = "other";
  alternative.placeId = "maggie_daley_climbing_wall";
  alternative.googlePlaceId = "maggie_daley_climbing_wall";
  const primarySource = "https://park.example/grounds";
  const alternativeSource = "https://park.example/climbing";
  for (const place of [primary, alternative]) {
    place.cost = null;
    place.costRange = null;
    place.priceLevel = null;
    place.costStatus = "unknown";
    place.hours = null;
    place.openingHours = null;
    place.location = { lat: 41.8824, lng: -87.6195 };
    delete place.priceEstimate;
  }
  primary.officialTicket = {
    amount: 0,
    currency: "EUR",
    freeVisit: "admission",
    evidence:
      "Admission to the public park grounds is free. Optional activities charge separately.",
    sourceUrl: primarySource,
    checkedAt: "2026-12-07T12:00:00Z",
    visitDate: day.date,
  };
  alternative.officialTicket = {
    amount: 1500,
    currency: "USD",
    kind: "standard-activity",
    evidence: "Standard climbing-wall session: USD 15 per person.",
    sourceUrl: alternativeSource,
    checkedAt: "2026-12-07T12:00:00Z",
    visitDate: day.date,
  };
  const requests: string[] = [];
  await page.route("**/api/session", (route) =>
    route.fulfill({ json: { mode: "connected", profile: null, needsProfile: false } }),
  );
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { mode: "connected", mapsKey: null, mapId: null } }),
  );
  await page.route("**/api/places/photo", (route) => route.fulfill({ json: { photo: null } }));
  await page.route("**/api/places/details", (route) => {
    const { activity } = route.request().postDataJSON() as {
      activity: { name: string; googlePlaceId: string };
    };
    return route.fulfill({
      json: {
        placeId: activity.googlePlaceId,
        name: activity.name,
        rating: null,
        ratingCount: null,
        hours: [],
        priceLevel: null,
        website: "https://park.example/",
        mapsUrl: null,
        reviews: [],
      },
    });
  });
  page.on("request", (request) => {
    if (request.url().includes("/api/places/ticket-price")) requests.push(request.url());
  });
  await page.addInitScript(
    (draft) => sessionStorage.setItem("voyager:draft:v1", draft),
    JSON.stringify(trip),
  );
  await page.goto("/");

  await expect(page.locator(".budget-overview")).toContainText("$0.00");
  await page.getByRole("button", { name: primary.name, exact: true }).click();
  const details = page.getByRole("dialog", { name: primary.name, exact: true });
  await expect(
    details.locator(".detail-facts").getByText("Free admission", { exact: true }),
  ).toBeVisible();
  await expect(
    details.locator(".official-ticket-price").getByText("Free admission", { exact: true }),
  ).toBeVisible();
  await expect(details.getByText(primary.officialTicket.evidence, { exact: true })).toBeVisible();
  await expect(details.getByRole("link", { name: "View official visit source" })).toHaveAttribute(
    "href",
    primarySource,
  );
  await expect(details.getByText(/Checked Dec 7, 2026/)).toContainText(day.date);
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();

  await page.getByRole("button", { name: `Options for ${primary.name}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "Find an alternative", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Choose an alternative" });
  const radio = picker.getByRole("radio", { name: alternative.name, exact: true });
  const card = picker
    .locator(".alternative-pick-option")
    .filter({ has: page.getByRole("radio", { name: alternative.name, exact: true }) });
  await expect(
    card.getByText("$30.00 official standard activity fee · group of 2", { exact: true }),
  ).toBeVisible();
  await expect(
    card.getByText("Published standard activity fee: $15.00 USD per person", { exact: true }),
  ).toBeVisible();
  await expect(card.getByRole("link", { name: "View official price source" })).toHaveAttribute(
    "href",
    alternativeSource,
  );
  await expect(card.getByText("Free admission", { exact: true })).toHaveCount(0);
  await expect(card.getByText("Free to view", { exact: true })).toHaveCount(0);
  await expect(radio).not.toBeChecked();
  await radio.check();
  const preview = picker.getByRole("region", { name: "Replacement preview" });
  await expect(preview.getByText("$0.00", { exact: true })).toBeVisible();
  await expect(preview.getByText("$30.00", { exact: true })).toBeVisible();
  await picker.getByRole("button", { name: "Apply replacement", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(page.locator(".budget-overview")).toContainText("$30.00");
  await expect
    .poll(() =>
      page.evaluate(() => {
        const draft = JSON.parse(sessionStorage.getItem("voyager:draft:v1")!);
        const selected = draft.days[0].activities[0];
        return {
          placeId: selected.googlePlaceId,
          amount: selected.officialTicket?.amount,
          sourceUrl: selected.officialTicket?.sourceUrl,
          freeVisit: selected.officialTicket?.freeVisit ?? null,
        };
      }),
    )
    .toEqual({
      placeId: alternative.googlePlaceId,
      amount: 1500,
      sourceUrl: alternativeSource,
      freeVisit: null,
    });
  await page.getByRole("button", { name: alternative.name, exact: true }).click();
  const paidDetails = page.getByRole("dialog", { name: alternative.name, exact: true });
  await expect(
    paidDetails.getByText("Published standard activity fee: $15.00 USD per person", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    paidDetails.getByRole("link", { name: "View official price source" }),
  ).toHaveAttribute("href", alternativeSource);
  await expect(paidDetails.getByText("Free admission", { exact: true })).toHaveCount(0);
  expect(requests).toEqual([]);
});
