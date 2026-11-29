/**
 * Errors the person (or agent) can act on. The API answers with `status` and the
 * message; anything else is a bug, logged and answered with a generic 500.
 */
export class UserError extends Error {
  readonly status: number = 400;
  /** A stable reason a client can branch on, sent as `code` next to the message. */
  readonly code?: string;
  /** Anything else the client needs to act on it, sent alongside. */
  readonly details?: Record<string, unknown>;

  constructor(message: string, opts: { code?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.code = opts.code;
    this.details = opts.details;
  }
}

export class NotFound extends UserError {
  override readonly status = 404;
}

/** The request is fine, but the data is in a state that doesn't allow it. */
export class Conflict extends UserError {
  override readonly status = 409;
}
