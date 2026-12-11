/*
 * Midnightcord port of the CopyFileContents preview and copy action.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const maxBytes = 24 * 1024;
const binaryControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const escapedBytes = Array.from({ length: 256 }, (_, byte) => "%" + byte.toString(16).padStart(2, "0"));

interface CommandContext {
    currentUserId?: string | null;
    options?: Record<string, unknown>;
    reply(text: string): string;
}

interface Host {
    platform?: string;
    settings: {
        define(schema: { copyFileContentsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly copyFileContentsEnabled: boolean; };
    };
    commands?: {
        register(command: {
            name: string;
            description: string;
            options: { name: string; description: string; type: "attachment"; required: boolean; }[];
            execute(args: string, context: CommandContext): Promise<void>;
        }): () => void;
    };
    ui: {
        showSheet?(options: { title: string; text: string; monospace: boolean; highlight: boolean; options: string[]; }): Promise<number>;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onUnload?(cleanup: () => void): void;
    onAccountSwitch?(handler: (accountId: string) => void): void;
}

function decodeText(data: Uint8Array) {
    if (typeof TextDecoder === "function") return new TextDecoder("utf-8", { fatal: true }).decode(data);
    // The pinned QuickJS runtime has no TextDecoder. This path remains strict
    // about UTF-8 rather than turning binary bytes into a plausible text file.
    const bytes = Array.from(data, byte => escapedBytes[byte]).join("");
    return decodeURIComponent(bytes).replace(/^\uFEFF/, "");
}

export function registerCopyFileContents(host: Host, defaults: { enabled?: boolean; } = {}) {
    if (!["windows", "linux", "macos"].includes(host.platform ?? "") || typeof host.commands?.register !== "function"
        || typeof host.ui.showSheet !== "function" || typeof host.ui.copy !== "function" || typeof host.onUnload !== "function") return;
    const register = host.commands.register.bind(host.commands);
    const showSheet = host.ui.showSheet.bind(host.ui);
    const copy = host.ui.copy.bind(host.ui);
    let active = true;
    let activeAccount: string | undefined;
    let previewRevision = 0;
    let unregister: (() => void) | undefined;

    function removeCommand() {
        const remove = unregister;
        unregister = undefined;
        remove?.();
    }

    const settings = host.settings.define({
        copyFileContentsEnabled: {
            type: "switch", title: "Activer la copie des fichiers texte locaux", default: defaults.enabled === true, onChange: refresh
        }
    });

    function canUse(context: CommandContext) {
        return active && settings.copyFileContentsEnabled === true
            && (activeAccount === undefined || activeAccount === context.currentUserId);
    }

    async function inspect(_args: string, context: CommandContext) {
        if (!canUse(context)) return;
        const file = context.options?.fichier;
        if (!file || typeof file !== "object" || !("data" in file) || !(file.data instanceof Uint8Array)) {
            context.reply("Choisis un fichier texte local.");
            return;
        }
        if (file.data.byteLength > maxBytes) {
            context.reply("L’aperçu accepte les fichiers de 24 Kio au maximum.");
            return;
        }

        let text: string;
        try {
            text = decodeText(file.data);
            if (binaryControls.test(text)) throw new Error();
        } catch {
            context.reply("Ce fichier ne contient pas de texte UTF-8 lisible.");
            return;
        }
        if (!text) {
            context.reply("Ce fichier ne contient aucun texte.");
            return;
        }

        const revision = ++previewRevision;
        let choice: number;
        try {
            choice = await showSheet({
                title: "Contenu du fichier texte",
                text,
                monospace: true,
                highlight: false,
                options: ["Copier le texte", "Fermer"]
            });
        } catch {
            if (canUse(context) && revision === previewRevision) context.reply("L’aperçu du fichier n’a pas pu s’ouvrir.");
            return;
        }
        if (choice !== 0 || !canUse(context) || revision !== previewRevision) return;
        try {
            copy(text);
        } catch {
            context.reply("La copie n’a pas abouti.");
            return;
        }
        try { host.ui.toast?.("Contenu copié."); } catch { }
    }

    function refresh() {
        if (!active || settings.copyFileContentsEnabled !== true) {
            previewRevision++;
            removeCommand();
            return;
        }
        unregister ??= register({
            name: "midnightcord-copier-fichier",
            description: "Prévisualiser et copier un fichier texte local",
            options: [{ name: "fichier", type: "attachment", required: true, description: "Fichier texte UTF-8 à ouvrir" }],
            execute: inspect
        });
    }

    host.onAccountSwitch?.(accountId => {
        activeAccount = accountId;
        previewRevision++;
    });
    host.onUnload(() => {
        active = false;
        previewRevision++;
        removeCommand();
    });
    return {
        title: "Copier le contenu d’un fichier",
        description: "Avec /midnightcord-copier-fichier, choisis et prévisualise un fichier texte de cet appareil avant de le copier.",
        refresh
    };
}
