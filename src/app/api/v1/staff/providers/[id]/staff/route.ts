import { NextRequest } from "next/server";
import { assertStaffPermission, AuthorizationError } from "@/lib/dal";
import { createAuditFingerprint } from "@/lib/dal/audit";
import { ProviderError } from "@/lib/provider/service";
import {
  listProviderStaff,
  provisionProviderStaff,
  ProvisionProviderStaffSchema,
} from "@/lib/provider/staff";

export const dynamic = "force-dynamic";

function clientFingerprint(req: NextRequest): string | undefined {
  const raw =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    undefined;
  return raw ? createAuditFingerprint(raw) : undefined;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  try {
    const actor = await assertStaffPermission(req.headers, "provider_staff:manage");
    const { id } = await params;
    const json = await req.json().catch(() => null);
    const parsed = ProvisionProviderStaffSchema.safeParse(json);
    if (!parsed.success) {
      return Response.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid provider staff payload",
          details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const staff = await provisionProviderStaff(actor, id, parsed.data, clientFingerprint(req));
    return Response.json(staff, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof AuthorizationError) return err.toResponse();
    if (err instanceof ProviderError) return err.toResponse();
    reportUnexpected(err);
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  try {
    await assertStaffPermission(req.headers, "provider_staff:read");
    const { id } = await params;
    return Response.json(
      { staff: await listProviderStaff(id) },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof AuthorizationError) return err.toResponse();
    if (err instanceof ProviderError) return err.toResponse();
    reportUnexpected(err);
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/**
 * A 500 that logs nothing costs a round trip through CI to diagnose, which is exactly what a
 * malformed nested write cost this route once. The error class, Prisma's code and the
 * PostgreSQL SQLSTATE cannot carry provider or customer data; the message is added only under
 * the test profile, where the database holds nothing but seeded fixtures.
 */
function reportUnexpected(error: unknown): void {
  const name = error instanceof Error ? error.constructor.name : typeof error;
  const code = (error as { code?: unknown })?.code;
  const sqlState = (error as { meta?: { code?: unknown } })?.meta?.code;
  const parts = [`class=${name}`];
  if (typeof code === "string") parts.push(`code=${code}`);
  if (typeof sqlState === "string") parts.push(`sqlstate=${sqlState}`);
  if (process.env.NODE_ENV === "test" && error instanceof Error) {
    parts.push(`message=${error.message.replace(/\s+/g, " ")}`);
  }
  console.error(`[ProviderStaff] Unexpected failure. ${parts.join(" ")}`);
}
