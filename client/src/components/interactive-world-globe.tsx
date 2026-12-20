import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import Globe, { type GlobeMethods } from "react-globe.gl";
import * as THREE from "three";
import { feature } from "topojson-client";
import worldTopology from "world-atlas/countries-110m.json";
import type { Feature, Geometry, GeoJsonProperties } from "geojson";
import type { GeometryCollection, Topology } from "topojson-specification";
import { shouldOpenDetailedMap } from "@/lib/player-map-zoom";

interface ApproximateCoordinates {
  latitude: number;
  longitude: number;
}

interface UserCluster {
  lat: number;
  lng: number;
  count: number;
  label: string;
}

interface InteractiveWorldGlobeProps {
  locations: ApproximateCoordinates[];
  onOpenDetailedMap: (coordinates: ApproximateCoordinates) => void;
  preview: ReactNode;
}

type CountryFeature = Feature<Geometry, GeoJsonProperties>;
const countryColorCache = new WeakMap<CountryFeature, string>();
const GLOBE_IDLE_PAUSE_MS = 2_500;
const MAX_GLOBE_RENDER_WIDTH = 480;

function isTopology(value: unknown): value is Topology {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as {
    type?: unknown;
    objects?: unknown;
    arcs?: unknown;
    transform?: unknown;
  };
  if (
    candidate.type !== "Topology" ||
    !Array.isArray(candidate.arcs) ||
    typeof candidate.objects !== "object" ||
    candidate.objects === null ||
    typeof candidate.transform !== "object" ||
    candidate.transform === null
  ) {
    return false;
  }

  const transform = candidate.transform as { scale?: unknown; translate?: unknown };
  return [transform.scale, transform.translate].every(
    (pair) =>
      Array.isArray(pair) &&
      pair.length === 2 &&
      pair.every((coordinate) => typeof coordinate === "number" && Number.isFinite(coordinate)),
  );
}

function isGeometryCollection(value: unknown): value is GeometryCollection<GeoJsonProperties> {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { type?: unknown; geometries?: unknown };
  return candidate.type === "GeometryCollection" && Array.isArray(candidate.geometries);
}

function getAverageLatitude(country: CountryFeature): number {
  const latitudes: number[] = [];
  const visitCoordinates = (value: unknown) => {
    if (!Array.isArray(value)) return;
    if (typeof value[0] === "number" && typeof value[1] === "number") {
      latitudes.push(value[1]);
      return;
    }
    value.forEach(visitCoordinates);
  };
  const visitGeometry = (geometry: Geometry) => {
    if ("coordinates" in geometry) {
      visitCoordinates(geometry.coordinates);
    } else {
      geometry.geometries.forEach(visitGeometry);
    }
  };
  visitGeometry(country.geometry);

  return latitudes.length
    ? latitudes.reduce((total, latitude) => total + latitude, 0) / latitudes.length
    : 0;
}

function getCountryColor(country: CountryFeature): string {
  const cachedColor = countryColorCache.get(country);
  if (cachedColor) return cachedColor;

  const name = String(country.properties?.name || "").toLowerCase();
  const absoluteLatitude = Math.abs(getAverageLatitude(country));
  let color: string;

  if (name.includes("antarctica") || name.includes("greenland") || absoluteLatitude >= 70) {
    color = "#eaf7ff";
  } else if (absoluteLatitude >= 55) {
    color = "#86a98b";
  } else if (absoluteLatitude < 23.5) {
    color = "#38a66a";
  } else if (absoluteLatitude < 35) {
    color = "#c3a36a";
  } else {
    color = "#70a663";
  }

  countryColorCache.set(country, color);
  return color;
}

export default function InteractiveWorldGlobe({
  locations,
  onOpenDetailedMap,
  preview,
}: InteractiveWorldGlobeProps) {
  const [dimensions, setDimensions] = useState(() => {
    const width = typeof window === "undefined" ? 420 : Math.min(420, Math.max(1, window.innerWidth - 80));
    return { width, height: Math.min(440, Math.max(260, width * 0.82)) };
  });
  const [countries, setCountries] = useState<CountryFeature[]>([]);
  const [globeReady, setGlobeReady] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const globeRef = useRef<GlobeMethods | undefined>(undefined);
  const hasOpenedDetailedMapRef = useRef(false);
  const idlePauseTimerRef = useRef<number | null>(null);
  const lastGlobeActivityRef = useRef(0);
  const globePausedRef = useRef(false);
  const globeMaterial = useMemo(
    () => new THREE.MeshPhongMaterial({
      color: new THREE.Color("#075985"),
      emissive: new THREE.Color("#031c32"),
      specular: new THREE.Color("#7dd3fc"),
      shininess: 34,
    }),
    [],
  );

  const clusters = useMemo(() => {
    const grouped = new Map<string, UserCluster>();
    locations.forEach(({ latitude, longitude }) => {
      const roundedLat = Math.round(latitude * 1000) / 1000;
      const roundedLng = Math.round(longitude * 1000) / 1000;
      const key = `${roundedLat.toFixed(3)}:${roundedLng.toFixed(3)}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        grouped.set(key, {
          lat: roundedLat,
          lng: roundedLng,
          count: 1,
          label: "1 anonymous player marker, approximate to about 100 meters",
        });
      }
    });

    return Array.from(grouped.values(), (cluster) => ({
      ...cluster,
      label: `${cluster.count} anonymous player marker${cluster.count === 1 ? "" : "s"}, approximate to about 100 meters`,
    }));
  }, [locations]);

  const scheduleIdlePause = useCallback(() => {
    lastGlobeActivityRef.current = Date.now();
    if (idlePauseTimerRef.current !== null) return;

    const pauseWhenIdle = () => {
      const idleFor = Date.now() - lastGlobeActivityRef.current;
      if (idleFor < GLOBE_IDLE_PAUSE_MS) {
        idlePauseTimerRef.current = window.setTimeout(pauseWhenIdle, GLOBE_IDLE_PAUSE_MS - idleFor);
        return;
      }

      globeRef.current?.pauseAnimation();
      globePausedRef.current = true;
      idlePauseTimerRef.current = null;
    };
    idlePauseTimerRef.current = window.setTimeout(pauseWhenIdle, GLOBE_IDLE_PAUSE_MS);
  }, []);

  const resumeGlobe = useCallback(() => {
    if (globePausedRef.current) {
      globeRef.current?.resumeAnimation();
      globePausedRef.current = false;
    }
    scheduleIdlePause();
  }, [scheduleIdlePause]);

  const focusLocation = useCallback((location: UserCluster) => {
    const globe = globeRef.current;
    if (!globe) return;
    if (hasOpenedDetailedMapRef.current) return;
    hasOpenedDetailedMapRef.current = true;
    onOpenDetailedMap({ latitude: location.lat, longitude: location.lng });
  }, [onOpenDetailedMap]);

  const handleZoom = useCallback(
    (pointOfView: { lat: number; lng: number; altitude: number }) => {
      if (!shouldOpenDetailedMap(pointOfView.altitude) || hasOpenedDetailedMapRef.current) return;
      hasOpenedDetailedMapRef.current = true;
      onOpenDetailedMap({
        latitude: pointOfView.lat,
        longitude: pointOfView.lng,
      });
    },
    [onOpenDetailedMap],
  );

  const createLocationMarker = useCallback((datum: object): HTMLElement => {
    const location = datum as UserCluster;
    const marker = document.createElement("button");
    marker.type = "button";
    marker.className = "relative flex h-4 w-4 items-center justify-center rounded-full border-2 border-white bg-amber-300 text-[8px] font-bold text-slate-950 shadow-[0_0_16px_5px_rgba(251,191,36,0.9)]";
    marker.setAttribute("aria-label", location.label);
    marker.title = location.label;
    marker.textContent = location.count > 1 ? String(location.count) : "";
    marker.addEventListener("click", (event) => {
      event.stopPropagation();
      focusLocation(location);
    });
    return marker;
  }, [focusLocation]);

  useEffect(() => {
    if (!isTopology(worldTopology)) return;
    const countriesObject: unknown = worldTopology.objects.countries;
    if (!isGeometryCollection(countriesObject)) return;
    const countryCollection = feature<GeoJsonProperties>(worldTopology, countriesObject);
    if (countryCollection.type === "FeatureCollection") setCountries(countryCollection.features);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const resizeObserver = new ResizeObserver(([entry]) => {
      const width = Math.max(1, Math.min(MAX_GLOBE_RENDER_WIDTH, Math.floor(entry.contentRect.width)));
      setDimensions({ width, height: Math.min(440, Math.max(260, width * 0.82)) });
      resumeGlobe();
    });
    resizeObserver.observe(container);
    return () => resizeObserver.disconnect();
  }, [resumeGlobe]);

  useEffect(() => () => {
    if (idlePauseTimerRef.current !== null) {
      window.clearTimeout(idlePauseTimerRef.current);
    }
    globePausedRef.current = false;
    globeMaterial.dispose();
  }, [globeMaterial]);

  useEffect(() => {
    if (!globeRef.current) return;
    resumeGlobe();
  }, [clusters, countries, resumeGlobe]);

  const configureGlobe = useCallback(() => {
    const globe = globeRef.current;
    if (!globe) return;
    const controls = globe.controls();
    controls.autoRotate = false;
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.minDistance = 101;
    controls.maxDistance = 420;
    globe.pointOfView({ lat: 20, lng: 0, altitude: 2.15 }, 0);
    setGlobeReady(true);
    scheduleIdlePause();
  }, [scheduleIdlePause]);

  return (
    <div
      ref={containerRef}
      className="relative flex w-full items-center justify-center"
      onPointerEnter={resumeGlobe}
      onPointerDownCapture={resumeGlobe}
      onPointerMoveCapture={resumeGlobe}
      onWheelCapture={resumeGlobe}
    >
      {!globeReady && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          {preview}
        </div>
      )}
      <Globe
        ref={globeRef}
        width={dimensions.width}
        height={dimensions.height}
        rendererConfig={{ alpha: true, antialias: false, powerPreference: "low-power" }}
        backgroundColor="rgba(0,0,0,0)"
        backgroundImageUrl={null}
        globeImageUrl={null}
        globeMaterial={globeMaterial}
        showGlobe
        showGraticules
        showAtmosphere
        atmosphereColor="#22d3ee"
        atmosphereAltitude={0.17}
        polygonsData={countries}
        polygonCapColor={(country) => getCountryColor(country as CountryFeature)}
        polygonSideColor={() => "rgba(9, 52, 65, 0.9)"}
        polygonStrokeColor={() => "rgba(191, 239, 255, 0.46)"}
        polygonAltitude={0.002}
        polygonLabel={(country) =>
          (country as CountryFeature).properties?.name || "Country"
        }
        htmlElementsData={clusters}
        htmlLat="lat"
        htmlLng="lng"
        htmlElement={createLocationMarker}
        onZoom={handleZoom}
        onGlobeReady={configureGlobe}
      />
      <div className="pointer-events-none absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full border border-cyan-300/15 bg-slate-950/75 px-3 py-1 text-[10px] font-medium tracking-wide text-cyan-100/80 backdrop-blur">
        Zoom in for street detail · Click a player marker to explore
      </div>
    </div>
  );
}
