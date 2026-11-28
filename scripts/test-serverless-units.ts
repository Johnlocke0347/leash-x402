import assert from "assert";
import http from "http";
import { AddressInfo } from "net";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  loadServerFaucetKeypair,
  parseFaucetSecretKey,
} from "../app/src/lib/faucet-key";
import {
  REDEEMED_RECEIPT_TTL_SECONDS,
  acquireAtomicLock,
  getAtomicStoreMode,
  getRedisCredentials,
  incrementWindowCounter,
  redeemReceiptAtomically,
  resetInMemoryStoreForTests,
} from "../app/src/lib/kv-store";
import {
  ACCOUNT_DISCRIMINATORS,
  DEVNET_USDC_MINT,
  LEASH_PROGRAM_ID,
  MAX_RECEIPT_REMAINING_SLOTS,
  X402_CHALLENGE_AMOUNT,
  X402_MERCHANT_PUBKEY,
  deriveReceiptPda,
  deriveSessionPda,
  deriveVaultPda,
} from "../app/src/lib/leash-protocol";
import {
  computeChallengeHash,
  verifyAndRedeemX402Get,
} from "../app/src/lib/x402-verifier";

const BASE58_ALPHABET =
  "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function encodeBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (let i = 0; i < bytes.length; i++) {
    num = (num << 8n) + BigInt(bytes[i]);
  }
  const chars: string[] = [];
  while (num > 0n) {
    const rem = Number(num % 58n);
    chars.push(BASE58_ALPHABET[rem]);
    num /= 58n;
  }
  chars.reverse();
  let leadingOnes = "";
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) {
    leadingOnes += "1";
  }
  return leadingOnes + chars.join("");
}

interface RecordedRequest {
  method: string;
  url: string;
  authHeader: string | undefined;
  body: unknown;
}

interface MockUpstashState {
  kv: Map<string, { value: string; ttl: number }>;
  forceHttp500: boolean;
  requests: RecordedRequest[];
  expireCommandsExecuted: number;
}

function executeSingleCommand(
  state: MockUpstashState,
  cmd: unknown[]
): { result: unknown; error?: string } {
  const op = String(cmd[0] ?? "").toUpperCase();
  const key = String(cmd[1] ?? "");

  if (op === "SET") {
    const val = String(cmd[2] ?? "");
    const exFlag = String(cmd[3] ?? "").toUpperCase();
    const ttl = Number(cmd[4] ?? 0);
    const nxFlag = String(cmd[5] ?? "").toUpperCase();

    if (nxFlag === "NX" && state.kv.has(key)) {
      return { result: null };
    }
    state.kv.set(key, { value: val, ttl: exFlag === "EX" ? ttl : -1 });
    return { result: "OK" };
  }

  if (op === "INCR") {
    const existing = state.kv.get(key);
    if (!existing) {
      state.kv.set(key, { value: "1", ttl: -1 });
      return { result: 1 };
    }
    const nextVal = Number(existing.value) + 1;
    existing.value = String(nextVal);
    return { result: nextVal };
  }

  if (op === "DECR") {
    const existing = state.kv.get(key);
    const nextVal = (existing ? Number(existing.value) : 0) - 1;
    state.kv.set(key, { value: String(nextVal), ttl: existing?.ttl ?? -1 });
    return { result: nextVal };
  }

  if (op === "TTL") {
    const existing = state.kv.get(key);
    if (!existing) return { result: -2 };
    return { result: existing.ttl };
  }

  if (op === "EXPIRE") {
    state.expireCommandsExecuted += 1;
    const ttl = Number(cmd[2] ?? 0);
    const existing = state.kv.get(key);
    if (!existing) return { result: 0 };
    existing.ttl = ttl;
    return { result: 1 };
  }

  if (op === "DEL") {
    const existed = state.kv.delete(key);
    return { result: existed ? 1 : 0 };
  }

  return { result: null, error: `Unsupported mock command: ${op}` };
}

function startMockUpstashServer(expectedToken: string): Promise<{
  server: http.Server;
  baseUrl: string;
  state: MockUpstashState;
}> {
  const state: MockUpstashState = {
    kv: new Map(),
    forceHttp500: false,
    requests: [],
    expireCommandsExecuted: 0,
  };

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody ? JSON.parse(rawBody) : null;
        state.requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          authHeader: req.headers.authorization,
          body: parsedBody,
        });

        if (req.headers.authorization !== `Bearer ${expectedToken}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }

        if (state.forceHttp500) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Simulated Upstash internal error" }));
          return;
        }

        if (req.url === "/pipeline") {
          assert(
            Array.isArray(parsedBody),
            "Pipeline payload must be an array of commands"
          );
          const results = (parsedBody as unknown[][]).map((cmd) =>
            executeSingleCommand(state, cmd)
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(results));
          return;
        }

        assert(
          Array.isArray(parsedBody),
          "Single Upstash command payload must be an array"
        );
        const out = executeSingleCommand(state, parsedBody as unknown[]);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        state,
      });
    });
  });
}

function clearRedisEnv(): void {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.KV_REST_API_URL;
  delete process.env.KV_REST_API_TOKEN;
}

async function run(): Promise<void> {
  console.log("=== Running Serverless Unit Suite (kv-store.ts & faucet-key.ts) ===");

  const mockToken = "mock-upstash-bearer-token-test";
  const { server, baseUrl, state } = await startMockUpstashServer(mockToken);

  try {
    // -------------------------------------------------------------------------
    // 1. acquireAtomicLock exact REST wire format + OK vs null replay rejection
    // -------------------------------------------------------------------------
    clearRedisEnv();
    process.env.UPSTASH_REDIS_REST_URL = `${baseUrl}/`;
    process.env.UPSTASH_REDIS_REST_TOKEN = mockToken;

    assert.strictEqual(getAtomicStoreMode(), "upstash_redis");

    const replayKey = "leash:x402:receipt:deadbeef01";
    const firstLock = await acquireAtomicLock(replayKey, 1800);
    assert.strictEqual(
      firstLock,
      true,
      "First acquireAtomicLock must return true on { result: 'OK' }"
    );

    assert.strictEqual(state.requests.length, 1);
    const req1 = state.requests[0];
    assert.strictEqual(req1.method, "POST");
    assert.strictEqual(req1.url, "/");
    assert.strictEqual(req1.authHeader, `Bearer ${mockToken}`);
    assert.deepStrictEqual(req1.body, [
      "SET",
      replayKey,
      "1",
      "EX",
      1800,
      "NX",
    ]);

    const secondLock = await acquireAtomicLock(replayKey, 1800);
    assert.strictEqual(
      secondLock,
      false,
      "Replay acquireAtomicLock must return false on { result: null }"
    );
    console.log(
      "  [PASS] 1. acquireAtomicLock sends exact Bearer + ['SET', key, '1', 'EX', ttl, 'NX'] & blocks replay"
    );

    // -------------------------------------------------------------------------
    // 2. Both UPSTASH_REDIS_REST_* and Vercel KV_REST_API_* env pairs resolve
    // -------------------------------------------------------------------------
    clearRedisEnv();
    assert.strictEqual(getRedisCredentials(), null);
    assert.strictEqual(getAtomicStoreMode(), "in_memory_fallback");

    process.env.KV_REST_API_URL = `${baseUrl}///`;
    process.env.KV_REST_API_TOKEN = mockToken;
    const kvCreds = getRedisCredentials();
    assert.deepStrictEqual(kvCreds, { url: baseUrl, token: mockToken });
    assert.strictEqual(getAtomicStoreMode(), "upstash_redis");

    const kvLock = await acquireAtomicLock("leash:x402:receipt:kv-fallback-pair", 900);
    assert.strictEqual(kvLock, true);

    process.env.UPSTASH_REDIS_REST_URL = `${baseUrl}/`;
    process.env.UPSTASH_REDIS_REST_TOKEN = mockToken;
    const upstashCreds = getRedisCredentials();
    assert.deepStrictEqual(upstashCreds, { url: baseUrl, token: mockToken });
    console.log(
      "  [PASS] 2. Both UPSTASH_REDIS_REST_* and KV_REST_API_* env pairs resolve cleanly"
    );

    // -------------------------------------------------------------------------
    // 3. Fail-closed behavior on Redis HTTP 500 AND network connection failure
    // -------------------------------------------------------------------------
    state.forceHttp500 = true;

    let lockThrewOn500 = false;
    try {
      await acquireAtomicLock("leash:x402:receipt:http500", 1800);
    } catch {
      lockThrewOn500 = true;
    }
    assert.strictEqual(
      lockThrewOn500,
      true,
      "acquireAtomicLock must throw on HTTP 500"
    );

    const redemptionOn500 = await redeemReceiptAtomically(
      "leash:x402:receipt:http500",
      1800
    );
    assert.strictEqual(
      redemptionOn500.ok,
      false,
      "redeemReceiptAtomically MUST fail closed on Redis HTTP 500"
    );
    if (!redemptionOn500.ok) {
      assert.strictEqual(redemptionOn500.reason, "store_unavailable");
      assert.strictEqual(redemptionOn500.httpStatus, 503);
    }
    state.forceHttp500 = false;

    // Also test network ECONNREFUSED against an unused closed port
    const closedServer = http.createServer();
    await new Promise<void>((r) => closedServer.listen(0, "127.0.0.1", () => r()));
    const closedPort = (closedServer.address() as AddressInfo).port;
    await new Promise<void>((r) => closedServer.close(() => r()));

    process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${closedPort}`;
    const redemptionOnNetErr = await redeemReceiptAtomically(
      "leash:x402:receipt:netdown",
      1800
    );
    assert.strictEqual(
      redemptionOnNetErr.ok,
      false,
      "redeemReceiptAtomically MUST fail closed on Redis network failure"
    );
    if (!redemptionOnNetErr.ok) {
      assert.strictEqual(redemptionOnNetErr.reason, "store_unavailable");
      assert.strictEqual(redemptionOnNetErr.httpStatus, 503);
    }

    // Also test VERCEL=1 with missing Redis credentials -> MUST fail closed (HTTP 503)
    clearRedisEnv();
    process.env.VERCEL = "1";
    const redemptionOnVercelNoRedis = await redeemReceiptAtomically(
      "leash:x402:receipt:vercel-unconfigured-redis",
      1800
    );
    assert.strictEqual(
      redemptionOnVercelNoRedis.ok,
      false,
      "VERCEL=1 without Redis credentials MUST fail closed instead of falling back to in-memory Map"
    );
    if (!redemptionOnVercelNoRedis.ok) {
      assert.strictEqual(redemptionOnVercelNoRedis.reason, "store_unavailable");
      assert.strictEqual(redemptionOnVercelNoRedis.httpStatus, 503);
    }

    // Confirm non-Vercel local dev still preserves in-memory fallback
    delete process.env.VERCEL;
    resetInMemoryStoreForTests();
    const localRedemption1 = await redeemReceiptAtomically(
      "leash:x402:receipt:local-fallback-test",
      1800
    );
    assert.strictEqual(localRedemption1.ok, true);
    assert.strictEqual(localRedemption1.storeMode, "in_memory_fallback");
    const localRedemption2 = await redeemReceiptAtomically(
      "leash:x402:receipt:local-fallback-test",
      1800
    );
    assert.strictEqual(localRedemption2.ok, false);
    if (!localRedemption2.ok) {
      assert.strictEqual(localRedemption2.reason, "already_redeemed");
      assert.strictEqual(localRedemption2.httpStatus, 402);
    }

    // Restore live mock URL
    process.env.UPSTASH_REDIS_REST_URL = baseUrl;
    process.env.UPSTASH_REDIS_REST_TOKEN = mockToken;
    console.log(
      "  [PASS] 3. Redis HTTP 500, ECONNREFUSED & VERCEL=1 missing-Redis all fail closed (HTTP 503, never 200 OK)"
    );

    // -------------------------------------------------------------------------
    // 4. incrementWindowCounter allows 5 calls and blocks the 6th (Redis + Fallback)
    // -------------------------------------------------------------------------
    state.expireCommandsExecuted = 0;
    const ipWindowKey = "leash:faucet:ipwin:203.0.113.42";
    const maxDrips = 5;
    const countsRedis: number[] = [];

    for (let i = 1; i <= 6; i++) {
      const c = await incrementWindowCounter(ipWindowKey, 600);
      countsRedis.push(c);
    }
    assert.deepStrictEqual(countsRedis, [1, 2, 3, 4, 5, 6]);
    assert.strictEqual(
      countsRedis.slice(0, 5).every((c) => c <= maxDrips),
      true,
      "Calls 1..5 must be allowed"
    );
    assert.strictEqual(
      countsRedis[5] > maxDrips,
      true,
      "6th call must exceed limit (6 > 5) and be blocked"
    );
    assert.strictEqual(
      state.expireCommandsExecuted,
      1,
      "EXPIRE must execute strictly once when count == 1"
    );

    // Verify in-memory fallback counter parity
    clearRedisEnv();
    resetInMemoryStoreForTests();
    const countsMem: number[] = [];
    for (let i = 1; i <= 6; i++) {
      countsMem.push(await incrementWindowCounter(ipWindowKey, 600));
    }
    assert.deepStrictEqual(countsMem, [1, 2, 3, 4, 5, 6]);
    console.log(
      "  [PASS] 4. incrementWindowCounter allows 5 calls and blocks 6th (Upstash pipeline + in-memory)"
    );

    // -------------------------------------------------------------------------
    // 5. faucet-key.ts parses all valid secret formats & rejects malformed keys
    // -------------------------------------------------------------------------
    const sampleKp = Keypair.generate();
    const expectedPubkey = sampleKp.publicKey.toBase58();
    const byteArr = Array.from(sampleKp.secretKey);

    // 5a. Raw 64-byte JSON array
    const rawJsonStr = JSON.stringify(byteArr);
    assert.strictEqual(
      parseFaucetSecretKey(rawJsonStr).publicKey.toBase58(),
      expectedPubkey
    );

    // 5b. Whitespace / newline-formatted JSON array
    const multilineJsonStr = `[\n  ${byteArr.slice(0, 32).join(", ")},\n  ${byteArr
      .slice(32)
      .join(",  ")}\n]\n`;
    assert.strictEqual(
      parseFaucetSecretKey(multilineJsonStr).publicKey.toBase58(),
      expectedPubkey
    );

    // 5c. Double-quoted JSON string "[1,2,...]" AND JSON-encoded string
    const doubleQuotedStr = `"${rawJsonStr}"`;
    assert.strictEqual(
      parseFaucetSecretKey(doubleQuotedStr).publicKey.toBase58(),
      expectedPubkey
    );
    const jsonEncodedStr = JSON.stringify(rawJsonStr);
    assert.strictEqual(
      parseFaucetSecretKey(jsonEncodedStr).publicKey.toBase58(),
      expectedPubkey
    );

    // 5d. Valid base58 secret key (plus loadServerFaucetKeypair env integration)
    const b58Secret = encodeBase58(sampleKp.secretKey);
    assert.strictEqual(
      parseFaucetSecretKey(b58Secret).publicKey.toBase58(),
      expectedPubkey
    );

    process.env.FAUCET_SECRET_KEY = `  "${b58Secret}"  `;
    const envKp = loadServerFaucetKeypair();
    assert(envKp !== null);
    assert.strictEqual(envKp.publicKey.toBase58(), expectedPubkey);

    delete process.env.FAUCET_SECRET_KEY;
    assert.strictEqual(loadServerFaucetKeypair(), null);

    // 5e. Rejects invalid keys cleanly
    const corruptedBytes = [...byteArr];
    corruptedBytes[63] ^= 0xff; // Flip public-key byte so ed25519 keypair check fails

    const invalidInputs = [
      "",
      "   ",
      "[1, 2, 3]", // Wrong length
      JSON.stringify(byteArr.slice(0, 63)), // 63 bytes
      JSON.stringify([...byteArr.slice(0, 63), 256]), // Byte > 255
      JSON.stringify([...byteArr.slice(0, 63), -1]), // Negative byte
      JSON.stringify([...byteArr.slice(0, 63), 1.5]), // Float byte
      "[1, 2, malformed", // Broken JSON
      "0OIlInvalidBase58Chars!", // Illegal base58 chars
      encodeBase58(sampleKp.secretKey.slice(0, 32)), // 32-byte seed instead of 64-byte secretKey
      JSON.stringify(corruptedBytes), // Corrupted ed25519 pubkey bytes
    ];

    for (const bad of invalidInputs) {
      let rejected = false;
      try {
        parseFaucetSecretKey(bad);
      } catch {
        rejected = true;
      }
      assert.strictEqual(
        rejected,
        true,
        `Expected parseFaucetSecretKey to reject invalid input: ${bad.slice(0, 24)}`
      );
    }

    console.log(
      "  [PASS] 5. faucet-key.ts parses raw/multiline/quoted JSON arrays & base58, rejecting all invalid inputs"
    );

    // -------------------------------------------------------------------------
    // 6. x402-verifier.ts rejects remainingSlots > 300 BEFORE touching Redis,
    //    enforces 24h (86400s) replay lock, and keeps verificationProof pure
    // -------------------------------------------------------------------------
    assert.strictEqual(
      REDEEMED_RECEIPT_TTL_SECONDS,
      24 * 60 * 60,
      "REDEEMED_RECEIPT_TTL_SECONDS must be 24 hours (86400s)"
    );
    assert.strictEqual(
      MAX_RECEIPT_REMAINING_SLOTS,
      300n,
      "MAX_RECEIPT_REMAINING_SLOTS must be 300 slots"
    );

    const ownerKp = Keypair.generate();
    const agentKp = Keypair.generate();
    const [vaultPda, vaultBump] = deriveVaultPda(
      ownerKp.publicKey,
      LEASH_PROGRAM_ID
    );
    const [sessionPda] = deriveSessionPda(vaultPda, 0n, LEASH_PROGRAM_ID);
    const dummyVaultAta = Keypair.generate().publicKey;

    function buildRawVaultBytes(mint: PublicKey): Buffer {
      const buf = Buffer.alloc(150);
      buf.set(ACCOUNT_DISCRIMINATORS.vault, 0);
      buf.set(ownerKp.publicKey.toBytes(), 8);
      buf.set(mint.toBytes(), 40);
      buf.set(dummyVaultAta.toBytes(), 72);
      buf[104] = 0; // paused = false
      buf.writeBigUInt64LE(1n, 105); // sessionNonce = 1
      buf.writeUInt32LE(1, 113); // allowlistLen = 1
      buf.set(X402_MERCHANT_PUBKEY.toBytes(), 117);
      buf[149] = vaultBump;
      return buf;
    }

    function buildRawReceiptBytes(params: {
      requestHashBytes: Uint8Array;
      expirySlot: bigint;
      bump: number;
    }): Buffer {
      const buf = Buffer.alloc(185);
      buf.set(ACCOUNT_DISCRIMINATORS.receipt, 0);
      buf.set(vaultPda.toBytes(), 8);
      buf.set(sessionPda.toBytes(), 40);
      buf.set(X402_MERCHANT_PUBKEY.toBytes(), 72);
      buf.writeBigUInt64LE(X402_CHALLENGE_AMOUNT, 104);
      buf.set(params.requestHashBytes, 112);
      buf.writeBigUInt64LE(params.expirySlot, 144);
      buf.set(agentKp.publicKey.toBytes(), 152);
      buf[184] = params.bump;
      return buf;
    }

    const mockCurrentSlot = 500_000_000;
    const rpcAccounts = new Map<string, { owner: string; data: Buffer }>();

    const rpcServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const handleOne = (item: {
          id: unknown;
          method: string;
          params?: unknown[];
        }) => {
          if (item.method === "getSlot") {
            return { jsonrpc: "2.0", id: item.id, result: mockCurrentSlot };
          }
          if (item.method === "getAccountInfo") {
            const pk = String(item.params?.[0] ?? "");
            const acc = rpcAccounts.get(pk);
            return {
              jsonrpc: "2.0",
              id: item.id,
              result: {
                context: { slot: mockCurrentSlot },
                value: acc
                  ? {
                      data: [acc.data.toString("base64"), "base64"],
                      executable: false,
                      lamports: 2_500_000,
                      owner: acc.owner,
                      rentEpoch: 0,
                    }
                  : null,
              },
            };
          }
          return {
            jsonrpc: "2.0",
            id: item.id,
            error: { code: -32601, message: `Unsupported RPC: ${item.method}` },
          };
        };

        const out = Array.isArray(parsed)
          ? parsed.map(handleOne)
          : handleOne(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out));
      });
    });

    await new Promise<void>((r) => rpcServer.listen(0, "127.0.0.1", () => r()));
    const rpcPort = (rpcServer.address() as AddressInfo).port;
    const prevRpcEnv = process.env.SOLANA_RPC_URL;

    try {
      process.env.SOLANA_RPC_URL = `http://127.0.0.1:${rpcPort}`;
      process.env.UPSTASH_REDIS_REST_URL = baseUrl;
      process.env.UPSTASH_REDIS_REST_TOKEN = mockToken;
      state.kv.clear();
      state.requests.length = 0;

      rpcAccounts.set(vaultPda.toBase58(), {
        owner: LEASH_PROGRAM_ID.toBase58(),
        data: buildRawVaultBytes(DEVNET_USDC_MINT),
      });

      // 6a. Oversized TTL Receipt (remainingSlots = 50_000_000 > 300) -> HTTP 402 BEFORE touching Redis
      const nonceOversized = "nonce_oversized_ttl_50000000";
      const chOversized = computeChallengeHash(DEVNET_USDC_MINT, nonceOversized);
      const [receiptOversizedPda, receiptOversizedBump] = deriveReceiptPda(
        vaultPda,
        chOversized.hashBytes,
        LEASH_PROGRAM_ID
      );
      rpcAccounts.set(receiptOversizedPda.toBase58(), {
        owner: LEASH_PROGRAM_ID.toBase58(),
        data: buildRawReceiptBytes({
          requestHashBytes: chOversized.hashBytes,
          expirySlot: BigInt(mockCurrentSlot + 50_000_000),
          bump: receiptOversizedBump,
        }),
      });

      const resOversized = await verifyAndRedeemX402Get({
        callerMintParam: DEVNET_USDC_MINT.toBase58(),
        vaultHeader: vaultPda.toBase58(),
        nonceHeader: nonceOversized,
        txSigHeader: "FakeClientTxSig1111111111111111111111111111111",
      });
      assert.strictEqual(
        resOversized.status,
        402,
        "Receipt with remainingSlots=50000000 (> 300) MUST be rejected with HTTP 402"
      );
      assert(
        String(resOversized.body.reason ?? "").includes(
          "Receipt TTL exceeds protocol maximum (300 slots)"
        ),
        `Expected oversized TTL rejection reason, got: ${String(resOversized.body.reason)}`
      );
      assert.strictEqual(
        state.requests.length,
        0,
        "Oversized TTL Receipt MUST be rejected BEFORE touching Redis (0 Upstash requests)"
      );

      // 6b. Expired Receipt (remainingSlots = 0) -> HTTP 402 BEFORE touching Redis
      const nonceExpired = "nonce_expired_ttl_0000";
      const chExpired = computeChallengeHash(DEVNET_USDC_MINT, nonceExpired);
      const [receiptExpiredPda, receiptExpiredBump] = deriveReceiptPda(
        vaultPda,
        chExpired.hashBytes,
        LEASH_PROGRAM_ID
      );
      rpcAccounts.set(receiptExpiredPda.toBase58(), {
        owner: LEASH_PROGRAM_ID.toBase58(),
        data: buildRawReceiptBytes({
          requestHashBytes: chExpired.hashBytes,
          expirySlot: BigInt(mockCurrentSlot),
          bump: receiptExpiredBump,
        }),
      });

      const resExpired = await verifyAndRedeemX402Get({
        callerMintParam: DEVNET_USDC_MINT.toBase58(),
        vaultHeader: vaultPda.toBase58(),
        nonceHeader: nonceExpired,
        txSigHeader: null,
      });
      assert.strictEqual(resExpired.status, 402);
      assert(String(resExpired.body.reason ?? "").includes("Receipt expired"));
      assert.strictEqual(
        state.requests.length,
        0,
        "Expired Receipt MUST be rejected BEFORE touching Redis"
      );

      // 6c. Valid Receipt (remainingSlots = 280 <= 300) -> HTTP 200, 24h Redis lock, pure verificationProof
      const nonceValid = "nonce_valid_ttl_0280";
      const chValid = computeChallengeHash(DEVNET_USDC_MINT, nonceValid);
      const [receiptValidPda, receiptValidBump] = deriveReceiptPda(
        vaultPda,
        chValid.hashBytes,
        LEASH_PROGRAM_ID
      );
      rpcAccounts.set(receiptValidPda.toBase58(), {
        owner: LEASH_PROGRAM_ID.toBase58(),
        data: buildRawReceiptBytes({
          requestHashBytes: chValid.hashBytes,
          expirySlot: BigInt(mockCurrentSlot + 280),
          bump: receiptValidBump,
        }),
      });

      const spoofedHeaderSig = "SpoofedUnverifiedSig999999999999999999999999";
      const resValid = await verifyAndRedeemX402Get({
        callerMintParam: DEVNET_USDC_MINT.toBase58(),
        vaultHeader: vaultPda.toBase58(),
        nonceHeader: nonceValid,
        txSigHeader: spoofedHeaderSig,
      });
      assert.strictEqual(resValid.status, 200);
      assert.strictEqual(state.requests.length, 1);
      assert.deepStrictEqual(state.requests[0].body, [
        "SET",
        `leash:x402:receipt:${chValid.hashHex}`,
        "1",
        "EX",
        86400,
        "NX",
      ]);

      const proof = resValid.body.verificationProof as Record<string, unknown>;
      assert.strictEqual(
        "txSignature" in proof,
        false,
        "Unverified X-402-Tx-Signature MUST NOT appear inside verificationProof"
      );
      assert.strictEqual(proof.receiptPda, receiptValidPda.toBase58());
      assert.strictEqual(proof.vaultPda, vaultPda.toBase58());
      assert.strictEqual(proof.vaultMint, DEVNET_USDC_MINT.toBase58());
      assert.strictEqual(proof.amount, X402_CHALLENGE_AMOUNT.toString());
      assert.strictEqual(proof.expirySlot, mockCurrentSlot + 280);
      assert.strictEqual(proof.remainingSlots, 280);

      assert.strictEqual(
        resValid.body.clientSuppliedTxSignature,
        spoofedHeaderSig
      );
      assert.strictEqual(resValid.body.txSignatureVerified, false);

      const clientMeta = resValid.body.clientMetadata as Record<string, unknown>;
      assert.strictEqual(
        clientMeta.clientSuppliedTxSignature,
        spoofedHeaderSig
      );
      assert.strictEqual(clientMeta.txSignatureVerified, false);

      // Replay of the redeemed valid Receipt -> HTTP 402
      const resReplay = await verifyAndRedeemX402Get({
        callerMintParam: DEVNET_USDC_MINT.toBase58(),
        vaultHeader: vaultPda.toBase58(),
        nonceHeader: nonceValid,
        txSigHeader: spoofedHeaderSig,
      });
      assert.strictEqual(resReplay.status, 402);
      assert(
        String(resReplay.body.reason ?? "").includes("Receipt already redeemed")
      );
    } finally {
      if (prevRpcEnv === undefined) {
        delete process.env.SOLANA_RPC_URL;
      } else {
        process.env.SOLANA_RPC_URL = prevRpcEnv;
      }
      await new Promise<void>((r) => rpcServer.close(() => r()));
    }

    console.log(
      "  [PASS] 6. x402-verifier.ts rejects remainingSlots > 300 (HTTP 402) before touching Redis, locks 24h (86400s), & isolates unverified X-402-Tx-Signature"
    );
    console.log("=== ALL 6 SERVERLESS UNIT SUITES PASSED ===");
  } finally {
    clearRedisEnv();
    delete process.env.FAUCET_SECRET_KEY;
    await new Promise<void>((r) => server.close(() => r()));
  }
}

run().catch((err) => {
  console.error("Serverless unit suite FAILED:", err);
  process.exit(1);
});
