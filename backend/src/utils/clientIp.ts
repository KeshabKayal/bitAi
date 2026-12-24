import { isIPv4, isIPv6 } from 'node:net';

/**
 * One key per client for limits. Azure App Service sends "ip:port" in X-Forwarded-For, so the
 * port must go or every connection would look like a new visitor. IPv6 clients usually own a
 * whole /64, so they are counted by it.
 */
export function clientKey(ip: string | undefined): string {
    let addr = (ip ?? '').trim();
    const bracketed = addr.match(/^\[([^\]]+)\](?::\d+)?$/);
    if (bracketed) addr = bracketed[1];
    else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(addr)) addr = addr.slice(0, addr.lastIndexOf(':'));
    addr = addr.split('%')[0].toLowerCase();
    if (addr.startsWith('::ffff:') && isIPv4(addr.slice(7))) addr = addr.slice(7);
    if (isIPv4(addr)) return addr;
    if (!isIPv6(addr)) return 'unknown';
    const [head, tail = ''] = addr.split('::');
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const full = addr.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
    return full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}
