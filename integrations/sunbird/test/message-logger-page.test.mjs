/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { test } from "node:test";
import { messageLoggerTextDiff } from "../message-logger-diff.mts";
import { filteredMessageLoggerHistoryPage, messageLoggerHistoryPage, messageLoggerLiveExportText, messageLoggerMaxQueryLength,
    messageLoggerRedactedText, normalizeMessageLoggerQuery } from "../message-logger-page.mts";

const timestamp = Date.UTC(2026, 11, 12, 9, 8, 7);
const messageId = "123456789012345678";
const edit = { kind: "edit", messageId, timestamp, before: "Avant", after: "Après" };

test("live text exports use the visible journal projection including truncation and diff options", () => {
    const source = [{ ...edit, before: "🧪\n" + "é".repeat(2_000) + "Hors aperçu", after: messageLoggerRedactedText },
        { ...edit, before: "Un mot", after: "Un autre mot" }];
    const options = { showEditDiffs: true, separatedDiffs: true };
    const display = messageLoggerHistoryPage(source, 0, assert.fail, options);
    const expected = display.sections.map(section =>
        section.title + "\r\n  " + section.text.replace(/\r\n?|\n/gu, "\r\n  ")
    );
    const text = messageLoggerLiveExportText(source, options);
    assert.ok(expected.every(section => text.includes(section)));
    assert.match(text, /🧪\r\n  é+…/);
    assert.match(text, /texte sensible masqué/);
    assert.match(text, /Avant \(− retiré\)/);
    assert.doesNotMatch(text, /Hors aperçu|123456789012345678/);
});

test("the session's per-message diff choice affects only that row in the journal and its text export", () => {
    const otherId = "623456789012345678";
    const source = [{ ...edit, before: "Carte bleue", after: "Carte verte" },
        { ...edit, messageId: otherId, before: "Un mot", after: "Un autre mot" }];
    const options = { showEditDiffs: true, disabledDiffs: new Set([messageId]) };
    const { sections } = messageLoggerHistoryPage(source, 0, assert.fail, options);
    assert.deepEqual(sections.filter(section => section.title !== "Message modifié").map(section => [section.title, section.text]), [
        ["Avant", "Carte bleue"],
        ["Après", "Carte verte"],
        ["Différence (− retiré, + ajouté)", "Un [+autre +]mot"]
    ]);
    const text = messageLoggerLiveExportText(source, options);
    assert.match(text, /Avant\r\n  Carte bleue\r\nAprès\r\n  Carte verte/);
    assert.match(text, /Un \[\+autre \+\]mot/);
});

test("the native live export action passes all rows matching the journal filter, not just its page", () => {
    const source = Array.from({ length: 8 }, (_, index) => ({
        ...edit,
        messageId: String(623456789012345678n + BigInt(index)),
        before: index === 7 ? "Hors critère" : "Sélection"
    }));
    let selected;
    const view = filteredMessageLoggerHistoryPage(source, { kind: "edit", query: "sélection" }, 1, assert.fail, {
        pageSize: 3, exportSelection: entries => { selected = entries; }
    });
    const button = view.sections.flatMap(section => section.buttons ?? []).find(item => item.label === "Exporter le filtre en texte");
    assert.equal(selected, undefined);
    button.onPress();
    assert.deepEqual(selected, source.slice(0, 7));
});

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

test("offers one bound erase action per visible message even with active differences and a filter", () => {
    const second = "223456789012345678", hidden = "323456789012345678";
    const source = [
        { ...edit, before: "A chercher", after: "B chercher" },
        { ...edit, before: "C chercher", after: "D chercher" },
        { ...edit, messageId: second, before: "Autre à chercher" },
        { ...edit, messageId: hidden, before: "Invisible ici" }
    ];
    const observed = [];
    const page = filteredMessageLoggerHistoryPage(source, { kind: "edit", query: "chercher" }, 0, assert.fail,
        { showEditDiffs: true }, value => observed.push(value));
    const actions = page.sections.flatMap(section => section.buttons ?? []);
    assert.deepEqual(actions.map(action => [action.label, action.danger]),
        [["Effacer ce message de la copie", true], ["Effacer ce message de la copie", true]]);
    actions[1].onPress();
    actions[0].onPress();
    assert.deepEqual(observed, [second, messageId]);
    assert.doesNotMatch(JSON.stringify(page), /(?:123456789012345678|223456789012345678|323456789012345678)/);
});

test("batch removal binds only distinct message IDs on the rendered page after filtering", () => {
    const second = "223456789012345678", third = "323456789012345678", hidden = "423456789012345678";
    const source = [
        { ...edit, before: "texte exclu", after: "invisible", messageId: hidden },
        { ...edit, before: "lot initial" },
        { ...edit, before: "lot répété" },
        { ...edit, before: "lot suivant", messageId: second },
        { ...edit, before: "lot page suivante", messageId: third }
    ];
    const selections = [];
    const viewed = page => filteredMessageLoggerHistoryPage(source, { kind: "edit", query: "lot" }, page, assert.fail, undefined,
        assert.fail, ids => selections.push(ids));
    const eraseDisplayed = page => page.sections.flatMap(section => section.buttons ?? [])
        .find(action => action.label === "Effacer les messages affichés");
    const first = viewed(0);
    const remove = eraseDisplayed(first);
    assert.ok(remove.danger);
    remove.onPress();
    assert.deepEqual(selections, [[messageId, second]]);
    assert.equal(eraseDisplayed(viewed(1)), undefined);
    assert.doesNotMatch(JSON.stringify(first), new RegExp([messageId, second, third, hidden].join("|")));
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

test("combines original author, message and UTC date filters with literal retained text", () => {
    const authorId = "423456789012345678";
    const otherAuthor = "523456789012345678";
    const older = Date.UTC(2026, 11, 11, 23, 59, 59);
    const midnight = Date.UTC(2026, 11, 12);
    const source = [
        { ...edit, authorId, before: "Premier texte" },
        { ...edit, authorId, timestamp: midnight, before: "Second texte" },
        { ...edit, authorId, timestamp: older, before: "Texte précédent" },
        { ...edit, before: "Texte historique sans auteur" },
        { ...edit, authorId: otherAuthor, before: "Texte d’un autre auteur" }
    ];
    const search = query => filteredMessageLoggerHistoryPage(source, { kind: "all", query }, 0, assert.fail).sections;
    const versions = query => search(query).filter(section => section.title === "Avant").map(section => section.text);
    assert.deepEqual(versions(`from:${authorId} after:2026-12-12 texte`), ["Premier texte", "Second texte"]);
    assert.deepEqual(versions(`user:${authorId} before:2026-12-12 message:${messageId}`), ["Texte précédent"]);
    assert.deepEqual(versions(`near:2026-12-13 from:${authorId}`), ["Premier texte"]);
    assert.deepEqual(versions("sans auteur"), ["Texte historique sans auteur"]);
    assert.doesNotMatch(JSON.stringify(search(`from:${authorId}`)), new RegExp(authorId));
    for (const invalid of ["from:", "user:nom", "message:42", "before:2026-02-29", "after:12/12/2026", "during:2026-13-01"]) {
        assert.equal(normalizeMessageLoggerQuery(invalid), undefined);
        assert.equal(search(invalid)[0].text, "Le filtre du journal est invalide.");
    }
});

test("invalid filters never fall back to an unfiltered view or echo their input", () => {
    for (const filter of [{ kind: "other" }, { kind: "all", query: "x".repeat(500) }, { kind: "edit", query: null },
        { kind: "all", query: "[privé]\u202e" }]) {
        const view = filteredMessageLoggerHistoryPage([edit], filter, 0, assert.fail);
        assert.deepEqual(view.sections, [{ type: "text", text: "Le filtre du journal est invalide." }]);
    }
});

test("the native inline diff preserves literal context and marks changes only when enabled", () => {
    const source = [{ ...edit, before: "Un <@123456789012345678> mot a ici.", after: "Un <@123456789012345678> mot b ici." }];
    const ordinary = messageLoggerHistoryPage(source, 0, assert.fail, { showEditDiffs: false, separatedDiffs: true });
    assert.deepEqual(ordinary.sections.slice(1).map(section => section.title), ["Avant", "Après"]);
    const view = messageLoggerHistoryPage(source, 0, assert.fail, { showEditDiffs: true });
    assert.deepEqual(view.sections[1], { type: "text", title: "Différence (− retiré, + ajouté)", text: "Un <@123456789012345678> mot [-a-][+b+] ici." });
    assert.equal(view.sections.length, 2);
});

test("separated differences preserve each version's context and carry through a history filter", () => {
    const source = [{ ...edit, before: "Un mot a ici.", after: "Un mot b ici." },
        { ...edit, kind: "delete", before: "Version supprimée" }];
    const view = filteredMessageLoggerHistoryPage(source, { kind: "edit", query: "mot b" }, 0, assert.fail,
        { showEditDiffs: true, separatedDiffs: true });
    assert.deepEqual(view.sections.slice(1), [
        { type: "text", title: "Avant (− retiré)", text: "Un mot [-a-] ici." },
        { type: "text", title: "Après (+ ajouté)", text: "Un mot [+b+] ici." }
    ]);
    const cleared = filteredMessageLoggerHistoryPage(source.slice(0, 1), { kind: "all" }, 0, assert.fail, { showEditDiffs: true });
    assert.equal(cleared.sections[1].title, "Différence (− retiré, + ajouté)");
});

test("redacted, incomplete, deletion and over-budget entries use ordinary history previews", () => {
    const options = { showEditDiffs: true, separatedDiffs: true };
    const longBefore = "a".repeat(500);
    const longAfter = "b".repeat(500);
    for (const [source, expected] of [
        [{ ...edit, before: messageLoggerRedactedText, after: "un texte sûr" }, [messageLoggerRedactedText, "un texte sûr"]],
        [{ ...edit, before: "un texte sûr", after: messageLoggerRedactedText }, ["un texte sûr", messageLoggerRedactedText]],
        [{ ...edit, before: "un texte sûr", after: undefined }, ["un texte sûr", "Version modifiée indisponible."]],
        [{ ...edit, before: "Des marques [-littérales-]", after: "Changé [+littéralement+]" },
            ["Des marques [-littérales-]", "Changé [+littéralement+]"]],
        [{ ...edit, before: longBefore, after: longAfter }, [longBefore, longAfter]],
        [{ ...edit, before: "a0".repeat(45), after: "a1".repeat(45) }, ["a0".repeat(45), "a1".repeat(45)]],
        [{ ...edit, before: "a".repeat(1_999) + "x", after: "a".repeat(1_999) + "y" }, ["a".repeat(1_999) + "x", "a".repeat(1_999) + "y"]]
    ]) {
        const view = messageLoggerHistoryPage([source], 0, assert.fail, options);
        assert.deepEqual(view.sections.slice(1).map(({ title, text }) => [title, text]), [["Avant", expected[0]], ["Après", expected[1]]]);
    }
    const deleted = messageLoggerHistoryPage([{ ...edit, kind: "delete", before: "Dernier", after: "masqué" }], 0, assert.fail, options);
    assert.deepEqual(deleted.sections.slice(1), [{ type: "text", title: "Dernier texte enregistré", text: "Dernier" }]);
});

test("the diff reconstructs both versions, preserves Discord tokens and trims a long equal context", () => {
    const first = "<@123456789012345678> teste 👩‍💻, puis a et z.";
    const second = "<@123456789012345679> teste 👨‍💻, puis b et w.";
    const parts = messageLoggerTextDiff(first, second);
    assert.equal(parts.filter(part => part.kind !== "added").map(part => part.text).join(""), first);
    assert.equal(parts.filter(part => part.kind !== "removed").map(part => part.text).join(""), second);
    assert.deepEqual(parts.slice(0, 2), [{ kind: "removed", text: "<@123456789012345678>" }, { kind: "added", text: "<@123456789012345679>" }]);
    assert.equal(parts.some(part => part.kind === "removed" && part.text === "👩‍💻"), true);
    assert.equal(parts.some(part => part.kind === "added" && part.text === "👨‍💻"), true);

    const prefix = "a".repeat(1_990);
    assert.deepEqual(messageLoggerTextDiff(prefix + "x fin", prefix + "y fin"), [
        { kind: "same", text: prefix }, { kind: "removed", text: "x" }, { kind: "added", text: "y" }, { kind: "same", text: " fin" }
    ]);
    assert.equal(messageLoggerTextDiff("x".repeat(2_001), ""), undefined);
});

test("the fallback without Intl keeps common grapheme sequences together", async () => {
    const intl = Object.getOwnPropertyDescriptor(globalThis, "Intl");
    Object.defineProperty(globalThis, "Intl", { configurable: true, value: undefined });
    try {
        const fallbackModule = await import(new URL("../message-logger-diff.mts?without-intl", import.meta.url));
        const old = "👩🏽‍💻 🇫🇷 e\u0301";
        const replacement = "👨🏼‍💻 🇨🇦 u\u0300";
        const parts = fallbackModule.messageLoggerTextDiff(old, replacement);
        assert.deepEqual(parts.filter(part => part.kind === "removed").map(part => part.text), ["👩🏽‍💻", "🇫🇷", "e\u0301"]);
        assert.deepEqual(parts.filter(part => part.kind === "added").map(part => part.text), ["👨🏼‍💻", "🇨🇦", "u\u0300"]);
    } finally {
        if (intl) Object.defineProperty(globalThis, "Intl", intl);
    }
});

test("filters to verified ghost mentions without widening searches or archived row deletion", () => {
    const direct = "223456789012345678", general = "323456789012345678";
    const otherAuthor = "423456789012345678", authorId = "523456789012345678";
    const rows = [
        { ...edit, kind: "delete", before: "texte commun", authorId },
        { ...edit, kind: "delete", messageId: direct, before: "mention commune", authorId, ghostPing: "direct" },
        { ...edit, kind: "delete", messageId: general, before: "mention autre", authorId: otherAuthor, ghostPing: "general" },
        { ...edit, before: "modification commune", authorId, ghostPing: "direct" },
        { ...edit, kind: "delete", before: "indicateur invalide", authorId, ghostPing: "true" }
    ];
    const allGhosts = filteredMessageLoggerHistoryPage(rows, { kind: "ghost" }, 0, assert.fail);
    assert.deepEqual(allGhosts.sections.filter(row => row.title?.startsWith("Mention")).map(row => row.title), [
        "Mention directe supprimée", "Mention générale supprimée"
    ]);
    const removed = [];
    const selected = filteredMessageLoggerHistoryPage(rows,
        { kind: "ghost", query: "from:" + authorId + " commune" }, 0, assert.fail, undefined,
        id => removed.push(id), assert.fail);
    selected.sections.flatMap(row => row.buttons ?? []).find(row => row.label === "Effacer ce message de la copie").onPress();
    assert.deepEqual(removed, [direct]);
    assert.match(JSON.stringify(selected.sections), /Mention directe supprimée/);
    assert.doesNotMatch(JSON.stringify(selected.sections), /Mention générale|texte commun|modification commune|indicateur invalide/);
});

test("media searches compose with status and retained text and never guess from legacy entries", () => {
    const source = [
        { ...edit, before: "Carte image", media: 3 },
        { ...edit, before: "Carte vidéo", media: 5 },
        { ...edit, before: "Aperçu image", media: 10 },
        { ...edit, before: "Le texte parle de media.jpg" },
        { ...edit, before: "Masque impossible", media: 2 },
        { ...edit, before: "Masque non numérique", media: "3" }
    ];
    const search = (query, kind = "edit") => filteredMessageLoggerHistoryPage(source, { kind, query }, 0, assert.fail).sections;
    const versions = query => search(query).filter(section => section.title === "Avant").map(section => section.text);
    assert.deepEqual(versions("has:ATTACHMENT carte"), ["Carte image", "Carte vidéo"]);
    assert.deepEqual(versions("has:image"), ["Carte image", "Aperçu image"]);
    assert.deepEqual(versions("has:video"), ["Carte vidéo"]);
    assert.deepEqual(versions("has:embed has:image après"), ["Aperçu image"]);
    assert.deepEqual(versions("has:embed has:attachment"), []);
    assert.deepEqual(versions("has:image media.jpg"), []);
    assert.equal(search("has:image", "delete")[0].text, "Aucun message ne correspond au filtre.");
    for (const invalid of ["has:", "has:spoiler", "has:__proto__"]) {
        assert.equal(normalizeMessageLoggerQuery(invalid), undefined);
        assert.equal(search(invalid)[0].text, "Le filtre du journal est invalide.");
    }
});

test("bounds user page sizes and archives only the exact filtered rows of the page", () => {
    const source = Array.from({ length: 11 }, (_, i) => ({
        ...edit,
        messageId: String(623456789012345678n + BigInt(i)),
        before: `Groupe ${i % 2 ? "hors filtre" : "choisi"} ${i}`
    }));
    const selections = [];
    const shown = filteredMessageLoggerHistoryPage(source, { kind: "edit", query: "choisi" }, 0, assert.fail, { pageSize: 5 },
        assert.fail, values => selections.push(values));
    assert.equal(shown.sections[0].text, "Page 1 sur 2");
    assert.deepEqual(shown.sections.filter(section => section.title === "Avant").map(row => row.text),
        ["Groupe choisi 0", "Groupe choisi 2", "Groupe choisi 4", "Groupe choisi 6", "Groupe choisi 8"]);
    shown.sections.flatMap(section => section.buttons ?? []).find(button => button.label === "Effacer les messages affichés").onPress();
    assert.deepEqual(selections, [[source[0].messageId, source[2].messageId, source[4].messageId, source[6].messageId, source[8].messageId]]);
    for (const bad of [0, -2, 100, Infinity, "5"]) {
        const defaultPage = messageLoggerHistoryPage(source, 0, assert.fail, { pageSize: bad });
        assert.equal(defaultPage.sections[0].text, "Page 1 sur 4");
        assert.equal(defaultPage.sections.filter(row => row.title === "Avant").length, 3);
    }
});

test("has:link checks retained visible HTTP and web text without reading hidden previews", () => {
    const source = [
        { ...edit, before: "texte", after: "Guide [abordé](HTTPS://example.invalid/guide)" },
        { ...edit, before: "Guide www.example.invalid.", after: "texte" },
        { ...edit, before: "fichier.png /docs/a", after: "ftp://example.invalid/a" },
        { ...edit, before: "https://foo@example.invalid", after: "https:///example.invalid" },
        { ...edit, before: messageLoggerRedactedText, after: messageLoggerRedactedText, media: 8 },
        { ...edit, kind: "delete", before: "aucun lien mémorisé", after: "https://example.invalid/ignored" }
    ];
    const search = (query, kind = "all") => filteredMessageLoggerHistoryPage(source, { kind, query }, 0, assert.fail).sections;
    assert.equal(normalizeMessageLoggerQuery("has:LINK guide"), "has:link guide");
    assert.deepEqual(search("has:link guide").filter(row => row.title === "Avant").map(row => row.text),
        ["texte", "Guide www.example.invalid."]);
    assert.equal(search("has:link", "delete")[0].text, "Aucun message ne correspond au filtre.");
    assert.equal(search("has:embed has:link")[0].text, "Aucun message ne correspond au filtre.");
});

test("negative exact filters do not treat an unproven author, message ID, date or room as absent", () => {
    const authorA = "423456789012345678", authorB = "523456789012345678";
    const channelId = "623456789012345678", guildId = "723456789012345678";
    const siblingId = "823456789012345678", older = Date.UTC(2026, 11, 11);
    const rows = [
        { ...edit, before: "texte premier", authorId: authorA },
        { ...edit, before: "texte autre auteur", authorId: authorB, messageId: siblingId, timestamp: older },
        { ...edit, before: "texte sans auteur", messageId: siblingId, timestamp: Number.NaN },
        { ...edit, before: "texte sans identifiant", messageId: "unknown", authorId: authorA }
    ];
    const search = (query, scope = { channelId, guildId }) => filteredMessageLoggerHistoryPage(rows, { kind: "edit", query }, 0, assert.fail, { scope }).sections;
    const versions = (query, scope) => search(query, scope).filter(section => section.title === "Avant").map(section => section.text);
    assert.deepEqual(versions(`!from:${authorA} in:${channelId} server:${guildId} texte`), ["texte autre auteur"]);
    assert.deepEqual(versions(`!user:${authorA} channel:${channelId} !guild:${authorA}`), ["texte autre auteur"]);
    assert.deepEqual(versions(`!message:${messageId}`), ["texte autre auteur", "texte sans auteur"]);
    assert.deepEqual(versions("!after:2026-12-12"), ["texte autre auteur"]);
    assert.deepEqual(versions(`guild:${authorA}`), []);
    assert.deepEqual(versions(`!in:${channelId}`), []);
    assert.deepEqual(versions(`!channel:${authorA}`, null), []);
    assert.deepEqual(versions(`!server:${guildId}`, null), []);
    for (const invalid of ["!!from:123456789012345678", "!in:#discussion", "!after:2026-02-29", "!has:", "!has:__proto__"]) {
        assert.equal(normalizeMessageLoggerQuery(invalid), undefined);
        assert.equal(search(invalid)[0].text, "Le filtre du journal est invalide.");
    }
});

test("negative media searches require witnessed empty lists and link exclusion requires retained versions", () => {
    const rows = [
        { ...edit, before: "Message sans média confirmé", media: 0 },
        { ...edit, before: "Texte non indexé" },
        { ...edit, before: "Document incomplet", media: 1 },
        { ...edit, before: "Image vérifiée", media: 3 },
        { ...edit, before: "Texte redigé", after: messageLoggerRedactedText },
        { ...edit, before: "Version non retrouvée", after: undefined },
        { ...edit, before: messageLoggerRedactedText, after: "Guide https://example.invalid/a" }
    ];
    const versions = query => filteredMessageLoggerHistoryPage(rows, { kind: "edit", query }, 0, assert.fail, { pageSize: 10 })
        .sections.filter(section => section.title === "Avant").map(section => section.text);
    assert.deepEqual(versions("!has:image !has:attachment"), ["Message sans média confirmé"]);
    assert.deepEqual(versions("!has:video !has:embed"), ["Message sans média confirmé"]);
    assert.deepEqual(versions("has:image !has:image"), []);
    assert.deepEqual(versions("!has:link"), ["Message sans média confirmé", "Texte non indexé", "Document incomplet", "Image vérifiée"]);
    assert.deepEqual(versions("has:link"), [messageLoggerRedactedText]);
});
