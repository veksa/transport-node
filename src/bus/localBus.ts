import type {IEventBus} from './bus.interface';

/**
 * A bus within one process: for a single instance, and for tests. Messages are delivered on the next microtask,
 * as a network bus would deliver them later, so a publisher never re-enters its own handler.
 */
export const createLocalBus = (): IEventBus => {
    const handlers = new Map<string, Set<(message: string) => void>>();

    return {
        publish(channel, message) {
            const listeners = handlers.get(channel);

            if (!listeners) {
                return;
            }

            for (const listener of [...listeners]) {
                queueMicrotask(() => listener(message));
            }
        },
        subscribe(channel, handler) {
            const listeners = handlers.get(channel) ?? new Set();

            listeners.add(handler);
            handlers.set(channel, listeners);

            return () => {
                listeners.delete(handler);

                if (listeners.size === 0) {
                    handlers.delete(channel);
                }
            };
        },
    };
};
