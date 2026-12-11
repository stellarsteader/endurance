import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

export async function capture(page, filename) {
  const directory = process.env.SMOKE_SCREENSHOTS;
  if (!directory) return;
  const path = join(directory, filename);
  await mkdir(dirname(path), { recursive: true });
  await page.screenshot({ path });
}
