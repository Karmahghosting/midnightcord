/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { base64 } from "@scure/base";

import * as detectorModule from "../../src/midnightcordplugins/secretGuard/detector.ts";
import type { SecretKind } from "../../src/midnightcordplugins/secretGuard/detector.ts";

const detectorCommonJs: Pick<typeof detectorModule, "scanSecrets"> | undefined = Reflect.get(detectorModule, "default");
const { scanSecrets } = detectorCommonJs ?? detectorModule;

interface Host {
    settings: {
        define(schema: { secretGuardEnabled: { type: "switch"; title: string; default: boolean; }; }): { readonly secretGuardEnabled: boolean; };
    };
    messages: { onSend(interceptor: (text: string, context?: SendContext) => string | false | void): () => void; };
    ui: { toast(text: string): void; };
}
interface SendContext { currentUserId?: string | null; channelId?: string | null; }

const labels: Record<SecretKind, string> = {
    discord: "jeton Discord",
    apiKey: "clé API",
    privateKey: "clé privée",
    assignment: "valeur sensible",
    credentialUrl: "identifiants dans une URL"
};

const decodeBase64 = (padded: string) => String.fromCharCode(...base64.decode(padded));

export function registerSecretGuard(host: Host, defaults: { enabled?: boolean; } = {},
    transform?: (text: string, context?: SendContext) => string) {
    const settings = host.settings.define({
        secretGuardEnabled: {
            type: "switch",
            title: "Bloquer les secrets dans le texte envoyé",
            default: defaults.enabled === true
        }
    });

    function block(message: string) {
        try { host.ui.toast(message); } catch { }
        return false as const;
    }

    function inspect(text: string) {
        let result;
        try {
            result = scanSecrets(text, decodeBase64);
        } catch {
            return block("SecretGuard a bloqué l’envoi. Le texte n’a pas pu être vérifié.");
        }
        if (result.tooLong) return block("SecretGuard a bloqué l’envoi. Le texte à vérifier est trop long.");
        if (result.findings.length) {
            const types = result.findings.map(({ kind }) => labels[kind]).join(", ");
            return block(`SecretGuard a bloqué l’envoi (détection possible de ${types}). Retire le texte sensible avant de réessayer.`);
        }
    }

    host.messages.onSend((text, context) => {
        if (settings.secretGuardEnabled && inspect(text) === false) return false;
        if (typeof text !== "string" || !transform) return;
        const next = transform(text, context);
        if (next === text) return;
        if (settings.secretGuardEnabled && inspect(next) === false) return false;
        return next;
    });

    return {
        title: "SecretGuard",
        description: "Analyse le texte au moment de l’envoi et bloque les secrets détectés. Active la protection dans les réglages Midnightcord de Sunbird."
    };
}
