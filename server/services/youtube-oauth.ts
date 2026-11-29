import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
import { pool } from "../db.js";

const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
const GOOGLE_IDENTITY_SCOPES = ["openid", "email"];
let schemaReady: Promise<void> | null = null;

export class YoutubeOAuthError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "YoutubeOAuthError";
  }
}

interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

function getOAuthConfig() {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = process.env.YOUTUBE_OAUTH_REDIRECT_URI?.trim();
  const encryptionKey = process.env.YOUTUBE_OAUTH_TOKEN_ENCRYPTION_KEY?.trim();

  if (!clientId || !clientSecret || !redirectUri || !encryptionKey || !/^[\da-f]{64}$/i.test(encryptionKey)) return null;
  try {
    const parsedRedirectUri = new URL(redirectUri);
    if (parsedRedirectUri.protocol !== "https:" && parsedRedirectUri.hostname !== "localhost") return null;
  } catch {
    return null;
  }
  return { clientId, clientSecret, redirectUri };
}

function getEncryptionKey(): Buffer {
  const configuredKey = process.env.YOUTUBE_OAUTH_TOKEN_ENCRYPTION_KEY?.trim() || "";
  if (!/^[\da-f]{64}$/i.test(configuredKey)) {
    throw new YoutubeOAuthError("YouTube OAuth encryption is not configured correctly", 503);
  }
  return Buffer.from(configuredKey, "hex");
}

async function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_youtube_oauth_states (
          state_hash TEXT PRIMARY KEY,
          user_id VARCHAR NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_user_youtube_oauth_states_expires
        ON user_youtube_oauth_states(expires_at)
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS user_youtube_oauth_connections (
          user_id VARCHAR PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
          google_subject TEXT NOT NULL,
          google_email TEXT NOT NULL,
          encrypted_refresh_token TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_user_youtube_oauth_google_subject
        ON user_youtube_oauth_connections(google_subject)
      `);
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  await schemaReady;
}

function encryptRefreshToken(refreshToken: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(refreshToken, "utf8"), cipher.final()]);
  return [iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(".");
}

function decryptRefreshToken(value: string): string {
  const [ivHex, authTagHex, encryptedHex] = value.split(".");
  if (!ivHex || !authTagHex || !encryptedHex) {
    throw new Error("Stored YouTube OAuth token is malformed");
  }
  const decipher = createDecipheriv("aes-256-gcm", getEncryptionKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(authTagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

function hashState(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export function isYoutubeOAuthConfigured(): boolean {
  return Boolean(getOAuthConfig());
}

export async function beginYoutubeOAuth(userId: string): Promise<string> {
  const config = getOAuthConfig();
  if (!config) {
    throw new YoutubeOAuthError("YouTube sign-in is not configured yet", 503);
  }
  await ensureSchema();

  const state = randomBytes(32).toString("base64url");
  await pool.query(
    `DELETE FROM user_youtube_oauth_states WHERE expires_at <= NOW() OR user_id = $1`,
    [userId],
  );
  await pool.query(
    `INSERT INTO user_youtube_oauth_states (state_hash, user_id, expires_at)
     VALUES ($1, $2, NOW() + INTERVAL '10 minutes')`,
    [hashState(state), userId],
  );

  const authorizationUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authorizationUrl.searchParams.set("client_id", config.clientId);
  authorizationUrl.searchParams.set("redirect_uri", config.redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("scope", [...GOOGLE_IDENTITY_SCOPES, YOUTUBE_SCOPE].join(" "));
  authorizationUrl.searchParams.set("access_type", "offline");
  authorizationUrl.searchParams.set("prompt", "select_account consent");
  authorizationUrl.searchParams.set("include_granted_scopes", "true");
  authorizationUrl.searchParams.set("state", state);
  return authorizationUrl.toString();
}

async function exchangeAuthorizationCode(code: string): Promise<GoogleTokenResponse> {
  const config = getOAuthConfig();
  if (!config) throw new YoutubeOAuthError("YouTube sign-in is not configured yet", 503);

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      grant_type: "authorization_code",
    }),
  });
  if (!response.ok) {
    console.error("Google OAuth code exchange failed with status", response.status);
    throw new YoutubeOAuthError("YouTube authorization could not be completed", 502);
  }
  const tokens = await response.json() as GoogleTokenResponse;
  if (!tokens.access_token) throw new YoutubeOAuthError("Google did not return an access token", 502);
  if (tokens.scope && !tokens.scope.split(/\s+/).includes(YOUTUBE_SCOPE)) {
    throw new YoutubeOAuthError("YouTube account-management permission was not granted", 403);
  }
  return tokens;
}

export async function completeYoutubeOAuth(state: string, code: string): Promise<void> {
  if (!state || state.length > 128 || !code || code.length > 4096) {
    throw new YoutubeOAuthError("YouTube authorization response is incomplete");
  }
  await ensureSchema();
  const stateResult = await pool.query<{ user_id: string }>(
    `DELETE FROM user_youtube_oauth_states
     WHERE state_hash = $1 AND expires_at > NOW()
     RETURNING user_id`,
    [hashState(state)],
  );
  const userId = stateResult.rows[0]?.user_id;
  if (!userId) throw new YoutubeOAuthError("YouTube sign-in expired; please try again", 400);

  const tokens = await exchangeAuthorizationCode(code);
  const userInfoResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  if (!userInfoResponse.ok) {
    throw new YoutubeOAuthError("Could not verify the Google account", 502);
  }
  const userInfo = await userInfoResponse.json() as { sub?: string; email?: string; email_verified?: boolean };
  if (!userInfo.sub || !userInfo.email || userInfo.email_verified !== true) {
    throw new YoutubeOAuthError("Google did not return a verified account identity", 403);
  }

  let encryptedRefreshToken = tokens.refresh_token
    ? encryptRefreshToken(tokens.refresh_token)
    : null;
  if (!encryptedRefreshToken) {
    const existing = await pool.query<{ encrypted_refresh_token: string; google_subject: string }>(
      `SELECT encrypted_refresh_token, google_subject
       FROM user_youtube_oauth_connections
       WHERE user_id = $1`,
      [userId],
    );
    if (existing.rows[0]?.google_subject === userInfo.sub) {
      encryptedRefreshToken = existing.rows[0].encrypted_refresh_token;
    }
  }
  if (!encryptedRefreshToken) {
    throw new YoutubeOAuthError("Google did not grant offline access. Please reconnect and approve the requested access.", 403);
  }

  try {
    await pool.query(
      `INSERT INTO user_youtube_oauth_connections
         (user_id, google_subject, google_email, encrypted_refresh_token, created_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         google_subject = EXCLUDED.google_subject,
         google_email = EXCLUDED.google_email,
         encrypted_refresh_token = EXCLUDED.encrypted_refresh_token,
         updated_at = NOW()`,
      [userId, userInfo.sub, userInfo.email, encryptedRefreshToken],
    );
  } catch (error) {
    if ((error as { code?: string })?.code === "23505") {
      throw new YoutubeOAuthError("This Google account is already connected to another B4U account", 409);
    }
    throw error;
  }
}

export async function discardYoutubeOAuthState(state: string): Promise<void> {
  if (!state || state.length > 128) return;
  await ensureSchema();
  await pool.query(`DELETE FROM user_youtube_oauth_states WHERE state_hash = $1`, [hashState(state)]);
}

export async function getYoutubeConnection(userId: string): Promise<{ connected: boolean; email?: string }> {
  if (!isYoutubeOAuthConfigured()) return { connected: false };
  await ensureSchema();
  const result = await pool.query<{ google_email: string }>(
    `SELECT google_email FROM user_youtube_oauth_connections WHERE user_id = $1`,
    [userId],
  );
  if (!result.rows[0]) return { connected: false };
  try {
    await getAccessToken(userId);
  } catch (error) {
    if (error instanceof YoutubeOAuthError && error.status === 401) return { connected: false };
    throw error;
  }
  return { connected: true, email: result.rows[0].google_email };
}

async function getAccessToken(userId: string): Promise<string> {
  const config = getOAuthConfig();
  if (!config) throw new YoutubeOAuthError("YouTube sign-in is not configured yet", 503);
  await ensureSchema();

  const connection = await pool.query<{ encrypted_refresh_token: string }>(
    `SELECT encrypted_refresh_token
     FROM user_youtube_oauth_connections WHERE user_id = $1`,
    [userId],
  );
  const encryptedRefreshToken = connection.rows[0]?.encrypted_refresh_token;
  if (!encryptedRefreshToken) throw new YoutubeOAuthError("Connect your YouTube account first", 401);

  const refreshToken = decryptRefreshToken(encryptedRefreshToken);
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  if (!response.ok) {
    console.error("Google OAuth token refresh failed with status", response.status);
    if (response.status === 400 || response.status === 401) {
      await pool.query(`DELETE FROM user_youtube_oauth_connections WHERE user_id = $1`, [userId]);
      throw new YoutubeOAuthError("Your YouTube connection expired. Please reconnect.", 401);
    }
    throw new YoutubeOAuthError("Could not refresh YouTube authorization", 502);
  }
  const tokens = await response.json() as GoogleTokenResponse;
  if (!tokens.access_token) throw new YoutubeOAuthError("Google did not return an access token", 502);
  return tokens.access_token;
}

async function googleApiRequest(url: URL, accessToken: string, init?: RequestInit): Promise<any> {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.headers || {}),
      Authorization: `Bearer ${accessToken}`,
      ...(init?.body ? { "content-type": "application/json" } : {}),
    },
  });
  if (!response.ok) {
    const status = response.status;
    const body = await response.json().catch(() => ({})) as { error?: { errors?: Array<{ reason?: string }> } };
    const reason = body.error?.errors?.[0]?.reason;
    if (status === 403 && reason === "quotaExceeded") {
      throw new YoutubeOAuthError("YouTube API quota is temporarily exhausted", 503);
    }
    console.error("YouTube Data API request failed", { status, reason });
    throw new YoutubeOAuthError("YouTube could not complete the requested action", status === 401 ? 401 : 502);
  }
  return response.status === 204 ? null : response.json();
}

export async function subscribeYoutubeUserToAdvertisement(userId: string, advertisementId: string) {
  await ensureSchema();
  const advertisement = await pool.query<{
    user_id: string;
    social_username: string | null;
    profile_url: string | null;
  }>(
    `SELECT user_id, social_username, profile_url
     FROM user_advertisements
     WHERE id = $1 AND platform = 'youtube' AND status = 'approved'
     LIMIT 1`,
    [advertisementId],
  );
  const promotion = advertisement.rows[0];
  if (!promotion) throw new YoutubeOAuthError("Promotion not found", 404);
  if (promotion.user_id === userId) throw new YoutubeOAuthError("You cannot subscribe to your own channel", 403);

  const profileUrl = promotion.profile_url || "";
  let channelId = profileUrl.match(/youtube\.com\/channel\/(UC[\w-]+)/i)?.[1] || null;
  const handle = profileUrl.match(/youtube\.com\/(@[^/?#]+)/i)?.[1]
    || promotion.social_username?.match(/^@[\w.-]+$/)?.[0]
    || null;
  const legacyUsername = profileUrl.match(/youtube\.com\/(?:user|c)\/([^/?#]+)/i)?.[1]
    || (!handle ? promotion.social_username?.match(/^[\w.-]+$/)?.[0] || null : null);
  if (!channelId && !handle && !legacyUsername) {
    throw new YoutubeOAuthError("This promotion does not have a valid YouTube channel profile", 400);
  }

  const accessToken = await getAccessToken(userId);
  if (!channelId) {
    const lookupUrl = new URL("https://youtube.googleapis.com/youtube/v3/channels");
    lookupUrl.searchParams.set("part", "id");
    if (handle) lookupUrl.searchParams.set("forHandle", handle);
    else if (legacyUsername) lookupUrl.searchParams.set("forUsername", legacyUsername);
    const channelResponse = await googleApiRequest(lookupUrl, accessToken) as { items?: Array<{ id?: string }> };
    channelId = channelResponse.items?.[0]?.id || null;
  }
  if (!channelId) throw new YoutubeOAuthError("The advertiser's YouTube channel could not be found", 404);

  const listUrl = new URL("https://youtube.googleapis.com/youtube/v3/subscriptions");
  listUrl.searchParams.set("part", "id");
  listUrl.searchParams.set("mine", "true");
  listUrl.searchParams.set("forChannelId", channelId);
  const subscriptions = await googleApiRequest(listUrl, accessToken) as { items?: Array<{ id: string }> };
  if (subscriptions.items?.length) return { subscribed: true, alreadySubscribed: true };

  await googleApiRequest(new URL("https://youtube.googleapis.com/youtube/v3/subscriptions?part=snippet"), accessToken, {
    method: "POST",
    body: JSON.stringify({
      snippet: {
        resourceId: {
          kind: "youtube#channel",
          channelId,
        },
      },
    }),
  });
  return { subscribed: true, alreadySubscribed: false };
}

export async function disconnectYoutubeAccount(userId: string): Promise<void> {
  await ensureSchema();
  const result = await pool.query<{ encrypted_refresh_token: string }>(
    `SELECT encrypted_refresh_token
     FROM user_youtube_oauth_connections WHERE user_id = $1`,
    [userId],
  );
  if (!result.rows[0]) return;

  const refreshToken = decryptRefreshToken(result.rows[0].encrypted_refresh_token);
  const revokeResponse = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: refreshToken }),
  });
  let revokeFailed = false;
  if (!revokeResponse.ok && revokeResponse.status !== 400) {
    console.error("Google OAuth token revocation failed with status", revokeResponse.status);
    revokeFailed = true;
  }
  await pool.query(`DELETE FROM user_youtube_oauth_connections WHERE user_id = $1`, [userId]);
  if (revokeFailed) {
    throw new YoutubeOAuthError("B4U removed the stored connection, but Google could not confirm token revocation. Revoke B4U from your Google account settings.", 502);
  }
}
