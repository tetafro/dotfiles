import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CONFIG_DIR_NAME, createBashToolDefinition, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

// bubblewrap is used to run bash in sandbox.
const bubblewrapPath = "/usr/bin/bwrap";

// Approvals are kept only for this session.
const actionsCache = new Set<string>();
const fileSystemCache: FileSystemEntry[] = [];

// PermissionRequest holds a proposed tool call and its execution context.
export type PermissionRequest = {
    toolName: string;
    input: Record<string, unknown>; // command and paths
    mounts: Mount[];
};

// PermissionResult is the verdict for a permission request.
export type PermissionResult = "allow" | "deny" | "ask";

// Mount describes a requested bind mount.
type Mount = {
    source: string;
    destination: string;
    isDirectory: boolean;
    access: "read" | "write";
};

// FileSystemEntry is a session cache entry for file/directory access.
type FileSystemEntry = {
    path: string;
    access: "read" | "write";
    isDirectory: boolean;
};

// Config holds the permission rules.
type Config = {
    paths: PathRule[];
    tools: ToolRule[];
    bash: BashRule[];
};

// PathRule sets the permission for a path and, if it is a directory, its descendants.
type PathRule = {
    path: string;
    access: "read" | "write" | "ask";
};

// ToolRule sets the permission for a tool name.
type ToolRule = {
    name: string;
    access: "allow" | "ask";
};

// BashRule sets the permission for a shell command.
type BashRule = {
    pattern: string;
    access: "allow" | "ask";
};

// loadConfigs reads config files in priority order and merges their rules.
function loadConfigs(paths: string[]): Config {
    const config: Config = { paths: [], tools: [], bash: [] };
    for (const path of paths) {
        if (!lstatSync(path, { throwIfNoEntry: false })) {
            continue;
        }
        const loaded = parseConfig(path);
        config.paths.push(...loaded.paths);
        config.tools.push(...loaded.tools);
        config.bash.push(...loaded.bash);
    }
    return config;
}

// parseConfig reads and validates a permission config.
// The config uses jsonc, but it's not real: only comments are allowed.
function parseConfig(path: string): Config {
    const config: Config = { paths: [], tools: [], bash: [] };

    // Remove comments
    const text = readFileSync(path, "utf8").
        split("\n").
        filter((line) => !/^\s*\/\//.test(line)).
        join("\n");

    const data = JSON.parse(text);
    if (!isObject(data)) {
        throw new Error("Expected a config object");
    }

    // Paths
    if (!isObject(data.paths)) {
        throw new Error("Expected a paths object");
    }
    // Control duplicates
    const rulePaths = new Set<string>();
    for (const [path, access] of Object.entries(data.paths)) {
        if (!["read", "write", "ask"].includes(access)) {
            throw new Error(`Unexpected access in path rules: '${access}'`);
        }

        let expanded = path === "~" || path.startsWith("~/")
            ? homedir() + path.slice(1)
            : path;
        if (!isAbsolute(expanded)) {
            throw new Error(`Path rule is not absolute: '${path}'`);
        }
        expanded = expandLinks(resolve(expanded));
        if (rulePaths.has(expanded)) {
            throw new Error(`Duplicate path rule: '${path}'`);
        }
        rulePaths.add(expanded);

        config.paths.push({ path: expanded, access });
    }

    // Tools
    if (!isObject(data.tools)) {
        throw new Error("Expected a tools object");
    }
    for (const [name, access] of Object.entries(data.tools)) {
        if (!["allow", "ask"].includes(access)) {
            throw new Error(`Unexpected access in tool rules: '${access}'`);
        }
        config.tools.push({ name, access });
    }

    // Bash
    if (!isObject(data.bash)) {
        throw new Error("Expected a bash object");
    }
    for (const [pattern, access] of Object.entries(data.bash)) {
        if (!["allow", "ask"].includes(access)) {
            throw new Error(`Unexpected access in bash rules: '${access}'`);
        }
        config.bash.push({ pattern, access });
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
    let config: Config = { paths: [], tools: [], bash: [] };
    try {
        config = loadConfigs(configPaths);
    } catch (error) {
        console.error(`my-permissions: ${error}`);
    }

    // A channel to pass approved bash calls between `tool_call` and `bash.execute`
    const bashCallsChannel = new Map<string, Mount[]>();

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
    pi.on("before_agent_start", (event) => {
        // Notify the agent about the sandbox
        event.systemPromptOptions.sections.bash_sandbox = yolo
            ? "The bash sandbox is disabled for this run."
            : "The bash sandbox is active for this run.";
    });
    pi.on("session_start", (_event, ctx) => {
        yolo = false;
        bashCallsChannel.clear();
        actionsCache.clear();
        fileSystemCache.length = 0;
        if (!existsSync(bubblewrapPath)) {
            yolo = true;
            const msg = "Bubblewrap not found, YOLO mode is on";
            if (ctx.hasUI) {
                ctx.ui.notify(msg, "warning");
            } else {
                console.error(`my-permissions: ${msg}`);
            }
        }
        ctx.ui.setStatus("my-permissions-yolo", yolo ? "YOLO" : undefined);
    });

    // Custom bash with mount requests
    const bash = createBashToolDefinition(process.cwd());
    pi.registerTool({
        ...bash,
        description: bash.description +
            " Request access to the files, directories, or sockets required for the command.",
        promptGuidelines: [
            ...(bash.promptGuidelines ?? []),
            "When bash is sandboxed, explicitly request the host files, directories, " +
            "or sockets needed for the command. Request read access unless the command " +
            "needs to modify files there. Use `[]` when no extra mounts are needed.",
        ],
        // Input parameters schema
        parameters: Type.Object({
            command: Type.String({ description: "Shell command to execute" }),
            timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
            mounts: Type.Optional(Type.Array(
                Type.Object({
                    path: Type.String({
                        description: "Host file, directory, or socket path, absolute or relative to the working directory",
                    }),
                    access: Type.Union(
                        [Type.Literal("read"), Type.Literal("write")],
                        { description: "Read-only or read-write access" },
                    ),
                }),
                { description: "Host files, directories, or sockets to mount for this command. Omitted means no extra mounts." }
            )),
        }),
        async execute(id, params, signal, onUpdate, ctx) {
            if (yolo) {
                return bash.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate, ctx);
            }

            const mounts = bashCallsChannel.get(id);
            bashCallsChannel.delete(id);
            if (!mounts) {
                throw new Error("Bash call not authorized");
            }

            const cmd = {
                command: sandboxCommand(params.command, ctx.cwd, config.paths, mounts),
                timeout: params.timeout,
            }
            return bash.execute(id, cmd, signal, onUpdate, ctx);
        },
    });

    pi.on("tool_call", async (event, ctx) => {
        // Don't check anything in yolo-mode
        if (yolo) {
            return;
        }

        try {
            // Check all rules
            const request: PermissionRequest = {
                toolName: event.toolName,
                input: event.input,
                mounts: [],
            };
            normalizeRequest(request, ctx.cwd);
            const result = await authorize(request, ctx, config);
            // Return if the call is not allowed
            if (result !== "allow") {
                return { block: true, reason: "Permission denied" };
            }
            // Pass the authorization to the bash tool
            if (event.toolName === "bash") {
                bashCallsChannel.set(event.toolCallId, request.mounts);
            }
        } catch (error) {
            return { block: true, reason: `Permission check failed: ${error}` };
        }
    });
}

// authorize resolves a request to a final allow/deny verdict.
export async function authorize(request: PermissionRequest, ctx: ExtensionContext, config: Config): Promise<PermissionResult> {
    const staticResult = checkStaticRules(request, ctx.cwd, config);
    if (staticResult !== "ask") {
        return staticResult;
    }

    return await askUser(request, ctx) ? "allow" : "deny";
}

// askUser requests one-time human approval if static rules didn't help.
export async function askUser(
    request: PermissionRequest,
    ctx: ExtensionContext,
): Promise<boolean> {
    if (!ctx.hasUI || ctx.signal?.aborted) {
        return false;
    }
    const args = JSON.stringify(request.input, null, 2); // pretty-print
    let details = ctx.cwd + "\n" + args;

    // Short description for file tools
    if (["read", "write", "edit", "ls", "find", "grep"].includes(request.toolName)) {
        details = `${request.input.path} (${request.toolName})`;
    }

    const approved = await ctx.ui.confirm(
        "Allow " + request.toolName + "?",
        details,
    );
    if (!approved || ctx.signal?.aborted) {
        return false;
    }

    // Cache
    if (request.toolName === "bash") {
        // Cache the tool call and its mounts
        actionsCache.add(cacheKey(request));
        for (const mount of request.mounts) {
            fileSystemCache.push({
                path: mount.source,
                access: mount.access,
                isDirectory: mount.isDirectory,
            });
        }
    } else if (["read", "write", "edit", "ls", "find", "grep"].includes(request.toolName)) {
        // File tools use FS cache only
        const path = request.input.path as string;
        fileSystemCache.push({
            path: path,
            access: ["write", "edit"].includes(request.toolName) ? "write" : "read",
            isDirectory: isDirectory(path),
        });
    } else {
        // Other tools (code, mcp, etc) use call + all args as a cache key
        actionsCache.add(cacheKey(request));
    }
    return true;
}

// checkStaticRules produces the combined verdict based on rules from the config.
export function checkStaticRules(request: PermissionRequest, cwd: string, config: Config): PermissionResult {
    if (request.toolName === "bash") {
        const command = checkBashRules(request, config.bash);
        // Check each mount for read/write permissions
        for (const mount of request.mounts) {
            const pathRequest: PermissionRequest = {
                ...request,
                toolName: mount.access, // read/write
                input: { path: mount.source },
            };
            if (checkPathRules(pathRequest, cwd, config.paths) === "ask") {
                return "ask";
            }
        }
        return command;
    }

    if (["read", "write", "edit", "ls", "find", "grep"].includes(request.toolName)) {
        return checkPathRules(request, cwd, config.paths);
    }
    return checkToolRules(request, config.tools);
}

// checkToolRules checks rules for registered tools (including MCP).
export function checkToolRules(request: PermissionRequest, rules: ToolRule[] | undefined): PermissionResult {
    const rule = rules?.find((rule) => matchesGlob(request.toolName, rule.name));
    if (rule?.access === "allow" || actionsCache.has(cacheKey(request))) {
        return "allow";
    }
    return "ask";
}

// checkBashRules determines access to a shell command as a whole, including
// chained or piped commands.
export function checkBashRules(request: PermissionRequest, rules: BashRule[] | undefined): PermissionResult {
    const rule = rules?.find((rule) => matchesGlob(request.input.command as string, rule.pattern));
    if (rule?.access === "allow" || actionsCache.has(cacheKey(request))) {
        return "allow";
    }
    return "ask";
}

// checkPathRules checks the requested path.
export function checkPathRules(request: PermissionRequest, cwd: string, rules: PathRule[] | undefined): PermissionResult {
    // Bash commands do not have path checks here.
    if (!["read", "write", "edit", "ls", "find", "grep"].includes(request.toolName)) {
        return "allow";
    }

    const fromCwd = relative(expandLinks(cwd), request.input.path);
    if (!fromCwd.startsWith("..")) {
        return "allow";
    }

    const path = request.input.path as string;
    const wantWrite = request.toolName === "write" || request.toolName === "edit";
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
        return !child.startsWith("..");
    });
    if (approved) {
        return "allow";
    }

    for (const rule of rules ?? []) {
        // Check if the path is outside the rule's scope
        if (relative(rule.path, path).startsWith("..")) {
            continue;
        }
        return rule.access === "write" || rule.access === "read" && !wantWrite ? "allow" : "ask";
    }
    return "ask";
}

// sandboxCommand wraps the bash command in a Bubblewrap sandbox.
function sandboxCommand(
    command: string,
    cwd: string,
    rules: PathRule[], // paths from the config (read/write/ask)
    mountRequests: Mount[],
): string {
    const args = [
        bubblewrapPath,
        "--die-with-parent",
        "--new-session",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--clearenv",
        "--setenv", "PATH", `/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin:${join(homedir(), ".local/bin")}`,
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

    // Collect paths from the config and mounts from the bash request
    const mounts = new Map<string, { source: string; access: PathRule["access"] }>();
    for (const rule of rules) {
        // First rule wins: skip if an earlier parent is found
        if (mounts.keys().some(path => {
            const child = relative(path, rule.path);
            return !child.startsWith("..");
        })) {
            continue;
        }
        if (existsSync(rule.path)) {
            mounts.set(rule.path, { source: rule.path, access: rule.access });
        }
    }
    for (const { source, destination, access } of mountRequests) {
        mounts.set(destination, { source, access });
    }

    // The working directory is always writable
    mounts.set(cwd, { source: cwd, access: "write" });

    // Mount parents before children
    const sorted = [...mounts].sort(([a], [b]) =>
        a.split(sep).length - b.split(sep).length
    );
    for (const [path, { source, access }] of sorted) {
        if (access === "ask") {
            args.push("--tmpfs", path, "--remount-ro", path);
        } else {
            args.push(access === "write" ? "--bind" : "--ro-bind", source, path);
        }
    }

    // Always set the SSH agent socket env var, so the agent could request
    // access to the socket
    if (process.env.SSH_AUTH_SOCK) {
        args.push("--setenv", "SSH_AUTH_SOCK", process.env.SSH_AUTH_SOCK);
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

// normalizeRequest validates paths and resolves them against the working directory.
function normalizeRequest(request: PermissionRequest, cwd: string): void {
    switch (request.toolName) {
        case "read":
        case "write":
        case "edit":
        case "ls":
        case "find":
        case "grep": {
            request.input.path = expandLinks(normalizePath(request.input.path ?? ".", cwd));
            break;
        }
        case "bash": {
            if (typeof request.input.command !== "string") {
                throw new Error("Expected a bash command");
            }
            const mountRequests = request.input.mounts ?? [];
            if (!Array.isArray(mountRequests)) {
                throw new Error("Expected a mounts array");
            }

            for (const mountRequest of mountRequests) {
                if (!isObject(mountRequest) || !["read", "write"].includes(mountRequest.access)) {
                    throw new Error("Invalid mount request");
                }
                const destination = normalizePath(mountRequest.path, cwd);
                const source = realpathSync(destination);
                const stat = statSync(source);
                if (!stat.isDirectory() && !stat.isFile() && !stat.isSocket()) {
                    throw new Error(`Unsupported mount type: ${source}`);
                }
                request.mounts.push({
                    source,
                    destination: stat.isDirectory() ? source : destination,
                    isDirectory: stat.isDirectory(),
                    access: mountRequest.access,
                });
            }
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

// cacheKey builds a deterministic key for a request.
function cacheKey(request: PermissionRequest): string {
    if (request.toolName === "bash") {
        // NUL-separator to avoid collisions with commands
        return [request.toolName, request.input.command].join("\0");
    }

    const parts = [request.toolName];
    for (const prop of Object.keys(request.input).sort()) {
        let value = request.input[prop];
        if (prop === "mounts" && Array.isArray(value)) {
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
