/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { convertUnits } from "../../services/community-bot/unit-converter.mjs";

const title = "Convertisseur d’unités";
const units = [
    { value: "imperial", label: "Impérial" },
    { value: "metric", label: "Métrique" }
];

export function registerUnitConverter(host, defaults = {}) {
    const hasImportedSettings = typeof defaults.enabled === "boolean" && units.some(unit => unit.value === defaults.myUnits);
    const settings = host.settings.define({
        unitConverterEnabled: {
            type: "switch",
            title: "Activer le convertisseur d’unités",
            default: hasImportedSettings && defaults.enabled
        },
        unitConverterUnits: {
            type: "select",
            title: "Système d’unités",
            default: hasImportedSettings ? defaults.myUnits : "imperial",
            options: units
        }
    });

    host.ui.addMessageAction({
        label: "Convertir les unités",
        visible: ({ message }) => settings.unitConverterEnabled && Boolean(message?.content?.trim()),
        async onPress({ message }) {
            if (!settings.unitConverterEnabled || !message?.content?.trim()) return;
            const converted = convertUnits(message.content, settings.unitConverterUnits);
            await host.ui.showSheet({
                title,
                text: converted === message.content ? "Aucune unité à convertir avec ce système." : converted
            });
        }
    });

    return {
        title,
        description: "Convertis les unités d’un message depuis son menu contextuel.",
        buttons: [{
            label: "Choisir les unités",
            async onPress() {
                const current = units.find(unit => unit.value === settings.unitConverterUnits);
                const status = settings.unitConverterEnabled ? "Convertisseur activé." : "Active le convertisseur dans les réglages Midnightcord de Sunbird.";
                const selected = await host.ui.showSheet({
                    title: "Système d’unités",
                    text: `${status}\nUnités actuelles : ${current?.label ?? units[0].label}.`,
                    options: units.map(unit => unit.label)
                });
                const choice = units[selected];
                if (choice) settings.unitConverterUnits = choice.value;
            }
        }]
    };
}
