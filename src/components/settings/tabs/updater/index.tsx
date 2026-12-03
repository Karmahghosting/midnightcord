/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t } from "@api/i18n";
import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Divider } from "@components/Divider";
import { Flex } from "@components/Flex";
import { Heading } from "@components/Heading";
import { Link } from "@components/Link";
import { Paragraph } from "@components/Paragraph";
import { SettingsTab, wrapTab } from "@components/settings";
import { Span } from "@components/Span";
import { Margins } from "@utils/margins";
import { relaunch } from "@utils/native";
import { changes, checkForUpdates, isOutdated as updateAvailable, rebuild, update, UpdateLogger } from "@utils/updater";
import { React, useEffect, useRef, useState } from "@webpack/common";

import { getReleaseTag, openReleaseNotesForTag, ReleaseNotesCard, REPOSITORY_URL } from "./ReleaseNotes";

declare const VERSION: string;

const INSTALLED_TAG = "v" + VERSION;
const HISTORICAL_TAG = "v1.32.4";

function cleanError(error: any): string {
    let detail = error?.message || error?.error?.message || (typeof error === "string" ? error : "Please check your connection.");
    detail = String(detail).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return detail.length > 300 ? detail.substring(0, 300) + "..." : detail;
}

function UpdaterTab() {
    const detectedAtOpen = updateAvailable;
    const preparingRef = useRef(false);
    const [checking, setChecking] = useState(false);
    const [downloading, setDownloading] = useState(false);
    const [checked, setChecked] = useState(detectedAtOpen);
    const [outdated, setOutdated] = useState(detectedAtOpen);
    const [readyToRestart, setReadyToRestart] = useState(false);
    const [updateList, setUpdateList] = useState(changes ?? []);
    const [error, setError] = useState<string | null>(null);

    const release = updateList[0];
    const releaseTag = getReleaseTag(release?.hash);

    async function prepareUpdate(expectedTag?: string) {
        if (preparingRef.current || readyToRestart) return;
        preparingRef.current = true;
        setDownloading(true);
        setError(null);

        try {
            if (!await update(expectedTag)) throw new Error("The release could not be resolved.");
            if (!await rebuild(expectedTag)) throw new Error("The verified update could not be staged.");

            setOutdated(false);
            setReadyToRestart(true);
        } catch (updateError: any) {
            UpdateLogger.error("Update preparation failed", updateError);
            setError("Update failed: " + cleanError(updateError));
        } finally {
            preparingRef.current = false;
            setDownloading(false);
        }
    }

    async function handleCheck() {
        setChecking(true);
        setError(null);
        try {
            const hasUpdate = await checkForUpdates();
            setOutdated(hasUpdate);
            const nextUpdateList = hasUpdate ? changes ?? [] : [];
            setUpdateList(nextUpdateList);
            setChecked(true);

            if (hasUpdate) {
                await prepareUpdate(getReleaseTag(nextUpdateList[0]?.hash));
            }
        } catch (checkError: any) {
            UpdateLogger.error("Update check failed", checkError);
            setError(t("Check for Updates") + ": " + cleanError(checkError));
        } finally {
            setChecking(false);
        }
    }

    useEffect(() => {
        if (detectedAtOpen) void prepareUpdate(releaseTag);
    }, []);

    return (
        <SettingsTab>
            <Heading className={Margins.top16}>{t("Midnightcord Updater")}</Heading>
            <Paragraph className={Margins.bottom20}>
                {t("Updates are downloaded, verified, and applied after a normal restart.")}
            </Paragraph>

            <Card style={{ padding: "12px 16px", marginBottom: 12 }}>
                <Flex style={{ alignItems: "center", justifyContent: "space-between" }}>
                    <div>
                        <Span size="sm" color="text-subtle">{t("Current Version")}</Span>
                        <div>
                            <Span size="md" weight="medium" color="text-strong">v{VERSION}</Span>
                        </div>
                    </div>
                    <div>
                        <Span size="sm" color="text-subtle">{t("Website")}</Span>
                        <div>
                            <Link href={REPOSITORY_URL} style={{ fontSize: 13 }}>GitHub</Link>
                        </div>
                    </div>
                </Flex>
            </Card>

            {error && (
                <Card style={{ padding: "10px 16px", marginBottom: 12, borderLeft: "3px solid var(--status-danger)" }}>
                    <Span size="sm" color="text-danger">{error}</Span>
                </Card>
            )}

            {readyToRestart ? (
                <Card style={{ padding: "10px 16px", marginBottom: 12, borderLeft: "3px solid var(--status-positive)" }}>
                    <Span size="sm" style={{ color: "var(--text-feedback-positive)" }}>Update verified. Restart Midnightcord to apply it.</Span>
                </Card>
            ) : checked && !error && (
                outdated ? (
                    <Card style={{ padding: "10px 16px", marginBottom: 12, borderLeft: "3px solid var(--status-warning)" }}>
                        <Span size="sm" style={{ color: "var(--text-feedback-warning)" }}>
                            {updateList[0]?.message ?? "A new update is available!"}
                        </Span>
                    </Card>
                ) : (
                    <Card style={{ padding: "10px 16px", marginBottom: 12, borderLeft: "3px solid var(--status-positive)" }}>
                        <Span size="sm" style={{ color: "var(--text-feedback-positive)" }}>{t("You are running the latest version")}</Span>
                    </Card>
                )
            )}

            {(outdated || readyToRestart) && release ? <ReleaseNotesCard entry={release} /> : null}

            <Flex gap="8px" className={Margins.top8}>
                {!readyToRestart && (
                    <Button size="small" disabled={checking || downloading} onClick={handleCheck}>
                        {checking ? "Checking..." : t("Check for Updates")}
                    </Button>
                )}

                {(outdated || downloading || readyToRestart) && (
                    <Button
                        size="small"
                        variant="primary"
                        onClick={readyToRestart ? relaunch : () => prepareUpdate(releaseTag)}
                        disabled={downloading}
                    >
                        {downloading ? "Downloading and verifying..." : readyToRestart ? "Restart Midnightcord" : "Retry Update"}
                    </Button>
                )}
            </Flex>

            {!IS_WEB && !IS_UPDATER_DISABLED ? (
                <Flex gap="8px" style={{ alignItems: "center", flexWrap: "wrap", marginTop: 12 }}>
                    <Span size="sm" color="text-subtle">{t("Release notes")}</Span>
                    <Button size="small" variant="secondary" aria-label={t("Release notes") + " · " + INSTALLED_TAG}
                        onClick={() => openReleaseNotesForTag(INSTALLED_TAG)}>
                        {INSTALLED_TAG}
                    </Button>
                    {INSTALLED_TAG !== HISTORICAL_TAG ? (
                        <Button size="small" variant="secondary" aria-label={t("Release notes") + " · " + HISTORICAL_TAG}
                            onClick={() => openReleaseNotesForTag(HISTORICAL_TAG)}>
                            {HISTORICAL_TAG}
                        </Button>
                    ) : null}
                </Flex>
            ) : null}

            <Divider className={Margins.top20} />
            <Paragraph className={Margins.top16} style={{ fontSize: 12, opacity: 0.6 }}>
                {t("The update is cryptographically verified before it can be applied.")}
            </Paragraph>
        </SettingsTab>
    );
}

export default wrapTab(UpdaterTab, "Updater");
