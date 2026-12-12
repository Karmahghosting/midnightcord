/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { messageLoggerHistoryPage } from "../message-logger-page.mts";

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
