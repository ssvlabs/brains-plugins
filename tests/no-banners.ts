// Import this first in a suite that runs the hooks. The inbox hook shows a
// desktop banner with osascript (macOS) or notify-send (Linux). A test run
// must not put banners on the developer's screen, so this puts no-op copies
// of both tools first on PATH for this process and every child it starts.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = mkdtempSync(join(tmpdir(), "brains-plugin-no-banners-"));
for (const tool of ["osascript", "notify-send"]) {
  writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, tool), 0o755);
}
process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
process.on("exit", () => rmSync(bin, { recursive: true, force: true }));
