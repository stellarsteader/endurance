export const MAC_FOLDER_DENIED = "macOS blocked access to this folder. Check Privacy & Security → Files and Folders in System Settings.";
export const MAC_TERMINAL_PERMISSIONS = "macOS may ask whether Endurance can access files or apps your commands use.";

export function isPermissionError(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && (error.code === "EPERM" || error.code === "EACCES"));
}

export type MicrophoneStatus = "not-determined" | "granted" | "denied" | "restricted" | "unknown";

export function microphoneFailure(name: string, status: MicrophoneStatus, platform: string) {
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || status === "denied" || status === "restricted") {
    return {
      message: platform === "darwin" ? "Microphone access was denied. Allow Endurance in Privacy & Security → Microphone."
        : platform === "win32" ? "Microphone access was denied. Allow desktop apps to use the microphone in Settings."
        : "Microphone access was denied. Check your system's microphone permissions.",
      settings: platform === "darwin" || platform === "win32",
    };
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return { message: "No microphone was found. Connect one and try again.", settings: false };
  if (name === "NotReadableError" || name === "TrackStartError") return { message: "The microphone is busy or unavailable. Close other apps using it and try again.", settings: false };
  return { message: "Could not start the microphone. Check your audio input and try again.", settings: false };
}

export function microphoneSettings(pane: unknown, platform: string) {
  if (pane !== "microphone") throw new Error("Invalid settings pane.");
  if (platform === "darwin") return {
    urls: ["x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone",
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"],
    apps: ["/System/Applications/System Settings.app", "/System/Applications/System Preferences.app"],
  };
  if (platform === "win32") return { urls: ["ms-settings:privacy-microphone"], apps: [] };
  return { urls: [], apps: [] };
}
