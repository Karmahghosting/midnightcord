/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { filteredMessageLoggerHistoryPage, messageLoggerHistoryPage, messageLoggerMaxQueryLength,
    messageLoggerRedactedText, normalizeMessageLoggerQuery } from "../message-logger-page.mts";

const timestamp = Date.UTC(2026, 11, 12, 9, 8, 7);
const messageId = "123456789012345678";
const edit = { kind: "edit", messageId, timestamp, before: "Avant", after: "Après" };

test("the native message history has an empty state without any navigation action", () => {
    assert.deepEqual(messageLoggerHistoryPage([], 10, assert.fail), {
        title: "Historique des messages",
        sections: [{ type: "text", text: "Aucune modification ni suppression enregistrée." }]
    });
});

test("edit and deletion views retain the supplied order and literal data without exposing identifiers", () => {
    const source = Object.freeze([Object.freeze({ kind: "delete", messageId, timestamp, before: "[message masqué]", after: "ignored" }),
        Object.freeze({ ...edit, timestamp: timestamp - 1_000, before: "# Littéral\n<@1234>", after: "**coucou** 🧪" })]);
    const view = messageLoggerHistoryPage(source, 0, assert.fail);
    assert.deepEqual(view.sections, [
        { type: "text", title: "Message supprimé", text: "12/12/2026 à 09:08:07 UTC" },
        { type: "text", title: "Dernier texte enregistré", text: "[message masqué]" },
        { type: "text", title: "Message modifié", text: "12/12/2026 à 09:08:06 UTC" },
        { type: "text", title: "Avant", text: "# Littéral\n<@1234>" },
        { type: "text", title: "Après", text: "**coucou** 🧪" }
    ]);
    assert.doesNotMatch(JSON.stringify(view), new RegExp(messageId));
});

test("page numbers clamp and buttons only request adjacent pages", () => {
    const source = Array.from({ length: 8 }, (_, index) => ({ ...edit, before: `Version ${index + 1}` }));
    const visits = [];
    const navigate = page => visits.push(page);
    const first = messageLoggerHistoryPage(source, -5, navigate);
    assert.equal(first.sections[0].text, "Page 1 sur 3");
    assert.deepEqual(first.sections.filter(section => section.title === "Avant").map(section => section.text), ["Version 1", "Version 2", "Version 3"]);
    first.sections.at(-1).buttons[0].onPress();
    const middle = messageLoggerHistoryPage(source, 1.8, navigate);
    assert.equal(middle.sections[0].text, "Page 2 sur 3");
    assert.deepEqual(middle.sections.at(-1).buttons.map(button => button.label), ["Page précédente", "Page suivante"]);
    middle.sections.at(-1).buttons.forEach(button => button.onPress());
    const last = messageLoggerHistoryPage(source, 500, navigate);
    assert.equal(last.sections[0].text, "Page 3 sur 3");
    assert.deepEqual(last.sections.filter(section => section.title === "Avant").map(section => section.text), ["Version 7", "Version 8"]);
    last.sections.at(-1).buttons[0].onPress();
    assert.deepEqual(visits, [1, 0, 2, 1]);
    assert.equal(messageLoggerHistoryPage(source, Number.NaN, navigate).sections[0].text, "Page 1 sur 3");
});

test("previews are UTF-16 bounded without splitting emoji and distinguish empty from unavailable text", () => {
    const prefix = "x".repeat(1_998);
    const view = messageLoggerHistoryPage([{ ...edit, before: prefix + "🧪 autre texte", after: "", timestamp: Number.NaN },
        { ...edit, before: "", after: undefined }], 0, assert.fail);
    assert.equal(view.sections[0].text, "Date indisponible.");
    assert.equal(view.sections[1].text, prefix + "…");
    assert.equal(view.sections[1].text.length <= 2_000, true);
    assert.equal(view.sections[2].text, "Aucun texte.");
    assert.equal(view.sections.at(-1).text, "Version modifiée indisponible.");
});

test("search queries are literal, NFC, case-insensitive, bounded and single line", () => {
    assert.equal(normalizeMessageLoggerQuery("  E\u0301quipe [ABC] .*  "), "équipe [abc] .*");
    assert.equal(normalizeMessageLoggerQuery("    "), "");
    assert.equal(normalizeMessageLoggerQuery("x".repeat(messageLoggerMaxQueryLength)), "x".repeat(messageLoggerMaxQueryLength));
    for (const invalid of [null, 123, "x".repeat(messageLoggerMaxQueryLength + 1), "İ".repeat(messageLoggerMaxQueryLength),
        "avant\naprès", "test\u202e", "\ud800"]) assert.equal(normalizeMessageLoggerQuery(invalid), undefined);
});

test("status filters preserve newest-first order and paginate after filtering", () => {
    const rows = Array.from({ length: 10 }, (_, index) => ({
        ...edit, kind: index % 2 ? "delete" : "edit", before: `Version ${index + 1}`
    }));
    const visited = [];
    const deleted = filteredMessageLoggerHistoryPage(rows, { kind: "delete" }, 20, next => visited.push(next));
    assert.equal(deleted.sections[0].text, "Page 2 sur 2");
    assert.deepEqual(deleted.sections.filter(section => section.title === "Dernier texte enregistré").map(section => section.text),
        ["Version 8", "Version 10"]);
    deleted.sections.at(-1).buttons[0].onPress();
    assert.deepEqual(visited, [0]);

    const edited = filteredMessageLoggerHistoryPage(rows, { kind: "edit" }, 0, assert.fail);
    assert.deepEqual(edited.sections.filter(section => section.title === "Avant").map(section => section.text), ["Version 1", "Version 3", "Version 5"]);
    assert.equal(edited.sections.some(section => section.title === "Message supprimé"), false);
    assert.equal(JSON.stringify(filteredMessageLoggerHistoryPage(rows, { kind: "all", query: " " }, 0, assert.fail)),
        JSON.stringify(messageLoggerHistoryPage(rows, 0, assert.fail)));
});

test("text search examines only retained before and after text and never searches metadata or masked values", () => {
    const source = [
        { ...edit, before: "Équipe [A+B] a proposé", after: "Document final" },
        { ...edit, kind: "delete", before: "Autre texte visible", after: "invisible" },
        { ...edit, before: messageLoggerRedactedText, after: "Document final" },
        { ...edit, before: "Différent sans correspondance", after: messageLoggerRedactedText }
    ];
    const result = (query, kind = "all") => filteredMessageLoggerHistoryPage(source, { kind, query }, 0, assert.fail).sections;
    assert.deepEqual(result(" e\u0301QUIPE [a+b] ").filter(section => section.title === "Avant").map(section => section.text), ["Équipe [A+B] a proposé"]);
    assert.deepEqual(result("DOCUMENT FINAL", "edit").filter(section => section.title === "Avant").map(section => section.text),
        ["Équipe [A+B] a proposé", messageLoggerRedactedText]);
    for (const sections of [result(".*"), result(messageId), result("12/12/2026"), result("masqué"), result("invisible"), result("document", "delete")]) {
        assert.deepEqual(sections, [{ type: "text", text: "Aucun message ne correspond au filtre." }]);
    }
});

test("invalid filters never fall back to an unfiltered view or echo their input", () => {
    for (const filter of [{ kind: "other" }, { kind: "all", query: "x".repeat(500) }, { kind: "edit", query: null },
        { kind: "all", query: "[privé]\u202e" }]) {
        const view = filteredMessageLoggerHistoryPage([edit], filter, 0, assert.fail);
        assert.deepEqual(view.sections, [{ type: "text", text: "Le filtre du journal est invalide." }]);
    }
});
