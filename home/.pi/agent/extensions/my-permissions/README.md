# My permissions

A permissions plugin for Pi. Controls which tool actions can run automatically,
which require approval, and which are blocked.

Directory access, tool names, and shell commands have configurable rules.

## Session cache

If the user approves an action it stays in cache and is automatically approved
for the rest of the session.

## YOLO mode

`/yolo` - toggle bypassing all permission checks and the bash sandbox.

## Bash sandbox

Bash commands run in Bubblewrap, hiding host files and directories. The Pi
`bash` command is customized: the model can provide `directories` to
dynamically ask access.

```sh
sudo apt install bubblewrap
```

## Bash rules

Bash rules match the entire command string, not individual shell commands.
A rule like `ls *` also matches `ls .; rm -rf ./something`.
