#!/usr/bin/env node
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

const source = stripTypeScriptTypes(fs.readFileSync(new URL("../extensions/index.ts", import.meta.url), "utf8"));
const startReached = new Error("monitor start reached (no shell spawned)");

async function fixture(t, config, env = {}) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-monitor-confirm-test-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const cwd = path.join(agentDir, "project");
  fs.mkdirSync(cwd);
  const configPath = path.join(agentDir, "pi-event-monitor.json");
  if (config !== undefined) fs.writeFileSync(configPath, config);
  const tools = new Map();
  const commands = new Map();
  const prompts = [];
  const schemas = new Proxy({}, { get: () => () => ({}) });
  const imports = {
    "@earendil-works/pi-coding-agent": { getAgentDir: () => agentDir },
    typebox: { Type: schemas },
    "node:fs": fs,
    "node:fs/promises": { mkdtemp: async () => { throw startReached; } },
    "node:os": os,
    "node:path": path,
    "node:child_process": { spawn: () => { throw new Error("Unexpected shell spawn"); } },
  };
  // Keep environment decisions isolated from the user's process.
  const context = createContext({ process: { env, platform: process.platform } });
  const isolated = new SourceTextModule(source, { context });
  await isolated.link((specifier) => {
    const values = imports[specifier];
    assert.ok(values, `Unexpected runtime import: ${specifier}`);
    return new SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await isolated.evaluate();
  isolated.namespace.default({
    on() {},
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
  });
  const ctx = {
    cwd,
    hasUI: true,
    ui: { confirm: async (...args) => { prompts.push(args); return false; }, notify() {} },
  };
  return {
    prompts, ctx, configPath,
    tool: () => tools.get("monitor_start").execute("test", { description: "test", command: ":" }, undefined, undefined, ctx),
    command: () => commands.get("monitor").handler("test :: :", ctx),
  };
}

test("tool confirmation is on by default and cancellation prevents startup", async (t) => {
  for (const config of [undefined, "{}", '{"confirmToolStart":true}']) {
    const f = await fixture(t, config);
    await assert.rejects(f.tool(), /Monitor start cancelled by user/);
    assert.equal(f.prompts.length, 1);
    assert.equal(f.prompts[0][0], "Start background shell monitor?");
    assert.equal(f.prompts[0][2].timeout, 30_000);
  }
});

test("explicit false skips the tool prompt, not the slash-command prompt", async (t) => {
  const f = await fixture(t, '{"confirmToolStart":false}');
  await assert.rejects(f.tool(), (error) => error === startReached);
  assert.equal(f.prompts.length, 0);
  await f.command();
  assert.equal(f.prompts.length, 1);
  fs.writeFileSync(f.configPath, '{"confirmToolStart":true}');
  await assert.rejects(f.tool(), /Monitor start cancelled by user/);
  assert.equal(f.prompts.length, 2);
});

test("project configuration cannot disable the tool prompt", async (t) => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.ctx.cwd, ".pi"));
  for (const directory of [f.ctx.cwd, path.join(f.ctx.cwd, ".pi")]) {
    fs.writeFileSync(path.join(directory, "pi-event-monitor.json"), '{"confirmToolStart":false}');
  }
  await assert.rejects(f.tool(), /Monitor start cancelled by user/);
  assert.equal(f.prompts.length, 1);
});

test("disabling the tool prompt does not enable headless execution", async (t) => {
  for (const allowed of [undefined, "0", "1"]) {
    const f = await fixture(t, '{"confirmToolStart":false}', { PI_MONITOR_ALLOW_HEADLESS_SHELL: allowed });
    f.ctx.hasUI = false;
    await assert.rejects(f.tool(), allowed === "1" ? (error) => error === startReached : /Monitor start cancelled by user/);
    if (allowed === "1") await assert.rejects(f.command(), (error) => error === startReached);
    else await f.command();
    assert.equal(f.prompts.length, 0);
  }
});

test("malformed config cannot silently disable confirmation", async (t) => {
  for (const config of ["{", "null", "[]", "false", '{"confirmToolStart":"false"}', '{"confirmToolStart":0}', '{"confirmToolStart":null}']) {
    const f = await fixture(t, config);
    await assert.rejects(f.tool(), /Invalid .*pi-event-monitor\.json/);
    assert.equal(f.prompts.length, 0);
  }
  const f = await fixture(t);
  fs.mkdirSync(f.configPath);
  await assert.rejects(f.tool(), /Unable to read .*pi-event-monitor\.json/);
});
