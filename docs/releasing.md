# Releasing

Pushing a tag matching the package version runs `.github/workflows/release.yml`. Prefix the version in `package.json` with `v`. The workflow builds macOS (Apple silicon and Intel), Windows and Linux, and publishes them as one GitHub Release. Installed copies update from there.

To release, set the version and push its tag:

```sh
npm version 0.3.0
git push --follow-tags
```

`npm version` updates `package.json` and `package-lock.json`, commits the change and creates the matching tag.

## Signing

With all six secrets set, the workflow signs macOS builds with a Developer ID and sends them to Apple for notarization. The repository named in `distribution.json` requires all six. A different repository can publish an unsigned Mac build with all six secrets unset. A partial set stops the release.

| Secret | What it holds |
| --- | --- |
| `MAC_CERTIFICATE` | The Developer ID Application certificate with its private key, as a base64 `.p12` |
| `MAC_CERTIFICATE_PASSWORD` | The password chosen when exporting the `.p12` |
| `APPLE_TEAM_ID` | The Team ID from the Apple Developer account's Membership page |
| `APPLE_API_KEY_P8` | The contents of the App Store Connect API key file |
| `APPLE_API_KEY_ID` | That key's Key ID |
| `APPLE_API_ISSUER` | The Issuer ID shown above the keys list |

To create them, with a paid Apple Developer Program membership:

1. In Xcode, open **Settings → Accounts → Manage Certificates → + → Developer ID Application**. Only the account holder can create one.
2. In Keychain Access, under **My Certificates**, export "Developer ID Application: …" as a `.p12` with a password.
3. In App Store Connect, open **Users and Access → Integrations → Team Keys** and create a key with **Developer** access. The `.p8` file downloads only once.
4. Set the secrets. Commands without input ask for the value.

```sh
base64 -i DeveloperID.p12 | gh secret set MAC_CERTIFICATE
gh secret set MAC_CERTIFICATE_PASSWORD
gh secret set APPLE_TEAM_ID
gh secret set APPLE_API_KEY_P8 < AuthKey_XXXXXXXXXX.p8
gh secret set APPLE_API_KEY_ID
gh secret set APPLE_API_ISSUER
```

Then delete the `.p12` and keep the `.p8` somewhere safe.

Windows builds are not signed yet. Linux packages are not signed.

## Checking a download

Every installer and package in a release has a build provenance attestation. It is a record, signed through GitHub, that the release workflow built the file from the tagged commit. Check a file with the [GitHub CLI](https://cli.github.com):

```sh
gh attestation verify Endurance-0.3.0-arm64.dmg --repo stellarsteader/endurance
```
