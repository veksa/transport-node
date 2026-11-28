import type {IncomingHttpHeaders} from 'node:http';
import {BlockList, isIP} from 'node:net';

// Who is really calling, for every limit keyed on an address. This module imports nothing but `node:net`: it is
// also the `/address` entry, for a web panel's server code that resolves its visitor from the request headers.

export interface IClientAddressOptions {
    /**
     * Peers allowed to speak for a client, as exact addresses or CIDR blocks, IPv4 or IPv6. Default: loopback and
     * the private ranges (a reverse proxy on the same host or the same private network). To add a public proxy
     * keep the defaults: `[...defaultTrustedProxies, '203.0.113.7']`.
     */
    trustedProxies?: readonly string[];
    /**
     * A header the trusted proxy writes itself with the address it saw (`x-real-ip` for many nginx setups). Only
     * set it when the proxy overwrites the header: passed through from the client it is as spoofable as anything.
     */
    realIpHeader?: string;
    /**
     * Believe `CF-Connecting-IP` when the address resolved so far is a Cloudflare node: `true` for the shipped
     * `cloudflareRanges`, or the ranges themselves when they have changed before this package has.
     */
    trustCloudflare?: boolean | readonly string[];
    /**
     * A relay of the deployment's own that forwards its clients through the same proxies (and Cloudflare): when the
     * address resolved so far is the relay's, the client is the address in its header. The relay writes the header
     * itself; from anybody else it is ignored.
     */
    relay?: IClientRelay;
}

export interface IClientRelay {
    /** The relay's own addresses, exact or CIDR blocks. */
    addresses: readonly string[];
    /** The header the relay writes with its client's address. */
    header: string;
}

/** What the resolver reads: a Node request (Express, the upgrade request of a socket) or anything shaped like one. */
export interface IAddressedRequest {
    socket?: {remoteAddress?: string};
    headers: IncomingHttpHeaders;
}

/** Request headers as the Fetch API holds them (`Headers`, `request.headers` of a web framework's route). */
export interface IHeaderSource {
    get(name: string): string | null;
}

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

/**
 * An address as it is compared and counted: trimmed, an IPv4 address mapped into IPv6 written as IPv4, IPv6 in
 * lower case — one client, one spelling. `undefined` when not an IP.
 */
export const normalizeAddress = (address: string | undefined): string | undefined => {
    if (!address) {
        return undefined;
    }

    const trimmed = address.trim();
    const plain = trimmed.toLowerCase().startsWith('::ffff:') && isIP(trimmed.slice(7)) === 4 ? trimmed.slice(7) : trimmed;
    const family = isIP(plain);

    if (family === 0) {
        return undefined;
    }

    return family === 6 ? plain.toLowerCase() : plain;
};

/**
 * The bucket an address is counted in by a rate limit. IPv4 is the address itself. IPv6 is its /64
 * (`2001:db8:1:2::/64`): one line, one home router or one phone on a carrier gets a whole /64 and picks any address
 * inside it, so counting the full address gives one script 2^64 fresh counters without changing networks. An IPv4
 * written as IPv6 is the IPv4; anything that does not parse is counted as written.
 */
export const limitBucket = (address: string): string => {
    const plain = normalizeAddress(address);

    if (plain === undefined) {
        return address.trim();
    }

    if (isIP(plain) !== 6) {
        return plain;
    }

    const [head = '', tail = ''] = plain.split('%')[0].split('::');
    const left = head === '' ? [] : head.split(':');
    const right = tail === '' ? [] : tail.split(':');
    // An embedded IPv4 at the end takes two groups; it sits past the /64 either way.
    const width = (groups: string[]) => groups.reduce((sum, group) => sum + (group.includes('.') ? 2 : 1), 0);
    const missing = plain.includes('::') ? 8 - width(left) - width(right) : 0;
    const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];

    return `${groups.slice(0, 4).map(group => (Number.parseInt(group, 16) || 0).toString(16)).join(':')}::/64`;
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
        const [network, bits] = entry.trim().split('/');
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

const contains = (list: BlockList | undefined, address: string | undefined): boolean => {
    return list !== undefined && address !== undefined && list.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
};

type HeaderOf = (name: string) => string | undefined;

/**
 * The resolution shared by both entries. `peerKnown` is false when only the headers are known, and then the
 * caller vouches that a trusted proxy wrote them.
 *
 * The forwarding headers are believed only when the connection itself comes from a trusted proxy: anyone who
 * reaches the server directly can write whatever they like there, and a limit keyed on a spoofable value is escaped
 * by rotating it. `X-Forwarded-For` is read from the right, skipping trusted proxies: each proxy appends the peer it
 * saw, so the first untrusted hop from the right is the client, and everything left of it is the client's own words.
 */
const createResolution = (options: IClientAddressOptions) => {
    const trusted = createBlockList(options.trustedProxies ?? defaultTrustedProxies);
    const cloudflare = options.trustCloudflare
        ? createBlockList(options.trustCloudflare === true ? cloudflareRanges : options.trustCloudflare)
        : undefined;
    const relay = options.relay ? createBlockList(options.relay.addresses) : undefined;
    const relayHeader = options.relay?.header;

    // The address found so far — and, when it is a Cloudflare node, the visitor behind it; when it is the relay, the
    // client behind that.
    const finish = (header: HeaderOf, address: string | undefined): string | undefined => {
        const visitor = contains(cloudflare, address) ? normalizeAddress(header('cf-connecting-ip')) ?? address : address;

        if (relayHeader === undefined || !contains(relay, visitor)) {
            return visitor;
        }

        return normalizeAddress(header(relayHeader)) ?? visitor;
    };

    return (peer: string | undefined, header: HeaderOf, peerKnown: boolean): string | undefined => {
        if (peerKnown && !contains(trusted, peer)) {
            return finish(header, peer);
        }

        if (options.realIpHeader) {
            const real = normalizeAddress(header(options.realIpHeader));

            if (real) {
                return finish(header, real);
            }
        }

        const hops = (header('x-forwarded-for') ?? '').split(',').map(hop => hop.trim()).filter(Boolean);
        let nearest: string | undefined;

        for (let index = hops.length - 1; index >= 0; index -= 1) {
            const hop = normalizeAddress(withoutPort(hops[index]));

            if (hop === undefined) {
                // Not an address: nothing at or left of it can be believed.
                break;
            }

            if (!contains(trusted, hop)) {
                return finish(header, hop);
            }

            nearest = hop;
        }

        return peer ?? nearest;
    };
};

/** The client address of a Node request, read behind the trusted proxies. */
export const createAddressResolver = (options: IClientAddressOptions = {}): ((request: IAddressedRequest) => string | undefined) => {
    const resolve = createResolution(options);

    return (request: IAddressedRequest) => {
        const header: HeaderOf = name => {
            const value = request.headers[name.toLowerCase()];

            return Array.isArray(value) ? value.join(',') : value;
        };

        return resolve(normalizeAddress(request.socket?.remoteAddress), header, true);
    };
};

/**
 * The client address from the request headers alone, for code that never sees the connection (a web framework's
 * route handler). Deploy it only behind a trusted proxy that overwrites `realIpHeader` or appends to
 * `X-Forwarded-For`: the headers are believed as that proxy wrote them.
 */
export const createHeaderAddressResolver = (options: IClientAddressOptions = {}): ((headers: IHeaderSource) => string | undefined) => {
    const resolve = createResolution(options);

    return (headers: IHeaderSource) => resolve(undefined, name => headers.get(name) ?? undefined, false);
};
