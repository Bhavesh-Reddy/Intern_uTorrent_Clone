/** An error whose message may be shown to the user, with the HTTP status to send. */
export class UserError extends Error {
  constructor(message: string, readonly status = 400, readonly details: Record<string, unknown> = {}) { super(message); }
}
