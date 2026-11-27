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

const OPEN = 1;

export class TransportSocket<TSession = unknown, TData extends object = Record<string, unknown>> implements ITransportSocket<TSession, TData> {
    public lastActiveAt: number;

    public session: TSession | undefined;

    public isOpen = true;

    public readonly data: Partial<TData> = {};

    public readonly subscriptions: ISubscriptionSet = createSubscriptionSet();

    /** The socket's buckets of `frameBudgets`, by the budget's index; made on the first frame of each. */
    public readonly budgets = new Map<number, TokenBucket>();

    /** The user and session keys the server indexed this socket under. */
    public indexedUser?: string;

    public indexedSession?: string;

    constructor(
        public readonly id: string,
        public readonly address: string,
        public readonly protocol: string,
        public readonly connectedAt: number,
        public readonly raw: IRawSocket,
        public readonly bucket: TokenBucket,
        private readonly host: ISocketHost<TSession>,
    ) {
        this.lastActiveAt = connectedAt;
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
