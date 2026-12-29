import { NextRequest } from "next/server";
import type { SettlementBatchStatus } from "@/generated/prisma/client";
import { AuthorizationError, assertStaffPermission } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { getServerEnv } from "@/lib/env";
import { validateRequestOrigin } from "@/lib/security/origin";
import { GenerateBatchSchema, generateBatch } from "@/lib/settlement/generate";
import { SettlementError } from "@/lib/settlement/error";
import { listBatches } from "@/lib/settlement/queries";

export const dynamic = "force-dynamic";

const UNAVAILABLE = Response.json(
  { error: "SERVICE_UNAVAILABLE", message: "This is unavailable." },
  { status: 503, headers: { "Cache-Control": "no-store" } }
);

const BATCH_STATUSES = ["ISSUED", "PARTIALLY_PAID", "SETTLED"] as const;

/** Every statement, for finance. */
export async function GET(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") return UNAVAILABLE.clone();
    await assertStaffPermission(req.headers, "ledger:read");

    const url = new URL(req.url);
    const provider = url.searchParams.get("providerOrganizationId") ?? undefined;
    const status = url.searchParams.get("status") ?? undefined;
    if (
      provider !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(provider)
    ) {
      return Response.json(
        { error: "INVALID_PROVIDER", message: "providerOrganizationId must be a UUID." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (status !== undefined && !BATCH_STATUSES.includes(status as SettlementBatchStatus)) {
      return Response.json(
        { error: "INVALID_STATUS", message: "Unknown statement status." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    return Response.json(
      await listBatches({
        providerOrganizationId: provider,
        status: status as SettlementBatchStatus | undefined,
      }),
      { headers: { "Cache-Control": "no-store, private" } }
    );
  } catch (error) {
    if (error instanceof AuthorizationError) return error.toResponse();
    console.error(
      `[Settlements] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/** Issues one month's statement to one workshop. */
export async function POST(req: NextRequest): Promise<Response> {
  try {
    if (getServerEnv().APP_DATA_BACKEND !== "postgres") return UNAVAILABLE.clone();
    const actor = await assertStaffPermission(req.headers, "settlement:generate");
    if (!validateRequestOrigin(req).valid) {
      return Response.json(
        { error: "ORIGIN_DENIED", message: "Request origin is not allowed." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }

    const parsed = GenerateBatchSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(
        { error: "INVALID_PAYLOAD", message: "Request body failed validation." },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const clientIp =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("x-real-ip") ||
      undefined;

    return Response.json(
      await generateBatch(
        { userId: actor.userId },
        parsed.data,
        new Date(),
        clientIp ? createAuditFingerprint(clientIp) : undefined
      ),
      { status: 201, headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof SettlementError) {
      return error.toResponse();
    }
    console.error(
      `[SettlementGenerate] Unexpected failure. class=${error instanceof Error ? error.constructor.name : typeof error}`
    );
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
