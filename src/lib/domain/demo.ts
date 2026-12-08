import {
  type Activity,
  type ActivityAlternative,
  type PlaceCandidate,
  type TripInput,
  type Itinerary,
  tripDates,
} from "./schema";
import { toMinor, clock } from "./itinerary";

type Seed = [string, Activity["category"], number, number, number, number, string];
const destinations: Record<
  string,
  { timezone: string; names: string[]; places: Seed[]; alternativePlaces?: Seed[] }
> = {
  lisbon: {
    timezone: "Europe/Lisbon",
    names: ["Belém & the riverside", "The old town, slowly", "Gardens & new perspectives"],
    places: [
      [
        "Pastéis de Belém",
        "food",
        38.6975,
        -9.2032,
        45,
        8,
        "Start with a warm custard tart and a coffee in Belém.",
      ],
      [
        "Jerónimos Monastery",
        "culture",
        38.6979,
        -9.2067,
        90,
        18,
        "Take your time with the cloisters and intricate Manueline stonework.",
      ],
      [
        "Belém riverside lunch",
        "food",
        38.6944,
        -9.206,
        75,
        22,
        "Leave space for a relaxed lunch beside the Tagus.",
      ],
      [
        "Belém Tower gardens",
        "sightseeing",
        38.6916,
        -9.216,
        60,
        0,
        "Walk the waterfront and enjoy the tower from its riverside gardens.",
      ],
      [
        "Praça do Comércio",
        "sightseeing",
        38.7078,
        -9.1366,
        50,
        0,
        "Begin in the open square where the city meets the river.",
      ],
      [
        "Lisbon Cathedral",
        "culture",
        38.7098,
        -9.1327,
        60,
        5,
        "Explore the cathedral and the surrounding lanes on foot.",
      ],
      [
        "Alfama lunch",
        "food",
        38.7113,
        -9.129,
        75,
        20,
        "Pause for lunch in one of Alfama's neighborhood restaurants.",
      ],
      [
        "Miradouro de Santa Luzia",
        "nature",
        38.7118,
        -9.1303,
        60,
        0,
        "Finish with tiled terraces and views over the red rooftops.",
      ],
      [
        "Jardim da Estrela",
        "nature",
        38.7148,
        -9.16,
        70,
        0,
        "Find a quiet path through one of Lisbon's leafy neighborhood gardens.",
      ],
      [
        "National Museum of Ancient Art",
        "museum",
        38.7044,
        -9.1618,
        120,
        15,
        "Browse Portuguese paintings and decorative arts at an unhurried pace.",
      ],
      [
        "Santos neighborhood lunch",
        "food",
        38.7071,
        -9.1552,
        75,
        22,
        "Try a small neighborhood lunch spot in Santos.",
      ],
      [
        "Time Out Market surroundings",
        "shopping",
        38.707,
        -9.1458,
        60,
        10,
        "Explore the market area and the shops around Cais do Sodré.",
      ],
    ],
    // Extra choices never alter the seeded schedule. Coordinates and prices are illustrative.
    alternativePlaces: [
      [
        "Manteigaria Chiado",
        "food",
        38.7107,
        -9.1435,
        45,
        8,
        "A sample pastry and coffee option in Chiado.",
      ],
      [
        "A Brasileira do Chiado",
        "food",
        38.7108,
        -9.142,
        60,
        18,
        "A sample café option in Chiado.",
      ],
      [
        "Cervejaria Ramiro",
        "food",
        38.7201,
        -9.1359,
        75,
        35,
        "A sample restaurant option on Avenida Almirante Reis.",
      ],
      [
        "Castelo de São Jorge",
        "culture",
        38.7139,
        -9.1335,
        90,
        18,
        "A sample cultural visit on Lisbon's castle hill.",
      ],
      [
        "Parque Eduardo VII",
        "nature",
        38.7286,
        -9.1525,
        60,
        0,
        "A sample outdoor walk in central Lisbon.",
      ],
      [
        "Miradouro da Senhora do Monte",
        "sightseeing",
        38.7191,
        -9.1328,
        45,
        0,
        "A sample viewpoint stop in the Graça neighborhood.",
      ],
    ],
  },
  paris: {
    timezone: "Europe/Paris",
    names: ["Along the Seine", "Art & neighborhood cafés", "A slower Paris"],
    places: [
      [
        "Jardin du Luxembourg",
        "nature",
        48.8462,
        2.3372,
        75,
        0,
        "Start with the gardens and a quiet morning walk.",
      ],
      [
        "Latin Quarter cafés",
        "food",
        48.8506,
        2.3451,
        60,
        18,
        "Take a café break in the Latin Quarter.",
      ],
      [
        "Île de la Cité",
        "culture",
        48.8546,
        2.3477,
        90,
        0,
        "Explore the island's streets and riverside views.",
      ],
      [
        "Seine riverside walk",
        "sightseeing",
        48.8584,
        2.341,
        60,
        0,
        "Follow the river at your own pace.",
      ],
      [
        "Musée d'Orsay",
        "museum",
        48.86,
        2.3266,
        120,
        16,
        "Allow time for the Impressionist galleries.",
      ],
      [
        "Saint-Germain lunch",
        "food",
        48.8538,
        2.3333,
        75,
        25,
        "Settle into a neighborhood bistro for lunch.",
      ],
      [
        "Jardin des Tuileries",
        "nature",
        48.8635,
        2.3275,
        75,
        0,
        "Spend the afternoon around the garden's broad paths.",
      ],
      [
        "Palais-Royal gardens",
        "sightseeing",
        48.8652,
        2.3371,
        60,
        0,
        "Explore the arcades and the gardens.",
      ],
    ],
    // Extra choices keep the daily sample schedule stable. Coordinates and prices are illustrative.
    alternativePlaces: [
      [
        "Café de Flore",
        "food",
        48.8542,
        2.3325,
        60,
        25,
        "A sample café option in Saint-Germain-des-Prés.",
      ],
      [
        "Bouillon Chartier Grands Boulevards",
        "food",
        48.8719,
        2.3431,
        75,
        22,
        "A sample restaurant option near the Grands Boulevards.",
      ],
      [
        "Panthéon",
        "culture",
        48.8462,
        2.3464,
        90,
        15,
        "A sample cultural visit in the Latin Quarter.",
      ],
      ["Parc Monceau", "nature", 48.8796, 2.3089, 60, 0, "A sample garden walk in western Paris."],
      [
        "Place des Vosges",
        "sightseeing",
        48.8555,
        2.3655,
        60,
        0,
        "A sample square and arcade visit in the Marais.",
      ],
    ],
  },
  tokyo: {
    timezone: "Asia/Tokyo",
    names: ["Asakusa & the river", "Gardens & city life", "Neighborhood discoveries"],
    places: [
      [
        "Sensō-ji",
        "culture",
        35.7148,
        139.7967,
        90,
        0,
        "Explore the temple grounds in the morning.",
      ],
      [
        "Nakamise shopping street",
        "shopping",
        35.7125,
        139.7965,
        60,
        1200,
        "Browse the small shops on the approach to the temple.",
      ],
      [
        "Asakusa lunch",
        "food",
        35.7113,
        139.7945,
        75,
        2000,
        "Take a relaxed lunch break in Asakusa.",
      ],
      [
        "Sumida Park",
        "nature",
        35.7134,
        139.8032,
        60,
        0,
        "Walk along the river and enjoy the open space.",
      ],
      [
        "Ueno Park",
        "nature",
        35.7154,
        139.7741,
        75,
        0,
        "Start your morning with a stroll around Ueno Park.",
      ],
      [
        "Tokyo National Museum",
        "museum",
        35.7188,
        139.7765,
        120,
        1000,
        "Explore Japanese art and historical collections.",
      ],
      [
        "Ueno neighborhood lunch",
        "food",
        35.7118,
        139.7745,
        75,
        1800,
        "Find a neighborhood restaurant around Ueno.",
      ],
      [
        "Ameyoko",
        "shopping",
        35.7094,
        139.7747,
        60,
        1000,
        "Wander through the lively market streets.",
      ],
    ],
    // Extra choices keep the daily sample schedule stable. Coordinates and prices are illustrative.
    alternativePlaces: [
      [
        "Asakusa Mugitoro",
        "food",
        35.7098,
        139.7969,
        75,
        2500,
        "A sample restaurant option around Asakusa.",
      ],
      [
        "Ueno Yabu Soba",
        "food",
        35.7086,
        139.7744,
        60,
        1800,
        "A sample soba restaurant option around Ueno.",
      ],
      ["Asakusa Shrine", "culture", 35.7153, 139.7976, 45, 0, "A sample shrine visit in Asakusa."],
      [
        "Nezu Shrine",
        "culture",
        35.7202,
        139.7608,
        60,
        0,
        "A sample cultural stop in the Nezu neighborhood.",
      ],
      [
        "Rikugien Gardens",
        "nature",
        35.733,
        139.7466,
        75,
        300,
        "A sample garden visit in northern Tokyo.",
      ],
      [
        "Kiyosumi Gardens",
        "nature",
        35.6813,
        139.7988,
        75,
        150,
        "A sample garden visit in the Kiyosumi neighborhood.",
      ],
    ],
  },
};
export function demoCandidates(
  destination: string,
  includePrices = false,
): { candidates: PlaceCandidate[]; timezone: string; names: string[] } | null {
  const match = Object.keys(destinations).find(
    (key) =>
      destination.toLowerCase().includes(key) ||
      (key === "lisbon" && destination.toLowerCase().includes("lisboa")),
  );
  if (!match) return null;
  const city = destinations[match];
  return {
    candidates: [...city.places, ...(city.alternativePlaces ?? [])].map((place, index) => ({
      id: `demo_${match}_${index}`,
      name: place[0],
      category: place[1],
      ...(place[1] === "food" && place[6].includes("a coffee") && { isCafe: true }),
      ...(includePrices && {
        costRange: {
          min: toMinor(place[5], match === "tokyo" ? "JPY" : "EUR"),
          max: toMinor(place[5], match === "tokyo" ? "JPY" : "EUR"),
          currency: match === "tokyo" ? "JPY" : "EUR",
        },
      }),
      address: `${city === destinations.tokyo ? "Tokyo, Japan" : city === destinations.paris ? "Paris, France" : "Lisbon, Portugal"}`,
      location: { lat: place[2], lng: place[3] },
      openingHours: null,
      hours: null,
      source: {
        provider: "demo",
        id: `demo_${match}_${index}`,
        url: null,
        retrievedAt: new Date().toISOString(),
      },
    })),
    timezone: city.timezone,
    names: city.names,
  };
}

const compatibleCategories: Record<Activity["category"], Activity["category"][]> = {
  food: ["food"],
  museum: ["museum", "culture", "sightseeing"],
  culture: ["culture", "museum", "sightseeing"],
  nature: ["nature", "sightseeing"],
  sightseeing: ["sightseeing", "nature", "culture"],
  shopping: ["shopping", "sightseeing", "culture"],
  other: ["other", "culture", "museum", "nature", "sightseeing", "shopping"],
};
const sampleCategoryLabels: Record<Activity["category"], string> = {
  food: "food and drink",
  museum: "museum",
  culture: "cultural",
  nature: "outdoor",
  sightseeing: "sightseeing",
  shopping: "shopping",
  other: "local",
};

function sampleAlternatives(
  input: TripInput,
  primary: PlaceCandidate,
  candidates: PlaceCandidate[],
): ActivityAlternative[] {
  const compatible = compatibleCategories[primary.category];
  const names = new Set([primary.name.trim().toLocaleLowerCase("en-US")]);
  const identities = new Set([primary.id]);
  const distance = (candidate: PlaceCandidate) =>
    primary.location && candidate.location
      ? Math.hypot(
          candidate.location.lat - primary.location.lat,
          candidate.location.lng - primary.location.lng,
        )
      : Number.POSITIVE_INFINITY;
  return candidates
    .filter((candidate) => candidate.id !== primary.id && compatible.includes(candidate.category))
    .sort(
      (a, b) =>
        compatible.indexOf(a.category) - compatible.indexOf(b.category) ||
        distance(a) - distance(b),
    )
    .filter((candidate) => {
      const name = candidate.name.trim().toLocaleLowerCase("en-US");
      if (names.has(name) || identities.has(candidate.id)) return false;
      names.add(name);
      identities.add(candidate.id);
      return true;
    })
    .slice(0, 3)
    .map((candidate) => ({
      placeId: candidate.id,
      googlePlaceId: null,
      name: candidate.name,
      description: "",
      category: candidate.category,
      address: candidate.address,
      location: candidate.location,
      openingHours: candidate.openingHours,
      hours: candidate.hours,
      sources: [candidate.source],
      cost: candidate.costRange?.currency === input.currency ? candidate.costRange.min : null,
      costRange: candidate.costRange ?? null,
      costBasis: "person",
      costStatus: candidate.costRange ? "estimated" : "unknown",
      recommendationReason: `A different ${sampleCategoryLabels[candidate.category]} stop in ${input.destination.split(",")[0]} from the sample collection. Compare its location and opening hours with your planned visit.`,
    }));
}

export function makeDemoTrip(input: TripInput): Itinerary | null {
  const data = demoCandidates(input.destination, true);
  if (!data) return null;
  const key = Object.keys(destinations).find((key) => data.candidates[0].id.includes(`_${key}_`))!;
  const city = destinations[key];
  const dates = tripDates(input.startDate, input.endDate);
  const perDay = input.pace === "relaxed" ? 3 : 4;
  // A choice already used on another day cannot replace a stop in this trip.
  const scheduledIds = new Set(
    dates.flatMap((_, dayIndex) =>
      Array.from(
        { length: perDay },
        (_, index) => data.candidates[(dayIndex * 4 + index) % city.places.length].id,
      ),
    ),
  );
  const alternativeCandidates = data.candidates.filter(
    (candidate) => !scheduledIds.has(candidate.id),
  );
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    title: `${input.destination.split(",")[0]}, at your pace`,
    input,
    timezone: data.timezone,
    days: dates.map((date, dayIndex) => {
      let cursor = 9 * 60;
      const base = (dayIndex * 4) % city.places.length;
      return {
        id: crypto.randomUUID(),
        date,
        title: city.names[dayIndex % city.names.length],
        activities: Array.from({ length: perDay }, (_, index) => {
          const sourceIndex = (base + index) % city.places.length;
          const seed = city.places[sourceIndex];
          const candidate = data.candidates[sourceIndex];
          const startTime = clock(cursor);
          cursor += seed[4] + 30;
          const nativeCurrency = key === "tokyo" ? "JPY" : "EUR";
          return {
            id: crypto.randomUUID(),
            name: candidate.name,
            description: seed[6],
            category: seed[1],
            startTime,
            duration: seed[4],
            cost: input.currency === nativeCurrency ? toMinor(seed[5], input.currency) : null,
            costBasis: "person",
            costStatus: input.currency === nativeCurrency ? "estimated" : "unknown",
            address: candidate.address,
            location: candidate.location,
            placeId: candidate.id,
            googlePlaceId: null,
            openingHours: null,
            hours: null,
            sources: [candidate.source],
            alternatives: sampleAlternatives(input, candidate, alternativeCandidates),
          } satisfies Activity;
        }),
      };
    }),
    limitations: [
      "This sample uses a fixed place collection. Prices, opening hours, dietary suitability, and accessibility have not been verified.",
      ...(input.dietary || input.accessibility || input.notes
        ? [
            "The local sample cannot fully interpret special requests. Review each activity before traveling.",
          ]
        : []),
      ...(tripDates(input.startDate, input.endDate).length > city.places.length / 4
        ? ["The sample place collection repeats on longer trips."]
        : []),
    ],
    schemaVersion: 1,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };
}
export function defaultTripInput(): TripInput {
  return {
    destination: "Lisbon, Portugal",
    startDate: "2027-06-12",
    endDate: "2027-06-14",
    travelers: 2,
    budget: 450,
    currency: "EUR",
    budgetBasis: "group",
    interests: ["culture", "food", "nature"],
    dietary: "",
    pace: "moderate",
    transport: "walk",
    accessibility: "",
    notes: "",
  };
}
