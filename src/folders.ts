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

/** Throws on a config.json it cannot read, rather than replacing what the human has there. */
export function setFolderSetting(section: string, folder: string, value: unknown, file = configPath()): void {
  const config = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>) : {};
  const full = path.resolve(folder);
  const others = Object.entries(config[section] ?? {}).filter(([name]) => path.resolve(expandHome(name)) !== full);
  config[section] = Object.fromEntries(value === null ? others : [...others, [full, value]]);
  if (!Object.keys(config[section]).length) delete config[section];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`);
  fs.renameSync(temp, file);
}
