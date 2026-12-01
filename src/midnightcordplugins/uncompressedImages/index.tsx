/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { t } from "@api/i18n";
import definePlugin from "@utils/types";
import { Menu } from "@webpack/common";

const MENU_ITEM_ID = "midnightcord-open-original-image";
const ATTACHMENT_IMAGE = /^\/attachments\/\d+\/\d+\/[^/]+\.(?:png|jpe?g|webp|avif|gif|bmp)$/i;

function originalAttachmentUrl(value: unknown): string | undefined {
    if (typeof value !== "string") return;

    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return;
    }

    if (url.protocol !== "https:" || url.port || url.username || url.password) return;
    if (url.hostname !== "media.discordapp.net" && url.hostname !== "cdn.discordapp.com") return;
    if (!ATTACHMENT_IMAGE.test(url.pathname)) return;

    url.hostname = "cdn.discordapp.com";
    for (const parameter of ["width", "height", "format", "quality"]) {
        url.searchParams.delete(parameter);
    }
    return url.href;
}

const imageMenu: NavContextMenuPatchCallback = (children, props) => {
    if (!Array.isArray(children) || !Menu?.MenuItem || !props) return;
    if (children.some(child => child?.props?.id === MENU_ITEM_ID)) return;

    const sources = [props.src, props.itemSrc, props.target?.src, props.itemHref, props.href, props.url];
    const url = sources.map(originalAttachmentUrl).find(source => source !== undefined);
    if (!url) return;

    children.push(
        <Menu.MenuItem
            id={MENU_ITEM_ID}
            key={MENU_ITEM_ID}
            label={t("Open original image")}
            action={() => {
                if (typeof VencordNative !== "undefined" && VencordNative.native?.openExternal) {
                    return VencordNative.native.openExternal(url);
                }
                window.open(url, "_blank", "noopener,noreferrer");
            }}
        />
    );
};

export default definePlugin({
    name: "UncompressedImages",
    description: "Open the original attachment image on demand while keeping Discord's resized previews in chat.",
    authors: [{ name: "Knew", id: 332116671294734336n }],
    enabledByDefault: true,
    contextMenus: {
        "image-context": imageMenu,
        message: (children, props) => {
            if (props?.reverseImageSearchType === "img") imageMenu(children, props);
        }
    }
});
