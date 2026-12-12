// @effect-diagnostics nodeBuiltinImport:off - runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

// GitHub's Windows runners hand out the temp directory by its 8.3 short name
// (C:\Users\RUNNER~1\...). Anything that canonicalises a path, such as git or
// realpath, reports the long form, so equality checks between a temp path and
// its canonical form fail. Node reads TEMP/TMP on every os.tmpdir() call, so
// pointing them at the long form fixes every temp directory the suite makes.
//
// This file is a setup file for every test project, including the jsdom ones that are bundled for
// a browser-like environment. It must not import HostProcess.ts: that module pulls in node:sea,
// which Vite cannot bundle there. os.type() is "Windows_NT" exactly when process.platform is
// "win32", so the platform check needs neither HostProcess nor a global process read.
if (NodeOS.type() === "Windows_NT") {
  try {
    const longForm = NodeFS.realpathSync.native(NodeOS.tmpdir());
    process.env.TEMP = longForm;
    process.env.TMP = longForm;
  } catch {
    // Leave the host's value alone if it cannot be resolved.
  }
}
