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

/** A problem with one field of a form. */
export const fieldError = (field: string, message: string, code = 'INVALID_INPUT') =>
  new AppError(code === 'INVALID_INPUT' ? 400 : 409, code, message, { fields: [{ field, message }] });

/** Turns the database's "this already exists" into a message at the right field. */
export async function unique<T>(index: string, field: string, message: string, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code === '23505' && constraint === index) throw fieldError(field, message, 'ALREADY_EXISTS');
    throw error;
  }
}

export const notSignedIn = () => new AppError(401, 'NOT_SIGNED_IN', 'Please sign in.');
