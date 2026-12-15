/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";

import { prepareVencordThemeImport, readVencordExportThemeSelection } from "../cloud-file-themes.mts";

const ocean = "Ocean.theme.css";
const forest = "Forest.theme.css";
const themes = (enabledThemes, other = {}) => ({ plugins: {}, enabledThemes, ...other });
const display = (id, name = id, active = false) => ({ id, name, active });
const selection = files => readVencordExportThemeSelection({ settings: themes(files) });

test("accepts only local theme filenames from the designated export field", () => {
    assert.equal(readVencordExportThemeSelection(themes(undefined)), undefined);
    assert.equal(readVencordExportThemeSelection(themes([])), undefined);
    const unsafe = ["../escape.theme.css", ".hidden.theme.css", "LPT1.theme.css", "End.theme.css\n",
        "x\u202Etheme.theme.css", "https://example.test/Online.theme.css", "QuickCss.CSS", "alt.theme.json",
        "a..b.css", "con .css", "lpt².css", " a.css", `${"x".repeat(125)}.css`];
    const longStem = "x".repeat(124);
    assert.deepEqual(readVencordExportThemeSelection({ settings: themes([
        forest, ...unsafe, "Local.CSS", "Local.theme.css", forest, `${longStem}.css`, "Floraison claire.THEME.CSS"
    ], {
        themeLinks: ["https://themes.example.test/Untrusted.theme.css"],
        enabledThemeLinks: [ocean], themeNames: { [forest]: "Arbitrary filename label" }
    }) }), { ids: [forest, "Local.theme.css", `${longStem}.theme.css`, "Floraison claire.THEME.CSS"], malformed: false, online: true });
    assert.deepEqual(readVencordExportThemeSelection(themes(Array.from({ length: 101 }, () => forest))),
        { ids: [], malformed: true, online: false });
    assert.deepEqual(readVencordExportThemeSelection(themes(forest)), { ids: [], malformed: true, online: false });
    assert.throws(() => readVencordExportThemeSelection(JSON.parse('{"settings":{"plugins":{"__proto__":{}}}}')), /clé interdite/);
});

test("stock native selection paginates exact installed ids with bounded plain-text labels", async () => {
    let active = ocean;
    const applied = [];
    const reviewed = [];
    const installed = Array.from({ length: 10 }, (_, index) => `Disponible-${index + 1}.theme.css`);
    const adapter = {
        supported: () => true,
        list() {
            return [display(ocean, "Ocean", active === ocean), ...installed.map(id => display(id, "No\u202Eme", id === active))];
        },
        apply(id) { applied.push(id); active = id; }
    };
    const plan = prepareVencordThemeImport(adapter, selection([...installed, forest, "ocean.theme.css"]), () => true);
    assert.equal(plan.kind, "ready");
    assert.deepEqual(applied, []);
    assert.match(plan.preview, /10 thème\(s\)/);
    assert.match(plan.preview, /2 référence\(s\) à un fichier absent/);
    const result = await plan.choose(sheet => {
        reviewed.push(sheet);
        assert.doesNotMatch(sheet.text, /\u202E/u);
        return Promise.resolve(reviewed.length === 1 ? sheet.options.indexOf("Page suivante") : 1);
    }, () => true);
    assert.equal(result, "applied");
    assert.ok(reviewed.every(({ options }) => options.length <= 11));
    assert.deepEqual(applied, ["Disponible-10.theme.css"]);
});

test("missing native capability, current-account changes and native readback fail closed without a forced rollback", async () => {
    const selected = selection([forest]);
    assert.equal(prepareVencordThemeImport(undefined, selected, () => true).kind, "unavailable");
    const state = { activeTheme: ocean, applied: [], activeAccount: true };
    const adapter = {
        supported: () => true,
        list: () => [display(ocean, ocean, state.activeTheme === ocean), display(forest, forest, state.activeTheme === forest)],
        apply(id) { state.applied.push(id); }
    };
    const prepare = () => prepareVencordThemeImport(adapter, selected, () => state.activeAccount);
    const plan = prepare();
    assert.equal(plan.kind, "ready");
    assert.equal(await plan.choose(async () => 0, () => false), "cancelled");
    assert.equal(await plan.choose(async () => { state.activeAccount = false; return 0; }, () => true), "cancelled");
    assert.deepEqual(state.applied, []);
    state.activeAccount = true;
    assert.equal(await plan.choose(async () => { state.activeTheme = forest; return 0; }, () => true), "stale");
    assert.equal(prepare().kind, "unavailable");
    assert.deepEqual(state.applied, []);
    state.activeTheme = ocean;
    assert.equal(await plan.choose(async () => 0, () => true), "failed");
    assert.deepEqual(state.applied, [forest]);
    assert.equal(state.activeTheme, ocean);

    const failedPersistence = prepareVencordThemeImport({
        ...adapter,
        apply(id) {
            state.applied.push(id);
            state.activeTheme = id;
            throw new Error("Native persistence failure after changing the visible theme");
        }
    }, selected, () => true);
    assert.equal(await failedPersistence.choose(async () => 0, () => true), "failed");
    assert.deepEqual(state.applied, [forest, forest]);
    assert.equal(state.activeTheme, forest, "the migration must not force another write if the native change cannot be verified");
});
