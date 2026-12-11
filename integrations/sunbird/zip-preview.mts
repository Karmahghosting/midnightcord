/*
 * Midnightcord port of the ZipPreview archive listing.
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { strFromU8 } from "fflate";

const maxArchiveBytes = 16 * 1024 * 1024;
const maxEntries = 1_000;
const maxDisplayLength = 28_000;
const maxNameBytes = 4_096;
const endSignature = 0x06054b50;
const directorySignature = 0x02014b50;
const localSignature = 0x04034b50;
const zip64Value = 0xffffffff;

interface Host {
    platform?: string;
    settings: {
        define(schema: { zipPreviewEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly zipPreviewEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: { name: string; description: string; type: "attachment"; required: boolean; }[];
            execute(args: string, context: { options?: Record<string, unknown>; reply(text: string): string; }): Promise<void>;
        }): () => void;
    };
    ui: { showSheet?(options: { title: string; text: string; monospace: boolean; highlight: boolean; options: string[]; }): Promise<number>; };
    onUnload?(cleanup: () => void): void;
}

interface Entry {
    name: string;
    size: number;
}

class ArchiveLimit extends Error { }

function findEnd(view: DataView) {
    const earliest = Math.max(0, view.byteLength - 22 - 0xffff);
    for (let offset = view.byteLength - 22; offset >= earliest; offset--) {
        if (view.getUint32(offset, true) === endSignature && offset + 22 + view.getUint16(offset + 20, true) === view.byteLength) {
            return offset;
        }
    }
    throw new Error();
}

// Walk only validated ZIP32 directory headers. Compressed file data is never
// inflated, even for an archive advertising a huge size after decompression.
function readDirectory(data: Uint8Array): Entry[] {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const end = findEnd(view);
    const count = view.getUint16(end + 10, true);
    const size = view.getUint32(end + 12, true);
    const start = view.getUint32(end + 16, true);
    if (view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
        || view.getUint16(end + 8, true) !== count || size === zip64Value || start === zip64Value || count > maxEntries) {
        throw new ArchiveLimit();
    }
    if (start + size !== end) throw new Error();

    let offset = start;
    const entries: Entry[] = [];
    for (let index = 0; index < count; index++) {
        if (offset + 46 > end || view.getUint32(offset, true) !== directorySignature) throw new Error();
        const flags = view.getUint16(offset + 8, true);
        const compressedSize = view.getUint32(offset + 20, true);
        const originalSize = view.getUint32(offset + 24, true);
        const nameLength = view.getUint16(offset + 28, true);
        const extraLength = view.getUint16(offset + 30, true);
        const commentLength = view.getUint16(offset + 32, true);
        const localOffset = view.getUint32(offset + 42, true);
        if (view.getUint16(offset + 34, true) !== 0 || compressedSize === zip64Value || originalSize === zip64Value
            || localOffset === zip64Value || nameLength > maxNameBytes) throw new ArchiveLimit();
        const nameStart = offset + 46;
        const nextOffset = nameStart + nameLength + extraLength + commentLength;
        if (!nameLength || nextOffset > end || localOffset + 30 > start
            || view.getUint32(localOffset, true) !== localSignature) throw new Error();
        const localStart = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
        if (localStart + compressedSize > start) throw new Error();

        const name = strFromU8(data.subarray(nameStart, nameStart + nameLength), (flags & 0x0800) === 0)
            .replaceAll("\\", "/");
        if (!name.endsWith("/")) entries.push({ name, size: originalSize });
        offset = nextOffset;
    }
    if (offset !== end) throw new Error();
    return entries.sort((left, right) => left.name.localeCompare(right.name));
}

function displayName(name: string) {
    const clean = name.replace(/[\p{C}\u2028\u2029]/gu, "\uFFFD");
    const characters = Array.from(clean);
    return characters.length > 200 ? characters.slice(0, 199).join("") + "…" : clean;
}

function renderDirectory(entries: Entry[]) {
    if (!entries.length) return "L’archive ne contient aucun fichier.";
    let text = entries.length === 1 ? "1 fichier" : entries.length + " fichiers";
    for (const [index, entry] of entries.entries()) {
        const line = "\n" + displayName(entry.name) + "  ·  " + entry.size + " o";
        if (text.length + line.length > maxDisplayLength) {
            return text + "\n… " + (entries.length - index) + " entrées masquées.";
        }
        text += line;
    }
    return text;
}

export function registerZipPreview(host: Host, defaults: { enabled?: boolean; } = {}) {
    if (!["windows", "linux", "macos"].includes(host.platform ?? "") || typeof host.commands?.register !== "function"
        || typeof host.ui.showSheet !== "function" || typeof host.onUnload !== "function") return;
    const register = host.commands.register.bind(host.commands);
    const showSheet = host.ui.showSheet.bind(host.ui);
    let active = true;
    let unregister: (() => void) | undefined;

    function removeCommand() {
        const remove = unregister;
        unregister = undefined;
        remove?.();
    }

    const settings = host.settings.define({
        zipPreviewEnabled: {
            type: "switch", title: "Activer l’aperçu local des archives ZIP", default: defaults.enabled === true, onChange: refresh
        }
    });

    function refresh() {
        if (!active || settings.zipPreviewEnabled !== true) {
            removeCommand();
            return;
        }
        unregister ??= register({
            name: "midnightcord-zip",
            description: "Lister localement les fichiers d’une archive ZIP",
            options: [{ name: "fichier", type: "attachment", required: true, description: "Archive ZIP locale à examiner" }],
            async execute(_args, context) {
                if (!active || settings.zipPreviewEnabled !== true) return;
                const file = context.options?.fichier;
                if (!file || typeof file !== "object" || !("data" in file) || !(file.data instanceof Uint8Array)
                    || !("filename" in file) || typeof file.filename !== "string" || !/\.zip$/i.test(file.filename)) {
                    context.reply("Choisis un fichier ZIP local.");
                    return;
                }
                if (file.data.byteLength > maxArchiveBytes) {
                    context.reply("L’archive dépasse 16 Mio.");
                    return;
                }

                let entries: Entry[];
                try { entries = readDirectory(file.data); }
                catch (error) {
                    context.reply(error instanceof ArchiveLimit
                        ? "Cet aperçu accepte les ZIP classiques en un seul fichier, avec 1 000 entrées au maximum."
                        : "L’archive ZIP est illisible.");
                    return;
                }
                try {
                    await showSheet({
                        title: "Contenu de l’archive ZIP",
                        text: renderDirectory(entries),
                        monospace: true,
                        highlight: false,
                        options: ["Fermer"]
                    });
                } catch {
                    if (active && settings.zipPreviewEnabled === true) context.reply("L’aperçu ZIP n’a pas pu s’ouvrir.");
                }
            }
        });
    }

    host.onUnload(() => {
        active = false;
        removeCommand();
    });
    return {
        title: "Aperçu ZIP",
        description: "La commande /midnightcord-zip liste le contenu d’une archive choisie sur cet appareil.",
        refresh
    };
}
