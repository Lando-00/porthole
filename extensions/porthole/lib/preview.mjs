import { resolve } from "node:path";

import { callCompanion, explain } from "./companion.mjs";
import { resolveSessionCwd } from "./cwd.mjs";
import { bindToolSubset, loadManifest } from "./manifest.mjs";
import { companionOptions } from "./target.mjs";
import { withDeliveryNotes } from "./delivery-notes.mjs";

const MAX_WAIT_MS = 30 * 60 * 1000;

function normaliseChanges(changes, cwd) {
    if (!Array.isArray(changes)) return [];
    return changes.map((change) => {
        const file = String(change?.file || "").trim();
        return {
            file: file ? resolve(cwd, file) : null,
            content: typeof change?.content === "string" ? change.content : null,
        };
    });
}

export async function previewChanges(args, sessionSource, ctx = null) {
    const cwd = await resolveSessionCwd(sessionSource, { ctx });
    const changes = normaliseChanges(args?.changes, cwd);
    if (changes.length === 0) return "porthole: no proposed changes were supplied.";
    if (changes.some((change) => !change.file || change.content === null)) {
        return "porthole: every proposed change needs a file and its complete new content.";
    }

    const result = await callCompanion(
        "preview",
        { title: args?.title || "Proposed changes", changes },
        {
            ...companionOptions(cwd, sessionSource, { ctx }),
            timeoutMs: MAX_WAIT_MS,
        },
    );
    if (!result.ok) return withDeliveryNotes(result, `porthole: ${explain(result)}`);
    if (result.cancelled || result.applied === false) {
        return withDeliveryNotes(result, "porthole: the user cancelled the proposed changes; no project files were changed.");
    }
    return withDeliveryNotes(result,
        `porthole: applied ${result.files.length} reviewed file change` +
        `${result.files.length === 1 ? "" : "s"} from VS Code.\n` +
        result.files.map((file) => `  ${file}`).join("\n")
    );
}

export function toolHandlers(getSession) {
    return {
        porthole_preview_changes: (args, invocation) =>
            previewChanges(args, getSession, invocation ?? null),
    };
}

export function tools(getSession) {
    return bindToolSubset(loadManifest(), toolHandlers(getSession));
}
