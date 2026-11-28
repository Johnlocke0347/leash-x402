import { NextRequest, NextResponse } from "next/server";
import {
  MintVerificationMode,
  verifyAndRedeemX402Get,
} from "@/lib/x402-verifier";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

export type { MintVerificationMode };

export async function GET(request: NextRequest) {
  const callerMintParam =
    request.headers.get("x-402-mint")?.trim() ||
    request.nextUrl.searchParams.get("mint")?.trim() ||
    null;

  const vaultHeader = request.headers.get("x-402-vault")?.trim() || null;
  const nonceHeader = request.headers.get("x-402-nonce")?.trim() || null;
  const txSigHeader = request.headers.get("x-402-tx-signature")?.trim() || null;

  const result = await verifyAndRedeemX402Get({
    callerMintParam,
    vaultHeader,
    nonceHeader,
    txSigHeader,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: result.headers,
  });
}
