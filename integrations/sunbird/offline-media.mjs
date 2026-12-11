/*
 * Local browser and file output for Midnightcord media tools.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { existsSync } from "node:fs";
import { link, mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import puppeteer from "puppeteer-core";

const executables = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"
];

export function launchOfflineMediaBrowser(executablePath = [process.env.CHROME_PATH, ...executables].find(path => path && existsSync(path))) {
    if (!executablePath) throw new Error("Choisis un navigateur Chrome, Edge ou Chromium avec CHROME_PATH.");
    return puppeteer.launch({
        executablePath,
        headless: true,
        pipe: true,
        args: [
            "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--disable-sync",
            "--no-first-run", "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server"
        ]
    });
}

export async function setupOfflineMediaPage(page, script) {
    await page.setOfflineMode(true);
    await page.setContent("<!doctype html><meta charset=utf-8>"
        + "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; img-src blob:; media-src blob:\">");
    await page.addScriptTag({ content: script });
}

export async function saveMediaCopy(directory, suggestedName, bytes, isCurrent) {
    if (/[\\/:*?"<>|\p{Cc}]/u.test(suggestedName) || !/\.(gif|jpg|png|webp)$/.test(suggestedName)) {
        throw new Error("Nom de fichier multimédia invalide.");
    }
    const staging = await mkdtemp(join(directory, ".midnightcord-media-"));
    const staged = join(staging, "copy");
    try {
        await writeFile(staged, bytes, { flag: "wx", mode: 0o600 });
        const dot = suggestedName.lastIndexOf(".");
        for (let attempt = 1; attempt <= 100 && isCurrent(); attempt++) {
            const filename = attempt === 1 ? suggestedName
                : suggestedName.slice(0, dot) + "-" + attempt + suggestedName.slice(dot);
            try {
                await link(staged, join(directory, filename));
                return filename;
            } catch (error) {
                if (error?.code !== "EEXIST") throw error;
            }
        }
    } finally {
        await unlink(staged).catch(() => { });
        await rmdir(staging).catch(() => { });
    }
}
