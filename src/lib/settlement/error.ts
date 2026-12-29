/** Settlement failures, carrying the status each deserves. */
export class SettlementError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 425 | 429 | 503,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "SettlementError";
  }

  toResponse(): Response {
    return Response.json(
      { error: this.code, message: this.message },
      { status: this.status, headers: { "Cache-Control": "no-store" } }
    );
  }
}
