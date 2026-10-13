import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export class UnsafeOutputPathError extends Error {}
export class ConcurrentModificationError extends Error {}

export function repoFile(repoPath: string, relativePath: string): string {
  return join(repoPath, relativePath);
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * Walks every path segment under repoPath with lstat (never stat), so a
 * symlink anywhere in the ancestor chain or at the final target is rejected
 * before any read/write touches it. lstat also reports dangling symlinks
 * correctly (stat would just throw ENOENT and miss the symlink entirely).
 *
 * This is a point-in-time check: callers still need to avoid a plain
 * recursive mkdir afterward (see ensureOutputDirectory) so an ancestor that
 * does not exist yet cannot be swapped in as a symlink between this check
 * and directory creation.
 */
export async function assertNoOutputSymlinks(repoPath: string, relativePath: string): Promise<void> {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean);
  let current = repoPath;
  for (const segment of segments) {
    current = join(current, segment);
    let entry;
    try {
      entry = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (entry.isSymbolicLink()) {
      throw new UnsafeOutputPathError(`Refusing to write through symlink at ${current}.`);
    }
  }
}

/**
 * Creates each missing ancestor directory one segment at a time instead of a
 * single recursive mkdir. Node's recursive mkdir checks existing segments
 * with stat (which follows symlinks), so it would silently create files
 * inside an ancestor that was swapped for a symlink after
 * assertNoOutputSymlinks ran. A plain, non-recursive mkdir never follows a
 * symlink at the path it creates, so a symlink planted at a not-yet-existing
 * segment surfaces as EEXIST here and is rejected by the lstat check below
 * instead of being silently entered.
 *
 * This narrows but cannot fully close the race: Node's fs/promises API has
 * no O_NOFOLLOW/openat-style primitive to keep an already-verified *existing*
 * real directory from being replaced by a symlink in the gap between this
 * function returning and the caller's write/rename/unlink. That residual
 * window is accepted as a best-effort limit for this local,
 * non-adversarial-multiuser CLI threat model.
 */
async function ensureOutputDirectory(repoPath: string, relativePath: string): Promise<void> {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean).slice(0, -1);
  let current = repoPath;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      await mkdir(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const entry = await lstat(current);
    if (entry.isSymbolicLink()) {
      throw new UnsafeOutputPathError(`Refusing to write through symlink at ${current}.`);
    }
  }
}

/**
 * Creates a brand-new managed file exclusively (O_EXCL) so a file created by
 * another process between planning and apply causes EEXIST instead of being
 * silently clobbered.
 */
export async function writeNewFile(repoPath: string, relativePath: string, content: string): Promise<void> {
  await assertNoOutputSymlinks(repoPath, relativePath);
  const path = repoFile(repoPath, relativePath);
  await ensureOutputDirectory(repoPath, relativePath);
  try {
    await writeFile(path, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new ConcurrentModificationError(`${relativePath} was created concurrently; leaving it unchanged.`);
    }
    throw error;
  }
}

/**
 * Replaces a managed file only if its on-disk content still matches the
 * snapshot taken during planning, then swaps it in atomically via rename so
 * readers never observe a partially written file.
 */
export async function replaceManagedFile(
  repoPath: string,
  relativePath: string,
  expectedCurrentContent: string,
  nextContent: string,
): Promise<void> {
  await assertNoOutputSymlinks(repoPath, relativePath);
  const path = repoFile(repoPath, relativePath);
  const currentContent = await readText(path);
  if (currentContent !== expectedCurrentContent) {
    throw new ConcurrentModificationError(`${relativePath} changed since planning; leaving it unchanged.`);
  }

  await ensureOutputDirectory(repoPath, relativePath);
  const tmpPath = `${path}.quality-tmp-${randomBytes(6).toString("hex")}`;
  await writeFile(tmpPath, nextContent, { encoding: "utf8", flag: "wx" });
  try {
    await rename(tmpPath, path);
  } catch (error) {
    await rm(tmpPath, { force: true });
    throw error;
  }
}
