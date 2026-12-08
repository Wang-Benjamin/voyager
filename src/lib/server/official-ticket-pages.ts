import "server-only";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type {
  OfficialTicketPage,
  OfficialWebsiteEvidence,
} from "@/lib/domain/official-ticket-price";

const pageBytes = 262144;
const totalBytes = 524288;
const venuePrice =
  /\b(?:tickets?|admission|entrance|entry|visiting|visit|prices?|pricing|rates?|tariffs?|tarifs?|billets?|ingressos?|entradas?|eintritt|menus?|dining|meals?|fees?|activities|activity|experiences?|services?)\b|入場|入馆|門票/i;
const condition =
  /\b(?:adult|general|standard|regular|valid|effective|until|through|only|resident|member|student|senior|child|under|aged|booking|reservation|surcharge|fees?|tax|online|season|weekend|weekday|time.slot|from|per.person|per.adult|per.guest|per.diner|minimum|supplement|included|excluded|compulsory|drinks?|beverages?)\b/i;
const adultTicket = /\b(?:adults?|general|standard|regular)\b/i;
const ticketTitle = /\b(?:admission|entry|entrance|tickets?|day[\s-]*pass)\b/i;
const notTicket =
  /\b(?:meal|dinner|lunch|breakfast|parking|merchandise|souvenir|hotel|room|membership|donation|guided tour|tour package|child|student|senior|resident|member)\b/i;
const fixedMeal =
  /\b(?:set[\s-]+(?:menu|meal|lunch|dinner|breakfast)|prix[\s-]+fixe|fixed[\s-]+(?:price[\s-]+)?(?:menu|meal|lunch|dinner)|tasting[\s-]+menu|(?:lunch|dinner|breakfast)[\s-]+(?:set|buffet)|(?:\d+|two|three|four|five|six)[\s-]+course[\s-]+(?:menu|meal|lunch|dinner))\b/i;
const perPerson =
  /\b(?:per\s+(?:person|adult|guest|diner|pax)|each\s+(?:person|adult|guest|diner))\b|\/\s*(?:person|adult|guest|diner|pax)\b|\bp\.?\s*p\.(?:\s|$)|\bpp\b|每人/i;
const regularService =
  /\b(?:standard|basic|regular|general|reg\.)\s[\s\S]{0,100}\b(?:activity|experience|participation|session|class|workshop|tour|lesson|service|treatment|ride)\b/i;
const unrelatedOffer =
  /\b(?:merchandise|souvenirs?|t[\s-]?shirts?|mugs?|gift[\s-]+(?:shop|card)|parking|hotel|room|membership|donation|child(?:ren)?|students?|seniors?|residents?|members?|groups?|packages?|equipment|vehicles?)\b|\b(?:a\s+la|à\s+la)[\s-]+carte\b/i;
const conditionalVisit =
  /\b(?:starting|from|only|minimum|discount|weekday|weekend|selected|online|advance|promotion|special\s+offer)\b|\d\s*%\s*off/i;

function standardVisitOffer(name: string, description: string) {
  if (
    adultTicket.test(name) &&
    ticketTitle.test(name) &&
    !notTicket.test(name) &&
    !unrelatedOffer.test(name)
  )
    return true;
  const text = `${name} ${description}`;
  return (
    !unrelatedOffer.test(text) &&
    !conditionalVisit.test(text) &&
    perPerson.test(text) &&
    (fixedMeal.test(text) || regularService.test(name))
  );
}

class PageUnavailable extends Error {}
const unavailable = () => new PageUnavailable("Official ticket page is unavailable.");

function ipv6Words(address: string) {
  let value = address;
  if (value.includes(".")) {
    const colon = value.lastIndexOf(":");
    const bytes = value
      .slice(colon + 1)
      .split(".")
      .map(Number);
    value = `${value.slice(0, colon)}:${((bytes[0] << 8) | bytes[1]).toString(16)}:${((bytes[2] << 8) | bytes[3]).toString(16)}`;
  }
  const [left, right] = value.split("::");
  const start = left ? left.split(":").map((part) => Number.parseInt(part, 16)) : [];
  const end = right ? right.split(":").map((part) => Number.parseInt(part, 16)) : [];
  return right !== undefined
    ? ([...start, ...Array(8 - start.length - end.length).fill(0), ...end] as number[])
    : start;
}

function publicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (family !== 6 || address.includes("%")) return false;
  const [first, second] = ipv6Words(address);
  return (
    (first & 0xe000) === 0x2000 &&
    first !== 0x2002 &&
    !(first === 0x2001 && (second < 0x200 || second === 0xdb8)) &&
    !(first === 0x3fff && second < 0x1000)
  );
}

function addressKey(address: string) {
  if (isIP(address) === 4) return address;
  if (isIP(address) !== 6) return "";
  const words = ipv6Words(address);
  if (words.slice(0, 5).every((word) => word === 0) && words[5] === 0xffff)
    return [words[6] >> 8, words[6] & 255, words[7] >> 8, words[7] & 255].join(".");
  return words.map((word) => word.toString(16)).join(":");
}

function safeUrl(value: string, site?: string, base?: URL) {
  if (value.length > 2048 || /[\u0000-\u001f\u007f\\]/.test(value)) throw unavailable();
  const url = new URL(value, base);
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !host.includes(".") ||
    host.endsWith(".") ||
    isIP(host.replace(/^\[|\]$/g, "")) ||
    /(?:^|\.)(?:localhost|local|internal|invalid|test|example|lan|home)$/.test(host) ||
    (site && host !== site && !host.endsWith(`.${site}`))
  )
    throw unavailable();
  url.hash = "";
  return url;
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

type Download = { redirect: string } | { html: string };
async function download(
  url: URL,
  signal: AbortSignal,
  budget: { bytes: number },
  limits: { page: number; total: number; compressed: boolean },
): Promise<Download> {
  signal.throwIfAborted();
  const records = await withSignal(lookup(url.hostname, { all: true, verbatim: true }), signal);
  signal.throwIfAborted();
  if (
    !records.length ||
    records.length > 32 ||
    records.some(
      (record) => !publicAddress(record.address) || record.family !== isIP(record.address),
    )
  )
    throw unavailable();
  const target = records.find((record) => record.family === 4) ?? records[0];
  const pinnedLookup: LookupFunction = (host, options, callback) => {
    if (signal.aborted || host !== url.hostname) {
      callback(unavailable(), "", 0);
      return;
    }
    callback(
      null,
      options.all ? [target] : target.address,
      options.all ? undefined : target.family,
    );
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let verified = false;
    const finish = (error?: unknown, value?: Download) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abort);
      if (error) {
        req.destroy();
        reject(error);
      } else resolve(value!);
    };
    const abort = () => finish(signal.reason);
    const req = request(
      {
        protocol: "https:",
        hostname: url.hostname,
        servername: url.hostname,
        port: 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        family: target.family,
        lookup: pinnedLookup,
        agent: false,
        signal,
        maxHeaderSize: 16384,
        headers: {
          Accept: "text/html, application/xhtml+xml;q=0.9",
          "Accept-Encoding": "identity",
          "User-Agent": "Voyager/1.0 (official admission information)",
        },
      },
      (response) => {
        if (signal.aborted || !verified) {
          response.destroy();
          finish(signal.aborted ? signal.reason : unavailable());
          return;
        }
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          const location = response.headers.location;
          response.destroy();
          if (typeof location !== "string") finish(unavailable());
          else finish(undefined, { redirect: location });
          return;
        }
        const type = response.headers["content-type"];
        const encodingHeader = response.headers["content-encoding"];
        const encoding =
          typeof encodingHeader === "string"
            ? encodingHeader.trim().toLowerCase()
            : encodingHeader
              ? ""
              : "identity";
        const length = response.headers["content-length"];
        if (
          status !== 200 ||
          typeof type !== "string" ||
          !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(type) ||
          (encoding !== "identity" && !(limits.compressed && ["gzip", "br"].includes(encoding))) ||
          (length &&
            (!/^\d+$/.test(length) ||
              Number(length) > Math.min(limits.page, limits.total - budget.bytes)))
        ) {
          response.destroy();
          finish(unavailable());
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          budget.bytes += chunk.length;
          if (bytes > limits.page || budget.bytes > limits.total) {
            response.destroy();
            finish(unavailable());
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        response.once("error", (error) => finish(error));
        response.once("aborted", () => finish(unavailable()));
        response.once("end", () => {
          try {
            signal.throwIfAborted();
            const wire = Buffer.concat(chunks);
            const maxOutputLength = Math.min(limits.page, limits.total - budget.bytes + bytes);
            const decoded =
              encoding === "gzip"
                ? gunzipSync(wire, { maxOutputLength })
                : encoding === "br"
                  ? brotliDecompressSync(wire, { maxOutputLength })
                  : wire;
            // Charge the larger size, retaining both aggregate wire and decoded limits.
            budget.bytes += Math.max(0, decoded.length - bytes);
            if (decoded.length > limits.page || budget.bytes > limits.total) throw unavailable();
            signal.throwIfAborted();
            const charset = type.match(/charset\s*=\s*["']?([^\s;"']+)/i)?.[1] ?? "utf-8";
            const html = new TextDecoder(charset, { fatal: true }).decode(decoded);
            finish(undefined, { html });
          } catch (error) {
            finish(error);
          }
        });
        response.once("close", () => {
          if (!response.complete) finish(unavailable());
        });
      },
    );
    req.once("socket", (socket) => {
      const verify = () => {
        if (
          !socket.remoteAddress ||
          addressKey(socket.remoteAddress) !== addressKey(target.address)
        ) {
          finish(unavailable());
          return;
        }
        verified = true;
      };
      socket.once("secureConnect", verify);
    });
    req.once("error", (error) => finish(error));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    else req.end();
  });
}

function decode(text: string) {
  const entities: Record<string, string> = {
    amp: "&",
    quot: '"',
    apos: "'",
    lt: "<",
    gt: ">",
    nbsp: " ",
    euro: "€",
    pound: "£",
    yen: "¥",
    ndash: "–",
    mdash: "—",
    copy: "©",
  };
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, code: string) => {
    if (!code.startsWith("#")) return entities[code.toLowerCase()] ?? original;
    const number = Number.parseInt(
      code.slice(code[1].toLowerCase() === "x" ? 2 : 1),
      code[1].toLowerCase() === "x" ? 16 : 10,
    );
    return number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff)
      ? String.fromCodePoint(number)
      : " ";
  });
}
const clean = (text: string) =>
  decode(text)
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
function attributes(tag: string) {
  const values: Record<string, string> = Object.create(null);
  for (const match of tag.matchAll(/([^\s=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g))
    values[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? "");
  return values;
}

function structuredOffers(value: unknown): string[] {
  const lines: string[] = [];
  let visited = 0;
  const record = (entry: unknown): Record<string, unknown> | null =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? (entry as Record<string, unknown>)
      : null;
  const visit = (entry: unknown, parent?: Record<string, unknown>, depth = 0) => {
    if (++visited > 500 || depth > 12) return;
    if (Array.isArray(entry)) {
      entry.forEach((item) => visit(item, parent, depth + 1));
      return;
    }
    const item = record(entry);
    if (!item) return;
    const types = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]];
    if (types.some((type) => typeof type === "string" && /(?:^|[/#])AggregateOffer$/.test(type)))
      return;
    if (types.some((type) => typeof type === "string" && /(?:^|[/#])Offer$/.test(type))) {
      const offered = record(item.itemOffered);
      const name = [parent?.name, offered?.name, item.name]
        .filter((name): name is string => typeof name === "string")
        .map(clean)
        .filter(Boolean)
        .join(" — ");
      const price =
        typeof item.price === "number" && Number.isFinite(item.price)
          ? String(item.price)
          : item.price;
      const currency = item.priceCurrency;
      const descriptions = [parent?.description, offered?.description, item.description].filter(
        (text): text is string => typeof text === "string",
      );
      const conditional = [
        "priceSpecification",
        "eligibleCustomerType",
        "eligibleQuantity",
        "eligibleRegion",
        "eligibleDuration",
        "eligibleTransactionVolume",
        "validForMemberTier",
        "addOn",
        "availabilityStarts",
        "availabilityEnds",
      ].some(
        (key) =>
          item[key] !== undefined || parent?.[key] !== undefined || offered?.[key] !== undefined,
      );
      if (
        name.length <= 300 &&
        standardVisitOffer(name, descriptions.join(" ")) &&
        !conditional &&
        typeof price === "string" &&
        /^\d+(?:\.\d{1,4})?$/.test(price) &&
        Number(price) <= 1000000000 &&
        typeof currency === "string" &&
        /^[A-Z]{3}$/.test(currency)
      ) {
        const offer: Record<string, string> = { name, price, currency };
        if (descriptions.length) offer.description = clean(descriptions.join(" "));
        for (const key of ["validFrom", "validThrough", "availability"] as const)
          if (typeof item[key] === "string") offer[key] = clean(item[key]);
        if (typeof item.priceValidUntil === "string") {
          if (offer.validThrough && offer.validThrough !== item.priceValidUntil)
            offer.description =
              `${offer.description ?? ""} Price valid until ${clean(item.priceValidUntil)}.`.trim();
          else offer.validThrough = clean(item.priceValidUntil);
        }
        const line = `Structured Offer: ${JSON.stringify(offer)}`;
        if (line.length <= 1200) lines.push(line);
      }
    }
    for (const [key, child] of Object.entries(item)) {
      if (key === "offers") visit(child, item, depth + 1);
      else if (
        key === "@graph" ||
        key === "itemListElement" ||
        key === "item" ||
        key === "mainEntity" ||
        key === "hasMenu" ||
        key === "hasMenuSection" ||
        key === "hasMenuItem"
      )
        visit(child, parent, depth + 1);
    }
  };
  visit(value);
  return lines;
}

const estimateTopic =
  /\b(?:tickets?|admission|entry|entrance|tours?|visits?|activities|activity|fees?|rates?|prices?|tariffs?|museums?|galler(?:y|ies)|exhibits?|collections?|observator(?:y|ies)|gardens?|parks?|zoos?|aquariums?|cruises?|trails?|experiences?|theat(?:re|er)|temples?|monuments?|classes|workshops?|restaurants?|dining|meals?|menus?|spa|massage|heritage|historic|sightseeing)\b|博物[馆館]|美[术術][馆館]|展示|展[览覧]|入[场場馆館园園]|[门門]票|料金|[参參][观觀]|見学|ガイド|ツアー|体[验験]|[观観]光|散策|庭園|花[园園]|公[园園]|神社|寺院|[历歴]史|文化|餐[厅廳]|料理|食事|午餐|晚餐|菜[单單]|メニュー|[开開]館/i;
const estimateUi =
  /^(?:(?:skip(?:\s+to)?|click|tap|press|sign\s+(?:in|up)|log\s+in|subscribe|newsletter|cookies?|accept\s+all|reject\s+all|select|choose|search|book\s+now|buy\s+tickets?|read\s+more|learn\s+more|view\s+menu|back\s+to|open\s+menu|close\s+menu|all\s+rights\s+reserved|privacy\s+policy|terms\s+(?:of|and)|loading|enable\s+javascript)\b|本文へ|メインコンテンツへ|クリック|ログイン|会員登録|ニュースレター|プライバシー|利用規約|メニューを[开開]く|読み込み|[请請]点[击擊]|[请請][选選][择擇]|登[录錄]|[隐隱]私政策|[订訂][阅閱]|接受所有|同意所有|[关關][闭閉]菜[单單]|正在加[载載])/i;
const publicVisitorContext =
  /\b(?:free\s+(?:admission|entry|entrance|access|visits?|to\s+(?:visit|view|enter))|(?:admission|entry|entrance)\s*[:–—-]?\s*(?:is\s+)?free|(?:open|accessible)\s+to\s+(?:the\s+)?public|public(?:ly accessible)?\s+(?:art|sculptures?|plaza|square)|public\s+is\s+welcome\s+to\s+(?:visit|view|enjoy)|outdoor\s+(?:art|sculptures?|monuments?)|sidewalk\s+(?:markers?|monuments?))\b|入[場館園]無料|無料で見学|一般公開|免[费費](?:入[场場馆館]|[参參][观觀]|[开開]放|游[览覽])|公共(?:艺术|藝術|彫刻|广场|廣場)/i;
const noEntryFee =
  /\b(?:there\s+is\s+not\s+(?:an?\s+)?(?:admission|entry|entrance)\s+fee|no\s+(?:general\s+)?(?:admission|entry|entrance)\s+(?:fees?|charges?)|no\s+(?:fee|charge)\s+to\s+(?:enter|visit)\s+(?:the\s+)?park)\b/i;
const parkContext =
  /\b(?:(?:public|municipal|city)\s+parks?|public(?:['’]s)?\s+(?:use(?:\s+and\s+benefit)?|spaces?)|park\s+hours|(?:park|walking|hiking|nature)\s+(?:trails?|paths?)|parks?\s+(?:is\s+|are\s+)?(?:open|accessible))\b/i;
const publicAccess = new RegExp(
  `${publicVisitorContext.source}|${noEntryFee.source}|${parkContext.source}`,
  "i",
);
const visitorFeeHeading =
  /^(?:(?:(?:general|regular|standard|adult|museum)\s+)*(?:admission|entry|entrance)|visitor(?:\s+(?:admission|entry))?)(?:\s+(?:fees?|prices?|charges?))?\s*[:–—-]?$|^(?:入[場館園]料|[门門]票|票[价價]|入[场場][费費])\s*[:：]?$/i;
const freeLabel = /^(?:free|no\s+(?:admission\s+)?charge|無料|免[费費])\s*[.!。]?$/i;

function publicAccessSentences(line: string, limit: number) {
  const sentences = line.split(/(?<=[.!?])\s+|(?<=[。！？])/u).filter(Boolean);
  return [
    ...new Set(
      sentences.flatMap((sentence, index) => {
        if (!publicAccess.test(sentence)) return [];
        // Keep the adjacent complete context: a following restriction must not disappear.
        const context = sentences.slice(Math.max(0, index - 1), index + 2).join(" ");
        return context.length <= limit ? [context] : [];
      }),
    ),
  ];
}

function estimateExcerpts(lines: string[]) {
  const seen = new Set<string>();
  return lines
    .flatMap((value, index) => {
      const line = clean(value);
      const topic = estimateTopic.test(line);
      const publicContext = publicAccess.test(line);
      const parkHours = [index - 2, index - 1, index].some(
        (start) =>
          /^park\s+hours\s*[:：]?$/i.test(clean(lines[start] ?? "")) &&
          /^open\s*[:：]?$/i.test(clean(lines[start + 1] ?? "")) &&
          /\b(?:\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|dawn|dusk|sunrise|sunset)\b/i.test(
            lines[start + 2] ?? "",
          ),
      );
      const freePair =
        (freeLabel.test(line) && visitorFeeHeading.test(clean(lines[index - 1] ?? ""))) ||
        (visitorFeeHeading.test(line) && freeLabel.test(clean(lines[index + 1] ?? "")));
      const cjkDescription =
        (line.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu)?.length ?? 0) >= 18;
      const price =
        /(?:\b(?:USD|CAD|EUR|GBP|JPY|AUD|CHF|INR)\b\s*\d|[$€£¥₹]\s*\d|\d\s*(?:USD|CAD|EUR|GBP|JPY|AUD|CHF|INR)\b)/i.test(
          line,
        );
      if (
        (line.length < 8 && !freePair && !parkHours) ||
        line.length > 1200 ||
        line === "[Unrelated page content omitted]" ||
        estimateUi.test(line) ||
        (!/[\p{L}]{3}/u.test(line) && !parkHours) ||
        (!topic &&
          !price &&
          !publicContext &&
          !freePair &&
          !parkHours &&
          !cjkDescription &&
          line.split(" ").length < 7) ||
        seen.has(line.toLowerCase())
      )
        return [];
      seen.add(line.toLowerCase());
      const relevant = publicContext ? (publicAccessSentences(line, 160)[0] ?? line) : line;
      const excerpt =
        relevant.length <= 160
          ? relevant
          : `${relevant
              .slice(0, 159)
              .replace(/\s+\S*$/, "")
              .trimEnd()}…`;
      return [
        {
          line: excerpt,
          index,
          score: freePair
            ? 9
            : parkHours
              ? 8
              : (publicContext ? 5 : 0) +
                (price ? 4 : 0) +
                (topic ? 2 : 0) +
                (line.length >= 35 ? 1 : 0),
        },
      ];
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 6)
    .sort((a, b) => a.index - b.index);
}

function compactParkEvidence(lines: string[]) {
  const policy =
    /\b(?:admission|entry|entrance|access|(?:members?|residents?)\s+only|private\s+(?:property|grounds)|(?:tickets?|reservations?)\s+(?:are\s+)?required)\b/i;
  if (lines.filter((line) => policy.test(line)).length > 6) return [];
  const anchors = lines
    .flatMap((line, index) => {
      if (!publicAccess.test(line) && !policy.test(line)) return [];
      const score = policy.test(line)
        ? 4
        : noEntryFee.test(line) || /\bpublic(?:['’]s)?\s+(?:use|spaces?)\b/i.test(line)
          ? 3
          : /^park\s+hours\b/i.test(line)
            ? 2
            : 1;
      return [{ index, score }];
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, 6);
  const selected = new Set<number>();
  for (const { index } of anchors)
    for (let i = Math.max(0, index - 1); i <= Math.min(lines.length - 1, index + 3); i++)
      selected.add(i);
  const evidence: string[] = [];
  let previous = -1;
  for (const index of [...selected].sort((a, b) => a - b)) {
    const line = lines[index];
    if (previous >= 0 && index > previous + 1) evidence.push("[Unrelated page content omitted]");
    const excerpts = line.length <= 1200 ? [line] : publicAccessSentences(line, 1200);
    for (const [part, excerpt] of excerpts.entries()) {
      if (part) evidence.push("[Unrelated page content omitted]");
      evidence.push(excerpt);
    }
    previous = index;
  }
  return evidence.length <= 80 && evidence.join("").length <= 8000 ? evidence : [];
}

/** Independent excerpts support estimates, not a verified published price. */
export function websitePriceEvidence(pages: OfficialTicketPage[]): OfficialWebsiteEvidence | null {
  if (!Array.isArray(pages) || !pages.length || pages.length > 4) return null;
  const candidates: { sourceUrl: string; lines: string[]; score: number }[] = [];
  let site: string | undefined;
  let size = 0;
  for (const page of pages) {
    try {
      const url = safeUrl(page.url, site);
      site ??= url.hostname.replace(/^www\./, "");
      const lines = page.estimateLines ?? page.lines;
      if (
        !Array.isArray(lines) ||
        lines.length > 320 ||
        lines.some((line) => typeof line !== "string" || line.length > 1200)
      )
        return null;
      size += lines.join("").length;
      if (size > 48000) return null;
      const selected = estimateExcerpts(lines);
      if (selected.length)
        candidates.push({
          sourceUrl: page.url,
          lines: selected.map((item) => item.line),
          score: selected.reduce((sum, item) => sum + item.score, 0),
        });
    } catch {
      // Excerpts must never borrow context from an off-site or unsafe page.
      continue;
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  return best ? { sourceUrl: best.sourceUrl, lines: best.lines } : null;
}

function documentData(
  html: string,
  url: URL,
  site: string,
  includeMenu: boolean,
  includeEstimateContext: boolean,
  includeParkContext: boolean,
) {
  const lines: string[] = [];
  const menuLines: string[] = [];
  const estimateLines: string[] = [];
  const offers: string[] = [];
  const links: { url: URL; score: number }[] = [];
  const lower = html.toLowerCase();
  const stack: { name: string; hidden: boolean; menuHidden: boolean; estimateHidden: boolean }[] =
    [];
  let anchor: { href: string; text: string } | null = null;
  let buffer = "";
  let menuBuffer = "";
  let estimateBuffer = "";
  let cursor = 0;
  const flush = () => {
    const line = clean(buffer);
    if (line) lines.push(line);
    buffer = "";
  };
  const ignored = () => stack.some((tag) => tag.hidden);
  const menuIgnored = () => stack.some((tag) => tag.menuHidden);
  const estimateIgnored = () => stack.some((tag) => tag.estimateHidden);
  const flushEstimate = () => {
    const line = clean(estimateBuffer);
    if (line) estimateLines.push(line);
    estimateBuffer = "";
  };
  const locationOrCurrency =
    /\b(?:Canada|Canadian|Toronto|Ontario|Vancouver|British Columbia|Montreal|Quebec)\b|\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b|\b(?:prices?|currency|amounts?)\b.{0,45}\b(?:CAD|USD|EUR|GBP|AUD|NZD|SGD|HKD|JPY|CHF|INR)\b/i;
  const flushMenu = (heading = false) => {
    const line = clean(menuBuffer);
    if (line && (!stack.some((tag) => tag.name === "footer") || locationOrCurrency.test(line)))
      menuLines.push(heading ? `Menu section: ${line}` : line);
    menuBuffer = "";
  };
  while (cursor < html.length) {
    const next = html.indexOf("<", cursor);
    if (next < 0) {
      if (!ignored()) buffer += html.slice(cursor);
      if (!menuIgnored()) menuBuffer += html.slice(cursor);
      if (includeEstimateContext && !estimateIgnored()) estimateBuffer += html.slice(cursor);
      break;
    }
    const text = html.slice(cursor, next);
    if (!ignored()) buffer += text;
    if (!menuIgnored()) menuBuffer += text;
    if (includeEstimateContext && !estimateIgnored()) estimateBuffer += text;
    if (anchor) anchor.text += text;
    if (html.startsWith("<!--", next)) {
      const end = html.indexOf("-->", next + 4);
      cursor = end < 0 ? html.length : end + 3;
      continue;
    }
    let end = next + 1;
    let quote = "";
    for (; end < html.length; end++) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") quote = char;
      else if (char === ">") break;
    }
    const tag = html.slice(next + 1, end);
    cursor = end + 1;
    const match = tag.match(/^\s*(\/?)\s*([a-z][a-z\d-]*)/i);
    if (!match) continue;
    const name = match[2].toLowerCase();
    const closing = Boolean(match[1]);
    if (!closing && ["script", "style", "noscript", "template", "svg"].includes(name)) {
      const close = lower.indexOf(`</${name}`, cursor);
      const content = html.slice(cursor, close < 0 ? html.length : close);
      if (
        name === "script" &&
        /^application\/ld\+json(?:\s*;|$)/i.test(attributes(tag).type ?? "") &&
        content.length <= 65536
      ) {
        try {
          offers.push(...structuredOffers(JSON.parse(content)));
        } catch {
          /* Invalid structured data is not price evidence. */
        }
      }
      cursor = close < 0 ? html.length : html.indexOf(">", close) + 1;
      if (cursor <= 0) cursor = html.length;
      continue;
    }
    if (closing) {
      if (name === "a" && anchor) {
        try {
          const link = safeUrl(anchor.href, site, url);
          const label = clean(anchor.text);
          const evidence = `${label} ${decode(link.pathname)}`;
          if (
            (venuePrice.test(evidence) ||
              (includeParkContext &&
                /\b(?:faqs?|frequently[\s_-]+asked[\s_-]+questions|about)\b/i.test(evidence)) ||
              (includeMenu && /\bfood\b/i.test(evidence))) &&
            !/\b(?:shop|donat|member|privacy|login|hotel|cart)\b/i.test(evidence) &&
            !(
              includeParkContext &&
              /\b(?:restaurants?|cafes?|dining|menus?|food|golf|skating|rentals?|climbing|zoo)\b/i.test(
                evidence,
              )
            ) &&
            !/\.(?:pdf|jpe?g|png|gif|webp|zip|docx?)(?:$|\/)/i.test(link.pathname)
          )
            links.push({
              url: link,
              score: includeParkContext
                ? /ticket|admission|billet|ingresso|entrada/i.test(evidence)
                  ? 4
                  : /\b(?:faqs?|frequently[\s_-]+asked[\s_-]+questions)\b/i.test(evidence)
                    ? 3
                    : /\babout\b/i.test(evidence)
                      ? 2
                      : 1
                : /ticket|admission|pric|tarif|billet|ingresso|entrada|menu|fees?\b|rates?\b|\bfood\b/i.test(
                      evidence,
                    )
                  ? 3
                  : /dining|meal|activit|experience|service/i.test(evidence)
                    ? 2
                    : 1,
            });
        } catch {
          /* Off-site and non-HTTPS links are excluded. */
        }
        anchor = null;
      }
      if (!ignored() && /^(?:p|div|li|section|article|h[1-6]|tr|table|ul|ol|dl|dt|dd)$/.test(name))
        flush();
      if (
        !menuIgnored() &&
        /^(?:p|div|li|section|article|h[1-6]|tr|table|ul|ol|dl|dt|dd|header|footer|address)$/.test(
          name,
        )
      )
        flushMenu(/^h[1-6]$/.test(name));
      if (
        includeEstimateContext &&
        !estimateIgnored() &&
        /^(?:p|div|li|section|article|h[1-6]|tr|table|ul|ol|dl|dt|dd)$/.test(name)
      )
        flushEstimate();
      const index = stack.map((tag) => tag.name).lastIndexOf(name);
      if (index >= 0) stack.splice(index);
      if (name === "td" || name === "th") buffer += " | ";
      menuBuffer += name === "td" || name === "th" ? " | " : " ";
      estimateBuffer += " ";
      continue;
    }
    const attrs = attributes(tag);
    const hidden =
      ["head", "nav", "footer", "aside", "form"].includes(name) ||
      "hidden" in attrs ||
      attrs["aria-hidden"] === "true" ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.style ?? "");
    const menuHidden =
      ["head", "nav", "aside", "form"].includes(name) ||
      "hidden" in attrs ||
      attrs["aria-hidden"] === "true" ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.style ?? "");
    const estimateHidden =
      hidden ||
      ["button", "select", "option", "textarea"].includes(name) ||
      /^(?:navigation|menu|menubar|toolbar|button|dialog|status|alert)$/.test(attrs.role ?? "") ||
      /(?:^|\s)(?:sr-only|screen-reader-text|visually-hidden|cookie-banner|newsletter|(?:main-|site-)?nav(?:igation)?|navbar|breadcrumbs?)(?:\s|$)/i.test(
        attrs.class ?? "",
      );
    if (
      !ignored() &&
      /^(?:p|div|li|section|article|h[1-6]|tr|table|ul|ol|dl|dt|dd|br|hr)$/.test(name)
    )
      flush();
    if (
      !menuIgnored() &&
      /^(?:p|div|li|section|article|h[1-6]|tr|table|ul|ol|dl|dt|dd|br|hr|header|footer|address)$/.test(
        name,
      )
    )
      flushMenu();
    if (
      includeEstimateContext &&
      !estimateIgnored() &&
      /^(?:p|div|li|section|article|h[1-6]|tr|table|ul|ol|dl|dt|dd|br|hr)$/.test(name)
    )
      flushEstimate();
    if (name === "footer") menuLines.push("[Unrelated page content omitted]");
    if (name === "a" && attrs.href) anchor = { href: attrs.href, text: "" };
    if (
      !/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/.test(name) &&
      !/\/\s*$/.test(tag)
    )
      stack.push({ name, hidden, menuHidden, estimateHidden });
  }
  flush();
  flushMenu();
  flushEstimate();
  const selected = new Set<number>();
  for (const [index, line] of lines.entries()) {
    if (
      venuePrice.test(line) ||
      fixedMeal.test(line) ||
      regularService.test(line) ||
      publicAccess.test(line)
    )
      for (let i = Math.max(0, index - 2); i <= Math.min(lines.length - 1, index + 4); i++)
        selected.add(i);
    if (condition.test(line)) selected.add(index);
  }
  const evidence: string[] = [];
  let previous = -1;
  for (const [index, line] of lines.entries()) {
    if (!selected.has(index)) continue;
    if (previous >= 0 && index > previous + 1) evidence.push("[Unrelated page content omitted]");
    if (line.length > 1200 && publicAccess.test(line)) {
      const sentences = publicAccessSentences(line, 1200);
      for (const sentence of sentences) {
        evidence.push("[Unrelated page content omitted]", sentence);
      }
      if (sentences.length) evidence.push("[Unrelated page content omitted]");
    } else evidence.push(line);
    previous = index;
  }
  for (const offer of new Set(offers)) {
    if (evidence.length) evidence.push("[Unrelated page content omitted]");
    evidence.push(offer);
  }
  const bounded =
    evidence.length <= 160 &&
    evidence.every((line) => line.length <= 1200) &&
    evidence.join("").length <= 8000;
  const hasMenuContext = menuLines.some((line) =>
    /\b(?:menus?|lunch|dinner|mains?|entr[eé]es?|restaurant|pasta|burgers?|steaks?|prix[ -]fixe)\b/i.test(
      line,
    ),
  );
  const menuEvidence = hasMenuContext
    ? menuLines
    : menuLines.filter((line) => locationOrCurrency.test(line));
  const boundedMenu =
    menuEvidence.length <= 320 &&
    menuEvidence.every((line) => line.length <= 1200) &&
    menuEvidence.join("").length <= 16000;
  return {
    lines: bounded ? evidence : includeParkContext ? compactParkEvidence(lines) : [],
    ...(includeMenu && boundedMenu && menuEvidence.length ? { menuLines: menuEvidence } : {}),
    ...(includeEstimateContext && estimateLines.length
      ? {
          estimateLines: estimateExcerpts(
            estimateLines.flatMap((line) =>
              line.length > 1200 && publicAccess.test(line)
                ? publicAccessSentences(line, 1200)
                : [line],
            ),
          ).map((item) => item.line),
        }
      : {}),
    links: links.sort((a, b) => b.score - a.score),
  };
}

/** Only call with a website obtained by the server from the selected place's official listing. */
export async function loadOfficialTicketPages(
  website: string,
  signal: AbortSignal,
  options: {
    includeMenu?: boolean;
    includeEstimateContext?: boolean;
    includeParkContext?: boolean;
  } = {},
): Promise<OfficialTicketPage[]> {
  signal.throwIfAborted();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(unavailable()), 10000);
  const combined = AbortSignal.any([signal, deadline.signal]);
  const budget = { bytes: 0 };
  const limits = {
    page: options.includeMenu || options.includeParkContext ? pageBytes * 2 : pageBytes,
    total: options.includeMenu || options.includeParkContext ? totalBytes * 2 : totalBytes,
    compressed: Boolean(options.includeParkContext),
  };
  const pages: OfficialTicketPage[] = [];
  try {
    const start = safeUrl(website);
    const site = start.hostname.replace(/^www\./, "");
    const seen = new Set<string>();
    const read = async (initial: URL) => {
      let url = initial;
      for (let redirect = 0; redirect <= 2; redirect++) {
        combined.throwIfAborted();
        if (seen.has(url.href)) return null;
        seen.add(url.href);
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(unavailable()), 4000);
        try {
          const value = await download(
            url,
            AbortSignal.any([combined, controller.signal]),
            budget,
            limits,
          );
          if ("redirect" in value) {
            url = safeUrl(value.redirect, site, url);
            continue;
          }
          const data = documentData(
            value.html,
            url,
            site,
            Boolean(options.includeMenu),
            Boolean(options.includeEstimateContext),
            Boolean(options.includeParkContext),
          );
          if (data.lines.length || data.menuLines?.length || data.estimateLines?.length)
            pages.push({
              url: url.href,
              lines: data.lines,
              ...(data.menuLines && { menuLines: data.menuLines }),
              ...(data.estimateLines?.length && { estimateLines: data.estimateLines }),
            });
          return data;
        } finally {
          clearTimeout(timeout);
        }
      }
      return null;
    };
    const homepage = await read(start);
    const links = [
      ...new Map((homepage?.links ?? []).map((link) => [link.url.href, link])).values(),
    ]
      .filter((link) => !seen.has(link.url.href))
      .slice(0, 2);
    for (const link of links) {
      try {
        await read(link.url);
      } catch {
        signal.throwIfAborted();
      }
    }
  } catch {
    signal.throwIfAborted();
  } finally {
    clearTimeout(timer);
  }
  signal.throwIfAborted();
  return pages;
}
