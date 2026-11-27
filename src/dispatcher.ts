import type {ISocketMessage} from '@veksa/transport';
import {ErrorCode, ProtocolError} from './errors';
import type {IFrameHandler, IRequestContext} from './interfaces';

/** A block of payloadTypes one handler answers, `from` and `to` included. */
export interface IRoute<TSession = unknown, TData extends object = Record<string, unknown>> {
    from: number;
    to: number;
    handle: IFrameHandler<TSession, TData>;
    /** A name for logs and errors. */
    name?: string;
}

export interface IDispatcherOptions<TSession = unknown, TData extends object = Record<string, unknown>> {
    /** Handlers of single payloadTypes; checked before the ranges. */
    handlers?: Record<number, IFrameHandler<TSession, TData>>;
    /** Handlers of payloadType ranges; ranges must not overlap. */
    routes?: readonly IRoute<TSession, TData>[];
}

export interface IDispatcher<TSession = unknown, TData extends object = Record<string, unknown>> extends IFrameHandler<TSession, TData> {
    /** Whether some handler takes the payloadType. */
    has(payloadType: number): boolean;
}

/**
 * Routes a request by its payloadType to the handler of that type or of its range. A payloadType nobody takes is
 * refused with `UNKNOWN_MESSAGE`. Overlapping ranges are a mistake in the product's table and fail at creation.
 */
export const createDispatcher = <TSession = unknown, TData extends object = Record<string, unknown>>(
    options: IDispatcherOptions<TSession, TData>,
): IDispatcher<TSession, TData> => {
    const handlers = new Map<number, IFrameHandler<TSession, TData>>(
        Object.entries(options.handlers ?? {}).map(([payloadType, handle]) => [Number(payloadType), handle]),
    );
    const routes = [...(options.routes ?? [])].sort((left, right) => left.from - right.from);

    for (const [index, route] of routes.entries()) {
        if (!Number.isInteger(route.from) || !Number.isInteger(route.to) || route.from > route.to) {
            throw new Error(`Route ${route.name ?? index}: [${route.from}, ${route.to}] is not a range of payloadTypes`);
        }

        const previous = routes[index - 1];

        if (previous && route.from <= previous.to) {
            throw new Error(`Routes ${previous.name ?? `[${previous.from}, ${previous.to}]`} and ${route.name ?? `[${route.from}, ${route.to}]`} overlap`);
        }
    }

    const find = (payloadType: number): IFrameHandler<TSession, TData> | undefined => {
        const exact = handlers.get(payloadType);

        if (exact) {
            return exact;
        }

        return routes.find(route => payloadType >= route.from && payloadType <= route.to)?.handle;
    };

    const dispatch = (message: ISocketMessage, context: IRequestContext<TSession, TData>) => {
        const handle = find(message.payloadType);

        if (!handle) {
            throw new ProtocolError(ErrorCode.UnknownMessage, `Unknown message: ${message.payloadType}`);
        }

        return handle(message, context);
    };

    return Object.assign(dispatch, {has: (payloadType: number) => find(payloadType) !== undefined});
};
