#!/bin/bash
# Uninstall Interceptor.
#
# Handles both install paths:
#   • Pkg install (public release):   /Applications, /usr/local/bin,
#     /Library/Application Support/Interceptor (system locations — needs sudo)
#   • Developer install (install.sh): repo-relative, no sudo
#
# --bridge-only flag downgrades a full install back to browser-only by
# removing ONLY the Swift-bridge artifacts (LaunchAgent + .app + symlink),
# leaving the daemon / CLI / extension / native-messaging manifest in place.
#
# Run with:
#   sudo bash /Library/Application Support/Interceptor/uninstall.sh   (pkg install)
#   bash scripts/uninstall.sh                                          (dev install — full)
#   bash scripts/uninstall.sh --bridge-only                            (downgrade to browser-only)

set -euo pipefail

PLATFORM="$(uname -s)"

# ── Parse flags ────────────────────────────────────────────────────────────────
BRIDGE_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --bridge-only) BRIDGE_ONLY=1 ;;
    -h|--help)
      echo "Usage: bash scripts/uninstall.sh [--bridge-only]"
      echo ""
      echo "  (no flags)        Remove everything — both browser and bridge surfaces."
      echo "  --bridge-only     Remove only the macOS bridge (LaunchAgent + .app + symlink),"
      echo "                    leaving the browser-only install (daemon, CLI, extension,"
      echo "                    native messaging manifests) intact. Effectively downgrades"
      echo "                    a full install to browser-only."
      exit 0 ;;
    *)
      echo "Unknown flag: $arg" >&2
      echo "Use 'bash scripts/uninstall.sh --help' for usage." >&2
      exit 1 ;;
  esac
done

if [[ "$PLATFORM" == Linux ]]; then
  LINUX_SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
  LINUX_REMOVE_MODE=--uninstall-all
  [[ "$BRIDGE_ONLY" != 1 ]] || LINUX_REMOVE_MODE=--uninstall
  bash "$LINUX_SCRIPT_DIR/install-desktop-linux.sh" "$LINUX_REMOVE_MODE"
  [[ "$BRIDGE_ONLY" != 1 ]] || exit 0
  LINUX_ROOT="$(cd "$LINUX_SCRIPT_DIR/.." && pwd)"
  # A browser-only install runs the CLI from this folder; remove the skill links adopted from it.
  if [[ -x "$LINUX_ROOT/dist/interceptor" && -f "$LINUX_ROOT/dist/skills/interceptor-browser/SKILL.md" ]]; then
    "$LINUX_ROOT/dist/interceptor" skills unadopt --all --owned-root "$LINUX_ROOT/dist/skills" >/dev/null
  fi
  LINUX_MANIFEST="$LINUX_ROOT/daemon/.generated/com.interceptor.host.json"
  for manifest in "$HOME/.config/google-chrome/NativeMessagingHosts/com.interceptor.host.json" "$HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.interceptor.host.json"; do
    if [[ -L "$manifest" && "$(readlink "$manifest")" == "$LINUX_MANIFEST" ]]; then rm -f "$manifest"; fi
  done
  echo "Linux uninstall complete. Foreign processes and registrations were preserved."
  exit 0
fi

USER_HOME="${USER_HOME_OVERRIDE:-$HOME}"
CURRENT_USER="${SUDO_USER:-$(id -un)}"
# Honor sudo: prefer the GUI user's home so we clean per-user files even when
# uninstall is run as root.
if [[ -n "${SUDO_USER:-}" && -d "/Users/$SUDO_USER" ]]; then
  USER_HOME="/Users/$SUDO_USER"
fi

PATH_MARKER_START="# >>> interceptor path >>>"
PATH_MARKER_END="# <<< interceptor path <<<"

# Bridge runtime files: the current user's temp dir (Platform.runtimeDir) plus
# the legacy /tmp paths a pre-0.26 bridge used. Resolve the dir as the real user
# when this script runs under sudo.
if [[ "$PLATFORM" == "Darwin" ]]; then
  USER_RUNTIME_DIR="$(sudo -u "$CURRENT_USER" /usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null || /usr/bin/getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo /tmp)"
else
  USER_RUNTIME_DIR="${TMPDIR:-/tmp}"
fi
USER_RUNTIME_DIR="${USER_RUNTIME_DIR%/}"
remove_bridge_runtime_files() {
  rm -f /tmp/interceptor-bridge.sock /tmp/interceptor-bridge.pid /tmp/interceptor-bridge.lock
  rm -f "$USER_RUNTIME_DIR"/interceptor-bridge.sock "$USER_RUNTIME_DIR"/interceptor-bridge.pid "$USER_RUNTIME_DIR"/interceptor-bridge.lock
}

# The person's macros, records and saved proofs stay. The rest of the folder is ours and goes.
remove_user_folder() {
  local dir="$1" name kept=()
  # Somebody keeps this folder elsewhere: the link goes, and nothing behind it is touched.
  if [[ -L "$dir" ]]; then rm -f "$dir"; echo "    removed the link $dir; the folder it pointed to is as it was"; return 0; fi
  for name in macros records proof; do
    [[ -d "$dir/$name" && -n "$(ls -A "$dir/$name")" ]] && kept+=("$name")
  done
  if [[ ${#kept[@]} -eq 0 ]]; then rm -rf "$dir"; return 0; fi
  for name in "$dir"/* "$dir"/.[!.]*; do
    [[ -e "$name" || -L "$name" ]] || continue
    case " ${kept[*]} " in *" $(basename "$name") "*) ;; *) rm -rf "$name" || echo "    could not remove $name" ;; esac
  done
  echo "    kept what you made: ${kept[*]} in $dir"
  echo "    delete that folder yourself if you no longer want it"
}

# ── Bridge-only path (downgrade) ──────────────────────────────────────────────
if [[ "$BRIDGE_ONLY" == "1" ]]; then
  echo "==> Downgrading to browser-only mode (--bridge-only)..."

  echo "==> Stopping bridge process..."
  pkill -f "interceptor-bridge" 2>/dev/null || true
  remove_bridge_runtime_files

  echo "==> Removing bridge LaunchAgent..."
  TARGET_UID="$(id -u "$CURRENT_USER" 2>/dev/null || echo "")"
  if [[ -n "$TARGET_UID" ]]; then
    launchctl bootout "gui/$TARGET_UID/com.interceptor.bridge" 2>/dev/null || true
  fi
  rm -f "$USER_HOME/Library/LaunchAgents/com.interceptor.bridge.plist"
  if [[ -e "/Library/LaunchAgents/com.interceptor.bridge.plist" ]]; then
    rm -f "/Library/LaunchAgents/com.interceptor.bridge.plist" 2>/dev/null && \
      echo "    removed /Library/LaunchAgents/com.interceptor.bridge.plist" || \
      echo "    /Library/LaunchAgents/com.interceptor.bridge.plist — re-run with sudo"
  fi

  echo "==> Removing bridge .app bundle and symlinks..."
  if [[ -e "$USER_HOME/.local/share/interceptor/interceptor-bridge.app" ]]; then
    rm -rf "$USER_HOME/.local/share/interceptor/interceptor-bridge.app"
  fi
  # If the .local/share/interceptor dir is now empty, drop it.
  rmdir "$USER_HOME/.local/share/interceptor" 2>/dev/null || true
  rm -f "$USER_HOME/.local/bin/interceptor-bridge"
  if [[ -e "/Applications/interceptor-bridge.app" ]]; then
    rm -rf "/Applications/interceptor-bridge.app" 2>/dev/null && \
      echo "    removed /Applications/interceptor-bridge.app" || \
      echo "    /Applications/interceptor-bridge.app — re-run with sudo"
  fi
  if [[ -e "/usr/local/bin/interceptor-bridge" ]]; then
    rm -f "/usr/local/bin/interceptor-bridge" 2>/dev/null || true
  fi

  echo ""
  echo "Bridge removed. Browser-only install remains intact."
  echo "Verify with: interceptor status   (expect 'mode: browser-only')"
  exit 0
fi

# ── Full uninstall (default) ──────────────────────────────────────────────────
echo "==> Stopping interceptor processes..."
pkill -f "interceptor-daemon" 2>/dev/null || true
pkill -f "interceptor-bridge" 2>/dev/null || true

echo "==> Removing runtime files..."
rm -f /tmp/interceptor.sock /tmp/interceptor.pid /tmp/interceptor.lock
rm -f "$USER_RUNTIME_DIR"/interceptor.sock "$USER_RUNTIME_DIR"/interceptor.pid "$USER_RUNTIME_DIR"/interceptor.lock
remove_bridge_runtime_files

echo "==> Removing native messaging manifests..."
rm -f "$USER_HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.interceptor.host.json"
rm -f "$USER_HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.interceptor.host.json"
rm -f "$USER_HOME/Library/Application Support/Google/ChromeForTesting/NativeMessagingHosts/com.interceptor.host.json"
rm -f "$USER_HOME/Library/Application Support/Chromium/NativeMessagingHosts/com.interceptor.host.json"
rm -f "$USER_HOME/.config/google-chrome/NativeMessagingHosts/com.interceptor.host.json"
rm -f "$USER_HOME/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/com.interceptor.host.json"

# Dev install — clean repo-relative generated dir if present
if [[ -d "$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)/daemon/.generated" ]]; then
  rm -rf "$(cd "$(dirname "$0")/.." && pwd)/daemon/.generated"
fi

echo "==> Removing extension metadata from old installs if present..."
for ext_id in gomcpnagjjlhehnkoobkjgnkbleiooed hkjbaciefhhgekldhncknbjkofbpenng; do
  rm -f "$USER_HOME/Library/Application Support/Google/Chrome/External Extensions/$ext_id.json"
  rm -f "$USER_HOME/Library/Application Support/BraveSoftware/Brave-Browser/External Extensions/$ext_id.json"
done

echo "==> Removing bridge LaunchAgent (both system and per-user paths)..."
TARGET_UID="$(id -u "$CURRENT_USER" 2>/dev/null || echo "")"
if [[ -n "$TARGET_UID" ]]; then
  launchctl bootout "gui/$TARGET_UID/com.interceptor.bridge" 2>/dev/null || true
fi
rm -f "$USER_HOME/Library/LaunchAgents/com.interceptor.bridge.plist"
# pkg install puts the LaunchAgent here (system-wide, root-owned)
if [[ -e "/Library/LaunchAgents/com.interceptor.bridge.plist" ]]; then
  rm -f "/Library/LaunchAgents/com.interceptor.bridge.plist" 2>/dev/null && \
    echo "    removed /Library/LaunchAgents/com.interceptor.bridge.plist" || \
    echo "    /Library/LaunchAgents/com.interceptor.bridge.plist — re-run with sudo"
fi

echo "==> Removing per-user bridge .app bundle and symlinks..."
if [[ -e "$USER_HOME/.local/share/interceptor/interceptor-bridge.app" ]]; then
  rm -rf "$USER_HOME/.local/share/interceptor/interceptor-bridge.app"
fi
rmdir "$USER_HOME/.local/share/interceptor" 2>/dev/null || true
rm -f "$USER_HOME/.local/bin/interceptor-bridge"

if [[ "$PLATFORM" == "Darwin" ]]; then
  echo "==> Removing pkg-installed system files (requires sudo to fully clean)..."
  if [[ -e "/Applications/interceptor-bridge.app" ]]; then
    rm -rf "/Applications/interceptor-bridge.app" 2>/dev/null && \
      echo "    removed /Applications/interceptor-bridge.app" || \
      echo "    /Applications/interceptor-bridge.app — re-run with sudo"
  fi
  if [[ -e "/usr/local/bin/interceptor" ]]; then
    rm -f "/usr/local/bin/interceptor" 2>/dev/null && \
      echo "    removed /usr/local/bin/interceptor" || \
      echo "    /usr/local/bin/interceptor — re-run with sudo"
  fi
  if [[ -e "/usr/local/bin/interceptor-bridge" ]]; then
    rm -f "/usr/local/bin/interceptor-bridge" 2>/dev/null || true
  fi
  for browser_dir in "/Library/Google/Chrome" "/Library/Google/ChromeForTesting" "/Library/Application Support/Chromium" "/Library/Microsoft/Edge"; do
    rm -f "$browser_dir/NativeMessagingHosts/com.interceptor.host.json" 2>/dev/null || true
    # Only folders that are empty now.
    rmdir "$browser_dir/NativeMessagingHosts" "$browser_dir" 2>/dev/null || true
  done
  rmdir "/Library/Google" "/Library/Microsoft" 2>/dev/null || true
  if [[ -e "/Library/Application Support/Interceptor" ]]; then
    rm -rf "/Library/Application Support/Interceptor" 2>/dev/null && \
      echo "    removed /Library/Application Support/Interceptor" || \
      echo "    /Library/Application Support/Interceptor — re-run with sudo"
  fi

  # Forget the package receipts so a future reinstall starts clean.
  pkgutil --pkgs 2>/dev/null | grep -E '^com\.interceptor\.' | while read -r p; do
    pkgutil --forget "$p" >/dev/null 2>&1 || true
  done
fi

echo "==> Removing Interceptor's own files in $USER_HOME/.interceptor..."
# As the person, not as root: the folder is theirs, and what stands at that path can change while this runs.
if [[ "$(id -u)" == "0" && -n "${SUDO_USER:-}" ]]; then
  sudo -u "$SUDO_USER" /bin/bash -euo pipefail -c "$(declare -f remove_user_folder); remove_user_folder \"\$1\"" _ "$USER_HOME/.interceptor" \
    || echo "    some files in $USER_HOME/.interceptor could not be removed"
else
  remove_user_folder "$USER_HOME/.interceptor"
fi

echo "==> Removing legacy shell PATH hooks if present..."
for target in "$USER_HOME/.zprofile" "$USER_HOME/.zshrc" "$USER_HOME/.bash_profile" "$USER_HOME/.bashrc"; do
  [[ -f "$target" ]] || continue
  perl -0pi -e "s/\\Q$PATH_MARKER_START\\E.*?\\Q$PATH_MARKER_END\\E\\n?//sg" "$target"
done

echo ""
echo "Interceptor uninstalled."
echo ""
echo "Remove the browser extension manually if it is still present:"
echo "  Brave:  brave://extensions/"
echo "  Chrome: chrome://extensions/"
