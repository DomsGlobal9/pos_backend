import { causeCode, errorMessage, errorName } from '../../utils/errors';
import { open } from '../../utils/credential';
import { checkAddress } from '../webhooks/endpoints.service';

/**
 * The one place the POS speaks HTTP to Inventory. Contract: docs/product/INVENTORY-CONTRACT.md.
 *
 * Returns what happened rather than throwing on a bad status, because every caller needs to tell
 * "Inventory said no" (a person must look) from "Inventory did not answer" (try again later) --
 * and a thrown error loses that difference.
 */

export type Reply =
  | { kind: 'ANSWERED'; status: number; body: any }
  | { kind: 'UNREACHABLE'; reason: string };

export interface LinkTarget {
  baseUrl: string;
  keyCipher: string;
}

export async function call(
  link: LinkTarget,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs = 10_000
): Promise<Reply> {
  // A saved key this server cannot read (damaged, or the server's encryption key was changed) is not
  // "Inventory could not be reached" (3 Dec: it said that, with a Node error about buffers).
  let key: string;
  try { key = open(link.keyCipher); } catch {
    return { kind: 'UNREACHABLE', reason: 'the saved Inventory key cannot be read on this server; connect again with a new key' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${link.baseUrl.replace(/\/+$/, '')}${path}`, {
      method,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'x-storefront-key': key,
        // This till sells by length and weight (16 Nov): Inventory then includes cloth, with its unit, and
        // takes lines in centimetres. Without it cloth never reaches the till.
        'x-pos-units': '1'
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Never follow a redirect while carrying the shop's key (17 Nov audit hardening): fetch would send
      // x-storefront-key on to wherever it pointed.
      redirect: 'error'
    });
    let parsed: any = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    return { kind: 'ANSWERED', status: res.status, body: parsed };
  } catch (error) {
    return {
      kind: 'UNREACHABLE',
      reason: errorName(error) === 'AbortError' ? `no answer in ${Math.round(timeoutMs / 1000)} s` : (causeCode(error) ?? errorMessage(error, 'unreachable'))
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A picture, as bytes: null for anything but a 200 of at most 2 MB, in time. The till key goes only
 * with a request to the shop's own Inventory link -- never to any other address.
 */
export async function fetchBytes(url: string, link?: LinkTarget, timeoutMs = 3_000): Promise<Buffer | null> {
  try {
    // An owner's own logo address: the public internet only, and no redirect inward (13 Oct audit --
    // anyone can make the server fetch it, by opening a public receipt's PDF).
    if (!link) await checkAddress(url);
    const res = await fetch(link ? `${link.baseUrl.replace(/\/+$/, '')}${url}` : url, {
      signal: AbortSignal.timeout(timeoutMs),
      // With the till key: never followed (3 Dec), the same rule as call() -- fetch would carry
      // x-storefront-key on to wherever a redirect pointed. Inventory's /logo-print answers the PNG itself.
      redirect: link ? 'error' : 'manual',
      headers: link ? { 'x-storefront-key': open(link.keyCipher) } : {}
    });
    if (res.status !== 200) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    return bytes.length > 0 && bytes.length <= 2_000_000 ? bytes : null;
  } catch {
    return null;
  }
}
