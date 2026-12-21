/*
 * Midnightcord port of NoMosaic by AutumnVN.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { type ImagePageHost, type ImageSection, registerVerifiedImagePages, sourceImage } from "./fix-images-quality.mts";

interface Host extends ImagePageHost {
    settings: { define(schema: {
        noMosaicEnabled: { type: "switch"; title: string; default: boolean; onChange(): void; };
    }): { readonly noMosaicEnabled: boolean; }; };
}

// One full-width image per row. Only the displayed pair is sent to the
// native viewer, even for long messages with many large attachments.
const perPage = 2;

export function registerNoMosaic(host: Host, defaults: { enabled?: boolean; } = {}) {
    const installed = registerVerifiedImagePages(host, {
        label: "Afficher les images en colonne", minimum: 2, pickOne: false,
        activate(reset) {
            const settings = host.settings.define({
                noMosaicEnabled: {
                    type: "switch", title: "Ouvrir les images d’un message en colonne depuis son menu",
                    default: defaults.enabled === true, onChange: reset
                }
            });
            return () => settings.noMosaicEnabled === true;
        },
        sections(images, offset, move) {
            const sections: ImageSection[] = [];
            for (let i = offset; i < Math.min(offset + perPage, images.length); i++) {
                const image = sourceImage(images[i], 1280);
                if (image.type === "image") {
                    sections.push({ ...image, title: `${i + 1}/${images.length} · ${image.title}` });
                }
            }
            const buttons = [];
            if (offset > 0) buttons.push({ label: "Page précédente", onPress: () => move(offset - perPage) });
            if (offset + perPage < images.length) buttons.push({ label: "Page suivante", onPress: () => move(offset + perPage) });
            if (buttons.length) sections.push({ type: "buttons", buttons });
            return sections;
        }
    });
    if (installed) return {
        title: "NoMosaic",
        description: "Ouvre sur demande les images jointes en colonne, deux par page, sans recadrage."
    };
}
