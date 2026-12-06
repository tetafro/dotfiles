# My permissions

A permissions plugin for Pi. Controls which tool actions can run automatically,
which require approval, and which are blocked.

Directory access, tool names, and shell commands have configurable rules.

## YOLO mode

`/yolo` - toggle bypassing all permission checks and the bash sandbox.

## Bash sandbox

Bash commands run in Bubblewrap, hiding host files and directories.
The Pi `bash` command is customized: the model must provide `directories` on
every call to ask access.

```sh
sudo apt install bubblewrap
```
