import { EventEmitter } from 'node:events';
import { StatusCodes } from 'http-status-codes';
import { createRequest, createResponse } from 'node-mocks-http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DestinyRouter from './destiny.routes.js';

const { controller } = vi.hoisted(() => ({ controller: { getAuthorizationUrl: vi.fn() } }));

vi.mock('../helpers/config.js', () => ({ default: {} }));
vi.mock('./destiny.controller.js', () => ({
    // biome-ignore lint/complexity/useArrowFunction: function expression required — `new` ignores return value of arrow functions
    default: vi.fn(function () {
        return controller;
    }),
}));

describe('DestinyRouter', () => {
    describe('GET /signIn', () => {
        const signIn = vi.fn();
        let req;
        let res;

        beforeEach(() => {
            vi.clearAllMocks();
            controller.getAuthorizationUrl.mockResolvedValue({
                state: 'some-state',
                url: 'https://www.bungie.net/authorize',
            });
            req = createRequest({ method: 'GET', url: '/signIn', session: {} });
            res = createResponse({ eventEmitter: EventEmitter });
        });

        const respond = () =>
            new Promise((resolve, reject) => {
                res.on('end', resolve);
                DestinyRouter({ rateLimiters: { signIn } })(req, res, reject);
            });

        it('should remember the state and reply with the authorization url', async () => {
            signIn.mockImplementation((_req, _res, next) => next());

            await respond();

            expect(res._getData()).toEqual('https://www.bungie.net/authorize');
            expect(req.session.state).toEqual('some-state');
        });

        /** Setting the state is what makes express-session store a new session. */
        it('should leave the session untouched once the limit is spent', async () => {
            signIn.mockImplementation((_req, res) =>
                res.status(StatusCodes.TOO_MANY_REQUESTS).end(),
            );

            await respond();

            expect(res.statusCode).toEqual(StatusCodes.TOO_MANY_REQUESTS);
            expect(req.session).toEqual({});
            expect(controller.getAuthorizationUrl).not.toHaveBeenCalled();
        });
    });
});
