/* SPDX-License-Identifier: GPL-3.0-or-later */

import { petPetCode, petPetInputBytes, petPetOptions } from "./petpet-policy.mts";

type Page = { revoke(): void; };
type Button = { label: string; onPress(): void; };
type Section =
    | { type: "text"; text: string; }
    | { type: "input"; label: string; initial?: string; maxLength: number; onSubmit(text: string): void; }
    | { type: "buttons"; buttons: Button[]; };

export interface PetPetNativeUi {
    supportsRevocablePageInput?: true;
    openRevocablePage?(options: { title: string; sections: Section[]; }): Page;
    chooseLocalFile?(options: { maxBytes: number; }): Promise<Uint8Array | null>;
    toast?(message: string): void;
}

type Current = () => boolean;
export type PetPetOptions = NonNullable<ReturnType<typeof petPetOptions>>;
export type PetPetLoad = () => Promise<Uint8Array | null>;
type Render = (code: string, options: PetPetOptions, current: Current, report: (text: string) => void, load: PetPetLoad) => Promise<void>;
type View = { page?: Page; frame?: object; forgetCode(): void; };

const label = "Animer une image locale";

export function createNativePetPet(ui: PetPetNativeUi, enabled: Current, foreground: () => string | undefined, busy: Current, render: Render) {
    if (ui.supportsRevocablePageInput !== true || typeof ui.openRevocablePage !== "function"
        || typeof ui.chooseLocalFile !== "function" || typeof ui.toast !== "function") return;
    const open = ui.openRevocablePage.bind(ui);
    const chooseFile = ui.chooseLocalFile.bind(ui);
    let view: View | undefined;

    function report(text: string) { try { ui.toast?.(text); } catch { } }
    function close(ticket: View) {
        const page = ticket.page;
        ticket.page = undefined;
        ticket.frame = undefined;
        try { page?.revoke(); } catch { }
    }

    function invalidate() {
        const ticket = view;
        view = undefined;
        if (ticket) {
            ticket.forgetCode();
            close(ticket);
        }
    }

    function openFile() {
        if (!enabled()) return report("Active PetPet dans les réglages Midnightcord.");
        const account = foreground();
        if (!account) return report("Compte Discord actif indisponible.");
        if (busy()) return report("Une animation PetPet est déjà en cours.");
        invalidate();
        let code = "";
        let options = petPetOptions()!;
        const ticket: View = { forgetCode() { code = ""; } };
        view = ticket;
        const current = () => view === ticket && enabled() && foreground() === account;

        function present(sections: (onView: Current) => Section[]) {
            close(ticket);
            if (!current()) return;
            const frame = {};
            ticket.frame = frame;
            const onView = () => ticket.frame === frame && current();
            const page = open({ title: "PetPet", sections: sections(onView) });
            if (onView()) ticket.page = page;
            else page.revoke();
        }

        function editor() {
            try {
                present(onView => {
                    function number(label: string, field: keyof PetPetOptions): Section {
                        const resolution = field === "resolution";
                        return { type: "input", label, initial: String(options[field]), maxLength: resolution ? 3 : 4, onSubmit(text) {
                            if (!onView()) return;
                            const value = Number(text);
                            const next = /^\d{1,4}(?![\s\S])/.test(text) && (resolution
                                ? petPetOptions(value, options.delayMs) : petPetOptions(options.resolution, value));
                            if (!next) return report(resolution ? "Choisis une résolution entre 32 et 256 px." : "Choisis un délai entre 20 et 1 000 ms.");
                            options = next;
                            editor();
                        } };
                    }
                    return [
                        { type: "text", text: "Choisis une image PNG, JPEG ou WebP statique de 4 Mio maximum." },
                        { type: "input", label: code ? "Changer le code du compagnon" : "Code temporaire du compagnon", maxLength: 48, onSubmit(text) {
                            if (!onView()) return;
                            const next = text.trim();
                            if (!petPetCode.test(next)) return report("Saisis le code temporaire affiché par le compagnon PetPet.");
                            code = next;
                            editor();
                        } },
                        number("Résolution du GIF (px)", "resolution"),
                        number("Durée par image (ms)", "delayMs"),
                        { type: "buttons", buttons: [
                            { label: "Choisir l’image…", onPress() { if (onView()) void submit(); } },
                            { label: "Annuler", onPress() { if (onView()) invalidate(); } }
                        ] }
                    ];
                });
            } catch {
                invalidate();
                report("Impossible d’ouvrir PetPet.");
            }
        }

        async function submit() {
            if (!code) return report("Saisis le code temporaire affiché par le compagnon PetPet.");
            if (busy()) return report("Une animation PetPet est déjà en cours.");
            const confirmedCode = code;
            code = "";
            try {
                present(onView => [
                    { type: "text", text: "Préparation locale du GIF…" },
                    { type: "buttons", buttons: [{ label: "Annuler", onPress() { if (onView()) invalidate(); } }] }
                ]);
                if (current()) {
                    await render(confirmedCode, options, current, report, () => chooseFile({ maxBytes: petPetInputBytes }));
                }
            } catch {
                if (current()) report("Impossible d’ouvrir la sélection d’image.");
            } finally {
                if (view === ticket) invalidate();
            }
        }

        editor();
    }

    return { label, openFile, invalidate };
}
