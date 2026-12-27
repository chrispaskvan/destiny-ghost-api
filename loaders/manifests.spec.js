import { beforeEach, describe, expect, it, vi } from 'vitest';
import Manifests from './manifests.js';

vi.mock('../helpers/log.js', () => ({
    default: { error: vi.fn(), info: vi.fn() },
}));

describe('Manifests', () => {
    const service = { getManifest: vi.fn() };
    const world = { updateManifest: vi.fn() };
    const world2 = { updateManifest: vi.fn() };
    let manifests;

    beforeEach(() => {
        service.getManifest.mockResolvedValue({ data: { manifest: {} } });
        world.updateManifest.mockReset().mockResolvedValue();
        world2.updateManifest.mockReset().mockResolvedValue();
        world2.bootstrapped = Promise.resolve();
        manifests = new Manifests({
            destinyService: service,
            destiny2Service: service,
            worldRepository: world,
            world2Repository: world2,
        });
    });

    it('should not be ready before the first update', () => {
        expect(manifests.isReady).toBe(false);
    });

    it('should be ready only once both manifests have finished', async () => {
        const slow = Promise.withResolvers();

        world2.updateManifest.mockReturnValue(slow.promise);

        const update = manifests.upsertManifests();

        await vi.waitFor(() => expect(world2.updateManifest).toHaveBeenCalled());
        await new Promise(resolve => setImmediate(resolve));
        expect(manifests.isReady).toBe(false);

        slow.resolve();
        await update;

        expect(manifests.isReady).toBe(true);
    });

    it('should wait for a manifest already on disk, which an update leaves loading', async () => {
        const load = Promise.withResolvers();

        world2.bootstrapped = load.promise;

        const update = manifests.upsertManifests();

        await vi.waitFor(() => expect(world2.updateManifest).toHaveBeenCalled());
        await new Promise(resolve => setImmediate(resolve));
        expect(manifests.isReady).toBe(false);

        load.reject(new Error('Not a database'));
        await update;

        expect(manifests.isReady).toBe(true);
    });

    it('should be ready when an update fails, so a Bungie outage cannot block a deploy', async () => {
        service.getManifest.mockRejectedValue(new Error('Bungie is down'));

        await manifests.upsertManifests();

        expect(manifests.isReady).toBe(true);
    });

    it('should stay ready through a later update', async () => {
        await manifests.upsertManifests();
        world.updateManifest.mockReturnValue(new Promise(() => {}));
        manifests.upsertManifests();

        expect(manifests.isReady).toBe(true);
    });
});
