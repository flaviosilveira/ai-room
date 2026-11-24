import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installedCopies, runnableBin } from "../src/platform.js";

describe("runnableBin", () => {
  const savedPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = savedPath;
  });

  function fakeHome(): string {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "shim-"));
    for (const version of ["22.12.0", "9.0.0"]) {
      const bin = path.join(home, ".asdf", "installs", "nodejs", version, "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const older = path.join(home, ".asdf", "installs", "nodejs", "22.12.0", "bin", "tool");
    fs.utimesSync(older, new Date(), new Date(Date.now() + 60_000));
    fs.mkdirSync(path.join(home, ".asdf", "installs", "nodejs", "24.15.0", "bin"), { recursive: true });
    return home;
  }

  function shim(home: string, exitCode: number): void {
    const shims = path.join(home, ".asdf", "shims");
    fs.mkdirSync(shims, { recursive: true });
    fs.writeFileSync(path.join(shims, "tool"), `#!/bin/sh\nexit ${exitCode}\n`, { mode: 0o755 });
    process.env.PATH = `${shims}${path.delimiter}${savedPath}`;
  }

  it("lists installed copies most recently updated first", () => {
    const home = fakeHome();
    expect(installedCopies("tool", home).map((file) => file.split(path.sep).at(-3))).toEqual(["22.12.0", "9.0.0"]);
  });

  it("uses an installed copy when the shim fails where the agent runs", () => {
    const home = fakeHome();
    shim(home, 126);
    expect(runnableBin("tool", home, home)).toBe(path.join(home, ".asdf", "installs", "nodejs", "22.12.0", "bin", "tool"));
  });

  it("keeps a shim that works", () => {
    const home = fakeHome();
    shim(home, 0);
    expect(runnableBin("tool", path.join(home, ".asdf"), home)).toBe("tool");
  });
});
