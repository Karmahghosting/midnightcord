/*
 * Midnightcord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

const backpackIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24">
    <path fill="currentColor" d="M3.3 15.7a1 1 0 0 0 1.4 0L12 8.42l7.3 7.3a1 1 0 0 0 1.4-1.42l-8-8a1 1 0 0 0-1.4 0l-8 8a1 1 0 0 0 0 1.42Z"/>
</svg>`;

export function registerBackpack(host, modules, stealth) {
    let active = true;
    let page;
    let pageGeneration = 0;

    function closePage() {
        pageGeneration++;
        const previous = page;
        page = undefined;
        try { previous?.close?.(); } catch { }
    }

    function open(context) {
        if (!active || stealth?.isHidden()) return;
        closePage();
        const generation = pageGeneration;
        const current = () => active && pageGeneration === generation && !stealth?.isHidden();
        const reopen = () => { if (current()) open(context); };
        for (const module of modules) module.observeAccount?.(context, reopen);
        const sections = modules.flatMap(({ title, description, buttons }) => {
            const sections = [];
            if (description) sections.push({ type: "text", title, text: description });
            if (buttons?.length) sections.push({
                type: "buttons", title: description ? undefined : title,
                buttons: buttons.map(button => ({
                    ...button,
                    onPress(...args) { if (current()) return button.onPress(...args); }
                }))
            });
            if (!sections.length) sections.push({ type: "text", text: title });
            return sections;
        });

        page = host.ui.openPage({
            title: "Midnightcord Backpack",
            sections: sections.length ? sections : [{ type: "text", text: "Aucun outil Midnightcord disponible." }]
        });
    }

    stealth?.onVisibilityChange(hidden => { if (hidden) closePage(); });
    host.onAccountSwitch?.(closePage);
    host.onUnload?.(() => {
        active = false;
        closePage();
    });
    return host.ui.addComposerButton({
        icon: backpackIcon,
        label: "Backpack",
        onPress: open
    });
}
