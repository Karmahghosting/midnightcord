/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { registerTextReplaceEditor } from "../text-replace-editor.mts";
import { registerTextReplaceRegex } from "../text-replace-regex.mts";
import { registerTextReplace } from "../text-replace.mts";

const me = "123456789012345677";
const other = "123456789012345678";
const literalKey = "textReplaceStringRules";
const regexKey = "textReplaceRegexRules";
const manager = "Gérer les règles de remplacement";
const tester = "Tester les règles de remplacement";

function fixture({ literal = [], regex = [], native = true, writable = true } = {}) {
    let account = me;
    const definitions = {}, values = {};
    const pages = [], toasts = [], writes = [], accountSwitched = [], unloading = [];
    const host = {
        settings: { define(schema) {
            const settings = {};
            for (const [key, spec] of Object.entries(schema)) {
                definitions[key] = spec;
                values[key] = spec.default;
                if (spec.type === "button") continue;
                Object.defineProperty(settings, key, {
                    get: () => values[key],
                    ...(writable && spec.type === "text" && { set(next) {
                        values[key] = next;
                        writes.push([key, JSON.parse(next)]);
                    } })
                });
            }
            return settings;
        } },
        ui: {
            ...(native && { supportsRevocablePageInput: true }),
            currentPlace: () => ({ currentUserId: account }),
            toast(value) { toasts.push(value); },
            openRevocablePage(options) {
                const page = { ...options, revoked: false };
                pages.push(page);
                return { revoke() { page.revoked = true; } };
            }
        },
        onAccountSwitch(fn) { accountSwitched.push(fn); },
        onUnload(fn) { unloading.push(fn); }
    };
    const stringTool = registerTextReplace(host, { enabled: true });
    const regexTool = registerTextReplaceRegex(host, { regexRules: JSON.stringify(regex) }, stringTool.enabled);
    values[literalKey] = JSON.stringify(literal);
    const editor = registerTextReplaceEditor(host, { stringRules: stringTool.ruleList, regexRules: regexTool.ruleList }, stringTool.enabled,
        value => regexTool.testAllRules(stringTool.testAllRules(value)));
    return {
        definitions, editor, pages, toasts, values, writes,
        apply(text) { return regexTool.transform(stringTool.transform(text)); },
        switchAccount(next) { account = next; accountSwitched.forEach(fn => fn(next)); },
        external(key, value) { values[key] = value; definitions[key].onChange?.(value); },
        unload() { unloading.forEach(fn => fn()); },
        button(label) {
            const button = pages.at(-1).sections.flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, "Missing " + label);
            return button.onPress;
        },
        input(label) {
            const input = pages.at(-1).sections.find(section => section.type === "input" && section.label === label);
            assert.ok(input, "Missing " + label);
            return input;
        }
    };
}

test("the native settings and Backpack edit separate ordered literal and RE2 rules", () => {
    const existing = { find: "bjr", replace: "bon matin", scope: "myMessages", name: "Règle Classic" };
    const f = fixture({ literal: [existing], regex: [{ find: "/matin/g", replace: "jour" }] });
    assert.equal(f.definitions.textReplaceManageRules.type, "button");
    assert.equal(f.definitions.textReplaceManageRules.title, manager);
    f.definitions.textReplaceManageRules.onPress();
    f.button("Règles littérales")();
    f.button("Ajouter une règle")();
    f.button("Modifier la recherche")();
    f.input("Texte à rechercher").onSubmit("rdv.");
    f.button("Modifier le remplacement")();
    f.input("Remplacement").onSubmit("rendez-vous");
    f.button("Modifier la condition")();
    f.input("Seulement si le message contient").onSubmit("matin");
    assert.deepEqual(f.writes, []);
    f.button("Enregistrer la règle")();
    assert.deepEqual(f.writes, [[literalKey, [existing, {
        find: "rdv.", replace: "rendez-vous", onlyIfIncludes: "matin", scope: "myMessages"
    }]]]);
    assert.equal(f.apply("bjr rdv. rdvx"), "bon jour rendez-vous rdvx");
    assert.equal(f.apply("rdv. rdvx"), "rdv. rdvx");

    f.editor.buttons.find(button => button.label === manager).onPress();
    f.button("Expressions régulières")();
    f.button("Modifier la règle 1")();
    f.button("Modifier la recherche")();
    const field = f.input("Expression régulière");
    assert.equal(field.initial, "/matin/g");
    field.onSubmit("/^bon/gi");
    f.button("Modifier le remplacement")();
    f.input("Remplacement").onSubmit("Bonjour");
    f.button("Enregistrer la règle")();
    assert.deepEqual(f.writes.at(-1), [regexKey, [{
        find: "/^bon/gi", replace: "Bonjour", onlyIfIncludes: "", scope: "myMessages"
    }]]);
    assert.equal(f.apply("bjr rdv."), "Bonjour matin rendez-vous");
});

test("long and multiline Classic values and metadata survive native edits, with confirmed deletion", () => {
    const legacy = {
        find: "café", replace: "é".repeat(1_500) + "\nfin", onlyIfIncludes: "avec\nsucre",
        scope: "allMessages", name: "Import", id: "classic", future: { keep: true }
    };
    const otherRule = { find: "b", replace: "B" };
    const invalid = { find: false, replace: "invalid legacy row" };
    const f = fixture({ literal: [legacy, otherRule, invalid] });
    f.editor.buttons[0].onPress();
    f.button("Règles littérales")();
    f.button("Modifier la règle 1")();
    f.button("Modifier le remplacement")();
    assert.equal(f.input("Remplacement").maxLength, 1_024);
    assert.equal(f.input("Remplacement").initial, undefined);
    assert.match(JSON.stringify(f.pages.at(-1).sections), /champ JSON/);
    f.button("Retour à la règle")();
    f.button("Modifier la recherche")();
    f.input("Texte à rechercher").onSubmit("thé");
    f.button("Enregistrer la règle")();
    assert.deepEqual(f.writes.at(-1), [literalKey, [{ ...legacy, find: "thé" }, otherRule, invalid]]);

    f.button("Supprimer la règle 2")();
    f.button("Annuler")();
    assert.equal(f.writes.length, 1);
    f.button("Supprimer la règle 3")();
    f.button("Confirmer la suppression")();
    assert.deepEqual(f.writes.at(-1), [literalKey, [{ ...legacy, find: "thé" }, otherRule]]);
});

test("malformed RE2 expressions and changes that displace another active rule are rejected", () => {
    const regex = [{ find: "/x/g", replace: "done" }, ...Array.from({ length: 7 }, (_, index) => ({
        find: `/a${index}{64}/g`, replace: "done"
    }))];
    const f = fixture({ regex });
    f.definitions.textReplaceManageRules.onPress();
    f.button("Expressions régulières")();
    f.button("Modifier la règle 1")();
    f.button("Modifier la recherche")();
    f.input("Expression régulière").onSubmit("/(x)\\1/g");
    f.button("Enregistrer la règle")();
    assert.match(f.toasts.at(-1), /incompatible avec RE2/);
    f.button("Modifier la recherche")();
    f.input("Expression régulière").onSubmit("/x{64}/g");
    f.button("Enregistrer la règle")();
    assert.match(f.toasts.at(-1), /désactiverait une autre règle/);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(JSON.parse(f.values[regexKey]), regex);
});

test("account, rule revision, switch and unload changes revoke draft and delete callbacks", () => {
    const original = JSON.stringify([{ find: "foo", replace: "bar" }]);
    const f = fixture({ literal: JSON.parse(original) });
    const launch = () => {
        f.definitions.textReplaceManageRules.onPress();
        f.button("Règles littérales")();
    };
    launch();
    f.button("Modifier la règle 1")();
    f.button("Modifier le remplacement")();
    f.input("Remplacement").onSubmit("next");
    const staleSave = f.button("Enregistrer la règle");
    f.external(literalKey, "[]");
    f.external(literalKey, original);
    staleSave();
    assert.equal(f.pages.at(-1).revoked, true);

    launch();
    f.button("Supprimer la règle 1")();
    const staleDelete = f.button("Confirmer la suppression");
    f.switchAccount(other);
    f.switchAccount(me);
    staleDelete();
    launch();
    f.button("Supprimer la règle 1")();
    const offDelete = f.button("Confirmer la suppression");
    f.external("textReplaceEnabled", false);
    offDelete();
    launch();
    f.button("Supprimer la règle 1")();
    const unloadedDelete = f.button("Confirmer la suppression");
    f.unload();
    unloadedDelete();
    assert.deepEqual(f.writes, []);
    assert.equal(f.values[literalKey], original);
});

test("older, read-only and malformed hosts retain the multiline JSON fallback", () => {
    const older = fixture({ native: false });
    assert.equal(older.editor, undefined);
    assert.equal(older.definitions.textReplaceManageRules, undefined);
    assert.equal(older.definitions[literalKey].multiline, true);
    const readOnly = fixture({ writable: false });
    readOnly.editor.buttons[0].onPress();
    readOnly.button("Règles littérales")();
    assert.match(readOnly.toasts.at(-1), /champ JSON/);
    assert.equal(readOnly.pages.length, 1);

    const malformed = fixture();
    malformed.external(regexKey, "{");
    malformed.editor.buttons[0].onPress();
    malformed.button("Expressions régulières")();
    assert.match(malformed.toasts.at(-1), /Corrige le tableau JSON/);
    assert.deepEqual(malformed.writes, []);
});

test("the native tester previews stored Classic rules in order and leaves live rules and messages untouched", () => {
    const f = fixture({
        literal: [
            { find: "brb", replace: "de retour", scope: "myMessages" },
            { find: "retour", replace: "retour demain", onlyIfIncludes: "de retour", scope: "othersMessages" }
        ],
        regex: [
            { find: "/^de retour demain/g", replace: "À demain\\nBonne journée", scope: "othersMessages" },
            { find: "/journée/g", replace: "soirée", scope: "allMessages" }
        ],
        writable: false
    });
    assert.equal(f.definitions.textReplaceTestRules.title, tester);
    assert.equal(f.apply("brb"), "de retour");
    f.external("textReplaceEnabled", false);
    f.definitions.textReplaceTestRules.onPress();
    const form = f.pages.at(-1);
    f.input("Texte d’essai").onSubmit("brb");
    assert.equal(form.revoked, true);
    assert.deepEqual(f.pages.at(-1).sections.filter(section => section.type === "code"), [
        { type: "code", title: "Texte d’essai", text: "brb", monospace: true },
        { type: "code", title: "Après remplacement", text: "À demain\nBonne soirée", monospace: true }
    ]);
    assert.equal(f.apply("brb"), "brb");
    assert.deepEqual(f.writes, []);
    f.button("Modifier le texte d’essai")();
    assert.equal(f.input("Texte d’essai").initial, "brb");
});

test("the tester masks detected secrets, preserves protected tokens, and invalidates stale forms", () => {
    const dummyKey = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const f = fixture({ literal: [{ find: "subject", replace: dummyKey, scope: "othersMessages" }] });
    f.editor.buttons.find(button => button.label === tester).onPress();
    f.input("Texte d’essai").onSubmit("subject");
    assert.equal(f.pages.at(-1).sections[1].text, "[valeur masquée]");
    f.button("Modifier le texte d’essai")();
    const code = "`subject` https://example.invalid/subject <@123456789012345678>";
    f.input("Texte d’essai").onSubmit(code);
    assert.equal(f.pages.at(-1).sections[1].text, code);

    f.button("Modifier le texte d’essai")();
    const stale = f.input("Texte d’essai");
    f.switchAccount(other);
    const count = f.pages.length;
    stale.onSubmit("subject");
    assert.equal(f.pages.length, count);
    assert.equal(f.pages.at(-1).revoked, true);
    assert.deepEqual(f.writes, []);
});
