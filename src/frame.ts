import type {ISocketMessage, ITransportCodec} from '@veksa/transport';
import type {IRefusal} from './interfaces';

/** The product's error frame for a request. `description` is left out when there is none. */
export const errorFrame = (errorPayloadType: number, refusal: IRefusal, clientMsgId: string): ISocketMessage<IRefusal> => ({
    payloadType: errorPayloadType,
    payload: refusal.description === undefined ? {errorCode: refusal.errorCode} : {errorCode: refusal.errorCode, description: refusal.description},
    clientMsgId,
});

/** The `errorCode` of a frame when it is the error frame. */
export const errorCodeOf = (errorPayloadType: number, message: ISocketMessage): string | undefined => {
    if (message.payloadType !== errorPayloadType) {
        return undefined;
    }

    const code = (message.payload as {errorCode?: unknown} | undefined)?.errorCode;

    return typeof code === 'string' ? code : undefined;
};

export const nulDescription = 'The request carries a NUL character (\\u0000), which cannot be stored.';

/**
 * Whether a value carries a NUL character anywhere, in a string or a key. Walked rather than serialised: in JSON a
 * NUL and the text `\u0000` written out read alike. Text stores such as Postgres keep no NUL, so a request with one
 * would fail deep in a query instead of being refused at the door.
 */
export const carriesNul = (value: unknown): boolean => {
    // An explicit stack, not recursion: a payload nested deeper than the call stack is still a valid JSON frame.
    const pending: unknown[] = [value];

    while (pending.length > 0) {
        const item = pending.pop();

        if (typeof item === 'string') {
            if (item.includes('\u0000')) {
                return true;
            }
        } else if (Array.isArray(item)) {
            for (const entry of item) {
                pending.push(entry);
            }
        } else if (item !== null && typeof item === 'object' && !ArrayBuffer.isView(item)) {
            for (const [key, entry] of Object.entries(item)) {
                if (key.includes('\u0000')) {
                    return true;
                }

                pending.push(entry);
            }
        }
    }

    return false;
};

/** A plain object payload: not `null`, not an array, not a primitive. */
export const isPayloadObject = (payload: unknown): payload is object => {
    return typeof payload === 'object' && payload !== null && !Array.isArray(payload);
};

/**
 * JSON with object keys sorted, so two objects with the same content give the same text whatever order their keys
 * were written in. Used to compare subscription filters.
 */
export const stableStringify = (value: unknown): string | undefined => {
    if (value === undefined) {
        return undefined;
    }

    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }

    if (Array.isArray(value)) {
        return `[${value.map(item => stableStringify(item) ?? 'null').join(',')}]`;
    }

    const entries = Object.keys(value as object)
        .sort()
        .filter(key => (value as Record<string, unknown>)[key] !== undefined)
        .map(key => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);

    return `{${entries.join(',')}}`;
};

/**
 * The default codec: a message as JSON text. The same wire as `createJsonCodec()` of `@veksa/transport` without its
 * binary keys, kept here so the server loads none of the client's runtime (RxJS, an ESM-only `uuid`).
 */
export const createJsonFrameCodec = (): ITransportCodec<ISocketMessage> => ({
    encode: message => JSON.stringify(message),
    decode: data => JSON.parse(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8')) as ISocketMessage,
});
