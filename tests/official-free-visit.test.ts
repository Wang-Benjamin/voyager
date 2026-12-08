import { describe, expect, it } from "vitest";
import { freeOfficialVisit } from "@/lib/server/official-free-visit";
import type { OfficialTicketPage } from "@/lib/domain/official-ticket-price";

const url = "https://official.example/visit";
const date = "2026-12-12";
const options = { currency: "USD", exteriorVisit: false };
function parse(lines: string[], exteriorVisit = false, visitDate = date) {
  return freeOfficialVisit([{ url, lines }], visitDate, { currency: "USD", exteriorVisit });
}

describe("explicit unconditional official free admission", () => {
  it.each([
    "General admission is free for all visitors daily.",
    "Free admission for all visitors.",
    "Admission: No charge.",
    "The exhibit is free and open to the public daily from 9 a.m. to 5 p.m.",
    "The exhibition is normally free and open to the public.",
  ])("accepts the complete regular admission statement: %s", (line) => {
    expect(parse([line])).toEqual({ sourceUrl: url, evidence: line, freeVisit: "admission" });
  });
  it.each(["Admission", "Entry", "Visitor fee"])(
    "reads an adjacent %s / Free statement",
    (heading) => {
      expect(parse([heading, "Free"])).toEqual({
        sourceUrl: url,
        evidence: `${heading} Free`,
        freeVisit: "admission",
      });
    },
  );
  it("checks date-qualified normal admission policies without inventing dates", () => {
    const lines = [
      "Admission is free.",
      "Admission prices valid from 2026-01-01 through 2026-12-31.",
    ];
    expect(parse(lines)?.freeVisit).toBe("admission");
    expect(parse(lines, false, "2027-01-01")).toBeNull();
    expect(parse(["Admission is free for June 2026."])).toBeNull();
  });
  it("does not mistake a separately priced optional tour for general admission", () => {
    expect(parse(["Admission is free.", "Guided tours cost USD 20."])?.freeVisit).toBe("admission");
  });
  it.each([
    "Open to the public daily.",
    "Free tickets available.",
    "Free guided tours.",
    "Free gift shop admission.",
    "Church admission is free.",
    "Admission is free; donations welcome.",
    "Admission is free with optional membership.",
    "Admission is free for residents.",
    "Admission is free for children under 12.",
    "Free admission on Tuesdays.",
    "Free admission for 2026-12-12.",
    "Free admission before 10 a.m.",
    "Admission is not free.",
    "Free parking for visitors.",
  ])("does not infer a universal free visit from: %s", (line) => {
    expect(parse([line])).toBeNull();
  });
  it.each([
    ["Admission is free.", "Members only may enter."],
    ["Admission is free.", "General visitor information.", "Donations are requested."],
    ["Admission is free.", "Only on Tuesdays may visitors enter without charge."],
    ["Admission is free.", "Timed tickets are required."],
  ])("keeps neighboring access restrictions attached: %j", (...lines) => {
    expect(parse(lines)).toBeNull();
  });
  it("fails closed on conflicting regular adult prices, including split rows and structured offers", () => {
    expect(parse(["Admission is free.", "General adult admission USD 20."])).toBeNull();
    expect(parse(["Admission is free.", "General admission", "Adult", "EUR 15"])).toBeNull();
    expect(parse(["Admission is free.", "General admission USD 0–20"])).toBeNull();
    const offer =
      "Structured Offer: " +
      JSON.stringify({ name: "Adult general admission", price: "15", currency: "USD" });
    expect(parse(["Admission is free.", offer])).toBeNull();
  });
});

describe("explicitly scoped public outdoor viewing", () => {
  it("accepts daily public viewing with paved outdoor context without requiring the literal public sculpture phrase", () => {
    const line =
      "The artwork contrasts with the paved surfaces. Beloved by the public, the sculpture is seen and admired each day by thousands of Chicago’s residents and visitors.";
    expect(parse(["Share sensitive information only on official, secure websites.", line])).toEqual(
      {
        sourceUrl: url,
        evidence: line,
        freeVisit: "public-viewing",
      },
    );
  });
  it("uses Public Art and outdoor placement only from the same venue page", () => {
    const line =
      "The abstract stabile anchors the large rectangular plaza bordered by three federal buildings, while the sculpture’s bright surface contrasts with the surrounding architecture.";
    expect(parse(["Tours & Attractions Public Art", line])).toEqual({
      sourceUrl: url,
      evidence: line,
      freeVisit: "public-viewing",
    });
    const pages: OfficialTicketPage[] = [
      { url: "https://official.example/public-art", lines: ["Tours & Attractions Public Art"] },
      { url, lines: [line] },
    ];
    expect(freeOfficialVisit(pages, date, options)).toBeNull();
  });
  it("accepts narrow sidewalk commemoration proof even if its separately rendered street address was omitted", () => {
    const line = "Though long gone, it’s commemorated by sidewalk markers.";
    expect(parse([line])).toEqual({ sourceUrl: url, evidence: line, freeVisit: "public-viewing" });
  });
  it.each(["Wacker Dr.", "River Street", "Market Ave."])(
    "accepts a monument visibly viewed from a named public street: %s",
    (street) => {
      const line = `1 | Monument as seen from ${street} |`;
      expect(parse([line])).toEqual({
        sourceUrl: url,
        evidence: line,
        freeVisit: "public-viewing",
      });
    },
  );
  it("requires an explicitly planned exterior visit for a building's public plaza", () => {
    const line =
      "The Wrigley Building pairs historic character with leading technology and amenities, including a significant public plaza.";
    expect(parse([line])).toBeNull();
    expect(parse([line], true)).toEqual({
      sourceUrl: url,
      evidence: line,
      freeVisit: "public-viewing",
    });
  });
  it("never promises access to a commercial building when only its sculpture plaza is public", () => {
    const line =
      "A public outdoor sculpture on a public plaza is on public view beside the office building.";
    expect(parse([line])).toBeNull();
    expect(parse([line], true)?.freeVisit).toBe("public-viewing");
    expect(parse(["The office building is open to the public."], true)).toBeNull();
  });
  it("accepts an explicitly public-sidewalk marker and rejects bare outdoor or indoor artwork descriptions", () => {
    expect(parse(["A historical marker stands on the public sidewalk."])?.freeVisit).toBe(
      "public-viewing",
    );
    expect(parse(["An outdoor sculpture garden is open to the public."])).toBeNull();
    expect(
      parse(["A sculpture is inside a private ticketed gallery near a public plaza."], true),
    ).toBeNull();
  });
  it("uses original same-page estimateLines when the ticket channel has no relevant passage", () => {
    const line = "A public outdoor monument is freely visible from the public sidewalk.";
    expect(freeOfficialVisit([{ url, lines: [], estimateLines: [line] }], date, options)).toEqual({
      sourceUrl: url,
      evidence: line,
      freeVisit: "public-viewing",
    });
  });
});

describe("free proof input and evidence guards", () => {
  it("does not join admission and Free across omitted content or across evidence channels", () => {
    expect(parse(["Admission", "[Unrelated page content omitted]", "Free"])).toBeNull();
    expect(
      freeOfficialVisit([{ url, lines: ["Admission"], estimateLines: ["Free"] }], date, options),
    ).toBeNull();
  });
  it("checks conflicting prices across official pages before accepting free proof", () => {
    expect(
      freeOfficialVisit(
        [
          { url, lines: ["Admission is free."] },
          { url: "https://official.example/prices", lines: ["Adult admission: GBP 10"] },
        ],
        date,
        options,
      ),
    ).toBeNull();
  });
  it("rejects unsafe sources, invalid dates and overlong evidence without truncating conditions", () => {
    expect(
      freeOfficialVisit(
        [{ url: "http://official.example/visit", lines: ["Admission is free."] }],
        date,
        options,
      ),
    ).toBeNull();
    expect(
      freeOfficialVisit(
        [{ url: "https://user:password@official.example/visit", lines: ["Admission is free."] }],
        date,
        options,
      ),
    ).toBeNull();
    expect(parse(["Admission is free."], false, "2026-02-30")).toBeNull();
    expect(parse([`Admission is free. ${"x".repeat(1200)} Members only.`])).toBeNull();
    expect(
      freeOfficialVisit([{ url, lines: ["Admission is free."] }], date, {
        ...options,
        currency: "usd",
      }),
    ).toBeNull();
  });
  it("is pure and preserves the original proof wording and input objects", () => {
    const pages = [{ url, lines: ["The exhibit is free and open to the public daily."] }];
    const snapshot = structuredClone(pages);
    expect(freeOfficialVisit(pages, date, options)?.evidence).toBe(pages[0].lines[0]);
    expect(pages).toEqual(snapshot);
  });
});
