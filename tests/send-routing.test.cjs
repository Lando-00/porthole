const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const SRC = path.join(path.resolve(__dirname, ".."), "vscode-extension", "src");
const SEND = path.join(SRC, "send.js");
const SESSION = path.join(SRC, "session.js");

const BOUND_SESSION_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const OTHER_SESSION_ID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

function deadPid() {
    const result = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(Number.isInteger(result.pid) && result.pid > 0, "expected a child pid");
    return result.pid;
}

function listOutboxMessages(home, endpointId) {
    const dir = path.join(home, "porthole", "outbox", endpointId);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
}

function ackAllQueuedMessages(home) {
    const outboxRoot = path.join(home, "porthole", "outbox");
    const ackRoot = path.join(home, "porthole", "outbox-ack");
    if (!fs.existsSync(outboxRoot)) return;
    fs.mkdirSync(ackRoot, { recursive: true });
    for (const endpointId of fs.readdirSync(outboxRoot)) {
        const dir = path.join(outboxRoot, endpointId);
        if (!fs.statSync(dir).isDirectory()) continue;
        for (const file of fs.readdirSync(dir)) {
            if (!file.endsWith(".json")) continue;
            const payload = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
            fs.writeFileSync(
                path.join(ackRoot, `${payload.messageId}.json`),
                JSON.stringify({ status: "accepted" }),
                "utf8",
            );
        }
    }
}

function createScenario({
    bound = false,
    seedSessionFiles = true,
    extraSessionIds = [],
    customFolders = null,
    lockPid = null,
    endpoints = [],
    quickPick = async () => undefined,
    inputBox = async () => "what does this do?",
} = {}) {
    const home = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), "porthole-send-routing-")),
    );
    const previousHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = home;

    const workspaceFolders = [];
    const sessionDir = path.join(home, "session-state", BOUND_SESSION_ID);
    if (bound) {
        fs.mkdirSync(sessionDir, { recursive: true });
        if (seedSessionFiles) {
            fs.writeFileSync(path.join(sessionDir, "events.jsonl"), "", "utf8");
        }
        if (lockPid !== null) {
            fs.writeFileSync(path.join(sessionDir, `inuse.${lockPid}.lock`), "", "utf8");
        }
        workspaceFolders.push({ uri: { fsPath: sessionDir } });
    }
    for (const extraId of extraSessionIds) {
        const extraDir = path.join(home, "session-state", extraId);
        fs.mkdirSync(extraDir, { recursive: true });
        fs.writeFileSync(path.join(extraDir, "events.jsonl"), "", "utf8");
        workspaceFolders.push({ uri: { fsPath: extraDir } });
    }
    if (typeof customFolders === "function") {
        workspaceFolders.length = 0;
        for (const folder of customFolders(home)) {
            fs.mkdirSync(folder, { recursive: true });
            workspaceFolders.push({ uri: { fsPath: folder } });
        }
    }

    const portholeDir = path.join(home, "porthole");
    fs.mkdirSync(portholeDir, { recursive: true });
    for (const ep of endpoints) {
        fs.writeFileSync(
            path.join(portholeDir, `cli-${ep.endpointId}.json`),
            JSON.stringify({
                pid: process.pid,
                cwd: home,
                updatedAt: new Date().toISOString(),
                ...ep,
            }),
            "utf8",
        );
    }

    const warnings = [];
    const infos = [];
    const errors = [];
    const quickPickCalls = [];
    const inputBoxCalls = [];

    const document = {
        uri: { fsPath: path.join(home, "sample.js") },
        languageId: "javascript",
        getText: () => "const x = 1;",
        lineAt: () => ({
            range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 12 },
            },
        }),
    };
    const editor = {
        document,
        selection: {
            isEmpty: false,
            active: { line: 0, character: 0 },
            start: { line: 0, character: 0 },
            end: { line: 0, character: 12 },
        },
    };

    const vscode = {
        ProgressLocation: { Notification: 15 },
        commands: { registerCommand: () => ({ dispose() {} }) },
        languages: { getDiagnostics: () => [] },
        window: {
            activeTextEditor: editor,
            showWarningMessage(message) {
                warnings.push(message);
            },
            showInformationMessage(message) {
                infos.push(message);
            },
            showErrorMessage(message) {
                errors.push(message);
            },
            async showQuickPick(items, options) {
                quickPickCalls.push({ items, options });
                return quickPick(items, options);
            },
            async showInputBox(options) {
                inputBoxCalls.push(options);
                return inputBox(options);
            },
            async withProgress(_options, task) {
                ackAllQueuedMessages(home);
                return task();
            },
        },
        workspace: {
            workspaceFolders,
            getConfiguration: () => ({ get: () => undefined }),
        },
    };

    const mocks = new Map([
        ["vscode", vscode],
        [path.join(SRC, "log.js"), { diag() {} }],
    ]);

    const originalLoad = Module._load;
    Module._load = function mockedLoad(request, parent, isMain) {
        if (mocks.has(request)) return mocks.get(request);
        let resolved;
        try {
            resolved = Module._resolveFilename(request, parent, isMain);
        } catch {
            resolved = null;
        }
        if (resolved && mocks.has(resolved)) return mocks.get(resolved);
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[SEND];
    delete require.cache[SESSION];

    let send;
    try {
        send = require(SEND);
    } finally {
        Module._load = originalLoad;
    }

    return {
        home,
        send,
        workspaceFolders,
        warnings,
        infos,
        errors,
        quickPickCalls,
        inputBoxCalls,
        dispose() {
            fs.rmSync(home, { recursive: true, force: true });
            if (previousHome === undefined) delete process.env.COPILOT_HOME;
            else process.env.COPILOT_HOME = previousHome;
        },
    };
}

test("resolveEndpointSelection fails closed for bound sessions and preserves unbound selection", () => {
    const scenario = createScenario();
    try {
        const { resolveEndpointSelection } = scenario.send;
        assert.equal(typeof resolveEndpointSelection, "function");

        const boundSession = { id: BOUND_SESSION_ID, dir: "/fake/dir", source: "workspace" };
        const matchingA = { endpointId: "ep-a", sessionId: BOUND_SESSION_ID };
        const matchingB = { endpointId: "ep-b", sessionId: BOUND_SESSION_ID };
        const unrelated = { endpointId: "ep-other", sessionId: OTHER_SESSION_ID };
        const anonymous = { endpointId: "ep-null", sessionId: null };

        assert.deepEqual(
            resolveEndpointSelection({
                boundSession,
                endpoints: [unrelated],
                hasLiveLock: true,
            }),
            {
                kind: "unavailable",
                reason: "bound-dormant",
                message:
                    "porthole: this window's Copilot session is running, but its Porthole bridge is dormant. Run /porthole or /cops in that Copilot session to wake it.",
            },
        );

        assert.deepEqual(
            resolveEndpointSelection({
                boundSession,
                endpoints: [unrelated, anonymous],
                hasLiveLock: false,
            }),
            {
                kind: "unavailable",
                reason: "bound-disconnected",
                message:
                    "porthole: this window's Copilot session has no live Porthole CLI endpoint. Resume that session and run /porthole or /cops to reconnect.",
            },
        );

        assert.deepEqual(
            resolveEndpointSelection({
                boundSession,
                endpoints: [matchingA, unrelated],
                hasLiveLock: true,
            }),
            { kind: "selected", endpoint: matchingA },
        );

        assert.deepEqual(
            resolveEndpointSelection({
                boundSession,
                endpoints: [matchingA, matchingB, unrelated],
                hasLiveLock: true,
            }),
            { kind: "pick", candidates: [matchingA, matchingB] },
        );

        assert.deepEqual(
            resolveEndpointSelection({
                boundSession: null,
                endpoints: [],
                hasLiveLock: false,
            }),
            {
                kind: "unavailable",
                reason: "unbound-none",
                message:
                    "porthole: no Copilot CLI session is running with the porthole plugin loaded.",
            },
        );

        assert.deepEqual(
            resolveEndpointSelection({
                boundSession: null,
                endpoints: [unrelated],
                hasLiveLock: false,
            }),
            { kind: "selected", endpoint: unrelated },
        );
    } finally {
        scenario.dispose();
    }
});

test("bound dormant window with live lock and 0 endpoints warns with dormant message", async () => {
    const scenario = createScenario({ bound: true, lockPid: process.pid, endpoints: [] });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /bridge is dormant.*\/porthole or \/cops/i);
        assert.equal(scenario.quickPickCalls.length, 0);
        assert.equal(scenario.inputBoxCalls.length, 0);
        assert.equal(fs.existsSync(path.join(scenario.home, "porthole", "outbox")), false);
    } finally {
        scenario.dispose();
    }
});

test("bound dormant window with live lock refuses unrelated live endpoint", async () => {
    const scenario = createScenario({
        bound: true,
        lockPid: process.pid,
        endpoints: [
            {
                endpointId: "unrelated-ep",
                sessionId: OTHER_SESSION_ID,
                sessionName: "Other Session",
                capabilities: ["send:selection-history-v1"],
            },
        ],
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /bridge is dormant.*\/porthole or \/cops/i);
        assert.equal(scenario.quickPickCalls.length, 0);
        assert.equal(scenario.inputBoxCalls.length, 0);
        assert.deepEqual(listOutboxMessages(scenario.home, "unrelated-ep"), []);

        await scenario.send.sendToCopilotWithHistory();
        assert.equal(scenario.warnings.length, 2);
        assert.match(scenario.warnings[1], /bridge is dormant.*\/porthole or \/cops/i);
        assert.deepEqual(listOutboxMessages(scenario.home, "unrelated-ep"), []);
    } finally {
        scenario.dispose();
    }
});

test("bound disconnected window without live lock or with stale dead-PID lock refuses unrelated endpoint", async () => {
    for (const lockPid of [null, deadPid()]) {
        const scenario = createScenario({
            bound: true,
            lockPid,
            endpoints: [
                {
                    endpointId: "unrelated-ep",
                    sessionId: OTHER_SESSION_ID,
                    sessionName: "Other Session",
                },
            ],
        });
        try {
            await scenario.send.sendToCopilot();
            assert.equal(scenario.warnings.length, 1);
            assert.match(scenario.warnings[0], /no live Porthole CLI endpoint.*Resume/i);
            assert.equal(scenario.quickPickCalls.length, 0);
            assert.equal(scenario.inputBoxCalls.length, 0);
            assert.deepEqual(listOutboxMessages(scenario.home, "unrelated-ep"), []);
        } finally {
            scenario.dispose();
        }
    }
});

test("bound connected window auto-selects exact matching endpoint without QuickPick", async () => {
    const scenario = createScenario({
        bound: true,
        lockPid: process.pid,
        endpoints: [
            {
                endpointId: "matching-ep",
                sessionId: BOUND_SESSION_ID,
                sessionName: "Bound Session",
            },
            {
                endpointId: "unrelated-ep",
                sessionId: OTHER_SESSION_ID,
                sessionName: "Other Session",
            },
        ],
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 0);
        assert.equal(scenario.quickPickCalls.length, 0);
        assert.equal(listOutboxMessages(scenario.home, "matching-ep").length, 1);
        assert.deepEqual(listOutboxMessages(scenario.home, "unrelated-ep"), []);
        assert.equal(scenario.infos.length, 1);
        assert.match(scenario.infos[0], /sent to Bound Session/i);
    } finally {
        scenario.dispose();
    }
});

test("bound window with two matching endpoints filters QuickPick to matching endpoints only and handles cancel silently", async () => {
    const endpoints = [
        {
            endpointId: "match-1",
            sessionId: BOUND_SESSION_ID,
            sessionName: "Bound One",
        },
        {
            endpointId: "match-2",
            sessionId: BOUND_SESSION_ID,
            sessionName: "Bound Two",
        },
        {
            endpointId: "unrelated-ep",
            sessionId: OTHER_SESSION_ID,
            sessionName: "Other Session",
        },
    ];

    const selected = createScenario({
        bound: true,
        lockPid: process.pid,
        endpoints,
        quickPick: async (items) => items.find((item) => item.endpoint.endpointId === "match-2"),
    });
    try {
        await selected.send.sendToCopilot();
        assert.equal(selected.quickPickCalls.length, 1);
        assert.deepEqual(
            selected.quickPickCalls[0].items.map((item) => item.endpoint.endpointId).sort(),
            ["match-1", "match-2"],
        );
        assert.equal(
            selected.quickPickCalls[0].options.placeHolder,
            "More than one CLI process is attached to this session",
        );
        assert.equal(listOutboxMessages(selected.home, "match-2").length, 1);
        assert.deepEqual(listOutboxMessages(selected.home, "match-1"), []);
        assert.deepEqual(listOutboxMessages(selected.home, "unrelated-ep"), []);
    } finally {
        selected.dispose();
    }

    const cancelled = createScenario({
        bound: true,
        lockPid: process.pid,
        endpoints,
        quickPick: async () => undefined,
    });
    try {
        await cancelled.send.sendToCopilot();
        assert.equal(cancelled.quickPickCalls.length, 1);
        assert.equal(cancelled.warnings.length, 0);
        assert.equal(cancelled.inputBoxCalls.length, 0);
        assert.equal(fs.existsSync(path.join(cancelled.home, "porthole", "outbox")), false);
    } finally {
        cancelled.dispose();
    }
});

test("bound window refuses live endpoint with null sessionId", async () => {
    const scenario = createScenario({
        bound: true,
        lockPid: process.pid,
        endpoints: [
            {
                endpointId: "null-session-ep",
                sessionId: null,
                sessionName: null,
            },
        ],
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /bridge is dormant/i);
        assert.deepEqual(listOutboxMessages(scenario.home, "null-session-ep"), []);
    } finally {
        scenario.dispose();
    }
});

test("bound sendToCopilotWithHistory checks capability on matched endpoint", async () => {
    const scenario = createScenario({
        bound: true,
        lockPid: process.pid,
        endpoints: [
            {
                endpointId: "matching-ep",
                sessionId: BOUND_SESSION_ID,
                sessionName: "Bound Session",
                capabilities: [],
            },
            {
                endpointId: "unrelated-ep",
                sessionId: OTHER_SESSION_ID,
                sessionName: "Other Session",
                capabilities: ["send:selection-history-v1"],
            },
        ],
    });
    try {
        await scenario.send.sendToCopilotWithHistory();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /cannot receive line history/i);
        assert.equal(scenario.inputBoxCalls.length, 0);
        assert.deepEqual(listOutboxMessages(scenario.home, "matching-ep"), []);
        assert.deepEqual(listOutboxMessages(scenario.home, "unrelated-ep"), []);
    } finally {
        scenario.dispose();
    }
});

test("unbound window warns when 0 endpoints exist", async () => {
    const scenario = createScenario({ bound: false, endpoints: [] });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.equal(
            scenario.warnings[0],
            "porthole: no Copilot CLI session is running with the porthole plugin loaded.",
        );
    } finally {
        scenario.dispose();
    }
});

test("unbound window auto-selects sole live endpoint", async () => {
    const scenario = createScenario({
        bound: false,
        endpoints: [
            {
                endpointId: "sole-ep",
                sessionId: OTHER_SESSION_ID,
                sessionName: "Sole Session",
            },
        ],
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 0);
        assert.equal(scenario.quickPickCalls.length, 0);
        assert.equal(listOutboxMessages(scenario.home, "sole-ep").length, 1);
    } finally {
        scenario.dispose();
    }
});

test("unbound window shows QuickPick for multiple endpoints and exits silently on cancel", async () => {
    const scenario = createScenario({
        bound: false,
        endpoints: [
            { endpointId: "ep-1", sessionId: BOUND_SESSION_ID, sessionName: "Session 1" },
            { endpointId: "ep-2", sessionId: OTHER_SESSION_ID, sessionName: "Session 2" },
        ],
        quickPick: async () => undefined,
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.quickPickCalls.length, 1);
        assert.deepEqual(
            scenario.quickPickCalls[0].items.map((item) => item.endpoint.endpointId).sort(),
            ["ep-1", "ep-2"],
        );
        assert.equal(
            scenario.quickPickCalls[0].options.placeHolder,
            "More than one CLI session is running",
        );
        assert.equal(scenario.warnings.length, 0);
        assert.equal(fs.existsSync(path.join(scenario.home, "porthole", "outbox")), false);
    } finally {
        scenario.dispose();
    }
});

test("bound session folder without events.jsonl or session.db still refuses unrelated endpoint", async () => {
    const scenario = createScenario({
        bound: true,
        seedSessionFiles: false,
        lockPid: process.pid,
        endpoints: [
            {
                endpointId: "unrelated-ep",
                sessionId: OTHER_SESSION_ID,
                sessionName: "Other Session",
            },
        ],
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /bridge is dormant.*\/porthole or \/cops/i);
        assert.equal(scenario.quickPickCalls.length, 0);
        assert.equal(scenario.inputBoxCalls.length, 0);
        assert.deepEqual(listOutboxMessages(scenario.home, "unrelated-ep"), []);
    } finally {
        scenario.dispose();
    }
});

test("window with conflicting session folders fails closed instead of sending to first session", async () => {
    const scenario = createScenario({
        bound: true,
        extraSessionIds: [OTHER_SESSION_ID],
        endpoints: [
            {
                endpointId: "ep-a",
                sessionId: BOUND_SESSION_ID,
                sessionName: "Session A",
            },
        ],
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /conflicting Copilot session bindings/i);
        assert.equal(scenario.quickPickCalls.length, 0);
        assert.equal(scenario.inputBoxCalls.length, 0);
        assert.deepEqual(listOutboxMessages(scenario.home, "ep-a"), []);
    } finally {
        scenario.dispose();
    }
});

test("opening only a session checkpoints subfolder stays unbound and prompts QuickPick across live endpoints", async () => {
    const scenario = createScenario({
        bound: true,
        customFolders: (home) => [
            path.join(home, "session-state", BOUND_SESSION_ID, "checkpoints"),
        ],
        endpoints: [
            { endpointId: "ep-a", sessionId: BOUND_SESSION_ID, sessionName: "Session A" },
            { endpointId: "ep-b", sessionId: OTHER_SESSION_ID, sessionName: "Session B" },
        ],
        quickPick: async () => undefined,
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.quickPickCalls.length, 1);
        assert.deepEqual(
            scenario.quickPickCalls[0].items.map((item) => item.endpoint.endpointId).sort(),
            ["ep-a", "ep-b"],
        );
        assert.equal(scenario.warnings.length, 0);
        assert.deepEqual(listOutboxMessages(scenario.home, "ep-a"), []);
        assert.deepEqual(listOutboxMessages(scenario.home, "ep-b"), []);
    } finally {
        scenario.dispose();
    }
});

test("changing workspace binding while the note prompt is open aborts before writing to outbox", async () => {
    let scenario;
    scenario = createScenario({
        bound: true,
        endpoints: [
            { endpointId: "ep-a", sessionId: BOUND_SESSION_ID, sessionName: "Session A" },
        ],
        inputBox: async () => {
            const otherDir = path.join(scenario.home, "session-state", OTHER_SESSION_ID);
            fs.mkdirSync(otherDir, { recursive: true });
            scenario.workspaceFolders.splice(0, scenario.workspaceFolders.length, {
                uri: { fsPath: otherDir },
            });
            return "send this";
        },
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /Session Binding changed/i);
        assert.deepEqual(listOutboxMessages(scenario.home, "ep-a"), []);
    } finally {
        scenario.dispose();
    }
});

test("endpoint exiting while the note prompt is open aborts without creating an outbox", async () => {
    let scenario;
    scenario = createScenario({
        bound: true,
        endpoints: [
            { endpointId: "ep-a", sessionId: BOUND_SESSION_ID, sessionName: "Session A" },
        ],
        inputBox: async () => {
            fs.rmSync(path.join(scenario.home, "porthole", "cli-ep-a.json"), { force: true });
            return "send this";
        },
    });
    try {
        await scenario.send.sendToCopilot();
        assert.equal(scenario.warnings.length, 1);
        assert.match(scenario.warnings[0], /no live Porthole CLI endpoint.*Resume/i);
        assert.equal(fs.existsSync(path.join(scenario.home, "porthole", "outbox")), false);
    } finally {
        scenario.dispose();
    }
});
