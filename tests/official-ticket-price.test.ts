import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  officialTicketPrice,
  type OfficialTicketPageCache,
} from "@/lib/server/official-ticket-price";

const mocks = vi.hoisted(() => ({
  demo: vi.fn(),
  website: vi.fn(),
  pages: vi.fn(),
  extract: vi.fn(),
}));
vi.mock("@/lib/server/config", () => ({ isDemo: mocks.demo }));
vi.mock("@/lib/server/google", () => ({ googleOfficialWebsite: mocks.website }));
vi.mock("@/lib/server/official-ticket-pages", async (original) => ({
  ...(await original<typeof import("@/lib/server/official-ticket-pages")>()),
  loadOfficialTicketPages: mocks.pages,
}));
vi.mock("@/lib/server/official-ticket-extraction", () => ({
  extractOfficialVenuePrice: mocks.extract,
}));

const website = "https://museum.example/";
const page = {
  url: "https://museum.example/admission",
  lines: ["Adult general admission: CAD 25 per person"],
};
const quote = { amount: 2500, currency: "CAD", sourceUrl: page.url, evidence: page.lines[0] };
const visitDate = "2026-12-12";

beforeEach(() => {
  mocks.demo.mockReset().mockReturnValue(false);
  mocks.website.mockReset().mockResolvedValue(website);
  mocks.pages.mockReset().mockResolvedValue([page]);
  mocks.extract.mockReset().mockResolvedValue(quote);
});

describe("official ticket price lookup", () => {
  it("uses the server-resolved website, checks the trip date, and returns the source with the quote", async () => {
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        requestId: "test-request",
      }),
    ).resolves.toEqual({
      status: "found",
      price: { ...quote, checkedAt: expect.any(String) },
    });
    const signal = mocks.website.mock.calls[0][1];
    expect(mocks.website).toHaveBeenCalledWith("place_id", signal);
    expect(mocks.pages).toHaveBeenCalledWith(website, signal, { includeMenu: false });
    expect(mocks.extract).toHaveBeenCalledWith([page], visitDate, {
      signal,
      requestId: "test-request",
    });
  });

  it("offers the website for manual checking when the price cannot be verified", async () => {
    mocks.extract.mockResolvedValue(null);
    await expect(
      officialTicketPrice("place_id", visitDate, { signal: new AbortController().signal }),
    ).resolves.toEqual({ status: "unavailable", website });
  });

  it("collects the official page's context for an unpriced visit from the existing read", async () => {
    const publicWebsite = "https://museum.org/";
    const visitPage = {
      url: "https://museum.org/visit",
      lines: [],
      estimateLines: ["Visit the museum's galleries and its collection of maritime history."],
    };
    mocks.pages.mockResolvedValue([visitPage]);
    mocks.extract.mockResolvedValue(null);
    const onWebsiteEvidence = vi.fn();
    const pageCache: OfficialTicketPageCache = new Map();
    for (const date of [visitDate, "2026-12-13"]) {
      await expect(
        officialTicketPrice("place_id", date, {
          signal: new AbortController().signal,
          website: publicWebsite,
          pageCache,
          onWebsiteEvidence,
        }),
      ).resolves.toEqual({ status: "unavailable", website: publicWebsite });
    }
    expect(mocks.pages).toHaveBeenCalledOnce();
    expect(mocks.pages).toHaveBeenCalledWith(publicWebsite, expect.any(AbortSignal), {
      includeMenu: false,
      includeEstimateContext: true,
    });
    expect(onWebsiteEvidence).toHaveBeenCalledTimes(2);
    expect(onWebsiteEvidence).toHaveBeenCalledWith({
      sourceUrl: visitPage.url,
      lines: visitPage.estimateLines,
    });
  });

  it("uses explicit free public admission without consuming an estimation call", async () => {
    const sourceUrl = "https://museum.org/visit";
    const evidence = "General admission is free and open to the public.";
    mocks.pages.mockResolvedValue([{ url: sourceUrl, lines: [evidence] }]);
    const reportEvidence = vi.fn();
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        website: "https://museum.org/",
        freeVisitContext: { currency: "EUR", exteriorVisit: false },
        onWebsiteEvidence: reportEvidence,
      }),
    ).resolves.toEqual({
      status: "found",
      price: {
        amount: 0,
        currency: "EUR",
        freeVisit: "admission",
        sourceUrl,
        evidence,
        checkedAt: expect.any(String),
      },
    });
    expect(mocks.extract).not.toHaveBeenCalled();
    expect(reportEvidence).not.toHaveBeenCalled();
  });

  it("keeps a park's general admission free when an optional amenity charges its own fee", async () => {
    const website = "https://publicpark.org/";
    const evidence = "No, there is not an admission fee for the park.";
    mocks.pages.mockResolvedValue([
      {
        url: `${website}faq`,
        lines: ["Is there an admission fee for the park?", evidence, "Skate rentals cost USD 19."],
      },
    ]);
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        website,
        freeVisitContext: { currency: "USD", exteriorVisit: false, parkVisit: true },
      }),
    ).resolves.toMatchObject({
      status: "found",
      price: { amount: 0, freeVisit: "admission", sourceUrl: `${website}faq` },
    });
    expect(mocks.pages).toHaveBeenCalledWith(website, expect.any(AbortSignal), {
      includeMenu: false,
      includeEstimateContext: true,
      includeParkContext: true,
    });
    expect(mocks.extract).not.toHaveBeenCalled();
  });

  it("skips provider and website requests in demo mode", async () => {
    mocks.demo.mockReturnValue(true);
    await expect(
      officialTicketPrice("place_id", visitDate, { signal: new AbortController().signal }),
    ).resolves.toEqual({ status: "unavailable", website: null });
    expect(mocks.website).not.toHaveBeenCalled();
    expect(mocks.pages).not.toHaveBeenCalled();
    expect(mocks.extract).not.toHaveBeenCalled();
  });

  it("shares website discovery and fetched pages across dates only within the caller's cache", async () => {
    const pageCache: OfficialTicketPageCache = new Map();
    const first = officialTicketPrice("place_id", visitDate, {
      signal: new AbortController().signal,
      pageCache,
    });
    const second = officialTicketPrice("place_id", "2026-12-13", {
      signal: new AbortController().signal,
      pageCache,
    });
    expect((await Promise.all([first, second])).every((result) => result.status === "found")).toBe(
      true,
    );
    expect(mocks.website).toHaveBeenCalledOnce();
    expect(mocks.pages).toHaveBeenCalledOnce();
    expect(mocks.extract.mock.calls.map((call) => call[1])).toEqual([visitDate, "2026-12-13"]);
    await officialTicketPrice("place_id", visitDate, { signal: new AbortController().signal });
    expect(mocks.website).toHaveBeenCalledTimes(2);
    expect(mocks.pages).toHaveBeenCalledTimes(2);
  });

  it("does not retain rejected website loads in a caller-owned cache", async () => {
    const pageCache: OfficialTicketPageCache = new Map();
    mocks.pages.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        pageCache,
      }),
    ).rejects.toThrow("unavailable");
    expect(pageCache.size).toBe(0);
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        pageCache,
      }),
    ).resolves.toMatchObject({ status: "found" });
    expect(mocks.website).toHaveBeenCalledTimes(2);
  });

  it("reuses an official website from initial place search without another Google lookup", async () => {
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        website,
      }),
    ).resolves.toMatchObject({ status: "found" });
    expect(mocks.website).not.toHaveBeenCalled();
    expect(mocks.pages).toHaveBeenCalledWith(website, expect.any(AbortSignal), {
      includeMenu: false,
    });
  });

  it.each([null, "", "   "])(
    "treats a prechecked missing website %j as unavailable without repeating discovery",
    async (missingWebsite) => {
      await expect(
        officialTicketPrice("place_id", visitDate, {
          signal: new AbortController().signal,
          website: missingWebsite,
        }),
      ).resolves.toEqual({ status: "unavailable", website: null });
      expect(mocks.website).not.toHaveBeenCalled();
      expect(mocks.pages).not.toHaveBeenCalled();
      expect(mocks.extract).not.toHaveBeenCalled();
    },
  );

  it.each(["set-meal", "standard-activity"] as const)(
    "extracts %s prices from an independent server-known website without Google discovery",
    async (kind) => {
      mocks.extract.mockResolvedValue({ ...quote, kind });
      await expect(
        officialTicketPrice("geoapify:venue/42", visitDate, {
          signal: new AbortController().signal,
          website: `  ${website}  `,
          kind,
        }),
      ).resolves.toMatchObject({ status: "found", price: { ...quote, kind } });
      expect(mocks.website).not.toHaveBeenCalled();
      expect(mocks.pages).toHaveBeenCalledWith(website, expect.any(AbortSignal), {
        includeMenu: kind === "set-meal",
      });
      expect(mocks.extract).toHaveBeenCalledWith(
        [page],
        visitDate,
        expect.objectContaining({ kind }),
      );
    },
  );

  it("does not try Google discovery for an invalid Google ID without a known website", async () => {
    await expect(
      officialTicketPrice("geoapify:venue/42", visitDate, { signal: new AbortController().signal }),
    ).resolves.toEqual({ status: "unavailable", website: null });
    expect(mocks.website).not.toHaveBeenCalled();
    expect(mocks.pages).not.toHaveBeenCalled();
    expect(mocks.extract).not.toHaveBeenCalled();
  });

  it("shares guarded page loading across price kinds but extracts each kind independently", async () => {
    const pageCache: OfficialTicketPageCache = new Map();
    for (const kind of ["set-meal", "standard-activity"] as const) {
      await officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        pageCache,
        website,
        kind,
      });
    }
    expect(mocks.pages).toHaveBeenCalledOnce();
    expect(mocks.extract.mock.calls.map((call) => call[2].kind)).toEqual([
      "set-meal",
      "standard-activity",
    ]);
    expect(mocks.website).not.toHaveBeenCalled();
  });

  it("passes independent menu evidence to the price fallback if no fixed price was verified", async () => {
    const menuPage = {
      url: "https://restaurant.example/food/",
      lines: [],
      menuLines: ["Food Menu", "Main Courses", "Grilled salmon CAD 34", "Beef tenderloin CAD 48"],
    };
    mocks.pages.mockResolvedValue([menuPage]);
    mocks.extract.mockResolvedValue(null);
    const onMenuEvidence = vi.fn();
    const pageCache: OfficialTicketPageCache = new Map();
    await officialTicketPrice("place_id", visitDate, {
      signal: new AbortController().signal,
      pageCache,
      website,
    });
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        pageCache,
        website,
        kind: "set-meal",
        onMenuEvidence,
      }),
    ).resolves.toMatchObject({ status: "unavailable" });
    expect(mocks.pages).toHaveBeenCalledTimes(2);
    expect(onMenuEvidence).toHaveBeenCalledWith({
      sourceUrl: menuPage.url,
      currency: "CAD",
      items: expect.arrayContaining([{ label: "Grilled salmon", amount: 3400 }]),
    });
  });

  it("honors a prechecked missing website even if the request cache contains an older page load", async () => {
    const pageCache: OfficialTicketPageCache = new Map();
    await officialTicketPrice("place_id", visitDate, {
      signal: new AbortController().signal,
      pageCache,
      website,
    });
    await expect(
      officialTicketPrice("place_id", visitDate, {
        signal: new AbortController().signal,
        pageCache,
        website: null,
      }),
    ).resolves.toEqual({ status: "unavailable", website: null });
    expect(mocks.pages).toHaveBeenCalledOnce();
    expect(mocks.extract).toHaveBeenCalledOnce();
  });

  it("stops before inference when the caller cancels the website lookup", async () => {
    const controller = new AbortController();
    mocks.pages.mockImplementation(async () => {
      controller.abort();
      return [page];
    });
    await expect(
      officialTicketPrice("place_id", visitDate, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.extract).not.toHaveBeenCalled();
  });
});
