/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { maxVencordExportBytes, prepareVencordQuickCssImport, readVencordExportQuickCss } from "../cloud-file-quickcss.mts";

const original = ":root { color: blue; }";
const imported = ":root { color: red; }";
const backup = css => ({ settings: { plugins: {} }, quickCss: css });

function fixture(prepare = prepareVencordQuickCssImport, next = imported) {
    let active = true;
    let current = original;
    const writes = [];
    const themes = {
        supported: () => true,
        quickCss() { return current; },
        setQuickCss(value, expected) {
            writes.push({ value, expected });
            if (current !== expected) return false;
            current = value;
            return true;
        }
    };
    const isActive = () => active;
    return {
        plan: prepare(themes, next, isActive), writes, themes, isActive,
        current: () => current, edit: css => { current = css; }, switchAccount: () => { active = false; }
    };
}

test("reads only the top-level Vencord sheet and distinguishes absent from deliberately empty", () => {
    assert.equal(maxVencordExportBytes, 8 * 1024 * 1024);
    assert.equal(readVencordExportQuickCss({ plugins: {} }), undefined);
    assert.equal(readVencordExportQuickCss({ settings: { plugins: {}, quickCss: imported } }), undefined);
    assert.equal(readVencordExportQuickCss(backup("")), "");
    assert.equal(readVencordExportQuickCss(backup(" \r\n\t ")), "");
    assert.equal(readVencordExportQuickCss(backup("\uFEFF" + imported)), imported);
    assert.throws(() => readVencordExportQuickCss(backup(null)), /QuickCSS invalide/);
    assert.equal(readVencordExportQuickCss({ quickCss: imported }), imported);
    assert.equal(readVencordExportQuickCss({ quickCss: "" }), "");
    assert.throws(() => readVencordExportQuickCss({ quickCss: imported, settings: null }), /sauvegarde/);
    assert.throws(() => readVencordExportQuickCss({ quickCss: "\0" }), /caractères invalides/);
    assert.throws(() => readVencordExportQuickCss(JSON.parse('{"settings":{"plugins":{"__proto__":{}}},"quickCss":"x"}')),
        /clé interdite/);
});

test("counts UTF-8 bytes and rejects malformed Unicode independently of TextEncoder", () => {
    const boundary = "😀".repeat(65_536);
    assert.equal(readVencordExportQuickCss(backup(boundary)), boundary);
    assert.throws(() => readVencordExportQuickCss(backup(boundary + "é")), /256 Kio/);
    assert.throws(() => readVencordExportQuickCss(backup("a\u0000b")), /caractères invalides/);
    assert.throws(() => readVencordExportQuickCss(backup("a\uD800b")), /caractères invalides/);
});

test("requires native setter, shows bounded plain preview, and wraps the confirmed edit in exact CAS", () => {
    const f = fixture(prepareVencordQuickCssImport, "\u202E" + imported.repeat(70));
    const next = "\u202E" + imported.repeat(70);
    assert.equal(prepareVencordQuickCssImport({ ...f.themes, setQuickCss: undefined }, imported, f.isActive).kind, "unsupported");
    assert.equal(prepareVencordQuickCssImport({ ...f.themes, supported: () => false }, imported, f.isActive).kind, "unsupported");
    assert.equal(prepareVencordQuickCssImport(f.themes, original, f.isActive).kind, "unchanged");
    assert.equal(f.plan.kind, "ready");
    assert.match(f.plan.preview, /Début de la feuille importée/);
    assert.doesNotMatch(f.plan.preview, /\u202E/u);
    assert.ok(f.plan.preview.length < 1_300);
    assert.equal(f.plan.isUnchanged(), true);
    assert.deepEqual(f.writes, []);

    assert.equal(f.plan.apply(), "applied");
    assert.equal(f.plan.apply(), "stale");
    assert.deepEqual(f.writes, [{ value: next, expected: original }]);
    assert.equal(f.current(), next);
    assert.equal(f.plan.rollback(), "restored");
    assert.deepEqual(f.writes[1], { value: original, expected: next });
    assert.equal(f.current(), original);
});

test("guards confirmation and rollback from account switches or concurrent edits", () => {
    const switching = fixture();
    switching.switchAccount();
    assert.equal(switching.plan.apply(), "stale");
    assert.deepEqual(switching.writes, []);

    const editing = fixture();
    editing.edit(".new {}");
    assert.equal(editing.plan.isUnchanged(), false);
    assert.equal(editing.plan.apply(), "stale");
    assert.deepEqual(editing.writes, []);

    const changingAfterSave = fixture();
    assert.equal(changingAfterSave.plan.apply(), "applied");
    changingAfterSave.edit(".new {}");
    assert.equal(changingAfterSave.plan.rollback(), "stale");
    assert.equal(changingAfterSave.writes.length, 1);
    assert.equal(changingAfterSave.current(), ".new {}");
});

test("only acknowledges a persisted native write and lets a confirmed empty sheet clear the CSS", () => {
    const failing = fixture(themes => prepareVencordQuickCssImport({
        ...themes, setQuickCss() { return true; }
    }, imported, () => true));
    assert.equal(failing.plan.apply(), "failed");
    assert.equal(failing.plan.rollback(), "stale");
    assert.equal(failing.current(), original);

    const empty = fixture(prepareVencordQuickCssImport, "");
    assert.match(empty.plan.preview, /effacera/);
    assert.equal(empty.plan.apply(), "applied");
    assert.equal(empty.current(), "");
    assert.equal(empty.plan.rollback(), "restored");
    assert.equal(empty.current(), original);
});
