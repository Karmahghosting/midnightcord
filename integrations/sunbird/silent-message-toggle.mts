/* Midnightcord port of SilentMessageToggle by Nuckyz, CatNoir and Z1xus.
 * SPDX-License-Identifier: GPL-3.0-or-later */
import { isSnowflake } from "./portable-settings.mjs";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type Choice = "none" | "channels" | "restarts";
type Defaults = { enabled?: boolean; autoDisable?: boolean; persistState?: Choice; };
type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Button = (() => void) & { update?(options: { label: string; tint: number | null; }): void; };
type Host = {
    settings: { define(schema: {
        silentMessageToggleEnabled: Switch;
        silentMessageAutoDisable: Switch;
        silentMessagePersistence: {
            type: "select"; title: string; options: { label: string; value: Choice; }[];
            default: Choice; onChange(): void;
        };
    }): Readonly<{ silentMessageToggleEnabled: boolean; silentMessageAutoDisable: boolean; silentMessagePersistence: Choice; }>; };
    ui: {
        currentPlace?(): Place;
        addComposerButton(options: {
            icon: string; label: string; backpackId: string; backpackLabel: string; onPress(context: Place): void;
        }): Button;
    };
    storage?: { get(key: string): unknown; set(key: string, value: string): void; };
    sleep?(milliseconds: number): Promise<void>;
    onUnload?(handler: () => void): void;
    onAccountSwitch?(handler: (account: string | null) => void): void;
};

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 20a2 2 0 0 0 4 0M18 12a6 6 0 0 0-8.6-5.4M6.3 8.5A6 6 0 0 0 6 10c0 3.2-.8 4.5-2 6h12M3 3l18 18"/></svg>';
const choices: { value: Choice; label: string; }[] = [
    { value: "none", label: "Dans ce salon" },
    { value: "channels", label: "Entre les salons" },
    { value: "restarts", label: "Entre les salons et après redémarrage" }
];
const key = (account: string) => "SilentMessageToggle.active." + account;

export function registerSilentMessageToggle(host: Host, defaults: Defaults = {}) {
    const where = host.ui.currentPlace?.bind(host.ui);
    if (!where || !host.onAccountSwitch || !host.onUnload || !host.ui.addComposerButton) return;
    const options = host.storage ? choices : choices.slice(0, 2);
    let active = true;
    let button: Button | undefined;
    let selected: string | null | undefined;
    let owner: string | undefined;
    let armed: string | undefined;
    let saved = false;
    let watching = false;
    const settings = host.settings.define({
        silentMessageToggleEnabled: {
            type: "switch", title: "Afficher le bouton d’envoi silencieux", default: defaults.enabled === true, onChange: refresh
        },
        silentMessageAutoDisable: {
            type: "switch", title: "Désactiver après un envoi silencieux", default: defaults.autoDisable !== false
        },
        silentMessagePersistence: {
            type: "select", title: "Conserver le mode silencieux", options,
            default: options.find(choice => choice.value === defaults.persistState)?.value ?? "none",
            onChange() {
                if (!armed || !place() || settings.silentMessagePersistence === "none") return disarm();
                armed = "*";
                if (saved || settings.silentMessagePersistence === "restarts") write(settings.silentMessagePersistence === "restarts");
                update();
            }
        }
    });

    function update() {
        try { button?.update?.({ label: armed ? "Désactiver l’envoi silencieux" : "Activer l’envoi silencieux", tint: armed ? 0x57f287 : null }); } catch { }
    }

    function write(value: boolean) {
        if (!owner || !host.storage) return;
        try { host.storage.set(key(owner), value ? "1" : "0"); saved = value; } catch { }
    }

    function disarm() {
        if (saved) write(false);
        armed = undefined;
        update();
    }

    // The desktop host has no channel-select event. Only watch while a
    // channel-specific toggle is armed, even if the user never sends there.
    async function watchChannel() {
        if (watching || !host.sleep) return;
        watching = true;
        try {
            while (active && armed && armed !== "*") {
                await host.sleep(150);
                if (!active || !armed || armed === "*") break;
                if (!place()) disarm();
            }
        } catch {
            if (active && armed && armed !== "*") disarm();
        } finally {
            watching = false;
        }
    }

    function place(context?: Place) {
        if (!active || !settings.silentMessageToggleEnabled) return;
        let current;
        try { current = where!(); } catch { return; }
        const account = current?.currentUserId;
        if (!isSnowflake(account) || (selected !== undefined && selected !== account)) return;
        if (context && (context.currentUserId !== account || !isSnowflake(context.channelId) || context.channelId !== current.channelId)) return;
        if (owner !== account) {
            owner = account;
            armed = undefined;
            saved = false;
            if (settings.silentMessagePersistence === "restarts") {
                try { saved = host.storage?.get(key(account)) === "1"; } catch { }
                if (saved) armed = "*";
            }
            update();
        }
        if (armed && armed !== "*" && current.channelId !== armed) disarm();
        return current.channelId;
    }

    function refresh() {
        if (!active || !settings.silentMessageToggleEnabled) {
            if (active) disarm();
            button?.();
            button = undefined;
            return;
        }
        if (!button) {
            const installed = host.ui.addComposerButton({
                icon, label: "Activer l’envoi silencieux", backpackId: "SilentMessageToggle", backpackLabel: "Envoi silencieux",
                onPress(context) {
                    if (!context || button !== installed) return;
                    const channel = place(context);
                    if (!channel) return;
                    if (armed) return disarm();
                    armed = settings.silentMessagePersistence === "none" ? channel : "*";
                    if (settings.silentMessagePersistence === "restarts") write(true);
                    if (armed !== "*") void watchChannel();
                    update();
                }
            });
            button = installed;
        }
        place();
        update();
    }

    host.onAccountSwitch(account => {
        selected = account;
        owner = armed = undefined;
        saved = false;
        refresh();
    });
    host.onUnload(() => { active = false; refresh(); });
    return {
        module: { title: "SilentMessageToggle", description: "Ajoute @silent au prochain message depuis le composeur." },
        refresh,
        // Called only for text accepted by the outbound filters. Never send or edit a draft here.
        apply(text: string, context?: Place) {
            if (!context || !text.trim() || !place(context) || !armed) return text;
            if (settings.silentMessageAutoDisable) disarm();
            return /^@silent\s/iu.test(text) ? "@silent" + text.slice(7) : "@silent " + text;
        }
    };
}
