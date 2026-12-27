// Fetching an address someone typed in, without letting it reach this server's
// own network (localhost, private ranges, cloud metadata endpoints).
//
// The address is checked inside the DNS lookup the connection itself uses, so a
// name can't pass the check and then resolve somewhere else.
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

const blocked = new net.BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [
  ['::', 96], ['::1', 128], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) blocked.addSubnet(prefix, bits, 'ipv6');

const NOT_ALLOWED = 'That address points to a private or internal network';
export const isBlockedAddress = (ip) => blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');

function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (addresses.some((a) => isBlockedAddress(a.address))) return callback(new Error(NOT_ALLOWED));
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function requestOnce(url, { headers, maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, { headers, lookup: guardedLookup, signal }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) return req.destroy(new Error('The page is too large to import'));
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

export async function fetchPublicText(address, { headers = {}, maxBytes = 2 * 1024 * 1024, timeoutMs = 10000 } = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = new URL(address);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https addresses can be imported');
    // A literal IP address never goes through DNS, so check it here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isBlockedAddress(host)) throw new Error(NOT_ALLOWED);
    const res = await requestOnce(url, { headers, maxBytes, signal });
    if (res.status >= 300 && res.status < 400 && res.location) { url = new URL(res.location, url); continue; }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text: res.body.toString('utf8') };
  }
  throw new Error('Too many redirects');
}
