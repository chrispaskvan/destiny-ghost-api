// @ts-check
import log from '../helpers/log.js';

/** @typedef {import('../destiny/destiny.service.js').default} DestinyService */
/** @typedef {import('../destiny2/destiny2.service.js').default} Destiny2Service */
/** @typedef {import('../helpers/world.js').default} World */
/** @typedef {import('../helpers/world2.js').default} World2 */

/**
 * @typedef {Object} ManifestsOptions
 * @property {DestinyService} destinyService
 * @property {Destiny2Service} destiny2Service
 * @property {World} worldRepository
 * @property {World2} world2Repository
 */

class Manifests {
    #isReady = false;

    /**
     * @param {ManifestsOptions} options
     */
    constructor({ destinyService, destiny2Service, worldRepository, world2Repository }) {
        this.destinyService = destinyService;
        this.destiny2Service = destiny2Service;
        this.worldRepository = worldRepository;
        this.world2Repository = world2Repository;
    }

    /**
     * True once the first update and load of both manifests have finished,
     * whether or not they succeeded: without Bungie the rest of the API
     * still works, and waiting for it would block every deploy during an
     * outage.
     *
     * @returns {boolean}
     */
    get isReady() {
        return this.#isReady;
    }

    /**
     * Download the latest and greatest manifest file if needed.
     *
     * @param {DestinyService | Destiny2Service} destiny
     * @param {World | World2} world
     * @returns {Promise<void>}
     */
    static async #upsertManifest(destiny, world) {
        const {
            data: { manifest },
        } = await destiny.getManifest(true);

        await world.updateManifest(manifest);
    }

    /**
     * Update the manifest files for Destiny and Destiny 2.
     *
     * @public
     * @returns {Promise<void>}
     */
    async upsertManifests() {
        // A manifest already on disk began loading when its world was built, and
        // an update that finds it current returns without waiting for that.
        // Observed from the start, since a load can fail before Bungie answers
        // and an unhandled rejection ends the process.
        const loads = Promise.allSettled([
            this.worldRepository.bootstrapped,
            this.world2Repository.bootstrapped,
        ]);
        const results = await Promise.allSettled([
            Manifests.#upsertManifest(this.destinyService, this.worldRepository),
            Manifests.#upsertManifest(this.destiny2Service, this.world2Repository),
        ]);

        await loads;
        this.#isReady = true;

        results.forEach((result, index) => {
            if (result.status === 'fulfilled') {
                log.info({ value: result.value }, `Destiny ${index ? '2 ' : ''}manifest updated.`);
            } else {
                log.error(
                    { reason: result.reason.message },
                    `Destiny ${index ? '2 ' : ''}manifest update failed.`,
                );
            }
        });
    }
}

export default Manifests;
