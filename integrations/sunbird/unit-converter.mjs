/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { nonVisibleLogMessageFlags } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasUnitText, unitConversionSummary } from "./unit-converter-summary.mjs";

const title = "Convertisseur d’unités";
const units = [
    { value: "imperial", label: "Impérial" },
    { value: "metric", label: "Métrique" }
];
const maxDisplayedConversions = 24;
const convertLabel = "Convertir les unités";
const dismissLabel = "Masquer la conversion";
const noUnits = "Aucune unité à convertir avec ce système.";

function samePlace(before, after) {
    return Boolean(before && after && before.currentUserId === after.currentUserId
        && before.channelId === after.channelId && before.guildId === after.guildId);
}

function visibleMessage(message) {
    const flags = message?.flags;
    return message && (message.type == null || message.type === 0 || message.type === 19)
        && (message.deleted == null || message.deleted === false) && message.deleted_at == null
        && (message.redacted == null || message.redacted === false)
        && (flags == null || (Number.isInteger(flags) && flags >= 0 && flags <= 0xffffffff && (flags & nonVisibleLogMessageFlags) === 0))
        && hasUnitText(message.content);
}

export function registerUnitConverter(host, defaults = {}) {
    const { ui, gateway } = host;
    let active = true;
    let observedAccount;
    let displayedPlace;
    let offered;
    let accessory;
    let revision = 0;
    const results = new Map();
    const hasImportedSettings = typeof defaults.enabled === "boolean" && units.some(unit => unit.value === defaults.myUnits);
    const settings = host.settings.define({
        unitConverterEnabled: {
            type: "switch",
            title: "Activer le convertisseur d’unités",
            default: hasImportedSettings && defaults.enabled,
            onChange: refresh
        },
        unitConverterUnits: {
            type: "select",
            title: "Système d’unités",
            default: hasImportedSettings ? defaults.myUnits : "imperial",
            options: units,
            onChange: refresh
        }
    });

    function foreground() {
        try {
            const { currentUserId, channelId, guildId } = ui.currentPlace?.() ?? {};
            if (isSnowflake(currentUserId) && isSnowflake(channelId)
                && (observedAccount === undefined || observedAccount === currentUserId) && (guildId == null || isSnowflake(guildId))) {
                return { currentUserId, channelId, guildId: guildId ?? null };
            }
        } catch { }
    }

    function update(messageId) {
        try { accessory?.update?.(messageId); } catch { }
    }

    function refresh() {
        revision++;
        offered = undefined;
        displayedPlace = undefined;
        if (results.size === 0) return;
        results.clear();
        update();
    }

    function checkedSelection(context) {
        if (!active || settings.unitConverterEnabled !== true) return;
        const place = foreground();
        if (displayedPlace && !samePlace(displayedPlace, place)) refresh();
        if (!place) return;
        const { messageId, message, channelId, currentUserId, guildId } = context ?? {};
        if (currentUserId !== place.currentUserId || !isSnowflake(messageId) || messageId !== message?.id
            || message?.channel_id !== place.channelId || (channelId != null && channelId !== place.channelId)
            || (guildId != null && guildId !== place.guildId) || (message.guild_id != null && message.guild_id !== place.guildId)
            || !visibleMessage(message) || ui.wasNativeMessageDeleted?.(place.currentUserId, messageId)) return;
        return { place, messageId, content: message.content };
    }

    function render(context) {
        if (results.size === 0) return null;
        const selection = checkedSelection(context);
        const expected = selection && results.get(selection.messageId);
        if (!expected || expected.system !== settings.unitConverterUnits
            || expected.text !== unitConversionSummary(selection.content, expected.system)) return null;
        return expected.text;
    }

    function shouldHydrate({ messageId } = {}) {
        if (!active || settings.unitConverterEnabled !== true || results.size === 0) return false;
        if (!samePlace(displayedPlace, foreground())) {
            refresh();
            return false;
        }
        return results.has(messageId);
    }

    function changed(event, bulk = false) {
        if (!active || !displayedPlace || event?.channel_id !== displayedPlace.channelId
            || (event.guild_id != null && event.guild_id !== displayedPlace.guildId)) return;
        const ids = bulk ? (Array.isArray(event.ids) ? event.ids.slice(0, 100) : []) : [event.id];
        for (const id of ids) {
            if (offered?.messageId === id) offered = undefined;
            if (results.delete(id)) update(id);
        }
    }

    const signals = [gateway?.messageUpdate, gateway?.messageDelete, gateway?.messageDeleteBulk];
    if (signals.every(signal => signal != null) && typeof host.on === "function" && typeof ui.currentPlace === "function"
        && typeof ui.addMessageAccessory === "function" && typeof host.onUnload === "function" && typeof host.onAccountSwitch === "function") {
        try {
            const handle = ui.addMessageAccessory({ placement: "content", render, shouldHydrate });
            if (typeof handle?.update === "function") {
                accessory = handle;
                signals.forEach((signal, index) => {
                    host.on(signal, (event, ok) => { if (ok === true) changed(event, index === 2); });
                });
            } else if (typeof handle === "function") handle();
        } catch {
            try { accessory?.(); } catch { }
            accessory = undefined;
        }
    }
    const inline = Boolean(accessory);

    const removeAction = ui.addMessageAction({
        label: convertLabel,
        visible(context) {
            if (!inline) return active && settings.unitConverterEnabled === true && Boolean(visibleMessage(context?.message));
            const candidate = checkedSelection(context);
            if (!candidate) {
                offered = undefined;
                return false;
            }
            const { place, messageId } = candidate;
            displayedPlace = place;
            offered = { place, messageId };
            return true;
        },
        async onPress(context) {
            if (!active || settings.unitConverterEnabled !== true) return;
            const system = settings.unitConverterUnits;
            if (!inline) {
                if (visibleMessage(context?.message)) {
                    await ui.showSheet({ title, text: unitConversionSummary(context.message.content, system) || noUnits });
                }
                return;
            }
            const previous = offered;
            const candidate = checkedSelection(context);
            offered = undefined;
            if (!candidate || previous?.messageId !== candidate.messageId || !samePlace(previous.place, candidate.place)) return;
            const text = unitConversionSummary(candidate.content, system);
            if (!text) {
                ui.toast?.(noUnits);
                return;
            }
            if (!results.has(candidate.messageId) && results.size >= maxDisplayedConversions) {
                const oldest = results.keys().next().value;
                results.delete(oldest);
                update(oldest);
            }
            results.set(candidate.messageId, { system, text });
            update(candidate.messageId);
        }
    });
    const removeDismiss = inline ? ui.addMessageAction({
        label: dismissLabel,
        visible(context) {
            const candidate = checkedSelection(context);
            return Boolean(candidate && results.has(candidate.messageId));
        },
        onPress(context) {
            const candidate = checkedSelection(context);
            if (candidate && results.delete(candidate.messageId)) update(candidate.messageId);
        }
    }) : undefined;

    host.onAccountSwitch?.(account => {
        observedAccount = isSnowflake(account) ? account : null;
        refresh();
    });
    host.onUnload?.(() => {
        active = false;
        offered = undefined;
        displayedPlace = undefined;
        results.clear();
        for (const remove of [accessory, removeAction, removeDismiss]) {
            if (typeof remove !== "function") continue;
            try { remove(); } catch { }
        }
        accessory = undefined;
    });

    return {
        title,
        description: inline ? "Convertis les unités sous un message depuis son menu contextuel." : "Convertis les unités d’un message depuis son menu contextuel.",
        refresh,
        buttons: [{
            label: "Choisir les unités",
            async onPress() {
                if (!active) return;
                const current = units.find(unit => unit.value === settings.unitConverterUnits);
                const status = settings.unitConverterEnabled ? "Convertisseur activé." : "Active le convertisseur dans les réglages Midnightcord de Sunbird.";
                const requested = revision;
                const selected = await ui.showSheet({
                    title: "Système d’unités",
                    text: status + "\nUnités actuelles : " + (current?.label ?? units[0].label) + ".",
                    options: units.map(unit => unit.label)
                });
                const choice = units[selected];
                if (active && requested === revision && choice && choice.value !== settings.unitConverterUnits) {
                    settings.unitConverterUnits = choice.value;
                    refresh();
                }
            }
        }]
    };
}
