/**
 * What carries the server's operations between instances: a channel of text messages. Delivery is at most once and
 * to every subscriber, the instance that published included.
 */
export interface IEventBus {
    publish(channel: string, message: string): Promise<void> | void;
    /** Starts listening; the returned function stops. */
    subscribe(channel: string, handler: (message: string) => void): Promise<() => Promise<void> | void> | (() => Promise<void> | void);
    /** Releases the bus's own connections, when it owns any. */
    close?(): Promise<void> | void;
}
