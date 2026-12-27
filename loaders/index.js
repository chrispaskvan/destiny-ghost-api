// @ts-check
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StatusCodes } from 'http-status-codes';

import Routes from './routes.js';
import errorMiddleware from './error.middleware.js';
import expressLoader from './express.js';
import hook, { logsEach } from '../helpers/performance.js';
import log from '../helpers/log.js';

const loaders = {
    /**
     * @param {{ app: import('express').Express }} options
     */
    init: async ({ app }) => {
        /**
         * Check that the database directories exist.
         */
        const databases = [
            path.normalize(/** @type {string} */ (process.env.DESTINY_DATABASE_DIR)),
            path.normalize(/** @type {string} */ (process.env.DESTINY2_DATABASE_DIR)),
        ];

        log.info(`DESTINY_DATABASE_DIR=${databases[0]},DESTINY2_DATABASE_DIR=${databases[1]}`);
        if (databases.map(database => database[0]).includes('.')) {
            throw new Error('Illegal path supplied');
        }
        databases.forEach(database => {
            const directories = database.split('/');

            directories.reduce((directory, folder) => {
                const directoryPath = directory + folder;

                if (!existsSync(directoryPath)) {
                    mkdirSync(directoryPath);
                }

                return `${directoryPath}/`;
            }, '');
        });

        expressLoader(app);

        /**
         * Routes
         */
        const { manifests, routes, world2 } = Routes();

        /**
         * Whether this instance should be given traffic yet. Azure pings
         * WEBSITE_WARMUP_PATH until it answers with one of
         * WEBSITE_WARMUP_STATUSES, and the old container keeps serving
         * meanwhile. Its default, any answer at all, comes about a minute
         * before the manifests have loaded, and item searches fail until then.
         *
         * Registered ahead of the routes, whose rate limiter waits on Redis.
         *
         * @openapi
         * paths:
         *  /ready:
         *    get:
         *      summary: Find out whether this instance is ready for traffic.
         *      operationId: getReady
         *      tags:
         *        - Health
         *      responses:
         *        200:
         *          description: The first load of the manifests has finished, whether or not it succeeded.
         *        503:
         *          description: The manifests are still loading.
         */
        app.get('/ready', (_req, res) => {
            const ready = manifests.isReady;

            res.status(ready ? StatusCodes.OK : StatusCodes.SERVICE_UNAVAILABLE).json({ ready });
        });

        app.use('/', routes);

        /**
         * Performance Hook
         *
         * Always on, so each request's log carries its outbound calls and DNS
         * lookups; each is logged separately only in development, unless
         * PERFORMANCE_LOG says otherwise.
         */
        hook.enable({ log: logsEach() });

        /**
         * Check for the latest manifest definition and database from Bungie.
         */
        manifests.upsertManifests();

        app.get('/', (req, res) => {
            if (process.env.NODE_ENV === 'development' && !req.secure) {
                res.redirect(301, `https://api2.destiny-ghost.com${req.url}`);

                return;
            }

            const fileName = fileURLToPath(import.meta.url);
            const directory = path.dirname(fileName);

            res.sendFile(path.join(`${directory}/../signIn.html`));
        });

        /**
         * @openapi
         * paths:
         *  /ping:
         *    get:
         *      summary: Find out whether this instance is answering requests.
         *      operationId: ping
         *      tags:
         *        - Health
         *      responses:
         *        200:
         *          description: Returns the current time in milliseconds since the Unix epoch.
         */
        app.get('/ping', (_req, res) => {
            res.json({
                pong: Temporal.Now.instant().epochMilliseconds,
            });
        });

        app.use(errorMiddleware);

        return { world2 };
    },
};

export default loaders;
