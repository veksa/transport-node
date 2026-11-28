import type {ISocketMessage} from '@veksa/transport';
import {
    CloseCode,
    createDispatcher,
    ErrorCode,
    IFrameHandler,
    ITransportHooks,
    ITransportServerOptions,
    ProtocolError,
    toAll,
    toSession,
    toSocket,
    toUser,
    TransportServer,
} from '../index';
import {FakeRawSocket, fakeRequest, flush, frame, MemorySessionStore} from '../testing';

interface Session {
    userId: number;
    sessionId: string;
}

const ERROR = 50;
const HEARTBEAT = 102;
const PING = 110;
const PONG = 111;
const AUTHORIZE = 500;
const ECHO = 600;
const BULK = 700;

const silentLogger = {log: jest.fn(), warn: jest.fn(), error: jest.fn()};

const echo: IFrameHandler<Session> = message => ({payloadType: message.payloadType + 1, payload: message.payload, clientMsgId: 'ignored'});

const setup = (options: Partial<ITransportServerOptions<Session>> = {}) => {
    let clock = 1_000;
    const server = new TransportServer<Session>({
        protocols: ['test-v1'],
        errorPayloadType: ERROR,
        livenessPayloadTypes: [HEARTBEAT],
        maxPayloadBytes: 64 * 1024,
        handler: echo,
        logger: silentLogger,
        now: () => clock,
        ...options,
    });
    const connect = (address = '203.0.113.10') => {
        const raw = new FakeRawSocket();
        const socket = server.accept(raw, fakeRequest({address}))!;

        return {raw, socket};
    };

    return {
        server,
        connect,
        advance: (ms: number) => {
            clock += ms;
        },
    };
};

afterEach(() => jest.clearAllMocks());

describe('frame pipeline', () => {
    it('answers a request with the reply under the request clientMsgId', async () => {
        const {server, connect} = setup();
        const {raw} = connect();
        const request = frame(ECHO, {a: 1});

        raw.receive(request);
        await flush();

        expect(raw.messages()).toEqual([{payloadType: ECHO + 1, payload: {a: 1}, clientMsgId: request.clientMsgId}]);
        await server.close();
    });

    it('echoes liveness frames with {} and the same clientMsgId, past every hook', async () => {
        const hooks: ITransportHooks<Session> = {onRequest: jest.fn(), onResponse: jest.fn()};
        const handler = jest.fn(echo);
        const {server, connect} = setup({hooks, handler});
        const {raw} = connect();

        raw.receive(frame(HEARTBEAT, {anything: true}, 'hb'));
        await flush();

        expect(raw.messages()).toEqual([{payloadType: HEARTBEAT, payload: {}, clientMsgId: 'hb'}]);
        expect(handler).not.toHaveBeenCalled();
        expect(hooks.onRequest).not.toHaveBeenCalled();
        await server.close();
    });

    it('answers a liveness type with its own reply builder, and falls back to the echo when it throws', async () => {
        const onFault = jest.fn();
        let fail = false;
        const {server, connect} = setup({
            hooks: {onFault},
            livenessReplies: {
                [PING]: () => {
                    if (fail) {
                        throw new Error('clock');
                    }

                    return {payloadType: PONG, payload: {serverTime: 42}};
                },
            },
        });
        const {raw} = connect();

        raw.receive(frame(PING, {}, 'p1'));
        await flush();
        fail = true;
        raw.receive(frame(PING, {}, 'p2'));
        await flush();

        expect(raw.messages()).toEqual([
            {payloadType: PONG, payload: {serverTime: 42}, clientMsgId: 'p1'},
            {payloadType: PING, payload: {}, clientMsgId: 'p2'},
        ]);
        expect(onFault).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({kind: 'hook'}));
        await server.close();
    });

    it('drops an undecodable frame or one without clientMsgId, with no reply', async () => {
        const onUndecodable = jest.fn();
        const {server, connect} = setup({hooks: {onUndecodable}});
        const {raw} = connect();

        raw.receive('not json');
        raw.receive(JSON.stringify({payloadType: ECHO, payload: {}}));
        raw.receive(JSON.stringify({payloadType: ECHO, payload: {}, clientMsgId: ''}));
        raw.receive('null');
        await flush();

        expect(raw.sent).toHaveLength(0);
        expect(onUndecodable).toHaveBeenCalledTimes(4);
        expect(raw.readyState).toBe(1);
        await server.close();
    });

    it('refuses a payloadType that is not an integer and a payload that is not an object', async () => {
        const {server, connect} = setup();
        const {raw} = connect();

        raw.receive({payloadType: '600', payload: {}, clientMsgId: 'a'} as never);
        raw.receive({payloadType: ECHO, payload: [1], clientMsgId: 'b'});
        raw.receive({payloadType: ECHO, payload: null, clientMsgId: 'c'} as never);
        raw.receive({payloadType: ECHO, payload: 'x', clientMsgId: 'd'} as never);
        raw.receive(JSON.stringify({payloadType: ECHO, clientMsgId: 'e'}));
        await flush();

        const codes = (id: string) => (raw.replyTo(id)?.payload as {errorCode?: string}).errorCode;

        expect(['a', 'b', 'c', 'd'].map(codes)).toEqual(Array(4).fill(ErrorCode.InvalidRequest));
        expect(raw.replyTo('e')).toEqual({payloadType: ECHO + 1, payload: {}, clientMsgId: 'e'});
        await server.close();
    });

    it('refuses a NUL anywhere in the payload with INVALID_PARAMETER', async () => {
        const handler = jest.fn(echo);
        const {server, connect} = setup({handler});
        const {raw} = connect();

        raw.receive(frame(ECHO, {text: 'a\u0000b'}, 'n'));
        await flush();

        expect(raw.replyTo('n')).toEqual({
            payloadType: ERROR,
            payload: {errorCode: ErrorCode.InvalidParameter, description: expect.any(String)},
            clientMsgId: 'n',
        });
        expect(handler).not.toHaveBeenCalled();
        await server.close();
    });

    it('answers a deeply nested payload instead of overflowing the stack', async () => {
        const onFault = jest.fn();
        const handler: IFrameHandler<Session> = message => ({payloadType: message.payloadType + 1, payload: {}, clientMsgId: 'ignored'});
        const {server, connect} = setup({hooks: {onFault}, handler});
        const {raw} = connect();
        const depth = 20_000;

        raw.receive(`{"payloadType":${ECHO},"clientMsgId":"deep","payload":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}`);
        await flush();

        expect(raw.replyTo('deep')?.payloadType).toBe(ECHO + 1);
        expect(onFault).not.toHaveBeenCalled();
        await server.close();
    });

    it('answers a request whose handler subscribes with a deeply nested filter, without a fault', async () => {
        const onFault = jest.fn();
        const handler: IFrameHandler<Session> = (message, {socket}) => {
            socket.subscriptions.add({payloadType: 1, filter: message.payload as Record<string, unknown>});

            return {payloadType: message.payloadType + 1, payload: {}, clientMsgId: 'ignored'};
        };
        const {server, connect} = setup({hooks: {onFault}, handler});
        const {raw} = connect();
        const depth = 20_000;

        raw.receive(`{"payloadType":${ECHO},"clientMsgId":"deep","payload":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}`);
        await flush();

        expect(raw.replyTo('deep')?.payloadType).toBe(ECHO + 1);
        expect(onFault).not.toHaveBeenCalled();
        await server.close();
    });

    it('turns a ProtocolError into the error frame, a product error through toRefusal, anything else into UNKNOWN_ERROR', async () => {
        class ApiError extends Error {
            constructor(public readonly code: string) {
                super(code);
            }
        }

        const onFault = jest.fn();
        const {server, connect} = setup({
            hooks: {onFault},
            toRefusal: error => (error instanceof ApiError ? {errorCode: error.code.toUpperCase()} : undefined),
            handler: message => {
                if (message.payloadType === 1) {
                    throw new ProtocolError('ACCESS_DENIED', 'No.');
                }

                if (message.payloadType === 2) {
                    throw new ApiError('not_found');
                }

                if (message.payloadType === 3) {
                    return undefined as never;
                }

                return Promise.reject(new Error('boom'));
            },
        });
        const {raw} = connect();

        for (const type of [1, 2, 3, 4]) {
            raw.receive(frame(type, {}, `r${type}`));
        }

        await flush();

        expect(raw.replyTo('r1')?.payload).toEqual({errorCode: 'ACCESS_DENIED', description: 'No.'});
        expect(raw.replyTo('r2')?.payload).toEqual({errorCode: 'NOT_FOUND'});
        expect(raw.replyTo('r3')?.payload).toEqual({errorCode: ErrorCode.UnknownError});
        expect(raw.replyTo('r4')?.payload).toEqual({errorCode: ErrorCode.UnknownError});
        expect(onFault).toHaveBeenCalledTimes(2);
        expect(onFault).toHaveBeenCalledWith(expect.objectContaining({message: 'boom'}), expect.objectContaining({kind: 'handler', request: expect.objectContaining({clientMsgId: 'r4'})}));
        await server.close();
    });

    it('writes a fault to the logger when no onFault hook is set', async () => {
        const {server, connect} = setup({handler: () => Promise.reject(new Error('boom')), describe: type => (type === ECHO ? 'EchoReq' : undefined)});
        const {raw} = connect();

        raw.receive(frame(ECHO));
        await flush();

        expect(silentLogger.error).toHaveBeenCalledWith('Transport handler fault on EchoReq (600)', expect.stringContaining('boom'));
        await server.close();
    });

    it('routes through a dispatcher and refuses an unknown type', async () => {
        const {server, connect} = setup({handler: createDispatcher<Session>({routes: [{from: 600, to: 699, handle: echo}]})});
        const {raw} = connect();

        raw.receive(frame(700, {}, 'u'));
        await flush();

        expect(raw.replyTo('u')?.payload).toEqual({errorCode: ErrorCode.UnknownMessage, description: 'Unknown message: 700'});
        await server.close();
    });

    it('gives every onRequest exactly one onResponse, with the error code and the redacted payloads', async () => {
        const onRequest = jest.fn();
        const onResponse = jest.fn();
        const {server, connect} = setup({
            hooks: {onRequest, onResponse},
            redact: message => ({...(message.payload as object), secret: '***'}),
            handler: message => {
                if (message.payloadType === 1) {
                    throw new ProtocolError('NOPE');
                }

                return echo(message, {} as never);
            },
        });
        const {raw} = connect();

        raw.receive(frame(ECHO, {secret: 's'}, 'ok'));
        raw.receive(frame(1, {}, 'no'));
        raw.receive(frame(ECHO, {bad: '\u0000'}, 'nul'));
        await flush();

        expect(onRequest).toHaveBeenCalledTimes(3);
        expect(onResponse).toHaveBeenCalledTimes(3);

        const byId = (id: string) => onResponse.mock.calls.map(call => call[1]).find(info => info.request.clientMsgId === id);

        expect(byId('ok')).toEqual(expect.objectContaining({payload: {secret: '***'}, replyPayload: {secret: '***'}, durationMs: 0}));
        expect(byId('ok').errorCode).toBeUndefined();
        expect(byId('no').errorCode).toBe('NOPE');
        expect(byId('nul').errorCode).toBe(ErrorCode.InvalidParameter);
        await server.close();
    });

    it('keeps serving when a hook throws', async () => {
        const onFault = jest.fn();
        const {server, connect} = setup({
            hooks: {
                onFault,
                onRequest: () => {
                    throw new Error('hook');
                },
                onConnect: () => {
                    throw new Error('hook');
                },
            },
        });
        const {raw} = connect();

        raw.receive(frame(ECHO, {}, 'h'));
        await flush();

        expect(raw.replyTo('h')?.payloadType).toBe(ECHO + 1);
        expect(onFault).toHaveBeenCalledTimes(2);
        await server.close();
    });

    it('wraps each frame in aroundFrame', async () => {
        const seen: string[] = [];
        const {server, connect} = setup({
            hooks: {
                aroundFrame: async (_socket, run) => {
                    seen.push('before');
                    await run();
                    seen.push('after');
                },
            },
            handler: message => {
                seen.push('handle');

                return echo(message, {} as never);
            },
        });
        const {raw} = connect();

        raw.receive(frame(ECHO));
        await flush();

        expect(seen).toEqual(['before', 'handle', 'after']);
        await server.close();
    });

    it('reads binary frames through the codec', async () => {
        const decode = jest.fn((data: string | ArrayBuffer) => JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString()));
        const {server, connect} = setup({codec: {encode: message => JSON.stringify(message), decode}});
        const {raw} = connect();

        raw.emit('message', Buffer.from(JSON.stringify(frame(ECHO, {}, 'bin'))), true);
        await flush();

        expect(decode.mock.calls[0][0]).toBeInstanceOf(ArrayBuffer);
        expect(raw.replyTo('bin')?.payloadType).toBe(ECHO + 1);
        await server.close();
    });
});

describe('rate limit', () => {
    it('counts every frame, refuses with RATE_LIMITED and closes after the strike limit', async () => {
        const onRateLimit = jest.fn();
        const {server, connect} = setup({limits: {burst: 2, refillPerSecond: 1, strikeLimit: 3}, hooks: {onRateLimit}});
        const {raw} = connect();

        raw.receive(frame(HEARTBEAT, {}, 'h1'));
        raw.receive('junk');
        raw.receive(frame(ECHO, {}, 'r1'));
        raw.receive(frame(ECHO, {}, 'r2'));
        raw.receive(frame(ECHO, {}, 'r3'));
        await flush();

        expect(raw.replyTo('h1')?.payloadType).toBe(HEARTBEAT);
        expect(raw.replyTo('r1')?.payload).toEqual({errorCode: ErrorCode.RateLimited});
        expect(raw.replyTo('r2')?.payload).toEqual({errorCode: ErrorCode.RateLimited});
        expect(raw.replyTo('r3')).toBeUndefined();
        expect(raw.readyState).toBe(3);
        expect(raw.closeCode).toBe(CloseCode.PolicyViolation);
        expect(onRateLimit.mock.calls.map(call => call[1].verdict)).toEqual(['limited', 'limited', 'close']);
        await server.close();
    });

    it('lets budgetExemptPayloadTypes frames through without drawing on the budget', async () => {
        const onRateLimit = jest.fn();
        const {server, connect} = setup({
            limits: {burst: 1, refillPerSecond: 1, strikeLimit: 2},
            budgetExemptPayloadTypes: [BULK],
            hooks: {onRateLimit},
        });
        const {raw} = connect();

        for (let index = 0; index < 10; index += 1) {
            raw.receive(frame(BULK, {}, `b${index}`));
        }
        raw.receive(frame(ECHO, {}, 'r1'));
        raw.receive(frame(ECHO, {}, 'r2'));
        raw.receive(frame(BULK, {}, 'b10'));
        await flush();

        expect(raw.replyTo('b9')?.payloadType).toBe(BULK + 1);
        expect(raw.replyTo('b10')?.payloadType).toBe(BULK + 1);
        expect(raw.replyTo('r1')?.payloadType).toBe(ECHO + 1);
        expect(raw.replyTo('r2')?.payload).toEqual({errorCode: ErrorCode.RateLimited});
        expect(raw.readyState).toBe(1);
        expect(onRateLimit.mock.calls.map(call => call[1].verdict)).toEqual(['limited']);
        await server.close();
    });

    it('limits frameBudgets payloadTypes on a bucket of their own, apart from the shared one', async () => {
        const onRateLimit = jest.fn();
        const {server, connect, advance} = setup({
            limits: {burst: 2, refillPerSecond: 1, strikeLimit: 5},
            frameBudgets: [{payloadTypes: [BULK], burst: 3, refillPerSecond: 1, strikeLimit: 2}],
            hooks: {onRateLimit},
        });
        const {raw} = connect();

        raw.receive(frame(BULK, {}, 'b1'));
        raw.receive(frame(BULK, {}, 'b2'));
        raw.receive(frame(BULK, {}, 'b3'));
        raw.receive(frame(BULK, {}, 'b4'));
        raw.receive(frame(ECHO, {}, 'r1'));
        raw.receive(frame(ECHO, {}, 'r2'));
        raw.receive(frame(ECHO, {}, 'r3'));
        await flush();

        expect(raw.replyTo('b3')?.payloadType).toBe(BULK + 1);
        expect(raw.replyTo('b4')?.payload).toEqual({errorCode: ErrorCode.RateLimited});
        expect(raw.replyTo('r2')?.payloadType).toBe(ECHO + 1);
        expect(raw.replyTo('r3')?.payload).toEqual({errorCode: ErrorCode.RateLimited});

        advance(1_000);
        raw.receive(frame(BULK, {}, 'b5'));
        await flush();
        raw.receive(frame(BULK, {}, 'b6'));
        raw.receive(frame(BULK, {}, 'b7'));
        await flush();

        expect(raw.replyTo('b5')?.payloadType).toBe(BULK + 1);
        expect(raw.replyTo('b6')?.payload).toEqual({errorCode: ErrorCode.RateLimited});
        expect(raw.replyTo('b7')).toBeUndefined();
        expect(raw.closeCode).toBe(CloseCode.PolicyViolation);
        expect(onRateLimit.mock.calls.map(call => call[1].verdict)).toEqual(['limited', 'limited', 'limited', 'close']);
        await server.close();
    });

    it('keeps counting unreadable frames on the shared budget when budgets are set', async () => {
        const {server, connect} = setup({
            limits: {burst: 1, refillPerSecond: 1, strikeLimit: 1},
            budgetExemptPayloadTypes: [BULK],
            frameBudgets: [{payloadTypes: [HEARTBEAT], burst: 5, refillPerSecond: 1}],
        });
        const {raw} = connect();

        raw.receive('junk');
        raw.receive(JSON.stringify({payloadType: BULK, payload: {}}));
        await flush();

        expect(raw.closeCode).toBe(CloseCode.PolicyViolation);
        await server.close();
    });

    it('refuses a payloadType placed in two budgets', () => {
        expect(() => setup({budgetExemptPayloadTypes: [BULK], frameBudgets: [{payloadTypes: [BULK], burst: 1, refillPerSecond: 1}]}))
            .toThrow('more than one frame budget');
        expect(() => setup({frameBudgets: [{payloadTypes: [BULK], burst: 1, refillPerSecond: 1}, {payloadTypes: [BULK], burst: 2, refillPerSecond: 1}]}))
            .toThrow('more than one frame budget');
    });
});

describe('connections', () => {
    it('caps sockets per address and frees the slot on close', async () => {
        const onRefuse = jest.fn();
        const {server, connect} = setup({limits: {socketsPerAddress: 2}, hooks: {onRefuse}});
        const first = connect('198.51.100.1');

        connect('198.51.100.1');

        const third = new FakeRawSocket();

        expect(server.accept(third, fakeRequest({address: '198.51.100.1'}))).toBeUndefined();
        expect(third.closeCode).toBe(CloseCode.PolicyViolation);
        expect(onRefuse).toHaveBeenCalledWith(expect.objectContaining({reason: 'address-limit', address: '198.51.100.1'}));
        expect(connect('198.51.100.2').socket).toBeDefined();

        first.raw.hangUp();
        expect(connect('198.51.100.1').socket).toBeDefined();
        await server.close();
    });

    it('fires onDisconnect once and releases the session', async () => {
        const onDisconnect = jest.fn();
        const onSessionChange = jest.fn();
        const {server, connect} = setup({hooks: {onDisconnect, onSessionChange}});
        const {raw, socket} = connect();

        socket.bind({userId: 1, sessionId: 's'});
        raw.hangUp();
        socket.close();
        raw.hangUp();

        expect(onDisconnect).toHaveBeenCalledTimes(1);
        expect(onDisconnect).toHaveBeenCalledWith(socket, {reason: 'closed'});
        expect(onSessionChange).toHaveBeenLastCalledWith(socket, {previous: {userId: 1, sessionId: 's'}, next: undefined});
        expect(server.localSockets(toUser(1))).toEqual([]);
        expect(socket.bind({userId: 1, sessionId: 's'})).toBe(false);
        expect(server.size).toBe(0);
        await server.close();
    });

    it('closes idle sockets on the sweep, and a failing socket does not stop the sweep', async () => {
        const onFault = jest.fn();
        const {server, connect, advance} = setup({limits: {idleTimeoutMs: 1000}, hooks: {onFault}});
        const broken = connect();
        const quiet = connect();
        const busy = connect();

        broken.raw.close = () => {
            throw new Error('close failed');
        };

        advance(600);
        busy.raw.receive(frame(HEARTBEAT));
        await flush();
        advance(600);
        server.sweep();

        expect(broken.raw.terminated).toBe(true);
        expect(quiet.raw.closeCode).toBeNull();
        expect(busy.raw.readyState).toBe(1);
        expect(onFault).toHaveBeenCalledWith(expect.objectContaining({message: 'close failed'}), expect.objectContaining({kind: 'socket'}));
        await server.close();
    });

    it('runs the sweep on a timer that does not hold the process', async () => {
        jest.useFakeTimers();

        try {
            const {server, connect, advance} = setup({limits: {idleTimeoutMs: 1000, sweepIntervalMs: 100}});
            const {raw} = connect();

            advance(2000);
            jest.advanceTimersByTime(100);

            expect(raw.readyState).toBe(3);
            await server.close();
        } finally {
            jest.useRealTimers();
        }
    });

    it('shuts down gracefully: answers frames in flight, then closes with 1001 and refuses new sockets', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const {server, connect} = setup({handler: async message => {
            await gate;

            return echo(message, {} as never);
        }});
        const {raw} = connect();

        raw.receive(frame(ECHO, {}, 'slow'));
        await flush();

        const closing = server.close();

        raw.receive(frame(ECHO, {}, 'late'));
        release();
        await closing;

        expect(raw.replyTo('slow')?.payloadType).toBe(ECHO + 1);
        expect(raw.replyTo('late')).toBeUndefined();
        expect(raw.closeCode).toBe(CloseCode.GoingAway);

        const after = new FakeRawSocket();

        expect(server.accept(after)).toBeUndefined();
        expect(after.closeCode).toBe(CloseCode.GoingAway);
        expect(server.close()).toBe(closing);
    });

    it('stops waiting for a stuck frame after the shutdown timeout', async () => {
        const {server, connect} = setup({limits: {shutdownTimeoutMs: 20}, handler: () => new Promise<never>(() => undefined)});
        const {raw} = connect();

        raw.receive(frame(ECHO));
        await flush();
        await server.close();

        expect(raw.closeCode).toBe(CloseCode.GoingAway);
    });
});

describe('sessions', () => {
    it('re-checks a bound session on every frame and closes the socket when it is gone', async () => {
        const store = new MemorySessionStore<Session>();
        const onResponse = jest.fn();
        const onDisconnect = jest.fn();
        const {server, connect} = setup({sessionStore: store, hooks: {onResponse, onDisconnect}});
        const {raw, socket} = connect();

        raw.receive(frame(ECHO, {}, 'anon'));
        await flush();
        expect(store.checks).toBe(0);

        socket.bind({userId: 1, sessionId: 's1'});
        raw.receive(frame(ECHO, {}, 'live'));
        await flush();
        expect(raw.replyTo('live')?.payloadType).toBe(ECHO + 1);

        store.revoke('s1');
        raw.receive(frame(ECHO, {}, 'dead'));
        await flush();

        expect(raw.replyTo('dead')).toBeUndefined();
        expect(raw.closeCode).toBeNull();
        expect(onDisconnect).toHaveBeenCalledWith(socket, {reason: 'revoked'});
        expect(onResponse).toHaveBeenCalledTimes(3);
        expect(onResponse.mock.calls[2][1].reply).toBeUndefined();
        await server.close();
    });

    it('lets a rebind request run anonymously on a dead session', async () => {
        const store = new MemorySessionStore<Session>();
        const handler = jest.fn<ISocketMessage, Parameters<IFrameHandler<Session>>>((message, context) => {
            expect(context.session).toBeUndefined();
            context.bind({userId: 1, sessionId: 's2'});

            return {payloadType: AUTHORIZE + 1, payload: {}, clientMsgId: ''};
        });
        const {server, connect} = setup({sessionStore: store, rebindPayloadTypes: [AUTHORIZE], handler});
        const {raw, socket} = connect();

        socket.bind({userId: 1, sessionId: 's1'});
        store.revoke('s1');
        raw.receive(frame(AUTHORIZE, {}, 'auth'));
        await flush();

        expect(raw.replyTo('auth')?.payloadType).toBe(AUTHORIZE + 1);
        expect(socket.session).toEqual({userId: 1, sessionId: 's2'});
        await server.close();
    });

    it('answers UNKNOWN_ERROR when the session store fails', async () => {
        const onFault = jest.fn();
        const {server, connect} = setup({sessionStore: {isLive: () => Promise.reject(new Error('db'))}, hooks: {onFault}});
        const {raw, socket} = connect();

        socket.bind({userId: 1, sessionId: 's1'});
        raw.receive(frame(ECHO, {}, 'x'));
        await flush();

        expect(raw.replyTo('x')?.payload).toEqual({errorCode: ErrorCode.UnknownError});
        expect(onFault).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({kind: 'session-store'}));
        await server.close();
    });

    it('clears subscriptions when the user changes or the socket is unbound, not on a refresh of the same user', async () => {
        const {server, connect} = setup();
        const {socket} = connect();

        socket.bind({userId: 1, sessionId: 'a'});
        socket.subscriptions.add({payloadType: 1});
        socket.bind({userId: 1, sessionId: 'b'});
        expect(socket.subscriptions.size).toBe(1);

        socket.bind({userId: 2, sessionId: 'c'});
        expect(socket.subscriptions.size).toBe(0);

        socket.subscriptions.add({payloadType: 1});
        socket.unbind();
        expect(socket.subscriptions.size).toBe(0);
        await server.close();
    });

    it('uses a custom session identity', async () => {
        const {server, connect} = setup({sessionIdentity: session => ({userId: (session as unknown as {account: string}).account})});
        const {socket} = connect();

        socket.bind({account: 'acc'} as never);
        expect(server.localSockets(toUser('acc'))).toEqual([socket]);
        await server.close();
    });
});

describe('operations on one instance', () => {
    const bound = (setupResult: ReturnType<typeof setup>, userId: number, sessionId: string) => {
        const connection = setupResult.connect();

        connection.socket.bind({userId, sessionId});

        return connection;
    };

    it('pushes to a user, a session, a socket, everyone and the anonymous, with a fresh clientMsgId', async () => {
        const context = setup();
        const a1 = bound(context, 1, 'a1');
        const a2 = bound(context, 1, 'a2');
        const b = bound(context, 2, 'b1');
        const anon = context.connect();
        const push = {payloadType: 900, payload: {n: 1}};

        await context.server.push(toUser(1), push);
        await context.server.push(toUser('1', {exceptSessionIds: ['a2']}), push);
        await context.server.push(toUser(1, {sessionIds: ['a2']}), push);
        await context.server.push(toSession('b1'), push);
        await context.server.push(toSocket(anon.socket.id), push);
        await context.server.push(toAll(), push, {exceptSocketId: a1.socket.id});
        await context.server.push({kind: 'anonymous'}, push);

        expect([a1, a2, b, anon].map(item => item.raw.sent.length)).toEqual([2, 3, 2, 3]);

        const ids = new Set(a2.raw.messages().map(message => message.clientMsgId));

        expect(ids.size).toBe(3);
        expect(a1.raw.last()).toEqual({payloadType: 900, payload: {n: 1}, clientMsgId: expect.any(String)});
        await context.server.close();
    });

    it('pushes only to subscribed sockets when asked, by scope', async () => {
        const context = setup();
        const a = bound(context, 1, 'a');
        const b = bound(context, 1, 'b');
        const c = bound(context, 3, 'c');

        a.socket.subscriptions.add({payloadType: 900, filter: {postId: 7}});
        c.socket.subscriptions.add({payloadType: 900, filter: {postId: 7}, scope: 'all'});

        await context.server.push(toUser(1), {payloadType: 900, payload: {postId: 7}}, {subscribed: true});
        await context.server.push(toUser(1), {payloadType: 900, payload: {postId: 8}}, {subscribed: true});
        await context.server.push(toAll(), {payloadType: 900, payload: {postId: 7, more: 1}}, {subscribed: true});

        expect([a, b, c].map(item => item.raw.sent.length)).toEqual([1, 0, 1]);
        await context.server.close();
    });

    it('applies named filters and warns once about an unknown one', async () => {
        const context = setup({
            filters: {
                minAppVersion: (socket, arg) => Number(socket.data.appVersion ?? 0) >= Number(arg),
            },
        });
        const oldApp = bound(context, 1, 'a');
        const newApp = bound(context, 1, 'b');

        newApp.socket.data.appVersion = 5;
        await context.server.push(toUser(1), {payloadType: 900, payload: {}}, {where: {minAppVersion: 3}});
        await context.server.push(toUser(1), {payloadType: 900, payload: {}}, {where: {unknown: 1}});
        await context.server.push(toUser(1), {payloadType: 900, payload: {}}, {where: {unknown: 1}});

        expect([oldApp.raw.sent.length, newApp.raw.sent.length]).toEqual([0, 1]);
        expect(silentLogger.warn).toHaveBeenCalledTimes(1);
        await context.server.close();
    });

    it('revokes a session: closes its sockets but the kept one, which becomes anonymous', async () => {
        const context = setup();
        const keep = bound(context, 1, 's');
        const other = bound(context, 1, 's');
        const elsewhere = bound(context, 1, 't');

        await context.server.revoke(toSession('s'), {keepSocketId: keep.socket.id});

        expect(keep.raw.readyState).toBe(1);
        expect(keep.socket.session).toBeUndefined();
        expect(other.raw.readyState).toBe(3);
        expect(other.raw.closeCode).toBeNull();
        expect(elsewhere.raw.readyState).toBe(1);
        await context.server.close();
    });

    it('disconnects a user but one socket, which stays bound', async () => {
        const context = setup();
        const keep = bound(context, 1, 'a');
        const other = bound(context, 1, 'b');

        await context.server.disconnect(toUser(1), {exceptSocketId: keep.socket.id});

        expect(keep.socket.session).toEqual({userId: 1, sessionId: 'a'});
        expect(other.raw.readyState).toBe(3);
        await context.server.close();
    });

    it('rebinds the bound sockets of a session to its successor', async () => {
        const context = setup();
        const a = bound(context, 1, 'old');
        const anon = context.connect();

        await context.server.rebind(toSession('old'), {userId: 1, sessionId: 'new'});

        expect(a.socket.session).toEqual({userId: 1, sessionId: 'new'});
        expect(context.server.localSockets(toSession('new'))).toEqual([a.socket]);
        expect(context.server.localSockets(toSession('old'))).toEqual([]);
        expect(anon.socket.session).toBeUndefined();
        await context.server.close();
    });

    it('reports a frame the codec cannot encode and sends nothing', async () => {
        const onFault = jest.fn();
        const context = setup({hooks: {onFault}});
        const {raw} = context.connect();
        const cyclic: Record<string, unknown> = {};

        cyclic.self = cyclic;
        await context.server.push(toAll(), {payloadType: 900, payload: cyclic});

        expect(raw.sent).toHaveLength(0);
        expect(onFault).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({kind: 'encode'}));
        await context.server.close();
    });
});

describe('options', () => {
    it('rejects a missing payload limit, an empty protocol list and an error type that is a liveness type', () => {
        const base = {protocols: ['p'], errorPayloadType: 50, livenessPayloadTypes: [102], maxPayloadBytes: 1024};

        expect(() => new TransportServer({...base, maxPayloadBytes: 0})).toThrow('maxPayloadBytes');
        expect(() => new TransportServer({...base, protocols: []})).toThrow('protocols');
        expect(() => new TransportServer({...base, livenessPayloadTypes: [50]})).toThrow('liveness');
    });
});
