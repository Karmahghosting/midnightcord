/* SPDX-License-Identifier: GPL-3.0-or-later */

import { base64 } from "@scure/base";

import { bindNativeLibrary, type NativeLibrary, type NativeLibraryLoader } from "./native-library.mts";

interface Native extends NativeLibraryLoader {
    call(library: number, symbol: string, request: string): string | null | undefined;
}
interface Host { platform?: string; native?: Native; }
export type InflateZipMember = (input: Uint8Array, size: number, current: () => boolean) => Promise<Uint8Array | undefined>;

const filename = /^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-native-image-viewer-x64\.dll(?![\s\S])/i;
const prefix = "ZIP1 ";
export const maxZipCompressedBytes = 32 * 1024;
export const maxZipTextBytes = 24 * 1024;

export function createNativeZipInflator({ platform, native }: Host, library: NativeLibrary | null | undefined): InflateZipMember | undefined {
    if (platform !== "windows" || typeof native?.call !== "function") return;
    const load = bindNativeLibrary(native, library, url => filename.test(url));
    if (!load) return;
    const call = native.call.bind(native);
    let loaded: Promise<number> | undefined;

    return async (input, size, current) => {
        if (!current() || !Number.isInteger(size) || size < 1 || size > maxZipTextBytes
            || input.length < 1 || input.length > maxZipCompressedBytes) return;
        let output: Uint8Array | undefined;
        try {
            loaded ??= load().then(id => {
                if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) throw new Error();
                return id;
            }).catch(error => { loaded = undefined; throw error; });
            const id = await loaded;
            if (!current()) return;
            const reply = call(id, "midnightcord_zip_inflate", `${prefix}${size}\n${base64.encode(input)}`);
            if (!current() || typeof reply !== "string" || !reply.startsWith(prefix)
                || reply.length !== prefix.length + Math.ceil(size / 3) * 4) return;
            const packed = reply.slice(prefix.length);
            output = base64.decode(packed);
            if (output.length !== size || base64.encode(output) !== packed) return;
            const result = output;
            output = undefined;
            return result;
        } catch { }
        finally { output?.fill(0); }
    };
}
