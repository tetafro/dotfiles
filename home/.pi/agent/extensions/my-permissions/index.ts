import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Action is a proposed tool invocation and its relevant execution context.
export type Action = {
    toolName: string;
    input: Record<string, unknown>;
    cwd: string;
    parentToolCallId?: string;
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

// loadConfig reads and validates the permission config.
// The config uses jsonc, but it's not real: only comments are allowed.
function loadConfig(path: string): Config {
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
    for (const [path, action] of Object.entries(data.directories)) {
        if (!["read", "write", "ask"].includes(action)) {
            throw new Error(`Unexpected action in directory rules: '${action}'`);
        }
        const expanded = path === "~" || path.startsWith("~/")
            ? homedir() + path.slice(1)
            : path;
        if (!isAbsolute(expanded)) {
            throw new Error(`Directory rule path is not absolute: '${path}'`);
        }
        config.directories.push({ path: expanded, action });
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
    const configPath = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "my-permissions.jsonc");
    let config: Config | undefined;
    try {
        config = loadConfig(configPath);
    } catch (error) {
        console.error(`my-permissions: ${error}`);
    }

    // Allow ALL
    let yolo = false;
    pi.registerCommand("yolo", {
        description: "Show or toggle permission bypass: /yolo [on|off]",
        handler: async (args, ctx) => {
            const mode = args.trim();
            if (mode !== "" && mode !== "on" && mode !== "off") {
                ctx.ui.notify("Usage: /yolo [on|off]", "warning");
                return;
            }
            if (mode !== "") {
                yolo = mode === "on";
            }
            ctx.ui.setStatus("my-permissions-yolo", yolo ? "YOLO" : undefined);
            ctx.ui.notify(yolo
                ? "YOLO on: permission checks and bash sandbox disabled."
                : "YOLO off: permission checks and bash sandbox enabled.",
                yolo ? "warning" : "info");
        },
    });
    pi.on("session_start", (_event, ctx) => {
        yolo = false;
        ctx.ui.setStatus("my-permissions-yolo", undefined);
    });

    // Carry approved bash calls between user approvals and bash execution
    const authorizedBashCalls = new Set<string>();

    // Custom bash with directory requests
    const bash = createBashToolDefinition(process.cwd());
    pi.registerTool({
        ...bash,
        description: bash.description + " Request access to the directories required for the command.",
        promptGuidelines: [
            ...(bash.promptGuidelines ?? []),
            "For bash, explicitly request host directories that are needed to run the command. " +
            "Otherwise they might be hidden by the sandbox. " +
            "Use `[]` when no extra directories are needed.",
        ],
        // Input parameters schema
        parameters: Type.Object({
            command: Type.String({ description: "Shell command to execute" }),
            timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
            directories: Type.Array(
                Type.Object({
                    path: Type.String({ description: "Absolute host directory path" }),
                    access: Type.Union(
                        [Type.Literal("read"), Type.Literal("write")],
                        { description: "Read-only or read-write access" },
                    ),
                }),
                { description: "Required. Host directories to mount for this command, or [] if none are needed." }
            ),
        }),
        async execute(id, params, signal, onUpdate, ctx) {
            if (yolo) {
                return bash.execute(id, { command: params.command, timeout: params.timeout }, signal, onUpdate, ctx);
            }

            if (!authorizedBashCalls.delete(id)) {
                throw new Error("Bash call not authorized");
            }

            // Check requested directories
            const directories = params.directories;
            for (const directory of directories) {
                if (!isAbsolute(directory.path) || !existsSync(directory.path) || !statSync(directory.path).isDirectory()) {
                    throw new Error(`Not an existing absolute directory: ${directory.path}`);
                }
            }

            return bash.execute(id, {
                command: sandboxCommand(params.command, ctx.cwd, config?.directories ?? [], directories),
                timeout: params.timeout,
            }, signal, onUpdate, ctx);
        },
    });

    pi.on("tool_call", async (event, ctx) => {
        // Don't check anything in yolo-mode
        if (yolo) return;

        try {
            // Check all rules
            const decision = await authorize({
                toolName: event.toolName,
                input: event.input,
                cwd: ctx.cwd,
                parentToolCallId: event.parentToolCallId,
            }, ctx, config);
            // Return if the call is not allowed
            if (decision.action !== "allow") {
                return { block: true, reason: decision.reason };
            }
            // Pass the authorization to the bash tool
            if (event.toolName === "bash") {
                authorizedBashCalls.add(event.toolCallId);
            }
        } catch (error) {
            return { block: true, reason: `Permission check failed: ${error}` };
        }
    });
}

// authorize resolves an action to a final allow/deny verdict.
export async function authorize(action: Action, ctx: ExtensionContext, config: Config | undefined): Promise<Decision> {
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
    const approved = await ctx.ui.confirm(
        "Allow " + action.toolName + "?",
        decision.reason + "\n" + action.cwd + "\n" + args,
    );
    return approved && !ctx.signal?.aborted;
}

// checkStaticRules produces the combined static verdict based on the rules.
export function checkStaticRules(action: Action, config: Config | undefined): Decision {
    if (action.toolName === "bash") {
        return checkBashRules(action, config?.bash);
    }

    const decision = checkToolRules(action, config?.tools);
    if (decision.action === "ask") {
        return decision;
    }

    return checkDirectoryRules(action, config?.directories);
}

// checkToolRules checks rules for registered tools (including MCP).
export function checkToolRules(action: Action, rules: ToolRule[] | undefined): Decision {
    const rule = rules?.find((rule) => matchesGlob(action.toolName, rule.name));
    if (rule === undefined) {
        return { action: "ask", reason: "No matching tool rule" };
    }
    return { action: rule.action, reason: `Tool rule: ${rule.name} (${rule.action})` };
}

// checkBashRules determines access to a shell command as a whole, including
// chained or piped commands.
export function checkBashRules(action: Action, rules: BashRule[] | undefined): Decision {
    const rule = rules?.find((rule) => matchesGlob(action.input.command as string, rule.pattern));
    if (rule === undefined) {
        return { action: "ask", reason: "No matching bash rule" };
    }
    return { action: rule.action, reason: `Bash rule: ${rule.pattern} (${rule.action})` };
}

// checkDirectoryRules checks the requested path.
export function checkDirectoryRules(action: Action, rules: DirectoryRule[] | undefined): Decision {
    // Bash commands do not have directory checks here.
    if (!["read", "write", "edit", "ls", "find", "grep"].includes(action.toolName)) {
        return { action: "allow", reason: "Not a file tool" };
    }

    const input = action.input.path ?? ".";
    if (typeof input !== "string" || !input) {
        return { action: "ask", reason: "Invalid file path" };
    }

    // Build the full path
    let path = input.replace(/^@/, "");
    if (path === "~" || path.startsWith("~/")) {
        path = homedir() + path.slice(1);
    }
    const absolute = resolve(action.cwd, path);

    // TODO: Resolve symlinks before matching directory rules.
    const fromCwd = relative(action.cwd, absolute);
    if (fromCwd !== ".." && !fromCwd.startsWith(".." + sep) && !isAbsolute(fromCwd)) {
        return { action: "allow", reason: "Inside the working directory" };
    }

    let decision: Decision = {
        action: "ask",
        reason: "No matching directory rule",
    };
    if (rules === undefined) {
        return decision;
    }
    const modifies = action.toolName === "write" || action.toolName === "edit";
    for (const rule of rules) {
        // Check if the path is outside of the rule's directory (ignore names starting with "..")
        if (relative(rule.path, absolute).startsWith("..")) {
            continue;
        }
        decision = {
            action: "ask",
            reason: `Directory rule: ${rule.path} (${rule.action})`,
        };
        if (rule.action === "read" && !modifies) {
            decision.action = "allow";
        }
        if (rule.action === "write") {
            decision.action = "allow";
        }
        if (decision.action === "ask") {
            return decision;
        }
    }
    return decision;
}

// sandboxCommand wraps the bash command in a Bubblewrap sandbox.
function sandboxCommand(
    command: string,
    cwd: string,
    rules: DirectoryRule[],
    directories: { path: string; access: "read" | "write" }[],
): string {
    const args = [
        "/usr/bin/bwrap",
        "--die-with-parent",
        "--new-session",
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--clearenv",
        "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
        "--setenv", "HOME", homedir(),
        "--setenv", "LANG", "C.UTF-8",
        "--proc", "/proc",
        "--dev", "/dev",
        "--tmpfs", "/tmp",
    ];

    // Expose the runtime, not the entire host filesystem.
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

    // Mount parents before children
    const sorted = [...rules].sort((a, b) =>
        resolve(a.path).split(sep).length -
        resolve(b.path).split(sep).length
    );
    for (const rule of sorted) {
        // There's no way to "ask" for bubblewrap, so treat "ask" as "deny"
        if (!existsSync(rule.path) || rule.action === "ask") {
            continue;
        }
        const path = resolve(rule.path);
        args.push(rule.action === "write" ? "--bind" : "--ro-bind", path, path);
    }

    // Make it the last to be sure it's rw (last rule wins)
    args.push("--bind", cwd, cwd);

    // Hide "ask" directories by mounting a tmpfs to their path
    for (const rule of sorted) {
        if (rule.action !== "ask") {
            continue;
        }
        const path = resolve(rule.path);
        args.push("--tmpfs", path, "--remount-ro", path);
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

    // Quote end escape all arguments
    return "exec " + args.map(
        (arg) => "'" + arg.replaceAll("'", "'\\''") + "'"
    ).join(" ");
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

// isObject reports whether a value is an object.
function isObject(value: any): boolean {
    return value !== undefined &&
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value);
}
