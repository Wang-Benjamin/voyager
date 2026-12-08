import { describe, expect, it } from "vitest";
import { menuPriceEvidence } from "@/lib/server/official-menu-evidence";
import type { OfficialTicketPage } from "@/lib/domain/official-ticket-price";

const homepage = "https://restaurant.org/";
const address = "130 King St West, Toronto, ON";
function page(menuLines: string[], path = "food/"): OfficialTicketPage {
  return { url: `${homepage}${path}`, lines: [], menuLines };
}
const location = () => page([address], "");

describe("independent official menu evidence", () => {
  it("associates actual Black+Blue-style main titles with the directly following price, ignoring navigation tabs", () => {
    const result = menuPriceEvidence([
      location(),
      page(
        [
          "Lunch",
          "Lunch 45",
          "Lunch Prix Fixe",
          "Weekend Brunch",
          "Dinner",
          "Menu section: Lunch Menu",
          "Menu section: SOUP & SALAD",
          "add protein to your salad: chicken +9",
          "Menu section: French Onion Soup",
          "Menu section: 22",
          "Gruyere and sourdough",
          "Menu section: SIGNATURE ENTREES",
          "Menu section: Smash Burger",
          "Menu section: 26",
          "Aged cheddar and burger sauce",
          "Menu section: Steak & Frites",
          "Menu section: 59",
          "Grilled steak and potatoes",
          "Menu section: King Salmon",
          "Menu section: 39",
          "Seasonal vegetables",
          "Menu section: Wild Mushroom Risotto",
          "Menu section: 35",
          "Arborio rice and mushrooms",
          "Menu section: Roasted Chicken",
          "Menu section: 38",
          "Pan jus and vegetables",
          "Australian Wagyu",
          "CANADIAN PRIME",
          "Menu section: STEAK ADD ONS",
          "Trio of Sauces",
          "15",
        ],
        "toronto-menu/",
      ),
    ]);
    expect(result).toEqual({
      sourceUrl: `${homepage}toronto-menu/`,
      currency: "CAD",
      items: [
        { label: "Smash Burger", amount: 2600, lunchOnly: true },
        { label: "Steak & Frites", amount: 5900, lunchOnly: true },
        { label: "King Salmon", amount: 3900, lunchOnly: true },
        { label: "Wild Mushroom Risotto", amount: 3500, lunchOnly: true },
        { label: "Roasted Chicken", amount: 3800, lunchOnly: true },
      ],
    });
  });

  it("supports Queens Harbour-style sections without taking add-on rows or raw-bar prices as mains", () => {
    const result = menuPriceEvidence([
      location(),
      page([
        "Menu section: Water & Earth",
        "chimichurri +4",
        "Lemon Toum Roasted Chicken",
        "36",
        "Roasted chicken with lemon and garlic",
        "Grilled Branzino",
        "45",
        "Grilled fish with herbs",
        "Miso Black Cod",
        "48",
        "Miso glaze and vegetables",
        "Steak Frites",
        "38",
        "Steak and fries",
        "Menu section: Pasta",
        "salmon +12 | shrimp +9 | chicken +9",
        "sub gluten-free pasta +3",
        "Spicy Rigatoni Alla Vodka",
        "24",
        "Tomato and cream sauce",
        "Miso Carbonara",
        "26",
        "Miso and parmesan",
        "Pillows of Love",
        "28",
        "Menu section: Oysters",
        "Half dozen",
        "24",
        "Menu section: Platters & Towers",
        "Seafood tower",
        "120",
      ]),
    ]);
    expect(result?.currency).toBe("CAD");
    expect(result?.items).toEqual([
      { label: "Lemon Toum Roasted Chicken", amount: 3600 },
      { label: "Grilled Branzino", amount: 4500 },
      { label: "Miso Black Cod", amount: 4800 },
      { label: "Steak Frites", amount: 3800 },
      { label: "Spicy Rigatoni Alla Vodka", amount: 2400 },
      { label: "Miso Carbonara", amount: 2600 },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/\+|Half dozen|tower/);
  });

  it("records a directly associated fixed lunch menu as lunch-only without claiming a fixed verified quote", () => {
    expect(menuPriceEvidence([location(), page(["Lunch Prix Fixe", "48"])])?.items).toEqual([
      { label: "Lunch Prix Fixe", amount: 4800, lunchOnly: true },
    ]);
    expect(menuPriceEvidence([page(["Lunch set menu CA$48"])])?.items).toEqual([
      { label: "Lunch set menu", amount: 4800, lunchOnly: true },
    ]);
  });

  it("marks a real lunch section and resets it for all-day food", () => {
    const result = menuPriceEvidence([
      location(),
      page([
        "Menu section: Lunch Menu",
        "Menu section: Burgers",
        "Smash Burger",
        "26",
        "Menu section: All Day Menu",
        "Menu section: Mains",
        "King Salmon",
        "39",
      ]),
    ]);
    expect(result?.items).toEqual([
      { label: "Smash Burger", amount: 2600, lunchOnly: true },
      { label: "King Salmon", amount: 3900 },
    ]);
  });

  it("does not carry a stale title across another title or a description", () => {
    const result = menuPriceEvidence([
      location(),
      page([
        "Mains",
        "Smash Burger",
        "King Salmon",
        "39",
        "Steak Frites",
        "served with fries and vegetables",
        "58",
        "Description of the next main",
        "please ask your server",
        "22",
      ]),
    ]);
    expect(result?.items).toEqual([{ label: "King Salmon", amount: 3900 }]);
  });

  it("does not use another dish's following restriction to reject the previous main", () => {
    const result = menuPriceEvidence([
      location(),
      page(["Mains", "King Salmon", "39", "Steak Frites weekday offer", "24"]),
    ]);
    expect(result?.items).toEqual([{ label: "King Salmon", amount: 3900 }]);
  });

  it.each([
    ["Lunch Prix Fixe", "48", "Weekdays only"],
    ["Lunch Special Monday-Friday", "48"],
    ["Menu section: Lunch Menu", "Monday to Friday", "Mains", "King Salmon", "39"],
    ["Menu section: Dinner Menu", "Mains", "King Salmon", "39"],
    ["Menu section: Happy Hour", "Mains", "Smash Burger", "12"],
    ["Mains", "Steak Frites from $30"],
    ["Mains", "Steak Frites", "30-45"],
    ["Mains", "King Salmon", "Market Price"],
    ["Sides", "Roasted Chicken", "12"],
    ["Beverages", "Coffee", "5"],
    ["Sushi Rolls", "Half dozen", "24"],
  ])("does not use conditional periods, market prices, sides or drinks: %j", (...lines) => {
    expect(menuPriceEvidence([location(), page(lines)])).toBeNull();
  });

  it.each([
    ["CAD", "Smash Burger $26", "CAD", 2600],
    ["All prices are in CAD", "Smash Burger 26", "CAD", 2600],
    ["", "Smash Burger CA$26", "CAD", 2600],
    ["", "Smash Burger USD 26.50", "USD", 2650],
    ["", "Smash Burger €26", "EUR", 2600],
    ["", "Smash Burger GBP 26", "GBP", 2600],
    ["JPY", "Salmon Bowl ¥1200", "JPY", 1200],
  ])("uses independent currency evidence (%s, %s)", (context, item, currency, amount) => {
    expect(menuPriceEvidence([page([context, "Mains", item])])).toMatchObject({
      currency,
      items: [{ amount }],
    });
  });

  it.each([
    ["Toronto", "Mains", "Smash Burger $26"],
    ["Mains", "Smash Burger 26"],
    ["Prices USD and CAD", "Mains", "Smash Burger $26"],
    ["CAD", "Mains", "Salmon Bowl ¥1200"],
    ["JPY", "Mains", "Salmon Bowl 1200.50"],
    ["CAD", "Mains", "Smash Burger 0"],
    ["Loading..."],
  ])("leaves absent, conflicting or unsupported monetary evidence unavailable: %j", (...lines) => {
    expect(menuPriceEvidence([page(lines)])).toBeNull();
  });

  it("never borrows a currency from a different website or mixed Canadian/US market page", () => {
    expect(
      menuPriceEvidence([
        page(["Mains", "Smash Burger $26"]),
        { url: "https://other.org/", lines: [address] },
      ]),
    ).toBeNull();
    expect(
      menuPriceEvidence([page([address, "Seattle WA 98101", "Mains", "Smash Burger $26"])]),
    ).toBeNull();
  });

  it("bounds input, disallows unsafe sources and returns samples from one cited page", () => {
    const candidates = [
      location(),
      page(["Mains", "Smash Burger", "26"]),
      page(["Mains", "King Salmon", "39", "Steak Frites", "59"], "mains/"),
    ];
    expect(menuPriceEvidence(candidates)?.sourceUrl).toBe(`${homepage}mains/`);
    expect(
      menuPriceEvidence([
        { ...page(["CAD", "Mains", "Smash Burger", "26"]), url: "http://restaurant.org/menu" },
      ]),
    ).toBeNull();
    expect(menuPriceEvidence([page(Array(321).fill("Mains"))])).toBeNull();
    expect(menuPriceEvidence([page(["x".repeat(1201)])])).toBeNull();
    expect(menuPriceEvidence(Array(5).fill(location()))).toBeNull();
  });
});
