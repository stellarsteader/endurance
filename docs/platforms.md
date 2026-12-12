# Platforms

|  | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Installer | `.dmg` (Apple silicon or Intel) | `.exe` | `.AppImage`, `.deb` or `.rpm` |
| Updates | In the app | In the app | AppImage in the app, deb and rpm through the package manager |
| Agent commands | Sandboxed | Not sandboxed, each one asks first | Sandboxed with bubblewrap |
| Terminal | Sandboxed or full access | Full access | Sandboxed or full access |
| Data folder | `~/Library/Application Support/Endurance` | `%APPDATA%\Endurance` | `~/.config/Endurance` |

After installing, start a model runtime such as Ollama or LM Studio. Endurance finds local runtimes by itself. Connect any other server with **Add server**.

Endurance updates itself from **Settings → General → Updates**.

## macOS

Releases are signed and notarized.  
Copies built from source or from a fork may be unsigned.  
If macOS blocks an unsigned copy, open it once, then choose **Open Anyway** in **System Settings → Privacy & Security**.

If macOS reports that the app is damaged, clear the download flag on a copy you trust:

```sh
xattr -dr com.apple.quarantine /Applications/Endurance.app
```

## Windows

The installer is not code-signed yet.  
When SmartScreen appears, choose **More info → Run anyway**.

Windows has no command sandbox.  
The agent's commands run in PowerShell, and each one needs your approval unless the chat is in Full access.

## Linux

### Install

In the download folder, run the command for your package.

```sh
chmod +x Endurance-*.AppImage
sudo apt install ./Endurance-*.deb
sudo dnf install ./Endurance-*.rpm
```

The AppImage updates in the app.  
To update a deb or rpm install, install the new package the same way.

### Sandbox

Agent commands and the sandboxed terminal require [bubblewrap](https://github.com/containers/bubblewrap).

| Distribution | Command |
| --- | --- |
| Debian, Ubuntu | `sudo apt install bubblewrap` |
| Fedora | `sudo dnf install bubblewrap` |
| Arch | `sudo pacman -S bubblewrap` |

Ubuntu 24.04 and later restrict the user namespaces bubblewrap needs. Allow them with an AppArmor profile:

```sh
sudo tee /etc/apparmor.d/bwrap <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

On Linux, secret files such as `.env` are hidden from a command only if they exist when it starts.
