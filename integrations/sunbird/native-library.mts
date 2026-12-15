/* SPDX-License-Identifier: GPL-3.0-or-later */

export type NativeLibrary =
    | { url: string; sha256: string; cached?: never; }
    | { cached: true; sha256: string; url?: never; };

export interface NativeLibraryLoader {
    load?(url: string, sha256: string): Promise<number>;
    loadCached?(sha256: string): Promise<number>;
}

const hash = /^[a-f0-9]{64}(?![\s\S])/u;

export function bindNativeLibrary(native: NativeLibraryLoader | undefined, library: NativeLibrary | null | undefined,
    allowedRemote: (url: string) => boolean): (() => Promise<number>) | undefined {
    if (!native || !library || typeof library !== "object"
        || typeof library.sha256 !== "string" || !hash.test(library.sha256)) return;
    const { sha256 } = library;

    if ("cached" in library) {
        if (library.cached !== true || "url" in library || typeof native.loadCached !== "function") return;
        const loadCached = native.loadCached.bind(native);
        return async () => loadCached(sha256);
    }

    const { url } = library;
    if (typeof url !== "string" || typeof native.load !== "function" || !allowedRemote(url)) return;
    const load = native.load.bind(native);
    return async () => load(url, sha256);
}
