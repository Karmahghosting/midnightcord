/*
 * Midnightcord port of the Ingtoninator plugin.
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { transformOutsideCode } from "./outgoing-text.mjs";

type Mode = "active" | "paused";
type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type ComposerButton = (() => void) & { update(patch: { label?: string; tint?: number | null; }): void; };

interface Host {
    settings: {
        define(schema: {
            ingtoninatorEnabled: Switch;
            ingtoninatorMode: {
                type: "select"; title: string; default: Mode; options: { value: Mode; label: string; }[]; onChange(): void;
            };
            ingtoninatorShowIcon: Switch;
        }): {
            readonly ingtoninatorEnabled: boolean;
            ingtoninatorMode: Mode;
            readonly ingtoninatorShowIcon: boolean;
        };
    };
    ui?: {
        addComposerButton?(options: {
            icon: string; label: string; tint?: number; backpackId?: string; backpackLabel?: string; onPress(): void;
        }): ComposerButton;
    };
    onUnload?(cleanup: () => void): void;
}

interface Defaults {
    enabled?: boolean;
    isEnabled?: boolean;
    showIcon?: boolean;
}

const tokens = new RegExp([
    /\\[^\s]+|<[^<>\r\n]{1,2048}>/.source,
    /!?\[(?:\\[^\r\n]|[^\[\]\\\r\n]|\[[^\[\]\r\n]{0,1024}\]){0,1024}\]\((?:\\[^\r\n]|[^()\\\r\n]|\([^()\r\n]{0,2048}\)){0,2048}\)/.source,
    /\b(?:[a-z][a-z0-9+.-]{0,20}:\/\/|www\.|discord\.(?:gg|com)\/)[^\s<>`]+/.source,
    /[\p{L}\p{N}_.+-]{1,64}@[\p{L}\p{N}.-]{1,253}\.[a-z]{2,63}\b/u.source,
    /[@#][\p{L}\p{N}_](?:[\p{L}\p{M}\p{N}_-]|\.(?=[\p{L}\p{N}_])){0,80}|:[a-z0-9_]{2,32}:/u.source,
    /([\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*)/u.source
].join("|"), "giu");
const suffixes = [
    ["INGTON", ""], ["INGTO", "N"], ["INGT", "ON"], ["ING", "TON"], ["IN", "GTON"], ["I", "NGTON"]
] as const;
const icon = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 5h8M9 5v14M5 19h8m3-7h5m-2.5-2.5v5"/></svg>';
const standardMessageLimit = 2_000;
const extendedMessageLimit = 4_000;
const enabledLabel = "Mettre Ingtoninator en pause";
const pausedLabel = "Reprendre Ingtoninator";
const enabledTint = 0xff23a559;

function isEligible(word: string) {
    return /^\p{L}[\p{L}\p{M}]*$/u.test(word) && !/^i$/i.test(word) && !/[aeouy]$/i.test(word);
}

function addIngton(text: string, random: () => number) {
    const choices: { span: number; offset: number; word: string; }[] = [];
    let span = 0;
    transformOutsideCode(text, plain => {
        for (const match of plain.matchAll(tokens)) {
            const word = match[1];
            if (word && isEligible(word)) choices.push({ span, offset: match.index + word.length, word });
        }
        span++;
        return plain;
    });
    if (!choices.length) return text;
    const choice = choices[Math.floor(random() * choices.length)];
    if (!choice) return text;
    const upper = choice.word.toUpperCase();
    const suffix = suffixes.find(([ending]) => upper.endsWith(ending))?.[1] ?? "INGTON";
    const insertion = choice.word === upper ? suffix : suffix.toLowerCase();
    const limit = text.length <= standardMessageLimit ? standardMessageLimit : extendedMessageLimit;
    if (!insertion || text.length + insertion.length > limit) return text;
    span = 0;
    return transformOutsideCode(text, plain => span++ === choice.span
        ? plain.slice(0, choice.offset) + insertion + plain.slice(choice.offset)
        : plain);
}

export function registerIngtoninator(host: Host, defaults: Defaults = {}, random = Math.random) {
    let active = true;
    let button: ComposerButton | undefined;
    const settings = host.settings.define({
        ingtoninatorEnabled: {
            type: "switch", title: "Activer Ingtoninator", default: defaults.enabled === true, onChange: refresh
        },
        ingtoninatorMode: {
            type: "select", title: "Mode Ingtoninator", default: defaults.isEnabled === false ? "paused" : "active", onChange: refresh,
            options: [{ value: "active", label: "Actif" }, { value: "paused", label: "En pause" }]
        },
        ingtoninatorShowIcon: {
            type: "switch", title: "Afficher le bouton Ingtoninator dans la zone de message", default: defaults.showIcon !== false, onChange: refresh
        }
    });

    function removeButton() {
        const previous = button;
        button = undefined;
        previous?.();
    }

    function refresh() {
        if (!active || settings.ingtoninatorEnabled !== true || settings.ingtoninatorShowIcon !== true
            || typeof host.ui?.addComposerButton !== "function" || typeof host.onUnload !== "function") {
            removeButton();
            return;
        }

        const running = settings.ingtoninatorMode === "active";
        const label = running ? enabledLabel : pausedLabel;
        if (button) {
            button.update({ label, tint: running ? enabledTint : null });
            return;
        }
        button = host.ui.addComposerButton({
            backpackId: "Ingtoninator",
            backpackLabel: "Ingtoninator",
            icon, label, ...(running && { tint: enabledTint }),
            onPress() {
                if (!active || !button || settings.ingtoninatorEnabled !== true || settings.ingtoninatorShowIcon !== true) return;
                settings.ingtoninatorMode = settings.ingtoninatorMode === "active" ? "paused" : "active";
                refresh();
            }
        });
    }

    host.onUnload?.(() => {
        active = false;
        removeButton();
    });
    return {
        module: {
            title: "Ingtoninator",
            description: "Ajoute une terminaison en « ington » à un mot choisi dans ton message à l’envoi."
        },
        refresh,
        transform(text: string) {
            if (!active || settings.ingtoninatorEnabled !== true || settings.ingtoninatorMode !== "active"
                || !text || text.length > extendedMessageLimit) return text;
            return addIngton(text, random);
        }
    };
}
