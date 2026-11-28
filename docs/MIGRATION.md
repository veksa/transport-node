# Moving a server onto @veksa/transport-node

This guide is for a NestJS (or plain Node) server that speaks the `@veksa/transport` protocol through its own
WebSocket gateway: a `WsAdapter`, one `@WebSocketGateway`, a hand-written frame loop, a session map, an idle
sweep and an event service over Redis pub/sub. After the move the gateway is gone; the package owns the socket
and the product keeps only what is its own: the handlers, the session check, the payloadType numbers and the
error codes of its handlers.

- [1. What moves where](#1-what-moves-where)
- [2. Wiring](#2-wiring)
- [3. Wire changes to check against shipped clients](#3-wire-changes-to-check-against-shipped-clients)
- [4. Sessions and sign-in](#4-sessions-and-sign-in)
- [5. Subscriptions and push](#5-subscriptions-and-push)
- [6. Across instances and the rollout](#6-across-instances-and-the-rollout)
- [7. Observability](#7-observability)
- [8. Tests](#8-tests)
- [9. Checklist](#9-checklist)

## 1. What moves where

| In the gateway today | With the package |
|---|---|
| `app.useWebSocketAdapter(new WsAdapter(app))`, `@WebSocketGateway({path, maxPayload})` | `TransportModule.forRootAsync({...})`; `path` (default `/ws`), `maxPayloadBytes` |
| subprotocol check in `handleConnection` | `protocols: [...]`, matched exactly, refused with HTTP 400 before the upgrade |
| client address from forwarding headers | `clientAddress: {trustedProxies, realIpHeader, trustCloudflare, relay}` or your resolver; the HTTP side and a web panel use `createAddressResolver` / `createHeaderAddressResolver` from `/address` |
| a rate-limit key per IPv6 network | `limitBucket(address)` (IPv6 by its /64) |
| per-address socket cap | `limits.socketsPerAddress` (HTTP 429 before the upgrade) |
| per-socket token bucket | `limits.burst`, `refillPerSecond`, `strikeLimit` |
| bulk frames kept off the budget, or limited apart | `budgetExemptPayloadTypes`, `frameBudgets` |
| decode, heartbeat echo, NUL check, payload shape check | the frame pipeline (README, "The frame pipeline") |
| ping answered with the server clock | `livenessReplies: {[PingReq]: () => ({payloadType: PingRes, payload: {serverTime: Date.now()}})}` |
| `switch`/range routing to modules, `UNKNOWN_MESSAGE` | `createDispatcher({handlers, routes})` as the handler, or your own router class |
| error mapping (`ProtocolError`, REST errors, HTTP exceptions) | throw `ProtocolError`; `toRefusal(error)` for the rest |
| socket → session map, `attach`/`detach`/`socketsOf` | `context.bind` / `context.unbind`, `transport.localSockets(target)` |
| per-frame `isLive` and closing a dead session's socket | `sessionStore: {isLive}`, `rebindPayloadTypes` |
| revoke / sign-out subjects, "close all but this socket" | `transport.revoke(target, {keepSocketId})`, `transport.disconnect(target, {exceptSocketId})` |
| session successor map after a refresh | `transport.rebind(toSession(old), next)` |
| outbound subjects (to a socket, a user, everyone) | `transport.push(target, message, options)` |
| per-socket extras (app version, foreground) | `socket.data` |
| idle sweep `setInterval` | built in; a throw on one socket does not stop it |
| `enableShutdownHooks` + manual close | built in (`beforeApplicationShutdown`): waits for frames in flight, closes with 1001 |
| Redis event service (channels, refcounted subscribe) | `bus: createRedisBus(redis, {db})` |

Remove `@nestjs/websockets` and `@nestjs/platform-ws` once nothing else uses them.

## 2. Wiring

```ts
// app.module.ts
TransportModule.forRootAsync({
    imports: [ConfigModule, RedisModule, SessionModule],
    inject: [ConfigService, RedisService, SessionService],
    useFactory: (config: ConfigService, redis: RedisService, sessions: SessionService) => ({
        protocols: ['myapp-v1'],
        errorPayloadType: ErrorRes,
        livenessPayloadTypes: [HeartbeatEvent],
        maxPayloadBytes: 64 * 1024,
        rebindPayloadTypes: [AuthorizeReq],
        sessionStore: {isLive: session => sessions.isLive(session)},
        sessionIdentity: session => ({userId: session.accountId, sessionId: session.deviceId}),
        bus: createRedisBus(redis.client, {db: config.redisDb}),
        toRefusal: error => (error instanceof ApiError && error.status < 500 ? {errorCode: error.code} : undefined),
        hooks: tracingHooks,
        describe: payloadType => ProtoPayloadType[payloadType],
    }),
    handler: AppRouter,
}),
```

```ts
// app.router.ts: the old gateway's routing, without the socket code
@Injectable()
export class AppRouter implements ITransportHandler<Session> {
    private readonly dispatch = createDispatcher<Session>({
        routes: [
            {from: 1000, to: 1999, handle: (message, context) => this.account.handle(message, context), name: 'account'},
        ],
    });

    constructor(@Inject(AccountRouter) private readonly account: AccountRouter) {}

    public handle(message: ISocketMessage, context: IRequestContext<Session>) {
        return this.dispatch(message, context);
    }
}
```

`main.ts` keeps `app.enableShutdownHooks()` and drops `useWebSocketAdapter`. A service that pushes injects the
server: `@InjectTransport() private readonly transport: TransportServer<Session>`.

Limits have defaults except `maxPayloadBytes`: set it to what the server allows today. The largest legitimate
request decides it (a base64 upload is about 4/3 of the file).

## 3. Wire changes to check against shipped clients

The package answers alike for every product. Where a server answered differently, shipped clients see the change;
check each one against what the clients do with it.

| Case | Before (varies by server) | Now | Check |
|---|---|---|---|
| subprotocol | prefix match (`startsWith`), or exact | exact match only | list every subprotocol a shipped build sends (and any legacy one still served) in `protocols` |
| handler fault | a product fallback code | `UNKNOWN_ERROR` | clients that compare the old fallback code |
| NUL in a payload | `INVALID_REQUEST`, `INVALID_PARAMS` or `INVALID_PARAMETER` | `INVALID_PARAMETER` | a client that treats `INVALID_REQUEST` on sign-in as "sign out" no longer gets it for a NUL |
| payload not an object | coerced to `{}`, or refused | refused with `INVALID_REQUEST` (a missing payload is still `{}`) | shipped clients always send an object |
| unreadable frame | an unsolicited `INTERNAL_ERROR` with a fresh id | dropped, no frame | nothing reads an unsolicited error frame |
| frame budget | absent, or only on requests | every frame, liveness and unreadable ones included | see below |
| server close | `close()` with no code | the same (1005); 1008 for a flood, 1001 on shutdown | never 1000: the client reads it as final |
| upgrade refusal | accepted, then closed | HTTP 400 / 404 / 429 / 503 before the upgrade | the client sees a failed connect and retries as before |

**The frame budget on a server that had none.** A refused request gets `RATE_LIMITED`. Some clients treat any
error on their sign-in request as "signed out" (falling back to a guest account or the login screen), so a
budget that is too tight at app start is visible. Count the frames a client sends in its first second (sign-in,
every subscribe, the first loads) and set `limits.burst` well above it.
Frames a client sends in bulk (queued crash reports or analytics flushed on reconnect) are better taken off the
shared budget than covered by a larger `burst`: list them in `budgetExemptPayloadTypes`, or in `frameBudgets`
with a budget of their own.

**Liveness.** A heartbeat is echoed with payload `{}`. When a ping reply carries data the client reads (the
server clock), keep it with `livenessReplies`, with the same reply payloadType as today.

## 4. Sessions and sign-in

A handler binds the socket when it signs a user in, and unbinds it on sign-out:

```ts
[AuthorizeReq]: async (message, context) => {
    const session = await this.sessions.verifyAccessToken(message.payload.accessToken);

    context.bind(session);

    return {payloadType: AuthorizeRes, payload: toAuthorizeRes(session), clientMsgId: ''};
},
```

- **A gateway that detected sign-in by the response type** (looking at the reply of a sign-in request for the
  user id): bind in the router instead, after the module's reply, from the same field. Keep the list of
  sign-in replies in the product.
- **Binding replaces the old map.** A socket closed while its sign-in was in flight is not bound
  (`bind` returns false), so the late release the old code guarded against cannot happen.
- **Subscriptions are cleared when the user changes** (and on unbind), not on a refresh of the same user. A
  server that cleared them on every sign-in only when a user was already signed in gets the same result.
- **The session check per frame** is `sessionStore.isLive`. If it was a database query on every frame, it still
  is; cache it in the store if needed. Requests that bind a new session themselves (authorize with a token) go in
  `rebindPayloadTypes`: on a dead session the socket is unbound and they run anonymously instead of the socket
  being closed.
- **Sign-out from this socket:** `transport.revoke(toSession(id), {keepSocketId: context.socket.id})` closes the
  session's other sockets everywhere and leaves this one open and anonymous. **Killing another session by id**
  (a "sessions" screen): check ownership in the handler, then `revoke(toSession(id))`; if the id is this socket's,
  pass `keepSocketId`.
- **Access rights changed for a user:** `transport.disconnect(toUser(id), {exceptSocketId})`; the clients
  reconnect and sign in again with the new rights.
- **A rotated session** (a refresh that issues a new session id): `transport.rebind(toSession(oldId), next)`
  replaces a successor map. The session object crosses instances as JSON.
- Per-socket state recorded at sign-in (an app version, a device id, a foreground flag) goes in `socket.data`.

## 5. Subscriptions and push

Subscribe and unsubscribe stay product handlers with the product's codes; the state is `socket.subscriptions`:

```ts
[SubscribePostsReq]: (message, context) => {
    if (!context.socket.subscriptions.add({payloadType: PostEvent, filter: {postId: message.payload.postId}, scope: 'all'})) {
        throw new ProtocolError('ALREADY_SUBSCRIBED');
    }

    return {payloadType: SubscribePostsRes, payload: {}, clientMsgId: ''};
},
```

- `scope: 'user'` takes pushes sent to the user (`toUser`, `toSession`, `toSocket`), `scope: 'all'` pushes sent to
  everyone (`toAll`). Push with `{subscribed: true}`.
- `filter` fields must equal the push payload's fields (compared as JSON); `match(payload)` covers the rest.
- A subscription granted under a role or a membership carries `tag`; when the membership changes, prune with
  `socket.subscriptions.removeWhere(item => ...)` on `transport.localSockets(toUser(id))`, and broadcast that
  change to the other instances with your own message on the bus, or by `disconnect`.
- An anonymous subscribe refused today stays refused in the handler (`context.session === undefined`).
- Push only to clients new enough: register `filters: {minAppVersion: (socket, version) => ...}` and push with
  `where: {minAppVersion: 120}`.
- A push to the user's other devices only: `exceptSocketId: context.socket.id`.

## 6. Across instances and the rollout

- One channel, `<namespace>transport`, carries every operation; every instance applies what it holds. A server
  with per-user Redis channels and refcounted subscriptions no longer needs them.
- `createRedisBus(redis, {db})` subscribes on a duplicate connection and namespaces with `db<N>:`. The server
  closes the bus (quits the duplicate) on shutdown, so no hand-written shutdown hook is needed for it.
- A server with no pub/sub so far (one instance) can keep the in-process default bus.
- **During the rolling deploy** old instances still publish on their old channels and new ones on the new one:
  for the minutes both run, a push or revocation made on one side does not reach sockets on the other. Sockets on
  old instances move to new ones as the old instances stop (the clients reconnect). Deploy when a missed push
  costs little, or keep the old event service publishing alongside for one release.
- The envelope is versioned: instances of a later package version with a new envelope ignore older ones rather
  than misreading them. Read the changelog before upgrading across a version that changes it.

## 7. Observability

All of it plugs in through `hooks`:

- **Tracing:** `aroundFrame: (socket, run) => runInTrace({userId: identityOf(socket.session)}, run)`; after the
  handler set the trace user from `onResponse` or `onSessionChange`.
- **Outcome per request:** `onResponse(socket, {request, reply, errorCode, durationMs, payload, replyPayload})`
  is called exactly once per request; feed `reply` to your outcome helper (fault codes, refusal codes) and
  `durationMs` to metrics. `reply` is undefined when the socket was closed instead (a dead session).
- **Faults:** `onFault(error, {kind, socket, request})` owns the report when it is set: note the fault, log it,
  alert. Without it the server writes `logger.error`. Kinds: `handler`, `session-store`, `encode`, `sweep`,
  `bus`, `hook`, `socket`.
- **Secrets:** `redact(message)` returns the payload hooks get; tokens and passwords never reach a trace.
- **Metrics:** `onConnect`, `onDisconnect` (`reason`), `onRefuse` (`reason`), `onRateLimit` (`verdict`).
- **Presence:** `onSessionChange` and `onDisconnect`, with `socket.data` for foreground state and
  `socket.lastActiveAt`.

## 8. Tests

`@veksa/transport-node/testing` replaces gateway mocks:

```ts
const transport = new TransportServer<Session>({...options, handler: router});
const raw = new FakeRawSocket('myapp-v1');
const socket = transport.accept(raw, fakeRequest({address: '203.0.113.7'}))!;

raw.receive(frame(AuthorizeReq, {accessToken}, 'a1'));
await flush();
expect(raw.replyTo('a1')?.payloadType).toBe(AuthorizeRes);
expect(socket.session).toEqual(expect.objectContaining({userId}));
```

`MemoryPubSub` with `createPubSubBus` runs two servers in one test to check push and revocation across
instances; `MemorySessionStore` stands in for the session check.

## 9. Checklist

1. Add the package and the module; set `protocols`, `errorPayloadType`, `livenessPayloadTypes`,
   `livenessReplies` (if a ping returns data), `maxPayloadBytes`, `limits` and `clientAddress` as they are today.
2. Move routing into a handler provider; sign-in handlers call `context.bind`.
3. Move the session check into `sessionStore` and `rebindPayloadTypes`.
4. Replace outbound, revoke and drop subjects with `push`, `revoke`, `disconnect`, `rebind`.
5. Move subscription state to `socket.subscriptions`; keep the subscribe handlers and their codes.
6. Replace the event service with `createRedisBus`; plan the rollout (section 6).
7. Wire tracing, outcome, faults and metrics through `hooks`.
8. Check section 3 against every shipped client build still in use.
9. Delete the gateway, the adapter, the socket map, the sweep and the event service, and their tests.
