import { BlockList, isIP } from 'node:net';

/**
 * SSRF guard. A monitoring service fetches URLs that users type in, so without
 * this anyone with dashboard access could make the server probe its own
 * network (cloud metadata at 169.254.169.254, databases on 10.x, localhost
 * admin ports). Every address a hostname resolves to is checked against these
 * ranges at connect time, which also defeats DNS-rebinding tricks.
 */
const blocked = new BlockList();

// IPv4 — RFC 6890 special-purpose ranges
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}

// IPv6
blocked.addAddress('::', 'ipv6');
blocked.addAddress('::1', 'ipv6');
// Note: no ::ffff:0:0/96 rule here. Node's BlockList also matches IPv4
// addresses against IPv6 rules via their mapped form, so that rule would block
// every IPv4 address. Mapped addresses are unwrapped in isBlockedAddress instead.
for (const [net, prefix] of [
  ['64:ff9b::', 96], // NAT64
  ['100::', 64], // discard-only
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

const MAPPED_DOTTED = /^(?:0{0,4}:){0,4}:?:ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;
const MAPPED_HEX = /^(?:0{0,4}:){0,4}:?:ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

/** "::ffff:127.0.0.1" or "::ffff:7f00:1" -> "127.0.0.1"; otherwise null. */
function unwrapMappedV4(address: string): string | null {
  const dotted = MAPPED_DOTTED.exec(address);
  if (dotted?.[1]) return dotted[1];
  const hex = MAPPED_HEX.exec(address);
  if (hex?.[1] && hex[2]) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return null;
}

/** True for loopback, private, link-local, reserved and non-IP input. */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) {
    const v4 = unwrapMappedV4(address);
    if (v4) return blocked.check(v4, 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return true;
}

export class BlockedTargetError extends Error {
  code = 'EBLOCKEDTARGET';
  constructor(message: string) {
    super(message);
    this.name = 'BlockedTargetError';
  }
}

/** Rejects early when the URL itself is unusable or an IP literal in a blocked range. */
export function assertTargetAllowed(rawUrl: string, allowPrivate: boolean): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BlockedTargetError(`Unsupported protocol ${url.protocol}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // IP literals skip DNS, so a lookup guard never sees them.
  if (!allowPrivate && isIP(host) && isBlockedAddress(host)) {
    throw new BlockedTargetError(`${host} is a private or reserved address`);
  }
  return url;
}

/**
 * Friendly up-front validation when a monitor or channel is saved: returns an
 * error message if the target is private, or null if it looks allowed. With a
 * `resolve` function (Node), hostnames are resolved and checked too; DNS
 * failures are allowed (the site may simply be down) because the connect-time
 * guard still applies on every request.
 */
export async function validateTarget(
  rawUrl: string,
  allowPrivate: boolean,
  resolve?: (host: string) => Promise<string[]>,
): Promise<string | null> {
  const hint = 'Set ALLOW_PRIVATE_TARGETS=true to monitor internal services.';
  let url: URL;
  try {
    url = assertTargetAllowed(rawUrl, allowPrivate);
  } catch (err) {
    return `${(err as Error).message}. ${hint}`;
  }
  if (allowPrivate || !resolve) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return null;
  try {
    const bad = (await resolve(host)).find((a) => isBlockedAddress(a));
    return bad ? `${host} resolves to a private address (${bad}). ${hint}` : null;
  } catch {
    return null;
  }
}
