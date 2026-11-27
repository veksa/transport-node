import {createLocalBus, createPubSubBus, toAll, toSession, toSocket, toUser, TransportServer} from '../index';
import {createRedisBus, IRedisLike} from '../redis';
import {FakeRawSocket, flush, MemoryPubSub, MemoryPubSubClient} from '../testing';

interface Session {
    userId: number;
    sessionId: string;
}

const logger = {log: jest.fn(), warn: jest.fn(), error: jest.fn()};

const instance = (hub: MemoryPubSub, namespace = 'db1:', publisher: MemoryPubSubClient = hub.client()) => {
    const server = new TransportServer<Session>({
        protocols: ['test-v1'],
        errorPayloadType: 50,
        livenessPayloadTypes: [102],
        maxPayloadBytes: 1024,
        handler: message => message,
        logger,
        bus: createPubSubBus({publisher, subscriber: hub.client(), namespace}),
    });
    const connect = (session?: Session) => {
        const raw = new FakeRawSocket();
        const socket = server.accept(raw)!;

        if (session) {
            socket.bind(session);
        }

        return {raw, socket};
    };

    return {server, connect, publisher};
};

describe('local bus', () => {
    it('delivers later, to every handler, until unsubscribed', async () => {
        const bus = createLocalBus();
        const seen: string[] = [];
        const stop = await bus.subscribe('c', message => seen.push(`a:${message}`));

        await bus.subscribe('c', message => seen.push(`b:${message}`));
        bus.publish('c', '1');
        expect(seen).toEqual([]);
        await flush();
        await stop();
        bus.publish('c', '2');
        bus.publish('other', '3');
        await flush();

        expect(seen).toEqual(['a:1', 'b:1', 'b:2']);
    });
});

describe('pub/sub bus', () => {
    it('subscribes a channel once, namespaced, and unsubscribes with the last handler', async () => {
        const hub = new MemoryPubSub();
        const subscriber = hub.client();
        const bus = createPubSubBus({publisher: hub.client(), subscriber, namespace: 'db2:'});
        const seen: string[] = [];
        const first = await bus.subscribe('c', message => seen.push(message));
        const second = await bus.subscribe('c', message => seen.push(`2${message}`));

        expect([...subscriber.channels]).toEqual(['db2:c']);
        await bus.publish('c', 'x');
        await flush();
        expect(seen).toEqual(['x', '2x']);

        await first();
        await first();
        expect([...subscriber.channels]).toEqual(['db2:c']);
        await second();
        expect([...subscriber.channels]).toEqual([]);
        expect(hub.published[0].channel).toBe('db2:c');
    });

    it('closes: unsubscribes and stops listening', async () => {
        const hub = new MemoryPubSub();
        const subscriber = hub.client();
        const onClose = jest.fn();
        const bus = createPubSubBus({publisher: hub.client(), subscriber, onClose});
        const handler = jest.fn();

        await bus.subscribe('c', handler);
        await bus.close?.();

        expect(subscriber.channels.size).toBe(0);
        expect(subscriber.listenerCount('message')).toBe(0);
        expect(onClose).toHaveBeenCalled();
    });
});

describe('across instances', () => {
    it('carries push, disconnect, revoke and rebind to the other instances, and not back to the sender', async () => {
        const hub = new MemoryPubSub();
        const left = instance(hub);
        const right = instance(hub);

        await Promise.all([left.server.listen(), right.server.listen()]);

        const here = left.connect({userId: 1, sessionId: 'a'});
        const there = right.connect({userId: 1, sessionId: 'b'});
        const anon = right.connect();

        await left.server.push(toUser(1), {payloadType: 900, payload: {n: 1}});
        await flush();
        expect(here.raw.messages()).toHaveLength(1);
        expect(there.raw.messages()).toEqual(here.raw.messages());
        expect(anon.raw.sent).toHaveLength(0);

        await left.server.push(toSocket(anon.socket.id), {payloadType: 900, payload: {}});
        await left.server.push(toAll(), {payloadType: 901, payload: {}}, {exceptSocketId: anon.socket.id});
        await flush();
        expect(anon.raw.messages().map(message => message.payloadType)).toEqual([900]);
        expect(there.raw.last()?.payloadType).toBe(901);

        await left.server.rebind(toSession('b'), {userId: 1, sessionId: 'c'});
        await flush();
        expect(there.socket.session).toEqual({userId: 1, sessionId: 'c'});

        await left.server.revoke(toSession('c'));
        await flush();
        expect(there.raw.readyState).toBe(3);
        expect(here.raw.readyState).toBe(1);

        await right.server.disconnect(toUser(1));
        await flush();
        expect(here.raw.readyState).toBe(3);

        await left.server.close();
        await right.server.close();
    });

    it('closes its bus on shutdown', async () => {
        const hub = new MemoryPubSub();
        const onClose = jest.fn();
        const server = new TransportServer<Session>({
            protocols: ['test-v1'],
            errorPayloadType: 50,
            livenessPayloadTypes: [102],
            maxPayloadBytes: 1024,
            handler: message => message,
            logger,
            bus: createPubSubBus({publisher: hub.client(), subscriber: hub.client(), onClose}),
        });

        await server.listen();
        await server.close();
        await server.close();

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('matches subscriptions on the receiving instance', async () => {
        const hub = new MemoryPubSub();
        const left = instance(hub);
        const right = instance(hub);

        await Promise.all([left.server.listen(), right.server.listen()]);

        const watcher = right.connect({userId: 1, sessionId: 'a'});
        const other = right.connect({userId: 2, sessionId: 'b'});

        watcher.socket.subscriptions.add({payloadType: 900, filter: {postId: 1}, scope: 'all'});

        await left.server.push(toAll(), {payloadType: 900, payload: {postId: 1}}, {subscribed: true});
        await left.server.push(toAll(), {payloadType: 900, payload: {postId: 2}}, {subscribed: true});
        await flush();

        expect(watcher.raw.messages().map(message => message.payload)).toEqual([{postId: 1}]);
        expect(other.raw.sent).toHaveLength(0);
        await left.server.close();
        await right.server.close();
    });

    it('keeps namespaces apart', async () => {
        const hub = new MemoryPubSub();
        const left = instance(hub, 'db1:');
        const right = instance(hub, 'db2:');

        await Promise.all([left.server.listen(), right.server.listen()]);

        const there = right.connect({userId: 1, sessionId: 'a'});

        await left.server.push(toUser(1), {payloadType: 900, payload: {}});
        await flush();

        expect(there.raw.sent).toHaveLength(0);
        await left.server.close();
        await right.server.close();
    });

    it('still delivers locally when the bus fails, and reports it', async () => {
        const hub = new MemoryPubSub();
        const publisher = hub.client();
        const onFault = jest.fn();
        const server = new TransportServer<Session>({
            protocols: ['p'],
            errorPayloadType: 50,
            livenessPayloadTypes: [],
            maxPayloadBytes: 1024,
            logger,
            hooks: {onFault},
            bus: createPubSubBus({publisher, subscriber: hub.client()}),
        });
        const raw = new FakeRawSocket();

        server.accept(raw)!.bind({userId: 1, sessionId: 'a'});
        publisher.failPublish = true;
        await server.push(toUser(1), {payloadType: 900, payload: {}});

        expect(raw.sent).toHaveLength(1);
        expect(onFault).toHaveBeenCalledWith(expect.objectContaining({message: 'Connection is closed.'}), {kind: 'bus'});
        await server.close();
    });

    it('ignores foreign and broken envelopes', async () => {
        const hub = new MemoryPubSub();
        const onFault = jest.fn();
        const publisher = hub.client();
        const server = new TransportServer<Session>({
            protocols: ['p'],
            errorPayloadType: 50,
            livenessPayloadTypes: [],
            maxPayloadBytes: 1024,
            logger,
            hooks: {onFault},
            bus: createPubSubBus({publisher, subscriber: hub.client()}),
        });

        await server.listen();

        const raw = new FakeRawSocket();

        server.accept(raw);
        await publisher.publish('transport', 'not json');
        await publisher.publish('transport', JSON.stringify({v: 99, from: 'x', op: 'disconnect', target: {kind: 'all'}}));
        await flush();

        expect(raw.readyState).toBe(1);
        expect(onFault).toHaveBeenCalledTimes(1);
        await server.close();
    });

    it('carries binary frames of a binary codec', async () => {
        const hub = new MemoryPubSub();
        const codec = {
            encode: (message: object) => new TextEncoder().encode(JSON.stringify(message)).buffer as ArrayBuffer,
            decode: (data: string | ArrayBuffer) => JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString()),
        };
        const make = () => new TransportServer<Session>({
            protocols: ['p'],
            errorPayloadType: 50,
            livenessPayloadTypes: [],
            maxPayloadBytes: 1024,
            logger,
            codec,
            bus: createPubSubBus({publisher: hub.client(), subscriber: hub.client()}),
        });
        const left = make();
        const right = make();

        await Promise.all([left.listen(), right.listen()]);

        const raw = new FakeRawSocket();

        right.accept(raw)!.subscriptions.add({payloadType: 900, scope: 'all'});
        await left.push(toAll(), {payloadType: 900, payload: {b: 1}}, {subscribed: true});
        await flush();

        expect(raw.sent[0]).toBeInstanceOf(ArrayBuffer);
        expect(raw.messages()[0].payload).toEqual({b: 1});
        await left.close();
        await right.close();
    });
});

describe('redis bus', () => {
    it('subscribes on a duplicate connection, namespaces by db and quits only the duplicate', async () => {
        const hub = new MemoryPubSub();
        const makeClient = (db: number): IRedisLike & {quit: jest.Mock} => {
            const client = hub.client() as unknown as IRedisLike & {quit: jest.Mock};

            Object.assign(client, {
                options: {db},
                quit: jest.fn(async () => 'OK'),
                duplicate: () => makeClient(db),
            });

            return client;
        };
        const redis = makeClient(4);
        const duplicate = jest.spyOn(redis, 'duplicate');
        const bus = createRedisBus(redis);
        const seen: string[] = [];

        await bus.subscribe('c', message => seen.push(message));
        await bus.publish('c', 'x');
        await flush();

        expect(seen).toEqual(['x']);
        expect(hub.published[0].channel).toBe('db4:c');

        const subscriber = duplicate.mock.results[0].value as {quit: jest.Mock};

        await bus.close?.();
        expect(subscriber.quit).toHaveBeenCalled();
        expect(redis.quit).not.toHaveBeenCalled();
        expect(createRedisBus(makeClient(0), {db: 7})).toBeDefined();
    });

    it('hands subscriber errors to the client\'s own error listeners, or to onError', () => {
        const hub = new MemoryPubSub();
        let subscriber: MemoryPubSubClient | undefined;
        const makeClient = () => Object.assign(hub.client(), {
            quit: async () => 'OK',
            duplicate: () => {
                subscriber = hub.client();

                return subscriber;
            },
        }) as unknown as IRedisLike & MemoryPubSubClient;
        const error = new Error('connection reset');

        const silent = makeClient();

        createRedisBus(silent);
        expect(() => subscriber!.emit('error', error)).not.toThrow();

        const watched = makeClient();
        const seen: Error[] = [];

        watched.on('error', (failure: Error) => seen.push(failure));
        createRedisBus(watched);
        subscriber!.emit('error', error);
        expect(seen).toEqual([error]);

        const own = jest.fn();

        createRedisBus(makeClient(), {onError: own});
        subscriber!.emit('error', error);
        expect(own).toHaveBeenCalledWith(error);
    });
});
