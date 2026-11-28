import type {IncomingMessage} from 'node:http';
import {
    carriesNul,
    createAddressResolver,
    createBlockList,
    createDispatcher,
    createSubscriptionSet,
    ErrorCode,
    errorCodeOf,
    errorFrame,
    normalizeAddress,
    ProtocolError,
    stableStringify,
    TokenBucket,
} from '../index';

const request = (remoteAddress: string, headers: Record<string, string> = {}) =>
    ({socket: {remoteAddress}, headers}) as unknown as IncomingMessage;

describe('ProtocolError', () => {
    it('carries a code and an optional description', () => {
        expect(new ProtocolError('ACCESS_DENIED').toRefusal()).toEqual({errorCode: 'ACCESS_DENIED'});
        expect(new ProtocolError('ACCESS_DENIED', 'No.').toRefusal()).toEqual({errorCode: 'ACCESS_DENIED', description: 'No.'});
        expect(new ProtocolError('X')).toBeInstanceOf(Error);
    });
});

describe('frames', () => {
    it('builds the error frame and reads its code back', () => {
        const message = errorFrame(50, {errorCode: 'A'}, 'id');

        expect(message).toEqual({payloadType: 50, payload: {errorCode: 'A'}, clientMsgId: 'id'});
        expect(errorCodeOf(50, message)).toBe('A');
        expect(errorCodeOf(51, message)).toBeUndefined();
    });

    it('finds a NUL in strings, keys and nested values, not in escaped text', () => {
        expect(carriesNul({a: 'x\u0000'})).toBe(true);
        expect(carriesNul({['k\u0000']: 1})).toBe(true);
        expect(carriesNul({a: [{b: ['\u0000']}]})).toBe(true);
        expect(carriesNul({a: '\\u0000', b: 1, c: null, d: new Uint8Array([0])})).toBe(false);
    });

    it('stringifies with sorted keys', () => {
        expect(stableStringify({b: 1, a: {d: 2, c: [1, {f: 1, e: 2}]}})).toBe('{"a":{"c":[1,{"e":2,"f":1}],"d":2},"b":1}');
        expect(stableStringify({a: undefined, b: 1})).toBe('{"b":1}');
        expect(stableStringify([undefined, 'x', {}])).toBe('[null,"x",{}]');
        expect(stableStringify(undefined)).toBeUndefined();
    });

    it('writes a value nested deeper than the call stack', () => {
        const depth = 20_000;
        const deep = JSON.parse(`${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`) as unknown;

        expect(stableStringify(deep)).toBe(`${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`);
    });
});

describe('TokenBucket', () => {
    it('lets the burst through, refuses, refills and closes after the strike limit', () => {
        const bucket = new TokenBucket({burst: 2, refillPerSecond: 1, strikeLimit: 3}, 0);

        expect([bucket.take(0), bucket.take(0), bucket.take(0), bucket.take(0)]).toEqual(['ok', 'ok', 'limited', 'limited']);
        expect(bucket.take(1000)).toBe('ok');
        expect([bucket.take(1000), bucket.take(1000), bucket.take(1000)]).toEqual(['limited', 'limited', 'close']);
    });

    it('resets the strikes on a frame let through', () => {
        const bucket = new TokenBucket({burst: 1, refillPerSecond: 1, strikeLimit: 2}, 0);

        expect([bucket.take(0), bucket.take(0), bucket.take(1000), bucket.take(1000)]).toEqual(['ok', 'limited', 'ok', 'limited']);
    });
});

describe('client address', () => {
    it('normalizes IPv4 mapped into IPv6 and rejects non-addresses', () => {
        expect(normalizeAddress('::ffff:203.0.113.5')).toBe('203.0.113.5');
        expect(normalizeAddress(' 2001:db8::1 ')).toBe('2001:db8::1');
        expect(normalizeAddress('evil')).toBeUndefined();
        expect(() => createBlockList(['nope/8'])).toThrow();
    });

    it('ignores forwarding headers from an untrusted peer', () => {
        const resolve = createAddressResolver();

        expect(resolve(request('203.0.113.5', {'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.2'}))).toBe('203.0.113.5');
    });

    it('takes the first untrusted hop from the right behind a trusted proxy', () => {
        const resolve = createAddressResolver();

        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '1.1.1.1, 198.51.100.7, 10.0.0.3'}))).toBe('198.51.100.7');
        expect(resolve(request('::ffff:10.0.0.2', {'x-forwarded-for': 'junk, 198.51.100.7'}))).toBe('198.51.100.7');
        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '198.51.100.7, junk'}))).toBe('127.0.0.1');
        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '198.51.100.7:5678'}))).toBe('198.51.100.7');
        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '[2001:db8::1]:5678'}))).toBe('2001:db8::1');
        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '[2001:db8::1]'}))).toBe('2001:db8::1');
        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '198.51.100.7, [::1]:443'}))).toBe('198.51.100.7');
        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '2001:db8::1'}))).toBe('2001:db8::1');
        expect(resolve(request('127.0.0.1'))).toBe('127.0.0.1');
    });

    it('reads the real-ip header only when configured', () => {
        expect(createAddressResolver({realIpHeader: 'x-real-ip'})(request('10.0.0.2', {'x-real-ip': '198.51.100.9'}))).toBe('198.51.100.9');
        expect(createAddressResolver()(request('10.0.0.2', {'x-real-ip': '198.51.100.9'}))).toBe('10.0.0.2');
    });

    it('believes CF-Connecting-IP only from a Cloudflare node', () => {
        const resolve = createAddressResolver({trustCloudflare: true});

        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '162.158.1.1', 'cf-connecting-ip': '198.51.100.3'}))).toBe('198.51.100.3');
        expect(resolve(request('162.158.1.1', {'cf-connecting-ip': '198.51.100.3'}))).toBe('198.51.100.3');
        expect(resolve(request('203.0.113.5', {'cf-connecting-ip': '198.51.100.3'}))).toBe('203.0.113.5');
        expect(createAddressResolver()(request('162.158.1.1', {'cf-connecting-ip': '198.51.100.3'}))).toBe('162.158.1.1');
    });

    it('takes custom trusted proxies', () => {
        const resolve = createAddressResolver({trustedProxies: ['203.0.113.0/24']});

        expect(resolve(request('203.0.113.1', {'x-forwarded-for': '198.51.100.1'}))).toBe('198.51.100.1');
        expect(resolve(request('127.0.0.1', {'x-forwarded-for': '198.51.100.1'}))).toBe('127.0.0.1');
    });
});

describe('dispatcher', () => {
    const context = {} as never;

    it('routes by exact type first, then by range', async () => {
        const dispatch = createDispatcher({
            handlers: {150: () => ({payloadType: 1, payload: {}, clientMsgId: ''})},
            routes: [
                {from: 100, to: 199, handle: () => ({payloadType: 2, payload: {}, clientMsgId: ''})},
                {from: 200, to: 299, handle: () => ({payloadType: 3, payload: {}, clientMsgId: ''})},
            ],
        });

        expect((await dispatch({payloadType: 150, payload: {}, clientMsgId: 'a'}, context)).payloadType).toBe(1);
        expect((await dispatch({payloadType: 199, payload: {}, clientMsgId: 'a'}, context)).payloadType).toBe(2);
        expect((await dispatch({payloadType: 200, payload: {}, clientMsgId: 'a'}, context)).payloadType).toBe(3);
        expect(dispatch.has(300)).toBe(false);
    });

    it('refuses an unknown payloadType', () => {
        const dispatch = createDispatcher({});

        expect(() => dispatch({payloadType: 7, payload: {}, clientMsgId: 'a'}, context)).toThrow(
            expect.objectContaining({errorCode: ErrorCode.UnknownMessage, description: 'Unknown message: 7'}),
        );
    });

    it('rejects overlapping and inverted ranges', () => {
        const handle = () => ({payloadType: 1, payload: {}, clientMsgId: ''});

        expect(() => createDispatcher({routes: [{from: 1, to: 10, handle, name: 'a'}, {from: 10, to: 20, handle, name: 'b'}]})).toThrow('a and b overlap');
        expect(() => createDispatcher({routes: [{from: 5, to: 1, handle}]})).toThrow();
    });
});

describe('subscriptions', () => {
    it('adds once, matches by scope, type and filter, and removes', () => {
        const set = createSubscriptionSet();

        expect(set.add({payloadType: 10, filter: {postId: 1, kind: 'a'}})).toBe(true);
        expect(set.add({payloadType: 10, filter: {kind: 'a', postId: 1}})).toBe(false);
        expect(set.add({payloadType: 10, filter: {postId: 1}, scope: 'all'})).toBe(true);

        expect(set.matches('user', 10, {postId: 1, kind: 'a', extra: true})).toBe(true);
        expect(set.matches('user', 10, {postId: 2, kind: 'a'})).toBe(false);
        expect(set.matches('user', 11, {postId: 1, kind: 'a'})).toBe(false);
        expect(set.matches('all', 10, {postId: 1})).toBe(true);
        expect(set.matches('all', 10, null)).toBe(false);

        expect(set.remove({payloadType: 10, filter: {postId: 1}, scope: 'all'})).toBe(true);
        expect(set.remove({payloadType: 10, filter: {postId: 1}, scope: 'all'})).toBe(false);
        expect(set.size).toBe(1);
    });

    it('takes a matcher and prunes by tag', () => {
        const set = createSubscriptionSet();

        set.add({payloadType: 1, match: payload => (payload as {n: number}).n > 2, tag: 'role:a'});
        set.add({payloadType: 2, tag: 'role:b'});

        expect(set.matches('user', 1, {n: 3})).toBe(true);
        expect(set.matches('user', 1, {n: 1})).toBe(false);
        expect(set.matches('user', 2, 'anything')).toBe(true);
        expect(set.removeWhere(item => item.tag === 'role:a')).toBe(1);
        expect(set.list().map(item => item.payloadType)).toEqual([2]);
    });
});
