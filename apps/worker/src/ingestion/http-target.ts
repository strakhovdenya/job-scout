import { BlockList, isIP } from 'node:net';
import { attemptIdSchema, type AttemptId } from '@job-scout/core';

const blockedIpv4 = new BlockList();
// IANA special-use, local, multicast and reserved space.
blockedIpv4.addSubnet('0.0.0.0', 8);
blockedIpv4.addSubnet('10.0.0.0', 8);
blockedIpv4.addSubnet('100.64.0.0', 10);
blockedIpv4.addSubnet('127.0.0.0', 8);
blockedIpv4.addSubnet('169.254.0.0', 16);
blockedIpv4.addSubnet('172.16.0.0', 12);
blockedIpv4.addSubnet('192.0.0.0', 24);
blockedIpv4.addSubnet('192.0.2.0', 24);
blockedIpv4.addSubnet('192.88.99.0', 24);
blockedIpv4.addSubnet('192.168.0.0', 16);
blockedIpv4.addSubnet('198.18.0.0', 15);
blockedIpv4.addSubnet('198.51.100.0', 24);
blockedIpv4.addSubnet('203.0.113.0', 24);
blockedIpv4.addSubnet('224.0.0.0', 3);

const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
const blockedIpv6 = new BlockList();
blockedIpv6.addSubnet('2001::', 23, 'ipv6');
blockedIpv6.addSubnet('2001:db8::', 32, 'ipv6');
blockedIpv6.addSubnet('2002::', 16, 'ipv6');
blockedIpv6.addSubnet('3fff::', 20, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return !blockedIpv4.check(address);
  }

  if (family !== 6 || address.includes('%')) {
    return false;
  }

  // Restrict IPv6 to global unicast before checking its special-purpose ranges.
  return (
    globalIpv6.check(address, 'ipv6') && !blockedIpv6.check(address, 'ipv6')
  );
}

export function parseHttpsUrl(rawUrl: string): URL | null {
  // Check the original text before URL normalization can hide an empty fragment or userinfo.
  const authority = /^https:\/\/([^/?#]+)/i.exec(rawUrl)?.[1];
  if (!authority || authority.includes('@') || /[\s\\#]/.test(rawUrl)) {
    return null;
  }

  const url = URL.parse(rawUrl);
  if (url?.protocol !== 'https:' || url.username || url.password) {
    return null;
  }

  const hostname = url.hostname;
  if (hostname.startsWith('[') || isIP(hostname) !== 0) {
    return null;
  }

  return url;
}

export function parseAttemptTarget(
  request: unknown,
  attemptId: AttemptId,
): URL | null {
  const identity = attemptIdSchema.safeParse(attemptId);
  if (!identity.success || typeof request !== 'object' || request === null) {
    return null;
  }

  if (
    !('source' in request) ||
    identity.data.source !== request.source ||
    !('phase' in request) ||
    identity.data.phase !== request.phase
  ) {
    return null;
  }

  if (request.phase === 'status') {
    if (
      !('statusMemberCount' in request) ||
      typeof request.statusMemberCount !== 'number' ||
      !Number.isSafeInteger(request.statusMemberCount) ||
      request.statusMemberCount < 1
    ) {
      return null;
    }
  }

  if (!('url' in request) || typeof request.url !== 'string') {
    return null;
  }

  const url = parseHttpsUrl(request.url);
  // Production attempts use the default HTTPS port. The Node adapter also serves loopback tests.
  if (url?.port !== '') {
    return null;
  }

  return url;
}
