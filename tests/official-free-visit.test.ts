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

describe("verified general public park grounds", () => {
  function park(lines: string[], parkVisit = true) {
    return freeOfficialVisit([{ url, lines }], date, { ...options, parkVisit });
  }
  const faq =
    "No, there is not an admission fee for the park. However, there are costs associated with the climbing wall, mini golf, skating ribbon, and cafe.";

  it("recognizes the explicit no-general-entry-fee FAQ without declaring activities free", () => {
    expect(park([faq])).toEqual({ sourceUrl: url, evidence: faq, freeVisit: "admission" });
    expect(park([faq], false)).toBeNull();
  });
  it.each([
    "There is no admission fee for the park.",
    "There is not an entry fee to the park.",
    "No admission fee is charged for the park.",
    "There is no fee to enter the park.",
    "The park has no admission fee.",
    "The park does not charge an admission fee.",
    "Admission to the park is free.",
  ])("accepts a direct general park fee declaration: %s", (line) => {
    expect(park([line])).toEqual({ sourceUrl: url, evidence: line, freeVisit: "admission" });
  });
  it("pairs a park FAQ question and answer without treating the question alone as proof", () => {
    expect(park(["Is there an admission fee to enter the park?", "No."])?.freeVisit).toBe(
      "admission",
    );
    expect(park(["Riverside Park FAQ", "Is there an admission fee?", "No."])?.freeVisit).toBe(
      "admission",
    );
    expect(park(["Is there an admission fee to enter the park?"])).toBeNull();
    expect(park(["Is admission to the park free?", "No."])).toBeNull();
  });
  it("preserves park admission scope alongside separately priced amenities and unrelated access rules", () => {
    const lines = [
      faq,
      "Climbing wall entry costs USD 20.",
      "Mini golf admission: USD 15.",
      "Skate rentals: USD 12.",
      "Skating classes require reservations.",
      "Park visitors under 18 must be accompanied by a parent or guardian.",
      "Picnic groups and special events require permits.",
    ];
    expect(park(lines)).toEqual({ sourceUrl: url, evidence: faq, freeVisit: "admission" });
  });
  it("uses the same venue's affirmative public-space purpose, outdoor grounds and park hours", () => {
    const lines = [
      "Lincoln (Abraham) Park",
      "Park Hours",
      "Open",
      "6:00 am-11:00 pm",
      "Lincoln Park totals 1,188.62 acres and it lies along the lakefront.",
      "The park was selected as one of the 2009 Great Public Spaces in America, recognizing city leaders and citizens who worked to protect 1,200 acres for the public's use and benefit.",
      "A historical account records a donation of mute swans.",
      "Zoo admission USD 25.",
      "Conservatory entry USD 10.",
    ];
    const result = park(lines);
    expect(result?.freeVisit).toBe("admission");
    expect(result?.evidence).toContain("Park Hours");
    expect(result?.evidence).toContain("public's use and benefit");
    expect(result?.evidence).not.toContain("donation of mute swans");
    expect(result?.evidence).not.toContain("Zoo admission");
    expect(park(lines, false)).toBeNull();
  });
  it("recognizes public municipal grounds with ordinary walking paths without requiring a fee sentence", () => {
    const lines = [
      "Riverside Park",
      "This municipal park provides outdoor park grounds and walking trails for public use.",
    ];
    expect(park(lines)?.freeVisit).toBe("admission");
  });
  it("accepts public-use grounds and a Park Hours heading even when facility widgets omit the clock", () => {
    const lines = [
      "Lincoln (Abraham) Park",
      "Park Hours",
      "Lincoln Park totals 1,188.62 acres along the lakefront and includes a zoo, conservatory and museum.",
      "Lincoln Park was named one of the 2009 Great Public Spaces in America for the efforts to protect 1,200 acres for the public's use and benefit.",
      "The history records a donation of mute swans.",
      "Zoo admission USD 25.",
    ];
    expect(park(lines)?.freeVisit).toBe("admission");
    expect(park(lines)?.evidence).toContain("public's use and benefit");
    expect(park(lines)?.evidence).toContain("Park Hours");
  });
  it.each([
    ["Riverside Park", "Park Hours", "Open", "6:00 am-11:00 pm"],
    ["This park has walking trails and lovely lakefront views."],
    ["A public park with a visitor center."],
    ["Public Park Hours: Open 9:00 am-5:00 pm"],
    ["This national park offers public outdoor walking trails and park grounds."],
    ["This public theme park has walking paths and Park Hours: Open 9:00 am-5:00 pm"],
    ["A public amusement park with outdoor walkways."],
    ["A private park has public walking trails and lakefront grounds."],
    ["Free parking at the municipal park."],
    ["The park skating ribbon is free for residents."],
  ])("does not infer free admission from insufficient or paid-park context: %j", (...lines) => {
    expect(park(lines)).toBeNull();
  });
  it.each([
    ["General park admission: USD 10."],
    ["Park entry requires a day-use pass."],
    ["Park grounds are closed to the public during the permitted event."],
    ["There is no admission fee for the park only on Tuesdays."],
    ["There is no admission fee for the park.", "General park admission", "Adult", "USD 10"],
  ])("preserves general paid admission and access conflicts: %j", (...extra) => {
    expect(park([faq, ...extra])).toBeNull();
  });
  it("does not stitch public ownership and ordinary grounds from different linked pages", () => {
    expect(
      freeOfficialVisit(
        [
          {
            url,
            lines: [
              "Riverside Park",
              "This public park is protected for the public's use and benefit.",
            ],
          },
          {
            url: "https://official.example/another-park",
            lines: ["An outdoor lakefront with walking trails."],
          },
        ],
        date,
        { ...options, parkVisit: true },
      ),
    ).toBeNull();
  });
  it("keeps direct no-fee answers behind the original omission/date and evidence bounds", () => {
    expect(
      park([
        "Is there an admission fee to enter the park?",
        "[Unrelated page content omitted]",
        "No.",
      ]),
    ).toBeNull();
    const pages = [
      { url, lines: [faq, "Park admission prices valid from 2026-01-01 through 2026-12-31."] },
    ];
    expect(freeOfficialVisit(pages, "2027-01-01", { ...options, parkVisit: true })).toBeNull();
  });
});
