import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const isWsl = (env: NodeJS.ProcessEnv = process.env) => Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);

/**
 * WSL appends the Windows PATH, whose npm shims (`claude`, `codex`) pass an
 * executable check but are Windows programs, and every lookup there crosses the
 * slow /mnt mount. Only `.exe` tools such as clip.exe are taken from Windows.
 */
export function pathDirs(bin: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const skipWindows = isWsl(env) && !bin.endsWith(".exe");
  return (env.PATH ?? "").split(path.delimiter).filter((dir) => dir && !(skipWindows && dir.startsWith("/mnt/")));
}

export function onPath(bin: string): boolean {
  return pathDirs(bin).some((dir) => {
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Claude Code moves all of ~/.claude, ~/.claude.json included, under CLAUDE_CONFIG_DIR when it is set. */
export const claudeDir = (home = os.homedir()) => process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");

export const claudeJson = (home = os.homedir()) =>
  process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : path.join(home, ".claude.json");

export const codexDir = (home = os.homedir()) => process.env.CODEX_HOME || path.join(home, ".codex");

const shimCache = new Map<string, string>();

/**
 * A version manager's shim (asdf, mise) sits on PATH even where the tool is
 * not installed for the version that directory selects, and then exits at
 * once. When the shim fails there, the newest installed copy is used instead.
 */
export function runnableBin(bin: string, cwd: string, home = os.homedir()): string {
  const found = pathDirs(bin).map((dir) => path.join(dir, bin)).find((file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!found || !found.includes(`${path.sep}shims${path.sep}`)) return bin;
  const key = `${bin}\0${cwd}`;
  if (!shimCache.has(key)) {
    const works = spawnSync(found, ["--version"], { cwd, stdio: "ignore", timeout: 10_000 }).status === 0;
    shimCache.set(key, works ? bin : installedCopies(bin, home)[0] ?? bin);
  }
  return shimCache.get(key)!;
}

/** Every copy asdf or mise installed, the most recently updated first: the runtime's version says nothing about the tool's. */
export function installedCopies(bin: string, home = os.homedir()): string[] {
  const roots = [path.join(home, ".asdf", "installs"), path.join(home, ".local", "share", "mise", "installs")];
  const copies: { file: string; updated: number }[] = [];
  for (const root of roots) {
    for (const tool of safeList(root)) {
      for (const version of safeList(path.join(root, tool))) {
        const file = path.join(root, tool, version, "bin", bin);
        if (fs.existsSync(file)) copies.push({ file, updated: fs.statSync(fs.realpathSync(file)).mtimeMs });
      }
    }
  }
  return copies.sort((a, b) => b.updated - a.updated).map((copy) => copy.file);
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
