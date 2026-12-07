"use client";
import { useEffect, useState } from "react";
import { APIProvider, Map as GoogleMap, AdvancedMarker, useMap } from "@vis.gl/react-google-maps";
import { type Activity, type RouteResult } from "@/lib/domain/schema";
import { api, readableError } from "@/lib/client/api";
import { Spinner, ErrorNotice } from "./ui";

function Geometry({ activities, route }: { activities: Activity[]; route: RouteResult | null }) {
  const map = useMap();
  const points = JSON.stringify(
    activities.flatMap((activity) => (activity.location ? [activity.location] : [])),
  );
  useEffect(() => {
    if (!map) return;
    const locations = JSON.parse(points) as { lat: number; lng: number }[];
    if (!locations.length) return;
    const bounds = new google.maps.LatLngBounds();
    locations.forEach((location) => bounds.extend(location));
    map.fitBounds(bounds, 70);
  }, [map, points]);
  useEffect(() => {
    if (!map || !route?.path.length) return;
    const line = new google.maps.Polyline({
      path: route.path,
      map,
      strokeColor: "#137D87",
      strokeWeight: 4,
      strokeOpacity: route.status === "illustrative" ? 0 : 0.9,
      ...(route.status === "illustrative"
        ? {
            icons: [
              {
                icon: { path: "M 0,-1 0,1", strokeOpacity: 0.9, scale: 2 },
                offset: "0",
                repeat: "12px",
              },
            ],
          }
        : {}),
    });
    return () => line.setMap(null);
  }, [map, route]);
  return null;
}
export function ConnectedMap({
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
  const [config, setConfig] = useState<{ mapsKey: string | null; mapId: string | null } | null>(
    null,
  );
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void api<{ mapsKey: string | null; mapId: string | null }>("config", {
      signal: controller.signal,
    })
      .then(async (value) => {
        if (!value.mapsKey)
          throw new Error("The map isn't connected yet. Your itinerary is still available.");
        await api("maps/authorize", { method: "POST", body: {}, signal: controller.signal });
        if (!controller.signal.aborted) setConfig(value);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setError(readableError(error));
      });
    return () => controller.abort();
  }, []);
  if (error)
    return (
      <div className="map-loading">
        <ErrorNotice message={error} />
      </div>
    );
  if (!config?.mapsKey)
    return (
      <div className="map-loading">
        <Spinner label="Loading map" />
      </div>
    );
  const center = activities.find((activity) => activity.location)?.location ?? {
    lat: 38.72,
    lng: -9.14,
  };
  return (
    <div className="connected-map">
      <APIProvider
        apiKey={config.mapsKey}
        onError={() => setError("The map couldn't load. Check your connection or try again later.")}
      >
        <GoogleMap
          defaultCenter={center}
          defaultZoom={13}
          mapId={config.mapId ?? "DEMO_MAP_ID"}
          gestureHandling="cooperative"
          disableDefaultUI={false}
          streetViewControl={false}
          mapTypeControl={false}
          fullscreenControl={false}
        >
          {activities.map((activity, index) =>
            activity.location ? (
              <AdvancedMarker
                key={activity.id}
                position={activity.location}
                title={activity.name}
                onClick={() => onSelect(activity)}
              >
                <span
                  className={`google-number-marker ${selectedId === activity.id ? "active" : ""}`}
                >
                  {index + 1}
                </span>
              </AdvancedMarker>
            ) : null,
          )}
          <Geometry activities={activities} route={route} />
        </GoogleMap>
      </APIProvider>
    </div>
  );
}
