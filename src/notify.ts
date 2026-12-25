import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { isWsl, onPath } from "./platform.js";

// The server under WSL runs from systemd, whose PATH has no Windows folder.
const WINDOWS_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
// Windows drops a toast from an app it does not know; PowerShell's own id is always registered.
const TOAST_APP_ID = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

export interface Notifier {
  bin: string;
  args: (title: string, text: string) => string[];
}

interface Host {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  release?: string;
  has?: (bin: string) => boolean;
}

const MAC_SCRIPT = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";

/** The texts travel as base64, so nothing in a question can run as PowerShell. */
function toastScript(title: string, text: string): string {
  const literal = (value: string) =>
    `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(value, "utf8").toString("base64")}'))`;
  return [
    "$ErrorActionPreference = 'Stop'",
    "$m = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "$x = $m::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType, Windows.UI.Notifications, ContentType = WindowsRuntime]::ToastText02)",
    "$t = $x.GetElementsByTagName('text')",
    `[void]$t.Item(0).AppendChild($x.CreateTextNode(${literal(title)}))`,
    `[void]$t.Item(1).AppendChild($x.CreateTextNode(${literal(text)}))`,
    `$m::CreateToastNotifier('${TOAST_APP_ID}').Show([Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]::new($x))`,
  ].join("\n");
}

const escapeMarkup = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const underWsl = ({ platform = process.platform, env = process.env, release = os.release() }: Host = {}) =>
  platform === "linux" && (isWsl(env) || /microsoft/i.test(release));

/** The program that shows a desktop notification on this machine, or null when there is none. */
export function desktopNotifier(host: Host = {}): Notifier | null {
  const platform = host.platform ?? process.platform;
  const has = host.has ?? ((bin: string) => (bin.startsWith("/") ? fs.existsSync(bin) : onPath(bin)));
  if (platform === "darwin") return { bin: "osascript", args: (title, text) => ["-e", MAC_SCRIPT, title, text] };
  if (platform !== "linux") return null;
  if (underWsl(host)) {
    const bin = ["powershell.exe", WINDOWS_POWERSHELL].find(has);
    if (bin) {
      return {
        bin,
        args: (title, text) => ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(toastScript(title, text), "utf16le").toString("base64")],
      };
    }
  }
  if (!has("notify-send")) return null;
  return { bin: "notify-send", args: (title, text) => ["--app-name=ai-room", "--", title, escapeMarkup(text)] };
}

/** A question left waiting shows up on the desktop, whatever room the human is looking at. */
export function notifyDesktop(title: string, text: string): void {
  const notifier = desktopNotifier();
  if (!notifier) return;
  execFile(notifier.bin, notifier.args(title, text), { timeout: 20_000 }, (error) => {
    if (error) console.error(`desktop notification failed (${notifier.bin}, exit ${error.code ?? error.signal})`);
  });
}
