import {EventEmitter} from 'node:events';
import type {IncomingMessage} from 'node:http';
import type {ISocketMessage} from '@veksa/transport';
import type {IPublisher, ISubscriber} from '../bus/pubSubBus';
import type {Id, IRawSocket, ISessionStore} from '../interfaces';

/**
 * A socket double for `TransportServer.accept`: what the server sends lands in `sent`, frames go in with
 * `receive`, and `close` records the code.
 */
export class FakeRawSocket extends EventEmitter implements IRawSocket {
    public readyState = 1;

    public readonly sent: (string | ArrayBuffer | Uint8Array)[] = [];

    public closeCode?: number | null;

    public terminated = false;

    constructor(public readonly protocol = 'test-v1') {
        super();
    }

    public send(data: string | ArrayBuffer | Uint8Array): void {
        if (this.readyState !== 1) {
            throw new Error('The socket is not open');
        }

        this.sent.push(data);
    }

    public close(code?: number): void {
        if (this.readyState !== 1) {
            return;
        }

        this.closeCode = code ?? null;
        this.readyState = 3;
        this.emit('close', code ?? 1005, Buffer.alloc(0));
    }

    public terminate(): void {
        this.terminated = true;
        this.close(1006);
    }

    /** A text frame from the client: a message (encoded as JSON) or raw text. */
    public receive(frame: ISocketMessage | string): void {
        const text = typeof frame === 'string' ? frame : JSON.stringify(frame);

        this.emit('message', Buffer.from(text), false);
    }

    /** The client closing the socket. */
    public hangUp(code = 1001): void {
        this.readyState = 3;
        this.emit('close', code, Buffer.alloc(0));
    }

    /** What the server sent, decoded as JSON frames. */
    public messages(): ISocketMessage[] {
        return this.sent.map(decodeSent);
    }

    public last(): ISocketMessage | undefined {
        const messages = this.messages();

        return messages[messages.length - 1];
    }

    /** The reply to a request, once it is sent. */
    public replyTo(clientMsgId: string): ISocketMessage | undefined {
        return this.messages().find(message => message.clientMsgId === clientMsgId);
    }
}

/** A sent frame as a JSON message. */
export const decodeSent = (data: string | ArrayBuffer | Uint8Array): ISocketMessage => {
    const text = typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8');

    return JSON.parse(text) as ISocketMessage;
};

let counter = 0;

/** A request frame with a fresh `clientMsgId`. */
export const frame = <P = object>(payloadType: number, payload: P = {} as P, clientMsgId = `test-${++counter}`): ISocketMessage<P> => ({
    payloadType,
    payload,
    clientMsgId,
});

/** A request the way `accept` reads it: the peer address and headers. */
export const fakeRequest = (options: {address?: string; headers?: Record<string, string>; url?: string} = {}): IncomingMessage => {
    return {
        url: options.url ?? '/ws',
        headers: options.headers ?? {},
        socket: {remoteAddress: options.address ?? '203.0.113.10'},
    } as unknown as IncomingMessage;
};

/** Waits until queued promise callbacks and timers of zero delay have run. */
export const flush = async (turns = 5): Promise<void> => {
    for (let turn = 0; turn < turns; turn += 1) {
        await new Promise(resolve => setImmediate(resolve));
    }
};

/** Sessions held in memory, keyed by session id: live until `revoke`. */
export class MemorySessionStore<TSession extends {sessionId?: Id}> implements ISessionStore<TSession> {
    private readonly revoked = new Set<string>();

    public checks = 0;

    public revoke(sessionId: Id): void {
        this.revoked.add(String(sessionId));
    }

    public restore(sessionId: Id): void {
        this.revoked.delete(String(sessionId));
    }

    public isLive(session: TSession): boolean {
        this.checks += 1;

        return session.sessionId === undefined || !this.revoked.has(String(session.sessionId));
    }
}

/**
 * A pub/sub server in memory: `client()` gives a connection with `publish`, `subscribe`, `unsubscribe` and the
 * `message` event, as a Redis client has. Delivery is asynchronous, as over a network. For multi-instance tests.
 */
export class MemoryPubSub {
    private readonly clients = new Set<MemoryPubSubClient>();

    public readonly published: {channel: string; message: string}[] = [];

    public client(): MemoryPubSubClient {
        const client = new MemoryPubSubClient(this);

        this.clients.add(client);

        return client;
    }

    /** @internal */
    public deliver(channel: string, message: string): number {
        this.published.push({channel, message});

        let receivers = 0;

        for (const client of this.clients) {
            if (client.channels.has(channel)) {
                receivers += 1;
                setImmediate(() => client.emit('message', channel, message));
            }
        }

        return receivers;
    }
}

export class MemoryPubSubClient extends EventEmitter implements IPublisher, ISubscriber {
    public readonly channels = new Set<string>();

    /** Set to make every `publish` fail, as a dropped connection would. */
    public failPublish = false;

    constructor(private readonly hub: MemoryPubSub) {
        super();
    }

    public async publish(channel: string, message: string): Promise<number> {
        if (this.failPublish) {
            throw new Error('Connection is closed.');
        }

        return this.hub.deliver(channel, message);
    }

    public async subscribe(channel: string): Promise<number> {
        this.channels.add(channel);

        return this.channels.size;
    }

    public async unsubscribe(channel: string): Promise<number> {
        this.channels.delete(channel);

        return this.channels.size;
    }
}
