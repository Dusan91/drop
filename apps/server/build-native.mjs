import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const prefix = dirname(dirname(realpathSync(process.execPath)));
const candidates = [join(prefix, "include/node"), "/usr/local/include/node", "/usr/include/node"];
const include = process.env.NODE_INCLUDE_DIR ?? candidates.find((path) => existsSync(join(path, "node_api.h")));
if (!include) throw new Error("Node development headers are required. Set NODE_INCLUDE_DIR to their directory.");

mkdirSync("dist", { recursive: true });
const linkFlags = process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared"];
execFileSync(process.env.CC ?? "cc", [
  ...linkFlags, "-fPIC", "-O2", "-I", include, "native/storage.c", "-o", "dist/storage.node"
], { stdio: "inherit" });
