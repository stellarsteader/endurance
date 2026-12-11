/**
 * Secrets files in the project folders, found by walking every folder, and the certificate bundles among them that
 * hold only public certificates. Linux hides the secrets from a command by path (./bwrap). macOS matches them by
 * pattern at each access (./shell sandboxProfile), and both let the verified bundles be read but not changed.
 */
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import ignore from "ignore";
import { SECRET_PATTERNS } from "./workspace-tools";
import { protectedPaths, protectedRealpath, type ProtectedPaths } from "./protected-paths";
import { within } from "../lib/workspace-policy";

export interface SecretPath {
  path: string;
  directory: boolean;
}

const rules = ignore().add(SECRET_PATTERNS);
/** Whether a path, relative to the folder above its project folder (as workspace-tools measures it), is a secret. */
function secret(relative: string, directory: boolean) {
  try {
    return rules.ignores(relative) || (directory && rules.ignores(`${relative}/`));
  } catch {
    return false;
  }
}

/** Larger than any CA bundle in use (certifi's and the systems' are under 300 KB), so a big file is not read. */
const MOST_CERTIFICATE_BYTES = 2 * 1024 * 1024;
const PUBLIC_BLOCKS = new Set(["CERTIFICATE", "TRUSTED CERTIFICATE", "X509 CRL"]);

/** Whether a PEM file holds certificates and nothing else: public data, such as the CA bundle HTTPS clients read. */
export async function publicCertificates(file: string) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MOST_CERTIFICATE_BYTES) return false;
    const handle = await open(file, "r");
    const text = await handle.readFile("utf8").finally(() => handle.close());
    const blocks = [...text.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----/g)].map((match) => match[1]);
    return blocks.length > 0 && blocks.every((block) => PUBLIC_BLOCKS.has(block)) && !/PRIVATE KEY/.test(text);
  } catch {
    return false;
  }
}

/** Every secrets file and folder under the roots, outside `skip`, with the verified certificate bundles kept apart. */
export async function secretFiles(roots: string[], skip: string[], protection: ProtectedPaths = protectedPaths(roots.filter((root) => !skip.some((other) => within(other, root))))): Promise<{ secrets: SecretPath[]; certificates: string[] }> {
  const secrets: SecretPath[] = [];
  const certificates: string[] = [];
  for (const candidate of roots) {
    if (protection.denies(candidate) || skip.some((other) => within(other, candidate))) continue;
    const root = protection.roots.length ? await protectedRealpath(candidate, protection).catch(() => undefined) : candidate;
    if (!root || skip.some((other) => within(other, root))) continue;
    const chosen = protection.selected(root);
    const base = chosen ? root : path.dirname(root);
    if (!chosen && secret(path.relative(base, root), true)) {
      secrets.push({ path: root, directory: true });
      continue;
    }
    const walk = async (directory: string): Promise<void> => {
      let items;
      try {
        items = await readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const item of items) {
        // A link is left as it is: what it leads to is covered where it lives, if anywhere.
        if (item.isSymbolicLink()) continue;
        const full = path.join(directory, item.name);
        if (protection.denies(full) || skip.some((other) => within(other, full))) continue;
        const relative = path.relative(base, full);
        if (item.isDirectory()) {
          if (secret(relative, true)) secrets.push({ path: full, directory: true });
          else await walk(full);
        } else if (secret(relative, false)) {
          if (item.name.toLowerCase().endsWith(".pem") && (await publicCertificates(full))) certificates.push(full);
          else secrets.push({ path: full, directory: false });
        }
      }
    };
    await walk(root);
  }
  return { secrets, certificates };
}
