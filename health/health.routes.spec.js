import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StatusCodes } from 'http-status-codes';
import { createResponse, createRequest } from 'node-mocks-http';
import applicationInsights from '../helpers/application-insights.js';
import { get } from '../helpers/request.js';
import HealthRouter from './health.routes.js';
import manifestResponse from '../mocks/manifestResponse.json';
import manifest2Response from '../mocks/manifest2Response.json';

vi.mock('../helpers/config.js', () => ({
    default: { apiKeys: [{ header: 'X-Test-Key', key: 'test-key' }] },
}));
vi.mock('../helpers/log.js', () => ({ default: { error: vi.fn(), info: vi.fn() } }));
vi.mock('../helpers/application-insights.js', () => ({ default: { trackMetric: vi.fn() } }));
vi.mock('../helpers/request.js');
vi.mock('../helpers/bungie.request.js', () => ({
    getCircuitBreakerStatus: vi.fn(() => ({
        state: 'closed',
        stats: { failures: 0, rejects: 0, successes: 0, timeouts: 0 },
    })),
}));

const { Response: manifest } = manifestResponse;
const { Response: manifest2 } = manifest2Response;
const destinyService = {
    getManifest: vi.fn(),
};
const destiny2Service = {
    getManifest: vi.fn(),
};
const documents = {
    getDocuments: vi.fn(),
};

let healthRouter;

describe('HealthRouter', () => {
    const next = vi.fn();
    let res;

    beforeEach(() => {
        res = createResponse({
            eventEmitter: EventEmitter,
        });
    });

    /**
     * Resolves once the response has ended. The router returns before its
     * async handler does, so assertions made in an 'end' listener while only
     * awaiting the router ran after the test had already passed.
     *
     * @param {import('node-mocks-http').MockRequest<any>} req
     */
    const respond = req =>
        new Promise(resolve => {
            res.on('end', resolve);
            healthRouter(req, res, next);
        });

    describe('getHealth', () => {
        describe('when all services are healthy', () => {
            const world = {
                ready: () => Promise.resolve(),
                getGrimoireCards: () =>
                    Promise.resolve([
                        {
                            cardName: 'Red Hand IX',
                        },
                    ]),
            };
            const world2 = {
                ready: () => Promise.resolve(),
                getItemByName: () =>
                    Promise.resolve([
                        {
                            itemName: 'Eyasluna',
                            itemTypeAndTierDisplayName: 'Legendary Hand Cannon',
                        },
                    ]),
            };

            beforeEach(() => {
                get.mockImplementation(() =>
                    Promise.resolve({
                        status: {
                            description: 'All Systems Go',
                        },
                    }),
                );

                healthRouter = HealthRouter({
                    destinyService,
                    destiny2Service,
                    documents,
                    worldRepository: world,
                    world2Repository: world2,
                });
            });

            it('should return a positive response', async () => {
                const req = createRequest({
                    method: 'GET',
                    url: '/',
                });

                destinyService.getManifest = vi.fn().mockResolvedValue({ data: { manifest } });
                destiny2Service.getManifest = vi.fn().mockResolvedValue({
                    data: {
                        manifest: manifest2,
                    },
                });
                documents.getDocuments = vi.fn().mockResolvedValue([2]);

                await respond(req);

                expect(res.statusCode).toEqual(StatusCodes.OK);

                const body = JSON.parse(res._getData());

                expect(body).toEqual({
                    bungie: {
                        state: 'closed',
                        stats: { failures: 0, rejects: 0, successes: 0, timeouts: 0 },
                    },
                    documents: 2,
                    twilio: 'All Systems Go',
                    destiny: {
                        manifest: '56578.17.04.12.1251-6',
                        world: 'Red Hand IX',
                    },
                    destiny2: {
                        manifest: '61966.18.01.12.0839-8',
                        world: 'Eyasluna Legendary Hand Cannon',
                    },
                });
            });
        });

        describe('when all services are unhealthy', async () => {
            const world = {
                close: () => Promise.resolve(),
                getItemByName: () => Promise.reject(new Error()),
                open: () => Promise.resolve(),
                ready: () => Promise.resolve(),
            };
            const world2 = world;

            beforeEach(() => {
                get.mockImplementation(() =>
                    Promise.reject({
                        statusCode: StatusCodes.BAD_REQUEST,
                    }),
                );

                healthRouter = HealthRouter({
                    destinyService,
                    destiny2Service,
                    documents,
                    worldRepository: world,
                    world2Repository: world2,
                });
            });

            it('should return a negative response', async () => {
                const req = createRequest({
                    method: 'GET',
                    url: '/',
                });

                destinyService.getManifest = vi.fn().mockRejectedValue(new Error());
                destiny2Service.getManifest = vi.fn().mockRejectedValue(new Error());
                documents.getDocuments = vi.fn().mockRejectedValue(new Error());

                await respond(req);

                expect(res.statusCode).toEqual(StatusCodes.SERVICE_UNAVAILABLE);

                const body = JSON.parse(res._getData());

                expect(body).toEqual({
                    bungie: {
                        state: 'closed',
                        stats: { failures: 0, rejects: 0, successes: 0, timeouts: 0 },
                    },
                    documents: -1,
                    twilio: 'N/A',
                    destiny: {
                        manifest: 'N/A',
                        world: 'N/A',
                    },
                    destiny2: {
                        manifest: 'N/A',
                        world: 'N/A',
                    },
                });
            });
        });
    });

    describe('getMetrics', () => {
        beforeEach(() => {
            applicationInsights.trackMetric.mockClear();
            healthRouter = HealthRouter({});
        });

        it('should refuse a caller without a key, before anything is measured', async () => {
            await respond(createRequest({ method: 'GET', url: '/metrics' }));

            expect(res.statusCode).toEqual(StatusCodes.UNAUTHORIZED);
            expect(res._getData()).toEqual('');
            expect(applicationInsights.trackMetric).not.toHaveBeenCalled();
        });

        it('should report measurements to a caller with a key', async () => {
            await respond(
                createRequest({
                    method: 'GET',
                    url: '/metrics',
                    headers: { 'X-Test-Key': 'test-key' },
                }),
            );

            expect(res.statusCode).toEqual(StatusCodes.OK);
            expect(JSON.parse(res._getData())).toEqual({
                memory: expect.any(Object),
                eventLoopDelay: expect.any(Object),
                eventLoopUtilization: expect.any(Object),
            });
        });
    });
});
