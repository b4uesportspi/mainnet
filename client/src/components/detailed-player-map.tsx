import { useEffect, useMemo, useRef, useState } from "react";
import {
  Map as MapLibreMap,
  Marker,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
  type ExpressionSpecification,
  type FilterSpecification,
} from "maplibre-gl";
import mapLibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { Globe2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { shouldReturnToGlobe } from "@/lib/player-map-zoom";

interface ApproximateCoordinates {
  latitude: number;
  longitude: number;
}

interface DetailedPlayerMapProps {
  center: ApproximateCoordinates;
  locations: ApproximateCoordinates[];
  onReturnToGlobe: () => void;
}

interface LocationCluster {
  latitude: number;
  longitude: number;
  count: number;
}

setWorkerUrl(mapLibreWorkerUrl);

function clusterLocations(locations: ApproximateCoordinates[]): LocationCluster[] {
  const clusters = new Map<string, LocationCluster>();
  locations.forEach(({ latitude, longitude }) => {
    const lat = Math.round(latitude * 1000) / 1000;
    const lng = Math.round(longitude * 1000) / 1000;
    const key = `${lat.toFixed(3)}:${lng.toFixed(3)}`;
    const cluster = clusters.get(key);
    if (cluster) {
      cluster.count += 1;
    } else {
      clusters.set(key, { latitude: lat, longitude: lng, count: 1 });
    }
  });
  return Array.from(clusters.values());
}

export default function DetailedPlayerMap({
  center,
  locations,
  onReturnToGlobe,
}: DetailedPlayerMapProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const [mapError, setMapError] = useState<string | null>(null);
  const clusters = useMemo(() => clusterLocations(locations), [locations]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const latitude = Math.max(-85.05, Math.min(85.05, center.latitude));
    const map = new MapLibreMap({
      container,
      style: "https://tiles.openfreemap.org/styles/liberty",
      center: [center.longitude, latitude],
      zoom: 14.5,
      pitch: 58,
      maxPitch: 75,
    });
    mapRef.current = map;
    map.addControl(new NavigationControl({ visualizePitch: true }), "top-right");
    map.addControl(new ScaleControl({ unit: "metric" }), "bottom-left");
    map.on("zoomend", () => {
      if (shouldReturnToGlobe(map.getZoom())) onReturnToGlobe();
    });
    map.on("error", () => {
      setMapError("Some map or terrain data could not be loaded. Check your connection and try again.");
    });
    map.once("load", () => {
      map.addSource("mapterhorn-terrain", {
        type: "raster-dem",
        url: "https://tiles.mapterhorn.com/tilejson.json",
        tileSize: 512,
        encoding: "terrarium",
        maxzoom: 12,
      });
      map.setTerrain({ source: "mapterhorn-terrain", exaggeration: 1.2 });

      const labelLayer = map.getStyle().layers.find((layer) => layer.type === "symbol");
      const buildingLayer = {
        id: "player-map-3d-buildings",
        source: "openmaptiles",
        "source-layer": "building",
        type: "fill-extrusion" as const,
        minzoom: 14.5,
        filter: ["!=", ["get", "hide_3d"], true] as FilterSpecification,
        paint: {
          "fill-extrusion-color": "#c8b99f",
          "fill-extrusion-height": [
            "interpolate",
            ["linear"],
            ["zoom"],
            15,
            0,
            16,
            ["coalesce", ["get", "render_height"], ["get", "height"], 6],
          ] as ExpressionSpecification,
          "fill-extrusion-base": [
            "interpolate",
            ["linear"],
            ["zoom"],
            15,
            0,
            16,
            ["coalesce", ["get", "render_min_height"], ["get", "min_height"], 0],
          ] as ExpressionSpecification,
          "fill-extrusion-opacity": 0.88,
        },
      };

      if (labelLayer) {
        map.addLayer(buildingLayer, labelLayer.id);
      } else {
        map.addLayer(buildingLayer);
      }
      setMapReady(true);
    });

    return () => {
      mapRef.current = null;
      map.remove();
    };
  }, [center.latitude, center.longitude, onReturnToGlobe]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapReady) return;

    const markers: Marker[] = clusters.map((cluster) => {
      const element = document.createElement("button");
      element.type = "button";
      element.className = "flex h-7 min-w-7 items-center justify-center rounded-full border-2 border-white bg-amber-300 px-1 text-xs font-bold text-slate-950 shadow-[0_0_16px_5px_rgba(251,191,36,0.75)]";
      element.textContent = cluster.count > 1 ? String(cluster.count) : "";
      element.setAttribute(
        "aria-label",
        `${cluster.count} anonymous player marker${cluster.count === 1 ? "" : "s"}, approximate to about 100 meters`,
      );
      element.title = element.getAttribute("aria-label") || "";
      return new Marker({ element, anchor: "center" })
        .setLngLat([
          cluster.longitude,
          Math.max(-85.05, Math.min(85.05, cluster.latitude)),
        ])
        .addTo(map);
    });

    return () => markers.forEach((marker) => marker.remove());
  }, [clusters, mapReady]);

  return (
    <div className="relative w-full min-w-0 max-w-full">
      <div
        ref={containerRef}
        className="h-[min(55vh,360px)] min-h-[260px] w-full min-w-0 overflow-hidden rounded-2xl bg-slate-900 sm:h-[440px]"
        aria-label="Detailed map with roads, place labels, mapped buildings, terrain, and anonymous player markers"
      />
      <Button
        type="button"
        variant="secondary"
        onClick={onReturnToGlobe}
        aria-label="Return to globe"
        title="Return to globe"
        className="absolute left-3 top-3 z-10 bg-slate-950/85 text-white shadow-lg hover:bg-slate-900"
      >
        <Globe2 className="h-4 w-4" />
        <span className="sr-only">Return to globe</span>
      </Button>
      {mapError && (
        <p role="status" className="absolute bottom-12 left-3 right-3 rounded-lg bg-rose-950/90 p-2 text-xs text-rose-100">
          {mapError}
        </p>
      )}
      <p className="mt-2 text-xs leading-5 text-slate-400">
        Roads, place names, mapped buildings and terrain come from open data; coverage varies by area. This is not live street imagery, and trees or signs appear only where mapped.
      </p>
    </div>
  );
}
