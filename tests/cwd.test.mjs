import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    canonicalPath,
    normalizeCwd,
    readWorkspaceCwdSync,
    resetWatchedSessionCwd,
    resolveSessionCwd,
    resolveSessionCwdSync,
    samePath,
    watchSessionCwd,
} from "../extensions/porthole/lib/cwd.mjs";
import { isGitRepo, projectRoot } from "../extensions/porthole/lib/git.mjs";
import * as endpoint from "../extensions/porthole/lib/endpoint.mjs";
import { describePlan, openSession, planOpenSession } from "../extensions/porthole/lib/opensession.mjs";
import { annotate, goto, parseTarget, resolveFile } from "../extensions/porthole/lib/annotate.mjs";
import { changes } from "../extensions/porthole/lib/changes.mjs";
import { doctor } from "../extensions/porthole/lib/doctor.mjs";
import { example } from "../extensions/porthole/lib/guide.mjs";
import { previewChanges } from "../extensions/porthole/lib/preview.mjs";
import { problems } from "../extensions/porthole/lib/problems.mjs";
import { review } from "../extensions/porthole/lib/reviews.mjs";
import { tour } from "../extensions/porthole/lib/tour.mjs";
import { createPortholeHarness } from "./support/porthole-harness.mjs";

function makeTempDir(prefix) {
    return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

function makeGitRepo(prefix) {
    const dir = makeTempDir(prefix);
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    return dir;
}

let sharedRepoA;
let sharedRepoB;

test.before(() => {
    sharedRepoA = makeGitRepo("porthole-cwd-sharedA-");
    sharedRepoB = makeGitRepo("porthole-cwd-sharedB-");
});

test.after(() => {
    rmSync(sharedRepoA, { recursive: true, force: true });
    rmSync(sharedRepoB, { recursive: true, force: true });
});

function createFakeSession({ workspacePath = null, rpc = null } = {}) {
    const listeners = new Map();
    return {
        workspacePath,
        rpc,
        on(event, fn) {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
            return () => listeners.get(event)?.delete(fn);
        },
        off(event, fn) {
            listeners.get(event)?.delete(fn);
        },
        emit(event, payload) {
            for (const fn of listeners.get(event) || []) fn(payload);
        },
        listenerCount(event) {
            return listeners.get(event)?.size || 0;
        },
    };
}

// ---------------------------------------------------------------------------
// normalizeCwd & samePath
// ---------------------------------------------------------------------------

test("normalizeCwd strips Windows verbatim and UNC prefixes and normalizes slashes", () => {
    assert.equal(normalizeCwd(null), null);
    assert.equal(normalizeCwd(undefined), null);
    assert.equal(normalizeCwd(42), null);
    assert.equal(normalizeCwd("   "), null);

    assert.equal(normalizeCwd("\\\\?\\C:\\Dev\\repo\\"), "C:\\Dev\\repo");
    assert.equal(normalizeCwd("//?/C:/Dev/repo/"), "C:\\Dev\\repo");
    assert.equal(normalizeCwd("\\\\?\\c:\\Dev\\a\\..\\b\\"), "c:\\Dev\\b");
    assert.equal(normalizeCwd("\\\\?\\C:\\"), "C:\\");
    assert.equal(normalizeCwd("//?/C:/"), "C:\\");

    assert.equal(normalizeCwd("\\\\?\\UNC\\server\\share\\dir\\"), "\\\\server\\share\\dir");
    assert.equal(normalizeCwd("//?/UNC/server/share/dir/"), "\\\\server\\share\\dir");
    assert.equal(normalizeCwd("\\\\?\\UNC\\server\\share\\"), "\\\\server\\share\\");

    assert.equal(normalizeCwd("/tmp/repo/"), "/tmp/repo");
    assert.equal(normalizeCwd("/tmp/a/../b///"), "/tmp/b");
    assert.equal(normalizeCwd("/"), "/");
    assert.equal(normalizeCwd("///"), "/");
});

test("samePath compares Windows paths case-insensitively across slashes and verbatim prefixes", () => {
    assert.equal(samePath("\\\\?\\C:\\Dev\\Repo\\", "c:/dev/repo"), true);
    assert.equal(samePath("\\\\?\\UNC\\Server\\Share\\Dir", "\\\\server\\share\\dir\\"), true);
    assert.equal(samePath("C:\\Dev\\RepoA", "C:\\Dev\\RepoB"), false);
    assert.equal(samePath("/tmp/Repo", "/tmp/repo"), process.platform === "win32");
    assert.equal(samePath("", "C:\\Dev"), false);
    assert.equal(samePath(null, "C:\\Dev"), false);
});

test("canonicalPath resolves real directories cleanly", () => {
    const dir = makeTempDir("porthole-cwd-canon-");
    try {
        const verbatim = process.platform === "win32" ? `\\\\?\\${dir}\\` : `${dir}/`;
        assert.equal(samePath(canonicalPath(verbatim), dir), true);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// readWorkspaceCwdSync
// ---------------------------------------------------------------------------

test("readWorkspaceCwdSync parses YAML scalars, BOM, CRLF, verbatim paths, and never caches", () => {
    const dir = makeTempDir("porthole-cwd-yaml-");
    const file = join(dir, "workspace.yaml");
    try {
        assert.equal(readWorkspaceCwdSync(dir), null);

        // Unquoted with trailing comment
        writeFileSync(file, "id: abc\ncwd: /tmp/repo-one  # active\n", "utf8");
        assert.equal(readWorkspaceCwdSync(dir), "/tmp/repo-one");

        // Re-read fresh after edit (no caching)
        writeFileSync(file, "\uFEFFcwd: 'C:\\Dev\\it''s-here\\'\r\n", "utf8");
        assert.equal(readWorkspaceCwdSync(dir), "C:\\Dev\\it's-here");

        // Double-quoted with escaped backslashes and verbatim prefix
        writeFileSync(file, 'cwd: "\\\\\\\\?\\\\C:\\\\Dev\\\\quoted-repo\\\\"\r\n', "utf8");
        assert.equal(readWorkspaceCwdSync(dir), "C:\\Dev\\quoted-repo");

        // Null / tilde / empty
        writeFileSync(file, "cwd: null\n", "utf8");
        assert.equal(readWorkspaceCwdSync(dir), null);
        writeFileSync(file, "cwd: ~\n", "utf8");
        assert.equal(readWorkspaceCwdSync(dir), null);
        writeFileSync(file, "cwd:   \n", "utf8");
        assert.equal(readWorkspaceCwdSync(dir), null);

        // Indented nested cwd is ignored in favor of top-level cwd
        writeFileSync(file, "nested:\n  cwd: /wrong\ncwd: /right\n", "utf8");
        assert.equal(readWorkspaceCwdSync(dir), "/right");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// resolveSessionCwd (5-tier priority, RPC timeout/errors, getter unwrapping)
// ---------------------------------------------------------------------------

test("resolveSessionCwd follows 5-tier priority and switches live without caching", async () => {
    const sessionDir = makeTempDir("porthole-cwd-tiers-");
    const repoA = makeTempDir("porthole-cwd-repoA-");
    const repoB = makeTempDir("porthole-cwd-repoB-");
    const repoC = makeTempDir("porthole-cwd-repoC-");
    const repoD = makeTempDir("porthole-cwd-repoD-");
    const repoE = makeTempDir("porthole-cwd-repoE-");

    try {
        writeFileSync(join(sessionDir, "workspace.yaml"), `cwd: ${JSON.stringify(repoD)}\n`, "utf8");

        let snapshotDir = process.platform === "win32" ? `\\\\?\\${repoA}\\` : repoA;
        let workspaceDir = repoB;

        const session = createFakeSession({
            workspacePath: sessionDir,
            rpc: {
                metadata: {
                    async snapshot() {
                        return snapshotDir ? { workingDirectory: snapshotDir } : null;
                    },
                },
                workspaces: {
                    async getWorkspace() {
                        return workspaceDir ? { workspace: { cwd: workspaceDir } } : null;
                    },
                },
            },
        });

        const getSession = () => session;
        const unwatch = watchSessionCwd(getSession);
        try {
            // Tier 1: rpc.metadata.snapshot
            assert.equal(await resolveSessionCwd(getSession), repoA);

            // Live change via Tier 1
            snapshotDir = repoE;
            assert.equal(await resolveSessionCwd(getSession), repoE);

            // Tier 2: rpc.workspaces.getWorkspace when Tier 1 returns null
            snapshotDir = null;
            assert.equal(await resolveSessionCwd(getSession), repoB);

            // Tier 3: watched session.context_changed when Tier 1 & 2 return null
            workspaceDir = null;
            session.emit("session.context_changed", { data: { cwd: repoC } });
            assert.equal(await resolveSessionCwd(getSession), repoC);
            assert.equal(resolveSessionCwdSync(getSession), repoC);

            // Tier 4: workspace.yaml when no watched CWD
            resetWatchedSessionCwd(getSession);
            assert.equal(await resolveSessionCwd(getSession), repoD);
            assert.equal(resolveSessionCwdSync(getSession), repoD);

            // Tier 5: fallbackCwd when workspace.yaml has no cwd
            writeFileSync(join(sessionDir, "workspace.yaml"), "cwd: null\n", "utf8");
            assert.equal(await resolveSessionCwd(getSession, { fallbackCwd: repoE }), repoE);
            assert.equal(resolveSessionCwdSync(getSession, { fallbackCwd: repoE }), repoE);
        } finally {
            unwatch();
            resetWatchedSessionCwd(session);
        }
    } finally {
        rmSync(sessionDir, { recursive: true, force: true });
        rmSync(repoA, { recursive: true, force: true });
        rmSync(repoB, { recursive: true, force: true });
        rmSync(repoC, { recursive: true, force: true });
        rmSync(repoD, { recursive: true, force: true });
        rmSync(repoE, { recursive: true, force: true });
    }
});

test("resolveSessionCwd handles RPC rejection and timeout without unhandled rejections", async () => {
    const sessionDir = makeTempDir("porthole-cwd-timeout-");
    const repoFallback = makeTempDir("porthole-cwd-fb-");
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);

    let lateRejectTimer = null;
    try {
        writeFileSync(join(sessionDir, "workspace.yaml"), `cwd: ${JSON.stringify(repoFallback)}\n`, "utf8");
        const session = createFakeSession({
            workspacePath: sessionDir,
            rpc: {
                metadata: {
                    snapshot() {
                        return new Promise((_, reject) => {
                            lateRejectTimer = setTimeout(() => reject(new Error("late rpc failure")), 60);
                        });
                    },
                },
                workspaces: {
                    async getWorkspace() {
                        throw new Error("immediate rpc failure");
                    },
                },
            },
        });

        const resolved = await resolveSessionCwd(session, { rpcTimeoutMs: 25 });
        assert.equal(resolved, repoFallback);

        // Wait past the late rejection to confirm zero unhandledRejection events
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(unhandled.length, 0);
    } finally {
        if (lateRejectTimer) clearTimeout(lateRejectTimer);
        process.off("unhandledRejection", onUnhandled);
        rmSync(sessionDir, { recursive: true, force: true });
        rmSync(repoFallback, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// watchSessionCwd + endpoint.mjs live refresh on /cd
// ---------------------------------------------------------------------------

test("watchSessionCwd updates presence file live on session.context_changed and cleans up", () => {
    const fakeHome = makeTempDir("porthole-cwd-home-");
    const repoA = sharedRepoA;
    const repoB = sharedRepoB;
    const prevHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = fakeHome;

    try {
        const session = createFakeSession({ workspacePath: join(fakeHome, "session-state", "sess-1") });
        const seen = [];
        const unwatch = watchSessionCwd(session, (cwd) => {
            seen.push(cwd);
            endpoint.touch(session, null, { cwd });
        });

        try {
            assert.equal(session.listenerCount("session.context_changed"), 1);

            // Initial start in repoA via explicit cwd
            endpoint.start(session, { version: "1.4.0", cwd: repoA });
            const presenceFile = join(fakeHome, "porthole", `cli-${endpoint.endpointId()}.json`);
            const first = JSON.parse(readFileSync(presenceFile, "utf8"));
            assert.equal(samePath(first.cwd, repoA), true);
            assert.equal(samePath(first.projectRoot, repoA), true);

            // Simulate /cd into repoB (with verbatim prefix on Windows)
            const emittedPath = process.platform === "win32" ? `\\\\?\\${repoB}\\` : repoB;
            session.emit("session.context_changed", { data: { cwd: emittedPath } });

            assert.deepEqual(seen, [repoB]);
            const second = JSON.parse(readFileSync(presenceFile, "utf8"));
            assert.equal(samePath(second.cwd, repoB), true);
            assert.equal(samePath(second.projectRoot, repoB), true);

            // describe() reflects live cwd dynamically without sticky startup projectRoot
            const described = endpoint.describe(session);
            assert.equal(samePath(described.cwd, repoB), true);
            assert.equal(samePath(described.projectRoot, repoB), true);
        } finally {
            unwatch();
            assert.equal(session.listenerCount("session.context_changed"), 0);
            endpoint.remove();
            resetWatchedSessionCwd(session);
        }
    } finally {
        if (prevHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// git.mjs verbatim path handling
// ---------------------------------------------------------------------------

test("git.mjs projectRoot and isGitRepo handle Windows verbatim paths cleanly", () => {
    const repo = sharedRepoA;
    const input = process.platform === "win32" ? `\\\\?\\${repo}\\` : `${repo}/`;
    assert.equal(isGitRepo(input), true);
    assert.equal(samePath(projectRoot(input), repo), true);
});

// ---------------------------------------------------------------------------
// opensession.mjs (D10): live CWD + repo-mismatch note on existing-window
// ---------------------------------------------------------------------------

function writeCompanionHeartbeat(copilotHomeDir, { windowId, sessionId, sessionFolder, workspaceFolders }) {
    const dir = join(copilotHomeDir, "porthole");
    mkdirSync(dir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
        join(dir, `companion-${windowId}.json`),
        JSON.stringify({
            windowId,
            pid: process.pid,
            appName: "VS Code",
            uriScheme: "vscode",
            sessionId,
            sessionFolder,
            workspaceFolders,
            copilotHome: copilotHomeDir,
            startedAt: now,
            updatedAt: now,
        }),
        "utf8",
    );
}

test("opensession /cops auto keeps existing-window and appends mismatch note after /cd to second repo", async () => {
    const fakeHome = makeTempDir("porthole-cops-home-");
    const repoA = sharedRepoA;
    const repoB = sharedRepoB;
    const sessionId = "sess-cops-mismatch";
    const sessionDir = join(fakeHome, "session-state", sessionId);
    const prevHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = fakeHome;

    try {
        mkdirSync(sessionDir, { recursive: true });
        writeCompanionHeartbeat(fakeHome, {
            windowId: "1111111111111111",
            sessionId,
            sessionFolder: sessionDir,
            workspaceFolders: [repoA, sessionDir],
        });

        let liveCwd = repoB;
        const session = createFakeSession({
            workspacePath: sessionDir,
            rpc: {
                metadata: {
                    async snapshot() {
                        return { workingDirectory: liveCwd };
                    },
                },
            },
        });

        // Live CWD is repoB, while existing window only has repoA open
        const output = await openSession(session, { sessionId }, { mode: "auto", revealPlan: false });
        assert.match(output, /already has its own VS Code window/);
        assert.match(output, /porthole_open_session/);
        assert.match(output, /mode.*"new"/);
        assert.equal(output.includes(repoB), true);

        // Dry-run describePlan also reports the mismatch when planned for repoB
        const dryPlan = planOpenSession(session, { sessionId }, { mode: "auto", revealPlan: false, cwd: repoB });
        assert.equal(dryPlan.action, "existing-window");
        assert.equal(dryPlan.projectMismatch, true);
        const dryText = describePlan(dryPlan);
        assert.match(dryText, /porthole_open_session/);
        assert.match(dryText, /mode.*"new"/);

        // When live CWD matches repoA (even with verbatim/case/slash variation), no mismatch note
        liveCwd = process.platform === "win32" ? `\\\\?\\${repoA.toUpperCase()}\\` : `${repoA}/`;
        const matchOutput = await openSession(session, { sessionId }, { mode: "auto", revealPlan: false });
        assert.match(matchOutput, /already has its own VS Code window/);
        assert.doesNotMatch(matchOutput, /porthole_open_session/);

        const matchPlan = planOpenSession(session, { sessionId }, { mode: "auto", revealPlan: false, cwd: liveCwd });
        assert.equal(matchPlan.projectMismatch, false);
        assert.doesNotMatch(describePlan(matchPlan), /porthole_open_session/);
    } finally {
        if (prevHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
    }
});

test("planOpenSession resolves live CWD from workspace.yaml while honoring explicit options.cwd override", () => {
    const fakeHome = makeTempDir("porthole-cops-plan-home-");
    const repoA = sharedRepoA;
    const repoB = sharedRepoB;
    const sessionId = "sess-cops-plan";
    const sessionDir = join(fakeHome, "session-state", sessionId);
    const prevHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = fakeHome;

    try {
        mkdirSync(sessionDir, { recursive: true });
        writeFileSync(join(sessionDir, "workspace.yaml"), `cwd: ${JSON.stringify(repoA)}\n`, "utf8");
        const session = createFakeSession({ workspacePath: sessionDir });

        const fromYaml = planOpenSession(session, { sessionId }, { mode: "auto", revealPlan: false });
        assert.equal(samePath(fromYaml.projectRoot, repoA), true);

        const overridden = planOpenSession(session, { sessionId }, { mode: "auto", revealPlan: false, cwd: repoB });
        assert.equal(samePath(overridden.projectRoot, repoB), true);
    } finally {
        if (prevHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// Remaining CLI modules: live session CWD resolution across entrypoints
// ---------------------------------------------------------------------------

test("changes resolves live session CWD while preserving explicit deps.cwd override", async () => {
    const repoA = makeGitRepo("porthole-changes-liveA-");
    const repoB = makeGitRepo("porthole-changes-liveB-");
    try {
        writeFileSync(join(repoA, "alpha.txt"), "hello alpha\n", "utf8");
        writeFileSync(join(repoB, "beta.txt"), "hello beta\n", "utf8");

        const session = createFakeSession({
            rpc: {
                metadata: {
                    async snapshot() {
                        return { workingDirectory: repoA };
                    },
                },
            },
        });

        const fromLive = await changes({}, () => session);
        assert.equal(fromLive.includes("alpha.txt"), true);
        assert.equal(fromLive.includes("beta.txt"), false);

        const fromOverride = await changes({}, () => session, { cwd: repoB });
        assert.equal(fromOverride.includes("beta.txt"), true);
        assert.equal(fromOverride.includes("alpha.txt"), false);
    } finally {
        rmSync(repoA, { recursive: true, force: true });
        rmSync(repoB, { recursive: true, force: true });
    }
});

test("annotate, parseTarget, and goto resolve relative files against live session CWD", async () => {
    const repo = makeTempDir("porthole-annotate-live-");
    const fakeHome = makeTempDir("porthole-annotate-home-");
    const prevHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = fakeHome;
    try {
        const relFile = "unique-live-file.js";
        const absFile = join(repo, relFile);
        writeFileSync(absFile, "export const x = 1;\n", "utf8");

        // parseTarget with explicit cwd identifies relative file that does not exist in process.cwd()
        assert.deepEqual(parseTarget(relFile, repo), { kind: "file", file: relFile });
        assert.equal(samePath(resolveFile(relFile, process.platform === "win32" ? `\\\\?\\${repo}\\` : repo), absFile), true);

        const session = createFakeSession({
            workspacePath: join(fakeHome, "session-state", "sess-ann"),
            rpc: {
                metadata: {
                    async snapshot() {
                        return { workingDirectory: repo };
                    },
                },
            },
        });

        // No companion running, so annotate resolves the file (does NOT report "none of those files exist")
        const annOut = await annotate(
            { annotations: [{ file: relFile, startLine: 1, message: "note" }] },
            undefined,
            () => session,
        );
        assert.doesNotMatch(annOut, /none of those files exist/);

        // goto resolves the file in live repo (does NOT report "file not found")
        const gotoOut = await goto(session, `${relFile}:1`);
        assert.doesNotMatch(gotoOut, /file not found/);
    } finally {
        if (prevHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
        rmSync(repo, { recursive: true, force: true });
    }
});

test("tour resolves step files against live session CWD and honors deps.cwd override", async () => {
    const repoA = makeTempDir("porthole-tour-liveA-");
    const repoB = makeTempDir("porthole-tour-liveB-");
    const fakeHome = makeTempDir("porthole-tour-home-");
    const prevHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = fakeHome;
    try {
        writeFileSync(join(repoA, "step-a.js"), "export const a = 1;\n", "utf8");
        writeFileSync(join(repoB, "step-b.js"), "export const b = 2;\n", "utf8");

        const session = createFakeSession({
            workspacePath: join(fakeHome, "session-state", "sess-tour"),
            rpc: {
                metadata: {
                    async snapshot() {
                        return { workingDirectory: repoA };
                    },
                },
            },
        });

        // Live CWD is repoA: step-a.js exists (no "none of those files exist")
        const resLive = await tour(
            { title: "Live", steps: [{ file: "step-a.js", startLine: 1, endLine: 1, stepTitle: "A", narration: "n" }] },
            () => session,
        );
        assert.doesNotMatch(resLive, /none of those files exist/);

        // Override deps.cwd to repoB: step-b.js exists
        const resOverride = await tour(
            { title: "Override", steps: [{ file: "step-b.js", startLine: 1, endLine: 1, stepTitle: "B", narration: "n" }] },
            () => session,
            { cwd: repoB },
        );
        assert.doesNotMatch(resOverride, /none of those files exist/);
    } finally {
        if (prevHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
        rmSync(repoA, { recursive: true, force: true });
        rmSync(repoB, { recursive: true, force: true });
    }
});

test("guide example and doctor use live session CWD instead of startup process.cwd()", async () => {
    const repo = makeGitRepo("porthole-guide-doc-");
    const fakeHome = makeTempDir("porthole-guide-home-");
    const prevHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = fakeHome;
    try {
        // Create a source file large enough (>= 700 bytes) for candidateFiles
        writeFileSync(join(repo, "live-module.mjs"), `// ${"x".repeat(800)}\nexport const ok = true;\n`, "utf8");

        const sentPrompts = [];
        const logged = [];
        const session = {
            ...createFakeSession({
                workspacePath: join(fakeHome, "session-state", "sess-guide"),
                rpc: {
                    metadata: {
                        async snapshot() {
                            return { workingDirectory: repo };
                        },
                    },
                },
            }),
            async send(payload) {
                sentPrompts.push(payload.prompt);
            },
            async log(text) {
                logged.push(text);
            },
        };

        await example(session);
        assert.equal(sentPrompts.length, 1);
        assert.equal(sentPrompts[0].includes(`Project root: ${repo}`), true);
        assert.equal(sentPrompts[0].includes("live-module.mjs"), true);

        await doctor(session, { sessionId: "sess-guide" });
        assert.equal(logged.length, 1);
        assert.equal(logged[0].includes(repo), true);
    } finally {
        if (prevHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = prevHome;
        rmSync(fakeHome, { recursive: true, force: true });
        rmSync(repo, { recursive: true, force: true });
    }
});

test("problems, previewChanges, and review use the session's live CWD in companion requests", async () => {
    const repo = makeTempDir("porthole-misc-live-");
    const harness = await createPortholeHarness();
    try {
        const session = harness.addSession("99999999-9999-9999-9999-999999999999", repo);
        const received = {};
        harness.addWindow({
            windowId: "9999999999999999",
            session,
            routes: {
                diagnostics: () => ({
                    ok: true,
                    result: {
                        scanned: 1,
                        truncated: false,
                        annotations: 0,
                        counts: { error: 1, warning: 0, info: 0, hint: 0 },
                        files: [{
                            file: join(repo, "src", "app.js"),
                            diagnostics: [{ severity: "error", startLine: 4, endLine: 4, message: "boom" }],
                        }],
                    },
                }),
                preview: (payload) => {
                    received.preview = payload;
                    return { ok: true, applied: true, files: payload.changes.map((c) => c.file) };
                },
                "review-save": (payload) => {
                    received.reviewSave = payload;
                    return { ok: true, result: { slug: "live-check", findings: 1 } };
                },
            },
        });

        const diagOut = await problems({}, () => session);
        assert.match(diagOut, /^src[\\/]app\.js$/m, `expected path shortened relative to live repo:\n${diagOut}`);

        const previewOut = await previewChanges(
            { changes: [{ file: join("src", "app.js"), content: "export const ok = true;\n" }] },
            () => session,
        );
        assert.equal(samePath(received.preview.changes[0].file, join(repo, "src", "app.js")), true);
        assert.match(previewOut, /applied 1 reviewed file change/);

        const reviewOut = await review({ action: "save", title: "Live check" }, () => session);
        assert.equal(received.reviewSave.title, "Live check");
        assert.match(reviewOut, /saved 1 finding\(s\) as 'live-check'/);
    } finally {
        harness.dispose();
        rmSync(repo, { recursive: true, force: true });
    }
});
