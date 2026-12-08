/**
 * Normalise a user-entered device endpoint to the `https://host[:port]` base URL the
 * REST client and the WebSocket worker take. Accepts a bare host or IP, or an
 * http(s)/ws(s) URL; any path is dropped. Returns null when nothing usable was entered.
 */
export function normalizeDeviceUrl(raw: string | undefined): string | null {
  const text = raw?.trim();
  if (!text) {
    return null;
  }
  const withScheme = /^[a-z]+:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'));
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return null;
  }
  return `${url.protocol}//${url.host}`;
}
