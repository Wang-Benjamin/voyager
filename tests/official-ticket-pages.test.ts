import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { brotliCompressSync, gzipSync } from "node:zlib";
import type { IncomingMessage, ClientRequest } from "node:http";
import type { RequestOptions } from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOfficialTicketPages, websitePriceEvidence } from "@/lib/server/official-ticket-pages";
import type { OfficialTicketPage } from "@/lib/domain/official-ticket-price";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ request: mocks.request }));

type Fixture = {
  html?: string;
  body?: Buffer;
  status?: number;
  headers?: Record<string, string>;
  peer?: string;
  hang?: boolean;
};
const fixtures = new Map<string, Fixture>();
const requests: { options: RequestOptions; destroy: ReturnType<typeof vi.fn> }[] = [];
const signal = () => new AbortController().signal;
const simple = (amount = 25) =>
  `<main><h1>Tickets and admission</h1><p>Adult general admission USD ${amount}.00</p></main>`;
const root = "https://venue.org/";

beforeEach(() => {
  fixtures.clear();
  requests.splice(0);
  mocks.lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mocks.request
    .mockReset()
    .mockImplementation(
      (options: RequestOptions, callback: (response: IncomingMessage) => void) => {
        const emitter = new EventEmitter();
        let response: PassThrough | undefined;
        let destroyed = false;
        const destroy = vi.fn(() => {
          destroyed = true;
          response?.destroy();
          return req;
        });
        const req = Object.assign(emitter, {
          destroy,
          end: vi.fn(() => {
            queueMicrotask(() => {
              if (destroyed) return;
              const fixture = fixtures.get(`${options.hostname}${options.path}`) ??
                fixtures.get(String(options.path)) ?? { html: simple() };
              options.lookup!(String(options.hostname), { all: true }, (error, records, family) => {
                if (error) {
                  emitter.emit("error", error);
                  return;
                }
                const address = Array.isArray(records) ? records[0].address : records;
                const socket = Object.assign(new EventEmitter(), {
                  remoteAddress: fixture.peer ?? address,
                  family,
                  authorized: true,
                });
                emitter.emit("socket", socket);
                socket.emit("secureConnect");
                if (destroyed || fixture.hang) return;
                response = Object.assign(new PassThrough(), {
                  statusCode: fixture.status ?? 200,
                  headers: { "content-type": "text/html; charset=utf-8", ...fixture.headers },
                  complete: true,
                });
                callback(response as unknown as IncomingMessage);
                if (!response.destroyed)
                  response.end(fixture.body ?? Buffer.from(fixture.html ?? simple()));
              });
            });
            return req;
          }),
        });
        requests.push({ options, destroy });
        return req as unknown as ClientRequest;
      },
    );
});
afterEach(() => vi.useRealTimers());

describe("safe official ticket page reading", () => {
  it("discovers ticket anchors in navigation/footer, reads at most two same-site links and excludes their menu prices", async () => {
    fixtures.set("/", {
      html: `<html><head><title>Museum</title></head><body>
      <nav><a href="/tickets">Tickets</a><span>Adult admission USD 999.00</span></nav>
      <main><h1>Our museum</h1><a href="/visit">Plan your visit</a></main>
      <footer><a href="/admission">Admission prices</a><span>Adult admission USD 888.00</span></footer>
      </body></html>`,
    });
    fixtures.set("/tickets", {
      html: `<main><h1>Ticket prices</h1><table><tr><td>Adult standard admission</td><td>USD 25.00</td><td>Online booking only</td></tr></table></main>`,
    });
    fixtures.set("/admission", { html: simple(30) });
    const pages = await loadOfficialTicketPages(root, signal());
    expect(requests.map(({ options }) => options.path)).toEqual(["/", "/tickets", "/admission"]);
    expect(pages.map((page) => page.url)).toEqual([root, `${root}tickets`, `${root}admission`]);
    expect(pages[1].lines.join(" ")).toContain(
      "Adult standard admission | USD 25.00 | Online booking only",
    );
    expect(JSON.stringify(pages)).not.toMatch(/999|888/);
  });

  it("pins the HTTPS lookup to the validated public IP while preserving the official hostname and TLS SNI", async () => {
    mocks.lookup
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const pages = await loadOfficialTicketPages(root, signal());
    expect(pages).toHaveLength(1);
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith("venue.org", {
      all: true,
      verbatim: true,
    });
    const { options } = requests[0];
    expect(options).toMatchObject({
      hostname: "venue.org",
      servername: "venue.org",
      port: 443,
      family: 4,
      agent: false,
      method: "GET",
    });
    const answer = vi.fn();
    options.lookup!("venue.org", { all: false }, answer);
    expect(answer).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    expect(options.headers).not.toHaveProperty("Authorization");
    expect(options.headers).not.toHaveProperty("Cookie");
    expect(options.headers).not.toHaveProperty("Referer");
  });

  it("prioritizes restaurant menu and pricing HTML within the same two-link allowance", async () => {
    fixtures.set("/", {
      html: `<nav>
      <a href="/visit">Visit us</a><a href="/experiences">Experiences</a>
      <a href="/menus.pdf">Set menu PDF</a><a href="https://elsewhere.org/menu">Menu</a>
      <a href="/restaurant/set-menu">Set menu</a><a href="/pricing">Pricing</a>
      <span>Set menu per person USD 999</span></nav><main>Welcome to our restaurant.</main>`,
    });
    fixtures.set("/restaurant/set-menu", {
      html: `<main><h1>Set lunch menu</h1><p>USD 35.00 per person</p><p>Drinks excluded. Service fee 10% extra.</p></main>`,
    });
    fixtures.set("/pricing", {
      html: `<main><h1>Regular dining prices</h1><p>Three-course dinner USD 48.00 per person</p><p>Minimum two diners.</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal());
    expect(requests.map(({ options }) => options.path)).toEqual([
      "/",
      "/restaurant/set-menu",
      "/pricing",
    ]);
    const menu = pages.find((page) => page.url.endsWith("/restaurant/set-menu"))!;
    expect(menu.lines).toEqual([
      "Set lunch menu",
      "USD 35.00 per person",
      "Drinks excluded. Service fee 10% extra.",
    ]);
    expect(JSON.stringify(pages)).not.toContain("999");
    expect(pages.find((page) => page.url.endsWith("/pricing"))!.lines).toContain(
      "Minimum two diners.",
    );
  });

  it("finds regular activities and fees and retains adjacent standard participation prices", async () => {
    fixtures.set("/", {
      html: `<main><a href="/visit">Visit</a><a href="/activities">Activities and experiences</a>
      <a href="/participation-fees">Participation fees</a></main>`,
    });
    fixtures.set("/activities", {
      html: `<main><h1>Activities</h1><h2>Standard pottery workshop</h2><p>EUR 28.00 per person</p><p>Materials included. Booking required.</p></main>`,
    });
    fixtures.set("/participation-fees", {
      html: `<main><h1>Participation fees</h1><p>Regular session</p><p>EUR 28.00</p><p>Weekday rate only.</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal());
    expect(requests.map(({ options }) => options.path)).toEqual([
      "/",
      "/participation-fees",
      "/activities",
    ]);
    const activity = pages.find((page) => page.url.endsWith("/activities"))!;
    expect(activity.lines).toContain("EUR 28.00 per person");
    expect(activity.lines).toContain("Materials included. Booking required.");
    const fees = pages.find((page) => page.url.endsWith("/participation-fees"))!;
    expect(fees.lines).toContain("EUR 28.00");
    expect(fees.lines).toContain("Weekday rate only.");
  });

  it("keeps bounded menu titles/prices and same-site Canadian location context only when requested", async () => {
    fixtures.set("/", {
      html: `<nav><a href="/food/">FOOD</a><span>Lunch Prix Fixe 999</span></nav><main>Welcome</main><footer><p>130 King St West, Toronto, ON</p><p>Special burger USD 888</p></footer>`,
    });
    fixtures.set("/food/", {
      html: `<main><h2>SIGNATURE ENTREES</h2><h6>Smash Burger</h6><h6>26</h6><p>Aged cheddar and burger sauce</p><h2>Water &amp; Earth</h2><h6>King Salmon</h6><h6>39</h6></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeMenu: true });
    expect(requests.map(({ options }) => options.path)).toEqual(["/", "/food/"]);
    expect(pages[0].menuLines).toContain("130 King St West, Toronto, ON");
    expect(pages[1].menuLines).toEqual([
      "Menu section: SIGNATURE ENTREES",
      "Menu section: Smash Burger",
      "Menu section: 26",
      "Aged cheddar and burger sauce",
      "Menu section: Water & Earth",
      "Menu section: King Salmon",
      "Menu section: 39",
    ]);
    expect(JSON.stringify(pages)).not.toMatch(/999|888/);
  });

  it("raises only food HTML byte limits while retaining default non-food limits", async () => {
    fixtures.set("/", {
      html: `<main><h2>Mains</h2><p>Smash Burger 26 CAD</p></main><!--${"x".repeat(300000)}-->`,
    });
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    const pages = await loadOfficialTicketPages(root, signal(), { includeMenu: true });
    expect(pages[0].menuLines).toContain("Smash Burger 26 CAD");
    fixtures.set("/", { html: `<!--${"x".repeat(524288)}-->` });
    expect(await loadOfficialTicketPages(root, signal(), { includeMenu: true })).toEqual([]);
  });

  it("retains the aggregate food byte cap and bounded menu text", async () => {
    const padding = `<!--${"x".repeat(390000)}-->`;
    const menu = `<main><h2>Mains</h2><p>Smash Burger 26 CAD</p></main>`;
    fixtures.set("/", {
      html: `${menu}<a href="/food/">Food</a><a href="/menus/">Menus</a>${padding}`,
    });
    fixtures.set("/food/", { html: menu + padding });
    fixtures.set("/menus/", { html: menu + padding });
    expect(await loadOfficialTicketPages(root, signal(), { includeMenu: true })).toHaveLength(2);
    expect(requests).toHaveLength(3);
    fixtures.set("/", {
      html: `<main><h2>Mains</h2>${Array(321).fill("<p>Smash Burger</p>").join("")}</main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeMenu: true });
    expect(pages.every((page) => page.menuLines === undefined)).toBe(true);
  });

  it("optionally retains a museum description without explicit prices and excludes hidden/navigation/UI content", async () => {
    fixtures.set("/", {
      html: `<html><head><title>Do not use head metadata as visible evidence</title></head><body>
      <nav><p>A museum tour from USD 999 runs across the entire city.</p></nav>
      <main><h1>Harbour Heritage Museum</h1><p>Our collection explores the harbour's industrial heritage through restored ships and interactive galleries.</p>
      <p>Guided tours introduce the people and technology behind the waterfront's changing landscape.</p>
      <p hidden>Museum admission USD 888 for a private exhibit.</p>
      <p aria-hidden="true">Museum admission USD 777 for hidden visitors.</p>
      <p style="display:none">Museum admission USD 666 in a hidden gallery.</p>
      <button>Book a museum tour for USD 555</button>
      <div role="navigation"><p>A museum experience for USD 444 belongs in navigation.</p></div>
      <p class="sr-only">Press Space to choose a museum admission of USD 333.</p>
      <form><p>Museum visit USD 222 for a private booking.</p></form>
      <script>museum ticket USD 111</script></main>
      <footer><p>Visit our other museum for USD 100.</p></footer></body></html>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    const evidence = websitePriceEvidence(pages);
    expect(evidence).toEqual({
      sourceUrl: root,
      lines: [
        "Harbour Heritage Museum",
        "Our collection explores the harbour's industrial heritage through restored ships and interactive galleries.",
        "Guided tours introduce the people and technology behind the waterfront's changing landscape.",
      ],
    });
    expect(JSON.stringify(evidence)).not.toMatch(
      /999|888|777|666|555|444|333|222|111|100|metadata/,
    );
    expect(requests).toHaveLength(1);
    expect(pages[0].menuLines).toBeUndefined();
  });

  it("keeps no-price description collection opt-in and does not enlarge normal download limits", async () => {
    const html = `<main><h1>Local Heritage Museum</h1><p>Our collection celebrates the city's craft traditions through restored tools and archival photographs.</p></main>`;
    fixtures.set("/", { html });
    const baseline = await loadOfficialTicketPages(root, signal());
    expect(baseline.every((page) => page.estimateLines === undefined)).toBe(true);
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(pages[0].estimateLines).toContain("Local Heritage Museum");
    expect(pages[0].lines).toEqual(baseline[0]?.lines ?? []);
    fixtures.set("/", { html: `${html}<!--${"x".repeat(262144)}-->` });
    expect(await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true })).toEqual(
      [],
    );
  });

  it("retains Japanese and Chinese no-space descriptions while excluding localized UI text", async () => {
    const japanese = "江戸の暮らしを伝える道具や建物の模型を通じて昔の街並みを紹介しています。";
    const chinese = "这里通过传统工艺和历史建筑模型展示城市居民过去的日常生活与地方特色。";
    fixtures.set("/", {
      html: `<main><p>${japanese}</p><p>${chinese}</p><p>メニューを開くとすべての観光ツアーをご覧いただけます。</p><p>请点击此处查看所有博物馆参观门票和用户登录选项。</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(websitePriceEvidence(pages)).toEqual({ sourceUrl: root, lines: [japanese, chinese] });
    expect(requests).toHaveLength(1);
  });

  it.each([
    "Free to visit",
    "Free admission",
    "Open to the public",
    "Public art",
    "Outdoor sculpture",
    "Public plaza",
    "Sidewalk marker",
  ])("retains short visitor access evidence without inferring its price: %s", async (line) => {
    fixtures.set("/", { html: `<main><p>${line}</p></main>` });
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(pages[0].lines).toContain(line);
    expect(pages[0].estimateLines).toContain(line);
    expect(requests).toHaveLength(1);
  });

  it("retains adjacent fee-heading/free pairs while leaving parking and discounts out of estimate context", async () => {
    fixtures.set("/", {
      html: `<main><h2>Admission</h2><p>Free</p><p>Free parking</p><p>Discounts available</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(pages[0].lines.slice(0, 2)).toEqual(["Admission", "Free"]);
    expect(pages[0].estimateLines).toEqual(["Admission", "Free"]);
    fixtures.set("/", {
      html: `<main><h2>Visitor fee</h2><p>Free</p></main><nav><p>Free admission for newsletter signups</p></nav><p hidden>Free public access after logging in</p>`,
    });
    const next = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(next[0].lines).toEqual(["Visitor fee", "Free"]);
    expect(next[0].estimateLines).toEqual(["Visitor fee", "Free"]);
  });

  it("keeps a complete public-access sentence near a long paragraph's end as original source evidence", async () => {
    const background =
      "The work's painted steel planes reflect the artist's experiments with colour and form. ".repeat(
        16,
      );
    const access = "The public is welcome to view the outdoor sculpture at any time.";
    const paragraph = `${background}${access}`;
    fixtures.set("/", { html: `<main><p>${paragraph}</p></main>` });
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(pages[0].lines.some((line) => line.includes(access))).toBe(true);
    expect(pages[0].estimateLines!.some((line) => line.includes(access))).toBe(true);
    expect(pages[0].lines.every((line) => line.length <= 1200)).toBe(true);
    expect(pages[0].lines).not.toContain(paragraph);
    expect(pages[0].lines).toContain("[Unrelated page content omitted]");
    expect(requests).toHaveLength(1);
  });

  it("retains the entire eligible paragraph and an untruncated free-admission sentence at its end", async () => {
    const access = "Admission is free and the exhibition is open to the public.";
    const paragraph = `${"Visitors encounter restored architectural details and archival material. ".repeat(6)}${access}`;
    fixtures.set("/", { html: `<main><p>${paragraph}</p></main>` });
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(pages[0].lines).toContain(paragraph);
    expect(pages[0].estimateLines!.some((line) => line.includes(access))).toBe(true);
    expect(pages[0].estimateLines!.every((line) => line.length <= 160)).toBe(true);
  });

  it("does not drop adjacent visitor restrictions when extracting a public-access sentence from a long paragraph", async () => {
    const background =
      "The historic collection contains drawings and architectural models. ".repeat(24);
    fixtures.set("/", {
      html: `<main><p>${background}Admission is free. Members only may enter.</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    const freeEvidence = pages[0].lines.find((line) => line.includes("Admission is free."));
    expect(freeEvidence).toContain("Members only may enter.");
    expect(pages[0].estimateLines?.find((line) => line.includes("Admission is free."))).toContain(
      "Members only may enter.",
    );
  });

  it("prioritizes park admission and FAQ inside the existing follow-up limit without following commercial subvenues", async () => {
    fixtures.set("/", {
      html: `<nav>
      <a href="/activities">Activities</a><a href="/visit">Plan your visit</a>
      <a href="/restaurant-menu">Restaurant menu</a><a href="/skating-prices">Skating prices</a>
      <a href="/about">About the park</a><a href="/faq">FAQ</a><a href="/admission">Admission</a>
      </nav><main><p>A public park beside the lake.</p></main>`,
    });
    const feePolicy =
      "There is not an admission fee for the park. Fees apply to selected amenities and programs.";
    fixtures.set("/admission", { html: `<main><p>Visitor information for the park.</p></main>` });
    fixtures.set("/faq", { html: `<main><p>${feePolicy}</p></main>` });
    const pages = await loadOfficialTicketPages(root, signal(), {
      includeParkContext: true,
      includeEstimateContext: true,
    });
    expect(requests.map(({ options }) => options.path)).toEqual(["/", "/admission", "/faq"]);
    const faq = pages.find((page) => page.url.endsWith("/faq"))!;
    expect(faq.lines).toContain(feePolicy);
    expect(faq.estimateLines).toContain(feePolicy);
  });

  it("discovers FAQ then About before general park activities when no admission link exists", async () => {
    fixtures.set("/", {
      html: `<a href="/activities">Activities</a><a href="/visit">Visit</a><a href="/about">About</a><a href="/faq">Frequently asked questions</a>`,
    });
    fixtures.set("/faq", { html: `<main><p>No admission fee.</p></main>` });
    fixtures.set("/about", {
      html: `<main><p>A municipal park with walking trails and lawns.</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeParkContext: true });
    expect(requests.map(({ options }) => options.path)).toEqual(["/", "/faq", "/about"]);
    expect(pages.some((page) => page.lines.includes("No admission fee."))).toBe(true);
  });

  it("preserves existing nonpark discovery and price/activity/visit ordering without following standalone FAQ or About", async () => {
    fixtures.set("/", {
      html: `<nav><a href="/faq">FAQ</a><a href="/about">About</a><a href="/visit">Visit</a><a href="/activities">Activities</a></nav>`,
    });
    await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true });
    expect(requests.map(({ options }) => options.path)).toEqual(["/", "/activities", "/visit"]);
  });

  it("retains municipal park use, hours and trail evidence without confusing public hours with admission prices", async () => {
    const description =
      "Named one of the 2009 Great Public Spaces in America, the park protects 1,200 acres for the public's use and benefit.";
    fixtures.set("/", {
      html: `<main><p>${description}</p><h2>Park Hours</h2><p>Open</p><p>6:00 am-11:00 pm</p><p>Walking trails connect public park lawns and the lakefront.</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), {
      includeParkContext: true,
      includeEstimateContext: true,
    });
    expect(pages[0].lines).toContain(description);
    expect(pages[0].lines.join(" ")).toContain("Park Hours Open 6:00 am-11:00 pm");
    expect(pages[0].estimateLines).toEqual([
      description,
      "Park Hours",
      "Open",
      "6:00 am-11:00 pm",
      "Walking trails connect public park lawns and the lakefront.",
    ]);
  });

  it("keeps complete general park evidence when a large facility list would overflow the usual source window", async () => {
    const policy =
      "There is not an admission fee for the park. Paid amenities have separate charges.";
    const description = "This municipal park protects open space for the public's use and benefit.";
    const facilities = Array.from(
      { length: 146 },
      (_, index) =>
        `<p>A public park facility ${index} provides neighbourhood programs and recreational equipment for local families.</p>`,
    ).join("");
    fixtures.set("/", {
      html: `<main><p>${description}</p><h2>Park Hours</h2><p>Open</p><p>6:00 am-11:00 pm</p><p>${policy}</p>${facilities}</main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), {
      includeParkContext: true,
      includeEstimateContext: true,
    });
    expect(pages[0].lines).toContain(description);
    expect(pages[0].lines).toContain(policy);
    expect(pages[0].lines.length).toBeLessThanOrEqual(80);
    expect(pages[0].lines.every((line) => line.length <= 1200)).toBe(true);
    expect(pages[0].lines.join("").length).toBeLessThanOrEqual(8000);
    expect(pages[0].estimateLines!.length).toBeLessThanOrEqual(6);
  });

  it("uses the larger existing bounded allowance only for explicit park or menu requests", async () => {
    const html = `<main><p>A municipal park with walking trails and public lawns.</p></main><!--${"x".repeat(303604)}-->`;
    fixtures.set("/", { html });
    expect(await loadOfficialTicketPages(root, signal(), { includeEstimateContext: true })).toEqual(
      [],
    );
    const pages = await loadOfficialTicketPages(root, signal(), {
      includeParkContext: true,
      includeEstimateContext: true,
    });
    expect(pages[0].lines).toContain("A municipal park with walking trails and public lawns.");
    fixtures.set("/", { html: `<!--${"x".repeat(524288)}-->` });
    expect(await loadOfficialTicketPages(root, signal(), { includeParkContext: true })).toEqual([]);
  });

  it("preserves distant paid-entry and access restrictions in compact park evidence rather than selecting only public-use text", async () => {
    const facilities = Array.from(
      { length: 146 },
      (_, index) =>
        `<p>A public park facility ${index} has recreational lawns and local programs for visitors throughout the area.</p>`,
    ).join("");
    fixtures.set("/", {
      html: `<main><p>This municipal park has paths for the public's use and benefit.</p>${facilities}<p>General admission: USD 10.</p><p>Residents only may enter.</p></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeParkContext: true });
    expect(pages[0].lines).toContain("General admission: USD 10.");
    expect(pages[0].lines).toContain("Residents only may enter.");
  });

  it.each(["gzip", "br"] as const)(
    "reads a bounded %s park homepage and follows its actual same-site FAQ",
    async (encoding) => {
      const encode = encoding === "gzip" ? gzipSync : brotliCompressSync;
      const body = encode(
        Buffer.from(
          `<nav><a href="/about">About</a><a href="/about/frequently-asked-questions">Frequently Asked Questions</a></nav><main><p>A public park in the city centre.</p></main>`,
        ),
      );
      fixtures.set("/", {
        body,
        headers: { "content-encoding": encoding, "content-length": String(body.length) },
      });
      const policy =
        "No, there is not an admission fee for the park. However, there are costs associated with selected amenities.";
      fixtures.set("/about/frequently-asked-questions", { html: `<main><p>${policy}</p></main>` });
      fixtures.set("/about", {
        html: `<main><p>A municipal park with walking trails and lawns.</p></main>`,
      });
      expect(await loadOfficialTicketPages(root, signal(), { includeMenu: true })).toEqual([]);
      requests.splice(0);
      const pages = await loadOfficialTicketPages(root, signal(), {
        includeParkContext: true,
        includeEstimateContext: true,
      });
      expect(requests.map(({ options }) => options.path)).toEqual([
        "/",
        "/about/frequently-asked-questions",
        "/about",
      ]);
      expect(
        pages.find((page) => page.url.endsWith("frequently-asked-questions"))?.lines,
      ).toContain(policy);
      expect(requests[0].options.headers).toMatchObject({ "Accept-Encoding": "identity" });
    },
  );

  it.each(["gzip", "br"] as const)(
    "rejects %s expansion beyond the park per-page output allowance",
    async (encoding) => {
      const encode = encoding === "gzip" ? gzipSync : brotliCompressSync;
      const body = encode(Buffer.from(`<p>A public park.</p><!--${"x".repeat(524288)}-->`));
      expect(body.length).toBeLessThan(524288);
      fixtures.set("/", { body, headers: { "content-encoding": encoding } });
      expect(await loadOfficialTicketPages(root, signal(), { includeParkContext: true })).toEqual(
        [],
      );
      expect(requests).toHaveLength(1);
    },
  );

  it.each(["gzip", "br"] as const)(
    "caps actual %s wire bytes before decoding without Content-Length",
    async (encoding) => {
      fixtures.set("/", { body: Buffer.alloc(524289), headers: { "content-encoding": encoding } });
      expect(await loadOfficialTicketPages(root, signal(), { includeParkContext: true })).toEqual(
        [],
      );
      expect(requests[0].destroy).toHaveBeenCalled();
    },
  );

  it("shares the park aggregate decoded allowance across compressed pages", async () => {
    const padding = `<!--${"x".repeat(390000)}-->`;
    const html = `<main><p>A public park with walking trails.</p></main>`;
    fixtures.set("/", {
      body: gzipSync(
        Buffer.from(`${html}<a href="/faq">FAQ</a><a href="/about">About</a>${padding}`),
      ),
      headers: { "content-encoding": "gzip" },
    });
    fixtures.set("/faq", {
      body: brotliCompressSync(Buffer.from(`${html}${padding}`)),
      headers: { "content-encoding": "br" },
    });
    fixtures.set("/about", {
      body: gzipSync(Buffer.from(`${html}${padding}`)),
      headers: { "content-encoding": "gzip" },
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeParkContext: true });
    expect(requests).toHaveLength(3);
    expect(pages).toHaveLength(2);
    expect(pages.map((page) => page.url)).toEqual([root, `${root}faq`]);
  });

  it("preserves fatal character decoding after decompression", async () => {
    fixtures.set("/", {
      body: gzipSync(
        Buffer.from(`<main><p>A municipal park beside the café.</p></main>`, "latin1"),
      ),
      headers: { "content-encoding": "gzip", "content-type": "text/html; charset=windows-1252" },
    });
    const pages = await loadOfficialTicketPages(root, signal(), { includeParkContext: true });
    expect(pages[0].lines).toContain("A municipal park beside the café.");
    fixtures.set("/", {
      body: gzipSync(Buffer.from([0xc3, 0x28])),
      headers: { "content-encoding": "gzip" },
    });
    expect(await loadOfficialTicketPages(root, signal(), { includeParkContext: true })).toEqual([]);
  });

  it.each(["gzip, br", "deflate", "unknown"])(
    "still rejects unsupported or layered park encodings: %s",
    async (encoding) => {
      fixtures.set("/", {
        body: gzipSync(Buffer.from(`<p>A public park.</p>`)),
        headers: { "content-encoding": encoding },
      });
      expect(await loadOfficialTicketPages(root, signal(), { includeParkContext: true })).toEqual(
        [],
      );
    },
  );

  it("accepts a pinned public IPv6 peer and same-site HTTPS redirects", async () => {
    mocks.lookup.mockResolvedValue([{ address: "2606:4700:4700::1111", family: 6 }]);
    fixtures.set("www.venue.org/start", {
      status: 302,
      headers: { location: "https://venue.org/tickets" },
    });
    fixtures.set("venue.org/tickets", { html: simple() });
    const pages = await loadOfficialTicketPages("https://www.venue.org/start", signal());
    expect(pages[0].url).toBe("https://venue.org/tickets");
    expect(requests).toHaveLength(2);
    expect(requests[1].options.family).toBe(6);
  });

  it.each([
    "http://venue.org/",
    "https://user:pass@venue.org/",
    "https://venue.org:8443/",
    "https://127.0.0.1/",
    "https://2130706433/",
    "https://0x7f000001/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://venue.local/",
    "https://venue.org\\@evil.org/",
  ])("rejects unsafe initial URLs before DNS or connection: %s", async (url) => {
    expect(await loadOfficialTicketPages(url, signal())).toEqual([]);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([
    "0.0.0.1",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.31.0.1",
    "192.168.1.1",
    "192.0.0.1",
    "192.0.2.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "3fff::1",
  ])("does not connect to non-public DNS answers: %s", async (address) => {
    mocks.lookup.mockResolvedValue([{ address, family: address.includes(":") ? 6 : 4 }]);
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("rejects mixed public/private DNS records and mismatched connection peers", async () => {
    mocks.lookup.mockResolvedValueOnce([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(requests).toHaveLength(0);
    fixtures.set("/", { peer: "93.184.216.35" });
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(requests[0].destroy).toHaveBeenCalled();
  });

  it.each([
    "https://evil.org/tickets",
    "http://venue.org/tickets",
    "https://venue.org.evil.org/tickets",
    "https://u:p@venue.org/tickets",
    "https://venue.org:8443/tickets",
  ])("validates redirect destinations before resolving them: %s", async (location) => {
    fixtures.set("/", { status: 302, headers: { location } });
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(mocks.lookup).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(1);
  });

  it("resolves and validates same-site redirect destinations again before connecting", async () => {
    fixtures.set("/", { status: 302, headers: { location: "https://internal.venue.org/tickets" } });
    mocks.lookup
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
  });

  it("bounds redirect chains and never loops", async () => {
    fixtures.set("/", { status: 302, headers: { location: "/r1" } });
    fixtures.set("/r1", { status: 302, headers: { location: "/r2" } });
    fixtures.set("/r2", { status: 302, headers: { location: "/r3" } });
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(requests).toHaveLength(3);
  });

  it.each<Record<string, string>>([
    { "content-type": "application/json" },
    { "content-type": "application/pdf" },
    { "content-encoding": "gzip" },
    { "content-length": "262145" },
  ])("rejects unsupported or oversized responses: %j", async (headers) => {
    fixtures.set("/", { headers });
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("caps actual bytes even without Content-Length", async () => {
    fixtures.set("/", { html: `${simple()}<!--${"x".repeat(262144)}-->` });
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
    expect(requests[0].destroy).toHaveBeenCalled();
  });

  it("shares a byte allowance across all three pages", async () => {
    const padding = `<!--${"x".repeat(190000)}-->`;
    fixtures.set("/", {
      html: `${simple()}<a href="/tickets">Tickets</a><a href="/admission">Admission</a>${padding}`,
    });
    fixtures.set("/tickets", { html: simple(30) + padding });
    fixtures.set("/admission", { html: simple(40) + padding });
    const pages = await loadOfficialTicketPages(root, signal());
    expect(requests).toHaveLength(3);
    expect(pages).toHaveLength(2);
    expect(pages[1].lines.join(" ")).toContain("30.00");
    expect(JSON.stringify(pages)).not.toContain("40.00");
  });

  it("normalizes explicit adult JSON-LD Offers without dropping validity or eligibility description", async () => {
    const offer = {
      "@type": "Product",
      name: "Adult general admission",
      offers: {
        "@type": "Offer",
        price: "25.00",
        priceCurrency: "USD",
        description: "Advance booking required.",
        validFrom: "2027-01-01",
        validThrough: "2027-12-31",
        availability: "https://schema.org/InStock",
      },
    };
    fixtures.set("/", {
      html: `<head><script type="application/ld+json">${JSON.stringify(offer)}</script></head><main>${simple()}</main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal());
    const line = pages[0].lines.find((line) => line.startsWith("Structured Offer: "))!;
    expect(JSON.parse(line.slice("Structured Offer: ".length))).toEqual({
      name: "Adult general admission",
      price: "25.00",
      currency: "USD",
      description: "Advance booking required.",
      validFrom: "2027-01-01",
      validThrough: "2027-12-31",
      availability: "https://schema.org/InStock",
    });
  });

  it.each([
    "priceSpecification",
    "eligibleCustomerType",
    "eligibleRegion",
    "eligibleQuantity",
    "eligibleTransactionVolume",
    "eligibleDuration",
    "validForMemberTier",
  ])("does not flatten a conditional structured Offer (%s) into a standard price", async (key) => {
    const offer = {
      "@type": "Offer",
      name: "Adult general admission",
      price: "25.00",
      priceCurrency: "USD",
      [key]: { value: "restricted" },
    };
    fixtures.set("/", {
      html: `${simple()}<script type="application/ld+json">${JSON.stringify(offer)}</script>`,
    });
    const pages = await loadOfficialTicketPages(root, signal());
    expect(pages[0].lines.some((line) => line.startsWith("Structured Offer: "))).toBe(false);
  });

  it.each([
    { name: "Set lunch menu per person", description: "Three courses. Drinks excluded." },
    { name: "Prix fixe dinner", description: "Fixed menu EUR 45 per adult." },
    { name: "Tasting menu", description: "EUR 65 / person. Tax included." },
    { name: "Three-course lunch per guest", description: "Includes starter, main and dessert." },
    { name: "Standard pottery workshop", description: "EUR 28 per person. Materials included." },
    { name: "Regular yoga session", description: "One standard session per adult." },
    { name: "Standard spa treatment", description: "One facial service per person." },
  ])(
    "normalizes explicit fixed meals and regular participation Offers without changing the output contract: %j",
    async ({ name, description }) => {
      const offer = {
        "@type": "Offer",
        name,
        description,
        price: "28.00",
        priceCurrency: "EUR",
        validFrom: "2027-01-01",
        validThrough: "2027-12-31",
      };
      fixtures.set("/", {
        html: `<main><h1>Venue prices</h1></main><script type="application/ld+json">${JSON.stringify(offer)}</script>`,
      });
      const pages = await loadOfficialTicketPages(root, signal());
      const line = pages[0].lines.find((line) => line.startsWith("Structured Offer: "))!;
      expect(JSON.parse(line.slice("Structured Offer: ".length))).toEqual({
        name,
        price: "28.00",
        currency: "EUR",
        description,
        validFrom: "2027-01-01",
        validThrough: "2027-12-31",
      });
    },
  );

  it("discovers a fixed per-person set menu inside nested schema.org menu sections", async () => {
    const menu = {
      "@type": "Restaurant",
      name: "Venue restaurant",
      hasMenu: {
        "@type": "Menu",
        hasMenuSection: {
          "@type": "MenuSection",
          hasMenuItem: [
            {
              "@type": "MenuItem",
              name: "Tomato soup",
              offers: { "@type": "Offer", price: 8, priceCurrency: "EUR" },
            },
            {
              "@type": "MenuItem",
              name: "Set lunch menu per person",
              offers: { "@type": "Offer", price: 28, priceCurrency: "EUR" },
            },
          ],
        },
      },
    };
    fixtures.set("/", {
      html: `<script type="application/ld+json">${JSON.stringify(menu)}</script>`,
    });
    const lines = (await loadOfficialTicketPages(root, signal()))[0].lines;
    const offers = lines.filter((line) => line.startsWith("Structured Offer: "));
    expect(offers).toHaveLength(1);
    expect(offers[0]).toContain("Set lunch menu per person");
    expect(offers[0]).not.toContain("Tomato soup");
  });

  it.each([
    { name: "Set lunch menu", description: "Three courses", price: 28, priceCurrency: "EUR" },
    { name: "Adult dinner meal per person", price: 28, priceCurrency: "EUR" },
    { name: "Standard pizza per person", price: 28, priceCurrency: "EUR" },
    {
      name: "Set menu per person",
      description: "A la carte dishes",
      price: 28,
      priceCurrency: "EUR",
    },
    {
      name: "Set menu per person",
      description: "Minimum two people",
      price: 28,
      priceCurrency: "EUR",
    },
    {
      name: "Set menu per person",
      description: "Weekday online offer only",
      price: 28,
      priceCurrency: "EUR",
    },
    {
      name: "Regular pottery workshop",
      description: "Students only",
      price: 28,
      priceCurrency: "EUR",
    },
    { name: "Standard experience souvenir mug", price: 28, priceCurrency: "EUR" },
    { name: "Adult admission gift card", price: 28, priceCurrency: "EUR" },
    { name: "Regular activity package", price: 28, priceCurrency: "EUR" },
    { name: "Regular pottery workshop", price: 28, priceCurrency: "EUR" },
    { name: "Regular activity", price: 28, priceCurrency: "$" },
    {
      name: "Set lunch menu per person",
      price: 28,
      priceCurrency: "EUR",
      eligibleCustomerType: "Members",
    },
    {
      name: "Regular session",
      price: 28,
      priceCurrency: "EUR",
      priceSpecification: { valueAddedTaxIncluded: false },
    },
  ])(
    "does not turn dishes, ambiguous units, products or conditional venue offers into a visit price: %j",
    async (offer) => {
      fixtures.set("/", {
        html: `${simple()}<script type="application/ld+json">${JSON.stringify({ "@type": "Offer", ...offer })}</script>`,
      });
      expect(
        (await loadOfficialTicketPages(root, signal()))[0].lines.some((line) =>
          line.startsWith("Structured Offer: "),
        ),
      ).toBe(false);
    },
  );

  it.each([
    {
      "@type": "AggregateOffer",
      name: "Adult general admission",
      lowPrice: 10,
      priceCurrency: "USD",
    },
    { "@type": "Offer", name: "Child admission", price: 10, priceCurrency: "USD" },
    { "@type": "Offer", name: "Adult dinner meal", price: 10, priceCurrency: "USD" },
    { "@type": "Offer", name: "Adult T-shirt", price: 10, priceCurrency: "USD" },
    { "@type": "Offer", name: "General admission", price: 10, priceCurrency: "$" },
    { "@type": "Offer", name: "General admission", price: "from 10", priceCurrency: "USD" },
  ])("rejects ambiguous or non-ticket structured prices: %j", async (offer) => {
    fixtures.set("/", {
      html: `${simple()}<script type="application/ld+json">${JSON.stringify(offer)}</script>`,
    });
    expect(
      (await loadOfficialTicketPages(root, signal()))[0].lines.some((line) =>
        line.startsWith("Structured Offer: "),
      ),
    ).toBe(false);
  });

  it("cleans visible text and inserts a boundary between disconnected evidence windows", async () => {
    const filler = Array.from(
      { length: 15 },
      (_, index) => `<p>Exhibition story ${index}</p>`,
    ).join("");
    fixtures.set("/", {
      html: `<main><h1>Admission information</h1><p>General admission EUR 25 &amp; tax</p>${filler}<p>Adult ticket EUR 30</p><p>Only available online</p><p hidden>Adult ticket EUR 999</p><script>Adult ticket EUR 888</script></main>`,
    });
    const pages = await loadOfficialTicketPages(root, signal());
    expect(pages[0].lines).toContain("[Unrelated page content omitted]");
    expect(pages[0].lines).toContain("General admission EUR 25 & tax");
    expect(pages[0].lines).toContain("Only available online");
    expect(JSON.stringify(pages)).not.toMatch(/999|888/);
    expect(pages[0].lines.length).toBeLessThanOrEqual(160);
    expect(pages[0].lines.every((line) => line.length <= 1200)).toBe(true);
    expect(pages.flatMap((page) => page.lines).join("").length).toBeLessThanOrEqual(24000);
  });

  it("does not truncate a long price condition into apparently unconditional evidence", async () => {
    fixtures.set("/", {
      html: `<p>Adult general admission USD 25 ${"qualification ".repeat(110)}</p>`,
    });
    expect(await loadOfficialTicketPages(root, signal())).toEqual([]);
  });

  it("cancels an in-flight DNS lookup before any connection", async () => {
    mocks.lookup.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = expect(loadOfficialTicketPages(root, controller.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    controller.abort();
    await pending;
    expect(requests).toHaveLength(0);
  });

  it("destroys an active request when the caller cancels", async () => {
    fixtures.set("/", { hang: true });
    const controller = new AbortController();
    const pending = expect(loadOfficialTicketPages(root, controller.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    controller.abort();
    await pending;
    expect(requests[0].destroy).toHaveBeenCalled();
  });

  it("bounds an unresponsive lookup and clears its own deadline timers", async () => {
    vi.useFakeTimers();
    mocks.lookup.mockImplementation(() => new Promise(() => {}));
    const pending = loadOfficialTicketPages(root, signal());
    await vi.advanceTimersByTimeAsync(4000);
    expect(await pending).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("bounded website evidence for estimates", () => {
  const evidencePage = (url: string, estimateLines: string[]): OfficialTicketPage => ({
    url,
    lines: [],
    estimateLines,
  });

  it("chooses one same-site page with useful admission/tour information and keeps its exact source URL", () => {
    const source = `${root}visit?lang=en#tours`;
    const result = websitePriceEvidence([
      evidencePage(root, ["The museum houses a collection of regional art and local history."]),
      evidencePage(source, [
        "Adult museum admission: CAD 24.",
        "Guided tours explore three galleries and the restored workshop.",
      ]),
      evidencePage("https://outside.org/tickets", [
        "Museum admission: CAD 99.",
        "Guided museum tour: CAD 88.",
      ]),
    ]);
    expect(result).toEqual({
      sourceUrl: source,
      lines: [
        "Adult museum admission: CAD 24.",
        "Guided tours explore three galleries and the restored workshop.",
      ],
    });
    expect(requests).toHaveLength(0);
  });

  it("caps excerpts without changing the original quote text and removes duplicates", () => {
    const original = `This guided museum tour includes ${"several restored galleries and historical exhibits ".repeat(10)}.`;
    const sourceLines = [
      original,
      original,
      ...Array.from(
        { length: 10 },
        (_, index) => `Museum admission option ${index}: CAD ${index + 20}.`,
      ),
    ];
    const page = evidencePage(root, sourceLines);
    page.lines = [original];
    const result = websitePriceEvidence([page]);
    expect(result?.lines).toHaveLength(6);
    expect(result?.lines.every((line) => line.length <= 160)).toBe(true);
    expect(new Set(result?.lines).size).toBe(result?.lines.length);
    expect(page.lines).toEqual([original]);
    const description = websitePriceEvidence([evidencePage(root, [original])]);
    expect(description!.lines[0].length).toBeLessThanOrEqual(160);
    expect(description!.lines[0]).toMatch(/…$/);
  });

  it.each(
    [
      [],
      [
        evidencePage(root, [
          "Loading museum information",
          "Click here to plan a museum visit",
          "Accept all museum cookies",
          "Privacy policy",
          "Home",
        ]),
      ],
      [
        evidencePage("http://venue.org/", [
          "The museum offers guided tours through its history collection.",
        ]),
      ],
      [
        evidencePage("https://user:secret@venue.org/", [
          "The museum offers guided tours through its history collection.",
        ]),
      ],
      [
        evidencePage("https://127.0.0.1/", [
          "The museum offers guided tours through its history collection.",
        ]),
      ],
      [
        evidencePage(
          root,
          Array(321).fill("A museum tour includes access to the city history galleries."),
        ),
      ],
      [evidencePage(root, ["Museum tour ".repeat(150)])],
      Array(5).fill(
        evidencePage(root, ["The museum offers guided tours through its history collection."]),
      ),
    ].map((pages) => ({ pages })),
  )("leaves unusable/unsafe/oversized context unavailable: %j", ({ pages }) => {
    expect(websitePriceEvidence(pages)).toBeNull();
  });
});
