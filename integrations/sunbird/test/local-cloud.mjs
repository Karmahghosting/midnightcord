/* SPDX-License-Identifier: GPL-3.0-or-later */

import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

import { createCloudServer } from "../../../services/cloud-api/server.mjs";

const cloudOrigin = "https://api.midnightcord.fr";
const settingsPath = "/v1/cloud/data/settings";
const quickCssPath = "/v1/cloud/data/quickCss";
const accountPath = "/v1/cloud/account";

export async function localCloud(t) {
    const temporaryRoot = await realpath(tmpdir());
    const directoryPrefix = "midnightcord-sunbird-protocol-";
    const dataDir = await mkdtemp(join(temporaryRoot, directoryPrefix));
    const server = createCloudServer({
        dataDir,
        env: {},
        fetchImpl: () => assert.fail("The fixture must never contact an external service")
    });
    t.after(async () => {
        if (server.listening) {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
        }

        const target = await realpath(dataDir);
        assert.equal(dirname(target), temporaryRoot);
        assert.equal(relative(temporaryRoot, target), basename(target));
        assert.ok(basename(target).startsWith(directoryPrefix));
        await rm(target, { recursive: true, force: true });
    });

    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const origin = `http://127.0.0.1:${server.address().port}`;

    const request = (pathname, init = {}, search = "") => {
        const target = new URL(origin);
        target.pathname = pathname;
        target.search = search;
        return fetch(target, { ...init, redirect: "error" });
    };

    return {
        request,
        async transport(url, init) {
            const target = new URL(url);
            assert.equal(target.origin, cloudOrigin);
            assert.equal(target.username, "");
            assert.equal(target.password, "");
            const items = [settingsPath, quickCssPath];
            assert.ok(init.method === "GET" || (init.method === "PUT" && items.includes(target.pathname))
                || (init.method === "DELETE" && [...items, accountPath].includes(target.pathname)));
            return request(target.pathname, init, target.search);
        }
    };
}
