/*
 * Local SecretGuard scanner and optional Unindent formatting for the Discord Edit Message operation.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { unindentCodeBlocks } from "./outgoing-text.mjs";
import { isSnowflake } from "./portable-settings.mjs";
import { describeSecretKinds, inspectSecretText } from "./secret-guard-detector.mjs";

interface EditRequest {
    readonly method: string;
    readonly path: string;
    readonly body: string;
    json(): unknown;
}

type EditResult = false | { body: Record<string, unknown>; } | void;
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type EditSettings = { readonly secretGuardEditsEnabled: boolean; readonly unindentEditsEnabled: boolean; };

interface Host {
    discord?: {
        onRequest?(
            filter: { method: "PATCH"; pathPrefix: string; pathIncludes: string; },
            inspect: (request: EditRequest) => EditResult
        ): () => void;
    };
    settings?: {
        define(schema: Record<keyof EditSettings, Switch>): EditSettings;
    };
    ui?: { toast?(text: string): void; };
    onUnload?(cleanup: () => void): void;
}

const editFilter = { method: "PATCH", pathPrefix: "/channels/", pathIncludes: "/messages/" } as const;
const editPath = /^\/channels\/([^/]+)\/messages\/([^/]+)$/;
const maxJsonLength = 256 * 1024;
const maxDiscordMessageLength = 4_000;
const ordinaryDiscordMessageLength = 2_000;
const invalidEdit = "SecretGuard a bloqué la modification. Le texte n’a pas pu être vérifié.";

export function registerSecretGuardEdits(host: Host) {
    const { discord, settings, ui } = host;
    if (typeof discord?.onRequest !== "function" || typeof settings?.define !== "function" || typeof ui?.toast !== "function"
        || typeof host.onUnload !== "function") return;
    const onRequest = discord.onRequest.bind(discord);
    const toast = ui.toast.bind(ui);
    let active = true;
    let remove: (() => void) | undefined;

    function block(message: string) {
        try { toast(message); } catch { }
        return false as const;
    }

    function inspectContent(text: string) {
        const kinds = inspectSecretText(text);
        if (kinds === "tooLong") return block("SecretGuard a bloqué la modification. Le texte à vérifier est trop long.");
        if (kinds.length) {
            return block(`SecretGuard a bloqué la modification (détection possible de ${describeSecretKinds(kinds)}). Retire le texte sensible avant de réessayer.`);
        }
    }

    function inspectEdit(req: EditRequest): EditResult {
        const protect = options.secretGuardEditsEnabled;
        const trim = options.unindentEditsEnabled;
        if (!active || (!protect && !trim) || req.method.toUpperCase() !== "PATCH") return;
        const match = editPath.exec(req.path.split("?", 1)[0]);
        if (!match || !isSnowflake(match[1]) || !isSnowflake(match[2])) return;

        const unreadable = () => protect ? block(invalidEdit) : undefined;
        try {
            if (typeof req.body !== "string" || req.body.length > maxJsonLength) return unreadable();
            const body = req.json();
            if (!body || typeof body !== "object" || Array.isArray(body)) return unreadable();
            if (!("content" in body) || !Object.hasOwn(body, "content") || body.content === null) return;
            if (typeof body.content !== "string") return unreadable();

            const original = body.content;
            if (protect && inspectContent(original) === false) return false;
            if (!trim || original.length > maxDiscordMessageLength || !original.includes("\n")) return;

            const content = unindentCodeBlocks(original);
            // Expanding tabs must not require a higher message limit than the current text.
            if (content === original || content.length > Math.max(ordinaryDiscordMessageLength, original.length)) return;
            if (protect && inspectContent(content) === false) return false;
            return { body: { ...body, content } };
        } catch { return unreadable(); }
    }

    function refresh() {
        if (active && (options.secretGuardEditsEnabled || options.unindentEditsEnabled)) {
            remove ??= onRequest(editFilter, inspectEdit);
        } else if (remove) {
            const previous = remove;
            remove = undefined;
            previous();
        }
    }

    const options = settings.define({
        secretGuardEditsEnabled: {
            type: "switch", title: "Bloquer les secrets dans les modifications de messages", default: true, onChange: refresh
        },
        unindentEditsEnabled: {
            type: "switch", title: "Unindent : retirer l’indentation des blocs de code modifiés", default: false, onChange: refresh
        }
    });
    host.onUnload(() => {
        active = false;
        refresh();
    });
    refresh();
}
