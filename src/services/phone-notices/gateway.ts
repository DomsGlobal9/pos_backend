/**
 * ScaleEzy's push service: it knows Google and Apple; POS only tells it which phones, and what to say.
 * Off until both settings are there. POS has its OWN product and key in it: a phone registered by two of our apps under
 * one product would switch the other's notices off, because the phone's push token is the same.
 */
import { env } from '../../config/env';

export const isOn = () => !!(env.PUSH_GATEWAY_URL && env.PUSH_GATEWAY_SECRET_KEY);

export type Answer = { status: number; body: unknown };

/** Never throws: status 0 when the service did not answer. */
export async function ask(method: 'POST' | 'DELETE', path: string, body?: unknown, onceKey?: string): Promise<Answer> {
  try {
    const r = await fetch(`${env.PUSH_GATEWAY_URL!.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        'X-API-Key': env.PUSH_GATEWAY_SECRET_KEY!,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(onceKey ? { 'Idempotency-Key': onceKey } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // The key goes to the service named in the settings and nowhere it may point to.
      redirect: 'error',
      signal: AbortSignal.timeout(10_000)
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch (e) {
    return { status: 0, body: { error: String((e as Error)?.message ?? e).slice(0, 200) } };
  }
}
