import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze } from "../src/analyze.ts";
import { fmtDuration, renderMarkdown, renderTerminal } from "../src/render.ts";
import type { Job, Run } from "../src/github.ts";

const iso = (min: number) => new Date(Date.UTC(2026, 6, 1, 0, min)).toISOString();

const report = () => {
  const runs: Run[] = Array.from({ length: 6 }, (_, i) => ({
    id: i + 1,
    name: "CI",
    head_sha: `sha${i}`,
    run_attempt: 1,
    status: "completed",
    conclusion: i === 5 ? "failure" : "success",
    event: "push",
    head_branch: "main",
    run_started_at: iso(0),
    created_at: iso(0),
    updated_at: iso(30),
  }));
  const job = (name: string, start: number, end: number, conclusion = "success"): Job => ({
    id: Math.random(),
    run_id: 1,
    run_attempt: 1,
    name,
    conclusion,
    created_at: iso(start),
    started_at: iso(start),
    completed_at: iso(end),
    labels: ["ubuntu-latest-8-cores"],
    runner_name: "GitHub Actions 1",
    steps: [
      { name: "Checkout", number: 1, conclusion: "success", started_at: iso(start), completed_at: iso(start + 1) },
      { name: "Run tests", number: 2, conclusion: "success", started_at: iso(start + 1), completed_at: iso(end) },
    ],
  });
  const jobs = runs.map((_, i) => [
    job("build", 0, 6),
    job("test (1/2)", 6, 18),
    job("test (2/2)", 6, 16),
    job("flakylint", 0, 4, i < 4 ? "failure" : "success"),
  ]);
  return analyze("acme/app", runs, jobs, { private: false, requests: 7 });
};

test("fmtDuration reads naturally at every scale", () => {
  assert.equal(fmtDuration(4000), "4s");
  assert.equal(fmtDuration(64_000), "1m 04s");
  assert.equal(fmtDuration(3_600_000 + 120_000), "1h 02m");
});

test("terminal output renders every section without holes", () => {
  const out = renderTerminal(report());
  for (const marker of ["ci-audit", "acme/app", "median wait", "SLOWEST JOB FAMILIES", "critical path", "MOST FAILING", "FLAKY"])
    assert.ok(out.includes(marker), `missing section: ${marker}`);
  assert.ok(!/undefined|NaN|\$Infinity/.test(out), `placeholder leaked into output:\n${out}`);
  // Nothing should overflow a 100-column terminal.
  const widest = Math.max(...out.split("\n").map((l) => l.replace(/\x1b\[\d+m/g, "").length));
  assert.ok(widest <= 100, `line too wide for a screenshot: ${widest} cols`);
});

test("markdown output is valid and complete", () => {
  const out = renderMarkdown(report());
  assert.ok(out.startsWith("## ci-audit"));
  assert.ok(out.includes("| Family | Shards |"));
  assert.ok(!/undefined|NaN/.test(out), `placeholder leaked into markdown:\n${out}`);
  // Every table row must have the same cell count as the header of the table it belongs to.
  const lines = out.split("\n");
  let cells = 0;
  lines.forEach((line, i) => {
    if (!line.startsWith("|")) return void (cells = 0);
    if (lines[i + 1]?.includes("---")) cells = line.split("|").length;
    else if (cells && !line.includes("---")) assert.equal(line.split("|").length, cells, `ragged table row: ${line}`);
  });
});
