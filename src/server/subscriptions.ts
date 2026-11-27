import {stableStringify} from '../frame';

/** Who a subscription listens to: pushes to its user (`user`) or pushes to everyone (`all`). */
export type SubscriptionScope = 'user' | 'all';

export interface ISubscription {
    payloadType: number;
    /**
     * The fields a push payload must carry with these values (`{postId: 7}`). Matched field by field, as JSON, so
     * a filter of `{}` or none takes every push of the payloadType.
     */
    filter?: Record<string, unknown>;
    /** A predicate instead of, or on top of, the filter: for matches a field comparison cannot express. */
    match?: (payload: unknown) => boolean;
    /** Default `user`. */
    scope?: SubscriptionScope;
    /** The product's own mark, for `removeWhere` (a role, an application id the subscription was granted under). */
    tag?: unknown;
}

export interface ISubscriptionSet {
    /** Adds a subscription. False when an equal one (payloadType, scope, filter) is already there. */
    add(subscription: ISubscription): boolean;
    /** Removes the equal subscription. False when there was none. */
    remove(subscription: Omit<ISubscription, 'match' | 'tag'>): boolean;
    has(subscription: Omit<ISubscription, 'match' | 'tag'>): boolean;
    /** Removes every subscription the predicate picks; returns how many went. */
    removeWhere(predicate: (subscription: ISubscription) => boolean): number;
    clear(): void;
    list(): ISubscription[];
    readonly size: number;
    /** Whether a push of this payloadType and payload, sent to this scope, reaches the socket. */
    matches(scope: SubscriptionScope, payloadType: number, payload: unknown): boolean;
}

const keyOf = (subscription: Omit<ISubscription, 'match' | 'tag'>): string => {
    return `${subscription.scope ?? 'user'}|${subscription.payloadType}|${stableStringify(subscription.filter ?? {})}`;
};

const filterMatches = (filter: Record<string, unknown> | undefined, payload: unknown): boolean => {
    if (!filter) {
        return true;
    }

    const entries = Object.entries(filter);

    if (entries.length === 0) {
        return true;
    }

    if (typeof payload !== 'object' || payload === null) {
        return false;
    }

    return entries.every(([key, value]) => stableStringify((payload as Record<string, unknown>)[key]) === stableStringify(value));
};

export const createSubscriptionSet = (): ISubscriptionSet => {
    const items = new Map<string, ISubscription>();

    return {
        add(subscription) {
            const key = keyOf(subscription);

            if (items.has(key)) {
                return false;
            }

            items.set(key, {...subscription, scope: subscription.scope ?? 'user'});

            return true;
        },
        remove(subscription) {
            return items.delete(keyOf(subscription));
        },
        has(subscription) {
            return items.has(keyOf(subscription));
        },
        removeWhere(predicate) {
            let removed = 0;

            for (const [key, subscription] of items) {
                if (predicate(subscription)) {
                    items.delete(key);
                    removed += 1;
                }
            }

            return removed;
        },
        clear() {
            items.clear();
        },
        list() {
            return [...items.values()];
        },
        get size() {
            return items.size;
        },
        matches(scope, payloadType, payload) {
            for (const subscription of items.values()) {
                if (subscription.scope !== scope || subscription.payloadType !== payloadType) {
                    continue;
                }

                if (!filterMatches(subscription.filter, payload)) {
                    continue;
                }

                if (subscription.match && !subscription.match(payload)) {
                    continue;
                }

                return true;
            }

            return false;
        },
    };
};
