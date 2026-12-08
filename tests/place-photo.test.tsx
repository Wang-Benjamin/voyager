// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PlacePhoto, PlacePhotosProvider } from "@/components/place-photo";
import type { PlacePhotoResult } from "@/lib/domain/place-photo";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/client/api", () => ({ api: mocks.api }));

type Observed = {
  targets: Set<Element>;
  callback: IntersectionObserverCallback;
  instance: IntersectionObserver;
};
const observers: Observed[] = [];

function deferred() {
  let resolve!: (value: PlacePhotoResult) => void;
  const promise = new Promise<PlacePhotoResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function photoFor(placeId = "museum"): PlacePhotoResult {
  return {
    photo: {
      url: `https://lh3.googleusercontent.com/${placeId}`,
      width: 1200,
      height: 800,
      authors: [{ name: "Photo contributor", url: "https://maps.google.com/maps/contrib/123" }],
      mapsUrl: "https://maps.google.com/maps?cid=123",
    },
  };
}

async function revealThumbnails() {
  await act(async () => {
    for (const observer of observers) {
      const entries = [...observer.targets].map(
        (target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry,
      );
      if (entries.length) observer.callback(entries, observer.instance);
    }
  });
}

beforeEach(() => {
  observers.length = 0;
  mocks.api.mockReset().mockResolvedValue(photoFor());
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private record: Observed;
      constructor(callback: IntersectionObserverCallback) {
        this.record = {
          targets: new Set(),
          callback,
          instance: this as unknown as IntersectionObserver,
        };
        observers.push(this.record);
      }
      observe(target: Element) {
        this.record.targets.add(target);
      }
      disconnect() {
        this.record.targets.clear();
      }
      unobserve(target: Element) {
        this.record.targets.delete(target);
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("place photo presentation", () => {
  it.each(["thumbnail", "preview"] as const)(
    "omits %s photo badges and keeps author and source links in the enlarged viewer",
    async (variant) => {
      render(
        <PlacePhotosProvider>
          <PlacePhoto placeId="museum" name="City Museum" variant={variant} />
        </PlacePhotosProvider>,
      );
      expect(observers).toHaveLength(variant === "thumbnail" ? 1 : 0);
      if (variant === "thumbnail") {
        expect(mocks.api).not.toHaveBeenCalled();
        await revealThumbnails();
      }

      const image = await screen.findByRole("img", { name: "City Museum" });
      expect(image.getAttribute("src")).toBe(photoFor().photo!.url);
      expect(image.getAttribute("srcset")).toBeNull();
      expect(screen.queryByText("Google Maps", { exact: true })).toBeNull();
      expect(image.closest("figure")?.querySelector(".place-photo-brand")).toBeNull();
      expect(image.closest("figure")?.querySelector("figcaption")).toBeNull();
      expect(screen.queryByRole("link", { name: "Photo contributor" })).toBeNull();
      expect(screen.queryByRole("link", { name: "View photo on Google Maps" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "View photo of City Museum" }));
      const expanded = screen.getByRole("dialog", { name: "Photo of City Museum" });
      expect(expanded.querySelector(".place-photo-brand")).toBeNull();
      expect(within(expanded).queryByText("Google Maps", { exact: true })).toBeNull();
      expect(within(expanded).getByRole("img", { name: "City Museum" }).getAttribute("src")).toBe(
        photoFor().photo!.url,
      );
      expect(
        within(expanded).getByRole("link", { name: "Photo contributor" }).getAttribute("href"),
      ).toBe("https://maps.google.com/maps/contrib/123");
      expect(
        within(expanded)
          .getByRole("link", { name: "View photo on Google Maps" })
          .getAttribute("href"),
      ).toBe(photoFor().photo!.mapsUrl);
      expect(mocks.api).toHaveBeenCalledOnce();
      expect(mocks.api).toHaveBeenCalledWith(
        "places/photo",
        expect.objectContaining({
          method: "POST",
          body: { placeId: "museum" },
          signal: expect.any(AbortSignal),
          timeout: 30000,
        }),
      );
    },
  );

  it("shares one place request between a visible thumbnail and the details image", async () => {
    const pending = deferred();
    mocks.api.mockReturnValue(pending.promise);
    render(
      <PlacePhotosProvider>
        <PlacePhoto placeId="museum" name="City Museum" />
        <PlacePhoto placeId="museum" name="City Museum" variant="preview" />
      </PlacePhotosProvider>,
    );
    await revealThumbnails();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    await act(async () => pending.resolve(photoFor()));
    expect(screen.getAllByRole("img", { name: "City Museum" })).toHaveLength(2);
  });

  it("keeps at most three place requests in progress and starts queued places as slots free", async () => {
    const pending = Array.from({ length: 5 }, deferred);
    mocks.api.mockImplementation((_path, options) => {
      const index = Number(options.body.placeId.replace("place_", ""));
      return pending[index].promise;
    });
    render(
      <PlacePhotosProvider>
        {pending.map((_, index) => (
          <PlacePhoto
            key={index}
            placeId={`place_${index}`}
            name={`Place ${index}`}
            variant="preview"
          />
        ))}
      </PlacePhotosProvider>,
    );
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3));
    await act(async () => pending[0].resolve(photoFor("place_0")));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(4));
    await act(async () => pending[1].resolve(photoFor("place_1")));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(5));
    await act(async () => {
      pending.slice(2).forEach((request, index) => request.resolve(photoFor(`place_${index + 2}`)));
    });
    expect(screen.getAllByRole("img")).toHaveLength(5);
  });

  it("makes no requests for disabled photos or unresolved places", async () => {
    render(
      <>
        <PlacePhotosProvider enabled={false}>
          <PlacePhoto placeId="museum" name="Demo museum" variant="preview" />
        </PlacePhotosProvider>
        <PlacePhotosProvider>
          <PlacePhoto placeId={null} name="Unverified stop" variant="preview" />
        </PlacePhotosProvider>
      </>,
    );
    await act(async () => {});
    expect(mocks.api).not.toHaveBeenCalled();
    expect(screen.getByText("Photos available when connected")).toBeTruthy();
    expect(screen.getByText("No photo available")).toBeTruthy();
  });

  it("shows a neutral placeholder when the place has no photo", async () => {
    mocks.api.mockResolvedValue({ photo: null });
    render(
      <PlacePhotosProvider>
        <PlacePhoto placeId="museum" name="City Museum" variant="preview" />
      </PlacePhotosProvider>,
    );
    await screen.findByText("No photo available");
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.queryByText("Google Maps")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry photo" })).toBeNull();
  });

  it("lets the user retry a failed request without disturbing the activity", async () => {
    mocks.api.mockRejectedValueOnce(new Error("Service unavailable")).mockResolvedValue(photoFor());
    render(
      <PlacePhotosProvider>
        <PlacePhoto placeId="museum" name="City Museum" variant="preview" />
      </PlacePhotosProvider>,
    );
    await screen.findByText("Photo unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry photo" }));
    await screen.findByRole("img", { name: "City Museum" });
    expect(mocks.api).toHaveBeenCalledTimes(2);
  });

  it("replaces a broken image with an actionable placeholder", async () => {
    render(
      <PlacePhotosProvider>
        <PlacePhoto placeId="museum" name="City Museum" variant="preview" />
      </PlacePhotosProvider>,
    );
    fireEvent.error(await screen.findByRole("img", { name: "City Museum" }));
    expect(screen.getByText("Photo unavailable")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry photo" })).toBeTruthy();
  });

  it("ignores a previous venue's late response after the activity identity changes", async () => {
    const oldPlace = deferred();
    const newPlace = deferred();
    mocks.api.mockImplementation((_path, options) =>
      options.body.placeId === "old_place" ? oldPlace.promise : newPlace.promise,
    );
    const { rerender } = render(
      <PlacePhotosProvider>
        <PlacePhoto placeId="old_place" name="Old venue" variant="preview" />
      </PlacePhotosProvider>,
    );
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    rerender(
      <PlacePhotosProvider>
        <PlacePhoto placeId="new_place" name="New venue" variant="preview" />
      </PlacePhotosProvider>,
    );
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2));
    await act(async () => oldPlace.resolve(photoFor("old_place")));
    expect(screen.queryByRole("img")).toBeNull();
    await act(async () => newPlace.resolve(photoFor("new_place")));
    expect(screen.getByRole("img", { name: "New venue" }).getAttribute("src")).toBe(
      photoFor("new_place").photo!.url,
    );
  });

  it("aborts active requests and drops queued requests when the workspace closes", async () => {
    mocks.api.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(
      <PlacePhotosProvider>
        {[0, 1, 2, 3].map((index) => (
          <PlacePhoto
            key={index}
            placeId={`place_${index}`}
            name={`Place ${index}`}
            variant="preview"
          />
        ))}
      </PlacePhotosProvider>,
    );
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3));
    const signals = mocks.api.mock.calls.map(([, options]) => options.signal as AbortSignal);
    unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(mocks.api).toHaveBeenCalledTimes(3);
  });

  it("cancels the previous day's unused requests and never starts its queued places", async () => {
    const started = new Map<
      string,
      {
        signal: AbortSignal;
        resolve: (value: PlacePhotoResult) => void;
        reject: (reason: unknown) => void;
      }
    >();
    mocks.api.mockImplementation(
      (_path, options) =>
        new Promise<PlacePhotoResult>((resolve, reject) => {
          started.set(options.body.placeId, { signal: options.signal, resolve, reject });
        }),
    );
    const { rerender } = render(
      <PlacePhotosProvider>
        {[0, 1, 2, 3, 4].map((index) => (
          <PlacePhoto
            key={`old_${index}`}
            placeId={`old_${index}`}
            name={`Old place ${index}`}
            variant="preview"
          />
        ))}
      </PlacePhotosProvider>,
    );
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3));
    const oldRequests = [...started.values()];

    rerender(
      <PlacePhotosProvider>
        <PlacePhoto key="new_day" placeId="new_day" name="New day's venue" variant="preview" />
      </PlacePhotosProvider>,
    );
    await act(async () => {});
    expect(oldRequests.every((request) => request.signal.aborted)).toBe(true);
    expect(mocks.api).toHaveBeenCalledTimes(3);

    await act(async () => {
      oldRequests.forEach((request) => request.reject(new DOMException("Aborted", "AbortError")));
    });
    await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(4));
    expect([...started.keys()]).toEqual(["old_0", "old_1", "old_2", "new_day"]);
    await act(async () => started.get("new_day")!.resolve(photoFor("new_day")));
    expect(screen.getByRole("img", { name: "New day's venue" }).getAttribute("src")).toBe(
      photoFor("new_day").photo!.url,
    );
  });

  it("keeps a shared request alive when its thumbnail unmounts but the details image remains", async () => {
    const pending = deferred();
    mocks.api.mockReturnValue(pending.promise);
    const { rerender } = render(
      <PlacePhotosProvider>
        <PlacePhoto key="thumbnail" placeId="museum" name="City Museum thumbnail" />
        <PlacePhoto key="hero" placeId="museum" name="City Museum details" variant="preview" />
      </PlacePhotosProvider>,
    );
    await revealThumbnails();
    await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
    const signal = mocks.api.mock.calls[0][1].signal as AbortSignal;

    rerender(
      <PlacePhotosProvider>
        <PlacePhoto key="hero" placeId="museum" name="City Museum details" variant="preview" />
      </PlacePhotosProvider>,
    );
    await act(async () => {});
    expect(signal.aborted).toBe(false);
    expect(mocks.api).toHaveBeenCalledOnce();
    await act(async () => pending.resolve(photoFor()));
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.getByRole("img", { name: "City Museum details" })).toBeTruthy();
  });

  it("still completes the photo request under React StrictMode", async () => {
    render(
      <StrictMode>
        <PlacePhotosProvider>
          <PlacePhoto placeId="museum" name="City Museum" variant="preview" />
        </PlacePhotosProvider>
      </StrictMode>,
    );
    await screen.findByRole("img", { name: "City Museum" });
    expect(mocks.api).toHaveBeenCalledOnce();
  });
});
