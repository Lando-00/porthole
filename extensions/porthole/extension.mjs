// Extension: porthole
//
// Registers deterministic slash commands that open things in VS Code:
//
//   /cops, /open-session   project (worktree) + current session folder, one workspace
//   /vsdiff                diffs for uncommitted changes, a commit, a range, or two files
//   /goto <file:line:col>  jump to a position
//
// These are real CommandDefinition handlers, not skills: the CLI invokes the
// handler directly, so each command does exactly one thing every time. No model
// in the loop, no tokens spent, no chance of a mis-chosen argument.
//
// NOTE: SDK-registered commands are surfaced by the TUI. In a non-interactive
// `copilot -p "/cops"` run there is no TUI, so the text is treated as an
// ordinary prompt and the agent-driven skills handle it instead. Test these
// commands from an interactive session.
//
// Everything runs in Node, so there is no PowerShell dependency and the same
// file works on Windows, macOS and Linux.
//
// Environment overrides:
//   PORTHOLE_EDITOR   force an editor: "insiders" | "stable" | an absolute path
//   COPILOT_HOME      Copilot config dir (default: ~/.copilot)
//
// Standing preferences live in ~/.copilot/porthole.json - see lib/config.mjs.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { joinSession } from "@github/copilot-sdk/extension";

import { config, reportConfigProblems } from "./lib/config.mjs";
import { resolveSessionCwd, watchSessionCwd } from "./lib/cwd.mjs";
import {
    annotate,
    clearAnnotations,
    goto,
    parseTarget,
    resolveFile,
    tools as portholeTools,
} from "./lib/annotate.mjs";
import { doctor, pluginVersion } from "./lib/doctor.mjs";
import { example, help, subcommand, unknownSubcommand } from "./lib/guide.mjs";
import * as endpoint from "./lib/endpoint.mjs";
import * as outbox from "./lib/outbox.mjs";
import { problems, tools as problemTools } from "./lib/problems.mjs";
import { tools as changeTools } from "./lib/changes.mjs";
import { exitTour, tour, tours, tools as tourTools } from "./lib/tour.mjs";
import { review, tools as reviewTools } from "./lib/reviews.mjs";
import { openSession, parseArgs, tools as openSessionTools } from "./lib/opensession.mjs";
import { tools as previewTools } from "./lib/preview.mjs";
import { git, projectRoot, isGitRepo } from "./lib/git.mjs";
import { launchEditor, resolveEditorTarget } from "./lib/editor.mjs";
import { notifyIfUpdateAvailable } from "./lib/update.mjs";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Where generated files go. Configurable, because a workspace file in the temp
 * folder is invisible to backups and easy to lose track of.
 */
function portholeTempDir(leaf) {
    const configured = config().workspaceDir;
    const dir = configured ? join(configured, leaf) : join(tmpdir(), leaf);
    mkdirSync(dir, { recursive: true });
    return dir;
}

function safeName(value) {
    return String(value).replace(/[^\w.-]/g, "_");
}

// ---------------------------------------------------------------------------
// /cops, /open-session
// ---------------------------------------------------------------------------

async function handleOpenSession(session, ctx) {
    await reportConfigProblems(session);

    const args = parseArgs(ctx.args);
    if (args.unknown.length > 0) {
        await session.log(
            `porthole: unrecognised argument${args.unknown.length > 1 ? "s" : ""} ` +
                `'${args.unknown.join("', '")}'. Use: /cops [dry-run] [no-plan]`,
        );
        return;
    }

    await session.log(await openSession(session, ctx, args));
}

// ---------------------------------------------------------------------------
// /vsdiff
// ---------------------------------------------------------------------------

function writeSide(repoRoot, relPath, ref, outDir, label) {
    const target = join(outDir, `${label}.${basename(relPath)}`);

    if (ref === "") {
        const src = join(repoRoot, relPath);
        if (!existsSync(src)) return null;
        writeFileSync(target, readFileSync(src));
        return target;
    }

    const spec = ref === ":staged" ? `:${relPath}` : `${ref}:${relPath}`;
    let content;
    try {
        content = execFileSync("git", ["-C", repoRoot, "show", spec], {
            encoding: "buffer",
            stdio: ["ignore", "pipe", "ignore"],
            maxBuffer: 64 * 1024 * 1024,
        });
    } catch {
        return null;
    }
    writeFileSync(target, content);
    return target;
}

function emptyPlaceholder(outDir, label, relPath) {
    const target = join(outDir, `${label}.${basename(relPath)}`);
    writeFileSync(target, "");
    return target;
}

async function handleVsDiff(session, ctx) {
    const raw = (ctx.args || "").trim();
    const cwd = await resolveSessionCwd(session, { ctx });

    // Two explicit paths: diff them directly, no git involved.
    const parts = raw.split(/\s+/).filter(Boolean);
    const resolvedParts = parts.length === 2 ? parts.map((p) => resolve(cwd, p)) : [];
    if (resolvedParts.length === 2 && resolvedParts.every((p) => existsSync(p))) {
        const target = resolveEditorTarget(dirname(resolvedParts[0]));
        if (!target) {
            await session.log("porthole: no editor found on PATH.");
            return;
        }
        launchEditor(session, target.command, ["--reuse-window", "--diff", resolvedParts[0], resolvedParts[1]]);
        await session.log(`porthole: opened a diff of ${parts[0]} and ${parts[1]}.`);
        return;
    }

    if (!isGitRepo(cwd)) {
        await session.log("porthole: not a git repository, so there is nothing to diff.");
        return;
    }
    const repoRoot = projectRoot(cwd);

    let leftRef = "HEAD";
    let rightRef = "";
    let description = "uncommitted changes (HEAD vs working tree)";
    let nameArgs = ["-C", repoRoot, "diff", "--name-only", "HEAD"];

    if (raw === "staged" || raw === "cached" || raw === "--staged" || raw === "--cached") {
        rightRef = ":staged";
        description = "staged changes (HEAD vs index)";
        nameArgs = ["-C", repoRoot, "diff", "--name-only", "--cached"];
    } else if (raw.includes("..")) {
        const [a, b] = raw.split(/\.\.\.?/, 2);
        leftRef = a;
        rightRef = b || "HEAD";
        description = `range ${leftRef}..${rightRef}`;
        nameArgs = ["-C", repoRoot, "diff", "--name-only", `${leftRef}..${rightRef}`];
    } else if (raw) {
        leftRef = `${raw}^`;
        rightRef = raw;
        description = `commit ${raw} (vs parent)`;
        nameArgs = ["-C", repoRoot, "diff", "--name-only", `${raw}^`, raw];
    }

    const listed = git(nameArgs);
    if (listed === null) {
        await session.log(`porthole: git could not resolve '${raw}'. Check the commit or range exists.`);
        return;
    }

    let changed = listed.split(/\r?\n/).filter(Boolean);
    if (changed.length === 0) {
        await session.log(`porthole: no changes found for ${description}.`);
        return;
    }

    const MAX_FILES = 10;
    let truncated = false;
    if (changed.length > MAX_FILES) {
        truncated = true;
        changed = changed.slice(0, MAX_FILES);
    }

    const target = resolveEditorTarget(repoRoot);
    if (!target) {
        await session.log("porthole: no editor found on PATH.");
        return;
    }

    // git difftool cannot be used here: it blocks until the editor closes,
    // because git deletes its temp files as soon as the command returns.
    // Materialising the sides ourselves keeps the launch detached.
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir = join(portholeTempDir("porthole-diffs"), `${stamp}-${safeName(basename(repoRoot))}`);
    mkdirSync(outDir, { recursive: true });

    for (const rel of changed) {
        const fileDir = join(outDir, safeName(rel.replace(/[\\/]/g, "_")));
        mkdirSync(fileDir, { recursive: true });

        const left = writeSide(repoRoot, rel, leftRef, fileDir, "BEFORE") ??
            emptyPlaceholder(fileDir, "BEFORE", rel);
        const right = writeSide(repoRoot, rel, rightRef, fileDir, "AFTER") ??
            emptyPlaceholder(fileDir, "AFTER", rel);

        launchEditor(session, target.command, ["--reuse-window", "--diff", left, right]);
    }

    const where = target.connected ? ` in the connected ${target.ideName} window` : "";
    await session.log(
        `porthole: opened ${changed.length} diff(s) for ${description}${where}.\n` +
            changed.map((c) => `  ${c}`).join("\n") +
            (truncated ? `\n  (capped at ${MAX_FILES} files)` : ""),
    );
}

// ---------------------------------------------------------------------------
// /goto, /annotate, /annotate-clear
// ---------------------------------------------------------------------------

async function handleGoto(session, ctx) {
    const raw = (ctx.args || "").trim();
    if (!raw) {
        await session.log(
            "porthole: usage - /goto <file>[:line[:column]], /goto <file>:<start>-<end>, or /goto <symbolName>",
        );
        return;
    }
    await session.log(await goto(session, raw));
}

async function handleAnnotate(session, ctx) {
    const raw = (ctx.args || "").trim();
    if (!raw) {
        await session.log("porthole: usage - /annotate <file>:<start>[-<end>] [message]");
        return;
    }

    // Everything up to the first space is the location; the rest is the note.
    const split = raw.indexOf(" ");
    const locator = split === -1 ? raw : raw.slice(0, split);
    const message = split === -1 ? "" : raw.slice(split + 1).trim();
    const cwd = await resolveSessionCwd(session, { ctx });

    const target = parseTarget(locator, cwd);
    if (!target || target.kind === "symbol") {
        await session.log(await goto(session, locator, message, cwd));
        return;
    }

    const file = resolveFile(target.file, cwd);
    if (!file) {
        await session.log(`porthole: file not found - ${target.file}`);
        return;
    }

    await session.log(
        await annotate(
            {
                title: message || undefined,
                annotations: [
                    {
                        file,
                        startLine: target.startLine,
                        endLine: target.endLine || target.startLine,
                        message,
                    },
                ],
            },
            cwd,
            session,
        ),
    );
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Refreshes presence on every command.
 *
 * `ctx.sessionId` is exact and only exists here, so this is where a session id
 * that was unknown at load finally gets filled in.
 */
const withPresence = (handler) => (ctx) => {
    endpoint.touch(session, ctx);
    return handler(ctx);
};

const session = await joinSession({
    commands: [
        {
            name: "cops",
            description:
                "Open this worktree + session in its own VS Code workspace. Reuses only this session's window. Args: dry-run, no-plan",
            handler: withPresence((ctx) => handleOpenSession(session, ctx)),
        },
        {
            name: "open-session",
            description:
                "Open this worktree + session in its own VS Code workspace. Reuses only this session's window. Args: dry-run, no-plan",
            handler: withPresence((ctx) => handleOpenSession(session, ctx)),
        },
        {
            name: "vsdiff",
            description:
                "Open diffs in VS Code: no args = uncommitted, or a commit, a range, 'staged', or two file paths",
            handler: withPresence((ctx) => handleVsDiff(session, ctx)),
        },
        {
            name: "goto",
            description:
                "Open a file in VS Code: /goto <file>[:line[:col]], <file>:<start>-<end> to highlight a range, or a symbol name",
            handler: withPresence((ctx) => handleGoto(session, ctx)),
        },
        {
            name: "annotate",
            description:
                "Annotate code in VS Code: /annotate <file>:<start>[-<end>] [message], or a symbol name",
            handler: withPresence((ctx) => handleAnnotate(session, ctx)),
        },
        {
            name: "annotate-clear",
            description: "Remove every porthole annotation from VS Code",
            handler: withPresence(async () => session.log(await clearAnnotations(session))),
        },
        {
            name: "porthole",
            description:
                "porthole: /porthole help, /porthole example (see it on your own code), /porthole tours (the library), /porthole (diagnose)",
            handler: withPresence(async (ctx) => {
                switch (subcommand(ctx.args)) {
                    case "help":
                        return session.log(help());
                    case "example":
                        return session.log(await example(session));
                    case "tours":
                        return session.log(await tours({}, session));
                    case "unknown":
                        return session.log(unknownSubcommand(ctx.args));
                    // Bare /porthole stays the doctor, so muscle memory survives.
                    default:
                        return doctor(session, ctx);
                }
            }),
        },
        {
            name: "problems",
            description:
                "Show the errors and warnings VS Code is currently reporting: /problems [open|workspace]",
            handler: withPresence(async (ctx) =>
                session.log(
                    await problems({ scope: (ctx.args || "").trim() || "open" }, session),
                ),
            ),
        },
        {
            name: "tour-exit",
            description: "Stop walking the active tour. It stays in the library",
            handler: withPresence(async () => session.log(await exitTour(session))),
        },
        {
            name: "reviews",
            description:
                "Saved review findings: /reviews (list), /reviews load <name>. Named 'reviews' because /review is built in",
            handler: withPresence(async (ctx) => {
                const [action, ...rest] = (ctx.args || "").trim().split(/\s+/).filter(Boolean);
                if (!action) return session.log(await review({ action: "list" }, () => session));
                if (action === "load") {
                    return session.log(
                        await review({ action: "load", slug: rest[0] }, () => session),
                    );
                }
                if (action === "save") {
                    return session.log(
                        await review({ action: "save", title: rest.join(" ") }, () => session),
                    );
                }
                return session.log("porthole: usage - /reviews, /reviews load <name>, /reviews save <title>");
            }),
        },
    ],
    tools: [
        ...portholeTools(() => session),
        ...openSessionTools(() => session),
        ...problemTools(() => session),
        ...changeTools(() => session),
        ...tourTools(() => session),
        ...reviewTools(() => session),
        ...previewTools(() => session),
    ],
});

// ---------------------------------------------------------------------------
// The reverse channel
// ---------------------------------------------------------------------------

// Publishing presence is what makes this session addressable from VS Code, and
// the listener is what makes "Send to Copilot" arrive. Both start at load
// rather than on first command, because the endpoint id - unlike the session
// id - is known immediately.
endpoint.start(session, { version: pluginVersion() });
watchSessionCwd(session, (cwd) => endpoint.touch(session, null, { cwd }));
outbox.start(session);

// The plugin extension itself loads once per Copilot session, so this is a
// startup notice without injecting model context or requiring a separate hook.
// It runs in the background, uses a daily disk cache, and treats every network
// failure as silence.
void notifyIfUpdateAvailable(session, pluginVersion()).catch(() => {});
