# YouTube account connection

YouTube promotions, submissions, subscriptions, and new Google account connections are temporarily disabled while Google OAuth verification is pending. Re-enable them by setting `YOUTUBE_PROMOTIONS_ENABLED` to `true` in `shared/feature-flags.ts` after verification is complete.

When enabled, YouTube promotions are hidden until a viewer connects a Google/YouTube account. After the viewer explicitly approves access, B4U can use the YouTube Data API to submit a subscription request when the viewer presses **Subscribe on YouTube**. Google OAuth credentials and refresh tokens are only used by the server; B4U never asks for or stores a Google password.

## Google Cloud setup

1. Create or select a project in [Google Cloud Console](https://console.cloud.google.com/).
2. Enable the **YouTube Data API v3**.
3. Configure the OAuth consent screen with the app name, support email, privacy policy, and authorized domains.
4. Create an OAuth client ID for a **Web application**.
5. Add this exact redirect URI to the OAuth client:
   `https://b4uesports-seven.vercel.app/api/advertisements/youtube/oauth/callback`
6. During development, add the development callback URI separately, such as:
   `http://localhost:5000/api/advertisements/youtube/oauth/callback`
   The callback configured in `YOUTUBE_OAUTH_REDIRECT_URI` must match one of the Google OAuth client's authorized redirect URIs exactly.
7. Submit the OAuth consent configuration and requested YouTube scope for Google's verification. The `youtube.force-ssl` scope grants broad access to manage a user's YouTube account. Until Google authorizes the OAuth app for production, only configured test users may be able to connect, and Google may show an unverified-app warning.

## Server environment variables

Configure these values in the deployment platform's secret environment-variable settings and in local server configuration as needed. Do not commit populated values, put them in browser `VITE_` variables, or send them in chat.

- `GOOGLE_OAUTH_CLIENT_ID`: OAuth client ID from Google Cloud.
- `GOOGLE_OAUTH_CLIENT_SECRET`: matching OAuth client secret.
- `YOUTUBE_OAUTH_REDIRECT_URI`: exact server callback URI configured in Google Cloud.
- `YOUTUBE_OAUTH_APP_RETURN_URL`: HTTPS URL to return users to B4U after authorization.
- `YOUTUBE_OAUTH_TOKEN_ENCRYPTION_KEY`: persistent 32-byte AES key represented as 64 hexadecimal characters. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Back it up securely; rotating or losing it makes stored refresh tokens unusable.

Set these variables for both the Vercel API and any Express deployment that serves the app. A successful authorization creates the OAuth state and connection tables automatically.

## Behavior and limitations

- Viewers must first sign in to B4U, then connect a Google account through Google's consent screen to view YouTube promotion embeds.
- In Pi Browser, Google OAuth opens in the device's system browser because Google sign-in may be blocked inside embedded webviews. After consent, return to Pi Browser; the account connection is saved server-side.
- A viewer explicitly initiates each YouTube subscription. B4U reports the result returned by YouTube; it does not award tokens for subscribing.
- External YouTube view counts remain controlled by YouTube. B4U only tracks its own qualified views and does not claim that those are YouTube views.
- Users can disconnect from YouTube through Google's access controls. The app's disconnect action also requests token revocation and deletes its stored encrypted refresh token.
