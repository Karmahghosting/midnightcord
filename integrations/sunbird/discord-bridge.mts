/* Midnightcord port of DiscordBridge's local, read-only MCP tools. */
/* SPDX-License-Identifier: GPL-3.0-or-later */

import { bindNativeLibrary, type NativeLibrary, type NativeLibraryLoader } from "./native-library.mts";
import { readDiscordBridgeSnapshot } from "./discord-bridge-cache.mts";
import { sameLogScope, type MessageLogPlace, type MessageLogStores } from "./message-log-cache-scope.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Switch = { type: "switch"; title: string; default: boolean; onChange(): void; };
type Button = { type: "button"; title: string; onPress(): void; };
type Page = { revoke(): void; };
type Scope = MessageLogPlace;
type Pairing = { scope: Scope; page?: Page; submitting?: true; };
type Grant = { identity: symbol; scope: Scope; code: string; library: number; startedAt: number; channelContext: boolean; attempted?: true; };

interface Host {
    platform?: string;
    native?: NativeLibraryLoader & {
        call(library: number, name: string, argument: string): string | undefined;
    };
    stores?: MessageLogStores;
    settings: { define(schema: {
        discordBridgeEnabled: Switch;
        discordBridgePair: Button;
        discordBridgeStop: Button;
    }): { readonly discordBridgeEnabled: boolean; }; };
    ui: {
        currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
        supportsRevocablePageInput?: true;
        supportsRevocablePageOnClose?: true;
        openRevocablePage?(options: {
            title: string;
            sections: ({ type: "text"; text: string; } | {
                type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void;
            })[];
            onClose(): void;
        }): Page;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        toast?(text: string): void;
    };
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: (accountId: string | null) => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "DiscordBridge";
const pairTitle = "Associer un outil MCP à ce salon";
const stopTitle = "Arrêter le partage MCP";
const pairingCode = /^(mcdb1\.[a-f0-9]{32}\.[a-f0-9]{64})(\.ctx)?(?![\s\S])/u;
const publishSymbol = "midnightcord_bridge_publish";
const leaseMs = 5 * 60_000;
const frameLifetimeMs = 6_000;
const checkMs = 1_000;
const refreshMs = 3_000;

export function registerDiscordBridge(
    host: Host, library: NativeLibrary | null | undefined, defaults: { enabled?: boolean; } = {}, mayShare?: () => boolean, now = Date.now
) {
    const { native, stores, ui } = host;
    if (host.platform !== "windows"
        || typeof native?.call !== "function" || typeof stores?.sql !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function" || typeof ui.showSheet !== "function"
        || ui.supportsRevocablePageInput !== true || ui.supportsRevocablePageOnClose !== true
        || typeof host.sleep !== "function" || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const availableLoad = bindNativeLibrary(native, library,
        url => /^https:\/\/[a-z\d][a-z\d.-]*\/(?:[^\s\\?#]*\/)?midnightcord-discord-bridge-x64\.dll(?![\s\S])/iu.test(url));
    if (!availableLoad) return;
    const load = availableLoad;
    const where = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const confirm = ui.showSheet.bind(ui);
    const call = native.call.bind(native);
    const sleep = host.sleep.bind(host);
    const cache = stores;
    let active = true;
    let foregroundAccount: string | null | undefined;
    let pairing: Pairing | undefined;
    let grant: Grant | undefined;
    let loaded: Promise<number> | undefined;
    let lastIssuedAt = 0;

    const settings = host.settings.define({
        discordBridgeEnabled: { type: "switch", title: "Activer DiscordBridge", default: defaults.enabled === true, onChange: stop },
        discordBridgePair: { type: "button", title: pairTitle, onPress: pair },
        discordBridgeStop: { type: "button", title: stopTitle, onPress() {
            if (!grant && !pairing) return;
            stop();
            toast("Partage MCP arrêté.");
        } }
    });

    function toast(message: string) { try { ui.toast?.(message); } catch { } }

    function foreground(): Scope | undefined {
        if (!active || settings.discordBridgeEnabled !== true) return;
        try {
            const { currentUserId, channelId, guildId } = where();
            if (isSnowflake(currentUserId) && isSnowflake(channelId)
                && (foregroundAccount === undefined || foregroundAccount === currentUserId)
                && (guildId == null || isSnowflake(guildId)) && mayShare?.() !== false) {
                return { accountId: currentUserId, channelId, guildId: guildId ?? null };
            }
        } catch { }
    }

    function closePair() {
        const previous = pairing;
        pairing = undefined;
        try { previous?.page?.revoke(); } catch { }
    }

    function publish(expected: Grant, snapshot?: Awaited<ReturnType<typeof readDiscordBridgeSnapshot>>) {
        const issuedAt = lastIssuedAt = Math.max(lastIssuedAt + 1, now());
        const expiresAt = snapshot === undefined ? 0 : issuedAt + frameLifetimeMs;
        const channel = expected.channelContext ? snapshot?.channel : undefined;
        const frame = {
            version: channel ? 2 : 1, ...expected.scope, issuedAt, expiresAt,
            messages: snapshot?.messages ?? [], ...(channel && { channel })
        };
        if (snapshot !== undefined) expected.attempted = true;
        try { return call(expected.library, publishSymbol, expected.code + "\n" + JSON.stringify(frame)) === "ok"; }
        catch { return false; }
    }

    function stop() {
        closePair();
        const previous = grant;
        grant = undefined;
        if (previous?.attempted) publish(previous);
    }

    async function expireLease(identity: symbol) {
        // Sunbird's sleep uses a monotonic timer. Keep only the identity until it resolves.
        try { await sleep(leaseMs); }
        catch {
            if (grant?.identity === identity) toast("Le partage MCP local a été interrompu.");
        }
        if (grant?.identity === identity) stop();
    }

    function current(expected: Grant) {
        const elapsed = now() - expected.startedAt;
        return grant === expected && elapsed >= 0 && elapsed < leaseMs && sameLogScope(expected.scope, foreground());
    }

    async function share(expected: Grant) {
        let nextRead = expected.startedAt;
        let announced = false;
        try {
            while (current(expected)) {
                if (now() >= nextRead) {
                    const snapshot = await readDiscordBridgeSnapshot(cache, expected.scope, expected.channelContext);
                    if (!current(expected)) return;
                    if (!snapshot) return toast("Impossible de vérifier l’accès à ce salon pour le partage MCP.");
                    if (!publish(expected, snapshot)) return toast("Le compagnon MCP local est indisponible.");
                    nextRead = now() + refreshMs;
                    if (!announced) {
                        announced = true;
                        toast("Partage MCP autorisé pour ce salon.");
                    }
                }
                await sleep(checkMs);
            }
        } catch {
            if (current(expected)) toast("Le partage MCP local a été interrompu.");
        } finally {
            if (grant === expected) stop();
        }
    }

    async function authorize(selected: Pairing, code: string) {
        const selectedScope = () => pairing === selected && sameLogScope(selected.scope, foreground());
        if (!selectedScope() || selected.submitting) return;
        const match = pairingCode.exec(code);
        if (!match) return toast("Colle le code d’association fourni par le compagnon MCP local.");
        const [, nativeCode, contextSuffix] = match;
        const contextRequested = contextSuffix !== undefined;
        selected.submitting = true;
        try {
            selected.page?.revoke();
            const text = "Autoriser l’outil associé à lire jusqu’à 20 messages récents visibles du salon " + selected.scope.channelId
                + " pendant cinq minutes ? Le partage s’arrête si tu quittes ce salon.";
            const choice = await confirm({
                title: pairTitle,
                text: contextRequested ? text + " Tu peux aussi partager le titre et le type de ce salon." : text,
                options: contextRequested
                    ? ["Partager les extraits et le titre du salon", "Partager seulement les extraits", "Annuler"]
                    : ["Autoriser la lecture locale", "Annuler"]
            });
            if (!selectedScope() || (choice !== 0 && !(contextRequested && choice === 1))) return;
            const channelContext = contextRequested && choice === 0;
            loaded ??= load().then(id => {
                if (!Number.isSafeInteger(id) || id < 0) throw new Error();
                return id;
            }).catch(error => { loaded = undefined; throw error; });
            const id = await loaded;
            if (!selectedScope()) return;
            pairing = undefined;
            const identity = Symbol();
            const expected = grant = { identity, scope: selected.scope, code: nativeCode, library: id, startedAt: now(), channelContext };
            void expireLease(identity);
            void share(expected);
        } catch {
            if (selectedScope()) toast("Impossible d’ouvrir le compagnon MCP local.");
        } finally {
            if (pairing === selected) closePair();
        }
    }

    function pair() {
        if (pairing?.submitting) return;
        const scope = foreground();
        if (!scope) return toast("Depuis le salon à partager, vérifie que DiscordBridge est activé dans les réglages.");
        stop();
        const selected: Pairing = { scope };
        pairing = selected;
        try {
            const page = open({
                title: pairTitle,
                sections: [
                    { type: "text", text: "Colle le code de ton compagnon MCP local. Pour partager un autre salon, utilise un nouveau code." },
                    { type: "input", label: "Code d’association local", initial: "", maxLength: 107, onSubmit(code) {
                        void authorize(selected, code.trim());
                    } }
                ],
                onClose() { if (pairing === selected && !selected.submitting) pairing = undefined; }
            });
            if (pairing === selected) selected.page = page;
            else page.revoke();
        } catch {
            if (pairing === selected) closePair();
            toast("Impossible d’afficher l’association MCP.");
        }
    }

    host.onAccountSwitch(accountId => { foregroundAccount = accountId; stop(); });
    host.onUnload(() => { active = false; stop(); });
    return {
        title, description: "Partage les messages visibles du salon actif avec un outil MCP local après confirmation.",
        buttons: [{ label: pairTitle, onPress: pair }]
    };
}
