import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, Rule } from "../src/core/types.ts";
import { perfLlmMaxTokensRule } from "../src/rules/static/perf-llm-max-tokens.ts";
import { perfLoopAllocationsRule } from "../src/rules/static/perf-loop-allocations.ts";
import { perfUnguardedPollingRule } from "../src/rules/static/perf-unguarded-polling.ts";

const tempDirs: string[] = [];

function createTempRepo(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-perf-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

async function runRule(
  rule: Rule,
  cwd: string,
  options: {
    readonly config?: ResolvedRedChalkConfig;
    readonly changedOnly?: boolean;
    readonly changedFiles?: readonly string[];
  } = {},
) {
  return rule.run({
    cwd,
    config: options.config ?? DEFAULT_CONFIG,
    changedOnly: options.changedOnly ?? false,
    ...(options.changedFiles !== undefined
      ? { changedFiles: options.changedFiles }
      : {}),
    severity: rule.defaultSeverity,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("PERF-001 (perf-loop-allocations)", () => {
  it("flags Intl constructors and static/non-loop-local RegExp inside loops and array callbacks", async () => {
    const cwd = createTempRepo({
      "src/loops.ts": [
        "export function format(values: number[], lines: string[], query: string) {",
        '  const mapped = values.map((v) => new Intl.NumberFormat("en-US").format(v));',
        "  for (const line of lines) {",
        '    const re = new RegExp("^error:", "i");',
        "    const reOuter = new RegExp(query);",
        "    void re.test(line);",
        "    void reOuter.test(line);",
        "  }",
        "  let i = 0;",
        "  while (i < 3) {",
        '    void new Intl.Collator("en").compare("a", "b");',
        "    i += 1;",
        "  }",
        "  return mapped;",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfLoopAllocationsRule, cwd);
    expect(violations.every((v) => v.code === "PERF-001")).toBe(true);
    expect(violations.every((v) => v.severity === "warn")).toBe(true);
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    expect(violations[0]?.fix).toContain("Intl.NumberFormat");
    expect(violations[1]?.fix).toContain("RegExp");
    expect(violations[2]?.fix).toContain("RegExp");
    expect(violations[3]?.fix).toContain("Intl.Collator");
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#perf-001")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([2, 4, 5, 11]);
  });

  it("allows hoisted instances, loop-local dynamic RegExp, non-loop code, and excludes tests", async () => {
    const cwd = createTempRepo({
      "src/good.ts": [
        'const numFmt = new Intl.NumberFormat("en-US");',
        'const errRe = new RegExp("^error:", "i");',
        "export function format(values: number[], patterns: string[]) {",
        "  const out = values.map((v) => numFmt.format(v));",
        "  const compiled = patterns.map((p) => new RegExp(p, 'i'));",
        "  for (const item of patterns) {",
        "    const re = new RegExp(`^${item}`);",
        "    void re.test('abc');",
        "  }",
        "  return { out, compiled, errRe };",
        "}",
      ].join("\n"),
      "src/loops.spec.ts": [
        'const x = [1].map((v) => new Intl.NumberFormat("en-US").format(v));',
        "export { x };",
      ].join("\n"),
      "src/types.d.ts": "export declare const x: Intl.NumberFormat;\n",
    });

    const violations = await runRule(perfLoopAllocationsRule, cwd);
    expect(violations).toEqual([]);
  });

  it("respects --changed filter", async () => {
    const cwd = createTempRepo({
      "src/a.ts": 'export const a = [1].map((v) => new Intl.NumberFormat("en").format(v));\n',
      "src/b.ts": 'export const b = [1].map((v) => new Intl.NumberFormat("en").format(v));\n',
    });

    const violations = await runRule(perfLoopAllocationsRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/b.ts"],
    });
    expect(violations.map((v) => v.file)).toEqual(["src/b.ts"]);
    expect(violations[0]?.line).toBe(1);
  });
});

describe("PERF-002 (perf-llm-max-tokens)", () => {
  it("flags missing/invalid token caps across OpenAI, Anthropic, Google GenAI, Vercel AI SDK, and custom finops.llmClients", async () => {
    const cwd = createTempRepo({
      "src/llm.ts": [
        'import OpenAI from "openai";',
        'import Anthropic from "@anthropic-ai/sdk";',
        'import { GoogleGenAI } from "@google/genai";',
        'import { generateText } from "ai";',
        'import { customLlm } from "@company/llm-sdk";',
        "",
        "export async function run(model: any) {",
        "  const openai = new OpenAI();",
        "  const anthropic = new Anthropic();",
        "  const genai = new GoogleGenAI();",
        '  await openai.chat.completions.create({ model: "gpt-4o", messages: [] });',
        '  await openai.chat.completions.create({ model: "gpt-4o", messages: [], max_tokens: 0 });',
        '  await anthropic.messages.create({ model: "claude", messages: [] });',
        '  await genai.models.generateContent({ model: "gemini", contents: "hi" });',
        '  await generateText({ model, prompt: "hi", maxTokens: undefined });',
        '  await customLlm.generate({ prompt: "hi" });',
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfLlmMaxTokensRule, cwd, {
      config: {
        ...DEFAULT_CONFIG,
        finops: { llmClients: ["@company/llm-sdk"] },
      },
    });
    expect(violations.every((v) => v.code === "PERF-002")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    expect(violations[0]?.fix).toContain("max_tokens");
    expect(violations[1]?.fix).toContain("positive integer");
    expect(violations[2]?.fix).toContain("max_completion_tokens");
    expect(violations[3]?.fix).toContain("config: { maxOutputTokens: 1024 }");
    expect(violations[4]?.fix).toContain("positive integer");
    expect(violations[5]?.fix).toContain("maxTokens");
    expect(violations.map((v) => v.line)).toEqual([11, 12, 13, 14, 15, 16]);
  });

  it("passes with explicit finite caps, spreads, non-LLM repos, and excludes tests", async () => {
    const cwd = createTempRepo({
      "src/good.ts": [
        'import OpenAI from "openai";',
        'import Anthropic from "@anthropic-ai/sdk";',
        'import { GoogleGenAI } from "@google/genai";',
        'import { generateText } from "ai";',
        "",
        "export async function run(model: any, defaults: Record<string, unknown>) {",
        "  const openai = new OpenAI();",
        "  const anthropic = new Anthropic();",
        "  const genai = new GoogleGenAI();",
        '  await openai.chat.completions.create({ model: "gpt-4o", messages: [], max_completion_tokens: 512 });',
        '  await openai.chat.completions.create({ model: "gpt-4o", messages: [], ...defaults });',
        '  await anthropic.messages.create({ model: "claude", messages: [], max_tokens: 1024 });',
        '  await genai.models.generateContent({ model: "gemini", contents: "hi", config: { maxOutputTokens: 256 } });',
        '  await generateText({ model, prompt: "hi", maxOutputTokens: 1024 });',
        "}",
      ].join("\n"),
      "src/unrelated.ts": [
        "const client = { chat: { completions: { create: (x: unknown) => x } } };",
        "export const out = client.chat.completions.create({ messages: [] });",
      ].join("\n"),
      "src/llm.test.ts": [
        'import OpenAI from "openai";',
        'new OpenAI().chat.completions.create({ model: "gpt-4o", messages: [] });',
      ].join("\n"),
    });

    const violations = await runRule(perfLlmMaxTokensRule, cwd);
    expect(violations).toEqual([]);
  });

  it("respects --changed filter", async () => {
    const cwd = createTempRepo({
      "src/a.ts": 'import OpenAI from "openai"; new OpenAI().chat.completions.create({ model: "gpt-4o", messages: [] });\n',
      "src/b.ts": 'import OpenAI from "openai"; new OpenAI().chat.completions.create({ model: "gpt-4o", messages: [] });\n',
    });

    const violations = await runRule(perfLlmMaxTokensRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/b.ts"],
    });
    expect(violations.map((v) => v.file)).toEqual(["src/b.ts"]);
    expect(violations[0]?.line).toBe(1);
  });
});

describe("PERF-003 (perf-unguarded-polling)", () => {
  it("flags discarded handles, missing clearInterval, and unguarded async/network polling", async () => {
    const cwd = createTempRepo({
      "src/poller.tsx": [
        'import { useEffect } from "react";',
        "export function Status() {",
        "  useEffect(() => {",
        '    setInterval(async () => { await fetch("/api/status"); }, 5000);',
        "  }, []);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/timer-leaked.tsx": [
        "export function Timer(setSec: (fn: (s: number) => number) => void) {",
        "  setInterval(() => setSec((s) => s - 1), 1000);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/polling-cleared-unguarded.ts": [
        "export function start() {",
        '  const id = setInterval(async () => { await fetch("/api/health"); }, 5000);',
        "  return () => clearInterval(id);",
        "}",
        "export const win = typeof window !== 'undefined' ? window : undefined;",
      ].join("\n"),
    });

    const violations = await runRule(perfUnguardedPollingRule, cwd);
    expect(violations.every((v) => v.code === "PERF-003")).toBe(true);
    expect(violations.every((v) => v.severity === "warn")).toBe(true);
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    const pollerV = violations.filter((v) => v.file === "src/poller.tsx");
    expect(pollerV).toHaveLength(3);
    expect(pollerV.every((v) => v.line === 4)).toBe(true);
    expect(pollerV.some((v) => v.fix.includes("const id = setInterval"))).toBe(true);
    expect(pollerV.some((v) => v.fix.includes("clearInterval(id)"))).toBe(true);
    expect(pollerV.some((v) => v.fix.includes("document.hidden"))).toBe(true);

    const timerLeakedV = violations.filter((v) => v.file === "src/timer-leaked.tsx");
    expect(timerLeakedV).toHaveLength(2);
    expect(timerLeakedV.some((v) => v.message.includes("hidden"))).toBe(false);

    const unguardedV = violations.filter(
      (v) => v.file === "src/polling-cleared-unguarded.ts",
    );
    expect(unguardedV).toHaveLength(1);
    expect(unguardedV[0]?.line).toBe(2);
    expect(unguardedV[0]?.message).toContain("document.hidden");
    expect(unguardedV[0]?.fix).toContain("visibilitychange");
  });

  it("allows synchronous UI countdown timers with clearInterval, guarded polling, backend intervals, and tests", async () => {
    const cwd = createTempRepo({
      "src/countdown.tsx": [
        'import { useEffect } from "react";',
        "export function Countdown(setSec: (fn: (s: number) => number) => void) {",
        "  useEffect(() => {",
        "    const id = setInterval(() => setSec((s) => s - 1), 1000);",
        "    return () => clearInterval(id);",
        "  }, [setSec]);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/guarded-poll.tsx": [
        "export function startPolling() {",
        "  const id = setInterval(async () => {",
        "    if (document.hidden) return;",
        '    await fetch("/api/status", { signal: AbortSignal.timeout(4000) });',
        "  }, 5000);",
        "  return () => clearInterval(id);",
        "}",
      ].join("\n"),
      "src/server-cron.ts": [
        "export function startMetrics() {",
        '  setInterval(() => { console.log("tick"); }, 5000);',
        "}",
      ].join("\n"),
      "src/poller.spec.tsx": [
        'setInterval(async () => { await fetch("/api/status"); }, 5000);',
      ].join("\n"),
    });

    const violations = await runRule(perfUnguardedPollingRule, cwd);
    expect(violations).toEqual([]);
  });

  it("respects --changed filter", async () => {
    const cwd = createTempRepo({
      "src/a.tsx": "setInterval(() => {}, 1000);\n",
      "src/b.tsx": "setInterval(() => {}, 1000);\n",
    });

    const violations = await runRule(perfUnguardedPollingRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/b.tsx"],
    });
    expect(violations.every((v) => v.file === "src/b.tsx")).toBe(true);
    expect(violations.length).toBeGreaterThan(0);
  });

  it("uses valid tsx examples where bad triggers PERF-003 and good yields 0 findings", async () => {
    expect(perfUnguardedPollingRule.examples.lang).toBe("tsx");
    const cwd = createTempRepo({
      "src/bad.tsx": `${perfUnguardedPollingRule.examples.bad}\n`,
      "src/good.tsx": `${perfUnguardedPollingRule.examples.good}\n`,
    });

    const badViolations = await runRule(perfUnguardedPollingRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/bad.tsx"],
    });
    expect(badViolations.length).toBeGreaterThan(0);
    expect(badViolations.every((v) => v.code === "PERF-003")).toBe(true);
    expect(badViolations.some((v) => v.fix.includes("clearInterval"))).toBe(true);
    expect(badViolations.some((v) => v.fix.includes("document.hidden"))).toBe(true);

    const goodViolations = await runRule(perfUnguardedPollingRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/good.tsx"],
    });
    expect(goodViolations).toEqual([]);
  });

  it("ignores bare setInterval calls when shadowed by React useState, parameters, locals, or imports", async () => {
    const cwd = createTempRepo({
      "src/react-state.tsx": [
        'import { useState } from "react";',
        "export function RefreshPicker() {",
        "  const [interval, setInterval] = useState(5000);",
        "  return <button onClick={() => setInterval(1000)}>{interval}</button>;",
        "}",
      ].join("\n"),
      "src/param-shadow.tsx": [
        "export function withSetter(setInterval: (v: number) => void) {",
        "  setInterval(10);",
        "  return null;",
        "}",
        "export function withDestructured({ setInterval }: { setInterval: (v: number) => void }) {",
        "  setInterval(20);",
        "  return null;",
        "}",
        "export function withDefault(setInterval = (_v: number) => {}) {",
        "  setInterval(30);",
        "  return null;",
        "}",
      ].join("\n"),
      "src/local-fn-and-import.tsx": [
        'import { setInterval } from "./custom-timer";',
        "export function ImportedCaller() {",
        "  setInterval(() => {}, 1000);",
        "  return null;",
        "}",
        "export function LocalFnCaller() {",
        "  function setInterval(ms: number) { return ms; }",
        "  setInterval(250);",
        "  return null;",
        "}",
        "export function CatchCaller() {",
        "  try { throw new Error('x'); } catch (setInterval) {",
        "    if (typeof setInterval === 'function') { setInterval(); }",
        "  }",
        "  return null;",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfUnguardedPollingRule, cwd);
    expect(violations).toEqual([]);
  });

  it("still flags window.setInterval, globalThis.setInterval, and non-shadowed global setInterval", async () => {
    const cwd = createTempRepo({
      "src/window-shadowed.tsx": [
        'import { useEffect, useState } from "react";',
        "export function MixedPolling() {",
        "  const [interval, setInterval] = useState(5000);",
        "  useEffect(() => {",
        "    window.setInterval(() => { console.log(interval); }, 1000);",
        "    globalThis.setInterval(() => { console.log(interval); }, 2000);",
        "  }, [interval]);",
        "  return <button onClick={() => setInterval(1000)}>Fast</button>;",
        "}",
      ].join("\n"),
      "src/not-shadowed.tsx": [
        "export function BlockScopedShadow({ setInterval: updateMs }: { setInterval: (ms: number) => void }) {",
        "  if (false) {",
        "    const setInterval = (ms: number) => updateMs(ms);",
        "    setInterval(100);",
        "  }",
        "  setInterval(() => updateMs(500), 1000);",
        "  return null;",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfUnguardedPollingRule, cwd);
    const windowV = violations.filter((v) => v.file === "src/window-shadowed.tsx");
    expect(windowV.map((v) => v.line)).toEqual([5, 5, 6, 6]);

    const notShadowedV = violations.filter((v) => v.file === "src/not-shadowed.tsx");
    expect(notShadowedV.map((v) => v.line)).toEqual([6, 6]);
  });
});

