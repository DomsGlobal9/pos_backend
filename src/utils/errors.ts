/**
 * Reading a caught error without `any` (engineering audit, 7 Dec 2026). A catch gets `unknown`: anything can be
 * thrown. These read the few things the code needs from it, safely.
 */
const field = (error: unknown, key: string): unknown =>
  typeof error === 'object' && error !== null ? (error as Record<string, unknown>)[key] : undefined;

/** The error's message; `fallback` (or the thrown value in words) when it has none. */
export function errorMessage(error: unknown, fallback?: string): string {
  const message = field(error, 'message');
  if (typeof message === 'string') return message;
  return fallback ?? String(error);
}

/** The error's name ('AbortError', 'TimeoutError'...), or undefined. */
export function errorName(error: unknown): string | undefined {
  const name = field(error, 'name');
  return typeof name === 'string' ? name : undefined;
}

/** Prisma's error code (P2002 a duplicate key...), or undefined for anything else. */
export function prismaCode(error: unknown): string | undefined {
  const code = field(error, 'code');
  return typeof code === 'string' ? code : undefined;
}

/** The code of the error underneath (fetch's network failures: ECONNREFUSED, ENOTFOUND...), or undefined. */
export function causeCode(error: unknown): string | undefined {
  const code = field(field(error, 'cause'), 'code');
  return typeof code === 'string' ? code : undefined;
}
