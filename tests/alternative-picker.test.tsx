// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AlternativePicker } from "@/components/alternative-picker";
import { PlacePhoto, PlacePhotosProvider } from "@/components/place-photo";
import { alternativeKey } from "@/lib/domain/alternative-selection";
import { makeDemoTrip, defaultTripInput } from "@/lib/domain/demo";

const network = vi.fn();
const photos = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/client/api", async (original) => ({
  ...(await original<typeof import("@/lib/client/api")>()),
  api: photos.api,
}));

function fixture() {
  const trip = makeDemoTrip(defaultTripInput())!;
  const day = trip.days[0];
  const current = day.activities[0];
  const sample = current.alternatives![0];
  current.alternatives = [
    {
      ...sample,
      placeId: "unplanned_cafe",
      googlePlaceId: null,
      name: "Riverside café",
      cost: 1200,
      costRange: null,
      location: { lat: 38.73, lng: -9.2032 },
      recommendationReason: "A quieter food stop with a different location.",
    },
    {
      ...sample,
      placeId: "unplanned_garden_cafe",
      googlePlaceId: null,
      name: "Garden café",
      cost: 600,
      costRange: null,
      location: { lat: 38.731, lng: -9.204 },
      recommendationReason: "A lower sample food cost near another neighborhood.",
    },
    {
      ...sample,
      placeId: day.activities[1].placeId!,
      googlePlaceId: day.activities[1].googlePlaceId,
      name: day.activities[1].name,
      recommendationReason: "This place is already on the itinerary.",
    },
  ];
  const onClose = vi.fn();
  const onAccept = vi.fn().mockResolvedValue(undefined);
  return {
    trip,
    day,
    current,
    onClose,
    onAccept,
    props: { trip, dayId: day.id, activityId: current.id, busy: false, onClose, onAccept },
  };
}

beforeEach(() => {
  network.mockReset().mockRejectedValue(new Error("Unexpected network request"));
  photos.api.mockReset().mockResolvedValue({ photo: null });
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("single-stop alternative picker", () => {
  it("starts unselected, uses real single-choice controls and blocks already-planned places", () => {
    const { props, current } = fixture();
    render(<AlternativePicker {...props} />);
    expect(screen.getByRole("dialog", { name: "Choose an alternative" })).toBeTruthy();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios).toHaveLength(3);
    expect(radios.every((radio) => !radio.checked)).toBe(true);
    expect(radios[2].disabled).toBe(true);
    expect(
      screen.getByText("This place is already planned elsewhere in your itinerary."),
    ).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Riverside café" }));
    expect(
      (screen.getByRole("radio", { name: "Riverside café" }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Garden café" }));
    expect(
      (screen.getByRole("radio", { name: "Riverside café" }) as HTMLInputElement).checked,
    ).toBe(false);
    expect((screen.getByRole("radio", { name: "Garden café" }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.getByText(current.name, { exact: true })).toBeTruthy();
    expect(network).not.toHaveBeenCalled();
  });

  it("previews budget differences and delayed visit times without changing the trip", () => {
    const { props, trip, day } = fixture();
    const original = structuredClone(trip);
    render(<AlternativePicker {...props} />);
    fireEvent.click(screen.getByRole("radio", { name: "Riverside café" }));
    const preview = screen.getByRole("region", { name: "Replacement preview" });
    expect(within(preview).getByText("Trip estimate before")).toBeTruthy();
    expect(within(preview).getByText("Trip estimate after")).toBeTruthy();
    expect(within(preview).getByText("+€8.00", { exact: true })).toBeTruthy();
    const times = within(preview).getByRole("list", { name: "Updated visit times" });
    expect(within(times).getByText(day.activities[1].name, { exact: true })).toBeTruthy();
    expect(within(times).getByText(day.activities[1].startTime, { exact: true })).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(trip).toEqual(original);
    expect(network).not.toHaveBeenCalled();
  });

  it("cancels without accepting or mutating the itinerary", () => {
    const { props, trip, onClose, onAccept } = fixture();
    const original = structuredClone(trip);
    render(<AlternativePicker {...props} />);
    fireEvent.click(screen.getByRole("radio", { name: "Riverside café" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onAccept).not.toHaveBeenCalled();
    expect(trip).toEqual(original);
  });

  it("passes only the canonical selected key when applying", async () => {
    const { props, current, onAccept } = fixture();
    render(<AlternativePicker {...props} />);
    fireEvent.click(screen.getByRole("radio", { name: "Riverside café" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply replacement" }));
    await waitFor(() => expect(onAccept).toHaveBeenCalledOnce());
    expect(onAccept).toHaveBeenCalledWith(alternativeKey(current.alternatives![0]));
    expect(onAccept.mock.calls[0]).toHaveLength(1);
  });

  it("explains legacy stops without saved choices and never requests generation", () => {
    const { props, current, onClose } = fixture();
    delete current.alternatives;
    render(<AlternativePicker {...props} />);
    expect(screen.getByText(/No saved alternatives.*Generate a new itinerary/)).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(network).not.toHaveBeenCalled();
  });

  it("shows preview errors and prevents invalid replacements", () => {
    const { props, current, onAccept } = fixture();
    current.alternatives![0].location = null;
    render(<AlternativePicker {...props} />);
    fireEvent.click(screen.getByRole("radio", { name: "Riverside café" }));
    expect(screen.getByRole("alert").textContent).toMatch(/location.*unavailable/i);
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Apply replacement" }));
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Replacement preview" })).toBeNull();
  });

  it("does not offer the current place as a selectable replacement", () => {
    const { props, current } = fixture();
    current.alternatives![0] = {
      ...current.alternatives![0],
      placeId: current.placeId!,
      googlePlaceId: current.googlePlaceId,
      name: current.name,
    };
    render(<AlternativePicker {...props} />);
    expect((screen.getByRole("radio", { name: current.name }) as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("This is the current place.")).toBeTruthy();
  });

  it("disables a legacy place-ID duplicate even when only the scheduled stop has a Google ID", () => {
    const { props, current, day } = fixture();
    day.activities[1].googlePlaceId = "canonical_scheduled_place";
    current.alternatives![2] = {
      ...current.alternatives![2],
      googlePlaceId: null,
      placeId: day.activities[1].placeId!,
      name: "Legacy scheduled stop",
    };
    render(<AlternativePicker {...props} />);
    expect(
      (screen.getByRole("radio", { name: "Legacy scheduled stop" }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      screen.getByText("This place is already planned elsewhere in your itinerary."),
    ).toBeTruthy();
  });

  it("guards all selection and close controls while busy", () => {
    const { props, onClose, onAccept } = fixture();
    render(<AlternativePicker {...props} busy />);
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole("button", { name: "Close dialog" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      screen.getAllByRole("radio").every((radio) => (radio as HTMLInputElement).disabled),
    ).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Riverside café" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("locks controls until an accept promise settles and displays save failures", async () => {
    const { props, onAccept, onClose } = fixture();
    let reject!: (reason: Error) => void;
    onAccept.mockReturnValue(
      new Promise<void>((_resolve, failed) => {
        reject = failed;
      }),
    );
    render(<AlternativePicker {...props} />);
    fireEvent.click(screen.getByRole("radio", { name: "Riverside café" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply replacement" }));
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole("button", { name: "Close dialog" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Apply replacement" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onAccept).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => reject(new Error("A newer trip revision is available.")));
    expect(screen.getByRole("alert").textContent).toContain("A newer trip revision is available.");
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("uses readable names and canonical links for stored Google references", () => {
    const { props, current } = fixture();
    current.name = "Saved Google place";
    current.googlePlaceId = "saved_current";
    current.sources = [
      { provider: "google", id: "saved_current", url: null, retrievedAt: "2026-12-07" },
    ];
    current.alternatives![0] = {
      ...current.alternatives![0],
      name: "Saved Google place",
      googlePlaceId: "saved_choice",
      sources: [{ provider: "google", id: "saved_choice", url: null, retrievedAt: "2026-12-07" }],
    };
    render(<AlternativePicker {...props} />);
    expect(screen.getByText("Saved current place", { exact: true })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Saved alternative 1" })).toBeTruthy();
    const link = screen.getByRole("link", { name: "Open Saved alternative 1 in Google Maps" });
    expect(new URL(link.getAttribute("href")!).searchParams.get("query_place_id")).toBe(
      "saved_choice",
    );
    expect(screen.queryByText("Saved Google place", { exact: true })).toBeNull();
    expect(network).not.toHaveBeenCalled();
  });

  it("shows a single estimate without an AI label while preserving the pricing metadata", () => {
    const { props, current } = fixture();
    const option = current.alternatives![0];
    option.cost = null;
    option.costRange = null;
    option.costStatus = "unknown";
    option.priceEstimate = {
      min: 500,
      max: 1000,
      currency: "EUR",
      basis: "person",
      estimatedAt: "2026-12-07T00:00:00Z",
      method: "ai",
      scope: "city-category",
    };
    render(<AlternativePicker {...props} />);
    expect(screen.getByText("€15.00 estimate · group of 2", { exact: true })).toBeTruthy();
    expect(screen.getByText(/Rough estimate based on the city and activity category/)).toBeTruthy();
    expect(screen.queryByText(/\bAI\b/)).toBeNull();
    expect(option.priceEstimate).toMatchObject({ min: 500, max: 1000, method: "ai" });
    expect(network).not.toHaveBeenCalled();
  });

  it("shows an official-menu estimate with a separate source link while preserving selection and preview", () => {
    const { props, current, onAccept } = fixture();
    const option = current.alternatives![0];
    option.cost = null;
    option.costRange = null;
    option.priceLevel = null;
    option.costStatus = "unknown";
    option.priceEstimate = {
      min: 1800,
      max: 1800,
      currency: "EUR",
      basis: "person",
      estimatedAt: "2026-12-07T00:00:00Z",
      method: "ai",
      scope: "official-menu",
      sourceUrl: "https://restaurant.example/menu",
    };
    render(<AlternativePicker {...props} />);
    const radio = screen.getByRole("radio", { name: option.name }) as HTMLInputElement;
    const card = within(radio.closest("li")!);
    expect(card.getByText("€36.00 menu estimate · group of 2", { exact: true })).toBeTruthy();
    expect(card.getByText(/Estimates one meal per person from the official menu/)).toBeTruthy();
    expect(card.getByText(/Tax and tip are not included in this estimate/)).toBeTruthy();
    expect(card.queryByText(/Rough estimate based on the city/)).toBeNull();
    const source = card.getByRole("link", { name: "View official menu" });
    expect(source.getAttribute("href")).toBe("https://restaurant.example/menu");
    expect(source.closest("label")).toBeNull();
    fireEvent.click(source);
    expect(radio.checked).toBe(false);
    fireEvent.click(radio);
    expect(screen.getByRole("region", { name: "Replacement preview" })).toBeTruthy();
    expect(onAccept).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  it("shows a website group estimate and source outside the alternative's radio label", () => {
    const { props, current, onAccept } = fixture();
    const option = current.alternatives![0];
    Object.assign(option, {
      cost: null,
      costRange: null,
      priceLevel: null,
      costStatus: "unknown",
      priceEstimate: {
        min: 1800,
        max: 1800,
        currency: "EUR",
        basis: "group",
        estimatedAt: "2026-12-07T00:00:00Z",
        method: "ai",
        scope: "official-website",
        sourceUrl: "https://activity.example/prices",
      },
    });
    render(<AlternativePicker {...props} />);
    const radio = screen.getByRole("radio", { name: option.name }) as HTMLInputElement;
    const card = within(radio.closest("li")!);
    expect(card.getByText("€18.00 website estimate · group of 2", { exact: true })).toBeTruthy();
    expect(card.getByText("Estimate based on information from the official website.")).toBeTruthy();
    expect(card.queryByText(/Rough estimate based on the city/)).toBeNull();
    expect(card.queryByText(/Tax and tip/)).toBeNull();
    const source = card.getByRole("link", { name: "View official website" });
    expect(source.getAttribute("href")).toBe("https://activity.example/prices");
    expect(source.closest("label")).toBeNull();
    fireEvent.click(source);
    expect(radio.checked).toBe(false);
    fireEvent.click(radio);
    expect(screen.getByRole("region", { name: "Replacement preview" })).toBeTruthy();
    expect(onAccept).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  it("reuses the existing Google cover request and keeps image clicks separate from selection", async () => {
    const { props, current, onAccept } = fixture();
    const option = current.alternatives![0];
    option.googlePlaceId = "shared_cover_place";
    const url = "https://lh3.googleusercontent.com/shared-cover";
    photos.api.mockResolvedValue({ photo: { url, width: 1200, height: 800, authors: [] } });
    vi.stubGlobal("IntersectionObserver", undefined);
    render(
      <PlacePhotosProvider>
        <PlacePhoto
          placeId="shared_cover_place"
          name="Already open place photo"
          variant="preview"
        />
        <AlternativePicker {...props} />
      </PlacePhotosProvider>,
    );
    const image = await screen.findByRole("img", { name: option.name });
    expect(image.getAttribute("src")).toBe(url);
    await waitFor(() => expect(document.querySelectorAll(`img[src="${url}"]`)).toHaveLength(2));
    expect(photos.api).toHaveBeenCalledOnce();
    expect(photos.api).toHaveBeenCalledWith(
      "places/photo",
      expect.objectContaining({ method: "POST", body: { placeId: "shared_cover_place" } }),
    );
    const radio = screen.getByRole("radio", { name: option.name }) as HTMLInputElement;
    const card = radio.closest("li")!;
    expect(within(card).queryByText("Google Maps", { exact: true })).toBeNull();
    expect(card.querySelector(".place-photo-brand")).toBeNull();
    expect(radio.checked).toBe(false);
    fireEvent.click(image);
    expect(radio.checked).toBe(false);
    expect(onAccept).not.toHaveBeenCalled();
    expect(photos.api).toHaveBeenCalledOnce();
    expect(network).not.toHaveBeenCalled();
  });

  it("keeps a candidate selectable when its Google cover photo is absent", async () => {
    const { props, current } = fixture();
    const option = current.alternatives![0];
    option.googlePlaceId = "place_without_photo";
    vi.stubGlobal("IntersectionObserver", undefined);
    render(
      <PlacePhotosProvider>
        <AlternativePicker {...props} />
      </PlacePhotosProvider>,
    );
    const radio = screen.getByRole("radio", { name: option.name }) as HTMLInputElement;
    const card = radio.closest("li")!;
    await within(card).findByText("No photo available");
    fireEvent.click(radio);
    expect(radio.checked).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Apply replacement" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(photos.api).toHaveBeenCalledOnce();
    expect(network).not.toHaveBeenCalled();
  });
});
