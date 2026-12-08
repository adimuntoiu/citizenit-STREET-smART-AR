import { describe, it, expect } from 'vitest';
import { SlidingWindowRateLimiter } from './rateLimit';

describe('SlidingWindowRateLimiter', () => {
	it('allows up to maxRequests within window and blocks excess', () => {
		const limiter = new SlidingWindowRateLimiter(3, 60_000);
		expect(limiter.check('1.2.3.4', 1000)).toEqual({
			allowed: true,
			remaining: 2,
			retryAfterSeconds: 0
		});
		expect(limiter.check('1.2.3.4', 2000).allowed).toBe(true);
		expect(limiter.check('1.2.3.4', 3000)).toEqual({
			allowed: true,
			remaining: 0,
			retryAfterSeconds: 0
		});

		const blocked = limiter.check('1.2.3.4', 4000);
		expect(blocked.allowed).toBe(false);
		expect(blocked.remaining).toBe(0);
		expect(blocked.retryAfterSeconds).toBe(57);
	});

	it('allows requests again after the sliding window expires', () => {
		const limiter = new SlidingWindowRateLimiter(2, 10_000);
		expect(limiter.check('ip-a', 0).allowed).toBe(true);
		expect(limiter.check('ip-a', 1000).allowed).toBe(true);
		expect(limiter.check('ip-a', 2000).allowed).toBe(false);
		expect(limiter.check('ip-a', 10_001).allowed).toBe(true);
	});
});
