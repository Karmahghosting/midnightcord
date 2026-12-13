/* SPDX-License-Identifier: GPL-3.0-or-later */

import { type AiDescriptor, type AiPayload, type AiTurn, aiCompanionPort, aiDescriptor, aiHistory, aiJobPattern, aiMaxAnswer,
    aiMaxPrompt, aiMaxResponse, aiMaxSystem, aiMaxTurns, aiPairPattern, aiPayload, aiProviders, aiRecord, aiRoute, aiText } from "./ai-policy.mts";
import { decodeSunbirdCloudText } from "./cloud-crypto.mts";
import { resolveSunbirdCommandAccount } from "./command-account.mts";
import { isSnowflake } from "./portable-settings.mjs";
import { hasVisibleMessageFlags } from "./uncompressed-images.mts";

type Place = { currentUserId?: string | null; channelId?: string | null; };
type Scope = { account: string; channel: string; };
type CommandContext = Place & { subcommand?: string[]; options?: Record<string, unknown>; reply(text: string): void; };
type MessageContext = Place & { messageId: string; message?: { id: string; channel_id: string; content?: string; flags?: number; }; };
type Button = { label: string; onPress(): void; };
type Section = { type: "text" | "code"; title?: string; text: string; }
    | { type: "buttons"; buttons: Button[]; }
    | { type: "input"; label: string; initial?: string; maxLength: number; onSubmit(text: string): void; };
type Page = { revoke(): void; };
type Switch = { type: "switch"; title: string; default: boolean; onChange?(): void; };
type Select = { type: "select"; title: string; default: string; options: { value: string; label: string; }[]; };
type CommandOption = { name: string; type: "text"; description: string; required: boolean; maxLength: number; };
type Link = { account: string; code: string; provider: AiDescriptor; expires: number; };
type Job = { link: Link; scope: Scope; id?: string; };

interface Host {
    settings: { define(schema: {
        midnightcordAIEnabled: Switch;
        midnightcordAIKeepHistory: Switch;
        midnightcordAITemperature: Select;
        midnightcordAIOpen: { type: "button"; title: string; onPress(): void; };
    }): {
        readonly midnightcordAIEnabled: boolean;
        readonly midnightcordAIKeepHistory: boolean;
        readonly midnightcordAITemperature: string;
    }; };
    commands?: { register?(command: {
        name: string;
        description: string;
        subcommands: { name: string; description: string; options?: CommandOption[]; }[];
        execute(args: string, context: CommandContext): Promise<void>;
    }): () => void; };
    storage?: { get(key: string): unknown; set(key: string, value: unknown): void; };
    ui: {
        currentPlace?(): Place;
        openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
        supportsRevocablePageInput?: boolean;
        supportsRevocablePageOnClose?: boolean;
        showSheet?(options: { title: string; text: string; options: string[]; }): Promise<number>;
        addMessageAction?(options: {
            label: string;
            visible(context: MessageContext): boolean;
            onPress(context: MessageContext): void;
        }): () => void;
        copy?(text: string): void;
        toast?(text: string): void;
    };
    fetchLoopback?(url: string, options: { maxBytes: number; token: string; body?: string; }): Promise<{ status: number; body: Uint8Array; }>;
    sleep?(milliseconds: number): Promise<void>;
    onAccountSwitch?(handler: () => void): void;
    onUnload?(cleanup: () => void): void;
}

const title = "Midnightcord AI";
const companion = "http://127.0.0.1:" + aiCompanionPort + aiRoute;
const linkLifetime = 30 * 60_000;
const maxWait = 46_000;
const maxPolls = 48;
const maxNativeSystem = Math.min(aiMaxSystem, 1024);
const temperatures = ["0", "0.2", "0.5", "0.7", "1"];
const invalidPrompt = "Entre un texte valide sans clé ni jeton.";
const unavailable = "Impossible de joindre le compagnon Midnightcord AI.";

export function registerMidnightcordAI(host: Host, defaults: { enabled?: boolean; temperature?: number; } = {}, now = Date.now) {
    const { commands, ui } = host;
    const nativeInput = () => ui.supportsRevocablePageInput === true;
    if (typeof host.fetchLoopback !== "function" || typeof host.sleep !== "function"
        || typeof ui.currentPlace !== "function" || typeof ui.openRevocablePage !== "function"
        || typeof ui.showSheet !== "function" || typeof ui.toast !== "function"
        || (!nativeInput() && typeof commands?.register !== "function")
        || typeof host.onUnload !== "function" || typeof host.onAccountSwitch !== "function") return;
    const unconnected = () => nativeInput()
        ? "Ouvre Midnightcord AI dans les réglages pour saisir le code local du compagnon."
        : "Démarre le compagnon puis utilise /midnightcord-ai connecter avec son code local.";

    const fetch = host.fetchLoopback.bind(host);
    const sleep = host.sleep.bind(host);
    const currentPlace = ui.currentPlace.bind(ui);
    const open = ui.openRevocablePage.bind(ui);
    const showSheet = ui.showSheet.bind(ui);
    const toast = ui.toast.bind(ui);
    let active = true;
    let generation = 0;
    let linking = false;
    let link: Link | undefined;
    let job: Job | undefined;
    let page: Page | undefined;
    let pageTicket: object | undefined;
    let sessionHistory: { key: string; turns: AiTurn[]; } | undefined;
    let system: string | undefined;
    const defaultsTemperature = String(defaults.temperature ?? 0.7);
    const settings = host.settings.define({
        midnightcordAIEnabled: { type: "switch", title: "Activer Midnightcord AI", default: defaults.enabled === true, onChange: reset },
        midnightcordAIKeepHistory: { type: "switch", title: "Conserver l’historique IA sur cet appareil", default: false, onChange: closePage },
        midnightcordAITemperature: {
            type: "select", title: "Créativité de Midnightcord AI",
            default: temperatures.includes(defaultsTemperature) ? defaultsTemperature : "0.7",
            options: temperatures.map(value => ({ value, label: value }))
        },
        midnightcordAIOpen: { type: "button", title: "Ouvrir Midnightcord AI", onPress: openPanel }
    });

    function scope(context?: Place): Scope | undefined {
        if (!active || !settings.midnightcordAIEnabled) return;
        try {
            const place = currentPlace();
            const account = context ? resolveSunbirdCommandAccount(ui, context) : place.currentUserId;
            if (isSnowflake(account) && account === place.currentUserId && isSnowflake(place.channelId)) return { account, channel: place.channelId };
        } catch { }
    }

    function valid(selected: Scope) {
        const here = scope();
        return here?.account === selected.account && here.channel === selected.channel;
    }

    function connection(selected: Scope) {
        if (link?.account === selected.account && link.expires > now()) return link;
    }

    function getSingleTurnCompanion(selected: Scope, providers: readonly AiDescriptor["provider"][]) {
        const current = connection(selected);
        if (!current || !providers.includes(current.provider.provider) || !valid(selected)) return;
        const isCurrent = () => valid(selected) && connection(selected) === current;
        let started = false;
        let nativeJobId: string | undefined;
        return {
            provider: current.provider, isCurrent,
            async start(input: AiPayload) {
                const payload = aiPayload(input);
                if (started || payload?.turns.length !== 1 || !isCurrent()) return { status: 409 };
                started = true;
                const result = await request(current.code, "/chat", payload);
                const id = result.payload?.id;
                if (result.status === 202 && typeof id === "string" && aiJobPattern.test(id)) nativeJobId = id;
                return result;
            },
            async read(id: string) {
                if (!nativeJobId || id !== nativeJobId || !isCurrent()) return { status: 409 };
                return request(current.code, "/chat/" + id);
            },
            async cancel(id: string) {
                if (!nativeJobId || id !== nativeJobId) return;
                nativeJobId = undefined;
                await request(current.code, "/chat/" + id + "/cancel", {});
            }
        };
    }

    async function request(code: string, path: string, body?: AiPayload | Record<string, never>) {
        const { status, body: bytes } = await fetch(companion + path, { token: code, maxBytes: aiMaxResponse,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
        if (status !== 200 && status !== 202) return { status };
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > aiMaxResponse) throw new Error();
        return { status, payload: aiRecord(JSON.parse(decodeSunbirdCloudText(bytes))) };
    }

    function cancel(task: Job) {
        if (job === task) job = undefined;
        const id = task.id;
        task.id = undefined;
        if (id) void request(task.link.code, "/chat/" + id + "/cancel", {}).catch(() => {});
    }

    function closePage() {
        const previous = page;
        page = undefined;
        pageTicket = undefined;
        try { previous?.revoke(); } catch { }
    }

    function reset() {
        generation++;
        linking = false;
        if (job) cancel(job);
        link = undefined;
        sessionHistory = undefined;
        system = undefined;
        closePage();
    }

    function historyKey(current: Link, selected: Scope) {
        const { origin, model, provider } = current.provider;
        return "midnightcord.ai.history.v1:" + [selected.account, selected.channel, provider, origin, model].map(encodeURIComponent).join(":");
    }

    function turns(current: Link, selected: Scope) {
        const key = historyKey(current, selected);
        if (sessionHistory?.key === key) return sessionHistory.turns;
        if (settings.midnightcordAIKeepHistory) {
            try { return aiHistory(host.storage?.get(key)); } catch { }
        }
        return [];
    }

    function remember(current: Link, selected: Scope, history: AiTurn[]) {
        const saved = aiHistory(history);
        const key = historyKey(current, selected);
        sessionHistory = { key, turns: saved };
        if (settings.midnightcordAIKeepHistory || !saved.length) {
            try { host.storage?.set(key, saved); } catch { toast("Impossible de conserver l’historique IA sur cet appareil."); }
        }
    }

    async function pair(raw: unknown, selected: Scope, stillOpen = () => true) {
        if (typeof raw !== "string" || !aiPairPattern.test(raw)) return toast("Entre le code local fourni par le compagnon.");
        if (linking || job) return toast("Une action Midnightcord AI est en cours.");
        linking = true;
        const expected = generation;
        const stillHere = () => valid(selected) && expected === generation && stillOpen();
        try {
            const { status, payload } = await request(raw, "");
            if (!stillHere()) return;
            const provider = aiDescriptor(payload);
            if (status !== 200 || !provider) return toast("Code invalide, expiré ou compagnon indisponible.");
            const choice = await showSheet({
                title, text: aiProviders[provider.provider].label + " · " + provider.model + "\n" + provider.origin
                    + "\nCe fournisseur recevra les textes que tu choisis et l’historique de cette conversation IA.",
                options: ["Connecter le fournisseur", "Annuler"]
            });
            if (choice !== 0 || !stillHere()) return;
            link = { account: selected.account, code: raw, provider, expires: now() + linkLifetime };
            sessionHistory = undefined;
            system = undefined;
            show(selected);
        } catch {
            if (stillHere()) toast(unavailable);
        } finally {
            if (expected === generation) linking = false;
        }
    }

    function openPanel() {
        const selected = scope();
        if (selected) show(selected);
    }

    function setSystem(value: unknown) {
        const clean = value === undefined ? undefined : aiText(value, aiMaxSystem);
        if (value !== undefined && !clean) {
            toast(invalidPrompt);
            return false;
        }
        system = clean;
        toast(clean ? "Consigne enregistrée pour cette session." : "Consigne réinitialisée.");
        return true;
    }

    function show(selected: Scope, pendingText?: string, editSystem = false) {
        if (!valid(selected)) return;
        closePage();
        const ticket = pageTicket = {};
        const ready = () => pageTicket === ticket && valid(selected);
        const current = connection(selected);
        const history = current ? turns(current, selected) : [];
        const sections: Section[] = [];
        const pending = job?.link === current && job?.scope.channel === selected.channel ? job : undefined;
        const send = (text: string) => { if (ready()) void submit(text, selected); };

        if (!current) {
            if (nativeInput()) {
                sections.push({ type: "text", text: "Démarre le compagnon et saisis son code pour connecter le fournisseur." },
                    { type: "input", label: "Code de connexion local", maxLength: 48, onSubmit(code) {
                        if (ready()) void pair(code, selected, ready);
                    } });
            } else sections.push({ type: "text", text: unconnected() });
        } else if (editSystem) {
            const finish = (value: string | undefined) => {
                if (!ready() || connection(selected) !== current) return;
                if (typeof value === "string" && value.length > maxNativeSystem) return toast(invalidPrompt);
                if (setSystem(value)) show(selected);
            };
            const tooLong = (system?.length ?? 0) > maxNativeSystem;
            if (tooLong) sections.push({ type: "text",
                text: "La consigne actuelle dépasse la capacité de ce champ. Saisis une nouvelle consigne pour la remplacer."
            });
            sections.push({ type: "input", label: "Consigne de la session", initial: tooLong ? "" : system ?? "", maxLength: maxNativeSystem,
                onSubmit(value) { finish(value); }
            }, {
                type: "buttons", buttons: [
                    { label: "Réinitialiser la consigne", onPress() { finish(undefined); } },
                    { label: "Retour", onPress() { if (ready()) show(selected); } }
                ]
            });
        } else {
            const provider = aiProviders[current.provider.provider].label + " · " + current.provider.model;
            sections.push({ type: "text", text: provider });
            if (pendingText) {
                sections.push({ type: "code", title: "Message sélectionné", text: pendingText }, {
                    type: "buttons", buttons: [{ label: "Envoyer ce texte à " + aiProviders[current.provider.provider].label,
                        onPress() { send(pendingText); } }]
                });
            }
            if (pending) sections.push({ type: "text", text: "Demande lancée. Actualise le panneau quand la réponse est prête." });
            else if (!pendingText && nativeInput()) sections.push({
                type: "input", label: "Écrire une demande", maxLength: 1024, onSubmit: send
            });
            if (history.length) {
                for (const turn of history.slice(-4)) sections.push({
                    type: "code", title: turn.role === "user" ? "Toi" : title, text: turn.content
                });
            }
            const last = history.at(-1)?.content;
            const buttons: Button[] = [{ label: "Actualiser", onPress() { if (ready()) show(selected); } }];
            if (nativeInput() && !pending && !pendingText) buttons.push({
                label: "Modifier la consigne de la session", onPress() { if (ready()) show(selected, undefined, true); }
            });
            buttons.push({
                label: "Déconnecter le compagnon", onPress() {
                    if (!ready() || connection(selected) !== current) return;
                    reset();
                    toast("Compagnon déconnecté de Midnightcord AI.");
                    show(selected);
                }
            });
            if (last && typeof ui.copy === "function") buttons.push({
                label: "Copier la dernière réponse",
                onPress() { if (ready() && connection(selected) === current) ui.copy?.(last); }
            });
            if (pending) buttons.push({
                label: "Annuler la demande", onPress() {
                    if (!ready() || job !== pending) return;
                    cancel(pending);
                    show(selected);
                }
            });
            if (history.length && !pending) buttons.push({
                label: "Effacer l’historique", onPress() {
                    if (!ready() || connection(selected) !== current) return;
                    remember(current, selected, []);
                    show(selected);
                }
            });
            if (buttons.length) sections.push({ type: "buttons", buttons });
        }
        try {
            const opened = open({ title, sections, ...(ui.supportsRevocablePageOnClose === true && {
                onClose() {
                    if (pageTicket !== ticket) return;
                    pageTicket = undefined;
                    page = undefined;
                }
            }) });
            if (ready()) page = opened;
            else opened.revoke();
        } catch { if (pageTicket === ticket) closePage(); }
    }

    async function submit(raw: unknown, selected: Scope) {
        const current = connection(selected);
        if (!current) return toast(unconnected());
        const text = aiText(raw, aiMaxPrompt);
        if (!text) return toast(invalidPrompt);
        if (job || linking) return toast("Une demande est déjà en cours.");
        let history = turns(current, selected).slice(-(aiMaxTurns - 1));
        const temperature = temperatures.includes(settings.midnightcordAITemperature) ? Number(settings.midnightcordAITemperature) : 0.7;
        const prompt: AiTurn = { role: "user", content: text };
        let payload = aiPayload({ system, temperature, turns: [...history, prompt] });
        while (!payload && history.length) {
            history = history.slice(2);
            payload = aiPayload({ system, temperature, turns: [...history, prompt] });
        }
        if (!payload || !valid(selected)) return;
        const task: Job = { link: current, scope: selected };
        job = task;
        const expected = generation;
        const startedAt = now();
        let settled = false;
        const stillHere = () => job === task && generation === expected && valid(task.scope) && connection(task.scope) === current;
        show(selected);
        try {
            const start = await request(current.code, "/chat", payload);
            const id = start.payload?.id;
            if (start.status !== 202 || typeof id !== "string" || !aiJobPattern.test(id)) throw new Error();
            task.id = id;
            for (let poll = 0; poll < maxPolls && now() - startedAt < maxWait && stillHere(); poll++) {
                const state = await request(current.code, "/chat/" + id);
                if (!stillHere()) break;
                const status = state.payload?.status;
                if (state.status === 202 && status === "pending") {
                    await sleep(1000);
                    continue;
                }
                const answer = state.status === 200 && status === "done" ? aiText(state.payload?.text, aiMaxAnswer) : undefined;
                if (answer) {
                    const turn: AiTurn = { role: "assistant", content: answer };
                    const transcript = [...history, prompt, turn].slice(-(aiMaxTurns - 1));
                    while (transcript.length > 2 && !aiHistory(transcript).length) transcript.splice(0, 2);
                    remember(current, selected, transcript);
                    toast("Réponse prête dans Midnightcord AI.");
                } else toast(status === "timeout" ? "Le fournisseur a dépassé le délai de réponse." : "Le fournisseur n’a pas renvoyé de réponse utilisable.");
                settled = true;
                job = undefined;
                return;
            }
            if (stillHere()) toast("Le fournisseur a dépassé le délai de réponse.");
        } catch {
            if (stillHere()) toast(unavailable);
        } finally {
            if (!settled) cancel(task);
        }
    }

    const removeCommand = commands?.register?.({
        name: "midnightcord-ai", description: "Ouvrir ou utiliser Midnightcord AI en privé",
        subcommands: [
            { name: "ouvrir", description: "Afficher le panneau et la dernière réponse" },
            { name: "connecter", description: "Connecter le compagnon local Midnightcord AI", options: [
                { name: "code", description: "Code de connexion local", type: "text", maxLength: 48, required: true }
            ] },
            { name: "message", description: "Poser une question au fournisseur connecté", options: [
                { name: "texte", description: "Texte à envoyer", type: "text", maxLength: aiMaxPrompt, required: true }
            ] },
            { name: "consigne", description: "Choisir les instructions IA pour cette session", options: [
                { name: "texte", description: "Consigne, vide pour la réinitialiser", type: "text", maxLength: aiMaxSystem, required: false }
            ] },
            { name: "deconnecter", description: "Fermer la connexion IA sur cet appareil" }
        ],
        async execute(_raw, context) {
            const selected = scope(context);
            if (!selected) return;
            switch (context.subcommand?.[0]) {
                case "ouvrir": show(selected); break;
                case "connecter": await pair(context.options?.code, selected); break;
                case "message": await submit(context.options?.texte, selected); break;
                case "consigne": {
                    setSystem(context.options?.texte);
                    break;
                }
                case "deconnecter": reset(); toast("Compagnon déconnecté de Midnightcord AI."); break;
            }
        }
    });

    function selectedMessage(context: MessageContext, selected: Scope) {
        const item = context.message;
        if (item?.id === context.messageId && isSnowflake(context.messageId) && context.channelId === selected.channel
            && item.channel_id === selected.channel && hasVisibleMessageFlags(item.flags)
            && typeof item.content === "string" && !item.content.includes("||")) return aiText(item.content, aiMaxPrompt);
    }

    const removeMessageAction = ui.addMessageAction?.({
        label: "Demander à Midnightcord AI",
        visible(context) {
            const selected = scope(context);
            return Boolean(selected && connection(selected) && selectedMessage(context, selected));
        },
        onPress(context) {
            const selected = scope(context);
            if (!selected) return;
            const text = selectedMessage(context, selected);
            if (text && connection(selected)) show(selected, text);
        }
    });

    host.onAccountSwitch(reset);
    host.onUnload(() => {
        active = false;
        reset();
        removeMessageAction?.();
        removeCommand?.();
    });

    return {
        title, description: "Consulte le fournisseur IA connecté depuis un panneau privé.",
        buttons: [{ label: "Ouvrir Midnightcord AI", onPress: openPanel }],
        getTranslationCompanion: (scope: Scope) => getSingleTurnCompanion(scope, ["ollama"]),
        getCorrectionCompanion: (scope: Scope) => getSingleTurnCompanion(scope, ["groq", "ollama"])
    };
}
