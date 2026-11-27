import type {IncomingMessage} from 'node:http';
import type {ISocketMessage, ITransportCodec} from '@veksa/transport';
import type {IEventBus} from './bus/bus.interface';
import type {ISubscriptionSet} from './server/subscriptions';
import type {ITarget} from './server/targets';

/** A user or session id as a product keeps it. Compared as a string, so `7` and `'7'` are the same id. */
export type Id = string | number;

/** Who a bound session speaks for: the user, and the session itself when the product has one per device. */
export interface ISessionIdentity {
    userId: Id;
    sessionId?: Id;
}

/** The answer the protocol gives instead of a reply: the payload of the product's error frame. */
export interface IRefusal {
    errorCode: string;
    description?: string;
}

/**
 * The socket as the `ws` package (or a test double) hands it over. Kept to the few members the server uses, so a
 * product never needs the `ws` types to call `accept`.
 */
export interface IRawSocket {
    readonly protocol: string;
    readonly readyState: number;
    send(data: string | ArrayBuffer | Uint8Array): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown;
    on(event: 'close', listener: (code: number, reason: unknown) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
}

/** Why a socket left the server. */
export type DisconnectReason =
    | 'closed'
    | 'idle'
    | 'flood'
    | 'revoked'
    | 'dropped'
    | 'shutdown';

/** Why a connection was not let in. */
export type RefusalReason = 'path' | 'protocol' | 'address-limit' | 'shutting-down';

/** One open socket. `TSession` is what a handler bound it to; `TData` is the product's own per-socket state. */
export interface ITransportSocket<TSession = unknown, TData extends object = Record<string, unknown>> {
    /** A fresh random id per connection; the id push and close target with `toSocket`. */
    readonly id: string;
    /** The client's address as resolved behind the trusted proxies, `''` when unknown. */
    readonly address: string;
    /** The subprotocol the connection was accepted with. */
    readonly protocol: string;
    readonly connectedAt: number;
    /** The last frame of any kind, liveness included; the idle sweep reads it. */
    readonly lastActiveAt: number;
    /** The session a handler bound the socket to, `undefined` while anonymous. */
    readonly session: TSession | undefined;
    /** False from the moment the socket is released: closed, dropped or shut down. */
    readonly isOpen: boolean;
    /** The product's own state for this socket (an app version, a foreground flag). Cleared with the socket. */
    readonly data: Partial<TData>;
    /** What this socket subscribed to, for pushes sent with `subscribed: true`. */
    readonly subscriptions: ISubscriptionSet;

    /** Binds the socket to a session (sign-in, authorize, refresh). False when the socket is already released. */
    bind(session: TSession): boolean;
    /** Makes the socket anonymous again (sign-out). Its subscriptions go with the session. */
    unbind(): void;
    /** Writes a frame as it is (its own `clientMsgId`). False when the socket is no longer open or it cannot be encoded. */
    send(message: ISocketMessage): boolean;
    /** Releases the socket and closes it. */
    close(reason?: DisconnectReason): void;
}

/** What a handler gets with a frame. */
export interface IRequestContext<TSession = unknown, TData extends object = Record<string, unknown>> {
    readonly socket: ITransportSocket<TSession, TData>;
    /** The socket's session when the frame was dispatched (already checked live), `undefined` for an anonymous socket. */
    readonly session: TSession | undefined;
    readonly startedAt: number;
    /** `socket.bind`. */
    bind(session: TSession): boolean;
    /** `socket.unbind`. */
    unbind(): void;
}

/**
 * Answers one request frame. Returns the reply (its `clientMsgId` is set to the request's whatever it carries), or
 * throws a `ProtocolError` for a refusal. Anything else thrown is a fault: answered `UNKNOWN_ERROR` and reported.
 */
export type IFrameHandler<TSession = unknown, TData extends object = Record<string, unknown>> = (
    message: ISocketMessage,
    context: IRequestContext<TSession, TData>,
) => Promise<ISocketMessage> | ISocketMessage;

/** The port to the product's sessions: whether a bound session still stands. Asked on every frame of a bound socket. */
export interface ISessionStore<TSession> {
    isLive(session: TSession): Promise<boolean> | boolean;
}

export interface ITransportLimits {
    /** Frames one socket may send at once (the token bucket's size). */
    burst: number;
    /** Frames a second the bucket refills with. */
    refillPerSecond: number;
    /** Refused frames in a row after which the socket is closed. */
    strikeLimit: number;
    /** Open sockets from one client address. */
    socketsPerAddress: number;
    /** A socket silent for longer (no frame, no liveness) is closed. */
    idleTimeoutMs: number;
    /** How often the idle sweep runs. */
    sweepIntervalMs: number;
    /** How long `close()` waits for frames in flight before closing the sockets. */
    shutdownTimeoutMs: number;
}

/**
 * A frame budget of its own for some payloadTypes (bulk uploads, analytics): their frames draw from it instead of
 * the socket's shared budget (`limits`), and the shared budget's frames never draw from it. One bucket per socket.
 */
export interface IFrameBudget {
    /** The payloadTypes that draw from this budget. A payloadType may belong to one budget only. */
    payloadTypes: readonly number[];
    /** Frames at once (the bucket's size). */
    burst: number;
    /** Frames a second the bucket refills with. */
    refillPerSecond: number;
    /** Refusals of this budget in a row after which the socket is closed. Default: `limits.strikeLimit`. */
    strikeLimit?: number;
}

/** Where the server writes what it does on its own. A NestJS `LoggerService` fits. */
export interface ITransportLogger {
    log(message: string): void;
    warn(message: string): void;
    error(message: string, detail?: string): void;
}

/** What a fault was doing when it happened. */
export type FaultKind = 'handler' | 'session-store' | 'encode' | 'sweep' | 'bus' | 'hook' | 'socket';

export interface IFaultInfo {
    kind: FaultKind;
    socket?: ITransportSocket<any, any>;
    request?: ISocketMessage;
}

export interface IRequestInfo {
    request: ISocketMessage;
    /** The request's payload through `redact`, for traces. */
    payload: unknown;
}

export interface IResponseInfo extends IRequestInfo {
    /** The reply sent, `undefined` when the frame ended without one (its socket was closed: a revoked session). */
    reply?: ISocketMessage;
    /** The reply's payload through `redact`. */
    replyPayload?: unknown;
    /** The reply's `errorCode` when it is the error frame. */
    errorCode?: string;
    durationMs: number;
}

/**
 * Observability, plugged in from outside: tracing, metrics, logs. Every hook is optional and a hook that throws is
 * reported (`onFault`, kind `hook`) and does not break the frame. Liveness frames reach no hook but `aroundFrame`.
 */
export interface ITransportHooks<TSession = unknown, TData extends object = Record<string, unknown>> {
    /** Wraps everything one frame does, decoding included: the place to open a trace (`runInTrace`). */
    aroundFrame?(socket: ITransportSocket<TSession, TData>, run: () => Promise<void>): Promise<void>;
    onConnect?(socket: ITransportSocket<TSession, TData>): void;
    onRefuse?(info: {reason: RefusalReason; address: string; protocol?: string}): void;
    onDisconnect?(socket: ITransportSocket<TSession, TData>, info: {reason: DisconnectReason}): void;
    /** A request frame decoded and about to be validated and dispatched. Followed by exactly one `onResponse`. */
    onRequest?(socket: ITransportSocket<TSession, TData>, info: IRequestInfo): void;
    /** The end of a request: its reply, or the close that ended it. */
    onResponse?(socket: ITransportSocket<TSession, TData>, info: IResponseInfo): void;
    /** A frame that could not be read as a protocol message; it is dropped, there is no `clientMsgId` to answer. */
    onUndecodable?(socket: ITransportSocket<TSession, TData>, info: {raw: string | ArrayBuffer; error?: unknown}): void;
    /** A socket over its frame budget: `limited` — this frame is refused, `close` — the socket is closed. */
    onRateLimit?(socket: ITransportSocket<TSession, TData>, info: {verdict: 'limited' | 'close'}): void;
    /** The socket's session changed: bound, rebound, unbound, revoked or released with the socket. */
    onSessionChange?(socket: ITransportSocket<TSession, TData>, info: {previous: TSession | undefined; next: TSession | undefined}): void;
    /**
     * Something failed on our side. When this hook is set it owns the report; without it the server writes
     * `logger.error`.
     */
    onFault?(error: unknown, info: IFaultInfo): void;
}

/** Decides whether a socket takes a push sent with `where: {name: arg}`. Registered by name on the server. */
export type IPushFilter<TSession = unknown, TData extends object = Record<string, unknown>> = (
    socket: ITransportSocket<TSession, TData>,
    arg: unknown,
) => boolean;

export interface IPushOptions {
    /** Only sockets that subscribed to this payloadType with a matching filter (`socket.subscriptions`). */
    subscribed?: boolean;
    /** Named filters every receiving socket must pass (`ITransportServerOptions.filters`). */
    where?: Record<string, unknown>;
    /** A socket that already has the news (the one whose request caused it). */
    exceptSocketId?: string;
}

/** A push as the product describes it; the server mints its `clientMsgId`. */
export interface IPushMessage<Payload = object> {
    payloadType: number;
    payload: Payload;
}

export interface IClientAddressOptions {
    /**
     * Peers allowed to speak for a client, as exact addresses or CIDR blocks, IPv4 or IPv6. Default: loopback and
     * the private ranges (a reverse proxy on the same host or the same private network).
     */
    trustedProxies?: readonly string[];
    /**
     * A header the trusted proxy writes itself with the address it saw (`x-real-ip` for many nginx setups). Only
     * set it when the proxy overwrites the header: passed through from the client it is as spoofable as anything.
     */
    realIpHeader?: string;
    /** Believe `CF-Connecting-IP` when the address resolved so far is a Cloudflare node. */
    trustCloudflare?: boolean;
}

export type IAddressResolver = (request: IncomingMessage) => string | undefined;

export interface ITransportServerOptions<TSession = unknown, TData extends object = Record<string, unknown>> {
    /** The HTTP path of the socket. Default `/ws`. */
    path?: string;
    /** The subprotocol(s) a client must ask for, matched exactly. */
    protocols: string | readonly string[];
    /** The payloadType of the product's error frame `{errorCode, description?}`. */
    errorPayloadType: number;
    /**
     * Liveness frames (heartbeat, ping): answered before any other check but the frame budget, with the same
     * payloadType, payload `{}` and `clientMsgId` unless `livenessReplies` says otherwise. They reach no hook.
     */
    livenessPayloadTypes: readonly number[];
    /**
     * Replies of liveness frames that are not a plain echo, by the request's payloadType: a ping answered with its
     * own reply type and the server's clock (`{payloadType: PingRes, payload: {serverTime: Date.now()}}`). A
     * payloadType listed here is a liveness frame whether or not `livenessPayloadTypes` names it. The reply keeps the
     * request's `clientMsgId`; a reply builder that throws falls back to the plain echo and is reported.
     */
    livenessReplies?: Record<number, (request: ISocketMessage, socket: ITransportSocket<TSession, TData>) => IPushMessage>;
    /** The largest frame the server reads; a larger one closes the socket with 1009 before it is read. Required. */
    maxPayloadBytes: number;
    /** Answers request frames; may be set later with `setHandler` (before the first frame). */
    handler?: IFrameHandler<TSession, TData>;
    /** Default: JSON text (`createJsonFrameCodec`); `createJsonCodec()` of `@veksa/transport` fits for binary keys. */
    codec?: ITransportCodec<ISocketMessage>;
    limits?: Partial<ITransportLimits>;
    /**
     * Frames that draw on no frame budget at all (neither the shared one nor a `frameBudgets` one). The rest of the
     * pipeline is unchanged. Default: none, every frame counts.
     */
    budgetExemptPayloadTypes?: readonly number[];
    /** payloadTypes limited apart from the shared budget, each group with a bucket of its own. Default: none. */
    frameBudgets?: readonly IFrameBudget[];
    /** How the client address is found: options for the built-in resolver, or a resolver of the product's. */
    clientAddress?: IClientAddressOptions | IAddressResolver;
    /** The session port: `isLive` on every frame of a bound socket. Without it a bound session is never re-checked. */
    sessionStore?: ISessionStore<TSession>;
    /** Who a session is, for targeting and revocation. Default: its own `userId` and `sessionId` fields. */
    sessionIdentity?: (session: TSession) => ISessionIdentity;
    /**
     * Requests that bind a session themselves (authorize with a token). On a socket whose session is no longer live
     * they are not refused with a close: the socket is unbound and the request runs anonymously.
     */
    rebindPayloadTypes?: readonly number[];
    /** Carries push, close, revoke and rotate to every instance. Default: in-process only (`createLocalBus`). */
    bus?: IEventBus;
    /** The bus channel of this server. Default `transport`. The bus adds its own namespace. */
    channel?: string;
    /** Named push filters (`IPushOptions.where`). */
    filters?: Record<string, IPushFilter<TSession, TData>>;
    /** Turns an error of the product's (a REST error shared with the socket) into a refusal; `undefined` — a fault. */
    toRefusal?: (error: unknown) => IRefusal | undefined;
    hooks?: ITransportHooks<TSession, TData>;
    logger?: ITransportLogger;
    /** A payloadType's name for log lines. */
    describe?: (payloadType: number) => string | undefined;
    /** What hooks get as a payload: masks secrets before they reach a trace. Default: the payload as it is. */
    redact?: (message: ISocketMessage) => unknown;
    /** This instance's id on the bus. Default: random. */
    instanceId?: string;
    /** Injectable clock and id source, for tests. */
    now?: () => number;
    createId?: () => string;
}

export type {ITarget};
