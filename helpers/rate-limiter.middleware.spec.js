import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StatusCodes } from 'http-status-codes';

const {
    consume,
    ingressConsume,
    senderConsume,
    callbackConsume,
    fallbackConsume,
    invalidConsume,
    invalidGet,
    signUpConsume,
    resendConsume,
    networkConsume,
    signInConsume,
    directorConsume,
    directorAllConsume,
    MockRateLimiterRes,
    limiterOptions,
} = vi.hoisted(() => ({
    // Recorded at import time; `clearMocks` would wipe the calls of a vi.fn() constructor.
    limiterOptions: [],
    consume: vi.fn(),
    ingressConsume: vi.fn(),
    senderConsume: vi.fn(),
    callbackConsume: vi.fn(),
    fallbackConsume: vi.fn(),
    invalidConsume: vi.fn(),
    invalidGet: vi.fn(),
    signUpConsume: vi.fn(),
    resendConsume: vi.fn(),
    networkConsume: vi.fn(),
    signInConsume: vi.fn(),
    directorConsume: vi.fn(),
    directorAllConsume: vi.fn(),
    MockRateLimiterRes: class RateLimiterRes {
        constructor(remainingPoints, msBeforeNext) {
            this.remainingPoints = remainingPoints;
            this.msBeforeNext = msBeforeNext;
        }
    },
}));

vi.mock('rate-limiter-flexible', () => ({
    RateLimiterRedis: class {
        constructor(options) {
            const { points, keyPrefix } = options;
            limiterOptions.push(options);
            this.points = points;
            this.consume = {
                austringer: consume,
                'twilio-ingress': ingressConsume,
                'twilio-sender': senderConsume,
                'twilio-callback': callbackConsume,
                'twilio-fallback': fallbackConsume,
                'twilio-invalid': invalidConsume,
                'sign-up': signUpConsume,
                'sign-up-resend': resendConsume,
                'sign-up-network': networkConsume,
                'sign-in-network': signInConsume,
                director: directorConsume,
                'director-all': directorAllConsume,
            }[keyPrefix];
            this.get = invalidGet;
        }
    },
    RateLimiterRes: MockRateLimiterRes,
}));
vi.mock('./cache.js', () => ({
    default: { isReady: true },
}));
vi.mock('./log.js', () => ({
    default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import cache from './cache.js';
import log from './log.js';
import rateLimiterMiddleware, {
    directorRateLimiterMiddleware,
    twilioRateLimiterMiddleware,
    twilioIngressRateLimiterMiddleware,
    twilioCallbackRateLimiterMiddleware,
    twilioFallbackRateLimiterMiddleware,
    twilioPreflightMiddleware,
    rejectTwilioRequest,
    signUpRateLimiterMiddleware,
    signUpNetworkRateLimiterMiddleware,
    signInRateLimiterMiddleware,
    resendRateLimiterMiddleware,
} from './rate-limiter.middleware.js';

describe('rate limiter store', () => {
    it('keeps every bucket on the cache client, through the node-redis code path', () => {
        expect(limiterOptions.map(({ keyPrefix }) => keyPrefix)).toEqual([
            'austringer',
            'twilio-ingress',
            'twilio-sender',
            'twilio-callback',
            'twilio-fallback',
            'twilio-invalid',
            'sign-up',
            'sign-up-resend',
            'sign-up-network',
            'sign-in-network',
            'director',
            'director-all',
        ]);
        for (const options of limiterOptions) {
            expect(options).toMatchObject({ storeClient: cache, useRedisPackage: true });
        }
    });
});

describe('director limits', () => {
    const limits = prefix => limiterOptions.find(({ keyPrefix }) => keyPrefix === prefix);
    let req, res, next;

    beforeEach(() => {
        vi.clearAllMocks();
        cache.isReady = true;
        req = {
            ip: '203.0.113.7',
            session: { displayName: 'Ada', membershipType: 2, membershipId: 'm-1' },
            headers: {},
        };
        res = { set: vi.fn(), status: vi.fn().mockReturnThis(), end: vi.fn() };
        next = vi.fn();
        directorConsume.mockResolvedValue({ remainingPoints: 4, msBeforeNext: 60_000 });
        directorAllConsume.mockResolvedValue({ remainingPoints: 59, msBeforeNext: 3_600_000 });
    });

    it('allows 5 queries a minute per account and 60 an hour in all', () => {
        expect(limits('director')).toMatchObject({ points: 5, duration: 60 });
        expect(limits('director-all')).toMatchObject({ points: 60, duration: 60 * 60 });
    });

    it('charges the account, then the service, and lets the query through', async () => {
        await directorRateLimiterMiddleware(req, res, next);

        expect(directorConsume).toHaveBeenCalledExactlyOnceWith('2:Ada', 1);
        expect(directorAllConsume).toHaveBeenCalledExactlyOnceWith('all', 1);
        expect(directorConsume.mock.invocationCallOrder[0]).toBeLessThan(
            directorAllConsume.mock.invocationCallOrder[0],
        );
        expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ 'X-RateLimit-Limit': 5 }));
        expect(next).toHaveBeenCalledOnce();
    });

    /** The headers describe the account's own limit, whichever refused. */
    it.each([
        ['account', () => directorConsume, 0],
        ['service', () => directorAllConsume, 4],
    ])(
        "answers 429 with Retry-After once the %s's limit is spent",
        async (_, limiter, remaining) => {
            limiter().mockRejectedValueOnce(new MockRateLimiterRes(0, 42_000));

            await directorRateLimiterMiddleware(req, res, next);

            expect(res.set).toHaveBeenCalledWith('Retry-After', '42');
            expect(res.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    'X-RateLimit-Limit': 5,
                    'X-RateLimit-Remaining': remaining,
                }),
            );
            expect(res.status).toHaveBeenCalledWith(StatusCodes.TOO_MANY_REQUESTS);
            expect(next).not.toHaveBeenCalled();
        },
    );

    it("doesn't spend the service's share on an account over its own", async () => {
        directorConsume.mockRejectedValueOnce(new MockRateLimiterRes(0, 1_000));

        await directorRateLimiterMiddleware(req, res, next);

        expect(directorAllConsume).not.toHaveBeenCalled();
    });

    /** Unlike the general bucket: nothing depends on /director yet. */
    it('fails closed with 503 when Redis is not ready', async () => {
        cache.isReady = false;

        await directorRateLimiterMiddleware(req, res, next);

        expect(res.status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
        expect(res.set).toHaveBeenCalledWith('Retry-After', '30');
        expect(directorConsume).not.toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
    });

    it('fails closed with 503 when Redis rejects a command', async () => {
        const err = new Error('READONLY');

        directorConsume.mockRejectedValueOnce(err);

        await directorRateLimiterMiddleware(req, res, next);

        expect(res.status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
        expect(log.error).toHaveBeenCalledWith({ err }, expect.any(String));
        expect(next).not.toHaveBeenCalled();
    });
});

describe('verification limits', () => {
    const limits = prefix => limiterOptions.find(({ keyPrefix }) => keyPrefix === prefix);
    let req, res, next;

    beforeEach(() => {
        vi.clearAllMocks();
        cache.isReady = true;
        req = {
            ip: '127.0.0.1',
            session: { displayName: 'Ada', membershipType: 2, membershipId: 'm-1' },
            body: {},
            headers: {},
        };
        res = { set: vi.fn(), status: vi.fn().mockReturnThis(), end: vi.fn() };
        next = vi.fn();
    });

    it('allows 5 sign-ups an hour and 3 resends per channel per 15 minutes', () => {
        expect(limits('sign-up')).toMatchObject({ points: 5, duration: 60 * 60 });
        expect(limits('sign-up-resend')).toMatchObject({ points: 3, duration: 15 * 60 });
    });

    it('allows 20 sign-ups and resends together an hour from one network', () => {
        expect(limits('sign-up-network')).toMatchObject({ points: 20, duration: 60 * 60 });
    });

    it('charges sign-ups from different accounts to their shared address', async () => {
        networkConsume.mockResolvedValue({ remainingPoints: 19, msBeforeNext: 1000 });

        for (const displayName of ['Ada', 'Grace']) {
            await signUpNetworkRateLimiterMiddleware(
                { ...req, ip: '203.0.113.7:51234', session: { displayName, membershipType: 2 } },
                res,
                next,
            );
        }

        expect(networkConsume.mock.calls).toEqual([
            ['203.0.113.7', 1],
            ['203.0.113.7', 1],
        ]);
        expect(next).toHaveBeenCalledTimes(2);
    });

    it('charges every address in an IPv6 /64 to one bucket', async () => {
        networkConsume.mockResolvedValue({ remainingPoints: 19, msBeforeNext: 1000 });

        for (const ip of ['2001:db8:0:1::1', '2001:db8:0:1::2']) {
            await signUpNetworkRateLimiterMiddleware({ ...req, ip }, res, next);
        }

        expect(networkConsume.mock.calls).toEqual([
            ['2001:db8:0:1::/64', 1],
            ['2001:db8:0:1::/64', 1],
        ]);
    });

    it('allows 60 sign-ins started per 10 minutes from one network', async () => {
        expect(limits('sign-in-network')).toMatchObject({ points: 60, duration: 10 * 60 });
        signInConsume.mockResolvedValue({ remainingPoints: 59, msBeforeNext: 1000 });

        for (const ip of ['203.0.113.7:51234', '2001:db8:0:1::1', '2001:db8:0:1::2']) {
            await signInRateLimiterMiddleware({ ...req, ip, session: {} }, res, next);
        }

        expect(signInConsume.mock.calls).toEqual([
            ['203.0.113.7', 1],
            ['2001:db8:0:1::/64', 1],
            ['2001:db8:0:1::/64', 1],
        ]);
        expect(next).toHaveBeenCalledTimes(3);
    });

    it("answers 429 with Retry-After once the network's hour is spent", async () => {
        networkConsume.mockRejectedValueOnce(new MockRateLimiterRes(0, 1_200_000));

        await signUpNetworkRateLimiterMiddleware(req, res, next);

        expect(res.set).toHaveBeenCalledWith('Retry-After', '1200');
        expect(res.status).toHaveBeenCalledWith(StatusCodes.TOO_MANY_REQUESTS);
        expect(next).not.toHaveBeenCalled();
    });

    /**
     * Unlike the general bucket: each of these is in front of a billed send,
     * and failing open would switch the limit off for the whole outage.
     */
    describe.each([
        ['sign-up', () => signUpRateLimiterMiddleware, () => signUpConsume],
        ['resend', () => resendRateLimiterMiddleware, () => resendConsume],
        ['network', () => signUpNetworkRateLimiterMiddleware, () => networkConsume],
        ['sign-in', () => signInRateLimiterMiddleware, () => signInConsume],
    ])('the %s limit', (_, middleware, consumer) => {
        beforeEach(() => {
            req.body.channel = 'phone';
        });

        it('fails closed with 503 and Retry-After when Redis is not ready', async () => {
            cache.isReady = false;

            await middleware()(req, res, next);

            expect(res.status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
            expect(res.set).toHaveBeenCalledWith('Retry-After', '30');
            expect(consumer()).not.toHaveBeenCalled();
            expect(next).not.toHaveBeenCalled();
        });

        it('fails closed with 503 when Redis rejects the command, logging it', async () => {
            const err = new Error('READONLY');

            consumer().mockRejectedValueOnce(err);

            await middleware()(req, res, next);

            expect(res.status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
            expect(log.error).toHaveBeenCalledWith(
                expect.objectContaining({ err }),
                expect.stringContaining('refusing'),
            );
            expect(next).not.toHaveBeenCalled();
        });

        it('still answers 429 with Retry-After at its limit', async () => {
            consumer().mockRejectedValueOnce(new MockRateLimiterRes(0, 90_000));

            await middleware()(req, res, next);

            expect(res.status).toHaveBeenCalledWith(StatusCodes.TOO_MANY_REQUESTS);
            expect(res.set).toHaveBeenCalledWith('Retry-After', '90');
            expect(next).not.toHaveBeenCalled();
        });
    });

    it('charges a sign-up to the session account', async () => {
        signUpConsume.mockResolvedValueOnce({ remainingPoints: 4, msBeforeNext: 1000 });

        await signUpRateLimiterMiddleware(req, res, next);

        expect(signUpConsume).toHaveBeenCalledExactlyOnceWith('2:Ada', 1);
        expect(next).toHaveBeenCalledExactlyOnceWith();
    });

    it('charges a resend to the session membership and channel', async () => {
        req.body.channel = 'phone';
        resendConsume.mockResolvedValueOnce({ remainingPoints: 2, msBeforeNext: 1000 });

        await resendRateLimiterMiddleware(req, res, next);

        expect(resendConsume).toHaveBeenCalledExactlyOnceWith('2:Ada:phone', 1);
        expect(next).toHaveBeenCalledExactlyOnceWith();
    });

    it('keeps two accounts without a Bungie membership in separate buckets', async () => {
        /**
         * Older records leave `membershipId` undefined; keyed on it, every
         * such account shared one bucket.
         */
        signUpConsume.mockResolvedValue({ remainingPoints: 4, msBeforeNext: 1000 });

        for (const displayName of ['Ada', 'Grace']) {
            await signUpRateLimiterMiddleware(
                { ...req, session: { displayName, membershipType: 2 } },
                res,
                next,
            );
        }

        expect(signUpConsume.mock.calls.map(([key]) => key)).toEqual(['2:Ada', '2:Grace']);
    });

    it('answers 429 with Retry-After once resends run out', async () => {
        req.body.channel = 'email';
        resendConsume.mockRejectedValueOnce(new MockRateLimiterRes(0, 61_000));

        await resendRateLimiterMiddleware(req, res, next);

        expect(res.set).toHaveBeenCalledWith('Retry-After', '61');
        expect(res.status).toHaveBeenCalledWith(StatusCodes.TOO_MANY_REQUESTS);
        expect(next).not.toHaveBeenCalled();
    });
});

describe('rateLimiterMiddleware', () => {
    let req, res, next;

    beforeEach(() => {
        vi.clearAllMocks();
        cache.isReady = true;
        req = { ip: '127.0.0.1', session: {}, headers: {} };
        invalidGet.mockReset().mockResolvedValue(null);
        invalidConsume.mockReset().mockResolvedValue({ remainingPoints: 9, msBeforeNext: 1000 });
        res = {
            set: vi.fn(),
            removeHeader: vi.fn(),
            status: vi.fn().mockReturnThis(),
            end: vi.fn(),
        };
        next = vi.fn();
    });

    it.each([
        ['POST', '/users'],
        ['GET', '/destiny2'],
    ])('keeps the global IP limit for %s %s', async (method, path) => {
        Object.assign(req, { method, path });
        consume.mockResolvedValue({ remainingPoints: 90, msBeforeNext: 1000 });

        await rateLimiterMiddleware(req, res, next);

        expect(consume).toHaveBeenCalledExactlyOnceWith(req.ip, 10);
    });

    /**
     * Azure forwards the client as `ip:port`, so keying on the raw `req.ip`
     * gave every connection its own bucket.
     */
    it('keys an anonymous client by address, not by connection', async () => {
        consume.mockResolvedValue({ remainingPoints: 90, msBeforeNext: 1000 });

        for (const port of [60926, 32774]) {
            req.ip = `207.175.165.55:${port}`;
            await rateLimiterMiddleware(req, res, next);
        }

        expect(consume.mock.calls).toEqual([
            ['207.175.165.55', 10],
            ['207.175.165.55', 10],
        ]);
    });

    it('charges every address in an IPv6 /64 to one bucket', async () => {
        consume.mockResolvedValue({ remainingPoints: 90, msBeforeNext: 1000 });

        for (const ip of ['2001:db8:0:1::1', '2001:db8:0:1::2']) {
            await rateLimiterMiddleware({ ...req, ip }, res, next);
        }

        expect(consume.mock.calls).toEqual([
            ['2001:db8:0:1::/64', 10],
            ['2001:db8:0:1::/64', 10],
        ]);
    });

    it('counts failed signatures against the address, not the connection', async () => {
        req.ip = '207.175.165.55:60926';
        invalidGet.mockResolvedValueOnce({
            consumedPoints: 10,
            remainingPoints: 0,
            msBeforeNext: 500,
        });
        req.headers['x-twilio-signature'] = `${'A'.repeat(27)}=`;

        await twilioPreflightMiddleware(req, res, next);
        req.headers['x-twilio-signature'] = undefined;
        await twilioPreflightMiddleware(req, res, next);

        expect(invalidGet).toHaveBeenCalledWith('207.175.165.55');
        expect(invalidConsume).toHaveBeenCalledExactlyOnceWith('207.175.165.55', 1);
    });

    it.each([undefined, '', '   ', ['signature']])(
        'rejects a missing or empty signature %j without parsing a body',
        async signature => {
            req.headers['x-twilio-signature'] = signature;

            await twilioPreflightMiddleware(req, res, next);

            expect(invalidConsume).toHaveBeenCalledExactlyOnceWith(req.ip, 1);
            expect(res.status).toHaveBeenCalledWith(StatusCodes.FORBIDDEN);
            expect(next).not.toHaveBeenCalled();
        },
    );

    it('blocks repeat invalid signatures before body parsing', async () => {
        req.headers['x-twilio-signature'] = `${'A'.repeat(27)}=`;
        invalidGet.mockResolvedValueOnce({
            consumedPoints: 10,
            remainingPoints: 0,
            msBeforeNext: 500,
        });

        await twilioPreflightMiddleware(req, res, next);

        expect(invalidGet).toHaveBeenCalledExactlyOnceWith(req.ip);
        expect(res.status).toHaveBeenCalledWith(StatusCodes.FORBIDDEN);
        expect(res.set).not.toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
        expect(invalidConsume).not.toHaveBeenCalled();
    });

    it.each(['invalid', 'future/signature+format', `${'A'.repeat(27)}=`])(
        'defers a non-empty signature %s to SDK verification without charging the failure budget',
        async signature => {
            req.headers['x-twilio-signature'] = signature;

            await twilioPreflightMiddleware(req, res, next);

            expect(next).toHaveBeenCalledExactlyOnceWith();
            expect(invalidConsume).not.toHaveBeenCalled();
        },
    );

    it('fails open for Redis errors but still rejects failed signature verification', async () => {
        req.headers['x-twilio-signature'] = `${'A'.repeat(27)}=`;
        invalidGet.mockRejectedValueOnce(new Error('Redis unavailable'));
        invalidConsume.mockRejectedValueOnce(new Error('Redis unavailable'));

        await twilioPreflightMiddleware(req, res, next);
        expect(next).toHaveBeenCalledExactlyOnceWith();

        await rejectTwilioRequest(req, res);
        expect(res.status).toHaveBeenCalledWith(StatusCodes.FORBIDDEN);
    });

    it.each(['under limit', 'over limit', 'backend failure', 'disconnected'])(
        'keeps authentication failures private and forbidden when %s',
        async state => {
            if (state === 'over limit')
                invalidConsume.mockRejectedValueOnce(new MockRateLimiterRes(0, 1000));
            if (state === 'backend failure')
                invalidConsume.mockRejectedValueOnce(new Error('Redis unavailable'));
            if (state === 'disconnected') cache.isReady = false;

            await rejectTwilioRequest(req, res);

            if (state === 'disconnected') {
                expect(invalidConsume).not.toHaveBeenCalled();
            } else {
                expect(invalidConsume).toHaveBeenCalledExactlyOnceWith(req.ip, 1);
            }
            expect(res.status).toHaveBeenCalledExactlyOnceWith(StatusCodes.FORBIDDEN);
            expect(res.set).not.toHaveBeenCalled();
            for (const header of [
                'X-RateLimit-Limit',
                'X-RateLimit-Remaining',
                'X-RateLimit-Reset',
                'Retry-After',
            ]) {
                expect(res.removeHeader).toHaveBeenCalledWith(header);
            }
            expect(ingressConsume).not.toHaveBeenCalled();
            expect(consume).not.toHaveBeenCalled();
        },
    );

    it('isolates fallback capacity from inbound and callback traffic', async () => {
        fallbackConsume.mockResolvedValueOnce({ remainingPoints: 999, msBeforeNext: 1000 });

        await twilioFallbackRateLimiterMiddleware(req, res, next);

        expect(fallbackConsume).toHaveBeenCalledExactlyOnceWith(req.ip, 1);
        expect(ingressConsume).not.toHaveBeenCalled();
        expect(callbackConsume).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledExactlyOnceWith();
    });

    it('preserves the registered browser membership bucket', async () => {
        req.session = { membershipId: 'member-id', dateRegistered: '2026-09-19' };
        consume.mockResolvedValue({ remainingPoints: 99, msBeforeNext: 1000 });

        await rateLimiterMiddleware(req, res, next);

        expect(consume).toHaveBeenCalledExactlyOnceWith('member-id', 1);
    });

    it('isolates signed senders sharing an IP and reuses a repeat sender bucket', async () => {
        senderConsume.mockResolvedValue({ remainingPoints: 19, msBeforeNext: 60000 });
        req.session = { membershipId: 'browser-member' };

        for (const sender of ['+15005550006', '+15005550007', '+15005550006']) {
            req.body = { From: sender };
            await twilioRateLimiterMiddleware(req, res, next);
        }

        expect(senderConsume.mock.calls).toEqual([
            ['+15005550006', 1],
            ['+15005550007', 1],
            ['+15005550006', 1],
        ]);
        expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ 'X-RateLimit-Limit': 20 }));
        expect(consume).not.toHaveBeenCalled();
        expect(req.session).toEqual({ membershipId: 'browser-member' });
    });

    it('uses a separate ingress IP budget independent of sender and browser identity', async () => {
        ingressConsume.mockResolvedValue({ remainingPoints: 999, msBeforeNext: 1000 });
        req.session = { membershipId: 'browser-member', dateRegistered: '2026-09-19' };
        req.body = { From: 'untrusted-sender' };

        await twilioIngressRateLimiterMiddleware(req, res, next);

        expect(ingressConsume).toHaveBeenCalledExactlyOnceWith(req.ip, 1);
        expect(senderConsume).not.toHaveBeenCalled();
        expect(consume).not.toHaveBeenCalled();
        expect(res.set).toHaveBeenCalledWith(
            expect.objectContaining({ 'X-RateLimit-Limit': 1000 }),
        );
    });

    it('delegates an exhausted sender quota to its webhook response policy', async () => {
        senderConsume.mockRejectedValueOnce(new MockRateLimiterRes(0, 59001));
        req.body = { From: '+15005550006' };
        const onLimit = vi.fn();

        await twilioRateLimiterMiddleware(req, res, next, onLimit);

        expect(onLimit).toHaveBeenCalledExactlyOnceWith();
        expect(res.status).not.toHaveBeenCalled();
        expect(res.set).not.toHaveBeenCalledWith('Retry-After', expect.anything());
        expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ 'X-RateLimit-Limit': 20 }));
        expect(next).not.toHaveBeenCalled();
    });

    it('uses an independent callback budget for the same ingress IP', async () => {
        callbackConsume.mockResolvedValueOnce({ remainingPoints: 999, msBeforeNext: 1000 });

        await twilioCallbackRateLimiterMiddleware(req, res, next);

        expect(callbackConsume).toHaveBeenCalledExactlyOnceWith(req.ip, 1);
        expect(ingressConsume).not.toHaveBeenCalled();
        expect(senderConsume).not.toHaveBeenCalled();
        expect(consume).not.toHaveBeenCalled();
        expect(next).toHaveBeenCalledExactlyOnceWith();
    });

    it('rejects exhausted callback capacity without acknowledging the event', async () => {
        callbackConsume.mockRejectedValueOnce(new MockRateLimiterRes(0, 1000));

        await twilioCallbackRateLimiterMiddleware(req, res, next);

        expect(res.status).toHaveBeenCalledWith(StatusCodes.TOO_MANY_REQUESTS);
        expect(res.set).toHaveBeenCalledWith('Retry-After', '1');
        expect(next).not.toHaveBeenCalled();
    });

    it('should call next and set rate-limit headers when under the limit', async () => {
        consume.mockResolvedValue({ remainingPoints: 99, msBeforeNext: 1000 });

        rateLimiterMiddleware(req, res, next);
        await new Promise(resolve => setImmediate(resolve));

        expect(res.set).toHaveBeenCalledWith(
            expect.objectContaining({ 'X-RateLimit-Remaining': 99 }),
        );
        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
    });

    it('should respond 429 when the limit is exceeded and Redis is ready', async () => {
        consume.mockRejectedValue(new MockRateLimiterRes(0, 1000));
        cache.isReady = true;

        rateLimiterMiddleware(req, res, next);
        await new Promise(resolve => setImmediate(resolve));

        expect(res.status).toHaveBeenCalledWith(StatusCodes.TOO_MANY_REQUESTS);
        expect(res.end).toHaveBeenCalled();
        expect(next).not.toHaveBeenCalled();
    });

    it('should fail open and call next when Redis is not ready', async () => {
        consume.mockRejectedValue(new MockRateLimiterRes(0, 1000));
        cache.isReady = false;

        rateLimiterMiddleware(req, res, next);
        await new Promise(resolve => setImmediate(resolve));

        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
        expect(consume).not.toHaveBeenCalled();
    });

    it('does not queue a preflight Redis read while disconnected', async () => {
        cache.isReady = false;
        req.headers['x-twilio-signature'] = `${'A'.repeat(27)}=`;

        await twilioPreflightMiddleware(req, res, next);

        expect(next).toHaveBeenCalledExactlyOnceWith();
        expect(invalidGet).not.toHaveBeenCalled();
        expect(invalidConsume).not.toHaveBeenCalled();
    });

    it('should fail open and call next when the backend rejects with a plain Error while Redis is ready', async () => {
        consume.mockRejectedValue(new Error('connection lost'));
        cache.isReady = true;

        rateLimiterMiddleware(req, res, next);
        await new Promise(resolve => setImmediate(resolve));

        expect(next).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
        expect(res.set).not.toHaveBeenCalled();
    });
});
