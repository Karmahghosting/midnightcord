/* SPDX-License-Identifier: GPL-3.0-or-later */

import type { GifRoulette, RouletteScope } from "./gif-roulette.mts";
import { maximumCountdownSeconds, type registerLocalCountdown } from "./local-countdown.mts";
import type { LocalTool, ToolResult } from "./more-commands.mts";
import { isSnowflake } from "./portable-settings.mjs";

type Page = { revoke(): void; };
type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "input"; label: string; initial: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; title?: string; buttons: Button[]; };
type Guard = <Args extends unknown[]>(run: (...args: Args) => void) => (...args: Args) => void;
type DraftPlace = { accountId: string; channelId: string; };
type DraftFeedback = { stale: string; inserted: string; failed: string; };

export interface MoreCommandsNativeUi {
    currentPlace?(): { currentUserId?: string | null; channelId?: string | null; guildId?: string | null; };
    supportsRevocablePageInput?: true;
    supportsRevocablePageOnClose?: true;
    openRevocablePage?(options: { title: string; sections: Section[]; onClose?(): void; }): Page;
    copy?(text: string): void;
    insertComposerForForeground?(options: { accountId: string; channelId: string; text: string; }): Promise<boolean>;
    toast?(message: string): void;
}

interface Services {
    active(): boolean;
    enabled(): boolean;
    foreground(): string | undefined;
    tools(): readonly LocalTool[];
    run(tool: LocalTool, options: Record<string, unknown>): ToolResult;
    gifRoulette?: GifRoulette;
    countdown(): ReturnType<typeof registerLocalCountdown>;
}

const label = "Ouvrir les outils locaux";
const drawLabel = "Tirer un GIF favori au hasard";
const gifTitle = "Roulette des GIF";
const gifDrawFailed = "Impossible de tirer un GIF à partir de tes favoris.";
const wrongPlace = "Le salon actif a changé. Relance le tirage depuis le salon voulu.";
const gifFeedback = {
    stale: wrongPlace, inserted: "GIF ajouté au brouillon.", failed: "Impossible d’insérer le GIF dans ce brouillon."
};
const textFeedback = {
    stale: "Le salon actif a changé. Ouvre l’outil depuis le salon voulu.",
    inserted: "Résultat ajouté au brouillon.",
    failed: "Impossible d’insérer le résultat dans ce brouillon."
};
const unsafeInput = /[\p{Cc}\p{Bidi_Control}\uD800-\uDFFF\u2028\u2029]/u;

export function createNativeMoreCommands(ui: MoreCommandsNativeUi, services: Services) {
    if (ui.supportsRevocablePageInput !== true || typeof ui.openRevocablePage !== "function" || typeof ui.toast !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const copy = typeof ui.copy === "function" ? ui.copy.bind(ui) : undefined;
    const insert = ui.supportsRevocablePageOnClose === true && typeof ui.insertComposerForForeground === "function"
        ? ui.insertComposerForForeground.bind(ui) : undefined;
    const roulette = ui.supportsRevocablePageOnClose === true && (copy || insert) ? services.gifRoulette : undefined;
    let view: { page?: Page; } | undefined;
    let timer: object | undefined;
    const report = (message: string) => { try { ui.toast?.(message); } catch { } };

    function close() {
        const page = view?.page;
        view = undefined;
        try { page?.revoke(); } catch { }
    }

    function invalidate() {
        timer = undefined;
        close();
    }

    function launch() {
        if (!services.active()) return;
        if (!services.enabled()) return report("Active MoreCommands dans les réglages Midnightcord.");
        const foreground = services.foreground();
        if (!foreground) return report("Le compte Discord actif n’a pas pu être identifié.");
        const account: string = foreground;
        invalidate();
        const inAccount = () => services.enabled() && services.foreground() === account;

        function show(title: string, build: (guard: Guard) => Section[]) {
            close();
            if (!inAccount()) return;
            const ticket: NonNullable<typeof view> = {};
            view = ticket;
            const current = () => view === ticket && inAccount();
            function guard<Args extends unknown[]>(run: (...args: Args) => void) {
                return (...args: Args) => {
                    if (view !== ticket) return;
                    if (!current()) { invalidate(); return; }
                    try { run(...args); }
                    catch { if (current()) report("Impossible d’utiliser cet outil local."); }
                };
            }
            function userDismissed() {
                if (view !== ticket) return;
                view = undefined;
                timer = undefined;
            }
            try {
                const page = open({
                    title, sections: build(guard),
                    ...(ui.supportsRevocablePageOnClose === true && { onClose: userDismissed })
                });
                if (current()) {
                    ticket.page = page;
                    return ticket;
                }
                else page.revoke();
            } catch {
                if (current()) {
                    invalidate();
                    report("Impossible d’ouvrir les outils MoreCommands.");
                }
            }
        }

        function catalog() {
            timer = undefined;
            show("Outils MoreCommands", guard => {
                const sections: Section[] = services.tools().map(tool => ({
                    type: "buttons", buttons: [{ label: tool.title, onPress: guard(() => toolPage(tool)) }]
                }));
                if (roulette?.scope(account)) sections.push({
                    type: "buttons", buttons: [{ label: drawLabel, onPress: guard(drawGif) }]
                });
                if (services.countdown()) sections.push({
                    type: "buttons", buttons: [{ label: "Compte à rebours", onPress: guard(() => countdownPage()) }]
                });
                return sections;
            });
        }

        function drawGif() {
            const scope = roulette?.scope(account);
            if (!roulette || !scope) return report(wrongPlace);
            const ticket = show(gifTitle, guard => [
                { type: "text", text: "Lecture de tes GIF favoris…" },
                { type: "buttons", buttons: [{ label: "Retour aux outils", onPress: guard(catalog) }] }
            ]);
            if (!ticket) return;
            const current = () => view === ticket && inAccount();
            void roulette.draw(scope, current).then(result => {
                if (!current()) return;
                if (!roulette.stillInPlace(scope)) { report(wrongPlace); catalog(); return; }
                if (result?.url) gifResult(scope, result.url);
                else show(gifTitle, guard => [
                    { type: "text", text: result?.error ?? gifDrawFailed },
                    { type: "buttons", buttons: [
                        { label: "Relancer le tirage", onPress: guard(drawGif) },
                        { label: "Retour aux outils", onPress: guard(catalog) }
                    ] }
                ]);
            }, () => {
                if (current()) { report(roulette.stillInPlace(scope) ? gifDrawFailed : wrongPlace); catalog(); }
            });
        }

        function gifResult(scope: RouletteScope, url: string) {
            if (!roulette?.stillInPlace(scope)) return;
            show(gifTitle, guard => [
                { type: "text", text: url },
                { type: "buttons", buttons: [
                    ...(insert ? [{ label: "Insérer le GIF dans le brouillon", onPress: guard(() => {
                        void insertDraft(scope, url + " ", () => roulette.stillInPlace(scope), () => gifResult(scope, url), gifFeedback);
                    }) }] : []),
                    ...(copy ? [{ label: "Copier le lien du GIF", onPress: guard(() => {
                        if (!roulette.stillInPlace(scope)) return report(wrongPlace);
                        copy(url);
                        report("Lien du GIF copié.");
                    }) }] : []),
                    { label: "Relancer le tirage", onPress: guard(() => {
                        if (roulette.stillInPlace(scope)) drawGif();
                        else report(wrongPlace);
                    }) },
                    { label: "Retour aux outils", onPress: guard(catalog) }
                ] }
            ]);
        }

        async function insertDraft({ accountId, channelId }: DraftPlace, text: string, stillInPlace: () => boolean, restore: () => void,
            feedback: DraftFeedback
        ) {
            const previous = view;
            if (!insert || !previous?.page || !stillInPlace()) return report(feedback.stale);
            const pending = {};
            view = pending;
            const current = () => view === pending && inAccount() && stillInPlace();
            try { previous.page.revoke(); }
            catch {
                if (current()) { view = previous; report("Impossible de revenir au composeur."); }
                return;
            }
            if (!current()) {
                if (view === pending) close();
                return;
            }
            let inserted = false;
            try { inserted = await insert({ accountId, channelId, text }); } catch { }
            if (!current()) {
                if (view === pending) close();
                return;
            }
            if (inserted) {
                close();
                report(feedback.inserted);
            } else {
                restore();
                report(feedback.failed);
            }
        }

        function composerChannel() {
            try {
                const place = ui.currentPlace?.();
                if (place?.currentUserId === account && isSnowflake(place.channelId)) return place.channelId;
            } catch { }
        }

        function toolPage(tool: LocalTool) {
            const options: Record<string, unknown> = {};
            const fields = tool.options ?? [];
            const channelId = insert ? composerChannel() : undefined;
            function result() {
                if (fields.some(field => field.required && !Object.hasOwn(options, field.name))) {
                    return report("Renseigne tous les champs obligatoires.");
                }
                presentResult(services.run(tool, options));
            }

            function presentResult(output: ToolResult) {
                const { text, draft } = output;
                show(tool.title, guard => {
                    const buttons: Button[] = [
                        { label: fields.length ? "Modifier les options" : "Relancer", onPress: guard(fields.length ? form : result) },
                        { label: "Retour aux outils", onPress: guard(catalog) }
                    ];
                    if (copy) buttons.unshift({ label: "Copier le résultat", onPress: guard(() => {
                        try { copy(text); report("Résultat copié."); }
                        catch { report("Impossible de copier le résultat."); }
                    }) });
                    if (draft && channelId && composerChannel() === channelId) buttons.unshift({
                        label: "Insérer le résultat dans le brouillon", onPress: guard(() => {
                            void insertDraft({ accountId: account, channelId }, text, () => composerChannel() === channelId,
                                () => presentResult(output), textFeedback);
                        })
                    });
                    return [{ type: "text", text }, { type: "buttons", buttons }];
                });
            }

            function form() {
                show(tool.title, guard => {
                    const sections: Section[] = [];
                    for (const field of fields) {
                        const { name, description } = field;
                        if (field.type === "boolean") {
                            const checked = options[name] === true;
                            sections.push({ type: "buttons", buttons: [{
                                label: description + (checked ? " · Oui" : " · Non"),
                                onPress: guard(() => { options[name] = !checked; form(); })
                            }] });
                        } else if (field.type === "text" && field.choices) {
                            const choices = field.choices.map(choice => ({
                                label: choice.name + (options[name] === choice.value ? " ✓" : ""),
                                onPress: guard(() => { options[name] = choice.value; form(); })
                            }));
                            if (!field.required) choices.unshift({
                                label: "Aucune" + (options[name] === undefined ? " ✓" : ""),
                                onPress: guard(() => { delete options[name]; form(); })
                            });
                            sections.push({ type: "buttons", title: description, buttons: choices });
                        } else {
                            const maxLength = field.type === "text" ? field.maxLength : Math.max(String(field.minValue).length, String(field.maxValue).length);
                            sections.push({ type: "input", label: description, initial: String(options[name] ?? ""), maxLength, onSubmit: guard(input => {
                                if (typeof input !== "string" || input.length > maxLength || unsafeInput.test(input)) return;
                                if (!input.trim()) delete options[name];
                                else if (field.type === "text") options[name] = input;
                                else {
                                    const value = Number(input);
                                    if (!/^-?\d+(?![\s\S])/.test(input) || !Number.isSafeInteger(value)
                                        || value < field.minValue || value > field.maxValue) {
                                        return report(`Entre un entier entre ${field.minValue} et ${field.maxValue}.`);
                                    }
                                    options[name] = value;
                                }
                                form();
                            }) });
                        }
                    }
                    sections.push({ type: "buttons", buttons: [
                        { label: "Exécuter", onPress: guard(result) },
                        { label: "Retour aux outils", onPress: guard(catalog) }
                    ] });
                    return sections;
                });
            }

            if (fields.length) form();
            else result();
        }

        function countdownPage(seconds = 3) {
            const engine = services.countdown();
            if (!engine) return;
            show("Compte à rebours", guard => [
                { type: "input", label: "Durée (secondes)", initial: String(seconds), maxLength: 2, onSubmit: guard(input => {
                    const duration = Number(input);
                    if (typeof input !== "string" || !/^\d{1,2}(?![\s\S])/.test(input)
                        || duration < 1 || duration > maximumCountdownSeconds) {
                        return report("Choisis une durée entière comprise entre 1 et 10 secondes.");
                    }
                    countdownPage(duration);
                }) },
                { type: "buttons", buttons: [
                    { label: "Lancer le compte à rebours", onPress: guard(() => {
                        const ticket = {};
                        timer = ticket;
                        const current = () => timer === ticket && inAccount();
                        let value: string | undefined;
                        let finished = false;
                        function progress() {
                            show("Compte à rebours", guarded => [
                                { type: "text", text: value ?? "" },
                                { type: "buttons", buttons: finished ? [
                                    { label: "Recommencer", onPress: guarded(() => countdownPage(seconds)) },
                                    { label: "Retour aux outils", onPress: guarded(catalog) }
                                ] : [
                                    { label: "Voir l’avancement", onPress: guarded(progress) },
                                    { label: "Annuler", onPress: guarded(catalog) }
                                ] }
                            ]);
                        }
                        const emit = (text: string, done: boolean) => {
                            if (!current()) return;
                            const first = value === undefined;
                            value = text;
                            finished = done;
                            if (done) timer = undefined;
                            // Later ticks must not reopen a page the user closed with Back.
                            if (first) progress();
                            else report(text);
                        };
                        void engine.start(seconds, current, emit).catch(() => emit("Le compte à rebours est indisponible.", true));
                    }) },
                    { label: "Retour aux outils", onPress: guard(catalog) }
                ] }
            ]);
        }

        catalog();
    }

    return { label, launch, invalidate };
}
