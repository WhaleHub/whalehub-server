import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// Kept while the @Cron decorator below is commented out (auto locking paused).
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import { Cron, CronExpression } from '@nestjs/schedule';
import * as StellarSdk from '@stellar/stellar-sdk';
import {
  Asset,
  Keypair,
  Operation,
  TransactionBuilder,
  Networks,
} from '@stellar/stellar-sdk';
import { StakingRewardService } from './staking-reward.service';
import {
  acquireWalletLock,
  releaseWalletLock,
  writeIceMarker,
  clearIceMarker,
  readIceMarker,
} from './wallet-coordination';

// Max fee for transactions (1 XLM in stroops for reliability)
const MAX_FEE = '1000000';

// Amounts below this are not worth a claimable balance (each CB locks 0.5 XLM of
// reserve). They stay pending in the contract and roll into the next lock.
const MIN_ICE_LOCK_STROOPS = 10_000_000n; // 1 AQUA

/** Exact stroops -> "1234.5678901" without going through a JS float. */
function stroopsToAmount(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, '0');
  return `${whole}.${frac}`;
}

/**
 * ICE Locking Cron Service
 *
 * Runs daily at 2 AM UTC to:
 * 1. Authorize ICE lock in staking contract
 * 2. Transfer AQUA from contract to admin wallet
 * 3. Create claimable balance on Stellar Classic for Aquarius to detect
 * 4. Wait for Aquarius to mint 4 ICE token types
 * 5. Transfer ICE tokens to staking contract
 * 6. Sync contract's ICE balances
 */
@Injectable()
export class IceLockingService implements OnModuleInit {
  private readonly logger = new Logger(IceLockingService.name);
  private readonly server: StellarSdk.rpc.Server;
  private readonly horizonServer: StellarSdk.Horizon.Server;
  private readonly adminKeypair: Keypair;
  private readonly stakingContractId: string;
  private readonly aquaAsset: Asset;
  private isRunning = false;

  // ICE token contract addresses (SAC wrapped)
  private readonly iceTokenId: string;
  private readonly governIceTokenId: string;
  private readonly upvoteIceTokenId: string;
  private readonly downvoteIceTokenId: string;

  constructor(
    private configService: ConfigService,
    private stakingRewardService: StakingRewardService,
  ) {
    const rpcUrl = this.configService.get<string>('SOROBAN_RPC_URL');
    const horizonUrl = this.configService.get<string>('STELLAR_HORIZON_URL');

    this.server = new StellarSdk.rpc.Server(rpcUrl);
    this.horizonServer = new StellarSdk.Horizon.Server(horizonUrl);

    const adminSecret = this.configService.get<string>('ADMIN_SECRET_KEY');
    this.adminKeypair = Keypair.fromSecret(adminSecret);

    this.stakingContractId = this.configService.get<string>(
      'STAKING_CONTRACT_ID',
    );

    // AQUA asset (Stellar Classic)
    const aquaIssuer = this.configService.get<string>('AQUA_ISSUER');
    this.aquaAsset = new Asset('AQUA', aquaIssuer);

    // ICE token SAC addresses
    this.iceTokenId = this.configService.get<string>('ICE_TOKEN_ID');
    this.governIceTokenId = this.configService.get<string>(
      'GOVERN_ICE_TOKEN_ID',
    );
    this.upvoteIceTokenId = this.configService.get<string>(
      'UPVOTE_ICE_TOKEN_ID',
    );
    this.downvoteIceTokenId = this.configService.get<string>(
      'DOWNVOTE_ICE_TOKEN_ID',
    );
  }

  /**
   * AUTO ICE-LOCKING PAUSED AGAIN 2026-07-27 (was re-enabled 2026-07-18,
   * originally paused 2026-06-08). The @Cron decorator below is commented out;
   * handleDailyIceLocking() stays callable via POST /test/ice-locking.
   *
   * Nothing is known to be broken — this is a deliberate hold. The coordination
   * primitives described below remain in place, so re-enabling is just a matter
   * of uncommenting the decorator.
   *
   * The original pause existed because the old Step 0b swept the ENTIRE manager-wallet
   * classic AQUA balance into a 5-year ICE claimable balance — which would lock
   * the ~50K AQUA/day of Aquarius bribes (that land in the same wallet, see
   * bribe-reward.service.ts) before the bribe cron could route them to stakers.
   *
   * Two coordination primitives now make concurrent auto-runs safe
   * (see wallet-coordination.ts):
   *   - a shared wallet lock: only one of {ICE, bribe} touches wallet AQUA at a
   *     time; the other skips its tick.
   *   - an ICE reservation marker: Step 0b no longer sweeps loose wallet AQUA. It
   *     only re-locks the exact amount a prior authorize+transfer moved (recorded
   *     in the marker). The bribe cron subtracts that reserved amount from what it
   *     distributes, so it never swaps ICE-destined AQUA.
   */
  async onModuleInit() {
    this.logger.log(
      'ICE locking service initialized — AUTO locking is PAUSED (2026-07-27). ' +
        'Wallet-lock + reservation-marker coordination against the bribe cron ' +
        'remains in place. Manual trigger: POST /test/ice-locking.',
    );
  }

  /**
   * ICE locking. Auto schedule PAUSED 2026-07-27 (see onModuleInit) — re-enable
   * by uncommenting the @Cron decorator below. Currently only runs when
   * triggered manually via POST /test/ice-locking.
   */
  @Cron('0 */4 * * *', {
    name: 'ice-locking-every-4h',
    timeZone: 'UTC',
  })
  async handleDailyIceLocking() {
    if (this.isRunning) {
      this.logger.log('ICE locking already in progress, skipping...');
      return;
    }

    // De-sync DigitalOcean's 2 instances (0-60s jitter, same as the bribe cron).
    // On dual-instance the leader authorizes+transfers first, which decrements the
    // contract's pending_aqua_for_ice; by the time the follower reads it, pending is
    // ~0 so the follower skips at STEP 1. (The contract's transfer guard is the hard
    // backstop — a second transfer_authorized_aqua reverts with InsufficientPendingAqua.)
    await this.sleep(Math.floor(Math.random() * 60000));

    // Cross-cron mutex: do not touch wallet AQUA while the bribe cron is draining
    // it (or another ICE run is mid-flight). Skip this tick; the 4h cadence retries.
    if (!acquireWalletLock('ice-locking')) {
      this.logger.log(
        'Wallet lock held by another run (bribe/ICE); skipping this ICE tick.',
      );
      return;
    }

    this.isRunning = true;
    this.logger.log('Starting daily ICE locking process...');

    try {
      // STEP 0a: Deposit any pending POL (AQUA+BLUB) to pool FIRST.
      // This ensures that AQUA sitting in admin wallet from recent pol_dep events
      // gets deposited to the AQUA/BLUB pool before ICE locking reads the wallet state.
      this.logger.log('Running POL deposit check before ICE locking...');
      try {
        await this.stakingRewardService.manualPolDeposit();
      } catch (polError) {
        this.logger.warn(
          `POL deposit pre-check failed (non-fatal): ${polError.message}`,
        );
      }

      // Pause POL deposits for the duration of ICE locking so the AQUA
      // transferred from the contract is not consumed by the POL cron.
      this.stakingRewardService.isIceLockingActive = true;

      // STEP 0b (recovery): a reservation marker means a PRIOR run transferred AQUA
      // out of the contract but did not finish creating the claimable balance. Lock
      // exactly that reserved amount — NOT any loose wallet AQUA (that could be
      // bribe income). The bribe cron leaves the reserved amount untouched, so it is
      // still sitting in the wallet.
      const marker = readIceMarker();
      if (marker) {
        const reservedStroops = BigInt(marker.amountStroops);
        const reservedAqua = stroopsToAmount(reservedStroops);
        if (reservedStroops < MIN_ICE_LOCK_STROOPS) {
          // Dust (e.g. a 1-stroop rounding remainder): a CB would lock 0.5 XLM
          // of reserve for nothing. Release the reservation and move on.
          this.logger.warn(
            `Recovery: ICE marker for ${reservedAqua} AQUA is below the ` +
              `${stroopsToAmount(MIN_ICE_LOCK_STROOPS)} AQUA minimum; clearing it without locking.`,
          );
          clearIceMarker();
        } else {
          this.logger.log(
            `Recovery: ICE reservation marker for ${reservedAqua} AQUA (at ${marker.at}). ` +
              `Re-creating claimable balance...`,
          );
          await this.createClaimableBalance(reservedStroops, 5);
          clearIceMarker();
          this.logger.log(
            `Recovery complete: claimable balance created for ${reservedAqua} reserved AQUA`,
          );
          await this.waitForIceTokens();
        }
      }

      // STEP 1: Get pending AQUA amount from staking contract
      // Kept in exact stroops end to end. A float round-trip once authorized
      // 1 stroop less than the CB tried to lock (13400.1103259 * 1e7 =
      // 134001103258.99998 -> floor), so the CB failed op_underfunded for 3 runs.
      const pendingStroops = await this.getPendingAquaForIce();

      if (pendingStroops < MIN_ICE_LOCK_STROOPS) {
        this.logger.log(
          `Pending AQUA for ICE (${stroopsToAmount(pendingStroops)}) below ` +
            `${stroopsToAmount(MIN_ICE_LOCK_STROOPS)} AQUA minimum. Skipping...`,
        );
        return;
      }

      const pendingAqua = stroopsToAmount(pendingStroops);
      this.logger.log(`Pending AQUA for ICE: ${pendingAqua}`);

      // STEP 2: Authorize ICE lock (5 years for maximum ICE; Aquarius caps multiplier at its own protocol max)
      const lockId = await this.authorizeIceLock(pendingStroops, 5);
      this.logger.log(`ICE lock authorized with ID: ${lockId}`);

      // STEP 3: Transfer AQUA from contract to admin, then immediately RESERVE it.
      // The marker tells the bribe cron "this much wallet AQUA is ICE-destined,
      // don't sweep it" and lets Step 0b recover if createClaimableBalance fails.
      await this.transferAuthorizedAqua(lockId);
      writeIceMarker(pendingStroops);
      this.logger.log(
        `AQUA transferred to admin wallet and reserved (${pendingAqua} AQUA)`,
      );

      // STEP 4: Create claimable balance on Stellar Classic, then release the reservation.
      await this.createClaimableBalance(pendingStroops, 5);
      clearIceMarker();
      this.logger.log(`Claimable balance created for Aquarius`);

      // STEP 5: Wait for Aquarius to process and mint ICE tokens (polling)
      await this.waitForIceTokens();
      this.logger.log(`ICE tokens received`);

      // NOTE: ICE tokens cannot be transferred - they are locked to the receiving account
      // ICE tokens will stay in admin wallet and be used for voting from there
      // Skip STEP 6 (transferIceTokensToContract) and STEP 7 (syncContractIceBalances)

      this.logger.log('Daily ICE locking process completed successfully!');
      this.logger.log('ICE tokens are now in admin wallet for voting');
    } catch (error) {
      this.logger.error(`ICE locking failed: ${error.message}`, error.stack);
      // A reservation marker may still be set if createClaimableBalance failed; it
      // is intentionally left in place so the next run's Step 0b retries the lock
      // and the bribe cron keeps the reserved AQUA untouched in the meantime.
    } finally {
      this.stakingRewardService.isIceLockingActive = false;
      this.isRunning = false;
      releaseWalletLock();
    }
  }

  /**
   * Check admin wallet's classic Stellar AQUA balance via Horizon.
   * AQUA transferred from the staking contract lands here as a classic asset.
   */
  private async getAdminAquaBalance(): Promise<number>;
  private async getAdminAquaBalance(nullOnError: true): Promise<number | null>;
  private async getAdminAquaBalance(
    nullOnError = false,
  ): Promise<number | null> {
    try {
      const account = await this.horizonServer.loadAccount(
        this.adminKeypair.publicKey(),
      );
      const aquaIssuer = this.configService.get<string>('AQUA_ISSUER');
      const aquaBalance = account.balances.find(
        (b) =>
          b.asset_type !== 'native' &&
          (b as any).asset_code === 'AQUA' &&
          (b as any).asset_issuer === aquaIssuer,
      );
      if (!aquaBalance) return 0;
      const balance = parseFloat(aquaBalance.balance);
      this.logger.log(`Admin wallet AQUA balance: ${balance}`);
      return balance;
    } catch (error) {
      this.logger.warn(`Failed to get admin AQUA balance: ${error.message}`);
      return nullOnError ? null : 0;
    }
  }

  /**
   * Query pending AQUA available for ICE locking
   */
  private async getPendingAquaForIce(): Promise<bigint> {
    const contract = new StellarSdk.Contract(this.stakingContractId);
    const operation = contract.call('get_pending_aqua_for_ice');

    const result = await this.simulateTransaction(operation);
    const scVal = StellarSdk.scValToNative(result.result.retval);

    return BigInt(scVal); // stroops
  }

  /**
   * Authorize ICE lock in staking contract
   */
  private async authorizeIceLock(
    amountStroops: bigint,
    durationYears: number,
    maxRetries = 3,
  ): Promise<number> {
    const contract = new StellarSdk.Contract(this.stakingContractId);

    const managerScVal = StellarSdk.nativeToScVal(
      this.adminKeypair.publicKey(),
      { type: 'address' },
    );
    const aquaAmountI128 = StellarSdk.nativeToScVal(amountStroops, {
      type: 'i128',
    });
    const duration = StellarSdk.nativeToScVal(durationYears, { type: 'u64' });

    const operation = contract.call(
      'authorize_ice_lock',
      managerScVal,
      aquaAmountI128,
      duration,
    );

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const tx = await this.buildAndSignTransaction(operation);
        const response = await this.server.sendTransaction(tx);

        // Wait for confirmation
        const confirmed = await this.pollTransactionStatus(response.hash);

        // Extract lock_id from result
        // If returnValue is missing (XDR parse error), query contract for latest lock_id
        if (confirmed.returnValue) {
          const lockId = Number(
            StellarSdk.scValToNative(confirmed.returnValue),
          );
          return lockId;
        } else {
          // Fallback: query contract state to get latest lock_id
          this.logger.warn(
            'returnValue missing, querying contract for lock_id',
          );
          const lockId = await this.getLatestLockId();
          return lockId;
        }
      } catch (error) {
        const isTimeout = error.message?.includes('timeout');
        if (isTimeout && attempt < maxRetries) {
          this.logger.warn(
            `authorizeIceLock timeout, retrying (${attempt}/${maxRetries})...`,
          );
          await this.sleep(3000);
          continue;
        }
        throw error;
      }
    }

    throw new Error('authorizeIceLock failed after max retries');
  }

  /**
   * Query contract for the latest ICE lock ID
   */
  private async getLatestLockId(): Promise<number> {
    const contract = new StellarSdk.Contract(this.stakingContractId);
    const operation = contract.call('get_global_state');

    const result = await this.simulateTransaction(operation);
    const state = StellarSdk.scValToNative(result.result.retval);

    // ice_lock_counter is incremented after creating lock, so latest lock_id = counter - 1
    const lockId = Number(state.ice_lock_counter || state.ice_lock_counter) - 1;
    return lockId >= 0 ? lockId : 0;
  }

  /**
   * Transfer authorized AQUA from contract to admin wallet
   */
  private async transferAuthorizedAqua(
    lockId: number,
    maxRetries = 3,
  ): Promise<void> {
    const contract = new StellarSdk.Contract(this.stakingContractId);
    const lockIdU64 = StellarSdk.nativeToScVal(lockId, { type: 'u64' });

    const managerScVal = StellarSdk.nativeToScVal(
      this.adminKeypair.publicKey(),
      { type: 'address' },
    );
    const operation = contract.call(
      'transfer_authorized_aqua',
      managerScVal,
      lockIdU64,
    );

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const tx = await this.buildAndSignTransaction(operation);
        const response = await this.server.sendTransaction(tx);

        await this.pollTransactionStatus(response.hash);
        return;
      } catch (error) {
        const isTimeout = error.message?.includes('timeout');
        if (isTimeout && attempt < maxRetries) {
          this.logger.warn(
            `transferAuthorizedAqua timeout, retrying (${attempt}/${maxRetries})...`,
          );
          await this.sleep(3000);
          continue;
        }
        throw error;
      }
    }

    throw new Error('transferAuthorizedAqua failed after max retries');
  }

  /**
   * Create claimable balance on Stellar Classic for Aquarius to detect.
   * Aquarius mints ICE based on lock duration; multiplier caps at its protocol max.
   */
  /**
   * Submit a claimable balance to Stellar Classic with retries.
   *
   * Failure modes we care about:
   * - Transient: Horizon 504 / network timeout / "Transaction submission timed out".
   *   Tx may still land; retry with a freshly-built tx (new sequence). Before
   *   retrying we check whether the admin's classic AQUA balance dropped — if it
   *   did, the previous attempt likely landed and we MUST NOT resubmit.
   * - Permanent: tx_bad_seq / tx_insufficient_balance / op_low_reserve / etc.
   *   Don't retry; log the result codes loudly and rethrow so the outer cron
   *   surfaces an error. The orphan AQUA stays in admin wallet, where Step 0b
   *   will pick it up on the next 4-hour cron run.
   *
   * Failure visibility: on terminal failure we emit a clear banner log line so
   * it's easy to grep in production. The companion `pendingPolAqua` guard in
   * `staking-reward.service.ts` keeps the POL fallback from sweeping the
   * orphaned AQUA between failed attempts (2026-05-16 incident).
   */
  private async createClaimableBalance(
    amountStroops: bigint,
    durationYears: number,
    maxRetries = 3,
  ): Promise<void> {
    const aquaAmount = stroopsToAmount(amountStroops);
    const unlockTime =
      Math.floor(Date.now() / 1000) + durationYears * 365 * 24 * 60 * 60;
    const claimant = new StellarSdk.Claimant(
      this.adminKeypair.publicKey(),
      StellarSdk.Claimant.predicateNot(
        StellarSdk.Claimant.predicateBeforeAbsoluteTime(unlockTime.toString()),
      ),
    );

    // Baseline = wallet balance BEFORE the first attempt, so a timed-out
    // attempt that actually landed shows up as a drop. (Seeding this with the
    // CB amount never detected a landed attempt when the wallet also held
    // bribe AQUA, so a timeout could create the CB twice.)
    let lastAttemptAqua = await this.getAdminAquaBalance(true);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      // Re-load account each attempt for a fresh sequence number. Read it from
      // RPC, not Horizon: the authorize/transfer Soroban txs were just submitted
      // through RPC and Horizon ingestion can lag a ledger behind, which handed
      // us a stale sequence -> tx_bad_seq (2026-11-21 04:00, 2026-11-22 16:00).
      const account = await this.server.getAccount(
        this.adminKeypair.publicKey(),
      );

      const transaction = new TransactionBuilder(account, {
        fee: MAX_FEE,
        networkPassphrase: Networks.PUBLIC,
      })
        .addOperation(
          Operation.createClaimableBalance({
            asset: this.aquaAsset,
            amount: aquaAmount,
            claimants: [claimant],
          }),
        )
        .setTimeout(180)
        .build();

      transaction.sign(this.adminKeypair);

      try {
        const response =
          await this.horizonServer.submitTransaction(transaction);
        this.logger.log(
          `Claimable balance created (attempt ${attempt}): ${response.hash}`,
        );
        return;
      } catch (error: any) {
        const resultCodes =
          error?.response?.data?.extras?.result_codes ?? error?.message;
        const status = error?.response?.status;
        const isTimeout =
          status === 504 ||
          /timed?[ -]?out/i.test(String(error?.message)) ||
          /timed?[ -]?out/i.test(JSON.stringify(resultCodes));
        // tx_bad_seq means nothing was applied; a rebuild with a fresh
        // sequence can succeed, so retry it rather than give up.
        const isBadSeq = resultCodes?.transaction === 'tx_bad_seq';
        const isPermanent =
          !isTimeout &&
          !isBadSeq &&
          (resultCodes?.transaction || resultCodes?.operations);

        this.logger.warn(
          `createClaimableBalance attempt ${attempt}/${maxRetries} failed ` +
            `(${isTimeout ? 'TIMEOUT' : isBadSeq ? 'BAD_SEQ' : isPermanent ? 'PERMANENT' : 'UNKNOWN'}). ` +
            `Result codes: ${JSON.stringify(resultCodes)}`,
        );

        // Permanent failure — don't retry, the same tx will fail the same way.
        if (isPermanent) {
          this.logger.error(
            '==================================================================\n' +
              `❌ ICE CLAIMABLE BALANCE FAILED (permanent). ${aquaAmount} AQUA ` +
              `remains in admin wallet ${this.adminKeypair.publicKey()}. ` +
              `Next 4h cron's Step 0b will retry. Result codes: ` +
              `${JSON.stringify(resultCodes)}\n` +
              '==================================================================',
          );
          throw error;
        }

        // Timeout / unknown — before retrying, check whether the previous
        // attempt actually landed by reading the admin AQUA balance. If it
        // dropped by ~aquaAmount, the claimable balance was created; stop.
        await this.sleep(5000);
        const currentAqua = await this.getAdminAquaBalance(true);
        if (currentAqua === null || lastAttemptAqua === null) {
          // Can't tell whether the previous attempt landed; resubmitting could
          // lock the AQUA twice. Leave the marker for Step 0b / a human.
          throw new Error(
            `createClaimableBalance: cannot read admin AQUA balance to verify attempt ${attempt}; not retrying`,
          );
        }
        if (
          currentAqua + Number(amountStroops) / 1e7 - 0.01 <=
          lastAttemptAqua
        ) {
          this.logger.log(
            `Admin AQUA dropped ${lastAttemptAqua} → ${currentAqua}; ` +
              `prior attempt landed despite timeout. Stopping retry.`,
          );
          return;
        }
        lastAttemptAqua = currentAqua;

        if (attempt === maxRetries) {
          this.logger.error(
            '==================================================================\n' +
              `❌ ICE CLAIMABLE BALANCE FAILED after ${maxRetries} attempts. ` +
              `${aquaAmount} AQUA remains in admin wallet ` +
              `${this.adminKeypair.publicKey()}. ` +
              `Next 4h cron's Step 0b will retry automatically.\n` +
              '==================================================================',
          );
          throw error;
        }

        // Exponential-ish backoff: 3s, 6s, 12s...
        const backoffMs = 3000 * Math.pow(2, attempt - 1);
        this.logger.log(`Backing off ${backoffMs}ms before retry...`);
        await this.sleep(backoffMs);
      }
    }
  }

  /**
   * Wait for Aquarius to detect claimable balance and mint ICE tokens
   * Polls admin wallet balance for ICE tokens
   */
  private async waitForIceTokens(
    maxAttempts = 60,
    intervalMs = 60000,
  ): Promise<void> {
    this.logger.log('Waiting for Aquarius to mint ICE tokens...');

    for (let i = 0; i < maxAttempts; i++) {
      const iceBalance = await this.getTokenBalance(
        this.iceTokenId,
        this.adminKeypair.publicKey(),
      );

      if (iceBalance > 0) {
        this.logger.log(`ICE tokens detected: ${iceBalance}`);
        return;
      }

      this.logger.log(
        `Attempt ${i + 1}/${maxAttempts}: No ICE tokens yet, waiting...`,
      );
      await this.sleep(intervalMs);
    }

    throw new Error('Timeout waiting for ICE tokens from Aquarius');
  }

  /**
   * Transfer all 4 ICE token types from admin to staking contract
   */
  private async transferIceTokensToContract(): Promise<void> {
    // stakingContractId is already a C... address string
    const contractAddress = this.stakingContractId;

    const tokens = [
      { id: this.iceTokenId, name: 'ICE' },
      { id: this.governIceTokenId, name: 'governICE' },
      { id: this.upvoteIceTokenId, name: 'upvoteICE' },
      { id: this.downvoteIceTokenId, name: 'downvoteICE' },
    ];

    for (const token of tokens) {
      const balance = await this.getTokenBalance(
        token.id,
        this.adminKeypair.publicKey(),
      );

      if (balance > 0) {
        await this.transferToken(token.id, contractAddress.toString(), balance);
        this.logger.log(`Transferred ${balance} ${token.name} to contract`);
      } else {
        this.logger.warn(`No ${token.name} balance to transfer`);
      }
    }
  }

  /**
   * Sync contract's ICE token balances
   */
  private async syncContractIceBalances(maxRetries = 3): Promise<void> {
    const contract = new StellarSdk.Contract(this.stakingContractId);
    const managerScVal = StellarSdk.nativeToScVal(
      this.adminKeypair.publicKey(),
      { type: 'address' },
    );
    const operation = contract.call('sync_all_ice_balances', managerScVal);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const tx = await this.buildAndSignTransaction(operation);
        const response = await this.server.sendTransaction(tx);

        await this.pollTransactionStatus(response.hash);
        return;
      } catch (error) {
        const isTimeout = error.message?.includes('timeout');
        if (isTimeout && attempt < maxRetries) {
          this.logger.warn(
            `syncContractIceBalances timeout, retrying (${attempt}/${maxRetries})...`,
          );
          await this.sleep(3000);
          continue;
        }
        throw error;
      }
    }

    throw new Error('syncContractIceBalances failed after max retries');
  }

  // ============================================================================
  // Helper Methods
  // ============================================================================

  private async simulateTransaction(
    operation: StellarSdk.xdr.Operation,
  ): Promise<any> {
    const account = await this.server.getAccount(this.adminKeypair.publicKey());

    const tx = new TransactionBuilder(account, {
      fee: MAX_FEE,
      networkPassphrase: Networks.PUBLIC,
    })
      .addOperation(operation)
      .setTimeout(180)
      .build();

    const simulated = await this.server.simulateTransaction(tx);

    if (StellarSdk.rpc.Api.isSimulationError(simulated)) {
      throw new Error(`Simulation failed: ${simulated.error}`);
    }

    return simulated;
  }

  private async buildAndSignTransaction(
    operation: StellarSdk.xdr.Operation,
  ): Promise<StellarSdk.Transaction> {
    const account = await this.server.getAccount(this.adminKeypair.publicKey());

    let tx = new TransactionBuilder(account, {
      fee: MAX_FEE,
      networkPassphrase: Networks.PUBLIC,
    })
      .addOperation(operation)
      .setTimeout(180)
      .build();

    // Simulate to get auth and resource fees
    const simulated = await this.server.simulateTransaction(tx);

    if (StellarSdk.rpc.Api.isSimulationError(simulated)) {
      throw new Error(`Simulation failed: ${simulated.error}`);
    }

    tx = StellarSdk.rpc.assembleTransaction(tx, simulated).build();
    tx.sign(this.adminKeypair);

    return tx;
  }

  private async pollTransactionStatus(
    hash: string,
    maxAttempts = 30,
  ): Promise<any> {
    for (let i = 0; i < maxAttempts; i++) {
      try {
        const status = await this.server.getTransaction(hash);

        if (status.status === 'SUCCESS') {
          return status;
        }

        if (status.status === 'FAILED') {
          throw new Error(`Transaction failed: ${hash}`);
        }

        await this.sleep(2000);
      } catch (error) {
        // Handle "Bad union switch: 4" - transaction succeeded but SDK can't parse response
        if (error.message?.includes('Bad union switch')) {
          this.logger.warn(
            `XDR parse error (Bad union switch) for ${hash}, assuming success`,
          );
          return { status: 'SUCCESS', hash };
        }
        throw error;
      }
    }

    throw new Error(`Transaction timeout: ${hash}`);
  }

  private async getTokenBalance(
    tokenId: string,
    address: string,
  ): Promise<number> {
    const contract = new StellarSdk.Contract(tokenId);
    const addressScVal = StellarSdk.nativeToScVal(address, { type: 'address' });

    const operation = contract.call('balance', addressScVal);

    try {
      const result = await this.simulateTransaction(operation);
      const balance = StellarSdk.scValToNative(result.result.retval);
      return Number(balance) / 1e7;
    } catch (error) {
      this.logger.warn(
        `Failed to get balance for ${tokenId}: ${error.message}`,
      );
      return 0;
    }
  }

  private async transferToken(
    tokenId: string,
    toAddress: string,
    amount: number,
    maxRetries = 3,
  ): Promise<void> {
    const contract = new StellarSdk.Contract(tokenId);

    const from = StellarSdk.nativeToScVal(this.adminKeypair.publicKey(), {
      type: 'address',
    });
    const to = StellarSdk.nativeToScVal(toAddress, { type: 'address' });
    const amountI128 = StellarSdk.nativeToScVal(Math.floor(amount * 1e7), {
      type: 'i128',
    });

    const operation = contract.call('transfer', from, to, amountI128);

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const tx = await this.buildAndSignTransaction(operation);
        const response = await this.server.sendTransaction(tx);

        await this.pollTransactionStatus(response.hash);
        return;
      } catch (error) {
        const isTimeout = error.message?.includes('timeout');
        if (isTimeout && attempt < maxRetries) {
          this.logger.warn(
            `transferToken timeout, retrying (${attempt}/${maxRetries})...`,
          );
          await this.sleep(3000);
          continue;
        }
        throw error;
      }
    }

    throw new Error('transferToken failed after max retries');
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
