import test from "node:test";
import assert from "node:assert/strict";
import { formatObservation, JsonConsoleObserver, LogBuffer } from "../src/observability.ts";
import { errorReason } from "../src/errors.ts";
import type { RouteObservation } from "../src/types.ts";

const observation: RouteObservation = {
  incomingProtocol: "anthropic", incomingModel: "claude-opus-5-5", selectedModel: "gpt-5.6-sol",
  upstreamProvider: "mtel", upstreamModel: "gpt-5.6-sol", mode: "converted", latencyMs: 17658.845709,
  timeToFirstTokenMs: 16305.871959, inputTokens: 0, outputTokens: 327, toolDefinitions: 257, toolCalls: 1
};

function capture(level: "silent" | "info" | "debug"): string[] {
  const lines: string[] = []; const original = console.log;
  console.log = (line) => lines.push(String(line));
  try { new JsonConsoleObserver(level).record(observation); } finally { console.log = original; }
  return lines;
}

test("info request logs are compact and rounded", () => {
  assert.deepEqual(JSON.parse(capture("info")[0]), {
    event: "request", route: "claude-opus-5-5→gpt-5.6-sol", mode: "converted",
    ms: 17659, ttftMs: 16306, tokens: "0/327", toolDefinitions: 257, tools: 1
  });
});

test("debug preserves the full routing observation", () => {
  assert.deepEqual(JSON.parse(capture("debug")[0]), { event: "gateway_request", ...observation });
});

test("failure logs expose the status and only a fixed diagnostic label", () => {
  const messages = [
    ["Upstream 400: tools: array exceeds maximum length", "tool_limit"],
    ["Upstream 400: Unexpected tool_reference with sensitive data", "tool_reference"],
    ["Upstream 400: Tool Search requires defer_loading", "tool_search"],
    ["Upstream 400: Missing anthropic-beta header", "beta_header"],
    ["Upstream 400: Invalid request with sensitive data", undefined]
  ] as const;
  for (const [message, reason] of messages) {
    const failure = { ...observation, error: "INVALID_REQUEST", errorStatus: 400, errorReason: errorReason(message) };
    for (const level of ["info", "debug"] as const) {
      const line = formatObservation(failure, level);
      const entry = JSON.parse(line);
      assert.equal(entry.errorStatus, 400);
      assert.equal(entry.errorReason, reason);
      assert.doesNotMatch(line, /sensitive data|Upstream 400/);
    }
  }
});

test("silent disables request logs", () => assert.deepEqual(capture("silent"), []));

test("log buffer keeps the newest lines, replays by id, and notifies subscribers", () => {
  const buffer = new LogBuffer(3); const seen: string[] = [];
  const unsubscribe = buffer.subscribe((line) => { seen.push(line.text); });
  for (const text of ["a", "b", "c", "d"]) buffer.push("info", text);
  assert.deepEqual(buffer.since().map((line) => line.text), ["b", "c", "d"]);
  assert.deepEqual(buffer.since(3).map((line) => line.text), ["d"]);
  assert.deepEqual(seen, ["a", "b", "c", "d"]);
  unsubscribe(); buffer.push("warn", "e"); assert.equal(seen.length, 4);
  const lines: string[] = []; const original = console.log; console.log = (line) => lines.push(String(line));
  try { new JsonConsoleObserver("silent", buffer).record(observation); } finally { console.log = original; }
  assert.equal(lines.length, 0);
  assert.match(buffer.since().at(-1)!.text, /claude-opus-5-5→gpt-5.6-sol/);
});
