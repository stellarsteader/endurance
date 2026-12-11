import os from "node:os";
import path from "node:path";
import { lstat, readlink } from "node:fs/promises";
import distribution from "../../distribution.json";
import { within } from "../lib/workspace-policy";

const APP_NAMES = [distribution.name, distribution.development.name];

/** The person's credentials and other apps' data, which no sandboxed command reads (macOS and Linux). */
export function protectedRoots(home: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env) {
  if (platform !== "darwin" && platform !== "linux") return [];
  const join = path.posix.join;
  const inHome = (items: string[]) => items.map((item) => join(home, item));
  const shared = inHome([".ssh", ".aws", ".gnupg", ".config/gh", ".kube", ".docker"]);
  if (platform === "darwin")
    return [
      ...shared,
      ...inHome([
        "Library/Containers",
        "Library/Group Containers",
        "Library/Keychains",
        "Library/Cookies",
        ...APP_NAMES.map((name) => `Library/Application Support/${name}`),
        "Library/Application Support/Google/Chrome",
        "Library/Application Support/Firefox",
        "Library/Safari",
      ]),
    ];
  const folder = (value: string | undefined, fallback: string) => (value && path.posix.isAbsolute(value) ? value : join(home, fallback));
  const config = folder(env.XDG_CONFIG_HOME, ".config");
  const data = folder(env.XDG_DATA_HOME, ".local/share");
  return [
    ...shared,
    ...APP_NAMES.map((name) => join(config, name)),
    join(data, "keyrings"),
    join(home, ".pki"),
    join(config, "google-chrome"),
    join(config, "chromium"),
    join(config, "microsoft-edge"),
    join(config, "BraveSoftware"),
    join(home, ".mozilla"),
    join(home, "snap/firefox"),
    join(home, "snap/chromium"),
    join(home, ".var/app/org.mozilla.firefox"),
    join(home, ".var/app/com.google.Chrome"),
    join(home, ".var/app/org.chromium.Chromium"),
  ];
}

export const PROTECTED_FOLDER = "Endurance blocks access to this protected folder unless it is added to the project.";

export function protectedPaths(projects: readonly string[], home = os.homedir(), platform = process.platform, env = process.env) {
  const roots = protectedRoots(home, platform, env);
  const under = (root: string, item: string) => platform === "darwin"
    ? within(root.toLowerCase(), item.toLowerCase())
    : within(root, item);
  const exceptionsFor = (root: string) => projects.filter((project) => under(root, project));
  const denies = (item: string) => roots.some((root) => under(root, item) && !exceptionsFor(root).some((project) => within(project, item)));
  const selected = (item: string) => roots.some((root) => exceptionsFor(root).includes(item));
  const parents = new Set<string>();
  for (const root of roots) {
    for (let parent = path.dirname(root); parent !== path.dirname(parent); parent = path.dirname(parent)) parents.add(parent);
  }
  return { roots, exceptionsFor, denies, selected, parents, platform };
}
export type ProtectedPaths = ReturnType<typeof protectedPaths>;

/**
 * Check symlink targets before following them. A lexical path check after realpath is too late to avoid
 * touching another app's container. Only metadata on the way to an explicitly selected root may pass.
 */
export async function protectedRealpath(target: string, protection: ProtectedPaths): Promise<string> {
  const check = (item: string) => {
    if (protection.denies(item)) throw Object.assign(new Error(PROTECTED_FOLDER), { code: "ENDURANCE_PROTECTED", path: item });
  };
  const walk = async (whole: string, visited: Set<string>): Promise<string> => {
    const anchor = path.parse(whole).root;
    const segments = path.relative(anchor, whole).split(path.sep).filter(Boolean);
    let current = anchor;
    for (const [index, name] of segments.entries()) {
      const next = path.join(current, name);
      if (protection.denies(next) && !protection.roots.some((root) =>
        protection.exceptionsFor(root).some((project) => within(next, project) && within(project, whole)))) check(next);
      const stat = await lstat(next).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!stat) return whole;
      if (stat.isSymbolicLink()) {
        if (visited.has(next)) throw Object.assign(new Error("Too many symbolic links."), { code: "ELOOP" });
        visited.add(next);
        return walk(path.resolve(current, await readlink(next), ...segments.slice(index + 1)), visited);
      }
      current = next;
    }
    return current;
  };
  check(target);
  return walk(target, new Set());
}
