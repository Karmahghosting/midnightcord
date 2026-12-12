/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import test from "node:test";

import { unitConversionSummary } from "../unit-converter-summary.mjs";
import { registerUnitConverter } from "../unit-converter.mjs";

const account = "123456789012345678";
const otherAccount = "223456789012345678";
const channel = "323456789012345678";
const otherChannel = "423456789012345678";
const guild = "523456789012345678";
const messageId = "623456789012345678";
const nextMessageId = "723456789012345678";

function fixture({ enabled = true, withEvents = true, withRedraw = true, onSheet } = {}) {
    const place = { currentUserId: account, channelId: channel, guildId: guild };
    const actions = new Map(), events = new Map();
    const updates = [], removals = [], sheets = [], notices = [];
    const gateway = { messageUpdate: {}, messageDelete: {}, messageDeleteBulk: {} };
    let schema, settings, slot, switchAccount, unload;
    const host = {
        ...(withEvents && { gateway, on(signal, callback) { events.set(signal, callback); } }),
        onAccountSwitch(callback) { switchAccount = callback; },
        onUnload(callback) { unload = callback; },
        settings: {
            define(value) {
                schema = value;
                settings = Object.fromEntries(Object.entries(value).map(([key, spec]) => [key, spec.default]));
                return settings;
            }
        },
        ui: {
            currentPlace: () => ({ ...place }),
            addMessageAccessory(options) {
                slot = options;
                const remove = () => { removals.push("accessory"); };
                if (withRedraw) remove.update = id => updates.push(id);
                return remove;
            },
            addMessageAction(options) {
                actions.set(options.label, options);
                return () => { removals.push(options.label); };
            },
            async showSheet(options) {
                sheets.push(options);
                return onSheet ? onSheet(options) : -1;
            },
            toast: text => notices.push(text)
        }
    };
    const module = registerUnitConverter(host, { enabled, myUnits: "metric" });
    function context(content = "longueur 10 in.", id = messageId) {
        return {
            ...place, messageId: id,
            message: { id, channel_id: place.channelId, guild_id: place.guildId, type: 0, content }
        };
    }
    const convert = actions.get("Convertir les unités");
    return {
        module, place, context, convert, updates, removals, sheets, notices, settings, unload,
        dismiss: actions.get("Masquer la conversion"),
        slot,
        async select(context) {
            assert.equal(convert.visible(context), true);
            await convert.onPress(context);
        },
        change(setting, value) { settings[setting] = value; schema[setting].onChange(value); },
        account(next, updatePlace = true) {
            if (updatePlace) place.currentUserId = next;
            switchAccount(next);
        },
        event(name, payload, ok = true) { events.get(gateway[name])?.(payload, ok); }
    };
}

test("summarizes measurements using the existing converter with accurate compound lengths and weights", () => {
    assert.equal(unitConversionSummary("Il fait 32°F, taille 6 ft 2 in, 1.5 lb 8 oz, largeur 10 in.", "metric"),
        "32°F → 0.00°C · 6 ft 2 in → 1.88m · 1.5 lb 8 oz → 0.91kg · 10 in → 25.40cm");
    assert.equal(unitConversionSummary("-40°C; 1 m; 100 km/h; 15 cm; 1 kg.", "imperial"),
        "-40°C → -40.00°F · 1 m → 3ft3.37in · 100 km/h → 62.15mph · 15 cm → 5.91in · 1 kg → 2.21lb(s)");
    assert.equal(unitConversionSummary("10 inside, 2 in town, 5 m/h, 200 Fuzzy, 1 ft², 1 ft^2.", "metric"), "");
    assert.equal(unitConversionSummary("12 kg", "unknown"), "");
});

test("keeps spoilers, code, URLs, full messages and excess measurements out of the result", () => {
    const sample = "secret ||41°F|| \x6024°F\x60 \x60\x60\x60\n9°F\n\x60\x60\x60 <custom:8°F> https://example.test/33°F 2 ft private";
    assert.equal(unitConversionSummary(sample, "metric"), "2 ft → 0.61m");
    assert.equal(unitConversionSummary("only ||32°F and 3 ft", "metric"), "");
    assert.equal(unitConversionSummary("00123456789012345678g", "imperial"), "");
    assert.equal(unitConversionSummary(" 1 m" + "x".repeat(8000), "imperial"), "");
    assert.equal(unitConversionSummary("1 m 1 m 2 m 3 m 4 m 5 m 6 m 7 m", "imperial").split(" · ").length, 6);
});

test("renders and dismisses a conversion directly under only the selected message", async () => {
    const f = fixture();
    const input = f.context("details unrelated au résultat, 10 in.");
    assert.equal(f.slot.shouldHydrate(input), false);
    assert.equal(f.slot.render(input), null);
    await f.select(input);
    assert.equal(f.slot.shouldHydrate({ messageId }), true);
    assert.equal(f.slot.shouldHydrate({ messageId: nextMessageId }), false);
    assert.equal(f.slot.render(input), "10 in → 25.40cm");
    assert.equal(f.slot.render(f.context("autre message 10 in.", nextMessageId)), null);
    assert.equal(f.slot.render(f.context("ici 20 in.")), null);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.updates, [messageId]);
    assert.equal(f.dismiss.visible(input), true);
    f.dismiss.onPress(input);
    assert.equal(f.slot.render(input), null);
    assert.equal(f.slot.shouldHydrate(input), false);
    assert.equal(f.dismiss.visible(input), false);
    assert.deepEqual(f.updates, [messageId, messageId]);
});

test("requires exact current message and account before an action and drops stale menus", async () => {
    const f = fixture();
    const input = f.context();
    for (const patch of [
        { currentUserId: otherAccount },
        { messageId: nextMessageId },
        { channelId: otherChannel },
        { guildId: otherChannel },
        { message: { ...input.message, id: nextMessageId } },
        { message: { ...input.message, channel_id: otherChannel } },
        { message: { ...input.message, deleted: true } },
        { message: { ...input.message, redacted: true } },
        { message: { ...input.message, flags: 1 << 6 } }
    ]) {
        const other = { ...input, ...patch };
        assert.equal(f.convert.visible(other), false);
        await f.convert.onPress(other);
        assert.equal(f.slot.render(other), null);
    }
    assert.equal(f.convert.visible(input), true);
    f.event("messageUpdate", { id: messageId, channel_id: channel });
    await f.convert.onPress(input);
    assert.equal(f.slot.render(input), null);
    assert.deepEqual(f.updates, []);
});

test("revokes upon matching edit, deletion, bulk deletion, scene change or account transition", async () => {
    const f = fixture();
    const input = f.context();
    const second = f.context("20 in", nextMessageId);
    await f.select(input);
    await f.select(second);
    f.event("messageUpdate", { id: messageId, channel_id: otherChannel });
    f.event("messageUpdate", { id: messageId, channel_id: channel }, false);
    assert.ok(f.slot.render(input));
    f.event("messageUpdate", { id: messageId, channel_id: channel });
    assert.equal(f.slot.render(input), null);
    assert.ok(f.slot.render(second));
    f.event("messageDelete", { id: nextMessageId, channel_id: channel });
    assert.equal(f.slot.render(second), null);

    await f.select(input);
    await f.select(second);
    f.event("messageDeleteBulk", { ids: [messageId, nextMessageId], channel_id: channel });
    assert.equal(f.slot.render(input), null);
    assert.equal(f.slot.render(second), null);

    await f.select(input);
    f.place.channelId = otherChannel;
    assert.equal(f.slot.shouldHydrate({ messageId: nextMessageId }), false);
    f.place.channelId = channel;
    assert.equal(f.slot.render(input), null);
    await f.select(input);
    f.account(otherAccount, false);
    assert.equal(f.slot.render(input), null);
    assert.equal(f.convert.visible(input), false);
    f.account(account);
    assert.equal(f.slot.render(input), null);
});

test("native settings revoke displayed conversions and uninstall removes native handles", async () => {
    const f = fixture();
    const input = f.context();
    await f.select(input);
    f.change("unitConverterEnabled", false);
    assert.equal(f.slot.render(input), null);
    assert.equal(f.convert.visible(input), false);
    assert.equal(f.updates.at(-1), undefined);

    f.change("unitConverterEnabled", true);
    await f.select(input);
    f.change("unitConverterUnits", "imperial");
    assert.equal(f.slot.render(input), null);
    const metric = f.context("1 m");
    await f.select(metric);
    assert.equal(f.slot.render(metric), "1 m → 3ft3.37in");

    f.unload();
    assert.equal(f.slot.render(metric), null);
    assert.equal(f.convert.visible(metric), false);
    assert.deepEqual(f.removals, ["accessory", "Convertir les unités", "Masquer la conversion"]);
});

test("uses a sheet on hosts without scope-aware redraw and gives empty conversions local feedback", async () => {
    for (const options of [{ withEvents: false }, { withRedraw: false }]) {
        const f = fixture(options);
        assert.equal(f.dismiss, undefined);
        await f.select({ message: { content: "Il fait 32°F." } });
        assert.equal(f.sheets[0].text, "32°F → 0.00°C");
    }
    const f = fixture();
    await f.select(f.context("Aucun chiffre"));
    assert.deepEqual(f.notices, ["Aucune unité à convertir avec ce système."]);
    assert.deepEqual(f.sheets, []);
    assert.deepEqual(f.updates, []);
});

test("a deferred unit picker cannot change settings after an account switch", async () => {
    const gate = Promise.withResolvers();
    const f = fixture({ onSheet: () => gate.promise });
    const selecting = f.module.buttons[0].onPress();
    f.account(otherAccount);
    gate.resolve(0);
    await selecting;
    assert.equal(f.settings.unitConverterUnits, "metric");
});
