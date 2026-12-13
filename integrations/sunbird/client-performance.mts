/* Midnightcord local measurements for supported Sunbird callbacks. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

export type PerformanceOrder = "cpu" | "calls" | "slow" | "max";
type Surface = "Rendu des messages" | "Texte sortant";

type Measurement = {
    name: string;
    surface: Surface;
    count: number;
    total: number;
    peak: number;
    slow: number;
};

const maxMeasuredCallbacks = 128;
const maxDurationMs = 60_000;

function monotonicNow() {
    return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

export function createClientPerformance(enabled: () => boolean, slowThreshold: () => number, now = monotonicNow) {
    const measurements = new Map<string, Measurement>();
    let generation = 0;

    function wrap<Args extends unknown[], Result>(
        name: string, surface: Surface, callback: (...args: Args) => Result, moduleEnabled: () => boolean
    ): (...args: Args) => Result {
        const key = name + ":" + surface;
        return function (this: unknown, ...args) {
            if (!enabled() || !moduleEnabled()) return callback.apply(this, args);
            const current = generation;
            const before = now();
            try { return callback.apply(this, args); }
            finally {
                const duration = now() - before;
                if (current === generation && Number.isFinite(duration) && duration >= 0 && duration <= maxDurationMs) {
                    let row = measurements.get(key);
                    if (!row && measurements.size < maxMeasuredCallbacks) {
                        row = { name, surface, count: 0, total: 0, peak: 0, slow: 0 };
                        measurements.set(key, row);
                    }
                    if (row) {
                        row.count++;
                        row.total += duration;
                        if (row.peak < duration) row.peak = duration;
                        if (duration >= slowThreshold()) row.slow++;
                    }
                }
            }
        };
    }

    function rows(order: PerformanceOrder) {
        const metric = order === "calls" ? "count" : order === "slow" ? "slow" : order === "max" ? "peak" : "total";
        return [...measurements.values()].map(row => ({ ...row })).sort((a, b) => b[metric] - a[metric]
            || a.name.localeCompare(b.name) || a.surface.localeCompare(b.surface));
    }

    return {
        wrap,
        rows,
        reset() { generation++; measurements.clear(); }
    };
}

export type ClientPerformance = ReturnType<typeof createClientPerformance>;
