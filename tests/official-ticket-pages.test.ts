import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { IncomingMessage, ClientRequest } from "node:http";
import type { RequestOptions } from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOfficialTicketPages } from "@/lib/server/official-ticket-pages";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:https", () => ({ request: mocks.request }));

type Fixture = {
  html?: string;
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
                if (!response.destroyed) response.end(Buffer.from(fixture.html ?? simple()));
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
