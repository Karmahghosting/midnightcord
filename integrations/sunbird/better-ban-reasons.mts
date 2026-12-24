/*
 * Midnightcord port of BetterBanReasons by Inbestigator and yonn2222.
 * Copyright (c) 2024 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Menu = { target: string; id: string; userId?: string; currentUserId: string | null; };
type Site = { owner: string; guild: string; channel: string | null; user: string; };
type Scope = { owner: string; selection?: Site; };
type Reason = { text: string; deleteSeconds: number | null; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text"; text: string; }
    | { type: "code"; title: string; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; };
type View = { page?: { revoke(): void; }; };
type Guard = <Args extends unknown[]>(callback: (...args: Args) => void) => (...args: Args) => void;

interface Host {
    settings: { define(schema: {
        betterBanReasonsEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
        betterBanReasonsManage: { type: "button"; title: string; onPress(): void; };
    }): { readonly betterBanReasonsEnabled: boolean; }; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    discord?: { foregroundUser?(): string | null; };
    ui?: {
        currentPlace?(): { currentUserId?: string | null; guildId?: string | null; channelId?: string | null; };
        addMenuAction?(options: {
            target: "user"; label: string; visible(context: Menu): boolean; onPress(context: Menu): void;
        }): () => void;
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose(): void; }): { revoke(): void; };
        copy?(text: string): void;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (account: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const manageTitle = "Gérer les motifs de bannissement locaux";
const copyTitle = "Copier un motif de bannissement";
const unavailable = "Impossible de vérifier les motifs locaux de ce compte.";
const storagePrefix = "midnightcord.better-ban-reasons.v1:";
const limit = 32;
const maxLength = 512;
const perPage = 5;
const durations = new Map<number | null, string>([
    [null, "Par défaut dans Discord"], [0, "Ne rien supprimer"], [3600, "Dernière heure"],
    [21600, "6 dernières heures"], [43200, "12 dernières heures"], [86400, "24 dernières heures"],
    [259200, "3 derniers jours"], [604800, "7 derniers jours"]
]);

function clean(value: unknown): string | undefined {
    if (typeof value !== "string" || value.length > maxLength || /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u.test(value)) return;
    const text = value.trim();
    if (text && /[^\p{Cf}\s]/u.test(text)) return text;
}

// The reason texts stay outside settings, portable preferences and menu labels.
// Store only a reusable list for the authoring account, never the selected user.
function decode(owner: string, value: unknown): Reason[] {
    if (value === undefined) return [];
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const row = value as { owner?: unknown; reasons?: unknown; deleteSeconds?: unknown; };
    if (row.owner !== owner || !Array.isArray(row.reasons) || row.reasons.length > limit) throw new Error();
    if (row.deleteSeconds !== undefined && (!Array.isArray(row.deleteSeconds)
        || row.deleteSeconds.length !== row.reasons.length)) throw new Error();
    const reasons: Reason[] = [];
    for (const [index, reason] of row.reasons.entries()) {
        const seconds = row.deleteSeconds === undefined ? null : row.deleteSeconds[index];
        if (typeof reason !== "string" || clean(reason) !== reason || reasons.some(r => r.text === reason)
            || !durations.has(seconds)) throw new Error();
        reasons.push({ text: reason, deleteSeconds: seconds });
    }
    return reasons;
}

function equal(a: readonly Reason[], b: readonly Reason[]) {
    return a.length === b.length && a.every((value, i) =>
        value.text === b[i].text && value.deleteSeconds === b[i].deleteSeconds);
}

export function registerBetterBanReasons(host: Host, defaults: { enabled?: boolean; } = {}) {
    const { ui, storage, discord } = host;
    if (ui?.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.addMenuAction !== "function" || typeof ui.copy !== "function"
        || typeof discord?.foregroundUser !== "function" || typeof storage?.get !== "function"
        || typeof storage.set !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const foreground = discord.foregroundUser.bind(discord);
    const place = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const copy = ui.copy.bind(ui);
    const records = storage;
    let active = true;
    let expected: string | null | undefined;
    let offered: Site | undefined;
    let current: View | undefined;
    const settings = host.settings.define({
        betterBanReasonsEnabled: {
            type: "switch", title: "Activer les motifs de bannissement locaux",
            default: defaults.enabled === true, onChange: reset
        },
        betterBanReasonsManage: { type: "button", title: manageTitle, onPress: manage }
    });

    function notice(text: string) { try { ui?.toast?.(text); } catch { } }
    function close() {
        const previous = current;
        current = undefined;
        try { previous?.page?.revoke(); } catch { }
    }
    function reset() { offered = undefined; close(); }

    function here() {
        if (!active || settings.betterBanReasonsEnabled !== true) return;
        try {
            const { currentUserId: owner, guildId: guild = null, channelId: channel = null } = place();
            if (isSnowflake(owner) && (expected === undefined || expected === owner) && foreground() === owner
                && (guild === null || isSnowflake(guild)) && (channel === null || isSnowflake(channel))) {
                return { owner, guild, channel };
            }
        } catch { }
    }
    function select(context: Menu): Site | undefined {
        const at = here();
        if (at?.guild && context?.target === "user" && context.currentUserId === at.owner
            && isSnowflake(context.id) && context.id !== at.owner && (context.userId === undefined || context.userId === context.id))
            return { owner: at.owner, guild: at.guild, channel: at.channel, user: context.id };
    }
    function valid(scope: Scope) {
        const at = here();
        return at?.owner === scope.owner && (!scope.selection
            || (at.guild === scope.selection.guild && at.channel === scope.selection.channel));
    }
    function read(owner: string) {
        return decode(owner, records.get(storagePrefix + owner));
    }

    function show(scope: Scope, reasons: Reason[], build: (guard: Guard) => Section[]) {
        close();
        if (!valid(scope)) return;
        const view: View = current = {};
        const guard: Guard = action => (...args) => {
            if (current !== view || !view.page) return;
            if (!valid(scope)) { close(); return; }
            try {
                const fresh = read(scope.owner);
                if (current !== view || !valid(scope)) return;
                if (!equal(fresh, reasons)) {
                    close();
                    return notice("La liste a changé. Ouvre-la à nouveau.");
                }
                action(...args);
            } catch {
                if (current === view) close();
                notice(unavailable);
            }
        };
        try {
            const page = open({
                title: scope.selection ? copyTitle : manageTitle,
                sections: build(guard),
                onClose() { if (current === view) current = undefined; }
            });
            if (current === view && valid(scope)) view.page = page;
            else page.revoke();
        } catch {
            if (current === view) close();
            notice("Impossible d’afficher les motifs locaux.");
        }
    }

    function save(scope: Scope, reasons: Reason[], offset: number) {
        if (scope.selection || !valid(scope)) return;
        const deleteSeconds = reasons.map(r => r.deleteSeconds);
        records.set(storagePrefix + scope.owner, {
            owner: scope.owner, reasons: reasons.map(r => r.text),
            ...(deleteSeconds.some(value => value !== null) ? { deleteSeconds } : {})
        });
        if (!valid(scope) || !equal(read(scope.owner), reasons)) {
            close();
            return notice(unavailable);
        }
        list(scope, reasons, Math.min(offset, Math.floor(Math.max(0, reasons.length - 1) / perPage) * perPage));
    }

    function duration(scope: Scope, reasons: Reason[], index: number, offset: number) {
        show(scope, reasons, guard => [
            { type: "text", text: "Période de suppression à reporter dans Discord. Aucun message ne sera supprimé ici." },
            { type: "code", title: durations.get(reasons[index].deleteSeconds)!, text: reasons[index].text },
            ...Array.from(durations, ([deleteSeconds, label]): Section => ({
                type: "buttons", buttons: [{ label, onPress: guard(() => save(scope, reasons.map((reason, i) =>
                    i === index ? { ...reason, deleteSeconds } : reason), offset)) }]
            })),
            { type: "buttons", buttons: [{ label: "Retour", onPress: guard(() => edit(scope, reasons, index, offset)) }] }
        ]);
    }

    function edit(scope: Scope, reasons: Reason[], index: number, offset: number) {
        show(scope, reasons, guard => [
            {
                type: "input", label: "Modifier le motif et valider", initial: reasons[index].text, maxLength,
                onSubmit: guard(value => replace(scope, reasons, value, index, offset))
            },
            { type: "buttons", buttons: [
                { label: "Retour", onPress: guard(() => list(scope, reasons, offset)) },
                { label: "Période de suppression…", onPress: guard(() => duration(scope, reasons, index, offset)) },
                { label: "Supprimer…", onPress: guard(() => show(scope, reasons, confirm => [
                    { type: "code", title: "Supprimer ce motif local ?", text: reasons[index].text },
                    { type: "buttons", buttons: [
                        { label: "Annuler", onPress: confirm(() => list(scope, reasons, offset)) },
                        { label: "Supprimer", onPress: confirm(() => save(scope, reasons.filter((_, i) => i !== index), offset)) }
                    ] }
                ])) }
            ] }
        ]);
    }

    function replace(scope: Scope, reasons: Reason[], value: unknown, index: number, offset: number) {
        const text = clean(value);
        if (!text) return notice("Saisis un motif sur une ligne, jusqu’à 512 caractères.");
        if (reasons.some((reason, i) => reason.text === text && i !== index)) return notice("Ce motif existe déjà.");
        const next = [...reasons];
        next[index] = { text, deleteSeconds: reasons[index]?.deleteSeconds ?? null };
        save(scope, next, offset);
    }

    function copyReason(value: unknown, seconds: number | null) {
        const text = clean(value);
        if (!text) return notice("Saisis un motif sur une ligne, jusqu’à 512 caractères.");
        try { copy(text); } catch { return notice("Copie impossible."); }
        close();
        notice(seconds === null ? "Motif copié." : "Motif copié. À sélectionner dans Discord · " + durations.get(seconds));
    }

    function list(scope: Scope, reasons: Reason[], offset = 0) {
        show(scope, reasons, guard => {
            const sections: Section[] = [{ type: "text", text: scope.selection
                ? "Copie uniquement le texte dans le presse-papiers. Aucune action sur le membre."
                : "Motifs enregistrés localement pour ce compte. Valide la saisie pour enregistrer." }];
            if (!scope.selection && reasons.length < limit) sections.push({
                type: "input", label: "Ajouter un motif", initial: "", maxLength,
                onSubmit: guard(value => replace(scope, reasons, value, reasons.length, Math.floor(reasons.length / perPage) * perPage))
            });
            if (scope.selection && !reasons.length) sections.push({
                type: "text", text: "Ajoute un premier motif dans les paramètres de BetterBanReasons."
            });
            for (let i = offset; i < Math.min(offset + perPage, reasons.length); i++) {
                const { text, deleteSeconds } = reasons[i];
                sections.push({ type: "code", title: "Motif " + (i + 1) + " · " + durations.get(deleteSeconds), text });
                const button: Button = scope.selection ? {
                    label: "Copier", onPress: guard(() => copyReason(text, deleteSeconds))
                } : { label: "Modifier", onPress: guard(() => edit(scope, reasons, i, offset)) };
                sections.push({ type: "buttons", buttons: [button] });
            }
            const buttons: Button[] = [];
            if (scope.selection) buttons.push({
                label: "Motif libre…", onPress: guard(() => show(scope, reasons, once => [
                    { type: "input", label: "Valide pour copier sans enregistrer", initial: "", maxLength,
                        onSubmit: once(value => copyReason(value, null)) },
                    { type: "buttons", buttons: [{ label: "Retour", onPress: once(() => list(scope, reasons, offset)) }] }
                ]))
            });
            if (offset > 0) buttons.push({ label: "Page précédente", onPress: guard(() => list(scope, reasons, offset - perPage)) });
            if (offset + perPage < reasons.length) buttons.push({ label: "Page suivante", onPress: guard(() => list(scope, reasons, offset + perPage)) });
            if (buttons.length) sections.push({ type: "buttons", buttons });
            return sections;
        });
    }

    function load(scope: Scope) {
        reset();
        if (!valid(scope)) return;
        try { list(scope, read(scope.owner)); } catch { notice(unavailable); }
    }

    function manage() {
        const at = here();
        if (at) load({ owner: at.owner });
    }

    const remove = ui.addMenuAction({
        target: "user", label: copyTitle,
        visible(context) {
            offered = select(context);
            return offered !== undefined;
        },
        onPress(context) {
            const before = offered;
            offered = undefined;
            const after = select(context);
            if (before && after && before.owner === after.owner && before.guild === after.guild
                && before.channel === after.channel && before.user === after.user) load({ owner: after.owner, selection: after });
        }
    });
    host.onAccountSwitch(account => { expected = account; reset(); });
    host.onUnload(() => { active = false; reset(); remove(); });
    return {
        title: "BetterBanReasons",
        description: "Prépare des motifs locaux et copie celui de ton choix depuis le menu d’un membre.",
        buttons: [{ label: manageTitle, onPress: manage }]
    };
}
