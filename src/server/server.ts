import {randomUUID} from 'node:crypto';
import type {IncomingMessage, Server as HttpServer} from 'node:http';
import type {Duplex} from 'node:stream';
import type {ISocketMessage, ITransportCodec} from '@veksa/transport';
import {WebSocketServer} from 'ws';
import type {IEventBus} from '../bus/bus.interface';
import {createLocalBus} from '../bus/localBus';
import {createAddressResolver} from '../clientAddress';
import {ErrorCode, isProtocolError} from '../errors';
import {carriesNul, createJsonFrameCodec, errorCodeOf, errorFrame, isPayloadObject, nulDescription} from '../frame';
import type {
    DisconnectReason,
    FaultKind,
    IAddressResolver,
    IFrameBudget,
    IFrameHandler,
    IPushMessage,
    IPushOptions,
    IRawSocket,
    IRefusal,
    IRequestContext,
    ISessionIdentity,
    ITransportHooks,
    ITransportLimits,
    ITransportLogger,
    ITransportServerOptions,
    ITransportSocket,
    RefusalReason,
} from '../interfaces';
import {RateVerdict, TokenBucket} from '../rateLimiter';
import type {SubscriptionScope} from './subscriptions';
import {TransportSocket} from './socket';
import type {ITarget} from './targets';

export const defaultLimits: ITransportLimits = {
    burst: 60,
    refillPerSecond: 20,
    strikeLimit: 30,
    socketsPerAddress: 50,
    idleTimeoutMs: 120_000,
    sweepIntervalMs: 5_000,
    shutdownTimeoutMs: 10_000,
};

/** Close codes the server sends. 1000 is never sent: the client reads it as "done" and stays down. */
export const CloseCode = {
    /** Shutdown or restart: come back. */
    GoingAway: 1001,
    /** The socket broke the rules (frame flood). */
    PolicyViolation: 1008,
} as const;

const ENVELOPE_VERSION = 1;

type Operation = 'push' | 'disconnect' | 'revoke' | 'rebind';

interface IEnvelope {
    v: number;
    from: string;
    op: Operation;
    target: ITarget;
    /** push: the frame as the codec wrote it; base64 when `binary`. */
    frame?: string;
    binary?: boolean;
    options?: IPushOptions;
    exceptSocketId?: string;
    keepSocketId?: string;
    session?: unknown;
}

const consoleLogger: ITransportLogger = {
    log: message => console.log(message),
    warn: message => console.warn(message),
    error: (message, detail) => console.error(message, detail ?? ''),
};

const defaultIdentity = (session: unknown): ISessionIdentity => {
    const record = (session ?? {}) as {userId?: string | number; sessionId?: string | number};

    return {userId: record.userId ?? '', sessionId: record.sessionId};
};

const toArrayBuffer = (data: Buffer): ArrayBuffer => {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
};

const readRaw = (data: unknown, isBinary: boolean): string | ArrayBuffer => {
    const buffer = Array.isArray(data)
        ? Buffer.concat(data as Buffer[])
        : data instanceof ArrayBuffer
            ? Buffer.from(data)
            : Buffer.isBuffer(data)
                ? data
                : Buffer.from(String(data));

    return isBinary ? toArrayBuffer(buffer) : buffer.toString('utf8');
};

const statusText: Record<number, string> = {
    400: 'Bad Request',
    404: 'Not Found',
    429: 'Too Many Requests',
    503: 'Service Unavailable',
};

/**
 * The server side of the protocol over one WebSocket path: connections, the frame pipeline, sessions, push and
 * revocation across instances, limits and hooks.
 *
 * Per frame, in this order: frame budget (every frame counts, unreadable and liveness ones included, but for
 * `budgetExemptPayloadTypes`; `frameBudgets` payloadTypes draw from their own), decoding (an unreadable frame or one
 * without a `clientMsgId` is dropped: there is nothing to answer), liveness echo, request
 * shape (`INVALID_REQUEST`), NUL (`INVALID_PARAMETER`), the bound session still live (else the socket is closed),
 * dispatch. Every request gets exactly one reply while its socket is open.
 */
export class TransportServer<TSession = unknown, TData extends object = Record<string, unknown>> {
    public readonly instanceId: string;

    public readonly limits: ITransportLimits;

    private handler?: IFrameHandler<TSession, TData>;

    private readonly codec: ITransportCodec<ISocketMessage>;

    private readonly path: string;

    private readonly protocols: readonly string[];

    private readonly liveness: ReadonlySet<number>;

    private readonly rebindTypes: ReadonlySet<number>;

    private readonly budgetExempt: ReadonlySet<number>;

    private readonly frameBudgets: readonly IFrameBudget[];

    /** The index in `frameBudgets` of each payloadType limited apart. */
    private readonly budgetIndex = new Map<number, number>();

    private readonly resolveAddress: IAddressResolver;

    private readonly identity: (session: TSession) => ISessionIdentity;

    private readonly hooks: ITransportHooks<TSession, TData>;

    private readonly logger: ITransportLogger;

    private readonly bus: IEventBus;

    private readonly channel: string;

    private readonly now: () => number;

    private readonly createId: () => string;

    private readonly wss: WebSocketServer;

    private readonly sockets = new Map<string, TransportSocket<TSession, TData>>();

    private readonly byUser = new Map<string, Set<TransportSocket<TSession, TData>>>();

    private readonly bySession = new Map<string, Set<TransportSocket<TSession, TData>>>();

    private readonly perAddress = new Map<string, number>();

    private readonly inFlight = new Set<Promise<void>>();

    private readonly attached: {server: HttpServer; listener: (...args: any[]) => void}[] = [];

    private readonly warnedFilters = new Set<string>();

    private sweepTimer?: NodeJS.Timeout;

    private stopListening?: () => Promise<void> | void;

    private listening?: Promise<void>;

    private shuttingDown = false;

    private closed?: Promise<void>;

    constructor(private readonly options: ITransportServerOptions<TSession, TData>) {
        if (!Number.isInteger(options.maxPayloadBytes) || options.maxPayloadBytes <= 0) {
            throw new Error('maxPayloadBytes must be a positive integer');
        }

        this.protocols = typeof options.protocols === 'string' ? [options.protocols] : [...options.protocols];

        if (this.protocols.length === 0) {
            throw new Error('protocols must name at least one subprotocol');
        }

        this.instanceId = options.instanceId ?? randomUUID();
        this.limits = {...defaultLimits, ...options.limits};
        this.handler = options.handler;
        this.codec = options.codec ?? createJsonFrameCodec();
        this.path = options.path ?? '/ws';
        this.liveness = new Set([
            ...options.livenessPayloadTypes,
            ...Object.keys(options.livenessReplies ?? {}).map(Number),
        ]);
        this.rebindTypes = new Set(options.rebindPayloadTypes ?? []);
        this.budgetExempt = new Set(options.budgetExemptPayloadTypes ?? []);
        this.frameBudgets = options.frameBudgets ?? [];
        this.frameBudgets.forEach((budget, index) => {
            budget.payloadTypes.forEach(payloadType => {
                if (this.budgetExempt.has(payloadType) || this.budgetIndex.has(payloadType)) {
                    throw new Error(`payloadType ${payloadType} is in more than one frame budget`);
                }

                this.budgetIndex.set(payloadType, index);
            });
        });
        this.resolveAddress = typeof options.clientAddress === 'function'
            ? options.clientAddress
            : createAddressResolver(options.clientAddress);
        this.identity = options.sessionIdentity ?? (defaultIdentity as (session: TSession) => ISessionIdentity);
        this.hooks = options.hooks ?? {};
        this.logger = options.logger ?? consoleLogger;
        this.bus = options.bus ?? createLocalBus();
        this.channel = options.channel ?? 'transport';
        this.now = options.now ?? Date.now;
        this.createId = options.createId ?? randomUUID;

        if (this.liveness.has(options.errorPayloadType)) {
            throw new Error('The error payloadType cannot be a liveness payloadType');
        }

        this.wss = new WebSocketServer({
            noServer: true,
            clientTracking: false,
            perMessageDeflate: false,
            maxPayload: options.maxPayloadBytes,
            handleProtocols: offered => this.pickProtocol(offered) ?? false,
        });
    }

    /** Sets the handler when it is built after the server (a DI container resolving it late). */
    public setHandler(handler: IFrameHandler<TSession, TData>): void {
        this.handler = handler;
    }

    /**
     * Serves the socket path of an HTTP server and starts listening to the bus. Other upgrade paths are left to
     * other listeners; when there are none they are answered 404.
     */
    public async attach(server: HttpServer): Promise<void> {
        const listener = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
            this.handleUpgrade(request, socket, head, server);
        };

        server.on('upgrade', listener);
        this.attached.push({server, listener});

        await this.listen();
    }

    /** Starts listening to the bus (done by `attach`; call it when sockets come in through `accept` only). */
    public listen(): Promise<void> {
        this.listening ??= (async () => {
            this.startSweep();
            this.stopListening = await this.bus.subscribe(this.channel, message => this.onEnvelope(message));
        })();

        return this.listening;
    }

    /**
     * Upgrades an HTTP request to a socket of this server, or answers it with an HTTP refusal. For a server that
     * routes upgrades itself; `attach` calls it for its path.
     */
    public handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, server?: HttpServer): void {
        // A request target the URL parser refuses (`http://[`) is nobody's path. Thrown from here it would leave the
        // HTTP server's upgrade listener and take the process down.
        const pathname = URL.canParse(request.url ?? '/', 'http://localhost')
            ? new URL(request.url ?? '/', 'http://localhost').pathname
            : undefined;
        const address = this.resolveAddress(request) ?? '';

        if (pathname !== this.path) {
            // Another listener may serve this path; refuse only when nobody else will.
            if (!server || server.listenerCount('upgrade') <= 1) {
                this.refuseUpgrade(socket, 404, 'path', address);
            }

            return;
        }

        if (this.shuttingDown) {
            this.refuseUpgrade(socket, 503, 'shutting-down', address);

            return;
        }

        const offered = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map(item => item.trim()).filter(Boolean);
        const protocol = this.pickProtocol(new Set(offered));

        if (!protocol) {
            this.refuseUpgrade(socket, 400, 'protocol', address, offered.join(','));

            return;
        }

        if (address && (this.perAddress.get(address) ?? 0) >= this.limits.socketsPerAddress) {
            this.refuseUpgrade(socket, 429, 'address-limit', address, protocol);

            return;
        }

        // Held for the address while the handshake runs, so a burst of connections cannot pass the cap together.
        // Freed once: when the socket is taken in, or when the handshake fails and `ws` drops the connection.
        let held = true;
        const free = () => {
            if (held) {
                held = false;
                this.countAddress(address, -1);
            }
        };

        this.countAddress(address, 1);
        socket.once('close', free);

        this.wss.handleUpgrade(request, socket, head, raw => {
            socket.off('close', free);
            free();
            this.accept(raw as unknown as IRawSocket, request, address);
        });
    }

    /**
     * Takes an open socket in. `attach` and `handleUpgrade` call it; a test calls it with a fake socket. The address
     * is resolved from the request unless given.
     */
    public accept(raw: IRawSocket, request?: IncomingMessage, address?: string): ITransportSocket<TSession, TData> | undefined {
        const resolved = address ?? (request ? this.resolveAddress(request) ?? '' : '');

        if (this.shuttingDown) {
            this.callHook('onRefuse', {reason: 'shutting-down', address: resolved, protocol: raw.protocol});
            raw.close(CloseCode.GoingAway);

            return undefined;
        }

        if (resolved && (this.perAddress.get(resolved) ?? 0) >= this.limits.socketsPerAddress) {
            this.callHook('onRefuse', {reason: 'address-limit', address: resolved, protocol: raw.protocol});
            raw.close(CloseCode.PolicyViolation);

            return undefined;
        }

        const now = this.now();
        const socket = new TransportSocket<TSession, TData>(
            this.createId(),
            resolved,
            raw.protocol,
            now,
            raw,
            new TokenBucket(this.limits, now),
            this.socketHost,
        );

        this.sockets.set(socket.id, socket);
        this.countAddress(resolved, 1);
        this.startSweep();

        raw.on('message', (data, isBinary) => this.onFrame(socket, data, isBinary));
        raw.on('close', () => this.release(socket, 'closed'));
        raw.on('error', error => this.fault(error, 'socket', socket));

        this.callHook('onConnect', socket);

        return socket;
    }

    /** Sends a push to every socket of the target, on every instance. Resolves once it is handed to the bus. */
    public async push(target: ITarget, message: IPushMessage, options: IPushOptions = {}): Promise<void> {
        const frame: ISocketMessage = {payloadType: message.payloadType, payload: message.payload, clientMsgId: this.createId()};
        const encoded = this.encode(frame);

        if (encoded === undefined) {
            return;
        }

        this.deliver(target, encoded, () => frame, options);

        const binary = typeof encoded !== 'string';

        await this.publish(target, {
            op: 'push',
            frame: binary ? Buffer.from(encoded).toString('base64') : encoded,
            ...(binary ? {binary} : {}),
            ...(Object.keys(options).length > 0 ? {options} : {}),
        });
    }

    /** Closes every socket of the target, on every instance, but the one named. Their clients reconnect. */
    public async disconnect(target: ITarget, options: {exceptSocketId?: string} = {}): Promise<void> {
        this.applyDisconnect(target, options.exceptSocketId);
        await this.publish(target, {op: 'disconnect', ...(options.exceptSocketId ? {exceptSocketId: options.exceptSocketId} : {})});
    }

    /**
     * Ends a session on its sockets, on every instance: they are closed, but `keepSocketId` (the socket that asked
     * for the sign-out) stays open and becomes anonymous.
     */
    public async revoke(target: ITarget, options: {keepSocketId?: string} = {}): Promise<void> {
        this.applyRevoke(target, options.keepSocketId);
        await this.publish(target, {op: 'revoke', ...(options.keepSocketId ? {keepSocketId: options.keepSocketId} : {})});
    }

    /**
     * Binds every bound socket of the target, on every instance, to another session: a refreshed or rotated one.
     * The session crosses instances as JSON, so it must survive `JSON.stringify`.
     */
    public async rebind(target: ITarget, session: TSession): Promise<void> {
        this.applyRebind(target, session);
        await this.publish(target, {op: 'rebind', session});
    }

    public getSocket(socketId: string): ITransportSocket<TSession, TData> | undefined {
        return this.sockets.get(socketId);
    }

    /** The sockets of this instance, all or the target's. */
    public localSockets(target: ITarget = {kind: 'all'}): ITransportSocket<TSession, TData>[] {
        return this.resolve(target);
    }

    public get size(): number {
        return this.sockets.size;
    }

    /**
     * Stops: refuses new connections and ignores new frames, waits for frames in flight (up to `shutdownTimeoutMs`),
     * closes every socket with 1001 and stops the sweep and the bus. Safe to call twice.
     */
    public close(): Promise<void> {
        this.closed ??= this.shutdown();

        return this.closed;
    }

    private async shutdown(): Promise<void> {
        this.shuttingDown = true;

        if (this.sweepTimer) {
            clearInterval(this.sweepTimer);
            this.sweepTimer = undefined;
        }

        if (this.inFlight.size > 0) {
            let timer: NodeJS.Timeout | undefined;

            await Promise.race([
                Promise.allSettled([...this.inFlight]),
                new Promise<void>(resolve => {
                    timer = setTimeout(resolve, this.limits.shutdownTimeoutMs);
                    timer.unref?.();
                }),
            ]);

            clearTimeout(timer);
        }

        for (const socket of [...this.sockets.values()]) {
            this.release(socket, 'shutdown', CloseCode.GoingAway);
        }

        for (const {server, listener} of this.attached.splice(0)) {
            server.off('upgrade', listener);
        }

        try {
            await this.listening;
            await this.stopListening?.();
        } catch (error) {
            this.fault(error, 'bus');
        }

        try {
            await this.bus.close?.();
        } catch (error) {
            this.fault(error, 'bus');
        }

        this.wss.close();
    }

    private readonly socketHost = {
        encode: (message: ISocketMessage) => this.encode(message),
        bind: (socket: TransportSocket<TSession, TData>, session: TSession) => this.bind(socket, session),
        unbind: (socket: TransportSocket<TSession, TData>) => this.setSession(socket, undefined),
        release: (socket: TransportSocket<TSession, TData>, reason: DisconnectReason) => this.release(socket, reason),
        socketFault: (socket: TransportSocket<TSession, TData>, error: unknown) => this.fault(error, 'socket', socket),
    };

    private pickProtocol(offered: Set<string>): string | undefined {
        return this.protocols.find(protocol => offered.has(protocol));
    }

    private refuseUpgrade(socket: Duplex, status: number, reason: RefusalReason, address: string, protocol?: string): void {
        this.callHook('onRefuse', {reason, address, ...(protocol ? {protocol} : {})});

        if (socket.writable) {
            socket.write(`HTTP/1.1 ${status} ${statusText[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        }

        socket.destroy();
    }

    private countAddress(address: string, delta: number): void {
        if (!address) {
            return;
        }

        const next = (this.perAddress.get(address) ?? 0) + delta;

        if (next <= 0) {
            this.perAddress.delete(address);
        } else {
            this.perAddress.set(address, next);
        }
    }

    private startSweep(): void {
        if (this.sweepTimer || this.shuttingDown) {
            return;
        }

        this.sweepTimer = setInterval(() => this.sweep(), this.limits.sweepIntervalMs);
        this.sweepTimer.unref?.();
    }

    /** Closes the sockets silent for longer than the idle timeout. A failure on one socket does not stop the rest. */
    public sweep(): void {
        const deadline = this.now() - this.limits.idleTimeoutMs;

        for (const socket of [...this.sockets.values()]) {
            try {
                if (socket.lastActiveAt < deadline) {
                    this.release(socket, 'idle');
                }
            } catch (error) {
                this.fault(error, 'sweep', socket);
            }
        }
    }

    private encode(message: ISocketMessage): string | ArrayBuffer | undefined {
        try {
            const encoded = this.codec.encode(message);

            if (encoded === undefined) {
                this.fault(new Error(`The codec could not encode ${this.name(message.payloadType)}`), 'encode', undefined, message);
            }

            return encoded;
        } catch (error) {
            this.fault(error, 'encode', undefined, message);

            return undefined;
        }
    }

    private decode(raw: string | ArrayBuffer): {message?: ISocketMessage; error?: unknown} {
        try {
            return {message: this.codec.decode(raw as never)};
        } catch (error) {
            return {error};
        }
    }

    private onFrame(socket: TransportSocket<TSession, TData>, data: unknown, isBinary: boolean): void {
        if (this.shuttingDown || !socket.isOpen) {
            return;
        }

        const task = this.runFrame(socket, data, isBinary).finally(() => this.inFlight.delete(task));

        this.inFlight.add(task);
    }

    private async runFrame(socket: TransportSocket<TSession, TData>, data: unknown, isBinary: boolean): Promise<void> {
        const run = () => this.handleFrame(socket, data, isBinary);

        try {
            if (this.hooks.aroundFrame) {
                await this.hooks.aroundFrame(socket, run);
            } else {
                await run();
            }
        } catch (error) {
            this.fault(error, 'hook', socket);
        }
    }

    private async handleFrame(socket: TransportSocket<TSession, TData>, data: unknown, isBinary: boolean): Promise<void> {
        const now = this.now();

        socket.lastActiveAt = now;

        const raw = readRaw(data, isBinary);
        const {message, error} = this.decode(raw);
        const readable = !!message && typeof message === 'object' && typeof message.clientMsgId === 'string' && message.clientMsgId !== '';
        const verdict = this.takeBudget(socket, readable ? message.payloadType : undefined, now);

        if (verdict === 'close') {
            this.callHook('onRateLimit', socket, {verdict});
            this.release(socket, 'flood', CloseCode.PolicyViolation);

            return;
        }

        if (!readable) {
            this.callHook('onUndecodable', socket, {raw, ...(error === undefined ? {} : {error})});

            return;
        }

        if (verdict === 'limited') {
            this.callHook('onRateLimit', socket, {verdict});
            socket.send(errorFrame(this.options.errorPayloadType, {errorCode: ErrorCode.RateLimited}, message.clientMsgId));

            return;
        }

        if (this.liveness.has(message.payloadType)) {
            socket.send({...this.livenessReply(socket, message), clientMsgId: message.clientMsgId});

            return;
        }

        await this.handleRequest(socket, message, now);
    }

    /** Takes the frame from its budget: none for an exempt payloadType, its own one, else the socket's shared one. */
    private takeBudget(socket: TransportSocket<TSession, TData>, payloadType: unknown, now: number): RateVerdict {
        if (typeof payloadType !== 'number') {
            return socket.bucket.take(now);
        }

        if (this.budgetExempt.has(payloadType)) {
            return 'ok';
        }

        const index = this.budgetIndex.get(payloadType);

        if (index === undefined) {
            return socket.bucket.take(now);
        }

        let bucket = socket.budgets.get(index);

        if (!bucket) {
            const budget = this.frameBudgets[index];

            bucket = new TokenBucket({
                burst: budget.burst,
                refillPerSecond: budget.refillPerSecond,
                strikeLimit: budget.strikeLimit ?? this.limits.strikeLimit,
            }, now);
            socket.budgets.set(index, bucket);
        }

        return bucket.take(now);
    }

    private livenessReply(socket: TransportSocket<TSession, TData>, request: ISocketMessage): IPushMessage {
        const build = this.options.livenessReplies?.[request.payloadType];

        if (build) {
            try {
                const reply = build(request, socket);

                if (reply && typeof reply.payloadType === 'number') {
                    return reply;
                }

                throw new Error(`The liveness reply of ${this.name(request.payloadType)} has no payloadType`);
            } catch (error) {
                this.fault(error, 'hook', socket, request);
            }
        }

        return {payloadType: request.payloadType, payload: {}};
    }

    private async handleRequest(socket: TransportSocket<TSession, TData>, request: ISocketMessage, startedAt: number): Promise<void> {
        const wantsPayload = Boolean(this.hooks.onRequest || this.hooks.onResponse);
        const payload = wantsPayload ? this.redactPayload(request) : undefined;

        this.callHook('onRequest', socket, {request, payload});

        const answer = (reply: ISocketMessage | undefined) => {
            const sent = reply && socket.isOpen ? {...reply, clientMsgId: request.clientMsgId} : undefined;

            if (sent) {
                socket.send(sent);
            }

            if (this.hooks.onResponse) {
                const errorCode = sent ? errorCodeOf(this.options.errorPayloadType, sent) : undefined;

                this.callHook('onResponse', socket, {
                    request,
                    payload,
                    ...(sent ? {reply: sent, replyPayload: this.redactPayload(sent)} : {}),
                    ...(errorCode === undefined ? {} : {errorCode}),
                    durationMs: this.now() - startedAt,
                });
            }
        };

        const refuse = (refusal: IRefusal) => answer(errorFrame(this.options.errorPayloadType, refusal, request.clientMsgId));

        if (typeof request.payloadType !== 'number' || !Number.isInteger(request.payloadType)) {
            refuse({errorCode: ErrorCode.InvalidRequest, description: 'payloadType must be an integer.'});

            return;
        }

        const message: ISocketMessage = request.payload === undefined ? {...request, payload: {}} : request;

        if (!isPayloadObject(message.payload)) {
            refuse({errorCode: ErrorCode.InvalidRequest, description: 'payload must be an object.'});

            return;
        }

        if (carriesNul(message.payload)) {
            refuse({errorCode: ErrorCode.InvalidParameter, description: nulDescription});

            return;
        }

        const checked = socket.session;

        if (checked !== undefined && this.options.sessionStore) {
            let live: boolean;

            try {
                live = await this.options.sessionStore.isLive(checked);
            } catch (error) {
                this.fault(error, 'session-store', socket, request);
                refuse({errorCode: ErrorCode.UnknownError});

                return;
            }

            if (!live && socket.session === checked) {
                if (!this.rebindTypes.has(message.payloadType)) {
                    // The session ended elsewhere (signed out on another device, an expired account): the client
                    // reconnects and finds out when it authorizes again.
                    this.release(socket, 'revoked');
                    answer(undefined);

                    return;
                }

                this.setSession(socket, undefined);
            }
        }

        if (!socket.isOpen) {
            answer(undefined);

            return;
        }

        const handler = this.handler;
        const context: IRequestContext<TSession, TData> = {
            socket,
            session: socket.session,
            startedAt,
            bind: session => socket.bind(session),
            unbind: () => socket.unbind(),
        };

        try {
            if (!handler) {
                throw new Error('No handler is set on the transport server');
            }

            const reply = await handler(message, context);

            if (!reply || typeof reply !== 'object' || typeof reply.payloadType !== 'number') {
                throw new Error(`The handler of ${this.name(message.payloadType)} returned no reply`);
            }

            answer(reply);
        } catch (error) {
            const refusal = this.refusalOf(error);

            if (refusal) {
                refuse(refusal);

                return;
            }

            this.fault(error, 'handler', socket, request);
            refuse({errorCode: ErrorCode.UnknownError});
        }
    }

    private refusalOf(error: unknown): IRefusal | undefined {
        if (isProtocolError(error)) {
            return error.toRefusal();
        }

        if (!this.options.toRefusal) {
            return undefined;
        }

        try {
            return this.options.toRefusal(error);
        } catch (failure) {
            this.fault(failure, 'hook');

            return undefined;
        }
    }

    private redactPayload(message: ISocketMessage): unknown {
        if (!this.options.redact) {
            return message.payload;
        }

        try {
            return this.options.redact(message);
        } catch (error) {
            this.fault(error, 'hook');

            return undefined;
        }
    }

    private keysOf(session: TSession | undefined): {user?: string; session?: string} {
        if (session === undefined) {
            return {};
        }

        const identity = this.identity(session);
        const sessionId = identity.sessionId;

        return {
            user: String(identity.userId),
            ...(sessionId === undefined || sessionId === null ? {} : {session: String(sessionId)}),
        };
    }

    private index(map: Map<string, Set<TransportSocket<TSession, TData>>>, key: string | undefined, socket: TransportSocket<TSession, TData>, add: boolean): void {
        if (key === undefined) {
            return;
        }

        const set = map.get(key) ?? new Set();

        if (add) {
            set.add(socket);
            map.set(key, set);
        } else {
            set.delete(socket);

            if (set.size === 0) {
                map.delete(key);
            }
        }
    }

    private bind(socket: TransportSocket<TSession, TData>, session: TSession): boolean {
        if (!socket.isOpen) {
            return false;
        }

        this.setSession(socket, session);

        return true;
    }

    /**
     * Moves a socket to another session (or none) and keeps the user and session indexes right. Subscriptions belong
     * to a user: they go when the socket is unbound or bound to someone else.
     */
    private setSession(socket: TransportSocket<TSession, TData>, next: TSession | undefined): void {
        const previous = socket.session;

        if (previous === next) {
            return;
        }

        const keys = this.keysOf(next);

        if (socket.indexedUser !== keys.user) {
            socket.subscriptions.clear();
        }

        this.index(this.byUser, socket.indexedUser, socket, false);
        this.index(this.bySession, socket.indexedSession, socket, false);

        socket.session = next;
        socket.indexedUser = keys.user;
        socket.indexedSession = keys.session;

        if (socket.isOpen) {
            this.index(this.byUser, keys.user, socket, true);
            this.index(this.bySession, keys.session, socket, true);
        }

        this.callHook('onSessionChange', socket, {previous, next});
    }

    /** Takes a socket out: once, whatever ends it first. */
    private release(socket: TransportSocket<TSession, TData>, reason: DisconnectReason, code?: number): void {
        if (!socket.isOpen) {
            return;
        }

        socket.isOpen = false;
        this.sockets.delete(socket.id);
        this.countAddress(socket.address, -1);

        if (socket.session !== undefined) {
            this.setSession(socket, undefined);
        }

        socket.subscriptions.clear();

        if (reason !== 'closed') {
            try {
                // No code but on shutdown and floods: the client reads a plain close as a drop and reconnects.
                socket.raw.close(code);
            } catch (error) {
                this.fault(error, 'socket', socket);
                socket.raw.terminate();
            }
        }

        this.callHook('onDisconnect', socket, {reason});
    }

    private resolve(target: ITarget): TransportSocket<TSession, TData>[] {
        switch (target.kind) {
            case 'socket': {
                const socket = this.sockets.get(target.socketId);

                return socket ? [socket] : [];
            }
            case 'user': {
                const sockets = [...(this.byUser.get(String(target.userId)) ?? [])];
                const only = target.sessionIds ? new Set(target.sessionIds.map(String)) : undefined;
                const except = new Set((target.exceptSessionIds ?? []).map(String));

                return sockets.filter(socket => {
                    const session = socket.indexedSession;

                    if (only && (session === undefined || !only.has(session))) {
                        return false;
                    }

                    return session === undefined || !except.has(session);
                });
            }
            case 'session':
                return [...(this.bySession.get(String(target.sessionId)) ?? [])];
            case 'anonymous':
                return [...this.sockets.values()].filter(socket => socket.session === undefined);
            case 'all':
                return [...this.sockets.values()];
            default:
                return [];
        }
    }

    private scopeOf(target: ITarget): SubscriptionScope {
        return target.kind === 'all' || target.kind === 'anonymous' ? 'all' : 'user';
    }

    private passes(socket: TransportSocket<TSession, TData>, where: Record<string, unknown> | undefined): boolean {
        if (!where) {
            return true;
        }

        for (const [name, arg] of Object.entries(where)) {
            const filter = this.options.filters?.[name];

            if (!filter) {
                if (!this.warnedFilters.has(name)) {
                    this.warnedFilters.add(name);
                    this.logger.warn(`Transport push filter "${name}" is not registered on this instance; its pushes reach no socket here`);
                }

                return false;
            }

            try {
                if (!filter(socket, arg)) {
                    return false;
                }
            } catch (error) {
                this.fault(error, 'hook', socket);

                return false;
            }
        }

        return true;
    }

    private deliver(target: ITarget, encoded: string | ArrayBuffer, frame: () => ISocketMessage | undefined, options: IPushOptions): number {
        const scope = this.scopeOf(target);
        let delivered = 0;

        for (const socket of this.resolve(target)) {
            if (options.exceptSocketId === socket.id) {
                continue;
            }

            if (options.subscribed) {
                const message = frame();

                if (!message || !socket.subscriptions.matches(scope, message.payloadType, message.payload)) {
                    continue;
                }
            }

            if (!this.passes(socket, options.where)) {
                continue;
            }

            if (socket.sendEncoded(encoded)) {
                delivered += 1;
            }
        }

        return delivered;
    }

    private applyDisconnect(target: ITarget, exceptSocketId?: string): void {
        for (const socket of this.resolve(target)) {
            if (socket.id !== exceptSocketId) {
                this.release(socket, 'dropped');
            }
        }
    }

    private applyRevoke(target: ITarget, keepSocketId?: string): void {
        for (const socket of this.resolve(target)) {
            if (socket.id === keepSocketId) {
                this.setSession(socket, undefined);
            } else {
                this.release(socket, 'revoked');
            }
        }
    }

    private applyRebind(target: ITarget, session: TSession): void {
        for (const socket of this.resolve(target)) {
            if (socket.session !== undefined) {
                this.bind(socket, session);
            }
        }
    }

    private async publish(target: ITarget, body: Omit<IEnvelope, 'v' | 'from' | 'target'>): Promise<void> {
        // A socket of this instance is reached already; nobody else has it.
        if (target.kind === 'socket' && this.sockets.has(target.socketId)) {
            return;
        }

        const envelope: IEnvelope = {v: ENVELOPE_VERSION, from: this.instanceId, target, ...body};

        try {
            await this.bus.publish(this.channel, JSON.stringify(envelope));
        } catch (error) {
            this.fault(error, 'bus');
        }
    }

    private onEnvelope(text: string): void {
        let envelope: IEnvelope;

        try {
            envelope = JSON.parse(text) as IEnvelope;
        } catch (error) {
            this.fault(error, 'bus');

            return;
        }

        if (!envelope || envelope.v !== ENVELOPE_VERSION || envelope.from === this.instanceId || this.shuttingDown) {
            return;
        }

        try {
            switch (envelope.op) {
                case 'push': {
                    if (typeof envelope.frame !== 'string') {
                        return;
                    }

                    const encoded = envelope.binary ? toArrayBuffer(Buffer.from(envelope.frame, 'base64')) : envelope.frame;
                    let decoded: ISocketMessage | undefined | null = null;
                    const frame = () => {
                        if (decoded === null) {
                            decoded = this.decode(encoded).message;
                        }

                        return decoded;
                    };

                    this.deliver(envelope.target, encoded, frame, envelope.options ?? {});

                    return;
                }
                case 'disconnect':
                    this.applyDisconnect(envelope.target, envelope.exceptSocketId);

                    return;
                case 'revoke':
                    this.applyRevoke(envelope.target, envelope.keepSocketId);

                    return;
                case 'rebind':
                    this.applyRebind(envelope.target, envelope.session as TSession);

                    return;
                default:
                    return;
            }
        } catch (error) {
            this.fault(error, 'bus');
        }
    }

    private name(payloadType: number): string {
        let described: string | undefined;

        try {
            described = this.options.describe?.(payloadType);
        } catch {
            described = undefined;
        }

        return described ? `${described} (${payloadType})` : String(payloadType);
    }

    private callHook<K extends Exclude<keyof ITransportHooks, 'aroundFrame' | 'onFault'>>(
        name: K,
        ...args: Parameters<NonNullable<ITransportHooks<TSession, TData>[K]>>
    ): void {
        const hook = this.hooks[name] as ((...hookArgs: unknown[]) => void) | undefined;

        if (!hook) {
            return;
        }

        try {
            hook.apply(this.hooks, args);
        } catch (error) {
            this.fault(error, 'hook');
        }
    }

    private fault(error: unknown, kind: FaultKind, socket?: TransportSocket<TSession, TData>, request?: ISocketMessage): void {
        if (this.hooks.onFault) {
            try {
                this.hooks.onFault(error, {kind, ...(socket ? {socket} : {}), ...(request ? {request} : {})});

                return;
            } catch (failure) {
                this.logger.error('Transport onFault hook failed', failure instanceof Error ? failure.stack : String(failure));
            }
        }

        const what = request ? ` on ${this.name(request.payloadType)}` : '';
        const detail = error instanceof Error ? error.stack ?? error.message : String(error);

        this.logger.error(`Transport ${kind} fault${what}`, detail);
    }
}

/** Builds a server; the same as `new TransportServer(options)`. */
export const createTransportServer = <TSession = unknown, TData extends object = Record<string, unknown>>(
    options: ITransportServerOptions<TSession, TData>,
): TransportServer<TSession, TData> => new TransportServer(options);
