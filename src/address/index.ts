// The client address alone, with nothing but `node:net` behind it: for a web panel's server code (a route handler
// that only sees the request headers) that must not load the socket server.
export {
    cloudflareRanges,
    createAddressResolver,
    createBlockList,
    createHeaderAddressResolver,
    defaultTrustedProxies,
    limitBucket,
    normalizeAddress,
} from '../clientAddress';
export type {IAddressedRequest, IClientAddressOptions, IClientRelay, IHeaderSource} from '../clientAddress';
