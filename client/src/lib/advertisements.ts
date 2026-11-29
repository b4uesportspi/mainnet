export type AdvertisementPlatform = "youtube" | "facebook" | "tiktok" | "instagram";

export interface Advertisement {
  id: string;
  advertiserUserId?: string;
  title: string;
  description: string;
  descriptionTruncated?: boolean;
  platform: AdvertisementPlatform;
  videoUrl: string;
  socialUsername?: string;
  profileUrl?: string;
  username: string;
  status?: "pending_review" | "approved" | "rejected";
  moderationNote?: string | null;
  createdAt: string;
  viewCount: number;
  likeCount: number;
  followerCount?: number;
  followed?: boolean;
  isOwner?: boolean;
}

export const MAX_ADVERTISEMENT_DESCRIPTION_WORDS = 3000;
export const MAX_ADVERTISEMENT_DESCRIPTION_CHARACTERS = 60000;

export function countAdvertisementWords(description: string): number {
  const trimmedDescription = description.trim();
  return trimmedDescription ? trimmedDescription.split(/\s+/).length : 0;
}

export function normalizeAdvertisementProfile(platform: AdvertisementPlatform, value: string): {
  socialUsername: string;
  profileUrl: string;
} | null {
  const input = value.trim();
  if (!input) return null;

  try {
    const url = input.includes("://")
      ? new URL(input)
      : input.includes(".") && !input.startsWith("@")
        ? new URL(`https://${input}`)
        : null;

    if (url) {
      if (url.protocol !== "https:" || !platformHosts[platform].includes(url.hostname.toLowerCase())) return null;
      const path = url.pathname.replace(/\/+$/, "");
      const segments = path.split("/").filter(Boolean);
      let username: string | null = null;
      let profileUrl: URL | null = null;

      if (platform === "youtube") {
        const handle = path.match(/^\/(@[^/]+)$/)?.[1];
        const channel = path.match(/^\/channel\/(UC[\w-]+)$/)?.[1];
        const custom = path.match(/^\/(?:c|user)\/([^/]+)$/)?.[1];
        username = handle || channel || custom || null;
        if (username) profileUrl = new URL(`https://www.youtube.com/${username.startsWith("@") ? username : channel ? `channel/${username}` : `${path.split("/")[1]}/${username}`}`);
      } else if (platform === "facebook") {
        const profileId = url.pathname.toLowerCase() === "/profile.php" ? url.searchParams.get("id") : null;
        if (profileId) {
          username = profileId;
          profileUrl = new URL(`https://www.facebook.com/profile.php?id=${encodeURIComponent(profileId)}`);
        } else if (segments.length === 3 && segments[0].toLowerCase() === "pages") {
          username = segments[1];
          profileUrl = new URL(`https://www.facebook.com/pages/${segments.map(encodeURIComponent).join("/")}`);
        } else if (segments.length === 1 && !["watch", "videos", "reel", "reels", "groups", "events", "profile.php"].includes(segments[0].toLowerCase())) {
          username = segments[0];
          profileUrl = new URL(`https://www.facebook.com/${encodeURIComponent(username)}`);
        }
      } else if (platform === "tiktok") {
        const handle = path.match(/^\/(@[^/]+)$/)?.[1];
        if (handle) {
          username = handle;
          profileUrl = new URL(`https://www.tiktok.com/${handle}`);
        }
      } else if (platform === "instagram") {
        if (segments.length === 1 && !["p", "reel", "reels", "stories", "explore"].includes(segments[0].toLowerCase())) {
          username = segments[0].replace(/^@/, "");
          profileUrl = new URL(`https://www.instagram.com/${encodeURIComponent(username)}/`);
        }
      }

      if (!username || !profileUrl) return null;
      return { socialUsername: username, profileUrl: profileUrl.toString() };
    }
  } catch {
    return null;
  }

  const username = input.replace(/^@/, "").trim();
  if (!/^[\w.-]{1,100}$/.test(username)) return null;
  if (platform === "youtube") {
    const handle = `@${username}`;
    return { socialUsername: handle, profileUrl: `https://www.youtube.com/${handle}` };
  }
  if (platform === "facebook") {
    return { socialUsername: username, profileUrl: `https://www.facebook.com/${encodeURIComponent(username)}` };
  }
  if (platform === "tiktok") {
    const handle = `@${username}`;
    return { socialUsername: handle, profileUrl: `https://www.tiktok.com/${handle}` };
  }
  return { socialUsername: username, profileUrl: `https://www.instagram.com/${encodeURIComponent(username)}/` };
}

const platformHosts: Record<AdvertisementPlatform, string[]> = {
  youtube: ["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"],
  facebook: ["facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch"],
  tiktok: ["tiktok.com", "www.tiktok.com", "m.tiktok.com"],
  instagram: ["instagram.com", "www.instagram.com", "m.instagram.com"],
};

function isAllowedPlatformUrl(platform: AdvertisementPlatform, value: string): URL | null {
  try {
    const normalizedValue = value.trim().match(/^[a-z][a-z\d+\-.]*:\/\//i) ? value.trim() : `https://${value.trim()}`;
    const url = new URL(normalizedValue);
    if (url.protocol !== "https:" || !platformHosts[platform].includes(url.hostname.toLowerCase())) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function getAdvertisementEmbedUrl(platform: AdvertisementPlatform, videoUrl: string): string | null {
  const url = isAllowedPlatformUrl(platform, videoUrl);
  if (!url) return null;

  if (platform === "youtube") {
    const videoId = url.hostname === "youtu.be"
      ? url.pathname.split("/").filter(Boolean)[0]
      : url.searchParams.get("v") ||
        url.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/)?.[1];
    if (!videoId || !/^[\w-]{11}$/.test(videoId)) return null;

    const embed = new URL(`https://www.youtube-nocookie.com/embed/${videoId}`);
    embed.searchParams.set("autoplay", "1");
    embed.searchParams.set("mute", "0");
    embed.searchParams.set("playsinline", "1");
    embed.searchParams.set("rel", "0");
    return embed.toString();
  }

  if (platform === "facebook") {
    const isFacebookVideo = url.hostname === "fb.watch"
      || /\/(?:watch|videos|reel|reels|share\/v|share\/r)(?:\/|$)|\/video\.php$/i.test(url.pathname)
      || (url.pathname.toLowerCase() === "/watch" && url.searchParams.has("v"));
    if (!isFacebookVideo) return null;
    const embed = new URL("https://www.facebook.com/plugins/video.php");
    embed.searchParams.set("href", url.toString());
    embed.searchParams.set("show_text", "false");
    embed.searchParams.set("autoplay", "true");
    embed.searchParams.set("mute", "false");
    return embed.toString();
  }

  if (platform === "tiktok") {
    const videoId = url.pathname.match(/\/(?:video|v)\/(\d+)/)?.[1];
    if (!videoId) return null;
    return `https://www.tiktok.com/embed/v2/${videoId}?autoplay=1`;
  }

  const instagramPost = url.pathname.match(/^\/(p|reel|reels|tv)\/([^/]+)/i);
  if (!instagramPost) return null;
  const embed = new URL(`https://www.instagram.com/${instagramPost[1]}/${instagramPost[2]}/embed/`);
  embed.searchParams.set("autoplay", "1");
  return embed.toString();
}

export function getAdvertisementSourceUrl(platform: AdvertisementPlatform, videoUrl: string): string | null {
  return isAllowedPlatformUrl(platform, videoUrl)?.toString() ?? null;
}

export function isSupportedAdvertisementUrl(platform: AdvertisementPlatform, videoUrl: string): boolean {
  return getAdvertisementEmbedUrl(platform, videoUrl) !== null;
}
