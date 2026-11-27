import type {Id} from '../interfaces';

/** Which sockets an operation reaches, on every instance. */
export type ITarget =
    | {kind: 'socket'; socketId: string}
    | {kind: 'user'; userId: Id; sessionIds?: readonly Id[]; exceptSessionIds?: readonly Id[]}
    | {kind: 'session'; sessionId: Id}
    | {kind: 'all'}
    | {kind: 'anonymous'};

/** One socket by its id, wherever it is connected. */
export const toSocket = (socketId: string): ITarget => ({kind: 'socket', socketId});

/** Every socket bound to the user, or only to some of their sessions, or all but some. */
export const toUser = (
    userId: Id,
    options: {sessionIds?: readonly Id[]; exceptSessionIds?: readonly Id[]} = {},
): ITarget => ({kind: 'user', userId, ...options});

/** Every socket bound to the session. */
export const toSession = (sessionId: Id): ITarget => ({kind: 'session', sessionId});

/** Every socket, bound or not. */
export const toAll = (): ITarget => ({kind: 'all'});

/** Every socket no session is bound to. */
export const toAnonymous = (): ITarget => ({kind: 'anonymous'});
