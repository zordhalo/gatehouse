// SSRF guard for webhook URLs, at registration and again at delivery (DNS can change in between).
// Classification always uses WHATWG URL's canonical hostname, so 2130706433, 0x7f000001 and 127.1 are 127.0.0.1.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';

const v4 = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) v4.addSubnet(net, bits, 'ipv4');
// IPv6 is allow-only: global unicast 2000::/3, minus Teredo, documentation and 6to4.
const v6Global = new BlockList();
v6Global.addSubnet('2000::', 3, 'ipv6');
const v6Carve = new BlockList();
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16]] as const) v6Carve.addSubnet(net, bits, 'ipv6');

/** True when an address must never be contacted. Unknown shapes are blocked. */
export function isBlockedIp(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, '');
  if (ip.includes('%')) return true; // zone ids are link-local
  const kind = isIP(ip);
  if (kind === 4) return v4.check(ip, 'ipv4');
  if (kind !== 6) return true;
  const mapped = mappedV4(ip);
  if (mapped) return isBlockedIp(mapped);
  return !v6Global.check(ip, 'ipv6') || v6Carve.check(ip, 'ipv6');
}

/** ::ffff:1.2.3.4 or ::ffff:102:304 -> 1.2.3.4 (IPv4-mapped); anything else null. */
function mappedV4(ip: string): string | null {
  const m = /^(?:0{0,4}:){0,5}:?ffff:(.+)$/i.exec(ip);
  if (!m) return null;
  if (isIP(m[1]!) === 4) return m[1]!;
  const h = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(m[1]!);
  if (!h) return null;
  const a = parseInt(h[1]!, 16), b = parseInt(h[2]!, 16);
  return `${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`;
}

export const bareHost = (u: URL) => u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
export const hostAllowed = (host: string, allowed: string[]) => allowed.includes(host.toLowerCase());

type Resolver = (host: string) => Promise<LookupAddress[]>;
const systemResolve: Resolver = (host) => new Promise((res, rej) =>
  dnsLookup(host, { all: true, verbatim: true }, (e, a) => (e ? rej(e) : res(a))));

/** Registration check: null when acceptable, else a generic reason (never which rule or which IP). */
export async function checkWebhookUrl(raw: unknown, allowed: string[], resolve: Resolver = systemResolve): Promise<string | null> {
  if (typeof raw !== 'string' || raw.length > 2048) return 'url is invalid';
  let u: URL;
  try { u = new URL(raw); } catch { return 'url is invalid'; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || !u.hostname) return 'url is invalid';
  const host = bareHost(u);
  if (hostAllowed(host, allowed)) return null;
  if (isIP(host)) return isBlockedIp(host) ? 'url is not allowed' : null;
  if (host === 'localhost' || host.endsWith('.localhost')) return 'url is not allowed';
  let addrs: LookupAddress[];
  try {
    addrs = await Promise.race([resolve(host), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000).unref())]);
  } catch {
    return null; // unresolvable now: the spec rejects hosts that RESOLVE to blocked ranges; delivery re-checks
  }
  return addrs.some((a) => isBlockedIp(a.address)) ? 'url is not allowed' : null;
}

/** `lookup` for http.request: resolves, and fails the connection if ANY address is blocked (DNS rebinding). */
export function guardedLookup(allowed: string[], resolve: Resolver = systemResolve) {
  return (host: string, opts: any, cb: (e: Error | null, addr?: any, family?: number) => void) => {
    resolve(host).then((addrs) => {
      if (!addrs.length) return cb(Object.assign(new Error('no address'), { code: 'ENOTFOUND' }));
      if (!hostAllowed(host, allowed) && addrs.some((a) => isBlockedIp(a.address))) {
        return cb(Object.assign(new Error('blocked address'), { code: 'EBLOCKED' }));
      }
      if (opts?.all) return cb(null, addrs);
      cb(null, addrs[0]!.address, addrs[0]!.family);
    }, (e) => cb(e));
  };
}
