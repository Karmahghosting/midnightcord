/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { createAiProvider, startAiCompanion } from "../ai-companion.mjs";
import { aiDescriptor, aiHistory, aiJobPattern, aiMaxRequest, aiPairPattern, aiPayload } from "../ai-policy.mts";

const endpoint = "/v1/ai";
const route = endpoint + "/chat";
const descriptor = { provider: "ollama", model: "local-test:1", origin: "http://127.0.0.1:11434" };
const user = content => ({ role: "user", content });
const assistant = content => ({ role: "assistant", content });
const input = { turns: [user("Question de test")], temperature: 0.4 };
// Test-only resemblance used to verify redaction, never a service credential.
const secret = `ghp_${"Ab3C4d5E".repeat(5)}`;

function deferred() {
    let resolve;
    const promise = new Promise(settle => { resolve = settle; });
    return { promise, resolve };
}

function call(port, { method = "GET", path = endpoint, headers, body, chunks } = {}) {
    return new Promise((resolve, reject) => {
        const request = httpRequest({ hostname: "127.0.0.1", port, method, path, headers, agent: false }, async response => {
            try {
                const parts = [];
                for await (const part of response) parts.push(part);
                const text = Buffer.concat(parts).toString("utf8");
                resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : undefined, text });
            } catch (error) { reject(error); }
        });
        request.setTimeout(3_000, () => request.destroy(new Error("Loopback fixture timed out")));
        request.once("error", reject);
        for (const chunk of chunks ?? []) request.write(chunk);
        request.end(body);
    });
}

async function fixture(t, complete = async () => "Réponse de test", options = {}) {
    const companion = await startAiCompanion({ descriptor, complete }, { port: 0, ...options });
    t.after(() => companion.close());
    const authorized = (args = {}) => call(companion.port, {
        ...args,
        headers: { Authorization: `Bearer ${companion.code}`, ...args.headers }
    });
    const post = (body = input) => authorized({
        method: "POST", path: route, headers: { "Content-Type": "application/json; charset=UTF-8" }, body: JSON.stringify(body)
    });
    const read = id => authorized({ path: `${route}/${id}` });
    return { companion, authorized, post, read };
}

async function settle(read, id) {
    for (let count = 0; count < 60; count++) {
        const result = await read(id);
        if (result.status !== 202) return result;
        await sleep(5);
    }
    assert.fail("Job did not reach a terminal state in the fixture");
}

test("the loopback requires its exact host and bearer and rejects browser origins", async t => {
    let starts = 0;
    const { companion, authorized } = await fixture(t, async () => { starts++; return "Réponse"; });
    assert.match(companion.code, aiPairPattern);
    assert.equal((await call(companion.port)).status, 401);
    for (const [options, expected] of [
        [{ headers: { Authorization: "Bearer example" } }, 401],
        [{ headers: { Host: `localhost:${companion.port}` } }, 403],
        [{ headers: { Host: "wrong.invalid" } }, 403],
        [{ headers: { Origin: "null" } }, 403],
        [{ method: "OPTIONS", headers: { Origin: "https://browser.invalid" } }, 403],
        [{ method: "GET", path: `${endpoint}?debug=1` }, 404],
        [{ method: "POST", path: endpoint }, 405],
        [{ method: "GET", path: route }, 405],
        [{ path: `${route}/${"0".repeat(32)}` }, 404]
    ]) {
        const response = await authorized(options);
        assert.equal(response.status, expected);
        assert.equal(response.headers["access-control-allow-origin"], undefined);
        assert.equal(response.headers.location, undefined);
        assert.equal(response.text.includes(companion.code), false);
    }
    const response = await authorized();
    assert.equal(response.status, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.deepEqual(response.body, descriptor);
    assert.equal(starts, 0);
});

test("the loopback validates protocol, byte and context bounds before reaching the provider", async t => {
    const requests = [];
    const { companion, authorized, post, read } = await fixture(t, async value => { requests.push(value); return "texte normalisé\r\nterminé"; });
    const json = { "Content-Type": "application/json" };
    const raw = args => authorized({ method: "POST", path: route, headers: json, ...args });
    assert.equal((await raw({ headers: { "Content-Type": "text/plain" }, body: "x" })).status, 415);
    assert.equal((await raw({ body: "{" })).status, 400);
    assert.equal((await raw({ body: Buffer.from([0x22, 0xff, 0x22]) })).status, 400);
    const large = Buffer.alloc(aiMaxRequest + 1, 0x20);
    assert.equal((await raw({ headers: { ...json, "Content-Length": large.length }, body: large })).status, 413);
    assert.equal((await raw({ chunks: [large.subarray(0, 40_000), large.subarray(40_000)] })).status, 413);

    const long = "texte ".repeat(1_000);
    for (const rejected of [
        { turns: [], temperature: 0.4 }, { ...input, temperature: 2 }, { ...input, tools: [] },
        { ...input, turns: [assistant("wrong role")] }, { ...input, turns: [...input.turns, assistant("unfinished")] },
        { ...input, turns: [user("un\u202emessage")] }, { ...input, turns: [user(secret)] }, { ...input, system: secret },
        { ...input, turns: [user("Un code : " + companion.code)] },
        { ...input, turns: [user("a"), assistant(secret), user("b")] },
        { ...input, system: long }, { ...input, turns: [user(long)] },
        { ...input, turns: [user(long.slice(0, 4_000)), assistant(long), user(long.slice(0, 4_000)), assistant(long), user(long.slice(0, 4_000))] }
    ]) {
        const response = await post(rejected);
        assert.equal(response.status, 422);
        assert.equal(response.text.includes(secret), false);
        assert.equal(response.text.includes(companion.code), false);
    }
    assert.deepEqual(requests, []);
    const accepted = await post({ ...input, turns: [user("  Bonjour\r\n monde  ")], system: " Rédige une réponse courte. " });
    assert.equal(accepted.status, 202);
    assert.match(accepted.body.id, aiJobPattern);
    assert.deepEqual((await settle(read, accepted.body.id)).body, { status: "done", text: "texte normalisé\nterminé" });
    assert.deepEqual(requests, [{ turns: [user("Bonjour\n monde")], temperature: 0.4, system: "Rédige une réponse courte." }]);
});

test("a cancel aborts the current job and a late provider result cannot replace the next job", async t => {
    const jobs = [];
    const { authorized, post, read } = await fixture(t, (value, signal) => {
        const result = deferred();
        jobs.push({ signal, result, input: value.turns.at(-1).content });
        return result.promise;
    });
    const first = (await post()).body.id;
    assert.equal((await read(first)).status, 202);
    assert.equal((await post()).status, 409);
    const cancelPath = `${route}/${first}/cancel`;
    assert.equal((await authorized({ path: cancelPath, method: "DELETE" })).status, 405);
    const result = await authorized({ path: cancelPath, method: "POST" });
    assert.deepEqual(result.body, { status: "cancelled" });
    assert.equal(jobs[0].signal.aborted, true);
    assert.deepEqual((await read(first)).body, { status: "cancelled" });

    const second = (await post({ ...input, turns: [user("Deuxième question")] })).body.id;
    assert.notEqual(first, second);
    assert.equal(jobs[1].input, "Deuxième question");
    jobs[0].result.resolve("Ancienne réponse");
    await nextTurn();
    assert.equal((await read(first)).status, 404);
    assert.deepEqual((await read(second)).body, { status: "pending" });
    jobs[1].result.resolve("Nouvelle réponse");
    assert.deepEqual((await settle(read, second)).body, { status: "done", text: "Nouvelle réponse" });
});

test("old completed jobs expire and provider failures cannot expose secrets or diagnostics", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-01T00:00:00.000Z") });
    let starts = 0;
    const { companion, post, read } = await fixture(t, async () => {
        starts++;
        if (starts === 1) return "Réponse publique";
        if (starts === 2) return secret;
        if (starts === 3) return "Ne pas exposer " + companion.code;
        throw new Error("Diagnostic interne " + secret);
    });
    const initial = (await post()).body.id;
    assert.deepEqual((await settle(read, initial)).body, { status: "done", text: "Réponse publique" });
    t.mock.timers.tick(91_000);
    assert.equal((await read(initial)).status, 404);
    for (let index = 0; index < 3; index++) {
        const failed = await settle(read, (await post()).body.id);
        assert.equal(failed.status, 200);
        assert.deepEqual(failed.body, { status: "failed" });
        assert.equal(failed.text.includes(secret), false);
        assert.equal(failed.text.includes(companion.code), false);
    }
});

test("provider timeout aborts its signal and close terminates an active job", async t => {
    const signals = [];
    const { companion, post, read } = await fixture(t, (_value, signal) => {
        signals.push(signal);
        return new Promise(() => {});
    }, { timeoutMs: 25 });
    const timedOut = await settle(read, (await post()).body.id);
    assert.deepEqual(timedOut.body, { status: "timeout" });
    assert.equal(signals[0].aborted, true);
    const second = await post();
    assert.equal(second.status, 202);
    await companion.close();
    await companion.closed;
    assert.equal(signals[1].aborted, true);
});

test("the companion stops listening at the end of its pairing lifetime", async t => {
    const { companion, authorized } = await fixture(t, undefined, { lifetimeMs: 30 });
    await companion.closed;
    await assert.rejects(authorized(), { code: "ECONNREFUSED" });
});

test("provider transport fixes the endpoint and does not follow redirects or reveal its credential", async () => {
    const fakeKey = "fixture-provider-key";
    const requests = [];
    const abort = new AbortController();
    const runtime = createAiProvider({ provider: "custom", model: "model/test:1", baseUrl: "https://model.invalid/prefix/v1/", apiKey: fakeKey,
        request: async (url, init) => {
            requests.push({ url, init });
            if (requests.length === 1) return Response.json({ choices: [{ message: { content: "Réponse du fournisseur" } }] });
            if (requests.length === 3) return Response.json({ choices: [{ message: { content: "Clé de test : " + fakeKey } }] });
            return new Response(null, { status: 307, headers: { Location: "https://wrong.invalid/stolen" } });
        }
    });
    assert.deepEqual(runtime.descriptor, { provider: "custom", model: "model/test:1", origin: "https://model.invalid" });
    assert.equal(JSON.stringify(runtime.descriptor).includes(fakeKey), false);
    assert.equal(await runtime.complete(input, abort.signal), "Réponse du fournisseur");
    const { url, init } = requests[0];
    assert.equal(url, "https://model.invalid/prefix/v1/chat/completions");
    assert.equal(init.redirect, "error");
    assert.equal(init.signal, abort.signal);
    assert.equal(init.headers.Authorization === `Bearer ${fakeKey}`, true);
    assert.equal(JSON.stringify(JSON.parse(init.body)).includes(fakeKey), false);
    const body = JSON.parse(init.body);
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 1_000);
    assert.deepEqual(body.messages.slice(1), input.turns);
    await assert.rejects(runtime.complete(input, abort.signal), { message: "provider" });
    await assert.rejects(runtime.complete({ ...input, turns: [user("Texte avec " + fakeKey)] }, abort.signal), { message: "provider" });
    assert.equal(requests.length, 2);
    await assert.rejects(runtime.complete(input, abort.signal), { message: "provider" });
    assert.equal(requests.length, 3);
    assert.equal(requests.every(entry => entry.url === url), true);
    for (const baseUrl of ["http://model.invalid/v1", "https://secret@model.invalid", "https://model.invalid?key=test", "https://model.invalid/#x"])
        assert.throws(() => createAiProvider({ provider: "custom", model: "fixture", baseUrl, apiKey: fakeKey, request() { assert.fail(); } }));
});

test("Ollama never receives a bearer and provider response bytes and content are bounded", async () => {
    const responses = [
        () => Response.json({ message: { content: "Première réponse" } }),
        () => new Response(new Uint8Array(256 * 1024 + 1)),
        () => new Response(Uint8Array.from([0x22, 0xff, 0x22])),
        () => Response.json({ message: { content: secret } })
    ];
    const signal = new AbortController().signal;
    const runtime = createAiProvider({ provider: "ollama", model: descriptor.model, apiKey: "fixture-ignored-key",
        request: async (url, init) => {
            assert.equal(url, "http://127.0.0.1:11434/api/chat");
            assert.equal(init.redirect, "error");
            assert.equal(init.headers.Authorization, undefined);
            assert.deepEqual(JSON.parse(init.body).options, { temperature: 0.4, num_predict: 1000 });
            return responses.shift()();
        }
    });
    assert.equal(await runtime.complete(input, signal), "Première réponse");
    for (let index = 0; index < 3; index++) await assert.rejects(runtime.complete(input, signal));
    assert.equal(responses.length, 0);
});

test("shared policy validates provider identity and preserves only alternating text history", () => {
    assert.deepEqual(aiDescriptor(descriptor), descriptor);
    assert.equal(aiDescriptor({ ...descriptor, origin: "https://different.invalid" }), undefined);
    assert.equal(aiDescriptor({ ...descriptor, model: "bad\nmodel" }), undefined);
    assert.equal(aiPayload({ ...input, system: "\ud800" }), undefined);
    assert.deepEqual(aiHistory([user(" Précédent "), assistant("Réponse")]), [user("Précédent"), assistant("Réponse")]);
    assert.deepEqual(aiHistory([user(secret), assistant("Réponse")]), []);
    assert.deepEqual(aiHistory([assistant("Mauvais ordre"), user("Question")]), []);
});
