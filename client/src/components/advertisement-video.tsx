import { useEffect, useRef, useState } from "react";
import { getAdvertisementEmbedUrl, type AdvertisementPlatform } from "@/lib/advertisements";
import { useYoutubeOAuth } from "@/hooks/use-youtube-oauth";
import { YOUTUBE_PROMOTIONS_ENABLED } from "@shared/feature-flags";

interface AdvertisementVideoProps {
  platform: AdvertisementPlatform;
  videoUrl: string;
  title: string;
  onVisible?: () => void;
  requireYoutubeLogin?: boolean;
}

const QUALIFIED_VIEW_SECONDS = 30;

export default function AdvertisementVideo({
  platform,
  videoUrl,
  title,
  onVisible,
  requireYoutubeLogin = false,
}: AdvertisementVideoProps) {
  const { connection, connect, hasB4USession } = useYoutubeOAuth();
  const containerRef = useRef<HTMLDivElement>(null);
  const qualifiedViewRef = useRef(false);
  const visibleStartedAtRef = useRef<number | null>(null);
  const watchedMillisecondsRef = useRef(0);
  const qualificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  const embedUrl = getAdvertisementEmbedUrl(platform, videoUrl);
  const requiresYoutubeLogin = requireYoutubeLogin && platform === "youtube";
  const isYoutubePaused = platform === "youtube" && !YOUTUBE_PROMOTIONS_ENABLED;
  const isLocked = isYoutubePaused || (requiresYoutubeLogin && !connection?.connected);
  const [isConnecting, setIsConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState("");

  const connectYoutube = async () => {
    setIsConnecting(true);
    setConnectionError("");
    try {
      await connect();
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : "Unable to connect YouTube");
      setIsConnecting(false);
    }
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container || isLocked) return;

    const markQualifiedView = () => {
      if (qualifiedViewRef.current) return;
      visibleStartedAtRef.current = null;
      qualificationTimerRef.current = null;
      qualifiedViewRef.current = true;
      onVisible?.();
    };

    const stopQualificationTimer = () => {
      if (visibleStartedAtRef.current !== null) {
        watchedMillisecondsRef.current += performance.now() - visibleStartedAtRef.current;
        visibleStartedAtRef.current = null;
      }
      if (qualificationTimerRef.current !== null) {
        clearTimeout(qualificationTimerRef.current);
        qualificationTimerRef.current = null;
      }
    };

    const startQualificationTimer = () => {
      if (qualifiedViewRef.current || visibleStartedAtRef.current !== null) return;
      visibleStartedAtRef.current = performance.now();
      const remainingMilliseconds = Math.max(
        0,
        QUALIFIED_VIEW_SECONDS * 1000 - watchedMillisecondsRef.current,
      );
      qualificationTimerRef.current = setTimeout(markQualifiedView, remainingMilliseconds);
    };

    const handleVisibility = (isContainerVisible: boolean) => {
      if (isContainerVisible) {
        setIsVisible(true);
        startQualificationTimer();
      } else {
        stopQualificationTimer();
      }
    };

    if (!("IntersectionObserver" in window)) {
      handleVisibility(true);
      return () => stopQualificationTimer();
    }

    const observer = new IntersectionObserver(([entry]) => {
      handleVisibility(entry.isIntersecting);
    }, { rootMargin: "0px", threshold: 0.5 });

    observer.observe(container);
    return () => {
      observer.disconnect();
      stopQualificationTimer();
    };
  }, [isLocked, onVisible]);

  return (
    <div ref={containerRef} className="relative aspect-video overflow-hidden bg-slate-950">
      {isLocked ? (
        <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-slate-900 to-slate-950 p-4">
          <div className="max-w-sm text-center">
            {isYoutubePaused ? (
              <>
                <p className="text-sm font-semibold text-white">YouTube promotions are temporarily paused</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">YouTube promotion playback and account connections are unavailable for now.</p>
              </>
            ) : (
              <>
                <p className="text-sm font-semibold text-white">Connect YouTube to watch</p>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">
                  B4U will send you to Google to approve YouTube account access. This lets B4U submit a subscription only when you tap Subscribe. Your password stays with Google.
                </p>
                <button
                  type="button"
                  onClick={connectYoutube}
                  disabled={isConnecting || !hasB4USession || !connection?.configured}
                  className="mt-3 inline-flex h-9 items-center justify-center rounded-lg bg-red-500 px-4 text-xs font-semibold text-white transition-colors hover:bg-red-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {!hasB4USession
                    ? "Sign in to B4U first"
                    : connection?.configured === false
                      ? "YouTube sign-in unavailable"
                      : isConnecting
                        ? "Opening Google…"
                        : "Connect YouTube"}
                </button>
                {connectionError && <p className="mt-2 text-xs text-rose-300">{connectionError}</p>}
                {connection?.configured !== false && !connection && (
                  <p className="mt-2 text-xs text-slate-500">Checking YouTube connection…</p>
                )}
              </>
            )}
          </div>
        </div>
      ) : embedUrl && isVisible ? (
        <iframe
          title={title}
          src={embedUrl}
          className="absolute inset-0 h-full w-full border-0"
          loading="lazy"
          referrerPolicy="strict-origin-when-cross-origin"
          allow="autoplay; encrypted-media; picture-in-picture"
          allowFullScreen
          sandbox="allow-scripts allow-same-origin allow-presentation"
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-slate-900 to-slate-950">
          <div className="text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-white/10 bg-white/[0.05] text-slate-400">
              <span className="text-lg" aria-hidden="true">▶</span>
            </div>
            <p className="mt-3 text-xs font-medium text-slate-500">
              Official player starts when visible. View counted after {QUALIFIED_VIEW_SECONDS} seconds.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
