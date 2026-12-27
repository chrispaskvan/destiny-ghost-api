import express, { Router } from 'express';
import { StatusCodes } from 'http-status-codes';
import { afterAll, beforeAll, expect, describe, it, vi } from 'vitest';
import loaders from './index.js';

const manifests = vi.hoisted(() => ({ isReady: false, upsertManifests: vi.fn() }));

vi.mock('./express.js', () => ({ default: vi.fn() }));
vi.mock('./routes.js', () => ({
    default: () => {
        const routes = Router();

        // Stands in for the rate limiter, which every route here waits on
        routes.use((_req, res) => res.sendStatus(StatusCodes.TOO_MANY_REQUESTS));

        return { manifests, routes, world2: {} };
    },
}));
vi.mock('../helpers/performance.js', () => ({
    default: { enable: vi.fn() },
    logsEach: vi.fn(),
}));
vi.mock('../helpers/log.js', () => ({
    default: { error: vi.fn(), info: vi.fn() },
}));

describe('/ready', () => {
    let server;

    const getReady = () => fetch(`http://127.0.0.1:${server.address().port}/ready`);

    beforeAll(async () => {
        // Directories that exist, so none are created
        vi.stubEnv('DESTINY_DATABASE_DIR', 'loaders');
        vi.stubEnv('DESTINY2_DATABASE_DIR', 'loaders');

        const app = express();

        await loaders.init({ app });
        await new Promise(resolve => {
            server = app.listen(0, '127.0.0.1', resolve);
        });
    });

    afterAll(async () => {
        vi.unstubAllEnvs();
        await new Promise(resolve => {
            server.close(resolve);
        });
    });

    it('should turn traffic away until the manifests are ready', async () => {
        manifests.isReady = false;

        const res = await getReady();

        expect(res.status).toBe(StatusCodes.SERVICE_UNAVAILABLE);
        expect(await res.json()).toEqual({ ready: false });
    });

    it('should accept traffic once they are', async () => {
        manifests.isReady = true;

        const res = await getReady();

        expect(res.status).toBe(StatusCodes.OK);
        expect(await res.json()).toEqual({ ready: true });
    });
});
