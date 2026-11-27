export type RateVerdict = 'ok' | 'limited' | 'close';

export interface ITokenBucketOptions {
    burst: number;
    refillPerSecond: number;
    strikeLimit: number;
}

/**
 * A token bucket per socket with a violation budget: `burst` frames at once, then `refillPerSecond`; a frame over
 * the budget is refused (`limited`) and `strikeLimit` refusals in a row close the socket (`close`). A client looping
 * on a bug has time to notice the refusals; a script does not. Any frame let through resets the strikes.
 */
export class TokenBucket {
    private tokens: number;

    private updatedAt: number;

    private strikes = 0;

    constructor(private readonly options: ITokenBucketOptions, now: number) {
        this.tokens = options.burst;
        this.updatedAt = now;
    }

    public take(now: number): RateVerdict {
        const elapsed = Math.max(0, now - this.updatedAt);

        this.tokens = Math.min(this.options.burst, this.tokens + (elapsed / 1000) * this.options.refillPerSecond);
        this.updatedAt = now;

        if (this.tokens >= 1) {
            this.tokens -= 1;
            this.strikes = 0;

            return 'ok';
        }

        this.strikes += 1;

        return this.strikes >= this.options.strikeLimit ? 'close' : 'limited';
    }
}
