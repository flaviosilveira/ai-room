import { describe, expect, it } from "vitest";
import { desktopNotifier } from "../src/notify.js";

const has = (...bins: string[]) => (bin: string) => bins.includes(bin);
const linux = { platform: "linux", env: {}, release: "6.8.0-generic" };
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

describe("desktop notifications", () => {
  it("uses osascript on macOS", () => {
    const mac = desktopNotifier({ platform: "darwin" })!;
    expect(mac.bin).toBe("osascript");
    expect(mac.args("room", "text").slice(-2)).toEqual(["room", "text"]);
  });

  it("uses notify-send on Linux, keeping markup and dashes literal", () => {
    const notifier = desktopNotifier({ ...linux, has: has("notify-send") })!;
    expect(notifier.bin).toBe("notify-send");
    expect(notifier.args("-room", "drop <b> & go?").slice(-3)).toEqual(["--", "-room", "drop &lt;b&gt; &amp; go?"]);
    expect(desktopNotifier({ ...linux, has: has() })).toBeNull();
  });

  it("reaches Windows from a WSL service that has neither its variables nor its PATH", () => {
    const wsl = { ...linux, release: "5.15.167.4-microsoft-standard-WSL2" };
    const notifier = desktopNotifier({ ...wsl, has: has(POWERSHELL, "notify-send") })!;
    expect(notifier.bin).toBe(POWERSHELL);
    const script = Buffer.from(notifier.args("sala", "ação'); Remove-Item x").at(-1)!, "base64").toString("utf16le");
    expect(script).not.toContain("Remove-Item");
    expect(script).toContain(Buffer.from("ação'); Remove-Item x", "utf8").toString("base64"));
    expect(desktopNotifier({ ...wsl, has: has("notify-send") })!.bin).toBe("notify-send");
  });
});
