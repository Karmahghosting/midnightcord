/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { registerQuickCssEditor } from "../quick-css-editor.mts";

const first = "123456789012345678";
const second = "223456789012345678";
const initial = "/* exemple */\r\n.card {\n  color: red;\n}";
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

function fixture({ css = initial, native = true } = {}) {
    let account = first, schema, onAccount, onUnload;
    const pages = [], sheets = [], writes = [], toasts = [];
    const host = {
        themes: {
            supported: () => true,
            quickCss: () => css,
            setQuickCss(value, expected) {
                writes.push({ value, expected });
                if (css !== expected) return false;
                css = value;
                return true;
            }
        },
        settings: { define(spec) { schema = spec; } },
        ui: {
            ...(native && { supportsRevocablePageInput: true, supportsRevocablePageOnClose: true }),
            currentPlace: () => ({ currentUserId: account }),
            openRevocablePage(spec) {
                const item = { ...spec, closed: false, revoke() {
                    if (!this.closed) { this.closed = true; spec.onClose(); }
                } };
                pages.push(item);
                return item;
            },
            showSheet(options) {
                const waiting = Promise.withResolvers();
                sheets.push({ ...options, choose: waiting.resolve });
                return waiting.promise;
            },
            toast(text) { toasts.push(text); }
        },
        onAccountSwitch(handler) { onAccount = handler; },
        onUnload(handler) { onUnload = handler; }
    };
    const entry = registerQuickCssEditor(host);
    return {
        entry, schema, pages, sheets, writes, toasts,
        current() { return pages.at(-1); },
        sections() { return this.current().sections; },
        get css() { return css; },
        set css(value) { css = value; },
        press(label) {
            const button = this.sections().flatMap(section => section.buttons ?? []).find(button => button.label === label);
            assert.ok(button, label);
            button.onPress();
        },
        input() {
            const result = this.sections().find(section => section.type === "input");
            assert.ok(result);
            return result;
        },
        switchTo(value) { account = value; onAccount(value); },
        unload() { onUnload(); }
    };
}

test("the native editor is available from Settings and Backpack on hosts with revocable input and write support", () => {
    const missing = fixture({ native: false });
    assert.equal(missing.entry, undefined);
    assert.equal(missing.schema, undefined);
    const f = fixture();
    assert.equal(f.schema.quickCssEditor.onPress, f.entry.onPress);
    assert.equal(f.schema.quickCssEditor.title, "Modifier le QuickCSS");
    f.entry.onPress();
    assert.match(f.sections()[0].text, /3  .+color: red;/u);
    assert.deepEqual(f.writes, []);
});

test("editing, inserting and deleting lines stays in memory until a confirmed exact write", async () => {
    const f = fixture();
    f.schema.quickCssEditor.onPress();
    f.press("Ligne 3");
    f.press("Modifier cette ligne");
    assert.equal(f.input().initial, "  color: red;");
    f.input().onSubmit("  color: blue;");
    assert.match(f.sections()[0].text, /color: blue;/u);
    f.press("Ligne 3");
    f.press("Insérer une ligne avant");
    f.input().onSubmit("  width: 10px;");
    f.press("Ligne 1");
    f.press("Supprimer cette ligne du brouillon");
    f.press("Appliquer le QuickCSS");
    assert.equal(f.css, initial);
    assert.deepEqual(f.writes, []);
    assert.match(f.sheets[0].text, /color: blue;/u);
    f.sheets[0].choose(0);
    await nextTurn();
    assert.deepEqual(f.writes, [{ expected: initial, value: ".card {\n  width: 10px;\r\n  color: blue;\n}" }]);
    assert.equal(f.current().closed, true);
});

test("native pagination preserves untouched lines and trailing newlines", async () => {
    const source = Array.from({ length: 10 }, (_, index) => "/* " + (index + 1) + " */").join("\r\n") + "\r\n";
    const f = fixture({ css: source });
    f.entry.onPress();
    f.press("Lignes suivantes");
    assert.equal(f.sections()[0].title, "Lignes 7 à 11 sur 11");
    f.press("Ligne 10");
    f.press("Modifier cette ligne");
    f.input().onSubmit("/* édition */");
    f.press("Appliquer le QuickCSS");
    f.sheets[0].choose(0);
    await nextTurn();
    assert.equal(f.css, source.replace("/* 10 */", "/* édition */"));
});

test("the editor rejects stale views, time-of-confirmation CSS changes and account transitions", async () => {
    const f = fixture();
    f.entry.onPress();
    f.press("Ligne 3");
    f.press("Modifier cette ligne");
    const stale = f.input();
    stale.onSubmit("  color: blue;");
    stale.onSubmit("  color: green;");
    f.press("Appliquer le QuickCSS");
    f.css = ".cloud {}";
    f.sheets[0].choose(0);
    await nextTurn();
    assert.deepEqual(f.writes, []);
    assert.equal(f.css, ".cloud {}");
    f.entry.onPress();
    f.press("Ajouter une ligne à la fin");
    f.input().onSubmit(".draft {}");
    f.press("Appliquer le QuickCSS");
    f.switchTo(second);
    f.sheets[1].choose(0);
    await nextTurn();
    assert.equal(f.current().closed, true);
    assert.deepEqual(f.writes, []);
    f.unload();
    f.entry.onPress();
    assert.equal(f.current().closed, true);
});

test("the editor can recover from invalid text and requires explicit clearing of the stored stylesheet", async () => {
    const f = fixture({ css: ".one {}" });
    f.entry.onPress();
    f.press("Ligne 1");
    f.press("Modifier cette ligne");
    f.input().onSubmit(".one {}\n.two {}");
    assert.match(f.toasts.at(-1), /une seule ligne/u);
    f.input().onSubmit("");
    f.press("Appliquer le QuickCSS");
    assert.deepEqual(f.sheets[0].options, ["Effacer le QuickCSS", "Annuler"]);
    f.sheets[0].choose(1);
    await nextTurn();
    assert.deepEqual(f.writes, []);
    f.press("Appliquer le QuickCSS");
    f.sheets[1].choose(0);
    await nextTurn();
    assert.equal(f.css, "");
});
