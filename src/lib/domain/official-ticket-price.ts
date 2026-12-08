import { z } from "zod";

export const officialPriceKindSchema = z.enum(["set-meal", "standard-activity"]);
export type OfficialPriceKind = z.infer<typeof officialPriceKindSchema>;
export const officialFreeVisitSchema = z.enum(["admission", "public-viewing"]);
export type OfficialFreeVisit = z.infer<typeof officialFreeVisitSchema>;

export const officialPriceSourceUrlSchema = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Use a public HTTPS source URL without credentials.");

export const officialTicketQuoteSchema = z
  .object({
    amount: z.number().int().nonnegative().max(1000000000),
    currency: z.string().regex(/^[A-Z]{3}$/),
    evidence: z.string().trim().min(1).max(1200),
    sourceUrl: officialPriceSourceUrlSchema,
    checkedAt: z.iso.datetime(),
    visitDate: z.iso.date(),
    kind: officialPriceKindSchema.optional(),
    freeVisit: officialFreeVisitSchema.optional(),
  })
  .strict()
  .refine((price) => !price.freeVisit || (price.amount === 0 && !price.kind), {
    message: "A free visit must have zero admission cost.",
    path: ["freeVisit"],
  });

export type OfficialTicketQuote = z.infer<typeof officialTicketQuoteSchema>;

export type OfficialTicketPage = {
  url: string;
  lines: string[];
  menuLines?: string[];
  estimateLines?: string[];
};

export type OfficialWebsiteEvidence = { sourceUrl: string; lines: string[] };

export type OfficialMenuEvidence = {
  sourceUrl: string;
  currency: string;
  items: { label: string; amount: number; lunchOnly?: true }[];
};

export type OfficialTicketPrice = Omit<OfficialTicketQuote, "visitDate">;

export function officialPriceLabel(kind?: OfficialPriceKind): string {
  if (kind === "set-meal") return "set meal";
  if (kind === "standard-activity") return "standard activity fee";
  return "adult admission";
}

export type OfficialTicketPriceResult =
  | { status: "found"; price: OfficialTicketPrice }
  | { status: "unavailable"; website: string | null };
