import type {ISocketMessage} from '@veksa/transport';
import type {DisconnectReason, IRawSocket, ITransportSocket} from '../interfaces';
import {TokenBucket} from '../rateLimiter';
import {createSubscriptionSet, ISubscriptionSet} from './subscriptions';

/** What a socket needs from its server; kept narrow so the socket stays a plain record. */
export interface ISocketHost<TSession> {
    encode(message: ISocketMessage, socket: TransportSocket<TSession, any>): string | ArrayBuffer | undefined;
    bind(socket: TransportSocket<TSession, any>, session: TSession): boolean;
    unbind(socket: TransportSocket<TSession, any>): void;
    release(socket: TransportSocket<TSession, any>, reason: DisconnectReason): void;
    socketFault(socket: TransportSocket<TSession, any>, error: unknown): void;
}

/** The user and session keys a socket is indexed under. */
export interface ISocketKeys {
    user?: string;
    session?: string;
}

const OPEN = 1;

export class TransportSocket<TSession = unknown, TData extends object = Record<string, unknown>> implements ITransportSocket<TSession, TData> {
    private activeAt: number;

    private boundSession: TSession | undefined;

    private open = true;

    public readonly data: Partial<TData> = {};

    public readonly subscriptions: ISubscriptionSet = createSubscriptionSet();

    /** The socket's buckets of `frameBudgets`, by the budget's index; made on the first frame of each. */
    private readonly budgets = new Map<number, TokenBucket>();

    /** The user and session keys the server indexed this socket under. */
    private keys: ISocketKeys = {};

    constructor(
        public readonly id: string,
        public readonly address: string,
        public readonly protocol: string,
        public readonly connectedAt: number,
        public readonly raw: IRawSocket,
        public readonly bucket: TokenBucket,
        private readonly host: ISocketHost<TSession>,
    ) {
        this.activeAt = connectedAt;
    }

    public get lastActiveAt(): number {
        return this.activeAt;
    }

    public get session(): TSession | undefined {
        return this.boundSession;
    }

    public get isOpen(): boolean {
        return this.open;
    }

    /** The session key the server indexed this socket under, `undefined` while anonymous or for a session without an id. */
    public get indexedSession(): string | undefined {
        return this.keys.session;
    }

    /** Records a frame of any kind; the idle sweep reads it. */
    public touch(now: number): void {
        this.activeAt = now;
    }

    /** The bucket of the budget at this index, made with `make` on the budget's first frame. */
    public budget(index: number, make: () => TokenBucket): TokenBucket {
        let bucket = this.budgets.get(index);

        if (!bucket) {
            bucket = make();
            this.budgets.set(index, bucket);
        }

        return bucket;
    }

    /**
     * Moves the socket to another session (or none) indexed under these keys; returns the keys it was indexed under.
     * Subscriptions belong to a user: they go when the user changes.
     */
    public moveTo(next: TSession | undefined, keys: ISocketKeys): ISocketKeys {
        const was = this.keys;

        if (was.user !== keys.user) {
            this.subscriptions.clear();
        }

        this.boundSession = next;
        this.keys = keys;

        return was;
    }

    /** Marks the socket released. False when it already was: a socket is released once. */
    public markReleased(): boolean {
        if (!this.open) {
            return false;
        }

        this.open = false;

        return true;
    }

    public bind(session: TSession): boolean {
        return this.host.bind(this, session);
    }

    public unbind(): void {
        this.host.unbind(this);
    }

    public send(message: ISocketMessage): boolean {
        if (!this.isOpen) {
            return false;
        }

        const encoded = this.host.encode(message, this);

        return encoded === undefined ? false : this.sendEncoded(encoded);
    }

    /** Writes an already encoded frame. False when the socket is no longer writable. */
    public sendEncoded(encoded: string | ArrayBuffer): boolean {
        if (!this.isOpen || this.raw.readyState !== OPEN) {
            return false;
        }

        try {
            this.raw.send(encoded);

            return true;
        } catch (error) {
            this.host.socketFault(this, error);

            return false;
        }
    }

    public close(reason: DisconnectReason = 'dropped'): void {
        this.host.release(this, reason);
    }
}
