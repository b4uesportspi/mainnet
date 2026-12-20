import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { MapPin, Radio, ShieldCheck, Users } from "lucide-react";
import { Button } from "@/components/ui/button";

interface ApproximateCoordinates {
  latitude: number;
  longitude: number;
}

interface LivePresenceSnapshot {
  count: number;
  locations: ApproximateCoordinates[];
}

interface LiveUserGlobeProps {
  token: string;
}

const REFRESH_INTERVAL_MS = 10_000;
const InteractiveWorldGlobe = lazy(() => import("./interactive-world-globe"));
const DetailedPlayerMap = lazy(() => import("./detailed-player-map"));

function roundToApproximateLocation(coordinate: number): number {
  return Math.round(coordinate * 1000) / 1000;
}

async function sendPresence(
  token: string,
  method: "POST" | "DELETE",
  coordinates?: ApproximateCoordinates,
): Promise<void> {
  const response = await fetch("/api/user-presence", {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(coordinates ? { "Content-Type": "application/json" } : {}),
    },
    body: coordinates
      ? JSON.stringify({
          latitude: roundToApproximateLocation(coordinates.latitude),
          longitude: roundToApproximateLocation(coordinates.longitude),
        })
      : undefined,
    keepalive: method === "DELETE",
  });

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.message || "Could not update live map sharing.");
  }
}

function GlobeCanvas({ locations }: { locations: ApproximateCoordinates[] }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;

    const project = (
      latitude: number,
      longitude: number,
      centerX: number,
      centerY: number,
      radius: number,
    ) => {
      const lat = (latitude * Math.PI) / 180;
      const lon = (longitude * Math.PI) / 180;
      const cosLat = Math.cos(lat);
      return {
        x: centerX + radius * cosLat * Math.sin(lon),
        y: centerY - radius * Math.sin(lat),
        z: cosLat * Math.cos(lon),
      };
    };

    const drawCurve = (
      points: Array<{ latitude: number; longitude: number }>,
      centerX: number,
      centerY: number,
      radius: number,
    ) => {
      let segmentOpen = false;
      context.beginPath();
      points.forEach(({ latitude, longitude }) => {
        const point = project(latitude, longitude, centerX, centerY, radius);
        if (point.z > 0) {
          if (!segmentOpen) {
            context.moveTo(point.x, point.y);
            segmentOpen = true;
          } else {
            context.lineTo(point.x, point.y);
          }
        } else {
          segmentOpen = false;
        }
      });
      context.stroke();
    };

    const draw = () => {
      const bounds = canvas.getBoundingClientRect();
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.5);
      const width = Math.max(bounds.width, 1);
      const height = Math.max(bounds.height, 1);
      if (canvas.width !== Math.round(width * pixelRatio) || canvas.height !== Math.round(height * pixelRatio)) {
        canvas.width = Math.round(width * pixelRatio);
        canvas.height = Math.round(height * pixelRatio);
      }

      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.clearRect(0, 0, width, height);

      const centerX = width / 2;
      const centerY = height / 2;
      const radius = Math.max(20, Math.min(width * 0.38, height * 0.43));

      context.save();
      context.shadowColor = "rgba(34, 211, 238, 0.42)";
      context.shadowBlur = 32;
      context.beginPath();
      context.arc(centerX, centerY, radius + 1, 0, Math.PI * 2);
      context.fillStyle = "rgba(8, 145, 178, 0.13)";
      context.fill();
      context.restore();

      const surface = context.createRadialGradient(
        centerX - radius * 0.34,
        centerY - radius * 0.4,
        radius * 0.08,
        centerX,
        centerY,
        radius,
      );
      surface.addColorStop(0, "#164e63");
      surface.addColorStop(0.65, "#082f49");
      surface.addColorStop(1, "#020817");
      context.beginPath();
      context.arc(centerX, centerY, radius, 0, Math.PI * 2);
      context.fillStyle = surface;
      context.fill();

      context.save();
      context.beginPath();
      context.arc(centerX, centerY, radius - 1, 0, Math.PI * 2);
      context.clip();
      context.lineWidth = 0.8;
      context.strokeStyle = "rgba(103, 232, 249, 0.24)";

      for (let longitude = 0; longitude < 180; longitude += 20) {
        const points = [];
        for (let latitude = -84; latitude <= 84; latitude += 3) {
          points.push({ latitude, longitude });
        }
        drawCurve(points, centerX, centerY, radius);
        drawCurve(
          points.map((point) => ({ ...point, longitude: point.longitude + 180 })),
          centerX,
          centerY,
          radius,
        );
      }

      for (let latitude = -60; latitude <= 60; latitude += 20) {
        const points = [];
        for (let longitude = -180; longitude <= 180; longitude += 3) {
          points.push({ latitude, longitude });
        }
        drawCurve(points, centerX, centerY, radius);
      }

      locations.forEach(({ latitude, longitude }) => {
        const point = project(latitude, longitude, centerX, centerY, radius);
        if (point.z <= 0.04) return;
        context.beginPath();
        context.shadowColor = "#67e8f9";
        context.shadowBlur = 14;
        context.fillStyle = "#a5f3fc";
        context.arc(point.x, point.y, 3.2, 0, Math.PI * 2);
        context.fill();
      });
      context.restore();

      context.beginPath();
      context.arc(centerX, centerY, radius, 0, Math.PI * 2);
      context.lineWidth = 1.2;
      context.strokeStyle = "rgba(103, 232, 249, 0.65)";
      context.stroke();

    };

    draw();
  }, [locations]);

  return (
    <canvas
      ref={canvasRef}
      className="h-[min(55vh,360px)] min-h-[260px] w-full sm:h-[440px]"
      role="img"
      aria-label="Globe preview showing anonymous approximate locations of players who chose to share"
    />
  );
}

export default function LiveUserGlobe({ token }: LiveUserGlobeProps) {
  const [snapshot, setSnapshot] = useState<LivePresenceSnapshot>({ count: 0, locations: [] });
  const [detailedMapCenter, setDetailedMapCenter] = useState<ApproximateCoordinates | null>(null);
  const [isSharing, setIsSharing] = useState(false);
  const [isRequestingLocation, setIsRequestingLocation] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const currentCoordinates = useRef<ApproximateCoordinates | null>(null);
  const isSharingRef = useRef(false);
  isSharingRef.current = isSharing;
  const returnToGlobe = useCallback(() => setDetailedMapCenter(null), []);

  const refreshSnapshot = useCallback(async () => {
    if (!token) return;
    const response = await fetch("/api/user-presence", {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.message || "Could not load live player locations.");
    }
    const data: LivePresenceSnapshot = await response.json();
    setSnapshot((current) => {
      const unchanged = current.count === data.count
        && current.locations.length === data.locations.length
        && current.locations.every((location, index) =>
          location.latitude === data.locations[index].latitude
          && location.longitude === data.locations[index].longitude,
        );
      return unchanged ? current : data;
    });
  }, [token]);

  useEffect(() => {
    let mounted = true;
    const refresh = async () => {
      try {
        await refreshSnapshot();
        if (mounted) setError(null);
      } catch (requestError) {
        if (mounted) {
          setError(requestError instanceof Error ? requestError.message : "Could not load the live map.");
        }
      }
    };
    void refresh();
    const intervalId = window.setInterval(() => void refresh(), REFRESH_INTERVAL_MS);
    return () => {
      mounted = false;
      window.clearInterval(intervalId);
    };
  }, [refreshSnapshot]);

  useEffect(() => {
    return () => {
      if (isSharingRef.current && token) {
        void sendPresence(token, "DELETE").catch((requestError) => {
          console.error("Could not clear live map presence on exit:", requestError);
        });
      }
    };
  }, [token]);

  useEffect(() => {
    if (!isSharing || !navigator.geolocation) return;

    const rememberPosition = (position: GeolocationPosition) => {
      currentCoordinates.current = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
      };
    };

    const watchId = navigator.geolocation.watchPosition(
      rememberPosition,
      (geoError) => {
        setError(geoError.message || "Location access is unavailable.");
        setIsSharing(false);
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );
    const heartbeatId = window.setInterval(() => {
      const coordinates = currentCoordinates.current;
      if (!coordinates) return;
      void sendPresence(token, "POST", coordinates).catch((requestError) => {
        setError(requestError instanceof Error ? requestError.message : "Could not refresh map presence.");
      });
    }, REFRESH_INTERVAL_MS);

    return () => {
      navigator.geolocation.clearWatch(watchId);
      window.clearInterval(heartbeatId);
    };
  }, [isSharing, refreshSnapshot, token]);

  const startSharing = () => {
    if (!navigator.geolocation) {
      setError("This browser does not support location sharing.");
      return;
    }
    setIsRequestingLocation(true);
    setError(null);
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const coordinates = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        };
        try {
          await sendPresence(token, "POST", coordinates);
          currentCoordinates.current = coordinates;
          setIsSharing(true);
          await refreshSnapshot();
        } catch (requestError) {
          setError(requestError instanceof Error ? requestError.message : "Could not start location sharing.");
        } finally {
          setIsRequestingLocation(false);
        }
      },
      (geoError) => {
        setError(geoError.message || "Location permission was not granted.");
        setIsRequestingLocation(false);
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );
  };

  const stopSharing = async () => {
    try {
      await sendPresence(token, "DELETE");
      setIsSharing(false);
      currentCoordinates.current = null;
      setError(null);
      await refreshSnapshot();
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not stop location sharing.");
    }
  };

  return (
    <section className="relative overflow-hidden rounded-3xl border border-cyan-400/20 bg-gradient-to-br from-slate-950 via-slate-900 to-cyan-950/40 p-5 shadow-xl shadow-cyan-950/20 sm:p-7" aria-labelledby="live-player-globe-title">
      <div className="pointer-events-none absolute -right-20 -top-20 h-56 w-56 rounded-full bg-cyan-400/10 blur-3xl" />
      <div className="relative grid w-full min-w-0 grid-cols-1 items-center gap-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="order-2 min-w-0 md:order-1">
          <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-cyan-300/20 bg-cyan-300/10 px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.16em] text-cyan-200">
            <Radio className="h-3.5 w-3.5" />
            Live player map
          </div>
          <h2 id="live-player-globe-title" className="text-2xl font-black text-white sm:text-3xl">
            Players around the world
          </h2>
          <p className="mt-2 max-w-md text-sm leading-6 text-slate-300">
            See live anonymous markers for signed-in players who have chosen to share their approximate location.
          </p>
          <div className="mt-4 flex items-center gap-2 text-sm text-cyan-100">
            <Users className="h-4 w-4 text-cyan-300" />
            <span><strong>{snapshot.count}</strong> sharing now</span>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            {isSharing ? (
              <Button type="button" variant="outline" onClick={() => void stopSharing()} className="border-rose-400/40 bg-rose-950/40 text-rose-100 hover:bg-rose-900/50">
                Stop sharing
              </Button>
            ) : (
              <Button type="button" onClick={startSharing} disabled={isRequestingLocation || !token} className="bg-cyan-500 text-slate-950 hover:bg-cyan-400">
                <MapPin className="mr-2 h-4 w-4" />
                {isRequestingLocation ? "Waiting for permission..." : "Share my location (about 100 m)"}
              </Button>
            )}
          </div>
          <div className="mt-4 flex items-start gap-2 text-xs leading-5 text-slate-400">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" />
            <p>
              Sharing is off until you choose it. Your location is rounded to about 100 m on this device before sharing and shown anonymously to signed-in players. Actual accuracy depends on your device; sharing stops immediately when you stop it and expires after 45 seconds offline.
            </p>
          </div>
          {error && <p role="status" className="mt-3 text-sm text-rose-300">{error}</p>}
        </div>
        <div className="order-1 flex min-h-[320px] w-full min-w-0 items-center justify-center md:order-2">
          {detailedMapCenter ? (
            <Suspense
              fallback={
                <div className="flex h-[min(55vh,360px)] min-h-[260px] w-full min-w-0 items-center justify-center rounded-2xl bg-slate-950 text-sm text-cyan-100 sm:h-[440px]">
                  Loading detailed map...
                </div>
              }
            >
              <DetailedPlayerMap
                center={detailedMapCenter}
                locations={snapshot.locations}
                onReturnToGlobe={returnToGlobe}
              />
            </Suspense>
          ) : (
            <Suspense fallback={<GlobeCanvas locations={snapshot.locations} />}>
              <InteractiveWorldGlobe
                locations={snapshot.locations}
                onOpenDetailedMap={setDetailedMapCenter}
                preview={<GlobeCanvas locations={snapshot.locations} />}
              />
            </Suspense>
          )}
        </div>
      </div>
    </section>
  );
}
