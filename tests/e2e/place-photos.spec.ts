import { test, expect } from "@playwright/test";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";

test("itinerary photos share their cover with details and fit desktop and phone screens", async ({
  page,
}, testInfo) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  trip.days.forEach((day) => {
    day.activities.forEach((activity, index) => {
      activity.googlePlaceId = `photo_${day.id.replaceAll("-", "_")}_${index}`;
    });
  });
  const first = trip.days[0].activities[0];
  const calls: string[] = [];
  await page.route("**/api/session", (route) =>
    route.fulfill({ json: { mode: "connected", profile: null, needsProfile: false } }),
  );
  await page.route("**/api/config", (route) =>
    route.fulfill({ json: { mode: "connected", mapsKey: null, mapId: null } }),
  );
  await page.route("**/api/places/photo", (route) => {
    const { placeId } = route.request().postDataJSON() as { placeId: string };
    calls.push(placeId);
    return route.fulfill({
      json: {
        photo: {
          url: `https://lh3.googleusercontent.com/${placeId}`,
          width: 1200,
          height: 800,
          authors: [{ name: "Sample photographer", url: "https://maps.google.com/contrib/test" }],
        },
      },
    });
  });
  await page.route("https://lh3.googleusercontent.com/**", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="1200" height="800" fill="#347e84"/><path d="M0 600L350 240L650 500L950 200L1200 520V800H0Z" fill="#bad5bd"/></svg>',
    }),
  );
  await page.addInitScript((value) => {
    sessionStorage.setItem("voyager:draft:v1", JSON.stringify(value));
  }, trip);
  await page.goto("/");
  const thumbnail = page.locator(".place-photo-thumbnail img").first();
  await expect(thumbnail).toBeVisible();
  await expect(thumbnail).toHaveAttribute(
    "src",
    `https://lh3.googleusercontent.com/${first.googlePlaceId}`,
  );
  await expect(thumbnail).toHaveJSProperty("naturalWidth", 1200);
  await expect(
    page.locator(".place-photo-thumbnail").first().getByText("Google Maps"),
  ).toBeVisible();
  await expect(
    page
      .locator(".place-photo-thumbnail")
      .first()
      .getByRole("link", { name: "Sample photographer" }),
  ).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("photos-desktop.png"), fullPage: true });

  await page.getByRole("button", { name: first.name, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: first.name });
  await expect(dialog.locator(".place-photo-preview img")).toHaveAttribute(
    "src",
    `https://lh3.googleusercontent.com/${first.googlePlaceId}`,
  );
  await expect(dialog.getByRole("link", { name: "Sample photographer" })).toHaveCount(0);
  const openPhoto = dialog.getByRole("button", { name: `View photo of ${first.name}` });
  await openPhoto.click();
  const expanded = page.getByRole("dialog", { name: `Photo of ${first.name}` });
  await expect(expanded.getByRole("link", { name: "Sample photographer" })).toBeVisible();
  await expect(expanded.getByRole("img", { name: first.name, exact: true })).toBeVisible();
  expect(calls.filter((id) => id === first.googlePlaceId)).toHaveLength(1);
  await page.keyboard.press("Escape");
  await expect(expanded).toHaveCount(0);
  await expect(openPhoto).toBeFocused();
  await page.keyboard.press("Escape");
  const persisted = await page.evaluate(() => sessionStorage.getItem("voyager:draft:v1"));
  expect(persisted).not.toContain("googleusercontent.com");
  expect(persisted).not.toContain("Sample photographer");

  await page.setViewportSize({ width: 375, height: 812 });
  await expect(thumbnail).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await page.screenshot({ path: testInfo.outputPath("photos-phone.png"), fullPage: true });
  await page.getByRole("button", { name: first.name, exact: true }).click();
  await expect(dialog.locator(".place-photo-preview img")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});
