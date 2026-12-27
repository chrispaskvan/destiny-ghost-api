/**
 * How busy the event loop was, beside the CPU time its thread used.
 *
 * Event-loop delay shows that something stalled the loop, not what kind of
 * thing. JavaScript holding the loop uses CPU for as long as it is active. A
 * loop that is active for much longer than its thread is on the CPU was
 * waiting: for swapped pages to be read back, for a turn on a busy host, or
 * for synchronous I/O.
 *
 * @module event-loop-utilization
 */
import { performance } from 'node:perf_hooks';

let lastUtilization = performance.eventLoopUtilization();
let lastCpu = process.threadCpuUsage();

/**
 * Utilization since the last read, then starts over. `utilization` is the
 * share of the time the loop was active, from 0 to 1; `active` and `cpu` are
 * milliseconds. `cpu` is the main thread's alone, without the manifest
 * workers or V8's own threads. The thread uses some CPU while the loop counts
 * as idle too, so on a quiet server `cpu` can exceed `active`: compare them
 * only when the loop has been busy.
 *
 * Startup has to be read, and discarded, before a read means anything: the
 * loop does not count as active while modules are evaluating, but the thread
 * is using CPU. server.js does that once the server is listening.
 *
 * @returns {{ utilization: number, active: number, cpu: number }}
 */
const readEventLoopUtilization = () => {
    const current = performance.eventLoopUtilization();
    const currentCpu = process.threadCpuUsage();
    const { utilization, active } = performance.eventLoopUtilization(current, lastUtilization);
    // Microseconds
    const cpu = currentCpu.user + currentCpu.system - lastCpu.user - lastCpu.system;

    lastUtilization = current;
    lastCpu = currentCpu;

    return {
        utilization: Math.round(utilization * 1000) / 1000,
        active: Math.round(active),
        cpu: Math.round(cpu / 1000),
    };
};

export default readEventLoopUtilization;
