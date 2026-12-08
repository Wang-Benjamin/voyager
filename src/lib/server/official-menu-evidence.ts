import "server-only";
import type { OfficialMenuEvidence, OfficialTicketPage } from "../domain/official-ticket-price";
import { minorDigits } from "../domain/itinerary";

const codes = "CAD|USD|EUR|GBP|AUD|NZD|SGD|HKD|JPY|CHF|INR";
const token = `(?:${codes}|CA\\$|C\\$|US\\$|AU\\$|A\\$|NZ\\$|SG\\$|HK\\$|[€£₹$¥￥])`;
const price = `(${token})?\\s*(\\d{1,6}(?:[.,]\\d{1,2})?)\\s*(${token})?`;
const barePrice = new RegExp(`^${price}$`, "i");
const namedPrice = new RegExp(`^(.{2,160}?)\\s+(?:[|:–—-]\\s*)?${price}$`, "i");
const fixedLunch =
  /\blunch\b.{0,50}\b(?:prix[ -]fixe|set|fixed|special|package)\b|\b(?:prix[ -]fixe|set|fixed)[ -](?:lunch|menu|meal)\b/i;
const mains =
  /^(?:(?:signature\s+)?entr[eé]es?|main(?:s| courses)?|large plates?|pastas?|burgers?|steaks?|(?:land\s*(?:&|and)\s*sea|water\s*(?:&|and)\s*earth)|between bread|from the (?:grill|sea))\s*[:–—-]?$/i;
const excludedSection =
  /^(?:starters?|appetizers?|small plates?|sides?|salads?|soups?|desserts?|drinks?|beverages?|cocktails?|wine|beer|coffee|tea|(?:steak\s+)?add[ -]?ons?|sauces?|supplements?|for the table|to start|raw(?: bar| sashimi)?|sushi|sashimi|nigiri|oysters?|platters?|towers?|bar snacks?|sweets?|extras?)\b/i;
const excludedItem =
  /\b(?:cocktails?|mocktails?|wine|beer|coffee|tea|espresso|juice|soda|oysters?|tartare|soup|fries|side|sauces?|supplement|add[ -]on|upgrade|pairing|kids?|children|sharing|per (?:group|table|couple)|for two|half dozen|dozen|platters?|towers?)\b/i;
const entree =
  /\b(?:steak|ribeye|rib[ -]eye|sirloin|tenderloin|striploin|filet|fillet|salmon|cod|halibut|chicken|schnitzel|burger|pasta|spaghetti|linguine|fettuccine|rigatoni|risotto|gnocchi|lasagna|ravioli|pizza|bowl|lobster|lamb|duck|pork|tofu|curry|noodles|ribs)\b/i;
const conditional =
  /\b(?:happy[ -]hour|weekdays?|weekends?|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon[–—-]Fri|limited|seasonal|promotion|special offer|minimum|market price|MP|add|supplement|upgrade|until|valid|available (?:after|before)|dinner[ -]only|evening[ -]only)\b|\bfrom\s*[$€£\d]|\d\s*%|\b\d{4}-\d{2}-\d{2}\b/i;
const separator = "[Unrelated page content omitted]";
const normalize = (line: string) => line.replace(/\s+/g, " ").trim();

function currencyTokens(text: string) {
  const result = new Set<string>();
  for (const match of text.matchAll(
    new RegExp(`\\b(?:${codes})\\b|(?:CA|C|US|AU|A|NZ|SG|HK)\\$|[€£₹]`, "gi"),
  )) {
    const value = match[0].toUpperCase();
    result.add(
      (
        {
          CA$: "CAD",
          C$: "CAD",
          US$: "USD",
          AU$: "AUD",
          A$: "AUD",
          NZ$: "NZD",
          SG$: "SGD",
          HK$: "HKD",
          "€": "EUR",
          "£": "GBP",
          "₹": "INR",
        } as Record<string, string>
      )[value] ?? value,
    );
  }
  return result;
}

function marketCurrency(text: string) {
  const currencies = currencyTokens(text);
  if (currencies.size) return currencies.size === 1 ? [...currencies][0] : null;
  // An address on the official site is independent evidence; the trip destination is never used.
  const canada =
    /\b(?:Toronto[,\s]+(?:ON|Ontario)|Vancouver[,\s]+(?:BC|British Columbia)|(?:ON|BC|QC|AB|MB|NB|NL|NS|NT|NU|PE|SK|YT|Ontario|Quebec|Alberta)\s*,?\s*[A-Z]\d[A-Z]\s?\d[A-Z]\d|Canada\s*,?\s*[A-Z]\d[A-Z]\s?\d[A-Z]\d)\b/i.test(
      text,
    );
  const unitedStates =
    /\b(?:United States|USA|US dollars)\b|\b(?:NY|CA|WA|FL|TX|IL|MA)\s+\d{5}(?:-\d{4})?\b/i.test(
      text,
    );
  return canada && !unitedStates ? "CAD" : null;
}

function amount(raw: string, marker: string | undefined, fallback: string | null) {
  const explicit = marker ? currencyTokens(marker) : new Set<string>();
  const currency = explicit.size === 1 ? [...explicit][0] : fallback;
  if (
    !currency ||
    (marker === "$" && !["CAD", "USD", "AUD", "NZD", "SGD", "HKD"].includes(currency)) ||
    (marker && /[¥￥]/.test(marker) && currency !== "JPY")
  )
    return null;
  const digits = minorDigits(currency);
  const parts = raw.replace(",", ".").split(".");
  if ((parts[1]?.length ?? 0) > digits) return null;
  const value = Number(parts[0]) * 10 ** digits + Number((parts[1] ?? "").padEnd(digits, "0"));
  return Number.isSafeInteger(value) && value > 0 && value <= 1000000000
    ? { amount: value, currency }
    : null;
}

function menuItems(lines: string[], fallback: string | null) {
  const items: (OfficialMenuEvidence["items"][number] & { currency: string })[] = [];
  let section: "main" | "other" | "unknown" = "unknown";
  let lunchOnly = false;
  let dinnerOnly = false;
  let restricted = false;
  const hasHeadings = lines.some((line) => line.startsWith("Menu section: "));
  const plain = (line: string) => line.replace(/^Menu section: /, "");
  const period =
    /^(?:lunch|dinner|evening|(?:weekend\s+)?brunch|happy[ -]hour)\s*(?:menu|specials?|prix[ -]fixe)?\s*[:–—-]?$/i;
  const navigationPeriod = (index: number) => {
    for (const direction of [-1, 1])
      for (let step = 1; step <= 10; step++) {
        const line = lines[index + direction * step];
        if (!line) break;
        const text = plain(line);
        if (barePrice.test(text) || namedPrice.test(text)) break;
        if (period.test(text)) return true;
      }
    return false;
  };
  const add = (label: string, match: RegExpMatchArray, offset: number, index: number) => {
    const next = plain(lines[index + 1] ?? "");
    const qualifier =
      /^(?:only|available|valid|until|weekdays?|weekends?|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon[–—-]Fri|minimum|limited|happy[ -]hour)\b/i.test(
        next,
      )
        ? next
        : "";
    const context = `${label} ${plain(lines[index])} ${qualifier}`;
    label = label.replace(/[|:–—-]+\s*$/, "").trim();
    if (
      label.length < 3 ||
      label.length > 100 ||
      !/^[\p{L}]/u.test(label) ||
      /[|+,;]/.test(label) ||
      excludedItem.test(label) ||
      /^(?:served|includes?|choose|choice|all|with|our|please|prices?|consuming|sub|add)\b/i.test(
        label,
      ) ||
      conditional.test(context) ||
      restricted ||
      dinnerOnly ||
      (section !== "main" && !fixedLunch.test(label) && !entree.test(label)) ||
      (section === "other" && !fixedLunch.test(label))
    )
      return;
    const before = match[offset],
      after = match[offset + 2];
    if (before && after && before.toUpperCase() !== after.toUpperCase()) return;
    const parsed = amount(match[offset + 1], before ?? after, fallback);
    if (!parsed || items.some((item) => item.label === label && item.amount === parsed.amount))
      return;
    items.push({
      label,
      ...parsed,
      ...((lunchOnly || /\blunch\b/i.test(label)) && { lunchOnly: true as const }),
    });
  };
  for (const [index, raw] of lines.entries()) {
    const heading = raw.startsWith("Menu section: ");
    const line = plain(raw);
    if (line === separator) {
      section = "unknown";
      lunchOnly = false;
      dinnerOnly = false;
      restricted = false;
      continue;
    }
    if (/^(?:all[ -]day|regular|food)\s*(?:menu)?\s*[:–—-]?$/i.test(line)) {
      lunchOnly = false;
      dinnerOnly = false;
      restricted = false;
      section = "unknown";
      continue;
    }
    if (
      (heading || (!hasHeadings && !navigationPeriod(index))) &&
      period.test(line) &&
      !fixedLunch.test(line)
    ) {
      lunchOnly = /^lunch\b/i.test(line);
      dinnerOnly = /^(?:dinner|evening|happy[ -]hour)\b/i.test(line);
      restricted = conditional.test(line);
      section = "unknown";
      continue;
    }
    if (mains.test(line)) {
      section = "main";
      continue;
    }
    if (excludedSection.test(line)) {
      section = "other";
      continue;
    }
    if (conditional.test(line)) {
      if (
        lunchOnly &&
        /^(?:weekdays?|weekends?|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Mon[–—-]Fri|only|valid|available|minimum|limited)\b/i.test(
          line,
        )
      )
        restricted = true;
      continue;
    }
    const named = line.match(namedPrice);
    if (named) {
      add(named[1], named, 2, index);
      continue;
    }
    const bare = line.match(barePrice);
    if (bare) {
      const previous = plain(lines[index - 1] ?? "");
      if (
        previous &&
        !mains.test(previous) &&
        !excludedSection.test(previous) &&
        (!period.test(previous) || fixedLunch.test(previous))
      )
        add(previous, bare, 1, index);
      continue;
    }
  }
  return items;
}

/** Only independent, bounded HTML menu facts; these samples are not a verified full meal price. */
export function menuPriceEvidence(pages: OfficialTicketPage[]): OfficialMenuEvidence | null {
  if (!Array.isArray(pages) || !pages.length || pages.length > 4) return null;
  const usable: { url: URL; lines: string[] }[] = [];
  let size = 0;
  for (const page of pages) {
    try {
      const url = new URL(page.url);
      const lines = page.menuLines ?? page.lines;
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        !Array.isArray(lines) ||
        lines.length > 320
      )
        return null;
      if (lines.some((line) => typeof line !== "string" || line.length > 1200)) return null;
      size += lines.join("").length;
      if (size > 48000) return null;
      usable.push({ url, lines: lines.map(normalize).filter(Boolean) });
    } catch {
      return null;
    }
  }
  const site = usable[0].url.hostname.replace(/^www\./, "");
  const sameSite = usable.filter(
    ({ url }) => url.hostname === site || url.hostname.endsWith(`.${site}`),
  );
  const sharedCurrency = marketCurrency(sameSite.flatMap((page) => page.lines).join(" "));
  const candidates = sameSite.flatMap((page) => {
    const fallback = marketCurrency(page.lines.join(" ")) ?? sharedCurrency;
    const items = menuItems(page.lines, fallback);
    const currencies = new Set(items.map((item) => item.currency));
    return items.length && currencies.size === 1 ? [{ page, items }] : [];
  });
  candidates.sort((a, b) => Math.min(b.items.length, 6) - Math.min(a.items.length, 6));
  const selected = candidates[0];
  if (!selected) return null;
  return {
    sourceUrl: selected.page.url.href,
    currency: selected.items[0].currency,
    items: selected.items
      .slice(0, 6)
      .map(({ label, amount, lunchOnly }) => ({ label, amount, ...(lunchOnly && { lunchOnly }) })),
  };
}
