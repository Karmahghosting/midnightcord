/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64 } from "@scure/base";

import * as imagePolicy from "../../src/midnightcordplugins/imageOptimizer/helpers.ts";
import { type ImageOptimizationOptions, maxNativeImageOptimizerBytes } from "./image-optimizer-native.mts";

interface Library { url: string; sha256: string; }
interface Native {
    load(url: string, sha256: string): Promise<number>;
    call(library: number, symbol: string, data: string): string | null | undefined;
}
interface Host {
    platform?: string;
    native?: Native;
    sleep?(milliseconds: number): Promise<void>;
}
interface Result {
    data: Uint8Array;
    width: number;
    height: number;
    originalWidth: number;
    originalHeight: number;
    mime: ImageOptimizationOptions["format"];
}
export interface LocalImageOptimizer {
    encode(input: Uint8Array, options: ImageOptimizationOptions, current: () => boolean): Promise<Result | undefined>;
    cancel(): void;
}
export class LocalImageOptimizerError extends Error {}

const { inspectBytes, planSize } = (Reflect.get(imagePolicy, "default") as typeof imagePolicy | undefined) ?? imagePolicy;
const chunkBytes = 192 * 1024;
const filename = /^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-image-viewer-x64\.dll(?![\s\S])/i;
const validHash = /^[a-f0-9]{64}(?![\s\S])/u;
const validId = /^[1-9][0-9]{0,19}(?![\s\S])/u;
const procedures = {
    info: "midnightcord_optimize_info",
    start: "midnightcord_optimize_start",
    poll: "midnightcord_optimize_poll",
    read: "midnightcord_optimize_read",
    cancel: "midnightcord_optimize_cancel",
};
const errors: Record<string, string> = {
    "invalid-image": "Choisis une image PNG, JPEG ou WebP statique et valide.",
    "size": "La copie dépasse les limites de l’optimiseur natif.",
    "busy": "Termine la préparation de l’image en cours.",
    "encode-failed": "Impossible d’encoder cette image dans le format demandé.",
};
const invalidReply = "Réponse native invalide.";
const unavailable = "L’optimiseur natif Windows est indisponible.";

function reply(value: unknown, maximum: number): Record<string, unknown> {
    if (typeof value !== "string" || value.length > maximum) throw new LocalImageOptimizerError(invalidReply);
    let data: unknown;
    try { data = JSON.parse(value); } catch { throw new LocalImageOptimizerError(invalidReply); }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new LocalImageOptimizerError(invalidReply);
    const record = data as Record<string, unknown>;
    if (typeof record.error === "string") {
        const message = Object.hasOwn(errors, record.error) ? errors[record.error] : unavailable;
        throw new LocalImageOptimizerError(message);
    }
    return record;
}

function originalMatches(width: number, height: number, originalWidth: unknown, originalHeight: unknown):
    originalWidth is number {
    return (originalWidth === width && originalHeight === height) || (originalWidth === height && originalHeight === width);
}

export function createLocalImageOptimizer(host: Host, library: Library | null | undefined): LocalImageOptimizer | undefined {
    const { native } = host;
    if (host.platform !== "windows" || !library || !filename.test(library.url) || !validHash.test(library.sha256)
        || typeof native?.load !== "function" || typeof native.call !== "function" || typeof host.sleep !== "function") return;
    const load = native.load.bind(native);
    const call = native.call.bind(native);
    const sleep = host.sleep.bind(host);
    const { url, sha256 } = library;
    type Job = { library?: number; ticket?: string; cancelled: boolean; };
    let running: Job | undefined;
    let loaded: Promise<number> | undefined;

    function cancel(job = running) {
        if (!job) return;
        job.cancelled = true;
        const { library, ticket } = job;
        job.ticket = undefined;
        if (library !== undefined && ticket !== undefined) {
            try { call(library, procedures.cancel, ticket); } catch { }
        }
    }

    function libraryId() {
        loaded ??= Promise.resolve().then(() => load(url, sha256)).then(id => {
            if (!Number.isSafeInteger(id) || id < 0 || id > 0xffffffff) throw new LocalImageOptimizerError(unavailable);
            const info = reply(call(id, procedures.info, "IO1"), 128);
            if (info.version !== 1 || info.chunkBytes !== chunkBytes || info.maximumBytes !== maxNativeImageOptimizerBytes) {
                throw new LocalImageOptimizerError(unavailable);
            }
            return id;
        }).catch(() => { loaded = undefined; throw new LocalImageOptimizerError(unavailable); });
        return loaded;
    }

    async function start(id: number, input: Uint8Array, options: ImageOptimizationOptions, current: () => boolean) {
        const { maximum, format, quality, background } = options;
        const parts = [`IO1 ${maximum} ${format.slice(6)} ${quality} ${background === "#ffffff" ? "white" : "black"}\n`];
        // The Sunbird JS heap is shared. Encode in bounded, three-byte-aligned
        // chunks so even the largest input fits without a huge temporary array.
        for (let offset = 0; offset < input.length; offset += chunkBytes) {
            if (offset > 0) await sleep(1);
            if (!current()) return;
            parts.push(base64.encode(input.subarray(offset, offset + chunkBytes)));
        }
        input.fill(0);
        const { id: ticket } = reply(call(id, procedures.start, parts.join("")), 128);
        if (typeof ticket !== "string" || !validId.test(ticket)
            || (ticket.length === 20 && ticket > "18446744073709551615")) throw new LocalImageOptimizerError(invalidReply);
        return ticket;
    }

    async function encode(input: Uint8Array, options: ImageOptimizationOptions, current: () => boolean): Promise<Result | undefined> {
        if (!current()) return;
        if (running) throw new LocalImageOptimizerError(errors.busy);
        const { maximum, format, quality, background } = options;
        if (!["image/png", "image/jpeg", "image/webp"].includes(format)
            || !Number.isInteger(quality) || quality < 10 || quality > 100
            || (background !== "#ffffff" && background !== "#000000")) throw new LocalImageOptimizerError(errors["invalid-image"]);
        if (input.length > maxNativeImageOptimizerBytes) throw new LocalImageOptimizerError(errors.size);
        let source;
        try {
            source = inspectBytes(input);
            planSize(source.width, source.height, maximum);
        } catch { throw new LocalImageOptimizerError(errors["invalid-image"]); }
        const job: Job = { cancelled: false };
        running = job;
        const ready = () => running === job && !job.cancelled && current();
        let data: Uint8Array | undefined;
        try {
            const id = await libraryId();
            if (!ready()) return;
            job.library = id;
            const ticket = await start(id, input, options, ready);
            if (!ticket) return;
            job.ticket = ticket;
            let result: Record<string, unknown> | undefined;
            for (let poll = 0; poll < 120 && ready(); ++poll) {
                await sleep(250);
                if (!ready()) return;
                const next = reply(call(id, procedures.poll, ticket), 256);
                if (next.status === "working") continue;
                if (next.status !== "ready") throw new LocalImageOptimizerError(invalidReply);
                result = next;
                break;
            }
            if (!ready()) return;
            if (!result) throw new LocalImageOptimizerError("La préparation locale a dépassé le délai imparti.");
            const { originalWidth, originalHeight, width, height, bytes } = result;
            if (result.format !== format.slice(6) || !originalMatches(source.width, source.height, originalWidth, originalHeight)
                || typeof originalHeight !== "number" || typeof bytes !== "number" || !Number.isInteger(bytes)
                || bytes < 12 || bytes > maxNativeImageOptimizerBytes) throw new LocalImageOptimizerError(invalidReply);
            const expected = planSize(originalWidth, originalHeight, maximum);
            if (width !== expected.width || height !== expected.height) throw new LocalImageOptimizerError(invalidReply);
            data = new Uint8Array(bytes);
            for (let offset = 0; offset < bytes; offset += chunkBytes) {
                if (offset > 0) await sleep(1);
                if (!ready()) return;
                const size = Math.min(chunkBytes, bytes - offset);
                const length = Math.ceil(size / 3) * 4;
                const chunk = reply(call(id, procedures.read, `${ticket} ${offset}`), length + 64);
                if (chunk.offset !== offset || typeof chunk.data !== "string" || chunk.data.length !== length) throw new LocalImageOptimizerError(invalidReply);
                let part: Uint8Array | undefined;
                try {
                    part = base64.decode(chunk.data);
                    if (part.length !== size) throw new Error();
                    data.set(part, offset);
                } catch { throw new LocalImageOptimizerError(invalidReply); }
                finally { part?.fill(0); }
            }
            if (!ready()) return;
            try {
                const checked = inspectBytes(data);
                if (checked.mime !== format || checked.width !== width || checked.height !== height || checked.sourceMetadata) {
                    throw new Error();
                }
            } catch { throw new LocalImageOptimizerError(invalidReply); }
            const prepared = data;
            data = undefined;
            return { data: prepared, width: expected.width, height: expected.height, originalWidth, originalHeight, mime: format };
        } finally {
            data?.fill(0);
            cancel(job);
            if (running === job) running = undefined;
        }
    }
    return { encode, cancel: () => cancel() };
}
