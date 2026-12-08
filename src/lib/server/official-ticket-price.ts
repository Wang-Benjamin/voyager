import "server-only";
import type {
  OfficialMenuEvidence,
  OfficialTicketPage,
  OfficialTicketPriceResult,
  OfficialPriceKind,
  OfficialWebsiteEvidence,
} from "../domain/official-ticket-price";
import { isDemo } from "./config";
import { googlePhotoPlaceIdSchema } from "../domain/place-photo";
import { googleOfficialWebsite } from "./google";
import { loadOfficialTicketPages, websitePriceEvidence } from "./official-ticket-pages";
import { extractOfficialVenuePrice } from "./official-ticket-extraction";
import { freeOfficialVisit } from "./official-free-visit";
import { menuPriceEvidence } from "./official-menu-evidence";

// Caller-owned, request-lifetime cache only. Never persist website/page contents.
type PageLoad = {
  includesMenu: boolean;
  includesEstimateContext: boolean;
  includesParkContext: boolean;
  task: Promise<{ website: string | null; pages: OfficialTicketPage[] }>;
};
export type OfficialTicketPageCache = Map<string, PageLoad>;

export async function officialTicketPrice(
  placeId: string,
  visitDate: string,
  options: {
    signal: AbortSignal;
    requestId?: string;
    pageCache?: OfficialTicketPageCache;
    website?: string | null;
    kind?: OfficialPriceKind;
    onMenuEvidence?: (evidence: OfficialMenuEvidence) => void;
    onWebsiteEvidence?: (evidence: OfficialWebsiteEvidence) => void;
    freeVisitContext?: { currency: string; exteriorVisit: boolean; parkVisit?: boolean };
  },
): Promise<OfficialTicketPriceResult> {
  options.signal.throwIfAborted();
  if (isDemo()) return { status: "unavailable", website: null };
  if (options.website !== undefined && !options.website?.trim())
    return { status: "unavailable", website: null };
  if (options.website === undefined && !googlePhotoPlaceIdSchema.safeParse(placeId).success)
    return { status: "unavailable", website: null };
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(20000)]);
  const includeMenu = options.kind === "set-meal";
  const includeEstimateContext = Boolean(options.onWebsiteEvidence || options.freeVisitContext);
  const includeParkContext = Boolean(options.freeVisitContext?.parkVisit);
  let website: string | null = null;
  try {
    let loadedPages = options.pageCache?.get(placeId);
    if (
      !loadedPages ||
      (includeMenu && !loadedPages.includesMenu) ||
      (includeEstimateContext && !loadedPages.includesEstimateContext) ||
      (includeParkContext && !loadedPages.includesParkContext)
    ) {
      const pageOptions = {
        includeMenu: includeMenu || Boolean(loadedPages?.includesMenu),
        ...((includeEstimateContext || loadedPages?.includesEstimateContext) && {
          includeEstimateContext: true,
        }),
        ...((includeParkContext || loadedPages?.includesParkContext) && {
          includeParkContext: true,
        }),
      };
      const task = (async () => {
        const officialWebsite =
          options.website === undefined
            ? await googleOfficialWebsite(placeId, signal)
            : options.website?.trim() || null;
        signal.throwIfAborted();
        return {
          website: officialWebsite,
          pages: officialWebsite
            ? await loadOfficialTicketPages(officialWebsite, signal, pageOptions)
            : [],
        };
      })();
      loadedPages = {
        includesMenu: pageOptions.includeMenu,
        includesEstimateContext: Boolean(pageOptions.includeEstimateContext),
        includesParkContext: Boolean(pageOptions.includeParkContext),
        task,
      };
      options.pageCache?.set(placeId, loadedPages);
      void task.catch(() => {
        if (options.pageCache?.get(placeId)?.task === task) options.pageCache.delete(placeId);
      });
    }
    const loaded = await loadedPages.task;
    website = loaded.website;
    if (!website) return { status: "unavailable", website: null };
    const pages = loaded.pages;
    signal.throwIfAborted();
    if (!options.kind && options.freeVisitContext) {
      const freeVisit = freeOfficialVisit(pages, visitDate, options.freeVisitContext);
      if (freeVisit)
        return {
          status: "found",
          price: {
            ...freeVisit,
            amount: 0,
            currency: options.freeVisitContext.currency,
            checkedAt: new Date().toISOString(),
          },
        };
    }
    if (options.onWebsiteEvidence) {
      const evidence = websitePriceEvidence(pages);
      if (evidence) options.onWebsiteEvidence(evidence);
    }
    if (includeMenu && options.onMenuEvidence) {
      const menu = menuPriceEvidence(pages);
      if (menu) options.onMenuEvidence(menu);
    }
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
