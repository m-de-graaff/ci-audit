import { test } from "node:test";
import assert from "node:assert/strict";
import { analyze, classifyRunner, family, percentile } from "../src/analyze.ts";
import type { Job, Run } from "../src/github.ts";

const iso = (min: number) => new Date(Date.UTC(2026, 6, 1, 0, min)).toISOString();

const run = (o: Partial<Run> & { id: number }): Run => ({
  name: "CI",
  head_sha: `sha${o.id}`,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  event: "push",
  head_branch: "main",
  run_started_at: iso(0),
  created_at: iso(0),
  updated_at: iso(30),
  ...o,
});

const job = (o: Partial<Job> & { name: string; start: number; end: number; queued?: number }): Job => ({
  id: Math.random(),
  run_id: 1,
  run_attempt: 1,
  conclusion: "success",
  labels: ["ubuntu-latest"],
  runner_name: "GitHub Actions 1",
  created_at: iso(o.queued ?? o.start),
  started_at: iso(o.start),
  completed_at: iso(o.end),
  ...o,
});

test("percentile picks the right element", () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.equal(percentile(s, 0.5), 5);
  assert.equal(percentile(s, 0.95), 10);
  assert.equal(percentile([], 0.5), 0);
});

test("shards and matrix variants collapse to one family", () => {
  assert.equal(family("test prod (3/10)"), "test prod");
  assert.equal(family("test turbopack production (2/7) / build"), "test turbopack production");
  assert.equal(family("test unit windows (20)"), "test unit windows");
  assert.equal(family("Stats (3 variants)"), "Stats");
  assert.equal(family("build release linux-x86_64"), "build release linux-x86_64");
  assert.equal(family("(1/2)"), "(1/2)"); // never strip a name down to nothing
});

test("runner classification never guesses a cost it can't know", () => {
  assert.deepEqual(classifyRunner(["self-hosted", "linux"]), { kind: "self-hosted" });
  assert.deepEqual(classifyRunner(["mystery-runner"], "blacksmith-1"), { kind: "unknown" });
  const win = classifyRunner(["windows-latest"]);
  assert.equal(win.kind === "hosted" && win.rate, 0.016);
  const big = classifyRunner(["ubuntu-latest-16-cores"]);
  assert.equal(big.kind === "hosted" && big.larger, true);
  assert.equal(big.kind === "hosted" && big.rate, 0.064);
});

// Two runs. `test` is sharded 3 ways and dominates; `lint` is a single fast job that is never last.
const shardedJobs = (runId: number): Job[] => [
  job({ name: "test (1/3)", queued: 0, start: 2, end: 20, run_id: runId }),
  job({ name: "test (2/3)", queued: 0, start: 2, end: 22, run_id: runId }),
  job({ name: "test (3/3)", queued: 0, start: 2, end: 24, run_id: runId }),
  job({ name: "lint", queued: 0, start: 2, end: 6, run_id: runId }),
];

test("grouping inverts the ranking that shards hide", () => {
  const r = analyze("o/r", [run({ id: 1 }), run({ id: 2 })], [shardedJobs(1), shardedJobs(2)]);
  assert.equal(r.families[0]!.name, "test");
  assert.equal(r.families[0]!.shards, 3);
  assert.equal(Math.round(r.families[0]!.share * 100), 94); // 120 of 128 job-minutes

  const raw = analyze("o/r", [run({ id: 1 }), run({ id: 2 })], [shardedJobs(1), shardedJobs(2)], { ungrouped: true });
  assert.equal(raw.families[0]!.name, "test (3/3)");
  assert.equal(Math.round(raw.families[0]!.share * 100), 34); // each shard looks minor
});

test("time-to-green, queue time and the achievable saving", () => {
  const r = analyze("o/r", [run({ id: 1 }), run({ id: 2 })], [shardedJobs(1), shardedJobs(2)]);
  // run created at :00, last job ends at :24
  assert.equal(r.wait.p50, 24 * 60_000);
  assert.equal(r.queue.p50, 2 * 60_000); // queued at :00, runner acquired at :02
  assert.equal(r.critical!.name, "test");
  assert.equal(r.critical!.lastShare, 1);
  // Killing `test` entirely would end the run at :06 (lint) — 18 minutes earlier.
  assert.equal(r.critical!.savingMs, 18 * 60_000);
});

test("no dominant last job is reported as such, not as a 1% bottleneck", () => {
  const runs = [run({ id: 1 }), run({ id: 2 }), run({ id: 3 }), run({ id: 4 })];
  const jobs = [
    [job({ name: "a", start: 0, end: 10 }), job({ name: "b", start: 0, end: 5 })],
    [job({ name: "b", start: 0, end: 10 }), job({ name: "c", start: 0, end: 5 })],
    [job({ name: "c", start: 0, end: 10 }), job({ name: "d", start: 0, end: 5 })],
    [job({ name: "d", start: 0, end: 10 }), job({ name: "a", start: 0, end: 5 })],
  ];
  const r = analyze("o/r", runs, jobs);
  assert.equal(r.critical, null);
  assert.equal(r.criticalSpread, 4);
});

test("a composite-action job is skipped for one the API can see inside", () => {
  const step = (name: string, start: number, end: number) => ({
    name,
    number: 1,
    conclusion: "success",
    started_at: iso(start),
    completed_at: iso(end),
  });
  const jobs = [
    [
      job({
        name: "Stats",
        start: 0,
        end: 30,
        steps: [step("Run ./.github/actions/next-stats", 0, 29), step("Checkout", 29, 30)],
      }),
      job({
        name: "test",
        start: 0,
        end: 20,
        steps: [step("Run tests", 0, 12), step("Setup Node", 12, 18), step("Checkout", 18, 20)],
      }),
    ],
  ];
  const r = analyze("o/r", [run({ id: 1 })], jobs);
  assert.equal(r.families[0]!.name, "Stats");
  assert.equal(r.inside!.job, "test"); // slowest is opaque, so break down the visible one
  assert.equal(r.inside!.skipped!.name, "Stats");
  assert.equal(r.inside!.dominantStep, null);
});

test("flaky from reruns and from a commit that both passed and failed", () => {
  const runs = [run({ id: 1, head_sha: "abc", conclusion: "failure" }), run({ id: 2, head_sha: "abc" })];
  const jobs = [
    [
      job({ name: "e2e", start: 0, end: 5, run_attempt: 1, conclusion: "failure" }),
      job({ name: "e2e", start: 5, end: 10, run_attempt: 2, conclusion: "success" }),
    ],
    [job({ name: "unit", start: 0, end: 5, conclusion: "success" })],
  ];
  const r = analyze("o/r", runs, jobs);
  assert.deepEqual(r.flaky, [{ name: "e2e", reruns: 1, sameCommit: 1 }]);
  assert.equal(r.rerunRuns, 1);
  assert.deepEqual(r.failing, []); // 1 failure out of 2 is not a "50% failure rate" worth printing
  assert.equal(r.commits, 1); // both runs are the same push
});

test("failure rates need a real sample before they're reported", () => {
  const runs = Array.from({ length: 6 }, (_, i) => run({ id: i + 1, head_sha: `s${i}` }));
  const jobs = runs.map((_, i) => [job({ name: "e2e", start: 0, end: 5, conclusion: i < 2 ? "failure" : "success" })]);
  const r = analyze("o/r", runs, jobs);
  assert.equal(r.failing.length, 1);
  assert.deepEqual(
    { ...r.failing[0]!, burnedUsd: 0 },
    { name: "e2e", finished: 6, failed: 2, rate: 1 / 3, burnedMs: 10 * 60_000, burnedUsd: 0 },
  );
});

test("a job that fails more than half the time is costed, not just counted", () => {
  const runs = Array.from({ length: 6 }, (_, i) => run({ id: i + 1, head_sha: `s${i}` }));
  const jobs = runs.map((_, i) => [
    job({ name: "broken", start: 0, end: 10, labels: ["ubuntu-latest-8-cores"], conclusion: i < 5 ? "failure" : "success" }),
  ]);
  const r = analyze("o/r", runs, jobs, { private: false });
  assert.equal(r.failingTotal.families, 1);
  assert.equal(r.failingTotal.burnedMs, 50 * 60_000); // 5 failed runs x 10 minutes
  assert.equal(r.failingTotal.burnedUsd, 50 * 0.032); // larger runner, billed on public repos too
});

test("the critical path is reconstructed from job timing alone", () => {
  // build 0-6, then test 6-18 (starts as build ends), then publish 18-22. lint runs alongside.
  const jobs = [
    [
      job({ name: "build", start: 0, end: 6 }),
      job({ name: "lint", start: 0, end: 3 }),
      job({ name: "test (1/2)", start: 6, end: 18 }),
      job({ name: "publish", start: 18, end: 22 }),
    ],
  ];
  const r = analyze("o/r", [run({ id: 1 })], jobs);
  assert.deepEqual(
    r.criticalPath!.steps.map((s) => s.name),
    ["build", "test", "publish"],
  );
  assert.equal(r.criticalPath!.totalMs, 22 * 60_000);
  assert.equal(r.criticalPath!.coverage[0]!.share, 1);
});

test("runs left going after a newer push replaced them are counted as waste", () => {
  // Run 1 starts at :00 and finishes at :30; run 2 for a different sha starts at :10.
  const runs = [
    run({ id: 1, head_sha: "old", created_at: iso(0) }),
    run({ id: 2, head_sha: "new", created_at: iso(10) }),
  ];
  const jobs = [[job({ name: "test", start: 0, end: 30 })], [job({ name: "test", start: 10, end: 20 })]];
  const r = analyze("o/r", runs, jobs);
  assert.equal(r.superseded.runs, 1);
  assert.equal(r.superseded.hours, 0.5);
});

test("one same-commit disagreement is noise, two is a signal", () => {
  const mk = (sha: string, ok: boolean) => [job({ name: "e2e", start: 0, end: 5, conclusion: ok ? "success" : "failure" })];
  const runs = [
    run({ id: 1, head_sha: "a" }),
    run({ id: 2, head_sha: "a" }),
    run({ id: 3, head_sha: "b" }),
    run({ id: 4, head_sha: "b" }),
  ];
  const once = analyze("o/r", runs.slice(0, 2), [mk("a", false), mk("a", true)]);
  assert.deepEqual(once.flaky, []);
  const twice = analyze("o/r", runs, [mk("a", false), mk("a", true), mk("b", false), mk("b", true)]);
  assert.deepEqual(twice.flaky, [{ name: "e2e", reruns: 0, sameCommit: 2 }]);
});

test("wait is measured per commit, across every workflow the push triggered", () => {
  // One push, two workflows: a 30s bot comment and a 40m test run. The wait is 40m, not 30s.
  const runs = [run({ id: 1, head_sha: "abc" }), run({ id: 2, head_sha: "abc" })];
  const jobs = [[job({ name: "comment", start: 0, end: 1 })], [job({ name: "test", start: 0, end: 40 })]];
  const r = analyze("o/r", runs, jobs);
  assert.equal(r.commits, 1);
  assert.equal(r.wait.p50, 40 * 60_000);
  assert.equal(r.critical!.name, "test");
  assert.equal(r.critical!.savingMs, 39 * 60_000); // without `test`, green at :01
});

test("real cost counts larger runners on public repos, imputed stays separate", () => {
  const jobs = [
    [
      job({ name: "big", start: 0, end: 10, labels: ["ubuntu-latest-16-cores"] }),
      job({ name: "small", start: 0, end: 10, labels: ["ubuntu-latest"] }),
    ],
  ];
  // 30-minute window -> x1440 to reach a month
  const runs = [run({ id: 1 })];
  const r = analyze("o/r", runs, jobs, { private: false });
  assert.equal(r.cost.largerRunnerJobs, 1);
  assert.ok(r.cost.realMonthlyUsd > 0);
  assert.ok(r.cost.imputedMonthlyUsd > r.cost.realMonthlyUsd);
  assert.equal(r.extrapolated, true);

  const priv = analyze("o/r", runs, jobs, { private: true });
  assert.equal(priv.cost.realMonthlyUsd, priv.cost.imputedMonthlyUsd);
});
