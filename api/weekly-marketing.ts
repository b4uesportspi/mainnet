import * as dotenv from "dotenv";
import { runInactiveUsersCampaign } from "../server/services/marketing-automation.js";

dotenv.config();

export default async function handler(req: any, res: any) {
  const authorization = String(req.headers.authorization || '');
  const suppliedSecret = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const headerSecret = String(req.headers['x-secret-key'] || '');
  const expectedSecrets = [process.env.CRON_AUTH_TOKEN, process.env.CRON_SECRET, process.env.MARKETING_EMAIL_SECRET]
    .filter((secret): secret is string => Boolean(secret));
  if (!expectedSecrets.some((secret) => suppliedSecret === secret || headerSecret === secret)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (!["POST", "GET"].includes(req.method || "")) {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const result = await runInactiveUsersCampaign();

    return res.status(200).json({
      success: true,
      message: "Inactive users marketing campaign completed",
      timestamp: new Date().toISOString(),
      stats: result,
    });
  } catch (error: any) {
    console.error("Inactive users marketing campaign failed:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Campaign failed",
    });
  }
}
