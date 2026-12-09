import { readFileSync } from "node:fs";

export const MAX_MANIFEST_BYTES = 262_144;

export const MANIFEST_SCHEMA_URL =
    "https://raw.githubusercontent.com/microsoft/copilot-sdk/main/nodejs/extension-manifest.schema.json";

export const TOOL_NAMESPACE = Object.freeze({
    name: "porthole",
    description:
        "Session-aware VS Code visual bridge for walkthroughs, annotations, previews, diffs, reviews, and diagnostics",
});

export const READ_ONLY_TOOLS = new Set([
    "porthole_windows",
    "porthole_problems",
    "porthole_changes",
    "porthole_tours",
    "porthole_tour_discover",
    "porthole_review_discover",
]);

const DEFAULT_MANIFEST_URL = new URL("../extension.json", import.meta.url);

const ALLOWED_TOP_LEVEL_KEYS = new Set([
    "$schema",
    "schemaVersion",
    "initialization",
    "commands",
    "tools",
    "canvases",
]);

const ALLOWED_COMMAND_KEYS = new Set(["name", "description"]);

const ALLOWED_TOOL_KEYS = new Set([
    "name",
    "description",
    "title",
    "parameters",
    "skipPermission",
    "defer",
    "exposure",
    "idempotent",
    "namespace",
    "metadata",
    "overridesBuiltInTool",
    "onlyOverridesBuiltInTool",
    "isTerminal",
]);

const manifestCache = new Map();

function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
    return typeof value === "string" && value.trim().length > 0;
}

function assertNoNulls(value, context) {
    if (value === null) throw new Error(`${context} must not be null`);
    if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) assertNoNulls(item, `${context}[${index}]`);
        return;
    }
    if (isPlainObject(value)) {
        for (const [key, item] of Object.entries(value)) assertNoNulls(item, `${context}.${key}`);
    }
}

function assertAllowedKeys(obj, allowed, context) {
    for (const key of Object.keys(obj)) {
        if (!allowed.has(key)) {
            throw new Error(`${context} contains disallowed key '${key}'`);
        }
    }
}

export function readManifestSource(manifestUrl = DEFAULT_MANIFEST_URL) {
    const raw = readFileSync(manifestUrl, "utf8");
    const rawBytes = Buffer.byteLength(raw, "utf8");
    const manifest = JSON.parse(raw);
    return { raw, rawBytes, manifest };
}

export function validateManifest(manifest, { rawBytes } = {}) {
    if (rawBytes !== undefined) {
        if (!Number.isFinite(rawBytes) || rawBytes > MAX_MANIFEST_BYTES) {
            throw new Error(
                `manifest size ${rawBytes} bytes exceeds ${MAX_MANIFEST_BYTES}-byte limit`,
            );
        }
    }

    if (!isPlainObject(manifest)) {
        throw new Error("manifest must be a plain object");
    }

    if (Object.hasOwn(manifest, "version")) {
        throw new Error("manifest must not use deprecated top-level 'version'; use 'schemaVersion'");
    }

    assertNoNulls(manifest, "manifest");
    assertAllowedKeys(manifest, ALLOWED_TOP_LEVEL_KEYS, "manifest");

    if (manifest.schemaVersion !== 1) {
        throw new Error(`manifest.schemaVersion must be 1, got ${JSON.stringify(manifest.schemaVersion)}`);
    }

    if (manifest.initialization !== "module") {
        throw new Error(
            `manifest.initialization must be "module", got ${JSON.stringify(manifest.initialization)}`,
        );
    }

    if (Object.hasOwn(manifest, "$schema") && manifest.$schema !== MANIFEST_SCHEMA_URL) {
        throw new Error(`manifest.$schema must be "${MANIFEST_SCHEMA_URL}"`);
    }

    if (Object.hasOwn(manifest, "canvases") && !Array.isArray(manifest.canvases)) {
        throw new Error("manifest.canvases must be an array");
    }

    if (!Array.isArray(manifest.commands) || manifest.commands.length === 0) {
        throw new Error("manifest.commands must be a non-empty array");
    }

    const commandNames = new Set();
    for (const [index, entry] of manifest.commands.entries()) {
        const label = `manifest.commands[${index}]`;
        if (!isPlainObject(entry)) {
            throw new Error(`${label} must be a plain object`);
        }
        assertAllowedKeys(entry, ALLOWED_COMMAND_KEYS, label);
        if (!isNonEmptyString(entry.name)) {
            throw new Error(`${label}.name must be a non-empty string`);
        }
        if (Object.hasOwn(entry, "description") && !isNonEmptyString(entry.description)) {
            throw new Error(`${label}.description must be a non-empty string`);
        }
        if (commandNames.has(entry.name)) {
            throw new Error(`duplicate command name '${entry.name}' in manifest.commands`);
        }
        commandNames.add(entry.name);
    }

    if (!Array.isArray(manifest.tools) || manifest.tools.length === 0) {
        throw new Error("manifest.tools must be a non-empty array");
    }

    const toolNames = new Set();
    for (const [index, entry] of manifest.tools.entries()) {
        const label = `manifest.tools[${index}]`;
        if (!isPlainObject(entry)) {
            throw new Error(`${label} must be a plain object`);
        }
        if (Object.hasOwn(entry, "hasHandler")) {
            throw new Error(`${label} must not include internal key 'hasHandler'`);
        }
        assertAllowedKeys(entry, ALLOWED_TOOL_KEYS, label);
        if (!isNonEmptyString(entry.name)) {
            throw new Error(`${label}.name must be a non-empty string`);
        }
        if (!isNonEmptyString(entry.description)) {
            throw new Error(`${label}.description must be a non-empty string`);
        }
        if (Object.hasOwn(entry, "parameters") && !isPlainObject(entry.parameters)) {
            throw new Error(`${label}.parameters must be a plain object`);
        }
        if (toolNames.has(entry.name)) {
            throw new Error(`duplicate tool name '${entry.name}' in manifest.tools`);
        }
        toolNames.add(entry.name);

        if (!isPlainObject(entry.namespace)) {
            throw new Error(`${label}.namespace must be a plain object`);
        }
        const nsKeys = Object.keys(entry.namespace);
        if (
            nsKeys.length !== 2 ||
            !Object.hasOwn(entry.namespace, "name") ||
            !Object.hasOwn(entry.namespace, "description")
        ) {
            throw new Error(`${label}.namespace must have exact keys 'name' and 'description'`);
        }
        if (entry.namespace.name !== TOOL_NAMESPACE.name) {
            throw new Error(
                `${label}.namespace.name must be "${TOOL_NAMESPACE.name}", got ${JSON.stringify(entry.namespace.name)}`,
            );
        }
        if (!isNonEmptyString(entry.namespace.description)) {
            throw new Error(`${label}.namespace.description must be a non-empty string`);
        }

        if (READ_ONLY_TOOLS.has(entry.name)) {
            if (entry.idempotent !== true) {
                throw new Error(`${label} ('${entry.name}') must set idempotent: true`);
            }
        } else if (Object.hasOwn(entry, "idempotent")) {
            throw new Error(`${label} ('${entry.name}') must omit idempotent`);
        }
    }

    return manifest;
}

export function loadManifest(manifestUrl = DEFAULT_MANIFEST_URL) {
    const key = String(manifestUrl);
    if (!manifestCache.has(key)) {
        const { rawBytes, manifest } = readManifestSource(manifestUrl);
        validateManifest(manifest, { rawBytes });
        manifestCache.set(key, manifest);
    }
    return structuredClone(manifestCache.get(key));
}

export function mergeHandlerMaps(maps) {
    if (!Array.isArray(maps)) {
        throw new Error("mergeHandlerMaps expects an array of handler maps");
    }
    const merged = {};
    for (const [index, map] of maps.entries()) {
        if (!isPlainObject(map)) {
            throw new Error(`handler map at index ${index} must be a plain object`);
        }
        for (const [name, fn] of Object.entries(map)) {
            if (typeof fn !== "function") {
                throw new Error(`handler '${name}' must be a function`);
            }
            if (Object.hasOwn(merged, name)) {
                throw new Error(`duplicate handler '${name}' across handler maps`);
            }
            merged[name] = fn;
        }
    }
    return merged;
}

function collectUniqueEntries(entries, kind) {
    if (!Array.isArray(entries)) {
        throw new Error(`manifest.${kind} must be an array`);
    }
    const byName = new Map();
    for (const entry of entries) {
        if (!isPlainObject(entry) || !isNonEmptyString(entry.name)) {
            throw new Error(`manifest.${kind} contains an entry without a valid name`);
        }
        if (byName.has(entry.name)) {
            throw new Error(`duplicate ${kind} name '${entry.name}' in manifest`);
        }
        byName.set(entry.name, entry);
    }
    return byName;
}

function assertValidHandlerMap(handlerMap, label) {
    if (!isPlainObject(handlerMap)) {
        throw new Error(`${label} handler map must be a plain object`);
    }
    for (const [name, fn] of Object.entries(handlerMap)) {
        if (typeof fn !== "function") {
            throw new Error(`${label} handler '${name}' must be a function`);
        }
    }
}

function bindExact(entries, kind, handlerMap, { wrap } = {}) {
    if (wrap !== undefined && typeof wrap !== "function") {
        throw new Error("wrap must be a function when provided");
    }
    const byName = collectUniqueEntries(entries, kind);
    assertValidHandlerMap(handlerMap, kind);

    const missing = [];
    for (const name of byName.keys()) {
        if (!Object.hasOwn(handlerMap, name)) missing.push(name);
    }
    if (missing.length > 0) {
        throw new Error(`missing ${kind} handler(s) for manifest entries: ${missing.join(", ")}`);
    }

    const extra = [];
    for (const name of Object.keys(handlerMap)) {
        if (!byName.has(name)) extra.push(name);
    }
    if (extra.length > 0) {
        throw new Error(`extra ${kind} handler(s) not declared in manifest: ${extra.join(", ")}`);
    }

    return entries.map((entry) => {
        const clone = structuredClone(entry);
        const fn = handlerMap[entry.name];
        return {
            ...clone,
            handler: wrap ? wrap(fn, clone) : fn,
        };
    });
}

export function createCommandHandlers(getSession, deps = {}) {
    const session = () => (typeof getSession === "function" ? getSession() : getSession);
    return {
        cops: (ctx) => deps.handleOpenSession(session(), ctx),
        "open-session": (ctx) => deps.handleOpenSession(session(), ctx),
        vsdiff: (ctx) => deps.handleVsDiff(session(), ctx),
        goto: (ctx) => deps.handleGoto(session(), ctx),
        annotate: (ctx) => deps.handleAnnotate(session(), ctx),
        "annotate-clear": async (ctx) => session().log(await deps.clearAnnotations(session(), ctx)),
        porthole: async (ctx) => {
            const s = session();
            switch (deps.subcommand(ctx.args)) {
                case "help":
                    return s.log(deps.help());
                case "example":
                    return s.log(await deps.example(s));
                case "tours":
                    return s.log(await deps.tours({}, s, ctx));
                case "unknown":
                    return s.log(deps.unknownSubcommand(ctx.args));
                default:
                    return deps.doctor(s, ctx);
            }
        },
        problems: async (ctx) => {
            const s = session();
            return s.log(
                await deps.problems({ scope: (ctx.args || "").trim() || "open" }, s, ctx),
            );
        },
        "tour-exit": async (ctx) => session().log(await deps.exitTour(session(), ctx)),
        reviews: async (ctx) => {
            const s = session();
            const [action, ...rest] = (ctx.args || "").trim().split(/\s+/).filter(Boolean);
            if (!action) return s.log(await deps.review({ action: "list" }, () => s, ctx));
            if (action === "load") {
                return s.log(
                    await deps.review({ action: "load", slug: rest[0] }, () => s, ctx),
                );
            }
            if (action === "save") {
                return s.log(
                    await deps.review({ action: "save", title: rest.join(" ") }, () => s, ctx),
                );
            }
            return s.log(
                "porthole: usage - /reviews, /reviews load <name>, /reviews save <title>",
            );
        },
    };
}

export function bindCommands(manifest, handlerMap, options = {}) {
    return bindExact(manifest?.commands, "commands", handlerMap, options);
}

export function bindTools(manifest, handlerMap, options = {}) {
    return bindExact(manifest?.tools, "tools", handlerMap, options);
}

export function bindToolSubset(manifest, handlerMap, { wrap } = {}) {
    if (wrap !== undefined && typeof wrap !== "function") {
        throw new Error("wrap must be a function when provided");
    }
    const byName = collectUniqueEntries(manifest?.tools, "tools");
    assertValidHandlerMap(handlerMap, "tools");

    const keys = Object.keys(handlerMap);
    if (keys.length === 0) {
        throw new Error("bindToolSubset requires at least one tool handler");
    }

    const unknown = keys.filter((name) => !byName.has(name));
    if (unknown.length > 0) {
        throw new Error(`unknown tool handler(s) not declared in manifest: ${unknown.join(", ")}`);
    }

    return manifest.tools
        .filter((entry) => Object.hasOwn(handlerMap, entry.name))
        .map((entry) => {
            const clone = structuredClone(entry);
            const fn = handlerMap[entry.name];
            return {
                ...clone,
                handler: wrap ? wrap(fn, clone) : fn,
            };
        });
}
