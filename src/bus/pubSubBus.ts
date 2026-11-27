import type {IEventBus} from './bus.interface';

/** The publishing half of a pub/sub client (an ioredis client fits). */
export interface IPublisher {
    publish(channel: string, message: string): Promise<unknown> | unknown;
}

/**
 * The subscribing half (an ioredis client in subscriber mode fits). A client in subscriber mode can do nothing
 * else, so it is a separate connection from the publisher.
 */
export interface ISubscriber {
    subscribe(channel: string): Promise<unknown> | unknown;
    unsubscribe(channel: string): Promise<unknown> | unknown;
    on(event: 'message', listener: (channel: string, message: string) => void): unknown;
    off?(event: 'message', listener: (channel: string, message: string) => void): unknown;
    removeListener?(event: 'message', listener: (channel: string, message: string) => void): unknown;
}

export interface IPubSubBusOptions {
    publisher: IPublisher;
    subscriber: ISubscriber;
    /**
     * Prepended to every channel. Pub/sub channels are global to a Redis server, whatever database a client selected,
     * so products that share a server keep apart by a prefix (`db3:`).
     */
    namespace?: string;
    /** Called on close, to release connections the bus was given to own. */
    onClose?: () => Promise<void> | void;
}

/**
 * A bus over any pub/sub client with `publish`, `subscribe`, `unsubscribe` and a `message` event. One subscriber
 * connection serves every channel: a channel is subscribed once, however many handlers listen to it, and
 * unsubscribed when the last one stops.
 */
export const createPubSubBus = (options: IPubSubBusOptions): IEventBus => {
    const namespace = options.namespace ?? '';
    const handlers = new Map<string, Set<(message: string) => void>>();
    const pending = new Map<string, Promise<unknown>>();

    const onMessage = (channel: string, message: string) => {
        if (!channel.startsWith(namespace)) {
            return;
        }

        for (const handler of [...(handlers.get(channel) ?? [])]) {
            handler(message);
        }
    };

    options.subscriber.on('message', onMessage);

    return {
        async publish(channel, message) {
            await options.publisher.publish(namespace + channel, message);
        },
        async subscribe(channel, handler) {
            const full = namespace + channel;
            let listeners = handlers.get(full);

            if (!listeners) {
                listeners = new Set();
                handlers.set(full, listeners);
                pending.set(full, Promise.resolve(options.subscriber.subscribe(full)));
            }

            listeners.add(handler);

            try {
                await pending.get(full);
            } catch (error) {
                listeners.delete(handler);

                if (listeners.size === 0) {
                    handlers.delete(full);
                    pending.delete(full);
                }

                throw error;
            }

            let active = true;

            return async () => {
                if (!active) {
                    return;
                }

                active = false;

                const current = handlers.get(full);

                current?.delete(handler);

                if (current && current.size === 0) {
                    handlers.delete(full);
                    pending.delete(full);
                    await options.subscriber.unsubscribe(full);
                }
            };
        },
        async close() {
            const channels = [...handlers.keys()];

            handlers.clear();
            pending.clear();

            if (options.subscriber.off) {
                options.subscriber.off('message', onMessage);
            } else {
                options.subscriber.removeListener?.('message', onMessage);
            }

            for (const channel of channels) {
                await options.subscriber.unsubscribe(channel);
            }

            await options.onClose?.();
        },
    };
};
