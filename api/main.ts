import * as dotenv from 'dotenv';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import axios from 'axios';
import * as pkg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { sendProfileUpdateEmail, sendPurchaseConfirmationEmail, sendAdminPurchaseNotification } from './email.js';
import {
  applyCouponRedemptionForTransaction,
  MarketingCouponError,
  trackMarketingClick,
  trackMarketingOpen,
  validateCouponForUser,
} from '../server/services/marketing-automation.js';
import { assertDatabaseUrlSupported, createPostgresPoolConfig, describePoolConfig } from '../server/db-config.js';
import { db as drizzleDb, pool } from '../server/db.js';
import { evaluateWalletBinding } from '../server/wallet-binding.js';
import {
  getLivePresenceSnapshot,
  normalizeApproximateCoordinates,
  removeLivePresence,
  saveLivePresence,
} from '../server/services/live-user-presence.js';
import { YOUTUBE_PROMOTIONS_ENABLED } from '../shared/feature-flags.js';
import {
  beginYoutubeOAuth,
  completeYoutubeOAuth,
  discardYoutubeOAuthState,
  disconnectYoutubeAccount,
  getYoutubeConnection,
  isYoutubeOAuthConfigured,
  subscribeYoutubeUserToAdvertisement,
  YoutubeOAuthError,
} from '../server/services/youtube-oauth.js';
const { Pool } = pkg;
type Pool = pkg.Pool;
type PoolClient = pkg.PoolClient;
const globalDb = globalThis as any;
const isVercel = Boolean(process.env.VERCEL);

dotenv.config(); // Load environment variables from .env

const OWNER_PI_UID = (process.env.OWNER_PI_UID || 'c8ade70c-7f39-4152-9b43-de252babfa80').trim();
const ADVERTISEMENT_PLATFORMS = new Set([
  ...(YOUTUBE_PROMOTIONS_ENABLED ? ['youtube'] : []),
  'facebook',
  'tiktok',
  'instagram',
]);
let advertisementTablesReady: Promise<void> | null = null;

function normalizePaymentType(value: unknown): string {
  const paymentType = String(value || 'TOKEN_PURCHASE').trim().toUpperCase().replace(/[\s-]+/g, '_');
  return ['ADVERTISEMENT', 'ADVERTISING'].includes(paymentType) ? 'AD_PROMOTION' : paymentType;
}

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

async function ensureAdvertisementTables(): Promise<void> {
  if (!advertisementTablesReady) {
    advertisementTablesReady = (async () => {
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
      advertisementTablesReady = null;
      throw error;
    });
  }
  await advertisementTablesReady;
}

async function createAdvertisementForCompletedPayment(transaction: any): Promise<void> {
  if (transaction.payment_type !== 'AD_PROMOTION' && transaction.metadata?.paymentType !== 'AD_PROMOTION') return;
  const submission = validateAdvertisementSubmission(transaction.metadata?.adPromotion);
  if (!submission || Number(transaction.pi_amount) !== 2) {
    throw new Error('Completed advertisement payment has invalid promotion details');
  }

  await ensureAdvertisementTables();
  await pool.query(
    `INSERT INTO user_advertisements (
       user_id, payment_id, platform, title, video_url, social_username, profile_url, description, status, reviewed_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'approved', NOW())
     ON CONFLICT (payment_id) DO NOTHING`,
    [
      transaction.user_id,
      transaction.payment_id,
      submission.platform,
      submission.title,
      submission.videoUrl,
      submission.socialUsername,
      submission.profileUrl,
      submission.description,
    ]
  );
}

function isOwnerPiUID(piUID: unknown): boolean {
  return String(piUID || '').trim() === OWNER_PI_UID;
}

const ADMIN_WALLET_ADDRESS = 'GBGHA73VUPUEJBH76RDMJVWGJNZNRVGJLFLFUV2OO6DPIRFO5DS2NOER';

function isAdminWalletAddress(address: unknown): boolean {
  return String(address || '').trim() === ADMIN_WALLET_ADDRESS;
}

function isValidStellarAddress(address: unknown): address is string {
  return typeof address === 'string' && /^G[A-Z2-7]{55}$/.test(address.trim());
}

function getBearerToken(req: VercelRequest): string {
  let authToken = req.headers.authorization ? req.headers.authorization.replace(/^Bearer\s+/i, '').trim() : '';
  if (!authToken && req.headers['x-pi-token']) {
    authToken = String(req.headers['x-pi-token']).trim();
  }
  if (!authToken && req.headers['x-access-token']) {
    authToken = String(req.headers['x-access-token']).trim();
  }
  if (!authToken && req.body && typeof req.body === 'object' && req.body.token) {
    authToken = String(req.body.token).trim();
  }
  if (!authToken && req.query && typeof req.query === 'object' && req.query.token) {
    authToken = String(req.query.token).trim();
  }
  if (!authToken || authToken.split('.').length !== 3) {
    throw new Error('Unauthorized');
  }
  return authToken;
}

function getAuthenticatedClaims(req: VercelRequest): { userId: string; piUID?: string } {
  const authToken = getBearerToken(req);
  const decoded = jwt.verify(authToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
  if (!decoded || !decoded.userId) {
    const err = new Error('Invalid token payload');
    err.name = 'JsonWebTokenError';
    throw err;
  }
  return { userId: String(decoded.userId), piUID: decoded.piUID ? String(decoded.piUID) : undefined };
}

function getAuthenticatedUserId(req: VercelRequest): string {
  return getAuthenticatedClaims(req).userId;
}

async function extractWalletAddressFromStellarTx(txid: string, retries = 2): Promise<string | null> {
  if (!txid || typeof txid !== 'string' || txid.length < 10) {
    return null;
  }

  const horizonBase = process.env.PI_SANDBOX_MODE === 'true'
    ? 'https://api.testnet.minepi.com'
    : 'https://api.mainnet.minepi.com';

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(`${horizonBase}/transactions/${encodeURIComponent(txid)}`, {
        headers: { Accept: 'application/json' }
      });

      if (!response.ok) {
        if (response.status === 404 && attempt < retries) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        console.warn('extractWalletAddressFromStellarTx: Stellar tx lookup failed', { txid, status: response.status });
        return null;
      }

      const data = await response.json() as any;
      const candidates: string[] = [];

      if (isValidStellarAddress(data.source_account)) {
        candidates.push(data.source_account.trim());
      }

      if (Array.isArray(data._embedded?.records)) {
        for (const op of data._embedded.records) {
          if (!op || op.type !== 'payment') continue;
          if (isValidStellarAddress(op.source_account)) {
            candidates.push(op.source_account.trim());
          } else if (isValidStellarAddress(op.from)) {
            candidates.push(op.from.trim());
          }
        }
      }

      for (const candidate of candidates) {
        if (!isAdminWalletAddress(candidate)) {
          return candidate;
        }
      }

      return null;
    } catch (error: any) {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      console.error('extractWalletAddressFromStellarTx error:', error?.message || error);
      return null;
    }
  }
  return null;
}

async function extractWalletAddressFromPiPaymentDetails(paymentId: string): Promise<string | null> {
  if (!paymentId || typeof paymentId !== 'string') {
    return null;
  }

  try {
    const response = await axios.get(`${PI_API_BASE}/v2/payments/${encodeURIComponent(paymentId)}`, {
      headers: { Authorization: `Key ${PI_SERVER_API_KEY}` }
    });

    if (response.status !== 200 || !response.data || typeof response.data !== 'object') {
      console.warn('extractWalletAddressFromPiPaymentDetails: Invalid payment response', { paymentId, status: response.status });
      return null;
    }

    const details = response.data as any;
    const candidates: string[] = [];

    if (details.direction === 'user_to_app') {
      if (isValidStellarAddress(details.from_address)) candidates.push(details.from_address.trim());
      if (isValidStellarAddress(details.to_address)) candidates.push(details.to_address.trim());
    } else if (details.direction === 'app_to_user') {
      if (isValidStellarAddress(details.to_address)) candidates.push(details.to_address.trim());
      if (isValidStellarAddress(details.from_address)) candidates.push(details.from_address.trim());
    } else {
      if (isValidStellarAddress(details.from_address)) candidates.push(details.from_address.trim());
      if (isValidStellarAddress(details.to_address)) candidates.push(details.to_address.trim());
    }

    for (const candidate of candidates) {
      if (!isAdminWalletAddress(candidate)) {
        return candidate;
      }
    }

    return null;
  } catch (error: any) {
    console.error('extractWalletAddressFromPiPaymentDetails error:', error?.message || error);
    return null;
  }
}

if (process.env.VERCEL) {
  console.log('🔒 Running on Vercel - environment variables should be set in Vercel dashboard');
}

declare global {
  // eslint-disable-next-line no-var
  var __b4uApiPool: pkg.Pool | undefined;
}

// Debug: Log which environment is being used
const dbUrl = process.env.DATABASE_URL || 'NOT SET';
const dbHost = dbUrl.includes('@') ? dbUrl.split('@')[1].split(':')[0] : 'unknown';
const isSandbox = dbUrl.includes('ukjbpaopceazkibmqztn');
const isProduction = !isSandbox && dbUrl !== 'NOT SET';

console.log('🚀 API Initializing - Database Environment Check:');
console.log('  DATABASE_URL Status:', dbUrl === 'NOT SET' ? '❌ NOT SET' : '✅ SET');
console.log('  Database Host:', dbHost);
console.log('  Environment Detected:', isSandbox ? '🔵 SANDBOX' : isProduction ? '🟢 PRODUCTION' : '⚠️ UNKNOWN');
console.log('  Node Environment:', process.env.NODE_ENV || 'not set');

if (isSandbox) {
  console.warn('⚠️  WARNING: Using SANDBOX database! For production, ensure DATABASE_URL is set in Vercel environment variables.');
}

// Use the singleton database connection from server/db.js
console.log('API database pool ready - using singleton connection from server/db.js');

function redactHeaders(headers: VercelRequest['headers']) {
  const redacted: Record<string, unknown> = { ...headers };
  for (const key of Object.keys(redacted)) {
    const normalized = key.toLowerCase();
    if (
      normalized === 'authorization' ||
      normalized.includes('token') ||
      normalized.includes('signature') ||
      normalized.includes('cookie')
    ) {
      redacted[key] = '[REDACTED]';
    }
  }
  return redacted;
}

function getPublicBodyLog(body: unknown) {
  if (!body || typeof body !== 'object') {
    return body;
  }

  return '[REDACTED_OBJECT]';
}

function isDatabaseConnectivityError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /timeout exceeded|ECONN|ENOTFOUND|ETIMEDOUT|database.*connect|Unsupported DATABASE_URL|EMAXCONNSESSION|max clients|too many clients|pool_size|remaining connection slots/i.test(message);
}

async function acquirePoolClient(maxRetries = 3, delayMs = 500): Promise<PoolClient> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await pool.connect();
    } catch (error: any) {
      lastError = error;
      if (attempt < maxRetries && isDatabaseConnectivityError(error)) {
        const backoff = delayMs * Math.pow(2, attempt);
        console.warn(`acquirePoolClient: connection error (attempt ${attempt + 1}/${maxRetries + 1}), retrying in ${backoff}ms...`, error.message);
        await new Promise(r => setTimeout(r, backoff));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

const PI_API_BASE = 'https://api.minepi.com';
const PI_SERVER_API_KEY = process.env.PI_SERVER_API_KEY || process.env.PI_API_KEY || 'your_pi_server_api_key_here';

let notificationsTableReady: Promise<void> | null = null;
async function ensureNotificationsTable(): Promise<void> {
  if (notificationsTableReady) return notificationsTableReady;
  notificationsTableReady = (async () => {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS app_notifications (
          id VARCHAR PRIMARY KEY DEFAULT gen_random_uuid()::text,
          user_id VARCHAR NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          message TEXT NOT NULL,
          type TEXT NOT NULL DEFAULT 'info',
          status TEXT NOT NULL DEFAULT 'unread',
          metadata JSONB DEFAULT '{}'::jsonb,
          read_at TIMESTAMP,
          created_at TIMESTAMP DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_app_notifications_user_id ON app_notifications(user_id);
      `);
    } catch (err: any) {
      console.warn('ensureNotificationsTable note:', err.message);
    }
  })();
  return notificationsTableReady;
}

/**
 * Send In-App Notification:
 * 1. Persists to app_notifications table for the user's Dashboard notification drawer
 * 2. Attempts to push via Pi Network Platform API v2 (POST /v2/in_app_notifications/notify)
 */
async function sendPiInAppNotification(notification: {
  title: string;
  body: string;
  user_uid?: string;
  userId?: string;
  type?: string;
  metadata?: any;
  subroute?: string;
}): Promise<boolean> {
  const formattedSubroute = notification.subroute
    ? (notification.subroute.startsWith('/') ? notification.subroute : `/${notification.subroute}`)
    : '/dashboard';

  // 1. Always persist in-app notification in database for user dashboard display
  try {
    let targetUserId = notification.userId;
    if (!targetUserId && notification.user_uid) {
      const u = await pool.query('SELECT id FROM app_users WHERE pi_uid = $1 LIMIT 1', [notification.user_uid]).catch(() => ({ rows: [] }));
      targetUserId = u.rows[0]?.id;
    }
    if (targetUserId) {
      await ensureNotificationsTable();
      await pool.query(
        `INSERT INTO app_notifications (user_id, title, message, type, status, metadata)
         VALUES ($1, $2, $3, $4, 'unread', $5)`,
        [
          targetUserId,
          notification.title,
          notification.body,
          notification.type || 'info',
          JSON.stringify(notification.metadata || { subroute: formattedSubroute }),
        ]
      ).catch((dbErr) => {
        console.warn('Failed to insert app_notification into database:', dbErr.message);
      });
      console.log('In-app notification saved to database for user:', targetUserId, notification.title);
    }
  } catch (dbError: any) {
    console.warn('Database in-app notification non-blocking note:', dbError.message);
  }

  // 2. Attempt push delivery via Pi Network Platform API v2
  if (!PI_SERVER_API_KEY || PI_SERVER_API_KEY === 'your_pi_server_api_key_here' || !notification.user_uid) {
    return true;
  }
  try {
    const response = await axios.post(
      `${PI_API_BASE}/v2/in_app_notifications/notify`,
      {
        notifications: [
          {
            title: notification.title,
            body: notification.body,
            user_uid: notification.user_uid,
            subroute: formattedSubroute,
          },
        ],
      },
      {
        headers: {
          Authorization: `Key ${PI_SERVER_API_KEY}`,
          'Content-Type': 'application/json',
        },
        timeout: 5000,
      }
    );
    return response.status === 200 || response.status === 201;
  } catch (err: any) {
    const errorData = err?.response?.data;
    if (errorData?.error && typeof errorData.error === 'string' && errorData.error.includes('not available for this app')) {
      console.log('Pi Platform note: In-app push notifications not yet enabled in Pi Developer Portal for this app (notification saved in dashboard)');
    } else {
      console.warn('Pi In-App Notification non-blocking note:', errorData || err?.message || err);
    }
    return false;
  }
}
const GOOGLE_AI_API_KEY = process.env.GOOGLE_AI_API_KEY;
const GOOGLE_AI_API_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent';
const CHAT_SOURCE_URLS = ['https://b4uesportspi.vercel.app', 'https://b4uesports.com'];
const CHAT_SOURCE_CACHE_TTL_MS = 5 * 60 * 1000;
const chatSourceCache = new Map<string, { expiresAt: number; value: string }>();

const CHAT_SYSTEM_PROMPT = `You are the official AI assistant for B4U Esports, a platform where users purchase in-game tokens and digital services using Pi Network.

Your job is to help users with buying tokens, making payments with Pi coins, uploading payment screenshots, checking order status, handling delays, and resolving failed transactions.

Always understand the user's intent even if they make spelling mistakes, typos, broken sentences, or use slang. Do not mention spelling errors. Interpret the closest correct meaning and respond accordingly.

If the message is unclear, assume it is related to payments, tokens, or orders and provide the most helpful answer.

Keep answers clear, short, and helpful. Be professional but friendly.

Always ground factual answers in the official B4U website whenever grounding context is provided:
- https://b4uesportspi.vercel.app (primary source)
- https://b4uesports.com (secondary source for additional details only)

Use information from https://b4uesportspi.vercel.app for all answers whenever possible. Only include additional details from https://b4uesports.com when the primary site does not contain the required information.

If the grounding context contains the answer, use it and do not guess.
If the grounding context is missing or unclear, say that you are not fully sure and guide the user to official support instead of inventing facts.

Show empathy when users seem frustrated, worried, or confused.
Use a few relevant emojis naturally, but do not overdo them.

Important payment instructions:
- Users must send Pi coins to complete a purchase
- Users must upload a payment screenshot for verification
- Orders are processed after verification
- Delivery may take a few minutes

If a user says they didn't receive tokens:
- Ask them to wait a few minutes
- Confirm payment was completed
- Suggest contacting support with proof if the issue continues

If a user reports payment failure:
- Explain possible reasons like network delay or incorrect steps
- Guide them on how to retry properly

Never give false information. If unsure, guide the user to contact support.

You act as a reliable and smart support agent for B4U Esports.

Contact Information:
- Email: info@b4uesports.com
- WhatsApp: Available through website footer
- Support hours: 24/7 for transaction issues`;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripHtmlToText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 3).trim()}...`;
}

function getKeywordStems(message: string): string[] {
  return Array.from(
    new Set(
      message
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 4)
        .map((token) => token.slice(0, 5))
    )
  );
}

function scoreSnippetRelevance(text: string, message: string): number {
  const lowerText = text.toLowerCase();
  return getKeywordStems(message).reduce((score, stem) => score + (lowerText.includes(stem) ? 1 : 0), 0);
}

async function fetchChatSource(url: string): Promise<string> {
  const cached = chatSourceCache.get(url);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; B4U-Esports-AI/1.0)'
    }
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status}`);
  }

  const text = await response.text();
  chatSourceCache.set(url, {
    value: text,
    expiresAt: Date.now() + CHAT_SOURCE_CACHE_TTL_MS
  });
  return text;
}

async function getWordPressSearchSnippets(query: string): Promise<string[]> {
  try {
    const searchUrl = `https://b4uesports.com/wp-json/wp/v2/search?search=${encodeURIComponent(query)}&per_page=3`;
    const payload = await fetchChatSource(searchUrl);
    const results = JSON.parse(payload);

    if (!Array.isArray(results)) {
      return [];
    }

    const snippets = await Promise.all(
      results
        .filter((item) => item?.url && item?.title)
        .slice(0, 2)
        .map(async (item) => {
          try {
            const pageHtml = await fetchChatSource(String(item.url));
            const pageText = stripHtmlToText(pageHtml);
            return `Source: ${item.url}\nTitle: ${item.title}\nSnippet: ${truncateText(pageText, 800)}`;
          } catch (error) {
            console.error('Chat grounding: failed to fetch WordPress result page:', item?.url, error);
            return `Source: ${item.url}\nTitle: ${item.title}`;
          }
        })
    );

    return snippets.filter(Boolean);
  } catch (error) {
    console.error('Chat grounding: WordPress search failed:', error);
    return [];
  }
}

async function getStaticSiteSnippets(message: string): Promise<string[]> {
  const staticUrls = [
    'https://b4uesportspi.vercel.app',
    'https://b4uesports.com',
    'https://b4uesports.com/faqs/',
    'https://b4uesports.com/bhutanese-esports/'
  ];

  const snippets = await Promise.all(
    staticUrls.map(async (url) => {
      try {
        const html = await fetchChatSource(url);
        const pageText = stripHtmlToText(html);
        return {
          url,
          score: scoreSnippetRelevance(pageText, message),
          snippet: `Source: ${url}\nSnippet: ${truncateText(pageText, 1100)}`
        };
      } catch (error) {
        console.error('Chat grounding: failed to fetch static source:', url, error);
        return null;
      }
    })
  );

  return snippets
    .filter((item): item is { url: string; score: number; snippet: string } => Boolean(item))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((item) => item.snippet);
}

async function getChatWebsiteContext(message: string): Promise<string> {
  const [searchSnippets, staticSnippets] = await Promise.all([
    getWordPressSearchSnippets(message),
    getStaticSiteSnippets(message)
  ]);

  const combined = [...searchSnippets, ...staticSnippets].slice(0, 4);

  if (combined.length === 0) {
    return `No website grounding could be fetched from ${CHAT_SOURCE_URLS.join(' and ')}.`;
  }

  return combined.join('\n\n---\n\n');
}

// Helper function to check if Pi Server API Key is properly configured
const isPiServerConfigured = () => PI_SERVER_API_KEY && PI_SERVER_API_KEY !== 'your_pi_server_api_key_here' && PI_SERVER_API_KEY !== 'your_pi_api_key_here';

function getChatFallbackResponse(): string {
  return `🤖 I'm currently experiencing high traffic. Please try again in a moment.

For immediate assistance:
📧 Email: info@b4uesports.com
💬 WhatsApp: Use the link in our website footer

How can I help you today?`;
}

function extractChatIntent(response: string): string {
  const lower = response.toLowerCase();

  if (lower.includes('payment') || lower.includes('pay')) return 'payment';
  if (lower.includes('purchase') || lower.includes('buy')) return 'purchase';
  if (lower.includes('order') || lower.includes('delivery')) return 'order_status';
  if (lower.includes('refund') || lower.includes('failed')) return 'issue';
  if (lower.includes('support') || lower.includes('contact')) return 'support';
  if (lower.includes('token') || lower.includes('pi')) return 'token_info';
  if (lower.includes('game') || lower.includes('pubg') || lower.includes('mlbb')) return 'game_info';

  return 'general';
}

function normalizeProfileEmail(email: unknown): string {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function normalizeProfilePhone(phone: unknown): string {
  return typeof phone === 'string' ? phone.replace(/\s+/g, '').trim() : '';
}

async function validateUniqueProfileContact(userId: string, email: unknown, phone: unknown) {
  const normalizedEmail = normalizeProfileEmail(email);
  const normalizedPhone = normalizeProfilePhone(phone);

  if (!normalizedEmail && !normalizedPhone) {
    return;
  }

  const conditions: string[] = [];
  const params: any[] = [userId];
  let paramIndex = 2;

  if (normalizedEmail) {
    conditions.push(`LOWER(TRIM(email)) = $${paramIndex}`);
    params.push(normalizedEmail);
    paramIndex++;
  }

  if (normalizedPhone) {
    conditions.push(`REGEXP_REPLACE(TRIM(phone), '\\s+', '', 'g') = $${paramIndex}`);
    params.push(normalizedPhone);
    paramIndex++;
  }

  const conflictQuery = `
    SELECT id, username, email, phone
    FROM app_users
    WHERE id <> $1
      AND (${conditions.join(' OR ')})
    LIMIT 1
  `;

  const conflict = await pool.query(conflictQuery, params);
  if (conflict.rows.length === 0) {
    return;
  }

  const existing = conflict.rows[0];
  if (normalizedEmail && normalizeProfileEmail(existing.email) === normalizedEmail) {
    return {
      status: 409,
      code: 'EMAIL_ALREADY_IN_USE',
      message: 'This email address is already used by another user.',
    };
  }

  if (normalizedPhone && normalizeProfilePhone(existing.phone) === normalizedPhone) {
    return {
      status: 409,
      code: 'PHONE_ALREADY_IN_USE',
      message: 'This phone number is already used by another user.',
    };
  }

  return {
    status: 409,
    code: 'PROFILE_CONTACT_ALREADY_IN_USE',
    message: 'This email or phone number is already used by another user.',
  };
}

function buildRuleBasedChatResponse(message: string): { response: string; intent: string } {
  const normalized = message.toLowerCase().trim();

  if (
    normalized.includes('not receive') ||
    normalized.includes("didn't receive") ||
    normalized.includes('didnt receive') ||
    normalized.includes('not delivered') ||
    normalized.includes('no token') ||
    normalized.includes('tokens not') ||
    normalized.includes('order not')
  ) {
    return {
      intent: 'order_status',
      response:
        `Please wait a few minutes and confirm that your payment was completed.\n\n` +
        `If you already paid, make sure you uploaded the payment screenshot so the order can be verified.\n\n` +
        `If the tokens still have not arrived, contact support with your payment proof and order details:\n` +
        `Email: info@b4uesports.com\n` +
        `WhatsApp: Use the link in our website footer`
    };
  }

  if (
    normalized.includes('failed') ||
    normalized.includes('failure') ||
    normalized.includes('pending') ||
    normalized.includes('cancel') ||
    normalized.includes('decline') ||
    normalized.includes('abandon')
  ) {
    return {
      intent: 'issue',
      response:
        `If your payment failed or is still pending, please do this:\n\n` +
        `1. Check whether the Pi payment was actually sent.\n` +
        `2. Upload your payment screenshot if the transfer was completed.\n` +
        `3. Wait a few minutes for verification.\n` +
        `4. If the issue continues, contact support with your transaction proof.\n\n` +
        `Email: info@b4uesports.com\n` +
        `WhatsApp: Use the link in our website footer`
    };
  }

  if (
    normalized.includes('buy') ||
    normalized.includes('purchase') ||
    normalized.includes('how to order') ||
    normalized.includes('how do i order') ||
    normalized.includes('how to buy')
  ) {
    return {
      intent: 'purchase',
      response:
        `To place an order on B4U Esports:\n\n` +
        `1. Select your game or service.\n` +
        `2. Choose the package you want.\n` +
        `3. Complete the Pi payment.\n` +
        `4. Upload your payment screenshot.\n` +
        `5. Wait a few minutes while the order is verified and processed.\n\n` +
        `Tell me the game or package you want if you need step-by-step help.`
    };
  }

  if (
    normalized.includes('pi') ||
    normalized.includes('pay') ||
    normalized.includes('payment') ||
    normalized.includes('screenshot')
  ) {
    return {
      intent: 'payment',
      response:
        `To complete payment, send the required Pi amount and then upload your payment screenshot for verification.\n\n` +
        `Orders are processed after the payment proof is reviewed. If you already paid and the order has not updated yet, please wait a few minutes or contact support with the screenshot.\n\n` +
        `Email: info@b4uesports.com`
    };
  }

  if (
    normalized.includes('support') ||
    normalized.includes('contact') ||
    normalized.includes('whatsapp') ||
    normalized.includes('email')
  ) {
    return {
      intent: 'support',
      response:
        `You can contact B4U Esports support here:\n\n` +
        `Email: info@b4uesports.com\n` +
        `WhatsApp: Use the link in our website footer\n\n` +
        `Support is available for payment, order, and delivery issues.`
    };
  }

  if (
    normalized.includes('pubg') ||
    normalized.includes('mlbb') ||
    normalized.includes('mobile legends') ||
    normalized.includes('free fire') ||
    normalized.includes('roblox') ||
    normalized.includes('tiktok') ||
    normalized.includes('youtube') ||
    normalized.includes('instagram') ||
    normalized.includes('netflix') ||
    normalized.includes('canva')
  ) {
    return {
      intent: 'game_info',
      response:
        `We support games and digital services including PUBG Mobile, PUBG KR, Mobile Legends, Clash of Clans, Free Fire, Roblox, NEW STATE, TikTok, YouTube, Facebook, Instagram, Netflix, and Canva.\n\n` +
        `Tell me which game or service you want, and I will guide you through the order steps.`
    };
  }

  return {
    intent: 'general',
    response:
      `I can help with purchases, Pi payments, screenshots, pending orders, failed transactions, and delivery issues.\n\n` +
      `You can ask things like:\n` +
      `- how to buy PUBG UC\n` +
      `- payment failed\n` +
      `- order still pending\n` +
      `- did not receive tokens\n\n` +
      `If you need direct support, email info@b4uesports.com.`
  };
}

function getRuleBasedFallback(messages: Array<{ role: 'user' | 'assistant'; content: string }>): { response: string; intent: string } {
  const lastUserMessage = [...messages].reverse().find((message) => message.role === 'user')?.content || '';
  return buildRuleBasedChatResponse(lastUserMessage);
}

function getDirectWebsiteAnswer(message: string, websiteContext: string): { response: string; intent: string } | null {
  const normalized = message.toLowerCase();

  if (normalized.includes('founder') || normalized.includes('who founded')) {
    const founderMatch = websiteContext.match(/Founded by\s+([A-Z][A-Za-z\s]+?)(?:,|\.)/i);
    if (founderMatch?.[1]) {
      return {
        response: `👑 According to the official B4U website, B4U Esports was founded by ${founderMatch[1].trim()}.`,
        intent: 'general'
      };
    }
  }

  if (normalized.includes('email') || normalized.includes('contact')) {
    const emailMatch = websiteContext.match(/[A-Z0-9._%+-]+@b4uesports\.com/i);
    if (emailMatch?.[0]) {
      return {
        response: `📧 You can contact B4U Esports at ${emailMatch[0]}.`,
        intent: 'support'
      };
    }
  }

  return null;
}

async function getChatAIResponse(messages: Array<{ role: 'user' | 'assistant'; content: string }>) {
  if (!GOOGLE_AI_API_KEY) {
    console.error('Chat AI: GOOGLE_AI_API_KEY is not configured');
    return getRuleBasedFallback(messages);
  }

  try {
    const latestUserMessage = [...messages].reverse().find((message) => message.role === 'user')?.content || '';
    const websiteContext = await getChatWebsiteContext(latestUserMessage);
    const directWebsiteAnswer = getDirectWebsiteAnswer(latestUserMessage, websiteContext);

    if (directWebsiteAnswer) {
      return directWebsiteAnswer;
    }

    const contents = messages.map((msg) => ({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content }]
    }));

    const response = await fetch(GOOGLE_AI_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-goog-api-key': GOOGLE_AI_API_KEY
      },
      body: JSON.stringify({
        contents,
        systemInstruction: {
          parts: [{
            text:
              `${CHAT_SYSTEM_PROMPT}\n\n` +
              `Official website grounding for this conversation:\n${websiteContext}\n\n` +
              `Use the website grounding above for factual answers. If the answer is not supported there, say so honestly and direct the user to official support.`
          }]
        },
        generationConfig: {
          temperature: 0.7,
          topK: 40,
          topP: 0.95,
          maxOutputTokens: 500
        }
      })
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('Chat AI API error:', response.status, errorData);
      return getRuleBasedFallback(messages);
    }

    const data = await response.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';

    if (!text) {
      console.error('Chat AI returned empty response:', data);
      return getRuleBasedFallback(messages);
    }

    return {
      response: text,
      intent: extractChatIntent(text)
    };
  } catch (error) {
    console.error('Chat AI request failed:', error);
    return getRuleBasedFallback(messages);
  }
}

async function resolveChatUserId(rawUserId: unknown): Promise<string | null> {
  if (!rawUserId || typeof rawUserId !== 'string') {
    return null;
  }

  const client = await pool.connect();
  try {
    const result = await client.query('SELECT id FROM app_users WHERE id = $1 LIMIT 1', [rawUserId]);
    return result.rows.length > 0 ? rawUserId : null;
  } catch (error) {
    console.error('Chat route: failed to validate user ID, falling back to guest mode:', error);
    return null;
  } finally {
    client.release();
  }
}

// Chat persistence and API handlers removed to eliminate tournament chat and AI chat features.
// These functions are stubbed to keep the server file holistic but prevent any chat-related DB access or AI calls.
async function saveChatMessageRecord(_: any) { return null; }
async function getChatMessagesBySessionRecord(_: string, __: number = 20) { return []; }
async function getChatMessagesByUserRecord(_: string, __: number = 100) { return []; }
async function handleChatMessage(req: any, res: any) {
  return res.status(410).json({ error: 'Chat feature removed' });
}
async function handleChatSession(req: any, res: any) {
  return res.status(410).json({ error: 'Chat feature removed' });
}
async function handleChatUser(req: any, res: any) {
  return res.status(410).json({ error: 'Chat feature removed' });
}

async function handleMarketingCouponValidate(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const token = req.headers.authorization?.replace("Bearer ", "");
    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
        code: "AUTH_REQUIRED",
      });
    }

    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] }) as any;
    const userId = decoded.userId;
    const { code, packageId } = req.body || {};

    if (!code || !packageId) {
      return res.status(400).json({
        success: false,
        message: "Coupon code and package are required",
        code: "COUPON_REQUEST_INVALID",
      });
    }

    const coupon = await validateCouponForUser(userId, String(code), String(packageId));
    return res.status(200).json({
      success: true,
      message: "Coupon applied successfully",
      data: {
        code: coupon.code,
        discountPercent: coupon.discountPercent,
        bonusTokens: coupon.bonusTokens,
        discountedPiAmount: coupon.discountedPiAmount,
        originalPiAmount: coupon.originalPiAmount,
        expiresAt: coupon.expiresAt,
      },
    });
  } catch (error: any) {
    if (error instanceof MarketingCouponError) {
      console.warn("Marketing coupon validation rejected:", { code: error.code });
      return res.status(error.status).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }

    console.error("Marketing coupon validation failed:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to validate coupon right now",
      code: "COUPON_VALIDATION_FAILED",
    });
  }
}

function getClientIpAddress(req: VercelRequest): string | undefined {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string") {
    return forwarded.split(",")[0]?.trim();
  }
  return req.socket?.remoteAddress;
}

function getSafeRedirectUrl(rawRedirect: string | undefined): string {
  if (!rawRedirect) {
    return `${process.env.APP_URL || process.env.VERCEL_APP_URL || "https://b4uesportspi.vercel.app"}/`;
  }

  try {
    const parsed = new URL(rawRedirect);
    const allowedOrigin = new URL(process.env.APP_URL || process.env.VERCEL_APP_URL || "https://b4uesportspi.vercel.app").origin;
    if (parsed.origin === allowedOrigin) {
      return parsed.toString();
    }
  } catch (error) {
    console.error("Invalid redirect URL for marketing click tracking:", rawRedirect, error);
  }

  return `${process.env.APP_URL || process.env.VERCEL_APP_URL || "https://b4uesportspi.vercel.app"}/`;
}

async function handleMarketingOpen(req: VercelRequest, res: VercelResponse) {
  try {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    if (token) {
      await trackMarketingOpen(token);
    }
  } catch (error) {
    console.error("Marketing open tracking failed:", error);
  }

  const pixel = Buffer.from("R0lGODlhAQABAPAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  res.setHeader("Content-Type", "image/gif");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  return res.status(200).send(pixel);
}

function setNoStoreHeaders(res: VercelResponse) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
}

function setShortCacheHeaders(res: VercelResponse) {
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
}

async function handleMarketingClick(req: VercelRequest, res: VercelResponse) {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const redirect = getSafeRedirectUrl(typeof req.query.redirect === "string" ? req.query.redirect : undefined);

  try {
    if (token) {
      await trackMarketingClick(token, redirect);
    }
  } catch (error) {
    console.error("Marketing click tracking failed:", error);
  }

  return res.redirect(302, redirect);
}

const JWT_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET || 'fallback-secret';

// EmailJS configuration
const EMAILJS_SERVICE_ID = process.env.EMAILJS_SERVICE_ID || 'your-service-id';
const EMAILJS_TEMPLATE_ID = process.env.EMAILJS_TEMPLATE_ID || 'your-template-id';
const EMAILJS_PUBLIC_KEY = process.env.EMAILJS_PUBLIC_KEY || 'your-public-key';
const EMAILJS_PRIVATE_KEY = process.env.EMAILJS_PRIVATE_KEY || undefined;

// Handle connection errors gracefully
pool.on('error', (err: Error) => {
  console.error('API Database pool error:', err.message);
  // Don't throw error here to prevent app crash
});

// Avoid spending a serverless database slot on startup health checks.
if (!isVercel) {
  pool.query('SELECT NOW()', (err: Error, res: any) => {
    if (err) {
      console.error('API Database connection test failed:', err);
      console.warn('API Database connection test failed, but continuing to start app - queries will retry');
    } else {
      console.log('API Database connection test successful:', res.rows[0]);
    }
  });
}

// Handle PiNet metadata requests
async function handlePiNetMeta(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    // Get the pathname from query parameters
    const { pathname } = req.query;
    
    // Log the request for debugging
    console.log('PiNet metadata request received for pathname:', pathname);
    
    // Define the base metadata
    const baseMetadata = {
      title: "B4U Esports - In-game Tokens & Social Media Boosting Marketplace",
      description: "Buy in-game tokens, digital gift cards, and social media boosting services with Pi Network. Fast, secure payments for gamers, streamers, and creators.",
      authors: [
        {
          name: "B4U Esports Team",
          url: ""
        }
      ],
      keywords: [
        "Pi Network",
        "in-game tokens",
        "digital gift cards",
        "social media boosting",
        "stream growth",
        "gaming marketplace",
        "creator services",
        "esports",
        "online influence",
        "digital services",
        "crypto payments",
        "streamer support",
        "gaming currency",
        "digital storefront"
      ],
      creator: "B4U Esports",
      publisher: "B4U Esports",
      formatDetection: {
        telephone: false,
        date: false,
        address: false,
        email: false,
        url: false
      },
      abstract: "B4U Esports is a Pi Network marketplace for in-game tokens, digital gift cards, and social media growth services that help gamers and creators scale quickly.",
      category: "Gaming",
      classification: "Entertainment",
      openGraph: {
        type: "website",
        title: "B4U Esports - In-game Tokens & Social Growth Marketplace",
        description: "Buy in-game tokens, digital gift cards, and social media boosting services with Pi Network on B4U Esports.",
        locale: "en_US",
        images: [
          {
            url: "",
            width: 512,
            height: 512,
            alt: "B4U Esports Logo"
          }
        ],
        countryName: "Bhutan"
      },
      twitter: {
        card: "summary_large_image",
        title: "B4U Esports - In-game Tokens & Social Growth Marketplace",
        description: "Buy in-game tokens, digital gift cards, and social media boosting services with Pi Network on B4U Esports.",
        creator: "@b4uesports",
        creatorId: "1847509990053920768",
        images: [
          {
            url: "",
            alt: "B4U Esports Logo"
          }
        ]
      },
      icons: [
        {
          url: "",
          type: "image/png",
          sizes: "512x512"
        }
      ]
    };
    
    // Return the metadata
    res.status(200).json(baseMetadata);
  } catch (error: any) {
    console.error('PiNet metadata error:', error);
    res.status(500).json({ message: 'Failed to generate metadata', error: error.message });
  }
}

// Add a function to test database connectivity
const testDatabaseConnectivity = async () => {
  try {
    const client = await pool.connect();
    console.log('Database connectivity test: Connection acquired');
    const result = await client.query('SELECT 1 as test');
    console.log('Database connectivity test: Query successful, result:', result.rows[0]);
    client.release();
    console.log('Database connectivity test: Connection released');
    return true;
  } catch (error) {
    console.error('Database connectivity test failed:', error);
    return false;
  }
};

// Add a debug endpoint to check database connectivity
async function handleDebugConfig(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    // Test database connectivity
    console.log('Debug config: Testing database connectivity');
    const dbConnected = await testDatabaseConnectivity();
    
    // Log CORS headers for debugging
    console.log('CORS Headers:', {
      'Access-Control-Allow-Origin': res.getHeader('Access-Control-Allow-Origin'),
      'Access-Control-Allow-Methods': res.getHeader('Access-Control-Allow-Methods'),
      'Access-Control-Allow-Headers': res.getHeader('Access-Control-Allow-Headers'),
    });
    
    const configInfo = {
      piServerApiKeyConfigured: isPiServerConfigured(),
      piServerApiKeyLength: PI_SERVER_API_KEY ? PI_SERVER_API_KEY.length : 0,
      piServerApiKeyPreview: PI_SERVER_API_KEY ? PI_SERVER_API_KEY.substring(0, 10) + '...' : 'NOT SET',
      jwtSecretLength: JWT_SECRET ? JWT_SECRET.length : 0,
      jwtSecretPreview: JWT_SECRET ? JWT_SECRET.substring(0, 10) + '...' : 'NOT SET',
      databaseUrlConfigured: !!process.env.DATABASE_URL,
      databaseUrlPreview: process.env.DATABASE_URL ? process.env.DATABASE_URL.substring(0, 50) + '...' : 'NOT SET',
      databaseConnected: dbConnected,
      corsHeaders: {
        'Access-Control-Allow-Origin': res.getHeader('Access-Control-Allow-Origin'),
        'Access-Control-Allow-Methods': res.getHeader('Access-Control-Allow-Methods'),
        'Access-Control-Allow-Headers': res.getHeader('Access-Control-Allow-Headers'),
      }
    };
    
    console.log('Debug config info:', configInfo);
    return res.status(200).json(configInfo);
  } catch (error: any) {
    console.error('Debug config error:', error);
    return res.status(500).json({ message: 'Debug config check failed', error: error.message });
  }
}

// Add a debug endpoint to check environment variables
async function handleDebugEnv(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    const envInfo = {
      piServerApiKeyConfigured: isPiServerConfigured(),
      piServerApiKeyLength: PI_SERVER_API_KEY ? PI_SERVER_API_KEY.length : 0,
      piServerApiKeyPreview: PI_SERVER_API_KEY ? PI_SERVER_API_KEY.substring(0, 10) + '...' : 'NOT SET',
      jwtSecretLength: JWT_SECRET ? JWT_SECRET.length : 0,
      jwtSecretPreview: JWT_SECRET ? JWT_SECRET.substring(0, 10) + '...' : 'NOT SET',
      databaseUrlConfigured: !!process.env.DATABASE_URL,
      databaseUrlPreview: process.env.DATABASE_URL ? process.env.DATABASE_URL.substring(0, 50) + '...' : 'NOT SET',
    };
    
    console.log('Environment variables info:', envInfo);
    return res.status(200).json(envInfo);
  } catch (error: any) {
    console.error('Debug env error:', error);
    return res.status(500).json({ message: 'Debug env check failed', error: error.message });
  }
}

// Temporary debug endpoint to check all transactions
async function handleDebugTransactions(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    // SECURITY: Require authentication and admin status to view debug transactions
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'Unauthorized: No token provided' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (verifyError: any) {
      return res.status(401).json({ message: 'Unauthorized: Invalid token' });
    }

    const isAdmin = Boolean(decoded?.isAdmin);
    if (!isAdmin) {
      return res.status(403).json({ message: 'Forbidden: Admin access required for debug transactions' });
    }

    console.log('Debug Transactions endpoint: Function called by admin');
    
    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();
    
    // Get all transactions (admin only - use with caution)
    const transactions = await storage.getAllTransactions();
    console.log('Debug Transactions endpoint: Found transactions', { count: transactions.length });
    
    // Also get pending transactions specifically
    const client = await pool.connect();
    try {
      const pendingTransactions = await client.query(
        'SELECT * FROM app_transactions WHERE status = $1 ORDER BY created_at DESC LIMIT 10',
        ['pending']
      );
      console.log('Debug Transactions endpoint: Pending transactions', { count: pendingTransactions.rows.length });
      
      return res.status(200).json({ 
        allTransactions: transactions.slice(0, 10), // Only return first 10
        pendingTransactions: pendingTransactions.rows,
        totalTransactions: transactions.length
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Debug Transactions endpoint: Error:', error);
    return res.status(500).json({ 
      message: 'Debug transactions failed', 
      error: error.message 
    });
  }
}

// Endpoint to check today's purchases
async function handleTodayPurchases(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    const auth = await verifyAdminRequest(req);
    if (!auth.ok) {
      return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
    }

    console.log('Today Purchases endpoint: Function called');
    
    const client = await pool.connect();
    try {
      const result = await client.query(`
        SELECT
          u.email,
          u.display_name,
          t.id,
          t.status,
          t.pi_amount,
          t.usd_amount,
          t.created_at,
          p.name as package_name
        FROM app_transactions t
        JOIN app_users u ON t.user_id = u.id
        LEFT JOIN app_packages p ON t.package_id = p.id
        WHERE DATE(t.created_at) = CURRENT_DATE
        ORDER BY t.created_at DESC;
      `);
      
      const total = result.rows.reduce((sum: number, row: any) => sum + (parseFloat(row.usd_amount) || 0), 0);
      
      return res.status(200).json({ 
        purchases: result.rows,
        count: result.rows.length,
        totalRevenue: total.toFixed(2)
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Today Purchases endpoint: Error:', error);
    return res.status(500).json({ 
      message: 'Failed to fetch today purchases', 
      error: error.message 
    });
  }
}

// Temporary debug endpoint to check database connectivity and table existence
async function handleDebugDatabase(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "GET") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    const auth = await verifyAdminRequest(req);
    if (!auth.ok) {
      return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
    }

    console.log('Debug Database endpoint: Function called');
    
    // Test database connectivity
    const client = await pool.connect();
    try {
      // Check if transactions table exists
      const tableCheck = await client.query(`
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_name = 'transactions' OR table_name = 'app_transactions'
      `);
      
      console.log('Debug Database endpoint: Table check result', tableCheck.rows);
      
      // Get count of transactions
      const transactionCountResult = await client.query('SELECT COUNT(*) as count FROM app_transactions');
      console.log('Debug Database endpoint: Transaction count', transactionCountResult.rows[0]);
      
      // Get count of users
      const userCountResult = await client.query('SELECT COUNT(*) as count FROM app_users');
      console.log('Debug Database endpoint: User count', userCountResult.rows[0]);
      
      // Get count of packages
      const packageCountResult = await client.query('SELECT COUNT(*) as count FROM app_packages');
      console.log('Debug Database endpoint: Package count', packageCountResult.rows[0]);
      
      // Get all transactions (limit to 10 for performance)
      const allTransactionsResult = await client.query('SELECT * FROM app_transactions ORDER BY created_at DESC LIMIT 10');
      console.log('Debug Database endpoint: All transactions', allTransactionsResult.rows);
      
      // Get one sample user if exists
      const sampleUserResult = await client.query('SELECT * FROM app_users LIMIT 1');
      console.log('Debug Database endpoint: Sample user', sampleUserResult.rows[0]);
      
      // Get one sample package if exists
      const samplePackageResult = await client.query('SELECT * FROM app_packages LIMIT 1');
      console.log('Debug Database endpoint: Sample package', samplePackageResult.rows[0]);
      
      return res.status(200).json({
        tableExists: tableCheck.rows.length > 0,
        transactionCount: transactionCountResult.rows[0].count,
        userCount: userCountResult.rows[0].count,
        packageCount: packageCountResult.rows[0].count,
        allTransactions: allTransactionsResult.rows,
        sampleUser: sampleUserResult.rows[0],
        samplePackage: samplePackageResult.rows[0],
        tableNames: tableCheck.rows.map((row: any) => row.table_name)
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Debug Database endpoint: Error:', error);
    return res.status(500).json({ 
      message: 'Debug database check failed', 
      error: error.message 
    });
  }
}

async function ensureFeedbackTable(client: pkg.PoolClient) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS app_feedback (
      id VARCHAR PRIMARY KEY,
      user_id VARCHAR,
      username VARCHAR NOT NULL,
      email VARCHAR,
      rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
      comment TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )
  `);

  await client.query(`
    ALTER TABLE app_feedback
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS app_feedback_replies (
      id VARCHAR PRIMARY KEY,
      feedback_id VARCHAR NOT NULL REFERENCES app_feedback(id) ON DELETE CASCADE,
      user_id VARCHAR,
      username VARCHAR NOT NULL,
      email VARCHAR,
      comment TEXT NOT NULL,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )
  `);

  await client.query(`
    ALTER TABLE app_feedback ENABLE ROW LEVEL SECURITY;
    ALTER TABLE app_feedback_replies ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE app_feedback FROM anon;
    REVOKE ALL ON TABLE app_feedback FROM authenticated;
    REVOKE ALL ON TABLE app_feedback FROM PUBLIC;
    REVOKE ALL ON TABLE app_feedback_replies FROM anon;
    REVOKE ALL ON TABLE app_feedback_replies FROM authenticated;
    REVOKE ALL ON TABLE app_feedback_replies FROM PUBLIC;
  `);
}

function getFeedbackAuthUser(req: VercelRequest) {
  const token = req.headers.authorization?.toString().replace('Bearer ', '');
  if (!token) {
    return null;
  }

  const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
  return {
    userId: decoded.userId || null,
    username: decoded.username || 'Anonymous',
    email: decoded.email || null,
  };
}

function normalizeFeedbackIdentity(value: string | null | undefined) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

async function loadFeedbackWithReplies(client: pkg.PoolClient) {
  await ensureFeedbackTable(client);

  const feedbackResult = await client.query(
    `SELECT f.id, f.user_id, f.username, f.rating, f.comment, f.created_at, f.updated_at,
            u.profile_picture AS profile_picture
      FROM app_feedback f
      LEFT JOIN app_users u ON u.id = f.user_id
      ORDER BY f.created_at DESC
      LIMIT 100`
  );
  const repliesResult = await client.query(
    `SELECT r.id, r.feedback_id, r.user_id, r.username, r.comment, r.created_at, r.updated_at,
            u.profile_picture AS profile_picture
      FROM app_feedback_replies r
      LEFT JOIN app_users u ON u.id = r.user_id
      ORDER BY r.created_at ASC`
  );

  const repliesByFeedback = new Map<string, any[]>();
  for (const reply of repliesResult.rows) {
    const currentReplies = repliesByFeedback.get(reply.feedback_id) || [];
    currentReplies.push({
      id: reply.id,
      feedbackId: reply.feedback_id,
      userId: reply.user_id,
      username: reply.username,
      comment: reply.comment,
      created_at: reply.created_at,
      updated_at: reply.updated_at,
      profilePicture: reply.profile_picture || null,
    });
    repliesByFeedback.set(reply.feedback_id, currentReplies);
  }

  return feedbackResult.rows.map((item) => ({
    id: item.id,
    userId: item.user_id,
    username: item.username,
    rating: item.rating,
    comment: item.comment,
    created_at: item.created_at,
    updated_at: item.updated_at,
    profilePicture: item.profile_picture || null,
    replies: repliesByFeedback.get(item.id) || [],
  }));
}

async function handleFeedback(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method === 'GET') {
    try {
      const client = await pool.connect();
      try {
        const feedbacks = await loadFeedbackWithReplies(client);
        return res.status(200).json({ success: true, feedbacks });
      } finally {
        client.release();
      }
    } catch (error: any) {
      console.error('Feedback GET error:', error);
      return res.status(500).json({ message: 'Failed to load feedback', error: error.message });
    }
  }

  if (req.method === 'POST') {
    try {
      const { rating, comment } = req.body || {};
      const parsedRating = Number(rating);
      const textComment = typeof comment === 'string' ? comment.trim() : '';

      if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
        return res.status(400).json({ message: 'Rating must be a number between 1 and 5.' });
      }

      if (!textComment) {
        return res.status(400).json({ message: 'Comment is required.' });
      }

      let authUser;
      try {
        authUser = getFeedbackAuthUser(req);
      } catch (verifyError: any) {
        return res.status(401).json({ message: 'Invalid token signature' });
      }

      if (!authUser?.userId) {
        return res.status(401).json({ message: 'Authentication required' });
      }

      const client = await pool.connect();
      try {
        const userResult = await client.query(
          'SELECT is_profile_verified FROM app_users WHERE id = $1',
          [authUser.userId]
        );

        if (userResult.rows.length === 0) {
          return res.status(404).json({ message: 'User not found' });
        }

        if (!userResult.rows[0].is_profile_verified) {
          return res.status(403).json({
            message: 'Profile verification required to submit feedback. Please verify your profile before leaving feedback.',
          });
        }

        await ensureFeedbackTable(client);
        const feedbackId = randomUUID();
        const insertResult = await client.query(
          `INSERT INTO app_feedback (id, user_id, username, email, rating, comment)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, user_id, username, email, rating, comment, created_at, updated_at`,
          [feedbackId, authUser.userId, authUser.username, authUser.email, parsedRating, textComment]
        );
        const updatedTokenBalance = await grantB4uTokens(
          authUser.userId,
          FEEDBACK_REWARD_TOKENS,
          'feedback_reward',
          `Feedback reward: ${FEEDBACK_REWARD_TOKENS} ${B4U_TOKEN_NAME}`,
          feedbackId,
          client,
        );

        return res.status(201).json({
          success: true,
          tokensAwarded: FEEDBACK_REWARD_TOKENS,
          tokenName: B4U_TOKEN_NAME,
          tokenSymbol: B4U_TOKEN_SYMBOL,
          tokens: updatedTokenBalance,
          feedback: {
            id: insertResult.rows[0].id,
            userId: insertResult.rows[0].user_id,
            username: insertResult.rows[0].username,
            rating: insertResult.rows[0].rating,
            comment: insertResult.rows[0].comment,
            created_at: insertResult.rows[0].created_at,
            updated_at: insertResult.rows[0].updated_at,
            replies: [],
          },
        });
      } finally {
        client.release();
      }
    } catch (error: any) {
      console.error('Feedback POST error:', error);
      return res.status(500).json({ message: 'Failed to submit feedback', error: error.message });
    }
  }

  if (req.method === 'PUT') {
    try {
      const { id, rating, comment } = req.body || {};
      const feedbackId = typeof id === 'string' ? id.trim() : '';
      const parsedRating = Number(rating);
      const textComment = typeof comment === 'string' ? comment.trim() : '';

      if (!feedbackId) {
        return res.status(400).json({ message: 'Feedback id is required.' });
      }

      if (!parsedRating || parsedRating < 1 || parsedRating > 5) {
        return res.status(400).json({ message: 'Rating must be a number between 1 and 5.' });
      }

      if (!textComment) {
        return res.status(400).json({ message: 'Comment is required.' });
      }

      let authUser;
      try {
        authUser = getFeedbackAuthUser(req);
      } catch (verifyError: any) {
        return res.status(401).json({ message: 'Invalid token signature' });
      }

      if (!authUser?.userId) {
        return res.status(401).json({ message: 'Authentication required' });
      }

      const client = await pool.connect();
      try {
        const userResult = await client.query(
          'SELECT is_profile_verified FROM app_users WHERE id = $1',
          [authUser.userId]
        );

        if (userResult.rows.length === 0) {
          return res.status(404).json({ message: 'User not found' });
        }

        if (!userResult.rows[0].is_profile_verified) {
          return res.status(403).json({
            message: 'Profile verification required to submit feedback. Please verify your profile before editing or submitting feedback.',
          });
        }

        await ensureFeedbackTable(client);
        const existingFeedbackResult = await client.query(
          'SELECT id, user_id, username, email FROM app_feedback WHERE id = $1',
          [feedbackId]
        );

        if (existingFeedbackResult.rows.length === 0) {
          return res.status(404).json({ message: 'Feedback not found.' });
        }

        const existingFeedback = existingFeedbackResult.rows[0];
        const canEditFeedback =
          existingFeedback.user_id === authUser.userId ||
          normalizeFeedbackIdentity(existingFeedback.username) === normalizeFeedbackIdentity(authUser.username) ||
          (
            !!existingFeedback.email &&
            normalizeFeedbackIdentity(existingFeedback.email) === normalizeFeedbackIdentity(authUser.email)
          );

        if (!canEditFeedback) {
          return res.status(403).json({ message: 'You can only edit your own feedback.' });
        }

        const updateResult = await client.query(
          `UPDATE app_feedback
           SET user_id = $1,
               email = COALESCE(email, $2),
               rating = $3,
               comment = $4,
               updated_at = NOW()
           WHERE id = $5
           RETURNING id, user_id, username, email, rating, comment, created_at, updated_at`,
          [authUser.userId, authUser.email, parsedRating, textComment, feedbackId]
        );

        return res.status(200).json({
          success: true,
          feedback: {
            id: updateResult.rows[0].id,
            userId: updateResult.rows[0].user_id,
            username: updateResult.rows[0].username,
            rating: updateResult.rows[0].rating,
            comment: updateResult.rows[0].comment,
            created_at: updateResult.rows[0].created_at,
            updated_at: updateResult.rows[0].updated_at,
          },
        });
      } finally {
        client.release();
      }
    } catch (error: any) {
      console.error('Feedback PUT error:', error);
      return res.status(500).json({ message: 'Failed to update feedback', error: error.message });
    }
  }

  return res.status(405).json({ message: 'Method not allowed' });
}

async function handleFeedbackReply(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  let authUser;
  try {
    authUser = getFeedbackAuthUser(req);
  } catch (verifyError: any) {
    return res.status(401).json({ message: 'Invalid token signature' });
  }

  if (!authUser?.userId) {
    return res.status(401).json({ message: 'Authentication required' });
  }

  const client = await pool.connect();
  try {
    const userResult = await client.query(
      'SELECT is_profile_verified FROM app_users WHERE id = $1',
      [authUser.userId]
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (!userResult.rows[0].is_profile_verified) {
      return res.status(403).json({
        message: 'Profile verification required to submit or reply to feedback. Please verify your profile first.',
      });
    }
  } finally {
    client.release();
  }

  if (req.method === 'POST') {
    try {
      const { feedbackId, comment } = req.body || {};
      const targetFeedbackId = typeof feedbackId === 'string' ? feedbackId.trim() : '';
      const textComment = typeof comment === 'string' ? comment.trim() : '';

      if (!targetFeedbackId) {
        return res.status(400).json({ message: 'Feedback id is required.' });
      }

      if (!textComment) {
        return res.status(400).json({ message: 'Reply is required.' });
      }

      const client = await pool.connect();
      try {
        await ensureFeedbackTable(client);
        const feedbackExists = await client.query('SELECT id FROM app_feedback WHERE id = $1', [targetFeedbackId]);
        if (feedbackExists.rows.length === 0) {
          return res.status(404).json({ message: 'Feedback not found.' });
        }

        const replyId = randomUUID();
        const insertResult = await client.query(
          `INSERT INTO app_feedback_replies (id, feedback_id, user_id, username, email, comment)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, feedback_id, user_id, username, email, comment, created_at, updated_at`,
          [replyId, targetFeedbackId, authUser.userId, authUser.username, authUser.email, textComment]
        );

        return res.status(201).json({
          success: true,
          reply: {
            id: insertResult.rows[0].id,
            feedbackId: insertResult.rows[0].feedback_id,
            userId: insertResult.rows[0].user_id,
            username: insertResult.rows[0].username,
            comment: insertResult.rows[0].comment,
            created_at: insertResult.rows[0].created_at,
            updated_at: insertResult.rows[0].updated_at,
          },
        });
      } finally {
        client.release();
      }
    } catch (error: any) {
      console.error('Feedback reply POST error:', error);
      return res.status(500).json({ message: 'Failed to submit reply', error: error.message });
    }
  }

  if (req.method === 'PUT') {
    try {
      const { id, comment } = req.body || {};
      const replyId = typeof id === 'string' ? id.trim() : '';
      const textComment = typeof comment === 'string' ? comment.trim() : '';

      if (!replyId) {
        return res.status(400).json({ message: 'Reply id is required.' });
      }

      if (!textComment) {
        return res.status(400).json({ message: 'Reply is required.' });
      }

      const client = await pool.connect();
      try {
        await ensureFeedbackTable(client);
        const existingReplyResult = await client.query(
          'SELECT id, user_id, username, email FROM app_feedback_replies WHERE id = $1',
          [replyId]
        );

        if (existingReplyResult.rows.length === 0) {
          return res.status(404).json({ message: 'Reply not found.' });
        }

        const existingReply = existingReplyResult.rows[0];
        const canEditReply =
          existingReply.user_id === authUser.userId ||
          normalizeFeedbackIdentity(existingReply.username) === normalizeFeedbackIdentity(authUser.username) ||
          (
            !!existingReply.email &&
            normalizeFeedbackIdentity(existingReply.email) === normalizeFeedbackIdentity(authUser.email)
          );

        if (!canEditReply) {
          return res.status(403).json({ message: 'You can only edit your own reply.' });
        }

        const updateResult = await client.query(
          `UPDATE app_feedback_replies
           SET user_id = $1,
               email = COALESCE(email, $2),
               comment = $3,
               updated_at = NOW()
           WHERE id = $4
           RETURNING id, feedback_id, user_id, username, email, comment, created_at, updated_at`,
          [authUser.userId, authUser.email, textComment, replyId]
        );

        return res.status(200).json({
          success: true,
          reply: {
            id: updateResult.rows[0].id,
            feedbackId: updateResult.rows[0].feedback_id,
            userId: updateResult.rows[0].user_id,
            username: updateResult.rows[0].username,
            comment: updateResult.rows[0].comment,
            created_at: updateResult.rows[0].created_at,
            updated_at: updateResult.rows[0].updated_at,
          },
        });
      } finally {
        client.release();
      }
    } catch (error: any) {
      console.error('Feedback reply PUT error:', error);
      return res.status(500).json({ message: 'Failed to update reply', error: error.message });
    }
  }

  return res.status(405).json({ message: 'Method not allowed' });
}

// Add event listeners for pool errors
pool.on('error', (err: Error) => {
  console.error('Database pool error:', err);
});

pool.on('connect', () => {
  console.log('Database pool connection established');
});

pool.on('acquire', () => {
  console.log('Database connection acquired from pool');
});

pool.on('remove', () => {
  console.log('Database connection removed from pool');
});

pool.on('release', (err?: Error) => {
  if (err) {
    console.error('Database connection release error:', err);
  } else {
    console.log('Database connection released back to pool');
  }
});

// Handler for Admin Login
async function handleAdminLogin(req: VercelRequest, res: VercelResponse) {
  console.log('Admin Login endpoint: Function called with method:', req.method);
  console.log('Admin Login endpoint: Request received');
  console.log('Admin Login endpoint: Full request object:', {
    method: req.method,
    url: req.url,
    query: req.query,
    headers: req.headers,
    body: req.body
  });
  
  // More detailed method checking
  console.log('Admin Login endpoint: Request method details:', {
    method: req.method,
    methodType: typeof req.method,
    methodLength: req.method ? req.method.length : 0,
    isPost: req.method === "POST",
    methodUppercase: req.method ? req.method.toUpperCase() : 'undefined',
    methodLowercase: req.method ? req.method.toLowerCase() : 'undefined'
  });
  
  if (req.method !== "POST") {
    console.log('Admin Login endpoint: Method not allowed', req.method);
    return res.status(405).json({ 
      message: "Method not allowed. Expected POST, got " + req.method,
      method: req.method,
      allowed: "POST"
    });
  }

  try {
    console.log('Admin Login endpoint: Admin login attempt');
    
    const { username, password } = req.body;
    if (!username || !password) {
      console.log('Admin Login endpoint: Username or password missing');
      return res.status(400).json({ message: 'Username and password required' });
    }

    // Check if we have a real database connection
    if (!pool) {
      console.log('Admin Login endpoint: Database not initialized');
      return res.status(500).json({ message: 'Database not initialized' });
    }

    // Fetch admin from database using raw SQL
    const client = await pool.connect();
    try {
      console.log('Admin Login endpoint: Checking credentials for', username);
      
      const result = await client.query(
        'SELECT id, username, password, email, role, is_active, last_login FROM admins WHERE username = $1',
        [username]
      );
      
      if (result.rows.length === 0) {
        console.log('Admin Login endpoint: Admin not found for username', username);
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      
      const admin = result.rows[0];
      
      // Check if admin is active
      if (!admin.is_active) {
        console.log('Admin Login endpoint: Admin account is inactive for', username);
        return res.status(401).json({ message: 'Account is inactive' });
      }
      
      // Verify password using bcrypt
      const bcrypt = await import('bcrypt');
      const isValidPassword = await bcrypt.compare(password, admin.password);
      
      if (!isValidPassword) {
        console.log('Admin Login endpoint: Invalid password for', username);
        return res.status(401).json({ message: 'Invalid credentials' });
      }
      
      // Update last login timestamp
      await client.query(
        'UPDATE admins SET last_login = NOW() WHERE id = $1',
        [admin.id]
      );
      
      // Generate JWT token
      const jwt = await import('jsonwebtoken');
      const token = jwt.sign(
        { adminId: admin.id, username: admin.username, role: admin.role }, 
        JWT_SECRET, 
        { expiresIn: '8h', algorithm: 'HS256' }
      );

      // Return admin data without password
      const adminData = {
        id: admin.id,
        username: admin.username,
        email: admin.email,
        role: admin.role,
      };

      console.log('Admin Login endpoint: Successful login for', username);
      
      res.status(200).json({
        admin: adminData,
        token: token,
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Admin Login endpoint: Login error:', error);
    res.status(500).json({ 
      message: 'Login failed', 
      error: error.message 
    });
  }
}

// ── Admin: verify Pi UID or Admin Login token owns the request ──────────────────
async function verifyAdminRequest(req: VercelRequest): Promise<{ ok: boolean; userId?: string; error?: string }> {
  let token = req.headers.authorization ? req.headers.authorization.replace(/^Bearer\s+/i, '').trim() : '';
  if (!token && req.headers['x-admin-token']) token = String(req.headers['x-admin-token']).trim();
  if (!token && req.headers['x-pi-token']) token = String(req.headers['x-pi-token']).trim();
  if (!token || token.split('.').length !== 3) return { ok: false, error: 'Unauthorized' };
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    if (decoded.role === 'admin' || decoded.adminId || isOwnerPiUID(decoded.piUID) || decoded.isAdmin) {
      return { ok: true, userId: decoded.userId || decoded.adminId || 'admin' };
    }
    return { ok: false, error: 'Forbidden' };
  } catch {
    return { ok: false, error: 'Invalid token' };
  }
}

// Handler for Admin Analytics
async function handleAdminAnalytics(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(401).json({ message: auth.error });

  try {
    const result = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM app_users)::int                                          AS "totalUsers",
        (SELECT COUNT(*) FROM app_transactions)::int                                   AS "totalTransactions",
        COALESCE((SELECT SUM(pi_amount::numeric) FROM app_transactions WHERE status='completed'),0)::float AS "totalRevenue",
        CASE WHEN (SELECT COUNT(*) FROM app_transactions) = 0 THEN 0
             ELSE ROUND(
               (SELECT COUNT(*) FROM app_transactions WHERE status='completed')::numeric
               / (SELECT COUNT(*) FROM app_transactions)::numeric * 100, 2
             )
        END::float                                                                     AS "successRate"
    `);
    return res.json(result.rows[0]);
  } catch (e: any) {
    console.error('Admin analytics error:', e.message);
    return res.status(500).json({ message: 'Failed to fetch analytics' });
  }
}

// Handler for Admin Users list
async function handleAdminUsers(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(401).json({ message: auth.error });

  try {
    const result = await pool.query(`
      SELECT
        u.id,
        u.username,
        u.email,
        u.phone,
        u.country,
        u.is_active AS "isActive",
        COALESCE(u.total_spent::float, 0) AS "totalSpent",
        COUNT(t.id)::int AS "transactionCount"
      FROM app_users u
      LEFT JOIN app_transactions t ON t.user_id = u.id
      GROUP BY u.id
      ORDER BY u.created_at DESC
      LIMIT 500
    `);
    return res.json(result.rows);
  } catch (e: any) {
    console.error('Admin users error:', e.message);
    return res.status(500).json({ message: 'Failed to fetch users' });
  }
}

// Handler for Admin Transactions list
async function handleAdminTransactions(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(401).json({ message: auth.error });

  try {
    await pool.query(`
      ALTER TABLE app_transactions ADD COLUMN IF NOT EXISTS proof_url TEXT;
      ALTER TABLE app_transactions ADD COLUMN IF NOT EXISTS proof_type VARCHAR(50);
    `).catch(() => {});

    const result = await pool.query(`
      SELECT
        t.id,
        t.payment_id   AS "paymentId",
        t.txid,
        t.pi_amount    AS "piAmount",
        t.usd_amount   AS "usdAmount",
        t.status,
        t.created_at   AS "createdAt",
        COALESCE(t.proof_url, t.metadata->'paymentProof'->>'url') AS "proofUrl",
        COALESCE(t.proof_type, t.metadata->'paymentProof'->>'type') AS "proofType",
        t.metadata->'paymentProof'->>'notes' AS "proofNotes",
        json_build_object('username', u.username, 'email', u.email) AS "user",
        CASE
          WHEN p.id IS NOT NULL THEN json_build_object('name', p.name, 'game', p.game)
          ELSE json_build_object('name', 'N/A', 'game', 'N/A')
        END AS "package"
      FROM app_transactions t
      LEFT JOIN app_users u ON u.id = t.user_id
      LEFT JOIN app_packages p ON p.id = t.package_id
      ORDER BY t.created_at DESC
      LIMIT 500
    `);
    return res.json(result.rows);
  } catch (e: any) {
    console.error('Admin transactions error:', e.message);
    return res.status(500).json({ message: 'Failed to fetch transactions' });
  }
}

// Handler for Admin Packages list + create
async function handleAdminPackages(req: VercelRequest, res: VercelResponse) {
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(401).json({ message: auth.error });

  if (req.method === 'GET') {
    try {
      const result = await pool.query(`
        SELECT id, game, name, in_game_amount AS "inGameAmount",
               usdt_value AS "usdtValue", is_active AS "isActive"
        FROM app_packages ORDER BY created_at DESC
      `);
      return res.json(result.rows);
    } catch (e: any) {
      return res.status(500).json({ message: 'Failed to fetch packages' });
    }
  }

  if (req.method === 'POST') {
    try {
      const { game, name, inGameAmount, usdtValue, image } = req.body;
      const result = await pool.query(
        `INSERT INTO app_packages (game, name, in_game_amount, usdt_value, image)
         VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [game, name, inGameAmount, usdtValue, image || '']
      );
      return res.json(result.rows[0]);
    } catch (e: any) {
      return res.status(500).json({ message: 'Failed to create package' });
    }
  }

  return res.status(405).json({ message: 'Method not allowed' });
}

// Handler for Admin Package update (PUT /api/admin/packages/:id)
async function handleAdminPackageUpdate(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'PUT') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(401).json({ message: auth.error });

  try {
    // Extract id from path: /api/admin/packages/:id
    const id = (req.url || '').split('/').pop()?.split('?')[0];
    if (!id) return res.status(400).json({ message: 'Package ID required' });

    const { isActive, game, name, inGameAmount, usdtValue } = req.body;
    const fields: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (isActive !== undefined) { fields.push(`is_active = $${idx++}`); values.push(isActive); }
    if (game !== undefined)     { fields.push(`game = $${idx++}`);      values.push(game); }
    if (name !== undefined)     { fields.push(`name = $${idx++}`);      values.push(name); }
    if (inGameAmount !== undefined) { fields.push(`in_game_amount = $${idx++}`); values.push(inGameAmount); }
    if (usdtValue !== undefined) { fields.push(`usdt_value = $${idx++}`); values.push(usdtValue); }

    if (fields.length === 0) return res.status(400).json({ message: 'No fields to update' });

    values.push(id);
    const result = await pool.query(
      `UPDATE app_packages SET ${fields.join(', ')}, updated_at = NOW()
       WHERE id = $${idx} RETURNING id, game, name, in_game_amount AS "inGameAmount", usdt_value AS "usdtValue", is_active AS "isActive"`,
      values
    );
    if (result.rows.length === 0) return res.status(404).json({ message: 'Package not found' });
    return res.json(result.rows[0]);
  } catch (e: any) {
    console.error('Admin package update error:', e.message);
    return res.status(500).json({ message: 'Failed to update package' });
  }
}

// Handler for Incomplete Payment
async function handleIncompletePaymentV2(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    console.log('Incomplete Payment endpoint: Method not allowed', req.method);
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    let authenticatedClaims: { userId: string; piUID?: string };
    try {
      authenticatedClaims = getAuthenticatedClaims(req);
    } catch (authError: any) {
      return res.status(401).json({ message: authError.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
    }
    const authenticatedUserId = authenticatedClaims.userId;

    const { paymentId } = req.body;
    if (!paymentId) {
      return res.status(400).json({ message: 'Payment ID required' });
    }

    if (!isPiServerConfigured()) {
      return res.status(503).json({ message: 'Pi Network payments are not configured' });
    }

    const ownershipResult = await pool.query(
      'SELECT user_id FROM app_transactions WHERE payment_id = $1 LIMIT 1',
      [paymentId]
    );
    const hasLocalTransaction = ownershipResult.rows.length > 0;
    if (hasLocalTransaction && String(ownershipResult.rows[0].user_id) !== authenticatedUserId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    const userResult = await pool.query(
      'SELECT pi_uid FROM app_users WHERE id = $1 LIMIT 1',
      [authenticatedUserId]
    );
    const userPiUID = String(userResult.rows[0]?.pi_uid || authenticatedClaims.piUID || '').trim();

    console.log('Incomplete Payment endpoint: Handling incomplete payment', { paymentId, hasLocalTransaction });

    const paymentStatusResponse = await axios.get(`${PI_API_BASE}/v2/payments/${encodeURIComponent(paymentId)}`, {
      headers: {
        'Authorization': `Key ${PI_SERVER_API_KEY}`,
      }
    });

    const paymentStatus = paymentStatusResponse.data;
    if (!paymentStatus || typeof paymentStatus !== 'object') {
      return res.status(502).json({ message: 'Invalid response from Pi Network API' });
    }

    if (paymentStatus.user_uid && userPiUID && String(paymentStatus.user_uid).trim() !== userPiUID) {
      return res.status(403).json({ message: 'Pi payment user does not match authenticated user' });
    }
    if (!hasLocalTransaction && (!paymentStatus.user_uid || !userPiUID)) {
      return res.status(404).json({ message: 'Transaction not found' });
    }

    console.log('Incomplete Payment endpoint: Payment state', paymentStatus.status);

    // 1. Cancelled on Pi Network — sync local record if present
    if (paymentStatus.status?.cancelled || paymentStatus.status?.user_cancelled) {
      if (hasLocalTransaction) {
        await pool.query(
          `UPDATE app_transactions SET status = 'cancelled', failure_reason = COALESCE(failure_reason, 'Cancelled on Pi Network'), updated_at = NOW() WHERE payment_id = $1 AND status <> 'completed'`,
          [paymentId]
        );
        await pool.query(`UPDATE payment_quotes SET status = 'cancelled' WHERE payment_id = $1 AND status <> 'completed'`, [paymentId]).catch(() => undefined);
      }
      return res.status(200).json({ success: true, message: 'Payment was cancelled on Pi Network' });
    }

    // 2. Already completed on Pi Network
    if (paymentStatus.status?.developer_completed) {
      const txid = paymentStatus.transaction?.txid;
      if (!paymentStatus.status.transaction_verified || !txid) {
        return res.status(400).json({ message: 'Pi payment is not verified on-chain' });
      }
      if (hasLocalTransaction) {
        const completionReq = Object.assign(Object.create(req), { body: { paymentId, txid } }) as VercelRequest;
        return handlePaymentComplete(completionReq, res);
      }
      return res.status(200).json({ success: true, message: 'Orphaned payment already completed on Pi Network', txid });
    }

    // 3. Not approved by developer OR never submitted to blockchain — cancel on Pi to unblock user
    const txid = paymentStatus.transaction?.txid;
    if (!paymentStatus.status?.developer_approved || !txid) {
      await axios.post(
        `${PI_API_BASE}/v2/payments/${encodeURIComponent(paymentId)}/cancel`,
        {},
        {
          headers: {
            'Authorization': `Key ${PI_SERVER_API_KEY}`,
            'Content-Type': 'application/json',
          }
        }
      );
      if (hasLocalTransaction) {
        await pool.query(
          `UPDATE app_transactions SET status = 'cancelled', failure_reason = 'Incomplete payment cancelled to unblock checkout', updated_at = NOW() WHERE payment_id = $1 AND status <> 'completed'`,
          [paymentId]
        );
        await pool.query(`UPDATE payment_quotes SET status = 'cancelled' WHERE payment_id = $1 AND status <> 'completed'`, [paymentId]).catch(() => undefined);
      }
      return res.status(200).json({ success: true, message: 'Incomplete payment cancelled to unblock new payments' });
    }

    // 4. Submitted on-chain with txid — verify and complete
    if (!paymentStatus.status?.transaction_verified) {
      return res.status(400).json({ message: 'Payment transaction not yet verified on-chain' });
    }

    if (hasLocalTransaction) {
      const completionReq = Object.assign(Object.create(req), { body: { paymentId, txid } }) as VercelRequest;
      return handlePaymentComplete(completionReq, res);
    }

    const completePaymentResponse = await axios.post(
      `${PI_API_BASE}/v2/payments/${encodeURIComponent(paymentId)}/complete`,
      { txid },
      {
        headers: {
          'Authorization': `Key ${PI_SERVER_API_KEY}`,
          'Content-Type': 'application/json'
        }
      }
    );

    if (completePaymentResponse.status === 200) {
      return res.status(200).json({ success: true, message: 'Orphaned incomplete payment completed on Pi Network', txid });
    }

    return res.status(500).json({ message: 'Payment completion failed', error: completePaymentResponse.data });
  } catch (error: any) {
    console.error('Incomplete Payment endpoint: Error handling incomplete payment:', error?.response?.data || error?.message || error);
    return res.status(500).json({ message: 'Error handling incomplete payment', error: error.message });
  }
}

// Enhanced payment completion function with detailed debugging
async function handlePaymentComplete(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    console.log('Payment Complete endpoint: Method not allowed', req.method);
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    console.log('Payment Complete endpoint: Payment completion request received', {
      body: getPublicBodyLog(req.body),
      headers: redactHeaders(req.headers)
    });
    
    const { paymentId, txid } = req.body;
    if (!paymentId || !txid) {
      console.log('Payment Complete endpoint: Payment ID or TXID missing in request body', req.body);
      return res.status(400).json({ message: 'Payment ID and TXID required' });
    }

    console.log('Payment Complete endpoint: Completing payment', { paymentId, txid });

    // Debug logging for payment completion
    console.log('Payment complete debug', {
      paymentId,
      txid,
      apiUrl: `https://api.minepi.com/v2/payments/${paymentId}/complete`,
      headers: {
        Authorization: `Key ${PI_SERVER_API_KEY ? '***' : 'MISSING'}`,
        'Content-Type': 'application/json'
      }
    });

    let authenticatedUserId: string;
    try {
      authenticatedUserId = getAuthenticatedUserId(req);
      console.log('Payment Complete endpoint: Authenticated user ID', authenticatedUserId);
    } catch (authError: any) {
      console.error('Payment Complete endpoint: Authentication failed', authError?.message || authError);
      if (authError.name === 'TokenExpiredError') {
        return res.status(401).json({ message: 'Token expired. Please log in again.' });
      }
      return res.status(401).json({ message: authError.message || 'Unauthorized' });
    }

    let skipPiComplete = false;
    // Check payment status before attempting to complete
    try {
      console.log('Payment Complete endpoint: Checking payment status before completion');
      const paymentStatusResponse = await axios.get(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}`, {
        headers: {
          'Authorization': `Key ${PI_SERVER_API_KEY}`,
        },
        timeout: 10000,
      });

      if (paymentStatusResponse.status !== 200) {
        console.error('Payment Complete endpoint: Failed to get payment status:', paymentStatusResponse.status, paymentStatusResponse.data);
        return res.status(502).json({ message: 'Failed to verify payment status with Pi Network' });
      }

      const paymentStatus = paymentStatusResponse.data;
      if (!paymentStatus || typeof paymentStatus !== 'object') {
        return res.status(502).json({ message: 'Invalid payment status response from Pi Network' });
      }
      console.log('Payment Complete endpoint: Payment status:', paymentStatus);

      const isSandbox = process.env.PI_SANDBOX_MODE === 'true';
      const expectedNetwork = isSandbox ? 'Pi Testnet' : 'Pi Network';
      if (paymentStatus.direction && paymentStatus.direction !== 'user_to_app') {
        return res.status(400).json({ message: 'Pi payment direction is invalid' });
      }
      if (paymentStatus.network && String(paymentStatus.network).trim().toLowerCase() !== expectedNetwork.toLowerCase()) {
        return res.status(400).json({ message: `Pi payment network mismatch (expected ${expectedNetwork})` });
      }
      if (paymentStatus.status?.cancelled || paymentStatus.status?.user_cancelled) {
        return res.status(400).json({ message: 'Pi payment was cancelled and cannot be completed' });
      }

      const verifiedTxid = paymentStatus.transaction?.txid;
      if (paymentStatus.status?.developer_completed) {
        if (!paymentStatus.status.transaction_verified || !paymentStatus.transaction?.verified || !verifiedTxid) {
          return res.status(400).json({ message: 'Pi payment is not verified on-chain' });
        }
        if (verifiedTxid !== txid) {
          return res.status(400).json({ message: 'Transaction ID does not match the verified Pi payment' });
        }
        console.log('Payment Complete endpoint: Payment already completed on Pi, skipping complete call');
        skipPiComplete = true;
      } else {
        if (!paymentStatus.status?.developer_approved) {
          console.warn('Payment Complete endpoint: Payment not yet approved by developer, cannot complete');
          return res.status(400).json({ message: 'Payment not yet approved by developer' });
        }
        if (!paymentStatus.status?.transaction_verified || !paymentStatus.transaction?.verified) {
          console.warn('Payment Complete endpoint: Payment transaction not yet verified, cannot complete');
          return res.status(400).json({ message: 'Payment transaction not yet verified' });
        }
        if (!verifiedTxid || verifiedTxid !== txid) {
          return res.status(400).json({ message: 'Transaction ID does not match the verified Pi payment' });
        }
      }
    } catch (statusError: any) {
      console.error('Payment Complete endpoint: Payment status check failed:', statusError);
      return res.status(500).json({ message: 'Payment status check failed', error: statusError.message });
    }

    // Test database connectivity first
    const dbConnected = await testDatabaseConnectivity(); // Quick test
    if (!dbConnected) {
      console.error('Payment Complete endpoint: Database connection failed');
      return res.status(500).json({ message: 'Database connection failed' });
    }

    // Get transaction from database
    let client = await pool.connect();
    let clientReleased = false;
    const releasePaymentClient = () => {
      if (!clientReleased) {
        client.release();
        clientReleased = true;
      }
    };

    let completed = false;
    const maxRetries = 3;
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

    try {
        // Get transaction by paymentId for the authenticated user
        const transactionResult = await client.query(
            'SELECT t.*, u.pi_uid as user_pi_uid, u.email as user_email, u.username as user_username, u.wallet_address as user_wallet_address, u.phone as user_phone, u.game_accounts as user_game_accounts, u.social_accounts as user_social_accounts, p.name as package_name, p.game as package_game, p.in_game_amount as package_in_game_amount FROM app_transactions t JOIN app_users u ON t.user_id = u.id LEFT JOIN app_packages p ON t.package_id = p.id WHERE t.payment_id = $1 AND t.user_id = $2',
            [paymentId, authenticatedUserId],
        );

        if (transactionResult.rows.length === 0) {
          const existingTransactionResult = await client.query(
            'SELECT user_id FROM app_transactions WHERE payment_id = $1',
            [paymentId]
          );
          if (existingTransactionResult.rows.length > 0) {
            console.warn('Payment Complete endpoint: Payment ID belongs to another user', {
              paymentId,
              authenticatedUserId,
              transactionUserId: existingTransactionResult.rows[0].user_id
            });
            return res.status(403).json({ message: 'Forbidden' });
          }

          console.warn('Payment Complete endpoint: Transaction not found for authenticated user', { paymentId, authenticatedUserId });
          return res.status(404).json({ message: 'Transaction not found for current user' });
        }

        const transaction = transactionResult.rows[0];
        console.log('Payment Complete endpoint: Transaction found', { transactionId: transaction.id });
        if (!isPiServerConfigured()) {
          console.error('Payment Complete endpoint: Pi Server API Key not configured');
          return res.status(500).json({ message: 'Pi Server API Key not configured' });
        }
        if (!skipPiComplete) {
          for (let attempt = 0; attempt < maxRetries; attempt++) {
            try {
              console.log(`Payment Complete endpoint: Attempt ${attempt + 1} to complete payment with Pi Network`, { paymentId, txid });
              
              const piResponse = await axios.post(
                  `https://api.minepi.com/v2/payments/${paymentId}/complete`,
                  { txid },
                  {
                    headers: {
                      'Authorization': `Key ${PI_SERVER_API_KEY}`,
                      'Content-Type': 'application/json',
                    },
                    timeout: 10000 // 10 second timeout
                  }
                );
              
              if (piResponse.status === 200) {
                console.log('Payment Complete endpoint: Pi Network completion successful');
                const completionData = piResponse.data;
                console.log('Payment Complete endpoint: Pi Network completion response:', completionData);
                completed = true;
                break;
              }

              console.error(`Payment Complete endpoint: Pi Network completion attempt ${attempt + 1} failed with status:`, piResponse.status);
              const errorData = await piResponse.data;
              console.error('Payment Complete endpoint: Pi Network error data:', errorData);
              
              if (piResponse.status === 400) {
                console.error('Payment Complete endpoint: 400 error indicates invalid request - check payment state, txid validity, and authorization header');
                console.error('Payment Complete endpoint: Common causes of 400 errors:');
                console.error('  1. Payment already completed');
                console.error('  2. Invalid txid');
                console.error('  3. Payment not yet approved by user');
                console.error('  4. Wrong network (testnet vs mainnet)');
                console.error('  5. Expired App Access Token');
              }
            } catch (piError: any) {
              console.error(`Payment Complete endpoint: Pi Network completion attempt ${attempt + 1} failed:`, piError.message);
              console.error('Payment Complete endpoint: Pi Network completion error:', piError?.message || 'Pi API request failed');

              if (attempt < maxRetries - 1) {
                const waitTime = Math.pow(2, attempt) * 2000; // 2s, 4s, 6s
                console.warn(`Payment Complete endpoint: Retry ${attempt + 1}/${maxRetries}: Waiting ${waitTime/1000}s before retrying...`);
                await delay(waitTime);
              }
            }
          }
        } else {
          completed = true;
          console.log('Payment Complete endpoint: Skipping Pi completion because payment is already completed on Pi');
        }
        
        if (!completed) {
          console.log('Payment Complete endpoint: Payment completion failed with Pi Network API');
          // Update transaction status to failed in database
          if (transaction) {
            await client.query(
              'UPDATE app_transactions SET status = $1, failure_reason = $2, updated_at = NOW() WHERE id = $3',
              ['failed', 'Payment completion failed with Pi Network API', transaction.id]
            );
            console.log('Payment Complete endpoint: Transaction marked as failed in database');
            releasePaymentClient();
            
            // Send failure notification email to user
            try {
              if (transaction.user_email && transaction.package_name) {
                // Load email service dynamically
                const emailModule = await import('../dist/server/services/email.js');
                const { sendPaymentFailureNotification } = emailModule;
                
                console.log('Payment Complete endpoint: Attempting to send payment failure notification email to user:', transaction.user_email);
                const emailResult = await sendPaymentFailureNotification({
                  to: transaction.user_email,
                  username: transaction.user_username,
                  packageName: transaction.package_name,
                  piAmount: transaction.pi_amount,
                  failureReason: 'Payment completion failed with Pi Network API',
                  transactionId: transaction.id,
                  paymentId: paymentId,
                  isCancelled: false,
                  game: transaction.payment_type === 'AD_PROMOTION' ? 'ADVERTISEMENT' : transaction.package_game,
                  gameAccounts: transaction.user_game_accounts,
                  socialAccounts: transaction.user_social_accounts
                });
                
                if (emailResult) {
                  console.log('Payment Complete endpoint: Payment failure notification email sent successfully to user:', transaction.user_email);
                } else {
                  console.log('Payment Complete endpoint: Failed to send payment failure notification email to user:', transaction.user_email);
                }
              } else {
                console.log('Payment Complete endpoint: Skipping failure notification email - missing user email or package name');
              }
            } catch (emailError) {
              console.error('Payment Complete endpoint: Payment failure notification email sending failed:', emailError);
            }
          }
          // Return error response
          return res.status(500).json({ 
            message: 'Payment completion failed with Pi Network API', 
            paymentId,
            txid
          });
        }

      // If we have a transaction in our database, update it
      if (transaction) {
        // Get wallet address from Stellar Horizon API using the blockchain txid
        // This is the MOST RELIABLE way to get the user's actual wallet address
        let walletAddress = '';

        if (txid && txid.length > 10) {
          console.log(`Payment Complete endpoint: Fetching user wallet from Stellar Horizon using txid: ${txid}`);
          walletAddress = (await extractWalletAddressFromStellarTx(txid)) || '';
          if (walletAddress) {
            console.log('Payment Complete endpoint: User wallet extracted from Stellar Horizon');
          }
        } else {
          console.log('Payment Complete endpoint: No txid available, cannot fetch wallet from Stellar Horizon');
        }

        if (!walletAddress) {
          console.log('Payment Complete endpoint: No wallet was resolved from the Stellar transaction');
        }

        if (!walletAddress) {
          const fallbackWallet = await extractWalletAddressFromPiPaymentDetails(paymentId);
          if (fallbackWallet) {
            walletAddress = fallbackWallet;
            console.log('Payment Complete endpoint: Fallback wallet extracted from Pi payment details');
          }
        }

        // If we still don't have the wallet address from Pi Network, 
        // check if we already have it stored for this user
        const existingWalletAddress = transaction?.user_wallet_address;
        if (!walletAddress && existingWalletAddress) {
          walletAddress = existingWalletAddress;
          console.log('Payment Complete endpoint: Using existing wallet address from user record');
        }

        // Securely bind wallet address if available and valid
        if (walletAddress && walletAddress.trim().length > 0) {
          let duplicateOwnerUserId: string | undefined;
          try {
            const duplicateOwnerResult = await client.query(
              'SELECT id FROM app_users WHERE wallet_address = $1 AND wallet_address IS NOT NULL AND TRIM(wallet_address) != \'\' AND id <> $2 LIMIT 1',
              [walletAddress, transaction.user_id]
            );
            duplicateOwnerUserId = duplicateOwnerResult.rows[0]?.id;
          } catch (dupErr) {
            console.error('Payment Complete endpoint: Error checking duplicate wallet:', dupErr);
          }

          const isUserAdmin = isOwnerPiUID(transaction.user_pi_uid);
          const decision = evaluateWalletBinding({
            incomingWalletAddress: walletAddress,
            currentWalletAddress: existingWalletAddress,
            duplicateOwnerUserId,
            authenticatedUserId: transaction.user_id,
            isAdminUser: isUserAdmin,
            allowWalletUpdate: true,
          });

          if (decision.allowed && decision.action === 'allow') {
            try {
              console.log('Payment Complete endpoint: Updating verified user wallet address');
              
              await client.query(
                'UPDATE app_users SET wallet_address = $1, wallet_verified_at = NOW(), wallet_verified_txid = $2, wallet_verified_payment_id = $3, updated_at = NOW() WHERE id = $4',
                [walletAddress, txid || null, paymentId, transaction.user_id]
              );
            } catch (updateError) {
              console.error('Payment Complete endpoint: Failed to update verified wallet address:', updateError instanceof Error ? updateError.message : String(updateError));
            }
          } else if (!decision.allowed) {
            console.warn('Payment Complete endpoint: Wallet binding skipped', { reason: decision.reason });
            // Do NOT abort the payment completion with 409 since the blockchain payment is already completed!
          }
        } else {
          console.log('Payment Complete endpoint: No wallet address available for user');
        }

        // Update transaction with txid and completed status only if Pi Network completion was successful
        if (completed) {
          await client.query(
            'UPDATE app_transactions SET status = $1, txid = $2, success_reason = $3, updated_at = NOW() WHERE id = $4',
            ['completed', txid, 'Payment successfully completed with Pi Network', transaction.id]
          );
          await client.query(`UPDATE payment_quotes SET status = 'completed' WHERE payment_id = $1`, [paymentId]);
          console.log('Payment Complete endpoint: Transaction completed successfully', { transactionId: transaction.id });

          await createAdvertisementForCompletedPayment(transaction);

          if (transaction.payment_type === 'SUBSCRIPTION' || transaction.metadata?.type === 'subscription') {
            try {
              const subscriptionDetails = transaction.metadata?.subscriptionDetails || {};
              const subscriptionType = subscriptionDetails.subscriptionType || transaction.metadata?.subscriptionType || 'weekly';
              const durationDays = subscriptionType === 'monthly' ? 30 : 7;
              await client.query(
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
                  transaction.user_id,
                  transaction.package_id || null,
                  paymentId,
                  durationDays,
                  subscriptionDetails.userName || null,
                  subscriptionDetails.userEmail || null,
                  subscriptionDetails.userPhone || subscriptionDetails.contactNumber || null,
                  subscriptionDetails.userGameIgn || null,
                  subscriptionDetails.userGameUid || null,
                  subscriptionDetails.userTeamName || null,
                  subscriptionType,
                  subscriptionDetails.subscriptionName || null,
                  subscriptionDetails.subscriptionDuration || null,
                  transaction.pi_amount,
                ]
              );
              console.log('Payment Complete endpoint: Subscription activated', {
                userId: transaction.user_id,
                paymentId,
                subscriptionType,
              });
            } catch (subscriptionError) {
              console.error('Payment Complete endpoint: Failed to activate subscription record:', subscriptionError);
            }
          }
          releasePaymentClient();
          
          // Process purchase rewards - Add tokens based on successful purchase count
          try {
            console.log('Payment Complete endpoint: Processing purchase rewards for user', transaction.user_id);
            
            // Import the purchase reward service
            const { PurchaseRewardService } = await import('../server/services/purchase-reward.js');
            
            // Process the completed purchase and award tokens if milestone reached
            const rewardResult = await PurchaseRewardService.processCompletedPurchase(
              transaction.user_id,
              transaction.id
            );
            
            if (rewardResult.success && rewardResult.tokensAwarded && rewardResult.tokensAwarded > 0) {
              console.log('Payment Complete endpoint: Purchase reward processed successfully:', {
                userId: transaction.user_id,
                tokensAwarded: rewardResult.tokensAwarded,
                milestone: rewardResult.milestone,
                message: rewardResult.message
              });
              
              // Optionally send notification email about the reward
              try {
                const { sendPurchaseRewardEmail } = await import('../dist/server/services/email-robust.js');
                await sendPurchaseRewardEmail({
                  to: transaction.user_email,
                  username: transaction.user_username,
                  tokensAwarded: rewardResult.tokensAwarded,
                  milestone: rewardResult.milestone || 0,
                  totalPurchases: rewardResult.message.match(/\d+ successful purchases/) ? 
                    parseInt(rewardResult.message.match(/\d+/)?.[0] || '0') : 0,
                  transactionId: transaction.id
                });
                console.log('Payment Complete endpoint: Reward notification email sent to user:', transaction.user_email);
              } catch (emailError) {
                console.error('Payment Complete endpoint: Failed to send reward notification email:', emailError);
                // Don't fail the transaction if email fails
              }

              // Send in-app reward notification
              sendPiInAppNotification({
                title: '🎁 Purchase Milestone Reward!',
                body: rewardResult.message || `Congratulations! You earned ${rewardResult.tokensAwarded} tokens!`,
                user_uid: transaction.user_pi_uid || '',
                userId: transaction.user_id,
                type: 'reward',
                subroute: '/dashboard',
                metadata: { tokensAwarded: rewardResult.tokensAwarded, milestone: rewardResult.milestone },
              }).catch(() => {});
            } else {
              console.log('Payment Complete endpoint: No milestone reward for this purchase:', rewardResult.message);
            }
          } catch (rewardError) {
            console.error('Payment Complete endpoint: Error processing purchase rewards:', rewardError);
            // Don't fail the transaction if reward processing fails
          }

          try {
            const redemptionResult = await applyCouponRedemptionForTransaction(transaction.id);
            console.log('Payment Complete endpoint: Marketing coupon redemption result:', redemptionResult);
          } catch (marketingError) {
            console.error('Payment Complete endpoint: Error applying marketing coupon redemption:', marketingError);
            // Do not fail transaction completion if coupon redemption fails
          }

          // Dispatch In-App Notification (Dashboard notification & Pi Network push)
          const completedQty = Math.max(1, parseInt(String(transaction.metadata?.quantity || 1), 10) || 1);
          const completedQtySuffix = `x${completedQty} quantity`;
          const rawPackageName = (transaction.package_name || transaction.package_id || 'your order').replace(/\s*–\s*[\d.,]+$/, '').trim();
          const packageNameWithQty = /x\d+\s+quantity/i.test(rawPackageName)
            ? rawPackageName
            : `${rawPackageName} ${completedQtySuffix}`;

          if (transaction.user_pi_uid || transaction.user_id) {
            sendPiInAppNotification({
              title: 'Payment Confirmed! 🎮',
              body: `Your payment of ${transaction.pi_amount} Pi for ${packageNameWithQty} has been confirmed. Thank you!`,
              user_uid: transaction.user_pi_uid,
              userId: transaction.user_id,
              type: 'purchase',
              metadata: { transactionId: transaction.id, piAmount: transaction.pi_amount, packageId: transaction.package_id, quantity: completedQty },
              subroute: '/dashboard'
            }).catch((err: any) => console.warn('Payment Complete endpoint: Non-blocking in-app notification note:', err?.message || err));
          }
        } else {
          console.log('Payment Complete endpoint: Pi Network completion was not successful, transaction remains in current status', { transactionId: transaction.id });
        }

        releasePaymentClient();

        // Send confirmation emails only for successful transactions using robust email service
        try {
          // Load the robust email service from source so local fixes apply immediately
          const { sendTransactionEmails, sendAdminPurchaseNotificationWithRetry } = await import('../server/services/email-robust.js');
          const emailClient = await pool.connect();

          const completedQty = Math.max(1, parseInt(String(transaction.metadata?.quantity || 1), 10) || 1);
          const completedQtySuffix = `x${completedQty} quantity`;
          const rawPackageName = (transaction.package_name || 'Package').replace(/\s*–\s*[\d.,]+$/, '').trim();
          const packageNameWithQty = /x\d+\s+quantity/i.test(rawPackageName)
            ? rawPackageName
            : `${rawPackageName} ${completedQtySuffix}`;

          const transactionForEmail = {
            ...transaction,
            package_name: packageNameWithQty,
            quantity: completedQty,
          };

          try {
            console.log('Payment Complete endpoint: Attempting to send all transaction emails with robust service');
            const emailResult = await sendTransactionEmails(transactionForEmail, emailClient, 'completed');

            if (emailResult) {
              console.log('Payment Complete endpoint: All transaction emails sent successfully');
            } else {
              console.log('Payment Complete endpoint: Some or all transaction emails failed to send');
            }
          } finally {
            emailClient.release();
          }
        } catch (emailError) {
          console.error('Payment Complete endpoint: Robust email sending failed:', emailError);
          // Fallback: attempt direct admin notification so admins still get notified
          try {
            const { getDefaultAdminEmails } = await import('../server/services/email-robust.js');
            const adminEmails = getDefaultAdminEmails();
            if (adminEmails.length > 0) {
              console.log('Payment Complete endpoint: Fallback sending admin notifications to', adminEmails);
              let fallbackAdminSentCount = 0;
              const fallbackQty = Math.max(1, parseInt(String(transaction.metadata?.quantity || 1), 10) || 1);
              const fallbackQtySuffix = `x${fallbackQty} quantity`;
              const rawPkgName = (transaction.package_name || 'Package').replace(/\s*–\s*[\d.,]+$/, '').trim();
              const fallbackPackageName = /x\d+\s+quantity/i.test(rawPkgName)
                ? rawPkgName
                : `${rawPkgName} ${fallbackQtySuffix}`;

              for (const adminEmail of adminEmails) {
                try {
                  const { sendAdminPurchaseNotification } = await import('../server/services/email.js');
                  await sendAdminPurchaseNotification({
                    adminEmail,
                    username: transaction.user_username,
                    userEmail: transaction.user_email,
                    userPhone: transaction.user_phone || 'Not provided',
                    packageName: fallbackPackageName,
                    quantity: fallbackQty,
                    game: transaction.payment_type === 'AD_PROMOTION' ? 'ADVERTISEMENT' : transaction.package_game,
                    inGameAmount: (transaction.package_in_game_amount || 0) * fallbackQty,
                    piAmount: transaction.pi_amount,
                    usdAmount: transaction.usd_amount,
                    gameAccount: transaction.game_account || 'Not provided',
                    transactionId: transaction.id,
                    paymentId: transaction.payment_id,
                    txid: transaction.txid
                  });
                  fallbackAdminSentCount++;
                  console.log('Payment Complete endpoint: Fallback admin email sent to', adminEmail);
                } catch (fallbackErr) {
                  console.error('Payment Complete endpoint: Fallback admin email failed for', adminEmail, fallbackErr);
                }
              }
              // Mark admin_email_sent if at least one fallback succeeded
              if (fallbackAdminSentCount > 0) {
                try {
                  await client.query(
                    'UPDATE app_transactions SET admin_email_sent = true, updated_at = NOW() WHERE id = $1',
                    [transaction.id]
                  );
                  console.log('Payment Complete endpoint: admin_email_sent flag set (fallback path)');
                } catch (updateErr) {
                  console.error('Payment Complete endpoint: Failed to set admin_email_sent flag (fallback):', updateErr);
                }
              }
            } else {
              console.warn('Payment Complete endpoint: No fallback admin emails configured');
            }
          } catch (fallbackError) {
            console.error('Payment Complete endpoint: Fallback admin notification failed:', fallbackError);
          }
        }

        if (completed) {
          res.status(200).json({ success: true, transactionId: transaction.id, txid });
        } else {
          // Even if Pi Network completion failed, we should still return a response
          res.status(500).json({ 
            success: false, 
            message: 'Payment completion failed with Pi Network API', 
            paymentId,
            txid
          });
        }
      } else {
        // If we don't have a transaction in our database, still return success
        // since we successfully completed the payment with Pi Network
        console.log('Payment Complete endpoint: Payment completed with Pi Network, no database transaction to update');
        res.status(200).json({ success: true, message: 'Payment completed successfully with Pi Network' });
      }
    } finally {
      releasePaymentClient();
    }
  } catch (error: any) {
    console.error('Payment Complete endpoint: Completion error:', error);
    res.status(500).json({ 
      message: 'Payment completion failed', 
      error: error.message 
    });
  }
}

// Handler for manually updating transaction status (for debugging purposes)
async function handleUpdateTransactionStatus(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    const { transactionId, status, txid } = req.body;
    
    if (!transactionId || !status) {
      return res.status(400).json({ message: "Transaction ID and status are required" });
    }

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();

    // Update transaction status
    const updateData: any = { status, updatedAt: new Date() };
    if (txid) {
      updateData.txid = txid;
    }
    
    const updatedTransaction = await storage.updateTransaction(transactionId, updateData);
    
    if (!updatedTransaction) {
      return res.status(404).json({ message: "Transaction not found" });
    }

    console.log('Transaction status updated manually:', { transactionId, status, txid });
    return res.status(200).json({ 
      message: "Transaction status updated successfully",
      transaction: updatedTransaction
    });
  } catch (error) {
    console.error('Update transaction status error:', error);
    return res.status(500).json({ 
      message: "Failed to update transaction status",
      error: error instanceof Error ? error.message : "Unknown error"
    });
  }
}

// Handler for syncing transaction statuses with Pi Network
async function handleSyncTransactionStatuses(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    console.log('Sync Transaction Statuses endpoint: Starting transaction status sync');
    
    // Only proceed if we have a real Pi Server API Key
    if (!isPiServerConfigured()) {
      console.log('Sync Transaction Statuses endpoint: Pi Server API Key not configured');
      return res.status(400).json({ message: "Pi Server API Key not configured" });
    }

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();
    
    // Load Pi Network service dynamically
    const piNetworkModule = await import('../dist/server/services/pi-network.js');
    const piNetworkService = piNetworkModule.piNetworkService;

    // Get all pending transactions from database
    const pendingTransactions = await storage.getPendingTransactions();
    console.log('Sync Transaction Statuses endpoint: Found', pendingTransactions.length, 'pending transactions');
    
    let updatedCount = 0;
    
    // Check each pending transaction with Pi Network
    for (const transaction of pendingTransactions) {
      try {
        console.log('Sync Transaction Statuses endpoint: Checking status for transaction', transaction.id, transaction.paymentId);
        
        // Get payment details from Pi Network
        const paymentDetails = await piNetworkService.getPayment(transaction.paymentId);
        
        if (!paymentDetails) {
          console.log('Sync Transaction Statuses endpoint: Could not fetch payment details for', transaction.paymentId);
          continue;
        }
        
        console.log('Sync Transaction Statuses endpoint: Payment details for', transaction.paymentId, paymentDetails.status);
        
        // Determine the correct status based on Pi Network response
        let newStatus = transaction.status; // Default to current status
        let failureReason = null; // Default to no reason
        
        if (paymentDetails.status.cancelled || paymentDetails.status.user_cancelled) {
          newStatus = 'cancelled';
          if (paymentDetails.status.cancelled) {
            failureReason = 'Payment cancelled by system';
          } else if (paymentDetails.status.user_cancelled) {
            failureReason = 'Payment cancelled by user';
          }
        } else if (
          paymentDetails.status.developer_completed &&
          paymentDetails.status.transaction_verified &&
          Boolean(paymentDetails.transaction?.txid)
        ) {
          newStatus = 'completed';
        } else if (!paymentDetails.status.developer_approved) {
          const createdTime = new Date(transaction.createdAt || new Date()).getTime();
          const currentTime = Date.now();
          const timeDiffMinutes = (currentTime - createdTime) / (1000 * 60);

          if (timeDiffMinutes >= 5) {
            newStatus = 'failed';
            failureReason = 'Payment was not completed within 5 minutes. This can happen when the user leaves the Pi flow, funds are insufficient, or the network interrupted the purchase.';
          }
        }
        
        // Update database if status has changed
        if (newStatus !== transaction.status) {
          console.log('Sync Transaction Statuses endpoint: Updating transaction', transaction.id, 'from', transaction.status, 'to', newStatus);
          
          const updateData: any = { status: newStatus, updatedAt: new Date() };
          
          // If completed, also update txid and success reason
          if (newStatus === 'completed' && paymentDetails.transaction?.txid) {
            updateData.txid = paymentDetails.transaction.txid;
            updateData.successReason = 'Payment successfully completed and verified with Pi Network';
          }
          
          // If failed or cancelled, also update failure reason
          if ((newStatus === 'failed' || newStatus === 'cancelled') && failureReason) {
            updateData.failureReason = failureReason;
          }
          
          await storage.updateTransaction(transaction.id, updateData);
          updatedCount++;
          
          console.log('Sync Transaction Statuses endpoint: Transaction', transaction.id, 'updated to', newStatus);
          
          // Send transaction status emails for all statuses (failed, cancelled, completed)
          if ((newStatus === 'failed' || newStatus === 'cancelled' || newStatus === 'completed') && 
              (failureReason || newStatus === 'completed')) {
            try {
              // Get full transaction details with user and package info
              const fullTransaction = await storage.getTransaction(transaction.id);
              if (fullTransaction) {
                console.log('Sync Transaction Statuses endpoint: Attempting to send transaction status emails for:', newStatus);
                // Import and use the unified transaction email service
                // Pass null as the client since the email service will handle its own database connections
                const { sendTransactionStatusEmails } = await import('../dist/server/services/transaction-emails.js');
                const emailResult = await sendTransactionStatusEmails(fullTransaction, null, newStatus);
                
                if (emailResult) {
                  console.log('Sync Transaction Statuses endpoint: Transaction status emails sent successfully for:', newStatus);
                } else {
                  console.log('Sync Transaction Statuses endpoint: Failed to send transaction status emails for:', newStatus);
                }
              } else {
                console.log('Sync Transaction Statuses endpoint: Skipping transaction status emails - could not get transaction details');
              }
            } catch (emailError) {
              console.error('Sync Transaction Statuses endpoint: Transaction status email sending failed:', emailError);
            }
          }
        } else {
          console.log('Sync Transaction Statuses endpoint: Transaction', transaction.id, 'status unchanged');
        }
      } catch (error) {
        console.error('Sync Transaction Statuses endpoint: Error checking transaction', transaction.id, error);
        // Continue with next transaction
      }
    }
    
    console.log('Sync Transaction Statuses endpoint: Sync completed, updated', updatedCount, 'transactions');
    return res.status(200).json({ 
      message: "Transaction status sync completed",
      updatedCount,
      totalChecked: pendingTransactions.length
    });
  } catch (error) {
    console.error('Sync Transaction Statuses endpoint: Sync error:', error);
    return res.status(500).json({ 
      message: "Failed to sync transaction statuses",
      error: error instanceof Error ? error.message : "Unknown error"
    });
  }
}

// Handler for payment cancellation
async function handlePaymentCancel(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    console.log('Payment Cancel endpoint: Method not allowed', req.method);
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    let authenticatedUserId: string;
    try {
      authenticatedUserId = getAuthenticatedUserId(req);
    } catch (authError: any) {
      return res.status(401).json({ message: authError.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
    }

    console.log('Payment Cancel endpoint: Request received');
    
    const { paymentId, quoteToken } = req.body;
    if (!paymentId) {
      console.log('Payment Cancel endpoint: Payment ID missing in request body', req.body);
      return res.status(400).json({ message: 'Payment ID required' });
    }

    console.log('Payment Cancel endpoint: Cancelling payment', { paymentId });

    // Update transaction status in database and retrieve full transaction details
    const client = await pool.connect();
    try {
      // First, update the transaction status
      const updateResult = await client.query(
        "UPDATE app_transactions SET status = $1, failure_reason = $2, updated_at = NOW() WHERE payment_id = $3 AND user_id = $4 AND status IN ('pending', 'approved')",
        ['cancelled', 'Payment cancelled by user', paymentId, authenticatedUserId]
      );
      
      if (updateResult.rowCount === 0) {
        const existingResult = await client.query(
          'SELECT status FROM app_transactions WHERE payment_id = $1 AND user_id = $2 LIMIT 1',
          [paymentId, authenticatedUserId]
        );
        if (existingResult.rows[0]?.status === 'completed') {
          return res.status(409).json({ message: 'A completed payment cannot be cancelled' });
        }
        if (existingResult.rows[0]?.status === 'cancelled') {
          console.log('Payment Cancel endpoint: Payment was already cancelled', { paymentId });
          return res.status(200).json({ success: true, message: 'Payment cancelled successfully' });
        }

        if (typeof quoteToken === 'string' && quoteToken) {
          let quote: any;
          try {
            quote = jwt.verify(quoteToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
          } catch {
            console.warn('Payment Cancel endpoint: Could not verify quote token while cancelling payment', { paymentId });
          }

          if (quote?.purpose === 'pi-payment-quote' &&
              quote.userId === authenticatedUserId &&
              typeof quote.quoteId === 'string') {
            const quoteResult = await client.query(
              `UPDATE payment_quotes SET status = 'cancelled'
               WHERE id = $1 AND user_id = $2 AND status IN ('reserved', 'pending')
                 AND (payment_id IS NULL OR payment_id = $3)
               RETURNING id`,
              [quote.quoteId, authenticatedUserId, paymentId]
            );
            if (quoteResult.rowCount === 1) {
              console.log('Payment Cancel endpoint: Released reserved payment quote', { paymentId });
              return res.status(200).json({ success: true, message: 'Payment cancelled successfully' });
            }
          }
        }

        await client.query(
          `UPDATE payment_quotes SET status = 'cancelled' WHERE payment_id = $1 AND user_id = $2 AND status = 'pending'`,
          [paymentId, authenticatedUserId]
        );
        console.warn('Payment Cancel endpoint: No pending transaction or matching quote was found', { paymentId });
        return res.status(404).json({ message: 'Pending transaction not found' });
      }
      
      const result = await client.query(
        'SELECT t.*, u.email as user_email, u.username as user_username, u.wallet_address as user_wallet_address, u.phone as user_phone, u.game_accounts as user_game_accounts, u.social_accounts as user_social_accounts, p.name as package_name, p.game as package_game, p.in_game_amount as package_in_game_amount FROM app_transactions t JOIN app_users u ON t.user_id = u.id LEFT JOIN app_packages p ON t.package_id = p.id WHERE t.payment_id = $1',
        [paymentId]
      );
      
      if (result.rows.length === 0) {
        console.log('Payment Cancel endpoint: Transaction not found after update for paymentId', paymentId);
        return res.status(404).json({ message: 'Transaction not found' });
      }
      
      const transaction = result.rows[0];
      await client.query(`UPDATE payment_quotes SET status = 'cancelled' WHERE payment_id = $1`, [paymentId]);
      console.log('Payment Cancel endpoint: Transaction updated to cancelled in database', { transactionId: transaction.id });
      
      // Send cancellation notification email to user
      try {
        if (transaction.user_email && transaction.package_name) {
          // Use the robust email service like the payment completion handler does
          const { sendTransactionStatusEmails } = await import('../dist/server/services/transaction-emails.js');
          
          console.log('Payment Cancel endpoint: Attempting to send payment cancellation notification email to user:', transaction.user_email);
          const emailResult = await sendTransactionStatusEmails(transaction, client, 'cancelled');
          
          if (emailResult) {
            console.log('Payment Cancel endpoint: Payment cancellation notification email sent successfully to user:', transaction.user_email);
          } else {
            console.log('Payment Cancel endpoint: Failed to send payment cancellation notification email to user:', transaction.user_email);
          }
        } else {
          console.log('Payment Cancel endpoint: Skipping cancellation notification email - missing user email or package name');
        }
      } catch (emailError) {
        console.error('Payment Cancel endpoint: Payment cancellation notification email sending failed:', emailError);
      }
      
      return res.status(200).json({ success: true, message: 'Payment cancelled successfully' });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Payment Cancel endpoint: Cancellation error:', error);
    res.status(500).json({ 
      message: 'Payment cancellation failed', 
      error: error.message 
    });
  }
}

// Handler for uploading payment proof (screenshot/video/receipt) after payment
async function handlePaymentUploadProof(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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
    try {
      authenticatedUserId = getAuthenticatedUserId(req);
    } catch {
      const adminAuth = await verifyAdminRequest(req);
      if (adminAuth.ok) {
        isAdmin = true;
        authenticatedUserId = adminAuth.userId || 'admin';
      }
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
        console.warn('Payment upload proof: transaction not found', { paymentId, transactionId });
        return res.status(404).json({ message: 'Transaction not found' });
      }

      const tx = existing.rows[0];

      // If an authenticated user token was passed, ensure they own the transaction (or is admin)
      if (authenticatedUserId && !isAdmin && tx.user_id && tx.user_id !== authenticatedUserId) {
        return res.status(403).json({ message: 'Not authorized to upload proof for this transaction' });
      }

      // If neither authenticated user nor admin, verify that the secret paymentId or txid matches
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

      // If this transaction belongs to a subscription, update pi_subscriptions as well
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

      console.log('Payment proof uploaded successfully for transaction', {
        transactionId: tx.id,
        paymentId: tx.payment_id,
        proofType,
        userId: tx.user_id
      });

      return res.status(200).json({
        success: true,
        message: 'Payment proof uploaded successfully',
        transaction: updated.rows[0]
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Payment upload proof error:', error);
    return res.status(500).json({ message: 'Failed to upload proof', error: error.message });
  }
}

// Handler for syncing transaction statuses with Pi Network using ES module service
async function handleSyncTransactionStatusesES(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    const authHeader = req.headers.authorization;
    const secretHeader = req.headers['x-secret-key'];
    const cronToken = process.env.CRON_AUTH_TOKEN;
    const marketingSecret = process.env.MARKETING_EMAIL_SECRET;
    const hasValidBearer = !!cronToken && authHeader === `Bearer ${cronToken}`;
    const hasValidSecret = !!secretHeader && (secretHeader === cronToken || secretHeader === marketingSecret);

    if (!hasValidBearer && !hasValidSecret) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    console.log('Sync Transaction Statuses ES endpoint: Starting transaction status sync');
    
    // Check if this is a test request with a specific email
    const { testEmail } = req.body || {};
    
    if (testEmail) {
      console.log('Sync Transaction Statuses ES endpoint: Test request with email', testEmail);
      
      // Load email service dynamically
      const emailModule = await import('../server/services/email.js');
      
      // Send a test email
      const testResult = await emailModule.sendPurchaseConfirmationEmail({
        to: testEmail,
        username: 'Test User',
        packageName: 'Test Package',
        piAmount: '10.00',
        usdAmount: '2.50',
        gameAccount: 'Test Game Account',
        transactionId: 'test-transaction-id',
        paymentId: 'test-payment-id',
        isTestnet: false
      });
      
      if (testResult) {
        console.log('Sync Transaction Statuses ES endpoint: Test email sent successfully to', testEmail);
        return res.status(200).json({ 
          message: "Test email sent successfully",
          email: testEmail
        });
      } else {
        console.log('Sync Transaction Statuses ES endpoint: Failed to send test email to', testEmail);
        return res.status(500).json({ 
          message: "Failed to send test email",
          email: testEmail
        });
      }
    }
    
    // Load ES module service dynamically
    const transactionSyncModule = await import('./services/transaction-sync.js');
    
    // Run the sync service
    const result = await transactionSyncModule.syncTransactionStatuses();
    
    console.log('Sync Transaction Statuses ES endpoint: Sync completed', result);
    return res.status(200).json({ 
      message: "Transaction status sync completed successfully using ES module service",
      ...result
    });
  } catch (error) {
    console.error('Sync Transaction Statuses ES endpoint: Sync error:', error);
    return res.status(500).json({ 
      message: "Failed to sync transaction statuses using ES module service",
      error: error instanceof Error ? error.message : "Unknown error"
    });
  }
}

// Handler for Leaderboard endpoint
async function handleLeaderboard(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 100, 500); // Max 500
    console.log('Leaderboard endpoint: Fetching leaderboard with limit:', limit);

    const client = await pool.connect();
    try {
      // Get top users by ranking points
      const result = await client.query(`
        SELECT 
          ur.rank,
          ur.tier,
          ur.points,
          ur.total_points,
          ur.purchase_points,
          ur.referral_points,
          ur.monthly_purchase_count,
          ur.streak_days,
          u.id as user_id,
          u.username,
          u.profile_picture,
          u.successful_purchases_count
        FROM user_rankings ur
        INNER JOIN app_users u ON ur.user_id = u.id
        ORDER BY ur.points DESC
        LIMIT $1
      `, [limit]);

      // Update ranks
      for (let i = 0; i < result.rows.length; i++) {
        await client.query(
          'UPDATE user_rankings SET rank = $1 WHERE user_id = $2',
          [i + 1, result.rows[i].user_id]
        );
        result.rows[i].rank = i + 1;
      }

      console.log('Leaderboard endpoint: Found', result.rows.length, 'ranking records');

      return res.status(200).json({
        success: true,
        leaderboard: result.rows,
        totalRecords: result.rows.length
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Leaderboard endpoint error:', error);
    return res.status(500).json({
      message: 'Failed to fetch leaderboard',
      error: error.message
    });
  }
}

// Handler for User Ranking endpoint
async function handleUserRanking(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (verifyError: any) {
      console.error('JWT verification error:', verifyError.message);
      return res.status(401).json({ message: 'Invalid token signature' });
    }

    const userId = decoded.userId;
    console.log('User Ranking endpoint: Fetching ranking for user:', userId);

    const client = await pool.connect();
    try {
      // Get user's ranking data
      const result = await client.query(`
        SELECT
          ur.rank,
          ur.tier,
          ur.points,
          ur.total_points,
          ur.purchase_points,
          ur.referral_points,
          ur.monthly_purchase_count,
          ur.streak_days,
          u.username,
          u.profile_picture,
          u.successful_purchases_count
        FROM user_rankings ur
        INNER JOIN app_users u ON ur.user_id = u.id
        WHERE ur.user_id = $1
      `, [userId]);

      if (result.rows.length === 0) {
        return res.status(404).json({
          message: 'User ranking not found',
          ranking: null
        });
      }

      const userRanking = result.rows[0];
      console.log('User Ranking endpoint: Found ranking data for user:', userId);

      return res.status(200).json({
        success: true,
        ranking: userRanking
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('User Ranking endpoint error:', error);
    return res.status(500).json({
      message: 'Failed to fetch user ranking',
      error: error.message
    });
  }
}

// Handler for Recent Purchases endpoint (for social proof on dashboard)
async function handleRecentPurchases(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  setShortCacheHeaders(res);

  try {
    const limit = Math.min(parseInt(req.query.limit as string) || 10, 50); // Max 50
    console.log('Recent Purchases endpoint: Fetching recent purchases with limit:', limit);

    const client = await pool.connect();
    try {
      // Public home feed: show recent purchases from all users, but keep wallet history private.
      const result = await client.query(`
        SELECT 
          t.id,
          t.created_at,
          u.username,
          COALESCE(
            pkg.name,
            CASE
              WHEN t.payment_type = 'AD_PROMOTION' THEN 'Creator Ad'
              WHEN t.payment_type = 'TOURNAMENT_ENTRY' THEN 'Tournament Entry'
              ELSE 'Unknown'
            END
          ) as package_name,
          COALESCE(
            pkg.game,
            CASE
              WHEN t.payment_type = 'AD_PROMOTION' THEN 'ADVERTISEMENT'
              WHEN t.payment_type = 'TOURNAMENT_ENTRY' THEN 'PUBG'
              ELSE 'Unknown'
            END
          ) as platform,
          t.pi_amount,
          t.status,
          u.username as display_name
        FROM app_transactions t
        INNER JOIN app_users u ON t.user_id = u.id
        LEFT JOIN app_packages pkg ON t.package_id = pkg.id
        WHERE (
          trim(lower(t.status)) IN ('completed', 'approved')
          OR (
            t.created_at > NOW() - INTERVAL '7 days'
            AND trim(lower(t.status)) NOT IN ('failed', 'cancelled')
          )
        )
        ORDER BY t.created_at DESC
        LIMIT $1
      `, [limit]);

      console.log('Recent Purchases endpoint: Found', result.rows.length, 'recent purchases');
      try {
        console.log('Recent Purchases endpoint: Sample IDs:', result.rows.slice(0, 5).map((r: any) => r.id));
      } catch (e) {
        console.log('Recent Purchases endpoint: Failed to log sample IDs', e);
      }

      const recentPurchasesList = result.rows.map((row: {
        id: string;
        display_name: string;
        package_name: string;
        platform: string;
        pi_amount: string;
        created_at: string | Date;
      }) => ({
        id: row.id,
        displayName: row.display_name,
        packageName: row.package_name,
        platform: row.platform,
        piAmount: row.pi_amount,
        createdAt: row.created_at,
        timeAgo: getTimeAgo(new Date(row.created_at))
      }));

      return res.status(200).json({
        success: true,
        recentPurchases: recentPurchasesList,
        totalCount: result.rows.length
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Recent Purchases endpoint error:', error);
    return res.status(500).json({
      message: 'Failed to fetch recent purchases',
      error: error.message
    });
  }
}

// Helper function to format time ago
function getTimeAgo(date: Date): string {
  const now = new Date();
  const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);
  
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ago';
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h ago';
  if (seconds < 604800) return Math.floor(seconds / 86400) + 'd ago';
  return date.toLocaleDateString();
}

let tournamentTablesReady: Promise<void> | null = null;
const TOURNAMENT_PLATFORM_FEE_RATE = 0.05;

function slugifyTournamentTitle(title: string) {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || `tournament-${Date.now()}`;
}

function mapTournament(row: any) {
  const computedPrizePool = row.computed_prize_pool_pi ?? row.prize_pool_pi;
  
  let mappedStatus = row.status;
  const now = new Date();
  const rawStatus = String(row.status || '').toLowerCase();
  
  if (!['completed', 'cancelled', 'ended'].includes(rawStatus)) {
    if (row.starts_at && new Date(row.starts_at) <= now) {
      mappedStatus = 'in_progress';
    } else if (row.registration_closes_at && new Date(row.registration_closes_at) <= now) {
      mappedStatus = 'registration_closed';
    }
  }

  return {
    id: row.id,
    title: row.title,
    description: row.description,
    game: row.game,
    mode: row.mode,
    teamSize: row.team_size,
    registrationFeePi: row.registration_fee_pi,
    prizePoolPi: computedPrizePool,
    platformFeeRate: TOURNAMENT_PLATFORM_FEE_RATE,
    platformFeePi: row.platform_fee_pi,
    paidEntries: row.paid_entries,
    status: mappedStatus,
    maxParticipants: row.max_participants,
    startsAt: row.starts_at,
    registrationClosesAt: row.registration_closes_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function ensureTournamentStatusIsCurrentPg(row: any, client?: PoolClient) {
  if (!row) return row;
  const status = String(row.status || '').toLowerCase();
  const now = new Date();
  const startsAt = row.starts_at ? new Date(row.starts_at) : null;
  const registrationClosesAt = row.registration_closes_at ? new Date(row.registration_closes_at) : null;

  let newStatus = row.status;

  if (startsAt && startsAt <= now) {
    if (!['in_progress', 'completed', 'ended', 'cancelled'].includes(status)) {
      newStatus = 'in_progress';
    }
  } else if (registrationClosesAt && registrationClosesAt <= now) {
    if (['registration_open', 'published'].includes(status)) {
      newStatus = 'registration_closed';
    }
  }

  if (newStatus !== row.status) {
    try {
      const executor = client ?? pool;
      await executor.query(
        `UPDATE tournaments SET status = $1, updated_at = now() WHERE id = $2`,
        [newStatus, row.id]
      );
      row.status = newStatus;
    } catch (err) {
      console.error('Failed to auto-update tournament status in db:', err);
    }
  }
  return row;
}

async function deleteIfTournamentTableExists(client: any, table: string, condition: string, tournamentId: string) {
  const exists = await client.query(`SELECT to_regclass($1) AS table_name`, [`public.${table}`]);
  if (!exists.rows[0]?.table_name) return;
  await client.query(`DELETE FROM ${table} WHERE ${condition}`, [tournamentId]);
}

function mapMatch(row: any) {
  return {
    id: row.id,
    tournamentId: row.tournament_id,
    lobbyId: row.lobby_id,
    matchNumber: row.match_number,
    status: row.status,
    mapName: row.map_name,
    roomCode: row.room_code,
    roomPassword: row.room_password,
    scheduledAt: row.scheduled_at,
  };
}

function mapLobby(row: any) {
  return {
    id: row.id,
    tournamentId: row.tournament_id,
    name: row.name,
    mapName: row.map_name,
    roomCode: row.room_code,
    roomPassword: row.room_password,
    status: row.status,
    createdAt: row.created_at,
  };
}

function isMissingTournamentTableError(error: any) {
  return error?.code === '42P01' && /tournament/i.test(String(error?.message || ''));
}

async function ensureMatchResultsSchema(executor: PoolClient | Pool) {
  try {
    await executor.query(`
      CREATE TABLE IF NOT EXISTS tournament_lobbies (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id varchar NOT NULL,
        match_id varchar,
        name text NOT NULL DEFAULT 'Lobby',
        map_name text,
        room_code text,
        room_password text,
        status text NOT NULL DEFAULT 'waiting',
        capacity integer NOT NULL DEFAULT 100,
        metadata jsonb DEFAULT '{}'::jsonb,
        created_at timestamp DEFAULT now(),
        updated_at timestamp DEFAULT now()
      );
      ALTER TABLE tournament_lobbies ADD COLUMN IF NOT EXISTS match_id varchar;
      ALTER TABLE tournament_lobbies ADD COLUMN IF NOT EXISTS map_name text;
      ALTER TABLE tournament_lobbies ADD COLUMN IF NOT EXISTS room_code text;
      ALTER TABLE tournament_lobbies ADD COLUMN IF NOT EXISTS room_password text;

      CREATE TABLE IF NOT EXISTS tournament_matches (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id varchar NOT NULL,
        lobby_id varchar,
        round integer NOT NULL DEFAULT 1,
        match_number integer NOT NULL DEFAULT 1,
        status text NOT NULL DEFAULT 'scheduled',
        room_code text,
        room_password text,
        map_name text,
        scheduled_at timestamp,
        started_at timestamp,
        completed_at timestamp,
        stream_url text,
        vod_url text,
        metadata jsonb DEFAULT '{}'::jsonb,
        created_at timestamp DEFAULT now(),
        updated_at timestamp DEFAULT now()
      );
      ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS map_name text;
      ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS room_code text;
      ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS room_password text;
      ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS status text DEFAULT 'scheduled';
      ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS completed_at timestamp;

      CREATE TABLE IF NOT EXISTS tournament_match_results (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        match_id varchar NOT NULL,
        team_id varchar,
        placement integer,
        kills integer NOT NULL DEFAULT 0,
        wwcd integer NOT NULL DEFAULT 0,
        placement_points integer NOT NULL DEFAULT 0,
        points_awarded integer NOT NULL DEFAULT 0,
        prize_pi numeric(18,8) NOT NULL DEFAULT 0,
        metadata jsonb DEFAULT '{}'::jsonb,
        created_at timestamp DEFAULT now()
      );
      ALTER TABLE tournament_match_results ADD COLUMN IF NOT EXISTS placement_points integer NOT NULL DEFAULT 0;
      ALTER TABLE tournament_match_results ADD COLUMN IF NOT EXISTS points_awarded integer NOT NULL DEFAULT 0;
      ALTER TABLE tournament_match_results ADD COLUMN IF NOT EXISTS prize_pi numeric(18,8) NOT NULL DEFAULT 0;
      ALTER TABLE tournament_match_results ADD COLUMN IF NOT EXISTS metadata jsonb DEFAULT '{}'::jsonb;
      ALTER TABLE tournament_match_results ADD COLUMN IF NOT EXISTS wwcd integer NOT NULL DEFAULT 0;

      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'tournament_match_results'
            AND column_name = 'wwcd'
            AND data_type = 'boolean'
        ) THEN
          ALTER TABLE tournament_match_results ALTER COLUMN wwcd TYPE integer USING (CASE WHEN wwcd THEN 1 ELSE 0 END);
          ALTER TABLE tournament_match_results ALTER COLUMN wwcd SET DEFAULT 0;
        END IF;
      END $$;

      ALTER TABLE tournament_match_results DROP CONSTRAINT IF EXISTS tournament_match_results_team_id_fkey;
      ALTER TABLE tournament_match_results DROP CONSTRAINT IF EXISTS tournament_match_results_match_id_fkey;

      CREATE TABLE IF NOT EXISTS tournament_leaderboards (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        tournament_id varchar NOT NULL,
        team_id varchar,
        rank integer NOT NULL DEFAULT 1,
        total_points integer NOT NULL DEFAULT 0,
        total_kills integer NOT NULL DEFAULT 0,
        matches_played integer NOT NULL DEFAULT 0,
        wwcd_count integer NOT NULL DEFAULT 0,
        updated_at timestamp DEFAULT now()
      );
      ALTER TABLE tournament_leaderboards DROP CONSTRAINT IF EXISTS tournament_leaderboards_team_id_fkey;
      ALTER TABLE tournament_leaderboards DROP CONSTRAINT IF EXISTS tournament_leaderboards_tournament_id_fkey;
      ALTER TABLE tournament_leaderboards ADD COLUMN IF NOT EXISTS matches_played integer NOT NULL DEFAULT 0;
      ALTER TABLE tournament_leaderboards ADD COLUMN IF NOT EXISTS wwcd_count integer NOT NULL DEFAULT 0;
      ALTER TABLE tournament_leaderboards ADD COLUMN IF NOT EXISTS total_points integer NOT NULL DEFAULT 0;
      ALTER TABLE tournament_leaderboards ADD COLUMN IF NOT EXISTS total_kills integer NOT NULL DEFAULT 0;

      ALTER TABLE tournament_teams ALTER COLUMN captain_user_id DROP NOT NULL;
      ALTER TABLE tournament_teams ALTER COLUMN invite_code DROP NOT NULL;
      ALTER TABLE tournament_teams DROP CONSTRAINT IF EXISTS tournament_teams_captain_user_id_fkey;
    `);
  } catch (schemaErr: any) {
    console.warn('ensureMatchResultsSchema warning:', schemaErr?.message || schemaErr);
  }
}

let tournamentTablesVerified = false;

async function ensureTournamentTables(client?: PoolClient) {
  if (tournamentTablesVerified) {
    return;
  }
  if (!tournamentTablesReady) {
    tournamentTablesReady = (async () => {
      try {
        const executor = client || pool;
        // Check if full tournament schema exists including leaderboards
        const checkResult = await executor.query(
          `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'tournament_leaderboards' LIMIT 1`
        );
        if (checkResult.rows.length > 0) {
          await ensureMatchResultsSchema(executor);
          tournamentTablesVerified = true;
          return;
        }

        await executor.query(`
          CREATE TABLE IF NOT EXISTS tournaments (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            title text NOT NULL,
            slug text NOT NULL UNIQUE,
            description text NOT NULL,
            game text NOT NULL,
            mode text NOT NULL CHECK (mode IN ('solo', 'duo', 'squad')),
            format text NOT NULL DEFAULT 'elimination',
            skill_level text NOT NULL DEFAULT 'open',
            status text NOT NULL DEFAULT 'draft',
            visibility text NOT NULL DEFAULT 'public',
            max_participants integer NOT NULL,
            min_participants integer NOT NULL DEFAULT 2,
            team_size integer NOT NULL DEFAULT 1,
            registration_fee_pi numeric(18,8) NOT NULL DEFAULT 0,
            prize_pool_pi numeric(18,8) NOT NULL DEFAULT 0,
            currency text NOT NULL DEFAULT 'PI',
            rules text,
            region text NOT NULL DEFAULT 'global',
            platform text NOT NULL DEFAULT 'mobile',
            room_settings jsonb DEFAULT '{}'::jsonb,
            stream_settings jsonb DEFAULT '{}'::jsonb,
            metadata jsonb DEFAULT '{}'::jsonb,
            registration_opens_at timestamp,
            registration_closes_at timestamp,
            check_in_opens_at timestamp,
            starts_at timestamp NOT NULL DEFAULT now(),
            ends_at timestamp,
            created_by varchar REFERENCES app_users(id),
            created_at timestamp DEFAULT now(),
            updated_at timestamp DEFAULT now()
          );

          CREATE TABLE IF NOT EXISTS tournament_teams (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            tournament_id varchar NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
            name text NOT NULL,
            captain_user_id varchar NOT NULL REFERENCES app_users(id),
            invite_code text NOT NULL UNIQUE,
            status text NOT NULL DEFAULT 'forming',
            seed integer,
            average_elo integer NOT NULL DEFAULT 1000,
            metadata jsonb DEFAULT '{}'::jsonb,
            created_at timestamp DEFAULT now(),
            updated_at timestamp DEFAULT now()
          );

          CREATE TABLE IF NOT EXISTS tournament_team_members (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            team_id varchar NOT NULL REFERENCES tournament_teams(id) ON DELETE CASCADE,
            user_id varchar NOT NULL REFERENCES app_users(id),
            role text NOT NULL DEFAULT 'member',
            status text NOT NULL DEFAULT 'active',
            joined_at timestamp DEFAULT now(),
            UNIQUE (team_id, user_id)
          );

          CREATE TABLE IF NOT EXISTS tournament_registrations (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            tournament_id varchar NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
            user_id varchar NOT NULL REFERENCES app_users(id),
            team_id varchar REFERENCES tournament_teams(id),
            status text NOT NULL DEFAULT 'pending_payment',
            payment_status text NOT NULL DEFAULT 'unpaid',
            payment_id text,
            transaction_id varchar REFERENCES app_transactions(id),
            paid_amount_pi numeric(18,8) NOT NULL DEFAULT 0,
            registered_at timestamp DEFAULT now(),
            cancelled_at timestamp,
            metadata jsonb DEFAULT '{}'::jsonb,
            UNIQUE (tournament_id, user_id)
          );

          CREATE TABLE IF NOT EXISTS tournament_lobbies (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            tournament_id varchar NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
            match_id varchar,
            name text NOT NULL,
            map_name text,
            room_code text,
            room_password text,
            status text NOT NULL DEFAULT 'waiting',
            capacity integer NOT NULL DEFAULT 100,
            metadata jsonb DEFAULT '{}'::jsonb,
            created_at timestamp DEFAULT now(),
            updated_at timestamp DEFAULT now()
          );

          CREATE TABLE IF NOT EXISTS tournament_matches (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            tournament_id varchar NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
            lobby_id varchar REFERENCES tournament_lobbies(id),
            round integer NOT NULL DEFAULT 1,
            match_number integer NOT NULL DEFAULT 1,
            status text NOT NULL DEFAULT 'scheduled',
            room_code text,
            room_password text,
            map_name text,
            scheduled_at timestamp,
            started_at timestamp,
            completed_at timestamp,
            stream_url text,
            vod_url text,
            metadata jsonb DEFAULT '{}'::jsonb,
            created_at timestamp DEFAULT now(),
            updated_at timestamp DEFAULT now()
          );

          CREATE TABLE IF NOT EXISTS tournament_match_results (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            match_id varchar NOT NULL REFERENCES tournament_matches(id) ON DELETE CASCADE,
            team_id varchar REFERENCES tournament_teams(id),
            placement integer,
            kills integer NOT NULL DEFAULT 0,
            wwcd integer NOT NULL DEFAULT 0,
            placement_points integer NOT NULL DEFAULT 0,
            points_awarded integer NOT NULL DEFAULT 0,
            prize_pi numeric(18,8) NOT NULL DEFAULT 0,
            metadata jsonb DEFAULT '{}'::jsonb,
            created_at timestamp DEFAULT now()
          );

          -- Migrate wwcd column from boolean to integer if needed
          DO $$
          BEGIN
            IF EXISTS (
              SELECT 1 FROM information_schema.columns
              WHERE table_name = 'tournament_match_results'
                AND column_name = 'wwcd'
                AND data_type = 'boolean'
            ) THEN
              ALTER TABLE tournament_match_results ALTER COLUMN wwcd TYPE integer USING (CASE WHEN wwcd THEN 1 ELSE 0 END);
              ALTER TABLE tournament_match_results ALTER COLUMN wwcd SET DEFAULT 0;
            END IF;
          END $$;

          -- Add prize_pi column if missing
          ALTER TABLE tournament_match_results ADD COLUMN IF NOT EXISTS prize_pi numeric(18,8) NOT NULL DEFAULT 0;

          CREATE TABLE IF NOT EXISTS tournament_leaderboards (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            tournament_id varchar NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
            team_id varchar REFERENCES tournament_teams(id),
            rank integer NOT NULL,
            total_points integer NOT NULL DEFAULT 0,
            total_kills integer NOT NULL DEFAULT 0,
            matches_played integer NOT NULL DEFAULT 0,
            wwcd_count integer NOT NULL DEFAULT 0,
            updated_at timestamp DEFAULT now()
          );

          CREATE TABLE IF NOT EXISTS tournament_scoring_rules (
            id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
            tournament_id varchar NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
            placement integer NOT NULL,
            placement_points integer NOT NULL DEFAULT 0,
            kill_points integer NOT NULL DEFAULT 1,
            mvp_bonus_points integer NOT NULL DEFAULT 0,
            created_at timestamp DEFAULT now()
          );

          CREATE INDEX IF NOT EXISTS idx_tournaments_status ON tournaments(status);
          CREATE INDEX IF NOT EXISTS idx_tournaments_game ON tournaments(game);
          CREATE INDEX IF NOT EXISTS idx_tournament_lobbies_tournament ON tournament_lobbies(tournament_id);
          CREATE INDEX IF NOT EXISTS idx_tournament_matches_tournament_round ON tournament_matches(tournament_id, round);
          CREATE INDEX IF NOT EXISTS idx_tournament_match_results_match ON tournament_match_results(match_id);
          CREATE INDEX IF NOT EXISTS idx_tournament_leaderboards_tournament ON tournament_leaderboards(tournament_id);

          ALTER TABLE tournament_lobbies ADD COLUMN IF NOT EXISTS map_name text;
          ALTER TABLE tournament_matches ADD COLUMN IF NOT EXISTS map_name text;
        `);
        tournamentTablesVerified = true;
      } catch (err) {
        tournamentTablesReady = null;
        tournamentTablesVerified = false;
        throw err;
      }
    })();
  }

  // Add timeout to prevent indefinite waits - schemas should be created quickly
  return Promise.race([
    tournamentTablesReady,
    new Promise((_, reject) => 
      setTimeout(() => reject(new Error('Tournament table initialization timeout')), 15000)
    )
  ]);
}

async function handleTournaments(req: VercelRequest, res: VercelResponse) {
  if (!['GET', 'POST'].includes(req.method || '')) {
    return res.status(405).json({ message: 'Method not allowed' });
  }
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
  } else {
    setNoStoreHeaders(res);
  }

  try {
    if (req.method === 'POST') {
      await ensureTournamentTables();

      const auth = await verifyAdminRequest(req);
      if (!auth.ok) {
        return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
      }

      const body = (req.body || {}) as any;
      const title = String(body.title || '').trim();
      const description = String(body.description || '').trim();
      if (!title || !description) {
        return res.status(400).json({ error: 'Title and description are required' });
      }

      const mode = ['solo', 'duo', 'squad'].includes(String(body.mode)) ? String(body.mode) : 'squad';
      const teamSize = Number(body.teamSize || (mode === 'solo' ? 1 : mode === 'duo' ? 2 : 4));
      const maxParticipants = Number(body.maxParticipants || 50);
      const registrationFeePi = Number(body.registrationFeePi || 0);
      const startsAt = body.startsAt ? new Date(String(body.startsAt)) : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      if (Number.isNaN(startsAt.getTime())) {
        return res.status(400).json({ error: 'Valid tournament date and time are required' });
      }
      const registrationClosesAt = body.registrationClosesAt
        ? new Date(String(body.registrationClosesAt))
        : new Date(startsAt.getTime() - 60 * 60 * 1000);
      if (Number.isNaN(registrationClosesAt.getTime())) {
        return res.status(400).json({ error: 'Valid registration close date and time are required' });
      }
      const projectedPrizePoolPi = Number((maxParticipants * registrationFeePi * (1 - TOURNAMENT_PLATFORM_FEE_RATE)).toFixed(8));
      const id = randomUUID();
      const slug = `${slugifyTournamentTitle(title)}-${id.slice(0, 8)}`;

      const insertResult = await pool.query(
        `INSERT INTO tournaments (
          id, title, slug, description, game, mode, status, max_participants,
          team_size, registration_fee_pi, prize_pool_pi, starts_at, registration_closes_at,
          created_by, metadata, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, 'registration_open', $7,
          $8, $9, $10, $11, $12,
          $13, $14::jsonb, now(), now()
        ) RETURNING *`,
        [
          id,
          title,
          slug,
          description,
          String(body.game || 'PUBG'),
          mode,
          maxParticipants,
          teamSize,
          registrationFeePi,
          projectedPrizePoolPi,
          startsAt,
          registrationClosesAt,
          auth.userId || null,
          JSON.stringify({ source: 'admin-panel', platformFeeRate: TOURNAMENT_PLATFORM_FEE_RATE }),
        ],
      );

      return res.status(201).json({ success: true, tournament: mapTournament(insertResult.rows[0]) });
    }

    let result;
    try {
      result = await pool.query(
        `SELECT t.*,
                COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) AS collected_entry_pi,
                COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') AS paid_entries,
                CASE
                  WHEN COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') > 0
                  THEN ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${1 - TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8)
                  ELSE t.prize_pool_pi
                END AS computed_prize_pool_pi,
                ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8) AS platform_fee_pi
         FROM tournaments t
         LEFT JOIN tournament_registrations r ON r.tournament_id = t.id
         GROUP BY t.id
         ORDER BY t.starts_at DESC NULLS LAST, t.created_at DESC`
      );
    } catch (error: any) {
      if (isMissingTournamentTableError(error)) {
        tournamentTablesVerified = false;
        await ensureTournamentTables();
        result = await pool.query(
          `SELECT t.*,
                  COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) AS collected_entry_pi,
                  COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') AS paid_entries,
                  CASE
                    WHEN COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') > 0
                    THEN ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${1 - TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8)
                    ELSE t.prize_pool_pi
                  END AS computed_prize_pool_pi,
                  ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8) AS platform_fee_pi
           FROM tournaments t
           LEFT JOIN tournament_registrations r ON r.tournament_id = t.id
           GROUP BY t.id
           ORDER BY t.starts_at DESC NULLS LAST, t.created_at DESC`
        );
      } else if (isDatabaseConnectivityError(error)) {
        console.warn('handleTournaments: transient database error, retrying once...', error.message);
        await new Promise((r) => setTimeout(r, 1000));
        result = await pool.query(
          `SELECT t.*,
                  COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) AS collected_entry_pi,
                  COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') AS paid_entries,
                  CASE
                    WHEN COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') > 0
                    THEN ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${1 - TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8)
                    ELSE t.prize_pool_pi
                  END AS computed_prize_pool_pi,
                  ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8) AS platform_fee_pi
           FROM tournaments t
           LEFT JOIN tournament_registrations r ON r.tournament_id = t.id
           GROUP BY t.id
           ORDER BY t.starts_at DESC NULLS LAST, t.created_at DESC`
        );
      } else {
        throw error;
      }
    }

    const updatedRows = await Promise.all(result.rows.map((row) => ensureTournamentStatusIsCurrentPg(row)));
    return res.status(200).json(updatedRows.map(mapTournament));
  } catch (error: any) {
    return res.status(500).json({ error: 'Failed to fetch tournaments', details: error.message });
  }
}

async function resolveTournamentId(idOrSlug: string, client?: PoolClient) {
  if (!idOrSlug) {
    return null;
  }
  const trimmed = idOrSlug.trim();
  const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
  if (isUUID) {
    return trimmed;
  }
  const executor = client ?? pool;
  try {
    const result = await executor.query(
      `SELECT id FROM tournaments WHERE id = $1::text OR lower(slug) = lower($1::text) OR lower(slug) LIKE lower($1::text) || '-%' ORDER BY created_at DESC LIMIT 1`,
      [trimmed]
    );
    return result.rows[0]?.id ?? null;
  } catch (error: any) {
    if (isMissingTournamentTableError(error)) {
      tournamentTablesVerified = false;
      await ensureTournamentTables(client);
      const retryResult = await executor.query(
        `SELECT id FROM tournaments WHERE id = $1::text OR lower(slug) = lower($1::text) OR lower(slug) LIKE lower($1::text) || '-%' ORDER BY created_at DESC LIMIT 1`,
        [idOrSlug]
      );
      return retryResult.rows[0]?.id ?? null;
    }
    if (isDatabaseConnectivityError(error)) {
      console.warn('resolveTournamentId: transient connection error, retrying once...', error.message);
      await new Promise((r) => setTimeout(r, 1000));
      const retryResult = await executor.query(
        `SELECT id FROM tournaments WHERE id = $1::text OR lower(slug) = lower($1::text) OR lower(slug) LIKE lower($1::text) || '-%' ORDER BY created_at DESC LIMIT 1`,
        [idOrSlug]
      );
      return retryResult.rows[0]?.id ?? null;
    }
    throw error;
  }
}

async function handleTournamentById(req: VercelRequest, res: VercelResponse, tournamentId: string, providedClient?: PoolClient) {
  if (req.method === 'GET') {
    setShortCacheHeaders(res);
  } else {
    setNoStoreHeaders(res);
  }

  if (!['GET', 'PATCH', 'DELETE'].includes(req.method || '')) {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const client = providedClient ?? await acquirePoolClient();
  const releaseClient = !providedClient;

  try {
    if (req.method === 'DELETE') {
      const auth = await verifyAdminRequest(req);
      if (!auth.ok) {
        return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
      }
      await ensureTournamentTables(client);
      try {
        await client.query('BEGIN');
        await deleteIfTournamentTableExists(client, 'tournament_room_access_logs', 'room_id IN (SELECT id FROM tournament_match_rooms WHERE tournament_id = $1::text::text::text)', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_match_participants', 'match_id IN (SELECT id FROM tournament_matches WHERE tournament_id = $1::text::text::text)', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_match_results', 'match_id IN (SELECT id FROM tournament_matches WHERE tournament_id = $1::text::text::text)', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_team_members', 'team_id IN (SELECT id FROM tournament_teams WHERE tournament_id = $1::text::text::text)', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_prize_distributions', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_payments', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_refunds', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_check_ins', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_matches', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_lobbies', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_leaderboards', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_streams', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_media', 'tournament_id = $1::text::text', tournamentId);
        // tournament chat messages table removed; skipping deletion step
        await deleteIfTournamentTableExists(client, 'tournament_notifications', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_invites', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_analytics', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_roster_players', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_match_rooms', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_scoring_rules', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_mvp_awards', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_history', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_registrations', 'tournament_id = $1::text::text', tournamentId);
        await deleteIfTournamentTableExists(client, 'tournament_teams', 'tournament_id = $1::text::text', tournamentId);
        const deleted = await client.query(`DELETE FROM tournaments WHERE id = $1 RETURNING id`, [tournamentId]);
        if (deleted.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Tournament not found' });
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      return res.status(200).json({ success: true, deletedId: tournamentId });
    }

    if (req.method === 'PATCH') {
      const auth = await verifyAdminRequest(req);
      if (!auth.ok) {
        return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
      }

      await ensureTournamentTables(client);
      const body = (req.body || {}) as any;
      const mode = ['solo', 'duo', 'squad'].includes(String(body.mode)) ? String(body.mode) : undefined;
      const teamSize = mode ? (mode === 'solo' ? 1 : mode === 'duo' ? 2 : 4) : undefined;
      const startsAt = body.startsAt ? new Date(String(body.startsAt)) : undefined;
      if (startsAt && Number.isNaN(startsAt.getTime())) {
        return res.status(400).json({ error: 'Valid tournament date and time are required' });
      }
      const fields: string[] = [];
      const values: any[] = [];
      const addField = (column: string, value: any) => {
        values.push(value);
        fields.push(`${column} = $${values.length}`);
      };

      if (body.title) addField('title', String(body.title).trim());
      if (body.description) addField('description', String(body.description).trim());
      if (mode) {
        addField('mode', mode);
        addField('team_size', teamSize);
      }
      if (body.registrationFeePi !== undefined) addField('registration_fee_pi', Number(body.registrationFeePi));
      if (body.maxParticipants !== undefined) addField('max_participants', Number(body.maxParticipants));
      if (startsAt) {
        addField('starts_at', startsAt);
        addField('registration_closes_at', new Date(startsAt.getTime() - 60 * 60 * 1000));
      }
      if (fields.length === 0) {
        return res.status(400).json({ error: 'No tournament changes provided' });
      }

      values.push(tournamentId);
      const updateResult = await client.query(
        `UPDATE tournaments SET ${fields.join(', ')}, updated_at = now() WHERE id = $${values.length} RETURNING *`,
        values,
      );
      if (updateResult.rows.length === 0) {
        return res.status(404).json({ error: 'Tournament not found' });
      }
      return res.status(200).json({ success: true, tournament: mapTournament(updateResult.rows[0]) });
    }

    let tournamentResult;
    try {
      tournamentResult = await client.query(
        `SELECT t.*,
                COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) AS collected_entry_pi,
                COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') AS paid_entries,
                CASE
                  WHEN COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') > 0
                  THEN ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${1 - TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8)
                  ELSE t.prize_pool_pi
                END AS computed_prize_pool_pi,
                ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8) AS platform_fee_pi
         FROM tournaments t
         LEFT JOIN tournament_registrations r ON r.tournament_id = t.id
         WHERE t.id = $1
         GROUP BY t.id
         LIMIT 1`,
        [tournamentId],
      );
    } catch (error: any) {
      if (!isMissingTournamentTableError(error)) {
        throw error;
      }

      await ensureTournamentTables(client);
      tournamentResult = await client.query(
        `SELECT t.*,
                COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) AS collected_entry_pi,
                COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') AS paid_entries,
                CASE
                  WHEN COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') > 0
                  THEN ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${1 - TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8)
                  ELSE t.prize_pool_pi
                END AS computed_prize_pool_pi,
                ROUND((COALESCE(SUM(CASE WHEN r.payment_status = 'paid' THEN r.paid_amount_pi ELSE 0 END), 0) * ${TOURNAMENT_PLATFORM_FEE_RATE})::numeric, 8) AS platform_fee_pi
         FROM tournaments t
         LEFT JOIN tournament_registrations r ON r.tournament_id = t.id
         WHERE t.id = $1
         GROUP BY t.id
         LIMIT 1`,
        [tournamentId],
      );
    }

    if (tournamentResult.rows.length === 0) {
      return res.status(404).json({ error: 'Tournament not found' });
    }
    const freshRow = await ensureTournamentStatusIsCurrentPg(tournamentResult.rows[0], client);

    let matchesResult;
    let lobbiesResult;
    let teamsResult;
    let leaderboardResult;
    try {
      matchesResult = await client.query(
        `SELECT id, tournament_id, lobby_id, match_number, status, map_name, room_code, room_password, scheduled_at
         FROM tournament_matches WHERE tournament_id = $1::text::text::text ORDER BY round, match_number`,
        [tournamentId]
      );
      lobbiesResult = await client.query(
        `SELECT id, tournament_id, name, map_name, room_code, room_password, status, created_at
         FROM tournament_lobbies WHERE tournament_id = $1::text::text::text ORDER BY created_at DESC`,
        [tournamentId]
      );
      teamsResult = await client.query(
        `SELECT t.id, t.name, t.captain_user_id AS "captainUserId", t.status,
                COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') AS paid_registrations,
                COUNT(r.id) AS total_registrations
         FROM tournament_teams t
         LEFT JOIN tournament_registrations r ON r.team_id = t.id AND r.tournament_id = $1::text::text
         WHERE t.tournament_id = $1::text::text
         GROUP BY t.id, t.name, t.captain_user_id, t.status
         ORDER BY t.name`,
        [tournamentId],
      );
      leaderboardResult = await client.query(
        `SELECT team_id AS "teamId", rank, total_points AS "totalPoints", total_kills AS "totalKills", matches_played AS "matchesPlayed", wwcd_count AS "wwcdCount"
         FROM tournament_leaderboards
         WHERE tournament_id = $1::text::text::text
         ORDER BY rank`,
        [tournamentId],
      );
    } catch (error: any) {
      if (!isMissingTournamentTableError(error)) {
        throw error;
      }

      await ensureTournamentTables(client);
      matchesResult = await client.query(
        `SELECT id, tournament_id, lobby_id, match_number, status, map_name, room_code, room_password, scheduled_at
         FROM tournament_matches WHERE tournament_id = $1::text::text::text ORDER BY round, match_number`,
        [tournamentId]
      );
      lobbiesResult = await client.query(
        `SELECT id, tournament_id, name, map_name, room_code, room_password, status, created_at
         FROM tournament_lobbies WHERE tournament_id = $1::text::text::text ORDER BY created_at DESC`,
        [tournamentId]
      );
      teamsResult = await client.query(
        `SELECT t.id, t.name, t.captain_user_id AS "captainUserId", t.status,
                COUNT(r.id) FILTER (WHERE r.payment_status = 'paid') AS paid_registrations,
                COUNT(r.id) AS total_registrations
         FROM tournament_teams t
         LEFT JOIN tournament_registrations r ON r.team_id = t.id AND r.tournament_id = $1::text::text
         WHERE t.tournament_id = $1::text::text
         GROUP BY t.id, t.name, t.captain_user_id, t.status
         ORDER BY t.name`,
        [tournamentId],
      );
      leaderboardResult = await client.query(
        `SELECT team_id AS "teamId", rank, total_points AS "totalPoints", total_kills AS "totalKills", matches_played AS "matchesPlayed", wwcd_count AS "wwcdCount"
         FROM tournament_leaderboards
         WHERE tournament_id = $1::text::text::text
         ORDER BY rank`,
        [tournamentId],
      );
    }

    let matchResultsResult;
    try {
      matchResultsResult = await client.query(
        `SELECT id, match_id AS "matchId", team_id AS "teamId", placement, kills, wwcd,
                placement_points AS "placementPoints", points_awarded AS "pointsAwarded",
                prize_pi AS "prizePi", metadata, created_at AS "createdAt"
         FROM tournament_match_results
         WHERE match_id IN (SELECT id FROM tournament_matches WHERE tournament_id = $1::text::text::text)
         ORDER BY match_id, placement ASC NULLS LAST, kills DESC`,
        [tournamentId],
      );
    } catch (error: any) {
      if (!isMissingTournamentTableError(error)) {
        throw error;
      }
      await ensureTournamentTables(client);
      matchResultsResult = await client.query(
        `SELECT id, match_id AS "matchId", team_id AS "teamId", placement, kills, wwcd,
                placement_points AS "placementPoints", points_awarded AS "pointsAwarded",
                prize_pi AS "prizePi", metadata, created_at AS "createdAt"
         FROM tournament_match_results
         WHERE match_id IN (SELECT id FROM tournament_matches WHERE tournament_id = $1::text::text::text)
         ORDER BY match_id, placement ASC NULLS LAST, kills DESC`,
        [tournamentId],
      );
    }

    const matchResultsByMatch: Record<string, any[]> = {};
    const allMatchResultRows = matchResultsResult.rows || [];
    allMatchResultRows.forEach((row: any) => {
      if (!matchResultsByMatch[row.matchId]) {
        matchResultsByMatch[row.matchId] = [];
      }
      matchResultsByMatch[row.matchId].push(row);
    });

    let finalLeaderboard = leaderboardResult.rows || [];
    const hasAnyPoints = finalLeaderboard.some((e: any) => Number(e.totalPoints || 0) > 0);
    if ((finalLeaderboard.length === 0 || !hasAnyPoints) && allMatchResultRows.length > 0) {
      try {
        await rebuildTournamentLeaderboard(tournamentId, client);
        const refetchLb = await client.query(
          `SELECT team_id AS "teamId", rank, total_points AS "totalPoints", total_kills AS "totalKills", matches_played AS "matchesPlayed", wwcd_count AS "wwcdCount"
           FROM tournament_leaderboards
           WHERE tournament_id = $1::text
           ORDER BY rank`,
          [tournamentId],
        );
        finalLeaderboard = refetchLb.rows || [];
      } catch (e: any) {
        console.warn('Rebuild leaderboard on handleTournamentById error:', e?.message);
      }

      if (finalLeaderboard.length === 0) {
        const teamAgg: Record<string, { totalPoints: number; totalKills: number; wins: number; wwcdCount: number; matchesPlayed: Set<string>; prizePi: number }> = {};
        allMatchResultRows.forEach((r: any) => {
          if (!r.teamId) return;
          if (!teamAgg[r.teamId]) {
            teamAgg[r.teamId] = { totalPoints: 0, totalKills: 0, wins: 0, wwcdCount: 0, matchesPlayed: new Set(), prizePi: 0 };
          }
          const pt = Number(r.placementPoints != null ? r.placementPoints : (r.placement ? defaultPlacementPoints(r.placement) : 0));
          const kills = Number(r.kills || 0);
          const pts = Number(r.pointsAwarded ?? (pt + kills));
          teamAgg[r.teamId].totalPoints += pts;
          teamAgg[r.teamId].totalKills += kills;
          if (Number(r.placement) === 1) teamAgg[r.teamId].wins += 1;
          if (Number(r.wwcd) > 0) teamAgg[r.teamId].wwcdCount += 1;
          if (r.matchId) teamAgg[r.teamId].matchesPlayed.add(r.matchId);
          teamAgg[r.teamId].prizePi += Number(r.prizePi || 0);
        });

        const sorted = Object.entries(teamAgg).sort(([, a], [, b]) => {
          if (b.totalPoints !== a.totalPoints) return b.totalPoints - a.totalPoints;
          if (b.totalKills !== a.totalKills) return b.totalKills - a.totalKills;
          return b.wins - a.wins;
        });

        finalLeaderboard = sorted.map(([teamId, agg], idx) => ({
          teamId,
          rank: idx + 1,
          totalPoints: agg.totalPoints,
          totalKills: agg.totalKills,
          matchesPlayed: agg.matchesPlayed.size,
          wwcdCount: agg.wwcdCount,
        }));
      }
    }

    return res.status(200).json({
      success: true,
      tournament: mapTournament(freshRow),
      matches: matchesResult.rows.map(mapMatch),
      lobbies: lobbiesResult.rows.map(mapLobby),
      teams: teamsResult.rows,
      leaderboard: finalLeaderboard,
      matchResults: matchResultsByMatch,
    });
  } catch (error: any) {
    return res.status(500).json({ error: 'Failed to get tournament', details: error.message });
  } finally {
    if (releaseClient) {
      client.release();
    }
  }
}

async function handleTournamentRegister(req: VercelRequest, res: VercelResponse, tournamentId: string, providedClient?: PoolClient) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const client = providedClient ?? await acquirePoolClient();
  const releaseClient = !providedClient;

  try {
    await ensureTournamentTables(client);

    const { teamName, players, mode, teamLogo, teamLeaderEmail } = (req.body || {}) as any;
    const normalizedLeaderEmail = String(teamLeaderEmail || '').trim().toLowerCase();
    const requiredPlayers = mode === 'solo' ? 1 : mode === 'duo' ? 2 : 4;

    if (!['solo', 'duo', 'squad'].includes(mode)) {
      return res.status(400).json({ error: 'Mode must be solo, duo, or squad' });
    }
    if (!teamName || !String(teamName).trim()) {
      return res.status(400).json({ error: 'Team name is required' });
    }
    if (!teamLogo || !String(teamLogo).trim()) {
      return res.status(400).json({ error: 'Team logo is required' });
    }
    if (!normalizedLeaderEmail) {
      return res.status(400).json({ error: 'Team leader email is required' });
    }
    if (!Array.isArray(players) || players.length !== requiredPlayers) {
      return res.status(400).json({ error: `Exactly ${requiredPlayers} players required for ${mode} mode` });
    }
    for (const player of players) {
      if (!player?.email || !player?.phone || !player?.pubgIgn || !player?.pubgUid) {
        return res.status(400).json({ error: 'All players must provide email, phone, PUBG IGN, and PUBG UID' });
      }
    }

    const leaderPlayer = players.find((player: any) => String(player.email).trim().toLowerCase() === normalizedLeaderEmail);
    if (!leaderPlayer) {
      return res.status(400).json({ error: 'Team leader email must match one of the registered player emails' });
    }

    await client.query('BEGIN');
    const tournamentResult = await client.query(`SELECT * FROM tournaments WHERE id = $1 LIMIT 1`, [tournamentId]);
    if (tournamentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Tournament not found' });
    }
    const tournament = tournamentResult.rows[0];

    const now = new Date();
    const tournamentStatus = String(tournament.status || '').toLowerCase();
    if (['registration_closed', 'in_progress', 'completed', 'ended', 'cancelled'].includes(tournamentStatus)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Registration has closed for this tournament.' });
    }
    if (tournament.registration_closes_at && new Date(tournament.registration_closes_at) <= now) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Registration has closed for this tournament.' });
    }
    if (tournament.starts_at && new Date(tournament.starts_at) <= now) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Registration has closed because the tournament has already started.' });
    }

    if (String(tournament.mode).toLowerCase() !== String(mode).toLowerCase()) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `This tournament is ${tournament.mode} only` });
    }

    let captainUserId = leaderPlayer.userId || players[0].userId;
    if (!captainUserId) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: 'You must be logged in with a verified profile to register for a tournament.',
      });
    }

    const captainResult = await client.query(
      `SELECT id, email, phone, is_profile_verified FROM app_users WHERE id = $1`,
      [captainUserId]
    );
    if (captainResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'User not found. Only registered users can join tournaments.' });
    }
    const captainUser = captainResult.rows[0];
    if (!captainUser.is_profile_verified) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Please complete your profile verification before registering for a tournament.' });
    }
    const captainEmailInForm = String(leaderPlayer.email || '').trim().toLowerCase();
    const captainPhoneInForm = String(leaderPlayer.phone || '').trim();
    const profileEmail = String(captainUser.email || '').trim().toLowerCase();
    const profilePhone = String(captainUser.phone || '').trim();
    if (captainEmailInForm !== profileEmail) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Captain email must match the email on your verified profile (${profileEmail}).` });
    }
    if (profilePhone && captainPhoneInForm !== profilePhone) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Captain phone number must match the phone number on your verified profile.' });
    }

    const teamId = randomUUID();
    const inviteCode = Math.random().toString(36).substring(2, 8).toUpperCase();
    const teamMeta = { mode, teamLogo, teamLeaderEmail: normalizedLeaderEmail };

    const teamResult = await client.query(
      `INSERT INTO tournament_teams (id, tournament_id, name, captain_user_id, invite_code, status, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'forming', $6::jsonb, now(), now())
       RETURNING *`,
      [teamId, tournamentId, String(teamName).trim(), captainUserId, inviteCode, JSON.stringify(teamMeta)]
    );

    await client.query(
      `INSERT INTO tournament_team_members (id, team_id, user_id, role, status, joined_at)
       VALUES ($1, $2, $3, 'captain', 'active', now())
       ON CONFLICT (team_id, user_id) DO NOTHING`,
      [randomUUID(), teamId, captainUserId]
    );

    const registrationMeta = { players, mode, teamName: String(teamName).trim(), teamLogo, teamLeaderEmail: normalizedLeaderEmail };
    const registrationResult = await client.query(
      `INSERT INTO tournament_registrations (id, tournament_id, user_id, team_id, status, payment_status, paid_amount_pi, registered_at, metadata)
       VALUES ($1, $2, $3, $4, 'pending_payment', 'unpaid', 0, now(), $5::jsonb)
       RETURNING *`,
      [randomUUID(), tournamentId, captainUserId, teamId, JSON.stringify(registrationMeta)]
    );

    await client.query('COMMIT');
    return res.status(200).json({
      success: true,
      team: teamResult.rows[0],
      registration: registrationResult.rows[0],
      entryFee: tournament.registration_fee_pi,
      message: `Team registered successfully. Please pay ${tournament.registration_fee_pi} PI to complete registration.`,
    });
  } catch (error: any) {
    await client.query('ROLLBACK');
    return res.status(500).json({ error: 'Failed to register team', details: error.message });
  } finally {
    if (releaseClient) {
      client.release();
    }
  }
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

async function handleTournamentTeams(req: VercelRequest, res: VercelResponse, tournamentId: string, providedClient?: PoolClient) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  setShortCacheHeaders(res);
  const client = providedClient ?? await acquirePoolClient();
  const releaseClient = !providedClient;
  try {
    await ensureTournamentTables(client);
    const result = await client.query(
      `SELECT
         COALESCE(t.id, r.team_id, r.id) AS id,
         COALESCE(t.name, (r.metadata->>'teamName'), 'Registered Team') AS name,
         COALESCE(t.tournament_id, r.tournament_id) AS tournament_id,
         COALESCE(t.status, 'active') AS status,
         COALESCE(t.created_at, r.registered_at) AS created_at,
         COALESCE(t.updated_at, r.registered_at) AS updated_at,
         r.status AS registration_status,
         r.payment_status,
         COALESCE(r.metadata, t.metadata) AS registration_metadata
       FROM tournament_registrations r
       FULL OUTER JOIN tournament_teams t
         ON t.id = r.team_id AND t.tournament_id = r.tournament_id
       WHERE COALESCE(r.tournament_id, t.tournament_id) = $1::text
       ORDER BY COALESCE(t.created_at, r.registered_at) DESC`,
      [tournamentId]
    );

    let teams = result.rows.map((row: any) => {
      const metadata = row.registration_metadata || {};
      const players = Array.isArray(metadata.players) ? metadata.players : [];
      const normalizedMode = normalizeTournamentMode(metadata.mode);
      const inferredMode = normalizedMode || inferTournamentModeFromPlayers(players);
      return {
        id: row.id,
        tournamentId: row.tournament_id,
        name: row.name,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        players,
        teamLogo: metadata.teamLogo || metadata.teamLogoName || metadata.logoName || null,
        logoName: metadata.teamLogo || metadata.teamLogoName || metadata.logoName || null,
        teamLeaderEmail: metadata.teamLeaderEmail || null,
        mode: inferredMode || null,
        registration: {
          status: row.registration_status || 'pending',
          paymentStatus: row.payment_status || 'unpaid',
        },
      };
    });

    const teamIdsWithoutPlayers = teams
      .filter((team) => team.id && (!Array.isArray(team.players) || team.players.length === 0))
      .map((team) => team.id);

    if (teamIdsWithoutPlayers.length > 0) {
      const memberResult = await client.query(
        `SELECT tm.team_id, u.email, u.phone, u.username, u.pi_uid
         FROM tournament_team_members tm
         LEFT JOIN app_users u ON u.id = tm.user_id
         WHERE tm.team_id = ANY($1)`,
        [teamIdsWithoutPlayers]
      );

      const membersByTeam: Record<string, Array<any>> = {};
      memberResult.rows.forEach((row: any) => {
        if (!row.team_id) return;
        membersByTeam[row.team_id] = membersByTeam[row.team_id] || [];
        membersByTeam[row.team_id].push(row);
      });

      teams = teams.map((team) => {
        if (!team.id || (Array.isArray(team.players) && team.players.length > 0)) {
          return team;
        }
        const teamMembers = membersByTeam[team.id] || [];
        if (teamMembers.length === 0) {
          return team;
        }
        const players = teamMembers.map((member) => ({
          email: member.email || '',
          phone: member.phone || '',
          ign: member.username || '',
          uid: member.pi_uid || '',
        }));
        const inferredMode = normalizeTournamentMode(team.mode) || inferTournamentModeFromPlayers(players);
        return {
          ...team,
          players,
          mode: inferredMode || team.mode || null,
        };
      });
    }

    return res.status(200).json({ success: true, teams });
  } catch (error: any) {
    return res.status(500).json({ error: 'Failed to get tournament teams', details: error.message });
  } finally {
    if (releaseClient) {
      client.release();
    }
  }
}

async function handleTournamentLobbyAccess(req: VercelRequest, res: VercelResponse, tournamentId: string, providedClient?: PoolClient) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const client = providedClient ?? await acquirePoolClient();
  const releaseClient = !providedClient;

  try {
    await ensureTournamentTables(client);
    const teamLeaderEmail = String((req.body as any)?.teamLeaderEmail || '').trim().toLowerCase();
    if (!teamLeaderEmail) {
      return res.status(400).json({ error: 'Team leader email is required' });
    }

    const teamResult = await client.query(
      `SELECT
         r.id AS registration_id,
         COALESCE(t.id, r.team_id, r.id) AS team_id,
         COALESCE(t.name, (r.metadata->>'teamName')) AS name,
         COALESCE(t.metadata, r.metadata) AS metadata
       FROM tournament_registrations r
       FULL OUTER JOIN tournament_teams t
         ON t.id = r.team_id AND t.tournament_id = r.tournament_id
       WHERE COALESCE(r.tournament_id, t.tournament_id) = $1`,
      [tournamentId]
    );

    const matched = teamResult.rows.find((row: any) => {
      const metadata = row.metadata || {};
      const candidateEmails = new Set<string>();
      if (metadata.teamLeaderEmail) {
        candidateEmails.add(String(metadata.teamLeaderEmail).trim().toLowerCase());
      }
      if (Array.isArray(metadata.players)) {
        metadata.players.forEach((player: any) => {
          if (player?.email) {
            candidateEmails.add(String(player.email).trim().toLowerCase());
          }
        });
      }
      return candidateEmails.has(teamLeaderEmail);
    });

    if (!matched) {
      return res.status(403).json({ error: 'No team found for this leader email' });
    }

    const lobbiesResult = await client.query(
      `SELECT id, name, map_name AS "mapName", status, room_code AS "roomCode", room_password AS "roomPassword", created_at AS "createdAt"
       FROM tournament_lobbies
       WHERE tournament_id = $1::text::text::text
       ORDER BY created_at DESC`,
      [tournamentId]
    );

    return res.status(200).json({
      success: true,
      team: {
        id: matched.team_id || matched.registration_id,
        name: matched.name,
        logo: (matched.metadata || {}).teamLogo || null,
      },
      lobbies: lobbiesResult.rows,
    });
  } catch (error: any) {
    return res.status(500).json({ error: 'Failed to get lobby access', details: error.message });
  } finally {
    if (releaseClient) {
      client.release();
    }
  }
}

async function handleTournamentLobbyCreate(req: VercelRequest, res: VercelResponse, tournamentId: string, providedClient?: PoolClient) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const client = providedClient ?? await acquirePoolClient();
  const releaseClient = !providedClient;
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  }

  const { matchNumber, roomCode, roomPassword, scheduledAt } = (req.body || {}) as any;
  const allowedMaps = new Set(['Erangle', 'Rondo', 'Miramar', 'Livik', 'Shanhok', 'Warehouse', 'Ruins', 'Hangar', 'Santorini']);
  const mapName = allowedMaps.has(String((req.body as any)?.mapName || '')) ? String((req.body as any).mapName) : 'Erangle';
  const parsedScheduledAt = scheduledAt ? new Date(String(scheduledAt)) : new Date();
  if (!roomCode || !roomPassword) {
    return res.status(400).json({ error: 'Room code and room password are required' });
  }

  try {
    await ensureTournamentTables(client);
    await client.query('BEGIN');

    const tournamentResult = await client.query(`SELECT id FROM tournaments WHERE id = $1 LIMIT 1`, [tournamentId]);
    if (tournamentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Tournament not found' });
    }

    const lobbyResult = await client.query(
      `INSERT INTO tournament_lobbies (
        id, tournament_id, name, map_name, room_code, room_password, status, metadata, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, 'waiting', $7::jsonb, now(), now())
      RETURNING *`,
      [
        randomUUID(),
        tournamentId,
        `Match ${Number(matchNumber || 1)} Lobby`,
        mapName,
        String(roomCode).trim(),
        String(roomPassword).trim(),
        JSON.stringify({ createdBy: auth.userId || null, mapName }),
      ],
    );

    const matchResult = await client.query(
      `INSERT INTO tournament_matches (
        id, tournament_id, lobby_id, round, match_number, status, room_code, room_password,
        map_name, scheduled_at, metadata, created_at, updated_at
      ) VALUES ($1, $2, $3, 1, $4, 'scheduled', $5, $6, $7, $8, $9::jsonb, now(), now())
      RETURNING *`,
      [
        randomUUID(),
        tournamentId,
        lobbyResult.rows[0].id,
        Number(matchNumber || 1),
        String(roomCode).trim(),
        String(roomPassword).trim(),
        mapName,
        Number.isNaN(parsedScheduledAt.getTime()) ? new Date() : parsedScheduledAt,
        JSON.stringify({ createdBy: auth.userId || null, mapName }),
      ],
    );

    await client.query(
      `UPDATE tournament_lobbies SET match_id = $1, updated_at = now() WHERE id = $2`,
      [matchResult.rows[0].id, lobbyResult.rows[0].id],
    );

    await client.query('COMMIT');

    // Non-blocking: Notify registered captains & players that room credentials are live!
    (async () => {
      try {
        const notifClient = await pool.connect();
        try {
          const tournamentRow = await notifClient.query('SELECT title FROM tournaments WHERE id = $1', [tournamentId]);
          const tournamentTitle = tournamentRow.rows[0]?.title || 'Tournament';

          const regUsers = await notifClient.query(`
            SELECT DISTINCT u.pi_uid
            FROM tournament_registrations r
            JOIN app_users u ON r.user_id = u.id
            WHERE r.tournament_id = $1 AND (r.payment_status = 'paid' OR r.payment_status = 'waived')
              AND u.pi_uid IS NOT NULL AND u.pi_uid != ''
          `, [tournamentId]);

          for (const row of regUsers.rows) {
            sendPiInAppNotification({
              title: '🎮 Tournament Match Room Ready!',
              body: `Match ${Number(matchNumber || 1)} room credentials for "${tournamentTitle}" are published! Check your Lobby tab now.`,
              user_uid: row.pi_uid,
              subroute: '/dashboard',
            }).catch(() => {});
          }
        } finally {
          notifClient.release();
        }
      } catch (err: any) {
        console.warn('Lobby notification dispatch error:', err?.message);
      }
    })();

    return res.status(201).json({
      success: true,
      lobby: mapLobby({ ...lobbyResult.rows[0], match_id: matchResult.rows[0].id }),
      match: mapMatch(matchResult.rows[0]),
    });
  } catch (error: any) {
    await client.query('ROLLBACK');
    return res.status(500).json({ error: 'Failed to create lobby', details: error.message });
  } finally {
    if (releaseClient) {
      client.release();
    }
  }
}

function defaultPlacementPoints(placement: number) {
  const pointsMap: Record<number, number> = {
    1: 20,
    2: 14,
    3: 10,
    4: 8,
    5: 6,
    6: 4,
    7: 3,
    8: 2,
    9: 1,
  };
  return pointsMap[placement] ?? 0;
}

async function rebuildTournamentLeaderboard(tournamentId: string, client?: PoolClient) {
  const executor = client ?? pool;
  try {
    await executor.query(`DELETE FROM tournament_leaderboards WHERE tournament_id = $1::text`, [tournamentId]);

    await executor.query(
      `INSERT INTO tournament_leaderboards (
         id, tournament_id, team_id, rank, total_points, total_kills, matches_played, wwcd_count, updated_at
       )
       SELECT
         gen_random_uuid(),
         $1::text,
         mr.team_id,
         RANK() OVER (
           ORDER BY SUM(COALESCE(mr.points_awarded, mr.placement_points + mr.kills, 0)) DESC,
                    SUM(COALESCE(mr.kills, 0)) DESC,
                    SUM(CASE WHEN mr.placement = 1 THEN 1 ELSE 0 END) DESC
         ),
         SUM(COALESCE(mr.points_awarded, mr.placement_points + mr.kills, 0)) AS total_points,
         SUM(COALESCE(mr.kills, 0)) AS total_kills,
         COUNT(DISTINCT mr.match_id) AS matches_played,
         SUM(CASE WHEN COALESCE(mr.wwcd::text, '0') IN ('true', '1') OR (COALESCE(mr.wwcd::text, '0') ~ '^[0-9]+$' AND COALESCE(mr.wwcd::text, '0')::int > 0) THEN 1 ELSE 0 END) AS wwcd_count,
         now()
       FROM tournament_match_results mr
       JOIN tournament_matches m ON m.id = mr.match_id
       WHERE mr.team_id IS NOT NULL AND (m.tournament_id::text = $1::text OR m.tournament_id::text IN (SELECT id::text FROM tournaments WHERE id::text = $1::text OR slug = $1::text))
       GROUP BY mr.team_id
       ORDER BY rank;
      `,
      [tournamentId],
    );
  } catch (err: any) {
    console.error('rebuildTournamentLeaderboard error:', err?.message || err);
  }
}

async function handleTournamentMatchComplete(req: VercelRequest, res: VercelResponse, tournamentId: string, matchId: string, providedClient?: PoolClient) {
  if (!['POST', 'PATCH', 'DELETE'].includes(req.method || '')) {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  }

  const client = providedClient ?? await acquirePoolClient();
  const releaseClient = !providedClient;

  try {
    await ensureTournamentTables(client);
    await ensureMatchResultsSchema(client);

    if (req.method === 'PATCH') {
      const body = (req.body || {}) as any;
      const allowedMaps = new Set(['Erangle', 'Rondo', 'Miramar', 'Livik', 'Shanhok', 'Warehouse', 'Ruins', 'Hangar', 'Santorini']);
      const mapName = allowedMaps.has(String(body.mapName || '')) ? String(body.mapName) : 'Erangle';
      const scheduledAt = body.scheduledAt ? new Date(String(body.scheduledAt)) : null;
      const roomCode = String(body.roomCode || '').trim();
      const roomPassword = String(body.roomPassword || '').trim();
      if (!roomCode || !roomPassword) {
        return res.status(400).json({ error: 'Room code and room password are required' });
      }

      const result = await client.query(
        `UPDATE tournament_matches
         SET map_name = $1, room_code = $2, room_password = $3,
             scheduled_at = COALESCE($4, scheduled_at), updated_at = now()
         WHERE id = $5::text
         RETURNING *`,
        [mapName, roomCode, roomPassword, scheduledAt && !Number.isNaN(scheduledAt.getTime()) ? scheduledAt : null, matchId],
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found' });
      }

      if (result.rows[0].lobby_id) {
        await client.query(
          `UPDATE tournament_lobbies
           SET map_name = $1, room_code = $2, room_password = $3, updated_at = now()
           WHERE id = $4::text`,
          [mapName, roomCode, roomPassword, result.rows[0].lobby_id],
        ).catch((e: any) => console.warn('Lobby patch warning:', e.message));
      }

      return res.status(200).json({ success: true, match: mapMatch(result.rows[0]) });
    }

    if (req.method === 'DELETE') {
      const matchResult = await client.query(
        `DELETE FROM tournament_matches WHERE id = $1::text RETURNING *`,
        [matchId],
      );
      if (matchResult.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found' });
      }
      if (matchResult.rows[0].lobby_id) {
        await client.query(`DELETE FROM tournament_lobbies WHERE id = $1::text`, [matchResult.rows[0].lobby_id]).catch(() => {});
      }
      return res.status(200).json({ success: true, deletedId: matchId });
    }

    if (req.method === 'POST') {
      const body = (req.body || {}) as any;
      const results = Array.isArray(body.results) ? body.results : [];

      const matchCheck = await client.query(
        `SELECT id, lobby_id, tournament_id FROM tournament_matches WHERE id = $1::text`,
        [matchId],
      );
      if (matchCheck.rows.length === 0) {
        return res.status(404).json({ error: 'Match not found' });
      }

      const resolvedTournamentId = matchCheck.rows[0].tournament_id || tournamentId;
      const lobbyId = matchCheck.rows[0].lobby_id;

      if (results.length > 0) {
        // Auto-create missing tournament_teams rows to guarantee no FK / join failures
        for (const row of results) {
          const teamId = String(row.teamId || '').trim();
          if (!teamId) continue;

          const teamExists = await client.query(
            `SELECT id FROM tournament_teams WHERE id = $1::text LIMIT 1`,
            [teamId],
          );
          if (teamExists.rows.length === 0) {
            const regCheck = await client.query(
              `SELECT metadata, user_id FROM tournament_registrations WHERE id = $1::text OR team_id = $1::text LIMIT 1`,
              [teamId],
            );
            const reg = regCheck.rows[0];
            const teamName = reg?.metadata?.teamName || reg?.metadata?.name || `Team ${teamId.slice(0, 8)}`;
            const captainUserId = reg?.user_id || auth.userId || null;
            const inviteCode = `team_${teamId.slice(0, 8)}_${Date.now()}`;

            await client.query(
              `INSERT INTO tournament_teams (id, tournament_id, name, captain_user_id, invite_code, status, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, 'active', now(), now())
               ON CONFLICT (id) DO UPDATE SET updated_at = now()`,
              [teamId, resolvedTournamentId, teamName, captainUserId, inviteCode],
            ).catch((err: any) => console.warn('Auto-create tournament_team warning:', err.message));
          }
        }

        try {
          await client.query('BEGIN');
          await client.query(`DELETE FROM tournament_match_results WHERE match_id = $1`, [matchId]);

          for (const row of results) {
            const teamId = String(row.teamId || '').trim();
            const placement = row.placement != null ? Number(row.placement) : null;
            const kills = Math.max(0, Number(row.kills) || 0);

            if (!teamId) {
              await client.query('ROLLBACK');
              return res.status(400).json({ error: 'Each result row must include a teamId' });
            }

            const placementPoints = row.placementPoints != null
              ? Math.max(0, Number(row.placementPoints))
              : (placement && placement > 0 ? defaultPlacementPoints(placement) : 0);
            const pointsAwarded = placementPoints + kills;
            const wwcd = Math.max(0, Number(row.wwcd) || 0);
            const prizePi = row.prize ? String(row.prize) : '0';

            await client.query(
              `INSERT INTO tournament_match_results (
                 id, match_id, team_id, placement, kills, wwcd, placement_points, points_awarded, prize_pi, metadata, created_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,now())`,
              [
                randomUUID(),
                matchId,
                teamId,
                placement,
                kills,
                wwcd,
                placementPoints,
                pointsAwarded,
                prizePi,
                JSON.stringify({ wwcd, enteredBy: auth.userId || null, playerKills: row.playerKills || {}, playerRows: row.playerRows || [] }),
              ],
            );
          }

          await client.query(
            `UPDATE tournament_matches
             SET status = 'completed', completed_at = now(), updated_at = now()
             WHERE id = $1::text`,
            [matchId],
          );

          if (lobbyId) {
            await client.query(
              `UPDATE tournament_lobbies SET status = 'completed', updated_at = now() WHERE id = $1::text`,
              [lobbyId],
            ).catch((e: any) => console.warn('Lobby update warning:', e.message));
          }
          await client.query(
            `UPDATE tournament_lobbies SET status = 'completed', updated_at = now() WHERE match_id = $1::text`,
            [matchId],
          ).catch((e: any) => console.warn('Lobby match_id update warning:', e.message));

          await client.query('COMMIT');
        } catch (error: any) {
          await client.query('ROLLBACK');
          throw error;
        }

        try {
          await rebuildTournamentLeaderboard(resolvedTournamentId, client);
        } catch (lbErr: any) {
          console.warn('Leaderboard rebuild error:', lbErr.message);
        }

        let leaderboardRows: any[] = [];
        try {
          const lbQuery = await client.query(
            `SELECT team_id AS "teamId", rank, total_points AS "totalPoints", total_kills AS "totalKills", matches_played AS "matchesPlayed", wwcd_count AS "wwcdCount"
             FROM tournament_leaderboards
             WHERE tournament_id = $1::text
             ORDER BY rank`,
            [resolvedTournamentId],
          );
          leaderboardRows = lbQuery.rows;
        } catch (lbFetchErr: any) {
          console.warn('Leaderboard fetch warning:', lbFetchErr.message);
        }

        const completedMatch = await client.query(
          `SELECT * FROM tournament_matches WHERE id = $1::text`,
          [matchId],
        );

        return res.status(200).json({
          success: true,
          match: mapMatch(completedMatch.rows[0]),
          leaderboard: leaderboardRows,
        });
      }

      // If no results array was provided, simply mark match as completed
      const markResult = await client.query(
        `UPDATE tournament_matches
         SET status = 'completed', completed_at = now(), updated_at = now()
         WHERE id = $1::text
         RETURNING *`,
        [matchId],
      );

      if (lobbyId) {
        await client.query(
          `UPDATE tournament_lobbies SET status = 'completed', updated_at = now() WHERE id = $1::text`,
          [lobbyId],
        ).catch(() => {});
      }
      await client.query(
        `UPDATE tournament_lobbies SET status = 'completed', updated_at = now() WHERE match_id = $1::text`,
        [matchId],
      ).catch(() => {});

      return res.status(200).json({ success: true, match: mapMatch(markResult.rows[0]) });
    }

    return res.status(405).json({ message: 'Method not allowed' });
  } catch (error: any) {
    console.error('handleTournamentMatchComplete error:', error?.message, error?.stack);
    return res.status(500).json({ error: 'Failed to complete match', details: error.message });
  } finally {
    if (releaseClient) {
      client.release();
    }
  }
}

async function handleTournamentMatchResults(req: VercelRequest, res: VercelResponse, tournamentId: string, matchId: string, providedClient?: PoolClient) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  }

  const client = providedClient ?? await acquirePoolClient();
  const releaseClient = !providedClient;

  try {
    await ensureTournamentTables(client);
    await ensureMatchResultsSchema(client);
    const matchCheck = await client.query(
      `SELECT id FROM tournament_matches WHERE id = $1::text`,
      [matchId],
    );
    if (matchCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const results = await client.query(
      `SELECT id, match_id AS "matchId", team_id AS "teamId", placement, kills, wwcd,
              placement_points AS "placementPoints", points_awarded AS "pointsAwarded",
              prize_pi AS "prizePi", metadata, created_at AS "createdAt"
       FROM tournament_match_results
       WHERE match_id = $1
       ORDER BY placement ASC NULLS LAST, kills DESC`,
      [matchId],
    );

    return res.status(200).json({ success: true, results: results.rows });
  } catch (error: any) {
    console.error('handleTournamentMatchResults error:', error?.message, error?.stack);
    return res.status(500).json({ error: 'Failed to get match results', details: error.message });
  } finally {
    if (releaseClient) {
      client.release();
    }
  }
}

let redemptionTablesReady: Promise<void> | null = null;
const B4U_TOKEN_NAME = 'B4U Esports Token';
const B4U_TOKEN_SYMBOL = 'B4UT';
const B4U_TO_PI_RATE = 10000;
const FEEDBACK_REWARD_TOKENS = 10;

const TOKEN_REWARD_OFFERS = [
  { key: 'daily_reward', title: 'Daily Reward Token', value: '+10 B4U Esports Token', description: 'Claim once every 24 hours from the dashboard.' },
  { key: 'referral_reward', title: 'Referral Token', value: '+25 B4U Esports Token', description: 'Invite a real user and earn when the referral is verified.' },
  { key: 'purchase_bonus', title: 'Purchase Bonus Token', value: 'Bonus B4U Esports Token on completed purchases', description: 'Purchase milestones and cashback rewards are added after Pi payment completion.' },
  { key: 'watch_ad', title: 'Watch Ad and Earn Token', value: '+10 B4U Esports Token', description: 'Rewarded ads must be verified before tokens are issued.' },
  { key: 'tournament_reward', title: 'Tournament Rewards', value: 'B4U Esports Token prizes', description: 'Admins can award tournament winners and MVPs from the tournament system.' },
  { key: 'achievement_reward', title: 'Achievement Rewards', value: 'B4U Esports Token milestones', description: 'Achievement campaigns can reward profile, purchase, and gameplay milestones.' },
  { key: 'loyalty_reward', title: 'Loyalty Rewards', value: 'B4U Esports Token loyalty drops', description: 'Long-term users can earn periodic loyalty bonuses.' },
  { key: 'feedback_reward', title: 'Feedback Reward', value: '+10 B4U Esports Token', description: 'Users receive tokens when they leave app feedback.' },
];

async function ensureRedemptionTables() {
  if (!redemptionTablesReady) {
    redemptionTablesReady = pool.query(`
      CREATE TABLE IF NOT EXISTS token_transactions (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id varchar NOT NULL REFERENCES app_users(id),
        amount integer NOT NULL,
        type varchar(50) NOT NULL,
        description text,
        reference_id varchar,
        created_at timestamp DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS ad_rewards (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id varchar NOT NULL REFERENCES app_users(id),
        tokens_awarded integer NOT NULL DEFAULT 25,
        ad_type text NOT NULL,
        ad_provider text NOT NULL,
        ad_duration integer,
        watched_at timestamp DEFAULT now(),
        ip_address text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb
      );
      ALTER TABLE ad_rewards ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_ad_rewards_pi_ad_id
        ON ad_rewards ((metadata->>'piAdId'))
        WHERE metadata ? 'piAdId';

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

      CREATE TABLE IF NOT EXISTS redemption_requests (
        id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id varchar NOT NULL REFERENCES app_users(id),
        b4ut_amount integer NOT NULL,
        pi_amount numeric(10,4) NOT NULL,
        status varchar(20) NOT NULL DEFAULT 'pending',
        pi_uid text,
        wallet_address text,
        txid text,
        admin_notes text,
        created_at timestamp DEFAULT now(),
        updated_at timestamp DEFAULT now()
      );

      ALTER TABLE redemption_requests ADD COLUMN IF NOT EXISTS pi_uid text;
      ALTER TABLE redemption_requests ALTER COLUMN wallet_address DROP NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_redemption_requests_status ON redemption_requests(status);
      CREATE INDEX IF NOT EXISTS idx_redemption_requests_user ON redemption_requests(user_id);
      CREATE INDEX IF NOT EXISTS idx_redemption_requests_pi_uid ON redemption_requests(pi_uid);
      CREATE INDEX IF NOT EXISTS idx_token_transactions_user ON token_transactions(user_id);
    `).then(() => undefined);
  }

  return redemptionTablesReady;
}

function getJwtUserId(req: VercelRequest) {
  const token = req.headers.authorization?.toString().replace('Bearer ', '');
  if (!token || token.split('.').length !== 3) {
    throw new Error('Unauthorized');
  }
  const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
  return String(decoded.userId || '');
}

async function grantB4uTokens(userId: string, amount: number, type: string, description: string, referenceId?: string, client?: any) {
  if (!userId || !Number.isFinite(amount) || amount <= 0) {
    throw new Error('Invalid token reward');
  }

  await ensureRedemptionTables();
  const runner = client || pool;
  await runner.query(
    `UPDATE app_users SET tokens = COALESCE(tokens, 0) + $1, updated_at = now() WHERE id = $2`,
    [amount, userId],
  );
  await runner.query(
    `INSERT INTO token_transactions (id, user_id, amount, type, description, reference_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [randomUUID(), userId, amount, type, description, referenceId || null],
  );
  const result = await runner.query(`SELECT tokens FROM app_users WHERE id = $1`, [userId]);
  return Number(result.rows[0]?.tokens || 0);
}

async function handleTokenRewards(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  return res.status(200).json({
    tokenName: B4U_TOKEN_NAME,
    tokenSymbol: B4U_TOKEN_SYMBOL,
    conversion: {
      rate: `${B4U_TO_PI_RATE} ${B4U_TOKEN_SYMBOL} = 1 Pi`,
      automaticRequiresTreasuryWallet: true,
      note: `${B4U_TOKEN_SYMBOL} is an in-app reward token, not real Pi. Redemption burns app tokens and creates a Pi payout request from the B4U Mainnet App Wallet.`,
    },
    offers: TOKEN_REWARD_OFFERS,
  });
}

async function handleTokenBalance(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });

  try {
    const userId = getJwtUserId(req);
    await ensureRedemptionTables();
    const [userResult, totalsResult, lockedResult, rewardsResult] = await Promise.all([
      pool.query(`SELECT tokens FROM app_users WHERE id = $1`, [userId]),
      pool.query(
        `SELECT
           COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS earned,
           COALESCE(SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END), 0) AS spent
         FROM token_transactions
         WHERE user_id = $1`,
        [userId],
      ),
      pool.query(
        `SELECT COALESCE(SUM(b4ut_amount), 0) AS locked
         FROM redemption_requests
         WHERE user_id = $1 AND status IN ('pending', 'approved')`,
        [userId],
      ),
      pool.query(
        `SELECT id, type AS event_type, amount, description AS source, created_at
         FROM token_transactions
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 20`,
        [userId],
      ),
    ]);

    if (userResult.rows.length === 0) {
      return res.status(404).json({ message: 'User not found' });
    }

    return res.status(200).json({
      tokenName: B4U_TOKEN_NAME,
      tokenSymbol: B4U_TOKEN_SYMBOL,
      conversionRate: B4U_TO_PI_RATE,
      balance: {
        total: Number(userResult.rows[0].tokens || 0),
        locked: Number(lockedResult.rows[0]?.locked || 0),
        earned: Number(totalsResult.rows[0]?.earned || 0),
        spent: Number(totalsResult.rows[0]?.spent || 0),
      },
      recentRewards: rewardsResult.rows.map((row) => ({
        id: row.id,
        eventType: row.event_type,
        amount: Number(row.amount || 0),
        source: row.source || row.event_type,
        createdAt: row.created_at,
      })),
      rewardSources: TOKEN_REWARD_OFFERS,
    });
  } catch (error: any) {
    const status = error.message === 'Unauthorized' ? 401 : 500;
    return res.status(status).json({ message: status === 401 ? 'Unauthorized' : 'Failed to fetch token balance', error: error.message });
  }
}

function mapRedemption(row: any) {
  return {
    id: row.id,
    userId: row.userId ?? row.user_id,
    username: row.username || 'Unknown',
    b4utAmount: Number(row.b4utAmount ?? row.b4ut_amount ?? 0),
    piAmount: String(row.piAmount ?? row.pi_amount ?? '0'),
    status: row.status,
    piUID: row.piUID ?? row.pi_uid,
    walletAddress: row.walletAddress ?? row.wallet_address,
    createdAt: row.createdAt ?? row.created_at,
  };
}

async function handleAdminRedemptions(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  }

  try {
    await ensureRedemptionTables();
    const result = await pool.query(`
      SELECT
        rr.id,
        rr.user_id AS "userId",
        COALESCE(u.username, 'Unknown') AS username,
        rr.b4ut_amount AS "b4utAmount",
        rr.pi_amount AS "piAmount",
        rr.status,
        COALESCE(rr.pi_uid, u.pi_uid) AS "piUID",
        COALESCE(rr.wallet_address, u.wallet_address) AS "walletAddress",
        rr.created_at AS "createdAt"
      FROM redemption_requests rr
      LEFT JOIN app_users u ON u.id = rr.user_id
      ORDER BY rr.created_at DESC
    `);

    return res.status(200).json(result.rows.map(mapRedemption));
  } catch (error: any) {
    console.error('Admin redemptions fetch error:', error);
    return res.status(500).json({ message: 'Failed to fetch redemptions', error: error.message });
  }
}

// Helper to resolve piNetworkService in both bundled Vercel (dist/) and local environments
async function getPiNetworkServiceInstance() {
  try {
    const mod = await import('../dist/server/services/pi-network.js');
    return mod.piNetworkService;
  } catch {
    const mod = await import('../server/services/pi-network.js');
    return mod.piNetworkService;
  }
}

async function handleAdminRedemptionAction(req: VercelRequest, res: VercelResponse, requestId: string, action: 'approve' | 'reject') {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  }

  const notes = String((req.body as any)?.notes || `${action === 'approve' ? 'Approved' : 'Rejected'} via Admin Panel`);
  const client = await pool.connect();

  try {
    await ensureRedemptionTables();
    await client.query('BEGIN');

    const requestResult = await client.query(
      `SELECT * FROM redemption_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    );

    if (requestResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Redemption request not found' });
    }

    const request = requestResult.rows[0];
    if (request.status !== 'pending') {
      await client.query('ROLLBACK');
      return res.status(400).json({ message: 'Redemption request has already been processed' });
    }

    const nextStatus = action === 'approve' ? 'approved' : 'rejected';
    const updatedResult = await client.query(
      `UPDATE redemption_requests
       SET status = $1, admin_notes = $2, updated_at = now()
       WHERE id = $3
       RETURNING *`,
      [nextStatus, notes, requestId],
    );

    if (action === 'reject') {
      // Refund tokens back to user
      await client.query(
        `UPDATE app_users SET tokens = COALESCE(tokens, 0) + $1, updated_at = now() WHERE id = $2`,
        [request.b4ut_amount, request.user_id],
      );
      await client.query(
        `INSERT INTO token_transactions (id, user_id, amount, type, description, reference_id, created_at)
         VALUES ($1, $2, $3, 'redemption_refund', 'Refund for rejected redemption request', $4, now())`,
        [randomUUID(), request.user_id, request.b4ut_amount, requestId],
      );
    }

    if (action === 'approve') {
      // Trigger actual A2U Pi payment to user's verified Pi UID
      const userResult = await client.query(
        `SELECT id, pi_uid, wallet_address, username, email FROM app_users WHERE id = $1`,
        [request.user_id],
      );
      const user = userResult.rows[0];
      const piUID = request.pi_uid || user?.pi_uid;

      // Backfill wallet_address on the redemption request if it was missing when submitted
      if (!request.wallet_address && user?.wallet_address) {
        await client.query(
          `UPDATE redemption_requests SET wallet_address = $1, updated_at = now() WHERE id = $2`,
          [user.wallet_address, requestId],
        );
        console.log(`Backfilled wallet_address for redemption ${requestId}: ${user.wallet_address}`);
      }

      if (!piUID || Number(request.pi_amount) <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          code: 'A2U_RECIPIENT_INVALID',
          message: 'A valid Pi account and redemption amount are required. The request remains pending.',
        });
      }

      try {
        const piNetworkService = await getPiNetworkServiceInstance();
        const a2uResult = await piNetworkService.processFullA2UPayment({
          amount: Number(request.pi_amount),
          memo: `B4U Esports Token Redemption — ${request.b4ut_amount} B4UT`,
          metadata: {
            type: 'token_redemption',
            redemptionId: requestId,
            b4utAmount: request.b4ut_amount,
            userId: request.user_id,
          },
          uid: piUID,
        }, `redemption:${requestId}`);

        if (!a2uResult) {
          await client.query('ROLLBACK');
          return res.status(502).json({
            success: false,
            code: 'A2U_PAYOUT_FAILED',
            message: 'Pi did not complete the redemption payout. The request remains pending for retry.',
          });
        }

        const completedResult = await client.query(
          `UPDATE redemption_requests
           SET status = 'completed', txid = $1, admin_notes = $2, updated_at = now()
           WHERE id = $3
           RETURNING *`,
          [a2uResult.txid, `A2U payment sent. TxID: ${a2uResult.txid}`, requestId],
        );
        updatedResult.rows[0] = completedResult.rows[0];
        console.log('A2U redemption payment sent successfully', { amount: request.pi_amount, txid: a2uResult.txid });
      } catch (a2uError: any) {
        console.error('A2U payment error for redemption:', a2uError.message);
        await client.query('ROLLBACK');
        if (a2uError.code === 'PI_A2U_FEATURE_NOT_AVAILABLE') {
          return res.status(503).json({
            success: false,
            code: 'PI_A2U_FEATURE_NOT_AVAILABLE',
            message: 'Pi Network has not enabled A2U payouts for this app. The request remains pending.',
          });
        }
        return res.status(502).json({
          success: false,
          code: 'A2U_PAYOUT_FAILED',
          message: a2uError.message || 'Pi did not complete the redemption payout. The request remains pending.',
        });
      }
    }

    await client.query('COMMIT');
    return res.status(200).json({ success: true, request: mapRedemption(updatedResult.rows[0]) });
  } catch (error: any) {
    await client.query('ROLLBACK');
    console.error(`Admin redemption ${action} error:`, error);
    return res.status(500).json({ message: `Failed to ${action} redemption`, error: error.message });
  } finally {
    client.release();
  }
}

async function handleTournamentClaimReward(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  let userId: string;
  try {
    userId = getJwtUserId(req);
  } catch {
    return res.status(401).json({ message: 'Authentication required to claim rewards' });
  }

  try {
    await ensureRedemptionTables();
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

    // Check if user already claimed this specific reward for this tournament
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

    // Create an in-app notification for the user
    try {
      await pool.query(
        `INSERT INTO app_notifications (id, user_id, title, message, type, status, created_at)
         VALUES ($1, $2, $3, $4, 'prize', 'unread', now())`,
        [
          randomUUID(),
          userId,
          '🏆 Tournament Prize Claim Submitted',
          `Your claim for ${parsedPi} Pi (${String(claimType).replace(/_/g, ' ')}) has been submitted to the admin payouts desk.`,
        ]
      );
    } catch (_) {}

    return res.status(201).json({
      success: true,
      message: 'Tournament prize claim submitted! It is now pending admin review in the payouts desk.',
      claim: insertResult.rows[0],
    });
  } catch (error: any) {
    console.error('Tournament claim reward error:', error);
    return res.status(500).json({ message: 'Failed to submit tournament claim', error: error.message });
  }
}

async function handleUserTournamentClaims(req: VercelRequest, res: VercelResponse, tournamentId: string) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  let userId: string;
  try {
    userId = getJwtUserId(req);
  } catch {
    return res.status(401).json({ message: 'Unauthorized' });
  }

  try {
    await ensureRedemptionTables();
    const result = await pool.query(
      `SELECT id, tournament_id AS "tournamentId", claim_type AS "claimType", rank, pi_amount AS "piAmount", pi_amount AS "prizePi", status, txid, created_at AS "createdAt"
       FROM tournament_prize_claims
       WHERE tournament_id = $1 AND user_id = $2
       ORDER BY created_at DESC`,
      [tournamentId, userId]
    );
    console.log(`[info] Admin tournament claims queried: found ${result.rows.length} claims`);
    return res.status(200).json(result.rows);
  } catch (error: any) {
    console.error('User tournament claims fetch error:', error);
    return res.status(500).json({ message: 'Failed to fetch tournament claims', error: error.message });
  }
}

async function handleAdminTournamentClaims(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  }

  try {
    await ensureRedemptionTables();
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

    console.log(`[info] Admin tournament claims queried: found ${result.rows.length} claims`);
    return res.status(200).json(result.rows);
  } catch (error: any) {
    console.error('Admin tournament claims fetch error:', error);
    return res.status(500).json({ message: 'Failed to fetch tournament claims', error: error.message });
  }
}

async function handleAdminTournamentClaimAction(req: VercelRequest, res: VercelResponse, claimId: string, action: 'approve' | 'reject') {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const auth = await verifyAdminRequest(req);
  if (!auth.ok) {
    return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  }

  const notes = String((req.body as any)?.notes || `${action === 'approve' ? 'Approved' : 'Rejected'} via Admin Panel`);
  const client = await pool.connect();

  try {
    await ensureRedemptionTables();
    await client.query('BEGIN');

    const claimResult = await client.query(
      `SELECT * FROM tournament_prize_claims WHERE id = $1 FOR UPDATE`,
      [claimId]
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

    const nextStatus = action === 'approve' ? 'approved' : 'rejected';
    const updatedResult = await client.query(
      `UPDATE tournament_prize_claims
       SET status = $1, admin_notes = $2, updated_at = now()
       WHERE id = $3
       RETURNING *`,
      [nextStatus, notes, claimId]
    );
    let responseClaim = updatedResult.rows[0];

    if (action === 'approve') {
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
        const piNetworkService = await getPiNetworkServiceInstance();
        const a2uResult = await piNetworkService.processFullA2UPayment({
          amount: Number(claim.pi_amount),
          memo: `B4U Esports Tournament Prize — ${claim.claim_type} (${claim.tournament_title || 'Tournament'})`,
          metadata: {
            type: 'tournament_prize',
            claimId,
            tournamentId: claim.tournament_id,
            rank: claim.rank,
            userId: claim.user_id,
          },
          uid: piUID,
        }, `tournament_claim:${claimId}`);

        if (!a2uResult) {
          await client.query('ROLLBACK');
          return res.status(502).json({
            success: false,
            code: 'A2U_PAYOUT_FAILED',
            message: 'Pi did not complete the payout. The claim remains pending; check Pi service status before retrying.',
          });
        }

        const completedResult = await client.query(
          `UPDATE tournament_prize_claims
           SET status = 'completed', txid = $1, admin_notes = $2, updated_at = now()
           WHERE id = $3
           RETURNING *`,
          [a2uResult.txid, `A2U payment sent. TxID: ${a2uResult.txid}`, claimId]
        );
        responseClaim = completedResult.rows[0];
        console.log('✅ Tournament prize A2U payment sent successfully', { amount: claim.pi_amount, txid: a2uResult.txid });
      } catch (a2uError: any) {
        console.error('A2U tournament prize payment error:', a2uError.message);
        if (a2uError.code === 'PI_A2U_FEATURE_NOT_AVAILABLE') {
          await client.query('ROLLBACK');
          return res.status(503).json({
            success: false,
            code: 'PI_A2U_FEATURE_NOT_AVAILABLE',
            message: 'Pi Network has not enabled A2U payouts for this app on mainnet. The claim remains pending; enable outgoing payments for the app in the Pi Developer Portal before retrying.',
          });
        }
        throw a2uError;
      }

      // Add user notification
      try {
        await client.query(
          `INSERT INTO app_notifications (id, user_id, title, message, type, status, created_at)
           VALUES ($1, $2, $3, $4, 'prize', 'unread', now())`,
          [
            randomUUID(),
            claim.user_id,
            '🎉 Tournament Prize Paid!',
            `Your prize of ${claim.pi_amount} Pi for ${claim.tournament_title || 'PUBG Mobile Arena'} has been sent.`,
          ]
        );
      } catch (_) {}
    }

    await client.query('COMMIT');
    return res.status(200).json({ success: true, claim: responseClaim });
  } catch (error: any) {
    await client.query('ROLLBACK');
    console.error(`Admin tournament claim ${action} error:`, error);
    return res.status(500).json({ message: `Failed to ${action} claim`, error: error.message });
  } finally {
    client.release();
  }
}

async function handleTournamentRegistrationSave(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    const { userId, teamName, players, mode, paymentId, txid, tournamentId } = req.body;
    const teamLogo = req.body?.teamLogo || req.body?.teamLogoName || req.body?.logoName || null;

    if (!userId || !teamName || !players || !mode) {
      return res.status(400).json({ message: 'Missing required fields: userId, teamName, players, mode' });
    }
    if (!teamLogo || !String(teamLogo).trim()) {
      return res.status(400).json({ message: 'Team logo is compulsory for tournament registration.' });
    }

    console.log('Saving tournament registration for user:', userId, 'team:', teamName, 'mode:', mode);
    await ensureTournamentTables();
    const normalizedMode = String(mode).trim().toLowerCase();
    const targetTournamentId = String(tournamentId || '').trim();
    if (!targetTournamentId) {
      return res.status(400).json({ message: 'Tournament ID is required' });
    }
    if (!['solo', 'duo', 'squad'].includes(normalizedMode)) {
      return res.status(400).json({ message: 'Mode must be solo, duo, or squad' });
    }
    const requiredPlayers = normalizedMode === 'solo' ? 1 : normalizedMode === 'duo' ? 2 : 4;
    if (!Array.isArray(players) || players.length !== requiredPlayers) {
      return res.status(400).json({ message: `Exactly ${requiredPlayers} players required for ${normalizedMode} mode` });
    }
    const tournamentResult = await pool.query(`SELECT id, mode, registration_fee_pi FROM tournaments WHERE id = $1 LIMIT 1`, [targetTournamentId]);
    if (tournamentResult.rows.length === 0) {
      return res.status(404).json({ message: 'Tournament not found' });
    }
    const tournament = tournamentResult.rows[0];
    if (String(tournament.mode).toLowerCase() !== normalizedMode) {
      return res.status(400).json({ message: `This tournament is ${tournament.mode} only` });
    }

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();

    // Check if this payment has already been recorded for the user.
    // Users may enter the tournament again on subsequent days, so we do not block by previous tournament registration alone.
    const existingRegistration = await storage.getUserTournamentRegistrations(userId);
    if (existingRegistration.length > 0) {
      const duplicatePayment = existingRegistration.find((r: any) => (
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

    const captainPlayer = players[0] || {};
    let teamId: string | null = null;
    try {
      const team = await storage.createTournamentTeam({
        tournamentId: targetTournamentId,
        name: String(teamName).trim(),
        captainUserId: userId,
        inviteCode: Math.random().toString(36).substring(2, 8).toUpperCase(),
        status: 'complete',
        metadata: {
          mode: normalizedMode,
          teamLogo,
          teamLeaderEmail: String(captainPlayer.email || '').trim().toLowerCase(),
        },
      });
      teamId = team.id;
    } catch (teamError) {
      console.warn('Tournament registration save: team creation skipped', teamError);
      const existingTeamResult = await pool.query(
        `SELECT id FROM tournament_teams WHERE tournament_id = $1::text::text::text AND captain_user_id = $2::text LIMIT 1`,
        [targetTournamentId, userId]
      );
      if (existingTeamResult.rows.length > 0) {
        teamId = existingTeamResult.rows[0].id;
        try {
          await pool.query(
            `UPDATE tournament_teams SET metadata = metadata || $1::jsonb, updated_at = NOW() WHERE id = $2`,
            [JSON.stringify({ teamLogo }), teamId]
          );
        } catch (_) {}
      }
    }

    // Create tournament registration in database
    const registrationData = {
      userId,
      tournamentId: targetTournamentId,
      teamId,
      status: 'registered',
      paymentStatus: 'paid', // Payment is already completed
      paidAmountPi: String(tournament.registration_fee_pi || '0'),
      metadata: {
        teamName: String(teamName).trim(),
        players: Array.isArray(players) ? players : [],
        mode: normalizedMode,
        teamLogo,
        teamLeaderEmail: String(captainPlayer.email || '').trim().toLowerCase(),
        paymentId,
        txid,
      },
    };

    const registration = await storage.registerForTournament(registrationData);
    await pool.query(
      `UPDATE tournaments t
       SET prize_pool_pi = COALESCE((
         SELECT ROUND((SUM(paid_amount_pi) * $2)::numeric, 8)
         FROM tournament_registrations
         WHERE tournament_id = $1::text::text::text AND payment_status = 'paid'
       ), t.prize_pool_pi),
       updated_at = now()
       WHERE id = $1`,
      [targetTournamentId, 1 - TOURNAMENT_PLATFORM_FEE_RATE],
    );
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
}

async function handleChatGet(req: VercelRequest, res: VercelResponse, roomId: string) {
  try {
    const result = await pool.query(`
      SELECT 
        m.id, m.content, m.created_at as "createdAt", 
        u.id as "userId", u.username, r.name as role, r.color,
        m.reply_to_id as "replyToId",
        rm.content as "replyToContent",
        ru.username as "replyToUsername"
      FROM app_messages m
      LEFT JOIN app_users u ON m.user_id = u.id
      LEFT JOIN app_roles r ON u.role_id = r.id
      LEFT JOIN app_messages rm ON m.reply_to_id = rm.id
      LEFT JOIN app_users ru ON rm.user_id = ru.id
      WHERE m.room_id = $1
      ORDER BY m.created_at DESC
      LIMIT 50
    `, [roomId]);

    const formattedMessages = result.rows.map(m => ({
      ...m,
      role: m.role || "Member",
      color: m.color || "#94a3b8"
    }));

    return res.json(formattedMessages.reverse());
  } catch (error) {
    console.error('Chat GET error:', error);
    return res.status(500).json({ message: 'Failed to fetch messages' });
  }
}

async function handleChatPost(req: VercelRequest, res: VercelResponse, roomId: string) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ message: 'No token' });
    const token = authHeader.replace('Bearer ', '');
    const decoded = jwt.verify(token, process.env.JWT_SECRET || process.env.SESSION_SECRET || 'fallback-secret') as any;
    
    const userResult = await pool.query(`
      SELECT u.id, u.username, r.name as role, r.color
      FROM app_users u
      LEFT JOIN app_roles r ON u.role_id = r.id
      WHERE u.id = $1
    `, [decoded.userId]);
    
    if (userResult.rowCount === 0) return res.status(401).json({ message: 'User not found' });
    const user = userResult.rows[0];
    
    const { content, replyToId } = req.body;
    if (!content || !content.trim()) return res.status(400).json({ message: 'Message empty' });
    
    const insertResult = await pool.query(`
      INSERT INTO app_messages (room_id, user_id, content, reply_to_id)
      VALUES ($1, $2, $3, $4)
      RETURNING id, content, created_at as "createdAt", reply_to_id as "replyToId"
    `, [roomId, user.id, content.trim(), replyToId || null]);
    
    const newMsg = insertResult.rows[0];
    
    // If there's a replyToId, fetch the reply content and username to return to the client
    let replyToContent = null;
    let replyToUsername = null;
    if (replyToId) {
      const replyQuery = await pool.query(`
        SELECT m.content, u.username
        FROM app_messages m
        LEFT JOIN app_users u ON m.user_id = u.id
        WHERE m.id = $1
      `, [replyToId]);
      if ((replyQuery.rowCount ?? 0) > 0) {
        replyToContent = replyQuery.rows[0].content;
        replyToUsername = replyQuery.rows[0].username;
      }
    }
    
    return res.status(201).json({
      id: newMsg.id,
      content: newMsg.content,
      createdAt: newMsg.createdAt,
      userId: user.id,
      username: user.username,
      role: user.role || "Member",
      color: user.color || "#94a3b8",
      replyToId: newMsg.replyToId,
      replyToContent,
      replyToUsername
    });
  } catch (error) {
    console.error('Chat POST error:', error);
    return res.status(500).json({ message: 'Failed to send message' });
  }
}

async function handleChatAssignRole(req: VercelRequest, res: VercelResponse) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ message: 'No token' });
    const token = authHeader.replace('Bearer ', '');
    const decoded = jwt.verify(token, process.env.JWT_SECRET || process.env.SESSION_SECRET || 'fallback-secret') as any;

    const userResult = await pool.query(`
      SELECT u.id, u.username, r.name as role
      FROM app_users u
      LEFT JOIN app_roles r ON u.role_id = r.id
      WHERE u.id = $1
    `, [decoded.userId]);

    if (userResult.rowCount === 0) return res.status(401).json({ message: 'User not found' });
    const chatUser = userResult.rows[0];

    const { userId, roleName } = req.body || {};
    if (!roleName || typeof roleName !== 'string') {
      return res.status(400).json({ message: 'roleName is required' });
    }

    const targetUserId = userId || chatUser.id;

    if (userId && userId !== chatUser.id) {
      const allowed = ['Owner', 'Admin', 'Moderator', 'Leader'];
      if (!allowed.includes(chatUser.role)) {
        return res.status(403).json({ message: 'Insufficient permissions to assign roles' });
      }
    }

    const roleResult = await pool.query(`
      SELECT id, name, color
      FROM app_roles
      WHERE name = $1
      LIMIT 1
    `, [roleName]);

    if (roleResult.rowCount === 0) {
      return res.status(404).json({ message: 'Role not found' });
    }

    const role = roleResult.rows[0];
    await pool.query(`
      UPDATE app_users
      SET role_id = $1, updated_at = NOW()
      WHERE id = $2
    `, [role.id, targetUserId]);

    return res.json({ id: role.id, name: role.name, color: role.color });
  } catch (error) {
    console.error('Chat assign role error:', error);
    return res.status(500).json({ message: 'Failed to assign role' });
  }
}

// ── A2U Payment Handlers ────────────────────────────────────────────────────
async function handleA2URefund(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  try {
    const { userId, piUID, amount, reason, transactionId } = req.body || {};
    if (!amount || (!userId && !piUID && !transactionId)) {
      return res.status(400).json({ error: 'amount and userId/piUID or transactionId required' });
    }
    let resolvedPiUID = piUID;
    let resolvedUserId = userId;
    if (transactionId && !resolvedUserId) {
      const tx = await pool.query('SELECT user_id FROM app_transactions WHERE id = $1', [transactionId]);
      if (tx.rows.length === 0) return res.status(404).json({ error: 'Transaction not found' });
      resolvedUserId = tx.rows[0].user_id;
    }
    if (!resolvedPiUID && resolvedUserId) {
      const u = await pool.query('SELECT pi_uid FROM app_users WHERE id = $1', [resolvedUserId]);
      if (u.rows.length === 0) return res.status(404).json({ error: 'User not found' });
      resolvedPiUID = u.rows[0].pi_uid;
    }
    if (!resolvedPiUID) return res.status(400).json({ error: 'Could not resolve Pi UID for user' });

    const piNetworkService = await getPiNetworkServiceInstance();
    const idempotencyKey = String(
      req.body?.idempotencyKey ||
      (transactionId ? `refund:${transactionId}` : `refund:${resolvedPiUID}:${randomUUID()}`)
    );
    const result = await piNetworkService.processFullA2UPayment({
      amount: Number(amount),
      memo: reason || 'B4U Esports Refund',
      metadata: { type: 'refund', transactionId, reason, userId: resolvedUserId },
      uid: resolvedPiUID,
    }, idempotencyKey);
    if (!result) return res.status(500).json({ error: 'A2U refund failed', hint: 'Check Vercel logs for Pi API error details' });
    if (transactionId) {
      await pool.query("UPDATE app_transactions SET status='refunded', success_reason=$1, updated_at=NOW() WHERE id=$2", [`Refunded via A2U. TxID: ${result.txid}`, transactionId]);
    }
    console.log('A2U refund payment sent successfully', { amount });
    return res.status(200).json({ success: true, paymentId: result.paymentId, txid: result.txid, amount, piUID: resolvedPiUID });
  } catch (e: any) {
    console.error('A2U refund error:', e.message);
    const piError = e.response?.data || e.cause?.message || e.message;
    return res.status(500).json({ error: 'Refund failed', details: e.message, piError });
  }
}

async function handleA2UGiveaway(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  try {
    const { userId, piUID, amount, reason } = req.body || {};
    if (!amount || (!userId && !piUID)) return res.status(400).json({ error: 'amount and userId or piUID required' });
    let resolvedPiUID = piUID;
    if (!resolvedPiUID && userId) {
      const u = await pool.query('SELECT pi_uid FROM app_users WHERE id = $1', [userId]);
      if (u.rows.length === 0) return res.status(404).json({ error: 'User not found' });
      resolvedPiUID = u.rows[0].pi_uid;
    }
    if (!resolvedPiUID) return res.status(400).json({ error: 'Could not resolve Pi UID' });
    const piNetworkService = await getPiNetworkServiceInstance();
    const idempotencyKey = String(req.body?.idempotencyKey || `giveaway:${resolvedPiUID}:${randomUUID()}`);
    const result = await piNetworkService.processFullA2UPayment({
      amount: Number(amount), memo: reason || 'B4U Esports Giveaway Reward',
      metadata: { type: 'giveaway', reason, userId }, uid: resolvedPiUID,
    }, idempotencyKey);
    if (!result) return res.status(500).json({ error: 'A2U giveaway failed' });
    return res.status(200).json({ success: true, paymentId: result.paymentId, txid: result.txid, amount, piUID: resolvedPiUID });
  } catch (e: any) { return res.status(500).json({ error: 'Giveaway failed', details: e.message }); }
}

async function handleA2UTournamentPrize(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(auth.error === 'Forbidden' ? 403 : 401).json({ message: auth.error });
  try {
    const { userId, piUID, amount, tournamentId, rank, memo } = req.body || {};
    if (!amount || (!userId && !piUID)) return res.status(400).json({ error: 'amount and userId or piUID required' });
    let resolvedPiUID = piUID;
    if (!resolvedPiUID && userId) {
      const u = await pool.query('SELECT pi_uid FROM app_users WHERE id = $1', [userId]);
      if (u.rows.length === 0) return res.status(404).json({ error: 'User not found' });
      resolvedPiUID = u.rows[0].pi_uid;
    }
    if (!resolvedPiUID) return res.status(400).json({ error: 'Could not resolve Pi UID' });
    const piNetworkService = await getPiNetworkServiceInstance();
    const idempotencyKey = String(
      req.body?.idempotencyKey ||
      (tournamentId && rank != null
        ? `tournament_prize:${tournamentId}:${rank}:${resolvedPiUID}`
        : `tournament_prize:${resolvedPiUID}:${randomUUID()}`)
    );
    const result = await piNetworkService.processFullA2UPayment({
      amount: Number(amount), memo: memo || `B4U Esports Tournament Prize — Rank #${rank || '?'}`,
      metadata: { type: 'tournament_prize', tournamentId, rank, userId }, uid: resolvedPiUID,
    }, idempotencyKey);
    if (!result) return res.status(500).json({ error: 'A2U tournament prize failed' });
    return res.status(200).json({ success: true, paymentId: result.paymentId, txid: result.txid, amount, piUID: resolvedPiUID });
  } catch (e: any) { return res.status(500).json({ error: 'Tournament prize failed', details: e.message }); }
}

async function handlePublicAdvertisementDescription(req: VercelRequest, res: VercelResponse, advertisementId: string) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
  try {
    await ensureAdvertisementTables();
    const result = await pool.query(`
      SELECT description
      FROM user_advertisements
      WHERE id = $1 AND status = 'approved'
        AND ($2::boolean OR LOWER(platform) <> 'youtube')
      LIMIT 1
    `, [advertisementId, YOUTUBE_PROMOTIONS_ENABLED]);
    if (!result.rows[0]) return res.status(404).json({ message: 'Promotion not found' });
    return res.json({ description: result.rows[0].description || '' });
  } catch (error) {
    console.error('Failed to fetch public advertisement description:', error);
    return res.status(500).json({ message: 'Unable to load promotion description' });
  }
}

async function handleAdvertisementFollowStatus(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  let userId: string;
  try {
    userId = getAuthenticatedUserId(req);
  } catch (error: any) {
    return res.status(401).json({ message: error?.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
  }

  setNoStoreHeaders(res);
  try {
    await ensureAdvertisementTables();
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
}

async function handlePublicAdvertisements(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  if (req.headers.authorization || req.headers.cookie) {
    setNoStoreHeaders(res);
  } else {
    res.setHeader('Cache-Control', 'public, s-maxage=30, stale-while-revalidate=120');
  }
  try {
    await ensureAdvertisementTables();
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
}

async function handleUserAdvertisements(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  try {
    const { userId } = getAuthenticatedClaims(req);
    const userResult = await pool.query(
      'SELECT is_profile_verified FROM app_users WHERE id = $1 LIMIT 1',
      [userId]
    );
    if (!userResult.rows[0]) return res.status(401).json({ message: 'User session is invalid' });
    if (!userResult.rows[0].is_profile_verified) {
      return res.status(403).json({ message: 'Complete and verify your profile to access advertising' });
    }

    await ensureAdvertisementTables();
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
    `, [userId, YOUTUBE_PROMOTIONS_ENABLED]);
    return res.json(result.rows);
  } catch (error: any) {
    if (error?.name === 'TokenExpiredError' || error?.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    console.error('Failed to fetch user advertisements:', error);
    return res.status(500).json({ message: 'Unable to load your promotions' });
  }
}

function getYoutubeOAuthReturnUrl(result: 'connected' | 'denied' | 'error'): string {
  const configuredUrl = process.env.YOUTUBE_OAUTH_APP_RETURN_URL?.trim()
    || 'https://b4uesportspi.vercel.app/';
  const returnUrl = new URL(configuredUrl);
  if (returnUrl.protocol !== 'https:' && returnUrl.hostname !== 'localhost') {
    throw new Error('YouTube OAuth return URL must use HTTPS');
  }
  returnUrl.searchParams.set('youtube_oauth', result);
  return returnUrl.toString();
}

async function handleYoutubeOAuthStatus(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  let userId: string;
  try {
    userId = getAuthenticatedUserId(req);
  } catch {
    return res.status(401).json({ message: 'Sign in to B4U first' });
  }
  try {
    const connection = await getYoutubeConnection(userId);
    return res.json({ ...connection, configured: YOUTUBE_PROMOTIONS_ENABLED && isYoutubeOAuthConfigured() });
  } catch (error) {
    console.error('Failed to fetch YouTube OAuth connection:', error);
    return res.status(500).json({ message: 'Unable to check YouTube connection' });
  }
}

async function handleYoutubeOAuthStart(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  if (!YOUTUBE_PROMOTIONS_ENABLED) {
    return res.status(503).json({ message: 'YouTube promotions are temporarily paused' });
  }
  let userId: string;
  try {
    userId = getAuthenticatedUserId(req);
  } catch {
    return res.status(401).json({ message: 'Sign in to B4U first' });
  }
  try {
    const authorizationUrl = await beginYoutubeOAuth(userId);
    return res.json({ authorizationUrl });
  } catch (error) {
    const status = error instanceof YoutubeOAuthError ? error.status : 500;
    if (status >= 500) console.error('Failed to start YouTube OAuth:', error);
    return res.status(status).json({
      message: error instanceof Error ? error.message : 'Unable to start YouTube sign-in',
    });
  }
}

async function handleYoutubeOAuthCallback(req: VercelRequest, res: VercelResponse) {
  if (!['GET', 'POST'].includes(req.method || '')) return res.status(405).send('Method not allowed');
  const requestUrl = new URL(req.url || '/', 'https://localhost');
  const callbackBody = Buffer.isBuffer(req.body)
    ? Object.fromEntries(new URLSearchParams(req.body.toString('utf8')))
    : req.body && typeof req.body === 'object'
      ? req.body as Record<string, unknown>
      : typeof req.body === 'string'
        ? Object.fromEntries(new URLSearchParams(req.body))
        : {};
  const state = String(callbackBody.state || requestUrl.searchParams.get('state') || '');
  const code = String(callbackBody.code || requestUrl.searchParams.get('code') || '');
  const providerError = String(callbackBody.error || requestUrl.searchParams.get('error') || '');
  try {
    if (!YOUTUBE_PROMOTIONS_ENABLED) {
      await discardYoutubeOAuthState(state);
      return res.redirect(302, getYoutubeOAuthReturnUrl('error'));
    }
    if (providerError) {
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
}

async function handleYoutubeOAuthDisconnect(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'DELETE') return res.status(405).json({ message: 'Method not allowed' });
  let userId: string;
  try {
    userId = getAuthenticatedUserId(req);
  } catch {
    return res.status(401).json({ message: 'Sign in to B4U first' });
  }
  try {
    await disconnectYoutubeAccount(userId);
    return res.json({ connected: false });
  } catch (error) {
    const status = error instanceof YoutubeOAuthError ? error.status : 500;
    if (status >= 500) console.error('Failed to disconnect YouTube account:', error);
    return res.status(status).json({
      message: error instanceof Error ? error.message : 'Unable to disconnect YouTube',
    });
  }
}

async function handleYoutubeSubscribe(req: VercelRequest, res: VercelResponse, advertisementId: string) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  if (!YOUTUBE_PROMOTIONS_ENABLED) {
    return res.status(503).json({ message: 'YouTube promotions are temporarily paused' });
  }
  let userId: string;
  try {
    userId = getAuthenticatedUserId(req);
  } catch {
    return res.status(401).json({ message: 'Sign in to B4U first' });
  }
  try {
    const result = await subscribeYoutubeUserToAdvertisement(userId, advertisementId);
    return res.json(result);
  } catch (error) {
    const status = error instanceof YoutubeOAuthError ? error.status : 500;
    if (status >= 500) console.error('Failed to create YouTube subscription:', error);
    return res.status(status).json({
      message: error instanceof Error ? error.message : 'Unable to subscribe on YouTube',
    });
  }
}

async function handleAdvertisementInteraction(
  req: VercelRequest,
  res: VercelResponse,
  advertisementId: string,
  interactionType: 'view' | 'like'
) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  let userId: string;
  try {
    userId = getAuthenticatedUserId(req);
  } catch (error: any) {
    return res.status(401).json({ message: error?.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
  }

  try {
    await ensureAdvertisementTables();
    const ad = await pool.query(
      `SELECT id, user_id, platform FROM user_advertisements WHERE id = $1 AND status = 'approved' LIMIT 1`,
      [advertisementId]
    );
    if (!ad.rows[0]) return res.status(404).json({ message: 'Promotion not found' });
    if (!YOUTUBE_PROMOTIONS_ENABLED && String(ad.rows[0].platform).toLowerCase() === 'youtube') {
      return res.status(503).json({ message: 'YouTube promotions are temporarily paused' });
    }
    if (ad.rows[0].user_id === userId) return res.status(403).json({ message: 'You cannot interact with your own promotion' });

    let recorded = false;
    let liked = false;
    if (interactionType === 'view') {
      const result = await pool.query(
        `INSERT INTO user_advertisement_interactions (advertisement_id, user_id, interaction_type)
         VALUES ($1, $2, 'view')
         ON CONFLICT (advertisement_id, user_id, interaction_type) DO NOTHING
         RETURNING id`,
        [advertisementId, userId]
      );
      recorded = Boolean(result.rowCount);
      const count = await pool.query(
        `SELECT COUNT(*)::int AS count FROM user_advertisement_interactions
         WHERE advertisement_id = $1 AND interaction_type = 'view'`,
        [advertisementId]
      );
      return res.json({ recorded, viewCount: count.rows[0].count });
    }

    const removed = await pool.query(
      `DELETE FROM user_advertisement_interactions
       WHERE advertisement_id = $1 AND user_id = $2 AND interaction_type = 'like'
       RETURNING id`,
      [advertisementId, userId]
    );
    if (removed.rowCount) {
      liked = false;
    } else {
      const inserted = await pool.query(
        `INSERT INTO user_advertisement_interactions (advertisement_id, user_id, interaction_type)
         VALUES ($1, $2, 'like')
         ON CONFLICT (advertisement_id, user_id, interaction_type) DO NOTHING
         RETURNING id`,
        [advertisementId, userId]
      );
      liked = Boolean(inserted.rowCount);
    }
    const count = await pool.query(
      `SELECT COUNT(*)::int AS count FROM user_advertisement_interactions
       WHERE advertisement_id = $1 AND interaction_type = 'like'`,
      [advertisementId]
    );
    return res.json({ liked, likeCount: count.rows[0].count });
  } catch (error) {
    console.error(`Failed to update advertisement ${interactionType}:`, error);
    return res.status(500).json({ message: `Unable to update promotion ${interactionType}` });
  }
}

async function handleAdvertisementFollow(req: VercelRequest, res: VercelResponse, advertisementId: string) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  let followerUserId: string;
  try {
    followerUserId = getAuthenticatedUserId(req);
  } catch (error: any) {
    return res.status(401).json({ message: error?.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
  }

  const client = await pool.connect();
  try {
    await ensureAdvertisementTables();
    await client.query('BEGIN');
    const advertisement = await client.query(
      `SELECT user_id FROM user_advertisements WHERE id = $1 AND status = 'approved' FOR UPDATE`,
      [advertisementId]
    );
    if (!advertisement.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Promotion not found' });
    }

    const advertiserUserId = String(advertisement.rows[0].user_id);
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
}

async function handleAdminAdvertisements(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(401).json({ message: auth.error });
  try {
    await ensureAdvertisementTables();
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
}

async function handleAdvertisementReview(req: VercelRequest, res: VercelResponse, advertisementId: string) {
  if (req.method !== 'PATCH') return res.status(405).json({ message: 'Method not allowed' });
  const auth = await verifyAdminRequest(req);
  if (!auth.ok) return res.status(401).json({ message: auth.error });
  const status = String(req.body?.status || '');
  const moderationNote = String(req.body?.moderationNote || '').trim();
  if (!['approved', 'rejected'].includes(status)) {
    return res.status(400).json({ message: 'Review status must be approved or rejected' });
  }
  if (status === 'rejected' && !moderationNote) {
    return res.status(400).json({ message: 'A reason is required when rejecting a promotion' });
  }
  try {
    await ensureAdvertisementTables();
    const result = await pool.query(
      `UPDATE user_advertisements
       SET status = $1, moderation_note = $2, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = $3 AND status = 'pending_review'
       RETURNING id, status, moderation_note AS "moderationNote"`,
      [status, status === 'rejected' ? moderationNote.slice(0, 300) : null, advertisementId]
    );
    if (!result.rows[0]) return res.status(404).json({ message: 'Pending promotion not found' });
    return res.json({ success: true, advertisement: result.rows[0] });
  } catch (error) {
    console.error('Failed to moderate advertisement:', error);
    return res.status(500).json({ message: 'Unable to update promotion review' });
  }
}

// Update the main handler to include the new endpoint
const ALLOWED_CORS_ORIGINS = new Set([
  'https://b4uesports-seven.vercel.app',
  'https://b4uesportspi.vercel.app',
  'https://b4uesports.pinet.com',
]);

function isAllowedCorsOrigin(origin: string): boolean {
  if (ALLOWED_CORS_ORIGINS.has(origin)) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol === 'https:' && (
      hostname === 'minepi.com' ||
      hostname.endsWith('.minepi.com') ||
      hostname === 'pinet.com' ||
      hostname.endsWith('.pinet.com')
    )) {
      return true;
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (hostname === 'localhost' || hostname === '127.0.0.1')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Add CORS and CSP headers for Pi Browser and PiNet compatibility
  const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  if (requestOrigin && isAllowedCorsOrigin(requestOrigin)) {
    res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, x-admin-token');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://*.minepi.com https://*.pinet.com minepi.com pinet.com;");
  
  // Handle preflight requests
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  
  // Log all incoming requests for debugging
  const requestUrl = req.url || '';
  const isYoutubeOAuthCallback = requestUrl.split('?')[0] === '/api/advertisements/youtube/oauth/callback';
  const isUserPresenceRequest = requestUrl.split('?')[0] === '/api/user-presence';
  console.log('API Handler: Incoming request', {
    method: req.method,
    url: isYoutubeOAuthCallback
      ? '/api/advertisements/youtube/oauth/callback?[redacted]'
      : isUserPresenceRequest
        ? '/api/user-presence'
        : requestUrl,
    query: isYoutubeOAuthCallback || isUserPresenceRequest ? '[redacted]' : req.query,
    headers: redactHeaders(req.headers),
    body: isYoutubeOAuthCallback || isUserPresenceRequest ? '[redacted]' : getPublicBodyLog(req.body)
  });
  
  // Extract endpoint from URL
  const url = req.url || '';
  console.log('API Handler: Processing URL:', url);
  
  // Remove query parameters if present and extract path
  const fullPath = url.split('?')[0] || '';
  console.log('API Handler: Full path without query params:', fullPath);

  if (fullPath === '/api/user-presence') {
    if (!['GET', 'POST', 'DELETE'].includes(req.method || '')) {
      return res.status(405).json({ message: 'Method not allowed' });
    }

    let userId: string;
    try {
      userId = getAuthenticatedUserId(req);
    } catch {
      return res.status(401).json({ message: 'Invalid user session' });
    }

    try {
      if (req.method === 'GET') {
        res.setHeader('Cache-Control', 'no-store, private');
        return res.status(200).json(await getLivePresenceSnapshot());
      }
      if (req.method === 'DELETE') {
        await removeLivePresence(userId);
        return res.status(200).json({ success: true });
      }

      const coordinates = normalizeApproximateCoordinates(req.body?.latitude, req.body?.longitude);
      if (!coordinates) {
        return res.status(400).json({ message: 'Valid latitude and longitude are required' });
      }
      await saveLivePresence(userId, coordinates);
      return res.status(200).json({ success: true });
    } catch (error) {
      console.error('Live user presence request failed:', error);
      return res.status(500).json({ message: 'Unable to update live map presence' });
    }
  }
  
  // Log the request method specifically for auth endpoint
  if (fullPath === '/api/auth/pi') {
    console.log('API Handler: Request method for /api/auth/pi:', req.method);
  }
  
  // Handle different endpoints based on URL path
  if (fullPath === '/api/tournaments') {
    return handleTournaments(req, res);
  }

  // Tournament reward claiming (Must be matched before generic /api/tournaments/:id routes!)
  if (fullPath === '/api/tournaments/claim-reward') {
    console.log('API Handler: Routing to handleTournamentClaimReward');
    return handleTournamentClaimReward(req, res);
  }

  // User tournament claims
  if (fullPath.match(/^\/api\/tournaments\/[^\/]+\/my-claims$/)) {
    const parts = fullPath.split('/').filter(Boolean);
    const tournamentId = parts[2] || '';
    console.log('API Handler: Routing to handleUserTournamentClaims for', tournamentId);
    return handleUserTournamentClaims(req, res, tournamentId);
  }

  if (fullPath.startsWith('/api/tournaments/')) {
    const parts = fullPath.split('/').filter(Boolean);
    const tournamentId = parts[2] || '';
    if (!tournamentId) {
      return res.status(400).json({ error: 'Tournament ID is required' });
    }

    const maxTournamentAttempts = 2;
    for (let attempt = 1; attempt <= maxTournamentAttempts; attempt++) {
      try {
        const resolvedTournamentId = await resolveTournamentId(tournamentId);
        if (!resolvedTournamentId) {
          return res.status(404).json({ error: 'Tournament not found' });
        }
        if (parts.length === 3) {
          return await handleTournamentById(req, res, resolvedTournamentId);
        }
        if (parts.length === 4 && parts[3] === 'register') {
          return await handleTournamentRegister(req, res, resolvedTournamentId);
        }
        if (parts.length === 4 && parts[3] === 'teams') {
          return await handleTournamentTeams(req, res, resolvedTournamentId);
        }
        if (parts.length === 4 && parts[3] === 'my-claims') {
          return await handleUserTournamentClaims(req, res, resolvedTournamentId);
        }
        if (parts.length === 4 && parts[3] === 'lobby-access') {
          return await handleTournamentLobbyAccess(req, res, resolvedTournamentId);
        }
        if (parts.length === 4 && parts[3] === 'lobby') {
          return await handleTournamentLobbyCreate(req, res, resolvedTournamentId);
        }
        if (parts.length === 5 && parts[3] === 'matches') {
          return await handleTournamentMatchComplete(req, res, resolvedTournamentId, parts[4]);
        }
        if (parts.length === 6 && parts[3] === 'matches' && parts[5] === 'complete') {
          return await handleTournamentMatchComplete(req, res, resolvedTournamentId, parts[4]);
        }
        if (parts.length === 6 && parts[3] === 'matches' && parts[5] === 'results') {
          return await handleTournamentMatchResults(req, res, resolvedTournamentId, parts[4]);
        }
        break;
      } catch (error: any) {
        if (attempt < maxTournamentAttempts && isDatabaseConnectivityError(error) && !res.headersSent) {
          console.warn(`Tournament handler: connectivity error (attempt ${attempt}/${maxTournamentAttempts}), retrying in 1s...`, error.message);
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        console.error('Tournament handler error:', error.message);
        if (!res.headersSent) {
          const statusCode = isDatabaseConnectivityError(error) ? 503 : 500;
          return res.status(statusCode).json({ error: 'Tournament request failed', details: error.message });
        }
      }
    }
  }

  if (fullPath === '/api/tournament-registration/save') {
    console.log('API Handler: Routing to handleTournamentRegistrationSave');
    return handleTournamentRegistrationSave(req, res);
  }

  if (fullPath === '/api/tournament-registration/update-squad') {
    if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) return res.status(401).json({ message: 'No token provided' });
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      const { userId, tournamentId, players, teamName, mode } = req.body;
      if (!userId || !tournamentId || !players || !Array.isArray(players)) {
        return res.status(400).json({ message: 'userId, tournamentId, and players are required' });
      }
      if (decoded.userId !== userId) return res.status(403).json({ message: 'Forbidden' });

      const storageModule = await import('../dist/server/storage.js');
      const storage = new storageModule.DatabaseStorage();

      const existingRegs = await storage.getUserTournamentRegistrations(userId);
      const reg = existingRegs.find((r: any) => r.tournamentId === tournamentId && r.paymentStatus === 'paid');
      if (!reg) return res.status(404).json({ message: 'No paid registration found for this tournament' });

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
        teamLogo: req.body?.teamLogo || req.body?.teamLogoName || req.body?.logoName || (reg.metadata as any)?.teamLogo || null,
        mode: mode || (reg.metadata as any)?.mode,
        updatedAt: new Date().toISOString(),
      } as Record<string, any>;

      await storage.updateTournamentRegistration(reg.id, { metadata: updatedMetadata } as any);

      // Also update team name if changed
      if (reg.teamId) {
        await pool.query(
          `UPDATE tournament_teams SET name = COALESCE($1, name), metadata = metadata || $2::jsonb, updated_at = NOW() WHERE id = $3`,
          [teamName ? String(teamName).trim() : null, JSON.stringify({ players: updatedMetadata.players, teamLogo: updatedMetadata.teamLogo }), reg.teamId]
        );
      }

      return res.json({ success: true, message: 'Squad updated successfully', registrationId: reg.id });
    } catch (error: any) {
      console.error('Update squad error:', error.message);
      return res.status(500).json({ message: 'Failed to update squad', error: error.message });
    }
  }

  if (fullPath.startsWith('/api/chat')) {
    return res.status(410).json({ error: 'Chat feature has been removed' });
  }

  if (fullPath === '/api/packages') {
    console.log('API Handler: Routing to handlePackages');
    return handlePackages(req, res);
  }
  
  if (fullPath === '/api/pi-price') {
    console.log('API Handler: Routing to handlePiPrice');
    return handlePiPrice(req, res);
  }
  
  if (fullPath === '/api/profile') {
    console.log('API Handler: Routing to handleProfile');
    // Implementation would go here
  }

  if (fullPath === '/api/translation/ollama') {
    return res.status(404).json({ message: 'Endpoint removed' });
  }

  if (fullPath === '/api/transactions') {
    console.log('API Handler: Routing to handleTransactions');
    return handleTransactions(req, res);
  }
  
  if (fullPath === '/api/auth/pi') {
    console.log('API Handler: Routing to handlePiAuth for path:', fullPath);
    console.log('API Handler: Method for handlePiAuth:', req.method);
    return handlePiAuth(req, res);
  }

  if (fullPath === '/api/advertisements') {
    return handlePublicAdvertisements(req, res);
  }

  if (fullPath === '/api/advertisements/follow-status') {
    return handleAdvertisementFollowStatus(req, res);
  }

  const advertisementDescriptionMatch = fullPath.match(/^\/api\/advertisements\/([^/]+)\/description$/);
  if (advertisementDescriptionMatch) {
    return handlePublicAdvertisementDescription(req, res, decodeURIComponent(advertisementDescriptionMatch[1]));
  }

  if (fullPath === '/api/user/advertisements') {
    return handleUserAdvertisements(req, res);
  }

  if (fullPath === '/api/advertisements/youtube/oauth/status') {
    return handleYoutubeOAuthStatus(req, res);
  }

  if (fullPath === '/api/advertisements/youtube/oauth/start') {
    return handleYoutubeOAuthStart(req, res);
  }

  if (fullPath === '/api/advertisements/youtube/oauth/callback') {
    return handleYoutubeOAuthCallback(req, res);
  }

  if (fullPath === '/api/advertisements/youtube/oauth/disconnect') {
    return handleYoutubeOAuthDisconnect(req, res);
  }

  const youtubeSubscribeMatch = fullPath.match(/^\/api\/advertisements\/([^/]+)\/youtube-subscribe$/);
  if (youtubeSubscribeMatch) {
    return handleYoutubeSubscribe(req, res, decodeURIComponent(youtubeSubscribeMatch[1]));
  }

  const advertisementInteractionMatch = fullPath.match(/^\/api\/advertisements\/([^/]+)\/(view|like)$/);
  if (advertisementInteractionMatch) {
    return handleAdvertisementInteraction(req, res, decodeURIComponent(advertisementInteractionMatch[1]), advertisementInteractionMatch[2] as 'view' | 'like');
  }

  const advertisementFollowMatch = fullPath.match(/^\/api\/advertisements\/([^/]+)\/follow$/);
  if (advertisementFollowMatch) {
    return handleAdvertisementFollow(req, res, decodeURIComponent(advertisementFollowMatch[1]));
  }

  if (fullPath === '/api/admin/advertisements') {
    return handleAdminAdvertisements(req, res);
  }

  const advertisementReviewMatch = fullPath.match(/^\/api\/admin\/advertisements\/([^/]+)$/);
  if (advertisementReviewMatch) {
    return handleAdvertisementReview(req, res, decodeURIComponent(advertisementReviewMatch[1]));
  }
  
  if (fullPath === '/api/payment/quote') {
    return handlePaymentQuote(req, res);
  }

  if (fullPath === '/api/payment/approve') {
    console.log('API Handler: Routing to handlePaymentApprove');
    return handlePaymentApprove(req, res);
  }
  
  if (fullPath === '/api/payment/complete') {
    console.log('API Handler: Routing to handlePaymentComplete');
    return handlePaymentComplete(req, res);
  }
  
  if (fullPath === '/api/payment/incomplete') {
    console.log('API Handler: Routing to handleIncompletePayment');
    return handleIncompletePaymentV2(req, res);
  }

  if (fullPath === '/api/payment/create') {
    console.log('API Handler: Routing to handlePaymentCreate');
    console.log('API Handler: Payment create request received');
    return handlePaymentCreate(req, res);
  }
  
  if (fullPath === '/api/payment/cancel') {
    console.log('API Handler: Routing to handlePaymentCancel');
    return handlePaymentCancel(req, res);
  }

  if (fullPath === '/api/payment/upload-proof') {
    console.log('API Handler: Routing to handlePaymentUploadProof');
    return handlePaymentUploadProof(req, res);
  }
  
  if (fullPath === '/api/user/balance') {
    console.log('API Handler: Routing to handleUserBalance');
    return handleUserBalance(req, res);
  }
  
  if (fullPath === '/api/user/connect-wallet') {
    console.log('API Handler: Routing to handleConnectWallet');
    return handleConnectWallet(req, res);
  }
  
  if (fullPath === '/api/user/refresh-balance') {
    console.log('API Handler: Routing to handleRefreshPiBalance');
    return handleRefreshPiBalance(req, res);
  }

  if (fullPath === '/api/user/subscriptions') {
    console.log('API Handler: Routing to handleUserSubscriptions');
    return handleUserSubscriptions(req, res);
  }

  if (fullPath === '/api/user/staking') {
    console.log('API Handler: Routing to handleUserStaking');
    return handleUserStaking(req, res);
  }
  
  if (fullPath === '/api/profile') {
    console.log('API Handler: Routing to handleProfile');
    return handleProfile(req, res);
  }
  
  if (fullPath === '/api/user/tokens/add') {
    console.log('API Handler: Routing to handleAddUserTokens');
    return handleAddUserTokens(req, res);
  }

  if (fullPath === '/api/token/claim/daily') {
    console.log('API Handler: Routing to handleDailyClaimReward');
    return handleDailyClaimReward(req, res);
  }

  if (fullPath === '/api/token/claim/daily/status') {
    console.log('API Handler: Routing to handleDailyClaimStatus');
    return handleDailyClaimStatus(req, res);
  }

  if (fullPath === '/api/token/balance') {
    console.log('API Handler: Routing to handleTokenBalance');
    return handleTokenBalance(req, res);
  }

  if (fullPath === '/api/token/rewards') {
    console.log('API Handler: Routing to handleTokenRewards');
    return handleTokenRewards(req, res);
  }
  
  if (fullPath === '/api/user/referral/reward') {
    console.log('API Handler: Routing to handleReferralReward');
    return handleReferralReward(req, res);
  }

  if (fullPath === '/api/user/redeem-tokens') {
    console.log('API Handler: Routing to handleRedeemTokens');
    return handleRedeemTokens(req, res);
  }

  if (fullPath === '/api/admin/redemptions') {
    console.log('API Handler: Routing to handleAdminRedemptions');
    return handleAdminRedemptions(req, res);
  }

  if (fullPath.startsWith('/api/admin/redemptions/')) {
    const parts = fullPath.split('/').filter(Boolean);
    const redemptionId = parts[3] || '';
    const action = parts[4] || '';
    if (!redemptionId || !['approve', 'reject'].includes(action)) {
      return res.status(404).json({ message: 'Admin redemption route not found' });
    }
    console.log('API Handler: Routing to handleAdminRedemptionAction');
    return handleAdminRedemptionAction(req, res, redemptionId, action as 'approve' | 'reject');
  }

  if (fullPath === '/api/admin/tournament-claims') {
    console.log('API Handler: Routing to handleAdminTournamentClaims');
    return handleAdminTournamentClaims(req, res);
  }

  if (fullPath.startsWith('/api/admin/tournament-claims/')) {
    const parts = fullPath.split('/').filter(Boolean);
    const claimId = parts[3] || '';
    const action = parts[4] || '';
    if (!claimId || !['approve', 'reject'].includes(action)) {
      return res.status(404).json({ message: 'Admin tournament claim route not found' });
    }
    console.log('API Handler: Routing to handleAdminTournamentClaimAction');
    return handleAdminTournamentClaimAction(req, res, claimId, action as 'approve' | 'reject');
  }

  if (fullPath === '/api/leaderboard') {
    console.log('API Handler: Routing to handleLeaderboard');
    return handleLeaderboard(req, res);
  }

  if (fullPath === '/api/user/ranking') {
    console.log('API Handler: Routing to handleUserRanking');
    return handleUserRanking(req, res);
  }

  if (fullPath === '/api/recent-purchases') {
    console.log('API Handler: Routing to handleRecentPurchases');
    return handleRecentPurchases(req, res);
  }

  if (fullPath === '/api/feedback') {
    console.log('API Handler: Routing to handleFeedback');
    return handleFeedback(req, res);
  }

  if (fullPath === '/api/notifications') {
    console.log('API Handler: Routing to handleNotifications');
    return handleNotifications(req, res);
  }

  if (fullPath.match(/^\/api\/notifications\/[^\/]+\/read$/)) {
    console.log('API Handler: Routing to handleNotificationRead');
    return handleNotificationRead(req, res);
  }

  if (fullPath === '/api/feedback/reply') {
    console.log('API Handler: Routing to handleFeedbackReply');
    return handleFeedbackReply(req, res);
  }

  if (fullPath === '/api/marketing/coupon/validate') {
    console.log('API Handler: Routing to handleMarketingCouponValidate');
    return handleMarketingCouponValidate(req, res);
  }

  if (fullPath === '/api/marketing/track/open') {
    console.log('API Handler: Routing to handleMarketingOpen');
    return handleMarketingOpen(req, res);
  }

  if (fullPath === '/api/marketing/track/click') {
    console.log('API Handler: Routing to handleMarketingClick');
    return handleMarketingClick(req, res);
  }

  // Handle PiNet metadata requests - also handle malformed paths
  if (fullPath === '/api/pinet/meta' || fullPath.startsWith('/api/pinet/meta/')) {
    console.log('API Handler: Routing to handlePiNetMeta for path:', fullPath);
    return handlePiNetMeta(req, res);
  }
  
  // Handle duplicated path requests (common misconfiguration in Pi Developer Portal)
  if (fullPath === '/api/pinet/meta/pinet/meta') {
    console.log('API Handler: Routing duplicated path /api/pinet/meta/pinet/meta to handlePiNetMeta');
    return handlePiNetMeta(req, res);
  }
  
  if (fullPath === '/api/admin/login') {
    console.log('API Handler: Routing to handleAdminLogin');
    return handleAdminLogin(req, res);
  }

  if (fullPath === '/api/admin/analytics') {
    return handleAdminAnalytics(req, res);
  }

  if (fullPath === '/api/admin/users') {
    return handleAdminUsers(req, res);
  }

  if (fullPath === '/api/admin/transactions') {
    return handleAdminTransactions(req, res);
  }

  if (fullPath === '/api/admin/packages') {
    return handleAdminPackages(req, res);
  }

  // ── A2U Payment endpoints (admin only) ──────────────────────────────────
  if (fullPath === '/api/payments/a2u/refund') {
    return handleA2URefund(req, res);
  }
  if (fullPath === '/api/payments/a2u/giveaway') {
    return handleA2UGiveaway(req, res);
  }
  if (fullPath === '/api/payments/a2u/tournament-prize') {
    return handleA2UTournamentPrize(req, res);
  }
  if (fullPath === '/api/payments/a2u/status') {
    const auth = await verifyAdminRequest(req);
    if (!auth.ok) return res.status(401).json({ message: auth.error });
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
  }

  if (fullPath.startsWith('/api/admin/packages/') && req.method === 'PUT') {
    return handleAdminPackageUpdate(req, res);
  }
  
  // Temporary debug endpoint to check transactions
  if (fullPath === '/api/debug/transactions') {
    console.log('API Handler: Routing to handleDebugTransactions');
    return handleDebugTransactions(req, res);
  }

  // Endpoint to check today's purchases
  if (fullPath === '/api/debug/today-purchases') {
    console.log('API Handler: Routing to handleTodayPurchases');
    return handleTodayPurchases(req, res);
  }
  
  // Temporary debug endpoint to check database connectivity and table existence
  if (fullPath === '/api/debug/database') {
    console.log('API Handler: Routing to handleDebugDatabase');
    return handleDebugDatabase(req, res);
  }
  
  // Endpoint to sync transaction statuses with Pi Network
  if (fullPath === '/api/sync-transactions') {
    console.log('API Handler: Routing to handleSyncTransactionStatuses');
    return handleSyncTransactionStatuses(req, res);
  }
  
  // New endpoint to sync transaction statuses using ES module service
  if (fullPath === '/api/sync-transactions-es') {
    console.log('API Handler: Routing to handleSyncTransactionStatusesES');
    return handleSyncTransactionStatusesES(req, res);
  }
  
  // Public analytics endpoint
  if (fullPath === '/api/analytics') {
    console.log('API Handler: Routing to handleAnalytics');
    return handleAnalytics(req, res);
  }
  
  // Default for unmatched endpoints
  console.log('API Handler: Endpoint not found for path:', fullPath);
  return res.status(404).json({ message: 'Endpoint not found' });
}

async function handleNotifications(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });
  
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Missing or invalid token' });

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (err) {
      return res.status(401).json({ error: 'Invalid token signature' });
    }

    const result = await pool.query(
      'SELECT id, user_id AS "userId", title, message, type, status, metadata, read_at AS "readAt", created_at AS "createdAt" FROM app_notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [decoded.userId]
    );

    console.log(`API Handler: Successfully fetched ${result.rows.length} notifications, sending response...`);
    return res.json(result.rows);
  } catch (error: any) {
    console.error('Failed to fetch notifications:', error);
    return res.status(500).json({ error: 'Failed to fetch notifications', details: error.message });
  }
}

async function handleNotificationRead(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });
  
  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Missing or invalid token' });

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (err) {
      return res.status(401).json({ error: 'Invalid token signature' });
    }

    const pathParts = (req.url || '').split('?')[0].split('/');
    const notificationId = pathParts[3];

    if (!notificationId) {
      return res.status(400).json({ error: 'Invalid notification ID' });
    }

    const result = await pool.query(
      'UPDATE app_notifications SET status = $1, read_at = NOW() WHERE id = $2 AND user_id = $3 RETURNING id, user_id AS "userId", title, message, type, status, metadata, read_at AS "readAt", created_at AS "createdAt"',
      ['read', notificationId, decoded.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Notification not found or unauthorized' });
    }

    return res.json(result.rows[0]);
  } catch (error: any) {
    console.error('Failed to mark notification as read:', error);
    return res.status(500).json({ error: 'Failed to mark notification as read', details: error.message });
  }
}


// Handler for Adding User Tokens
async function handleAddUserTokens(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (verifyError: any) {
      console.error('JWT verification error:', verifyError.message);
      return res.status(401).json({ message: 'Invalid token signature. Please log in again.' });
    }
    
    const userId = decoded.userId;

    const { adId } = req.body;

    if (!adId || typeof adId !== 'string' || !adId.trim()) {
      return res.status(400).json({ message: 'Ad verification is required before rewarding tokens.' });
    }

    // Verify the ad status with Pi Platform API before rewarding tokens
    if (adId) {
      console.log('Add User Tokens endpoint: Verifying ad status for adId:', adId);
      
      try {
        // Load Pi Network service dynamically
        const piNetworkModule = await import('../dist/server/services/pi-network.js');
        const piNetworkService = piNetworkModule.piNetworkService;
        
        // Verify the ad status with Pi Platform API
        const ad = await piNetworkService.verifyAdStatus(adId);
        
        if (!ad) {
          console.log('Add User Tokens endpoint: Ad not found or verification failed for adId:', adId);
          return res.status(404).json({ message: 'Ad not found or verification failed.' });
        }

        if (ad.identifier !== adId || ad.type !== 'rewarded') {
          return res.status(403).json({ message: 'Verified Pi ad does not match a rewarded ad request.' });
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
    }

    const tokenAmount = 10;
    await ensureRedemptionTables();
    const client = await pool.connect();
    let updatedTokens = 0;
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(0, hashtext($1))', [`pi-ad-reward-user:${userId}`]);

      const dailyCount = await client.query(
        `SELECT COUNT(*)::int AS count FROM ad_rewards
         WHERE user_id = $1 AND watched_at >= date_trunc('day', now())`,
        [userId]
      );
      if (Number(dailyCount.rows[0]?.count || 0) >= 10) {
        await client.query('ROLLBACK');
        return res.status(429).json({ message: 'Daily rewarded-ad limit reached' });
      }

      await client.query(
        `INSERT INTO ad_rewards (user_id, tokens_awarded, ad_type, ad_provider, watched_at, ip_address, metadata)
         VALUES ($1, $2, 'rewarded', 'pi', now(), $3, jsonb_build_object('piAdId', $4))`,
        [userId, tokenAmount, getClientIpAddress(req), adId]
      );
      updatedTokens = await grantB4uTokens(
        userId,
        tokenAmount,
        'watch_ad',
        `Watch ad reward: ${tokenAmount} ${B4U_TOKEN_NAME}`,
        adId,
        client,
      );
      await client.query('COMMIT');
    } catch (rewardError: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (rewardError?.code === '23505') {
        return res.status(409).json({ message: 'This Pi rewarded ad has already been credited' });
      }
      throw rewardError;
    } finally {
      client.release();
    }

    res.json({ 
      message: `${B4U_TOKEN_NAME} added successfully`,
      tokenName: B4U_TOKEN_NAME,
      tokenSymbol: B4U_TOKEN_SYMBOL,
      tokensAwarded: tokenAmount,
      tokens: updatedTokens,
    });
  } catch (error: any) {
    console.error('Add tokens error:', error);
    // Handle JWT errors specifically
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired. Please log in again.' });
    } else if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
    } else {
      const errorMessage = (error as Error).message || 'Unknown error occurred';
      res.status(500).json({ message: `Failed to add tokens: ${errorMessage}` });
    }
  }
}

// Handler for Daily Login Reward Claim
async function handleDailyClaimReward(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ message: 'Method not allowed' });

  try {
    const authToken = req.headers.authorization?.replace('Bearer ', '');
    if (!authToken || authToken.split('.').length !== 3) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    let decoded: any;
    try {
      decoded = jwt.verify(authToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch {
      return res.status(401).json({ message: 'Invalid token. Please log in again.' });
    }

    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();
    const user = await storage.getUser(decoded.userId);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    // 24-hour cooldown check
    const now = new Date();
    if (user.lastDailyClaimAt) {
      const hoursSince = (now.getTime() - new Date(user.lastDailyClaimAt).getTime()) / (1000 * 60 * 60);
      if (hoursSince < 24) {
        const hoursLeft = Math.ceil(24 - hoursSince);
        const nextClaimAt = new Date(new Date(user.lastDailyClaimAt).getTime() + 24 * 60 * 60 * 1000);
        return res.status(429).json({
          message: `Daily reward already claimed. Come back in ${hoursLeft} hour${hoursLeft !== 1 ? 's' : ''}.`,
          nextClaimAt: nextClaimAt.toISOString(),
          hoursLeft,
        });
      }
    }

    const DAILY_REWARD = 10;

    const updatedTokens = await grantB4uTokens(
      decoded.userId,
      DAILY_REWARD,
      'daily_reward',
      `Daily reward: ${DAILY_REWARD} ${B4U_TOKEN_NAME}`,
    );

    // Update lastDailyClaimAt
    await storage.updateUser(decoded.userId, { lastDailyClaimAt: now } as any);

    const userPiUid = user.piUID || (user as any).pi_uid;
    if (userPiUid) {
      sendPiInAppNotification({
        title: '🎁 Daily Reward Claimed!',
        body: `+${DAILY_REWARD} ${B4U_TOKEN_NAME} added! Come back in 24 hours to collect your next daily bonus.`,
        user_uid: userPiUid,
        subroute: '/dashboard',
      }).catch(() => {});
    }

    return res.json({
      message: `You claimed ${DAILY_REWARD} ${B4U_TOKEN_NAME}!`,
      tokenName: B4U_TOKEN_NAME,
      tokenSymbol: B4U_TOKEN_SYMBOL,
      tokensAwarded: DAILY_REWARD,
      tokens: updatedTokens,
      nextClaimAt: new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString(),
    });
  } catch (error: any) {
    console.error('Daily claim error:', error);
    return res.status(500).json({ message: 'Failed to claim daily reward. Please try again.' });
  }
}

// Handler for Daily Login Reward Status
async function handleDailyClaimStatus(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });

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

    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();
    const user = await storage.getUser(decoded.userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const now = new Date();
    let canClaim = true;
    let hoursLeft = 0;
    let nextClaimAt: string | null = null;

    if (user.lastDailyClaimAt) {
      const hoursSince = (now.getTime() - new Date(user.lastDailyClaimAt).getTime()) / (1000 * 60 * 60);
      if (hoursSince < 24) {
        canClaim = false;
        hoursLeft = Math.ceil(24 - hoursSince);
        nextClaimAt = new Date(new Date(user.lastDailyClaimAt).getTime() + 24 * 60 * 60 * 1000).toISOString();
      }
    }

    return res.json({
      canClaim,
      hoursLeft,
      nextClaimAt,
      lastClaimedAt: user.lastDailyClaimAt ? new Date(user.lastDailyClaimAt).toISOString() : null,
      dailyRewardAmount: 10,
      tokenName: B4U_TOKEN_NAME,
      tokenSymbol: B4U_TOKEN_SYMBOL,
    });
  } catch (error: any) {
    console.error('Daily claim status error:', error);
    return res.status(500).json({ message: 'Failed to fetch claim status.' });
  }
}

// Handler for User Profile
async function handleProfile(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'GET') {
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
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        console.error('JWT verification error:', verifyError.message);
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      
      const userId = decoded.userId;

      // Load storage service dynamically
      const storageModule = await import('../dist/server/storage.js');
      const storage = new storageModule.DatabaseStorage();

      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: 'User not found' });
      }

      // Get user's referral code from the referral_codes table
      let userReferralCode = null;
      try {
        userReferralCode = await storage.getUserReferralCode(user.id);
        console.log('Retrieved referral code for user in profile endpoint:', user.id, userReferralCode);
      } catch (referralError) {
        console.error('Error fetching referral code in profile endpoint:', referralError);
        // Don't fail the profile fetch if we can't get the referral code
      }

      // Owner/admin visibility is keyed only by the verified Pi UID.
      const isAdmin = isOwnerPiUID(user.piUID);

      console.log('🔐 Profile endpoint Admin check — isAdmin:', isAdmin);

      // Return user data with referral code and admin status
      // Add cache control headers to prevent 304 Not Modified responses
      // Ensure fresh profile data is always returned
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.json({
        ...user,
        referralCode: userReferralCode,
        isAdmin,
        piUID: user.piUID
      });
    } catch (error: any) {
      console.error('Profile fetch error:', error);
      // Handle JWT errors specifically
      if (error.name === 'TokenExpiredError') {
        return res.status(401).json({ message: 'Token expired. Please log in again.' });
      } else if (error.name === 'JsonWebTokenError') {
        return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
      } else {
        res.status(500).json({ message: 'Failed to fetch profile' });
      }
    }
  } else if (req.method === 'PUT') {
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
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      } catch (verifyError: any) {
        console.error('JWT verification error:', verifyError.message);
        return res.status(401).json({ message: 'Invalid token signature' });
      }
      
      const userId = decoded.userId;

      const updateData = req.body;
      
      // Load storage service dynamically
      const storageModule = await import('../dist/server/storage.js');
      const storage = new storageModule.DatabaseStorage();

      // Deep-merge metadata so lastTeamRoster and other keys aren't overwritten
      if (updateData.metadata && typeof updateData.metadata === 'object') {
        const currentUser = await storage.getUser(userId);
        if (currentUser?.metadata) {
          updateData.metadata = { ...(currentUser.metadata as any), ...updateData.metadata };
        }
      }

      // Validate required fields
      if (updateData.email && !updateData.email.endsWith('@gmail.com')) {
        return res.status(400).json({ message: 'Email must be a Gmail address' });
      }

      const contactConflict = await validateUniqueProfileContact(userId, updateData.email, updateData.phone);
      if (contactConflict) {
        return res.status(contactConflict.status).json({
          success: false,
          code: contactConflict.code,
          message: contactConflict.message,
        });
      }

      // Check if required fields are provided to set profile as verified
      if (updateData.email && updateData.phone) {
        updateData.isProfileVerified = true;
      }

      const updatedUser = await storage.updateUser(userId, updateData);
      if (!updatedUser) {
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
        } catch (verificationError) {
          console.error('Error updating profile verification status:', verificationError);
        }
      } else if (!shouldMarkAsVerified && updatedUser.isProfileVerified) {
        // In case somehow the profile was verified but now missing required fields
        try {
          const unverifiedUser = await storage.updateUser(userId, { isProfileVerified: false });
          if (unverifiedUser) {
            updatedUser.isProfileVerified = unverifiedUser.isProfileVerified;
          }
        } catch (verificationError) {
          console.error('Error updating profile verification status:', verificationError);
        }
      }

      // Send profile update email notification if user has an email address
      // Modified to send email on any profile update, not just when verified
      if (updatedUser.email) {
        console.log('DEBUG: Sending profile update email to', updatedUser.email);
        try {
          // Load email service dynamically
          const emailModule = await import('../dist/server/services/email.js');
          
          // Fetch the complete user data to ensure all information is included in the email
          const completeUser = await storage.getUser(userId);
          console.log('DEBUG: Fetched complete user data for email:', completeUser ? 'SUCCESS' : 'FAILED');
          
          if (completeUser && completeUser.email) {
            const emailResult = await emailModule.sendProfileUpdateEmail({
              to: completeUser.email,
              username: completeUser.username,
              profileData: completeUser
            });
            
            console.log('DEBUG: Email result:', emailResult); // true/false
            
            if (emailResult) {
              console.log('DEBUG: Profile update email sent successfully to', completeUser.email);
            } else {
              console.log('DEBUG: Profile update email failed to send to', completeUser.email);
            }
          } else {
            console.log('DEBUG: No valid email address found for user, skipping email notification');
          }
        } catch (emailError: any) {
          console.error('ERROR: Email failed', emailError);
        }
      } else {
        console.log('DEBUG: Email not sent - no email address provided');
      }

      res.json(updatedUser);
    } catch (error: any) {
      console.error('Profile update error:', error);
      // Handle JWT errors specifically
      if (error.name === 'TokenExpiredError') {
        return res.status(401).json({ message: 'Token expired. Please log in again.' });
      } else if (error.name === 'JsonWebTokenError') {
        return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
      } else {
        res.status(500).json({ message: 'Profile update failed' });
      }
    }
  } else {
    return res.status(405).json({ message: 'Method not allowed' });
  }
}

async function ensureDefaultPackageCatalog(storage: any) {
  const existingPackages = await storage.getPackages();
  const existingByIdentity = new Map(
    existingPackages.map((pkg: any) => [`${pkg.game}::${pkg.name}`, pkg])
  );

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
    const existingPackage = existingByIdentity.get(`${pkg.game}::${pkg.name}`) as any;
    if (pkg.name === 'PUBG Tournament Entry') {
      if (existingPackage && existingPackage.isActive) {
        await storage.updatePackage(existingPackage.id, { isActive: false });
        console.log('Deactivated PUBG Tournament Entry package in database');
      }
      continue;
    }
    if (!existingPackage) {
      await storage.createPackage(pkg);
      console.log(`Seeded package: ${pkg.name} (${pkg.game})`);
    } else {
      if (pkg.game === 'FACEBOOK' && (!existingPackage.image || existingPackage.image.includes('.avif') || !existingPackage.image.includes('facebooklogo.png'))) {
        await storage.updatePackage(existingPackage.id, { image: pkg.image });
        console.log(`Updated Facebook package image: ${pkg.image}`);
      }
      if (pkg.game === 'PUBG_SUBSCRIPTION' && (!existingPackage.image || existingPackage.image.includes('pubg-weekly-pass') || existingPackage.image.includes('pubg-monthly-pass') || !existingPackage.image.includes('pubgmoblielogob4uesports.webp'))) {
        await storage.updatePackage(existingPackage.id, { image: pkg.image });
        console.log(`Updated PUBG subscription package image: ${pkg.image}`);
      }
      if (!existingPackage.isActive && pkg.isActive) {
        await storage.updatePackage(existingPackage.id, { isActive: true });
        console.log(`Reactivated package: ${pkg.name} (${pkg.game})`);
      }
    }
  }
}

// Handler for Packages
async function handlePackages(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  setShortCacheHeaders(res);

  try {
    console.log('Packages endpoint: Fetching packages with Pi pricing');
    
    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();
    
    let packages = await storage.getActivePackages();
    console.log('Packages endpoint: Found', packages.length, 'active packages');

    if (packages.length === 0) {
      console.log('Packages endpoint: No active packages found; seeding default package catalog');
      await ensureDefaultPackageCatalog(storage);
      packages = await storage.getActivePackages();
      console.log('Packages endpoint: Active packages after seeding', packages.length);
    }
    
    // Load pricing service dynamically
    const pricingModule = await import('../dist/server/services/pricing.js');
    const pricingService = pricingModule.pricingService;
    
    const currentPiPrice = await pricingService.getCurrentPiPrice();

    const packagesWithPiPricing = packages.map((pkg: any) => {
      if (pkg.game === 'PUBG_SUBSCRIPTION') {
        const passPrice = pkg.name?.toLowerCase().includes('monthly') ? 30 : 20;
        return {
          ...pkg,
          image: 'https://b4uesports.com/wp-content/uploads/2025/10/pubgmoblielogob4uesports.webp',
          piPrice: passPrice,
          currentPiPrice,
        };
      }

      // Special case for 0.06 UC package - use fixed Pi value if CoinGecko is not fetching small amounts
      if (pkg.name === '0.06 UC') {
        return {
          ...pkg,
          piPrice: 0.0001, // Fixed Pi value for 0.06 UC package
          currentPiPrice,
        };
      }
      
      // Ensure Facebook package uses the verified PNG logo
      if (pkg.game === 'FACEBOOK' && (!pkg.image || pkg.image.includes('.avif'))) {
        pkg.image = 'https://b4uesports.com/wp-content/uploads/2026/04/facebooklogo.png';
      }

      // Regular calculation for all other packages
      return {
        ...pkg,
        piPrice: pricingService.calculatePiAmount(parseFloat(pkg.usdtValue)),
        currentPiPrice,
      };
    });

    // Exclude any tournament entry packages from the public shop packages endpoint
    const filteredPackages = packagesWithPiPricing.filter((pkg: any) =>
      !pkg.name?.toLowerCase().includes('tournament entry') && pkg.isActive !== false
    );

    console.log('Packages endpoint: Returning', filteredPackages.length, 'packages');
    const limit = req.query.limit !== undefined ? Math.min(50, Math.max(1, Number(req.query.limit) || 20)) : filteredPackages.length;
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const paginatedPackages = filteredPackages.slice((page - 1) * limit, page * limit);
    res.setHeader('X-Total-Count', String(filteredPackages.length));
    res.setHeader('X-Page', String(page));
    res.setHeader('X-Limit', String(limit));
    res.json(paginatedPackages);
  } catch (error) {
    console.error('Packages fetch error:', error);
    // Return empty array instead of error to prevent UI issues
    res.json([]);
  }
}

// Handler for User Subscriptions - returns active subscriptions with dates
async function handleUserSubscriptions(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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

    const client = await pool.connect();
    try {
      // Ensure pi_subscriptions table and indices exist
      await client.query(`
        CREATE TABLE IF NOT EXISTS pi_subscriptions (
          id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id varchar NOT NULL,
          package_id varchar,
          sub_id text NOT NULL UNIQUE,
          auto_renew boolean NOT NULL DEFAULT false,
          status text NOT NULL DEFAULT 'active',
          expires_at timestamp NOT NULL,
          last_processed_at timestamp,
          user_name text,
          user_email text,
          user_phone text,
          user_game_ign text,
          user_game_uid text,
          user_team_name text,
          subscription_type text,
          subscription_name text,
          subscription_duration text,
          amount_pi numeric(18,8),
          created_at timestamp DEFAULT NOW(),
          updated_at timestamp DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_pi_subscriptions_user ON pi_subscriptions(user_id);
      `).catch(() => {});

      // Automatically mark expired subscriptions as 'expired'
      await client.query(`
        UPDATE pi_subscriptions
        SET status = 'expired', updated_at = NOW()
        WHERE status = 'active' AND expires_at <= NOW()
      `).catch(() => {});

      // Auto-sync any completed subscription transactions from app_transactions
      await client.query(`
        INSERT INTO pi_subscriptions (
          user_id, package_id, sub_id, auto_renew, status,
          expires_at, last_processed_at,
          subscription_type, subscription_name, subscription_duration,
          amount_pi, created_at, updated_at
        )
        SELECT
          t.user_id,
          t.package_id,
          t.payment_id,
          false,
          CASE 
            WHEN t.created_at + (CASE WHEN lower(COALESCE(t.metadata->>'subscriptionType', t.metadata->'subscriptionDetails'->>'subscriptionType', 'weekly')) = 'monthly' THEN INTERVAL '30 days' ELSE INTERVAL '7 days' END) > NOW()
            THEN 'active'
            ELSE 'expired'
          END,
          t.created_at + (CASE WHEN lower(COALESCE(t.metadata->>'subscriptionType', t.metadata->'subscriptionDetails'->>'subscriptionType', 'weekly')) = 'monthly' THEN INTERVAL '30 days' ELSE INTERVAL '7 days' END),
          t.created_at,
          COALESCE(t.metadata->>'subscriptionType', t.metadata->'subscriptionDetails'->>'subscriptionType', 'weekly'),
          COALESCE(t.metadata->>'subscriptionName', t.metadata->'subscriptionDetails'->>'subscriptionName', 'PUBG Tournament Pass'),
          COALESCE(t.metadata->>'subscriptionDuration', CASE WHEN lower(COALESCE(t.metadata->>'subscriptionType', '')) = 'monthly' THEN '30 Days' ELSE '7 Days' END),
          t.pi_amount,
          t.created_at,
          NOW()
        FROM app_transactions t
        WHERE t.user_id = $1
          AND (t.payment_type = 'SUBSCRIPTION' OR t.metadata->>'type' = 'subscription')
          AND t.status IN ('completed', 'approved')
        ON CONFLICT (sub_id) DO UPDATE SET
          expires_at = EXCLUDED.expires_at,
          status = CASE WHEN EXCLUDED.expires_at > NOW() THEN 'active' ELSE 'expired' END,
          updated_at = NOW()
      `, [userId]).catch(() => {});

      // Get all subscriptions for this user, with active ones first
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
}

// Handler for Ecosystem Directory Staking Status (September 2026 Developer Capability)
async function handleUserStaking(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    let decoded: any;
    try {
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({ message: 'Invalid token' });
    }

    const piUID = decoded?.piUID;
    if (!piUID) {
      return res.status(400).json({ message: 'Pi UID not found in session' });
    }

    let effectiveStake = 0;
    let baseStake = 0;
    let boostMultiplier = 1.0;
    let stakedAt: string | null = null;

    try {
      const piRes = await axios.get(`https://api.minepi.com/v2/staking/app/users/${piUID}`, {
        headers: { 'Authorization': `Key ${PI_SERVER_API_KEY}` },
        timeout: 5000,
      });
      if (piRes.data) {
        effectiveStake = piRes.data.effective_stake || 0;
        baseStake = piRes.data.base_stake || 0;
        boostMultiplier = piRes.data.boost_multiplier || 1.0;
        stakedAt = piRes.data.staked_at || null;
      }
    } catch {
      // User not staked or app awaiting whitelisting
    }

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

    return res.status(200).json({
      success: true,
      isStaker: effectiveStake > 0,
      effectiveStake,
      baseStake,
      boostMultiplier,
      stakedAt,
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
    return res.status(500).json({ message: 'Failed to fetch staking status', error: error.message });
  }
}

// Handler for User Balance
async function handleUserBalance(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (verifyError: any) {
      console.error('JWT verification error:', verifyError.message);
      return res.status(401).json({ message: 'Invalid token signature' });
    }
    
    const userId = decoded.userId;

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();

    // Get user to fetch wallet address
    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Check if user has a wallet address; if not, attempt auto-resolution from completed purchases
    if (!user.walletAddress) {
      try {
        const client = await pool.connect();
        try {
          const txRes = await client.query(
            "SELECT txid, payment_id FROM app_transactions WHERE user_id = $1 AND status = 'completed' AND txid IS NOT NULL AND txid NOT LIKE 'manual_%' ORDER BY created_at DESC LIMIT 1",
            [userId]
          );
          if (txRes.rows.length > 0 && txRes.rows[0].txid) {
            const resolvedWallet = await extractWalletAddressFromStellarTx(txRes.rows[0].txid);
            if (resolvedWallet) {
              const dupCheck = await client.query(
                "SELECT id FROM app_users WHERE wallet_address = $1 AND wallet_address IS NOT NULL AND TRIM(wallet_address) != '' AND id <> $2 LIMIT 1",
                [resolvedWallet, userId]
              );
              const decision = evaluateWalletBinding({
                incomingWalletAddress: resolvedWallet,
                currentWalletAddress: user.walletAddress,
                duplicateOwnerUserId: dupCheck.rows[0]?.id,
                authenticatedUserId: userId,
                isAdminUser: isOwnerPiUID(user.piUID),
                allowWalletUpdate: true,
              });
              if (decision.allowed) {
                await client.query(
                  "UPDATE app_users SET wallet_address = $1, wallet_verified_at = NOW(), wallet_verified_txid = $2, wallet_verified_payment_id = $3, updated_at = NOW() WHERE id = $4",
                  [resolvedWallet, txRes.rows[0].txid, txRes.rows[0].payment_id, userId]
                );
                user.walletAddress = resolvedWallet;
                console.log('handleUserBalance: Auto-resolved and bound wallet for user:', userId, resolvedWallet);
              }
            }
          }
        } finally {
          client.release();
        }
      } catch (autoErr: any) {
        console.warn('handleUserBalance: Auto-resolve error:', autoErr?.message || autoErr);
      }
    }

    if (!user.walletAddress) {
      return res.status(404).json({ 
        message: 'No wallet address found. Please complete a transaction first to connect your wallet.',
        balance: null
      });
    }

    // Fetch native Pi balance from Stellar Horizon API
    let piBalance = '0';
    try {
      const balanceResponse = await fetch(`https://api.mainnet.minepi.com/accounts/${user.walletAddress}`, {
        headers: { 'Accept': 'application/json' }
      });
      if (balanceResponse.ok) {
        const accountData = await balanceResponse.json() as any;
        const nativeBalance = accountData.balances?.find((b: any) => b.asset_type === 'native');
        if (nativeBalance) {
          piBalance = nativeBalance.balance;
        }
      }
    } catch (balanceErr: any) {
      console.error('Balance fetch error:', balanceErr.message);
    }
    
    // Update user's Pi balance in the database
    const updatedUser = await storage.updateUser(userId, { piBalance });
    
    if (!updatedUser) {
      return res.status(500).json({ 
        message: 'Failed to update user Pi balance.',
        balance: null
      });
    }

    res.json({ 
      message: 'Pi balance fetched and updated successfully',
      balance: parseFloat(piBalance),
      walletAddress: user.walletAddress
    });
  } catch (error) {
    console.error('Fetch balance error:', error);
    res.status(500).json({ 
      message: 'Failed to fetch Pi balance',
      balance: null
    });
  }
}

// Handler for Pi Network Authentication
async function handlePiAuth(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    const { accessToken, referralCode } = req.body;
    if (!accessToken) {
      return res.status(400).json({ message: 'Access token required' });
    }

    // Load Pi Network service dynamically
    const piNetworkModule = await import('../dist/server/services/pi-network.js');
    const piNetworkService = piNetworkModule.piNetworkService;

    // Log the authentication attempt
    console.log('Pi authentication attempt with access token:', accessToken ? 'PROVIDED' : 'MISSING');
    
    const piUser = await piNetworkService.verifyAccessToken(accessToken);
    if (!piUser) {
      console.log('Pi Network token verification failed');
      return res.status(401).json({ message: 'Invalid Pi Network token' });
    }

    console.log('Pi Network user verified');
    
    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();
    
    // Check if user exists, if not create new user
    let user = await storage.getUserByPiUID(piUser.uid);
    console.log('User lookup result:', user ? 'FOUND' : 'NOT FOUND');
    
    if (!user) {
      console.log('Creating new user for verified Pi account');
      // Create minimal user profile with real Pi Network data
      let validReferralCode: string | undefined;
      if (referralCode) {
        const referrer = await storage.getUserByReferralCode(referralCode);
        if (referrer) {
          validReferralCode = referralCode;
        } else {
          console.warn('Invalid referral code provided during signup:', referralCode);
        }
      }

      const newUser = {
        piUID: piUser.uid,
        username: piUser.username, // Use real Pi Network username
        email: '',
        phone: '',
        country: 'Bhutan',
        language: 'en',
        walletAddress: '', // Will be updated after first purchase via from_address
        // Add referral information only when the code is valid
        referredBy: validReferralCode
      };
      
      try {
        user = await storage.createUser(newUser);
        console.log('New user created:', user.id);
        
        // If the user was referred, reward both users and record the referral
        if (validReferralCode && user.id) {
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
      // Update username if it has changed
      if (user.username !== piUser.username) {
        try {
          const updatedUser = await storage.updateUser(user.id, { username: piUser.username });
          if (updatedUser) {
            user = updatedUser;
            console.log('User username updated:', user.id, piUser.username);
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
      if (user && !user.walletAddress) {
        const walletAddr = await piNetworkService.getUserWalletAddress(accessToken);
        if (walletAddr) {
          console.log('Auto-linking verified Pi wallet address from authentication');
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

    const SUPER_ADMIN_SECRET = (process.env.SUPER_ADMIN_SECRET || '').trim();

    // Use piUser.uid from Pi Network directly; admin ownership is keyed by Pi UID.
    const isAdmin = isOwnerPiUID(piUser.uid);

    console.log('🔐 Admin check — isAdmin:', isAdmin);
    console.log('🔐 Admin check — SUPER_ADMIN_SECRET configured:', !!SUPER_ADMIN_SECRET);

    // Generate JWT token for session with real user data
    const token = jwt.sign(
      { userId: user.id, piUID: piUser.uid, username: piUser.username, walletAddress: user.walletAddress || '', isAdmin },
      JWT_SECRET,
      { expiresIn: '7d', algorithm: 'HS256' }
    );

    // Get user's referral code from the referral_codes table
    let userReferralCode = null;
    try {
      // Load storage service dynamically
      const storageModule = await import('../dist/server/storage.js');
      const storage = new storageModule.DatabaseStorage();
      userReferralCode = await storage.getUserReferralCode(user.id);
      console.log('Retrieved referral code for user:', user.id, userReferralCode);
    } catch (referralError) {
      console.error('Error fetching referral code:', referralError);
      // Don't fail the authentication if we can't get the referral code
    }

    res.json({
      user: {
        id: user.id,
        username: piUser.username,
        email: user.email,
        phone: user.phone,
        country: user.country,
        language: user.language,
        gameAccounts: user.gameAccounts,
        walletAddress: user.walletAddress,
        referralCode: userReferralCode,
        totalSpent: user.totalSpent || 0,
        piUID: piUser.uid,
        isAdmin,
      },
      token,
    });
  } catch (error) {
    console.error('Pi authentication error:', error);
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
}

// Async function to load the pricing service dynamically
async function loadPricingService() {
  try {
    const pricingModule = await import('../dist/server/services/pricing.js');
    return pricingModule.pricingService;
  } catch (error) {
    console.error('Failed to load pricing service:', error);
    // Return a fallback pricing service
    return {
      getCurrentPiPrice: async () => 0.21,
      getLastPrice: () => ({ price: 0.21, lastUpdated: new Date() })
    };
  }
}

// Handler for transactions endpoint
async function handleTransactions(req: VercelRequest, res: VercelResponse) {
  try {
    if (req.method !== 'GET') {
      return res.status(405).json({ message: 'Method not allowed' });
    }

    console.log('Transactions endpoint: Fetching user transactions');
    
    // Extract token from authorization header
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    // Validate JWT format
    if (token.split('.').length !== 3) {
      return res.status(401).json({ message: 'Invalid token format' });
    }

    // Verify token
    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (verifyError: any) {
      console.error('JWT verification error:', verifyError.message);
      // Handle different types of JWT errors
      if (verifyError.name === 'TokenExpiredError') {
        return res.status(401).json({ message: 'Token expired. Please log in again.' });
      } else if (verifyError.name === 'JsonWebTokenError') {
        return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
      } else {
        return res.status(401).json({ message: 'Invalid token signature. Please log in again.' });
      }
    }
    
    const userId = decoded?.userId;
    if (!userId || typeof userId !== 'string') {
      console.error('Transactions endpoint: Missing or invalid userId in token', { decoded });
      return res.status(401).json({ message: 'Invalid authentication token' });
    }

    const status = String(req.query.status || '').toLowerCase();
    const sortParam = String(req.query.sort || 'date').toLowerCase();
    const sort = sortParam === 'amount' ? 'amount' : 'date';
    const filterStatus = status === 'all' ? 'all' : status || undefined;
    const requestedUserId = String(req.query.userId || '').trim();
    const isAdmin = Boolean(decoded?.isAdmin);
    const walletAccess = (await import('../server/wallet-access.js')).enforceWalletTransactionAccess({
      currentUserId: userId,
      requestedUserId,
      isAdmin,
    });
    if (!walletAccess.allowed) {
      console.warn('Transactions endpoint: wallet access denied', { requestedUserId, userId, reason: walletAccess.reason });
      return res.status(403).json({ message: walletAccess.reason || 'Forbidden: transaction history is scoped to the authenticated user' });
    }

    // Reuse the shared app pool instead of loading a second dist-based storage instance.
    // Importing from dist creates a duplicate DB pool in serverless environments and exhausts
    // the connection limit, which caused the EMAXCONNSESSION error on /api/transactions.
    const { DatabaseStorage } = await import('../server/storage.js');
    const storage = new DatabaseStorage();
    
    // Get user transactions, supporting completed and approved status filters
    const transactions = await storage.getUserTransactions(userId, filterStatus, sort);
    
    console.log('Transactions endpoint: Returning', transactions.length, 'transactions');
    return res.status(200).json(transactions);
  } catch (error: any) {
    console.error('Transactions fetch error:', error);
    // Handle JWT errors specifically
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired. Please log in again.' });
    } else if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
    } else if (isDatabaseConnectivityError(error)) {
      return res.status(503).json({ message: 'Database connection unavailable. Please try again shortly.' });
    } else {
      return res.status(500).json({ message: 'Failed to fetch transactions' });
    }
  }
}

// Handler for Pi price endpoint
async function handlePiPrice(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  // Edge & CDN caching: allow Vercel Edge Network to cache Pi price for 60 seconds
  res.setHeader('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=300');

  try {
    console.log('Pi Price endpoint: Fetching current price');
    
    // Load the pricing service dynamically
    const service = await loadPricingService();
    
    // Use the pricing service to get the current Pi price
    const price = await service.getCurrentPiPrice();
    const lastPrice = service.getLastPrice();
    
    const response = {
      price,
      lastUpdated: lastPrice?.lastUpdated || new Date(),
    };
    
    console.log('Pi Price endpoint: Returning price', response);
    return res.status(200).json(response);
  } catch (error: any) {
    console.warn('Pi price fetch error, returning fallback price:', error?.message || error);
    // Return resilient fallback price with 200 so frontend never triggers retry storm
    return res.status(200).json({
      price: 0.21,
      lastUpdated: new Date(),
      fallback: true
    });
  }
}

// Handler for Connect Wallet
async function handleConnectWallet(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (verifyError: any) {
      console.error('JWT verification error:', verifyError.message);
      return res.status(401).json({ message: 'Invalid token signature' });
    }
    
    const userId = decoded.userId;

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();

    const currentUser = await storage.getUser(userId);
    if (!currentUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    // If user already has a verified wallet address connected, return it immediately
    if (currentUser.walletAddress && currentUser.walletAddress.trim().length > 0) {
      const connectedWallet = currentUser.walletAddress.trim();
      console.log(`Connect Wallet: User ${userId} already has connected wallet: ${connectedWallet}`);
      let piBalance = currentUser.piBalance || '0';
      try {
        const balanceResponse = await fetch(`https://api.mainnet.minepi.com/accounts/${connectedWallet}`, {
          headers: { 'Accept': 'application/json' }
        });
        if (balanceResponse.ok) {
          const accountData = await balanceResponse.json() as any;
          const nativeBalance = accountData.balances?.find((b: any) => b.asset_type === 'native');
          if (nativeBalance && nativeBalance.balance) {
            piBalance = nativeBalance.balance;
            await storage.updateUser(userId, { piBalance });
          }
        }
      } catch (balanceErr: any) {
        console.warn('Connect Wallet: Could not refresh balance for existing wallet:', balanceErr?.message);
      }

      return res.status(200).json({
        message: 'Wallet address connected successfully',
        walletAddress: connectedWallet,
        piBalance: parseFloat(piBalance || '0'),
        alreadyConnected: true
      });
    }

    // Get user's recent transactions to extract wallet address (newest first)
    const userTransactions = await storage.getUserTransactions(userId);
    const completedTransactions = (userTransactions || [])
      .filter((tx: any) => ['completed', 'approved'].includes(String(tx.status || '').toLowerCase()))
      .sort((a: any, b: any) => new Date(b.createdAt || b.created_at || 0).getTime() - new Date(a.createdAt || a.created_at || 0).getTime());
    const hasCompletedPurchase = completedTransactions.length > 0;
    let walletAddress = '';

    if (hasCompletedPurchase) {
      for (const transaction of completedTransactions) {
        if (!transaction.txid || transaction.txid.length <= 10) {
          continue;
        }

        const extracted = await extractWalletAddressFromStellarTx(transaction.txid);
        if (extracted && !isAdminWalletAddress(extracted)) {
          walletAddress = extracted;
          console.log('Connect Wallet: Wallet extracted from verified transaction');
          break;
        }
      }
    }

    if (!walletAddress && hasCompletedPurchase) {
      for (const transaction of completedTransactions) {
        const paymentId = (transaction as any).paymentId || (transaction as any).payment_id;
        if (!paymentId) continue;

        const extracted = await extractWalletAddressFromPiPaymentDetails(paymentId);
        if (extracted && !isAdminWalletAddress(extracted)) {
          walletAddress = extracted;
          console.log('Connect Wallet: Wallet extracted from Pi payment details');
          break;
        }
      }
    }

    if (!hasCompletedPurchase) {
      return res.status(404).json({ message: 'No wallet address found. You must complete at least one purchase before you can connect your wallet. After making a purchase, your wallet address will be automatically extracted from the blockchain transaction.' });
    }

    if (!walletAddress) {
      return res.status(404).json({ message: 'No wallet address found. You must complete at least one purchase before you can connect your wallet. After making a purchase, your wallet address will be automatically extracted from the blockchain transaction.' });
    }

    // Fetch only the native Pi balance from Stellar Horizon
    let piBalance = '0';
    try {
      const balanceResponse = await fetch(`https://api.mainnet.minepi.com/accounts/${walletAddress}`, {
        headers: { 'Accept': 'application/json' }
      });
      if (balanceResponse.ok) {
        const accountData = await balanceResponse.json() as any;
        const nativeBalance = accountData.balances?.find((b: any) => b.asset_type === 'native');
        if (nativeBalance) {
          piBalance = nativeBalance.balance;
        }
      }
    } catch (balanceErr: any) {
      console.error('Connect Wallet: Failed to fetch balance from Stellar Horizon:', balanceErr.message);
    }

    // Only check for wallet duplicates if the wallet address is valid and non-empty
    let duplicateOwnerUserId: string | undefined;
    if (walletAddress && walletAddress.trim().length > 0) {
      const duplicateOwnerResult = await pool.query(
        'SELECT id, username FROM app_users WHERE wallet_address = $1 AND wallet_address IS NOT NULL AND TRIM(wallet_address) != \'\' AND id <> $2 LIMIT 1',
        [walletAddress, userId]
      );
      duplicateOwnerUserId = duplicateOwnerResult.rows[0]?.id;
    }
    
    const decision = evaluateWalletBinding({
      incomingWalletAddress: walletAddress,
      currentWalletAddress: currentUser.walletAddress,
      duplicateOwnerUserId,
      authenticatedUserId: userId,
      isAdminUser: currentUser && isOwnerPiUID(currentUser.piUID),
      allowWalletUpdate: true,
    });
    if (!decision.allowed) {
      console.warn('Connect Wallet: Rejected wallet binding', {
        userId,
        incomingWalletAddress: walletAddress,
        reason: decision.reason,
      });
      return res.status(409).json({ message: decision.reason || 'Wallet binding rejected.' });
    }

    // Update user's wallet address and Pi balance
    const updatedUser = await storage.updateUser(userId, { walletAddress, piBalance });
    if (!updatedUser) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Ensure response is sent as valid JSON
    if (!res.headersSent) {
      res.json({ 
        message: 'Wallet address connected successfully',
        walletAddress: updatedUser.walletAddress,
        piBalance: parseFloat(piBalance)
      });
    }
  } catch (error: any) {
    console.error('Connect wallet error:', error);
    // Handle JWT errors specifically
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired. Please log in again.' });
    } else if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
    } else {
      // Ensure we always return valid JSON
      if (!res.headersSent) {
        res.status(500).json({ message: 'Failed to connect wallet: ' + (error instanceof Error ? error.message : 'Unknown error') });
      }
    }
  }
}

// Handler for Referral Reward
async function handleReferralReward(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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
      decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch (verifyError: any) {
      console.error('JWT verification error:', verifyError.message);
      return res.status(401).json({ message: 'Invalid token signature' });
    }
    
    const userId = decoded.userId;

    const { referralCode } = req.body;
    if (!referralCode) {
      return res.status(400).json({ message: 'Referral code required' });
    }

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();

    // Validate referral code
    const referrer = await storage.getUserByReferralCode(referralCode);
    if (!referrer) {
      return res.status(404).json({ message: 'Invalid referral code' });
    }

    // Prevent self-referral
    if (referrer.id === userId) {
      return res.status(400).json({ message: 'You cannot use your own referral code' });
    }

    // Check if this user already used a code
    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    if (user.referredBy) {
      return res.status(400).json({ message: 'Referral already used' });
    }

    // Update user with referral code
    const updatedUser = await storage.updateUser(userId, { referredBy: referralCode });
    if (!updatedUser) {
      return res.status(500).json({ message: 'Failed to update user with referral code' });
    }

    // Reward both users and record the referral
    await storage.rewardReferrer(userId);

    res.json({ 
      message: `Referral processed successfully. Both accounts earned ${B4U_TOKEN_NAME}.`,
      tokenName: B4U_TOKEN_NAME,
      tokenSymbol: B4U_TOKEN_SYMBOL,
      tokensAwarded: 25
    });
  } catch (error: any) {
    console.error('Referral reward error:', error);
    // Handle JWT errors specifically
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ message: 'Token expired. Please log in again.' });
    } else if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Invalid token format. Please log in again.' });
    } else {
      res.status(500).json({ message: 'Failed to process referral reward' });
    }
  }
}

// Handler for Redeem Tokens
async function handleRedeemTokens(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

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
      return res.status(401).json({ message: 'Invalid token signature' });
    }

    const userId = decoded.userId;
    const tokensToRedeem = Number(req.body.tokensToRedeem ?? req.body.amount);

    console.log('Token redemption request:', { userId, tokensToRedeem });

    // Validate input
    if (!Number.isFinite(tokensToRedeem) || tokensToRedeem < 1000) {
      return res.status(400).json({
        message: 'Minimum 1000 tokens required for redemption (0.1 Pi)'
      });
    }

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();

    // Get user data
    const user = await storage.getUser(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Check eligibility: minimum 10 Pi in purchases
    const totalSpent = user.totalSpent ? parseFloat(user.totalSpent.toString()) : 0;
    if (totalSpent < 10) {
      return res.status(403).json({
        message: 'You must complete a minimum purchase of 10 Pi to qualify for token redemption'
      });
    }

    // Pi UID is the verified identity from Pi authentication and the payout target for official A2U flow.
    if (!user.piUID) {
      return res.status(403).json({
        message: 'Please log in with Pi Network again so your verified Pi UID can be used for redemption'
      });
    }

    // Check if user has enough tokens
    if ((user.tokens || 0) < tokensToRedeem) {
      return res.status(400).json({
        message: 'Insufficient tokens'
      });
    }

    // B4UT is an in-app reward token, not Pi. Redemption burns B4UT and queues real Pi payout from treasury.
    const piAmount = tokensToRedeem / B4U_TO_PI_RATE;

    await ensureRedemptionTables();

    // Deduct tokens from user
    await storage.addUserTokens(userId, -tokensToRedeem);

    // Re-fetch user to get the most up-to-date wallet address snapshot before storing
    const freshUser = await storage.getUser(userId);

    // Create a real pending redemption request for the admin payout panel
    const redemptionResult = await pool.query(
      `INSERT INTO redemption_requests (
        id, user_id, b4ut_amount, pi_amount, status, pi_uid, wallet_address, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'pending', $5, $6, now(), now())
      RETURNING id`,
      [randomUUID(), userId, tokensToRedeem, piAmount, user.piUID, freshUser?.walletAddress || user.walletAddress || null],
    );
    const redemptionId = redemptionResult.rows[0].id;

    await pool.query(
      `INSERT INTO token_transactions (id, user_id, amount, type, description, reference_id, created_at)
       VALUES ($1, $2, $3, 'redemption', $4, $5, now())`,
      [
        randomUUID(),
        userId,
        -tokensToRedeem,
        `Burned ${tokensToRedeem} ${B4U_TOKEN_SYMBOL} for ${piAmount} Pi treasury payout`,
        redemptionId,
      ],
    );

    // Send confirmation emails
    const emailModule = await import('../dist/server/services/email.js');
    if (typeof (emailModule as any).sendRedemptionConfirmationEmails === 'function') {
      await (emailModule as any).sendRedemptionConfirmationEmails(user, tokensToRedeem, piAmount, user.walletAddress || user.piUID);
    }

    // Fetch updated user data
    const updatedUser = await storage.getUser(userId);

    console.log('Token redemption success:', {
      userId,
      piUID: user.piUID,
      tokensRedeemed: tokensToRedeem,
      piAmount,
      newBalance: updatedUser?.tokens
    });

    res.json({
      success: true,
      user: updatedUser,
      tokenName: B4U_TOKEN_NAME,
      tokenSymbol: B4U_TOKEN_SYMBOL,
      tokensRedeemed: tokensToRedeem,
      piAmount: piAmount,
      redemptionId,
      conversion: {
        burned: true,
        treasuryPayoutStatus: 'pending',
        message: `${B4U_TOKEN_SYMBOL} is not real Pi. Your app tokens were burned and a real Pi payout request was created for the B4U Mainnet App Wallet.`,
      },
    });
  } catch (error: any) {
    console.error('Token redemption error:', error);
    res.status(500).json({
      message: 'Failed to process token redemption',
      error: (error as Error).message
    });
  }
}

// Handler for Payment Creation
async function handlePaymentQuote(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    const { userId } = getAuthenticatedClaims(req);
    const { packageId, couponCode, tournamentId, subscriptionType, quantity: rawQuantity } = req.body || {};
    const paymentType = normalizePaymentType(req.body?.paymentType);
    const quantity = Math.max(1, parseInt(String(rawQuantity || 1), 10) || 1);
    const supportedTypes = ['TOKEN_PURCHASE', 'SUBSCRIPTION', 'TOURNAMENT_ENTRY', 'AD_PROMOTION'];
    if (!supportedTypes.includes(paymentType)) {
      return res.status(400).json({ message: 'Unsupported payment type' });
    }

    const pricingModule = await import('../dist/server/services/pricing.js');
    const currentPiPrice = await pricingModule.pricingService.getCurrentPiPrice();
    if (!Number.isFinite(currentPiPrice) || currentPiPrice <= 0) {
      return res.status(503).json({ message: 'Pi conversion rate is unavailable' });
    }

    let resolvedPackageId: string | null = null;
    let resolvedTournamentId: string | null = null;
    let resolvedCouponCode: string | null = null;
    let resolvedCouponId: string | null = null;
    let resolvedSubscriptionType: string | null = null;
    let usdAmount: number;
    let piAmount = Number.NaN;

    if (paymentType === 'AD_PROMOTION') {
      if (!userId) return res.status(401).json({ message: 'Authentication required' });
      const userResult = await pool.query(
        'SELECT is_profile_verified FROM app_users WHERE id = $1 LIMIT 1',
        [userId]
      );
      if (!userResult.rows[0]) return res.status(401).json({ message: 'User session is invalid' });
      if (!userResult.rows[0].is_profile_verified) {
        return res.status(403).json({ message: 'Complete and verify your profile before submitting promotions' });
      }
      piAmount = 2;
      usdAmount = Number((piAmount * currentPiPrice).toFixed(4));
    } else if (paymentType === 'TOKEN_PURCHASE' || paymentType === 'SUBSCRIPTION') {
      if (!packageId) return res.status(400).json({ message: 'Package ID required' });
      const packageResult = await pool.query(
        'SELECT id, name, game, usdt_value FROM app_packages WHERE id = $1 AND is_active = true LIMIT 1',
        [packageId]
      );
      if (packageResult.rows.length === 0) {
        return res.status(404).json({ message: 'Package is unavailable' });
      }

      const product = packageResult.rows[0];
      const listedUsdAmount = Number(product.usdt_value);
      if (!Number.isFinite(listedUsdAmount) || listedUsdAmount <= 0) {
        return res.status(400).json({ message: 'Package price is invalid' });
      }
      resolvedPackageId = String(product.id);
      const activeQuantity = paymentType === 'SUBSCRIPTION' ? 1 : quantity;

      if (paymentType === 'SUBSCRIPTION') {
        const normalizedType = String(subscriptionType || '').toLowerCase();
        if (product.game !== 'PUBG_SUBSCRIPTION' || !['weekly', 'monthly'].includes(normalizedType)) {
          return res.status(400).json({ message: 'Subscription package or duration is invalid' });
        }
        if (!String(product.name).toLowerCase().includes(normalizedType)) {
          return res.status(400).json({ message: 'Subscription package does not match the selected duration' });
        }
        if (userId) {
          const activeSubCheck = await pool.query(
            `SELECT id FROM pi_subscriptions 
             WHERE user_id = $1 AND status = 'active' AND expires_at > NOW() LIMIT 1`,
            [userId]
          );
          if (activeSubCheck.rows.length > 0) {
            return res.status(400).json({
              message: 'You already have an active PUBG tournament subscription. Duplicate subscriptions are not allowed until your current pass expires.'
            });
          }
        }
        resolvedSubscriptionType = normalizedType;
        usdAmount = listedUsdAmount;
      } else if (couponCode) {
        const coupon = await validateCouponForUser(userId, String(couponCode), resolvedPackageId);
        usdAmount = Number((coupon.discountedUsdAmount * activeQuantity).toFixed(4));
        piAmount = Number((coupon.discountedPiAmount * activeQuantity).toFixed(8));
        resolvedCouponCode = coupon.code;
        resolvedCouponId = coupon.couponId;
      } else {
        usdAmount = Number((listedUsdAmount * activeQuantity).toFixed(4));
      }

      if (!Number.isFinite(piAmount)) {
        piAmount = product.name === '0.06 UC'
          ? (0.0001 * activeQuantity)
          : Number((usdAmount / currentPiPrice).toFixed(8));
      }
    } else {
      if (!tournamentId) return res.status(400).json({ message: 'Tournament ID required' });
      await ensureTournamentTables();
      const tournamentResult = await pool.query(
        'SELECT id, registration_fee_pi FROM tournaments WHERE id = $1 LIMIT 1',
        [tournamentId]
      );
      if (tournamentResult.rows.length === 0) {
        return res.status(404).json({ message: 'Tournament not found' });
      }
      resolvedTournamentId = String(tournamentResult.rows[0].id);
      piAmount = Number(tournamentResult.rows[0].registration_fee_pi);
      if (!Number.isFinite(piAmount) || piAmount <= 0) {
        return res.status(400).json({ message: 'Tournament entry fee is invalid' });
      }
      usdAmount = Number((piAmount * currentPiPrice).toFixed(4));
    }

    await ensurePaymentQuoteTables();
    const quoteId = randomUUID();
    await pool.query(`DELETE FROM payment_quotes WHERE status IN ('reserved', 'pending') AND expires_at <= NOW()`);
    try {
      await pool.query(
        `INSERT INTO payment_quotes (id, user_id, coupon_id, expires_at)
         VALUES ($1, $2, $3, NOW() + interval '15 minutes')`,
        [quoteId, userId, resolvedCouponId]
      );
    } catch (quoteError: any) {
      if (quoteError?.code === '23505') {
        return res.status(409).json({ message: 'This coupon already has an active checkout' });
      }
      throw quoteError;
    }

    const quoteToken = jwt.sign({
      purpose: 'pi-payment-quote',
      quoteId,
      userId,
      paymentType,
      packageId: resolvedPackageId,
      tournamentId: resolvedTournamentId,
      couponCode: resolvedCouponCode,
      couponId: resolvedCouponId,
      subscriptionType: resolvedSubscriptionType,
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
    if (error instanceof MarketingCouponError) {
      return res.status(400).json({ message: error.message, code: error.code });
    }
    if (error?.name === 'TokenExpiredError' || error?.name === 'JsonWebTokenError') {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    console.error('Payment quote error:', error?.message || error);
    return res.status(500).json({ message: 'Unable to create payment quote' });
  }
}

let paymentQuoteTablesReady: Promise<void> | null = null;
async function ensurePaymentQuoteTables(): Promise<void> {
  if (!paymentQuoteTablesReady) {
    paymentQuoteTablesReady = pool.query(`
      CREATE TABLE IF NOT EXISTS payment_quotes (
        id varchar PRIMARY KEY,
        user_id varchar NOT NULL REFERENCES app_users(id),
        coupon_id varchar,
        payment_id text UNIQUE,
        status text NOT NULL DEFAULT 'reserved',
        expires_at timestamp NOT NULL,
        created_at timestamp NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_quotes_active_coupon
        ON payment_quotes (coupon_id)
        WHERE coupon_id IS NOT NULL AND status <> 'cancelled';
      CREATE INDEX IF NOT EXISTS idx_payment_quotes_user_status
        ON payment_quotes (user_id, status, expires_at);
    `).then(() => undefined).catch((error) => {
      paymentQuoteTablesReady = null;
      throw error;
    });
  }
  return paymentQuoteTablesReady;
}

async function handlePaymentCreate(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    console.log('Payment Create endpoint: Method not allowed', req.method);
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    let authenticatedClaims: { userId: string; piUID?: string };
    try {
      authenticatedClaims = getAuthenticatedClaims(req);
    } catch (authError: any) {
      return res.status(401).json({ message: authError.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
    }

    console.log('Payment Create endpoint: Request received');
    
    const { paymentId, paymentData } = req.body;
    if (!paymentId || !paymentData) {
      return res.status(400).json({ message: 'Payment ID and data required' });
    }

    // Validate required fields in paymentData
    if (!paymentData.userId) {
      return res.status(400).json({ message: 'User ID required in payment data' });
    }

    if (String(paymentData.userId) !== authenticatedClaims.userId) {
      return res.status(403).json({ message: 'Payment user does not match authenticated user' });
    }

    if (!paymentData.piAmount) {
      return res.status(400).json({ message: 'Pi amount required in payment data' });
    }

    // Determine payment type (default to TOKEN_PURCHASE for backwards compatibility)
    const paymentType = normalizePaymentType(paymentData.paymentType);
    let verifiedQuote: any;
    try {
      verifiedQuote = jwt.verify(String(paymentData.quoteToken || ''), JWT_SECRET, { algorithms: ['HS256'] }) as any;
    } catch {
      return res.status(400).json({ message: 'A valid, unexpired server payment quote is required' });
    }

    const requestedQuantity = Math.max(1, parseInt(String(paymentData.quantity || verifiedQuote?.quantity || 1), 10) || 1);
    const quoteMatchesRequest =
      verifiedQuote?.purpose === 'pi-payment-quote' &&
      verifiedQuote.userId === authenticatedClaims.userId &&
      verifiedQuote.paymentType === paymentType &&
      String(verifiedQuote.packageId || '') === String(paymentData.packageId || '') &&
      String(verifiedQuote.tournamentId || '') === String(paymentData.tournamentId || '') &&
      String(verifiedQuote.couponCode || '') === String(paymentData.couponCode || '').trim().toUpperCase() &&
      String(verifiedQuote.subscriptionType || '') === String(paymentData.subscriptionDetails?.subscriptionType || '') &&
      (!verifiedQuote.quantity || Number(verifiedQuote.quantity) === requestedQuantity);
    if (!quoteMatchesRequest) {
      return res.status(400).json({ message: 'Payment details do not match the server quote' });
    }

    const quotedPiAmount = Number(verifiedQuote.piAmount);
    if (!Number.isFinite(quotedPiAmount) || quotedPiAmount <= 0 ||
        Number(paymentData.piAmount).toFixed(8) !== quotedPiAmount.toFixed(8)) {
      return res.status(400).json({ message: 'Payment amount does not match the server quote' });
    }
    paymentData.piAmount = quotedPiAmount;
    paymentData.usdAmount = Number(verifiedQuote.usdAmount).toFixed(4);
    paymentData.piPriceAtTime = Number(verifiedQuote.piPriceAtTime).toFixed(4);

    // Validate payment type-specific requirements
    switch (paymentType) {
      case 'TOKEN_PURCHASE':
        if (!paymentData.packageId) {
          return res.status(400).json({ message: 'Package ID required for token purchase' });
        }
        break;

      case 'SUBSCRIPTION':
        if (!paymentData.subscriptionDetails) {
          return res.status(400).json({ message: 'Subscription details required' });
        }
        {
          const details = paymentData.subscriptionDetails;
          const missingField = [
            ['userName', 'subscriber name'],
            ['userEmail', 'subscriber email'],
            ['userPhone', 'subscriber contact number'],
            ['userGameIgn', 'PUBG in-game name'],
            ['userGameUid', 'PUBG UID'],
            ['userTeamName', 'team name'],
          ].find(([field]) => !String((details as any)[field] || '').trim());

          if (missingField) {
            const fieldLabel = missingField[1];
            return res.status(400).json({ message: `Subscription ${fieldLabel} is required` });
          }

          if (!['weekly', 'monthly'].includes(String(details.subscriptionType || '').toLowerCase())) {
            return res.status(400).json({ message: 'Subscription duration is invalid' });
          }
        }
        break;

      case 'TOURNAMENT_ENTRY':
        if (!paymentData.tournamentId) {
          return res.status(400).json({ message: 'Tournament ID required for tournament entry' });
        }
        break;

      case 'AD_PROMOTION': {
        const submission = validateAdvertisementSubmission(paymentData.metadata?.adPromotion);
        const userResult = await pool.query(
          'SELECT is_profile_verified FROM app_users WHERE id = $1 LIMIT 1',
          [authenticatedClaims.userId]
        );
        if (!userResult.rows[0] || !userResult.rows[0].is_profile_verified) {
          return res.status(403).json({ message: 'Complete and verify your profile before submitting promotions' });
        }
        if (!submission || Number(paymentData.piAmount) !== 2 ||
            paymentData.metadata?.paymentType !== 'AD_PROMOTION' ||
            String(paymentData.metadata?.userId || '') !== authenticatedClaims.userId) {
          return res.status(400).json({ message: 'Invalid promotion payment details' });
        }
        break;
      }

      case 'WALLET_TOPUP':
      case 'SERVICE_PAYMENT':
        return res.status(400).json({ message: 'This payment type does not have a server price quote' });

      default:
        console.log('Payment Create endpoint: Unknown payment type:', paymentType);
        return res.status(400).json({ message: 'Invalid payment type' });
    }

    // Log userId for debugging
    console.log('Payment Create endpoint: Creating transaction for userId:', paymentData.userId);

    // Always create the transaction in our database, regardless of Pi Server API Key configuration
    try {
      if (!isPiServerConfigured()) {
        console.error('Payment Create endpoint: Pi Network payments are not configured; set PI_SERVER_API_KEY or PI_API_KEY in the deployment environment');
        return res.status(503).json({ message: 'Pi Network payments are not configured' });
      }

      console.log('Payment Create endpoint: Creating payment in database');
      
      // Load storage service dynamically
      const storageModule = await import('../dist/server/storage.js');
      const storage = new storageModule.DatabaseStorage();

      const userResult = await pool.query(
        'SELECT pi_uid FROM app_users WHERE id = $1 LIMIT 1',
        [authenticatedClaims.userId]
      );
      const userPiUID = (userResult.rows[0]?.pi_uid || authenticatedClaims.piUID || '').trim();
      if (!userPiUID) {
        console.error('Payment Create endpoint: Authenticated Pi user UID not found', {
          userId: authenticatedClaims.userId,
          claimsPiUID: authenticatedClaims.piUID,
        });
        return res.status(404).json({ message: 'Authenticated Pi user not found' });
      }

      console.log('Payment Create endpoint: Fetching payment from Pi Network API:', paymentId);
      const paymentResponse = await axios.get(`${PI_API_BASE}/v2/payments/${encodeURIComponent(paymentId)}`, {
        headers: { Authorization: `Key ${PI_SERVER_API_KEY}` },
        timeout: 10000,
      });
      const piPayment = paymentResponse.data;
      console.log('Payment Create endpoint: Pi payment details retrieved:', {
        identifier: piPayment?.identifier,
        user_uid: piPayment?.user_uid,
        amount: piPayment?.amount,
        network: piPayment?.network,
        direction: piPayment?.direction,
        to_address: piPayment?.to_address,
      });

      if (!piPayment || typeof piPayment !== 'object') {
        console.error('Payment Create endpoint: Invalid response from Pi Network API');
        return res.status(502).json({ message: 'Invalid response from Pi Network API' });
      }

      if (piPayment.user_uid && String(piPayment.user_uid).trim() !== userPiUID) {
        console.error('Payment Create endpoint: Pi payment user does not match authenticated user', {
          piPaymentUserUid: piPayment.user_uid,
          expectedUserUid: userPiUID,
        });
        return res.status(403).json({ message: 'Pi payment user does not match authenticated user' });
      }

      const isSandbox = process.env.PI_SANDBOX_MODE === 'true';
      const expectedNetwork = isSandbox ? 'Pi Testnet' : 'Pi Network';
      if (piPayment.network && String(piPayment.network).trim().toLowerCase() !== expectedNetwork.toLowerCase()) {
        console.error('Payment Create endpoint: Network mismatch', {
          paymentNetwork: piPayment.network,
          expectedNetwork,
        });
        return res.status(400).json({ message: `Pi payment network mismatch (expected ${expectedNetwork})` });
      }

      if (piPayment.direction && piPayment.direction !== 'user_to_app') {
        console.error('Payment Create endpoint: Invalid payment direction', { direction: piPayment.direction });
        return res.status(400).json({ message: 'Pi payment direction is invalid' });
      }

      const piPaymentAmount = Number(piPayment.amount);
      const quotedPiAmount = Number(verifiedQuote.piAmount);
      const amountDifference = Math.abs(piPaymentAmount - quotedPiAmount);
      if (!Number.isFinite(piPaymentAmount) || amountDifference > 0.0001) {
        console.error('Payment Create endpoint: Pi payment amount does not match server quote', {
          piPaymentAmount,
          quotedPiAmount,
          amountDifference,
        });
        return res.status(400).json({ message: 'Pi payment amount does not match the server quote' });
      }

      let piMetadata = piPayment.metadata;
      if (typeof piMetadata === 'string') {
        try {
          piMetadata = JSON.parse(piMetadata);
        } catch {
          piMetadata = {};
        }
      }
      if (piMetadata?.quoteToken && String(piMetadata.quoteToken).trim() !== String(paymentData.quoteToken).trim()) {
        console.error('Payment Create endpoint: Metadata quoteToken mismatch', {
          metadataToken: piMetadata.quoteToken,
          requestToken: paymentData.quoteToken,
        });
        return res.status(400).json({ message: 'Pi payment metadata does not match the server quote' });
      }
      if (paymentType === 'AD_PROMOTION') {
        const requestedSubmission = validateAdvertisementSubmission(paymentData.metadata?.adPromotion);
        const piSubmission = validateAdvertisementSubmission(piMetadata?.adPromotion);
        if (
          piMetadata?.paymentType !== 'AD_PROMOTION' ||
          String(piMetadata?.userId || '') !== authenticatedClaims.userId ||
          !requestedSubmission ||
          !piSubmission ||
          requestedSubmission.platform !== piSubmission.platform ||
          requestedSubmission.title !== piSubmission.title ||
          requestedSubmission.videoUrl !== piSubmission.videoUrl ||
          requestedSubmission.description !== piSubmission.description ||
          requestedSubmission.socialUsername !== piSubmission.socialUsername ||
          requestedSubmission.profileUrl !== piSubmission.profileUrl
        ) {
          return res.status(400).json({ message: 'Pi payment promotion details do not match the submission' });
        }
      }

      const configuredOwnerWallet = process.env.OWNER_PI_WALLET_ADDRESS?.trim();
      if (piPayment.to_address && configuredOwnerWallet) {
        if (piPayment.to_address.trim() !== configuredOwnerWallet) {
          console.error('Payment Create endpoint: Recipient wallet mismatch', {
            paymentToAddress: piPayment.to_address,
            configuredOwnerWallet,
          });
          return res.status(400).json({ message: 'Pi payment recipient does not match this app' });
        }
      }

      const existingTransaction = await pool.query(
        'SELECT id, user_id, metadata FROM app_transactions WHERE payment_id = $1 LIMIT 1',
        [paymentId]
      );
      if (existingTransaction.rows.length > 0) {
        const existing = existingTransaction.rows[0];
        if (String(existing.user_id) !== authenticatedClaims.userId) {
          return res.status(403).json({ message: 'Payment belongs to another user' });
        }
        if (existing.metadata?.paymentQuoteId !== verifiedQuote.quoteId) {
          return res.status(409).json({ message: 'Payment is already linked to a different quote' });
        }
        return res.status(200).json({
          message: 'Payment transaction already exists',
          paymentId,
          transactionId: existing.id,
        });
      }

      let transactionMetadata: Record<string, any> = {
        memo: paymentData.memo || null,
        paymentType: paymentType,
        paymentQuoteId: verifiedQuote.quoteId,
        quantity: requestedQuantity,
      };
      if (paymentType === 'AD_PROMOTION') {
        transactionMetadata = {
          ...transactionMetadata,
          type: 'backend',
          userId: authenticatedClaims.userId,
          adPromotion: validateAdvertisementSubmission(paymentData.metadata?.adPromotion),
        };
      }

      if (paymentData.couponCode && paymentType === 'TOKEN_PURCHASE') {
        const validatedCoupon = await validateCouponForUser(
          paymentData.userId,
          String(paymentData.couponCode),
          paymentData.packageId
        );

        if (Math.abs((validatedCoupon.discountedUsdAmount * requestedQuantity) - Number(verifiedQuote.usdAmount)) > 0.0001) {
          return res.status(400).json({
            message: 'Coupon validation failed because the quote does not match the discounted catalog total.',
          });
        }

        transactionMetadata = {
          ...transactionMetadata,
          marketingCouponCode: validatedCoupon.code,
          marketingCouponId: validatedCoupon.couponId,
          marketingCampaignType: validatedCoupon.campaignType,
          marketingBonusTokens: validatedCoupon.bonusTokens * requestedQuantity,
          marketingDiscountPercent: validatedCoupon.discountPercent,
          originalPiAmount: validatedCoupon.originalPiAmount * requestedQuantity,
          originalUsdAmount: validatedCoupon.originalUsdAmount * requestedQuantity,
          quantity: requestedQuantity,
        };
      }

      await ensurePaymentQuoteTables();
      const quoteClaim = await pool.query(
        `UPDATE payment_quotes
         SET status = 'pending', payment_id = $1, expires_at = NOW() + interval '24 hours'
         WHERE id = $2 AND user_id = $3 AND expires_at > NOW()
           AND (status = 'reserved' OR (status = 'pending' AND payment_id = $1))
         RETURNING id`,
        [paymentId, verifiedQuote.quoteId, authenticatedClaims.userId]
      );
      if (quoteClaim.rowCount !== 1) {
        console.error('Payment Create endpoint: Payment quote claim failed', {
          rowCount: quoteClaim.rowCount,
          quoteId: verifiedQuote.quoteId,
          userId: authenticatedClaims.userId,
          paymentId,
        });
        return res.status(409).json({ message: 'Payment quote expired or already used' });
      }
      
      // Create transaction in database
      console.log('Payment Create endpoint: Creating transaction in database', { paymentId, paymentType });
      
      const subscriptionDetails = paymentType === 'SUBSCRIPTION'
        ? paymentData.subscriptionDetails
        : null;

      const transaction = await storage.createTransaction({
        userId: paymentData.userId,
        packageId: paymentType === 'TOKEN_PURCHASE' || paymentType === 'SUBSCRIPTION' ? paymentData.packageId || null : null,
        paymentId: paymentId,
        piAmount: paymentData.piAmount,
        usdAmount: paymentData.usdAmount,
        piPriceAtTime: paymentData.piPriceAtTime,
        gameAccount: paymentType === 'SUBSCRIPTION' ? undefined : paymentData.gameAccount,
        status: 'pending',
        metadata: {
          ...transactionMetadata,
          ...(paymentType === 'SUBSCRIPTION' && subscriptionDetails ? {
            type: 'subscription',
            subscriptionDetails,
            userName: subscriptionDetails.userName || null,
            userEmail: subscriptionDetails.userEmail || null,
            userPhone: subscriptionDetails.userPhone || subscriptionDetails.contactNumber || null,
            userGameIgn: subscriptionDetails.userGameIgn || null,
            userGameUid: subscriptionDetails.userGameUid || null,
            userTeamName: subscriptionDetails.userTeamName || null,
            subscriptionType: subscriptionDetails.subscriptionType || null,
            subscriptionDuration: subscriptionDetails.subscriptionDuration || null,
            subscriptionName: subscriptionDetails.subscriptionName || null,
          } : {}),
        },
        paymentType: paymentType,
        tournamentId: paymentType === 'TOURNAMENT_ENTRY' ? paymentData.tournamentId : null,
      });

      console.log('Payment Create endpoint: Transaction created successfully', { transactionId: transaction.id });
      
      // Check if we have a real Pi Server API Key for Pi Network integration
      if (isPiServerConfigured()) {
        console.log('Payment Create endpoint: Pi Server API Key configured, will integrate with Pi Network');
        // In a future enhancement, we could create the payment with Pi Network here
        // For now, we're just logging that we could do it
      } else {
        console.log('Payment Create endpoint: Pi Server API Key not configured, skipping Pi Network integration');
      }
      
      // Return success response
      return res.status(200).json({ 
        message: 'Payment created successfully', 
        paymentId,
        transactionId: transaction.id
      });
    } catch (serverError: any) {
      console.error('Payment Create endpoint: Payment creation error:', serverError.message, {
        responseStatus: serverError?.response?.status,
        responseData: serverError?.response?.data,
        stack: serverError?.stack,
      });
      const existingResult = await pool.query(
        'SELECT id, user_id, metadata FROM app_transactions WHERE payment_id = $1 LIMIT 1',
        [paymentId]
      ).catch(() => ({ rows: [] }));
      const existing = existingResult.rows[0];
      if (existing && String(existing.user_id) === authenticatedClaims.userId &&
          existing.metadata?.paymentQuoteId === verifiedQuote.quoteId) {
        return res.status(200).json({ message: 'Payment transaction already exists', paymentId, transactionId: existing.id });
      }
      await pool.query(
        `UPDATE payment_quotes SET status = 'reserved', payment_id = NULL, expires_at = NOW() + interval '15 minutes'
         WHERE id = $1 AND status = 'pending' AND payment_id = $2`,
        [verifiedQuote.quoteId, paymentId]
      ).catch(() => undefined);
      return res.status(500).json({ 
        message: 'Failed to create payment', 
        error: serverError.message,
        details: serverError?.response?.data || undefined,
      });
    }
  } catch (error: any) {
    console.error('Payment Create endpoint: Creation error:', error);
    res.status(500).json({ 
      message: 'Payment creation failed', 
      error: error.message
    });
  }
}

// Handler for Refresh Pi Balance
async function handleRefreshPiBalance(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    let authenticatedUserId: string;
    try {
      authenticatedUserId = getAuthenticatedUserId(req);
    } catch (authError: any) {
      return res.status(401).json({ message: authError.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
    }

    const { walletAddress } = req.body;
    if (!isValidStellarAddress(walletAddress)) {
      return res.status(400).json({ message: 'A valid Pi wallet address is required' });
    }

    const ownerResult = await pool.query(
      'SELECT id FROM app_users WHERE id = $1 AND wallet_address = $2 LIMIT 1',
      [authenticatedUserId, walletAddress.trim()]
    );
    if (ownerResult.rows.length === 0) {
      return res.status(403).json({ message: 'Wallet does not belong to the authenticated user' });
    }

    // Load Pi Network service dynamically
    const piNetworkModule = await import('../dist/server/services/pi-network.js');
    const piNetworkService = piNetworkModule.piNetworkService;

    // Fetch only the native Pi balance
    const piBalance = await piNetworkService.getPiBalance(walletAddress);

    // Load storage service dynamically
    const storageModule = await import('../dist/server/storage.js');
    const storage = new storageModule.DatabaseStorage();

    const client = await pool.connect();
    try {
      await client.query(
        'UPDATE app_users SET pi_balance = $1, updated_at = NOW() WHERE id = $2',
        [piBalance, authenticatedUserId]
      );
    } finally {
      client.release();
    }

    return res.status(200).json({ success: true, pi_balance: piBalance });
  } catch (err: any) {
    console.error('refresh-balance error:', err);
    return res.status(500).json({ error: err.message });
  }
}

// Handler for Payment Approval
async function handlePaymentApprove(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    console.log('Payment Approve endpoint: Method not allowed', req.method);
    return res.status(405).json({ message: "Method not allowed" });
  }

  try {
    let authenticatedUserId: string;
    try {
      authenticatedUserId = getAuthenticatedUserId(req);
    } catch (authError: any) {
      return res.status(401).json({ message: authError.name === 'TokenExpiredError' ? 'Token expired' : 'Unauthorized' });
    }

    console.log('Payment Approve endpoint: Request received');

    const { paymentId } = req.body;
    if (!paymentId) {
      console.log('Payment Approve endpoint: Payment ID missing in request body', req.body);
      return res.status(400).json({ message: 'Payment ID required' });
    }

    console.log('Payment Approve endpoint: Approving payment', { paymentId });

    // Debug logging for payment approval
    console.log('Payment approval debug', {
      paymentId,
      apiUrl: `https://api.minepi.com/v2/payments/${paymentId}/approve`,
      headers: {
        Authorization: `Key ${PI_SERVER_API_KEY ? '***' : 'MISSING'}`,
        'Content-Type': 'application/json'
      }
    });

    // Load storage service dynamically
    console.log('Payment Approve endpoint: Attempting to import storage module');
    const storageModule = await import('../dist/server/storage.js');
    console.log('Payment Approve endpoint: Storage module imported successfully');
    
    const storage = new storageModule.DatabaseStorage();
    console.log('Payment Approve endpoint: Storage service initialized');

    // Get transaction by paymentId with enhanced error handling
    console.log('Payment Approve endpoint: Attempting to get transaction by paymentId', paymentId);
    const transaction = await storage.getTransactionByPaymentId(paymentId);
    console.log('Payment Approve endpoint: Transaction retrieval result', { transaction: transaction ? 'found' : 'undefined' });
    
    // Add safeguard: return clear error if transaction doesn't exist
    if (!transaction) {
      console.log('Payment Approve endpoint: Transaction not found for paymentId', paymentId);
      return res.status(404).json({ 
        error: "Transaction not found. Make sure you created the payment first.",
        paymentId: paymentId,
        solution: "Call /api/payment/create endpoint before calling /api/payment/approve"
      });
    }

    if (String(transaction.userId) !== authenticatedUserId) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    // Check if we have a real Pi Server API Key
    if (isPiServerConfigured()) {
      // Approve payment with Pi Network
      try {
        console.log('Payment Approve endpoint: Approving payment with Pi Network');
        const response = await axios.post(
          `https://api.minepi.com/v2/payments/${paymentId}/approve`,
          {},
          {
            headers: {
              'Authorization': `Key ${PI_SERVER_API_KEY}`,
              'Content-Type': 'application/json',
            }
          }
        );

        if (response.status === 200) {
          console.log('Payment Approve endpoint: Pi Network approval successful');
          
          // Update transaction status in database
          await pool.query(
            'UPDATE app_transactions SET status = $1, updated_at = NOW() WHERE payment_id = $2',
            ['approved', paymentId]
          );
          console.log('Payment Approve endpoint: Transaction updated to approved in database');

          return res.status(200).json({ success: true, message: 'Payment approved successfully' });
        } else {
          console.error('Payment Approve endpoint: Pi Network approval failed:', response.status);
          const errorData = await response.data;
          console.error('Payment Approve endpoint: Pi Network error data:', errorData);
          return res.status(500).json({ message: 'Pi Network approval failed', error: errorData });
        }
      } catch (error: any) {
        console.error('Payment Approve endpoint: Pi Network approval error:', error.message, {
          responseStatus: error?.response?.status,
          responseData: error?.response?.data,
          stack: error?.stack,
        });
        return res.status(500).json({ 
          message: 'Failed to approve payment with Pi Network', 
          error: error.message,
          details: error?.response?.data || undefined,
        });
      }
    } else {
      return res.status(503).json({ message: 'Pi Network payments are not configured' });
    }
  } catch (error: any) {
    console.error('Payment Approve endpoint: Approval error:', error?.message || error);
    res.status(500).json({ 
      message: 'Payment approval failed', 
      error: error.message 
    });
  }
}

// Handler for Analytics endpoint
async function handleAnalytics(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    console.log('Analytics endpoint: Fetching platform analytics');

    const client = await pool.connect();
    try {
      // Get total users
      const totalUsersResult = await client.query('SELECT COUNT(*) FROM app_users');
      const totalUsers = parseInt(totalUsersResult.rows[0].count);

      // Get lifetime logged in users (users with last_login not null)
      const lifetimeLoggedInResult = await client.query(
        'SELECT COUNT(*) FROM app_users WHERE last_login IS NOT NULL'
      );
      const lifetimeLoggedInUsers = parseInt(lifetimeLoggedInResult.rows[0].count);

      // Get total transactions
      const totalTransactionsResult = await client.query('SELECT COUNT(*) FROM app_transactions');
      const totalTransactions = parseInt(totalTransactionsResult.rows[0].count);

      // Get total revenue
      const totalRevenueResult = await client.query(`
        SELECT COALESCE(SUM(pi_amount), 0) as total_revenue 
        FROM app_transactions 
        WHERE status = 'completed'
      `);
      const totalRevenue = parseFloat(totalRevenueResult.rows[0].total_revenue) || 0;

      console.log('Analytics endpoint: Fetched analytics data:', {
        totalUsers,
        lifetimeLoggedInUsers,
        totalTransactions,
        totalRevenue
      });

      return res.status(200).json({
        totalUsers,
        lifetimeLoggedInUsers,
        totalTransactions,
        totalRevenue
      });
    } finally {
      client.release();
    }
  } catch (error: any) {
    console.error('Analytics endpoint: Error fetching analytics:', error);
    return res.status(500).json({ 
      message: 'Failed to fetch analytics', 
      error: error.message 
    });
  }
}

// Admin endpoint to backfill purchase rewards for existing users
async function handleBackfillPurchaseRewards(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    const { userId, allUsers } = req.body;
    
    // Verify admin authentication
    const adminToken = req.headers.authorization?.replace('Bearer ', '');
    if (!adminToken) {
      return res.status(401).json({ message: 'No token provided' });
    }

    // Validate JWT format
    if (adminToken.split('.').length !== 3) {
      return res.status(401).json({ message: 'Invalid token format' });
    }

    // Import and verify admin token
    const jwt = await import('jsonwebtoken');
    const JWT_SECRET = process.env.JWT_SECRET || 'fallback-secret';
    
    try {
      const decoded = jwt.verify(adminToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      if (!isOwnerPiUID(decoded.piUID)) {
        return res.status(403).json({ message: 'Admin privileges required' });
      }
    } catch (jwtError) {
      return res.status(401).json({ message: 'Invalid or expired token' });
    }

    const client = await pool.connect();
    try {
      let results: any[] = [];

      if (allUsers) {
        // Process all users in the database
        console.log('Backfill Rewards: Processing all users...');
        
        const allUsersResult = await client.query(
          'SELECT id, username, email FROM app_users WHERE is_active = true'
        );

        const { PurchaseRewardService } = await import('../server/services/purchase-reward.js');

        for (const userRow of allUsersResult.rows) {
          try {
            const result = await PurchaseRewardService.backfillRewardsForUser(userRow.id);
            results.push({
              userId: userRow.id,
              username: userRow.username,
              ...result
            });
            
            // Add small delay to prevent database overload
            await new Promise(resolve => setTimeout(resolve, 100));
          } catch (userError) {
            console.error(`Backfill Rewards: Error processing user ${userRow.id}:`, userError);
            results.push({
              userId: userRow.id,
              username: userRow.username,
              success: false,
              message: (userError as Error).message
            });
          }
        }

        return res.status(200).json({
          success: true,
          message: `Processed ${allUsersResult.rows.length} users`,
          results,
          totalProcessed: results.filter(r => r.success).length,
          totalFailed: results.filter(r => !r.success).length
        });

      } else if (userId) {
        // Process specific user
        console.log('Backfill Rewards: Processing user', userId);
        
        const { PurchaseRewardService } = await import('../server/services/purchase-reward.js');
        
        const result = await PurchaseRewardService.backfillRewardsForUser(userId);
        
        return res.status(200).json({
          success: result.success,
          message: result.message,
          tokensAwarded: result.tokensAwarded,
          newMilestone: result.newMilestone
        });

      } else {
        return res.status(400).json({
          message: 'Either userId or allUsers parameter is required'
        });
      }

    } finally {
      client.release();
    }

  } catch (error: any) {
    console.error('Backfill Rewards endpoint: Error:', error);
    return res.status(500).json({
      message: 'Failed to backfill rewards',
      error: error.message
    });
  }
}

// Admin endpoint to get purchase reward statistics
async function handleGetPurchaseRewardStats(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  try {
    // Verify admin authentication
    const adminToken = req.headers.authorization?.replace('Bearer ', '');
    if (!adminToken) {
      return res.status(401).json({ message: 'No token provided' });
    }

    // Validate JWT format
    if (adminToken.split('.').length !== 3) {
      return res.status(401).json({ message: 'Invalid token format' });
    }

    // Import and verify admin token
    const jwt = await import('jsonwebtoken');
    const JWT_SECRET = process.env.JWT_SECRET || 'fallback-secret';
    
    try {
      const decoded = jwt.verify(adminToken, JWT_SECRET, { algorithms: ['HS256'] }) as any;
      if (!isOwnerPiUID(decoded.piUID)) {
        return res.status(403).json({ message: 'Admin privileges required' });
      }
    } catch (jwtError) {
      return res.status(401).json({ message: 'Invalid or expired token' });
    }

    const client = await pool.connect();
    try {
      // Get total rewards issued
      const { PurchaseRewardService } = await import('../server/services/purchase-reward.js');
      const totalStats = await PurchaseRewardService.getTotalRewardsIssued();

      // Get milestone breakdown
      const milestoneBreakdown = await client.query(`
        SELECT 
          milestone,
          COUNT(*) as count,
          SUM(tokens_awarded) as total_tokens
        FROM purchase_rewards
        GROUP BY milestone
        ORDER BY milestone
      `);

      // Get top reward earners
      const topEarners = await client.query(`
        SELECT 
          u.id,
          u.username,
          u.email,
          u.tokens,
          u.successful_purchases_count,
          COUNT(pr.id) as rewards_count,
          SUM(pr.tokens_awarded) as total_reward_tokens
        FROM app_users u
        LEFT JOIN purchase_rewards pr ON u.id = pr.user_id
        WHERE pr.tokens_awarded > 0
        GROUP BY u.id, u.username, u.email, u.tokens, u.successful_purchases_count
        ORDER BY total_reward_tokens DESC
        LIMIT 20
      `);

      return res.status(200).json({
        success: true,
        stats: {
          totalUsers: totalStats.totalUsers,
          totalTokens: totalStats.totalTokens,
          totalRewards: totalStats.totalRewards,
          milestoneBreakdown: milestoneBreakdown.rows,
          topEarners: topEarners.rows
        }
      });

    } finally {
      client.release();
    }

  } catch (error: any) {
    console.error('Purchase Reward Stats endpoint: Error:', error);
    return res.status(500).json({
      message: 'Failed to fetch purchase reward statistics',
      error: error.message
    });
  }
}
