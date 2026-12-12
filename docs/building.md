# Building and making your own version

## Build from source

Install [Node 24 LTS](https://nodejs.org) (npm comes with it) and Git, then:

```sh
git clone https://github.com/stellarsteader/endurance.git
cd endurance
npm ci
```

Then package for your system:

| System | Command | Result |
| --- | --- | --- |
| macOS, Apple silicon | `npm run package:mac:dir -- --arm64` | `release/mac-arm64/Endurance.app` |
| macOS, Intel | `npm run package:mac:dir -- --x64` | `release/mac/Endurance.app` |
| Windows | `npm run package:win` | installer in `release` |
| Linux | `npm run package:linux` | packages in `release` |

Each system builds only its own packages. On macOS, drag the app to Applications to keep it.

An app built with `package:mac:dir` doesn't check for updates. Install a release to get updates in the app.

## Sign your own Mac builds

`package:mac:dir` gives each build a new throwaway signature. macOS then treats every rebuild as a different app and asks again for the Keychain and the microphone. To keep one identity across rebuilds, sign with a certificate from your login keychain:

```sh
ENDURANCE_SIGNING_IDENTITY="Apple Development" npm run package:mac:local -- --arm64
```

`package:mac:local` stops if the certificate is missing. It skips Apple's timestamp and notarization. Pick a certificate:

- **Apple Development (recommended).** A free Apple ID is enough. In Xcode, open **Settings → Accounts**, add your Apple ID, then **Manage Certificates → + → Apple Development**. If you have more than one, use the full name shown by `security find-identity -v -p codesigning`.
- **Self-signed, without an Apple ID.** Run `sh scripts/create-signing-identity.sh` once and trust the certificate as it explains. The microphone permission then survives rebuilds, but the Keychain still asks after each one, because Keychain access is tied to an Apple-issued Team ID.

These builds are for your own Mac. Copies for other people come from the [release workflow](releasing.md).

## Development profile

`npm run dev` keeps its data in an `Endurance Dev` folder beside the app's data folder. Its history key is protected by the system's secure storage, separately from the app's.

- **macOS.** The key is "Endurance Dev Safe Storage" in the Keychain. The Keychain asks for the key until you choose **Always Allow**, and asks again after the repository moves or Electron is reinstalled. The development app appears as "Endurance Dev" in the Dock.
- **Windows.** The key is protected for your Windows account, and nothing asks.
- **Linux.** The key is kept in the Secret Service keyring, such as GNOME Keyring or KWallet. The keyring may ask you to unlock it.

## Make your own version

Fork the repository and set your app’s identity in `distribution.json`.

| Field | What it sets |
| --- | --- |
| `name` | The app's name, window title, data folder and keychain entry |
| `id` | The app ID that each system knows it by |
| `development` | The same two for `npm run dev` |
| `repository` | The GitHub repository that local builds update from |

With a new `name` and `id`, your version installs beside Endurance with its own data.

To publish it, push a tag matching the package version, with a `v` prefix. The release workflow builds every system and publishes to your fork's Releases. Copies installed from there update from your fork.

The repository named in `distribution.json` needs all six [macOS signing secrets](releasing.md#signing). A different repository can publish an unsigned Mac build with all six secrets unset. A partial set stops the release. An unsigned Mac build only tells you when a new version is available.

See [LICENSE](../LICENSE) for what a fork may do.
