import { Connection, PublicKey } from "@solana/web3.js";
import { createHash, randomBytes } from "crypto";
import {
  REDEEMED_RECEIPT_TTL_SECONDS,
  getAtomicStoreMode,
  redeemReceiptAtomically,
} from "./kv-store";
import {
  DEFAULT_DEVNET_RPC,
  DEVNET_USDC_MINT,
  LEASH_PROGRAM_ID,
  MAX_RECEIPT_REMAINING_SLOTS,
  X402_CHALLENGE_AMOUNT,
  X402_MERCHANT_PUBKEY,
  X402_RECEIPT_TTL_SLOTS,
  bytesToHex,
  decodeReceipt,
  decodeVault,
  deriveReceiptPda,
  deriveVaultPda,
  formatX402CanonicalPreimage,
} from "./leash-protocol";

export { MAX_RECEIPT_REMAINING_SLOTS, REDEEMED_RECEIPT_TTL_SECONDS };

export const RESOURCE_PATH = "/api/x402/resource";

export type MintVerificationMode = "strict_expected_mint" | "sandbox_mock_mint";

export interface X402VerifierInput {
  callerMintParam: string | null;
  vaultHeader: string | null;
  nonceHeader: string | null;
  txSigHeader: string | null;
}

export interface X402VerifierResult {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function getConfiguredExpectedMint(): PublicKey {
  const raw = process.env.EXPECTED_MINT?.trim();
  if (!raw) return DEVNET_USDC_MINT;
  return new PublicKey(raw);
}

export function computeChallengeHash(
  mint: PublicKey,
  nonce: string
): {
  preimage: string;
  hashBytes: Uint8Array;
  hashHex: string;
} {
  const preimage = formatX402CanonicalPreimage({
    method: "GET",
    path: RESOURCE_PATH,
    merchant: X402_MERCHANT_PUBKEY.toBase58(),
    mint: mint.toBase58(),
    amount: X402_CHALLENGE_AMOUNT.toString(),
    nonce,
  });
  const digest = createHash("sha256").update(preimage).digest();
  const hashBytes = new Uint8Array(digest);
  return {
    preimage,
    hashBytes,
    hashHex: bytesToHex(hashBytes),
  };
}

function paymentRequiredResult(params: {
  mint: PublicKey;
  mintVerificationMode: MintVerificationMode;
  nonce: string;
  reason?: string;
}): X402VerifierResult {
  const { preimage, hashHex } = computeChallengeHash(params.mint, params.nonce);

  return {
    status: 402,
    headers: {
      "WWW-Authenticate": `x402 realm="leash-devnet", merchant="${X402_MERCHANT_PUBKEY.toBase58()}", mint="${params.mint.toBase58()}", amount="${X402_CHALLENGE_AMOUNT.toString()}", max_ttl_slots="${MAX_RECEIPT_REMAINING_SLOTS.toString()}"`,
      "Cache-Control": "no-store",
    },
    body: {
      status: 402,
      error: "Payment Required",
      reason:
        params.reason ??
        "Submit an on-chain Leash execute_agent_spend transaction settling this challenge and retry with X-402-Vault, X-402-Mint, and X-402-Nonce headers (optional X-402-Tx-Signature is recorded as unverified client telemetry only).",
      replayStore: getAtomicStoreMode(),
      challenge: {
        version: "x402-leash-v2",
        cluster: "devnet",
        programId: LEASH_PROGRAM_ID.toBase58(),
        method: "GET",
        path: RESOURCE_PATH,
        merchant: X402_MERCHANT_PUBKEY.toBase58(),
        mint: params.mint.toBase58(),
        mintVerificationMode: params.mintVerificationMode,
        amount: X402_CHALLENGE_AMOUNT.toString(),
        receiptTtlSlots: Number(X402_RECEIPT_TTL_SLOTS),
        maxReceiptRemainingSlots: Number(MAX_RECEIPT_REMAINING_SLOTS),
        nonce: params.nonce,
        canonicalPreimage: preimage,
        requestHashHex: hashHex,
      },
    },
  };
}

export async function verifyAndRedeemX402Get(
  input: X402VerifierInput
): Promise<X402VerifierResult> {
  const configuredExpectedMint = getConfiguredExpectedMint();
  const allowSandboxMockMint = process.env.ALLOW_SANDBOX_MOCK_MINT === "true";

  const { callerMintParam, vaultHeader, nonceHeader, txSigHeader } = input;

  const fallbackNonce =
    nonceHeader && /^[a-zA-Z0-9_-]{8,64}$/.test(nonceHeader)
      ? nonceHeader
      : randomBytes(12).toString("hex");

  let expectedMint = configuredExpectedMint;
  let mintVerificationMode: MintVerificationMode = "strict_expected_mint";

  if (callerMintParam) {
    let parsedCallerMint: PublicKey;
    try {
      parsedCallerMint = new PublicKey(callerMintParam);
    } catch {
      return paymentRequiredResult({
        mint: configuredExpectedMint,
        mintVerificationMode: "strict_expected_mint",
        nonce: fallbackNonce,
        reason: "Mint mismatch: malformed SPL mint public key in X-402-Mint / ?mint.",
      });
    }

    if (!parsedCallerMint.equals(configuredExpectedMint)) {
      if (!allowSandboxMockMint) {
        return paymentRequiredResult({
          mint: configuredExpectedMint,
          mintVerificationMode: "strict_expected_mint",
          nonce: fallbackNonce,
          reason: `Mint mismatch: caller requested mint ${parsedCallerMint.toBase58()}, but server strictly enforces EXPECTED_MINT ${configuredExpectedMint.toBase58()} (ALLOW_SANDBOX_MOCK_MINT !== "true").`,
        });
      }
      expectedMint = parsedCallerMint;
      mintVerificationMode = "sandbox_mock_mint";
    }
  }

  // Unauthenticated request -> issue fresh HTTP 402 challenge bound to expectedMint
  if (!vaultHeader || !nonceHeader) {
    const freshNonce = randomBytes(12).toString("hex");
    return paymentRequiredResult({
      mint: expectedMint,
      mintVerificationMode,
      nonce: freshNonce,
    });
  }

  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(nonceHeader)) {
    return paymentRequiredResult({
      mint: expectedMint,
      mintVerificationMode,
      nonce: randomBytes(12).toString("hex"),
      reason: "Malformed X-402-Nonce format.",
    });
  }

  let vaultPubkey: PublicKey;
  try {
    vaultPubkey = new PublicKey(vaultHeader);
  } catch {
    return paymentRequiredResult({
      mint: expectedMint,
      mintVerificationMode,
      nonce: nonceHeader,
      reason: "Invalid X-402-Vault header: malformed Solana public key.",
    });
  }

  // Recompute canonical mint-bound request_hash server-side
  const { preimage, hashBytes, hashHex } = computeChallengeHash(
    expectedMint,
    nonceHeader
  );
  const replayKey = `leash:x402:receipt:${hashHex}`;

  const [expectedReceiptPda, expectedBump] = deriveReceiptPda(
    vaultPubkey,
    hashBytes,
    LEASH_PROGRAM_ID
  );

  // Always use server-configured RPC (never trust client-supplied RPC headers)
  const rpcUrl =
    process.env.SOLANA_RPC_URL?.trim() ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim() ||
    DEFAULT_DEVNET_RPC;

  const connection = new Connection(rpcUrl, "confirmed");

  try {
    const [receiptAccount, vaultAccount, currentSlot] = await Promise.all([
      connection.getAccountInfo(expectedReceiptPda, "confirmed"),
      connection.getAccountInfo(vaultPubkey, "confirmed"),
      connection.getSlot("confirmed"),
    ]);

    if (!receiptAccount) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `On-chain Receipt PDA (${expectedReceiptPda.toBase58()}) does NOT exist on Devnet. Note: Leash circuit-breaker trips commit with tx.meta.err == null but allocate zero Receipt PDA — non-reverting x402 bypass blocked.`,
      });
    }

    if (!receiptAccount.owner.equals(LEASH_PROGRAM_ID)) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Receipt account owner (${receiptAccount.owner.toBase58()}) does not match Leash Program ID (${LEASH_PROGRAM_ID.toBase58()}).`,
      });
    }

    if (!vaultAccount) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `On-chain Vault account (${vaultPubkey.toBase58()}) does not exist on Devnet.`,
      });
    }

    if (!vaultAccount.owner.equals(LEASH_PROGRAM_ID)) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Vault account owner (${vaultAccount.owner.toBase58()}) does not match Leash Program ID (${LEASH_PROGRAM_ID.toBase58()}).`,
      });
    }

    const decodedReceipt = decodeReceipt(
      expectedReceiptPda,
      new Uint8Array(receiptAccount.data)
    );
    const decodedVault = decodeVault(
      vaultPubkey,
      new Uint8Array(vaultAccount.data)
    );

    const [canonicalVaultPda, canonicalVaultBump] = deriveVaultPda(
      decodedVault.owner,
      LEASH_PROGRAM_ID
    );
    if (
      !canonicalVaultPda.equals(vaultPubkey) ||
      decodedVault.bump !== canonicalVaultBump
    ) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: "Vault canonical PDA verification failed.",
      });
    }

    if (decodedReceipt.bump !== expectedBump) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: "Receipt canonical PDA bump verification failed.",
      });
    }

    if (!decodedReceipt.vault.equals(vaultPubkey)) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Receipt vault mismatch: expected ${vaultPubkey.toBase58()}, got ${decodedReceipt.vault.toBase58()}.`,
      });
    }

    if (!decodedVault.mint.equals(expectedMint)) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Mint mismatch: on-chain Vault (${vaultPubkey.toBase58()}) settles mint ${decodedVault.mint.toBase58()}, expected ${expectedMint.toBase58()}.`,
      });
    }

    if (!decodedReceipt.merchant.equals(X402_MERCHANT_PUBKEY)) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Receipt merchant mismatch: expected ${X402_MERCHANT_PUBKEY.toBase58()}, got ${decodedReceipt.merchant.toBase58()}.`,
      });
    }

    if (decodedReceipt.amount !== X402_CHALLENGE_AMOUNT) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Receipt settled amount mismatch: expected ${X402_CHALLENGE_AMOUNT.toString()}, got ${decodedReceipt.amount.toString()}.`,
      });
    }

    if (decodedReceipt.requestHashHex !== hashHex) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Receipt request_hash mismatch: expected ${hashHex}, got ${decodedReceipt.requestHashHex}.`,
      });
    }

    // Strictly enforce 0 < remainingSlots <= MAX_RECEIPT_REMAINING_SLOTS (300) BEFORE touching Redis
    const remainingSlots = decodedReceipt.expirySlot - BigInt(currentSlot);
    if (remainingSlots <= 0n) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Receipt expired: current Devnet slot ${currentSlot} >= expiry_slot ${decodedReceipt.expirySlot.toString()}.`,
      });
    }

    if (remainingSlots > MAX_RECEIPT_REMAINING_SLOTS) {
      return paymentRequiredResult({
        mint: expectedMint,
        mintVerificationMode,
        nonce: nonceHeader,
        reason: `Receipt TTL exceeds protocol maximum (300 slots): remainingSlots=${remainingSlots.toString()} > max=${MAX_RECEIPT_REMAINING_SLOTS.toString()}.`,
      });
    }

    // Atomic serverless SET key "1" EX 86400 NX claim across concurrent instances (fails closed on Redis error)
    const redemption = await redeemReceiptAtomically(
      replayKey,
      REDEEMED_RECEIPT_TTL_SECONDS
    );
    if (!redemption.ok) {
      if (redemption.reason === "already_redeemed") {
        return paymentRequiredResult({
          mint: expectedMint,
          mintVerificationMode,
          nonce: randomBytes(12).toString("hex"),
          reason: redemption.error,
        });
      }
      return {
        status: 503,
        headers: { "Cache-Control": "no-store" },
        body: {
          status: 503,
          verified: false,
          error: "Replay Protection Store Unavailable (Failing Closed)",
          detail: redemption.error,
        },
      };
    }

    return {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
      body: {
        status: 200,
        verified: true,
        verificationProof: {
          cluster: "devnet",
          programId: LEASH_PROGRAM_ID.toBase58(),
          receiptPda: expectedReceiptPda.toBase58(),
          vaultPda: decodedReceipt.vault.toBase58(),
          vault: decodedReceipt.vault.toBase58(),
          session: decodedReceipt.session.toBase58(),
          merchant: decodedReceipt.merchant.toBase58(),
          vaultMint: decodedVault.mint.toBase58(),
          mint: decodedVault.mint.toBase58(),
          mintVerificationMode,
          replayStore: redemption.storeMode,
          replayLockTtlSeconds: REDEEMED_RECEIPT_TTL_SECONDS,
          amount: decodedReceipt.amount.toString(),
          amountSettled: decodedReceipt.amount.toString(),
          canonicalPreimage: preimage,
          requestHashHex: decodedReceipt.requestHashHex,
          currentSlot,
          expirySlot: Number(decodedReceipt.expirySlot),
          expiresAtSlot: Number(decodedReceipt.expirySlot),
          remainingSlots: Number(remainingSlots),
          maxReceiptRemainingSlots: Number(MAX_RECEIPT_REMAINING_SLOTS),
          rentPayer: decodedReceipt.rentPayer.toBase58(),
        },
        clientSuppliedTxSignature: txSigHeader ?? null,
        txSignatureVerified: false,
        clientMetadata: {
          clientSuppliedTxSignature: txSigHeader ?? null,
          txSignatureVerified: false,
          note: "X-402-Tx-Signature is informational client telemetry only and not part of the verification trust chain.",
        },
        data: {
          feed: "solana-x402-autonomous-execution-signal",
          timestamp: new Date().toISOString(),
          settlementGuarantee:
            "Verified directly via canonical on-chain Leash Vault + Receipt PDAs (<= 300-slot TTL cap) and 24h atomic SET NX EX replay guard.",
          signal: {
            pair: "SOL/USDC",
            regime: "LOW_VOLATILITY_EXECUTION_OK",
            maxSlippageBps: 18,
          },
        },
      },
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: 502,
      headers: { "Cache-Control": "no-store" },
      body: {
        status: 502,
        error: "Solana Devnet RPC Verification Error",
        detail: message,
      },
    };
  }
}
