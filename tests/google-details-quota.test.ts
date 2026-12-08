import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultTripInput, makeDemoTrip } from "@/lib/domain/demo";
import { googleDetails } from "@/lib/server/google";
import { googlePlace } from "@/lib/server/google-places";
import { FileRepository, repository } from "@/lib/server/repository";

vi.mock("@/lib/server/repository", async (original) => ({
  ...(await original<typeof import("@/lib/server/repository")>()),
  repository: vi.fn(),
}));

const request = vi.fn<typeof fetch>();
const activity = {
  ...makeDemoTrip(defaultTripInput())!.days[0].activities[0],
  googlePlaceId: "quota_place",
};
const month = () => new Date().toISOString().slice(0, 7);
const key = (counter = "google_details") => `${counter}_${month()}`;
let directory: string;
let store: FileRepository;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "voyager-google-quota-"));
  store = new FileRepository(directory);
  vi.mocked(repository).mockReturnValue(store);
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", "test-only-placeholder-key");
  vi.stubEnv("GOOGLE_PLACES_DETAILS_MONTHLY_LIMIT", undefined);
  vi.stubEnv("GOOGLE_PLACES_REVIEWS_MONTHLY_LIMIT", undefined);
  request.mockReset().mockImplementation(async () =>
    Response.json({
      id: activity.googlePlaceId,
      displayName: { text: "Test place" },
      location: { latitude: 40.7, longitude: -74 },
    }),
  );
  vi.stubGlobal("fetch", request);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function seed(count: number, counter = "google_details") {
  await store.transaction(async (tx) => {
    tx.set("usage", key(counter), { count, bucket: month() });
  });
}

describe("shared Google Place Details monthly allowance", () => {
  it.each([
    { label: "default", value: undefined },
    { label: "configured", value: "1000" },
    { label: "capped", value: "2000" },
  ])(
    "continues past 700 and blocks both details paths at 1,000 with $label limits",
    async ({ value }) => {
      vi.stubEnv("GOOGLE_PLACES_DETAILS_MONTHLY_LIMIT", value);
      await seed(700);
      await expect(googleDetails(activity, false)).resolves.toMatchObject({ name: "Test place" });
      await expect(googlePlace(activity.googlePlaceId, "other")).resolves.toMatchObject({
        name: "Test place",
      });
      expect(await store.get("usage", key())).toMatchObject({ count: 702 });

      await seed(999);
      await googlePlace(activity.googlePlaceId, "other");
      await expect(googleDetails(activity, false)).rejects.toHaveProperty("code", "QUOTA_REACHED");
      await expect(googlePlace(activity.googlePlaceId, "other")).rejects.toHaveProperty(
        "code",
        "QUOTA_REACHED",
      );
      expect(await store.get("usage", key())).toMatchObject({ count: 1000 });
      expect(request).toHaveBeenCalledTimes(3);
    },
  );

  it("honors a lower configured allowance across both details paths", async () => {
    vi.stubEnv("GOOGLE_PLACES_DETAILS_MONTHLY_LIMIT", "850");
    await seed(849);
    await googleDetails(activity, false);
    await expect(googlePlace(activity.googlePlaceId, "other")).rejects.toHaveProperty(
      "code",
      "QUOTA_REACHED",
    );
    expect(await store.get("usage", key())).toMatchObject({ count: 850 });
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps reviews on their separate 700-request allowance", async () => {
    await seed(700);
    await seed(699, "google_reviews");
    await googleDetails(activity, true);
    await expect(googleDetails(activity, true)).rejects.toHaveProperty("code", "QUOTA_REACHED");
    await googleDetails(activity, false);
    expect(await store.get("usage", key("google_reviews"))).toMatchObject({ count: 700 });
    expect(await store.get("usage", key())).toMatchObject({ count: 701 });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
