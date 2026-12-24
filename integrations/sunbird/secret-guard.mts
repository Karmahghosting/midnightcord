/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sha256 } from "@noble/hashes/sha2";
import { base64 } from "@scure/base";

import type { SecretKind } from "../../src/midnightcordplugins/secretGuard/detector.ts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { describeSecretKinds, inspectSecretText } from "./secret-guard-detector.mjs";

interface Host {
    settings: {
        define(schema: { secretGuardEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; }; }): { readonly secretGuardEnabled: boolean; };
    };
    messages: { onSend(interceptor: (text: string, context?: SendContext) => string | false | void): () => void; };
    ui: {
        currentPlace?(): SendContext;
        toast(text: string): void;
        choose?(options: { title: string; message: string; options: string[]; }): Promise<number>;
    };
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}
interface SendContext { currentUserId?: string | null; channelId?: string | null; }
interface Attempt {
    account: string;
    channel: string;
    digest: string;
    openedAt: number;
    approved: boolean;
}

const approvalMs = 30_000;

function exactDigest(original: string, transformed: string) {
    // Hash the exact JS code units, including lone surrogates, without depending on web codecs.
    const bytes = new Uint8Array(4 + (original.length + transformed.length) * 2);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, original.length);
    for (let index = 0; index < original.length; index++) view.setUint16(4 + index * 2, original.charCodeAt(index));
    for (let index = 0; index < transformed.length; index++) view.setUint16(4 + (original.length + index) * 2, transformed.charCodeAt(index));
    try { return base64.encode(sha256(bytes)); } finally { bytes.fill(0); }
}

function scopeFrom(ui: Host["ui"], context: SendContext | undefined) {
    try {
        const channel = context?.channelId;
        if (!context || !isSnowflake(channel)) return;
        const account = resolveSunbirdCommandAccount(ui, context);
        if (account) return { account, channel };
    } catch { }
}

export function registerSecretGuard(host: Host, defaults: { enabled?: boolean; } = {},
    transform?: (text: string, context?: SendContext) => string,
    accepted?: (text: string, context?: SendContext) => string) {
    let active = true;
    let attempt: Attempt | undefined;
    const invalidate = () => { attempt = undefined; };
    const choose = host.onAccountSwitch && host.onUnload && host.ui.choose?.bind(host.ui);
    const settings = host.settings.define({
        secretGuardEnabled: {
            type: "switch",
            title: "Bloquer les secrets dans le texte envoyé",
            default: defaults.enabled === true,
            onChange: invalidate
        }
    });

    function notice(message: string) {
        try { host.ui.toast(message); } catch { }
    }

    function block(message: string) {
        invalidate();
        notice(message);
        return false as const;
    }

    function inspect(text: string) {
        try {
            const result = inspectSecretText(text);
            if (result === "tooLong") return block("SecretGuard a bloqué l’envoi. Le texte à vérifier est trop long.");
            return result;
        } catch {
            return block("SecretGuard a bloqué l’envoi. Le texte n’a pas pu être vérifié.");
        }
    }

    const fresh = ({ openedAt }: Attempt) => {
        const now = Date.now();
        return now >= openedAt && now - openedAt < approvalMs;
    };

    async function prompt(current: Attempt, types: string) {
        try {
            const choice = await choose?.({
                title: "SecretGuard",
                message: `Informations sensibles possibles (${types}). Si tu confirmes, tu peux réessayer une seule fois avec le même message dans ce salon.`,
                options: ["Annuler", "Autoriser ce message"]
            });
            if (attempt !== current) return;
            if (choice !== 1 || !active || !settings.secretGuardEnabled || !fresh(current)) return invalidate();
            if (resolveSunbirdCommandAccount(host.ui, { currentUserId: current.account, channelId: current.channel }) !== current.account) {
                return invalidate();
            }
            current.approved = true;
            notice("Ce message exact peut être renvoyé une fois dans les 30 secondes suivant l’avertissement.");
        } catch {
            if (attempt === current) block("SecretGuard a bloqué l’envoi. La confirmation est indisponible.");
        }
    }

    function hardBlock(kinds: SecretKind[]) {
        const types = describeSecretKinds(kinds);
        return block(`SecretGuard a bloqué l’envoi (détection possible de ${types}). Retire le texte sensible avant de réessayer.`);
    }

    const remove = host.messages.onSend((text, context) => {
        if (!active) return;
        function finish(value: string) {
            const result = accepted ? accepted(value, context) : value;
            return result === text ? undefined : result;
        }
        if (!settings.secretGuardEnabled) {
            invalidate();
            if (typeof text !== "string" || !transform) return;
            const next = transform(text, context);
            return finish(next);
        }

        const before = inspect(text);
        if (before === false) return false;
        let scope = before.length && choose ? scopeFrom(host.ui, context) : undefined;
        if (before.length && !scope) return hardBlock(before);

        let next: string;
        try { next = transform ? transform(text, context) : text; }
        catch { return block("SecretGuard a bloqué l’envoi. Le texte transformé n’a pas pu être vérifié."); }
        const after = next === text ? before : inspect(next);
        if (after === false) return false;
        if (!before.length && !after.length) {
            invalidate();
            return finish(next);
        }

        const kinds = [...new Set([...before, ...after])];
        if (!scope && choose) scope = scopeFrom(host.ui, context);
        if (!scope) return hardBlock(kinds);
        let digest: string;
        try { digest = exactDigest(text, next); }
        catch { return block("SecretGuard a bloqué l’envoi. Le texte n’a pas pu être vérifié."); }
        if (attempt && fresh(attempt) && attempt.account === scope.account && attempt.channel === scope.channel && attempt.digest === digest) {
            if (!attempt.approved) return false;
            invalidate();
            return finish(next);
        }
        const current = { ...scope, digest, openedAt: Date.now(), approved: false };
        attempt = current;
        void prompt(current, describeSecretKinds(kinds));
        return false;
    });
    host.onAccountSwitch?.(invalidate);
    host.onUnload?.(() => {
        active = false;
        invalidate();
        try { remove(); } catch { }
    });

    return {
        title: "SecretGuard",
        description: "Analyse le texte au moment de l’envoi. Si un secret est détecté, le message est bloqué et peut être confirmé sur les clients compatibles."
    };
}
