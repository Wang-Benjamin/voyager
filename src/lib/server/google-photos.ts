import "server-only";
import { z } from "zod";
import { googlePhotoPlaceIdSchema, type PlacePhotoResult } from "../domain/place-photo";
import { isDemo, limit, required } from "./config";
import { AppError } from "./errors";
import { providerJson } from "./http";
import { consumeQuota } from "./quotas";

const detailsSchema = z.object({
  id: z.string(),
  photos: z.array(z.unknown()).max(10).optional(),
});
const photoSchema = z.object({
  name: z.string().max(8192),
  widthPx: z.number().int().positive().max(100000),
  heightPx: z.number().int().positive().max(100000),
  googleMapsUri: z.string().max(8192).optional(),
  authorAttributions: z
    .array(
      z.object({
        displayName: z.string().trim().min(1).max(300),
        uri: z.string().max(8192).optional(),
        photoUri: z.string().max(8192).optional(),
      }),
    )
    .max(20)
    .optional(),
});
const mediaSchema = z.object({
  name: z.string().optional(),
  photoUri: z.string().min(1).max(8192),
});

function invalidPhoto(): never {
  throw new AppError(
    502,
    "PLACE_PHOTO_INVALID",
    "This place photo is temporarily unavailable. Please try again later.",
    true,
  );
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  return result.success ? result.data : invalidPhoto();
}

function httpsUrl(value: string | undefined): URL | null {
  if (!value) return null;
  try {
    const url = new URL(value.startsWith("//") ? `https:${value}` : value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

function googleImageUrl(value: string | undefined, key: string) {
  const url = httpsUrl(value);
  if (
    !url ||
    !(
      url.hostname === "googleusercontent.com" || url.hostname.endsWith(".googleusercontent.com")
    ) ||
    url.toString().includes(key)
  )
    return null;
  return url.toString();
}

export async function googlePhoto(
  placeId: string,
  signal?: AbortSignal,
): Promise<PlacePhotoResult> {
  if (!googlePhotoPlaceIdSchema.safeParse(placeId).success)
    throw new AppError(400, "PLACE_ID", "This place reference isn't valid.");
  signal?.throwIfAborted();
  if (isDemo()) return { photo: null };

  const key = required("GOOGLE_MAPS_SERVER_API_KEY");
  const headers = { "X-Goog-Api-Key": key };
  await consumeQuota(
    "google_photo_metadata",
    limit("GOOGLE_PLACES_PHOTO_METADATA_MONTHLY_LIMIT", 700),
    "month",
  );
  signal?.throwIfAborted();
  const details = parse(
    detailsSchema,
    await providerJson<unknown>(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`,
      { headers: { ...headers, "X-Goog-FieldMask": "id,photos" }, signal },
      6000,
    ),
  );
  signal?.throwIfAborted();
  if (details.id !== placeId) invalidPhoto();
  if (!details.photos?.length) return { photo: null };

  // The first API photo is the cover; do not reorder it or fetch the gallery.
  const photo = parse(photoSchema, details.photos[0]);
  const prefix = `places/${placeId}/photos/`;
  if (!photo.name.startsWith(prefix) || !/^[a-zA-Z0-9_-]+$/.test(photo.name.slice(prefix.length)))
    invalidPhoto();
  signal?.throwIfAborted();
  await consumeQuota("google_photos", limit("GOOGLE_PLACES_PHOTOS_MONTHLY_LIMIT", 700), "month");
  signal?.throwIfAborted();
  const media = parse(
    mediaSchema,
    await providerJson<unknown>(
      `https://places.googleapis.com/v1/${photo.name}/media?maxWidthPx=1200&skipHttpRedirect=true`,
      { headers, signal },
      6000,
    ),
  );
  signal?.throwIfAborted();
  if (media.name && media.name !== `${photo.name}/media`) invalidPhoto();
  const url = googleImageUrl(media.photoUri, key);
  if (!url) invalidPhoto();
  const mapsUrl = httpsUrl(photo.googleMapsUri)?.toString();

  return {
    photo: {
      url,
      width: photo.widthPx,
      height: photo.heightPx,
      ...(mapsUrl && !mapsUrl.includes(key) ? { mapsUrl } : {}),
      authors: (photo.authorAttributions ?? []).map((author) => {
        const authorUrl = httpsUrl(author.uri)?.toString();
        const avatarUrl = googleImageUrl(author.photoUri, key);
        return {
          name: author.displayName,
          url: authorUrl && !authorUrl.includes(key) ? authorUrl : null,
          ...(avatarUrl ? { avatarUrl } : {}),
        };
      }),
    },
  };
}
