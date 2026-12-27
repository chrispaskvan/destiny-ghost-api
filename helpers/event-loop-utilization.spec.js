import { setTimeout as sleep } from 'node:timers/promises';
import { beforeEach, describe, expect, it } from 'vitest';
import readEventLoopUtilization from './event-loop-utilization.js';

const blockedFor = 200;

const useCpu = () => {
    const { user, system } = process.threadCpuUsage();
    let used = 0;

    // Until the thread has used this much CPU, however long a busy machine takes
    while (used < blockedFor * 1000) {
        const usage = process.threadCpuUsage();

        used = usage.user + usage.system - user - system;
    }
};
/** Holds the loop without using CPU, as reading a swapped page back does. */
const waitSynchronously = () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockedFor);
};

describe('readEventLoopUtilization', () => {
    beforeEach(async () => {
        // The loop only counts as active once it has started turning
        await sleep(1);
        readEventLoopUtilization();
    });

    it('should report JavaScript holding the loop as active and using CPU', () => {
        useCpu();

        const { utilization, active, cpu } = readEventLoopUtilization();

        expect(utilization).toBeGreaterThan(0.9);
        expect(active).toBeGreaterThanOrEqual(blockedFor - 5);
        expect(cpu).toBeGreaterThanOrEqual(blockedFor - 5);
    });

    it('should report a loop held without CPU as active only', () => {
        waitSynchronously();

        const { active, cpu } = readEventLoopUtilization();

        expect(active).toBeGreaterThanOrEqual(blockedFor - 5);
        expect(cpu).toBeLessThan(blockedFor / 2);
    });

    it('should report an idle loop as neither', async () => {
        await sleep(blockedFor);

        const { utilization, cpu } = readEventLoopUtilization();

        expect(utilization).toBeLessThan(0.5);
        expect(cpu).toBeLessThan(blockedFor / 2);
    });

    it('should start over after each read', () => {
        useCpu();
        readEventLoopUtilization();

        const { active, cpu } = readEventLoopUtilization();

        expect(active).toBeLessThan(blockedFor / 2);
        expect(cpu).toBeLessThan(blockedFor / 2);
    });
});
