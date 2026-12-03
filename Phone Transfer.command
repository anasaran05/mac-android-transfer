#!/bin/zsh
# Double-click to start Phone Transfer. Close this Terminal window to stop it.
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")" && exec node server.ts
