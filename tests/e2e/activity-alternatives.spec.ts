import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { defaultTripInput, makeDemoTrip } from "../../src/lib/domain/demo";
import type { Plan } from "../../src/lib/domain/schema";

test("saved alternatives and AI price provenance survive reopening and a duration edit", async ({
  page,
  context,
}, testInfo) => {
  const trip = makeDemoTrip(defaultTripInput())!;
  const primary = trip.days[0].activities[0];
  const editedDuration = primary.duration + 15;
  // Synthetic generated metadata exercises persistence; ordinary demo generation has no AI pricing.
  primary.cost = null;
  primary.costRange = null;
  primary.costStatus = "unknown";
  primary.priceEstimate = {
    min: 1500,
    max: 2500,
    currency: "EUR",
    basis: "person",
    estimatedAt: "2026-12-07T00:00:00Z",
    method: "ai",
    scope: "city-category",
  };
  const alternatives = primary.alternatives!;
  expect(alternatives.length).toBeGreaterThanOrEqual(2);
  expect(alternatives.length).toBeLessThanOrEqual(3);
  const username = `Options_${randomUUID().replaceAll("-", "").slice(0, 9)}`;
  const signup = await context.request.post("/api/auth", {
    headers: { "X-Forwarded-For": "198.51.100.72" },
    data: { username, email: `${username}@example.test`, password: "Disposable-test-12345" },
  });
  expect(signup.ok()).toBe(true);
  await page.addInitScript((value) => {
    if (!sessionStorage.getItem("voyager:draft:v1"))
      sessionStorage.setItem("voyager:draft:v1", JSON.stringify(value));
  }, trip);
  await page.goto("/");
  await page.getByRole("button", { name: primary.name, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: primary.name, exact: true });
  const section = dialog.getByRole("region", { name: "Alternatives", exact: true });
  await expect(section.getByRole("listitem")).toHaveCount(alternatives.length);
  for (const alternative of alternatives) {
    const option = section.getByRole("listitem").filter({
      has: page.getByText(alternative.name, { exact: true }),
    });
    await expect(option.getByText(alternative.name, { exact: true })).toBeVisible();
    await expect(option.getByText(alternative.recommendationReason, { exact: true })).toBeVisible();
    await expect(
      option.getByRole("link", {
        name: `Search for ${alternative.name} in Google Maps`,
        exact: true,
      }),
    ).toHaveAttribute("href", /^https:\/\/www\.google\.com\/maps\/search\//);
  }
  await expect(
    dialog.getByText(/Rough AI estimate for Lisbon and this activity category/),
  ).toBeVisible();
  await expect(section.getByRole("button")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Save trip", exact: true }).click();
  await expect(page).toHaveURL(/\/trips\//);
  const planId = new URL(page.url()).pathname.split("/").at(-1)!;
  async function savedPrimary() {
    const response = await context.request.get(`/api/plans/${planId}`);
    expect(response.ok()).toBe(true);
    const { plan } = (await response.json()) as { plan: Plan };
    return plan.days[0].activities[0];
  }
  const saved = await savedPrimary();
  expect(saved.priceEstimate).toEqual(primary.priceEstimate);
  expect(saved.alternatives).toEqual(alternatives);

  await page.reload();
  await page.getByRole("button", { name: primary.name, exact: true }).click();
  await expect(section.getByRole("listitem")).toHaveCount(alternatives.length);
  await expect(
    dialog.getByText(/Rough AI estimate for Lisbon and this activity category/),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Edit activity", exact: true }).click();
  await page.getByLabel("Duration (minutes)", { exact: true }).fill(String(editedDuration));
  await page.getByRole("button", { name: "Save activity", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const edited = await savedPrimary();
  expect(edited.duration).toBe(editedDuration);
  expect(edited.priceEstimate).toEqual(primary.priceEstimate);
  expect(edited.alternatives).toEqual(alternatives);

  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("button", { name: primary.name, exact: true }).click();
  await expect(section.getByRole("listitem")).toHaveCount(alternatives.length);
  await section.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("alternatives-phone.png"), fullPage: true });
});
