/**
 * Created by chris on 9/25/15.
 */
import { StatusCodes } from 'http-status-codes';
import { Router } from 'express';
import DestinyController from './destiny.controller.js';
import authorizeUser from '../authorization/authorization.middleware.js';
import getMaxAgeFromCacheControl from '../helpers/get-max-age-from-cache-control.js';
import isNotModified from '../helpers/is-not-modified.js';

/** @typedef {import('../users/user.routes.js').AppSessionData} AppSessionData */

/**
 * @typedef {Object} DestinyRoutesOptions
 * @property {import('./destiny.service.js').default} destinyService
 * @property {{ signIn: import('express').RequestHandler }} rateLimiters
 * @property {import('../users/user.service.js').default} userService
 * @property {import('../helpers/world.js').default} worldRepository
 */

/**
 * Destiny Routes
 *
 * @param {DestinyRoutesOptions} options
 * @returns {import('express').Router}
 */
const routes = ({ destinyService, rateLimiters, userService, worldRepository }) => {
    const destinyRouter = Router();

    /**
     * Set up routes and initialize the controller.
     * @type {DestinyController}
     */
    const destinyController = new DestinyController({
        destinyService,
        userService,
        worldRepository,
    });

    /**
     * Refuse a request another site's page made. The sign-in limit is shared
     * by a whole network, so any page a visitor opened could otherwise spend
     * it for them. No real sign-in is lost: the web app is same-site, and the
     * session cookie is `SameSite=Lax`, so a cross-site sign-in can't finish.
     * Only browsers send the header; other callers pass through to the limit.
     * @type {import('express').RequestHandler}
     */
    const refuseCrossSite = (req, res, next) => {
        if (req.headers['sec-fetch-site'] === 'cross-site') {
            res.status(StatusCodes.FORBIDDEN).end();

            return;
        }

        next();
    };

    destinyRouter.route('/signIn/').get(refuseCrossSite, rateLimiters.signIn, async (req, res) => {
        const { state, url } = await destinyController.getAuthorizationUrl();

        /** @type {AppSessionData} */ (req.session).state = state;
        res.send(url);
    });

    /**
     * @openapi
     * paths:
     *  /destiny/grimoireCards/{numberOfCards}:
     *    get:
     *      summary: Get a random selection of Grimoire Cards.
     *      operationId: getDestinyGrimoireCards
     *      tags:
     *        - Destiny
     *      parameters:
     *        - in: path
     *          name: numberOfCards
     *          schema:
     *            type: integer
     *            minimum: 1
     *            maximum: 10
     *          required: true
     *          description: The number of cards to return. (Max. 10)
     *      responses:
     *        200:
     *          description: Returns a random selection of Grimoire Cards.
     *          headers:
     *            'X-Request-Id':
     *              description: Unique identifier assigned when not provided.
     *              schema:
     *                type: string
     *            'X-Trace-Id':
     *              description: Unique identifier assigned.
     *              schema:
     *                type: string
     *            'X-RateLimit-Limit':
     *              description: Number of requests allowed in the current period.
     *              schema:
     *                type: number
     *            'X-RateLimit-Remaining':
     *              description: Number of requests remaining in the current period.
     *              schema:
     *                type: number
     *            'X-RateLimit-Reset':
     *              description: Unix epoch seconds at which the current period ends.
     *              schema:
     *                type: number
     *        400:
     *          description: Invalid whole number outside the range of 1 to 10.
     *        422:
     *          description: Unrecognized whole number.
     */
    destinyRouter.route('/grimoireCards/:numberOfCards').get(async (req, res) => {
        const {
            params: { numberOfCards },
        } = req;
        const count = parseInt(numberOfCards, 10);

        if (Number.isNaN(count)) {
            return res.status(StatusCodes.UNPROCESSABLE_ENTITY).end();
        }

        if (count < 1 || count > 10) {
            return res
                .status(StatusCodes.BAD_REQUEST)
                .send('Must be a whole number less than or equal to 10.');
        }

        const grimoireCards = await destinyController.getGrimoireCards(count);
        res.status(StatusCodes.OK).json(grimoireCards);
    });

    /**
     * @openapi
     * paths:
     *  /destiny/manifest:
     *    get:
     *      summary: Get details about the latest Destiny manifest definition.
     *      operationId: getDestinyManifest
     *      tags:
     *        - Destiny
     *      parameters:
     *        - name: Cache-Control
     *          in: header
     *          required: false
     *          schema:
     *            type: string
     *        - name: If-Modified-Since
     *          in: header
     *          description: 'Return not modified if the manifest has not changed since the date and time provided.'
     *          required: false
     *          schema:
     *            type: string
     *      responses:
     *        200:
     *          description: Returns the Destiny Manifest definition.
     *          headers:
     *            'Last-Modified':
     *              description: The date and time the manifest was last modified.
     *              schema:
     *                type: string
     *            'Cache-Control':
     *              description: The cache control header.
     *              schema:
     *                type: string
     *        304:
     *          description: Not Modified
     *          headers:
     *            'Last-Modified':
     *              description: The date and time the manifest was last modified.
     *              schema:
     *                type: string
     *            'Cache-Control':
     *              description: The cache control header.
     *              schema:
     *                type: string
     */
    destinyRouter.route('/manifest').get(
        async (req, res, next) => {
            const cacheControl = req.headers['cache-control'];
            const skipCache =
                cacheControl &&
                (getMaxAgeFromCacheControl(cacheControl) === 0 ||
                    cacheControl.split(',').includes('no-cache'));

            res.locals.skipCache = skipCache;
            if (skipCache) {
                authorizeUser(req, res, next);
            } else {
                next();
            }
        },
        async (req, res) => {
            const result = await destinyController.getManifest(res.locals.skipCache);
            const {
                data: { manifest },
                meta: { lastModified, maxAge },
            } = result;

            res.set('Cache-Control', `max-age=${maxAge}`);
            if (lastModified) {
                res.set('Last-Modified', lastModified);
            }
            if (isNotModified(req.headers['if-modified-since'], lastModified)) {
                res.status(StatusCodes.NOT_MODIFIED).end();
            } else {
                res.status(StatusCodes.OK).json(manifest);
            }
        },
    );

    /**
     * @openapi
     * paths:
     *  /destiny/manifest:
     *    post:
     *      summary: Download the latest Destiny manifest if the local copy is outdated.
     *      operationId: downloadDestinyManifest
     *      tags:
     *        - Destiny
     *      security:
     *        - authorizationKey: []
     *      responses:
     *        200:
     *          description: Returns the Destiny Manifest definition.
     */
    destinyRouter.route('/manifest').post(authorizeUser, async (_req, res) => {
        const manifest = await destinyController.upsertManifest();

        res.status(StatusCodes.OK).json(manifest);
    });

    return destinyRouter;
};

export default routes;
