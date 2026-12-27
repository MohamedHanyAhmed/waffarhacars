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
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
