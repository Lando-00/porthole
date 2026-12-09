import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
    MAX_MANIFEST_BYTES,
    READ_ONLY_TOOLS,
    TOOL_NAMESPACE,
    bindCommands,
    bindToolSubset,
    bindTools,
    createCommandHandlers,
    loadManifest,
    mergeHandlerMaps,
    readManifestSource,
    validateManifest,
} from "../extensions/porthole/lib/manifest.mjs";
import * as annotateMod from "../extensions/porthole/lib/annotate.mjs";
import * as opensessionMod from "../extensions/porthole/lib/opensession.mjs";
import * as problemsMod from "../extensions/porthole/lib/problems.mjs";
import * as changesMod from "../extensions/porthole/lib/changes.mjs";
import * as tourMod from "../extensions/porthole/lib/tour.mjs";
import * as reviewsMod from "../extensions/porthole/lib/reviews.mjs";
import * as previewMod from "../extensions/porthole/lib/preview.mjs";
import * as endpoint from "../extensions/porthole/lib/endpoint.mjs";
import {
    companionOptions,
    hasSessionIdentityConflict,
    resolveSessionId,
    sessionPath,
    sessionWithContext,
} from "../extensions/porthole/lib/target.mjs";
import { launchEditor } from "../extensions/porthole/lib/editor.mjs";
import { runCommand } from "../extensions/porthole/lib/command.mjs";
import { createPortholeHarness } from "./support/porthole-harness.mjs";

const execFileAsync = promisify(execFile);

function makeTempDir(prefix) {
    return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

const EXPECTED_COMMANDS = [
    "cops",
    "open-session",
    "vsdiff",
    "goto",
    "annotate",
    "annotate-clear",
    "porthole",
    "problems",
    "tour-exit",
    "reviews",
];

const EXPECTED_TOOLS = [
    "porthole_annotate",
    "porthole_goto",
    "porthole_open_session",
    "porthole_windows",
    "porthole_focus_window",
    "porthole_problems",
    "porthole_changes",
    "porthole_tour",
    "porthole_tours",
    "porthole_tour_discover",
    "porthole_tour_import",
    "porthole_tour_cleanup_legacy",
    "porthole_tour_manage",
    "porthole_review",
    "porthole_review_discover",
    "porthole_review_import",
    "porthole_preview_changes",
];

const EXPECTED_READ_ONLY = [
    "porthole_windows",
    "porthole_problems",
    "porthole_changes",
    "porthole_tours",
    "porthole_tour_discover",
    "porthole_review_discover",
];

test("extension.json satisfies the dormant manifest contract", () => {
    const { rawBytes, manifest } = readManifestSource();
    assert.ok(rawBytes > 0 && rawBytes <= MAX_MANIFEST_BYTES);
    assert.equal(validateManifest(manifest, { rawBytes }), manifest);

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.initialization, "module");
    assert.equal("version" in manifest, false);

    assert.deepEqual(
        manifest.commands.map((c) => c.name),
        EXPECTED_COMMANDS,
    );
    assert.deepEqual(
        manifest.tools.map((t) => t.name),
        EXPECTED_TOOLS,
    );

    const idempotentTools = manifest.tools.filter((t) => t.idempotent === true).map((t) => t.name);
    assert.deepEqual(new Set(idempotentTools), new Set(EXPECTED_READ_ONLY));
    assert.deepEqual(READ_ONLY_TOOLS, new Set(EXPECTED_READ_ONLY));

    for (const tool of manifest.tools) {
        assert.deepEqual(tool.namespace, TOOL_NAMESPACE);
        assert.equal("hasHandler" in tool, false);
        assert.equal("defer" in tool, false);
        assert.equal("exposure" in tool, false);
        if (!READ_ONLY_TOOLS.has(tool.name)) {
            assert.equal("idempotent" in tool, false);
        }
    }
});

test("loadManifest returns isolated clones", () => {
    const first = loadManifest();
    first.commands[0].name = "mutated";
    first.tools[0].namespace.name = "mutated";
    const second = loadManifest();
    assert.equal(second.commands[0].name, "cops");
    assert.equal(second.tools[0].namespace.name, "porthole");
});

test("validateManifest rejects size, schema, key, null, namespace, duplicate, and idempotent violations", () => {
    const valid = () => loadManifest();

    assert.throws(
        () => validateManifest(valid(), { rawBytes: MAX_MANIFEST_BYTES + 1 }),
        /262144|size|bytes/i,
    );
    assert.throws(() => validateManifest(null), /object/i);
    assert.throws(() => validateManifest([]), /object/i);

    const withVersion = valid();
    withVersion.version = 1;
    assert.throws(() => validateManifest(withVersion), /version/i);

    const badSchemaVersion = valid();
    badSchemaVersion.schemaVersion = 2;
    assert.throws(() => validateManifest(badSchemaVersion), /schemaVersion/i);

    const badInit = valid();
    badInit.initialization = "legacy";
    assert.throws(() => validateManifest(badInit), /initialization/i);

    const unknownTop = valid();
    unknownTop.extraKey = true;
    assert.throws(() => validateManifest(unknownTop), /extraKey/i);

    const nullTop = valid();
    nullTop.canvases = null;
    assert.throws(() => validateManifest(nullTop), /null/i);

    const nullCmd = valid();
    nullCmd.commands[0].description = null;
    assert.throws(() => validateManifest(nullCmd), /null/i);

    const unknownCmdKey = valid();
    unknownCmdKey.commands[0].handler = "nope";
    assert.throws(() => validateManifest(unknownCmdKey), /handler/i);

    const dupCmd = valid();
    dupCmd.commands.push({ ...dupCmd.commands[0] });
    assert.throws(() => validateManifest(dupCmd), /duplicate/i);

    const withHasHandler = valid();
    withHasHandler.tools[0].hasHandler = true;
    assert.throws(() => validateManifest(withHasHandler), /hasHandler/i);

    const nullTool = valid();
    nullTool.tools[0].title = null;
    assert.throws(() => validateManifest(nullTool), /null/i);

    const dupTool = valid();
    dupTool.tools.push({ ...dupTool.tools[0] });
    assert.throws(() => validateManifest(dupTool), /duplicate/i);

    const badNamespace = valid();
    badNamespace.tools[0].namespace = { name: "other", description: "wrong" };
    assert.throws(() => validateManifest(badNamespace), /namespace/i);

    const extraNamespaceKey = valid();
    extraNamespaceKey.tools[0].namespace = { ...TOOL_NAMESPACE, extra: "x" };
    assert.throws(() => validateManifest(extraNamespaceKey), /namespace/i);

    const missingIdempotent = valid();
    const roTool = missingIdempotent.tools.find((t) => t.name === "porthole_windows");
    delete roTool.idempotent;
    assert.throws(() => validateManifest(missingIdempotent), /idempotent/i);

    const wrongIdempotent = valid();
    const mutTool = wrongIdempotent.tools.find((t) => t.name === "porthole_annotate");
    mutTool.idempotent = true;
    assert.throws(() => validateManifest(wrongIdempotent), /idempotent/i);
});

test("mergeHandlerMaps merges maps and rejects duplicates or non-functions", () => {
    const fnA = () => "a";
    const fnB = () => "b";
    const merged = mergeHandlerMaps([{ a: fnA }, { b: fnB }]);
    assert.equal(merged.a, fnA);
    assert.equal(merged.b, fnB);

    assert.throws(() => mergeHandlerMaps([{ a: fnA }, { a: fnB }]), /duplicate/i);
    assert.throws(() => mergeHandlerMaps([{ a: "not-a-fn" }]), /function/i);
});

test("bindCommands enforces bidirectional zero-drift and applies wrap", () => {
    const manifest = {
        commands: [
            { name: "alpha", description: "Alpha" },
            { name: "beta", description: "Beta" },
        ],
    };
    const calls = [];
    const bound = bindCommands(
        manifest,
        {
            alpha: (ctx) => `a:${ctx}`,
            beta: (ctx) => `b:${ctx}`,
        },
        {
            wrap: (fn, entry) => (ctx) => {
                calls.push(entry.name);
                return fn(ctx);
            },
        },
    );
    assert.equal(bound.length, 2);
    assert.equal(bound[0].handler("1"), "a:1");
    assert.equal(bound[1].handler("2"), "b:2");
    assert.deepEqual(calls, ["alpha", "beta"]);

    bound[0].description = "changed";
    assert.equal(manifest.commands[0].description, "Alpha");

    assert.throws(() => bindCommands(manifest, { alpha: () => {} }), /beta|missing/i);
    assert.throws(
        () => bindCommands(manifest, { alpha: () => {}, beta: () => {}, extra: () => {} }),
        /extra/i,
    );
    assert.throws(
        () => bindCommands(manifest, { alpha: () => {}, beta: 123 }),
        /function/i,
    );
    assert.throws(
        () =>
            bindCommands(
                { commands: [{ name: "alpha" }, { name: "alpha" }] },
                { alpha: () => {} },
            ),
        /duplicate/i,
    );
});

test("bindTools and bindToolSubset enforce strict parity and subset contracts", () => {
    const manifest = {
        tools: [
            { name: "t_one", description: "One", parameters: { type: "object", properties: {} } },
            { name: "t_two", description: "Two", parameters: { type: "object", properties: {} } },
        ],
    };

    const all = bindTools(manifest, { t_one: () => 1, t_two: () => 2 });
    assert.equal(all.length, 2);
    assert.equal(all[0].handler(), 1);
    assert.equal(all[1].handler(), 2);

    assert.throws(() => bindTools(manifest, { t_one: () => 1 }), /t_two|missing/i);
    assert.throws(
        () => bindTools(manifest, { t_one: () => 1, t_two: () => 2, t_three: () => 3 }),
        /t_three/i,
    );

    const subset = bindToolSubset(manifest, { t_two: () => 22 });
    assert.equal(subset.length, 1);
    assert.equal(subset[0].name, "t_two");
    assert.equal(subset[0].handler(), 22);

    assert.throws(() => bindToolSubset(manifest, {}), /empty|at least/i);
    assert.throws(() => bindToolSubset(manifest, { t_unknown: () => {} }), /t_unknown/i);
    assert.throws(() => bindToolSubset(manifest, { t_one: "bad" }), /function/i);
});

test("all 7 tool modules bind from extension.json with zero drift", () => {
    const manifest = loadManifest();
    const modules = [
        annotateMod,
        opensessionMod,
        problemsMod,
        changesMod,
        tourMod,
        reviewsMod,
        previewMod,
    ];

    const getSession = () => null;
    for (const mod of modules) {
        assert.equal(typeof mod.toolHandlers, "function");
        const subset = mod.tools(getSession);
        assert.ok(Array.isArray(subset) && subset.length > 0);
        for (const tool of subset) {
            assert.deepEqual(tool.namespace, TOOL_NAMESPACE);
            assert.equal(typeof tool.handler, "function");
            if (READ_ONLY_TOOLS.has(tool.name)) {
                assert.equal(tool.idempotent, true);
            } else {
                assert.equal("idempotent" in tool, false);
            }
        }
    }

    const merged = mergeHandlerMaps(modules.map((mod) => mod.toolHandlers(getSession)));
    const bound = bindTools(manifest, merged);
    assert.equal(bound.length, 17);

    const boundCommands = bindCommands(manifest, createCommandHandlers(getSession));
    assert.equal(boundCommands.length, 10);
});

test("extension.mjs bootstraps dormant manifest bindings, presence, outbox, and tool/command presence touches", async () => {
    const tempDir = makeTempDir("porthole-bootstrap-");
    try {
        const copilotHomeDir = join(tempDir, "copilot-home");
        mkdirSync(copilotHomeDir, { recursive: true });
        const loaderPath = join(tempDir, "sdk-loader.mjs");
        const runnerPath = join(tempDir, "runner.mjs");
        const extUrl = pathToFileURL(
            realpathSync.native(new URL("../extensions/porthole/extension.mjs", import.meta.url)),
        ).href;

        writeFileSync(
            loaderPath,
            `export async function resolve(specifier, context, nextResolve) {
    if (specifier === "@github/copilot-sdk/extension") {
        return {
            shortCircuit: true,
            url: "data:text/javascript," + encodeURIComponent(\`
                export async function joinSession(config) {
                    globalThis.__PORTHOLE_CAPTURED__ = config;
                    const logs = [];
                    const session = {
                        workspacePath: null,
                        logs,
                        on() { return () => {}; },
                        async log(msg) { logs.push(msg); },
                        async send() {},
                    };
                    globalThis.__PORTHOLE_SESSION__ = session;
                    return session;
                }
            \`),
        };
    }
    return nextResolve(specifier, context);
}
`,
            "utf8",
        );

        writeFileSync(
            runnerPath,
            `import { register } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

register(${JSON.stringify(pathToFileURL(loaderPath).href)});

await import(${JSON.stringify(extUrl)});

const portholeDir = join(process.env.COPILOT_HOME, "porthole");
const cliFiles = readdirSync(portholeDir).filter((f) => f.startsWith("cli-") && f.endsWith(".json"));
const initialPresence = JSON.parse(readFileSync(join(portholeDir, cliFiles[0]), "utf8"));
const outboxExists = existsSync(join(portholeDir, "outbox", initialPresence.endpointId));

const captured = globalThis.__PORTHOLE_CAPTURED__;
const windowsTool = captured.tools.find((t) => t.name === "porthole_windows");
await windowsTool.handler({}, { sessionId: "tool-wake-session-1" });
const afterToolPresence = JSON.parse(readFileSync(join(portholeDir, cliFiles[0]), "utf8"));

const portholeCmd = captured.commands.find((c) => c.name === "porthole");
await portholeCmd.handler({ args: "help", sessionId: "cmd-wake-session-2" });
const afterCmdPresence = JSON.parse(readFileSync(join(portholeDir, cliFiles[0]), "utf8"));

const stripHandler = ({ handler, ...rest }) => rest;
process.stdout.write(JSON.stringify({
    commands: captured.commands.map(stripHandler),
    tools: captured.tools.map(stripHandler),
    initialSessionId: initialPresence.sessionId,
    outboxExists,
    afterToolSessionId: afterToolPresence.sessionId,
    afterCmdSessionId: afterCmdPresence.sessionId,
    endpointId: initialPresence.endpointId,
}));
`,
            "utf8",
        );

        const { stdout } = await execFileAsync(process.execPath, [runnerPath], {
            env: {
                ...process.env,
                COPILOT_HOME: copilotHomeDir,
                PORTHOLE_UPDATE_CHECK: "0",
            },
            timeout: 15_000,
        });

        const result = JSON.parse(stdout);
        const manifest = loadManifest();

        assert.deepEqual(result.commands, manifest.commands);
        assert.deepEqual(result.tools, manifest.tools);
        assert.equal(result.initialSessionId, null);
        assert.equal(result.outboxExists, true);
        assert.equal(result.afterToolSessionId, "tool-wake-session-1");
        assert.equal(result.afterCmdSessionId, "cmd-wake-session-2");
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
});

test("tool-first dormant wakes resolve sessionId and sessionPath without workspacePath", async () => {
    const tempDir = makeTempDir("porthole-tool-wake-");
    const prevHome = process.env.COPILOT_HOME;
    try {
        const copilotHomeDir = join(tempDir, "copilot-home");
        const id = "11111111-2222-3333-4444-555555555555";
        const stateDir = join(copilotHomeDir, "session-state", id);
        mkdirSync(stateDir, { recursive: true });
        process.env.COPILOT_HOME = copilotHomeDir;

        const sessionOnlyId = { sessionId: id, workspacePath: null };
        assert.equal(endpoint.resolveSessionId(sessionOnlyId, null), id);
        assert.equal(endpoint.resolveSessionId({}, { sessionId: "ctx-wins" }), "ctx-wins");
        assert.equal(endpoint.resolveSessionId(sessionOnlyId, { sessionId: "ctx-wins" }), "ctx-wins");

        assert.equal(opensessionMod.resolveSessionId(sessionOnlyId, null), id);
        assert.equal(opensessionMod.resolveSessionPath(sessionOnlyId, null), stateDir);

        assert.equal(resolveSessionId(sessionOnlyId), id);
        assert.equal(resolveSessionId(() => sessionOnlyId), id);
        assert.equal(resolveSessionId({}, { sessionId: "inv-id" }), "inv-id");

        const winPath = `C:\\Users\\test\\.copilot\\session-state\\${id}`;
        const posixPath = `/home/test/.copilot/session-state/${id}`;
        assert.equal(resolveSessionId({ workspacePath: winPath }), id);
        assert.equal(resolveSessionId({ workspacePath: `${winPath}\\` }), id);
        assert.equal(resolveSessionId({ workspacePath: posixPath }), id);
        assert.equal(resolveSessionId({ workspacePath: `${posixPath}/` }), id);
        assert.equal(hasSessionIdentityConflict({ workspacePath: winPath }, { sessionId: id }), false);
        assert.equal(hasSessionIdentityConflict({ workspacePath: posixPath }, { sessionId: id }), false);
        assert.equal(
            hasSessionIdentityConflict({ workspacePath: winPath }, { sessionId: "other-session" }),
            true,
        );
        assert.equal(
            hasSessionIdentityConflict({ workspacePath: posixPath }, { sessionId: "other-session" }),
            true,
        );
        assert.equal(companionOptions(tempDir, () => ({ workspacePath: winPath })).sessionId, id);
        assert.equal(companionOptions(tempDir, () => ({ workspacePath: posixPath })).sessionId, id);

        assert.equal(sessionPath(sessionOnlyId), stateDir);
        assert.equal(sessionPath({ sessionId: "missing-dir-session" }), null);

        const opts = companionOptions(tempDir, () => sessionOnlyId);
        assert.equal(opts.sessionId, id);
        assert.equal(opts.sessionPath, stateDir);

        const optsFromCtx = companionOptions(tempDir, () => ({ workspacePath: null }), {
            ctx: { sessionId: id },
        });
        assert.equal(optsFromCtx.sessionId, id);
        assert.equal(optsFromCtx.sessionPath, stateDir);
        assert.equal("ctx" in optsFromCtx, false);

        const optsNoDir = companionOptions(tempDir, () => ({ sessionId: "no-dir-id" }));
        assert.equal(optsNoDir.sessionId, "no-dir-id");
        assert.equal(optsNoDir.sessionPath, null);

        const described = endpoint.describe(sessionOnlyId);
        assert.equal(described.sessionId, id);

        const touched = endpoint.touch(sessionOnlyId);
        assert.equal(touched.sessionId, id);
        const presenceFile = join(copilotHomeDir, "porthole", `cli-${endpoint.endpointId()}.json`);
        const disk = JSON.parse(readFileSync(presenceFile, "utf8"));
        assert.equal(disk.sessionId, id);

        const handlers = opensessionMod.toolHandlers(() => ({ workspacePath: null }));
        const dryRunOutput = await handlers.porthole_open_session(
            { dryRun: true },
            { sessionId: id },
        );
        assert.ok(dryRunOutput.includes(stateDir));
    } finally {
        endpoint.remove();
        if (prevHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = prevHome;
        rmSync(tempDir, { recursive: true, force: true });
    }
});

test("routed tools reach the exact owned Porthole window on a tool-first wake with invocation.sessionId only", async () => {
    const repo = makeTempDir("porthole-routed-wake-");
    const sampleFile = join(repo, "app.js");
    writeFileSync(sampleFile, "export const x = 1;\n", "utf8");
    const harness = await createPortholeHarness();
    try {
        const sessionA = harness.addSession("aaaaaaaa-1111-2222-3333-444444444444", repo);
        const sessionB = harness.addSession("bbbbbbbb-1111-2222-3333-444444444444", repo);

        const windowA = harness.addWindow({
            windowId: "aaaa1111bbbb2222",
            session: sessionA,
            routes: {
                diagnostics: () => ({
                    ok: true,
                    result: {
                        files: [],
                        counts: { error: 0, warning: 0, info: 0, hint: 0 },
                        truncated: false,
                        annotations: 0,
                        scanned: 2,
                    },
                }),
                annotate: (payload) => ({ ok: true, applied: payload.annotations.length }),
                "tour-list": () => ({ ok: true, result: { tours: [] } }),
            },
        });
        const windowB = harness.addWindow({
            windowId: "cccc3333dddd4444",
            session: sessionB,
            routes: {
                diagnostics: () => {
                    throw new Error("cross-session window B must never be routed to");
                },
                annotate: () => {
                    throw new Error("cross-session window B must never be routed to");
                },
                "tour-list": () => {
                    throw new Error("cross-session window B must never be routed to");
                },
            },
        });

        const dormantSession = () => ({ workspacePath: null });
        const invocationA = { sessionId: sessionA.id };

        const problemOut = await problemsMod
            .toolHandlers(dormantSession)
            .porthole_problems({ scope: "open" }, invocationA);
        assert.match(problemOut, /No problems reported in 2 file\(s\)/);

        const annotateOut = await annotateMod
            .toolHandlers(dormantSession)
            .porthole_annotate(
                { annotations: [{ file: "app.js", startLine: 1, message: "entry" }] },
                invocationA,
            );
        assert.match(annotateOut, /annotated 1 range\(s\)/);

        const toursOut = await tourMod
            .toolHandlers(dormantSession)
            .porthole_tours({}, invocationA);
        assert.match(toursOut, /Tour Library is empty/);

        assert.deepEqual(
            windowA.requests.map((r) => r.route),
            ["diagnostics", "annotate", "tour-list"],
        );
        assert.equal(windowB.requests.length, 0);

        harness.writeSessionArtifact(sessionA, ["porthole", "reviews", "secret-audit.json"], {
            schema: 1,
            slug: "secret-audit",
            title: "Session A secret audit",
            createdAt: "2026-12-09T00:00:00.000Z",
            findings: [{ file: sampleFile, startLine: 1, endLine: 1, message: "private" }],
        });
        const conflictedList = await reviewsMod
            .toolHandlers(() => ({ workspacePath: sessionA.dir }))
            .porthole_review({ action: "list" }, { sessionId: sessionB.id });
        assert.equal(conflictedList, "No saved reviews.");
        assert.equal(
            sessionPath({ workspacePath: sessionA.dir }, { sessionId: sessionB.id }),
            null,
        );
        assert.equal(
            sessionWithContext(() => ({ workspacePath: sessionA.dir }), { sessionId: sessionB.id }),
            null,
        );

        const countABefore = windowA.requests.length;
        const countBBefore = windowB.requests.length;
        const conflictedProblems = await problemsMod
            .toolHandlers(() => ({ workspacePath: sessionA.dir }))
            .porthole_problems({ scope: "open" }, { sessionId: sessionB.id });
        assert.match(conflictedProblems, /^porthole:/);
        assert.equal(windowA.requests.length, countABefore);
        assert.equal(windowB.requests.length, countBBefore);

        const conflictedOpen = await opensessionMod
            .toolHandlers(() => ({ workspacePath: sessionA.dir }))
            .porthole_open_session({ dryRun: true }, { sessionId: sessionB.id });
        assert.match(conflictedOpen, /conflicting Copilot session identity/i);

        const conflictedFocus = await opensessionMod
            .toolHandlers(() => ({ workspacePath: sessionA.dir }))
            .porthole_focus_window({}, { sessionId: sessionB.id });
        assert.match(conflictedFocus, /could not focus/i);
        assert.equal(windowA.requests.length, countABefore);
        assert.equal(windowB.requests.length, countBBefore);

        const conflictedTouch = endpoint.touch(
            { workspacePath: sessionA.dir, sessionId: sessionB.id },
            { sessionId: sessionB.id },
        );
        assert.notEqual(conflictedTouch.sessionId, sessionB.id);
        assert.equal(
            existsSync(join(harness.home, "porthole", `cli-${endpoint.endpointId()}.json`)),
            false,
        );

        const wrapped = sessionWithContext(() => ({ workspacePath: null }), invocationA);
        assert.equal(wrapped.sessionId, sessionA.id);
        assert.equal(opensessionMod.resolveSessionPath(wrapped, null), sessionA.dir);
    } finally {
        harness.dispose();
        rmSync(repo, { recursive: true, force: true });
    }
});

test("runCommand strips ELECTRON_RUN_AS_NODE from child env without mutating process.env", async () => {
    const prev = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELECTRON_RUN_AS_NODE = "1";
    try {
        const result = await runCommand(process.execPath, [
            "-e",
            "const keys = Object.keys(process.env).filter((k) => k.toLowerCase() === 'electron_run_as_node'); process.stdout.write(JSON.stringify(keys));",
        ]);
        assert.equal(result.ok, true);
        assert.deepEqual(JSON.parse(result.stdout), []);
        assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
    } finally {
        if (prev === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
        else process.env.ELECTRON_RUN_AS_NODE = prev;
    }
});

test("launchEditor strips ELECTRON_RUN_AS_NODE from spawned child env without mutating process.env", async () => {
    const tempDir = makeTempDir("porthole-editor-env-");
    const prev = process.env.ELECTRON_RUN_AS_NODE;
    process.env.ELECTRON_RUN_AS_NODE = "1";
    try {
        const probePath = join(tempDir, "probe.mjs");
        const outPath = join(tempDir, "out.json");
        writeFileSync(
            probePath,
            `import { writeFileSync } from "node:fs";
const matches = Object.keys(process.env).filter((k) => k.toLowerCase() === "electron_run_as_node");
writeFileSync(process.argv[2], JSON.stringify({ matches }), "utf8");
`,
            "utf8",
        );

        const logs = [];
        launchEditor(
            { log: async (msg) => logs.push(msg) },
            process.execPath,
            [probePath, outPath],
        );

        const deadline = Date.now() + 10_000;
        while (!existsSync(outPath) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
        }

        assert.equal(existsSync(outPath), true, `probe did not write output; logs: ${logs.join("; ")}`);
        const captured = JSON.parse(readFileSync(outPath, "utf8"));
        assert.deepEqual(captured.matches, []);
        assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
    } finally {
        if (prev === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
        else process.env.ELECTRON_RUN_AS_NODE = prev;
        rmSync(tempDir, { recursive: true, force: true });
    }
});
