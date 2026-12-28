import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// 固定上游源码和锁文件，独立构建，避免编辑器的依赖覆盖主站 React。
const commit = "5ceeeb388eef5423640b7db157706274bf1b8165";
const patch = resolve("scripts/freecut.patch");
const dest = resolve("public/video-engine");
const version = createHash("sha256").update(commit).update(readFileSync(patch)).digest("hex");
const stamp = `${dest}/version.txt`;
if (existsSync(`${dest}/index.html`) && existsSync(stamp) && readFileSync(stamp, "utf8") === version) process.exit(0);
const cwd = mkdtempSync(resolve("node_modules/.freecut-"));
const run = (command, ...args) => execFileSync(command, args, {cwd, stdio: "inherit"});
run("git", "init", "--quiet");
run("git", "fetch", "--depth=1", "https://github.com/walterlow/freecut.git", commit);
run("git", "checkout", "--quiet", "--detach", commit);
run("git", "apply", patch);
run(process.execPath, process.env.npm_execpath, "ci", "--ignore-scripts", "--no-audit", "--no-fund");
run(process.execPath, process.env.npm_execpath, "run", "build", "--", "--base=/video-engine/");
cpSync(`${cwd}/dist`, dest, {recursive:true, filter: path => !path.endsWith(".map")});
cpSync(`${cwd}/LICENSE`, `${dest}/LICENSE.txt`);
writeFileSync(stamp, version);
