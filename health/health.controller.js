/**
 * A module for reporting the health status of dependent services.
 *
 * @module healthController
 * @author Chris Paskvan
 */
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { convert } from 'html-to-text';

import { get } from '../helpers/request.js';
import { getCircuitBreakerStatus } from '../helpers/bungie.request.js';
import applicationInsights from '../helpers/application-insights.js';
import readEventLoopDelay from '../helpers/event-loop-delay.js';
import readEventLoopUtilization from '../helpers/event-loop-utilization.js';
import log from '../helpers/log.js';
import processExternalPromisesWithTimeout from '../helpers/process-external-promises-with-timeout.js';

/**
 * Not available
 * @type {string}
 */
const notAvailable = 'N/A';

/**
 * How long /health waits for its checks, in milliseconds. It has to leave room
 * inside the 5-second request timeout set in loaders/express.js: past that the
 * platform's health probe is cut off with no response at all.
 */
const CHECK_TIMEOUT = 3000;

/**
 * How long a health report is reused, in milliseconds. /health is public and
 * each run queries Cosmos DB, Twilio's status page and both manifests, so
 * without this anyone could make the service run them as fast as they can ask.
 */
const HEALTH_MAX_AGE = 15_000;

/** @typedef {import('../destiny/destiny.service.js').default} DestinyService */
/** @typedef {import('../destiny2/destiny2.service.js').default} Destiny2Service */
/** @typedef {import('../helpers/documents.js').default} Documents */
/** @typedef {import('../helpers/world.js').default} World */
/** @typedef {import('../helpers/world2.js').default} World2 */

/**
 * Only `getSwap`/`getMemoryUsage`/`getMetrics` are exercised without a full set of
 * dependencies (see health.controller.spec.js), so every property here is
 * optional to allow that construction; every other method assumes its
 * dependency is present, matching how the routes always construct this
 * class in production.
 * @typedef {Object} HealthControllerOptions
 * @property {DestinyService} [destinyService]
 * @property {Destiny2Service} [destiny2Service]
 * @property {Documents} [documents]
 * @property {World} [worldRepository]
 * @property {World2} [world2Repository]
 */

/**
 * Destiny Controller Service
 */
class HealthController {
    /** @type {{ startedAt: number, report: ReturnType<HealthController['checkHealth']> } | undefined} */
    #latest;

    /**
     * @param {HealthControllerOptions} [options]
     */
    constructor(options = {}) {
        this.destinyService = /** @type {DestinyService} */ (options.destinyService);
        this.destiny2Service = /** @type {Destiny2Service} */ (options.destiny2Service);
        this.documents = /** @type {Documents} */ (options.documents);
        this.world = /** @type {World} */ (options.worldRepository);
        this.world2 = /** @type {World2} */ (options.world2Repository);
    }

    async getDestinyManifestVersion() {
        const {
            data: { manifest },
        } = await this.destinyService.getManifest();

        return manifest?.version;
    }

    async getDestiny2ManifestVersion() {
        const {
            data: { manifest },
        } = await this.destiny2Service.getManifest();

        return manifest?.version;
    }

    /**
     * @returns {Promise<number>}
     */
    async getDocumentCount() {
        const documents = await this.documents.getDocuments(
            'Users',
            'SELECT VALUE COUNT(1) FROM Users',
        );

        return /** @type {number[]} */ (documents)[0];
    }

    /**
     * The process's swapped-out memory, which `rss` does not include, read
     * from `/proc/self/status`. Undefined where that file is unavailable
     * (macOS) or unreadable (production must grant it to the permission
     * model).
     *
     * @static
     * @returns {number | undefined} bytes
     * @memberof HealthController
     */
    static getSwap() {
        try {
            const [, kilobytes] =
                readFileSync('/proc/self/status', 'utf8').match(/^VmSwap:\s+(\d+) kB$/m) ?? [];

            return kilobytes === undefined ? undefined : Number(kilobytes) * 1024;
        } catch {
            return undefined;
        }
    }

    /**
     * Reports usage against the two limits that can end the process: the V8
     * heap limit ("heap out of memory") and the memory available to it, the
     * smaller of the container limit and physical RAM. The process's footprint
     * is `rss` plus `swap`, since swapped pages are still memory it holds.
     *
     * {@link https://www.valentinog.com/blog/node-usage/|Guide: How To Inspect Memory Usage in Node.js}
     * {@link https://deepu.tech/memory-management-in-v8/|Visualizing memory management in V8 Engine (JavaScript, NodeJS, Deno, WebAssembly)}
     *
     * @static
     * @memberof HealthController
     */
    static getMemoryUsage() {
        /** @param {number} bytes */
        const convertBytesToMegaBytes = bytes => Math.floor(bytes / (1024 * 1024));
        /**
         * @param {number} used
         * @param {number} limit
         */
        const percentageOf = (used, limit) => Math.round((used / limit) * 100);
        const { rss, heapTotal, heapUsed, external } = process.memoryUsage();
        const { heap_size_limit: heapSizeLimit } = getHeapStatistics();
        const swap = HealthController.getSwap();
        // The smaller of the container limit and physical memory. No limit is
        // reported as 0, or on App Service as 2^64 (the cgroup's "max")
        const memoryLimit = Math.min(process.constrainedMemory() || Infinity, totalmem());

        return {
            rss: convertBytesToMegaBytes(rss),
            swap: swap === undefined ? undefined : convertBytesToMegaBytes(swap),
            heapTotal: convertBytesToMegaBytes(heapTotal),
            heapUsed: convertBytesToMegaBytes(heapUsed),
            external: convertBytesToMegaBytes(external),
            heapSizeLimit: convertBytesToMegaBytes(heapSizeLimit),
            percentageOfHeapLimit: percentageOf(heapUsed, heapSizeLimit),
            memoryLimit: convertBytesToMegaBytes(memoryLimit),
            percentageOfMemoryLimit: percentageOf(rss + (swap ?? 0), memoryLimit),
        };
    }

    /**
     * Event-loop delay since the previous call, so each call to
     * /health/metrics reports the interval since the one before; the first
     * reports the time since the server started listening.
     *
     * @static
     * @memberof HealthController
     */
    static getEventLoopDelay() {
        return readEventLoopDelay();
    }

    async getMetrics() {
        const Controller = /** @type {typeof HealthController} */ (this.constructor);
        const memory = Controller.getMemoryUsage();
        const loopDelay = Controller.getEventLoopDelay();
        // Logged but not tracked, to keep custom metrics few
        const eventLoopUtilization = readEventLoopUtilization();

        applicationInsights.trackMetric({
            name: 'Percentage of Memory Limit',
            value: memory.percentageOfMemoryLimit,
        });
        applicationInsights.trackMetric({
            name: 'Event Loop Delay p99',
            value: loopDelay.p99,
        });

        log.info(
            {
                memory,
                eventLoopDelay: loopDelay,
                eventLoopUtilization,
            },
            'Memory Statistics',
        );

        return { memory, eventLoopDelay: loopDelay, eventLoopUtilization };
    }

    static async twilio() {
        const options = {
            url: 'https://status.twilio.com/api/v2/status.json',
            signal: AbortSignal.timeout(CHECK_TIMEOUT),
        };
        // No retries: the signal ends a request but not the wait before the next
        // one, which can be as long as a Retry-After header asks for.
        const responseBody = await get(options, false, { maxRetries: 0 });

        return responseBody.status.description;
    }

    /**
     * Health checks report a manifest that is still loading rather than wait
     * for it: a first download takes minutes, far longer than a check may.
     */
    async getWorldItem() {
        await this.world.ready(0);

        const [{ cardName = '' } = {}] = await this.world.getGrimoireCards(1);

        return convert(cardName);
    }

    async getWorld2Item() {
        await this.world2.ready(0);

        const [{ itemName = notAvailable, itemTypeAndTierDisplayName } = {}] =
            await this.world2.getItemByName('The Martlet');

        return `${itemName} ${itemTypeAndTierDisplayName}`;
    }

    /**
     * The latest health report, at most `HEALTH_MAX_AGE` old. Holds the run
     * rather than its result, so requests that arrive during one share it.
     * Failures are reused too: an outage is when repeating the checks costs
     * the most.
     */
    getHealth() {
        const now = performance.now();

        if (!this.#latest || now - this.#latest.startedAt >= HEALTH_MAX_AGE) {
            this.#latest = { startedAt: now, report: this.checkHealth() };
        }

        return this.#latest.report;
    }

    /**
     * Run every check at once, under one time limit, so that a dependency
     * that is slow or down is reported as a failure and cannot keep the
     * others from being reported.
     */
    async checkHealth() {
        /** @type {[name: string, check: Promise<any>][]} */
        const checks = [
            ['documents', this.getDocumentCount()],
            ['destiny manifest', this.getDestinyManifestVersion()],
            ['destiny2 manifest', this.getDestiny2ManifestVersion()],
            ['twilio', HealthController.twilio()],
            ['destiny world', this.getWorldItem()],
            ['destiny2 world', this.getWorld2Item()],
        ];
        const results = await processExternalPromisesWithTimeout(
            checks.map(([, check]) => check),
            CHECK_TIMEOUT,
        );
        let failures = 0;
        const [documents, manifestVersion, manifest2Version, twilio, world, world2] = results.map(
            ({ status, value, reason }, index) => {
                if (status !== 'fulfilled') {
                    failures += 1;
                    log.error(
                        {
                            check: checks[index][0],
                            // Not `message`: Azure's log stream shows that
                            // field in place of the whole entry, hiding `check`.
                            reason: status === 'timed-out' ? 'Timed out' : reason?.message,
                        },
                        'Health Check failure occurred.',
                    );
                }

                return value;
            },
        );

        return {
            failures,
            health: {
                // Reported for observability only: an open breaker means
                // Bungie is down, not this service, so it never counts as
                // a failure.
                bungie: getCircuitBreakerStatus(),
                documents: documents || -1,
                twilio: twilio || notAvailable,
                destiny: {
                    manifest: manifestVersion || notAvailable,
                    world: world || notAvailable,
                },
                destiny2: {
                    manifest: manifest2Version || notAvailable,
                    world: world2 || notAvailable,
                },
            },
        };
    }
}

export default HealthController;
