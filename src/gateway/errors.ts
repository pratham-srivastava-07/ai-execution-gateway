/**
 * Thrown by a tool handler when the requested entity does not exist.
 * The gateway maps it to the `not_found` status and returns its message to the model,
 * so the message must be safe to show (no internals, no secrets).
 */
export class NotFoundError extends Error {
  // 1. Pass the safe, model-visible message to Error.
  // 2. Set the error name so it is identifiable in logs.
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}
