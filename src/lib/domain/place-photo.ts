import { z } from "zod";

export const googlePhotoPlaceIdSchema = z
  .string()
  .min(1)
  .max(300)
  .regex(/^[a-zA-Z0-9_-]+$/, "This place reference isn't valid.");

export type PlacePhoto = {
  url: string;
  width: number;
  height: number;
  authors: { name: string; url: string | null; avatarUrl?: string }[];
  mapsUrl?: string;
};

export type PlacePhotoResult = { photo: PlacePhoto | null };
