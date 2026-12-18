import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME, createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// Approvals are kept only for this session.
const actionsCache = new Set<string>();
const fileSystemCache: FileSystemEntry[] = [];

// Action is a proposed tool invocation and its relevant execution context.
export type Action = {
    toolName: string;
    input: Record<string, unknown>;
    cwd: string;
    parentToolCallId?: string;
};

type DirectoryRequest = {
    path: string;
    access: "read" | "write";
};

// FileSystemEntry is a session cache entry for file/directory access.
type FileSystemEntry = {
    path: string;
    access: "read" | "write";
    isDirectory: boolean;
};

// Decision is a permission verdict on a proposed action.
export type Decision = {
    action: "allow" | "deny" | "ask";
    reason: string;
};

// Config holds the permission rules.
type Config = {
    directories: DirectoryRule[];
    tools: ToolRule[];
    bash: BashRule[];
};

// DirectoryRule sets the permission for a directory and its descendants.
type DirectoryRule = {
    path: string;
    action: "read" | "write" | "ask";
};

// ToolRule sets the permission for a tool name.
type ToolRule = {
    name: string;
    action: "allow" | "ask";
};

// BashRule sets the permission for a shell command.
type BashRule = {
    pattern: string;
    action: "allow" | "ask";
};

// loadConfigs reads config files in priority order and merges their rules.
function loadConfigs(paths: string[]): Config {
    const config: Config = { directories: [], tools: [], bash: [] };
    for (const path of paths) {
        if (!lstatSync(path, { throwIfNoEntry: false })) {
            continue;
        }
        const loaded = parseConfig(path);
        config.directories.push(...loaded.directories);
        config.tools.push(...loaded.tools);
        config.bash.push(...loaded.bash);
    }
    return config;
}

// parseConfig reads and validates a permission config.
// The config uses jsonc, but it's not real: only comments are allowed.
function parseConfig(path: string): Config {
    const config: Config = { directories: [], tools: [], bash: [] };

    // Remove comments
    const text = readFileSync(path, "utf8").
        split("\n").
        filter((line) => !/^\s*\/\//.test(line)).
        join("\n");

    const data = JSON.parse(text);
    if (!isObject(data)) {
        throw new Error("Expected a config object");
    }

    // Directories
    if (!isObject(data.directories)) {
        throw new Error("Expected a directories object");
    }
    // Control duplicates
    const directoryPaths = new Set<string>();
    for (const [path, action] of Object.entries(data.directories)) {
        if (!["read", "write", "ask"].includes(action)) {
            throw new Error(`Unexpected action in directory rules: '${action}'`);
        }

        let expanded = path === "~" || path.startsWith("~/")
            ? homedir() + path.slice(1)
            : path;
        if (!isAbsolute(expanded)) {
            throw new Error(`Directory rule path is not absolute: '${path}'`);
        }
        expanded = expandLinks(resolve(expanded));
        if (directoryPaths.has(expanded)) {
            throw new Error(`Duplicate directory rule: '${path}'`);
        }
        directoryPaths.add(expanded);

        config.directories.push({ path: expanded, action: action });
    }

    // Tools
    if (!isObject(data.tools)) {
        throw new Error("Expected a tools object");
    }
    for (const [name, action] of Object.entries(data.tools)) {
        if (!["allow", "ask"].includes(action)) {
            throw new Error(`Unexpected action in tool rules: '${action}'`);
        }
        config.tools.push({ name, action });
    }

    // Bash
    if (!isObject(data.bash)) {
        throw new Error("Expected a bash object");
    }
    for (const [pattern, action] of Object.entries(data.bash)) {
        if (!["allow", "ask"].includes(action)) {
            throw new Error(`Unexpected action in bash rules: '${action}'`);
        }
        config.bash.push({ pattern, action });
    }

    return config;
}

// permissions is the extension's entry point. Pi calls it on load. It registers
// the allow/deny/ask gate for tool calls.
export default function permissions(pi: ExtensionAPI) {
    const configPaths = [
        // Project-level config
        join(process.cwd(), CONFIG_DIR_NAME, "agent", "my-permissions.jsonc"),
        // Global config
        join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "my-permissions.jsonc"),
    ];
    let config: Config = { directories: [], tools: [], bash: [] };
    try {
        config = loadConfigs(configPaths);
    } catch (error) {
        console.error(`my-permissions: ${error}`);
    }

    // Allow ALL
    let yolo = false;
    pi.registerCommand("yolo", {
        description: "Toggle permission bypass",
        handler: async (args, ctx) => {
            if (args.trim()) {
                ctx.ui.notify("Usage: /yolo", "warning");
                return;
            }
            yolo = !yolo;
            ctx.ui.setStatus("my-permissions-yolo", yolo ? "YOLO" : undefined);
            ctx.ui.notify(yolo
                ? "YOLO on: permission checks and bash sandbox disabled."
                : "YOLO off: permission checks and bash sandbox enabled.",
                yolo ? "warning" : "info");
        },
    });
    pi.on("session_start", (_event, ctx) => {
        yolo = false;
        actionsCache.clear();
        fileSystemCache.length = 0;
        ctx.ui.setStatus("my-permissions-yolo", undefined);
    });

    // Carry approved bash calls between user approvals and bash execution
    const authorizedBashCalls = new Map<string, DirectoryRequest[]>();

    // Custom bash with directory requests
    const bash = createBashToolDefinition(process.cwd());
    pi.registerTool({
        ...bash,
        description: bash.description + " Request access to the directories required for the command.",
        promptGuidelines: [
            ...(bash.promptGuidelines ?? []),
            "For bash, explicitly request host directories that are needed to run the command. " +
            "Request read access unless the command needs to modify files there. " +
            "Use `[]` when no extra directories are needed.",
        ],
        // Input parameters schema
        parameters: Type.Object({
            command: Type.String({ description: "Shell command to execute" }),
            timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
            directories: Type.Optional(Type.Array(
                Type.Object({
                    path: Type.String({ description: "Host directory path, absolute or relative to the working directory" }),
                    access: Type.Union(
                        [Type.Literal("read"), Type.Literal("write")],
                        { description: "Read-only or read-write access" },
                    ),
                }),
                { description: "Host directories to mount for this command. Omitted means no extra mounts." }
            )),
        }),
        async execute(id, params, signal, onUpdate, ctx) {
            if (yolo) {
                return bash.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate, ctx);
            }

            const directories = authorizedBashCalls.get(id);
            authorizedBashCalls.delete(id);
            if (!directories) {
                throw new Error("Bash call not authorized");
            }

            return bash.execute(id, {
                command: sandboxCommand(params.command, ctx.cwd, config.directories, directories),
                timeout: params.timeout,
            }, signal, onUpdate, ctx);
        },
    });

    pi.on("tool_call", async (event, ctx) => {
        // Don't check anything in yolo-mode
        if (yolo) return;

        try {
            // Check all rules
            const action = {
                toolName: event.toolName,
                input: event.input,
                cwd: ctx.cwd,
                parentToolCallId: event.parentToolCallId,
            };
            normalizeAction(action);
            const decision = await authorize(action, ctx, config);
            // Return if the call is not allowed
            if (decision.action !== "allow") {
                return { block: true, reason: decision.reason };
            }
            // Pass the authorization to the bash tool
            if (event.toolName === "bash") {
                authorizedBashCalls.set(event.toolCallId, action.input.directories as DirectoryRequest[]);
            }
        } catch (error) {
            return { block: true, reason: `Permission check failed: ${error}` };
        }
    });
}

// authorize resolves an action to a final allow/deny verdict.
export async function authorize(action: Action, ctx: ExtensionContext, config: Config): Promise<Decision> {
    const staticDecision = checkStaticRules(action, config);
    if (staticDecision.action !== "ask") {
        return staticDecision;
    }

    const allowed = await askUser(action, staticDecision, ctx);
    return {
        action: allowed ? "allow" : "deny",
        reason: allowed ? "Approved by user" : staticDecision.reason,
    };
}

// askUser requests one-time human approval if static rules didn't help.
export async function askUser(
    action: Action,
    decision: Decision,
    ctx: ExtensionContext,
): Promise<boolean> {
    if (!ctx.hasUI || ctx.signal?.aborted) {
        return false;
    }
    const args = JSON.stringify(action.input, null, 2); // pretty-print
    let details = action.cwd + "\n" + args;

    // Short description for file tools
    if (["read", "write", "edit", "ls", "find", "grep"].includes(action.toolName)) {
        details = `${action.input.path} (${action.toolName})`;
    }

    const approved = await ctx.ui.confirm(
        "Allow " + action.toolName + "?",
        decision.reason + "\n" + details,
    );
    if (!approved || ctx.signal?.aborted) {
        return false;
    }

    // Cache
    if (action.toolName === "bash") {
        // For bash add the action and all directories to cache
        actionsCache.add(cacheKey(action));
        for (const directory of (action.input.directories ?? []) as DirectoryRequest[]) {
            fileSystemCache.push({
                ...directory,
                isDirectory: true,
            });
        }
    } else if (["read", "write", "edit", "ls", "find", "grep"].includes(action.toolName)) {
        // File tools use FS cache only
        const path = action.input.path as string;
        fileSystemCache.push({
            path: path,
            access: ["write", "edit"].includes(action.toolName) ? "write" : "read",
            isDirectory: isDirectory(path),
        });
    } else {
        // Other tools (code, mcp, etc) use call + all args as a cache key
        actionsCache.add(cacheKey(action));
    }
    return true;
}

// checkStaticRules produces the combined verdict based on rules from the config.
export function checkStaticRules(action: Action, config: Config): Decision {
    if (action.toolName === "bash") {
        // Collect all reasons
        const reasons: string[] = [];
        // Check the command
        const command = checkBashRules(action, config.bash);
        if (command.action === "ask") {
            reasons.push(command.reason);
        }
        // Check each directory
        for (const directory of (action.input.directories ?? []) as DirectoryRequest[]) {
            // A temporary action for the check: replace bash with
            // read/write tool, and set one path
            const a: Action = {
                ...action,
                toolName: directory.access, // read/write
                input: { path: directory.path },
            };
            const decision = checkDirectoryRules(a, config.directories);
            if (decision.action === "ask") {
                reasons.push(`${directory.path} (${directory.access}): ${decision.reason}`);
            }
        }
        if (reasons.length) {
            return { action: "ask", reason: reasons.join("\n") };
        }
        return command;
    }

    if (["read", "write", "edit", "ls", "find", "grep"].includes(action.toolName)) {
        return checkDirectoryRules(action, config.directories);
    }
    return checkToolRules(action, config.tools);
}

// checkToolRules checks rules for registered tools (including MCP).
export function checkToolRules(action: Action, rules: ToolRule[] | undefined): Decision {
    const rule = rules?.find((rule) => matchesGlob(action.toolName, rule.name));
    if (rule?.action === "allow") {
        return { action: "allow", reason: `Tool rule: ${rule.name} (allow)` };
    }
    if (actionsCache.has(cacheKey(action))) {
        return { action: "allow", reason: "Tool approved earlier this session" };
    }
    return { action: "ask", reason: rule ? `Tool rule: ${rule.name} (ask)` : "No matching tool rule" };
}

// checkBashRules determines access to a shell command as a whole, including
// chained or piped commands.
export function checkBashRules(action: Action, rules: BashRule[] | undefined): Decision {
    const rule = rules?.find((rule) => matchesGlob(action.input.command as string, rule.pattern));
    if (rule?.action === "allow") {
        return { action: "allow", reason: `Bash rule: ${rule.pattern} (allow)` };
    }
    if (actionsCache.has(cacheKey(action))) {
        return { action: "allow", reason: "Command approved earlier this session" };
    }
    return { action: "ask", reason: rule ? `Bash rule: ${rule.pattern} (ask)` : "No matching bash rule" };
}

// checkDirectoryRules checks the requested path.
export function checkDirectoryRules(action: Action, rules: DirectoryRule[] | undefined): Decision {
    // Bash commands do not have directory checks here.
    if (!["read", "write", "edit", "ls", "find", "grep"].includes(action.toolName)) {
        return { action: "allow", reason: "Not a file tool" };
    }

    const fromCwd = relative(action.cwd, action.input.path);
    if (fromCwd !== ".." && !fromCwd.startsWith(".." + sep)) {
        return { action: "allow", reason: "Inside the working directory" };
    }

    const path = action.input.path as string;
    const wantWrite = action.toolName === "write" || action.toolName === "edit";
    const approved = fileSystemCache.some((entry) => {
        if (entry.access === "read" && wantWrite) {
            return false;
        }
        if (entry.path === path) {
            return entry.isDirectory || !isDirectory(path);
        }
        if (!entry.isDirectory) {
            return false;
        }
        const child = relative(entry.path, path);
        return child !== ".." && !child.startsWith(".." + sep);
    });
    if (approved) {
        return { action: "allow", reason: "File system access approved earlier this session" };
    }

    const decision: Decision = {
        action: "ask",
        reason: "No matching directory rule",
    };
    for (const rule of rules ?? []) {
        // Check if the path is outside of the rule's directory
        if (relative(rule.path, path).startsWith("..")) {
            continue;
        }
        decision.reason = `Directory rule: ${rule.path} (${rule.action})`;
        if (rule.action === "write" || rule.action === "read" && !wantWrite) {
            decision.action = "allow";
        }
        break;
    }
    return decision;
}

// sandboxCommand wraps the bash command in a Bubblewrap sandbox.
function sandboxCommand(
    command: string,
    cwd: string,
    rules: DirectoryRule[], // directories from the config (read/write/ask)
    directories: DirectoryRequest[], // requested directories from a bash call (read/write)
): string {
    const args = [
        "/usr/bin/bwrap",
        "--die-with-parent",
        "--new-session",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--clearenv",
        "--setenv", "PATH", "/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin",
        "--setenv", "HOME", homedir(),
        "--setenv", "LANG", "C.UTF-8",
        "--proc", "/proc",
        "--dev", "/dev",
        "--tmpfs", "/tmp",
    ];

    // Expose the runtime, not the entire host filesystem
    for (const path of [
        "/bin",
        "/etc/alternatives",
        "/etc/group",
        "/etc/hosts",
        "/etc/ld.so.cache",
        "/etc/nsswitch.conf",
        "/etc/passwd",
        "/etc/resolv.conf",
        "/etc/ssl",
        "/lib",
        "/lib64",
        "/sbin",
        "/usr",
    ]) {
        if (existsSync(path)) {
            args.push("--ro-bind", path, path)
        };
    }

    // Collect directories from the config and the bash request
    const mounts = new Map<string, DirectoryRule["action"]>();
    for (const rule of rules) {
        if (existsSync(rule.path)) {
            mounts.set(rule.path, rule.action);
        }
    }
    for (const directory of directories) {
        mounts.set(directory.path, directory.access);
    }

    // The working directory is always writable
    mounts.set(cwd, "write");

    // Mount parents before children
    const sorted = [...mounts].sort(([a], [b]) =>
        a.split(sep).length - b.split(sep).length
    );
    for (const [path, access] of sorted) {
        if (access === "ask") {
            args.push("--tmpfs", path, "--remount-ro", path);
        } else {
            args.push(access === "write" ? "--bind" : "--ro-bind", path, path);
        }
    }

    // Arguments to run the command
    args.push(
        "--chdir", cwd,
        "--",
        "/bin/bash",
        "--noprofile",
        "--norc",
        "-c", command,
    );

    // Quote and escape all arguments
    return "exec " + args.map(
        (arg) => "'" + arg.replaceAll("'", "'\\''") + "'"
    ).join(" ");
}

// normalizeAction validates and normalizes the input action:
// - checks path types and bash directory existence;
// - converts relative paths to absolute.
function normalizeAction(action: Action): void {
    switch (action.toolName) {
        case "read":
        case "write":
        case "edit":
        case "ls":
        case "find":
        case "grep": {
            action.input.path = expandLinks(normalizePath(action.input.path ?? ".", action.cwd));
            action.cwd = expandLinks(action.cwd);
            break;
        }
        case "bash": {
            if (typeof action.input.command !== "string") {
                throw new Error("Expected a bash command");
            }
            const directories = action.input.directories ?? [];
            if (!Array.isArray(directories)) {
                throw new Error("Expected a directories array");
            }

            const normalized: DirectoryRequest[] = [];
            for (const directory of directories) {
                if (!isObject(directory) || (directory.access !== "read" && directory.access !== "write")) {
                    throw new Error("Invalid directory request");
                }
                const path = normalizePath(directory.path, action.cwd);
                if (!existsSync(path) || !statSync(path).isDirectory()) {
                    throw new Error(`Not an existing directory: ${directory.path}`);
                }
                normalized.push({
                    path: realpathSync(path),
                    access: directory.access,
                });
            }
            action.input.directories = normalized;
            break;
        }
    }
}

// normalizePath validates a path and resolves it against the working directory.
function normalizePath(input: unknown, cwd: string): string {
    if (typeof input !== "string" || !input) {
        throw new Error("Invalid path");
    }
    let path = input.replace(/^@/, "");
    if (path === "~" || path.startsWith("~/")) {
        path = homedir() + path.slice(1);
    }
    return resolve(cwd, path);
}

// expandLinks recursively resolves symlinks.
function expandLinks(path: string): string {
    // Check if `path` itself exists, if no - resolve its parent
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
        return resolve(expandLinks(dirname(path)), basename(path));
    }
    // An existing symlink with a missing target fails here
    return realpathSync(path);
}

// matchesGlob matches a glob pattern using rexeps to avoid path-specific behavior
// (for example `ls *` normally doesn't catch `ls /home` because slashes are special).
function matchesGlob(value: string, pattern: string): boolean {
    // Escape special characters, replace * and ? with regexp
    const expression = pattern.trim().replace(/[.*+?^${}()|[\]\\]/g,
        (char) => {
            if (char === "*") return "[\\s\\S]*";
            if (char === "?") return "[\\s\\S]";
            return "\\" + char;
        }
    );
    return new RegExp("^" + expression + "$").test(value.trim());
}

// cacheKey builds a deterministic key for an action.
function cacheKey(action: Action): string {
    if (action.toolName === "bash") {
        // NUL-separator to avoid collisions with commands
        return [action.toolName, action.input.command].join("\0");
    }

    const parts = [action.toolName];
    for (const prop of Object.keys(action.input).sort()) {
        let value = action.input[prop];
        if (prop === "directories" && Array.isArray(value)) {
            // Turn `{path: access}` objects into strings and sort
            value = [...value].map((item) => JSON.stringify(item)).sort()
        }
        parts.push(prop, JSON.stringify(value) ?? "");
    }
    // NUL-separator to avoid collisions with commands
    return parts.join("\0");
}

// isObject reports whether a value is an object.
function isObject(value: any): boolean {
    return value !== undefined &&
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value);
}

// isDirectory checks if the given path is a directory.
// Returns false if the path is missing.
function isDirectory(path: string): boolean {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}
