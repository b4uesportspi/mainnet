import axios from 'axios';
import dotenv from 'dotenv';
import { createHash } from 'node:crypto';
import { pool } from '../db.js';
import { assertCompletedA2UPayment } from './pi-a2u-validation.js';
// @ts-ignore — pi-backend has no type declarations
import PiNetworkPkg from 'pi-backend';
// pi-backend exports as CJS — handle both default and named export
const PiNetwork = (PiNetworkPkg as any).default || PiNetworkPkg;

dotenv.config();

const PI_API_BASE = 'https://api.minepi.com';
const SERVER_API_KEY = process.env.PI_SERVER_API_KEY || 'your_pi_server_api_key_here';
const WALLET_PRIVATE_SEED = process.env.WALLET_PRIVATE_SEED || '';
const isSandboxMode = process.env.PI_SANDBOX_MODE === 'true';
const isMainnetA2UEnabled = process.env.PI_A2U_MAINNET_ENABLED === 'true';

// Official pi-backend SDK instance — used for A2U payments (requires WALLET_PRIVATE_SEED)
let piBackendClient: any = null;
function getPiBackendClient() {
  if (!piBackendClient && SERVER_API_KEY && WALLET_PRIVATE_SEED) {
    try {
      piBackendClient = new PiNetwork(SERVER_API_KEY, WALLET_PRIVATE_SEED);
      console.log('✅ pi-backend SDK client initialized (A2U payments ready)');
    } catch (e: any) {
      console.error('❌ Failed to init pi-backend SDK:', e.message);
    }
  }
  return piBackendClient;
}

export interface PiUser {
  uid: string;
  username: string;
  roles: string[];
  wallet_address?: string; // Wallet address from Pi Network
}

export interface PaymentArgs {
  amount: number;
  memo: string;
  metadata: Record<string, any>;
  uid: string;  // Pi Network user UID
}

export interface PaymentData {
  amount: number;
  memo: string;
  metadata: {
    type: 'backend';
    userId: string;
    packageId: string;
    gameAccount: Record<string, string>;
    [key: string]: any;
  };
}

export interface PaymentDTO {
  identifier: string;
  user_uid: string;
  amount: number;
  memo: string;
  metadata: Record<string, any>;
  from_address: string;
  to_address: string;
  direction: 'user_to_app' | 'app_to_user';
  created_at: string;
  network: 'Pi Network' | 'Pi Testnet';
  status: {
    developer_approved: boolean;
    transaction_verified: boolean;
    developer_completed: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction: null | {
    txid: string;
    verified: boolean;
    _link: string;
  };
}

export interface AdDTO {
  identifier: string;
  type: 'rewarded' | 'interstitial';
  mediator_ack_status: 'granted' | 'revoked' | 'failed' | null;
  mediator_granted_at: string | null;
  mediator_revoked_at: string | null;
}

export interface AppStakingData {
  effective_stake: number;
  base_stake: number;
  boost_multiplier: number;
  staked_at: string | null;
  app_id?: string;
  user_uid?: string;
}

export interface InAppNotificationItem {
  title: string;
  body: string;
  user_uid: string;
  subroute: string;
}

export interface InAppNotificationResponse {
  success: boolean;
  delivered_notifications?: Array<{
    id: string;
    title: string;
    body: string;
    user_uid: string;
    subroute: string;
    seen_at: string | null;
    dismissed_at: string | null;
  }>;
  error?: string;
}

export class PiNetworkService {
  private apiKey: string;

  constructor() {
    this.apiKey = SERVER_API_KEY!;
    console.log('🔑 Pi Network Service initialized');
    console.log('🔑 Sandbox mode:', isSandboxMode ? 'ENABLED (sandbox behavior)' : 'DISABLED (mainnet mode)');
  }

  async verifyAccessToken(accessToken: string): Promise<PiUser | null> {
    try {
      const response = await axios.get(`${PI_API_BASE}/v2/me`, {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
        },
      });
      return response.data;
    } catch (error) {
      console.error('Pi Network token verification failed');
      return null;
    }
  }

  // Fetch user's wallet address using access token with wallet_address scope
  async getUserWalletAddress(accessToken: string): Promise<string | null> {
    try {
      const response = await axios.get(`${PI_API_BASE}/v2/me/wallet_address`, {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
        },
      });
      
      if (response.data && response.data.address) {
        console.log('Pi wallet address fetched successfully');
        return response.data.address;
      }
      
      return null;
    } catch (error: any) {
      console.error('Failed to fetch wallet address:', error.message);
      if (error.response?.data) {
        console.error('Error details:', JSON.stringify(error.response.data, null, 2));
      }
      return null;
    }
  }

  async approvePayment(paymentId: string): Promise<boolean> {
    try {
      console.log('🔄 Approving payment with Pi Network API...');
      console.log('📡 Payment ID:', paymentId);
      console.log('🌐 Using REAL Pi Network API for payment approval');

      const response = await axios.post(
        `${PI_API_BASE}/v2/payments/${paymentId}/approve`,
        {},
        {
          headers: {
            'Authorization': `Key ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
        }
      );

      console.log('✅ Payment approval successful:', response.data);
      return true;
    } catch (error: any) {
      console.error('❌ Payment approval failed:', error.message);
      if (error.response) {
        console.error('❌ Response status:', error.response.status);
        console.error('❌ Response data:', JSON.stringify(error.response.data, null, 2));
        console.error('❌ Response headers:', error.response.headers);
      } else if (error.request) {
        console.error('❌ No response received:', error.request);
      } else {
        console.error('❌ Request setup error:', error.message);
      }
      return false;
    }
  }

  async completePayment(paymentId: string, txid: string): Promise<boolean> {
    try {
      console.log('🌐 Using REAL Pi Network API for payment completion');

      await axios.post(
        `${PI_API_BASE}/v2/payments/${paymentId}/complete`,
        { txid },
        {
          headers: {
            'Authorization': `Key ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
        }
      );
      return true;
    } catch (error) {
      console.error('Payment completion failed:', error instanceof Error ? error.message : 'Pi API request failed');
      return false;
    }
  }

  async getPayment(paymentId: string): Promise<PaymentDTO | null> {
    try {
      console.log('🌐 Using REAL Pi Network API for getPayment');

      const response = await axios.get(`${PI_API_BASE}/v2/payments/${paymentId}`, {
        headers: {
          'Authorization': `Key ${this.apiKey}`,
        },
      });

      // Validate that response data exists and is an object
      if (!response.data || typeof response.data !== 'object') {
        console.error('Get payment failed: Invalid response data', response.data);
        return null;
      }

      return response.data;
    } catch (error: any) {
      console.error('Get payment failed:', error.response?.data || error.message);
      // Return null instead of throwing to allow graceful handling
      return null;
    }
  }

  // Step 1: Create A2U Payment using official pi-backend SDK
  async createA2UPayment(paymentArgs: PaymentArgs): Promise<string | null> {
    console.log('Creating A2U payment', { amount: paymentArgs.amount });
    const client = getPiBackendClient();
    if (!client) {
      console.error('❌ pi-backend SDK not initialized — check WALLET_PRIVATE_SEED env var');
      return null;
    }
    try {
      const paymentData = {
        amount: paymentArgs.amount,
        memo: paymentArgs.memo,
        metadata: paymentArgs.metadata,
        uid: paymentArgs.uid,
      };
      const paymentId = await client.createPayment(paymentData);
      console.log('✅ A2U payment created, paymentId:', paymentId);
      return paymentId;
    } catch (error: any) {
      console.error('❌ A2U createPayment failed:', error.message);
      if (error.response?.data) console.error('Pi API error:', JSON.stringify(error.response.data));
      if (error.response?.data?.error === 'feature_not_available') {
        const unavailableError = new Error('Pi Network A2U payments are not enabled for this app.');
        (unavailableError as any).code = 'PI_A2U_FEATURE_NOT_AVAILABLE';
        throw unavailableError;
      }
      return null;
    }
  }

  // Step 2: Submit A2U Payment to Pi Blockchain (signs with WALLET_PRIVATE_SEED)
  async submitPaymentToBlockchain(paymentId: string): Promise<string | null> {
    console.log('submitPaymentToBlockchain paymentId:', paymentId);
    const client = getPiBackendClient();
    if (!client) {
      console.error('❌ pi-backend SDK not initialized');
      return null;
    }
    try {
      const txid = await client.submitPayment(paymentId);
      console.log('✅ A2U payment submitted to blockchain, txid:', txid);
      return txid;
    } catch (error: any) {
      console.error('❌ submitPayment failed:', error.message);
      if (error.response?.data) console.error('Pi API error:', JSON.stringify(error.response.data));
      return null;
    }
  }

  // Step 3: Complete A2U Payment in Pi Server
  async completePaymentInServer(paymentId: string, txid: string): Promise<any | null> {
    console.log('completePaymentInServer paymentId:', paymentId, 'txid:', txid);
    const client = getPiBackendClient();
    if (!client) {
      console.error('❌ pi-backend SDK not initialized');
      return null;
    }
    try {
      const completedPayment = await client.completePayment(paymentId, txid);
      console.log('✅ A2U payment completed:', JSON.stringify(completedPayment?.status));
      return completedPayment;
    } catch (error: any) {
      console.error('❌ completePayment failed:', error.message);
      if (error.response?.data) console.error('Pi API error:', JSON.stringify(error.response.data));
      return null;
    }
  }

  // Full A2U Payment Flow (All 3 Steps) — official pi-backend SDK
  async processFullA2UPayment(
    paymentArgs: PaymentArgs,
    idempotencyKey: string,
  ): Promise<{paymentId: string, txid: string, payment: any}> {
    console.log('Processing A2U payment', { amount: paymentArgs.amount });
    if (!isSandboxMode && !isMainnetA2UEnabled) {
      throw new Error('Mainnet A2U payouts are disabled. Set PI_A2U_MAINNET_ENABLED=true once the app outgoing wallet is approved and funded.');
    }
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 200) {
      throw new Error('A valid A2U idempotency key is required');
    }
    if (!Number.isFinite(paymentArgs.amount) || paymentArgs.amount <= 0 || !paymentArgs.uid.trim()) {
      throw new Error('A2U payout amount and recipient Pi UID must be valid');
    }
    const client = getPiBackendClient();
    if (!client) {
      throw new Error('Pi A2U client is unavailable; check the wallet seed and server API key');
    }

    const expectedNetwork: 'Pi Testnet' | 'Pi Network' = isSandboxMode ? 'Pi Testnet' : 'Pi Network';

    await pool.query(`
      CREATE TABLE IF NOT EXISTS pi_a2u_payouts (
        idempotency_key text PRIMARY KEY,
        request_fingerprint text NOT NULL,
        payment_id text UNIQUE,
        txid text,
        status text NOT NULL CHECK (status IN ('pending', 'created', 'submitted', 'completed')),
        payment jsonb,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pi_a2u_single_active_payout
        ON pi_a2u_payouts ((true))
        WHERE status <> 'completed';
    `);

    const requestFingerprint = createHash('sha256')
      .update(JSON.stringify({
        amount: paymentArgs.amount,
        memo: paymentArgs.memo,
        uid: paymentArgs.uid,
        metadata: paymentArgs.metadata,
      }))
      .digest('hex');
    let payout: any;

    try {
      const dbClient = await pool.connect();
      try {
        await dbClient.query('BEGIN');
        const insertResult = await dbClient.query(
          `INSERT INTO pi_a2u_payouts (idempotency_key, request_fingerprint, status)
           VALUES ($1, $2, 'pending')
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING *`,
          [idempotencyKey, requestFingerprint],
        );
        const insertedFreshRow = insertResult.rows.length > 0;
        const payoutResult = insertedFreshRow
          ? insertResult
          : await dbClient.query(
              'SELECT * FROM pi_a2u_payouts WHERE idempotency_key = $1 FOR UPDATE',
              [idempotencyKey],
            );
        payout = payoutResult.rows[0];
        if (!payout) throw new Error('Could not load the A2U payout record');
        if (payout.request_fingerprint !== requestFingerprint) {
          throw new Error('This A2U idempotency key was already used for a different payout');
        }
        if (payout.status === 'completed') {
          await dbClient.query('COMMIT');
          return {
            paymentId: payout.payment_id,
            txid: payout.txid,
            payment: payout.payment,
          };
        }
        if (!insertedFreshRow && payout.status === 'pending' && !payout.payment_id) {
          const ageMs = Date.now() - new Date(payout.updated_at).getTime();
          if (ageMs < 60_000) {
            throw new Error('An A2U payout with this idempotency key is already in progress; retry shortly');
          }
          await dbClient.query(
            'UPDATE pi_a2u_payouts SET updated_at = NOW() WHERE idempotency_key = $1',
            [idempotencyKey],
          );
        }
        await dbClient.query('COMMIT');
      } catch (claimErr) {
        await dbClient.query('ROLLBACK').catch(() => undefined);
        throw claimErr;
      } finally {
        dbClient.release();
      }

      const incomplete = await client.getIncompleteServerPayments();
      let existingPayment = payout.payment_id
        ? await this.getPayment(payout.payment_id)
        : incomplete?.find((item: any) => item.metadata?.b4uIdempotencyKey === idempotencyKey) || null;

      if (!payout.payment_id && incomplete?.length && !existingPayment) {
        throw new Error('An unrelated Pi A2U payment is incomplete; reconcile it before starting another payout');
      }
      if (payout.payment_id && !existingPayment) {
        throw new Error('Could not retrieve the recorded Pi payment; refusing to create a replacement payout');
      }

      let paymentId = payout.payment_id;
      if (!paymentId && existingPayment) {
        paymentId = existingPayment.identifier;
        const foundTxid = existingPayment.transaction?.txid || null;
        await pool.query(
          `UPDATE pi_a2u_payouts
           SET payment_id = $2, txid = COALESCE(txid, $3), status = $4, updated_at = NOW()
           WHERE idempotency_key = $1`,
          [idempotencyKey, paymentId, foundTxid, foundTxid ? 'submitted' : 'created'],
        );
        payout.payment_id = paymentId;
        payout.txid = payout.txid || foundTxid;
      }

      if (!paymentId) {
        paymentId = await this.createA2UPayment({
          ...paymentArgs,
          metadata: { ...paymentArgs.metadata, b4uIdempotencyKey: idempotencyKey },
        }) || undefined;
        if (!paymentId) throw new Error('Pi did not return an A2U payment ID');
        await pool.query(
          `UPDATE pi_a2u_payouts
           SET payment_id = $2, status = 'created', updated_at = NOW()
           WHERE idempotency_key = $1`,
          [idempotencyKey, paymentId],
        );
      }

      const currentPayment = existingPayment || await this.getPayment(paymentId);
      if (!currentPayment) {
        throw new Error('Could not verify the created Pi payment; refusing to submit an unverified payout');
      }
      if (
        currentPayment.identifier !== paymentId ||
        currentPayment.user_uid !== paymentArgs.uid ||
        currentPayment.direction !== 'app_to_user' ||
        !Number.isFinite(Number(currentPayment.amount)) ||
        Math.abs(Number(currentPayment.amount) - paymentArgs.amount) > 0.00000001 ||
        currentPayment.network !== expectedNetwork ||
        currentPayment.status?.cancelled ||
        currentPayment.status?.user_cancelled
      ) {
        throw new Error('Pi A2U payment details do not match the requested payout');
      }

      if (
        currentPayment.status?.developer_completed === true &&
        currentPayment.status?.transaction_verified === true &&
        currentPayment.transaction?.txid &&
        currentPayment.transaction.verified === true
      ) {
        assertCompletedA2UPayment(currentPayment, {
          identifier: paymentId,
          userUid: paymentArgs.uid,
          amount: paymentArgs.amount,
          txid: currentPayment.transaction.txid,
          expectedNetwork,
        });
        await pool.query(
          `UPDATE pi_a2u_payouts
           SET txid = $2, status = 'completed', payment = $3::jsonb, updated_at = NOW()
           WHERE idempotency_key = $1`,
          [idempotencyKey, currentPayment.transaction.txid, JSON.stringify(currentPayment)],
        );
        return { paymentId, txid: currentPayment.transaction.txid, payment: currentPayment };
      }

      let txid = payout.txid || currentPayment.transaction?.txid || null;
      if (!txid) {
        txid = await this.submitPaymentToBlockchain(paymentId);
        if (!txid) throw new Error('Pi did not return a transaction ID; retry with the same idempotency key');
        await pool.query(
          `UPDATE pi_a2u_payouts
           SET txid = $2, status = 'submitted', updated_at = NOW()
           WHERE idempotency_key = $1`,
          [idempotencyKey, txid],
        );
      }

      const completedPayment = await this.completePaymentInServer(paymentId, txid);
      assertCompletedA2UPayment(completedPayment, {
        identifier: paymentId,
        userUid: paymentArgs.uid,
        amount: paymentArgs.amount,
        txid,
        expectedNetwork,
      });
      await pool.query(
        `UPDATE pi_a2u_payouts
         SET txid = $2, status = 'completed', payment = $3::jsonb, updated_at = NOW()
         WHERE idempotency_key = $1`,
        [idempotencyKey, txid, JSON.stringify(completedPayment)],
      );

      console.log('✅ Full A2U payment completed — txid:', txid);
      return { paymentId, txid, payment: completedPayment };
    } catch (error: any) {
      console.error('❌ Full A2U payment process failed:', error.message);
      if (error.response?.data) console.error('Pi API error detail:', JSON.stringify(error.response.data));
      throw error;
    }
  }

  // Enhanced Server Transfer (For Refunds/Payouts) - Uses full A2U flow
  async createEnhancedServerTransfer(
    userId: string,
    amount: number,
    memo: string,
    metadata: Record<string, any>,
    idempotencyKey: string,
  ): Promise<{paymentId: string, txid: string, payment: any} | null> {
    console.log('Creating A2U server transfer', { amount });

    try {
      // Prepare payment args for A2U transfer
      const paymentArgs: PaymentArgs = {
        amount,
        memo,
        uid: userId,
        metadata: {
          type: 'server-transfer',
          ...metadata
        }
      };

      console.log('Starting A2U server transfer');

      // Use the full A2U payment flow
      const result = await this.processFullA2UPayment(paymentArgs, idempotencyKey);

      if (result) {
        console.log('✅ Server transfer completed successfully');
        console.log('   Payment ID:', result.paymentId);
        console.log('   Transaction ID:', result.txid);
      } else {
        console.error('❌ Server transfer failed');
      }

      return result;
    } catch (error: any) {
      console.error('❌ Server transfer failed:', error.message);
      return null;
    }
  }

  async cancelPayment(paymentId: string): Promise<boolean> {
    try {
      await axios.post(
        `${PI_API_BASE}/v2/payments/${paymentId}/cancel`,
        {},
        {
          headers: {
            'Authorization': `Key ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
        }
      );
      return true;
    } catch (error) {
      console.error('Payment cancellation failed:', error instanceof Error ? error.message : 'Pi API request failed');
      return false;
    }
  }

  async verifyAdStatus(adId: string): Promise<AdDTO | null> {
    try {
      const response = await axios.get(`${PI_API_BASE}/v2/ads_network/status/${adId}`, {
        headers: {
          'Authorization': `Key ${this.apiKey}`,
        },
      });
      return response.data;
    } catch (error) {
      console.error('Ad verification failed:', error instanceof Error ? error.message : 'Pi API request failed');
      return null;
    }
  }

  async isAdRewardGranted(adId: string): Promise<boolean> {
    try {
      const ad = await this.verifyAdStatus(adId);
      if (!ad) {
        console.error('Ad not found or verification failed');
        return false;
      }
      
      // According to Pi Platform documentation, we should only reward users
      // if mediator_ack_status for given ad is "granted"
      return ad.mediator_ack_status === 'granted';
    } catch (error) {
      console.error('Ad reward verification failed:', error instanceof Error ? error.message : 'Pi API request failed');
      return false;
    }
  }

  // New method to fetch only the native Pi balance from Stellar Horizon API
  async getPiBalance(walletAddress: string): Promise<string> {
    try {
      // Pi Network uses the Stellar Horizon API for balance fetching
      const HORIZON_API_BASE = isSandboxMode
        ? 'https://api.testnet.minepi.com'
        : 'https://api.mainnet.minepi.com';
      
      const response = await axios.get(`${HORIZON_API_BASE}/accounts/${walletAddress}`);
      const accountData = response.data;
      
      // Extract native balance only (Pi)
      const piBalance =
        accountData.balances.find((b: any) => b.asset_type === "native")?.balance || "0";
      
      return piBalance;
    } catch (error: any) {
      console.error("Error fetching Pi balance:", error.message);
      return "0";
    }
  }

  // Ecosystem Directory Staking Data API (September 2026 Developer Capability)
  // Queries the effective stake a Pioneer has committed to B4U Esports in the Ecosystem Directory
  async getUserAppStaking(userUid: string): Promise<AppStakingData | null> {
    try {
      console.log('Fetching Ecosystem Directory staking data for Pioneer:', userUid);
      const response = await axios.get(`${PI_API_BASE}/v2/staking/app/users/${userUid}`, {
        headers: {
          'Authorization': `Key ${this.apiKey}`,
        },
        timeout: 5000,
      });

      if (response.data) {
        console.log('✅ Ecosystem Directory Staking data fetched:', response.data);
        return response.data;
      }
      return null;
    } catch (error: any) {
      // 404 or 403 when user has not staked or app awaiting whitelisting
      if (error.response?.status === 404) {
        console.log(`Pioneer ${userUid} has no active Ecosystem Directory stake for this app`);
      } else {
        console.warn('Ecosystem Directory staking check note:', error.response?.data?.message || error.message);
      }
      return null;
    }
  }

  // In-App Notifications API (Platform API v2)
  // Sends push notifications to the Pioneer's Pi App Notification Center
  async sendInAppNotification(notification: InAppNotificationItem): Promise<boolean> {
    try {
      if (!notification.user_uid || !notification.title || !notification.body) {
        console.warn('In-app notification skipped: Missing required notification fields');
        return false;
      }

      // Ensure subroute starts with /
      const subroute = notification.subroute?.startsWith('/') ? notification.subroute : `/${notification.subroute || 'dashboard'}`;

      console.log('📬 Sending Pi In-App Notification to Pioneer:', notification.user_uid, notification.title);
      const response = await axios.post<InAppNotificationResponse>(
        `${PI_API_BASE}/v2/in_app_notifications/notify`,
        {
          notifications: [
            {
              title: notification.title,
              body: notification.body,
              user_uid: notification.user_uid,
              subroute,
            },
          ],
        },
        {
          headers: {
            'Authorization': `Key ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 5000,
        }
      );

      if (response.status === 201 && response.data?.success) {
        console.log('✅ In-App Notification delivered via Pi Network:', response.data.delivered_notifications);
        return true;
      }
      return false;
    } catch (error: any) {
      const errorData = error.response?.data;
      if (errorData?.error && typeof errorData.error === 'string' && errorData.error.includes('not available for this app')) {
        console.log('ℹ️ Pi In-App Notification note: Not yet enabled in Pi Developer Portal for this app');
      } else {
        console.warn('⚠️ Pi In-App Notification note:', errorData?.error || error.message);
      }
      return false;
    }
  }
}

export const piNetworkService = new PiNetworkService();
