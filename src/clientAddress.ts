import type {IncomingMessage} from 'node:http';
import {BlockList, isIP} from 'node:net';
import type {IAddressResolver, IClientAddressOptions} from './interfaces';

/** Loopback and the private ranges: a reverse proxy on the same host or the same private network. */
export const defaultTrustedProxies: readonly string[] = [
    '127.0.0.0/8',
    '10.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '::1/128',
    'fc00::/7',
];

/** Cloudflare's published edge ranges (https://www.cloudflare.com/ips/). They change rarely. */
export const cloudflareRanges: readonly string[] = [
    '173.245.48.0/20',
    '103.21.244.0/22',
    '103.22.200.0/22',
    '103.31.4.0/22',
    '141.101.64.0/18',
    '108.162.192.0/18',
    '190.93.240.0/20',
    '188.114.96.0/20',
    '197.234.240.0/22',
    '198.41.128.0/17',
    '162.158.0.0/15',
    '104.16.0.0/13',
    '104.24.0.0/14',
    '172.64.0.0/13',
    '131.0.72.0/22',
    '2400:cb00::/32',
    '2606:4700::/32',
    '2803:f800::/32',
    '2405:b500::/32',
    '2405:8100::/32',
    '2a06:98c0::/29',
    '2c0f:f248::/32',
];

/** An address as it is compared: trimmed, an IPv4 address mapped into IPv6 written as IPv4. `undefined` when not an IP. */
export const normalizeAddress = (address: string | undefined): string | undefined => {
    if (!address) {
        return undefined;
    }

    const trimmed = address.trim();
    const plain = trimmed.toLowerCase().startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed;

    return isIP(plain) ? plain : undefined;
};

/**
 * A forwarded hop without its port: `1.2.3.4:5678` and `[2001:db8::1]:5678` (or `[2001:db8::1]`) are written so by
 * some proxies. A bare IPv6 address has several colons and is left whole.
 */
const withoutPort = (hop: string): string => {
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(hop);

    if (bracketed) {
        return bracketed[1];
    }

    const v4 = /^([^:]+):\d+$/.exec(hop);

    return v4 ? v4[1] : hop;
};

/** A list of exact addresses and CIDR blocks, IPv4 and IPv6. */
export const createBlockList = (entries: readonly string[]): BlockList => {
    const list = new BlockList();

    for (const entry of entries) {
        const [network, bits] = entry.split('/');
        const family = isIP(network) === 6 ? 'ipv6' : 'ipv4';

        if (isIP(network) === 0) {
            throw new Error(`Not an address or a CIDR block: ${entry}`);
        }

        if (bits === undefined) {
            list.addAddress(network, family);
        } else {
            list.addSubnet(network, Number(bits), family);
        }
    }

    return list;
};

const contains = (list: BlockList, address: string | undefined): boolean => {
    return address !== undefined && list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
};

const header = (request: IncomingMessage, name: string): string | undefined => {
    const value = request.headers[name.toLowerCase()];

    return Array.isArray(value) ? value.join(',') : value;
};

/**
 * Who is really calling, for every limit keyed on an address.
 *
 * The forwarding headers are believed only when the connection itself comes from a trusted proxy: anyone who
 * reaches the server directly can write whatever they like there, and a limit keyed on a spoofable value is escaped
 * by rotating it. `X-Forwarded-For` is read from the right, skipping trusted proxies: each proxy appends the peer it
 * saw, so the first untrusted hop from the right is the client, and everything left of it is the client's own words.
 */
export const createAddressResolver = (options: IClientAddressOptions = {}): IAddressResolver => {
    const trusted = createBlockList(options.trustedProxies ?? defaultTrustedProxies);
    const cloudflare = options.trustCloudflare ? createBlockList(cloudflareRanges) : undefined;

    const behindCloudflare = (request: IncomingMessage, address: string | undefined): string | undefined => {
        if (!cloudflare || !contains(cloudflare, address)) {
            return address;
        }

        return normalizeAddress(header(request, 'cf-connecting-ip')) ?? address;
    };

    return (request: IncomingMessage) => {
        const peer = normalizeAddress(request.socket?.remoteAddress);

        if (!contains(trusted, peer)) {
            return behindCloudflare(request, peer);
        }

        if (options.realIpHeader) {
            const real = normalizeAddress(header(request, options.realIpHeader));

            if (real) {
                return behindCloudflare(request, real);
            }
        }

        const hops = (header(request, 'x-forwarded-for') ?? '').split(',').map(hop => hop.trim()).filter(Boolean);

        for (let index = hops.length - 1; index >= 0; index -= 1) {
            const hop = normalizeAddress(withoutPort(hops[index]));

            if (hop === undefined) {
                // Not an address: nothing at or left of it can be believed.
                break;
            }

            if (!contains(trusted, hop)) {
                return behindCloudflare(request, hop);
            }
        }

        return peer;
    };
};
