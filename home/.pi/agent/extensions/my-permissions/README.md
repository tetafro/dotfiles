# My permissions

A permissions plugin for Pi. Controls which tool actions can run automatically,
which require approval, and which are blocked.

Directory access, tool names, and shell commands have configurable rules.

## YOLO mode

`/yolo on|off` - bypass all permission checks.

## Bash sandbox

Bash commands run in Bubblewrap, hiding host files and directories.

```sh
sudo apt install bubblewrap
```
