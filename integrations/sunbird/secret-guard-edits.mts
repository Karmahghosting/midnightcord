/*
 * Local SecretGuard scanner for the documented Discord Edit Message operation.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";
import { describeSecretKinds, inspectSecretText } from "./secret-guard-detector.mjs";

interface EditRequest {
    readonly method: string;
    readonly path: string;
    readonly body: string;
    json(): unknown;
}

interface Host {
    discord?: {
        onRequest?(
            filter: { method: "PATCH"; pathPrefix: string; pathIncludes: string; },
            inspect: (request: EditRequest) => false | void
        ): () => void;
    };
    settings?: {
        define(schema: { secretGuardEditsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }):
        { readonly secretGuardEditsEnabled: boolean; };
    };
    ui?: { toast?(text: string): void; };
    onUnload?(cleanup: () => void): void;
}

const editFilter = { method: "PATCH", pathPrefix: "/channels/", pathIncludes: "/messages/" } as const;
const editPath = /^\/channels\/([^/]+)\/messages\/([^/]+)$/;
const maxJsonLength = 256 * 1024;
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

    function inspectEdit(req: EditRequest) {
        if (!active || !options.secretGuardEditsEnabled || req.method.toUpperCase() !== "PATCH") return;
        const match = editPath.exec(req.path.split("?", 1)[0]);
        if (!match || !isSnowflake(match[1]) || !isSnowflake(match[2])) return;

        try {
            if (req.body.length > maxJsonLength) return block(invalidEdit);
            const body = req.json();
            if (!body || typeof body !== "object" || Array.isArray(body)) return block(invalidEdit);
            if (!("content" in body) || !Object.hasOwn(body, "content") || body.content === null) return;
            if (typeof body.content !== "string") return block(invalidEdit);
            const kinds = inspectSecretText(body.content);
            if (kinds === "tooLong") return block("SecretGuard a bloqué la modification. Le texte à vérifier est trop long.");
            if (kinds.length) {
                return block(`SecretGuard a bloqué la modification (détection possible de ${describeSecretKinds(kinds)}). Retire le texte sensible avant de réessayer.`);
            }
        } catch { return block(invalidEdit); }
    }

    function refresh() {
        if (active && options.secretGuardEditsEnabled) {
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
        }
    });
    host.onUnload(() => {
        active = false;
        refresh();
    });
    refresh();
}
