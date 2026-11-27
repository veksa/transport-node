import type {IRefusal} from './interfaces';

/**
 * The error codes the server itself answers with. A handler's refusals carry the product's own codes; these are
 * the ones no handler wrote.
 */
export const ErrorCode = {
    /** The frame is not a protocol request: no numeric payloadType, or a payload that is not an object. */
    InvalidRequest: 'INVALID_REQUEST',
    /** A value the server refuses before any handler sees it: a NUL character. */
    InvalidParameter: 'INVALID_PARAMETER',
    /** No handler takes the payloadType. */
    UnknownMessage: 'UNKNOWN_MESSAGE',
    /** The handler failed: a fault of ours, reported. */
    UnknownError: 'UNKNOWN_ERROR',
    /** The socket is over its frame budget. */
    RateLimited: 'RATE_LIMITED',
} as const;

export type ErrorCode = typeof ErrorCode[keyof typeof ErrorCode];

/**
 * A refusal a handler answers with, rather than a failure: thrown from anywhere below a handler, it becomes the
 * product's error frame with this code. Anything else thrown is a fault (`UNKNOWN_ERROR`, reported).
 */
export class ProtocolError extends Error implements IRefusal {
    public readonly errorCode: string;

    public readonly description?: string;

    constructor(errorCode: string, description?: string) {
        super(description ?? errorCode);

        this.name = 'ProtocolError';
        this.errorCode = errorCode;

        if (description !== undefined) {
            this.description = description;
        }
    }

    public toRefusal(): IRefusal {
        return this.description === undefined ? {errorCode: this.errorCode} : {errorCode: this.errorCode, description: this.description};
    }
}

export const isProtocolError = (error: unknown): error is ProtocolError => error instanceof ProtocolError;
