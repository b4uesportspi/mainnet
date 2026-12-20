import { db, pool } from "../db.js";
import { users, redemptionRequests, tokenTransactions, systemSettings } from "../../shared/schema.js";
import { eq, sql } from "drizzle-orm";
import { piNetworkService } from "./pi-network.js";

export class RedemptionEngine {
  private async ensureRedemptionIdentityColumns() {
    await db.execute(sql`
      ALTER TABLE redemption_requests ADD COLUMN IF NOT EXISTS pi_uid text;
      ALTER TABLE redemption_requests ALTER COLUMN wallet_address DROP NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_redemption_requests_pi_uid ON redemption_requests(pi_uid);
    `);
  }

  /**
   * Fetch a system setting by key with a fallback
   */
  async getSetting(key: string, fallback: string): Promise<string> {
    const [setting] = await db.select().from(systemSettings).where(eq(systemSettings.key, key)).limit(1);
    return setting ? setting.value : fallback;
  }

  /**
   * Request B4UT to Pi Redemption
   */
  async requestRedemption(userId: string, b4utAmount: number) {
    if (b4utAmount <= 0) {
      throw new Error("Amount must be greater than zero.");
    }

    // 1. Verify User Balance
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);

    if (!user || (user.tokens || 0) < b4utAmount) {
      throw new Error("Insufficient B4UT balance.");
    }

    if (!user.piUID) {
      throw new Error("Verified Pi UID is required for redemption. Please log in with Pi Network again.");
    }

    await this.ensureRedemptionIdentityColumns();

    // 2. Calculate Pi Output
    const rateStr = await this.getSetting('b4ut_to_pi_rate', '1000'); // 1000 B4UT = 1 Pi
    const rate = parseFloat(rateStr) || 1000;
    const piAmount = b4utAmount / rate;

    // 3. Create Pending Redemption Request
    const [request] = await db.insert(redemptionRequests).values({
      userId,
      b4utAmount,
      piAmount: piAmount.toString(),
      piUID: user.piUID,
      walletAddress: user.walletAddress || null,
      status: 'pending'
    }).returning();

    // 4. Burn B4UT Tokens
    await db.insert(tokenTransactions).values({
      userId,
      amount: -b4utAmount,
      type: 'redemption',
      description: `Redeemed ${b4utAmount} B4UT for ${piAmount} Pi`,
      referenceId: request.id
    });

    // 5. Update user's active tokens
    await db.update(users)
      .set({ tokens: (user.tokens || 0) - b4utAmount })
      .where(eq(users.id, userId));

    return request;
  }

  /**
   * Admin approves a redemption request and executes the A2U Pi payout
   */
  async approveRedemption(requestId: string, adminNotes: string) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const requestResult = await client.query(
        `SELECT * FROM redemption_requests WHERE id = $1 FOR UPDATE`,
        [requestId]
      );
      if (requestResult.rows.length === 0) {
        await client.query('ROLLBACK');
        throw new Error("Redemption request not found.");
      }

      const request = requestResult.rows[0];
      if (request.status !== 'pending') {
        await client.query('ROLLBACK');
        throw new Error("Redemption request has already been processed.");
      }

      const userResult = await client.query(
        `SELECT id, pi_uid, wallet_address FROM app_users WHERE id = $1`,
        [request.user_id]
      );
      const user = userResult.rows[0];
      const piUID = request.pi_uid || user?.pi_uid;

      if (!piUID || Number(request.pi_amount) <= 0) {
        await client.query('ROLLBACK');
        throw new Error("A valid Pi account and redemption amount are required.");
      }

      if (!request.wallet_address && user?.wallet_address) {
        await client.query(
          `UPDATE redemption_requests SET wallet_address = $1, updated_at = now() WHERE id = $2`,
          [user.wallet_address, requestId]
        );
      }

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

      const updatedResult = await client.query(
        `UPDATE redemption_requests
         SET status = 'completed',
             txid = $1,
             admin_notes = $2,
             updated_at = now()
         WHERE id = $3
         RETURNING *`,
        [a2uResult.txid, adminNotes || `A2U payment sent. TxID: ${a2uResult.txid}`, requestId]
      );

      await client.query('COMMIT');
      return updatedResult.rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  
  /**
   * Admin rejects a redemption request (Refunds B4UT)
   */
  async rejectRedemption(requestId: string, adminNotes: string) {
    const [request] = await db.select().from(redemptionRequests).where(eq(redemptionRequests.id, requestId)).limit(1);

    if (!request || request.status !== 'pending') {
      throw new Error("Invalid request or already processed.");
    }

    // 1. Mark as rejected
    const [updated] = await db.update(redemptionRequests)
      .set({
        status: 'rejected',
        adminNotes,
        updatedAt: new Date()
      })
      .where(eq(redemptionRequests.id, requestId))
      .returning();

    // 2. Refund B4UT Tokens
    await db.insert(tokenTransactions).values({
      userId: request.userId,
      amount: request.b4utAmount,
      type: 'redemption_refund',
      description: `Refund for rejected redemption request`,
      referenceId: request.id
    });

    // 3. Update user balance
    const [user] = await db.select().from(users).where(eq(users.id, request.userId)).limit(1);
    
    if (user) {
      await db.update(users)
        .set({ tokens: (user.tokens || 0) + request.b4utAmount })
        .where(eq(users.id, request.userId));
    }

    return updated;
  }
}

export const redemptionEngine = new RedemptionEngine();
