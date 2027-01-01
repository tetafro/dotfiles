#!/bin/bash
# Replace real system files with symlinks to this repo.

mkdir -p $HOME/.bash-completion
mkdir -p $HOME/.local/bin

for item in $(ls -A ./home/); do
    if [[ $item == "AGENTS.md" ]]; then
        continue
    fi
    if [[ -f ./home/$item ]]; then
        ln -sf "$PWD/home/$item" ~/$item
    fi
done

for item in $(ls -A ./home/.local/bin); do
    ln -sf "$PWD/home/.local/bin/$item" ~/.local/bin/$item
done

ln -sfn $PWD/home/.config/mpv ~/.config/mpv

if command -v subl; then
    mkdir -p ~/.config/sublime-text/Packages
    rm -rf ~/.config/sublime-text/Packages/User
    rm -rf ~/.config/sublime-text/Packages/Default
    ln -sfn $PWD/home/.config/sublime-text/Packages/User ~/.config/sublime-text/Packages/User
    ln -sfn $PWD/home/.config/sublime-text/Packages/Default ~/.config/sublime-text/Packages/Default
fi

if command -v ghostty; then
    mkdir -p ~/.config/ghostty
    ln -sf "$PWD/home/.config/ghostty/config.ghostty" ~/.config/ghostty/config.ghostty
fi

if command -v codex; then
    mkdir -p ~/.codex
    # Codex doesn't work with symlinks
    ln -f "$PWD/home/AGENTS.md" ~/.codex/AGENTS.md
    ln -f "$PWD/home/.codex/config.toml" ~/.codex/config.toml
    if [[ ! -f ~/.codex/local.config.toml ]]; then
        touch ~/.codex/local.config.toml
    fi
fi

if command -v pi; then
    mkdir -p ~/.pi/agent
    mkdir -p ~/.pi/agent/extensions
    ln -sf "$PWD/home/AGENTS.md" ~/.pi/agent/AGENTS.md
    ln -sf "$PWD/home/.pi/agent/mcp.json" ~/.pi/agent/mcp.json
    ln -sf "$PWD/home/.pi/agent/models.json" ~/.pi/agent/models.json
    ln -sf "$PWD/home/.pi/agent/my-permissions.jsonc" ~/.pi/agent/my-permissions.jsonc
    ln -sf "$PWD/home/.pi/agent/settings.json" ~/.pi/agent/settings.json
    ln -sf "$PWD/home/.pi/agent/web-search.json" ~/.pi/agent/web-search.json
    ln -sfn "$PWD/home/.pi/agent/extensions/my-permissions" ~/.pi/agent/extensions/my-permissions
fi

if command -v velocitty; then
    mkdir -p ~/.local/share/velocitty/palettes
    ln -sfn $PWD/home/.local/share/velocitty/palettes/Sandpaper.palette \
        ~/.local/share/velocitty/palettes/Sandpaper.palette
fi

if command -v gnome-terminal; then
    dconf load /org/gnome/terminal/ < $PWD/home/dconf/gnome-terminal.txt
fi

# Custom script for work files
if [[ -f ./work/install.sh ]]; then
    ./work/install.sh
fi
