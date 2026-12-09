// Validates the plugin without installing it.
//
// Everything here is a mistake that has actually shipped: a manifest version
// that drifted from the marketplace, a skill missing its frontmatter, a syntax
// error in a file no test imports. Run with `node tests/validate.mjs`.

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import {
    READ_ONLY_TOOLS,
    bindCommands,
    bindTools,
    loadManifest,
    mergeHandlerMaps,
    readManifestSource,
    validateManifest,
} from "../extensions/porthole/lib/manifest.mjs";
import { toolHandlers as annotateToolHandlers } from "../extensions/porthole/lib/annotate.mjs";
import { toolHandlers as openSessionToolHandlers } from "../extensions/porthole/lib/opensession.mjs";
import { toolHandlers as problemToolHandlers } from "../extensions/porthole/lib/problems.mjs";
import { toolHandlers as changeToolHandlers } from "../extensions/porthole/lib/changes.mjs";
import { toolHandlers as tourToolHandlers } from "../extensions/porthole/lib/tour.mjs";
import { toolHandlers as reviewToolHandlers } from "../extensions/porthole/lib/reviews.mjs";
import { toolHandlers as previewToolHandlers } from "../extensions/porthole/lib/preview.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const failures = [];
const checks = [];

function check(name, fn) {
    try {
        const detail = fn();
        checks.push(`ok   ${name}${detail ? ` (${detail})` : ""}`);
    } catch (err) {
        checks.push(`FAIL ${name}: ${err.message}`);
        failures.push(name);
    }
}

function readJson(relPath) {
    const file = join(ROOT, relPath);
    if (!existsSync(file)) throw new Error(`${relPath} is missing`);
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
        throw new Error(`${relPath} is not valid JSON: ${err.message}`);
    }
}

/** Every .mjs and .js outside node_modules, so nothing escapes the syntax check. */
function sourceFiles(dir = ROOT, found = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) sourceFiles(full, found);
        else if (/\.(mjs|js)$/.test(entry.name)) found.push(full);
    }
    return found;
}

// ---------------------------------------------------------------------------

check("every .mjs/.js parses", () => {
    const files = sourceFiles();
    const broken = [];
    for (const file of files) {
        try {
            execFileSync(process.execPath, ["--check", file], { stdio: "ignore" });
        } catch {
            broken.push(relative(ROOT, file));
        }
    }
    if (broken.length) throw new Error(`syntax errors in ${broken.join(", ")}`);
    return `${files.length} files`;
});

check("plugin.json is valid", () => {
    const manifest = readJson("plugin.json");
    for (const field of ["name", "version", "description", "license"]) {
        if (!manifest[field]) throw new Error(`missing '${field}'`);
    }
    if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) {
        throw new Error(`version '${manifest.version}' is not semver`);
    }
    return `v${manifest.version}`;
});

check("marketplace.json matches plugin.json", () => {
    const manifest = readJson("plugin.json");
    const marketplace = readJson(".github/plugin/marketplace.json");
    const entry = (marketplace.plugins || []).find((p) => p.name === manifest.name);
    if (!entry) throw new Error(`no '${manifest.name}' entry in the marketplace`);
    if (entry.version !== manifest.version) {
        throw new Error(
            `marketplace says ${entry.version}, plugin.json says ${manifest.version}`,
        );
    }
    return entry.version;
});

check("the companion manifest is valid", () => {
    const pkg = readJson("vscode-extension/package.json");
    for (const field of ["name", "publisher", "version", "main", "engines"]) {
        if (!pkg[field]) throw new Error(`missing '${field}'`);
    }
    if (!existsSync(join(ROOT, "vscode-extension", pkg.main))) {
        throw new Error(`main '${pkg.main}' does not exist`);
    }
    // onUri alone was unreliable; both events are required.
    const events = pkg.activationEvents || [];
    for (const required of ["onUri", "onStartupFinished"]) {
        if (!events.includes(required)) throw new Error(`activationEvents needs '${required}'`);
    }
    if (!/@vscode\/vsce@\d+\.\d+\.\d+\s+package/.test(pkg.scripts?.package || "")) {
        throw new Error("companion packaging must pin an exact @vscode/vsce version");
    }
    return `v${pkg.version}`;
});

check("CI and release workflows enforce the complete suite", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const release = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    const fullSuite = "node --test tests/*.test.mjs tests/*.test.cjs";

    if (!ci.includes("windows-latest") || !ci.includes("ubuntu-latest")) {
        throw new Error("CI must test both Windows and Linux");
    }
    if (!ci.includes(fullSuite)) throw new Error("CI does not run the full Node test suite");
    if (!release.includes(fullSuite)) {
        throw new Error("release tags do not run the full Node test suite");
    }
    const testAt = release.indexOf(fullSuite);
    const publishAt = release.indexOf("softprops/action-gh-release");
    if (testAt === -1 || publishAt === -1 || testAt > publishAt) {
        throw new Error("release publication is not gated by the full test suite");
    }
    if (!/package:\s*\n\s+needs:\s+test/m.test(ci)) {
        throw new Error("companion packaging must wait for the test matrix");
    }
    return "Windows + Linux, package and release gated";
});

check("contributed command ids are all implemented", () => {
    const pkg = readJson("vscode-extension/package.json");
    const declared = (pkg.contributes?.commands || []).map((c) => c.command);
    const sources = sourceFiles(join(ROOT, "vscode-extension"))
        .map((f) => readFileSync(f, "utf8"))
        .join("\n");
    const missing = declared.filter((id) => !sources.includes(`"${id}"`));
    if (missing.length) throw new Error(`declared but never registered: ${missing.join(", ")}`);
    return `${declared.length} commands`;
});

check("every skill has frontmatter", () => {
    const skillsDir = join(ROOT, "skills");
    if (!existsSync(skillsDir)) return "no skills";
    const names = readdirSync(skillsDir).filter((n) =>
        statSync(join(skillsDir, n)).isDirectory(),
    );
    for (const name of names) {
        const file = join(skillsDir, name, "SKILL.md");
        if (!existsSync(file)) throw new Error(`${name} has no SKILL.md`);
        const text = readFileSync(file, "utf8");
        if (!text.startsWith("---")) throw new Error(`${name}/SKILL.md has no frontmatter`);
        const end = text.indexOf("\n---", 3);
        if (end === -1) throw new Error(`${name}/SKILL.md frontmatter is not closed`);
        const front = text.slice(3, end);
        for (const key of ["name", "description"]) {
            if (!new RegExp(`^${key}:`, "m").test(front)) {
                throw new Error(`${name}/SKILL.md frontmatter has no '${key}'`);
            }
        }
    }
    return `${names.length} skills`;
});

/** name, frontmatter and body for every skill, since five checks want them. */
function skills() {
    const skillsDir = join(ROOT, "skills");
    if (!existsSync(skillsDir)) return [];
    return readdirSync(skillsDir)
        .filter((n) => statSync(join(skillsDir, n)).isDirectory())
        .map((dir) => {
            const text = readFileSync(join(skillsDir, dir, "SKILL.md"), "utf8");
            const end = text.indexOf("\n---", 3);
            return { dir, front: text.slice(3, end), body: text.slice(end + 4) };
        });
}

// A skill whose `name` does not match its directory loads under the name and is
// looked for under the directory, which reads as "the command silently does not
// exist" - the same shape of bug as the publisher-case mismatch in onboarding.
check("every skill's name matches its directory", () => {
    const wrong = [];
    for (const skill of skills()) {
        const declared = /^name:\s*(\S+)/m.exec(skill.front)?.[1];
        if (declared !== skill.dir) wrong.push(`${skill.dir} declares '${declared}'`);
    }
    if (wrong.length) throw new Error(wrong.join("; "));
    return `${skills().length} skills`;
});

function extractTopLevelObjectKeys(source, anchorPattern) {
    const match = anchorPattern.exec(source);
    if (!match) throw new Error("could not locate commandHandlers object literal in extension.mjs");
    let i = match.index + match[0].length;
    const len = source.length;
    const keys = [];
    const seen = new Set();
    let depth = 1;
    let expectKey = true;
    let prevSignificant = "{";

    const skipComment = () => {
        if (source[i] === "/" && source[i + 1] === "/") {
            i += 2;
            while (i < len && source[i] !== "\n") i += 1;
            return true;
        }
        if (source[i] === "/" && source[i + 1] === "*") {
            i += 2;
            while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
            i += 2;
            return true;
        }
        return false;
    };

    const skipWhitespaceAndComments = () => {
        while (i < len) {
            if (/\s/.test(source[i])) i += 1;
            else if (!skipComment()) break;
        }
    };

    const readString = (quote) => {
        let out = "";
        i += 1;
        while (i < len) {
            const ch = source[i];
            if (ch === "\\") {
                out += source[i + 1] ?? "";
                i += 2;
                continue;
            }
            i += 1;
            if (ch === quote) return out;
            out += ch;
        }
        throw new Error("unterminated string literal in commandHandlers");
    };

    const skipRegex = () => {
        let inClass = false;
        i += 1;
        while (i < len) {
            const ch = source[i++];
            if (ch === "\\") {
                i += 1;
            } else if (ch === "[") {
                inClass = true;
            } else if (ch === "]") {
                inClass = false;
            } else if (ch === "/" && !inClass) {
                while (i < len && /[a-z]/i.test(source[i])) i += 1;
                return;
            }
        }
    };

    const skipTemplate = () => {
        i += 1;
        while (i < len) {
            const ch = source[i];
            if (ch === "\\") {
                i += 2;
            } else if (ch === "`") {
                i += 1;
                return;
            } else if (ch === "$" && source[i + 1] === "{") {
                i += 2;
                skipBalancedBraces();
            } else {
                i += 1;
            }
        }
    };

    const skipBalancedBraces = () => {
        let braceDepth = 1;
        while (i < len && braceDepth > 0) {
            if (skipComment()) continue;
            const ch = source[i];
            if (ch === "'" || ch === '"') readString(ch);
            else if (ch === "`") skipTemplate();
            else if (ch === "{") {
                braceDepth += 1;
                i += 1;
            } else if (ch === "}") {
                braceDepth -= 1;
                i += 1;
            } else {
                i += 1;
            }
        }
    };

    while (i < len && depth > 0) {
        skipWhitespaceAndComments();
        if (i >= len) break;

        if (depth === 1 && expectKey) {
            if (source[i] === "}") {
                depth = 0;
                break;
            }
            let key;
            if (source[i] === '"' || source[i] === "'") {
                key = readString(source[i]);
            } else {
                const start = i;
                while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
                key = source.slice(start, i);
            }
            if (!key) throw new Error(`unexpected token in commandHandlers at offset ${i}`);
            skipWhitespaceAndComments();
            if (source[i] !== ":" && source[i] !== "(") {
                throw new Error(`expected ':' after commandHandlers key '${key}'`);
            }
            if (seen.has(key)) {
                throw new Error(`duplicate command handler '${key}' in extension.mjs`);
            }
            seen.add(key);
            keys.push(key);
            expectKey = false;
            prevSignificant = source[i];
            if (source[i] === ":") i += 1;
            continue;
        }

        const ch = source[i];
        if (ch === "'" || ch === '"') {
            readString(ch);
            prevSignificant = ch;
        } else if (ch === "`") {
            skipTemplate();
            prevSignificant = ch;
        } else if (ch === "/" && "(=:,[!&|?{;".includes(prevSignificant)) {
            skipRegex();
            prevSignificant = "/";
        } else if (ch === "{" || ch === "(" || ch === "[") {
            depth += 1;
            prevSignificant = ch;
            i += 1;
        } else if (ch === "}" || ch === ")" || ch === "]") {
            depth -= 1;
            prevSignificant = ch;
            i += 1;
        } else if (ch === "," && depth === 1) {
            expectKey = true;
            prevSignificant = ch;
            i += 1;
        } else {
            prevSignificant = ch;
            i += 1;
        }
    }

    if (depth !== 0) throw new Error("unterminated commandHandlers object literal in extension.mjs");
    return keys;
}

check("dormant extension.json manifest is valid", () => {
    const { rawBytes, manifest } = readManifestSource();
    validateManifest(manifest, { rawBytes });
    if (manifest.commands.length !== 10) {
        throw new Error(`expected 10 commands in extension.json, got ${manifest.commands.length}`);
    }
    if (manifest.tools.length !== 17) {
        throw new Error(`expected 17 tools in extension.json, got ${manifest.tools.length}`);
    }
    const idempotentCount = manifest.tools.filter((t) => t.idempotent === true).length;
    if (idempotentCount !== READ_ONLY_TOOLS.size) {
        throw new Error(
            `expected ${READ_ONLY_TOOLS.size} read-only idempotent tools, got ${idempotentCount}`,
        );
    }
    return `${manifest.commands.length} commands, ${manifest.tools.length} tools, ${rawBytes} bytes`;
});

check("extension.json tools match all 7 tool modules bidirectionally", () => {
    const manifest = loadManifest();
    const getSession = () => null;
    const merged = mergeHandlerMaps([
        annotateToolHandlers(getSession),
        openSessionToolHandlers(getSession),
        problemToolHandlers(getSession),
        changeToolHandlers(getSession),
        tourToolHandlers(getSession),
        reviewToolHandlers(getSession),
        previewToolHandlers(getSession),
    ]);
    const bound = bindTools(manifest, merged);
    return `${bound.length} tools bound with zero drift`;
});

check("extension.json commands match extension.mjs commandHandlers bidirectionally", () => {
    const manifest = loadManifest();
    const ext = readFileSync(join(ROOT, "extensions/porthole/extension.mjs"), "utf8");
    if (!ext.includes("bindCommands(")) {
        throw new Error("extension.mjs must bind commands through bindCommands(");
    }
    if (!ext.includes("bindTools(")) {
        throw new Error("extension.mjs must bind tools through bindTools(");
    }
    const keys = extractTopLevelObjectKeys(ext, /\bconst\s+commandHandlers\s*=\s*\{/);
    const handlerMap = Object.fromEntries(keys.map((name) => [name, () => {}]));
    const bound = bindCommands(manifest, handlerMap);
    return `${bound.length} commands bound with zero drift`;
});

check("no skill name collides with a porthole command", () => {
    const manifest = loadManifest();
    const commands = new Set(manifest.commands.map((c) => c.name));
    if (commands.size === 0) throw new Error("found no extension commands to check against");
    const clashes = skills()
        .map((s) => s.dir)
        .filter((name) => commands.has(name));
    if (clashes.length) {
        throw new Error(`skill name(s) already used as porthole commands: ${clashes.join(", ")}`);
    }
    return `${commands.size} commands checked`;
});

// The walkthrough skill is the only thing that may authorise opening a window.
// Losing `disable-model-invocation` would let the model load it - and with it
// the instruction to pass openIfClosed - which is invisible from the outside.
check("the walkthrough skill keeps both invocation flags", () => {
    const skill = skills().find((s) => s.dir === "walkthrough");
    if (!skill) throw new Error("skills/walkthrough is missing");
    if (!/^user-invocable:\s*true\s*$/m.test(skill.front)) {
        throw new Error("walkthrough must set user-invocable: true, or /walkthrough disappears");
    }
    if (!/^disable-model-invocation:\s*true\s*$/m.test(skill.front)) {
        throw new Error(
            "walkthrough must set disable-model-invocation: true, or the model can load it " +
                "itself and open windows uninvited",
        );
    }
    if (!skill.body.includes("porthole_tour")) {
        throw new Error("walkthrough must name the tool it drives");
    }
    if (!skill.body.includes("openIfClosed")) {
        throw new Error("walkthrough must tell the model to pass openIfClosed");
    }
    return "both flags set";
});

// The skill teaches craft; the schema owns the parameters. Restating them here
// means two sources of truth, and the copy in prose is the one that rots.
//
// Only distinctive identifiers are listed. `activate` and `replace` are also
// ordinary English words, and banning those bans the sentences with them.
check("skills do not restate the tour schema", () => {
    const owned = ["startLine", "endLine", "tourId", "stepTitle", "includeSteps", "severity"];
    const offenders = [];
    for (const skill of skills()) {
        const found = owned.filter((p) => new RegExp(`\\b${p}\\b`).test(skill.body));
        if (found.length) offenders.push(`${skill.dir}: ${found.join(", ")}`);
    }
    if (offenders.length) throw new Error(`schema parameters restated - ${offenders.join("; ")}`);
    return `${owned.length} parameters`;
});

// Opening a window must stay opt-in. Without the `!== true` gate a tour the
// model decided to build on its own could take over the user's screen, which is
// exactly what porthole_open_session's own description forbids.
check("opening a window is gated behind an explicit opt-in", () => {
    const ensure = readFileSync(join(ROOT, "extensions/porthole/lib/ensure.mjs"), "utf8");
    if (!/options\.openIfClosed\s*!==\s*true/.test(ensure)) {
        throw new Error("ensure.mjs must refuse anything but a literal true openIfClosed");
    }
    const gateAt = ensure.indexOf("openIfClosed !== true");
    const callAt = ensure.indexOf("openSession(");
    if (callAt === -1) throw new Error("ensure.mjs no longer calls openSession");
    if (gateAt === -1 || gateAt > callAt) {
        throw new Error("the openIfClosed gate must come before openSession is called");
    }
    for (const [name, param] of [
        ["tour.mjs", "openIfClosed"],
        ["reviews.mjs", "openIfClosed"],
    ]) {
        const text = readFileSync(join(ROOT, "extensions/porthole/lib", name), "utf8");
        if (!text.includes(`${param} === true`)) {
            throw new Error(`${name} must pass openIfClosed only when it is literally true`);
        }
    }
    return "gate in place";
});

check("/cops stays deterministic and session-safe", () => {
    const extension = readFileSync(join(ROOT, "extensions/porthole/extension.mjs"), "utf8");
    const start = extension.indexOf("async function handleOpenSession");
    const end = extension.indexOf("// /vsdiff", start);
    if (start === -1 || end === -1) throw new Error("could not find handleOpenSession");
    const handler = extension.slice(start, end);
    if (handler.includes("session.send(")) {
        throw new Error("/cops must not hand arguments to the model");
    }
    if (!handler.includes("openSession(session, ctx, args)")) {
        throw new Error("/cops must execute the deterministic open-session path");
    }

    const open = readFileSync(join(ROOT, "extensions/porthole/lib/opensession.mjs"), "utf8");
    if (!open.includes('mode = "auto"')) {
        throw new Error("the default window policy must remain auto");
    }
    if (!open.includes('["--new-window", workspaceFile')) {
        throw new Error("new session workspaces must carry the hard --new-window flag");
    }
    return "auto policy, no model handoff";
});

check("session selectors share the ownership policy", () => {
    for (const name of ["companion.mjs", "opensession.mjs", "ensure.mjs"]) {
        const source = readFileSync(join(ROOT, "extensions/porthole/lib", name), "utf8");
        if (!source.includes('from "./ownership.mjs"') || !source.includes("classifyOwnership")) {
            throw new Error(`${name} must use the shared session ownership classifier`);
        }
    }
    const presence = readFileSync(join(ROOT, "vscode-extension/src/presence.js"), "utf8");
    if (!presence.includes('require("./session").findWorkspaceSession')) {
        throw new Error("presence must not bind a window from an unrelated live-session lock");
    }
    return "shared policy; refusal and adoption behavior covered by routing tests";
});

check("a session may own several windows, and the oldest answers", () => {
    // The rule this protects is ADR 0002. Getting it wrong is not a local bug:
    // chooseCompanion is what every route goes through, so re-introducing an
    // ambiguity refusal for same-session matches turns off goto, annotate,
    // tours, reviews and ping all at once for anyone with two windows open.
    const presence = readFileSync(join(ROOT, "vscode-extension/src/presence.js"), "utf8");
    if (!/startedAt:\s*STARTED_AT/.test(presence)) {
        throw new Error(
            "presence must publish a fixed startedAt - updatedAt is refreshed on every " +
                "handled request, so it cannot say which window came first",
        );
    }

    const source = readFileSync(join(ROOT, "extensions/porthole/lib/companion.mjs"), "utf8");
    if (!/\bowned\s*:/.test(source)) {
        throw new Error("the selector must expose the owned set so visual routes can broadcast");
    }

    // Cross-session protection is the part that actually prevents damage.
    if (!source.includes('reason: "session-missing"')) {
        throw new Error("a window owned by another session must still be refused");
    }
    return "primary answers, cross-session still refused";
});

check("routes with side effects are never broadcast", () => {
    const source = readFileSync(join(ROOT, "extensions/porthole/lib/companion.mjs"), "utf8");
    const start = source.indexOf("const BROADCAST_ROUTES");
    const end = source.indexOf("]);", start);
    if (start === -1 || end === -1) throw new Error("could not find BROADCAST_ROUTES");
    const listed = source.slice(start, end);

    // Two Apply prompts for one preview, or two workspace edits for one
    // workspace-add, is either destructive or nonsense.
    for (const route of [
        "tour",
        "tour-activate",
        "tour-exit",
        "preview",
        "workspace-add",
        "tour-delete",
        "tour-import",
        "review-import",
        "review-save",
        "tour-list",
        "review-list",
        "diagnostics",
    ]) {
        if (new RegExp(`"${route}"`).test(listed)) {
            throw new Error(`'${route}' must go to the primary window only, never broadcast`);
        }
    }
    return "non-Tour visual broadcasts only";
});

check("the example config is accepted by the loader", () => {
    readJson("porthole.example.json");
    return "parses";
});

// --- protocol drift ---------------------------------------------------------
//
// The two halves ship separately and share nothing but the filesystem
// contract in docs/PROTOCOL.md. These checks catch the drift that a runtime
// test would only find once someone hit the route.

/** The route names the companion's dispatcher accepts. */
function companionRoutes() {
    const source = readFileSync(
        join(ROOT, "vscode-extension/src/capabilities.js"),
        "utf8",
    );
    const match = source.match(/const ROUTES = \[([^\]]*)\]/);
    if (!match) throw new Error("could not find the ROUTES capability set");
    return new Set([...match[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]));
}

/** The route names the CLI actually calls. */
function cliRoutes() {
    const found = new Set();
    for (const file of sourceFiles(join(ROOT, "extensions"))) {
        const source = readFileSync(file, "utf8");
        for (const m of source.matchAll(/callCompanion\(\s*"([\w-]+)"/g)) found.add(m[1]);
    }
    return found;
}

check("every route the CLI calls exists in the companion", () => {
    const known = companionRoutes();
    const called = cliRoutes();
    const missing = [...called].filter((r) => !known.has(r));
    if (missing.length) {
        throw new Error(`the companion has no route for: ${missing.join(", ")}`);
    }
    return `${called.size} called / ${known.size} known`;
});

check("docs/PROTOCOL.md documents every companion route", () => {
    const spec = readFileSync(join(ROOT, "docs/PROTOCOL.md"), "utf8");
    const undocumented = [...companionRoutes()].filter(
        (route) => route && !spec.includes(`\`${route}\``),
    );
    if (undocumented.length) {
        throw new Error(`missing from the protocol spec: ${undocumented.join(", ")}`);
    }
    return "in sync";
});

check("both halves agree on the transport directories", () => {
    // Divergence here is invisible at runtime: each side would happily use its
    // own directory and simply never see the other.
    const files = {
        companion: "vscode-extension/src/transport.js",
        cli: "extensions/porthole/lib/companion.mjs",
    };
    for (const [half, relPath] of Object.entries(files)) {
        const source = readFileSync(join(ROOT, relPath), "utf8");
        for (const segment of ["porthole", "req", "ack"]) {
            if (!source.includes(`"${segment}"`)) {
                throw new Error(`${half} (${relPath}) does not use the '${segment}' directory`);
            }
        }
    }
    return "req/ack agree";
});

check("the /cops workspace file is written somewhere trustable", () => {
    // VS Code trusts "folders, their subfolders, and workspace files", so a
    // workspace file inside the session folder inherits that folder's trust.
    // One in the temp directory has to be trusted on its own, every session,
    // and an untrusted workspace silently activates no extensions at all - so
    // the companion never starts and nothing says why.
    const source = readFileSync(
        join(ROOT, "extensions/porthole/lib/opensession.mjs"),
        "utf8",
    );
    if (!/const outDir = sessionFolder \|\| portholeTempDir/.test(source)) {
        throw new Error("opensession.mjs no longer prefers the session folder for the workspace file");
    }
    return "session folder, falling back to temp";
});

check("the getting-started walkthrough is intact", () => {
    // Every one of these fails silently. A missing media file renders an empty
    // step, a completion event naming a context key nobody sets leaves the step
    // ticked-off-never, and a wrong walkthrough id makes the command that opens
    // it a no-op - all in the one feature whose entire job is a good first
    // impression.
    const dir = join(ROOT, "vscode-extension");
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const walkthroughs = manifest.contributes?.walkthroughs || [];
    if (walkthroughs.length === 0) throw new Error("no walkthrough is contributed");

    const walkthrough = walkthroughs[0];
    const expectedId = `${manifest.publisher}.${manifest.name}#${walkthrough.id}`;
    const onboarding = readFileSync(join(dir, "src/onboarding.js"), "utf8");
    // Derived from the manifest at runtime, so this asserts it is still derived
    // rather than pinning a literal that would then need updating twice.
    if (!/manifest\.publisher\}\.\$\{manifest\.name\}#\$\{walkthrough\.id\}/.test(onboarding)) {
        throw new Error(
            `onboarding.js should build the id from the manifest (expected ${expectedId})`,
        );
    }

    // Context keys the steps complete on must actually be set somewhere.
    const sources = ["src/context.js", "src/tour.js"]
        .map((f) => readFileSync(join(dir, f), "utf8"))
        .join("\n");

    for (const step of walkthrough.steps || []) {
        if (step.media?.markdown && !existsSync(join(dir, step.media.markdown))) {
            throw new Error(`step '${step.id}' points at a missing ${step.media.markdown}`);
        }
        for (const event of step.completionEvents || []) {
            const key = /^onContext:(.+)$/.exec(event)?.[1];
            if (!key) continue;
            if (!sources.includes(`"${key.replace(/^porthole\./, "")}"`) && !sources.includes(key)) {
                throw new Error(`step '${step.id}' completes on '${key}', which nothing sets`);
            }
        }
    }
    return `${walkthrough.steps.length} steps, media and context keys present`;
});

check("presence is republished after a request is handled", () => {
    // Not for self-healing - deleting a presence file that failed to answer was
    // tried and reverted, because the request path returns early when there is
    // no file, so a window that answered late could never be asked again.
    //
    // It earns its place by keeping `updatedAt` fresh on a window that is
    // actually in use. Readers sort newest-first, so a record left over from a
    // previous boot is outranked by the window doing the work, rather than
    // being picked ahead of it.
    const companion = readFileSync(join(ROOT, "vscode-extension/extension.js"), "utf8");
    const inbox = readFileSync(join(ROOT, "vscode-extension/src/inbox.js"), "utf8");
    if (!inbox.includes("writeAck(") || !companion.includes("transport.writeAck(")) {
        throw new Error("addressed and legacy URI adapters must both acknowledge handled requests");
    }
    const adapter = companion.slice(companion.indexOf("const executeRequest = createDispatcher"));
    if (!/onHandled:[\s\S]{0,500}presence\.write\(/.test(adapter.slice(0, 1200))) {
        throw new Error("extension.js no longer republishes presence after handling a request");
    }

    const cli = readFileSync(join(ROOT, "extensions/porthole/lib/companion.mjs"), "utf8");
    if (/function forget\(/.test(cli)) {
        throw new Error(
            "companion.mjs deletes a presence file again - that strands any window whose reply " +
                "is late, because callCompanion returns early when no file exists",
        );
    }
    return "republished on reply, never deleted";
});



check("EPERM is never mistaken for a dead process", () => {
    // A live process owned by another user throws EPERM, not ESRCH - routine
    // when VS Code runs elevated and the CLI does not. This has now been the
    // same bug in four different files, so the check looks at every file that
    // probes a pid, on both sides, and insists the throw is actually inspected
    // rather than merely mentioned somewhere in the file.
    const roots = ["extensions/porthole/lib", "extensions/porthole", "vscode-extension/src"];
    const checked = [];

    for (const relRoot of roots) {
        for (const name of readdirSync(join(ROOT, relRoot))) {
            if (!/\.(mjs|js)$/.test(name)) continue;
            const relPath = `${relRoot}/${name}`;
            const source = readFileSync(join(ROOT, relPath), "utf8");
            if (!source.includes("process.kill(")) continue;
            checked.push(relPath);

            // A bare `catch {` or a catch that never looks at the error around a
            // liveness probe is the bug, whatever the file says elsewhere.
            const probes = source.split("process.kill(").slice(1);
            for (const after of probes) {
                const window = after.slice(0, 260);
                if (!/catch/.test(window)) continue;
                if (!/EPERM/.test(window)) {
                    throw new Error(`${relPath} probes a pid and swallows the error without checking for EPERM`);
                }
            }
        }
    }

    if (checked.length === 0) throw new Error("found no liveness probes at all, which cannot be right");
    return `${checked.length} files probe a pid, all account for it`;
});



check("the publisher matches the hardcoded URI authority", () => {
    // The CLI fires vscode://<publisher>.<name>/<route>, lower-cased, and that
    // authority is a constant in companion.mjs. Publishing under a different
    // publisher id would produce an extension that installs perfectly and
    // answers nothing - every request would go to an authority that does not
    // exist, and time out.
    const manifest = JSON.parse(
        readFileSync(join(ROOT, "vscode-extension/package.json"), "utf8"),
    );
    const expected = `${manifest.publisher}.${manifest.name}`.toLowerCase();

    const cli = readFileSync(join(ROOT, "extensions/porthole/lib/companion.mjs"), "utf8");
    const found = /const EXTENSION_ID = "([^"]+)"/.exec(cli);
    if (!found) throw new Error("companion.mjs no longer declares EXTENSION_ID");
    if (found[1] !== expected) {
        throw new Error(
            `manifest publishes as '${expected}' but the CLI addresses '${found[1]}'`,
        );
    }
    return expected;
});

check("the extension is packaged for the Marketplace", () => {
    // Each of these is silently accepted by `vsce package` and rejected, or
    // quietly degraded, by the gallery.
    const dir = join(ROOT, "vscode-extension");
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

    if (!manifest.icon) throw new Error("no icon; the gallery shows a placeholder");
    if (!manifest.icon.endsWith(".png")) throw new Error("the icon must be a PNG; SVG is rejected");
    if (!existsSync(join(dir, manifest.icon))) throw new Error(`${manifest.icon} is missing`);
    if (!existsSync(join(dir, "LICENSE"))) {
        throw new Error("no LICENSE beside the manifest; the gallery shows 'none'");
    }
    if (!Array.isArray(manifest.categories)) throw new Error("categories must be an array");
    if (!manifest.repository?.url?.endsWith(".git")) {
        throw new Error("repository.url should end in .git for the gallery to link it");
    }
    // These two suppress the very checks above. Once the files exist they are
    // not just redundant, they would hide a regression.
    const script = manifest.scripts?.package || "";
    if (/--skip-license|--allow-missing-repository/.test(script)) {
        throw new Error("the package script still suppresses Marketplace warnings");
    }
    return `${manifest.icon}, LICENSE, ${manifest.categories.length} categories`;
});

check("the tour storage path matches the spec", () => {
    // The spec is what both halves are written against, and a tour written to a
    // path the spec does not describe is a tour the CLI will never find.
    const spec = readFileSync(join(ROOT, "docs/PROTOCOL.md"), "utf8");
    if (!spec.includes("<sessionDir>/porthole/tours/<tourId>.json")) {
        throw new Error("docs/PROTOCOL.md no longer documents where tours are stored");
    }

    const store = readFileSync(join(ROOT, "vscode-extension/src/tourstore.js"), "utf8");
    if (!/join\(sessionDir,\s*"porthole",\s*"tours"\)/.test(store)) {
        throw new Error("tourstore.js does not write to <sessionDir>/porthole/tours");
    }
    return "sessionDir/porthole/tours";
});

check("a tour id means the same thing everywhere", () => {
    // The id is the registry key, the filename and the diagnostic layer name.
    // Three different notions of what is allowed would mean a tour that can be
    // created but never saved, or saved but never deleted.
    const sources = {
        "tour.js": "vscode-extension/src/tour.js",
        "tourstore.js": "vscode-extension/src/tourstore.js",
    };
    for (const [name, relPath] of Object.entries(sources)) {
        const source = readFileSync(join(ROOT, relPath), "utf8");
        if (!source.includes("[\\w-]{1,64}") && !source.includes("normaliseSlug")) {
            throw new Error(`${name} does not use the shared tour id rule`);
        }
    }

    const spec = readFileSync(join(ROOT, "docs/PROTOCOL.md"), "utf8");
    if (!spec.includes("^[\\w-]{1,64}$")) {
        throw new Error("docs/PROTOCOL.md does not state the tour id rule");
    }
    return "[\\w-]{1,64} everywhere";
});

check("Tour publication and progress use separate documented records", () => {
    // The actual anchor/round-trip behavior is exercised with real modules.
    // Checking for `s.anchor || anchorFor(...)` used to bless the very fallback
    // that laundered new Tour evidence on later autosaves.
    const store = readFileSync(join(ROOT, "vscode-extension/src/tourstore.js"), "utf8");
    if (!store.includes("tour-progress")) {
        throw new Error("Tour progress must have a separate storage path");
    }
    const protocol = readFileSync(join(ROOT, "docs/PROTOCOL.md"), "utf8");
    if (!protocol.includes("tour-progress") || !protocol.includes("publicationId")) {
        throw new Error("the progress/publication contract must be documented");
    }
    return "publication separate from progress; integrity covered by runtime tests";
});

check("a missing file does not delete the step", () => {
    // Absence is usually temporary - another branch, an uninitialised submodule
    // - but dropping the step is permanent, because the next autosave writes
    // the shortened tour back over the original.
    const store = readFileSync(join(ROOT, "vscode-extension/src/tourstore.js"), "utf8");
    const fn = store.slice(store.indexOf("function resolveSteps("), store.indexOf("// --- routes"));
    if (/status === "missing"\s*\)\s*continue/.test(fn)) {
        throw new Error("resolveSteps() drops missing steps; the next save would lose them");
    }
    return "kept and marked";
});

check("closing a tour is not the same as deleting it", () => {
    // The distinction is the whole reason a library is safe to use: closing is
    // "I have finished with this for now". If tour-exit ever started removing
    // files, a user would lose work by tidying up.
    const source = readFileSync(join(ROOT, "vscode-extension/src/tour.js"), "utf8");
    const close = source.slice(source.indexOf("function close("), source.indexOf("function exit("));
    if (/rmSync|unlinkSync|fs\.rm/.test(close)) {
        throw new Error("tour.js close() touches the filesystem; closing must not delete");
    }
    return "close leaves the file alone";
});

check("every registered tool is documented in the README", () => {
    const manifest = loadManifest();
    const manifestNames = new Set(manifest.tools.map((t) => t.name));
    if (manifestNames.size === 0) throw new Error("no tools found in extension.json");

    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const missing = [...manifestNames].filter((name) => !readme.includes(`\`${name}\``));
    if (missing.length) {
        throw new Error(`not in the README tool table: ${missing.join(", ")}`);
    }

    const documented = new Set(
        [...readme.matchAll(/`(porthole_[a-z0-9_]+)`/g)].map((m) => m[1]),
    );
    const extra = [...documented].filter((name) => !manifestNames.has(name));
    if (extra.length) {
        throw new Error(`documented in README but absent from extension.json: ${extra.join(", ")}`);
    }

    return `${manifestNames.size} tools documented bidirectionally`;
});

// ---------------------------------------------------------------------------

console.log(checks.join("\n"));

if (failures.length) {
    console.error(`\n${failures.length} check(s) failed`);
    process.exit(1);
}
console.log("\nall checks passed");
