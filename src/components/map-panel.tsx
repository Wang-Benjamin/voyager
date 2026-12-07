"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { MapPin, Plus, Minus, LocateFixed, Footprints, Clock3 } from "lucide-react";
import { type Activity, type RouteResult, type TripInput } from "@/lib/domain/schema";
import { durationLabel } from "@/lib/domain/itinerary";
import { readableError } from "@/lib/client/api";
import { useSession } from "./providers";
import { AppSelect, Spinner, Button } from "./ui";
import { commuteSignature, type CommuteEstimate, type TransportMode } from "@/lib/domain/commute";
import { calculateCommuteRoute } from "@/lib/client/commute-routes";

const ConnectedMap = dynamic(
  () => import("./connected-map").then((module) => module.ConnectedMap),
  {
    ssr: false,
    loading: () => (
      <div className="map-loading">
        <Spinner label="Loading map" />
      </div>
    ),
  },
);
function PreviewMap({
  activities,
  route,
  selectedId,
  onSelect,
}: {
  activities: Activity[];
  route: RouteResult | null;
  selectedId: string | null;
  onSelect: (activity: Activity) => void;
}) {
  const [zoom, setZoom] = useState(1);
  const points = useMemo(() => {
    const valid = activities.filter((activity) => activity.location);
    if (!valid.length) return [];
    const lats = valid.map((activity) => activity.location!.lat);
    const lngs = valid.map((activity) => activity.location!.lng);
    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs);
    const maxLng = Math.max(...lngs);
    const span = Math.max(maxLat - minLat, (maxLng - minLng) * 0.8, 0.008);
    const centerLat = (minLat + maxLat) / 2;
    const centerLng = (minLng + maxLng) / 2;
    return valid.map((activity) => ({
      activity,
      x: 50 + ((activity.location!.lng - centerLng) / span) * 54,
      y: 46 - ((activity.location!.lat - centerLat) / span) * 54,
      number: activities.findIndex((item) => item.id === activity.id) + 1,
    }));
  }, [activities]);
  return (
    <div className="preview-map" aria-label="Illustrative activity map">
      <div className="preview-map-layer" style={{ transform: `scale(${zoom})` }}>
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="preview-map-art"
          aria-hidden="true"
        >
          <defs>
            <pattern
              id="map-blocks"
              width="12"
              height="10"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(-17)"
            >
              <rect width="12" height="10" fill="#EDF0EB" />
              <rect x="1" y="1" width="9.5" height="7.5" rx="0.5" fill="#E4E9E3" />
              <path d="M0 0H12 M0 0V10" stroke="white" strokeWidth="1.2" />
            </pattern>
          </defs>
          <rect width="100" height="100" fill="url(#map-blocks)" />
          <path d="M-10 77C17 60 35 87 63 72S101 52 115 70V110H-10Z" fill="#C8E9ED" />
          <path
            d="M-5 75C15 62 35 83 63 70S101 51 110 62"
            stroke="#FFFFFF"
            strokeWidth="2"
            fill="none"
          />
          <path
            d="M-10 30L110 55M25 -5L70 110M-5 57L83 -3"
            stroke="#FFFFFF"
            strokeWidth="2.5"
            fill="none"
          />
          <path d="M-10 30L110 55M25 -5L70 110" stroke="#F3DEB6" strokeWidth="0.8" fill="none" />
          <path d="M72 15Q85 5 90 20T88 38L75 35Z" fill="#D4E5CF" />
          {points.length > 1 && route?.status === "illustrative" && route.path.length > 1 ? (
            <polyline
              points={points.map((point) => `${point.x},${point.y}`).join(" ")}
              stroke="#137D87"
              strokeWidth="0.65"
              strokeDasharray="1.5 1"
              fill="none"
            />
          ) : null}
        </svg>
        <span className="preview-area-label">Explore the neighborhood</span>
        {points.map((point) => (
          <button
            type="button"
            key={point.activity.id}
            className={`preview-marker ${selectedId === point.activity.id ? "active" : ""}`}
            style={{ left: `${point.x}%`, top: `${point.y}%` }}
            aria-label={`Stop ${point.number}: ${point.activity.name}`}
            onClick={() => onSelect(point.activity)}
          >
            <span>{point.number}</span>
            <span className="marker-label">{point.activity.name}</span>
          </button>
        ))}
      </div>
      {!points.length ? (
        <div className="map-empty">
          <MapPin size={28} />
          <p>Add map coordinates to see your stops.</p>
        </div>
      ) : null}
      <div className="preview-map-controls">
        <button
          type="button"
          aria-label="Zoom in"
          onClick={() => setZoom((previous) => Math.min(1.8, previous + 0.2))}
        >
          <Plus size={18} />
        </button>
        <button
          type="button"
          aria-label="Zoom out"
          onClick={() => setZoom((previous) => Math.max(0.8, previous - 0.2))}
        >
          <Minus size={18} />
        </button>
        <button type="button" aria-label="Reset map view" onClick={() => setZoom(1)}>
          <LocateFixed size={17} />
        </button>
      </div>
      <span className="map-preview-label">Illustrative map</span>
    </div>
  );
}
export function MapPanel({
  activities,
  initialMode,
  commutes,
  editable,
  busy,
  onTransportChange,
  selectedId,
  onSelect,
  onRoute,
}: {
  activities: Activity[];
  initialMode: TripInput["transport"];
  commutes: CommuteEstimate[];
  editable: boolean;
  busy: boolean;
  onTransportChange: (mode: TransportMode) => void;
  selectedId: string | null;
  onSelect: (activity: Activity) => void;
  onRoute: (route: RouteResult | null, signature: string) => void;
}) {
  const session = useSession();
  const mode = commutes.every((leg) => leg.mode === commutes[0]?.mode)
    ? (commutes[0]?.mode ?? initialMode)
    : "mixed";
  const [road, setRoad] = useState<{ signature: string; result: RouteResult } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const displayedRoutes = useRef(new Map<string, RouteResult>());
  const signature = commuteSignature(
    activities,
    commutes.map((leg) => leg.mode),
  );
  const latestSignature = useRef(signature);
  latestSignature.current = signature;
  const complete = commutes.every((leg) => leg.minutes !== null && leg.meters !== null);
  const localRoute = useMemo<RouteResult>(
    () => ({
      path:
        activities.length > 1 && activities.every((activity) => activity.location)
          ? activities.map((activity) => activity.location!)
          : [],
      legs: commutes.flatMap((leg) =>
        leg.minutes !== null && leg.meters !== null
          ? [{ fromId: leg.fromId, toId: leg.toId, minutes: leg.minutes, meters: leg.meters }]
          : [],
      ),
      status: "illustrative",
      message: "Illustrative route · travel times are rough estimates",
    }),
    [activities, commutes],
  );
  const route =
    road?.signature === signature
      ? road.result
      : (displayedRoutes.current.get(signature) ?? localRoute);
  useEffect(() => {
    onRoute(route, signature);
  }, [route, signature, onRoute]);
  useEffect(() => {
    setError("");
    setLoading(false);
    return () => request.current?.abort();
  }, [signature]);
  async function queryRoadRoute() {
    if (request.current && !request.current.signal.aborted) return;
    const controller = new AbortController();
    request.current = controller;
    const requestedSignature = signature;
    setLoading(true);
    setError("");
    try {
      const result = await calculateCommuteRoute(activities, commutes, controller.signal);
      if (controller.signal.aborted || latestSignature.current !== requestedSignature) return;
      if (displayedRoutes.current.size >= 20)
        displayedRoutes.current.delete(displayedRoutes.current.keys().next().value!);
      displayedRoutes.current.set(requestedSignature, result);
      setRoad({ signature: requestedSignature, result });
    } catch (error) {
      if (!controller.signal.aborted && latestSignature.current === requestedSignature)
        setError(readableError(error));
    } finally {
      if (request.current === controller) request.current = null;
      if (latestSignature.current === requestedSignature) setLoading(false);
    }
  }
  return (
    <aside className="map-panel">
      <header className="map-heading">
        <span>
          <MapPin size={18} />
          The day, on a map
        </span>
        <AppSelect
          value={mode}
          onChange={(value) => {
            if (value !== "mixed") onTransportChange(value as TransportMode);
          }}
          label="Map travel mode"
          disabled={!editable || busy || !commutes.length}
          options={[
            ...(mode === "mixed" ? [{ value: "mixed", label: "Mixed transport" }] : []),
            { value: "walk", label: "Walk" },
            { value: "transit", label: "Transit" },
            { value: "drive", label: "Drive" },
            { value: "bicycle", label: "Cycle" },
          ]}
        />
      </header>
      <p className="map-footnote">
        The selector applies to all transfers today. You can also choose each transfer separately;
        changing transport recalculates following visit times.
      </p>
      {session.mode === "connected" ? (
        <ConnectedMap
          activities={activities}
          route={route}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      ) : (
        <PreviewMap
          activities={activities}
          route={route}
          selectedId={selectedId}
          onSelect={onSelect}
        />
      )}
      <div className="route-summary">
        {loading ? (
          <span>
            <Spinner label="Calculating route" />
            Finding your route…
          </span>
        ) : error ? (
          <span className="route-error">
            {error}
            <button type="button" className="text-button" onClick={() => void queryRoadRoute()}>
              Retry route
            </button>
          </span>
        ) : route.legs.length ? (
          <>
            <span>
              <Footprints size={16} />
              {(route.legs.reduce((sum, leg) => sum + leg.meters, 0) / 1000).toFixed(1)} km
              {!complete ? " known" : ""}
            </span>
            <span>
              <Clock3 size={16} />
              {durationLabel(route.legs.reduce((sum, leg) => sum + leg.minutes, 0))} travel
              {!complete ? " known" : ""}
            </span>
          </>
        ) : (
          <span>
            {activities.length < 2
              ? "Add another stop to estimate travel."
              : "Travel estimates unavailable without verified coordinates."}
          </span>
        )}
      </div>
      {route.status === "illustrative" && route.legs.length ? (
        <p className="map-footnote">{route.message}</p>
      ) : null}
      {commutes.length ? (
        <p className="map-footnote">
          Travel totals exclude the extra 5-minute buffer per transfer.
          {!complete ? " Some transfers have no estimate." : ""}
        </p>
      ) : null}
      {session.mode === "connected" ? (
        <div className="road-route-actions">
          <Button
            variant="secondary"
            className="small-button"
            busy={loading}
            disabled={!complete || !commutes.length}
            onClick={() => void queryRoadRoute()}
          >
            Calculate road route
          </Button>
          <p className="map-footnote">
            {route.status === "live"
              ? "Google route estimate. Driving excludes live traffic; transit is not matched to your planned departure time."
              : "Dashed lines connect stops; travel times use local estimates. Query Google only when needed."}
          </p>
        </div>
      ) : null}
    </aside>
  );
}
