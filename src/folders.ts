import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const configPath = () => process.env.AI_ROOM_CONFIG || path.join(os.homedir(), ".ai-room", "config.json");

export const expandHome = (value: string) => (value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value);

/** What a section of config.json says for a folder; the deepest folder that contains it wins. */
export function folderSetting<T>(section: string, cwd: string, file = configPath()): T | undefined {
  try {
    const byFolder = (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, T>>)[section] ?? {};
    const here = path.resolve(cwd);
    const match = Object.keys(byFolder)
      .map((folder) => ({ folder, full: path.resolve(expandHome(folder)) }))
      .filter(({ full }) => here === full || here.startsWith(full + path.sep))
      .sort((a, b) => b.full.length - a.full.length)[0];
    return match && byFolder[match.folder];
  } catch {
    return undefined;
  }
}
