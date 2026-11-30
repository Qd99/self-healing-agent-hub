/**
 * Canonical loopback and transport-origin checks shared by Hub and Worker.
 *
 * URL `.hostname` checks use `isLoopbackHostname` (RFC 3986 bracketed IPv6).
 * Socket remote addresses and bind hosts use `isLoopbackAddress`, which also
 * accepts bare `::1` and IPv4-mapped `::ffff:127.0.0.1`.
 */

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_ADDRESSES = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "::ffff:127.0.0.1",
]);

export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.has(String(hostname).toLowerCase());
}

export function isLoopbackAddress(host) {
  return LOOPBACK_ADDRESSES.has(String(host).toLowerCase());
}

export function isHttpsOrLoopbackHttp(url) {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && isLoopbackHostname(url.hostname))
  );
}
