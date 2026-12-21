import dns from 'node:dns';
import net from 'node:net';

// Everything that is not a public unicast IPv4 address, plus cloud metadata services that
// sit on otherwise public addresses.
const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['168.63.129.16', 32], // Azure platform endpoint
]) blocked.addSubnet(address, prefix, 'ipv4');

export const isPublicIpv4 = (ip) => net.isIPv4(ip) && !blocked.check(ip, 'ipv4');

export class BlockedDestination extends Error {
  name = 'BlockedDestination';
  code = 'EBLOCKED';
}

/**
 * The lookup used by the connection itself, so the address that was checked is the address
 * that is dialled. IPv4 only: IPv6 traffic would leave without passing the NAT gateway.
 */
export function createLookup(resolve = dns.lookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { family: 4, all: true }, (error, addresses) => {
      if (error) return callback(error);
      if (addresses.length === 0 || !addresses.every(({ address }) => isPublicIpv4(address))) {
        return callback(new BlockedDestination('The host resolves to a private or reserved address.'));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, 4);
    });
  };
}
