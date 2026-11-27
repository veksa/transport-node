import type {IEventBus} from '../bus/bus.interface';
import {createPubSubBus} from '../bus/pubSubBus';

/** The members of an ioredis client the bus uses. */
export interface IRedisLike {
    publish(channel: string, message: string): Promise<unknown>;
    subscribe(channel: string): Promise<unknown>;
    unsubscribe(channel: string): Promise<unknown>;
    on(event: 'message', listener: (channel: string, message: string) => void): unknown;
    off?(event: 'message', listener: (channel: string, message: string) => void): unknown;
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
}

/**
 * A bus over an ioredis client. The client keeps publishing; a duplicate of it (a connection in subscriber mode can
 * do nothing else) subscribes, and is quit when the bus closes. The given client is not closed.
 */
export const createRedisBus = (redis: IRedisLike, options: IRedisBusOptions = {}): IEventBus => {
    const subscriber = redis.duplicate();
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
