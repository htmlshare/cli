#!/usr/bin/env node

import { createServer } from "node:http";
import { constants } from "node:fs";
import { access, chmod, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const skillSource = join(packageRoot, "skills", "host-html-file");
const publisherScript = join(skillSource, "scripts", "publish.mjs");
const appUrl = (process.env.HOST_HTML_FILE_BASE_URL || process.env.HTMLSHARE_BASE_URL || "https://hosthtmlfile.com").replace(/\/$/, "");
const cliCallbackPort = 38765;
const configPath = join(homedir(), ".host-html-file", "config.json");
const supportedAgents = new Set(["codex", "claude", "cursor", "all"]);

const agentTargets = {
  codex: join(homedir(), ".codex", "skills", "host-html-file"),
  claude: join(homedir(), ".claude", "skills", "host-html-file"),
  cursor: join(homedir(), ".cursor", "skills", "host-html-file"),
};

const legacyAgentTargets = {
  codex: join(homedir(), ".codex", "skills", "htmlshare"),
  claude: join(homedir(), ".claude", "skills", "htmlshare"),
  cursor: join(homedir(), ".cursor", "skills", "htmlshare"),
};

function usage() {
  return `Usage:
  host-html-file login
  host-html-file publish <path/to/index.html|project-dir> [--use-credit] [--domain subdomain.lanvo.app]
  host-html-file update <path/to/index.html|project-dir> --replace <preview-url|slug|project-id> [--use-credit] [--domain subdomain.lanvo.app]
  host-html-file install [--agent codex|claude|cursor|all] [--dry-run]

Examples:
  npx host-html-file login
  npx host-html-file publish ./dist
  npx host-html-file publish ./dist --use-credit
  npx host-html-file publish ./dist --domain myapp.lanvo.app
  npx host-html-file update ./dist --replace https://preview.hosthtmlfile.com/abc123/index.html
  npx host-html-file update ./dist --replace https://preview.hosthtmlfile.com/abc123/index.html --use-credit
  npx host-html-file update ./dist --domain myapp.lanvo.app
  npx host-html-file install
  npx host-html-file install --agent codex
  npx host-html-file install --agent all`;
}

function readOption(args, name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    throw new Error(`${name} requires a value.`);
  }
  return value;
}

async function pathExists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function installSkill(agent, dryRun) {
  const target = agentTargets[agent];
  const legacyTarget = legacyAgentTargets[agent];
  if (!(await pathExists(skillSource))) {
    throw new Error(`Missing bundled skill files at ${skillSource}. Run npm pack from the CLI package before publishing.`);
  }

  if (dryRun) {
    console.log(`Would install Host HTML File skill to ${target}`);
    if (legacyTarget !== target) console.log(`Would remove the previous skill at ${legacyTarget}`);
    return;
  }

  await mkdir(dirname(target), { recursive: true });
  await rm(target, { recursive: true, force: true });
  await cp(skillSource, target, { recursive: true });
  await cp(join(packageRoot, "package.json"), join(target, "package.json"));
  if (legacyTarget !== target) await rm(legacyTarget, { recursive: true, force: true });
  console.log(`Installed Host HTML File skill to ${target}`);
}

function openBrowser(url) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.unref();
}

function normalizeExpiresAt(value) {
  if (!value) return undefined;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function saveConfig(config) {
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config, null, 2));
  await chmod(configPath, 0o600).catch(() => undefined);
}

function waitForCliLogin() {
  return new Promise((resolveSession, reject) => {
    const server = createServer((request, response) => {
      const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
      if (requestUrl.pathname !== "/auth/callback") {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Not found.");
        return;
      }

      const accessToken = requestUrl.searchParams.get("access_token");
      const refreshToken = requestUrl.searchParams.get("refresh_token");
      const expiresAt = normalizeExpiresAt(requestUrl.searchParams.get("expires_at"));

      if (!accessToken || !refreshToken) {
        response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Missing session token.");
        return;
      }

      response.writeHead(302, { Location: `${appUrl}/cli/success` });
      response.end();
      server.close();
      resolveSession({
        accessToken,
        refreshToken,
        tokenType: "Bearer",
        expiresAt,
      });
    });

    server.on("error", (error) => {
      if (error && typeof error === "object" && "code" in error && error.code === "EADDRINUSE") {
        reject(new Error(`Port ${cliCallbackPort} is already in use. Close the other Host HTML File login process and try again.`));
        return;
      }

      reject(error);
    });

    server.listen(cliCallbackPort, "127.0.0.1", () => {
      const loginUrl = new URL("/cli/login", appUrl);
      console.log(`Open this login link to authorize Host HTML File:\n${loginUrl.toString()}`);
      console.log(`Keep this process running until login redirects back to 127.0.0.1:${cliCallbackPort}.`);
      openBrowser(loginUrl.toString());
    });
  });
}

async function login() {
  const session = await waitForCliLogin();
  await saveConfig(session);
  console.log(`Host HTML File login saved to ${configPath}`);
}

function runPublisher(args, command = "publish") {
  if (!args[0]) {
    throw new Error(`${command} requires a path.\n\nUsage: host-html-file ${command} <path/to/index.html|project-dir>${command === "update" ? " --replace <preview-url|slug|project-id>" : ""}`);
  }

  if (command === "update" && !args.includes("--replace") && !args.includes("--project") && !args.includes("--domain")) {
    throw new Error("update requires --replace <preview-url|slug|project-id> or --domain <subdomain.lanvo.app>.");
  }

  const child = spawn(process.execPath, [publisherScript, ...args], { stdio: "inherit" });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 1);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    console.log(usage());
    return;
  }

  if (command === "--version" || command === "-v") {
    const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
    console.log(manifest.version);
    return;
  }

  if (command === "login") {
    await login();
    return;
  }

  if (command === "publish") {
    runPublisher(args.slice(1));
    return;
  }

  if (command === "update") {
    runPublisher(args.slice(1), "update");
    return;
  }

  if (command !== "install") {
    throw new Error(`Unknown command: ${command}\n\n${usage()}`);
  }

  const agent = readOption(args, "--agent", "codex").toLowerCase();
  const dryRun = args.includes("--dry-run");

  if (!supportedAgents.has(agent)) {
    throw new Error(`Unsupported agent "${agent}". Use codex, claude, cursor, or all.`);
  }

  const agents = agent === "all" ? ["codex", "claude", "cursor"] : [agent];
  for (const currentAgent of agents) {
    await installSkill(currentAgent, dryRun);
  }

  if (!dryRun) {
    console.log("\nNext: restart your AI tool, then ask it to use the host-html-file skill to publish an HTML file or project folder.");
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
