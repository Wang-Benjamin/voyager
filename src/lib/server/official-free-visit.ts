import "server-only";
import {
  officialPriceSourceUrlSchema,
  type OfficialFreeVisit,
  type OfficialTicketPage,
} from "../domain/official-ticket-price";

type FreeVisit = { sourceUrl: string; evidence: string; freeVisit: OfficialFreeVisit };
type Page = { url: string; channels: string[][] };
const gap = /\[Unrelated page content omitted\]|…/;
const admission = /\b(?:admission|entry|entrance|visitor\s+fees?|tickets?)\b/i;
const unrelated =
  /\b(?:tours?|guides?|retail|shops?|stores?|gifts?|souvenirs?|parking|rentals?|meals?|drinks?|children|child|students?|seniors?|members?)\b/i;
const religiousOrDonation =
  /\b(?:church|cathedral|chapel|temple|mosque|synagogue|worship|donations?|donate|membership|pay[- ]what[- ]you[- ](?:can|wish))\b/i;
const conditions =
  /\b(?:except|excluding|discounts?|coupons?|promotions?|open\s+house|special\s+events?|subject\s+to|temporarily|advance\s+(?:tickets?|booking)|tickets?\s+(?:are\s+)?required|reservations?\s+(?:are\s+)?required|timed\s+(?:entry|tickets?)|only\s+(?:on|during|before|after|for|to|when|with|if|at)|(?:members?|residents?|students?|children|groups?|staff)\s+only|private\s+(?:road|property|grounds|access))\b|\b(?:free\s+(?:for|to)\s+(?:children|students?|seniors?|members?|residents?|groups?)|(?:under|over|aged?|ages?)\s+\d|free\s+(?:on|before|after|between|during)\b)/i;
const weekdayOrHoliday =
  /\b(?:Mondays?|Tuesdays?|Wednesdays?|Thursdays?|Fridays?|Saturdays?|Sundays?|weekdays?|weekends?|holidays?)\b/i;
const freeAdmission =
  /\b(?:admission|entry|entrance|visitor\s+fees?)(?:\s+(?:is|always|normally|remains|completely|entirely))*\s*[:–—-]?\s*(?:free\b|(?:at\s+)?no\s+charge\b)|\bfree(?:\s+general)?\s+(?:admission|entry|entrance)\b/i;
const freeExhibit =
  /\b(?:exhibits?|exhibitions?|gallery|galleries|museums?)(?:\s+(?:is|are|remains|always|normally|permanently|completely|entirely))*\s+free(?:\s+of\s+charge)?\s+and\s+open\s+to\s+(?:the\s+)?public\b/i;
const art =
  /\b(?:sculptures?|statues?|stabile|monuments?|memorials?|historic(?:al)?\s+markers?|sidewalk\s+markers?|public\s+art)\b/i;
const publicArt =
  /\bpublic\s+(?:(?:outdoor|art)\s+)?(?:sculptures?|statues?|monuments?|memorials?|art)\b|\b(?:outdoor|open[- ]air|street|sidewalk)\s+(?:sculptures?|statues?|monuments?|memorials?|art)\b/i;
const publicSidewalk = /\bpublic\s+(?:street|sidewalk|right[- ]of[- ]way)\b/i;
const plaza = /\b(?:public|publicly\s+accessible)\s+(?:outdoor\s+)?plaza\b/i;
const commercial =
  /\b(?:commercial|corporate|office\s+building|business\s+(?:tower|building)|skyscraper|tenants?|retail\s+complex)\b/i;
const government = /\b(?:federal|government|civic|municipal)\b/i;
const accessCondition =
  /\b(?:admission|entry|entrance|visitors?|members?|residents?|children|students?|tickets?|booking|reservation|access|free|fees?|prices?|open|opening|closed|eligible|enter|donation|membership|ages?|groups?|staff)\b/i;
const freeTimeDiscount =
  /\b(?:free\s+(?:general\s+)?(?:admission|entry)|(?:admission|entry)\s+(?:is\s+)?free)\s+(?:on|before|after|during|between)\b|\bfree\s+(?:general\s+)?(?:admission|entry)\s+for\s+(?!all\b|everyone\b|(?:the\s+)?public\b)\S/i;
const roadSuffix =
  "(?:Street|St\\.?|Avenue|Ave\\.?|Road|Rd\\.?|Drive|Dr\\.?|Boulevard|Blvd\\.?|Lane|Ln\\.?|Way)";
const roadViewing = new RegExp(
  `\\b(?:as\\s+)?(?:seen|visible|viewed)\\s+from\\s+(?:[a-z0-9][a-z0-9’'.-]*\\s+){0,6}${roadSuffix}(?=\\s|[.,|;]|$)`,
  "i",
);
const outdoor = /\b(?:outdoors?|open[- ]air|paved\s+surfaces?|plaza|public\s+park|sidewalk)\b/i;
const parkAmenity =
  /\b(?:climbing\s+walls?|mini(?:ature)?[- ]?golf|golf\s+courses?|skating(?:\s+ribbon)?|ice\s+(?:rink|skating)|skate\s+rentals?|rentals?|class(?:es)?|lessons?|cafes?|restaurants?|parking|conservatory|zoo|museum|theat(?:er|re)|swimming|pools?|field\s*house|event\s+permits?|picnic\s+permits?)\b/i;
const parkEntryScope =
  /\b(?:general\s+)?(?:park|park\s+grounds|grounds)\s+(?:admission|entry|entrance|access)\b|\b(?:admission|entry|entrance|access|enter|entering)\b[^.!?;]{0,45}\b(?:the\s+)?park\b/i;
const noParkFee =
  /\bthere\s+is\s+(?:not\s+an?\s+|no\s+)(?:general\s+)?(?:admission|entry|entrance)\s+(?:fee|charge)\s+(?:for|to)\s+(?:the\s+)?park\b|\bno\s+(?:general\s+)?(?:admission|entry|entrance)\s+(?:fee|charge)(?:\s+is\s+(?:required|charged))?\s+(?:for|to|to\s+enter)\s+(?:the\s+)?park\b|\bno\s+fee\s+to\s+enter\s+(?:the\s+)?park\b|\b(?:the\s+)?park\s+(?:has\s+no|does\s+not\s+charge\s+(?:an?\s+)?)\s*(?:general\s+)?(?:admission|entry|entrance)\s+(?:fee|charge)\b|\b(?:admission|entry|entrance)\s+to\s+(?:the\s+)?park\s+is\s+free\b/i;
const parkQuestion =
  /\b(?:is\s+there|does\s+(?:the\s+)?park\s+charge)\b[^?]{0,100}\b(?:admission|entry|entrance)\s+(?:fee|charge)\b[^?]*\?/i;
const publicParkCharacter =
  /\b(?:public|municipal|city|county|government[- ]owned)\s+(?:outdoor\s+)?park\b|\bgreat\s+public\s+spaces\b|\bpublic(?:['’]s)?\s+use\s+and\s+benefit\b|\b(?:owned|managed|operated|maintained)\s+by\s+(?:the\s+)?(?:city|county|municipality|[a-z ]{0,40}park\s+district)\b/i;
const ordinaryParkGrounds =
  /\b(?:walking\s+(?:paths?|trails?)|pedestrian\s+(?:paths?|walkways?)|walkways?|trails?|lakefront|park\s+grounds|open\s+green\s+space|acres|outdoor\s+(?:park|space))\b/i;
const parkPaths =
  /\b(?:walking\s+(?:paths?|trails?)|pedestrian\s+(?:paths?|walkways?)|walkways?|trails?)\b/i;
const excludedPark =
  /\b(?:national|theme|amusement|safari|water|adventure|business|office|industrial)\s+parks?\b|\b(?:private|gated|fee[- ]based)\s+park\b/i;

function parkClauses(text: string) {
  return text
    .split(/(?<=[.!?])\s+|\n|;\s*|\b(?:however|but)\b/i)
    .map((part) => part.trim())
    .filter(Boolean);
}

function separateParkAmenity(text: string) {
  return parkAmenity.test(text) && !parkEntryScope.test(text);
}

function escortOrPermitRule(text: string) {
  if (/\b(?:admission|entry)\s+(?:is\s+)?free\b|\bfree\s+(?:admission|entry)\b/i.test(text))
    return false;
  const escort =
    /\b(?:youth|children|minors?|under\s+\d|ages?\s+\d)\b/i.test(text) &&
    /\b(?:accompanied|escorted|supervised|guardian|chaperon(?:e|ed))\b/i.test(text);
  const permit =
    /\b(?:events?|groups?|gatherings?|picnics?)\b/i.test(text) &&
    /\bpermits?\b/i.test(text) &&
    !/\b(?:closed|closure|access\s+restricted|entry\s+restricted)\b/i.test(text);
  return escort || permit;
}

function parkAccessConflict(pages: Page[], date: string, currency: string) {
  for (const page of pages)
    for (const lines of page.channels) {
      for (const line of lines) {
        if (line.startsWith("Structured Offer: ")) {
          if (!separateParkAmenity(line) && paidAdultOffer(line, date)) return true;
          continue;
        }
        for (const clause of parkClauses(line)) {
          if (separateParkAmenity(clause) || escortOrPermitRule(clause)) continue;
          if (
            /\b(?:admission|entry|entrance|day[- ]use\s+(?:pass|fee)|visitor\s+fee)\b/i.test(
              clause,
            ) &&
            !unrelated.test(clause) &&
            monetaryCharge(clause, currency)
          )
            return true;
          if (
            !noParkFee.test(clause) &&
            /\b(?:admission|entry|entrance|day[- ]use)\s+(?:fee|charge|pass)(?:\s+is|\s+are)?\s+(?:required|charged|payable|applies)\b|\b(?:admission|entry|entrance)\s+(?:requires?|costs?|is\s+paid)\b/i.test(
              clause,
            )
          )
            return true;
          const relevant =
            parkEntryScope.test(clause) ||
            (/\b(?:park|grounds)\b/i.test(clause) &&
              /\b(?:closed|closure|members?|residents?|private|tickets?|reservation)\b/i.test(
                clause,
              ));
          if (
            relevant &&
            (restricted(clause) ||
              /\b(?:closed|closure|access\s+restricted|entry\s+restricted)\b/i.test(clause))
          )
            return true;
          if (
            /\b(?:admission|entry|entrance|general\s+park\s+access)\b/i.test(clause) &&
            /\b(?:valid|effective|until|through|from|for)\b/i.test(clause) &&
            !datesApply(clause, date)
          )
            return true;
        }
      }
      // Preserve split general-admission rows without binding an amenity's rate to
      // an earlier statement about the grounds.
      for (let index = 0; index < lines.length; index++)
        for (let count = 2; count <= 3 && index + count <= lines.length; count++) {
          const text = lines.slice(index, index + count).join(" ");
          if (gap.test(text) || parkAmenity.test(text) || unrelated.test(text)) continue;
          if (admission.test(text) && monetaryCharge(text, currency)) return true;
        }
    }
  return false;
}

function parkGroundProof(page: Page): string | null {
  const lines = [...new Set(page.channels.flat().filter((line) => line && !gap.test(line)))];
  if (excludedPark.test(lines.join(" "))) return null;
  const publicIndex = lines.findIndex((line) => publicParkCharacter.test(line));
  const ordinaryGround = (line: string) =>
    ordinaryParkGrounds.test(line) &&
    (!separateParkAmenity(line) ||
      /\bpark\s+(?:totals?|covers?|encompasses?|includes?)\b|\blakefront\b|\b[\d,.]+\s+acres\b|\bpublic(?:['’]s)?\s+use\s+and\s+benefit\b/i.test(
        line,
      ));
  const parkIdentity = (line: string) =>
    /\bpark\b/i.test(line) &&
    (ordinaryGround(line) || (!separateParkAmenity(line) && line.length <= 140));
  const parkIndex =
    publicIndex >= 0 && parkIdentity(lines[publicIndex])
      ? publicIndex
      : lines.findIndex(parkIdentity);
  const groundIndex =
    publicIndex >= 0 && ordinaryGround(lines[publicIndex])
      ? publicIndex
      : lines.findIndex(ordinaryGround);
  if (publicIndex < 0 || parkIndex < 0 || groundIndex < 0) return null;
  const pathIndex = lines.findIndex((line) => parkPaths.test(line) && ordinaryGround(line));
  const hoursIndex = lines.findIndex((line) => /\bpark\s+hours\b/i.test(line));
  const openIndex = lines.findIndex(
    (line) => /\bopen\b|\b\d{1,2}:\d{2}\s*(?:am|pm)\b/i.test(line) && !separateParkAmenity(line),
  );
  if (pathIndex < 0 && hoursIndex < 0) return null;
  const indices = [
    ...new Set([
      publicIndex,
      parkIndex,
      groundIndex,
      ...(pathIndex >= 0 ? [pathIndex] : [hoursIndex, ...(openIndex >= 0 ? [openIndex] : [])]),
    ]),
  ].sort((a, b) => a - b);
  const evidence = indices.map((index) => lines[index]).join(" ");
  return evidence.length <= 1200 ? evidence : null;
}

function freeParkVisit(pages: Page[], date: string): FreeVisit | null {
  for (const page of pages) {
    for (const lines of page.channels)
      for (let index = 0; index < lines.length; index++) {
        for (let count = 1; count <= 3 && index + count <= lines.length; count++) {
          const evidence = lines.slice(index, index + count).join(" ");
          if (!evidence || evidence.length > 1200 || gap.test(evidence)) continue;
          const answerNo =
            /\bpark\b/i.test(evidence) &&
            parkQuestion.test(evidence) &&
            /\?\s*No\b/i.test(evidence) &&
            !parkAmenity.test(evidence.split("?")[0]);
          if (!noParkFee.test(evidence) && !answerNo) continue;
          const clauses = parkClauses(evidence);
          if (
            clauses.some(
              (clause) =>
                !separateParkAmenity(clause) &&
                !escortOrPermitRule(clause) &&
                (restricted(clause) || !datesApply(clause, date)),
            )
          )
            continue;
          return { sourceUrl: page.url, evidence, freeVisit: "admission" };
        }
      }
    const evidence = parkGroundProof(page);
    if (evidence && datesApply(evidence, date))
      return { sourceUrl: page.url, evidence, freeVisit: "admission" };
  }
  return null;
}

function validDate(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T12:00:00Z`)) &&
    new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) === value
  );
}

function datesApply(text: string, date: string) {
  const values = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map((match) => match[0]);
  if (values.some((value) => !validDate(value))) return false;
  const handled = new Set<string>();
  for (const match of text.matchAll(
    /\b(\d{4}-\d{2}-\d{2})\s*(?:through|until|to|and|[-–—])\s*(\d{4}-\d{2}-\d{2})\b/gi,
  )) {
    if (match[1] > match[2] || date < match[1] || date > match[2]) return false;
    handled.add(match[1]);
    handled.add(match[2]);
  }
  for (const match of text.matchAll(
    /\b(from|since|until|through|before|after|on|for)\s+(\d{4}-\d{2}-\d{2})\b/gi,
  )) {
    if (handled.has(match[2])) continue;
    const word = match[1].toLowerCase();
    if (
      (["from", "since"].includes(word) && date < match[2]) ||
      (["until", "through"].includes(word) && date > match[2]) ||
      (word === "before" && date >= match[2]) ||
      (word === "after" && date <= match[2]) ||
      (["on", "for"].includes(word) && date !== match[2])
    )
      return false;
    handled.add(match[2]);
  }
  if (values.some((value) => !handled.has(value))) return false;
  for (const match of text.matchAll(
    /\b(?:admission|entry|prices?|rates?)\s+(?:for\s+|in\s+)?(20\d{2})\b/gi,
  ))
    if (match[1] !== date.slice(0, 4)) return false;
  return !/\b(?:from|until|through|during|in|on|for)\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/i.test(
    text,
  );
}

function prepare(pages: OfficialTicketPage[]): Page[] | null {
  if (!Array.isArray(pages) || !pages.length || pages.length > 4) return null;
  let size = 0;
  const result: Page[] = [];
  for (const page of pages) {
    if (!officialPriceSourceUrlSchema.safeParse(page?.url).success) return null;
    const channels: string[][] = [];
    for (const input of [page.lines, ...(page.estimateLines ? [page.estimateLines] : [])]) {
      if (!Array.isArray(input) || input.length > 160) return null;
      const lines: string[] = [];
      for (const value of input) {
        if (typeof value !== "string" || value.length > 1200) return null;
        size += value.length;
        if (size > 64000) return null;
        lines.push(value.trim());
      }
      channels.push(lines);
    }
    result.push({ url: page.url, channels });
  }
  return result;
}

function monetaryCharge(text: string, currency: string) {
  const code = `(?:${currency}|USD|EUR|GBP|CAD|AUD|NZD|SGD|HKD|JPY|CNY|KRW|INR|CHF|BRL|MXN|THB|AED|TWD|SEK|NOK|DKK|PLN|CZK|HUF|ZAR)`;
  const money = `(?:\\b${code}\\b|[$€£¥￥₹])`;
  for (const match of text.matchAll(
    new RegExp(`${money}\\s*(\\d[\\d.,]*)|(\\d[\\d.,]*)\\s*${money}`, "gi"),
  ))
    if (/[1-9]/.test(match[1] ?? match[2])) return true;
  return new RegExp(`${money}\\s*0[.,0]*\\s*(?:[-–—]|to)\\s*(?:${money}\\s*)?[1-9]\\d*`, "i").test(
    text,
  );
}

function paidAdultOffer(line: string, date: string) {
  if (!line.startsWith("Structured Offer: ")) return false;
  try {
    const value = JSON.parse(line.slice("Structured Offer: ".length)) as Record<string, unknown>;
    const text = `${value.name ?? ""} ${value.description ?? ""}`;
    if (
      !admission.test(text) ||
      unrelated.test(text) ||
      typeof value.currency !== "string" ||
      !/^[A-Z]{3}$/.test(value.currency) ||
      !/[1-9]/.test(String(value.price ?? ""))
    )
      return false;
    if (typeof value.validFrom === "string" && validDate(value.validFrom) && date < value.validFrom)
      return false;
    if (
      typeof value.validThrough === "string" &&
      validDate(value.validThrough) &&
      date > value.validThrough
    )
      return false;
    return true;
  } catch {
    return true;
  }
}

function contradictory(pages: Page[], date: string, currency: string) {
  for (const page of pages)
    for (const lines of page.channels) {
      if (lines.some((line) => paidAdultOffer(line, date))) return true;
      for (let index = 0; index < lines.length; index++)
        for (let count = 1; count <= 3 && index + count <= lines.length; count++) {
          const text = lines.slice(index, index + count).join(" ");
          if (gap.test(text) || text.startsWith("Structured Offer: ") || unrelated.test(text))
            continue;
          if (admission.test(text) && monetaryCharge(text, currency)) return true;
        }
    }
  return false;
}

function restricted(text: string) {
  const accessRestricted = text
    .split(/(?<=[.!?])\s+|\n/)
    .some((sentence) => conditions.test(sentence) && accessCondition.test(sentence));
  return (
    accessRestricted ||
    freeTimeDiscount.test(text) ||
    religiousOrDonation.test(text) ||
    /\b(?:not|never)\s+free\b|\bno\s+free\s+(?:admission|entry)\b/i.test(text) ||
    (/\bfree\b/i.test(text) && weekdayOrHoliday.test(text))
  );
}

function publicViewing(text: string, all: string, exteriorVisit: boolean) {
  if (religiousOrDonation.test(text) || unrelated.test(text)) return false;
  const hasArt = art.test(text);
  const physical =
    hasArt &&
    (publicSidewalk.test(text) ||
      (/\bcommemorat(?:ed|es|ing)\b/i.test(text) && /\bsidewalk\s+markers?\b/i.test(text)));
  if (
    /\b(?:indoors?|interior|inside|ticketed|behind\s+(?:the\s+)?gates?)\b/i.test(text) &&
    !roadViewing.test(text)
  )
    return false;
  const dailyPublic =
    /\b(?:seen|viewed|admired|visible)\b[^.]{0,350}\b(?:each\s+day|every\s+day|daily)\b[^.]{0,180}(?:\bpublic\b|\bpassersby\b|\bresidents\b[^.]{0,80}\bvisitors\b)/i.test(
      text,
    );
  const directPublicView =
    /\b(?:freely\s+(?:visible|viewable|accessible)|on\s+public\s+view|visible\s+from\s+(?:the\s+)?public\s+(?:street|sidewalk)|view(?:ed|able)?\s+(?:by\s+(?:the\s+)?public|at\s+any\s+time)|(?:viewed|seen|admired)\s+freely)\b/i.test(
      text,
    );
  const artContext = publicArt.test(text) || publicArt.test(all);
  const artProof =
    hasArt &&
    (roadViewing.test(text) ||
      ((artContext || outdoor.test(text) || outdoor.test(all)) &&
        (dailyPublic || directPublicView)) ||
      (artContext &&
        outdoor.test(text) &&
        /\b(?:anchors?|stands?|installed|located|situated)\b/i.test(text)));
  const commercialPlaza = plaza.test(text) && commercial.test(all) && !government.test(all);
  if (commercialPlaza && !exteriorVisit) return false;
  if (physical || artProof) return true;
  return exteriorVisit && plaza.test(text);
}

/** A narrow public-access proof, never a general inference from a venue category. */
export function freeOfficialVisit(
  input: OfficialTicketPage[],
  visitDate: string,
  options: { currency: string; exteriorVisit: boolean; parkVisit?: boolean },
): FreeVisit | null {
  if (!validDate(visitDate) || !/^[A-Z]{3}$/.test(options.currency)) return null;
  const pages = prepare(input);
  if (!pages) return null;
  if (options.parkVisit) {
    if (parkAccessConflict(pages, visitDate, options.currency)) return null;
    const park = freeParkVisit(pages, visitDate);
    if (park) return park;
  }
  if (contradictory(pages, visitDate, options.currency)) return null;
  const viewing: FreeVisit[] = [];
  for (const page of pages) {
    const all = page.channels.flat().join(" ");
    if (
      religiousOrDonation.test(all) ||
      page.channels.some((lines) =>
        lines.some(
          (line) =>
            (conditions.test(line) && accessCondition.test(line)) ||
            freeTimeDiscount.test(line) ||
            (/\b(?:valid|effective|admission\s+prices?|entry\s+prices?)\b/i.test(line) &&
              !datesApply(line, visitDate)),
        ),
      )
    )
      continue;
    if (
      page.channels.some((lines) =>
        lines.some((line) => /\bfree\b/i.test(line) && restricted(line)),
      )
    )
      continue;
    for (const lines of page.channels)
      for (let index = 0; index < lines.length; index++) {
        for (let count = 1; count <= 3 && index + count <= lines.length; count++) {
          const evidence = lines
            .slice(index, index + count)
            .join(" ")
            .trim();
          const surrounding = lines.slice(Math.max(0, index - 1), index + count + 1).join(" ");
          if (!evidence || evidence.length > 1200 || gap.test(evidence) || restricted(surrounding))
            continue;
          if (
            (freeAdmission.test(evidence) || freeExhibit.test(evidence)) &&
            !unrelated.test(evidence) &&
            datesApply(surrounding, visitDate)
          )
            return { sourceUrl: page.url, evidence, freeVisit: "admission" };
          if (
            publicViewing(evidence, all, options.exteriorVisit) &&
            datesApply(evidence, visitDate)
          )
            viewing.push({ sourceUrl: page.url, evidence, freeVisit: "public-viewing" });
        }
      }
  }
  return viewing.sort((a, b) => a.evidence.length - b.evidence.length)[0] ?? null;
}
