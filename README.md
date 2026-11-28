# @veksa/transport-node

The server side of the [`@veksa/transport`](https://github.com/veksa/transport) socket protocol for Node.js:
WebSocket connections, the frame pipeline, dispatch by payloadType, sessions, push and revocation across
instances, limits and observability hooks. Framework-agnostic, with an optional NestJS module.

```sh
yarn add @veksa/transport-node @veksa/transport
```

- [The protocol](#the-protocol)
- [Quick start](#quick-start)
- [The frame pipeline](#the-frame-pipeline)
- [Sessions](#sessions)
- [Push, revoke, disconnect, rebind](#push-revoke-disconnect-rebind)
- [Across instances](#across-instances)
- [Limits](#limits)
- [Hooks](#hooks)
- [NestJS](#nestjs)
- [Testing](#testing)
- [Migrating a server](docs/MIGRATION.md)

## The protocol

A frame is a JSON text message `{payloadType, payload, clientMsgId}`:

- the client sends a request with a fresh `clientMsgId`;
- the server answers every request exactly once, with the same `clientMsgId`: a reply, or the error frame
  (`errorPayloadType`, payload `{errorCode, description?}`);
- a push is a frame with a `clientMsgId` the client never sent;
- a liveness frame (heartbeat, ping) is echoed at once with the same `clientMsgId`.

A connection asks for a subprotocol (`myapp-v1`); the server accepts only the ones it lists, exactly.

## Quick start

```ts
import {createServer} from 'node:http';
import {createDispatcher, ProtocolError, TransportServer} from '@veksa/transport-node';

const ErrorRes = 50;
const Heartbeat = 102;

const transport = new TransportServer<Session>({
    protocols: ['myapp-v1'],
    errorPayloadType: ErrorRes,
    livenessPayloadTypes: [Heartbeat],
    maxPayloadBytes: 64 * 1024,
    handler: createDispatcher<Session>({
        handlers: {
            [AuthorizeReq]: async (message, context) => {
                const session = await sessions.verify(message.payload.accessToken);

                if (!session) {
                    throw new ProtocolError('SESSION_EXPIRED');
                }

                context.bind(session);

                return {payloadType: AuthorizeRes, payload: {}, clientMsgId: message.clientMsgId};
            },
        },
        routes: [{from: 1000, to: 1999, handle: accountModule.handle, name: 'account'}],
    }),
});

const http = createServer();

await transport.attach(http);
http.listen(8080);
```

## The frame pipeline

Each frame goes through these steps; the first that answers ends it:

1. **Frame budget.** Every frame counts, unreadable and liveness ones too. Over budget a request gets
   `RATE_LIMITED`; `strikeLimit` refusals in a row close the socket with 1008. `budgetExemptPayloadTypes` count
   on no budget, and `frameBudgets` payloadTypes count on a budget of their own (see Limits); an unreadable frame
   always counts on the shared one.
2. **Decoding.** A frame the codec cannot read, or one without a `clientMsgId`, is dropped (`onUndecodable`):
   there is nothing to answer.
3. **Liveness.** A `livenessPayloadTypes` frame is echoed with the same payloadType, payload `{}` and the same
   `clientMsgId`. `livenessReplies` gives a type its own reply, e.g. a ping answered with the server clock:
   `{[PingReq]: () => ({payloadType: PingRes, payload: {serverTime: Date.now()}})}`.
4. **Shape.** A payloadType that is not an integer, or a payload that is not an object, is refused with
   `INVALID_REQUEST`. A missing payload reads as `{}`.
5. **NUL.** A NUL character anywhere in the payload, keys included, is refused with `INVALID_PARAMETER`: text
   stores keep none.
6. **Session.** A bound socket's session is checked with `sessionStore.isLive`. If it is gone, the socket is
   closed without a reply, except for `rebindPayloadTypes` (authorize with a token), which run anonymously.
7. **Dispatch.** The handler's reply is sent with the request's `clientMsgId`. A thrown `ProtocolError` becomes
   the error frame; `toRefusal` maps a product's own errors; anything else is a fault, answered
   `UNKNOWN_ERROR` and reported (`onFault`).

Frames of one socket are handled concurrently. The codes the server answers with are in `ErrorCode`.

Close codes: a dropped, revoked or idle socket gets a plain close (the client sees 1005 and reconnects), a flood
1008, a frame over `maxPayloadBytes` 1009, shutdown 1001. The server never closes with 1000: the client reads it
as "done" and stays down.

## Sessions

A handler binds the socket to a session with `context.bind(session)` and unbinds it with `context.unbind()`.
`sessionIdentity(session)` tells who it is (default: its `userId` and `sessionId` fields); push and revocation
target by those ids. A socket's subscriptions belong to its user: they go when it is unbound or bound to another
user, not when the same user's session is refreshed.

`socket.data` holds the product's own per-socket state (an app version, a foreground flag) and goes with the
socket.

## Push, revoke, disconnect, rebind

```ts
import {toAll, toSession, toSocket, toUser} from '@veksa/transport-node';

await transport.push(toUser(userId), {payloadType: BalanceEvent, payload: {balance}});
await transport.push(toAll(), {payloadType: PostEvent, payload: post}, {subscribed: true});
await transport.push(toUser(userId), event, {where: {minAppVersion: 120}, exceptSocketId: context.socket.id});

await transport.revoke(toSession(sessionId), {keepSocketId: context.socket.id}); // sign-out
await transport.disconnect(toUser(userId), {exceptSocketId: context.socket.id}); // rights changed
await transport.rebind(toSession(oldSessionId), refreshedSession);               // rotated session
```

- `toUser(userId, {sessionIds?, exceptSessionIds?})`, `toSession`, `toSocket`, `toAll`, `toAnonymous`.
- `subscribed: true` reaches only sockets with a matching subscription (`socket.subscriptions.add({payloadType,
  filter, scope})`): scope `user` for pushes to a user, session or socket, `all` for pushes to everyone.
- `where` runs named filters registered in `filters` on every receiving instance.
- `revoke` closes the target's sockets; the kept one stays open and anonymous. `disconnect` closes them; the
  excepted one keeps its session. `rebind` moves bound sockets to another session (it crosses instances as JSON).

## Across instances

Every operation is applied on this instance at once and published on a bus to the others. The default bus is
in-process. For several instances:

```ts
import {createRedisBus} from '@veksa/transport-node/redis';

const transport = new TransportServer({...options, bus: createRedisBus(redis, {db: 3})});
```

Channels are namespaced `db<N>:` (pub/sub ignores `SELECT`, so products sharing one Redis keep apart).
The bus subscribes on a duplicate connection: its errors go to the given client's own `error` listeners (or to
`onError`), and the server quits it when it closes; the given client stays open.
`createPubSubBus({publisher, subscriber, namespace})` takes any client with `publish`, `subscribe`, `unsubscribe`
and a `message` event; `IEventBus` is the port for anything else. A failed publish is reported and local delivery
still happens.

## Limits

| Option | Default | |
|---|---|---|
| `maxPayloadBytes` | required | the largest frame read |
| `limits.burst` | 60 | frames at once per socket |
| `limits.refillPerSecond` | 20 | |
| `limits.strikeLimit` | 30 | refusals in a row before the socket is closed |
| `limits.socketsPerAddress` | 50 | refused with HTTP 429 before the upgrade |
| `limits.idleTimeoutMs` | 120 000 | no frame at all for this long closes the socket |
| `limits.sweepIntervalMs` | 5 000 | |
| `limits.shutdownTimeoutMs` | 10 000 | how long `close()` waits for frames in flight |
| `budgetExemptPayloadTypes` | none | payloadTypes whose frames count on no budget |
| `frameBudgets` | none | `[{payloadTypes, burst, refillPerSecond, strikeLimit?}]`: payloadTypes with a bucket of their own |

A payloadType a client sends in bulk (crash reports, analytics batches) can be taken off the shared budget, so a
flush does not refuse the requests around it: exempt it, or give it a budget of its own,
`frameBudgets: [{payloadTypes: [UploadReq], burst: 20, refillPerSecond: 2}]`. Each socket gets one bucket per
budget; its refusals answer `RATE_LIMITED` and count toward its own `strikeLimit` (default `limits.strikeLimit`).
A payloadType may sit in one budget only; the server refuses to start otherwise.

The client address behind proxies: `clientAddress: {trustedProxies, realIpHeader, trustCloudflare, relay}` (default
trusted: loopback and private ranges) or a resolver of your own. `X-Forwarded-For` is read from the right, skipping
trusted hops (a hop may carry a port); `CF-Connecting-IP` is believed only from a Cloudflare node (`true` for the
shipped `cloudflareRanges`, or a list of your own); `relay: {addresses, header}` believes a relay of your own for the
client behind it. The same resolver serves the HTTP side: `createAddressResolver(options)(req)`.

`@veksa/transport-node/address` holds only the address helpers and imports nothing but `node:net`, for code that must
not load the socket server — a web panel's route handler: `createHeaderAddressResolver(options)(request.headers)`
reads a Fetch `Headers` behind the proxy. `limitBucket(address)` is the key for a rate limit: IPv4 as it is, IPv6 by
its /64, so one network cannot take a fresh counter per address.

## Hooks

`hooks` plug in tracing, metrics and logs: `aroundFrame` (open a trace around each frame), `onConnect`,
`onRefuse`, `onDisconnect`, `onRequest` and exactly one `onResponse` per request (reply, `errorCode`,
`durationMs`), `onUndecodable`, `onRateLimit`, `onSessionChange`, `onFault`. `redact(message)` decides the
payload hooks see. A hook that throws is reported and does not break the frame.

## NestJS

```ts
import {TransportModule} from '@veksa/transport-node/nest';

@Module({
    imports: [
        TransportModule.forRootAsync({
            imports: [ConfigModule, RedisModule],
            inject: [ConfigService, RedisService],
            useFactory: (config: ConfigService, redis: RedisService) => ({
                protocols: ['myapp-v1'],
                errorPayloadType: ErrorRes,
                livenessPayloadTypes: [Heartbeat],
                maxPayloadBytes: 64 * 1024,
                bus: createRedisBus(redis.client, {db: config.redisDb}),
            }),
            handler: AppRouter, // a provider with handle(message, context)
        }),
    ],
    providers: [AppRouter],
})
export class AppModule {}
```

The module builds the server, sets the handler at bootstrap (so the handler can inject the server without a
cycle), attaches it to the application's HTTP server and closes it on shutdown (`app.enableShutdownHooks()`).
Inject it with `@InjectTransport()` or the `TransportServer` class. No WebSocket adapter or gateway is needed.

## Testing

`@veksa/transport-node/testing`: `FakeRawSocket` (pass it to `transport.accept`, read `sent`, `replyTo(id)`),
`frame`, `fakeRequest`, `flush`, `MemorySessionStore`, and `MemoryPubSub` for multi-instance tests over
`createPubSubBus`.

## License

MIT
