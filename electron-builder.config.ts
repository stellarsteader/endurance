import type { Configuration } from "electron-builder";
import distribution from "./distribution.json";

// A fork's release builds update from the fork.
const repository = process.env.GITHUB_REPOSITORY || distribution.repository;
const [owner, repo] = repository.split("/");

const config: Configuration = {
  appId: distribution.id,
  productName: distribution.name,
  artifactName: `${distribution.name}-\${version}-\${arch}.\${ext}`,
  directories: { output: "release" },
  files: [
    "out/**",
    "package.json",
    "!node_modules/**",
    // The terminal's PTY (electron/terminal-host) is the one dependency loaded at run time: a prebuilt N-API binary, so
    // it is not rebuilt for Electron. Its binary and spawn-helper (which it executes) cannot run from inside the asar.
    "node_modules/@lydell/node-pty/**",
    "node_modules/@lydell/node-pty-*/**",
  ],
  asarUnpack: ["node_modules/@lydell/node-pty-*/prebuilds/**"],
  npmRebuild: false,
  // History is encrypted with a key the system keychain gives only to this app. These switches would let another
  // program run this binary as Node or attach a debugger and be handed that key, so they are off.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
  },
  // Where installed apps look for a newer version. electron-builder writes the latest*.yml update files next to the
  // installers and app-update.yml into the app; release.yml uploads them to the tag's GitHub Release.
  publish: { provider: "github", owner, repo },
  extraResources: [
    { from: "node_modules/pretendard/dist/LICENSE.txt", to: "licenses/Pretendard-OFL.txt" },
    { from: "LICENSE", to: "licenses/LICENSE" },
    { from: "src/harness/vendor/LICENSE", to: "licenses/endurance-core-LICENSE" },
  ],
  mac: {
    category: "public.app-category.productivity",
    icon: "resources/icons/icon.icns",
    // The dmg is for first installs. The zip is what macOS's updater (Squirrel.Mac) installs from.
    // No architecture here: one listed on a target is built even when the command asks for another.
    target: ["dmg", "zip"],
    darkModeSupport: true,
    // Unsigned unless a command passes an identity: package:mac:local and release.yml do.
    identity: null,
    entitlements: "resources/entitlements.mac.plist",
    entitlementsInherit: "resources/entitlements.mac.plist",
    extendInfo: {
      NSUserNotificationAlertStyle: "alert",
      NSMicrophoneUsageDescription: `Record voice messages in ${distribution.name}.`,
      NSLocalNetworkUsageDescription: "Endurance connects to model servers on your local network.",
      NSDocumentsFolderUsageDescription: "The agent and terminal read and change files in Documents folders you add to a project.",
      NSDesktopFolderUsageDescription: "The agent and terminal read and change files in Desktop folders you add to a project.",
      NSDownloadsFolderUsageDescription: "The agent and terminal read and change files in Downloads folders you add to a project.",
      NSRemovableVolumesUsageDescription: "The agent and terminal read and change files in removable drive folders you add to a project.",
      NSNetworkVolumesUsageDescription: "The agent and terminal read and change files in network drive folders you add to a project.",
      // electron-builder drops null plist keys after merging extendInfo, before signing.
      NSCameraUsageDescription: null,
      NSBluetoothAlwaysUsageDescription: null,
      NSBluetoothPeripheralUsageDescription: null,
    },
  },
  dmg: {
    title: distribution.name,
    window: { width: 540, height: 380 },
    iconSize: 128,
    // electron-builder's own background, with its arrow moved up to the middle of what shows under the title bar.
    background: "resources/dmg-background.tiff",
    contents: [
      { x: 130, y: 170 },
      { x: 410, y: 170, type: "link", path: "/Applications" },
    ],
    sign: true,
  },
  win: {
    icon: "resources/icons/icon.ico",
    target: [{ target: "nsis", arch: ["x64"] }],
  },
  linux: {
    category: "Utility",
    // A folder of NxN.png files. Without it Linux would reuse the macOS icns, which has Apple's wider margins.
    icon: "resources/icons/linux",
    maintainer: `${owner} (https://github.com/${repository})`,
    target: [
      { target: "AppImage", arch: ["x64"] },
      { target: "deb", arch: ["x64"] },
      { target: "rpm", arch: ["x64"] },
    ],
  },
};

export default config;
