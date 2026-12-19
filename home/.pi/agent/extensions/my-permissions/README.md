# My permissions

A permissions plugin for Pi. Controls which tool actions can run automatically,
which require approval, and which are blocked.

Path access, tool names, and shell commands have configurable rules.

Sandbox dependency:

```sh
sudo apt install bubblewrap
```

## Configuration

Config files:

- `.pi/agent/my-permissions.jsonc` (priority)
- `~/.pi/agent/my-permissions.jsonc` (or `$PI_CODING_AGENT_DIR/my-permissions.jsonc`)

Rules order: first matching rule wins.

## Session cache

Approvals are cached for the rest of the session.

## YOLO mode

`/yolo` - toggle bypassing all permission checks and the bash sandbox.

## Bash sandbox

Bash commands run in Bubblewrap, hiding host files and directories. The Pi
`bash` command is customized: the model can provide `mounts` to
dynamically ask access.

For SSH agent authentication, the agent must request read access to
`$SSH_AUTH_SOCK` in the sandbox.

## Bash rules

Bash rules match the entire command string, not individual shell commands.
A rule like `ls *` also matches `ls .; rm -rf ./something`.
