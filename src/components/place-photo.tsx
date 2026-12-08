"use client";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Image from "next/image";
import { ImageOff, Camera, Maximize2 } from "lucide-react";
import { api } from "@/lib/client/api";
import type { PlacePhoto as Photo, PlacePhotoResult } from "@/lib/domain/place-photo";
import { Modal } from "./ui";

type Job = {
  placeId: string;
  promise: Promise<Photo | null>;
  resolve: (photo: Photo | null) => void;
  reject: (error: unknown) => void;
  users: number;
  state: "queued" | "running" | "settled";
  controller?: AbortController;
};

// These promises belong only to the open workspace. No photo resources are persisted.
function createPhotoLoader() {
  const requests = new Map<string, Job>();
  const controllers = new Set<AbortController>();
  const queue: Job[] = [];
  let active = true;
  let running = 0;
  let generation = 0;

  function pump() {
    while (active && running < 3 && queue.length) {
      const job = queue.shift()!;
      if (!job.users) continue;
      const controller = new AbortController();
      const current = generation;
      job.controller = controller;
      job.state = "running";
      controllers.add(controller);
      running++;
      void api<PlacePhotoResult>("places/photo", {
        method: "POST",
        body: { placeId: job.placeId },
        signal: controller.signal,
        timeout: 30000,
      })
        .then((result) => {
          job.state = "settled";
          job.resolve(result.photo);
        })
        .catch((error) => {
          job.state = "settled";
          job.reject(error);
        })
        .finally(() => {
          if (current !== generation) return;
          controllers.delete(controller);
          running--;
          pump();
        });
    }
  }

  return {
    load(placeId: string, retry = false) {
      let job = requests.get(placeId);
      if (retry && job?.state === "settled") job = undefined;
      if (!job) {
        let resolve!: Job["resolve"];
        let reject!: Job["reject"];
        const promise = new Promise<Photo | null>((onResolve, onReject) => {
          resolve = onResolve;
          reject = onReject;
        });
        job = { placeId, promise, resolve, reject, users: 0, state: "queued" };
        requests.set(placeId, job);
        queue.push(job);
      }
      const acquired = job;
      acquired.users++;
      let released = false;
      queueMicrotask(pump);
      return {
        promise: acquired.promise,
        release() {
          if (released) return;
          released = true;
          acquired.users--;
          if (acquired.users || acquired.state === "settled") return;
          if (requests.get(placeId) === acquired) requests.delete(placeId);
          const index = queue.indexOf(acquired);
          if (index >= 0) queue.splice(index, 1);
          acquired.controller?.abort();
          acquired.reject(new DOMException("Photo is no longer displayed", "AbortError"));
        },
      };
    },
    start() {
      active = true;
      queueMicrotask(pump);
    },
    stop() {
      active = false;
      generation++;
      controllers.forEach((controller) => controller.abort());
      controllers.clear();
      queue.splice(0).forEach((job) => job.reject(new DOMException("Closed", "AbortError")));
      requests.clear();
      running = 0;
    },
  };
}

const PhotoContext = createContext<{
  enabled: boolean;
  load: ReturnType<typeof createPhotoLoader>["load"];
} | null>(null);

export function PlacePhotosProvider({
  children,
  enabled = true,
}: {
  children: ReactNode;
  enabled?: boolean;
}) {
  const [loader] = useState(createPhotoLoader);
  useEffect(() => {
    if (enabled) loader.start();
    else loader.stop();
    return () => loader.stop();
  }, [enabled, loader]);
  const context = useMemo(() => ({ enabled, load: loader.load }), [enabled, loader]);
  return <PhotoContext.Provider value={context}>{children}</PhotoContext.Provider>;
}

type Props = { placeId: string | null; name: string; variant?: "thumbnail" | "preview" };

export function PlacePhoto(props: Props) {
  return <PhotoContent key={props.placeId ?? "unresolved"} {...props} />;
}

function PhotoContent({ placeId, name, variant = "thumbnail" }: Props) {
  const context = useContext(PhotoContext);
  const figure = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(variant === "preview");
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState<Photo | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [retry, setRetry] = useState(0);
  const enabled = context?.enabled ?? false;
  const load = context?.load;

  useEffect(() => {
    if (visible || !enabled || !placeId) return;
    if (!figure.current || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(figure.current);
    return () => observer.disconnect();
  }, [enabled, placeId, visible]);

  useEffect(() => {
    if (!enabled || !placeId || !visible || !load) return;
    let active = true;
    setResult(null);
    setStatus("loading");
    const request = load(placeId, retry > 0);
    void request.promise
      .then((photo) => {
        if (!active) return;
        setResult(photo);
        setStatus("ready");
      })
      .catch(() => {
        if (active) setStatus("error");
      });
    return () => {
      active = false;
      request.release();
    };
  }, [enabled, placeId, visible, load, retry]);

  const photo = enabled && status === "ready" ? result : null;
  const loading = enabled && placeId && (status === "loading" || status === "idle");
  const label = !enabled
    ? "Photos available when connected"
    : loading
      ? "Loading photo"
      : status === "error"
        ? "Photo unavailable"
        : "No photo available";

  return (
    <figure ref={figure} className={`place-photo place-photo-${variant}`}>
      <div className="place-photo-frame" aria-busy={Boolean(loading)}>
        {photo ? (
          <button
            type="button"
            className="place-photo-open"
            aria-label={`View photo of ${name}`}
            onClick={() => setExpanded(true)}
          >
            <Image
              src={photo.url}
              alt={name}
              width={photo.width}
              height={photo.height}
              loading={variant === "preview" ? "eager" : "lazy"}
              unoptimized
              referrerPolicy="no-referrer"
              onError={() => {
                setExpanded(false);
                setResult(null);
                setStatus("error");
              }}
            />
            <span className="place-photo-brand google-attribution" translate="no">
              Google Maps
            </span>
            <Maximize2 aria-hidden="true" size={16} />
          </button>
        ) : (
          <div className={`place-photo-placeholder ${loading ? "is-loading" : ""}`}>
            {status === "error" ? <ImageOff size={22} /> : <Camera size={22} />}
            <span>{label}</span>
            {enabled && status === "error" ? (
              <button type="button" onClick={() => setRetry((value) => value + 1)}>
                Retry photo
              </button>
            ) : null}
          </div>
        )}
      </div>
      {photo && expanded ? (
        <Modal title={`Photo of ${name}`} onClose={() => setExpanded(false)} wide>
          <figure className="place-photo">
            <div className="place-photo-full-frame">
              <Image
                className="place-photo-full"
                src={photo.url}
                alt={name}
                width={photo.width}
                height={photo.height}
                unoptimized
                referrerPolicy="no-referrer"
              />
              <span className="place-photo-brand google-attribution" translate="no">
                Google Maps
              </span>
            </div>
            <figcaption className="place-photo-attribution">
              {photo.authors.map((author, index) => {
                const credit = (
                  <>
                    {author.avatarUrl ? (
                      <Image
                        src={author.avatarUrl}
                        alt=""
                        width={20}
                        height={20}
                        unoptimized
                        referrerPolicy="no-referrer"
                      />
                    ) : null}
                    {author.name}
                  </>
                );
                return author.url ? (
                  <a
                    className="place-photo-author"
                    key={index}
                    href={author.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {credit}
                  </a>
                ) : (
                  <span className="place-photo-author" key={index}>
                    {credit}
                  </span>
                );
              })}
              {photo.mapsUrl ? (
                <a href={photo.mapsUrl} target="_blank" rel="noopener noreferrer">
                  View photo on Google Maps
                </a>
              ) : null}
            </figcaption>
          </figure>
        </Modal>
      ) : null}
    </figure>
  );
}
