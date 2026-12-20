import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import {
  countAdvertisementWords,
  isSupportedAdvertisementUrl,
  getAdvertisementSourceUrl,
  normalizeAdvertisementProfile,
  MAX_ADVERTISEMENT_DESCRIPTION_CHARACTERS,
  MAX_ADVERTISEMENT_DESCRIPTION_WORDS,
  type Advertisement,
  type AdvertisementPlatform,
} from "@/lib/advertisements";
import { usePiNetwork } from "@/hooks/use-pi-network";
import { useToast } from "@/hooks/use-toast";
import AdvertisementVideo from "@/components/advertisement-video";
import { useYoutubeOAuth } from "@/hooks/use-youtube-oauth";
import { YOUTUBE_PROMOTIONS_ENABLED } from "@shared/feature-flags";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  CheckCircle2,
  Clock3,
  CalendarClock,
  Heart,
  LockKeyhole,
  Megaphone,
  ShieldCheck,
  Video,
  Eye,
  UserPlus,
  SlidersHorizontal,
  ExternalLink,
} from "lucide-react";
import { FaFacebookF, FaInstagram, FaTiktok, FaYoutube } from "react-icons/fa6";

const platforms: Array<{ value: AdvertisementPlatform; label: string; Icon: typeof FaYoutube }> = [
  ...(YOUTUBE_PROMOTIONS_ENABLED ? [{ value: "youtube" as const, label: "YouTube", Icon: FaYoutube }] : []),
  { value: "facebook", label: "Facebook", Icon: FaFacebookF },
  { value: "tiktok", label: "TikTok", Icon: FaTiktok },
  { value: "instagram", label: "Instagram", Icon: FaInstagram },
];

function platformInfoLabel(platform: AdvertisementPlatform): string {
  return platforms.find((item) => item.value === platform)?.label || platform;
}

function formatPromotionDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Date unavailable"
    : new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date);
}

function usePromotions() {
  const { token, user } = usePiNetwork();
  const promotionsQuery = useQuery<Advertisement[]>({
    queryKey: ["/api/advertisements"],
    queryFn: async () => {
      const response = await fetch("/api/advertisements", { credentials: "omit" });
      if (!response.ok) throw new Error("Unable to load sponsored videos");
      const promotions = await response.json() as Advertisement[];
      return YOUTUBE_PROMOTIONS_ENABLED
        ? promotions
        : promotions.filter((promotion) => promotion.platform !== "youtube");
    },
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
  });
  const followStatusQuery = useQuery<Array<{ advertisementId: string; followed: boolean }>>({
    queryKey: ["/api/advertisements/follow-status", user?.id],
    enabled: Boolean(token),
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/advertisements/follow-status");
      return response.json();
    },
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const followStatuses = new Map(
    (followStatusQuery.data || []).map(({ advertisementId, followed }) => [advertisementId, followed]),
  );
  const promotions = promotionsQuery.data?.map((promotion) => ({
    ...promotion,
    followed: followStatuses.get(promotion.id) ?? false,
    isOwner: Boolean(user?.id && promotion.advertiserUserId === user.id),
  }));
  return { ...promotionsQuery, data: promotions };
}

function ExpandableText({ text, label, previewLength, className, loadFullText }: {
  text: string;
  label: string;
  previewLength: number;
  className?: string;
  loadFullText?: () => Promise<string>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [fullText, setFullText] = useState<string | null>(null);
  const [isLoadingFullText, setIsLoadingFullText] = useState(false);
  const [loadError, setLoadError] = useState("");
  const completeText = fullText ?? text;
  const canExpand = text.length > previewLength || Boolean(loadFullText);
  const displayedText = expanded || !canExpand
    ? completeText
    : `${text.slice(0, previewLength).trimEnd()}…`;

  const toggleExpanded = async () => {
    if (expanded) {
      setExpanded(false);
      return;
    }

    if (loadFullText && fullText === null) {
      setIsLoadingFullText(true);
      setLoadError("");
      try {
        setFullText(await loadFullText());
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : "Unable to load the full description.");
        setIsLoadingFullText(false);
        return;
      }
      setIsLoadingFullText(false);
    }
    setExpanded(true);
  };

  return (
    <div className={className}>
      <p className="whitespace-pre-wrap break-words">{displayedText}</p>
      {loadError && <p className="mt-1 text-xs text-rose-300">{loadError}</p>}
      {canExpand && (
        <button
          type="button"
          onClick={toggleExpanded}
          disabled={isLoadingFullText}
          aria-expanded={expanded}
          className="mt-1 text-xs font-semibold text-cyan-200 hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300/70"
        >
          {isLoadingFullText ? "Loading…" : expanded ? "Show less" : `Expand ${label}`}
        </button>
      )}
    </div>
  );
}

function PromotionCard({ promotion }: { promotion: Advertisement }) {
  const { token, user } = usePiNetwork();
  const { toast } = useToast();
  const {
    connection: youtubeConnection,
    connect: connectYoutube,
    hasB4USession,
  } = useYoutubeOAuth();
  const [liked, setLiked] = useState(false);
  const [likeCount, setLikeCount] = useState(promotion.likeCount);
  const [viewCount, setViewCount] = useState(promotion.viewCount);
  const [followed, setFollowed] = useState(Boolean(promotion.followed));
  const [followerCount, setFollowerCount] = useState(promotion.followerCount || 0);
  const [isFollowing, setIsFollowing] = useState(false);
  const [isConnectingYoutube, setIsConnectingYoutube] = useState(false);
  const connectingYoutubeRef = useRef(false);
  const [isSubscribingOnYoutube, setIsSubscribingOnYoutube] = useState(false);
  const [youtubeSubscribed, setYoutubeSubscribed] = useState(false);
  const isOwner = Boolean(user?.id && promotion.advertiserUserId === user.id) || Boolean(promotion.isOwner);

  useEffect(() => {
    setViewCount(promotion.viewCount);
  }, [promotion.viewCount]);

  useEffect(() => {
    setFollowed(Boolean(promotion.followed));
  }, [promotion.followed]);

  const recordView = useCallback(async () => {
    if (!token) return;
    try {
      const response = await apiRequest("POST", `/api/advertisements/${promotion.id}/view`);
      const result = await response.json();
      if (result.recorded) setViewCount(result.viewCount);
    } catch (error) {
      console.error("Could not record advertisement view:", error);
    }
  }, [promotion.id, token]);

  const toggleLike = async () => {
    try {
      const response = await apiRequest("POST", `/api/advertisements/${promotion.id}/like`);
      const result = await response.json();
      setLiked(result.liked);
      setLikeCount(result.likeCount);
    } catch (error) {
      toast({
        title: "Unable to update like",
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    }
  };

  const toggleFollow = async () => {
    if (isFollowing || isOwner) return;
    setIsFollowing(true);
    try {
      const response = await apiRequest("POST", `/api/advertisements/${promotion.id}/follow`);
      const result = await response.json();
      setFollowed(result.followed);
      setFollowerCount(result.followerCount);
    } catch (error) {
      toast({
        title: `Unable to ${followed ? "unfollow" : "follow"} creator`,
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsFollowing(false);
    }
  };

  const subscribeOnYoutube = async () => {
    if (!hasB4USession) {
      toast({
        title: "Sign in to B4U first",
        description: "Sign in before connecting a YouTube account.",
        variant: "destructive",
      });
      return;
    }
    if (!youtubeConnection?.connected) {
      if (connectingYoutubeRef.current) return;
      connectingYoutubeRef.current = true;
      setIsConnectingYoutube(true);
      try {
        await connectYoutube();
      } catch (error) {
        toast({
          title: "Unable to connect YouTube",
          description: error instanceof Error ? error.message : "Please try again.",
          variant: "destructive",
        });
      } finally {
        connectingYoutubeRef.current = false;
        setIsConnectingYoutube(false);
      }
      return;
    }
    if (isSubscribingOnYoutube || isOwner) return;

    setIsSubscribingOnYoutube(true);
    try {
      const response = await apiRequest("POST", `/api/advertisements/${promotion.id}/youtube-subscribe`);
      const result = await response.json() as { subscribed: boolean; alreadySubscribed: boolean };
      setYoutubeSubscribed(result.subscribed);
      toast({
        title: result.alreadySubscribed ? "Already subscribed" : "Subscribed on YouTube",
        description: "YouTube confirmed the subscription. B4U does not award tokens for external follows.",
      });
    } catch (error) {
      toast({
        title: "Unable to subscribe on YouTube",
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsSubscribingOnYoutube(false);
    }
  };

  const platformInfo = platforms.find((item) => item.value === promotion.platform);
  const PlatformIcon = platformInfo?.Icon || FaYoutube;
  const sourceUrl = getAdvertisementSourceUrl(promotion.platform, promotion.videoUrl);
  const externalProfileUrl = normalizeAdvertisementProfile(
    promotion.platform,
    promotion.profileUrl || promotion.socialUsername || "",
  )?.profileUrl;

  return (
    <article className="overflow-hidden rounded-2xl border border-white/10 bg-slate-900/80 shadow-xl shadow-black/10">
      <AdvertisementVideo
        platform={promotion.platform}
        videoUrl={promotion.videoUrl}
        title={promotion.title}
        onVisible={recordView}
        requireYoutubeLogin
      />
      <div className="p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full border border-cyan-300/15 bg-cyan-400/[0.08] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-cyan-100">
                <span className="inline-flex items-center gap-1.5">
                  <PlatformIcon aria-hidden="true" />
                  {platformInfo?.label}
                </span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-300/15 bg-amber-400/[0.08] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-amber-100">
                <Megaphone className="h-3 w-3" />
                Sponsored
              </span>
            </div>
            <ExpandableText
              text={promotion.title}
              label="topic"
              previewLength={80}
              className="mt-3 text-base font-semibold text-white"
            />
          </div>
          <button
            type="button"
            onClick={toggleLike}
            className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300/70 ${
              liked
                ? "border-rose-300/25 bg-rose-400/10 text-rose-200"
                : "border-white/10 bg-white/[0.03] text-slate-300 hover:bg-rose-400/[0.08] hover:text-rose-200"
            }`}
            aria-label={liked ? "Unlike promotion" : "Like promotion"}
          >
            <Heart className={`h-3.5 w-3.5 ${liked ? "fill-current" : ""}`} />
            {likeCount}
          </button>
        </div>
        {promotion.description && (
          <ExpandableText
            text={promotion.description}
            label="description"
            previewLength={220}
            loadFullText={promotion.descriptionTruncated ? async () => {
              const response = await fetch(`/api/advertisements/${encodeURIComponent(promotion.id)}/description`);
              if (!response.ok) throw new Error("Unable to load the full promotion description. Please try again.");
              const result = await response.json() as { description?: string };
              return result.description || "";
            } : undefined}
            className="mt-2 text-sm leading-relaxed text-slate-400"
          />
        )}
        <div className="mt-4 grid gap-2 border-t border-white/[0.07] pt-3 text-xs text-slate-500 sm:grid-cols-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <Megaphone className="h-3.5 w-3.5 shrink-0 text-amber-200/80" />
            <span className="truncate">Ad by {promotion.username}</span>
          </span>
          <span className="inline-flex min-w-0 items-center gap-1.5 sm:justify-end">
            <CalendarClock className="h-3.5 w-3.5 shrink-0 text-cyan-200/80" />
            {formatPromotionDate(promotion.createdAt)}
          </span>
          <span className="inline-flex items-center gap-1.5 sm:col-span-2">
            <Eye className="h-3.5 w-3.5" />{viewCount} B4U views
          </span>
        </div>
        <div className="mt-2 flex min-w-0 items-center gap-2 text-sm text-slate-300">
          <PlatformIcon className="shrink-0 text-cyan-200" aria-hidden="true" />
          <span className="truncate font-medium">{promotion.socialUsername || "Social profile"}</span>
        </div>
        {promotion.profileUrl && (
          <p className="mt-1 truncate text-[11px] text-slate-500" title={promotion.profileUrl}>
            {promotion.profileUrl}
          </p>
        )}
        {sourceUrl && (promotion.platform !== "youtube" || youtubeConnection?.connected) && (
          <a
            href={sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-3 inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/10 px-3 text-xs font-medium text-slate-300 transition-colors hover:border-cyan-300/30 hover:bg-cyan-400/[0.06] hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300/70"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            Open original video on {platformInfo?.label || "platform"}
          </a>
        )}
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="text-xs text-slate-500">{followerCount} {followerCount === 1 ? "follower" : "followers"} in B4U</span>
          <div className="flex flex-wrap justify-end gap-2">
            {promotion.platform === "youtube" ? (
              <Button
                type="button"
                onClick={subscribeOnYoutube}
                disabled={!hasB4USession || !youtubeConnection?.configured || isConnectingYoutube || isSubscribingOnYoutube || Boolean(youtubeSubscribed) || isOwner}
                className="h-10 rounded-xl bg-red-500 px-3 text-xs font-semibold text-white hover:bg-red-400"
              >
                <PlatformIcon className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                {!hasB4USession
                  ? "Sign in to connect"
                  : youtubeConnection?.configured === false
                    ? "YouTube sign-in unavailable"
                  : isConnectingYoutube
                    ? "Connecting…"
                  : isSubscribingOnYoutube
                    ? "Subscribing…"
                    : youtubeSubscribed
                      ? "Subscribed on YouTube"
                      : youtubeConnection?.connected
                        ? "Subscribe on YouTube"
                        : "Connect YouTube"}
              </Button>
            ) : externalProfileUrl && (
              <a
                href={externalProfileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-10 items-center gap-1.5 rounded-xl border border-white/10 px-3 text-xs font-semibold text-slate-200 transition-colors hover:border-cyan-300/30 hover:bg-cyan-400/[0.06] hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300/70"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Follow on {platformInfo?.label || "platform"}
              </a>
            )}
            <Button
              type="button"
              onClick={toggleFollow}
              disabled={isFollowing || isOwner}
              aria-pressed={followed}
              className={`relative h-10 overflow-hidden rounded-xl px-3 text-xs font-semibold transition-all duration-300 ${
                followed
                  ? "border border-cyan-300/20 bg-cyan-400/10 text-cyan-100 hover:bg-cyan-400/15"
                  : "bg-cyan-300 text-slate-950 shadow-[0_0_0_0_rgba(103,232,249,0.35)] hover:-translate-y-0.5 hover:bg-cyan-200 hover:shadow-[0_0_0_6px_rgba(103,232,249,0.08)] animate-[pulse_2.4s_ease-in-out_infinite]"
              }`}
              variant={followed ? "outline" : "default"}
            >
              <span className="relative z-10 inline-flex items-center">
                <UserPlus className="mr-1.5 h-3.5 w-3.5" />
                {isFollowing
                  ? "Updating…"
                  : followed ? "Following in B4U" : "Follow in B4U"}
              </span>
            </Button>
          </div>
        </div>
        <p className="mt-2 text-right text-[10px] text-slate-500">
          External follows require your action and are not rewarded by B4U.
        </p>
      </div>
    </article>
  );
}

export function SponsoredAdvertisementFeed() {
  const { data: promotions = [], isLoading, isError } = usePromotions();

  if (isLoading || (!isError && promotions.length === 0)) return null;

  return (
    <section className="space-y-4" aria-label="Sponsored videos">
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-amber-200/80">From the community</p>
          <h2 className="mt-1 text-lg font-bold text-white">Sponsored videos</h2>
        </div>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.03] px-2.5 py-1 text-[10px] font-medium text-slate-400">
          <CheckCircle2 className="h-3 w-3 text-emerald-300" />
          In-app
        </span>
      </div>
      {isError ? (
        <p className="rounded-xl border border-white/10 bg-slate-900/70 p-4 text-sm text-slate-400">Sponsored videos are temporarily unavailable.</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {promotions.map((promotion) => <PromotionCard key={promotion.id} promotion={promotion} />)}
        </div>
      )}
      <p className="text-xs leading-relaxed text-slate-500">
        Other platform follows open the official profile; B4U views are tracked separately and do not guarantee external view credit.
      </p>
    </section>
  );
}

export default function AdvertisementCenter({ onCompleteProfile }: { onCompleteProfile: () => void }) {
  const { user, createPayment } = usePiNetwork();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const {
    connection: youtubeConnection,
    disconnect: disconnectYoutube,
  } = useYoutubeOAuth();
  const [platform, setPlatform] = useState<AdvertisementPlatform>("facebook");
  const [title, setTitle] = useState("");
  const [videoUrl, setVideoUrl] = useState("");
  const [socialProfile, setSocialProfile] = useState("");
  const [description, setDescription] = useState("");
  const descriptionWordCount = countAdvertisementWords(description);
  const [isPaying, setIsPaying] = useState(false);
  const [isDisconnectingYoutube, setIsDisconnectingYoutube] = useState(false);
  const [promotionView, setPromotionView] = useState<"all" | "mine">("all");
  const [promotionPlatform, setPromotionPlatform] = useState<"all" | AdvertisementPlatform>("all");
  const { data: allPromotions = [], isLoading: isAllPromotionsLoading, isError: allPromotionsError } = usePromotions();
  const { data: promotions = [], isLoading: isPromotionsLoading, isError: promotionsError } = useQuery<Advertisement[]>({
    queryKey: ["/api/user/advertisements"],
    enabled: Boolean(user?.isProfileVerified),
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/user/advertisements");
      const promotions = await response.json() as Advertisement[];
      return YOUTUBE_PROMOTIONS_ENABLED
        ? promotions
        : promotions.filter((promotion) => promotion.platform !== "youtube");
    },
  });

  const submitPromotion = () => {
    const trimmedTitle = title.trim();
    const trimmedVideoUrl = videoUrl.trim();
    const trimmedSocialProfile = socialProfile.trim();
    const trimmedDescription = description.trim();
    if (trimmedTitle.length < 3 || trimmedTitle.length > 100) {
      toast({ title: "Check the video title", description: "Use a title between 3 and 100 characters.", variant: "destructive" });
      return;
    }
    if (!isSupportedAdvertisementUrl(platform, trimmedVideoUrl)) {
      toast({ title: "Unsupported video link", description: "Enter a public video, reel, or short link from the selected platform.", variant: "destructive" });
      return;
    }
    const normalizedSocialProfile = normalizeAdvertisementProfile(platform, trimmedSocialProfile);
    if (!normalizedSocialProfile) {
      toast({
        title: "Check your social profile",
        description: `Enter a valid ${platforms.find((item) => item.value === platform)?.label} username or full profile/page URL.`,
        variant: "destructive",
      });
      return;
    }
    if (
      trimmedDescription.length > MAX_ADVERTISEMENT_DESCRIPTION_CHARACTERS ||
      countAdvertisementWords(trimmedDescription) > MAX_ADVERTISEMENT_DESCRIPTION_WORDS
    ) {
      toast({
        title: "Description is too long",
        description: `Keep the description within ${MAX_ADVERTISEMENT_DESCRIPTION_WORDS.toLocaleString()} words.`,
        variant: "destructive",
      });
      return;
    }
    if (isPaying || !user) return;

    setIsPaying(true);
    createPayment({
      amount: 2,
      memo: `Promote ${platform} video`,
      paymentType: "AD_PROMOTION",
      metadata: {
        type: "backend",
        userId: user.id,
        paymentType: "AD_PROMOTION",
        adPromotion: {
          platform,
          title: trimmedTitle,
          videoUrl: trimmedVideoUrl,
          socialProfile: trimmedSocialProfile,
          description: trimmedDescription,
        },
      },
    }, {
      onReadyForServerApproval: () => undefined,
      onReadyForServerCompletion: async () => {
        setIsPaying(false);
        setTitle("");
        setVideoUrl("");
        setSocialProfile("");
        setDescription("");
        await queryClient.invalidateQueries({ queryKey: ["/api/user/advertisements"] });
        await queryClient.invalidateQueries({ queryKey: ["/api/advertisements"] });
        toast({
          title: "Promotion published",
          description: "Your video is live in the community feed now.",
        });
      },
      onCancel: () => {
        setIsPaying(false);
        toast({ title: "Promotion payment cancelled", description: "Your video was not submitted." });
      },
      onError: (error) => {
        setIsPaying(false);
        toast({ title: "Promotion payment failed", description: error.message, variant: "destructive" });
      },
    });
  };

  useEffect(() => {
    const url = new URL(window.location.href);
    const oauthResult = url.searchParams.get("youtube_oauth");
    if (!oauthResult) return;

    if (oauthResult === "connected") {
      toast({ title: "YouTube connected", description: "You can now watch YouTube promotions and subscribe from B4U." });
      void queryClient.invalidateQueries({ queryKey: ["/api/advertisements/youtube/oauth/status"] });
    } else {
      toast({
        title: oauthResult === "denied" ? "YouTube connection cancelled" : "YouTube connection failed",
        description: oauthResult === "denied"
          ? "You can connect later to view YouTube promotions."
          : "Please check your Google permissions and try again.",
        variant: oauthResult === "denied" ? "default" : "destructive",
      });
    }

    url.searchParams.delete("youtube_oauth");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }, [queryClient, toast]);

  const handleDisconnectYoutube = async () => {
    if (isDisconnectingYoutube) return;
    setIsDisconnectingYoutube(true);
    try {
      await disconnectYoutube();
      toast({
        title: "YouTube disconnected",
        description: "B4U revoked the stored connection. YouTube promotion videos are hidden until you connect again.",
      });
    } catch (error) {
      toast({
        title: "Unable to disconnect YouTube",
        description: error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsDisconnectingYoutube(false);
    }
  };

  if (!user?.isProfileVerified) {
    return (
      <section className="mx-auto max-w-3xl overflow-hidden rounded-3xl border border-white/10 bg-slate-900/80 shadow-2xl">
        <div className="bg-gradient-to-br from-amber-400/[0.08] via-slate-900 to-slate-950 p-6 text-center sm:p-10">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-amber-300/20 bg-amber-400/10 text-amber-200">
            <LockKeyhole className="h-6 w-6" />
          </div>
          <h2 className="mt-5 text-2xl font-bold text-white">Complete your profile to advertise</h2>
          <p className="mx-auto mt-2 max-w-lg text-sm leading-relaxed text-slate-400">
            Verify your profile with a valid email address and phone number to unlock video promotions.
          </p>
          <Button onClick={onCompleteProfile} className="mt-6 h-11 rounded-xl bg-amber-300 px-5 font-semibold text-slate-950 hover:bg-amber-200">
            Complete profile
          </Button>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-8">
      {!YOUTUBE_PROMOTIONS_ENABLED && (
        <section className="rounded-2xl border border-amber-300/15 bg-amber-400/[0.05] p-4">
          <p className="text-sm font-semibold text-amber-100">YouTube promotions are temporarily paused</p>
          <p className="mt-1 text-xs leading-relaxed text-slate-400">
            YouTube promotion playback, submissions, and Google account connections are unavailable for now. Other platforms remain available.
          </p>
        </section>
      )}
      {youtubeConnection?.connected && (
        <section className="flex flex-col gap-3 rounded-2xl border border-white/10 bg-slate-900/70 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-semibold text-white">Existing YouTube connection</p>
            <p className="mt-1 text-xs text-slate-400">{youtubeConnection.email}</p>
            <p className="mt-1 text-xs text-amber-200/80">YouTube features are paused. You can still disconnect this account.</p>
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={isDisconnectingYoutube}
            onClick={handleDisconnectYoutube}
            className="h-9 rounded-xl border-white/10 px-3 text-xs"
          >
            {isDisconnectingYoutube ? "Disconnecting…" : "Disconnect YouTube"}
          </Button>
        </section>
      )}
      <section className="space-y-4 rounded-3xl border border-cyan-300/10 bg-slate-950/45 p-4 shadow-xl sm:p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-cyan-200/80">Community promotions</p>
            <h2 className="mt-1 text-xl font-bold text-white">All promoted videos</h2>
            <p className="mt-1 max-w-2xl text-sm text-slate-400">Browse every approved advertiser video in one place, or switch to your own promotions to manage them.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant={promotionView === "all" ? "default" : "outline"} onClick={() => setPromotionView("all")} className="h-9 rounded-xl px-3 text-xs">
              <SlidersHorizontal className="mr-1.5 h-3.5 w-3.5" /> All advertisers
            </Button>
            <Button type="button" variant={promotionView === "mine" ? "default" : "outline"} onClick={() => setPromotionView("mine")} className="h-9 rounded-xl px-3 text-xs">
              <Megaphone className="mr-1.5 h-3.5 w-3.5" /> Manage my videos
            </Button>
          </div>
        </div>
        {promotionView === "all" && (
          <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.07] pt-4">
            <span className="text-xs font-medium text-slate-500">Show platform:</span>
            <Button type="button" variant={promotionPlatform === "all" ? "default" : "outline"} onClick={() => setPromotionPlatform("all")} className="h-8 rounded-lg px-3 text-xs">All</Button>
            {platforms.map((item) => (
              <Button key={item.value} type="button" variant={promotionPlatform === item.value ? "default" : "outline"} onClick={() => setPromotionPlatform(item.value)} className="h-8 rounded-lg px-3 text-xs">
                <item.Icon className="mr-1.5 h-3.5 w-3.5" /> {item.label}
              </Button>
            ))}
          </div>
        )}
        {promotionView === "all" ? (
          allPromotionsError ? (
            <p className="rounded-xl border border-rose-300/15 bg-rose-400/[0.05] p-4 text-sm text-rose-200">Could not load promoted videos. Please refresh and try again.</p>
          ) : isAllPromotionsLoading ? (
            <p className="rounded-xl border border-white/10 bg-slate-900/70 p-4 text-sm text-slate-400">Loading all promoted videos…</p>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {allPromotions.filter((promotion) => promotionPlatform === "all" || promotion.platform === promotionPlatform).map((promotion) => (
                <PromotionCard key={promotion.id} promotion={promotion} />
              ))}
            </div>
          )
        ) : null}
      </section>
      <section className="relative overflow-hidden rounded-3xl border border-amber-300/15 bg-gradient-to-br from-amber-400/[0.08] via-slate-900 to-slate-950 p-5 shadow-xl sm:p-7">
        <div className="pointer-events-none absolute -right-10 -top-14 h-48 w-48 rounded-full bg-amber-400/[0.08] blur-3xl" />
        <div className="relative grid gap-7 lg:grid-cols-[minmax(0,1.1fr)_minmax(280px,.9fr)]">
          <div>
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-300/20 bg-amber-400/10 text-amber-200">
              <Megaphone className="h-6 w-6" />
            </div>
            <p className="mt-5 text-xs font-semibold uppercase tracking-[0.22em] text-amber-200/80">Creator promotions</p>
            <h2 className="mt-2 text-2xl font-bold tracking-tight text-white sm:text-3xl">Bring your video to the community</h2>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-slate-300">
              Promote a YouTube, Facebook, TikTok, or Instagram video. Add the creator profile so viewers can recognize who they are supporting, all inside B4U.
            </p>
            <div className="mt-5 flex flex-wrap gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-slate-300"><ShieldCheck className="h-3.5 w-3.5 text-emerald-300" />Published automatically after payment</span>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-slate-300"><Video className="h-3.5 w-3.5 text-cyan-300" />Audio autoplay when visible</span>
            </div>
          </div>

          <div className="rounded-2xl border border-white/10 bg-slate-950/60 p-4 sm:p-5">
            <div className="mb-5 flex items-center justify-between gap-4">
              <div>
                <p className="text-sm font-semibold text-white">Promotion fee</p>
                <p className="mt-1 text-xs text-slate-400">Per submitted video</p>
              </div>
              <p className="text-2xl font-bold text-white">2 <span className="text-sm font-semibold text-amber-200">π</span></p>
            </div>
            <div className="space-y-4">
              <div>
                <Label htmlFor="advertisement-platform" className="text-xs font-medium text-slate-300">Platform</Label>
                <Select value={platform} onValueChange={(value) => setPlatform(value as AdvertisementPlatform)}>
                  <SelectTrigger id="advertisement-platform" className="mt-1.5 h-11 rounded-xl border-white/10 bg-slate-900 text-white">
                    <SelectValue placeholder="Choose a platform" />
                  </SelectTrigger>
                  <SelectContent className="border-white/10 bg-slate-900 text-white">
                    {platforms.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        <span className="inline-flex items-center gap-2">
                          <item.Icon aria-hidden="true" />
                          {item.label}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="advertisement-title" className="text-xs font-medium text-slate-300">Video title</Label>
                <Input
                  id="advertisement-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={100}
                  placeholder="Give your video a clear title"
                  className="mt-1.5 h-11 rounded-xl border-white/10 bg-slate-900 text-white placeholder:text-slate-500"
                />
              </div>
              <div>
                <Label htmlFor="advertisement-video-url" className="text-xs font-medium text-slate-300">Video link</Label>
                <Input id="advertisement-video-url" type="url" value={videoUrl} onChange={(event) => setVideoUrl(event.target.value)} placeholder="Paste a public video link" className="mt-1.5 h-11 rounded-xl border-white/10 bg-slate-900 text-white placeholder:text-slate-500" />
                <p className="mt-1 text-xs text-slate-500">Paste a public link from the selected platform.</p>
              </div>
              <div>
                <Label htmlFor="advertisement-social-profile" className="text-xs font-medium text-slate-300">
                  {platform === "youtube" ? "YouTube channel" : platform === "facebook" ? "Facebook profile or page" : `${platforms.find((item) => item.value === platform)?.label} profile`}
                </Label>
                <Input
                  id="advertisement-social-profile"
                  value={socialProfile}
                  onChange={(event) => setSocialProfile(event.target.value)}
                  maxLength={2048}
                  placeholder={`Enter username or full ${platforms.find((item) => item.value === platform)?.label} profile URL`}
                  className="mt-1.5 h-11 rounded-xl border-white/10 bg-slate-900 text-white placeholder:text-slate-500"
                  aria-describedby="advertisement-social-profile-help"
                />
                <p id="advertisement-social-profile-help" className="mt-1 text-xs text-slate-500">
                  Your platform icon and B4U-only Follow/Subscribe button will show this identity. The in-app action will not open the social platform.
                </p>
              </div>
              <div>
                <Label htmlFor="advertisement-description" className="text-xs font-medium text-slate-300">Description <span className="text-slate-500">(optional)</span></Label>
                <textarea
                  id="advertisement-description"
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                  maxLength={MAX_ADVERTISEMENT_DESCRIPTION_CHARACTERS}
                  rows={3}
                  placeholder="Tell viewers what this video is about"
                  className="mt-1.5 w-full resize-y rounded-xl border border-white/10 bg-slate-900 px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300/30"
                />
                <p className="mt-1 text-right text-[11px] text-slate-500">
                  {descriptionWordCount.toLocaleString()}/{MAX_ADVERTISEMENT_DESCRIPTION_WORDS.toLocaleString()} words
                </p>
              </div>
              <Button
                type="button"
                onClick={submitPromotion}
                disabled={isPaying || !title.trim() || !videoUrl.trim() || !socialProfile.trim()}
                className="h-11 w-full rounded-xl bg-amber-300 font-semibold text-slate-950 shadow-lg shadow-amber-950/20 hover:bg-amber-200"
              >
                {isPaying ? (
                  <><i className="fas fa-spinner fa-spin mr-2" />Processing Pi payment</>
                ) : (
                  <>Pay 2 π and publish video</>
                )}
              </Button>
              <p className="text-center text-[11px] leading-relaxed text-slate-500">
                Your video publishes automatically once Pi confirms payment. Audio autoplay may require a tap if your browser blocks sound.
                B4U Subscribe/Follow buttons track in-app relationships only. Opening the original video is optional.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="space-y-4">
        <div className="flex items-end justify-between">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-cyan-200/80">Your submissions</p>
            <h2 className="mt-1 text-lg font-bold text-white">Promotion status</h2>
          </div>
          <span className="text-xs text-slate-500">{promotions.length} total</span>
        </div>
        {promotionsError ? (
          <p className="rounded-xl border border-rose-300/15 bg-rose-400/[0.05] p-4 text-sm text-rose-200">Could not load your promotions. Please refresh and try again.</p>
        ) : isPromotionsLoading ? (
          <p className="rounded-xl border border-white/10 bg-slate-900/70 p-4 text-sm text-slate-400">Loading your submissions…</p>
        ) : promotions.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-white/10 bg-slate-900/40 px-5 py-9 text-center">
            <Video className="mx-auto h-7 w-7 text-slate-500" />
            <p className="mt-3 text-sm font-medium text-slate-300">No promotions submitted yet</p>
            <p className="mt-1 text-xs text-slate-500">Your submitted video links and review status will appear here.</p>
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {promotions.map((promotion) => (
              <article key={promotion.id} className="overflow-hidden rounded-2xl border border-white/10 bg-slate-900/70">
                <AdvertisementVideo
                  platform={promotion.platform}
                  videoUrl={promotion.videoUrl}
                  title={promotion.title}
                  requireYoutubeLogin
                />
                <div className="space-y-3 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <ExpandableText text={promotion.title} label="topic" previewLength={80} className="font-semibold text-white" />
                      <p className="mt-1 flex items-center gap-1.5 text-xs text-slate-400">
                        {(() => {
                          const PlatformIcon = platforms.find((item) => item.value === promotion.platform)?.Icon || FaYoutube;
                          return <PlatformIcon aria-hidden="true" />;
                        })()}
                        <span>{platformInfoLabel(promotion.platform)} · {promotion.socialUsername || "Profile not provided"} · Submitted {formatPromotionDate(promotion.createdAt)}</span>
                      </p>
                      {promotion.profileUrl && (
                        <p className="mt-1 truncate text-[11px] text-slate-500" title={promotion.profileUrl}>
                          {promotion.profileUrl}
                        </p>
                      )}
                      {promotion.moderationNote && <p className="mt-2 text-xs text-rose-200">{promotion.moderationNote}</p>}
                    </div>
                    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide ${
                      promotion.status === "approved"
                        ? "border-emerald-300/20 bg-emerald-400/10 text-emerald-200"
                        : promotion.status === "rejected"
                          ? "border-rose-300/20 bg-rose-400/10 text-rose-200"
                          : "border-amber-300/20 bg-amber-400/10 text-amber-100"
                    }`}>
                      {promotion.status === "approved" ? <CheckCircle2 className="h-3 w-3" /> : <Clock3 className="h-3 w-3" />}
                      {promotion.status === "approved" ? "Live" : promotion.status === "rejected" ? "Rejected" : "Processing"}
                    </span>
                  </div>
                  {promotion.description && (
                    <ExpandableText
                      text={promotion.description}
                      label="description"
                      previewLength={180}
                      className="text-sm text-slate-400"
                    />
                  )}
                  {getAdvertisementSourceUrl(promotion.platform, promotion.videoUrl) && (
                    <a
                      href={getAdvertisementSourceUrl(promotion.platform, promotion.videoUrl) ?? undefined}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/10 px-3 text-xs font-medium text-slate-300 transition-colors hover:border-cyan-300/30 hover:bg-cyan-400/[0.06] hover:text-cyan-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300/70"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Open original video on {platformInfoLabel(promotion.platform)}
                    </a>
                  )}
                  <div className="flex items-center justify-between gap-3 border-t border-white/[0.07] pt-3">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
                      <span className="inline-flex items-center gap-1.5">
                        <Eye className="h-3.5 w-3.5" />
                        {(promotion.viewCount || 0).toLocaleString()} B4U views
                      </span>
                      <span className="inline-flex items-center gap-1.5">
                        <UserPlus className="h-3.5 w-3.5" />
                        {(promotion.followerCount || 0).toLocaleString()} B4U followers
                      </span>
                    </div>
                    <Button
                      type="button"
                      disabled
                      title="Other users can follow this promotion from the sponsored feed."
                      className="h-9 rounded-xl border border-cyan-300/20 bg-cyan-400/10 px-3 text-xs font-semibold text-cyan-100 opacity-100"
                      variant="outline"
                    >
                      <UserPlus className="mr-1.5 h-3.5 w-3.5" />
                      {promotion.platform === "youtube" ? "Subscribe" : "Follow"}
                    </Button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
