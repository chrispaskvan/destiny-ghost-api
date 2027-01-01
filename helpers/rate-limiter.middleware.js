import { StatusCodes } from 'http-status-codes';
import { RateLimiterRedis, RateLimiterRes } from 'rate-limiter-flexible';
import client from './cache.js';
import clientIp, { clientNetwork } from './client-ip.js';
import log from './log.js';

// rate-limiter-flexible picks its node-redis code path by the client's class name (`Commander`),
// which node-redis v6 no longer uses. Without `useRedisPackage` every consume throws, and
// consumePoints below fails open on that error, so no limit is ever enforced.
const store = { storeClient: client, useRedisPackage: true };
const options = {
    ...store,
    keyPrefix: 'austringer',
    points: 100, // 100 requests
    duration: 1, // per 1 second
};
const rateLimiter = new RateLimiterRedis(options);
const twilioIngressLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'twilio-ingress',
    points: 1000,
    duration: 1,
});
const twilioSenderLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'twilio-sender',
    points: 20,
    duration: 60,
});
const twilioCallbackLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'twilio-callback',
    points: 1000,
    duration: 1,
});
const twilioFallbackLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'twilio-fallback',
    points: 1000,
    duration: 1,
});
const twilioInvalidLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'twilio-invalid',
    points: 10,
    duration: 1,
});
/**
 * Each sign-up and resend sends a billed SMS and/or email, and the global
 * bucket alone let a session send about ten a second (#571).
 */
const signUpLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'sign-up',
    points: 5,
    duration: 60 * 60,
});
const resendLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'sign-up-resend',
    points: 3,
    duration: 15 * 60,
});
/**
 * Sign-ups and resends from one network, whichever accounts send them. The
 * per-account limits alone let a sender multiply its share by the Bungie
 * accounts it can make; this one bucket, shared by both endpoints, doesn't
 * grow with them. Roomy enough for a household or a campus behind one
 * address.
 */
const signUpNetworkLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'sign-up-network',
    points: 20,
    duration: 60 * 60,
});
/**
 * Each sign-in started without a cookie stores a new session in Redis, and
 * the general bucket alone let one client start ten a second. Roomy, because
 * the web app starts one on every page a signed-out visitor loads, not only
 * when they choose to sign in.
 */
const signInNetworkLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'sign-in-network',
    points: 60,
    duration: 10 * 60,
});
/**
 * `/director` is a demonstration of GraphQL, not yet for general use, and
 * each search it runs is a Bungie search plus a statistics lookup for every
 * player found: enough of them and Bungie throttles the API key everything
 * else depends on. Held far below the general bucket, per account and for
 * the service as a whole, so many accounts can't add up to that either.
 */
const directorLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'director',
    points: 5,
    duration: 60,
});
const directorServiceLimiter = new RateLimiterRedis({
    ...store,
    keyPrefix: 'director-all',
    points: 60,
    duration: 60 * 60,
});
/**
 * @param {import('rate-limiter-flexible').RateLimiterRes} rateLimiterRes
 * @param {import('express').Response} res
 * @param {number} limit
 */
function setRateLimitHeaders(rateLimiterRes, res, limit) {
    const headers = {
        'X-RateLimit-Limit': limit,
        'X-RateLimit-Remaining': rateLimiterRes.remainingPoints,
        'X-RateLimit-Reset': Math.ceil(
            Temporal.Now.instant().add({ milliseconds: rateLimiterRes.msBeforeNext })
                .epochMilliseconds / 1000,
        ),
    };

    res.set(headers);
}

/**
 * @param {RateLimiterRedis} limiter
 * @param {string} key
 * @param {number} pointsToConsume
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 * @param {() => void} [onLimit]
 */
const consumePoints = (limiter, key, pointsToConsume, res, next, onLimit) => {
    if (!client.isReady) {
        next();
        return Promise.resolve();
    }

    return limiter
        .consume(key, pointsToConsume)
        .then(rateLimiterRes => {
            setRateLimitHeaders(rateLimiterRes, res, limiter.points);
            next();
        })
        .catch(rejection => {
            // `consume()` rejects with a `RateLimiterRes` when the limit is
            // actually exceeded, but can also reject with a plain `Error`
            // when the underlying Redis command itself fails (independent
            // of `client.isReady`, which only reflects connection-handshake
            // state, not per-command success). Only a genuine
            // `RateLimiterRes` rejection should ever produce a 429; any
            // other rejection - including a not-ready client - fails open.
            //
            // Separately: node-redis' client has no `.status` property
            // (that's an ioredis-only API) - checking it always read
            // `undefined`, so the rate limiter never actually enforced a
            // 429; every rejection fell through to `next()`. `isReady` is
            // node-redis' real connection-state flag.
            if (rejection instanceof RateLimiterRes && client.isReady) {
                setRateLimitHeaders(rejection, res, limiter.points);
                if (onLimit) {
                    onLimit();
                    return;
                }
                res.set('Retry-After', String(Math.ceil(rejection.msBeforeNext / 1000)));
                res.status(StatusCodes.TOO_MANY_REQUESTS).end();
            } else {
                next();
            }
        });
};

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const rateLimiterMiddleware = (req, res, next) => {
    const { membershipId, dateRegistered } =
        /** @type {import('../users/user.routes.js').AppSessionData} */ (
            /** @type {unknown} */ (req.session)
        ) ?? {};

    /**
     * Twilio traffic never reaches this bucket: `/twilio` mounts ahead of it
     * in loaders/routes.js and terminates in the router's own 404, so inbound
     * webhooks are charged to the dedicated ingress, callback and fallback
     * budgets instead. The point discount this bucket carried for them is
     * gone with it.
     */
    return consumePoints(
        rateLimiter,
        /** @type {string} */ (membershipId || clientNetwork(req)),
        dateRegistered ? 1 : 10,
        res,
        next,
    );
};

/**
 * Rate limit a sender only after Twilio signature and payload validation.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 * @param {() => void} onLimit
 */
const twilioRateLimiterMiddleware = (req, res, next, onLimit) =>
    consumePoints(twilioSenderLimiter, req.body.From, 1, res, next, onLimit);

/**
 * Protect inbound and unmatched Twilio requests.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const twilioIngressRateLimiterMiddleware = (req, res, next) =>
    consumePoints(twilioIngressLimiter, clientIp(req), 1, res, next);

/**
 * Protect delivery callbacks independently of inbound message capacity.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const twilioCallbackRateLimiterMiddleware = (req, res, next) =>
    consumePoints(twilioCallbackLimiter, clientIp(req), 1, res, next);

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const twilioFallbackRateLimiterMiddleware = (req, res, next) =>
    consumePoints(twilioFallbackLimiter, clientIp(req), 1, res, next);

/**
 * @param {import('express').Response} res
 */
const forbiddenTwilioResponse = res => {
    for (const header of [
        'X-RateLimit-Limit',
        'X-RateLimit-Remaining',
        'X-RateLimit-Reset',
        'Retry-After',
    ]) {
        res.removeHeader(header);
    }
    return res.status(StatusCodes.FORBIDDEN).end();
};

/**
 * Record failed verification without charging legitimate webhook traffic.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 */
const rejectTwilioRequest = async (req, res) => {
    if (client.isReady) {
        await twilioInvalidLimiter.consume(clientIp(req), 1).catch(() => undefined);
    }
    return forbiddenTwilioResponse(res);
};

/**
 * Reject repeat failed verification and missing signatures before parsing bodies.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const twilioPreflightMiddleware = async (req, res, next) => {
    const signature = req.headers['x-twilio-signature'];

    if (typeof signature !== 'string' || !signature.trim()) {
        return rejectTwilioRequest(req, res);
    }

    if (!client.isReady) {
        return next();
    }

    let result;
    try {
        result = await twilioInvalidLimiter.get(clientIp(req));
    } catch {
        return next();
    }

    if (result && result.consumedPoints >= twilioInvalidLimiter.points && client.isReady) {
        return forbiddenTwilioResponse(res);
    }

    return next();
};

/**
 * The account a per-account limit charges: the session's `membershipType`
 * and `displayName`, which `authenticateUser` requires. Not `membershipId`,
 * which older records without Bungie data leave undefined, so they would all
 * share one bucket.
 * @param {import('express').Request} req
 * @returns {string}
 */
const accountKey = req => {
    const { displayName, membershipType } =
        /** @type {import('../users/user.routes.js').AppSessionData} */ (
            /** @type {unknown} */ (req.session)
        );

    return `${membershipType}:${displayName}`;
};

/**
 * How long a request refused for want of Redis is asked to wait.
 */
const UNCHECKED_RETRY_SECONDS = 30;

/**
 * Refuse a request whose limit couldn't be checked: 503, to retry shortly.
 * @param {import('express').Response} res
 */
const refuseUnchecked = res => {
    res.set('Retry-After', String(UNCHECKED_RETRY_SECONDS));
    res.status(StatusCodes.SERVICE_UNAVAILABLE).end();
};

/**
 * Spend a point as `consumePoints` does, but fail closed.
 *
 * For the limits in front of something billed or scarce. `consumePoints` lets
 * a request through when Redis can't answer, which is right for reads - an
 * outage shouldn't take them down too - but in front of a billed send it
 * switches the limit off for as long as the outage lasts, and the queue the
 * send goes on has a Redis connection of its own that may still be up.
 *
 * A service limit, when given, is one bucket for every caller, charged only
 * once the caller's own limit has let the request through, so a caller over
 * its own spends none of the service's share. The rate-limit headers always
 * describe the caller's own limit; `Retry-After`, whichever limit refused.
 * @param {RateLimiterRedis} limiter - the caller's own limit
 * @param {string} key
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 * @param {RateLimiterRedis} [serviceLimiter]
 * @returns {Promise<void>}
 */
const consumePointsOrRefuse = async (limiter, key, res, next, serviceLimiter) => {
    if (!client.isReady) {
        refuseUnchecked(res);

        return;
    }

    /** @type {RateLimiterRes | undefined} */
    let own;

    try {
        own = await limiter.consume(key, 1);
        await serviceLimiter?.consume('all', 1);
    } catch (rejection) {
        if (rejection instanceof RateLimiterRes) {
            setRateLimitHeaders(own ?? rejection, res, limiter.points);
            res.set('Retry-After', String(Math.ceil(rejection.msBeforeNext / 1000)));
            res.status(StatusCodes.TOO_MANY_REQUESTS).end();
        } else {
            log.error(
                { err: rejection, keyPrefix: limiter.keyPrefix },
                'Unable to check a limit; refusing.',
            );
            refuseUnchecked(res);
        }

        return;
    }

    setRateLimitHeaders(own, res, limiter.points);
    next();
};

/**
 * Limit sign-ups per account. Runs after `authenticateUser`, so the session
 * names an account. Fails closed.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const signUpRateLimiterMiddleware = (req, res, next) =>
    consumePointsOrRefuse(signUpLimiter, accountKey(req), res, next);

/**
 * Charge a request to its account and channel. Runs after the route has
 * checked the channel. Fails closed.
 * @param {RateLimiterRedis} limiter
 * @returns {import('express').RequestHandler}
 */
const perChannel = limiter => (req, res, next) =>
    consumePointsOrRefuse(limiter, `${accountKey(req)}:${req.body.channel}`, res, next);

/** Limit sign-up resends per account and channel. */
const resendRateLimiterMiddleware = perChannel(resendLimiter);

/**
 * Limit sign-ups and resends together per client network: an IPv4 address
 * or an IPv6 /64. Fails closed.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const signUpNetworkRateLimiterMiddleware = (req, res, next) =>
    consumePointsOrRefuse(signUpNetworkLimiter, clientNetwork(req), res, next);

/**
 * Limit the sign-ins started from one client network. Fails closed: starting
 * one needs Redis for its session anyway.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const signInRateLimiterMiddleware = (req, res, next) =>
    consumePointsOrRefuse(signInNetworkLimiter, clientNetwork(req), res, next);

/**
 * Limit `/director` per account, then for the whole service. Runs after
 * `authenticateUser`, so the session names an account.
 *
 * Fails closed, unlike the general bucket: nothing depends on this endpoint
 * yet, and what it spends is the Bungie quota that everything else does. A
 * Redis that can't answer gets a 503 to retry rather than an unlimited pass.
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 * @returns {Promise<void>}
 */
const directorRateLimiterMiddleware = (req, res, next) =>
    consumePointsOrRefuse(directorLimiter, accountKey(req), res, next, directorServiceLimiter);

export default rateLimiterMiddleware;
export {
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
};
