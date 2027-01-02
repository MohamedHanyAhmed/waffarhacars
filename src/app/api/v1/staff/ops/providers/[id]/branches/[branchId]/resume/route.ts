import { NextRequest } from "next/server";
import { assertStaffPermission, assertTrustedOrigin, AuthorizationError } from "@/lib/dal";
import { resolveClientIpFromHeaders } from "@/lib/rate-limit";
import { ResumeBranchSchema } from "@/lib/provider/validation";
import { resumeBranch, ProviderError } from "@/lib/provider/service";

import { normalizeBranchDto } from "@/lib/provider/dto";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; branchId: string }> }
): Promise<Response> {
  try {
    const actor = await assertStaffPermission(req.headers, "branch:resume");
    assertTrustedOrigin(req);
    const { id, branchId } = await params;
    const json = await req.json().catch(() => null);
    const parsed = ResumeBranchSchema.safeParse(json);

    if (!parsed.success) {
      return Response.json(
        {
          error: "VALIDATION_ERROR",
          message: "Invalid branch resume payload",
          details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
        { status: 400, headers: { "Cache-Control": "no-store" } }
      );
    }

    const clientIp = resolveClientIpFromHeaders(req.headers);
    const branch = await resumeBranch(actor, id, branchId, parsed.data, clientIp);

    return Response.json(normalizeBranchDto(branch), {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    if (err instanceof AuthorizationError) return err.toResponse();
    if (err instanceof ProviderError) return err.toResponse();
    return Response.json(
      { error: "INTERNAL_ERROR", message: "An unexpected error occurred." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
