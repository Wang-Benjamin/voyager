import "server-only";
import type {
  OfficialTicketPage,
  OfficialTicketPriceResult,
  OfficialPriceKind,
} from "../domain/official-ticket-price";
import { isDemo } from "./config";
import { googlePhotoPlaceIdSchema } from "../domain/place-photo";
import { googleOfficialWebsite } from "./google";
import { loadOfficialTicketPages } from "./official-ticket-pages";
import { extractOfficialVenuePrice } from "./official-ticket-extraction";

// Caller-owned, request-lifetime cache only. Never persist website/page contents.
export type OfficialTicketPageCache = Map<
  string,
  Promise<{ website: string | null; pages: OfficialTicketPage[] }>
>;

export async function officialTicketPrice(
  placeId: string,
  visitDate: string,
  options: {
    signal: AbortSignal;
    requestId?: string;
    pageCache?: OfficialTicketPageCache;
    website?: string | null;
    kind?: OfficialPriceKind;
  },
): Promise<OfficialTicketPriceResult> {
  options.signal.throwIfAborted();
  if (isDemo()) return { status: "unavailable", website: null };
  if (options.website !== undefined && !options.website?.trim())
    return { status: "unavailable", website: null };
  if (options.website === undefined && !googlePhotoPlaceIdSchema.safeParse(placeId).success)
    return { status: "unavailable", website: null };
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(20000)]);
  let website: string | null = null;
  try {
    let pagesTask = options.pageCache?.get(placeId);
    if (!pagesTask) {
      pagesTask = (async () => {
        const officialWebsite =
          options.website === undefined
            ? await googleOfficialWebsite(placeId, signal)
            : options.website?.trim() || null;
        signal.throwIfAborted();
        return {
          website: officialWebsite,
          pages: officialWebsite ? await loadOfficialTicketPages(officialWebsite, signal) : [],
        };
      })();
      options.pageCache?.set(placeId, pagesTask);
      const currentTask = pagesTask;
      void pagesTask.catch(() => {
        if (options.pageCache?.get(placeId) === currentTask) options.pageCache.delete(placeId);
      });
    }
    const loaded = await pagesTask;
    website = loaded.website;
    if (!website) return { status: "unavailable", website: null };
    const pages = loaded.pages;
    signal.throwIfAborted();
    const quote = await extractOfficialVenuePrice(pages, visitDate, {
      signal,
      requestId: options.requestId,
      ...(options.kind && { kind: options.kind }),
    });
    signal.throwIfAborted();
    if (quote) return { status: "found", price: { ...quote, checkedAt: new Date().toISOString() } };
  } catch (error) {
    options.signal.throwIfAborted();
    if (!signal.aborted) throw error;
  }
  return { status: "unavailable", website };
}
