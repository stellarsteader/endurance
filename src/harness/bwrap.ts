/**
 * Linux sandbox (bubblewrap) with the macOS profile's guarantees:
 * - the system is read-only; only Read & write folders and the command's temp folder are writable;
 * - No access folders, credentials, app data and secrets files are covered by an unreadable placeholder;
 * - agent commands get an empty home with only the project, startup files and toolchains mounted back;
 * - /run/user/<uid> is covered, since its D-Bus and systemd sockets can start programs outside the sandbox;
 * - offline, the network namespace is new and name-lookup services are covered.
 * Limit: bwrap hides by path, so a secrets file the command creates or renames after it starts stays readable to it.
 */
import { execFile } from "node:child_process";
import { chmodSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { protectedPaths } from "./protected-paths";
import { secretFiles } from "./secret-files";
import { within } from "../lib/workspace-policy";
import type { SandboxPaths } from "./shell";

/** Fixed paths, so a folder early on PATH cannot stand in for bwrap. */
const BWRAP = ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap", "/run/current-system/sw/bin/bwrap"];
/** Same as the terminal's start timeout in terminal-ipc. */
const PROBE_MS = 10_000;
/** Services that resolve names for a caller, so offline they would still let a lookup carry data out. */
const NAME_SERVICES = ["/run/systemd/resolve", "/run/nscd", "/var/run/nscd", "/run/avahi-daemon/socket", "/run/dbus/system_bus_socket"];

export interface Cover {
  path: string;
  directory: boolean;
}

/** Mode 000, so reading a covered path fails instead of looking empty. */
export interface Placeholders {
  directory: string;
  file: string;
}

export interface BwrapInput extends SandboxPaths {
  homeReadable?: string[];
  covers: Cover[];
  /** Certificate bundles that hold only public certificates: readable, never writable. */
  certificates?: string[];
  placeholders: Placeholders;
  cwd: string;
  /** Keeps the host's /dev/pts so the shell's tty keeps its name (password prompts need it). */
  terminal?: boolean;
}

const depth = (item: string) => item.split("/").filter(Boolean).length;

/** Later mounts cover earlier ones, so order matters. */
export function bwrapArgs(input: BwrapInput): string[] {
  const args = ["--die-with-parent", "--unshare-all", ...(input.network ? ["--share-net"] : []), "--ro-bind", "/", "/", "--dev", "/dev"];
  if (input.terminal) args.push("--dev-bind-try", "/dev/pts", "/dev/pts");
  args.push("--proc", "/proc", "--tmpfs", "/tmp");
  if (input.closeHome) args.push("--tmpfs", input.home);
  const allowed = input.writeScope ?? input.writable;
  const writable = (item: string) => !input.planning && allowed.includes(item) &&
    input.writable.some((root) => within(root, item)) && !input.readOnly.some((other) => within(other, item)) &&
    !input.projects.some((root) => !input.writable.includes(root) && within(root, item));
  const homeReadable = input.closeHome ? (input.homeReadable ?? []).filter((item) => !input.projects.some((root) => within(root, item))) : [];
  const mounts = [...new Set([...homeReadable, ...input.projects, ...input.writable, ...allowed, ...input.readOnly, input.tmp])].sort((a, b) => depth(a) - depth(b));
  for (const item of mounts) {
    if (item === input.tmp) args.push("--bind", item, item);
    else args.push(writable(item) ? "--bind-try" : "--ro-bind-try", item, item);
  }
  for (const cover of input.covers) args.push("--ro-bind", cover.directory ? input.placeholders.directory : input.placeholders.file, cover.path);
  for (const file of input.certificates ?? []) args.push("--ro-bind-try", file, file);
  // Last, since mount points inside need a writable parent. Skipped where a project mount replaced the folder.
  const replaced = (item: string) => mounts.some((mount) => within(mount, item)) || input.covers.some((cover) => within(cover.path, item));
  if (!replaced("/tmp")) args.push("--remount-ro", "/tmp");
  if (input.closeHome && !replaced(input.home)) args.push("--remount-ro", input.home);
  if (input.planning || input.writeScope !== undefined) args.push("--remount-ro", "/proc", "--remount-ro", "/dev", "--remount-ro", "/dev/pts");
  args.push("--chdir", input.cwd);
  return args;
}

export async function makePlaceholders(tmp: string): Promise<Placeholders> {
  const directory = path.join(tmp, ".no-access");
  const file = path.join(tmp, ".no-access-file");
  await mkdir(directory);
  await writeFile(file, "");
  await chmod(directory, 0);
  await chmod(file, 0);
  return { directory, file };
}

/** A mode-000 folder cannot be emptied, so this runs before the temp folder is removed. */
export function releasePlaceholders(tmp: string) {
  for (const name of [".no-access", ".no-access-file"]) {
    try {
      chmodSync(path.join(tmp, name), 0o700);
    } catch {
      // Not made, or already gone.
    }
  }
}

const exists = (item: string) => lstat(item).then(() => true, () => false);

/** Resolves links, since a mount follows them. */
async function coverOf(item: string): Promise<Cover | undefined> {
  try {
    const real = await realpath(item);
    return { path: real, directory: (await stat(real)).isDirectory() };
  } catch {
    return undefined;
  }
}

/** A cover inside another is dropped: bwrap cannot make its mount point inside an unreadable placeholder. */
export async function findCovers(paths: SandboxPaths, privateDirs: string[], homeReadable: string[]): Promise<{ covers: Cover[]; certificates: string[] }> {
  const readable = (await Promise.all(homeReadable.map(async (item) => ((await exists(item)) ? item : undefined)))).filter((item): item is string => Boolean(item));
  const roots = [...paths.projects, ...readable, paths.tmp];
  const shown = (item: string) => !paths.closeHome || !within(paths.home, item) || roots.some((root) => within(root, item));
  const session = [process.env.XDG_RUNTIME_DIR, `/run/user/${os.userInfo().uid}`].filter((item): item is string => Boolean(item && path.isAbsolute(item)));
  const protectedAccess = protectedPaths(paths.projects.filter((project) => !paths.blocked.some((root) => within(root, project))), paths.home, "linux");
  const named = [...paths.blocked, ...session, ...(paths.network ? [] : NAME_SERVICES)];
  const privateCovers = async (item: string, grants: string[]): Promise<Cover[]> => {
    if (grants.some((root) => within(root, item))) return [];
    if (!grants.some((root) => within(item, root))) {
      const cover = await coverOf(item);
      return cover && !grants.some((root) => within(root, cover.path)) ? [cover] : [];
    }
    const entries = await readdir(item, { withFileTypes: true });
    return (await Promise.all(entries.map((entry) => privateCovers(path.join(item, entry.name), grants)))).flat();
  };
  const privateCoverList = await Promise.all(privateDirs.map((item) => privateCovers(item, protectedAccess.exceptionsFor(item))));
  const covers = [...await Promise.all(named.map(coverOf)), ...privateCoverList.flat()]
    .filter((cover): cover is Cover => Boolean(cover && shown(cover.path)));
  const { secrets, certificates } = await secretFiles(paths.projects, paths.blocked, protectedAccess);
  covers.push(...secrets);
  if (paths.closeHome) {
    const items = await readdir(paths.home, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const full = path.join(paths.home, item.name);
      if (roots.some((root) => within(full, root) || within(root, full))) continue;
      covers.push({ path: full, directory: item.isDirectory() });
    }
  }
  const kept: Cover[] = [];
  for (const cover of covers.sort((a, b) => depth(a.path) - depth(b.path)))
    if (!kept.some((outer) => within(outer.path, cover.path))) kept.push(cover);
  return { covers: kept, certificates: certificates.filter((file) => !kept.some((cover) => within(cover.path, file))) };
}

let found: string | undefined;

/** Throws instead of letting commands run unsandboxed. Failures are not cached, so a fix applies at the next command. */
export async function linuxSandbox(): Promise<string> {
  if (found) return found;
  const bwrap = (await Promise.all(BWRAP.map(async (item) => ((await exists(item)) ? item : undefined)))).find(Boolean);
  if (!bwrap)
    throw new Error(
      "The sandbox for commands and the terminal on Linux needs bubblewrap, which is not installed. Install it with your package manager, such as sudo apt install bubblewrap, sudo dnf install bubblewrap or sudo pacman -S bubblewrap. Then try again."
    );
  const problem = await new Promise<string | undefined>((resolve) =>
    execFile(bwrap, ["--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/sh", "-c", ":"], { timeout: PROBE_MS }, (error, _stdout, stderr) =>
      resolve(error ? (String(stderr).trim().split("\n")[0] || error.message).slice(0, 200) : undefined)
    )
  );
  if (problem)
    throw new Error(
      `bubblewrap could not start a sandbox here (${problem}). It needs user namespaces, which the system may turn off, as AppArmor does on Ubuntu 24.04 and later. See Linux in docs/platforms.md, then try again.`
    );
  found = bwrap;
  return bwrap;
}
