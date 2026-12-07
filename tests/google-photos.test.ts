import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { googlePhoto } from "@/lib/server/google-photos";
import { AppError } from "@/lib/server/errors";
import { consumeQuota } from "@/lib/server/quotas";

vi.mock("@/lib/server/quotas", () => ({ consumeQuota: vi.fn() }));
const request = vi.fn<typeof fetch>();
const placeId = "ChIJ_test-place";
const key = "test-only-private-photo-key";
const resource = `places/${placeId}/photos/first_photo`;
const imageUrl = "https://lh3.googleusercontent.com/first-photo=w1200";
const photo = {
  name: resource,
  widthPx: 4000,
  heightPx: 3000,
  googleMapsUri: "https://www.google.com/maps/place/test/data=photo",
  authorAttributions: [
    {
      displayName: "Photo author",
      uri: "//maps.google.com/maps/contrib/123",
      photoUri: "//lh3.googleusercontent.com/photo-author",
    },
    {
      displayName: "Other author",
      uri: "javascript:alert(1)",
      photoUri: "https://example.org/img",
    },
  ],
};

beforeEach(() => {
  request.mockReset();
  vi.mocked(consumeQuota).mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("fetch", request);
  vi.stubEnv("APP_MODE", "connected");
  vi.stubEnv("GOOGLE_MAPS_SERVER_API_KEY", key);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function responses(first: unknown = photo, url = imageUrl) {
  request
    .mockResolvedValueOnce(
      Response.json({ id: placeId, photos: [first, { name: "unused-second-photo" }] }),
    )
    .mockResolvedValueOnce(Response.json({ name: `${resource}/media`, photoUri: url }));
}

describe("Google place cover photos", () => {
  it("loads only the first photo and returns its dimensions and safe author links", async () => {
    responses();
    const result = await googlePhoto(placeId);
    expect(result).toEqual({
      photo: {
        url: imageUrl,
        width: 4000,
        height: 3000,
        mapsUrl: photo.googleMapsUri,
        authors: [
          {
            name: "Photo author",
            url: "https://maps.google.com/maps/contrib/123",
            avatarUrl: "https://lh3.googleusercontent.com/photo-author",
          },
          { name: "Other author", url: null },
        ],
      },
    });
    expect(request).toHaveBeenCalledTimes(2);
    const [detailsUrl, detailsOptions] = request.mock.calls[0];
    expect(String(detailsUrl)).toBe(`https://places.googleapis.com/v1/places/${placeId}`);
    expect(new Headers(detailsOptions?.headers).get("X-Goog-FieldMask")).toBe("id,photos");
    const [mediaUrl] = request.mock.calls[1];
    expect(String(mediaUrl)).toBe(
      `https://places.googleapis.com/v1/${resource}/media?maxWidthPx=1200&skipHttpRedirect=true`,
    );
    for (const [url, options] of request.mock.calls) {
      expect(String(url)).not.toContain(key);
      expect(new Headers(options?.headers).get("X-Goog-Api-Key")).toBe(key);
      expect(options).toMatchObject({ cache: "no-store", redirect: "error" });
    }
    expect(JSON.stringify(result)).not.toContain(key);
    expect(consumeQuota).toHaveBeenNthCalledWith(1, "google_photo_metadata", 700, "month");
    expect(consumeQuota).toHaveBeenNthCalledWith(2, "google_photos", 700, "month");
  });

  it.each([[], undefined])(
    "returns no photo without making a media request: %j",
    async (photos) => {
      request.mockResolvedValueOnce(Response.json({ id: placeId, photos }));
      expect(await googlePhoto(placeId)).toEqual({ photo: null });
      expect(request).toHaveBeenCalledOnce();
      expect(consumeQuota).toHaveBeenCalledOnce();
    },
  );

  it("does not contact Google or reserve provider quota in demo mode", async () => {
    vi.stubEnv("APP_MODE", "demo");
    expect(await googlePhoto(placeId)).toEqual({ photo: null });
    expect(request).not.toHaveBeenCalled();
    expect(consumeQuota).not.toHaveBeenCalled();
  });

  it.each(["", "a/b", "a?key=secret", "a%2Fb", "with space", "a".repeat(301)])(
    "rejects an invalid place ID before fetching: %s",
    async (id) => {
      await expect(googlePhoto(id)).rejects.toMatchObject({ status: 400, code: "PLACE_ID" });
      expect(request).not.toHaveBeenCalled();
      expect(consumeQuota).not.toHaveBeenCalled();
    },
  );

  it.each([
    "places/another_place/photos/photo",
    `${resource}/../other`,
    `${resource}?key=unexpected`,
    `places/${placeId}/photos/`,
    `places/${placeId}/photos/%2e%2e`,
  ])("rejects an unrelated or malformed photo resource: %s", async (name) => {
    responses({ ...photo, name });
    await expect(googlePhoto(placeId)).rejects.toMatchObject({ code: "PLACE_PHOTO_INVALID" });
    expect(request).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledOnce();
  });

  it("rejects metadata for a different place", async () => {
    request.mockResolvedValueOnce(Response.json({ id: "another_place", photos: [photo] }));
    await expect(googlePhoto(placeId)).rejects.toMatchObject({ code: "PLACE_PHOTO_INVALID" });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([0, -10, 1.5, 100001])("rejects unusable image dimensions: %s", async (widthPx) => {
    responses({ ...photo, widthPx });
    await expect(googlePhoto(placeId)).rejects.toMatchObject({ code: "PLACE_PHOTO_INVALID" });
    expect(request).toHaveBeenCalledOnce();
  });

  it.each([
    "https://attacker.test/photo",
    "https://lh3.googleusercontent.com.attacker.test/photo",
    "http://lh3.googleusercontent.com/photo",
    "https://user:password@lh3.googleusercontent.com/photo",
    "https://lh3.googleusercontent.com:8443/photo",
    `https://lh3.googleusercontent.com/photo?key=${key}`,
  ])("rejects an unsafe returned image URL: %s", async (url) => {
    responses(photo, url);
    await expect(googlePhoto(placeId)).rejects.toMatchObject({
      status: 502,
      code: "PLACE_PHOTO_INVALID",
      retryable: true,
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rejects a media response bound to another photo", async () => {
    request
      .mockResolvedValueOnce(Response.json({ id: placeId, photos: [photo] }))
      .mockResolvedValueOnce(
        Response.json({ name: `places/${placeId}/photos/another/media`, photoUri: imageUrl }),
      );
    await expect(googlePhoto(placeId)).rejects.toMatchObject({ code: "PLACE_PHOTO_INVALID" });
  });

  it.each([1, 2])(
    "does not fetch past a rejected provider quota reservation %i",
    async (failure) => {
      responses();
      if (failure === 2) vi.mocked(consumeQuota).mockResolvedValueOnce(undefined);
      vi.mocked(consumeQuota).mockRejectedValueOnce(
        new AppError(429, "QUOTA_REACHED", "Photo allowance reached.", true),
      );
      await expect(googlePhoto(placeId)).rejects.toMatchObject({
        status: 429,
        code: "QUOTA_REACHED",
      });
      expect(request).toHaveBeenCalledTimes(failure - 1);
    },
  );

  it("honors lower monthly allowances and caps larger configured values", async () => {
    vi.stubEnv("GOOGLE_PLACES_PHOTO_METADATA_MONTHLY_LIMIT", "25");
    vi.stubEnv("GOOGLE_PLACES_PHOTOS_MONTHLY_LIMIT", "999999");
    responses();
    await googlePhoto(placeId);
    expect(consumeQuota).toHaveBeenNthCalledWith(1, "google_photo_metadata", 25, "month");
    expect(consumeQuota).toHaveBeenNthCalledWith(2, "google_photos", 700, "month");
  });

  it("keeps provider failures as errors rather than reporting a missing photo", async () => {
    request.mockResolvedValueOnce(Response.json({ error: { code: 403 } }, { status: 403 }));
    await expect(googlePhoto(placeId)).rejects.toMatchObject({
      status: 503,
      code: "PROVIDER_SETUP",
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it("retrieves fresh metadata on each call without retaining photo names or URLs", async () => {
    responses();
    await googlePhoto(placeId);
    responses();
    await googlePhoto(placeId);
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[0][0]).toBe(request.mock.calls[2][0]);
  });

  it("reserves no quota or network work for a request that was already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(googlePhoto(placeId, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(consumeQuota).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("cancels an in-flight metadata request without reserving or fetching Photo Media", async () => {
    const controller = new AbortController();
    request.mockImplementationOnce((_url, options) => {
      const signal = options?.signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const pending = googlePhoto(placeId, controller.signal);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(consumeQuota).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledWith("google_photo_metadata", 700, "month");
  });

  it("stops before the media fetch if cancelled while its quota reservation is pending", async () => {
    const controller = new AbortController();
    responses();
    vi.mocked(consumeQuota)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => controller.abort());
    await expect(googlePhoto(placeId, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(request).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledTimes(2);
  });
});
