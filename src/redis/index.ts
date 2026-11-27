import type {IEventBus} from '../bus/bus.interface';
import {createPubSubBus} from '../bus/pubSubBus';

/** The members of an ioredis client the bus uses. */
export interface IRedisLike {
    publish(channel: string, message: string): Promise<unknown>;
    subscribe(channel: string): Promise<unknown>;
    unsubscribe(channel: string): Promise<unknown>;
    on(event: 'message', listener: (channel: string, message: string) => void): unknown;
    on(event: 'error', listener: (error: Error) => void): unknown;
    off?(event: 'message', listener: (channel: string, message: string) => void): unknown;
    emit?(event: 'error', error: Error): unknown;
    listenerCount?(event: 'error'): number;
    duplicate(): IRedisLike;
    quit(): Promise<unknown>;
    readonly options?: {db?: number};
}

export interface IRedisBusOptions {
    /**
     * The database number whose `db<N>:` prefix namespaces the channels. Pub/sub ignores `SELECT`, so products
     * sharing one Redis keep apart by it. Default: the client's own `options.db`, else 0.
     */
    db?: number;
    /** A namespace of its own instead of `db<N>:`. */
    namespace?: string;
    /**
     * Errors of the subscriber connection the bus opens (it reconnects by itself). Default: handed to the given
     * client's own `error` listeners, so the product's existing handler sees them; ignored when it has none.
     */
    onError?: (error: Error) => void;
}

/**
 * A bus over an ioredis client. The client keeps publishing; a duplicate of it (a connection in subscriber mode can
 * do nothing else) subscribes, and is quit when the bus closes (the transport server closes its bus on shutdown).
 * The given client is not closed.
 */
export const createRedisBus = (redis: IRedisLike, options: IRedisBusOptions = {}): IEventBus => {
    const subscriber = redis.duplicate();

    subscriber.on('error', options.onError ?? (error => {
        if ((redis.listenerCount?.('error') ?? 0) > 0) {
            redis.emit?.('error', error);
        }
    }));
    const db = options.db ?? redis.options?.db ?? 0;

    return createPubSubBus({
        publisher: redis,
        subscriber,
        namespace: options.namespace ?? `db${db}:`,
        onClose: async () => {
            await subscriber.quit();
        },
    });
};
