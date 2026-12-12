/*
 * Midnightcord port of GameActivityToggle by Nuckyz and RuukuLada.
 * Copyright (c) 2023 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Context = { currentUserId?: string | null; };
type Visual = { icon: string; label: string; tint: number | null; };
type Button = (() => void) & { update(visual: Visual): void; };
type State = { account: string; enabled: boolean; };
type Mount = { handle: Button; shown?: State; pending?: object; };

interface Host {
    settings: { define(schema: {
        gameActivityToggleEnabled: Switch;
        gameActivityToggleOldIcon: Switch;
    }): { readonly gameActivityToggleEnabled: boolean; readonly gameActivityToggleOldIcon: boolean; }; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; };
        gameActivityForForeground?(accountId: string): Promise<boolean>;
        setGameActivityForForeground?(accountId: string, expected: boolean, enabled: boolean): Promise<boolean>;
        addAccountButton?(options: { icon: string; label: string; onPress(context: Context): void; }): Button;
        toast?(text: string): void;
    };
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Activité de jeu";
const unknownLabel = "Vérifier l’activité de jeu";
const errorMessage = "Impossible de vérifier l’activité de jeu du compte actif.";
const declined = "Le réglage a changé ou n’a pas pu être appliqué.";
const gamepad = "M3.06 20.4q-1.53 0-2.37-1.065T.06 16.74l1.26-9q.27-1.8 1.605-2.97T6.06 3.6h11.88q1.8 0 3.135 1.17t1.605 2.97l1.26 9q.21 1.53-.63 2.595T20.94 20.4q-.63 0-1.17-.225T18.78 19.5l-2.7-2.7H7.92l-2.7 2.7q-.45.45-.99.675t-1.17.225Zm14.94-7.2q.51 0 .855-.345T19.2 12q0-.51-.345-.855T18 10.8q-.51 0-.855.345T16.8 12q0 .51.345.855T18 13.2Zm-2.4-3.6q.51 0 .855-.345T16.8 8.4q0-.51-.345-.855T15.6 7.2q-.51 0-.855.345T14.4 8.4q0 .51.345.855T15.6 9.6ZM6.9 13.2h1.8v-2.1h2.1v-1.8H8.7V7.2H6.9v2.1H4.8v1.8h2.1v2.1Z";
const modernSlash = "M22.7 2.7a1 1 0 0 0-1.4-1.4l-20 20a1 1 0 1 0 1.4 1.4Z";
const classicSlash = "M23 2.27 21.73 1 1 21.73 2.27 23 23 2.27Z";
const danger = 0xfff23f42;

function icon(enabled?: boolean, oldIcon = false) {
    const off = enabled === false;
    return '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24">'
        + (off ? '<defs><mask id="mc-game-activity"><path fill="#fff" d="M0 0h24v24H0z"/>'
            + '<path stroke="#000" stroke-width="4" d="M2 22 22 2"/></mask></defs>' : "")
        + '<path fill="currentColor"' + (off ? ' mask="url(#mc-game-activity)"' : "") + ' d="' + gamepad + '"/>'
        + (off ? '<path fill="currentColor" d="' + (oldIcon ? classicSlash : modernSlash) + '"/>' : "") + "</svg>";
}

export function registerGameActivityToggle(host: Host, defaults: { enabled?: boolean; oldIcon?: boolean; } = {}) {
    const { ui } = host;
    if (typeof ui.currentPlace !== "function" || typeof ui.addAccountButton !== "function"
        || typeof ui.gameActivityForForeground !== "function" || typeof ui.setGameActivityForForeground !== "function"
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const where = ui.currentPlace.bind(ui);
    const add = ui.addAccountButton.bind(ui);
    const read = ui.gameActivityForForeground.bind(ui);
    const write = ui.setGameActivityForForeground.bind(ui);
    let active = true;
    let observed: string | null | undefined;
    let mounted: Mount | undefined;
    const settings = host.settings.define({
        gameActivityToggleEnabled: {
            type: "switch", title: "Bouton d’activité de jeu près du micro", default: defaults.enabled === true, onChange: refresh
        },
        gameActivityToggleOldIcon: {
            type: "switch", title: "Utiliser l’ancienne icône d’activité de jeu", default: defaults.oldIcon === true, onChange: refreshIcon
        }
    });

    function foreground() {
        if (!active || settings.gameActivityToggleEnabled !== true) return;
        try {
            const account = where().currentUserId;
            if (isSnowflake(account) && (observed === undefined || observed === account)) return account;
        } catch { }
    }

    function show(view: Mount, state?: State) {
        if (mounted !== view || (state && foreground() !== state.account)) return;
        view.shown = undefined;
        const oldIcon = settings.gameActivityToggleOldIcon === true;
        try {
            view.handle.update({
                icon: icon(state?.enabled, oldIcon),
                label: !state ? unknownLabel : state.enabled ? "Masquer mon activité de jeu" : "Afficher mon activité de jeu",
                tint: state?.enabled === false && !oldIcon ? danger : null
            });
            view.shown = state;
        } catch { }
    }

    function refreshIcon() {
        const view = mounted;
        if (!view) return;
        const state = view.shown;
        show(view, state?.account === foreground() ? state : undefined);
    }

    function notify(text: string) { try { ui.toast?.(text); } catch { } }

    async function synchronize(view: Mount, account: string, pressed: boolean) {
        if (mounted !== view || foreground() !== account || view.pending) return;
        const ticket = view.pending = {};
        const current = () => mounted === view && view.pending === ticket && foreground() === account;
        const previous = view.shown?.account === account ? view.shown.enabled : undefined;
        try {
            const actual = await read(account);
            if (!current()) return;
            if (typeof actual !== "boolean") throw new Error();
            if (!pressed || previous !== actual) {
                show(view, { account, enabled: actual });
                if (pressed && previous !== undefined) notify("Le réglage a changé. Vérifie l’état affiché avant de recliquer.");
                return;
            }
            const changed = await write(account, actual, !actual);
            if (!current()) return;
            const confirmed = await read(account);
            if (!current()) return;
            if (typeof confirmed !== "boolean") throw new Error();
            show(view, { account, enabled: confirmed });
            if (changed !== true || confirmed === actual) notify(declined);
            else notify(confirmed ? "Activité de jeu affichée." : "Activité de jeu masquée.");
        } catch {
            if (current()) {
                show(view);
                if (pressed) notify(errorMessage);
            }
        } finally {
            if (view.pending === ticket) view.pending = undefined;
        }
    }

    function release() {
        const previous = mounted;
        mounted = undefined;
        try { previous?.handle(); } catch { }
    }

    function refresh() {
        if (!active || settings.gameActivityToggleEnabled !== true) { release(); return; }
        if (mounted) return;
        try {
            const handle = add({
                icon: icon(), label: unknownLabel,
                onPress(context) {
                    const account = foreground();
                    if (mounted !== view || !account || (context.currentUserId != null && context.currentUserId !== account)) return;
                    void synchronize(view, account, true);
                }
            });
            if (typeof handle.update !== "function") { handle(); return; }
            const view = mounted = { handle };
            const account = foreground();
            if (account) void synchronize(view, account, false);
        } catch { release(); }
    }

    host.onAccountSwitch(account => {
        observed = account;
        const view = mounted;
        if (!view) return;
        view.pending = undefined;
        show(view);
        const current = foreground();
        if (current) void synchronize(view, current, false);
    });
    host.onUnload(() => { active = false; release(); });
    refresh();
    return { title: "GameActivityToggle", description: "Bascule la visibilité des jeux du compte actif depuis la zone du micro." };
}