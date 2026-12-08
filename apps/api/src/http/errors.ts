/** An answer the client is meant to handle. `code` is the contract, `message` is for people. */
export class AppError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Another restaurant's record and a missing one get the same answer on purpose. */
export function found<T>(row: T | null | undefined, what = 'This record'): T {
  if (row == null) throw new AppError(404, 'NOT_FOUND', `${what} was not found.`);
  return row;
}

export const notSignedIn = () => new AppError(401, 'NOT_SIGNED_IN', 'Please sign in.');
