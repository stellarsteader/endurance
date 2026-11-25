import distribution from "../distribution.json";

// Defined by electron.vite.config.ts. Without the build (tests, scripts) the defaults apply.
declare const __ENDURANCE_REPOSITORY__: string | undefined;
declare const __ENDURANCE_SIGNED__: boolean | undefined;

/** The GitHub repository this build updates from. */
export const REPOSITORY = typeof __ENDURANCE_REPOSITORY__ === "string" ? __ENDURANCE_REPOSITORY__ : distribution.repository;

/** Whether release.yml signed this build. macOS installs an update only over a signed copy. */
export const SIGNED = typeof __ENDURANCE_SIGNED__ === "boolean" ? __ENDURANCE_SIGNED__ : false;
