import { VercelLogger } from './services/vercel-logger.js';
import type { Express } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage.js";
import { dedupePackages } from "./package-deduplication.js";
import { piNetworkService } from "./services/pi-network.js";
import { pricingService } from "./services/pricing.js";
import { sendPurchaseConfirmationEmail, sendAdminPurchaseNotification, sendProfileUpdateEmail } from "./services/email.js";
import * as emailService from "./services/email.js";

// Debug log to verify email service import
console.log('📧 Email service imported in routes');
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { insertUserSchema, insertPackageSchema, insertTransactionSchema, InsertTournamentRegistration } from "../shared/schema.js";
import { z } from "zod";
import { getAIResponse, getFallbackResponse, type ChatMessage as AIMessage } from "./services/ai-chat.js";
import { rewardEngine } from "./services/reward-engine.js";
import { redemptionEngine } from "./services/redemption-engine.js";
import { db, pool } from "./db.js";
import { redemptionRequests, tokenTransactions, users } from "../shared/schema.js";
import { YOUTUBE_PROMOTIONS_ENABLED } from "../shared/feature-flags.js";
import { desc, eq, sql, and, ne, isNotNull } from "drizzle-orm";
import { evaluateWalletBinding, isAdminWalletAddress, isValidStellarAddress } from "./wallet-binding.js";
import {
  getLivePresenceSnapshot,
  normalizeApproximateCoordinates,
  removeLivePresence,
  saveLivePresence,
} from "./services/live-user-presence.js";
import { randomUUID } from "crypto";
import {
  beginYoutubeOAuth,
  completeYoutubeOAuth,
  discardYoutubeOAuthState,
  disconnectYoutubeAccount,
  getYoutubeConnection,
  isYoutubeOAuthConfigured,
  subscribeYoutubeUserToAdvertisement,
  YoutubeOAuthError,
} from "./services/youtube-oauth.js";

const JWT_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET || 'fallback-secret';
const OWNER_PI_UID = (process.env.OWNER_PI_UID || 'c8ade70c-7f39-4152-9b43-de252babfa80').trim();
const B4U_TOKEN_NAME = 'B4U Esports Token';
const B4U_TOKEN_SYMBOL = 'B4UT';
const B4U_TO_PI_RATE = 10000;
const TOKEN_REWARD_OFFERS = [
  { key: 'daily_reward', title: 'Daily Reward Token', value: '+10 B4U Esports Token', description: 'Claim once every 24 hours.' },
  { key: 'referral_reward', title: 'Referral Token', value: '+25 B4U Esports Token', description: 'Earn when your referral is verified.' },
  { key: 'purchase_bonus', title: 'Purchase Bonus Token', value: 'Milestone B4U Esports Token bonuses', description: 'Added after completed Pi purchases.' },
  { key: 'watch_ad', title: 'Watch Ad and Earn Token', value: '+10 B4U Esports Token', description: 'Rewarded ads are verified before payout.' },
  { key: 'tournament_reward', title: 'Tournament Rewards', value: 'Winner and MVP B4U Esports Token prizes' },
  { key: 'achievement_reward', title: 'Achievement Rewards', value: 'Milestone B4U Esports Token rewards' },
  { key: 'loyalty_reward', title: 'Loyalty Rewards', value: 'Periodic B4U Esports Token drops' },
  { key: 'feedback_reward', title: 'Feedback Reward', value: '+10 B4U Esports Token', description: 'Awarded when users leave feedback.' },
];

const ADVERTISEMENT_PLATFORMS = new Set([
  ...(YOUTUBE_PROMOTIONS_ENABLED ? ['youtube'] : []),
  'facebook',
  'tiktok',
  'instagram',
]);
let advertisementSchemaPromise: Promise<void> | null = null;

function normalizeAdvertisementProfile(platform: string, value: unknown): { socialUsername: string; profileUrl: string } | null {
  const input = String(value || '').trim();
  if (!input) return null;

  try {
    const url = input.includes('://')
      ? new URL(input)
      : input.includes('.') && !input.startsWith('@')
        ? new URL(`https://${input}`)
        : null;

    if (url) {
      if (url.protocol !== 'https:') return null;
      const hostname = url.hostname.toLowerCase();
      const path = url.pathname.replace(/\/+$/, '');
      const segments = path.split('/').filter(Boolean);
      let socialUsername: string | null = null;
      let profileUrl: URL | null = null;

      if (platform === 'youtube' && ['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(hostname)) {
        const handle = path.match(/^\/(@[^/]+)$/)?.[1];
        const channel = path.match(/^\/channel\/(UC[\w-]+)$/)?.[1];
        const custom = path.match(/^\/(c|user)\/([^/]+)$/);
        socialUsername = handle || channel || (custom ? custom[2] : null);
        if (socialUsername) {
          const canonicalPath = handle ? handle : channel ? `channel/${channel}` : `${custom![1]}/${socialUsername}`;
          profileUrl = new URL(`https://www.youtube.com/${canonicalPath}`);
        }
      } else if (platform === 'facebook' && ['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(hostname)) {
        const profileId = url.pathname.toLowerCase() === '/profile.php' ? url.searchParams.get('id') : null;
        if (profileId) {
          socialUsername = profileId;
          profileUrl = new URL(`https://www.facebook.com/profile.php?id=${encodeURIComponent(profileId)}`);
        } else if (segments.length === 3 && segments[0].toLowerCase() === 'pages') {
          socialUsername = segments[1];
          profileUrl = new URL(`https://www.facebook.com/pages/${segments.map(encodeURIComponent).join('/')}`);
        } else if (segments.length === 1 && !['watch', 'videos', 'reel', 'reels', 'groups', 'events', 'profile.php'].includes(segments[0].toLowerCase())) {
          socialUsername = segments[0];
          profileUrl = new URL(`https://www.facebook.com/${encodeURIComponent(socialUsername)}`);
        }
      } else if (platform === 'tiktok' && ['tiktok.com', 'www.tiktok.com', 'm.tiktok.com'].includes(hostname)) {
        const handle = path.match(/^\/(@[^/]+)$/)?.[1];
        if (handle) {
          socialUsername = handle;
          profileUrl = new URL(`https://www.tiktok.com/${handle}`);
        }
      } else if (platform === 'instagram' && ['instagram.com', 'www.instagram.com'].includes(hostname)) {
        if (segments.length === 1 && !['p', 'reel', 'reels', 'stories', 'explore'].includes(segments[0].toLowerCase())) {
          socialUsername = segments[0].replace(/^@/, '');
          profileUrl = new URL(`https://www.instagram.com/${encodeURIComponent(socialUsername)}/`);
        }
      }

      return socialUsername && profileUrl
        ? { socialUsername, profileUrl: profileUrl.toString() }
        : null;
    }
  } catch {
    return null;
  }

  const username = input.replace(/^@/, '').trim();
  if (!/^[\w.-]{1,100}$/.test(username)) return null;
  if (platform === 'youtube') {
    const handle = `@${username}`;
    return { socialUsername: handle, profileUrl: `https://www.youtube.com/${handle}` };
  }
  if (platform === 'facebook') {
    return { socialUsername: username, profileUrl: `https://www.facebook.com/${encodeURIComponent(username)}` };
  }
  if (platform === 'tiktok') {
    const handle = `@${username}`;
    return { socialUsername: handle, profileUrl: `https://www.tiktok.com/${handle}` };
  }
  if (platform === 'instagram') {
    return { socialUsername: username, profileUrl: `https://www.instagram.com/${encodeURIComponent(username)}/` };
  }
  return null;
}

function validateAdvertisementSubmission(value: any): {
  platform: string;
  title: string;
  videoUrl: string;
  description: string;
  socialUsername: string;
  profileUrl: string;
} | null {
  const platform = String(value?.platform || '').trim().toLowerCase();
  const title = String(value?.title || '').trim();
  const videoUrl = String(value?.videoUrl || '').trim();
  const description = String(value?.description || '').trim();
  const socialProfile = normalizeAdvertisementProfile(platform, value?.socialProfile || value?.profileUrl || value?.socialUsername);
  const descriptionWordCount = description ? description.split(/\s+/).length : 0;
  if (
    !ADVERTISEMENT_PLATFORMS.has(platform) ||
    title.length < 3 ||
    title.length > 100 ||
    description.length > 60000 ||
    descriptionWordCount > 3000 ||
    !socialProfile ||
    videoUrl.length > 2048
  ) {
    return null;
  }

  let url: URL;
  try {
    const normalizedVideoUrl = /^[a-z][a-z\d+\-.]*:\/\//i.test(videoUrl) ? videoUrl : `https://${videoUrl}`;
    url = new URL(normalizedVideoUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;

  const hostname = url.hostname.toLowerCase();
  const path = url.pathname;
  if (platform === 'youtube') {
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(hostname)) return null;
    const videoId = hostname === 'youtu.be'
      ? path.split('/').filter(Boolean)[0]
      : url.searchParams.get('v') || path.match(/^\/(?:embed|shorts|live)\/([^/?]+)/)?.[1];
    if (!videoId || !/^[\w-]{11}$/.test(videoId)) return null;
  } else if (platform === 'facebook') {
    const isFacebookVideo = hostname === 'fb.watch' ||
      /\/(?:watch|videos|reel|reels|share\/v|share\/r)(?:\/|$)|\/video\.php$/i.test(path) ||
      (path.toLowerCase() === '/watch' && url.searchParams.has('v'));
    if (!['facebook.com', 'www.facebook.com', 'm.facebook.com', 'fb.watch'].includes(hostname) || !isFacebookVideo) return null;
  } else if (platform === 'tiktok') {
    if (!['tiktok.com', 'www.tiktok.com', 'm.tiktok.com'].includes(hostname) || !/\/(?:video|v)\/\d+/.test(path)) return null;
  } else if (platform === 'instagram') {
    if (!['instagram.com', 'www.instagram.com', 'm.instagram.com'].includes(hostname) || !/^\/(?:p|reel|reels|tv)\/[^/]+/i.test(path)) return null;
  }

  return {
    platform,
    title,
    videoUrl: url.toString(),
    description,
    socialUsername: socialProfile.socialUsername,
    profileUrl: socialProfile.profileUrl,
  };
}

async function ensureAdvertisementSchema(): Promise<void> {
  if (!advertisementSchemaPromise) {
    advertisementSchemaPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_advertisements (
          id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id VARCHAR NOT NULL REFERENCES app_users(id),
          payment_id VARCHAR NOT NULL UNIQUE,
          platform TEXT NOT NULL CHECK (platform IN ('youtube', 'facebook', 'tiktok', 'instagram')),
          title TEXT NOT NULL,
          video_url TEXT NOT NULL,
          social_username TEXT NOT NULL,
          profile_url TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review', 'approved', 'rejected')),
          moderation_note TEXT,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
          reviewed_at TIMESTAMP
        )
      `);
      await pool.query(`ALTER TABLE user_advertisements ADD COLUMN IF NOT EXISTS social_username TEXT`);
      await pool.query(`ALTER TABLE user_advertisements ADD COLUMN IF NOT EXISTS profile_url TEXT`);
      await pool.query(`
        UPDATE user_advertisements ad
        SET social_username = '@b4uesports',
            profile_url = 'https://www.youtube.com/@b4uesports',
            updated_at = NOW()
        FROM app_users owner
        WHERE ad.user_id = owner.id
          AND LOWER(owner.username) = 'b4uesports'
          AND LOWER(ad.platform) = 'youtube'
          AND (NULLIF(TRIM(ad.social_username), '') IS NULL OR NULLIF(TRIM(ad.profile_url), '') IS NULL)
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_advertisement_interactions (
          id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
          advertisement_id VARCHAR NOT NULL REFERENCES user_advertisements(id) ON DELETE CASCADE,
          user_id VARCHAR NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
          interaction_type TEXT NOT NULL CHECK (interaction_type IN ('view', 'like')),
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          UNIQUE (advertisement_id, user_id, interaction_type)
        )
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_advertiser_follows (
          id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid(),
          advertiser_user_id VARCHAR NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
          follower_user_id VARCHAR NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
          created_at TIMESTAMP NOT NULL DEFAULT NOW(),
          UNIQUE (advertiser_user_id, follower_user_id),
          CHECK (advertiser_user_id <> follower_user_id)
        )
      `);
      await pool.query(`
        UPDATE user_advertisements
        SET status = 'approved', reviewed_at = COALESCE(reviewed_at, NOW()), updated_at = NOW()
        WHERE status = 'pending_review'
      `);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_advertisements_status_created ON user_advertisements(status, created_at DESC)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_advertisements_owner_created ON user_advertisements(user_id, created_at DESC)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_ad_interactions_ad_type ON user_advertisement_interactions(advertisement_id, interaction_type)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_advertiser_follows_advertiser ON user_advertiser_follows(advertiser_user_id)`);
    })().catch((error) => {
      advertisementSchemaPromise = null;
      throw error;
    });
  }
  await advertisementSchemaPromise;
}

async function createAdvertisementForCompletedPayment(transaction: any): Promise<void> {
  if (transaction.paymentType !== 'AD_PROMOTION' && transaction.metadata?.paymentType !== 'AD_PROMOTION') return;
  const submission = validateAdvertisementSubmission(transaction.metadata?.adPromotion);
  if (!submission || Number(transaction.piAmount) !== 2) {
    throw new Error('Completed advertisement payment has invalid promotion details');
  }

  await ensureAdvertisementSchema();
  await pool.query(
    `INSERT INTO user_advertisements (
       user_id, payment_id, platform, title, video_url, social_username, profile_url, description, status, reviewed_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'approved', NOW())
     ON CONFLICT (payment_id) DO NOTHING`,
    [
      transaction.userId,
      transaction.paymentId,
      submission.platform,
      submission.title,
      submission.videoUrl,
      submission.socialUsername,
      submission.profileUrl,
      submission.description,
    ]
  );
}

function isOwnerPayload(decoded: any) {
  if (!decoded) return false;
  const piUID = String(decoded.piUID || '').trim();
  return piUID === OWNER_PI_UID;
}

function defaultPlacementPoints(placement: number): number {
  const pointsMap: Record<number, number> = {
    1: 10,
    2: 6,
    3: 5,
    4: 4,
    5: 3,
    6: 2,
    7: 1,
    8: 1,
  };
  return pointsMap[placement] ?? 0;
}

const VALID_TOURNAMENT_MODES = new Set(['solo', 'duo', 'squad']);
function normalizeTournamentMode(value: any): string | null {
  const mode = String(value || '').trim().toLowerCase();
  return VALID_TOURNAMENT_MODES.has(mode) ? mode : null;
}

function inferTournamentModeFromPlayers(players: any[] | undefined | null): string | null {
  if (!Array.isArray(players)) {
    return null;
  }
  const count = players.filter(Boolean).length;
  if (count === 1) return 'solo';
  if (count === 2) return 'duo';
  if (count >= 3) return 'squad';
  return null;
}

async function createTournamentTeamFromRegistration(registration: any, tournamentId: string) {
  if (!registration || registration.teamId) {
    return undefined;
  }

  const registrationMetadata = (registration.metadata || {}) as any;
  const teamNameFromRegistration = String(registrationMetadata.teamName || `Team-${String(registration.id).slice(0, 8)}`).trim() || `Team-${String(registration.id).slice(0, 8)}`;
  const inviteCode = Math.random().toString(36).substring(2, 8).toUpperCase();

  let teamLeaderEmail = String(registrationMetadata.teamLeaderEmail || '').trim().toLowerCase();
  if (!teamLeaderEmail && Array.isArray(registrationMetadata.players)) {
    const playerEmail = registrationMetadata.players.find((player: any) => player?.email)?.email;
    teamLeaderEmail = String(playerEmail || '').trim().toLowerCase();
  }
  if (!teamLeaderEmail && registration.userId) {
    const user = await storage.getUser(registration.userId);
    teamLeaderEmail = String(user?.email || '').trim().toLowerCase();
  }

  let captainUserId = registration.userId;
  if (teamLeaderEmail) {
    const matchedUser = await storage.getUserByEmail(teamLeaderEmail);
    if (matchedUser) {
      console.log(`[Lobby Access Fix] Matched team leader email ${teamLeaderEmail} to active user ${matchedUser.id}. Overriding captainUserId from registration.userId (${registration.userId})`);
      captainUserId = matchedUser.id;
    }
  }

  const teamMode = normalizeTournamentMode(registrationMetadata.mode) || inferTournamentModeFromPlayers(registrationMetadata.players) || 'solo';
  const team = await storage.createTournamentTeam({
    tournamentId,
    name: teamNameFromRegistration,
    captainUserId,
    inviteCode,
    status: 'complete',
    metadata: {
      mode: teamMode,
      teamLogo: registrationMetadata.teamLogo || null,
      teamLeaderEmail,
      source: 'paid-registration',
    },
  } as any);

  const teamPlayers = Array.isArray(registrationMetadata.players) ? registrationMetadata.players : [];
  for (const player of teamPlayers) {
    let playerUserId = player?.userId;
    if (!playerUserId && player?.email) {
      const matchedPlayerUser = await storage.getUserByEmail(player.email);
      if (matchedPlayerUser) {
        playerUserId = matchedPlayerUser.id;
      }
    }
    if (playerUserId && playerUserId !== captainUserId) {
      await storage.addTournamentTeamMember(team.id, playerUserId, player.isCaptain ? 'captain' : 'member');
    }
  }

  await storage.updateTournamentRegistration(registration.id, { teamId: team.id } as any);
  return team;
}

async function ensurePaidTournamentRegistrationsHaveTeams(tournamentId: string) {
  const registrations = await storage.getTournamentRegistrations(tournamentId);
  // Pick up both 'paid' and 'pending' rows that have a transactionId (meaning payment completed)
  const paidRegistrations = registrations.filter((registration) => {
    const status = String(registration.paymentStatus || '').toLowerCase();
    return (status === 'paid' || (status === 'pending' && registration.transactionId)) && !registration.teamId;
  });

  for (const registration of paidRegistrations) {
    await createTournamentTeamFromRegistration(registration, tournamentId);
  }
}

function isTournamentRegistrationClosed(tournament: any): boolean {
  const now = Date.now();
  const registrationClosesAt = tournament?.registrationClosesAt || tournament?.registration_closes_at;
  const startsAt = tournament?.startsAt || tournament?.starts_at;

  // If an explicit registrationClosesAt is set and has passed → closed
  if (registrationClosesAt) {
    return new Date(String(registrationClosesAt)).getTime() <= now;
  }

  // If no registrationClosesAt but startsAt has passed → registration is implicitly closed
  if (startsAt) {
    return new Date(String(startsAt)).getTime() <= now;
  }

  return false;
}

async function ensureTournamentStatusIsCurrent(tournament: any) {
  if (!tournament) {
    return tournament;
  }

  const status = String(tournament.status || '').toLowerCase();
  const now = Date.now();
  const startsAt = tournament.startsAt || tournament.starts_at;
  const startsAtTime = startsAt ? new Date(String(startsAt)).getTime() : null;

  // 1. If startsAt has passed, auto-transition to 'in_progress' (unless already completed, ended, or cancelled)
  if (startsAtTime && startsAtTime <= now) {
    if (!['in_progress', 'completed', 'ended', 'cancelled'].includes(status)) {
      const updatedTournament = await storage.updateTournament(tournament.id, { status: 'in_progress' } as any);
      return updatedTournament || { ...tournament, status: 'in_progress' };
    }
    return tournament;
  }

  // 2. Otherwise, auto-close registration when the deadline (or start time) has passed
  const registrationStatuses = ['registration_open', 'published'];
  if (registrationStatuses.includes(status) && isTournamentRegistrationClosed(tournament)) {
    const updatedTournament = await storage.updateTournament(tournament.id, { status: 'registration_closed' } as any);
    return updatedTournament || { ...tournament, status: 'registration_closed' };
  }

  return tournament;
}

async function getTournamentByIdOrSlug(idOrSlug: string) {
  let tournament = await storage.getTournament(idOrSlug);
  if (!tournament) {
    tournament = await storage.getTournamentBySlug(idOrSlug);
  }
  return tournament;
}

async function resolveA2URecipient(options: { userId?: string | null; piUID?: string | null; walletAddress?: string | null }) {
  const normalizedPiUID = String(options.piUID || '').trim();
  const normalizedWallet = String(options.walletAddress || '').trim();

  let user = options.userId ? await storage.getUser(options.userId) : undefined;
  if (!user && normalizedPiUID) {
    user = await storage.getUserByPiUID(normalizedPiUID);
  }
  if (!user && normalizedWallet) {
    const [walletUser] = await db.select().from(users).where(eq(users.walletAddress, normalizedWallet)).limit(1);
    user = walletUser;
  }

  const uid = String(user?.piUID || normalizedPiUID || '').trim();
  if (!uid) {
    throw new Error('Pi UID is required for Pi A2U payments. Ask the user to log in with Pi Network, or provide a valid piUID.');
  }

  const walletAddress = String(user?.walletAddress || normalizedWallet || '').trim();
  if (!walletAddress) {
    throw new Error('Recipient wallet address is required for Pi A2U payments and refunds. Please ensure the recipient has connected a valid wallet first.');
  }

  return {
    user,
    uid,
    walletAddress,
  };
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Middleware for admin authentication
  const authenticateAdmin = async (req: any, res: any, next: any) => {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    // Validate JWT format before verification
    if (token.split('.').length !== 3) {
      return res.status(401).json({ message: 'Invalid token format' });
    }

    try {
      // Explicitly specify the algorithm to prevent "invalid algorithm" errors
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      const admin = decoded.adminId ? await storage.getAdminByUsername(decoded.username) : null;
      const ownerMatch = isOwnerPayload(decoded);

      if (admin) {
        if (!admin.isActive) {
          return res.status(401).json({ message: 'Invalid admin token' });
        }
        req.admin = admin;
        next();
        return;
      }

      if (ownerMatch) {
        req.admin = {
          id: decoded.userId,
          username: decoded.username,
          piUID: decoded.piUID,
          walletAddress: decoded.walletAddress,
          isOwner: true,
        };
        next();
        return;
      }

      return res.status(401).json({ message: 'Invalid admin token' });
    } catch (error) {
      console.error('Admin authentication error:', error);
      return res.status(401).json({ message: 'Invalid token' });
    }
  };

  const authenticateAdvertisementUser = async (req: any, res: any, next: any) => {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ message: 'Authentication required' });
    try {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      const user = decoded.userId ? await storage.getUser(decoded.userId) : null;
      if (!user) return res.status(401).json({ message: 'User session is invalid' });
      req.advertisementUser = user;
      next();
    } catch (error) {
      console.error('Advertisement user authentication failed:', error);
      return res.status(401).json({ message: 'Invalid user session' });
    }
  };

  const getYoutubeOAuthReturnUrl = (result: 'connected' | 'denied' | 'error') => {
    const configuredUrl = process.env.YOUTUBE_OAUTH_APP_RETURN_URL?.trim()
      || 'http://localhost:3000/';
    const returnUrl = new URL(configuredUrl);
    if (returnUrl.protocol !== 'https:' && returnUrl.hostname !== 'localhost') {
      throw new Error('YouTube OAuth return URL must use HTTPS');
    }
    returnUrl.searchParams.set('youtube_oauth', result);
    return returnUrl.toString();
  };

  app.get('/api/advertisements/youtube/oauth/status', authenticateAdvertisementUser, async (req, res) => {
    try {
      const userId = (req as typeof req & { advertisementUser: { id: string } }).advertisementUser.id;
      const connection = await getYoutubeConnection(userId);
      return res.json({ ...connection, configured: YOUTUBE_PROMOTIONS_ENABLED && isYoutubeOAuthConfigured() });
    } catch (error) {
      console.error('Failed to fetch YouTube OAuth connection:', error);
      return res.status(500).json({ message: 'Unable to check YouTube connection' });
    }
  });

  app.post('/api/advertisements/youtube/oauth/start', authenticateAdvertisementUser, async (req, res) => {
    if (!YOUTUBE_PROMOTIONS_ENABLED) {
      return res.status(503).json({ message: 'YouTube promotions are temporarily paused' });
    }
    try {
      const userId = (req as typeof req & { advertisementUser: { id: string } }).advertisementUser.id;
      const authorizationUrl = await beginYoutubeOAuth(userId);
      return res.json({ authorizationUrl });
    } catch (error) {
      const status = error instanceof YoutubeOAuthError ? error.status : 500;
      if (status >= 500) console.error('Failed to start YouTube OAuth:', error);
      return res.status(status).json({
        message: error instanceof Error ? error.message : 'Unable to start YouTube sign-in',
      });
    }
  });

  app.all('/api/advertisements/youtube/oauth/callback', async (req, res) => {
    if (!['GET', 'POST'].includes(req.method)) return res.status(405).send('Method not allowed');
    const callbackParams = req.method === 'POST' ? req.body : req.query;
    const state = String(callbackParams.state || '');
    const code = String(callbackParams.code || '');
    try {
      if (!YOUTUBE_PROMOTIONS_ENABLED) {
        await discardYoutubeOAuthState(state);
        return res.redirect(302, getYoutubeOAuthReturnUrl('error'));
      }
      if (callbackParams.error) {
        await discardYoutubeOAuthState(state);
        return res.redirect(302, getYoutubeOAuthReturnUrl('denied'));
      }
      await completeYoutubeOAuth(state, code);
      return res.redirect(302, getYoutubeOAuthReturnUrl('connected'));
    } catch (error) {
      console.error('YouTube OAuth callback failed:', error);
      try {
        return res.redirect(302, getYoutubeOAuthReturnUrl('error'));
      } catch (redirectError) {
        console.error('Failed to build YouTube OAuth return URL:', redirectError);
        return res.status(500).send('YouTube sign-in could not be completed. Return to B4U and try again.');
      }
    }
  });

  app.delete('/api/advertisements/youtube/oauth/disconnect', authenticateAdvertisementUser, async (req, res) => {
    try {
      const userId = (req as typeof req & { advertisementUser: { id: string } }).advertisementUser.id;
      await disconnectYoutubeAccount(userId);
      return res.json({ connected: false });
    } catch (error) {
      const status = error instanceof YoutubeOAuthError ? error.status : 500;
      if (status >= 500) console.error('Failed to disconnect YouTube account:', error);
      return res.status(status).json({
        message: error instanceof Error ? error.message : 'Unable to disconnect YouTube',
      });
    }
  });

  app.post('/api/advertisements/:id/youtube-subscribe', authenticateAdvertisementUser, async (req, res) => {
    if (!YOUTUBE_PROMOTIONS_ENABLED) {
      return res.status(503).json({ message: 'YouTube promotions are temporarily paused' });
    }
    try {
      const userId = (req as typeof req & { advertisementUser: { id: string } }).advertisementUser.id;
      return res.json(await subscribeYoutubeUserToAdvertisement(userId, req.params.id));
    } catch (error) {
      const status = error instanceof YoutubeOAuthError ? error.status : 500;
      if (status >= 500) console.error('Failed to create YouTube subscription:', error);
      return res.status(status).json({
        message: error instanceof Error ? error.message : 'Unable to subscribe on YouTube',
      });
    }
  });

  app.get('/api/advertisements', async (req, res) => {
    if (req.headers.authorization || req.headers.cookie) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    } else {
      res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
    }
    try {
      await ensureAdvertisementSchema();
      const result = await pool.query(`
        SELECT
          ad.id, ad.user_id AS "advertiserUserId", ad.platform, ad.title, ad.video_url AS "videoUrl",
          CASE WHEN LOWER(owner.username) = 'b4uesports' AND LOWER(ad.platform) = 'youtube'
            THEN COALESCE(NULLIF(ad.social_username, ''), '@b4uesports')
            ELSE ad.social_username END AS "socialUsername",
          CASE WHEN LOWER(owner.username) = 'b4uesports' AND LOWER(ad.platform) = 'youtube'
            THEN COALESCE(NULLIF(ad.profile_url, ''), 'https://www.youtube.com/@b4uesports')
            ELSE ad.profile_url END AS "profileUrl",
          LEFT(COALESCE(ad.description, ''), 500) AS description,
          LENGTH(COALESCE(ad.description, '')) > 500 AS "descriptionTruncated",
          owner.username, ad.created_at AS "createdAt",
          (SELECT COUNT(*)::int FROM user_advertisement_interactions i
           WHERE i.advertisement_id = ad.id AND i.interaction_type = 'view') AS "viewCount",
          (SELECT COUNT(*)::int FROM user_advertisement_interactions i
           WHERE i.advertisement_id = ad.id AND i.interaction_type = 'like') AS "likeCount",
          (SELECT COUNT(*)::int FROM user_advertiser_follows f
           WHERE f.advertiser_user_id = ad.user_id) AS "followerCount"
        FROM user_advertisements ad
        JOIN app_users owner ON owner.id = ad.user_id
        WHERE ad.status = 'approved'
          AND ($1::boolean OR LOWER(ad.platform) <> 'youtube')
        ORDER BY ad.reviewed_at DESC NULLS LAST, ad.created_at DESC
        LIMIT 20
      `, [YOUTUBE_PROMOTIONS_ENABLED]);
      return res.json(result.rows);
    } catch (error) {
      console.error('Failed to fetch public advertisements:', error);
      return res.status(500).json({ message: 'Unable to load sponsored videos' });
    }
  });

  app.get('/api/advertisements/:id/description', async (req, res) => {
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
    try {
      await ensureAdvertisementSchema();
      const result = await pool.query(`
        SELECT description
        FROM user_advertisements
        WHERE id = $1 AND status = 'approved'
          AND ($2::boolean OR LOWER(platform) <> 'youtube')
        LIMIT 1
      `, [req.params.id, YOUTUBE_PROMOTIONS_ENABLED]);
      if (!result.rows[0]) return res.status(404).json({ message: 'Promotion not found' });
      return res.json({ description: result.rows[0].description || '' });
    } catch (error) {
      console.error('Failed to fetch public advertisement description:', error);
      return res.status(500).json({ message: 'Unable to load promotion description' });
    }
  });

  app.get('/api/advertisements/follow-status', authenticateAdvertisementUser, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    try {
      const userId = (req as typeof req & { advertisementUser: { id: string } }).advertisementUser.id;
      await ensureAdvertisementSchema();
      const result = await pool.query(`
        SELECT ad.id AS "advertisementId",
               EXISTS (
                 SELECT 1 FROM user_advertiser_follows f
                 WHERE f.advertiser_user_id = ad.user_id AND f.follower_user_id = $1
               ) AS followed
        FROM user_advertisements ad
        WHERE ad.status = 'approved'
          AND ($2::boolean OR LOWER(ad.platform) <> 'youtube')
        ORDER BY ad.reviewed_at DESC NULLS LAST, ad.created_at DESC
        LIMIT 20
      `, [userId, YOUTUBE_PROMOTIONS_ENABLED]);
      return res.json(result.rows);
    } catch (error) {
      console.error('Failed to fetch advertisement follow status:', error);
      return res.status(500).json({ message: 'Unable to load promotion follow status' });
    }
  });

  app.get('/api/user/advertisements', authenticateAdvertisementUser, async (req, res) => {
    try {
      if (!(req as any).advertisementUser.isProfileVerified) {
        return res.status(403).json({ message: 'Complete and verify your profile to access advertising' });
      }
      await ensureAdvertisementSchema();
      const result = await pool.query(`
        SELECT
          ad.id, ad.platform, ad.title, ad.video_url AS "videoUrl",
          CASE WHEN LOWER(owner.username) = 'b4uesports' AND LOWER(ad.platform) = 'youtube'
            THEN COALESCE(NULLIF(ad.social_username, ''), '@b4uesports')
            ELSE ad.social_username END AS "socialUsername",
          CASE WHEN LOWER(owner.username) = 'b4uesports' AND LOWER(ad.platform) = 'youtube'
            THEN COALESCE(NULLIF(ad.profile_url, ''), 'https://www.youtube.com/@b4uesports')
            ELSE ad.profile_url END AS "profileUrl",
          ad.description, ad.status, ad.moderation_note AS "moderationNote",
          ad.created_at AS "createdAt",
          (SELECT COUNT(*)::int FROM user_advertisement_interactions i
           WHERE i.advertisement_id = ad.id AND i.interaction_type = 'view') AS "viewCount",
          (SELECT COUNT(*)::int FROM user_advertisement_interactions i
           WHERE i.advertisement_id = ad.id AND i.interaction_type = 'like') AS "likeCount"
          ,(SELECT COUNT(*)::int FROM user_advertiser_follows f
            WHERE f.advertiser_user_id = ad.user_id) AS "followerCount"
        FROM user_advertisements ad
        JOIN app_users owner ON owner.id = ad.user_id
        WHERE ad.user_id = $1
          AND ($2::boolean OR LOWER(ad.platform) <> 'youtube')
        ORDER BY ad.created_at DESC
        LIMIT 50
      `, [(req as any).advertisementUser.id, YOUTUBE_PROMOTIONS_ENABLED]);
      return res.json(result.rows);
    } catch (error) {
      console.error('Failed to fetch user advertisements:', error);
      return res.status(500).json({ message: 'Unable to load your promotions' });
    }
  });

  app.post('/api/advertisements/:id/follow', authenticateAdvertisementUser, async (req, res) => {
    const client = await pool.connect();
    try {
      await ensureAdvertisementSchema();
      await client.query('BEGIN');
      const advertisement = await client.query(
        `SELECT user_id FROM user_advertisements WHERE id = $1 AND status = 'approved' FOR UPDATE`,
        [req.params.id]
      );
      if (!advertisement.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ message: 'Promotion not found' });
      }

      const advertiserUserId = String(advertisement.rows[0].user_id);
      const followerUserId = String((req as any).advertisementUser.id);
      if (advertiserUserId === followerUserId) {
        await client.query('ROLLBACK');
        return res.status(403).json({ message: 'You cannot follow your own promotion' });
      }

      const existing = await client.query(
        `SELECT id FROM user_advertiser_follows
         WHERE advertiser_user_id = $1 AND follower_user_id = $2`,
        [advertiserUserId, followerUserId]
      );
      const followed = existing.rowCount === 0;
      if (followed) {
        await client.query(
          `INSERT INTO user_advertiser_follows (advertiser_user_id, follower_user_id)
           VALUES ($1, $2)
           ON CONFLICT (advertiser_user_id, follower_user_id) DO NOTHING`,
          [advertiserUserId, followerUserId]
        );
      } else {
        await client.query(
          `DELETE FROM user_advertiser_follows
           WHERE advertiser_user_id = $1 AND follower_user_id = $2`,
          [advertiserUserId, followerUserId]
        );
      }
      await client.query('COMMIT');

      const count = await pool.query(
        `SELECT COUNT(*)::int AS count FROM user_advertiser_follows WHERE advertiser_user_id = $1`,
        [advertiserUserId]
      );
      return res.json({ followed, followerCount: count.rows[0].count });
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => console.error('Failed to rollback advertisement follow:', rollbackError));
      console.error('Failed to update advertisement follow:', error);
      return res.status(500).json({ message: 'Unable to update advertiser follow' });
    } finally {
      client.release();
    }
  });

  app.post('/api/advertisements/:id/view', authenticateAdvertisementUser, async (req, res) => {
    try {
      await ensureAdvertisementSchema();
      const promotion = await pool.query(
        `SELECT platform FROM user_advertisements WHERE id = $1 AND status = 'approved' LIMIT 1`,
        [req.params.id]
      );
      if (!promotion.rowCount) return res.status(404).json({ message: 'Promotion not found' });
      if (!YOUTUBE_PROMOTIONS_ENABLED && String(promotion.rows[0].platform).toLowerCase() === 'youtube') {
        return res.status(503).json({ message: 'YouTube promotions are temporarily paused' });
      }
      const result = await pool.query(
        `INSERT INTO user_advertisement_interactions (advertisement_id, user_id, interaction_type)
         SELECT ad.id, $2, 'view'
         FROM user_advertisements ad
         WHERE ad.id = $1 AND ad.status = 'approved' AND ad.user_id <> $2
         ON CONFLICT (advertisement_id, user_id, interaction_type) DO NOTHING
         RETURNING advertisement_id`,
        [req.params.id, (req as any).advertisementUser.id]
      );
      if (!result.rowCount) {
        const exists = await pool.query(`SELECT id FROM user_advertisements WHERE id = $1 AND status = 'approved'`, [req.params.id]);
        if (!exists.rowCount) return res.status(404).json({ message: 'Promotion not found' });
      }
      const count = await pool.query(
        `SELECT COUNT(*)::int AS count FROM user_advertisement_interactions
         WHERE advertisement_id = $1 AND interaction_type = 'view'`,
        [req.params.id]
      );
      return res.json({ recorded: Boolean(result.rowCount), viewCount: count.rows[0].count });
    } catch (error) {
      console.error('Failed to record advertisement view:', error);
      return res.status(500).json({ message: 'Unable to record video view' });
    }
  });

  app.post('/api/advertisements/:id/like', authenticateAdvertisementUser, async (req, res) => {
    const client = await pool.connect();
    try {
      await ensureAdvertisementSchema();
      await client.query('BEGIN');
      const ad = await client.query(
        `SELECT id, user_id, platform FROM user_advertisements WHERE id = $1 AND status = 'approved' FOR UPDATE`,
        [req.params.id]
      );
      if (!ad.rows[0] || ad.rows[0].user_id === (req as any).advertisementUser.id) {
        await client.query('ROLLBACK');
        return res.status(404).json({ message: 'Promotion not found' });
      }
      if (!YOUTUBE_PROMOTIONS_ENABLED && String(ad.rows[0].platform).toLowerCase() === 'youtube') {
        await client.query('ROLLBACK');
        return res.status(503).json({ message: 'YouTube promotions are temporarily paused' });
      }

      const existing = await client.query(
        `SELECT id FROM user_advertisement_interactions
         WHERE advertisement_id = $1 AND user_id = $2 AND interaction_type = 'like'`,
        [req.params.id, (req as any).advertisementUser.id]
      );
      const liked = !existing.rowCount;
      if (liked) {
        await client.query(
          `INSERT INTO user_advertisement_interactions (advertisement_id, user_id, interaction_type)
           VALUES ($1, $2, 'like')`,
          [req.params.id, (req as any).advertisementUser.id]
        );
      } else {
        await client.query(`DELETE FROM user_advertisement_interactions WHERE id = $1`, [existing.rows[0].id]);
      }
      const count = await client.query(
        `SELECT COUNT(*)::int AS count FROM user_advertisement_interactions
         WHERE advertisement_id = $1 AND interaction_type = 'like'`,
        [req.params.id]
      );
      await client.query('COMMIT');
      return res.json({ liked, likeCount: count.rows[0].count });
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError) => console.error('Failed to rollback advertisement like:', rollbackError));
      console.error('Failed to update advertisement like:', error);
      return res.status(500).json({ message: 'Unable to update promotion like' });
    } finally {
      client.release();
    }
  });

  app.get('/api/admin/advertisements', authenticateAdmin, async (_req, res) => {
    try {
      await ensureAdvertisementSchema();
      const result = await pool.query(`
        SELECT
          ad.id, ad.user_id AS "userId", ad.payment_id AS "paymentId",
          ad.platform, ad.title, ad.video_url AS "videoUrl",
          ad.social_username AS "socialUsername", ad.profile_url AS "profileUrl", ad.description,
          ad.status, ad.created_at AS "createdAt", owner.username, owner.email,
          (SELECT COUNT(*)::int FROM user_advertisement_interactions i
           WHERE i.advertisement_id = ad.id AND i.interaction_type = 'view') AS "viewCount",
          (SELECT COUNT(*)::int FROM user_advertisement_interactions i
           WHERE i.advertisement_id = ad.id AND i.interaction_type = 'like') AS "likeCount"
        FROM user_advertisements ad
        JOIN app_users owner ON owner.id = ad.user_id
        WHERE ad.status = 'pending_review'
        ORDER BY ad.created_at ASC
      `);
      return res.json(result.rows);
    } catch (error) {
      console.error('Failed to fetch advertisements for review:', error);
      return res.status(500).json({ message: 'Unable to load promotions for review' });
    }
  });

  app.patch('/api/admin/advertisements/:id', authenticateAdmin, async (req, res) => {
    try {
      const status = String(req.body?.status || '');
      const moderationNote = String(req.body?.moderationNote || '').trim().slice(0, 300);
      if (!['approved', 'rejected'].includes(status)) {
        return res.status(400).json({ message: 'Status must be approved or rejected' });
      }
      if (status === 'rejected' && !moderationNote) {
        return res.status(400).json({ message: 'A reason is required when rejecting a promotion' });
      }
      await ensureAdvertisementSchema();
      const result = await pool.query(
        `UPDATE user_advertisements
         SET status = $1, moderation_note = $2, reviewed_at = NOW(), updated_at = NOW()
         WHERE id = $3 AND status = 'pending_review'
         RETURNING id, status`,
        [status, status === 'rejected' ? moderationNote : null, req.params.id]
      );
      if (result.rowCount === 0) return res.status(404).json({ message: 'Pending promotion not found' });
      return res.json({ success: true, advertisement: result.rows[0] });
    } catch (error) {
      console.error('Failed to moderate advertisement:', error);
      return res.status(500).json({ message: 'Unable to update promotion review status' });
    }
  });

  // Pi Network Authentication - MAINNET (with wallet_address scope)
  app.post('/api/auth/pi', async (req, res) => {
    try {
      const { accessToken, referralCode } = req.body;
      if (!accessToken) {
        return res.status(400).json({ message: 'Access token required' });
      }

      // Log the authentication attempt
      console.log('🔐 Pi authentication attempt (MAINNET):', accessToken ? 'PROVIDED' : 'MISSING');
      
      const piUser = await piNetworkService.verifyAccessToken(accessToken);
      if (!piUser) {
        console.log('❌ Pi Network token verification failed');
        return res.status(401).json({ message: 'Invalid Pi Network token' });
      }

      console.log('✅ Pi Network user verified:', piUser.uid, 'Username:', piUser.username);
      
      // Check if user exists, if not create new user
      let user = await storage.getUserByPiUID(piUser.uid);
      console.log('User lookup result:', user ? 'FOUND' : 'NOT FOUND');
      
      if (!user) {
        console.log('🆕 Creating new user for Pi UID:', piUser.uid);
        // Create minimal user profile with real Pi Network data
        const newUser = {
          piUID: piUser.uid,
          username: piUser.username, // Use real Pi Network username
          email: '',
          phone: '',
          country: 'Bhutan',
          language: 'en',
          walletAddress: '', // Wallet address will be set after their first purchase
          // Add referral information if provided
          referredBy: referralCode || undefined
        };
        
        try {
          user = await storage.createUser(newUser);
          console.log('✅ New user created:', user.id);
          
          // If the user was referred, reward the referrer
          if (referralCode && user.id) {
            try {
              await storage.rewardReferrer(user.id);
              console.log('Referral reward processed for new user:', user.id);
            } catch (rewardError) {
              console.error('Error processing referral reward:', rewardError);
            }
          }
        } catch (createError) {
          console.error('Error creating user:', createError);
          // If we can't create a user due to database issues, return an error
          return res.status(500).json({ 
            message: 'Failed to create user due to database issues', 
            error: createError instanceof Error ? createError.message : 'Unknown error'
          });
        }
      } else {
        console.log('👤 Existing user found:', user.id);
        
        // Update username if it has changed
        if (user.username !== piUser.username) {
          try {
            const updatedUser = await storage.updateUser(user.id, { username: piUser.username });
            if (updatedUser) {
              user = updatedUser;
              console.log('✅ User username updated:', user.id, piUser.username);
            }
          } catch (updateError) {
            console.error('Error updating user username:', updateError);
          }
        }
      }

      // Ensure we have a user before proceeding
      if (!user) {
        return res.status(500).json({ message: 'Failed to retrieve or create user' });
      }

      // Auto-link user wallet address using granted wallet_address scope from Pi Network
      try {
        if (!user.walletAddress) {
          const walletAddr = await piNetworkService.getUserWalletAddress(accessToken);
          if (walletAddr) {
            console.log('✅ Auto-linking Pioneer wallet address from Pi Network authentication:', walletAddr);
            const updated = await storage.updateUser(user.id, { 
              walletAddress: walletAddr,
              walletVerifiedAt: new Date(),
            });
            if (updated) user = updated;
          }
        }
      } catch (walletErr: any) {
        console.warn('Could not auto-link wallet address during login:', walletErr?.message);
      }

      // Generate JWT token for session with real user data
      const tokenPayload = {
        userId: user.id,
        piUID: piUser.uid,
        username: piUser.username,
        walletAddress: user.walletAddress || '',
      };
      const isAdmin = isOwnerPayload(tokenPayload);
      const token = jwt.sign({ ...tokenPayload, isAdmin }, JWT_SECRET, { expiresIn: '7d', algorithm: 'HS256' });

      // Update last login timestamp
      try {
        await storage.updateUserLastLogin(user.id);
        console.log('✅ User last login updated:', user.id);
      } catch (loginError) {
        console.error('Error updating user last login:', loginError);
        // Don't fail the authentication if we can't update the timestamp
      }

      res.json({
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          phone: user.phone,
          country: user.country,
          language: user.language,
          gameAccounts: user.gameAccounts,
          walletAddress: user.walletAddress,
          referralCode: user.referralCode,
          piUID: piUser.uid,
          isAdmin,
        },
        token,
      });
    } catch (error) {
      console.error('❌ Pi authentication error:', error);
      // Provide more detailed error information
      if (error instanceof Error) {
        res.status(500).json({ 
          message: 'Authentication failed', 
          error: error.message,
          stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
      } else {
        res.status(500).json({ 
          message: 'Authentication failed', 
          error: 'Unknown error occurred'
        });
      }
    }
  });

  // Admin Authentication
  app.post('/api/admin/login', async (req, res) => {
    try {
      const { username, password } = req.body;
      if (!username || !password) {
        return res.status(400).json({ message: 'Username and password required' });
      }

      const admin = await storage.getAdminByUsername(username);
      if (!admin || !admin.isActive) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }

      const isValidPassword = await bcrypt.compare(password, admin.password);
      if (!isValidPassword) {
        return res.status(401).json({ message: 'Invalid credentials' });
      }

      await storage.updateAdminLastLogin(admin.id);

      const token = jwt.sign({ adminId: admin.id, username: admin.username }, JWT_SECRET, { expiresIn: '8h', algorithm: 'HS256' });

      res.json({
        admin: {
          id: admin.id,
          username: admin.username,
          email: admin.email,
          role: admin.role,
        },
        token,
      });
    } catch (error) {
      console.error('Admin login error:', error);
      res.status(500).json({ message: 'Login failed' });
    }
  });

  // Register new token system routes


  // Health check endpoint for monitoring email functionality
  app.get('/api/monitoring/email-health', async (req, res) => {
    try {
      // Test logging
      VercelLogger.logEvent('EMAIL_HEALTH_CHECK', { 
        status: 'running', 
        timestamp: new Date().toISOString() 
      });
      
      // Return success response
      res.json({
        status: 'success',
        message: 'Email health check endpoint is working',
        timestamp: new Date().toISOString()
      });
    } catch (error) {
      VercelLogger.logError('EMAIL_HEALTH_CHECK_FAILED', error, {
        endpoint: '/api/monitoring/email-health'
      });
      res.status(500).json({ 
        status: 'error', 
        message: 'Email health check failed',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  });

  // Get current Pi price
  app.get('/api/pi-price', async (req, res) => {
    res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');
    try {
      console.log('Pi Price endpoint: Fetching current price');
      
      const price = await pricingService.getCurrentPiPrice();
      const lastPrice = pricingService.getLastPrice();
      
      const response = {
        price,
        lastUpdated: lastPrice?.lastUpdated || new Date(),
      };
      
      console.log('Pi Price endpoint: Returning price', response);
      res.json(response);
    } catch (error) {
      console.error('Pi price fetch error:', error);
      res.status(500).json({ message: 'Failed to fetch Pi price' });
    }
  });

  // Get packages with Pi pricing
  app.get('/api/packages', async (req, res) => {
    try {
      console.log('Packages endpoint: Fetching packages with Pi pricing');
      
      const normalizeGameName = (gameName: string) => 
        gameName?.trim().toUpperCase().replace(/\s+/g, '_').replace(/[^A-Z0-9_]/g, '') || '';
      const normalizePackageName = (packageName: string) =>
        packageName?.trim().toLowerCase().replace(/\s+/g, ' ') || '';
      const isPubgGame = (gameName: string) => {
        const normalized = normalizeGameName(gameName);
        return normalized.includes('PUBG') && !normalized.includes('KR');
      };
      
      let packages = await storage.getActivePackages();
      console.log('Packages endpoint: Found', packages.length, 'active packages');

      if (packages.length === 0) {
        console.log('Packages endpoint: No active packages found; seeding default package catalog');
        const existingPackages = await storage.getPackages();
        const existingByIdentity = new Map(existingPackages.map((pkg: any) => [`${pkg.game}::${pkg.name}`, pkg]));
        const packageDefinitions = [
          { game: 'PUBG', name: 'PUBG Tournament Entry', inGameAmount: 0, usdtValue: '5.0000', image: '', isActive: false },
          { game: 'PUBG', name: '60 UC', inGameAmount: 60, usdtValue: '1.5000', image: '', isActive: true },
          { game: 'PUBG', name: '325 UC', inGameAmount: 325, usdtValue: '6.5000', image: '', isActive: true },
          { game: 'PUBG', name: '660 UC', inGameAmount: 660, usdtValue: '12.0000', image: '', isActive: true },
          { game: 'PUBG', name: '1800 UC', inGameAmount: 1800, usdtValue: '25.0000', image: '', isActive: true },
          { game: 'PUBG', name: '3850 UC', inGameAmount: 3850, usdtValue: '49.0000', image: '', isActive: true },
          { game: 'PUBG', name: '8100 UC', inGameAmount: 8100, usdtValue: '96.0000', image: '', isActive: true },
          { game: 'PUBG', name: '16200 UC', inGameAmount: 16200, usdtValue: '186.0000', image: '', isActive: true },
          { game: 'PUBG', name: '24300 UC', inGameAmount: 24300, usdtValue: '278.0000', image: '', isActive: true },
          { game: 'PUBG', name: '32400 UC', inGameAmount: 32400, usdtValue: '369.0000', image: '', isActive: true },
          { game: 'PUBG', name: '40500 UC', inGameAmount: 40500, usdtValue: '459.0000', image: '', isActive: true },
          { game: 'MLBB', name: '56 Diamonds', inGameAmount: 56, usdtValue: '3.0000', image: '', isActive: true },
          { game: 'MLBB', name: '278 Diamonds', inGameAmount: 278, usdtValue: '6.0000', image: '', isActive: true },
          { game: 'MLBB', name: '571 Diamonds', inGameAmount: 571, usdtValue: '11.0000', image: '', isActive: true },
          { game: 'MLBB', name: '1783 Diamonds', inGameAmount: 1783, usdtValue: '33.0000', image: '', isActive: true },
          { game: 'MLBB', name: '3005 Diamonds', inGameAmount: 3005, usdtValue: '52.0000', image: '', isActive: true },
          { game: 'MLBB', name: '6012 Diamonds', inGameAmount: 6012, usdtValue: '99.0000', image: '', isActive: true },
          { game: 'MLBB', name: '12000 Diamonds', inGameAmount: 12000, usdtValue: '200.0000', image: '', isActive: true },
          { game: 'COC', name: 'Gold Pass', inGameAmount: 1, usdtValue: '9.0000', image: '', isActive: true },
          { game: 'ROBUX', name: '40 Robux', inGameAmount: 40, usdtValue: '1.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
          { game: 'ROBUX', name: '80 Robux', inGameAmount: 80, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
          { game: 'NEWSTATE', name: '300 NC', inGameAmount: 300, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
          { game: 'FREEFIRE', name: '110 Diamonds', inGameAmount: 110, usdtValue: '2.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
          { game: 'TIKTOK_COINS', name: '70 Coins', inGameAmount: 70, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
          { game: 'TIKTOK_FOLLOWERS', name: '100 Followers', inGameAmount: 100, usdtValue: '2.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
          { game: 'TIKTOK_VIEWS', name: '30000 Views', inGameAmount: 30000, usdtValue: '55.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true },
          { game: 'TIKTOK_VIEWS', name: '50000 Views', inGameAmount: 50000, usdtValue: '85.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true },
          { game: 'TIKTOK_VIEWS', name: '100000 Views', inGameAmount: 100000, usdtValue: '200.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true },
          { game: 'YOUTUBE_SUBS', name: '100 Subscribers', inGameAmount: 100, usdtValue: '6.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true },
          { game: 'YOUTUBE_WATCHTIME', name: '2000 WT', inGameAmount: 2000, usdtValue: '38.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true },
          { game: 'YOUTUBE_WATCHTIME', name: '4000 WT', inGameAmount: 4000, usdtValue: '69.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true },
          { game: 'FACEBOOK', name: '500 Likes + Followers', inGameAmount: 500, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png', isActive: true },
          { game: 'INSTAGRAM', name: '100 Followers', inGameAmount: 100, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
          { game: 'NETFLIX', name: '1 Month Subscription', inGameAmount: 1, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/netflix-logo.png', isActive: true },
          { game: 'CANVA', name: 'Lifetime Pro Subscription', inGameAmount: 1, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/canva.jpg', isActive: true },
          { game: 'PUBG_SUBSCRIPTION', name: 'PUBG Weekly Tournament Pass', inGameAmount: 1, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp', isActive: true },
          { game: 'PUBG_SUBSCRIPTION', name: 'PUBG Monthly Tournament Pass', inGameAmount: 1, usdtValue: '15.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp', isActive: true },
        ];
        for (const pkg of packageDefinitions) {
          const existingPackage = existingByIdentity.get(`${pkg.game}::${pkg.name}`);
          if (!existingPackage) {
            await storage.createPackage(pkg);
          } else {
            if (pkg.game === 'PUBG_SUBSCRIPTION' && (!existingPackage.image || existingPackage.image.includes('pubg-weekly-pass') || existingPackage.image.includes('pubg-monthly-pass') || !existingPackage.image.includes('pubgmoblielogob4uesports.webp'))) {
              await storage.updatePackage(existingPackage.id, { image: pkg.image });
              console.log(`Updated PUBG subscription package image: ${pkg.image}`);
            }
            if (!existingPackage.isActive) {
              await storage.updatePackage(existingPackage.id, { isActive: true });
            }
          }
        }
        packages = await storage.getActivePackages();
        console.log('Packages endpoint: Active packages after seeding', packages.length);
      }
      
      // Ensure PUBG Tournament Entry package is deactivated from shop
      const allPackages = await storage.getPackages();
      const existingTournamentPackage = allPackages.find(pkg => isPubgGame(pkg.game) && normalizePackageName(pkg.name) === normalizePackageName('PUBG Tournament Entry'));
      if (existingTournamentPackage && existingTournamentPackage.isActive) {
        console.log('Packages endpoint: PUBG Tournament Entry is active. Deactivating it.');
        try {
          await storage.updatePackage(existingTournamentPackage.id, { isActive: false });
          packages = await storage.getActivePackages();
          console.log('Packages endpoint: Deactivated PUBG Tournament Entry package successfully.');
        } catch (updateError) {
          console.error('Packages endpoint: Failed to deactivate PUBG Tournament Entry package:', updateError);
        }
      }

      // Ensure PUBG subscription packages exist for weekly/monthly tournament access
      const existingWeeklySubscription = allPackages.find(pkg => normalizeGameName(pkg.game) === 'PUBG_SUBSCRIPTION' && normalizePackageName(pkg.name) === normalizePackageName('PUBG Weekly Tournament Pass'));
      const existingMonthlySubscription = allPackages.find(pkg => normalizeGameName(pkg.game) === 'PUBG_SUBSCRIPTION' && normalizePackageName(pkg.name) === normalizePackageName('PUBG Monthly Tournament Pass'));
      if (!existingWeeklySubscription || !existingMonthlySubscription) {
        console.log('Packages endpoint: Missing PUBG subscription packages. Creating missing packages now.');
        const missingPubgSubscriptions = [];
        if (!existingWeeklySubscription) {
          missingPubgSubscriptions.push({
            game: 'PUBG_SUBSCRIPTION',
            name: 'PUBG Weekly Tournament Pass',
            inGameAmount: 1,
            usdtValue: '10.0000', // Display USD estimate; checkout amount is fixed at 20 Pi
            image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp',
            isActive: true,
          });
        }
        if (!existingMonthlySubscription) {
          missingPubgSubscriptions.push({
            game: 'PUBG_SUBSCRIPTION',
            name: 'PUBG Monthly Tournament Pass',
            inGameAmount: 1,
            usdtValue: '15.0000', // Display USD estimate; checkout amount is fixed at 30 Pi
            image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp',
            isActive: true,
          });
        }
        try {
          for (const pkg of missingPubgSubscriptions) {
            await storage.createPackage(pkg);
            console.log(`Packages endpoint: Created subscription package ${pkg.name}`);
          }
          packages = await storage.getActivePackages();
        } catch (createError) {
          console.error('Packages endpoint: Failed to create PUBG subscription package(s):', createError);
        }
      }

      if (existingWeeklySubscription && (!existingWeeklySubscription.image || existingWeeklySubscription.image.includes('pubg-weekly-pass') || !existingWeeklySubscription.image.includes('pubgmoblielogob4uesports.webp'))) {
        await storage.updatePackage(existingWeeklySubscription.id, { image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp' });
      }
      if (existingMonthlySubscription && (!existingMonthlySubscription.image || existingMonthlySubscription.image.includes('pubg-monthly-pass') || !existingMonthlySubscription.image.includes('pubgmoblielogob4uesports.webp'))) {
        await storage.updatePackage(existingMonthlySubscription.id, { image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp' });
      }
      
      const tiktokCoinsCount = packages.filter(p => p.game === 'TIKTOK_COINS').length;
      const tiktokFollowersCount = packages.filter(p => p.game === 'TIKTOK_FOLLOWERS').length;
      const tiktokViewsCount = packages.filter(p => p.game === 'TIKTOK_VIEWS').length;
      console.log(`Packages endpoint: TikTok Coins=${tiktokCoinsCount}, TikTok Followers=${tiktokFollowersCount}, TikTok Views=${tiktokViewsCount}`);
      
      const currentPiPrice = await pricingService.getCurrentPiPrice();

      const packagesWithPiPricing = packages.map(pkg => {
        if (pkg.game === 'PUBG_SUBSCRIPTION') {
          return {
            ...pkg,
            image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp',
            piPrice: pkg.name?.toLowerCase().includes('monthly') ? 30 : 20,
            currentPiPrice,
          };
        }

        if (pkg.game === 'FACEBOOK' && (!pkg.image || pkg.image.includes('.avif'))) {
          pkg.image = 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png';
        }

        return {
          ...pkg,
          piPrice: pricingService.calculatePiAmount(parseFloat(pkg.usdtValue)),
          currentPiPrice,
        };
      });

      console.log('Packages endpoint: Returning', packagesWithPiPricing.length, 'packages');
      
      const filteredPackages = packagesWithPiPricing.filter(pkg => !pkg.name?.toLowerCase().includes('tournament entry'));
      res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
      res.status(200).json(filteredPackages);
    } catch (error) {
      console.error('Packages fetch error:', error);
      // Return empty array instead of error to prevent UI issues
      res.json([]);
    }
  });

  // Live player map presence; location access is opt-in and coordinates are rounded before storage.
  app.all('/api/user-presence', async (req, res) => {
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) {
      return res.status(405).json({ message: 'Method not allowed' });
    }

    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ message: 'Authentication required' });

    let userId: string;
    try {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as { userId?: string };
      if (!decoded.userId) return res.status(401).json({ message: 'Invalid user session' });
      userId = String(decoded.userId);
    } catch {
      return res.status(401).json({ message: 'Invalid user session' });
    }

    try {
      if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store, private');
        return res.json(await getLivePresenceSnapshot());
      }
      if (req.method === 'DELETE') {
        await removeLivePresence(userId);
        return res.json({ success: true });
      }

      const coordinates = normalizeApproximateCoordinates(req.body?.latitude, req.body?.longitude);
      if (!coordinates) {
        return res.status(400).json({ message: 'Valid latitude and longitude are required' });
      }
      await saveLivePresence(userId, coordinates);
      return res.json({ success: true });
    } catch (error) {
      console.error('Live user presence request failed:', error);
      return res.status(500).json({ message: 'Unable to update live map presence' });
    }
  });

  // Get user profile (updated to include tokens)
  app.get('/api/profile', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }

      // Validate JWT format before verification
      if (token.split('.').length !== 3) {
        return res.status(401).json({ message: 'Invalid token format' });
      }

      let decoded;
      try {
        // Explicitly specify the algorithm to prevent "invalid algorithm" errors
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        console.error('JWT verification error:', verifyError.message);
        console.error('Token header:', JSON.parse(Buffer.from(token.split('.')[0], 'base64').toString()));
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      
      const userId = decoded.userId;

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      res.json({
        ...user,
        piUID: decoded.piUID || user.piUID,
        isAdmin: isOwnerPayload(decoded),
      });
    } catch (error) {
      console.error('Profile fetch error:', error);
      res.status(500).json({ message: 'Failed to fetch profile' });
    }
  });

  // User profile update
  app.put('/api/profile', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        VercelLogger.logError('PROFILE_UPDATE_UNAUTHORIZED', new Error('No token provided'), {
          endpoint: '/api/profile'
        });
        return res.status(401).json({ message: 'No token provided' });
      }

      // Validate JWT format before verification
      if (token.split('.').length !== 3) {
        VercelLogger.logError('PROFILE_UPDATE_INVALID_TOKEN', new Error('Invalid token format'), {
          endpoint: '/api/profile'
        });
        return res.status(401).json({ message: 'Invalid token format' });
      }

      let decoded;
      try {
        // Explicitly specify the algorithm to prevent "invalid algorithm" errors
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        VercelLogger.logError('PROFILE_UPDATE_JWT_VERIFICATION_FAILED', verifyError, {
          endpoint: '/api/profile'
        });
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      
      const userId = decoded.userId;

      const updateData = req.body;
      
      VercelLogger.logProfileEvent('PROFILE_UPDATE_ATTEMPT', {
        userId,
        updateFields: Object.keys(updateData)
      });

      // Validate required fields
      if (updateData.email && !updateData.email.endsWith('@gmail.com')) {
        VercelLogger.logWarning('PROFILE_UPDATE_INVALID_EMAIL', 'Email must be a Gmail address', {
          userId,
          email: updateData.email
        });
        return res.status(400).json({ message: 'Email must be a Gmail address' });
      }

      // Check if required fields are provided to set profile as verified
      if (updateData.email && updateData.phone) {
        updateData.isProfileVerified = true;
        VercelLogger.logProfileEvent('PROFILE_VERIFICATION_ENABLED', {
          userId,
          reason: 'Email and phone provided in request'
        });
      } else {
        VercelLogger.logProfileEvent('PROFILE_VERIFICATION_NOT_ENABLED', {
          userId,
          emailProvided: !!updateData.email,
          phoneProvided: !!updateData.phone
        });
      }

      const updatedUser = await storage.updateUser(userId, updateData);
      if (!updatedUser) {
        VercelLogger.logError('PROFILE_UPDATE_USER_NOT_FOUND', new Error('User not found'), {
          userId
        });
        return res.status(404).json({ message: 'User not found' });
      }

      // Check if profile should be marked as verified
      // Profile is verified when both email and phone are provided (not empty strings)
      const shouldMarkAsVerified = updatedUser.email && updatedUser.phone && 
                                   updatedUser.email.trim() !== '' && updatedUser.phone.trim() !== '';
      
      // Update the verification status if needed
      if (shouldMarkAsVerified && !updatedUser.isProfileVerified) {
        try {
          const verifiedUser = await storage.updateUser(userId, { isProfileVerified: true });
          if (verifiedUser) {
            updatedUser.isProfileVerified = verifiedUser.isProfileVerified;
          }
          VercelLogger.logProfileEvent('PROFILE_VERIFICATION_ENABLED', {
            userId,
            reason: 'Both email and phone present in database'
          });
        } catch (verificationError) {
          console.error('Error updating profile verification status:', verificationError);
          VercelLogger.logError('PROFILE_VERIFICATION_UPDATE_FAILED', verificationError, {
            userId
          });
        }
      } else if (!shouldMarkAsVerified && updatedUser.isProfileVerified) {
        // In case somehow the profile was verified but now missing required fields
        try {
          const unverifiedUser = await storage.updateUser(userId, { isProfileVerified: false });
          if (unverifiedUser) {
            updatedUser.isProfileVerified = unverifiedUser.isProfileVerified;
          }
          VercelLogger.logProfileEvent('PROFILE_VERIFICATION_DISABLED', {
            userId,
            reason: 'Missing required fields'
          });
        } catch (verificationError) {
          console.error('Error updating profile verification status:', verificationError);
          VercelLogger.logError('PROFILE_VERIFICATION_UPDATE_FAILED', verificationError, {
            userId
          });
        }
      }

      // Send profile update email notification if user has an email address and profile is verified
      if (updatedUser.email && updatedUser.isProfileVerified) {
        console.log('DEBUG: Sending profile update email to', updatedUser.email);
        try {
          // Debug log to ensure this code is reached
          console.log('DEBUG: About to send profile update email for user:', userId, 'with email:', updatedUser.email);
          VercelLogger.logEmailEvent('PROFILE_UPDATE_EMAIL_ATTEMPT', {
            userId,
            recipient: updatedUser.email,
            isProfileVerified: updatedUser.isProfileVerified
          });
          
          // Fetch the complete user data to ensure all information is included in the email
          const completeUser = await storage.getUser(userId);
          console.log('DEBUG: Fetched complete user data for email:', completeUser ? 'SUCCESS' : 'FAILED');
          
          // Debug: Log what data is being sent to email
          if (completeUser) {
            console.log('DEBUG: Complete user data structure:', {
              hasGameAccounts: !!completeUser.gameAccounts,
              hasSocialAccounts: !!completeUser.socialAccounts,
              gameAccountsKeys: completeUser.gameAccounts ? Object.keys(completeUser.gameAccounts) : [],
              socialAccountsKeys: completeUser.socialAccounts ? Object.keys(completeUser.socialAccounts) : [],
              gameAccounts: JSON.stringify(completeUser.gameAccounts),
              socialAccounts: JSON.stringify(completeUser.socialAccounts)
            });
          }
          
          if (completeUser && completeUser.email) {
            const emailResult = await sendProfileUpdateEmail({
              to: completeUser.email,
              username: completeUser.username,
              profileData: completeUser
            });
            
            console.log('DEBUG: Email result:', emailResult); // true/false
            
            if (emailResult) {
              VercelLogger.logEmailEvent('PROFILE_UPDATE_EMAIL_SENT', {
                userId,
                recipient: completeUser.email
              });
              console.log('DEBUG: Profile update email sent successfully to', completeUser.email);
            } else {
              VercelLogger.logError('PROFILE_UPDATE_EMAIL_FAILED', new Error('Email sending returned false'), {
                userId,
                recipient: completeUser.email
              });
              console.log('DEBUG: Profile update email failed to send to', completeUser.email);
            }
          } else {
            console.log('DEBUG: No valid email address found for user, skipping email notification');
            VercelLogger.logWarning('PROFILE_UPDATE_EMAIL_SKIPPED', 'No valid email address found', {
              userId
            });
          }
        } catch (emailError: any) {
          console.error('ERROR: Email failed', emailError);
          VercelLogger.logError('PROFILE_UPDATE_EMAIL_EXCEPTION', emailError, {
            userId,
            recipient: updatedUser.email
          });
        }
      } else {
        console.log('DEBUG: Email not sent - either no email or profile not verified', {
          hasEmail: !!updatedUser.email,
          isVerified: !!updatedUser.isProfileVerified
        });
      }

      VercelLogger.logProfileEvent('PROFILE_UPDATE_SUCCESS', {
        userId
      });

      res.json(updatedUser);
    } catch (error: any) {
      VercelLogger.logError('PROFILE_UPDATE_EXCEPTION', error, {
        endpoint: '/api/profile'
      });
      res.status(500).json({ message: 'Profile update failed' });
    }
  });

  // Add tokens to user account
  app.post('/api/user/tokens/add', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided. Please log in again.' });
      }

      // Validate JWT format before verification
      if (token.split('.').length !== 3) {
        return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
      }

      let decoded;
      try {
        // Explicitly specify the algorithm to prevent "invalid algorithm" errors
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        console.error('JWT verification error:', verifyError.message);
        console.error('Token header:', JSON.parse(Buffer.from(token.split('.')[0], 'base64').toString()));
        return res.status(401).json({ message: 'Invalid token signature. Please log in again.' });
      }
      
      const userId = decoded.userId;

      const { amount, adId } = req.body;
      if (!amount || amount <= 0) {
        return res.status(400).json({ message: 'Invalid token amount. Amount must be a positive number.' });
      }

      // Ad verification is strictly required in production
      if (!adId || typeof adId !== 'string' || !adId.trim()) {
        return res.status(400).json({ message: 'Ad verification is required before rewarding tokens.' });
      }

      console.log('Add User Tokens endpoint: Verifying ad status for adId:', adId);
      
      try {
        // Verify the ad status with Pi Platform API
        const ad = await piNetworkService.verifyAdStatus(adId);
        
        if (!ad) {
          console.log('Add User Tokens endpoint: Ad not found or verification failed for adId:', adId);
          return res.status(404).json({ message: 'Ad not found or verification failed.' });
        }
        
        // According to Pi Platform documentation, we should only reward users
        // if mediator_ack_status for given ad is "granted"
        if (ad.mediator_ack_status !== 'granted') {
          console.log('Add User Tokens endpoint: Ad reward not granted for adId:', adId);
          return res.status(403).json({ message: 'Ad verification failed. Reward not granted.' });
        }
        
        console.log('Add User Tokens endpoint: Ad reward verified for adId:', adId);
      } catch (adError: any) {
        console.error('Add User Tokens endpoint: Ad verification failed:', adError.message);
        return res.status(500).json({ message: `Ad verification failed: ${adError.message}` });
      }

      const updatedUser = await storage.addUserTokens(userId, amount);
      if (!updatedUser) {
        return res.status(404).json({ message: 'User not found. Please log in again.' });
      }

      res.json({ 
        message: 'Tokens added successfully',
        tokens: updatedUser.tokens 
      });
    } catch (error) {
      console.error('Add tokens error:', error);
      const errorMessage = (error as Error).message || 'Unknown error occurred';
      res.status(500).json({ message: `Failed to add tokens: ${errorMessage}` });
    }
  });

  // Daily login reward claim endpoint
  app.post('/api/token/claim/daily', async (req, res) => {
    try {
      const authToken = req.headers.authorization?.replace('Bearer ', '');
      if (!authToken) {
        return res.status(401).json({ message: 'No token provided. Please log in again.' });
      }

      if (authToken.split('.').length !== 3) {
        return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
      }

      let decoded: any;
      try {
        decoded = jwt.verify(authToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        return res.status(401).json({ message: 'Invalid token signature. Please log in again.' });
      }

      const userId = decoded.userId;
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: 'User not found.' });
      }

      // 24-hour cooldown check
      const now = new Date();
      if (user.lastDailyClaimAt) {
        const lastClaim = new Date(user.lastDailyClaimAt);
        const hoursSinceClaim = (now.getTime() - lastClaim.getTime()) / (1000 * 60 * 60);
        if (hoursSinceClaim < 24) {
          const hoursLeft = Math.ceil(24 - hoursSinceClaim);
          const nextClaimAt = new Date(lastClaim.getTime() + 24 * 60 * 60 * 1000);
          return res.status(429).json({
            message: `Daily reward already claimed. Come back in ${hoursLeft} hour${hoursLeft !== 1 ? 's' : ''}.`,
            nextClaimAt: nextClaimAt.toISOString(),
            hoursLeft,
          });
        }
      }

      const DAILY_REWARD_TOKENS = 10;

      // Grant tokens via reward engine (writes to ledger + updates balance)
      await rewardEngine.grantTokens(userId, DAILY_REWARD_TOKENS, 'daily_login', 'Daily Login Reward');

      // Update lastDailyClaimAt timestamp
      await storage.updateUser(userId, { lastDailyClaimAt: now });

      // Return updated token balance
      const updatedUser = await storage.getUser(userId);

      // In-app notification for daily reward
      if (updatedUser?.piUID) {
        piNetworkService.sendInAppNotification({
          title: '🎁 Daily Reward Claimed!',
          body: `+${DAILY_REWARD_TOKENS} B4U Tokens added! Come back in 24 hours to collect your next daily bonus.`,
          user_uid: updatedUser.piUID,
          subroute: '/dashboard',
        }).catch(() => {});
      }

      res.json({
        message: `You claimed your daily reward of ${DAILY_REWARD_TOKENS} tokens!`,
        tokensAwarded: DAILY_REWARD_TOKENS,
        tokens: updatedUser?.tokens ?? 0,
        nextClaimAt: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
      });
    } catch (error) {
      console.error('Daily claim error:', error);
      res.status(500).json({ message: 'Failed to claim daily reward. Please try again.' });
    }
  });

  // Daily login reward status endpoint
  app.get('/api/token/claim/daily/status', async (req, res) => {
    try {
      const authToken = req.headers.authorization?.replace('Bearer ', '');
      if (!authToken || authToken.split('.').length !== 3) {
        return res.status(401).json({ message: 'Unauthorized' });
      }

      let decoded: any;
      try {
        decoded = jwt.verify(authToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch {
        return res.status(401).json({ message: 'Invalid token' });
      }

      const user = await storage.getUser(decoded.userId);
      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      const now = new Date();
      let canClaim = true;
      let hoursLeft = 0;
      let nextClaimAt: string | null = null;

      if (user.lastDailyClaimAt) {
        const lastClaim = new Date(user.lastDailyClaimAt);
        const hoursSinceClaim = (now.getTime() - lastClaim.getTime()) / (1000 * 60 * 60);
        if (hoursSinceClaim < 24) {
          canClaim = false;
          hoursLeft = Math.ceil(24 - hoursSinceClaim);
          nextClaimAt = new Date(lastClaim.getTime() + 24 * 60 * 60 * 1000).toISOString();
        }
      }

      res.json({
        canClaim,
        hoursLeft,
        nextClaimAt,
        lastClaimedAt: user.lastDailyClaimAt ? new Date(user.lastDailyClaimAt).toISOString() : null,
        dailyRewardAmount: 10,
      });
    } catch (error) {
      console.error('Daily claim status error:', error);
      res.status(500).json({ message: 'Failed to fetch claim status.' });
    }
  });

  app.get('/api/token/rewards', async (_req, res) => {
    res.json({
      tokenName: B4U_TOKEN_NAME,
      tokenSymbol: B4U_TOKEN_SYMBOL,
      conversion: {
        rate: `${B4U_TO_PI_RATE} ${B4U_TOKEN_SYMBOL} = 1 Pi`,
        note: `${B4U_TOKEN_SYMBOL} is an in-app reward token, not real Pi. Redemption burns app tokens and creates a Pi treasury payout request.`,
      },
      offers: TOKEN_REWARD_OFFERS,
    });
  });

  app.get('/api/token/balance', async (req, res) => {
    try {
      const authToken = req.headers.authorization?.replace('Bearer ', '');
      if (!authToken || authToken.split('.').length !== 3) {
        return res.status(401).json({ message: 'Unauthorized' });
      }

      const decoded = jwt.verify(authToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      const userId = decoded.userId;
      const [user] = await db.select({ tokens: users.tokens }).from(users).where(eq(users.id, userId)).limit(1);
      if (!user) return res.status(404).json({ message: 'User not found' });

      const [totals] = await db
        .select({
          earned: sql<number>`COALESCE(SUM(CASE WHEN ${tokenTransactions.amount} > 0 THEN ${tokenTransactions.amount} ELSE 0 END), 0)`,
          spent: sql<number>`COALESCE(SUM(CASE WHEN ${tokenTransactions.amount} < 0 THEN ABS(${tokenTransactions.amount}) ELSE 0 END), 0)`,
        })
        .from(tokenTransactions)
        .where(eq(tokenTransactions.userId, userId));
      const [locked] = await db
        .select({ locked: sql<number>`COALESCE(SUM(${redemptionRequests.b4utAmount}), 0)` })
        .from(redemptionRequests)
        .where(sql`${redemptionRequests.userId} = ${userId} AND ${redemptionRequests.status} IN ('pending', 'approved')`);
      const recentRewards = await db
        .select()
        .from(tokenTransactions)
        .where(eq(tokenTransactions.userId, userId))
        .orderBy(desc(tokenTransactions.createdAt))
        .limit(20);

      res.json({
        tokenName: B4U_TOKEN_NAME,
        tokenSymbol: B4U_TOKEN_SYMBOL,
        conversionRate: B4U_TO_PI_RATE,
        balance: {
          total: user.tokens || 0,
          locked: Number(locked?.locked || 0),
          earned: Number(totals?.earned || 0),
          spent: Number(totals?.spent || 0),
        },
        recentRewards: recentRewards.map((entry) => ({
          id: entry.id,
          eventType: entry.type,
          amount: entry.amount,
          source: entry.description || entry.type,
          createdAt: entry.createdAt,
        })),
        rewardSources: TOKEN_REWARD_OFFERS,
      });
    } catch (error: any) {
      res.status(500).json({ message: error.message || 'Failed to fetch token balance' });
    }
  });

  // Payment quote endpoint for real-time quantity, pricing, and quote tokens
  app.post('/api/payment/quote', async (req, res) => {
    try {
      const { paymentType = 'TOKEN_PURCHASE', packageId, couponCode, tournamentId, subscriptionType, quantity: rawQuantity } = req.body || {};
      const quantity = Math.max(1, parseInt(String(rawQuantity || 1), 10) || 1);
      const supportedTypes = ['TOKEN_PURCHASE', 'SUBSCRIPTION', 'TOURNAMENT_ENTRY', 'AD_PROMOTION'];
      if (!supportedTypes.includes(paymentType)) {
        return res.status(400).json({ message: 'Unsupported payment type' });
      }

      const currentPiPrice = await pricingService.getCurrentPiPrice();
      if (!Number.isFinite(currentPiPrice) || currentPiPrice <= 0) {
        return res.status(503).json({ message: 'Pi conversion rate is unavailable' });
      }

      let resolvedPackageId: string | null = null;
      let resolvedTournamentId: string | null = null;
      let usdAmount = 0;
      let piAmount = Number.NaN;

      if (paymentType === 'AD_PROMOTION') {
        piAmount = 2;
        usdAmount = Number((piAmount * currentPiPrice).toFixed(4));
      } else if (paymentType === 'TOKEN_PURCHASE' || paymentType === 'SUBSCRIPTION') {
        if (!packageId) return res.status(400).json({ message: 'Package ID required' });
        const pkg = await storage.getPackage(packageId);
        if (!pkg || !pkg.isActive) {
          return res.status(404).json({ message: 'Package is unavailable' });
        }

        const listedUsdAmount = Number(pkg.usdtValue);
        if (!Number.isFinite(listedUsdAmount) || listedUsdAmount <= 0) {
          return res.status(400).json({ message: 'Package price is invalid' });
        }
        resolvedPackageId = String(pkg.id);
        const activeQuantity = paymentType === 'SUBSCRIPTION' ? 1 : quantity;
        usdAmount = Number((listedUsdAmount * activeQuantity).toFixed(4));
        piAmount = pkg.name === '0.06 UC' ? (0.0001 * activeQuantity) : Number((usdAmount / currentPiPrice).toFixed(8));
      } else {
        if (!tournamentId) return res.status(400).json({ message: 'Tournament ID required' });
        const tournament = await storage.getTournament(tournamentId);
        if (!tournament) return res.status(404).json({ message: 'Tournament not found' });
        resolvedTournamentId = String(tournament.id);
        piAmount = Number(tournament.registrationFeePi);
        usdAmount = Number((piAmount * currentPiPrice).toFixed(4));
      }

      const quoteId = Math.random().toString(36).substring(2);
      const quoteToken = jwt.sign({
        purpose: 'pi-payment-quote',
        quoteId,
        paymentType,
        packageId: resolvedPackageId,
        tournamentId: resolvedTournamentId,
        couponCode: couponCode || null,
        subscriptionType: subscriptionType || null,
        quantity,
        piAmount,
        usdAmount,
        piPriceAtTime: currentPiPrice,
      }, JWT_SECRET, { expiresIn: '15m', algorithm: 'HS256' });

      return res.status(200).json({
        amount: piAmount,
        usdAmount,
        piPriceAtTime: currentPiPrice,
        quantity,
        quoteToken,
      });
    } catch (error: any) {
      console.error('Payment quote error in routes:', error);
      return res.status(500).json({ message: error.message || 'Unable to create payment quote' });
    }
  });

  // Payment creation endpoint - stores payment data before approval
  app.post('/api/payment/create', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }
      let decoded: any;
      try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch {
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      const authenticatedUserId = String(decoded?.userId || '');
      if (!authenticatedUserId) {
        return res.status(401).json({ message: 'Invalid user ID in token' });
      }

      const { paymentId, paymentData } = req.body;

      if (!paymentId) {
        return res.status(400).json({ message: 'Payment ID required' });
      }

      // paymentData should contain: userId, packageId (optional for tournaments), piAmount, usdAmount, piPriceAtTime, gameAccount, type
      const { userId, packageId, gameAccount, type, paymentType, tournamentId, quoteToken } = paymentData || {};
      const effectiveType = type || (paymentType === 'TOURNAMENT_ENTRY' ? 'tournament_entry' : undefined);
      const rawQuantity = paymentData?.quantity || paymentData?.metadata?.quantity || 1;
      const quantity = Math.max(1, parseInt(String(rawQuantity), 10) || 1);

      if (!userId) {
        return res.status(400).json({ message: 'User ID required' });
      }
      if (String(userId) !== authenticatedUserId) {
        return res.status(403).json({ message: 'Payment user does not match authenticated user' });
      }

      let verifiedQuote: any;
      try {
        verifiedQuote = jwt.verify(String(quoteToken || ''), JWT_SECRET, { algorithms: ['HS256'] });
      } catch {
        return res.status(400).json({ message: 'A valid, unexpired server payment quote is required' });
      }
      const normalizedQuoteType = paymentType || (effectiveType === 'tournament_entry' ? 'TOURNAMENT_ENTRY' : effectiveType === 'subscription' ? 'SUBSCRIPTION' : 'TOKEN_PURCHASE');
      const quoteMatchesRequest =
        verifiedQuote?.purpose === 'pi-payment-quote' &&
        verifiedQuote.paymentType === normalizedQuoteType &&
        String(verifiedQuote.packageId || '') === String(packageId || '') &&
        String(verifiedQuote.tournamentId || '') === String(tournamentId || paymentData?.metadata?.tournamentId || '') &&
        (!verifiedQuote.quantity || Number(verifiedQuote.quantity) === quantity);
      if (!quoteMatchesRequest) {
        return res.status(400).json({ message: 'Payment details do not match the server quote' });
      }

      const piAmount = Number(verifiedQuote.piAmount);
      const usdAmount = Number(verifiedQuote.usdAmount);
      const piPriceAtTime = Number(verifiedQuote.piPriceAtTime);
      if (!Number.isFinite(piAmount) || piAmount <= 0) {
        return res.status(400).json({ message: 'Invalid quoted Pi amount' });
      }

      // For tournament entries, packageId is optional
      if (effectiveType !== 'tournament_entry' && paymentType !== 'AD_PROMOTION' && !packageId) {
        return res.status(400).json({ message: 'Package ID required for non-tournament payments' });
      }

      if (paymentType === 'AD_PROMOTION') {
        const submittingUser = await storage.getUser(userId);
        const submission = validateAdvertisementSubmission(paymentData?.metadata?.adPromotion);
        if (!submittingUser?.isProfileVerified) {
          return res.status(403).json({ message: 'Complete and verify your profile before submitting promotions' });
        }
        if (!submission || Number(piAmount) !== 2 || paymentData?.metadata?.paymentType !== 'AD_PROMOTION') {
          return res.status(400).json({ message: 'Invalid promotion payment details' });
        }
      }

      const authUser = await storage.getUser(authenticatedUserId);
      const piPayment = await piNetworkService.getPayment(paymentId);
      if (!piPayment) {
        return res.status(404).json({ message: 'Payment not found on Pi Network' });
      }
      if (authUser?.piUID && piPayment.user_uid && piPayment.user_uid.trim() !== authUser.piUID.trim()) {
        return res.status(403).json({ message: 'Pi payment user does not match authenticated user' });
      }
      if (piPayment.direction && piPayment.direction !== 'user_to_app') {
        return res.status(400).json({ message: 'Pi payment direction is invalid' });
      }
      if (!Number.isFinite(Number(piPayment.amount)) || Math.abs(Number(piPayment.amount) - piAmount) > 0.0001) {
        return res.status(400).json({ message: 'Pi payment amount does not match the server quote' });
      }
      const expectedNetwork = process.env.PI_SANDBOX_MODE === 'true' ? 'Pi Testnet' : 'Pi Network';
      if (piPayment.network && String(piPayment.network).trim().toLowerCase() !== expectedNetwork.toLowerCase()) {
        return res.status(400).json({ message: `Pi payment network mismatch (expected ${expectedNetwork})` });
      }

      if (paymentType === 'SUBSCRIPTION' || effectiveType === 'subscription') {
        const client = await pool.connect();
        try {
          const activeSub = await client.query(
            `SELECT id FROM pi_subscriptions 
             WHERE user_id = $1 AND status = 'active' AND expires_at > NOW() LIMIT 1`,
            [userId]
          );
          if (activeSub.rows.length > 0) {
            return res.status(409).json({
              message: 'You already have an active PUBG tournament subscription. Duplicate subscriptions are not allowed until your current pass expires.'
            });
          }
        } finally {
          client.release();
        }
      }

      console.log('Creating payment record for paymentId:', paymentId, 'userId:', userId, 'packageId:', packageId, 'type:', effectiveType, 'paymentType:', paymentType, 'quantity:', quantity);

      // Check if transaction already exists
      let transaction = await storage.getTransactionByPaymentId(paymentId);

      if (!transaction) {
        // Create new transaction record with pending status
        const transactionData = {
          userId: userId,
          packageId: packageId || null, // Allow null for tournament entries
          paymentId: paymentId,
          piAmount: piAmount?.toString() || '0',
          usdAmount: usdAmount?.toString() || '0',
          piPriceAtTime: piPriceAtTime?.toString() || '0',
          status: 'pending',
          gameAccount: gameAccount || {},
          metadata: { paymentId, type: effectiveType || 'backend', quantity, ...(paymentData?.metadata || {}) },
          paymentType: paymentType || (effectiveType === 'tournament_entry' ? 'TOURNAMENT_ENTRY' : 'TOKEN_PURCHASE'),
          tournamentId: effectiveType === 'tournament_entry' ? (tournamentId || paymentData?.metadata?.tournamentId || null) : null,
        };

        console.log('Creating new transaction:', transactionData);
        transaction = await storage.createTransaction(transactionData);
        console.log('Transaction created with ID:', transaction.id);
      } else {
        console.log('Transaction already exists with ID:', transaction.id, 'status:', transaction.status);
      }

      res.json({ success: true, transactionId: transaction.id, paymentId });
    } catch (error) {
      console.error('Payment creation error:', error);
      res.status(500).json({ message: 'Payment creation failed', error: (error as Error).message });
    }
  });

  // Payment cancellation endpoint - marks payment as cancelled
  app.post('/api/payment/cancel', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }
      let decoded: any;
      try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch {
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      const authenticatedUserId = String(decoded?.userId || '');
      if (!authenticatedUserId) {
        return res.status(401).json({ message: 'Invalid user ID in token' });
      }

      const { paymentId } = req.body;
      
      if (!paymentId) {
        return res.status(400).json({ message: 'Payment ID required' });
      }

      console.log('Cancelling payment with paymentId:', paymentId);

      // Get transaction by payment ID
      const transaction = await storage.getTransactionByPaymentId(paymentId);
      
      if (!transaction) {
        return res.status(404).json({ message: 'Transaction not found' });
      }
      if (String(transaction.userId) !== authenticatedUserId) {
        return res.status(403).json({ message: 'Forbidden' });
      }
      if (transaction.status === 'completed') {
        return res.status(409).json({ message: 'A completed payment cannot be cancelled' });
      }

      // Update transaction status to cancelled
      console.log('Updating transaction', transaction.id, 'status to cancelled');
      await storage.updateTransaction(transaction.id, { 
        status: 'cancelled',
        failureReason: 'Payment cancelled by user'
      });

      console.log('Transaction cancelled with ID:', transaction.id);

      // Send cancellation email to the user
      try {
        const user = await storage.getUser(transaction.userId);
        let packageInfo = null;
        
        if (transaction.metadata?.type === 'tournament_entry') {
          packageInfo = {
            name: `Tournament Entry - ${transaction.metadata?.gameAccount?.tournament || 'PUBG Mobile Arena'}`,
            game: 'PUBG'
          };
        } else if (transaction.packageId) {
          packageInfo = await storage.getPackage(transaction.packageId);
        }

        if (user && user.email) {
          console.log('Attempting to send payment cancellation email to user:', user.email);
          const emailSent = await emailService.sendPaymentFailureNotification({
            to: user.email,
            username: user.username || "Customer",
            packageName: packageInfo?.name || "Purchase",
            piAmount: transaction.piAmount?.toString() || "0",
            failureReason: 'Payment cancelled by user',
            transactionId: transaction.id.toString(),
            paymentId: paymentId,
            isCancelled: true,
            game: packageInfo?.game || undefined
          });

          if (emailSent) {
            console.log('Cancellation email sent successfully to:', user.email);
            await storage.updateTransaction(transaction.id, { emailSent: true });
          } else {
            console.log('Failed to send cancellation email to:', user.email);
          }
        } else {
          console.log('Skipping cancellation email - user or email not found');
        }
      } catch (emailError) {
        console.error('Cancellation email sending failed:', emailError);
      }

      res.json({ success: true, transactionId: transaction.id, status: 'cancelled' });
    } catch (error) {
      console.error('Payment cancellation error:', error);
      res.status(500).json({ message: 'Payment cancellation failed', error: (error as Error).message });
    }
  });

  // Payment approval endpoint
  app.post('/api/payment/approve', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }
      let decoded: any;
      try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch {
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      const authenticatedUserId = String(decoded?.userId || '');
      if (!authenticatedUserId) {
        return res.status(401).json({ message: 'Invalid user ID in token' });
      }

      const { paymentId } = req.body;
      if (!paymentId) {
        return res.status(400).json({ message: 'Payment ID required' });
      }

      console.log('🔄 Starting payment approval for paymentId:', paymentId);

      // Get payment details from Pi Network
      console.log('📡 Fetching payment details from Pi Network...');
      const payment = await piNetworkService.getPayment(paymentId);
      if (!payment) {
        console.error('❌ Payment not found in Pi Network for paymentId:', paymentId);
        return res.status(404).json({ message: 'Payment not found' });
      }

      if (payment.direction && payment.direction !== 'user_to_app') {
        return res.status(400).json({ message: 'Invalid payment direction' });
      }
      if (String(payment.metadata?.userId || '') && String(payment.metadata?.userId) !== authenticatedUserId) {
        return res.status(403).json({ message: 'Forbidden' });
      }

      console.log('✅ Payment found:', {
        identifier: payment.identifier,
        amount: payment.amount,
        status: payment.status,
        metadata: payment.metadata
      });

      // Validate payment metadata
      if (!payment.metadata?.type || (payment.metadata.type !== 'backend' && payment.metadata.type !== 'tournament_entry' && payment.metadata.type !== 'subscription')) {
        console.error('❌ Invalid payment metadata:', payment.metadata);
        return res.status(400).json({ message: 'Invalid payment metadata' });
      }

      const isAdvertisementPayment = payment.metadata.paymentType === 'AD_PROMOTION';
      if (isAdvertisementPayment) {
        const submission = validateAdvertisementSubmission(payment.metadata.adPromotion);
        const advertisementOwner = payment.metadata.userId
          ? await storage.getUser(String(payment.metadata.userId))
          : null;
        if (
          payment.metadata.type !== 'backend' ||
          Number(payment.amount) !== 2 ||
          !submission ||
          !advertisementOwner?.isProfileVerified ||
          payment.user_uid !== advertisementOwner.piUID
        ) {
          return res.status(400).json({ message: 'Advertisement payment details or verified user do not match' });
        }
      }

      console.log('✅ Payment metadata validated, type:', payment.metadata.type);

      // Check if transaction already exists
      let transaction = await storage.getTransactionByPaymentId(paymentId);
      if (!transaction) {
        // Create new transaction record
        const currentPiPrice = await pricingService.getCurrentPiPrice();
        const usdAmount = pricingService.calculateUsdAmount(payment.amount);

        const transactionData = {
          userId: payment.metadata.userId,
          packageId: payment.metadata.packageId || null, // Allow null for tournament entries
          paymentId: payment.identifier,
          piAmount: payment.amount.toString(),
          usdAmount: usdAmount.toString(),
          piPriceAtTime: currentPiPrice.toString(),
          status: 'pending',
          gameAccount: payment.metadata.gameAccount,
          metadata: payment.metadata,
          paymentType: isAdvertisementPayment ? 'AD_PROMOTION' : undefined,
        };

        console.log('📝 Creating new transaction:', transactionData);
        transaction = await storage.createTransaction(transactionData);
        console.log('✅ Transaction created with ID:', transaction.id);
      } else {
        console.log('ℹ️ Transaction already exists with ID:', transaction.id);
        if (isAdvertisementPayment) {
          if (transaction.userId !== payment.metadata.userId) {
            return res.status(403).json({ message: 'Advertisement payment belongs to a different user' });
          }
          transaction = await storage.updateTransaction(transaction.id, {
            metadata: payment.metadata,
            paymentType: 'AD_PROMOTION',
          }) || transaction;
        }
      }

      // Approve payment with Pi Network
      console.log('🚀 Calling Pi Network to approve payment...');
      const approved = await piNetworkService.approvePayment(paymentId);
      if (!approved) {
        console.error('❌ Pi Network payment approval failed');
        await storage.updateTransaction(transaction.id, { status: 'failed' });
        return res.status(500).json({ message: 'Payment approval failed' });
      }

      console.log('✅ Pi Network payment approved successfully');

      // Update transaction status
      await storage.updateTransaction(transaction.id, { status: 'approved' });
      console.log('✅ Transaction status updated to approved');

      res.json({ success: true, transactionId: transaction.id });
    } catch (error) {
      console.error('Payment approval error:', error);
      res.status(500).json({ message: 'Payment approval failed' });
    }
  });

  // Payment completion endpoint
  app.post('/api/payment/complete', async (req, res) => {
    try {
      const { paymentId, txid } = req.body;
      if (!paymentId || !txid) {
        return res.status(400).json({ message: 'Payment ID and txid required' });
      }

      // 1. Authenticate the user from their session JWT
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }
      let decoded: any;
      try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch (err) {
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      const authenticatedUserId = decoded.userId;
      if (!authenticatedUserId) {
        return res.status(401).json({ message: 'Invalid user ID in token' });
      }

      // 2. Fetch transaction and verify strict user ownership (Access Control)
      const transaction = await storage.getTransactionByPaymentId(paymentId);
      if (!transaction) {
        return res.status(404).json({ message: 'Transaction not found' });
      }

      if (transaction.userId !== authenticatedUserId) {
        console.warn(`Payment Complete: User ${authenticatedUserId} attempted to complete transaction belonging to user ${transaction.userId}`);
        return res.status(403).json({ message: 'Access forbidden: this payment belongs to another user' });
      }

      // Idempotency: If transaction is already completed, return success immediately
      if (transaction.status === 'completed') {
        console.log('Payment Complete: Transaction is already marked completed. Returning cached success.', transaction.id);
        await createAdvertisementForCompletedPayment(transaction);
        return res.json({ success: true, transactionId: transaction.id });
      }

      console.log('Completing payment for transaction ID:', transaction.id, 'Payment ID:', paymentId, 'TXID:', txid);

      // 3. Complete payment with Pi Network API
      const completed = await piNetworkService.completePayment(paymentId, txid);
      if (!completed) {
        await storage.updateTransaction(transaction.id, { status: 'failed' });
        return res.status(500).json({ message: 'Payment completion failed' });
      }

      // 4. Retrieve Stellar Horizon transaction to extract user wallet
      let walletAddress = '';
      if (txid && txid.length > 10) {
        console.log(`Payment Complete endpoint: Fetching user wallet from Stellar Horizon using txid: ${txid}`);
        try {
          const horizonBase = process.env.PI_SANDBOX_MODE === 'true'
            ? 'https://api.testnet.minepi.com'
            : 'https://api.mainnet.minepi.com';
          const stellarResponse = await fetch(`${horizonBase}/transactions/${txid}`, {
            headers: { 'Accept': 'application/json' }
          });
          if (stellarResponse.ok) {
            const stellarData = await stellarResponse.json() as any;
            const candidate = String(stellarData.source_account || '').trim();
            // source_account is the wallet that SENT the Pi (the user)
            if (candidate && !isAdminWalletAddress(candidate) && isValidStellarAddress(candidate)) {
              walletAddress = candidate;
              console.log(`Payment Complete endpoint: User wallet extracted from Stellar Horizon: ${walletAddress}`);
            }
            // Check operations as fallback
            if (!walletAddress && Array.isArray(stellarData._embedded?.records)) {
              for (const op of stellarData._embedded.records) {
                const opSource = String(op?.source_account || op?.from || '').trim();
                if (opSource && op.type === 'payment' && !isAdminWalletAddress(opSource) && isValidStellarAddress(opSource)) {
                  walletAddress = opSource;
                  console.log(`Payment Complete endpoint: User wallet extracted from Stellar op: ${walletAddress}`);
                  break;
                }
              }
            }
          } else {
            console.warn(`Payment Complete endpoint: Stellar Horizon returned status ${stellarResponse.status} for txid ${txid}`);
          }
        } catch (stellarErr: any) {
          console.error('Payment Complete endpoint: Stellar Horizon API error:', stellarErr.message);
        }
      }

      // Fallback: get payment details from Pi Network API
      if (!walletAddress) {
        try {
          const paymentDetails = await piNetworkService.getPayment(paymentId);
          if (paymentDetails) {
            const candidate = String(paymentDetails.direction === 'app_to_user' ? paymentDetails.to_address : paymentDetails.from_address || '').trim();
            if (candidate && !isAdminWalletAddress(candidate) && isValidStellarAddress(candidate)) {
              walletAddress = candidate;
              console.log('Payment Complete endpoint: Using fallback wallet address from getPayment:', walletAddress);
            }
          }
        } catch (error) {
          console.error('Payment Complete endpoint: Failed to get payment details fallback:', error);
        }
      }

      // 5. Update user's wallet address with duplicate-wallet check and safe binding
      if (walletAddress) {
        const user = await storage.getUser(authenticatedUserId);
        const isAdmin = user && String(user.piUID || '').trim() === OWNER_PI_UID;
        const [existingUserWithWallet] = await db
          .select()
          .from(users)
          .where(and(eq(users.walletAddress, walletAddress), isNotNull(users.walletAddress), ne(users.walletAddress, ''), ne(users.id, authenticatedUserId)))
          .limit(1);

        const decision = evaluateWalletBinding({
          incomingWalletAddress: walletAddress,
          currentWalletAddress: user?.walletAddress,
          duplicateOwnerUserId: existingUserWithWallet?.id,
          authenticatedUserId,
          isAdminUser: isAdmin,
          allowWalletUpdate: true,
        });

        if (decision.allowed && (decision.action === 'allow' || decision.action === 'noop')) {
          await storage.updateUser(authenticatedUserId, {
            walletAddress,
            walletVerifiedAt: new Date(),
            walletVerifiedPaymentId: paymentId,
            walletVerifiedTxid: txid
          });
          console.log('User wallet address securely linked with audit trail:', authenticatedUserId, walletAddress);
        } else if (!decision.allowed) {
          console.warn(`Payment Complete endpoint: Wallet binding skipped for user ${authenticatedUserId}: ${decision.reason}`);
          // Note: Blockchain payment completed successfully, so do NOT abort the transaction completion!
        }
      }

      // Update transaction with txid and completed status
      await storage.updateTransaction(transaction.id, { 
        status: 'completed', 
        txid: txid,
      });
      await createAdvertisementForCompletedPayment({
        ...transaction,
        status: 'completed',
        txid,
        paymentType: transaction.paymentType || transaction.metadata?.paymentType,
      });
      
      console.log('Transaction completed successfully with ID:', transaction.id);

      // Dispatch In-App Notification if recipient has a piUID (Pi Network v2 In-App Notifications)
      try {
        const recipient = await storage.getUser(authenticatedUserId);
        if (recipient?.piUID) {
          piNetworkService.sendInAppNotification({
            title: 'Payment Confirmed! 🎮',
            body: `Your payment of ${transaction.piAmount} Pi has been confirmed. Thank you!`,
            user_uid: recipient.piUID,
            subroute: '/dashboard'
          }).catch((err: any) => console.warn('Non-blocking in-app notification error:', err?.message || err));
        }
      } catch (notifyErr: any) {
        console.warn('Failed to dispatch payment notification:', notifyErr?.message || notifyErr);
      }

      // Handle subscription creation if transaction is a subscription
      try {
        const pkg = transaction.packageId ? await storage.getPackage(transaction.packageId) : null;
        const isSubscription = transaction.paymentType === 'SUBSCRIPTION' || 
          (transaction.metadata?.type === 'subscription') || 
          (pkg && pkg.game === 'PUBG_SUBSCRIPTION');
          
        if (isSubscription) {
          console.log(`Express Backend: Processing subscription creation for transaction ${transaction.id}...`);
          
          const metadata = transaction.metadata || {};
          const subscriptionDetails = metadata.subscriptionDetails || {};
          const subscriptionType = subscriptionDetails.subscriptionType || transaction.metadata?.subscriptionType || 
            (pkg && pkg.name.toLowerCase().includes('monthly') ? 'monthly' : 'weekly');
          const durationDays = subscriptionType === 'monthly' ? 30 : 7;
          
          const userName = subscriptionDetails.userName || metadata.userName || null;
          const userEmail = subscriptionDetails.userEmail || metadata.userEmail || null;
          const userPhone = subscriptionDetails.userPhone || subscriptionDetails.contactNumber || metadata.userPhone || null;
          const userGameIgn = subscriptionDetails.userGameIgn || metadata.userGameIgn || null;
          const userGameUid = subscriptionDetails.userGameUid || metadata.userGameUid || null;
          const userTeamName = subscriptionDetails.userTeamName || metadata.userTeamName || null;
          const subscriptionName = subscriptionDetails.subscriptionName || metadata.subscriptionName || 
            (pkg ? pkg.name : (subscriptionType === 'monthly' ? 'PUBG Monthly Tournament Pass' : 'PUBG Weekly Tournament Pass'));
          const amountPi = transaction.piAmount ? parseFloat(transaction.piAmount) : (subscriptionType === 'monthly' ? 30.0000 : 20.0000);

          await pool.query(
            `INSERT INTO pi_subscriptions (
              user_id,
              package_id,
              sub_id,
              auto_renew,
              status,
              expires_at,
              last_processed_at,
              user_name,
              user_email,
              user_phone,
              user_game_ign,
              user_game_uid,
              user_team_name,
              subscription_type,
              subscription_name,
              subscription_duration,
              amount_pi,
              created_at,
              updated_at
            ) VALUES (
              $1, $2, $3, false, 'active', NOW() + ($4 * interval '1 day'), NOW(),
              $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW(), NOW()
            )
            ON CONFLICT (sub_id) DO UPDATE SET
              status = 'active',
              expires_at = EXCLUDED.expires_at,
              last_processed_at = NOW(),
              user_name = EXCLUDED.user_name,
              user_email = EXCLUDED.user_email,
              user_phone = EXCLUDED.user_phone,
              user_game_ign = EXCLUDED.user_game_ign,
              user_game_uid = EXCLUDED.user_game_uid,
              user_team_name = EXCLUDED.user_team_name,
              subscription_type = EXCLUDED.subscription_type,
              subscription_name = EXCLUDED.subscription_name,
              subscription_duration = EXCLUDED.subscription_duration,
              amount_pi = EXCLUDED.amount_pi,
              updated_at = NOW()`,
            [
              transaction.userId,
              transaction.packageId || null,
              paymentId,
              durationDays,
              userName,
              userEmail,
              userPhone,
              userGameIgn,
              userGameUid,
              userTeamName,
              subscriptionType,
              subscriptionName,
              `${durationDays} days`,
              amountPi,
            ]
          );
          console.log(`✅ Express Backend: Subscription activated/updated for user ${transaction.userId}`);
        }
      } catch (subError) {
        console.error('⚠️ Express Backend: Failed to process subscription creation:', subError);
      }

        // Log to admin_purchase_logs for real-time admin dashboard
        const transactionQty = Math.max(1, parseInt(String(transaction.metadata?.quantity || 1), 10) || 1);
        const transactionQtySuffix = `x${transactionQty} quantity`;

        try {
          const user = await storage.getUser(transaction.userId);
          if (user) {
            const pkg = transaction.packageId ? await storage.getPackage(transaction.packageId) : null;
            const rawPackageName = (pkg?.name || 'Unknown Package').replace(/\s*–\s*[\d.,]+$/, '').trim();
            const packageNameWithQty = /x\d+\s+quantity/i.test(rawPackageName)
              ? rawPackageName
              : `${rawPackageName} ${transactionQtySuffix}`;
            const game = pkg?.game || 'Unknown';
          
            const gameAccountString = typeof transaction.gameAccount === 'string'
              ? transaction.gameAccount
              : JSON.stringify(transaction.gameAccount);

            await pool.query(
              `INSERT INTO admin_purchase_logs (
                transaction_id, user_id, username, user_email, package_name, game, 
                pi_amount, usd_amount, game_account, payment_id, status, created_at
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())`,
              [
                transaction.id,
                user.id,
                user.username,
                user.email,
                packageNameWithQty,
                game,
                transaction.piAmount,
                transaction.usdAmount,
                gameAccountString,
                paymentId,
                'completed'
              ]
            );
            console.log('✅ ADMIN_PURCHASE_LOG_CREATED', { transactionId: transaction.id, username: user.username });
          }
        } catch (logError) {
          console.error('⚠️ Failed to log purchase to admin_purchase_logs:', logError);
          // Don't fail transaction if logging fails
        }
      // Send confirmation emails only for successful transactions
      try {
        const user = await storage.getUser(transaction.userId);

        // Handle tournament entries differently from package purchases
        const isTournamentEntry = transaction.metadata?.type === 'tournament_entry';
        let packageInfo: any = null;

        if (isTournamentEntry) {
          // For tournament entries, use tournament info from metadata
          packageInfo = {
            name: `Tournament Entry - ${transaction.metadata?.gameAccount?.tournament || 'PUBG Mobile Arena'}`,
            game: 'PUBG',
            inGameAmount: 0,
          };
        } else {
          // For regular package purchases, get package info
          const pkg = transaction.packageId ? await storage.getPackage(transaction.packageId) : null;
          if (pkg) {
            packageInfo = pkg;
          }
        }

        const buyerEmail = user?.email || (transaction.metadata as any)?.email || (transaction.metadata as any)?.user_email || (typeof transaction.gameAccount === 'object' && (transaction.gameAccount as any)?.email) || null;

        // Convert gameAccount object to string for emails
        const gameAccountString = typeof transaction.gameAccount === 'string'
          ? transaction.gameAccount
          : JSON.stringify(transaction.gameAccount);

        const emailQuantity = isTournamentEntry ? 1 : transactionQty;
        const rawPkgName = (packageInfo?.name || 'Package').replace(/\s*–\s*[\d.,]+$/, '').trim();
        const displayPackageName = isTournamentEntry || /x\d+\s+quantity/i.test(rawPkgName)
          ? rawPkgName
          : `${rawPkgName} ${transactionQtySuffix}`;

        // 1. Send Purchase Confirmation email ONLY to buyer (if buyer email is available)
        if (user && packageInfo && buyerEmail) {
          try {
            console.log('Attempting to send purchase confirmation email to buyer:', buyerEmail);
            const userEmailResult = await sendPurchaseConfirmationEmail({
              to: buyerEmail,
              username: user.username,
              packageName: displayPackageName,
              quantity: emailQuantity,
              piAmount: transaction.piAmount,
              usdAmount: transaction.usdAmount,
              gameAccount: gameAccountString,
              transactionId: transaction.id,
              paymentId: paymentId,
              isTestnet: false, // Always false for mainnet
              game: packageInfo.game, // Pass game type for correct logo
              gameAccounts: user.gameAccounts,
              socialAccounts: user.socialAccounts
            });

            if (userEmailResult) {
              console.log('Purchase confirmation email sent successfully to buyer:', buyerEmail);
              await storage.updateTransaction(transaction.id, { emailSent: true });
            } else {
              console.log('Failed to send purchase confirmation email to buyer:', buyerEmail);
            }
          } catch (userEmailError) {
            console.error('Buyer confirmation email sending failed:', userEmailError);
            // Don't fail the transaction if buyer email fails
          }
        } else {
          console.log('Skipping buyer confirmation email - missing user, package info, or buyer email', {
            hasUser: !!user,
            hasPackageInfo: !!packageInfo,
            hasBuyerEmail: !!buyerEmail
          });
        }

        // 2. Send Purchase Completed email ONLY to owner/admins
        if (user && packageInfo) {
          try {
            console.log('Attempting to send purchase completed notification email to admins/owner');
            const admins = await storage.getAllActiveAdmins();
            const adminEmailList = (admins || []).map(admin => admin.email).filter(Boolean) as string[];
            const defaultAdminEmail = process.env.ADMIN_EMAIL || process.env.SMTP_FROM || 'info@b4uesports.com';
            if (adminEmailList.length === 0 && defaultAdminEmail) {
              adminEmailList.push(defaultAdminEmail);
            }

            let adminEmailsSent = 0;
            const adminEmailResults = await Promise.all(adminEmailList.map(async (adminEmail) => {
              const adminEmailResult = await sendAdminPurchaseNotification({
                adminEmail: adminEmail,
                username: user.username,
                userEmail: buyerEmail || 'Not provided',
                userPhone: user.phone || 'Not provided',
                packageName: displayPackageName,
                quantity: emailQuantity,
                game: packageInfo.game,
                inGameAmount: (packageInfo.inGameAmount || 0) * emailQuantity,
                piAmount: transaction.piAmount,
                usdAmount: transaction.usdAmount,
                gameAccount: gameAccountString,
                transactionId: transaction.id,
                paymentId: paymentId,
                txid: txid,
              });

              if (adminEmailResult) {
                adminEmailsSent++;
                console.log('Purchase completed email sent successfully to admin/owner:', adminEmail);
                return { email: adminEmail, success: true };
              } else {
                console.log('Failed to send purchase completed email to admin/owner:', adminEmail);
                return { email: adminEmail, success: false };
              }
            }));

            console.log(`Sent purchase completed emails to ${adminEmailsSent} out of ${adminEmailList.length} admins/owner`);
            console.debug('Admin email results:', adminEmailResults);

            if (adminEmailsSent > 0) {
              try {
                await pool.query(
                  'UPDATE app_transactions SET admin_email_sent = true, updated_at = NOW() WHERE id = $1',
                  [transaction.id]
                );
                console.log('✅ admin_email_sent flag set for transaction:', transaction.id);
              } catch (flagErr) {
                console.error('Failed to set admin_email_sent flag:', flagErr);
              }
            }
          } catch (adminEmailError) {
            console.error('Admin notification email sending failed:', adminEmailError);
            // Don't fail the transaction if admin email fails
          }
        }
      } catch (emailError) {
        console.error('Email sending failed:', emailError);
        // Don't fail the transaction if email fails
      }

      // Process B4UT Token Rewards for this purchase
      try {
        if (transaction.piAmount) {
          await rewardEngine.processPurchaseReward(
            transaction.userId,
            parseFloat(transaction.piAmount),
            txid
          );
          console.log(`Successfully distributed B4UT rewards for transaction ${transaction.id}`);
        }
      } catch (rewardError) {
        console.error('Reward engine processing failed:', rewardError);
      }

      // If this transaction is a tournament entry, mark corresponding registration(s) as paid
      try {
        const isTournamentEntry = transaction.paymentType === 'TOURNAMENT_ENTRY' || transaction.metadata?.type === 'tournament_entry';
        if (isTournamentEntry) {
          const targetTournamentId = transaction.tournamentId || transaction.metadata?.tournamentId;
          if (targetTournamentId) {
            // Try to find registration by paymentId (on column or in metadata)
            let registration = undefined;
            if (transaction.paymentId) {
              registration = await storage.getTournamentRegistrationByPaymentId(transaction.paymentId as string);
            }
            if (!registration) {
              const regs = await storage.getUserTournamentRegistrations(transaction.userId);
              // Match by tournamentId + any pending/pre-registered status
              registration = regs.find(r =>
                r.tournamentId === targetTournamentId &&
                (r.paymentStatus === 'pending' || r.paymentStatus === 'unpaid' || r.status === 'pending_payment' ||
                 (r.metadata as any)?.paymentId === transaction.paymentId)
              ) as any;
            }

            if (registration) {
              if (!registration.teamId) {
                const registrationMetadata = (registration.metadata || {}) as any;
                const teamNameFromRegistration = String(registrationMetadata.teamName || `Team-${registration.id.slice(0, 8)}`).trim() || `Team-${registration.id.slice(0, 8)}`;
                
                const teamLeaderEmail = String(registrationMetadata.teamLeaderEmail || registrationMetadata.players?.[0]?.email || '').trim().toLowerCase();
                let captainUserId = registration.userId;
                if (teamLeaderEmail) {
                  const matchedUser = await storage.getUserByEmail(teamLeaderEmail);
                  if (matchedUser) {
                    console.log(`[Lobby Access Fix - Payment Complete] Matched team leader email ${teamLeaderEmail} to active user ${matchedUser.id}. Overriding captainUserId from registration.userId (${registration.userId})`);
                    captainUserId = matchedUser.id;
                  }
                }

                const teamMode = normalizeTournamentMode(registrationMetadata.mode) || inferTournamentModeFromPlayers(registrationMetadata.players) || 'solo';
                const team = await storage.createTournamentTeam({
                  tournamentId: targetTournamentId,
                  name: teamNameFromRegistration,
                  captainUserId,
                  inviteCode: Math.random().toString(36).substring(2, 8).toUpperCase(),
                  status: 'complete',
                  metadata: {
                    mode: teamMode,
                    teamLogo: registrationMetadata.teamLogo || null,
                    teamLeaderEmail,
                  } as any,
                });

                const teamPlayers = Array.isArray(registrationMetadata.players) ? registrationMetadata.players : [];
                for (const player of teamPlayers) {
                  let playerUserId = player.userId;
                  if (!playerUserId && player.email) {
                    const matchedPlayerUser = await storage.getUserByEmail(player.email);
                    if (matchedPlayerUser) {
                      playerUserId = matchedPlayerUser.id;
                    }
                  }
                  if (playerUserId && playerUserId !== captainUserId) {
                    await storage.addTournamentTeamMember(team.id, playerUserId, player.isCaptain ? 'captain' : 'member');
                  }
                }

                registration.teamId = team.id;
              }

              await storage.updateTournamentRegistration(registration.id, {
                status: 'registered',
                paymentStatus: 'paid',
                transactionId: transaction.id,
                teamId: registration.teamId || undefined,
                paidAmountPi: transaction.piAmount?.toString() || registration.paidAmountPi || '0',
                paymentId: transaction.paymentId || registration.paymentId,
                metadata: { ...(registration.metadata || {}), txid: txid, paymentId: transaction.paymentId },
              } as any);
              console.log('Marked tournament registration as paid for registration id:', registration.id);

              // Update tournament prize pool and close registration if full or closed by time
              try {
                const tournament = await storage.getTournament(targetTournamentId);
                if (tournament) {
                  const tournamentRegistrations = await storage.getTournamentRegistrations(targetTournamentId);
                  const paidEntryTotal = tournamentRegistrations
                    .filter((item) => item.paymentStatus === 'paid')
                    .reduce((total, item) => total + Number(item.paidAmountPi || 0), 0);
                  await storage.updateTournament(targetTournamentId, {
                    prizePoolPi: String((paidEntryTotal * 0.95).toFixed(8)),
                  } as any);

                  const maxParticipants = Number(tournament.maxParticipants || 0);
                  const paidCount = tournamentRegistrations.filter(r => r.paymentStatus === 'paid').length;
                  if (maxParticipants > 0 && paidCount >= maxParticipants) {
                    await storage.updateTournament(targetTournamentId, { status: 'registration_closed' } as any);
                    console.log('Tournament marked registration_closed because capacity reached');
                  }
                  // If registration close time passed, ensure status is closed
                  if (tournament.registrationClosesAt && new Date(tournament.registrationClosesAt) <= new Date()) {
                    await storage.updateTournament(targetTournamentId, { status: 'registration_closed' } as any);
                    console.log('Tournament marked registration_closed because registrationClosesAt passed');
                  }
                }
              } catch (tErr) {
                console.error('Failed updating tournament prize/closing after registration payment:', tErr);
              }
            } else {
              console.log('No matching tournament registration found to mark paid for transaction', transaction.id);
            }
          }
        }
      } catch (regErr) {
        console.error('Error marking tournament registration paid:', regErr);
      }

      res.json({ success: true, transactionId: transaction.id, txid });
    } catch (error) {
      console.error('Payment completion error:', error);
      res.status(500).json({ message: 'Payment completion failed' });
    }
  });

  // Incomplete payment resolution endpoint (per Pi SDK onIncompletePaymentFound specification)
  app.post('/api/payment/incomplete', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }
      let decoded: any;
      try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch {
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      const authenticatedUserId = String(decoded?.userId || '');
      if (!authenticatedUserId) {
        return res.status(401).json({ message: 'Invalid user ID in token' });
      }

      const { paymentId } = req.body;
      if (!paymentId) {
        return res.status(400).json({ message: 'Payment ID required' });
      }

      const authUser = await storage.getUser(authenticatedUserId);
      const existingTx = await storage.getTransactionByPaymentId(paymentId);
      if (existingTx && String(existingTx.userId) !== authenticatedUserId) {
        return res.status(403).json({ message: 'Forbidden' });
      }

      console.log('Resolving incomplete payment:', paymentId);
      const payment = await piNetworkService.getPayment(paymentId);
      if (!payment) {
        return res.status(404).json({ message: 'Payment not found on Pi Network' });
      }
      if (payment.user_uid && authUser?.piUID && payment.user_uid.trim() !== authUser.piUID.trim()) {
        return res.status(403).json({ message: 'Pi payment user does not match authenticated user' });
      }
      if (!existingTx && (!payment.user_uid || !authUser?.piUID)) {
        return res.status(404).json({ message: 'Transaction not found' });
      }

      // Check status flags
      if (payment.status?.developer_completed) {
        if (existingTx && existingTx.status !== 'completed') {
          await storage.updateTransaction(existingTx.id, { status: 'completed', txid: payment.transaction?.txid });
        }
        return res.json({ success: true, message: 'Payment already completed', txid: payment.transaction?.txid });
      }

      if (payment.status?.cancelled || payment.status?.user_cancelled) {
        if (existingTx && existingTx.status !== 'cancelled') {
          await storage.updateTransaction(existingTx.id, { status: 'cancelled' });
        }
        return res.json({ success: true, message: 'Payment was cancelled' });
      }

      const txid = payment.transaction?.txid;
      if (!payment.status?.developer_approved || !txid) {
        await piNetworkService.cancelPayment(paymentId);
        if (existingTx && existingTx.status !== 'cancelled') {
          await storage.updateTransaction(existingTx.id, { status: 'cancelled', failureReason: 'Incomplete payment cancelled to unblock checkout' });
        }
        return res.json({ success: true, message: 'Incomplete payment cancelled to unblock new payments' });
      }

      if (!payment.status?.transaction_verified) {
        return res.status(400).json({ message: 'Payment transaction not yet verified on-chain' });
      }

      const completed = await piNetworkService.completePayment(paymentId, txid);
      if (completed) {
        if (existingTx) {
          await storage.updateTransaction(existingTx.id, { status: 'completed', txid });
        }
        return res.json({ success: true, message: 'Incomplete payment completed successfully', txid });
      }
      return res.status(500).json({ message: 'Failed to complete payment on Pi Network' });
    } catch (error: any) {
      console.error('Incomplete payment handling error:', error);
      res.status(500).json({ message: 'Error handling incomplete payment', error: error.message });
    }
  });

  // Handler for uploading payment proof (screenshot/video/receipt) after payment
  app.post('/api/payment/upload-proof', async (req, res) => {
    try {
      const { paymentId, transactionId, proofUrl, proofType = 'image', notes = '' } = req.body || {};

      if (!proofUrl || typeof proofUrl !== 'string') {
        return res.status(400).json({ message: 'Proof media URL or data is required' });
      }

      if (!paymentId && !transactionId) {
        return res.status(400).json({ message: 'Payment ID or Transaction ID is required' });
      }

      let authenticatedUserId: string | null = null;
      let isAdmin = false;
      const rawAuth = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim() || req.headers['x-pi-token'] || req.body?.token;
      if (rawAuth) {
        try {
          const decoded = jwt.verify(String(rawAuth), JWT_SECRET, { algorithms: ['HS256'] }) as any;
          if (decoded && decoded.userId) {
            authenticatedUserId = String(decoded.userId);
            isAdmin = Boolean(decoded.isAdmin);
          }
        } catch {}
      }

      const client = await pool.connect();
      try {
        await client.query(`
          ALTER TABLE app_transactions ADD COLUMN IF NOT EXISTS proof_url TEXT;
          ALTER TABLE app_transactions ADD COLUMN IF NOT EXISTS proof_type VARCHAR(50);
          ALTER TABLE pi_subscriptions ADD COLUMN IF NOT EXISTS proof_url TEXT;
          ALTER TABLE pi_subscriptions ADD COLUMN IF NOT EXISTS proof_type VARCHAR(50);
        `).catch(() => {});

        const pid = paymentId ? String(paymentId).trim() : null;
        const tid = transactionId ? String(transactionId).trim() : null;

        const existing = await client.query(
          `SELECT id, user_id, payment_id, txid, status, metadata FROM app_transactions 
           WHERE ($1::text IS NOT NULL AND (id::text = $1 OR payment_id = $1 OR txid = $1))
              OR ($2::text IS NOT NULL AND (id::text = $2 OR payment_id = $2 OR txid = $2))
           ORDER BY created_at DESC LIMIT 1`,
          [pid, tid]
        );

        if (existing.rows.length === 0) {
          return res.status(404).json({ message: 'Transaction not found' });
        }

        const tx = existing.rows[0];

        if (authenticatedUserId && !isAdmin && tx.user_id && tx.user_id !== authenticatedUserId) {
          return res.status(403).json({ message: 'Not authorized to upload proof for this transaction' });
        }

        if (!authenticatedUserId && !isAdmin) {
          const matchesPaymentId = Boolean(pid && tx.payment_id && pid === String(tx.payment_id).trim());
          const matchesTxid = Boolean((tid && tx.txid && tid === String(tx.txid).trim()) || (tid && String(tx.id) === tid));
          if (!matchesPaymentId && !matchesTxid) {
            return res.status(401).json({ message: 'Authentication required to upload proof for this transaction' });
          }
        }

        const proofData = {
          url: proofUrl,
          type: proofType,
          uploadedAt: new Date().toISOString(),
          notes: notes || undefined
        };

        const updated = await client.query(`
          UPDATE app_transactions
          SET proof_url = $1,
              proof_type = $2,
              metadata = jsonb_set(
                COALESCE(metadata::jsonb, '{}'::jsonb),
                '{paymentProof}',
                $3::jsonb
              ),
              updated_at = NOW()
          WHERE id = $4
          RETURNING id, payment_id, proof_url, proof_type
        `, [proofUrl, proofType, JSON.stringify(proofData), tx.id]);

        await client.query(`
          UPDATE pi_subscriptions
          SET proof_url = $1, proof_type = $2, updated_at = NOW()
          WHERE sub_id = $3 OR sub_id LIKE $4
        `, [proofUrl, proofType, tx.payment_id, `%${tx.id}%`]).catch(() => {});

        if (tx.user_id) {
          await client.query(`
            INSERT INTO app_notifications (user_id, title, message, type, is_read, created_at)
            VALUES ($1, $2, $3, 'success', false, NOW())
          `, [
            tx.user_id,
            'Payment Proof Submitted',
            'Your payment verification proof has been submitted successfully and is visible to admins.'
          ]).catch(() => {});
        }

        return res.status(200).json({
          success: true,
          message: 'Payment proof uploaded successfully',
          transaction: updated.rows[0]
        });
      } finally {
        client.release();
      }
    } catch (error: any) {
      console.error('Express payment upload proof error:', error);
      return res.status(500).json({ message: 'Failed to upload proof', error: error.message });
    }
  });

  // Ecosystem Directory Staking Status endpoint (September 2026 Developer Capability)
  app.get('/api/user/staking', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }
      let decoded: any;
      try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch (err) {
        return res.status(401).json({ message: 'Invalid token' });
      }

      const piUID = decoded.piUID;
      if (!piUID) {
        return res.status(400).json({ message: 'Pi UID not found in session' });
      }

      const liveStakingData = await piNetworkService.getUserAppStaking(piUID);
      
      // Calculate supporter tier and benefits based on effective stake
      const effectiveStake = liveStakingData?.effective_stake || 0;
      let supporterTier = 'None';
      let discountPercent = 0;
      let tokenBonusPercent = 0;

      if (effectiveStake >= 100) {
        supporterTier = 'Diamond Ambassador';
        discountPercent = 10;
        tokenBonusPercent = 25;
      } else if (effectiveStake >= 25) {
        supporterTier = 'Gold Booster';
        discountPercent = 5;
        tokenBonusPercent = 15;
      } else if (effectiveStake >= 5) {
        supporterTier = 'Silver Supporter';
        discountPercent = 2;
        tokenBonusPercent = 10;
      }

      res.json({
        success: true,
        isStaker: effectiveStake > 0,
        effectiveStake,
        baseStake: liveStakingData?.base_stake || 0,
        boostMultiplier: liveStakingData?.boost_multiplier || 1.0,
        stakedAt: liveStakingData?.staked_at || null,
        supporterTier,
        perks: {
          discountPercent,
          tokenBonusPercent,
          badge: supporterTier !== 'None' ? `${supporterTier} (Ecosystem Directory)` : null,
        },
        info: {
          title: "Pi Ecosystem Directory Staking",
          description: "Stake Pi in the Pi Browser Ecosystem Directory to boost B4U Esports ranking and unlock VIP gaming discounts and rewards."
        }
      });
    } catch (error: any) {
      console.error('Error fetching user staking status:', error);
      res.status(500).json({ message: 'Failed to fetch staking status', error: error.message });
    }
  });

  app.get('/api/health', async (req, res) => {
    try {
      res.json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
    } catch (error) {
      console.error('Health check failed:', error);
      res.status(500).json({ status: 'error', message: 'Health check failed' });
    }
  });

  app.post('/api/payouts', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }

      let decoded;
      try {
        decoded = jwt.verify(token, JWT_SECRET) as any;
      } catch (verifyError: any) {
        console.error('Payout JWT verification failed:', verifyError);
        return res.status(401).json({ message: 'Invalid token' });
      }

      const userId = decoded.userId;
      const { amount, reward_reason, tournament_id, rank, description } = req.body;
      const payoutReasons = [
        'tournament_prize',
        'referral_bonus',
        'daily_reward',
        'achievement_reward',
        'promo_reward',
      ];

      if (!amount || typeof amount !== 'number' || amount <= 0) {
        return res.status(400).json({ message: 'Invalid amount. Amount must be a positive number.' });
      }

      if (!reward_reason || !payoutReasons.includes(reward_reason)) {
        return res.status(400).json({ message: 'Invalid reward reason.' });
      }

      // Resolve A2U recipient using Pi UID (per Pi SDK docs, A2U requires uid, not wallet address)
      const recipient = await resolveA2URecipient({ userId });
      if (!recipient.user) {
        return res.status(404).json({ message: 'User not found' });
      }
      if (!recipient.uid) {
        return res.status(400).json({ message: 'User has no verified Pi UID. They must log in with Pi Network first.' });
      }

      const payoutId = `PAYOUT_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
      const idempotencyKey = String(req.body?.idempotencyKey || payoutId);
      const memo = `${reward_reason}${description ? ` - ${description}` : ''}`;

      // Use the full 3-step A2U payment flow (create → submit → complete)
      const result = await piNetworkService.processFullA2UPayment({
        amount,
        memo,
        metadata: {
          payoutId,
          userId,
          reward_reason,
          tournament_id: tournament_id || null,
          rank: rank || null,
          description: description || null,
        },
        uid: recipient.uid,
      }, idempotencyKey);

      if (!result) {
        return res.status(500).json({ message: 'Failed to process Pi Network payout' });
      }

      // Record payout in database
      try {
        await storage.createTransaction({
          userId: recipient.user.id,
          packageId: 'a2u_payout',
          paymentId: result.paymentId,
          piAmount: amount.toString(),
          usdAmount: '0',
          piPriceAtTime: '0',
          status: 'completed',
          gameAccount: {},
          txid: result.txid,
          metadata: {
            type: 'payout',
            payoutId,
            reward_reason,
            tournament_id: tournament_id || null,
            rank: rank || null,
            description: description || null,
          } as any,
        });
      } catch (dbErr) {
        console.error('Failed to record payout in database:', dbErr);
      }

      res.status(201).json({
        success: true,
        data: {
          payout_id: payoutId,
          payment_id: result.paymentId,
          txid: result.txid,
          amount,
          reward_reason,
          status: 'completed',
          network: 'mainnet',
          timestamp: new Date().toISOString(),
        },
      });
    } catch (error) {
      console.error('Payout creation failed:', error);
      res.status(500).json({ message: 'Payout creation failed', error: (error as Error)?.message || 'Unknown error' });
    }
  });

  // GET /api/payments/a2u/status - Diagnostic endpoint for A2U readiness
  app.get('/api/payments/a2u/status', authenticateAdmin, async (req, res) => {
    const hasSeed = !!(process.env.WALLET_PRIVATE_SEED);
    const hasApiKey = !!(process.env.PI_SERVER_API_KEY);
    const isSandbox = process.env.PI_SANDBOX_MODE === 'true';
    const isMainnetA2UEnabled = process.env.PI_A2U_MAINNET_ENABLED === 'true';
    const ready = hasSeed && hasApiKey && (isSandbox || isMainnetA2UEnabled);
    return res.status(200).json({
      status: ready ? 'ready' : 'configuration_required',
      WALLET_PRIVATE_SEED: hasSeed ? `SET (length: ${process.env.WALLET_PRIVATE_SEED!.length})` : 'NOT SET',
      PI_SERVER_API_KEY: hasApiKey ? `SET (${process.env.PI_SERVER_API_KEY!.substring(0,8)}...)` : 'NOT SET',
      PI_SANDBOX_MODE: isSandbox ? 'true (Sandbox Testnet)' : 'false (Production Mainnet)',
      PI_A2U_MAINNET_ENABLED: isMainnetA2UEnabled ? 'true (Enabled)' : 'false (Safety Disabled)',
      readyForA2U: ready,
      notes: isSandbox
        ? 'Sandbox mode active. A2U uses Pi Testnet.'
        : isMainnetA2UEnabled
          ? 'Production Mainnet A2U is enabled and ready to sign payments with WALLET_PRIVATE_SEED.'
          : 'Mainnet safety lock: Set PI_A2U_MAINNET_ENABLED=true in Vercel to activate production A2U payouts once your app outgoing wallet is funded.'
    });
  });

  // POST /api/payments/a2u - Send Pi from app to user (A2U payment)
  app.post('/api/payments/a2u', authenticateAdmin, async (req, res) => {
    try {
      const { uid, piUID, walletAddress, userId, amount, memo, metadata, idempotencyKey: rawIdempotencyKey } = req.body;

      // ✅ Basic validation
      if (!amount) {
        return res.status(400).json({ 
          error: "amount is required",
          timestamp: new Date().toISOString()
        });
      }

      // Validate amount range
      if (amount < 0.001 || amount > 1000000) {
        return res.status(400).json({ 
          error: "Invalid amount: must be between 0.001 and 1,000,000 Pi",
          timestamp: new Date().toISOString()
        });
      }

      // Resolve by Pi UID, wallet address, or app user id. Pi A2U itself requires Pi UID.
      const recipient = await resolveA2URecipient({ userId, piUID: piUID || uid, walletAddress });
      const user = recipient.user;
      if (!user) {
        return res.status(404).json({ 
          error: "User not found for provided Pi UID or wallet address",
          timestamp: new Date().toISOString()
        });
      }

      const idempotencyKey = String(rawIdempotencyKey || `a2u:${recipient.uid}:${randomUUID()}`);
      console.log(`🔄 A2U Payment: Sending ${amount} Pi to user ${user.username} (UID: ${recipient.uid})`);

      const result = await piNetworkService.processFullA2UPayment({
        amount: Number(amount),
        memo: memo || "B4U Esports Payment",
        metadata: {
          type: "A2U",
          user_id: user.id,
          username: user.username,
          wallet_address: recipient.walletAddress || undefined,
          timestamp: Date.now(),
          ...metadata
        },
        uid: recipient.uid
      }, idempotencyKey);

      const { paymentId, txid, payment: completedPayment } = result;
      console.log(`✅ A2U Payment completed with TXID: ${txid}`);

      // ✅ Save to database
      const transactionId = `a2u_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      
      try {
        // Create transaction record in database
        await storage.createTransaction({
          userId: user.id,
          packageId: 'a2u_payment', // Special ID for A2U payments
          paymentId: paymentId,
          piAmount: amount.toString(),
          usdAmount: '0', // A2U payments don't have USD equivalent
          piPriceAtTime: '0',
          status: 'completed',
          gameAccount: {},
          metadata: {
            type: 'A2U',
            payment_id: paymentId,
            txid: txid,
            pi_uid: recipient.uid,
            wallet_address: recipient.walletAddress || undefined,
            network: completedPayment?.network || (process.env.PI_SANDBOX_MODE === 'true' ? 'Pi Testnet' : 'Pi Network'),
            completed_at: new Date().toISOString(),
            ...metadata
          },
          txid: txid
        });

        console.log(`✅ Transaction saved to database: ${transactionId}`);
      } catch (dbError) {
        console.error('Failed to save transaction to database:', dbError);
        // Don't fail the response if database save fails
      }

      return res.status(200).json({
        success: true,
        paymentId,
        txid,
        transactionId,
        amount: Number(amount),
        user: {
          id: user.id,
          username: user.username,
          piUID: user.piUID,
          walletAddress: recipient.walletAddress || undefined
        },
        status: completedPayment?.status,
        network: completedPayment?.network || (process.env.PI_SANDBOX_MODE === 'true' ? 'testnet' : 'mainnet'),
        timestamp: new Date().toISOString()
      });

    } catch (error: any) {
      console.error("❌ A2U Payment Error:", error.message);
      
      if (error.response?.data) {
        console.error("Pi Network API Error:", JSON.stringify(error.response.data, null, 2));
      }

      return res.status(500).json({
        error: "Payment failed",
        details: error.message,
        timestamp: new Date().toISOString()
      });
    }
  });

  // POST /api/payments/a2u/tournament-prize — Pay tournament winner via A2U
  app.post('/api/payments/a2u/tournament-prize', authenticateAdmin, async (req, res) => {
    try {
      const { userId, piUID, amount, tournamentId, rank, memo } = req.body;
      if (!amount || (!userId && !piUID)) {
        return res.status(400).json({ error: 'amount and userId or piUID required' });
      }
      const recipient = await resolveA2URecipient({ userId, piUID });
      if (!recipient.user) return res.status(404).json({ error: 'User not found' });
      if (!recipient.uid) return res.status(400).json({ error: 'User has no verified Pi UID' });

      const idempotencyKey = String(
        req.body?.idempotencyKey ||
        (tournamentId && rank != null
          ? `tournament_prize:${tournamentId}:${rank}:${recipient.uid}`
          : `tournament_prize:${recipient.uid}:${randomUUID()}`)
      );
      const result = await piNetworkService.processFullA2UPayment({
        amount: Number(amount),
        memo: memo || `B4U Esports Tournament Prize — Rank #${rank || '?'}`,
        metadata: { type: 'tournament_prize', tournamentId, rank, userId: recipient.user.id },
        uid: recipient.uid,
      }, idempotencyKey);

      if (!result) return res.status(500).json({ error: 'A2U payment failed' });

      // Update leaderboard prize status
      if (tournamentId) {
        await storage.rebuildTournamentLeaderboard(tournamentId).catch(() => {});
      }

      console.log(`✅ Tournament prize A2U: ${amount} Pi → ${recipient.user.username} (${recipient.uid}), txid: ${result.txid}`);
      return res.status(200).json({ success: true, paymentId: result.paymentId, txid: result.txid, amount, recipient: { username: recipient.user.username, piUID: recipient.uid } });
    } catch (error: any) {
      console.error('Tournament prize A2U error:', error.message);
      return res.status(500).json({ error: 'Tournament prize payment failed', details: error.message });
    }
  });

  // POST /api/payments/a2u/refund — Refund a transaction via A2U
  app.post('/api/payments/a2u/refund', authenticateAdmin, async (req, res) => {
    try {
      const { transactionId, userId, piUID, amount, reason } = req.body;
      if (!amount || (!userId && !piUID && !transactionId)) {
        return res.status(400).json({ error: 'amount and userId/piUID or transactionId required' });
      }

      let resolvedUserId = userId;
      let resolvedPiUID = piUID;

      if (transactionId && !resolvedUserId) {
        const tx = await storage.getTransaction(transactionId);
        if (!tx) return res.status(404).json({ error: 'Transaction not found' });
        resolvedUserId = tx.userId;
      }

      const recipient = await resolveA2URecipient({ userId: resolvedUserId, piUID: resolvedPiUID });
      if (!recipient.user) return res.status(404).json({ error: 'User not found' });
      if (!recipient.uid) return res.status(400).json({ error: 'User has no verified Pi UID' });

      const idempotencyKey = String(
        req.body?.idempotencyKey ||
        (transactionId ? `refund:${transactionId}` : `refund:${recipient.uid}:${randomUUID()}`)
      );
      const result = await piNetworkService.processFullA2UPayment({
        amount: Number(amount),
        memo: reason || 'B4U Esports Refund',
        metadata: { type: 'refund', transactionId, reason, userId: recipient.user.id },
        uid: recipient.uid,
      }, idempotencyKey);

      if (!result) return res.status(500).json({ error: 'A2U refund payment failed' });

      // Mark original transaction as refunded
      if (transactionId) {
        await storage.updateTransaction(transactionId, { status: 'refunded', successReason: `Refunded via A2U. TxID: ${result.txid}` });
      }

      console.log(`✅ Refund A2U: ${amount} Pi → ${recipient.user.username} (${recipient.uid}), txid: ${result.txid}`);
      return res.status(200).json({ success: true, paymentId: result.paymentId, txid: result.txid, amount, recipient: { username: recipient.user.username, piUID: recipient.uid } });
    } catch (error: any) {
      console.error('Refund A2U error:', error.message);
      return res.status(500).json({ error: 'Refund payment failed', details: error.message });
    }
  });

  // POST /api/payments/a2u/giveaway — Send giveaway reward via A2U
  app.post('/api/payments/a2u/giveaway', authenticateAdmin, async (req, res) => {
    try {
      const { userId, piUID, amount, reason } = req.body;
      if (!amount || (!userId && !piUID)) {
        return res.status(400).json({ error: 'amount and userId or piUID required' });
      }
      const recipient = await resolveA2URecipient({ userId, piUID });
      if (!recipient.user) return res.status(404).json({ error: 'User not found' });
      if (!recipient.uid) return res.status(400).json({ error: 'User has no verified Pi UID' });

      const idempotencyKey = String(req.body?.idempotencyKey || `giveaway:${recipient.uid}:${randomUUID()}`);
      const result = await piNetworkService.processFullA2UPayment({
        amount: Number(amount),
        memo: reason || 'B4U Esports Giveaway Reward',
        metadata: { type: 'giveaway', reason, userId: recipient.user.id },
        uid: recipient.uid,
      }, idempotencyKey);

      if (!result) return res.status(500).json({ error: 'A2U giveaway payment failed' });

      console.log(`✅ Giveaway A2U: ${amount} Pi → ${recipient.user.username} (${recipient.uid}), txid: ${result.txid}`);
      return res.status(200).json({ success: true, paymentId: result.paymentId, txid: result.txid, amount, recipient: { username: recipient.user.username, piUID: recipient.uid } });
    } catch (error: any) {
      console.error('Giveaway A2U error:', error.message);
      return res.status(500).json({ error: 'Giveaway payment failed', details: error.message });
    }
  });

  app.post('/api/verify', async (req, res) => {
    try {
      const { transaction_id } = req.body;
      if (!transaction_id) {
        return res.status(400).json({ message: 'transaction_id is required' });
      }

      let paymentId = transaction_id;
      let transaction = await storage.getTransaction(transaction_id as string);
      if (!transaction) {
        transaction = await storage.getTransactionByPaymentId(transaction_id as string);
      }
      if (transaction?.paymentId) {
        paymentId = transaction.paymentId;
      }

      const payment = await piNetworkService.getPayment(paymentId);
      if (!payment) {
        return res.status(404).json({ message: 'Payment not found' });
      }

      res.json({ success: true, data: payment });
    } catch (error) {
      console.error('Verify transaction failed:', error);
      res.status(500).json({ message: 'Failed to verify transaction', error: (error as Error)?.message || 'Unknown error' });
    }
  });

  app.post('/api/refunds', authenticateAdmin, async (req, res) => {
    try {
      const admin = req.admin;
      if (!admin) {
        return res.status(403).json({ message: 'Admin authorization required' });
      }

      const { transactionId, transaction_id, reason, amount, piUID, uid, walletAddress } = req.body;
      const lookupId = transactionId || transaction_id;
      if (!lookupId || !reason) {
        return res.status(400).json({ message: 'transactionId and reason are required' });
      }

      let transaction = await storage.getTransaction(lookupId as string);
      if (!transaction) {
        transaction = await storage.getTransactionByPaymentId(lookupId as string);
      }

      if (!transaction) {
        return res.status(404).json({ message: 'Transaction not found' });
      }

      if (transaction.status === 'refund_requested' || transaction.status === 'refund_pending' || transaction.status === 'refunded') {
        return res.status(400).json({ message: 'Refund already requested or processed for this transaction' });
      }

      const refundAmount = Number(amount ?? transaction.piAmount);
      if (!Number.isFinite(refundAmount) || refundAmount < 0.001 || refundAmount > Number(transaction.piAmount)) {
        return res.status(400).json({ message: `Refund amount must be between 0.001 and the original payment amount (${transaction.piAmount} Pi)` });
      }

      const transactionUser = await storage.getUser(transaction.userId);
      const recipient = await resolveA2URecipient({
        userId: transaction.userId,
        piUID: piUID || uid || transactionUser?.piUID,
        walletAddress: walletAddress || transactionUser?.walletAddress,
      });

      await storage.updateTransaction(transaction.id, {
        status: 'refund_pending',
        failureReason: reason,
      });

      console.log(`Admin ${admin.username} processing refund for transaction ${transaction.id} to Pi UID ${recipient.uid}`);

      const refundResult = await piNetworkService.createEnhancedServerTransfer(
        recipient.uid,
        refundAmount,
        `B4U Esports refund for ${transaction.id}`,
        {
          type: 'refund',
          original_transaction_id: transaction.id,
          original_payment_id: transaction.paymentId,
          reason,
          requested_by: admin.username,
          recipient_user_id: recipient.user?.id || transaction.userId,
          recipient_pi_uid: recipient.uid,
          recipient_wallet_address: recipient.walletAddress || undefined,
        },
        `refund:${transaction.id}`,
      );

      if (!refundResult) {
        await storage.updateTransaction(transaction.id, {
          status: 'refund_requested',
          failureReason: `Refund A2U failed: ${reason}`,
        });
        return res.status(502).json({ message: 'Refund A2U payment failed. Transaction left as refund_requested for retry.' });
      }

      await storage.updateTransaction(transaction.id, {
        status: 'refunded',
        failureReason: reason,
        txid: refundResult.txid,
      });

      // Dispatch In-App Notification for refund
      if (recipient.uid) {
        piNetworkService.sendInAppNotification({
          title: '💸 Refund Processed',
          body: `Your refund of ${refundAmount} Pi for transaction #${transaction.id.slice(0, 8)} has been processed!`,
          user_uid: recipient.uid,
          subroute: '/dashboard',
        }).catch(() => {});
      }

      res.json({
        success: true,
        data: {
          transactionId: transaction.id,
          status: 'refunded',
          amount: refundAmount,
          requestedBy: admin.username,
          paymentId: refundResult.paymentId,
          txid: refundResult.txid,
          recipient: {
            userId: recipient.user?.id || transaction.userId,
            piUID: recipient.uid,
            walletAddress: recipient.walletAddress || undefined,
          },
        },
      });
    } catch (error) {
      console.error('Refund request failed:', error);
      res.status(500).json({ message: 'Failed to request refund', error: (error as Error)?.message || 'Unknown error' });
    }
  });

  // Get user transactions with filtering and sorting
  app.get('/api/transactions', async (req, res) => {
    const startTime = Date.now();
    const requestId = Math.random().toString(36).substring(2, 15);
    
    console.log(`[${requestId}] Main server transactions endpoint: Request received`, {
      method: req.method,
      url: req.url,
      headers: req.headers,
      query: req.query,
      startTime: new Date().toISOString()
    });
    
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        const errorResponse = { 
          message: 'No token provided', 
          requestId 
        };
        console.log(`[${requestId}] Main server transactions endpoint: No token provided`, errorResponse);
        return res.status(401).json(errorResponse);
      }

      const decoded = jwt.verify(token, JWT_SECRET) as any;
      const userId = decoded?.userId;
      if (!userId || typeof userId !== 'string') {
        console.error('Main server transactions endpoint: Invalid userId in token', { decoded });
        return res.status(401).json({ message: 'Invalid authentication token' });
      }
      
      // Get query parameters for filtering and sorting
      const { status, sort, userId: requestedUserId } = req.query as { status?: string; sort?: 'date' | 'amount'; userId?: string };
      const normalizedStatus = typeof status === 'string' ? status.toLowerCase() : undefined;
      const filterStatus = normalizedStatus === 'all' ? 'all' : normalizedStatus || undefined;
      const isAdmin = Boolean(decoded?.isAdmin);
      const walletAccess = (await import('../server/wallet-access.js')).enforceWalletTransactionAccess({
        currentUserId: userId,
        requestedUserId,
        isAdmin,
      });
      if (!walletAccess.allowed) {
        console.warn(`[${requestId}] Main server transactions endpoint: wallet access denied`, { requestedUserId, userId, reason: walletAccess.reason });
        return res.status(403).json({ message: walletAccess.reason || 'Forbidden: transaction history is scoped to the authenticated user' });
      }
      
      console.log(`[${requestId}] Main server transactions endpoint: Query parameters`, { status, filterStatus, sort, requestedUserId });

      const transactions = await storage.getUserTransactions(userId, filterStatus, sort);
      
      const responseTime = Date.now() - startTime;
      console.log(`[${requestId}] Main server transactions endpoint: Returning transactions`, { 
        userId, 
        count: transactions.length,
        responseTime,
        success: true 
      });
      
      res.json(transactions);
    } catch (error) {
      const errorResponse = { 
        message: 'Failed to fetch transactions', 
        error: (error as Error).message,
        stack: process.env.NODE_ENV === 'development' ? (error as Error).stack : undefined,
        requestId,
        duration: Date.now() - startTime
      };
      
      console.error(`[${requestId}] Main server transactions endpoint: Fetch error`, errorResponse);
      res.status(500).json(errorResponse);
    }
  });

  // Endpoint to fetch and update user's wallet address
  app.post('/api/user/connect-wallet', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }

      // Validate JWT format before verification
      if (token.split('.').length !== 3) {
        return res.status(401).json({ message: 'Invalid token format' });
      }

      let decoded;
      try {
        // Explicitly specify the algorithm to prevent "invalid algorithm" errors
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        console.error('JWT verification error:', verifyError.message);
        console.error('Token header:', JSON.parse(Buffer.from(token.split('.')[0], 'base64').toString()));
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      
      const userId = decoded.userId;
      if (!userId) {
        return res.status(400).json({ message: 'Invalid user ID in token' });
      }

      const currentUser = await storage.getUser(userId);
      if (!currentUser) {
        return res.status(404).json({ message: 'User not found' });
      }

      // If user already has a connected wallet, return it immediately
      if (currentUser.walletAddress && currentUser.walletAddress.trim().length > 0) {
        console.log(`Connect Wallet: User ${userId} already has connected wallet: ${currentUser.walletAddress}`);
        return res.json({ 
          message: 'Wallet address connected successfully',
          walletAddress: currentUser.walletAddress.trim(),
          alreadyConnected: true
        });
      }

      // Get user's recent transactions to extract wallet address (sorted newest first)
      const userTransactions = await storage.getUserTransactions(userId);
      const completedTransactions = (userTransactions || [])
        .filter((tx: any) => ['completed', 'approved'].includes(String(tx.status || '').toLowerCase()))
        .sort((a: any, b: any) => new Date(b.createdAt || b.created_at || 0).getTime() - new Date(a.createdAt || a.created_at || 0).getTime());
      const hasCompletedPurchase = completedTransactions.length > 0;
      let walletAddress = '';
      let matchingTx: any = null;

      // Look for a completed or approved transaction with a txid, then use Stellar Horizon to get the real user wallet
      if (hasCompletedPurchase) {
        for (const transaction of completedTransactions) {
          if (!transaction.txid || transaction.txid.length <= 10) {
            continue;
          }
          try {
            console.log(`Connect Wallet: Fetching user wallet from Stellar Horizon using txid: ${transaction.txid}`);
            const stellarResponse = await fetch(`https://api.mainnet.minepi.com/transactions/${transaction.txid}`, {
              headers: { 'Accept': 'application/json' }
            });
            if (stellarResponse.ok) {
              const stellarData = await stellarResponse.json() as any;
              const candidate = String(stellarData.source_account || '').trim();
              // source_account is the wallet that SENT the Pi (the user)
              if (candidate && !isAdminWalletAddress(candidate) && isValidStellarAddress(candidate)) {
                walletAddress = candidate;
                matchingTx = transaction;
                console.log(`Connect Wallet: User wallet extracted from Stellar Horizon: ${walletAddress}`);
                break;
              }
              // Operations fallback
              if (Array.isArray(stellarData._embedded?.records)) {
                for (const op of stellarData._embedded.records) {
                  const opSource = String(op?.source_account || op?.from || '').trim();
                  if (opSource && op.type === 'payment' && !isAdminWalletAddress(opSource) && isValidStellarAddress(opSource)) {
                    walletAddress = opSource;
                    matchingTx = transaction;
                    console.log(`Connect Wallet: User wallet extracted from Stellar op: ${walletAddress}`);
                    break;
                  }
                }
                if (walletAddress) break;
              }
            } else {
              console.warn(`Connect Wallet: Stellar Horizon returned ${stellarResponse.status} for txid ${transaction.txid}`);
            }
          } catch (error) {
            console.error('Connect Wallet: Stellar Horizon API error:', error);
          }
        }
      }

      // Fallback: Check Pi payment details if Horizon lookup didn't yield a user wallet
      if (!walletAddress && hasCompletedPurchase) {
        for (const transaction of completedTransactions) {
          const paymentId = (transaction as any).paymentId || (transaction as any).payment_id;
          if (!paymentId) continue;
          try {
            const paymentDetails = await piNetworkService.getPayment(paymentId);
            if (paymentDetails) {
              const candidate = String(paymentDetails.direction === 'app_to_user' ? paymentDetails.to_address : paymentDetails.from_address || '').trim();
              if (candidate && !isAdminWalletAddress(candidate) && isValidStellarAddress(candidate)) {
                walletAddress = candidate;
                matchingTx = transaction;
                console.log(`Connect Wallet: User wallet extracted from Pi payment details for payment ${paymentId}: ${walletAddress}`);
                break;
              }
            }
          } catch (piErr) {
            console.warn('Connect Wallet: Failed to get payment details fallback:', piErr);
          }
        }
      }

      if (walletAddress) {
        const [existingUserWithWallet] = await db
          .select()
          .from(users)
          .where(and(eq(users.walletAddress, walletAddress), isNotNull(users.walletAddress), ne(users.walletAddress, ''), ne(users.id, userId)))
          .limit(1);

        const decision = evaluateWalletBinding({
          incomingWalletAddress: walletAddress,
          currentWalletAddress: currentUser?.walletAddress,
          duplicateOwnerUserId: existingUserWithWallet?.id,
          authenticatedUserId: userId,
          isAdminUser: currentUser && String(currentUser.piUID || '').trim() === OWNER_PI_UID,
          allowWalletUpdate: true,
        });

        if (!decision.allowed) {
          console.warn(`Connect Wallet: Rejected wallet binding for user ${userId}: ${decision.reason}`);
          return res.status(409).json({ error: decision.reason || 'Wallet binding rejected.' });
        }
      }

      if (!hasCompletedPurchase && !currentUser?.walletAddress) {
        return res.status(404).json({ message: 'No wallet address found. You must complete at least one purchase before you can connect your wallet. After making a purchase, your wallet address will be automatically extracted from the blockchain transaction.' });
      }

      if (!walletAddress) {
        return res.status(404).json({ message: 'No wallet address found. You must complete at least one purchase before you can connect your wallet. After making a purchase, your wallet address will be automatically extracted from the blockchain transaction.' });
      }

      // Update user's wallet address with audit trail
      const updatedUser = await storage.updateUser(userId, { 
        walletAddress,
        walletVerifiedAt: new Date(),
        walletVerifiedPaymentId: matchingTx?.paymentId || null,
        walletVerifiedTxid: matchingTx?.txid || null
      });
      if (!updatedUser) {
        return res.status(404).json({ message: 'User not found' });
      }

      // Ensure response is sent as valid JSON
      if (!res.headersSent) {
        res.json({ 
          message: 'Wallet address connected successfully',
          walletAddress: updatedUser.walletAddress
        });
      }
    } catch (error) {
      console.error('Connect wallet error:', error);
      // Ensure we always return valid JSON
      if (!res.headersSent) {
        res.status(500).json({ message: 'Failed to connect wallet: ' + (error instanceof Error ? error.message : 'Unknown error') });
      }
    }
  });

  // Get active user subscriptions
  app.get('/api/user/subscriptions', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }

      if (token.split('.').length !== 3) {
        return res.status(401).json({ message: 'Invalid token format' });
      }

      let decoded;
      try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        console.error('JWT verification error:', verifyError.message);
        return res.status(401).json({ message: 'Invalid token signature' });
      }

      const userId = decoded.userId;
      if (!userId) {
        return res.status(400).json({ message: 'Invalid user ID in token' });
      }

      const client = await pool.connect();
      try {
        const result = await client.query(
          `SELECT 
            id,
            user_id,
            sub_id,
            status,
            subscription_type,
            subscription_name,
            subscription_duration,
            amount_pi,
            expires_at,
            last_processed_at,
            created_at,
            updated_at,
            user_name,
            user_email,
            user_game_ign,
            user_game_uid,
            user_team_name,
            CASE 
              WHEN status = 'active' AND expires_at > NOW() THEN true
              ELSE false
            END as is_currently_active,
            CASE 
              WHEN status = 'active' AND expires_at > NOW() 
              THEN expires_at - NOW()
              ELSE NULL
            END as remaining_duration
          FROM pi_subscriptions
          WHERE user_id = $1
          ORDER BY 
            CASE WHEN status = 'active' AND expires_at > NOW() THEN 0 ELSE 1 END,
            created_at DESC`,
          [userId]
        );

        const subscriptions = result.rows.map((row: any) => ({
          id: row.id,
          subscriptionType: row.subscription_type,
          subscriptionName: row.subscription_name,
          subscriptionDuration: row.subscription_duration,
          status: row.is_currently_active ? 'active' : (row.status === 'active' ? 'expired' : row.status),
          amountPi: row.amount_pi,
          activeSince: (row.last_processed_at || row.created_at) ? new Date(row.last_processed_at || row.created_at).toISOString() : null,
          activeUntil: row.expires_at ? new Date(row.expires_at).toISOString() : null,
          isCurrentlyActive: row.is_currently_active,
          remainingDuration: row.remaining_duration ? {
            days: Math.floor(row.remaining_duration.days || 0),
            hours: Math.floor(row.remaining_duration.hours || 0),
          } : null,
          userName: row.user_name,
          userEmail: row.user_email,
          userGameIgn: row.user_game_ign,
          userGameUid: row.user_game_uid,
          userTeamName: row.user_team_name,
          createdAt: row.created_at,
        }));

        res.json({ subscriptions });
      } finally {
        client.release();
      }
    } catch (error) {
      console.error('Fetch subscriptions error:', error);
      res.status(500).json({
        message: 'Failed to fetch subscriptions',
        subscriptions: [],
      });
    }
  });

  // New endpoint to fetch user's Pi wallet balance
  app.get('/api/user/balance', async (req, res) => {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) {
        return res.status(401).json({ message: 'No token provided' });
      }

      // Validate JWT format before verification
      if (token.split('.').length !== 3) {
        return res.status(401).json({ message: 'Invalid token format' });
      }

      let decoded;
      try {
        // Explicitly specify the algorithm to prevent "invalid algorithm" errors
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        console.error('JWT verification error:', verifyError.message);
        console.error('Token header:', JSON.parse(Buffer.from(token.split('.')[0], 'base64').toString()));
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      
      const userId = decoded.userId;

      // Get user to fetch wallet address
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      // Check if user has a wallet address; if not, attempt auto-resolution from completed purchases
      if (!user.walletAddress) {
        try {
          const userTxs = await storage.getUserTransactions(userId, 'completed');
          const txWithHorizon = userTxs.find(t => t.txid && t.txid.length > 10 && !t.txid.startsWith('manual_'));
          if (txWithHorizon && txWithHorizon.txid) {
            const stellarResponse = await fetch(`https://api.mainnet.minepi.com/transactions/${txWithHorizon.txid}`, {
              headers: { 'Accept': 'application/json' }
            });
            if (stellarResponse.ok) {
              const stellarData = await stellarResponse.json() as any;
              const extractedWallet = stellarData.source_account;
              if (extractedWallet && !isAdminWalletAddress(extractedWallet)) {
                const [existingUserWithWallet] = await db
                  .select()
                  .from(users)
                  .where(and(eq(users.walletAddress, extractedWallet), isNotNull(users.walletAddress), ne(users.walletAddress, ''), ne(users.id, userId)))
                  .limit(1);

                const decision = evaluateWalletBinding({
                  incomingWalletAddress: extractedWallet,
                  currentWalletAddress: user.walletAddress,
                  duplicateOwnerUserId: existingUserWithWallet?.id,
                  authenticatedUserId: userId,
                  isAdminUser: String(user.piUID || '').trim() === OWNER_PI_UID,
                  allowWalletUpdate: true,
                });

                if (decision.allowed) {
                  await storage.updateUser(userId, {
                    walletAddress: extractedWallet,
                    walletVerifiedAt: new Date(),
                    walletVerifiedTxid: txWithHorizon.txid,
                    walletVerifiedPaymentId: txWithHorizon.paymentId || null
                  });
                  user.walletAddress = extractedWallet;
                  console.log(`Auto-resolved and bound wallet for user ${user.username}: ${extractedWallet}`);
                }
              }
            }
          }
        } catch (autoErr: any) {
          console.warn('/api/user/balance auto-resolve wallet error:', autoErr?.message || autoErr);
        }
      }

      if (!user.walletAddress) {
        return res.status(404).json({ 
          message: 'No wallet address found. Please complete a transaction first to connect your wallet.',
          balance: null
        });
      }

      // Fetch wallet balance using Pi Network service
      const balance = await piNetworkService.getPiBalance(user.walletAddress);
      
      if (balance === null) {
        return res.status(500).json({ 
          message: 'Failed to fetch wallet balance. Please try again later.',
          balance: null
        });
      }

      res.json({ 
        message: 'Wallet balance fetched successfully',
        balance: balance,
        walletAddress: user.walletAddress
      });
    } catch (error) {
      console.error('Fetch balance error:', error);
      res.status(500).json({ 
        message: 'Failed to fetch wallet balance',
        balance: null
      });
    }
  });

  // Admin endpoints
  app.get('/api/admin/analytics', authenticateAdmin, async (req, res) => {
    try {
      const analytics = await storage.getAnalytics();
      res.json(analytics);
    } catch (error) {
      console.error('Analytics fetch error:', error);
      res.status(500).json({ message: 'Failed to fetch analytics' });
    }
  });

  // Public analytics endpoint to show overall platform metrics
  app.get('/api/analytics', async (req, res) => {
    try {
      const analytics = await storage.getAnalytics();
      // Only return public metrics
      res.json({
        totalUsers: analytics.totalUsers,
        lifetimeLoggedInUsers: analytics.lifetimeLoggedInUsers,
        totalTransactions: analytics.totalTransactions,
        totalRevenue: analytics.totalRevenue
      });
    } catch (error) {
      console.error('Public analytics fetch error:', error);
      res.status(500).json({ message: 'Failed to fetch analytics' });
    }
  });

  // Token redemption endpoint
  app.post('/api/user/redeem-tokens', async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader) {
        return res.status(401).json({ message: 'No authorization header' });
      }

      const token = authHeader.replace('Bearer ', '');
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      const userId = decoded.userId;
      
      const amount = Number(req.body.amount ?? req.body.tokensToRedeem);
      
      if (!amount || amount <= 0) {
        return res.status(400).json({ message: 'Valid amount is required' });
      }

      // Hand off to the redemption engine. The engine resolves verified Pi UID from the authenticated user.
      const request = await redemptionEngine.requestRedemption(userId, amount);

      res.json({ 
        success: true, 
        message: 'Redemption request submitted successfully',
        request 
      });
    } catch (error: any) {
      console.error('Token redemption error:', error);
      res.status(500).json({ message: error.message || 'Token redemption failed' });
    }
  });


  // Admin Routes for Redemptions
  app.post('/api/admin/redemptions/:id/approve', authenticateAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { notes } = req.body;
      const updated = await redemptionEngine.approveRedemption(id, notes || '');
      res.json({ success: true, request: updated });
    } catch (error: any) {
      console.error('Approve redemption error:', error);
      res.status(500).json({ message: error.message || 'Approval failed' });
    }
  });

  app.post('/api/admin/redemptions/:id/reject', authenticateAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const { notes } = req.body;
      const updated = await redemptionEngine.rejectRedemption(id, notes || '');
      res.json({ success: true, request: updated });
    } catch (error: any) {
      console.error('Reject redemption error:', error);
      res.status(500).json({ message: error.message || 'Rejection failed' });
    }
  });

  app.get('/api/admin/redemptions', authenticateAdmin, async (req, res) => {
    try {
      // Fetch all redemption requests for admin panel
      const { db } = await import('./db.js');
      const { redemptionRequests, users } = await import('../shared/schema.js');
      const { desc, eq } = await import('drizzle-orm');

      const requests = await db.select({
        id: redemptionRequests.id,
        userId: redemptionRequests.userId,
        username: users.username,
        b4utAmount: redemptionRequests.b4utAmount,
        piAmount: redemptionRequests.piAmount,
        status: redemptionRequests.status,
        walletAddress: redemptionRequests.walletAddress,
        createdAt: redemptionRequests.createdAt,
      })
      .from(redemptionRequests)
      .leftJoin(users, eq(redemptionRequests.userId, users.id))
      .orderBy(desc(redemptionRequests.createdAt));

      res.json(requests);
    } catch (error: any) {
      console.error('Fetch redemptions error:', error);
      res.status(500).json({ message: 'Failed to fetch redemptions' });
    }
  });

  // Tournament Prize Claims (Player Submit)
  app.post('/api/tournaments/claim-reward', async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader) {
        return res.status(401).json({ message: 'No authorization header' });
      }
      const token = authHeader.replace('Bearer ', '');
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      const userId = decoded.userId;

      await pool.query(`
        CREATE TABLE IF NOT EXISTS tournament_prize_claims (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          tournament_id varchar NOT NULL,
          tournament_title text,
          user_id varchar NOT NULL REFERENCES app_users(id),
          team_id varchar,
          team_name text,
          player_ign text,
          claim_type varchar(50) NOT NULL,
          rank varchar(20),
          pi_amount numeric(10,4) NOT NULL,
          status varchar(20) NOT NULL DEFAULT 'pending',
          pi_uid text,
          wallet_address text,
          txid text,
          admin_notes text,
          created_at timestamp DEFAULT now(),
          updated_at timestamp DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_tournament_prize_claims_tournament ON tournament_prize_claims(tournament_id);
        CREATE INDEX IF NOT EXISTS idx_tournament_prize_claims_user ON tournament_prize_claims(user_id);
        CREATE INDEX IF NOT EXISTS idx_tournament_prize_claims_status ON tournament_prize_claims(status);
      `);

      const body = req.body || {};
      const tournamentId = body.tournamentId;
      const tournamentTitle = body.tournamentTitle;
      const teamId = body.teamId;
      const teamName = body.teamName;
      const playerIgn = body.playerIgn;
      const claimType = body.claimType;
      const rank = body.rank;
      const rawPi = body.piAmount ?? body.prizePi ?? body.prize;

      if (!tournamentId || !claimType || rawPi == null) {
        return res.status(400).json({ message: 'tournamentId, claimType, and prize amount are required' });
      }

      const parsedPi = parseFloat(String(rawPi).replace(/[^\d.]/g, ''));
      if (!Number.isFinite(parsedPi) || parsedPi <= 0) {
        return res.status(400).json({ message: 'Invalid prize amount' });
      }

      const userResult = await pool.query(
        `SELECT id, username, pi_uid, wallet_address, is_profile_verified FROM app_users WHERE id = $1`,
        [userId]
      );
      if (userResult.rows.length === 0) {
        return res.status(404).json({ message: 'User not found' });
      }
      const user = userResult.rows[0];
      if (!user.is_profile_verified && !user.pi_uid) {
        return res.status(403).json({ message: 'Please connect your Pi account or complete your profile verification before claiming rewards' });
      }

      const existingClaim = await pool.query(
        `SELECT id, status, pi_amount, created_at FROM tournament_prize_claims 
         WHERE tournament_id = $1 AND user_id = $2 AND claim_type = $3 LIMIT 1`,
        [String(tournamentId), userId, String(claimType)]
      );

      if (existingClaim.rows.length > 0) {
        const existing = existingClaim.rows[0];
        if (existing.status !== 'rejected') {
          return res.status(409).json({
            message: `You have already submitted a ${String(claimType).replace(/_/g, ' ')} reward claim for this tournament. Current status: ${existing.status}.`,
            claim: existing,
          });
        }
      }

      const claimId = randomUUID();
      const insertResult = await pool.query(
        `INSERT INTO tournament_prize_claims (
           id, tournament_id, tournament_title, user_id, team_id, team_name,
           player_ign, claim_type, rank, pi_amount, status, pi_uid, wallet_address,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11, $12, now(), now())
         RETURNING *`,
        [
          claimId,
          String(tournamentId),
          tournamentTitle ? String(tournamentTitle) : 'PUBG Mobile Arena',
          userId,
          teamId ? String(teamId) : null,
          teamName ? String(teamName) : null,
          playerIgn ? String(playerIgn) : user.username,
          String(claimType),
          rank ? String(rank) : null,
          parsedPi,
          user.pi_uid || null,
          user.wallet_address || null,
        ]
      );

      console.log(`[info] Tournament prize claim successfully created: ID=${claimId}, User=${userId}, ClaimType=${claimType}, Amount=${parsedPi} Pi, PiUID=${user.pi_uid || 'none'}`);

      try {
        await pool.query(
          `INSERT INTO app_notifications (id, user_id, title, message, type, read, created_at)
           VALUES ($1, $2, $3, $4, 'prize', false, now())`,
          [
            randomUUID(),
            userId,
            '🏆 Tournament Prize Claim Submitted',
            `Your claim for ${parsedPi} Pi (${String(claimType).replace(/_/g, ' ')}) has been submitted to the admin payouts desk.`,
          ]
        );
      } catch (_) {}

      res.status(201).json({
        success: true,
        message: 'Tournament prize claim submitted! It is now pending admin review in the payouts desk.',
        claim: insertResult.rows[0],
      });
    } catch (error: any) {
      console.error('Tournament claim reward error:', error);
      res.status(500).json({ message: 'Failed to submit tournament claim', error: error.message });
    }
  });

  // Tournament Prize Claims (Player Claims List)
  app.get('/api/tournaments/:tournamentId/my-claims', async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader) {
        return res.status(401).json({ message: 'No authorization header' });
      }
      const token = authHeader.replace('Bearer ', '');
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      const userId = decoded.userId;
      const { tournamentId } = req.params;

      const result = await pool.query(
        `SELECT id, tournament_id AS "tournamentId", claim_type AS "claimType", rank, pi_amount AS "piAmount", pi_amount AS "prizePi", status, txid, created_at AS "createdAt"
         FROM tournament_prize_claims
         WHERE tournament_id = $1 AND user_id = $2
         ORDER BY created_at DESC`,
        [tournamentId, userId]
      );
      res.json(result.rows);
    } catch (error: any) {
      console.error('Fetch user tournament claims error:', error);
      res.status(500).json({ message: 'Failed to fetch tournament claims', error: error.message });
    }
  });

  // Admin Routes for Tournament Prize Claims
  app.get('/api/admin/tournament-claims', authenticateAdmin, async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          c.id,
          c.tournament_id AS "tournamentId",
          COALESCE(c.tournament_title, t.title, 'PUBG Mobile Arena') AS "tournamentTitle",
          c.user_id AS "userId",
          COALESCE(u.username, 'Pioneer') AS "username",
          c.team_id AS "teamId",
          COALESCE(c.team_name, 'Registered Team') AS "teamName",
          COALESCE(c.player_ign, 'Player') AS "playerIgn",
          c.claim_type AS "claimType",
          c.rank,
          c.pi_amount AS "piAmount",
          c.status,
          COALESCE(c.pi_uid, u.pi_uid) AS "piUID",
          COALESCE(c.wallet_address, u.wallet_address) AS "walletAddress",
          c.txid,
          c.admin_notes AS "adminNotes",
          c.created_at AS "createdAt",
          c.updated_at AS "updatedAt"
        FROM tournament_prize_claims c
        LEFT JOIN app_users u ON u.id = c.user_id
        LEFT JOIN tournaments t ON t.id = c.tournament_id
        ORDER BY c.created_at DESC
      `);
      res.json(result.rows);
    } catch (error: any) {
      console.error('Fetch admin tournament claims error:', error);
      res.status(500).json({ message: 'Failed to fetch tournament claims', error: error.message });
    }
  });

  app.post('/api/admin/tournament-claims/:id/approve', authenticateAdmin, async (req, res) => {
    const client = await pool.connect();
    try {
      const { id } = req.params;
      const notes = String(req.body?.notes || 'Approved via Admin Panel');

      await client.query('BEGIN');
      const claimResult = await client.query(
        `SELECT * FROM tournament_prize_claims WHERE id = $1 FOR UPDATE`,
        [id]
      );

      if (claimResult.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ message: 'Tournament prize claim not found' });
      }

      const claim = claimResult.rows[0];
      if (claim.status !== 'pending') {
        await client.query('ROLLBACK');
        return res.status(400).json({ message: 'Tournament prize claim has already been processed' });
      }

      const updatedResult = await client.query(
        `UPDATE tournament_prize_claims
         SET status = 'approved', admin_notes = $1, updated_at = now()
         WHERE id = $2
         RETURNING *`,
        [notes, id]
      );

      const userResult = await client.query(
        `SELECT id, pi_uid, wallet_address, username FROM app_users WHERE id = $1`,
        [claim.user_id]
      );
      const user = userResult.rows[0];
      const piUID = claim.pi_uid || user?.pi_uid;

      if (!piUID || Number(claim.pi_amount) <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          code: 'A2U_RECIPIENT_INVALID',
          message: 'A valid Pi account and prize amount are required. The claim remains pending.',
        });
      }

      try {
        const a2uResult = await piNetworkService.processFullA2UPayment({
          amount: Number(claim.pi_amount),
          memo: `B4U Esports Tournament Prize — ${claim.claim_type} (${claim.tournament_title || 'Tournament'})`,
          metadata: {
            type: 'tournament_prize',
            claimId: id,
            tournamentId: claim.tournament_id,
            rank: claim.rank,
            userId: claim.user_id,
          },
          uid: piUID,
        }, `tournament_claim:${id}`);

        const completedResult = await client.query(
          `UPDATE tournament_prize_claims
           SET status = 'completed', txid = $1, admin_notes = $2, updated_at = now()
           WHERE id = $3
           RETURNING *`,
          [a2uResult.txid, `A2U payment sent. TxID: ${a2uResult.txid}`, id]
        );
        updatedResult.rows[0] = completedResult.rows[0];
        console.log('✅ Tournament prize A2U payment sent successfully', { amount: claim.pi_amount, txid: a2uResult.txid });
      } catch (a2uError: any) {
        console.error('A2U tournament prize payment error:', a2uError.message);
        await client.query('ROLLBACK');
        if (a2uError.code === 'PI_A2U_FEATURE_NOT_AVAILABLE') {
          return res.status(503).json({
            success: false,
            code: 'PI_A2U_FEATURE_NOT_AVAILABLE',
            message: 'Pi Network has not enabled A2U payouts for this app. The claim remains pending.',
          });
        }
        return res.status(502).json({
          success: false,
          code: 'A2U_PAYOUT_FAILED',
          message: a2uError.message || 'Pi did not complete the payout. The claim remains pending.',
        });
      }

      try {
        await client.query(
          `INSERT INTO app_notifications (id, user_id, title, message, type, read, created_at)
           VALUES ($1, $2, $3, $4, 'prize', false, now())`,
          [
            randomUUID(),
            claim.user_id,
            '🎉 Tournament Prize Approved!',
            `Your prize of ${claim.pi_amount} Pi for ${claim.tournament_title || 'PUBG Mobile Arena'} has been approved!`,
          ]
        );
      } catch (_) {}

      await client.query('COMMIT');
      res.json({ success: true, claim: updatedResult.rows[0] });
    } catch (error: any) {
      await client.query('ROLLBACK');
      console.error('Approve tournament claim error:', error);
      res.status(500).json({ message: error.message || 'Approval failed' });
    } finally {
      client.release();
    }
  });

  app.post('/api/admin/tournament-claims/:id/reject', authenticateAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const notes = String(req.body?.notes || 'Rejected via Admin Panel');
      const updatedResult = await pool.query(
        `UPDATE tournament_prize_claims
         SET status = 'rejected', admin_notes = $1, updated_at = now()
         WHERE id = $2 AND status = 'pending'
         RETURNING *`,
        [notes, id]
      );
      if (updatedResult.rows.length === 0) {
        return res.status(400).json({ message: 'Claim not found or already processed' });
      }
      res.json({ success: true, claim: updatedResult.rows[0] });
    } catch (error: any) {
      console.error('Reject tournament claim error:', error);
      res.status(500).json({ message: error.message || 'Rejection failed' });
    }
  });

  app.get('/api/admin/transactions', authenticateAdmin, async (req, res) => {
    try {
      const transactions = await storage.getAllTransactions();
      const mapped = transactions.map((t: any) => ({
        ...t,
        proofUrl: t.proofUrl || t.metadata?.paymentProof?.url || null,
        proofType: t.proofType || t.metadata?.paymentProof?.type || null,
        proofNotes: t.proofNotes || t.metadata?.paymentProof?.notes || null,
      }));
      res.json(mapped);
    } catch (error) {
      console.error('Admin transactions fetch error:', error);
      res.status(500).json({ message: 'Failed to fetch transactions' });
    }
  });

  app.get('/api/admin/packages', authenticateAdmin, async (req, res) => {
    try {
      const packages = await storage.getPackages();
      res.json(packages);
    } catch (error) {
      console.error('Admin packages fetch error:', error);
      res.status(500).json({ message: 'Failed to fetch packages' });
    }
  });

  app.post('/api/admin/packages', authenticateAdmin, async (req, res) => {
    try {
      const packageData = insertPackageSchema.parse(req.body);
      const newPackage = await storage.createPackage(packageData);
      res.json(newPackage);
    } catch (error) {
      console.error('Package creation error:', error);
      res.status(500).json({ message: 'Failed to create package' });
    }
  });

  app.put('/api/admin/packages/:id', authenticateAdmin, async (req, res) => {
    try {
      const { id } = req.params;
      const updateData = req.body;
      const updatedPackage = await storage.updatePackage(id, updateData);
      
      if (!updatedPackage) {
        return res.status(404).json({ message: 'Package not found' });
      }
      
      res.json(updatedPackage);
    } catch (error) {
      console.error('Package update error:', error);
      res.status(500).json({ message: 'Failed to update package' });
    }
  });

  // Clear packages endpoint (for development/testing)
  app.delete('/api/clear-packages', async (req, res) => {
    try {
      // Delete all packages
      const packages = await storage.getPackages();
      for (const pkg of packages) {
        await storage.updatePackage(pkg.id, { isActive: false });
      }
      
      res.json({ message: 'Packages cleared successfully' });
    } catch (error) {
      console.error('Package clearing error:', error);
      res.status(500).json({ message: 'Package clearing failed' });
    }
  });

  // Seed packages endpoint (for development/testing)
  app.post('/api/seed-packages', async (req, res) => {
    try {
      console.log('Seeding packages...');

      // Get existing packages to check for duplicates
      const existingPackages = dedupePackages(await storage.getPackages());

      // Create default PUBG packages
      const pubgPackages = [
        {
          game: 'PUBG',
          name: 'PUBG Tournament Entry',
          inGameAmount: 0,
          usdtValue: '5.0000',
          image: '',
          isActive: true,
        },
        // {
        //   game: 'PUBG',
        //   name: '0.06 UC',
        //   inGameAmount: 1,  // Changed from 0.06 to 1 since inGameAmount is an integer
        //   usdtValue: '0.001',
        //   image: '',
        //   isActive: false,  // Deactivated by default - can be activated when needed
        // },
        {
          game: 'PUBG',
          name: '60 UC',
          inGameAmount: 60,
          usdtValue: '1.5000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '325 UC',
          inGameAmount: 325,
          usdtValue: '6.5000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '660 UC',
          inGameAmount: 660,
          usdtValue: '12.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '1800 UC',
          inGameAmount: 1800,
          usdtValue: '25.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '3850 UC',
          inGameAmount: 3850,
          usdtValue: '49.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '8100 UC',
          inGameAmount: 8100,
          usdtValue: '96.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '16200 UC',
          inGameAmount: 16200,
          usdtValue: '186.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '24300 UC',
          inGameAmount: 24300,
          usdtValue: '278.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '32400 UC',
          inGameAmount: 32400,
          usdtValue: '369.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'PUBG',
          name: '40500 UC',
          inGameAmount: 40500,
          usdtValue: '459.0000',
          image: '',
          isActive: true,
        }
      ];

      // Create default MLBB packages
      const mlbbPackages = [
        {
          game: 'MLBB',
          name: '56 Diamonds',
          inGameAmount: 56,
          usdtValue: '3.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'MLBB',
          name: '278 Diamonds',
          inGameAmount: 278,
          usdtValue: '6.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'MLBB',
          name: '571 Diamonds',
          inGameAmount: 571,
          usdtValue: '11.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'MLBB',
          name: '1783 Diamonds',
          inGameAmount: 1783,
          usdtValue: '33.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'MLBB',
          name: '3005 Diamonds',
          inGameAmount: 3005,
          usdtValue: '52.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'MLBB',
          name: '6012 Diamonds',
          inGameAmount: 6012,
          usdtValue: '99.0000',
          image: '',
          isActive: true,
        },
        {
          game: 'MLBB',
          name: '12000 Diamonds',
          inGameAmount: 12000,
          usdtValue: '200.0000',
          image: '',
          isActive: true,
        }
      ];

      // Create default COC packages
      const cocPackages = [
        {
          game: 'COC',
          name: 'Gold Pass',
          inGameAmount: 1,
          usdtValue: '9.0000',
          image: '',
          isActive: true,
        }
      ];

      // Create default Robux packages
      const robuxPackages = [
        {
          game: 'ROBUX',
          name: '40 Robux',
          inGameAmount: 40,
          usdtValue: '1.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        },
        {
          game: 'ROBUX',
          name: '80 Robux',
          inGameAmount: 80,
          usdtValue: '1.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        },
        {
          game: 'ROBUX',
          name: '400 Robux',
          inGameAmount: 400,
          usdtValue: '5.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        },
        {
          game: 'ROBUX',
          name: '800 Robux',
          inGameAmount: 800,
          usdtValue: '10.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        },
        {
          game: 'ROBUX',
          name: '1700 Robux',
          inGameAmount: 1700,
          usdtValue: '20.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        },
        {
          game: 'ROBUX',
          name: '4500 Robux',
          inGameAmount: 4500,
          usdtValue: '51.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        },
        {
          game: 'ROBUX',
          name: '10000 Robux',
          inGameAmount: 10000,
          usdtValue: '101.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        },
        {
          game: 'ROBUX',
          name: '22500 Robux',
          inGameAmount: 22500,
          usdtValue: '201.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png',
          isActive: true,
        }
      ];

      // Create default NEW STATE packages
      const newstatePackages = [
        {
          game: 'NEWSTATE',
          name: '300 NC',
          inGameAmount: 300,
          usdtValue: '1.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg',
          isActive: true,
        },
        {
          game: 'NEWSTATE',
          name: '1580 NC',
          inGameAmount: 1580,
          usdtValue: '5.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg',
          isActive: true,
        },
        {
          game: 'NEWSTATE',
          name: '3850 NC',
          inGameAmount: 3850,
          usdtValue: '12.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg',
          isActive: true,
        },
        {
          game: 'NEWSTATE',
          name: '10230 NC',
          inGameAmount: 10230,
          usdtValue: '32.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg',
          isActive: true,
        },
        {
          game: 'NEWSTATE',
          name: '16800 NC',
          inGameAmount: 16800,
          usdtValue: '51.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg',
          isActive: true,
        },
        {
          game: 'NEWSTATE',
          name: '35000 NC',
          inGameAmount: 35000,
          usdtValue: '101.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg',
          isActive: true,
        }
      ];

      // Create default FREE FIRE packages
      const freefirePackages = [
        {
          game: 'FREEFIRE',
          name: '110 Diamonds',
          inGameAmount: 110,
          usdtValue: '2.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg',
          isActive: true,
        },
        {
          game: 'FREEFIRE',
          name: '210 Diamonds',
          inGameAmount: 210,
          usdtValue: '3.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg',
          isActive: true,
        },
        {
          game: 'FREEFIRE',
          name: '530 Diamonds',
          inGameAmount: 530,
          usdtValue: '6.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg',
          isActive: true,
        },
        {
          game: 'FREEFIRE',
          name: '1080 Diamonds',
          inGameAmount: 1080,
          usdtValue: '11.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg',
          isActive: true,
        },
        {
          game: 'FREEFIRE',
          name: '2200 Diamonds',
          inGameAmount: 2200,
          usdtValue: '22.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg',
          isActive: true,
        },
        {
          game: 'FREEFIRE',
          name: '5600 Diamonds',
          inGameAmount: 5600,
          usdtValue: '55.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg',
          isActive: true,
        }
      ];

      // Create default TikTok Coins packages
      const tiktokCoinsPackages = [
        {
          game: 'TIKTOK_COINS',
          name: '70 Coins',
          inGameAmount: 70,
          usdtValue: '1.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '350 Coins',
          inGameAmount: 350,
          usdtValue: '4.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '700 Coins',
          inGameAmount: 700,
          usdtValue: '10.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '1400 Coins',
          inGameAmount: 1400,
          usdtValue: '18.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '2000 Coins',
          inGameAmount: 2000,
          usdtValue: '26.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '3500 Coins',
          inGameAmount: 3500,
          usdtValue: '45.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '5000 Coins',
          inGameAmount: 5000,
          usdtValue: '64.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '7000 Coins',
          inGameAmount: 7000,
          usdtValue: '88.5000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_COINS',
          name: '17500 Coins',
          inGameAmount: 17500,
          usdtValue: '220.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png',
          isActive: true,
        }
      ];

      // Create default TikTok Followers packages
      const tiktokFollowersPackages = [
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '100 Followers',
          inGameAmount: 100,
          usdtValue: '2.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '1000 Followers',
          inGameAmount: 1000,
          usdtValue: '7.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '1500 Followers',
          inGameAmount: 1500,
          usdtValue: '10.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '2000 Followers',
          inGameAmount: 2000,
          usdtValue: '11.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '5000 Followers',
          inGameAmount: 5000,
          usdtValue: '25.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '10000 Followers',
          inGameAmount: 10000,
          usdtValue: '48.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '50000 Followers',
          inGameAmount: 50000,
          usdtValue: '225.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_FOLLOWERS',
          name: '100000 Followers',
          inGameAmount: 100000,
          usdtValue: '450.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png',
          isActive: true,
        }
      ];

      // Create default TikTok Monetization Views packages
      const tiktokViewsPackages = [
        {
          game: 'TIKTOK_VIEWS',
          name: '30000 Views',
          inGameAmount: 30000,
          usdtValue: '55.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_VIEWS',
          name: '50000 Views',
          inGameAmount: 50000,
          usdtValue: '85.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png',
          isActive: true,
        },
        {
          game: 'TIKTOK_VIEWS',
          name: '100000 Views',
          inGameAmount: 100000,
          usdtValue: '200.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png',
          isActive: true,
        }
      ];

      // Create default YouTube Subscribers packages
      const youtubeSubsPackages = [
        {
          game: 'YOUTUBE_SUBS',
          name: '100 Subscribers',
          inGameAmount: 100,
          usdtValue: '6.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png',
          isActive: true,
        },
        {
          game: 'YOUTUBE_SUBS',
          name: '500 Subscribers',
          inGameAmount: 500,
          usdtValue: '22.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png',
          isActive: true,
        },
        {
          game: 'YOUTUBE_SUBS',
          name: '1000 Subscribers',
          inGameAmount: 1000,
          usdtValue: '42.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png',
          isActive: true,
        },
        {
          game: 'YOUTUBE_SUBS',
          name: '5000 Subscribers',
          inGameAmount: 5000,
          usdtValue: '185.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png',
          isActive: true,
        }
      ];

      // Create default YouTube Watch Time packages
      const youtubeWatchTimePackages = [
        {
          game: 'YOUTUBE_WATCHTIME',
          name: '2000 WT',
          inGameAmount: 2000,
          usdtValue: '38.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg',
          isActive: true,
        },
        {
          game: 'YOUTUBE_WATCHTIME',
          name: '4000 WT',
          inGameAmount: 4000,
          usdtValue: '69.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg',
          isActive: true,
        }
      ];

      // Create default Facebook Likes & Followers packages
      const facebookPackages = [
        {
          game: 'FACEBOOK',
          name: '500 Likes + Followers',
          inGameAmount: 500,
          usdtValue: '4.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png',
          isActive: true,
        },
        {
          game: 'FACEBOOK',
          name: '1000 Likes + Followers',
          inGameAmount: 1000,
          usdtValue: '8.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png',
          isActive: true,
        },
        {
          game: 'FACEBOOK',
          name: '1500 Likes + Followers',
          inGameAmount: 1500,
          usdtValue: '10.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png',
          isActive: true,
        }
      ];

      // Create default Instagram Followers packages
      const instagramPackages = [
        {
          game: 'INSTAGRAM',
          name: '100 Followers',
          inGameAmount: 100,
          usdtValue: '4.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        },
        {
          game: 'INSTAGRAM',
          name: '300 Followers',
          inGameAmount: 300,
          usdtValue: '5.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        },
        {
          game: 'INSTAGRAM',
          name: '500 Followers',
          inGameAmount: 500,
          usdtValue: '6.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        },
        {
          game: 'INSTAGRAM',
          name: '1000 Followers',
          inGameAmount: 1000,
          usdtValue: '7.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        },
        {
          game: 'INSTAGRAM',
          name: '1500 Followers',
          inGameAmount: 1500,
          usdtValue: '8.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        },
        {
          game: 'INSTAGRAM',
          name: '2000 Followers',
          inGameAmount: 2000,
          usdtValue: '10.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        },
        {
          game: 'INSTAGRAM',
          name: '5000 Followers',
          inGameAmount: 5000,
          usdtValue: '15.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        },
        {
          game: 'INSTAGRAM',
          name: '10000 Followers',
          inGameAmount: 10000,
          usdtValue: '20.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg',
          isActive: true,
        }
      ];

      // Create default Netflix packages
      const netflixPackages = [
        {
          game: 'NETFLIX',
          name: '1 Month Subscription',
          inGameAmount: 1,
          usdtValue: '3.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/netflix-logo.png',
          isActive: true,
        }
      ];

      // Create default Canva packages
      const canvaPackages = [
        {
          game: 'CANVA',
          name: 'Lifetime Pro Subscription',
          inGameAmount: 1,
          usdtValue: '3.0000',
          image: 'https://b4uesports.com/wp-content/uploads/2026/03/canva.jpg',
          isActive: true,
        }
      ];

      // Insert all packages, checking for existing ones first
      const allPackages = [...pubgPackages, ...mlbbPackages, ...cocPackages, ...robuxPackages, ...newstatePackages, ...freefirePackages, ...tiktokCoinsPackages, ...tiktokFollowersPackages, ...tiktokViewsPackages, ...youtubeSubsPackages, ...youtubeWatchTimePackages, ...facebookPackages, ...instagramPackages, ...netflixPackages, ...canvaPackages];
      const createdPackages = [];

      for (const pkg of allPackages) {
        // Check for existing package with same name and game before creating
        const existingPackage = existingPackages.find(
          p => p.name === pkg.name && p.game === pkg.game
        );
        
        if (!existingPackage) {
          const createdPackage = await storage.createPackage(pkg);
          createdPackages.push(createdPackage);
        } else {
          console.log(`Package ${pkg.name} for ${pkg.game} already exists, skipping creation`);
        }
      }

      res.json({ 
        message: 'Packages seeded successfully', 
        packages: createdPackages 
      });
    } catch (error) {
      console.error('Package seeding error:', error);
      res.status(500).json({ message: 'Package seeding failed' });
    }
  });

  // Create default packages if none exist
  const existingPackages = await storage.getPackages();
  console.log(`Found ${existingPackages.length} existing packages`);
  
  // Check which game types need packages added
  const gamesWithPackages = new Set(existingPackages.map(p => p.game));
  const allGames = ['PUBG', 'MLBB', 'COC', 'PUBGKR', 'ROBUX', 'NEWSTATE', 'FREEFIRE', 'TIKTOK_COINS', 'TIKTOK_FOLLOWERS', 'TIKTOK_VIEWS', 'YOUTUBE_SUBS', 'YOUTUBE_WATCHTIME', 'FACEBOOK', 'INSTAGRAM', 'NETFLIX', 'CANVA', 'PUBG_SUBSCRIPTION'];
  
  let packagesAdded = 0;
  
  // Only create packages if database is completely empty OR specific games are missing
  if (existingPackages.length === 0 || !allGames.every(game => gamesWithPackages.has(game))) {
    console.log('Creating missing packages...');
    
    const packagesToCreate = [];
    
    // Add ROBUX packages if missing
    if (!gamesWithPackages.has('ROBUX')) {
      packagesToCreate.push(...[
        { game: 'ROBUX', name: '40 Robux', inGameAmount: 40, usdtValue: '1.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
        { game: 'ROBUX', name: '80 Robux', inGameAmount: 80, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
        { game: 'ROBUX', name: '400 Robux', inGameAmount: 400, usdtValue: '5.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
        { game: 'ROBUX', name: '800 Robux', inGameAmount: 800, usdtValue: '10.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
        { game: 'ROBUX', name: '1700 Robux', inGameAmount: 1700, usdtValue: '20.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
        { game: 'ROBUX', name: '4500 Robux', inGameAmount: 4500, usdtValue: '51.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
        { game: 'ROBUX', name: '10000 Robux', inGameAmount: 10000, usdtValue: '101.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
        { game: 'ROBUX', name: '22500 Robux', inGameAmount: 22500, usdtValue: '201.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true }
      ]);
    }
    
    // Add NEW STATE packages if missing
    if (!gamesWithPackages.has('NEWSTATE')) {
      packagesToCreate.push(...[
        { game: 'NEWSTATE', name: '300 NC', inGameAmount: 300, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
        { game: 'NEWSTATE', name: '1580 NC', inGameAmount: 1580, usdtValue: '5.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
        { game: 'NEWSTATE', name: '3850 NC', inGameAmount: 3850, usdtValue: '12.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
        { game: 'NEWSTATE', name: '10230 NC', inGameAmount: 10230, usdtValue: '32.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
        { game: 'NEWSTATE', name: '16800 NC', inGameAmount: 16800, usdtValue: '51.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
        { game: 'NEWSTATE', name: '35000 NC', inGameAmount: 35000, usdtValue: '101.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true }
      ]);
    }
    
    // Add FREE FIRE packages if missing
    if (!gamesWithPackages.has('FREEFIRE')) {
      packagesToCreate.push(...[
        { game: 'FREEFIRE', name: '110 Diamonds', inGameAmount: 110, usdtValue: '2.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
        { game: 'FREEFIRE', name: '210 Diamonds', inGameAmount: 210, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
        { game: 'FREEFIRE', name: '530 Diamonds', inGameAmount: 530, usdtValue: '6.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
        { game: 'FREEFIRE', name: '1080 Diamonds', inGameAmount: 1080, usdtValue: '11.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
        { game: 'FREEFIRE', name: '2200 Diamonds', inGameAmount: 2200, usdtValue: '22.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
        { game: 'FREEFIRE', name: '5600 Diamonds', inGameAmount: 5600, usdtValue: '55.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true }
      ]);
    }
    
    // Add TikTok Coins packages if missing
    if (!gamesWithPackages.has('TIKTOK_COINS')) {
      packagesToCreate.push(...[
        { game: 'TIKTOK_COINS', name: '70 Coins', inGameAmount: 70, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '350 Coins', inGameAmount: 350, usdtValue: '4.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '700 Coins', inGameAmount: 700, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '1400 Coins', inGameAmount: 1400, usdtValue: '18.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '2000 Coins', inGameAmount: 2000, usdtValue: '26.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '3500 Coins', inGameAmount: 3500, usdtValue: '45.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '5000 Coins', inGameAmount: 5000, usdtValue: '64.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '7000 Coins', inGameAmount: 7000, usdtValue: '88.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
        { game: 'TIKTOK_COINS', name: '17500 Coins', inGameAmount: 17500, usdtValue: '220.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true }
      ]);
    }
    
    // Add TikTok Followers packages if missing
    if (!gamesWithPackages.has('TIKTOK_FOLLOWERS')) {
      packagesToCreate.push(...[
        { game: 'TIKTOK_FOLLOWERS', name: '100 Followers', inGameAmount: 100, usdtValue: '2.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
        { game: 'TIKTOK_FOLLOWERS', name: '1000 Followers', inGameAmount: 1000, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
        { game: 'TIKTOK_FOLLOWERS', name: '1500 Followers', inGameAmount: 1500, usdtValue: '5.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
        { game: 'TIKTOK_FOLLOWERS', name: '2000 Followers', inGameAmount: 2000, usdtValue: '6.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
        { game: 'TIKTOK_FOLLOWERS', name: '5000 Followers', inGameAmount: 5000, usdtValue: '14.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
        { game: 'TIKTOK_FOLLOWERS', name: '10000 Followers', inGameAmount: 10000, usdtValue: '25.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
        { game: 'TIKTOK_FOLLOWERS', name: '50000 Followers', inGameAmount: 50000, usdtValue: '130.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
        { game: 'TIKTOK_FOLLOWERS', name: '100000 Followers', inGameAmount: 100000, usdtValue: '250.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true }
      ]);
    }
    
    // Add TikTok Views packages if missing
    if (!gamesWithPackages.has('TIKTOK_VIEWS')) {
          packagesToCreate.push(...[
            { game: 'TIKTOK_VIEWS', name: '30000 Views', inGameAmount: 30000, usdtValue: '55.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true },
            { game: 'TIKTOK_VIEWS', name: '50000 Views', inGameAmount: 50000, usdtValue: '85.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true },
            { game: 'TIKTOK_VIEWS', name: '100000 Views', inGameAmount: 100000, usdtValue: '200.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true }
          ]);
    }
    
    // Add YouTube Subscribers packages if missing
    if (!gamesWithPackages.has('YOUTUBE_SUBS')) {
      packagesToCreate.push(...[
        { game: 'YOUTUBE_SUBS', name: '100 Subscribers', inGameAmount: 100, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true },
        { game: 'YOUTUBE_SUBS', name: '500 Subscribers', inGameAmount: 500, usdtValue: '15.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true },
        { game: 'YOUTUBE_SUBS', name: '1000 Subscribers', inGameAmount: 1000, usdtValue: '30.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true },
        { game: 'YOUTUBE_SUBS', name: '5000 Subscribers', inGameAmount: 5000, usdtValue: '135.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true }
      ]);
    }
    
        // Add YouTube Watch Time packages if missing
        if (!gamesWithPackages.has('YOUTUBE_WATCHTIME')) {
          packagesToCreate.push(...[
            { game: 'YOUTUBE_WATCHTIME', name: '2000 WT', inGameAmount: 2000, usdtValue: '38.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true },
            { game: 'YOUTUBE_WATCHTIME', name: '4000 WT', inGameAmount: 4000, usdtValue: '69.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true }
          ]);
        }
    
    // Add Facebook packages if missing
    if (!gamesWithPackages.has('FACEBOOK')) {
      packagesToCreate.push(...[
        { game: 'FACEBOOK', name: '500 Likes + Followers', inGameAmount: 500, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png', isActive: true },
        { game: 'FACEBOOK', name: '1000 Likes + Followers', inGameAmount: 1000, usdtValue: '8.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png', isActive: true },
        { game: 'FACEBOOK', name: '1500 Likes + Followers', inGameAmount: 1500, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png', isActive: true }
      ]);
    }
    
    // Add Instagram packages if missing
    if (!gamesWithPackages.has('INSTAGRAM')) {
      packagesToCreate.push(...[
        { game: 'INSTAGRAM', name: '100 Followers', inGameAmount: 100, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
        { game: 'INSTAGRAM', name: '300 Followers', inGameAmount: 300, usdtValue: '5.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
        { game: 'INSTAGRAM', name: '500 Followers', inGameAmount: 500, usdtValue: '6.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
        { game: 'INSTAGRAM', name: '1000 Followers', inGameAmount: 1000, usdtValue: '7.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
        { game: 'INSTAGRAM', name: '1500 Followers', inGameAmount: 1500, usdtValue: '8.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
        { game: 'INSTAGRAM', name: '2000 Followers', inGameAmount: 2000, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
        { game: 'INSTAGRAM', name: '5000 Followers', inGameAmount: 5000, usdtValue: '15.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
        { game: 'INSTAGRAM', name: '10000 Followers', inGameAmount: 10000, usdtValue: '20.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true }
      ]);
    }
    
    // Add PUBG tournament subscription packages if missing
    if (!gamesWithPackages.has('PUBG_SUBSCRIPTION')) {
      packagesToCreate.push(...[
        {
          game: 'PUBG_SUBSCRIPTION',
          name: 'PUBG Weekly Tournament Pass',
          inGameAmount: 1,
          usdtValue: '10.0000', // Display USD estimate; checkout amount is fixed at 20 Pi
          image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp',
          isActive: true
        },
        {
          game: 'PUBG_SUBSCRIPTION',
          name: 'PUBG Monthly Tournament Pass',
          inGameAmount: 1,
          usdtValue: '15.0000', // Display USD estimate; checkout amount is fixed at 30 Pi
          image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp',
          isActive: true
        }
      ]);
    }

    // Add Netflix package if missing
    if (!gamesWithPackages.has('NETFLIX')) {
      packagesToCreate.push(...[
        { game: 'NETFLIX', name: '1 Month Subscription', inGameAmount: 1, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/netflix-logo.png', isActive: true }
      ]);
    }
    
    // Add Canva package if missing
    if (!gamesWithPackages.has('CANVA')) {
      packagesToCreate.push(...[
        { game: 'CANVA', name: 'Lifetime Pro Subscription', inGameAmount: 1, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/canva.jpg', isActive: true }
      ]);
    }
    
    // Create all missing packages
    for (const pkg of packagesToCreate) {
      try {
        await storage.createPackage(pkg);
        packagesAdded++;
        console.log(`✅ Created package: ${pkg.name} (${pkg.game})`);
      } catch (error) {
        console.error(`❌ Failed to create package: ${pkg.name}`, error);
      }
    }
    
    console.log(`📊 Total packages created: ${packagesAdded}`);
    console.log(`📊 Final package count: ${existingPackages.length + packagesAdded}`);
  }

  // Admin endpoint to manually trigger package seeding
  app.post('/api/admin/seed-packages', authenticateAdmin, async (req, res) => {
    try {
      console.log('Admin: Manual package seeding triggered');
      
      const existingPackages = dedupePackages(await storage.getPackages());
      const gamesWithPackages = new Set(existingPackages.map(p => p.game));
      const allGames = ['PUBG', 'MLBB', 'COC', 'PUBGKR', 'ROBUX', 'NEWSTATE', 'FREEFIRE', 'TIKTOK_COINS', 'TIKTOK_FOLLOWERS', 'TIKTOK_VIEWS', 'YOUTUBE_SUBS', 'YOUTUBE_WATCHTIME', 'FACEBOOK', 'INSTAGRAM', 'NETFLIX', 'CANVA', 'PUBG_SUBSCRIPTION'];
      
      let packagesAdded = 0;
      
      if (!allGames.every(game => gamesWithPackages.has(game))) {
        console.log('Creating missing packages...');
        
        const packagesToCreate = [];
        
        // Add ROBUX packages if missing
        if (!gamesWithPackages.has('ROBUX')) {
          packagesToCreate.push(...[
            { game: 'ROBUX', name: '40 Robux', inGameAmount: 40, usdtValue: '1.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
            { game: 'ROBUX', name: '80 Robux', inGameAmount: 80, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
            { game: 'ROBUX', name: '400 Robux', inGameAmount: 400, usdtValue: '5.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
            { game: 'ROBUX', name: '800 Robux', inGameAmount: 800, usdtValue: '10.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
            { game: 'ROBUX', name: '1700 Robux', inGameAmount: 1700, usdtValue: '20.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
            { game: 'ROBUX', name: '4500 Robux', inGameAmount: 4500, usdtValue: '51.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
            { game: 'ROBUX', name: '10000 Robux', inGameAmount: 10000, usdtValue: '101.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true },
            { game: 'ROBUX', name: '22500 Robux', inGameAmount: 22500, usdtValue: '201.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000019410-1.png', isActive: true }
          ]);
        }
        
        // Add NEW STATE packages if missing
        if (!gamesWithPackages.has('NEWSTATE')) {
          packagesToCreate.push(...[
            { game: 'NEWSTATE', name: '300 NC', inGameAmount: 300, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
            { game: 'NEWSTATE', name: '1580 NC', inGameAmount: 1580, usdtValue: '5.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
            { game: 'NEWSTATE', name: '3850 NC', inGameAmount: 3850, usdtValue: '12.5000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
            { game: 'NEWSTATE', name: '10230 NC', inGameAmount: 10230, usdtValue: '32.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
            { game: 'NEWSTATE', name: '16800 NC', inGameAmount: 16800, usdtValue: '51.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true },
            { game: 'NEWSTATE', name: '35000 NC', inGameAmount: 35000, usdtValue: '101.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020478-1.jpg', isActive: true }
          ]);
        }
        
        // Add FREE FIRE packages if missing
        if (!gamesWithPackages.has('FREEFIRE')) {
          packagesToCreate.push(...[
            { game: 'FREEFIRE', name: '110 Diamonds', inGameAmount: 110, usdtValue: '2.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
            { game: 'FREEFIRE', name: '210 Diamonds', inGameAmount: 210, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
            { game: 'FREEFIRE', name: '530 Diamonds', inGameAmount: 530, usdtValue: '6.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
            { game: 'FREEFIRE', name: '1080 Diamonds', inGameAmount: 1080, usdtValue: '11.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
            { game: 'FREEFIRE', name: '2200 Diamonds', inGameAmount: 2200, usdtValue: '22.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true },
            { game: 'FREEFIRE', name: '5600 Diamonds', inGameAmount: 5600, usdtValue: '55.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/12/1000020480.jpg', isActive: true }
          ]);
        }
        
        // Add TikTok Coins packages if missing
        if (!gamesWithPackages.has('TIKTOK_COINS')) {
          packagesToCreate.push(...[
            { game: 'TIKTOK_COINS', name: '70 Coins', inGameAmount: 70, usdtValue: '1.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '350 Coins', inGameAmount: 350, usdtValue: '4.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '700 Coins', inGameAmount: 700, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '1400 Coins', inGameAmount: 1400, usdtValue: '18.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '2000 Coins', inGameAmount: 2000, usdtValue: '26.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '3500 Coins', inGameAmount: 3500, usdtValue: '45.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '5000 Coins', inGameAmount: 5000, usdtValue: '64.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '7000 Coins', inGameAmount: 7000, usdtValue: '88.5000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true },
            { game: 'TIKTOK_COINS', name: '17500 Coins', inGameAmount: 17500, usdtValue: '220.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/tiktok-coins-package.png-removebg-preview.png', isActive: true }
          ]);
        }
        
        // Add TikTok Followers packages if missing
        if (!gamesWithPackages.has('TIKTOK_FOLLOWERS')) {
          packagesToCreate.push(...[
            { game: 'TIKTOK_FOLLOWERS', name: '100 Followers', inGameAmount: 100, usdtValue: '2.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
            { game: 'TIKTOK_FOLLOWERS', name: '1000 Followers', inGameAmount: 1000, usdtValue: '7.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
            { game: 'TIKTOK_FOLLOWERS', name: '1500 Followers', inGameAmount: 1500, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
            { game: 'TIKTOK_FOLLOWERS', name: '2000 Followers', inGameAmount: 2000, usdtValue: '11.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
            { game: 'TIKTOK_FOLLOWERS', name: '5000 Followers', inGameAmount: 5000, usdtValue: '25.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
            { game: 'TIKTOK_FOLLOWERS', name: '10000 Followers', inGameAmount: 10000, usdtValue: '48.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
            { game: 'TIKTOK_FOLLOWERS', name: '50000 Followers', inGameAmount: 50000, usdtValue: '225.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true },
            { game: 'TIKTOK_FOLLOWERS', name: '100000 Followers', inGameAmount: 100000, usdtValue: '450.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000034677.png', isActive: true }
          ]);
        }
        
        // Add TikTok Views packages if missing
        if (!gamesWithPackages.has('TIKTOK_VIEWS')) {
          packagesToCreate.push(...[
            { game: 'TIKTOK_VIEWS', name: '30000 Views', inGameAmount: 30000, usdtValue: '55.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true },
            { game: 'TIKTOK_VIEWS', name: '50000 Views', inGameAmount: 50000, usdtValue: '85.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true },
            { game: 'TIKTOK_VIEWS', name: '100000 Views', inGameAmount: 100000, usdtValue: '200.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077314.png', isActive: true }
          ]);
        }
        
        // Add YouTube Subscribers packages if missing
        if (!gamesWithPackages.has('YOUTUBE_SUBS')) {
          packagesToCreate.push(...[
            { game: 'YOUTUBE_SUBS', name: '100 Subscribers', inGameAmount: 100, usdtValue: '6.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true },
            { game: 'YOUTUBE_SUBS', name: '500 Subscribers', inGameAmount: 500, usdtValue: '22.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true },
            { game: 'YOUTUBE_SUBS', name: '1000 Subscribers', inGameAmount: 1000, usdtValue: '42.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true },
            { game: 'YOUTUBE_SUBS', name: '5000 Subscribers', inGameAmount: 5000, usdtValue: '185.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/04/1000077305.png', isActive: true }
          ]);
        }
        
        // Add YouTube Watch Time packages if missing
        if (!gamesWithPackages.has('YOUTUBE_WATCHTIME')) {
          packagesToCreate.push(...[
            { game: 'YOUTUBE_WATCHTIME', name: '500 WT', inGameAmount: 500, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true },
            { game: 'YOUTUBE_WATCHTIME', name: '1000 WT', inGameAmount: 1000, usdtValue: '18.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true },
            { game: 'YOUTUBE_WATCHTIME', name: '2000 WT', inGameAmount: 2000, usdtValue: '38.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true },
            { game: 'YOUTUBE_WATCHTIME', name: '4000 WT', inGameAmount: 4000, usdtValue: '69.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/youtube-wt.jpg', isActive: true }
          ]);
        }
        
        // Add Facebook packages if missing
        if (!gamesWithPackages.has('FACEBOOK')) {
          packagesToCreate.push(...[
            { game: 'FACEBOOK', name: '500 Likes + Followers', inGameAmount: 500, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png', isActive: true },
            { game: 'FACEBOOK', name: '1000 Likes + Followers', inGameAmount: 1000, usdtValue: '8.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png', isActive: true },
            { game: 'FACEBOOK', name: '1500 Likes + Followers', inGameAmount: 1500, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png', isActive: true }
          ]);
        }
        
        // Add Instagram packages if missing
        if (!gamesWithPackages.has('INSTAGRAM')) {
          packagesToCreate.push(...[
            { game: 'INSTAGRAM', name: '100 Followers', inGameAmount: 100, usdtValue: '4.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
            { game: 'INSTAGRAM', name: '300 Followers', inGameAmount: 300, usdtValue: '5.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
            { game: 'INSTAGRAM', name: '500 Followers', inGameAmount: 500, usdtValue: '6.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
            { game: 'INSTAGRAM', name: '1000 Followers', inGameAmount: 1000, usdtValue: '7.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
            { game: 'INSTAGRAM', name: '1500 Followers', inGameAmount: 1500, usdtValue: '8.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
            { game: 'INSTAGRAM', name: '2000 Followers', inGameAmount: 2000, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
            { game: 'INSTAGRAM', name: '5000 Followers', inGameAmount: 5000, usdtValue: '15.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true },
            { game: 'INSTAGRAM', name: '10000 Followers', inGameAmount: 10000, usdtValue: '20.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/instagram-logo.jpg', isActive: true }
          ]);
        }
        
        // Add Netflix package if missing
        if (!gamesWithPackages.has('NETFLIX')) {
          packagesToCreate.push(...[
            { game: 'NETFLIX', name: '1 Month Subscription', inGameAmount: 1, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/netflix-logo.png', isActive: true }
          ]);
        }
        
        // Add Canva package if missing
        if (!gamesWithPackages.has('CANVA')) {
          packagesToCreate.push(...[
            { game: 'CANVA', name: 'Lifetime Pro Subscription', inGameAmount: 1, usdtValue: '3.0000', image: 'https://b4uesports.com/wp-content/uploads/2026/03/canva.jpg', isActive: true }
          ]);
        }

        // Add PUBG subscription packages if missing
        if (!gamesWithPackages.has('PUBG_SUBSCRIPTION')) {
          packagesToCreate.push(...[
            { game: 'PUBG_SUBSCRIPTION', name: 'PUBG Weekly Tournament Pass', inGameAmount: 1, usdtValue: '10.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp', isActive: true }, // 20 Pi
            { game: 'PUBG_SUBSCRIPTION', name: 'PUBG Monthly Tournament Pass', inGameAmount: 1, usdtValue: '15.0000', image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp', isActive: true } // 30 Pi
          ]);
        }
        
        // Create all missing packages
        for (const pkg of packagesToCreate) {
          try {
            await storage.createPackage(pkg);
            packagesAdded++;
            console.log(`✅ Created package: ${pkg.name} (${pkg.game})`);
          } catch (error) {
            console.error(`❌ Failed to create package: ${pkg.name}`, error);
          }
        }
        
        console.log(`📊 Total packages created: ${packagesAdded}`);
        console.log(`📊 Final package count: ${existingPackages.length + packagesAdded}`);
        
        res.json({
          success: true,
          message: `Successfully created ${packagesAdded} new packages`,
          totalPackages: existingPackages.length + packagesAdded,
          packagesAdded
        });
      } else {
        res.json({
          success: true,
          message: 'All packages already exist',
          totalPackages: existingPackages.length
        });
      }
    } catch (error: any) {
      console.error('Admin seed packages error:', error);
      res.status(500).json({ message: `Failed to seed packages: ${error.message}` });
    }
  });

  // Toggle package activation endpoint
  app.post('/api/packages/:packageId/toggle', async (req, res) => {
    try {
      const { packageId } = req.params;
      const { isActive } = req.body;
      
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ message: 'isActive must be a boolean' });
      }
      
      const updatedPackage = await storage.updatePackage(packageId, { isActive });
      
      if (!updatedPackage) {
        return res.status(404).json({ message: 'Package not found' });
      }
      
      console.log(`Package ${updatedPackage.name} ${isActive ? 'activated' : 'deactivated'}`);
      
      res.json({ 
        message: `Package ${isActive ? 'activated' : 'deactivated'} successfully`,
        package: updatedPackage 
      });
    } catch (error: any) {
      console.error('Toggle package error:', error);
      res.status(500).json({ message: `Failed to toggle package: ${error.message}` });
    }
  });

  // AI chat routes removed — chat feature disabled
  // Note: chat message endpoints have been removed to disable persisted chat.

  // Tournament Registration Endpoints
  
  // Get all tournaments
  app.get('/api/tournaments', async (req, res) => {
    res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
    try {
      const tournaments = await storage.getTournaments();
      const updatedTournaments = await Promise.all(
        tournaments.map(async (tournament) => await ensureTournamentStatusIsCurrent(tournament))
      );
      res.json({ success: true, tournaments: updatedTournaments });
    } catch (error: any) {
      console.error('Get tournaments error:', error);
      res.status(500).json({ error: 'Failed to get tournaments', details: error.message });
    }
  });

  // Create tournament (admin only)
  app.post('/api/tournaments', authenticateAdmin, async (req, res) => {
    try {
      const { title, description, game, mode, maxParticipants, teamSize, registrationFeePi = 5, startsAt, registrationClosesAt } = req.body;
      const normalizedMode = ['solo', 'duo', 'squad'].includes(String(mode)) ? String(mode) : 'squad';
      const parsedStartsAt = startsAt ? new Date(String(startsAt)) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      if (Number.isNaN(parsedStartsAt.getTime())) {
        return res.status(400).json({ error: 'Valid tournament date and time are required' });
      }
      const parsedRegistrationClosesAt = registrationClosesAt
        ? new Date(String(registrationClosesAt))
        : new Date(parsedStartsAt.getTime() - 60 * 60 * 1000);
      
      const tournamentData = {
        title,
        slug: title.toLowerCase().replace(/\s+/g, '-'),
        description,
        game: game || 'PUBG',
        mode: normalizedMode,
        format: 'elimination',
        skillLevel: 'open',
        status: 'registration_open',
        visibility: 'public',
        maxParticipants,
        minParticipants: 2,
        teamSize: teamSize || (normalizedMode === 'solo' ? 1 : normalizedMode === 'duo' ? 2 : 4),
        registrationFeePi: registrationFeePi.toString(),
        prizePoolPi: (maxParticipants * registrationFeePi * 0.95).toString(),
        currency: 'PI',
        rules: `Entry Fee: ${registrationFeePi} PI\nTeam Size: ${teamSize || (normalizedMode === 'solo' ? 1 : normalizedMode === 'duo' ? 2 : 4)} players\nMobile Only - No emulators allowed\nAll players must provide valid PUBG IGN and UID`,
        region: 'Bhutan',
        platform: 'mobile',
        startsAt: parsedStartsAt,
        registrationOpensAt: new Date(),
        registrationClosesAt: parsedRegistrationClosesAt,
      };

      const tournament = await storage.createTournament(tournamentData);
      res.json({ success: true, tournament });
    } catch (error: any) {
      console.error('Create tournament error:', error);
      res.status(500).json({ error: 'Failed to create tournament', details: error.message });
    }
  });

  // Update tournament details (title, game, logo, status, dates, etc.)
  app.patch('/api/tournaments/:tournamentId', authenticateAdmin, async (req, res) => {
    try {
      const { tournamentId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }

      const { title, game, mode, status, startsAt, registrationClosesAt, prizePoolPi, registrationFeePi, logoUrl, bannerUrl, metadata } = req.body;
      const updateData: any = {};
      if (title !== undefined) updateData.title = String(title).trim();
      if (game !== undefined) updateData.game = String(game).trim();
      if (mode !== undefined) updateData.mode = String(mode).trim();
      if (status !== undefined) updateData.status = String(status).trim();
      if (startsAt !== undefined) updateData.startsAt = new Date(startsAt);
      if (registrationClosesAt !== undefined) updateData.registrationClosesAt = new Date(registrationClosesAt);
      if (prizePoolPi !== undefined) updateData.prizePoolPi = String(prizePoolPi);
      if (registrationFeePi !== undefined) updateData.registrationFeePi = String(registrationFeePi);
      
      const currentMeta = (tournament.metadata || {}) as Record<string, any>;
      const newMeta = { ...currentMeta, ...(metadata || {}) };
      if (logoUrl !== undefined) newMeta.logoUrl = String(logoUrl).trim();
      if (bannerUrl !== undefined) newMeta.bannerUrl = String(bannerUrl).trim();
      updateData.metadata = newMeta;

      const updated = await storage.updateTournament(tournament.id, updateData);
      res.json({ success: true, tournament: updated });
    } catch (error: any) {
      console.error('Update tournament error:', error);
      res.status(500).json({ error: 'Failed to update tournament', details: error.message });
    }
  });

  // Delete tournament and all related data
  app.delete('/api/tournaments/:tournamentId', authenticateAdmin, async (req, res) => {
    try {
      const { tournamentId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const id = tournament.id;

      // Delete in dependency order
      await storage.deleteTournamentMatchResults_byTournament(id).catch(() => {});
      await storage.deleteTournamentLeaderboard(id).catch(() => {});
      const matches = await storage.getTournamentMatches(id);
      for (const match of matches) {
        await storage.deleteTournamentMatchResults(match.id).catch(() => {});
        if (match.lobbyId) await storage.deleteTournamentLobby(match.lobbyId).catch(() => {});
        await storage.deleteTournamentMatch(match.id).catch(() => {});
      }
      const lobbies = await storage.getTournamentLobbies(id);
      for (const lobby of lobbies) {
        await storage.deleteTournamentLobby(lobby.id).catch(() => {});
      }
      await storage.deleteTournament(id);
      res.json({ success: true, deletedId: id });
    } catch (error: any) {
      console.error('Delete tournament error:', error);
      res.status(500).json({ error: 'Failed to delete tournament', details: error.message });
    }
  });

  // Pre-register: create a provisional registration row at payment-approval time.
  // This stores the paymentId on the row so /api/payment/complete can find and
  // mark it paid — fixes "stuck pending" when /save races with /payment/complete.
  app.post('/api/tournament-registration/pre-register', async (req, res) => {
    try {
      const { userId, tournamentId, paymentId, mode, teamName, players } = req.body;
      if (!userId || !tournamentId || !paymentId) {
        return res.status(400).json({ message: 'userId, tournamentId and paymentId required' });
      }

      // Only registered users in the users table can register for tournaments
      const registeringUser = await storage.getUser(userId);
      if (!registeringUser) {
        return res.status(403).json({ message: 'User not found. Only registered users can join tournaments.' });
      }
      if (!registeringUser.isProfileVerified) {
        return res.status(403).json({ message: 'Please complete your profile verification before registering for a tournament.' });
      }

      // Idempotent — if a row already exists for this user+tournament, just
      // update the paymentId so the completion endpoint can find it.
      const existing = await storage.getUserTournamentRegistrations(userId);
      const existingForTournament = existing.find(r => r.tournamentId === tournamentId);

      if (existingForTournament) {
        // Update paymentId if not already set
        if (!existingForTournament.paymentId) {
          await storage.updateTournamentRegistration(existingForTournament.id, {
            paymentId,
            status: 'registered',
            paymentStatus: 'pending',
          } as any);
        }
        return res.json({ success: true, registrationId: existingForTournament.id, action: 'updated' });
      }

      // Create minimal provisional row
      const normalizedMode = String(mode || 'squad').toLowerCase() as 'solo' | 'duo' | 'squad';
      const captainEmail = players?.[0]?.email || '';

      const registration = await storage.registerForTournament({
        userId,
        tournamentId,
        teamId: undefined as any,
        status: 'registered',
        paymentStatus: 'pending',
        paidAmountPi: '0',
        paymentId,
        metadata: {
          teamName: String(teamName || '').trim(),
          players: Array.isArray(players) ? players : [],
          mode: normalizedMode,
          teamLeaderEmail: String(captainEmail).trim().toLowerCase(),
          paymentId,
          preRegistered: true,
        } as Record<string, any>,
      });

      return res.json({ success: true, registrationId: registration.id, action: 'created' });
    } catch (error: any) {
      // Duplicate key = row already exists, that's fine
      if (error.message?.includes('duplicate') || error.message?.includes('unique')) {
        return res.json({ success: true, action: 'already_exists' });
      }
      console.error('Pre-register error:', error.message);
      res.status(500).json({ message: 'Pre-registration failed', error: error.message });
    }
  });

  // Update squad members for an already-paid registration (no payment needed)
  app.post('/api/tournament-registration/update-squad', async (req, res) => {
    try {
      const { userId, tournamentId, players, teamName, mode } = req.body;
      if (!userId || !tournamentId || !players || !Array.isArray(players)) {
        return res.status(400).json({ message: 'userId, tournamentId, and players are required' });
      }
      // Find existing paid registration
      const existingRegs = await storage.getUserTournamentRegistrations(userId);
      const reg = existingRegs.find(r => r.tournamentId === tournamentId && r.paymentStatus === 'paid');
      if (!reg) {
        return res.status(404).json({ message: 'No paid registration found for this tournament' });
      }
      // Build updated metadata keeping existing fields, updating players + teamName
      const teamLogo = req.body?.teamLogo || req.body?.teamLogoName || req.body?.logoName || (reg.metadata as any)?.teamLogo || null;
      const updatedMetadata = {
        ...(reg.metadata || {}),
        players: players.map((p: any, i: number) => ({
          ign: String(p.pubgIgn || p.ign || '').trim(),
          uid: String(p.pubgUid || p.uid || '').trim(),
          email: String(p.email || '').trim(),
          phone: String(p.phone || '').trim(),
          mugshotName: p.mugshotName || '',
          mugshotUrl: p.mugshotUrl || '',
          isCaptain: i === 0,
        })),
        teamName: teamName ? String(teamName).trim() : (reg.metadata as any)?.teamName,
        teamLogo,
        mode: mode || (reg.metadata as any)?.mode,
        updatedAt: new Date().toISOString(),
      } as Record<string, any>;

      await storage.updateTournamentRegistration(reg.id, { metadata: updatedMetadata } as any);

      // Also update the team metadata
      if (reg.teamId) {
        const captainIgn = players[0]?.pubgIgn || players[0]?.ign || '';
        const teamName2 = teamName ? String(teamName).trim() : undefined;
        if (teamName2 || captainIgn || teamLogo) {
          const setFields: string[] = ['metadata = metadata || $1::jsonb', 'updated_at = NOW()'];
          const vals: any[] = [JSON.stringify({ players: updatedMetadata.players, captainIgn, teamLogo })];
          if (teamName2) { setFields.push(`name = $${vals.length + 1}`); vals.push(teamName2); }
          vals.push(reg.teamId);
          const { Pool } = await import('pg');
          // Use existing db connection via drizzle raw sql
          await (storage as any).db?.execute?.(
            `UPDATE tournament_teams SET ${setFields.join(', ')} WHERE id = $${vals.length}`,
            vals
          );
        }
      }

      res.json({ success: true, message: 'Squad updated successfully', registrationId: reg.id });
    } catch (error: any) {
      console.error('Update squad error:', error.message);
      res.status(500).json({ message: 'Failed to update squad', error: error.message });
    }
  });

  // Save tournament registration details (team + players)
  app.post('/api/tournament-registration/save', async (req, res) => {
    try {
      const { userId, teamName, players, mode, paymentId, txid, tournamentId } = req.body;
      const teamLogo = req.body?.teamLogo || req.body?.teamLogoName || req.body?.logoName || null;

      if (!userId || !teamName || !players || !mode) {
        return res.status(400).json({ message: 'Missing required fields: userId, teamName, players, mode' });
      }
      if (!teamLogo || !String(teamLogo).trim()) {
        return res.status(400).json({ message: 'Team logo is compulsory for tournament registration.' });
      }

      // Only registered and profile-verified users in the users table can register
      const registeringUser = await storage.getUser(userId);
      if (!registeringUser) {
        return res.status(403).json({ message: 'User not found. Only registered users can join tournaments.' });
      }
      if (!registeringUser.isProfileVerified) {
        return res.status(403).json({ message: 'Please complete your profile verification before registering for a tournament.' });
      }

      const normalizedMode = String(mode).trim().toLowerCase() as 'solo' | 'duo' | 'squad';
      const modeSizes: Record<string, string> = { solo: '1', duo: '2', squad: '4' };
      const allowedTournamentModes = ['solo', 'duo', 'squad'] as const;
      if (!allowedTournamentModes.includes(normalizedMode)) {
        return res.status(400).json({ message: 'Mode must be solo, duo, or squad' });
      }

      const requiredPlayers = normalizedMode === 'solo' ? 1 : normalizedMode === 'duo' ? 2 : 4;
      if (!Array.isArray(players) || players.length !== requiredPlayers) {
        return res.status(400).json({
          error: `Exactly ${requiredPlayers} players required for ${normalizedMode} mode`,
        });
      }

      console.log('Saving tournament registration for user:', userId, 'team:', teamName, 'mode:', normalizedMode);

      // Check if this payment has already been recorded for the user.
      // Users may enter the tournament again on subsequent days, so we do not block by previous registration alone.
      const existingRegistration = await storage.getUserTournamentRegistrations(userId);
      if (existingRegistration.length > 0) {
        const duplicatePayment = existingRegistration.find(r => (
          (paymentId && r.metadata?.paymentId === paymentId) ||
          (txid && r.metadata?.txid === txid)
        ));

        if (duplicatePayment) {
          console.log('Duplicate tournament payment detected for user:', userId, 'paymentId:', paymentId, 'txid:', txid);
          return res.status(409).json({
            message: 'This tournament payment has already been processed.',
            registrationId: duplicatePayment.id,
            status: duplicatePayment.status,
            paymentStatus: duplicatePayment.paymentStatus,
          });
        }
      }

      const targetTournamentId = String(tournamentId || '').trim();
      if (!targetTournamentId) {
        return res.status(400).json({ message: 'Tournament ID is required' });
      }
      const targetTournament = await storage.getTournament(targetTournamentId);
      // Prevent registrations after close time or when tournament not open
      if (!targetTournament) {
        return res.status(404).json({ message: 'Tournament not found' });
      }
      if (targetTournament.status && String(targetTournament.status).toLowerCase() !== 'registration_open') {
        return res.status(400).json({ message: 'Tournament registration is closed' });
      }
      if (targetTournament.registrationClosesAt && new Date(targetTournament.registrationClosesAt) <= new Date()) {
        await storage.updateTournament(targetTournamentId, { status: 'registration_closed' } as any);
        return res.status(400).json({ message: 'Tournament registration period has closed' });
      }
      const paidAmountPi = String(targetTournament?.registrationFeePi || '0');
      const captainPlayer = players[0] || {};
      const captainUserId = userId;

      if (!captainPlayer.email || !String(captainPlayer.email).trim()) {
        return res.status(400).json({ message: 'Captain email is required' });
      }
      if (!captainPlayer.phone || !String(captainPlayer.phone).trim()) {
        return res.status(400).json({ message: 'Captain phone is required' });
      }

      // Captain email and phone must match what is saved in their profile
      const captainEmailInForm = String(captainPlayer.email).trim().toLowerCase();
      const captainPhoneInForm = String(captainPlayer.phone).trim();
      const profileEmail = String(registeringUser.email || '').trim().toLowerCase();
      const profilePhone = String((registeringUser as any).phone || '').trim();

      if (captainEmailInForm !== profileEmail) {
        return res.status(400).json({
          message: `Captain email (${captainEmailInForm}) must match the email on your verified profile (${profileEmail}).`,
        });
      }
      if (profilePhone && captainPhoneInForm !== profilePhone) {
        return res.status(400).json({
          message: `Captain phone number must match the phone number on your verified profile.`,
        });
      }

      if (!captainPlayer.pubgIgn || !String(captainPlayer.pubgIgn).trim()) {
        return res.status(400).json({ message: 'Captain PUBG IGN is required' });
      }
      if (!captainPlayer.pubgUid || !String(captainPlayer.pubgUid).trim()) {
        return res.status(400).json({ message: 'Captain PUBG UID is required' });
      }

      for (const player of players) {
        if (!player.email || !player.phone || !player.pubgIgn || !player.pubgUid) {
          return res.status(400).json({ message: 'All players must provide email, phone, PUBG IGN, and PUBG UID' });
        }
      }

      const team = await storage.createTournamentTeam({
        tournamentId: targetTournamentId,
        name: String(teamName).trim(),
        captainUserId,
        inviteCode: Math.random().toString(36).substring(2, 8).toUpperCase(),
        status: 'complete',
        metadata: {
          mode: normalizedMode,
          teamLogo: req.body?.teamLogoName || req.body?.teamLogo || null,
          teamLeaderEmail: String(captainPlayer.email || '').trim().toLowerCase(),
        } as any,
      });
      const teamId = team.id;

      for (const player of players) {
        if (player.userId && player.userId !== captainUserId) {
          await storage.addTournamentTeamMember(teamId, player.userId, player.isCaptain ? 'captain' : 'member');
        }
      }

      // Create or update tournament registration in database.
      // If a provisional row was already created at pre-register time, update it
      // rather than inserting (avoids unique constraint on tournamentId+userId).
      let registration: any;
      const existingRegs = await storage.getUserTournamentRegistrations(userId);
      const existingReg = existingRegs.find(r => r.tournamentId === targetTournamentId);

      if (existingReg) {
        // Upsert: update the existing provisional row with full details
        registration = await storage.updateTournamentRegistration(existingReg.id, {
          teamId,
          status: 'registered',
          paymentStatus: 'paid',
          paidAmountPi,
          paymentId: paymentId || existingReg.paymentId || undefined,
          transactionId: existingReg.transactionId || undefined,
          metadata: {
            teamName: String(teamName).trim(),
            players: Array.isArray(players) ? players : [],
            mode: normalizedMode,
            teamLogo: req.body?.teamLogoName || req.body?.teamLogo || null,
            teamLeaderEmail: String(captainPlayer.email || '').trim().toLowerCase(),
            paymentId,
            txid,
          } as Record<string, any>,
        } as any);
        console.log('Tournament registration updated (upsert) to database:', existingReg.id);
      } else {
        const registrationData: InsertTournamentRegistration = {
          userId,
          tournamentId: targetTournamentId,
          teamId,
          status: 'registered',
          paymentStatus: 'paid',
          paidAmountPi,
          paymentId: paymentId || undefined,
          metadata: {
            teamName: String(teamName).trim(),
            players: Array.isArray(players) ? players : [],
            mode: normalizedMode,
            teamLogo: req.body?.teamLogoName || req.body?.teamLogo || null,
            teamLeaderEmail: String(captainPlayer.email || '').trim().toLowerCase(),
            paymentId,
            txid,
          } as Record<string, any>,
        };
        registration = await storage.registerForTournament(registrationData);
        console.log('Tournament registration created in database:', registration?.id);
      }
      const tournamentRegistrations = await storage.getTournamentRegistrations(targetTournamentId);
      const paidEntryTotal = tournamentRegistrations
        .filter((item) => item.paymentStatus === 'paid')
        .reduce((total, item) => total + Number(item.paidAmountPi || 0), 0);
      await storage.updateTournament(targetTournamentId, {
        prizePoolPi: String((paidEntryTotal * 0.95).toFixed(8)),
      } as any);
      console.log('Tournament registration saved to database:', registration.id);

      res.json({
        success: true,
        message: 'Tournament registration saved successfully',
        registration: registration
      });
    } catch (error: any) {
      console.error('Tournament registration save error:', error.message);
      console.error('Full error:', error);
      
      // Check for constraint violations
      if (error.message && error.message.includes('duplicate') && error.message.includes('key')) {
        return res.status(409).json({ 
          message: 'You have already registered for this tournament',
          error: error.message 
        });
      }
      
      res.status(500).json({ message: 'Failed to save tournament registration', error: error.message });
    }
  });

  // Register team for tournament
  app.post('/api/tournaments/:tournamentId/register', async (req, res) => {
    try {
      const { tournamentId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      
      // Check if registration is closed
      const now = new Date();
      const tournamentStatus = String(tournament.status || '').toLowerCase();
      if (['registration_closed', 'in_progress', 'completed', 'ended', 'cancelled'].includes(tournamentStatus)) {
        return res.status(400).json({ error: 'Registration has closed for this tournament.' });
      }
      if (tournament.registrationClosesAt && new Date(tournament.registrationClosesAt) <= now) {
        return res.status(400).json({ error: 'Registration has closed for this tournament.' });
      }
      if (tournament.startsAt && new Date(tournament.startsAt) <= now) {
        return res.status(400).json({ error: 'Registration has closed because the tournament has already started.' });
      }

      const resolvedTournamentId = tournament.id;
      const { teamName, players, mode, teamLogo, teamLeaderEmail } = req.body;
      const normalizedLeaderEmail = String(teamLeaderEmail || '').trim().toLowerCase();
      
      // Validate players data
      const requiredPlayers = mode === 'solo' ? 1 : mode === 'duo' ? 2 : 4;
      if (!['solo', 'duo', 'squad'].includes(mode)) {
        return res.status(400).json({
          error: 'Mode must be solo, duo, or squad',
        });
      }
      if (!teamName || !String(teamName).trim()) {
        return res.status(400).json({
          error: 'Team name is required',
        });
      }
      if (!teamLogo || !String(teamLogo).trim()) {
        return res.status(400).json({
          error: 'Team logo is required',
        });
      }
      if (!normalizedLeaderEmail) {
        return res.status(400).json({
          error: 'Team leader email is required',
        });
      }
      if (!players || players.length !== requiredPlayers) {
        return res.status(400).json({ 
          error: `Exactly ${requiredPlayers} players required for ${mode} mode` 
        });
      }

      // Validate each player has required fields
      for (const player of players) {
        if (!player.email || !player.phone || !player.pubgIgn || !player.pubgUid) {
          return res.status(400).json({ 
            error: 'All players must provide email, phone, PUBG IGN, and PUBG UID' 
          });
        }
      }
      if (String(players[0].email).trim().toLowerCase() !== normalizedLeaderEmail) {
        return res.status(400).json({
          error: 'Team leader email must match captain (player 1) email',
        });
      }

      // Get tournament details
      if (String(tournament.mode).toLowerCase() !== String(mode).toLowerCase()) {
        return res.status(400).json({ error: `This tournament is ${tournament.mode} only` });
      }

      // Only registered, profile-verified users in the users table can register
      const captainUserId = players[0].userId;
      if (!captainUserId) {
        return res.status(403).json({ error: 'You must be logged in to register for a tournament.' });
      }
      const captainUser = await storage.getUser(captainUserId);
      if (!captainUser) {
        return res.status(403).json({ error: 'User not found. Only registered users can join tournaments.' });
      }
      if (!captainUser.isProfileVerified) {
        return res.status(403).json({ error: 'Please complete your profile verification before registering for a tournament.' });
      }

      // Captain email and phone must match their verified profile
      const captainEmailInForm = String(players[0].email).trim().toLowerCase();
      const captainPhoneInForm = String(players[0].phone).trim();
      const profileEmail = String(captainUser.email || '').trim().toLowerCase();
      const profilePhone = String((captainUser as any).phone || '').trim();
      if (captainEmailInForm !== profileEmail) {
        return res.status(400).json({
          error: `Captain email must match the email on your verified profile (${profileEmail}).`,
        });
      }
      if (profilePhone && captainPhoneInForm !== profilePhone) {
        return res.status(400).json({
          error: 'Captain phone number must match the phone number on your verified profile.',
        });
      }

      // Create team
      const teamData = {
        tournamentId: resolvedTournamentId,
        name: String(teamName).trim(),
        captainUserId,
        inviteCode: Math.random().toString(36).substring(2, 8).toUpperCase(),
        status: 'forming',
        metadata: {
          mode,
          teamLogo,
          teamLeaderEmail: normalizedLeaderEmail,
        } as any,
      };

      const team = await storage.createTournamentTeam(teamData);

      // Add players to team
      for (const player of players) {
        if (player.userId) {
          await storage.addTournamentTeamMember(
            team.id,
            player.userId,
            player.isCaptain ? 'captain' : 'member'
          );
        }
      }

      // Create registration record
      const registrationData = {
        tournamentId: resolvedTournamentId,
        userId: captainUserId,
        teamId: team.id,
        status: 'pending_payment',
        paymentStatus: 'unpaid',
        paidAmountPi: '0',
        metadata: {
          players,
          mode,
          teamName,
          teamLogo,
          teamLeaderEmail: normalizedLeaderEmail,
        } as any,
      };

      const registration = await storage.createTournamentRegistration(registrationData);

      res.json({ 
        success: true, 
        team, 
        registration,
        entryFee: tournament.registrationFeePi,
        message: `Team registered successfully. Please pay ${tournament.registrationFeePi} PI to complete registration.`
      });
    } catch (error: any) {
      console.error('Register team error:', error);
      res.status(500).json({ error: 'Failed to register team', details: error.message });
    }
  });

  // Get tournament teams/lobby
  app.get('/api/tournaments/:tournamentId/teams', async (req, res) => {
    try {
      const { tournamentId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const resolvedTournamentId = tournament.id;
      await ensurePaidTournamentRegistrationsHaveTeams(resolvedTournamentId);
      const registrations = await storage.getTournamentRegistrationsLite(resolvedTournamentId);
      const teams = await storage.getTournamentTeams(resolvedTournamentId);
      const teamsById = new Map(teams.map((team) => [team.id, team]));

      // Only show paid registrations — exclude pending/unpaid/cancelled entries
      const paidRegistrations = registrations.filter(r =>
        r.paymentStatus === 'paid' || r.paymentStatus === 'waived'
      );

      const visibleTeams = await Promise.all(
        paidRegistrations.map(async (registration) => {
          const registrationMetadata = (registration.metadata || {}) as any;
          const team = registration.teamId ? teamsById.get(registration.teamId) : undefined;
          const players = Array.isArray(registrationMetadata.players) ? registrationMetadata.players : [];
          const sanitizedPlayers = players.map((player: any, index: number) => ({
            id: player?.id || `player-${index}`,
            pubgIgn: String(player?.pubgIgn || player?.ign || '').trim(),
            pubgUid: String(player?.pubgUid || player?.uid || '').trim(),
            ign: String(player?.pubgIgn || player?.ign || '').trim(),
            uid: String(player?.pubgUid || player?.uid || '').trim(),
            mugshotName: player?.mugshotName || null,
            mugshotUrl: player?.mugshotUrl || null,
            isCaptain: index === 0 || Boolean(player?.isCaptain),
            userId: player?.userId || null,
          }));
          const normalizedMode = normalizeTournamentMode(registrationMetadata.mode);
          const inferredMode = normalizedMode || inferTournamentModeFromPlayers(players);

          return {
            id: team?.id || `registration-${registration.id}`,
            tournamentId: resolvedTournamentId,
            name: team?.name || String(registrationMetadata.teamName || `Team-${String(registration.id).slice(0, 8)}`),
            captainUserId: team?.captainUserId || null,
            status: team?.status || registration.status || 'registered',
            teamLogo: registrationMetadata.teamLogo || registrationMetadata.teamLogoName || registrationMetadata.logoName || (team?.metadata as any)?.teamLogo || null,
            logoName: registrationMetadata.teamLogo || registrationMetadata.teamLogoName || registrationMetadata.logoName || (team?.metadata as any)?.teamLogo || null,
            teamLeaderEmail: registrationMetadata.teamLeaderEmail || null,
            captainIgn: registrationMetadata.captainIgn || players[0]?.pubgIgn || players[0]?.ign || null,
            mode: inferredMode || null,
            registration: {
              status: registration.status,
              paymentStatus: registration.paymentStatus,
              metadata: {
                players: sanitizedPlayers,
                teamLogo: registrationMetadata.teamLogo || registrationMetadata.teamLogoName || null,
                teamLeaderEmail: registrationMetadata.teamLeaderEmail || null,
                mode: inferredMode || null,
              },
            },
            players: sanitizedPlayers,
          };
        })
      );

      res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=60');
      res.json({ success: true, teams: visibleTeams });
    } catch (error: any) {
      console.error('Get tournament teams error:', error);
      res.status(500).json({ error: 'Failed to get tournament teams', details: error.message });
    }
  });

  // Team leader lobby access by email key
  app.post('/api/tournaments/:tournamentId/lobby-access', async (req, res) => {
    try {
      const { tournamentId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const resolvedTournamentId = tournament.id;
      const teamLeaderEmail = String(req.body?.teamLeaderEmail || '').trim().toLowerCase();
      if (!teamLeaderEmail) {
        return res.status(400).json({ error: 'Team leader email is required' });
      }

      await ensurePaidTournamentRegistrationsHaveTeams(resolvedTournamentId);
      const teams = await storage.getTournamentTeams(resolvedTournamentId);
      let matchedTeam: any = null;
      let matchedRegistration: any = null;

      for (const team of teams) {
        const registration = await storage.getTournamentRegistrationByTeam(team.id);
        const metadata = (registration?.metadata || {}) as any;
        const candidateEmails = new Set<string>();

        if (metadata.teamLeaderEmail) {
          candidateEmails.add(String(metadata.teamLeaderEmail).trim().toLowerCase());
        }
        if (registration?.userId) {
          const regUser = await storage.getUser(registration.userId);
          if (regUser?.email) {
            candidateEmails.add(String(regUser.email).trim().toLowerCase());
          }
        }
        if ((team as any).captainUserId) {
          const captainUser = await storage.getUser((team as any).captainUserId);
          if (captainUser?.email) {
            candidateEmails.add(String(captainUser.email).trim().toLowerCase());
          }
        }

        if (candidateEmails.has(teamLeaderEmail)) {
          matchedTeam = team;
          matchedRegistration = registration;
          break;
        }
      }

      if (!matchedTeam || !matchedRegistration) {
        const allRegs = await storage.getTournamentRegistrations(resolvedTournamentId);
        let emailReg: any = null;
        for (const r of allRegs) {
          const meta = (r.metadata || {}) as any;
          const isPaid = String(r.paymentStatus || '').toLowerCase() === 'paid' || String(r.status || '').toLowerCase() === 'registered';
          if (!isPaid) continue;
          const emails = new Set<string>();
          if (meta.teamLeaderEmail) emails.add(String(meta.teamLeaderEmail).trim().toLowerCase());
          if (r.userId) {
            const regUser = await storage.getUser(r.userId);
            if (regUser?.email) emails.add(String(regUser.email).trim().toLowerCase());
          }
          if (emails.has(teamLeaderEmail)) {
            emailReg = r;
            break;
          }
        }
        if (emailReg) {
          await ensurePaidTournamentRegistrationsHaveTeams(resolvedTournamentId);
          const freshTeams = await storage.getTournamentTeams(resolvedTournamentId);
          for (const t of freshTeams) {
            const reg2 = await storage.getTournamentRegistrationByTeam(t.id);
            if (reg2?.id === emailReg.id) { matchedTeam = t; matchedRegistration = reg2; break; }
          }
        }
        if (!matchedTeam || !matchedRegistration) {
          return res.status(403).json({ error: 'No team found for this leader email' });
        }
      }

      const lobbies = await storage.getTournamentLobbies(resolvedTournamentId);
      return res.json({
        success: true,
        team: {
          id: matchedTeam.id,
          name: matchedTeam.name,
          logo: (matchedRegistration.metadata as any)?.teamLogo || null,
        },
        lobbies: lobbies.map((lobby) => ({
          id: lobby.id,
          name: lobby.name,
          mapName: lobby.mapName,
          status: lobby.status,
          roomCode: lobby.roomCode,
          roomPassword: lobby.roomPassword,
          createdAt: lobby.createdAt,
        })),
      });
    } catch (error: any) {
      console.error('Team lobby access error:', error);
      res.status(500).json({ error: 'Failed to get lobby access', details: error.message });
    }
  });

  // Admin: Create lobby with room code
  app.post('/api/tournaments/:tournamentId/lobby', authenticateAdmin, async (req, res) => {
    try {
      const { tournamentId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const resolvedTournamentId = tournament.id;
      const { matchNumber, roomCode, roomPassword, scheduledAt } = req.body;
      const allowedMaps = new Set(['Erangle', 'Rondo', 'Miramar', 'Livik', 'Shanhok', 'Warehouse', 'Ruins', 'Hangar', 'Santorini']);
      const mapName = allowedMaps.has(String(req.body?.mapName || '')) ? String(req.body.mapName) : 'Erangle';
      const parsedScheduledAt = scheduledAt ? new Date(String(scheduledAt)) : new Date();
      
      const lobbyData = {
        tournamentId: resolvedTournamentId,
        matchId: `match-${matchNumber}`,
        name: `Match ${matchNumber} Lobby`,
        mapName,
        roomCode,
        roomPassword,
        status: 'open',
        capacity: 100,
      };

      const lobby = await storage.createTournamentLobby(lobbyData);

      // Create match
      const matchData = {
        tournamentId: resolvedTournamentId,
        lobbyId: lobby.id,
        round: 1,
        matchNumber,
        status: 'scheduled',
        mapName,
        roomCode,
        roomPassword,
        scheduledAt: Number.isNaN(parsedScheduledAt.getTime()) ? new Date() : parsedScheduledAt,
      };

      const match = await storage.createTournamentMatch(matchData);

      // Non-blocking: Dispatch In-App Notifications to all registered captains & players
      (async () => {
        try {
          const registrations = await storage.getTournamentRegistrations(resolvedTournamentId);
          const paidRegistrations = registrations.filter(r => r.paymentStatus === 'paid' || r.paymentStatus === 'waived');
          const notifiedUserIds = new Set<string>();

          for (const reg of paidRegistrations) {
            if (reg.userId && !notifiedUserIds.has(reg.userId)) {
              notifiedUserIds.add(reg.userId);
              const recipient = await storage.getUser(reg.userId);
              if (recipient?.piUID) {
                piNetworkService.sendInAppNotification({
                  title: '🎮 Tournament Match Room Ready!',
                  body: `Match ${matchNumber} room credentials for "${tournament.title}" are published! Check your Lobby tab now.`,
                  user_uid: recipient.piUID,
                  subroute: '/dashboard',
                }).catch(() => {});
              }
            }
          }
        } catch (notifyErr: any) {
          console.warn('Lobby in-app notification error:', notifyErr?.message || notifyErr);
        }
      })();

      res.json({ success: true, lobby, match });
    } catch (error: any) {
      console.error('Create lobby error:', error);
      res.status(500).json({ error: 'Failed to create lobby', details: error.message });
    }
  });

  app.patch('/api/tournaments/:tournamentId/matches/:matchId', authenticateAdmin, async (req, res) => {
    try {
      const { tournamentId, matchId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const resolvedTournamentId = tournament.id;
      const match = await storage.getTournamentMatch(matchId);
      if (!match || match.tournamentId !== resolvedTournamentId) {
        return res.status(404).json({ error: 'Match not found' });
      }

      const allowedMaps = new Set(['Erangle', 'Rondo', 'Miramar', 'Livik', 'Shanhok', 'Warehouse', 'Ruins', 'Hangar', 'Santorini']);
      const mapName = allowedMaps.has(String(req.body?.mapName || '')) ? String(req.body.mapName) : (match.mapName || 'Erangle');
      const scheduledAt = req.body?.scheduledAt ? new Date(String(req.body.scheduledAt)) : match.scheduledAt;
      const updateData: any = {
        mapName,
        roomCode: String(req.body?.roomCode || '').trim(),
        roomPassword: String(req.body?.roomPassword || '').trim(),
        scheduledAt: scheduledAt && !Number.isNaN(new Date(scheduledAt).getTime()) ? new Date(scheduledAt) : match.scheduledAt,
      };

      if (!updateData.roomCode || !updateData.roomPassword) {
        return res.status(400).json({ error: 'Room code and room password are required' });
      }

      const updatedMatch = await storage.updateTournamentMatch(matchId, updateData);
      if (match.lobbyId) {
        await storage.updateTournamentLobby(match.lobbyId, {
          mapName: updateData.mapName,
          roomCode: updateData.roomCode,
          roomPassword: updateData.roomPassword,
        });
      }
      res.json({ success: true, match: updatedMatch });
    } catch (error: any) {
      console.error('Update match error:', error);
      res.status(500).json({ error: 'Failed to update match', details: error.message });
    }
  });

  app.delete('/api/tournaments/:tournamentId/matches/:matchId', authenticateAdmin, async (req, res) => {
    try {
      const { tournamentId, matchId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const resolvedTournamentId = tournament.id;
      const match = await storage.getTournamentMatch(matchId);
      if (!match || match.tournamentId !== resolvedTournamentId) {
        return res.status(404).json({ error: 'Match not found' });
      }
      await storage.deleteTournamentMatch(matchId);
      if (match.lobbyId) {
        await storage.deleteTournamentLobby(match.lobbyId);
      }
      res.json({ success: true, deletedId: matchId });
    } catch (error: any) {
      console.error('Delete match error:', error);
      res.status(500).json({ error: 'Failed to delete match', details: error.message });
    }
  });

  // Complete match and cleanup room
  app.post('/api/tournaments/:tournamentId/matches/:matchId/complete', authenticateAdmin, async (req, res) => {
    try {
      const { tournamentId, matchId } = req.params;
      const { results } = req.body;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const resolvedTournamentId = tournament.id;

      const match = await storage.getTournamentMatch(matchId);
      if (!match || match.tournamentId !== resolvedTournamentId) {
        return res.status(404).json({ error: 'Match not found' });
      }

      await storage.updateTournamentMatch(matchId, {
        status: 'completed',
        completedAt: new Date(),
      });

      if (match.lobbyId) {
        await storage.updateTournamentLobby(match.lobbyId, {
          status: 'completed',
        });
      }

      if (results && Array.isArray(results)) {
        await storage.deleteTournamentMatchResults(matchId);

        for (const result of results) {
          // Admin enters PT (placementPoints) directly — no auto-calc from position.
          // placement is kept for DB storage but not used for scoring.
          const placement = result.placement != null ? Number(result.placement) : undefined;
          const kills = Number(result.kills || 0);
          // Use explicitly provided placementPoints if present, otherwise fall back to defaultPlacementPoints
          const placementPoints = result.placementPoints != null
            ? Number(result.placementPoints)
            : (placement ? defaultPlacementPoints(placement) : 0);
          const wwcd = Number(result.wwcd || 0); // numeric: 0 = no, 1/2/3 = win count
          const pointsAwarded = placementPoints + kills; // TOTAL = PT + ELIMS
          const prizePi = result.prize ? String(result.prize) : '0';

          if (result.teamId && db) {
            try {
              const team = await storage.getTournamentTeam(result.teamId);
              if (!team) {
                await db.execute(sql`
                  INSERT INTO tournament_teams (id, tournament_id, name, captain_user_id, invite_code, status, created_at, updated_at)
                  VALUES (${result.teamId}, ${resolvedTournamentId}, ${`Team ${String(result.teamId).slice(0, 8)}`}, ${(req as any)?.user?.id || null}, ${`team_${String(result.teamId).slice(0, 8)}_${Date.now()}`}, 'active', now(), now())
                  ON CONFLICT (id) DO UPDATE SET updated_at = now()
                `);
              }
            } catch (teamErr: any) {
              console.warn('Auto-create tournament_team in routes warning:', teamErr?.message);
            }
          }

          try {
            await storage.createTournamentMatchResult({
              matchId,
              participantId: result.participantId || null,
              userId: result.userId || null,
              teamId: result.teamId,
              placement,
              kills,
              wwcd,
              placementPoints,
              assists: 0,
              deaths: 0,
              damage: 0,
              score: pointsAwarded,
              prizePi,
              pointsAwarded,
              metadata: { wwcd, placementPoints, enteredBy: null, playerKills: result.playerKills || {}, playerRows: result.playerRows || [] } as any,
            });
          } catch (insertErr: any) {
            console.error('createTournamentMatchResult error for teamId', result.teamId, ':', insertErr.message);
            throw insertErr;
          }
        }
      }

      // Rebuild tournament leaderboard immediately before sending response
      try {
        await storage.rebuildTournamentLeaderboard(resolvedTournamentId);
      } catch (lbErr: any) {
        console.error('rebuildTournamentLeaderboard error:', lbErr?.message);
      }

      res.json({ success: true, message: 'Match results saved and leaderboard updated successfully.' });
    } catch (error: any) {
      console.error('Complete match error:', error);
      res.status(500).json({ error: 'Failed to complete match', details: error.message });
    }
  });

  app.get('/api/tournaments/:tournamentId/matches/:matchId/results', authenticateAdmin, async (req, res) => {
    try {
      const { tournamentId, matchId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      const resolvedTournamentId = tournament.id;
      const match = await storage.getTournamentMatch(matchId);
      if (!match || match.tournamentId !== resolvedTournamentId) {
        return res.status(404).json({ error: 'Match not found' });
      }

      const results = await storage.getTournamentMatchResults(matchId);
      res.json({ success: true, results });
    } catch (error: any) {
      console.error('Get match results error:', error);
      res.status(500).json({ error: 'Failed to load match results', details: error.message });
    }
  });

  // Get tournament with matches, lobbies, paid teams, and leaderboard
  app.get('/api/tournaments/:tournamentId', async (req, res) => {
    try {
      const { tournamentId } = req.params;
      const tournament = await getTournamentByIdOrSlug(tournamentId);
      
      if (!tournament) {
        return res.status(404).json({ error: 'Tournament not found' });
      }

      const freshTournament = await ensureTournamentStatusIsCurrent(tournament);
      const resolvedTournamentId = freshTournament.id;

      await ensurePaidTournamentRegistrationsHaveTeams(resolvedTournamentId);
      const matches = await storage.getTournamentMatches(resolvedTournamentId);
      const lobbies = await storage.getTournamentLobbies(resolvedTournamentId);
      const teams = await storage.getTournamentTeams(resolvedTournamentId);
      const teamsWithMembers = await Promise.all(
        teams.map(async (team) => {
          const registration = await storage.getTournamentRegistrationByTeam(team.id);
          const metadata = (registration?.metadata || (team as any).metadata || {}) as any;
          const players = Array.isArray(metadata.players) ? metadata.players : [];
          const normalizedMode = normalizeTournamentMode(metadata.mode);
          const inferredMode = normalizedMode || inferTournamentModeFromPlayers(players);
          return {
            ...team,
            players,
            teamLogo: metadata.teamLogo || null,
            teamLeaderEmail: metadata.teamLeaderEmail || null,
            mode: inferredMode || null,
            registration,
          };
        }),
      );

      const visibleTeams = teamsWithMembers.filter((team) => Boolean(team.registration));
      let leaderboard = await storage.getTournamentLeaderboard(resolvedTournamentId);

      // Load existing results for each match so admin can review previously saved data
      const matchResultsMap: Record<string, any[]> = {};
      let totalResultsCount = 0;
      for (const match of matches) {
        const results = await storage.getTournamentMatchResults(match.id);
        if (results.length > 0) {
          matchResultsMap[match.id] = results;
          totalResultsCount += results.length;
        }
      }

      // If leaderboard is empty or has 0 points across all entries despite match results existing, rebuild or synthesize it
      const hasAnyPoints = leaderboard.some(e => Number(e.totalPoints || 0) > 0);
      if ((leaderboard.length === 0 || !hasAnyPoints) && totalResultsCount > 0) {
        try {
          leaderboard = await storage.rebuildTournamentLeaderboard(resolvedTournamentId);
        } catch (e: any) {
          console.warn('Auto-rebuild leaderboard on get tournament error:', e?.message);
        }

        // If still empty after rebuild, synthesize directly from matchResultsMap
        if (leaderboard.length === 0) {
          const teamAgg: Record<string, { totalPoints: number; totalKills: number; wins: number; wwcdCount: number; matchesPlayed: Set<string>; prizePi: number }> = {};
          Object.values(matchResultsMap).forEach((results: any[]) => {
            results.forEach((r: any) => {
              if (!r.teamId) return;
              if (!teamAgg[r.teamId]) {
                teamAgg[r.teamId] = { totalPoints: 0, totalKills: 0, wins: 0, wwcdCount: 0, matchesPlayed: new Set(), prizePi: 0 };
              }
              const pt = Number(r.placementPoints != null ? r.placementPoints : (r.placement ? defaultPlacementPoints(r.placement) : 0));
              const kills = Number(r.kills || 0);
              const pts = Number(r.pointsAwarded ?? r.score ?? (pt + kills));
              teamAgg[r.teamId].totalPoints += pts;
              teamAgg[r.teamId].totalKills += kills;
              if (Number(r.placement) === 1) teamAgg[r.teamId].wins += 1;
              if (Number(r.wwcd) > 0) teamAgg[r.teamId].wwcdCount += 1;
              if (r.matchId) teamAgg[r.teamId].matchesPlayed.add(r.matchId);
              teamAgg[r.teamId].prizePi += Number(r.prizePi || 0);
            });
          });

          const sorted = Object.entries(teamAgg).sort(([, a], [, b]) => {
            if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
            if (b.totalKills !== a.totalKills) return b.totalKills - a.totalKills;
            return b.wins - a.wins;
          });

          leaderboard = sorted.map(([teamId, agg], idx) => ({
            id: `synth_${teamId}`,
            tournamentId: resolvedTournamentId,
            userId: null,
            teamId,
            rank: idx + 1,
            totalPoints: agg.totalPoints,
            totalKills: agg.totalKills,
            matchesPlayed: agg.matchesPlayed.size,
            wins: agg.wins,
            wwcdCount: agg.wwcdCount,
            prizePi: String(agg.prizePi),
            prizeStatus: agg.prizePi > 0 ? 'pending' : 'not_awarded',
            updatedAt: new Date(),
          })) as any;
        }
      }

      res.json({ 
        success: true, 
        tournament,
        matches,
        lobbies,
        teams: visibleTeams,
        leaderboard,
        matchResults: matchResultsMap,
      });
    } catch (error: any) {
      console.error('Get tournament error:', error);
      res.status(500).json({ error: 'Failed to get tournament', details: error.message });
    }
  });

  const httpServer = createServer(app);
  
  // Get user notifications
  app.get('/api/notifications', async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Missing or invalid token' });
      }
      const token = authHeader.split(' ')[1];
      
      let session: any;
      try {
        session = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch (err) {
        return res.status(401).json({ error: 'Invalid session token' });
      }

      if (!session || !session.userId) {
        return res.status(401).json({ error: 'Invalid session data' });
      }

      // We'll import appNotifications and eq, desc from drizzle-orm
      const { db } = await import('./db.js');
      const { appNotifications } = await import('../shared/schema.js');
      const { eq, desc } = await import('drizzle-orm');

      const notifications = await db.select()
        .from(appNotifications)
        .where(eq(appNotifications.userId, session.userId))
        .orderBy(desc(appNotifications.createdAt))
        .limit(50);

      res.json(notifications);
    } catch (error) {
      console.error('Error fetching notifications:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Mark notification as read
  app.post('/api/notifications/:id/read', async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Missing or invalid token' });
      }
      const token = authHeader.split(' ')[1];
      
      let session: any;
      try {
        session = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
      } catch (err) {
        return res.status(401).json({ error: 'Invalid session token' });
      }

      if (!session || !session.userId) {
        return res.status(401).json({ error: 'Invalid session data' });
      }

      const { db } = await import('./db.js');
      const { appNotifications } = await import('../shared/schema.js');
      const { eq } = await import('drizzle-orm');

      await db.update(appNotifications)
        .set({ status: 'read', readAt: new Date() })
        .where(eq(appNotifications.id, req.params.id));

      res.json({ success: true });
    } catch (error) {
      console.error('Error marking notification read:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  return httpServer;
}
