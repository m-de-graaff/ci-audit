import type { Job, Run } from "./github.ts";

export interface FamilyStat {
  name: string;
  shards: number;
  jobs: number;
  totalMs: number;
  p50: number;
  p95: number;
  share: number;
  failed: number;
  finished: number;
  failRate: number;
  lastCount: number;
}

export interface StepStat {
  name: string;
  p50: number;
  share: number;
}

export interface PathStep {
  name: string;
  p50: number;
}

export interface Report {
  repo: string;
  private: boolean;
  grouped: boolean;
  runs: number;
  commits: number;
  runsPerCommit: number;
  events: string[];
  allEvents: boolean;
  jobs: number;
  from: string;
  to: string;
  windowDays: number;
  extrapolated: boolean;
  wait: { p50: number; p95: number; samples: number; green: boolean };
  queue: { p50: number; p95: number; shareOfWait: number };
  totalHours: number;
  cost: {
    realWindowUsd: number;
    realMonthlyUsd: number;
    imputedMonthlyUsd: number;
    billedMinutes: number;
    largerRunnerJobs: number;
    selfHostedJobs: number;
    unknownRunnerJobs: number;
  };
  families: FamilyStat[];
  tail: { shownShare: number; hiddenFamilies: number; hiddenShare: number; totalVariants: number };
  critical: { name: string; lastShare: number; savingMs: number } | null;
  criticalSpread: number;
  criticalPath: {
    steps: PathStep[];
    totalMs: number;
    shareOfWait: number;
    matched: number;
    measured: number;
    coverage: { name: string; share: number; p50: number }[];
  } | null;
  spread: { ratio: number; driver: string | null };
  lowSignal: boolean;
  superseded: { runs: number; hours: number; share: number; windowUsd: number };
  inside: {
    job: string;
    steps: StepStat[];
    stepCount: number;
    collapsed: number;
    visibility: number;
    dominantStep: string | null;
    skipped: { name: string; step: string; share: number } | null;
  } | null;
  flaky: { name: string; reruns: number; sameCommit: number }[];
  rerunRuns: number;
  failing: { name: string; finished: number; failed: number; rate: number; burnedMs: number; burnedUsd: number }[];
  failingTotal: { families: number; burnedMs: number; burnedUsd: number; monthlyUsd: number };
  requests: number;
}

const at = (s: string | null | undefined) => (s ? new Date(s).getTime() : NaN);
const ms = (a: string | null | undefined, b: string | null | undefined) => {
  const x = at(a);
  const y = at(b);
  return Number.isNaN(x) || Number.isNaN(y) ? 0 : Math.max(0, y - x);
};

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i]!;
}

const num = (xs: number[]) => [...xs].sort((a, b) => a - b);

/**
 * `test prod (3/10) / build` -> `test prod`. Shards and matrix variants are the same logical job,
 * and leaving them split makes every real bottleneck look like a rounding error.
 */
export function family(name: string): string {
  const stripped = name
    .replace(/\s*\(\d+\s*\/\s*\d+\)/g, "") // (3/10)
    .replace(/\s*\(\d+\)/g, "") // (20)
    .replace(/\s*\([^()]*\)\s*$/, "") // (18, ubuntu-latest), (3 variants)
    .replace(/\s*\/\s*build$/, "")
    .trim();
  return stripped || name;
}

// ponytail: public per-minute rates, Linux/Windows/macOS baseline. Drifts — re-check before trusting.
const RATE_LINUX = 0.008;
const RATE_WINDOWS = 0.016;
const RATE_MACOS = 0.08;

export type Runner =
  | { kind: "hosted"; rate: number; larger: boolean }
  | { kind: "self-hosted" }
  | { kind: "unknown" };

export function classifyRunner(labels: string[] | undefined, runnerName?: string | null): Runner {
  const ls = (labels ?? []).map((l) => l.toLowerCase());
  if (ls.includes("self-hosted")) return { kind: "self-hosted" };

  const label = ls.find((l) => /ubuntu|linux|windows|macos/.test(l));
  if (!label) {
    return /^github actions/i.test(runnerName ?? "")
      ? { kind: "hosted", rate: RATE_LINUX, larger: false }
      : { kind: "unknown" };
  }

  const cores = Number(/(\d+)\s*-?\s*core/.exec(label)?.[1] ?? 0);
  if (/macos/.test(label)) {
    const larger = cores > 3;
    return { kind: "hosted", rate: RATE_MACOS * (larger ? cores / 3 : 1), larger };
  }
  const base = /windows/.test(label) ? RATE_WINDOWS : RATE_LINUX;
  const larger = cores > 2;
  return { kind: "hosted", rate: base * (larger ? cores / 2 : 1), larger };
}

export interface AnalyzeOpts {
  inside?: string;
  top?: number;
  requests?: number;
  private?: boolean;
  ungrouped?: boolean;
  events?: string[];
  allEvents?: boolean;
}

export function analyze(repo: string, runs: Run[], jobsPerRun: Job[][], opts: AnalyzeOpts = {}): Report {
  const key = opts.ungrouped ? (n: string) => n : family;
  const top = opts.top ?? 8;

  // Skipped jobs report near-zero durations and would drag every percentile down.
  const perRun = jobsPerRun.map((js) =>
    js.filter((j) => j.started_at && j.completed_at && j.conclusion !== "skipped"),
  );
  const timed = perRun.flat();

  type Acc = { durations: number[]; shards: Set<string>; ok: number; bad: number };
  const byFamily = new Map<string, Acc>();
  const cost = {
    realWindowUsd: 0,
    realMonthlyUsd: 0,
    imputedMonthlyUsd: 0,
    billedMinutes: 0,
    largerRunnerJobs: 0,
    selfHostedJobs: 0,
    unknownRunnerJobs: 0,
  };
  const queues: number[] = [];
  const burnedMs = new Map<string, number>();
  const burnedUsd = new Map<string, number>();
  const jobRealUsd = new Map<number, number>();
  let totalMs = 0;
  let largerUsd = 0;

  for (const j of timed) {
    const d = ms(j.started_at, j.completed_at);
    totalMs += d;
    if (j.created_at) queues.push(ms(j.created_at, j.started_at));

    const name = key(j.name);
    let a = byFamily.get(name);
    if (!a) byFamily.set(name, (a = { durations: [], shards: new Set(), ok: 0, bad: 0 }));
    a.durations.push(d);
    a.shards.add(j.name);
    if (j.conclusion === "success") a.ok++;
    else if (j.conclusion === "failure") a.bad++;

    const runner = classifyRunner(j.labels, j.runner_name);
    if (runner.kind === "self-hosted") cost.selfHostedJobs++;
    else if (runner.kind === "unknown") cost.unknownRunnerJobs++;
    else {
      const minutes = Math.ceil(d / 60_000); // GitHub rounds each job up to the minute
      cost.billedMinutes += minutes;
      cost.imputedMonthlyUsd += minutes * runner.rate;
      if (runner.larger) {
        cost.largerRunnerJobs++;
        largerUsd += minutes * runner.rate;
      }
      // What this job really costs: everything on a private repo, larger runners only on a public one.
      jobRealUsd.set(j.id, opts.private || runner.larger ? minutes * runner.rate : 0);
    }

    if (j.conclusion === "failure") {
      burnedMs.set(name, (burnedMs.get(name) ?? 0) + d);
      burnedUsd.set(name, (burnedUsd.get(name) ?? 0) + (jobRealUsd.get(j.id) ?? 0));
    }
  }

  // Time-to-green, measured per COMMIT, not per workflow run. A push fires many workflows and you
  // wait for all of them; taking the median per run just measures the fastest bot workflow.
  // `gap` is how much earlier the commit would have gone green without its last family.
  const byCommit = new Map<string, number[]>();
  runs.forEach((r, i) => (byCommit.get(r.head_sha) ?? byCommit.set(r.head_sha, []).get(r.head_sha)!).push(i));

  const CLUSTER_MS = 6 * 3_600_000;
  const commitStats: { wait: number; last: string; gap: number; green: boolean; gating: number }[] = [];
  for (const all of byCommit.values()) {
    // Nightly and dispatched runs reuse a commit's sha days later. Keep only the burst of
    // workflows the push itself set off, or one cron job turns a 4-minute wait into 19 hours.
    const times = all.map((i) => ({ i, t: at(runs[i]!.created_at) })).filter((x) => !Number.isNaN(x.t));
    if (!times.length) continue;
    times.sort((a, b) => a.t - b.t);
    const created = times[0]!.t;
    const idxs = times.filter((x) => x.t - created <= CLUSTER_MS).map((x) => x.i);

    // First attempt only. A rerun clicked two days later completes two days after the push and
    // would otherwise report as a 49-hour wait; reruns are what the flaky section is for.
    const jobs = idxs.flatMap((i) => perRun[i] ?? []).filter((j) => j.run_attempt === 1);
    const ends = jobs.map((j) => at(j.completed_at)).filter((n) => !Number.isNaN(n));
    if (!ends.length) continue;
    const end = Math.max(...ends);
    const lastFamily = key(jobs.find((j) => at(j.completed_at) === end)!.name);
    const otherEnds = jobs
      .filter((j) => key(j.name) !== lastFamily)
      .map((j) => at(j.completed_at))
      .filter((n) => !Number.isNaN(n));
    commitStats.push({
      wait: Math.max(0, end - created),
      last: lastFamily,
      gap: Math.max(0, end - (otherEnds.length ? Math.max(...otherEnds) : created)),
      green: idxs.every((i) => runs[i]!.conclusion === "success"),
      // The run that finished last is the one that gated this push — the only one whose chain matters.
      gating: idxs.find((i) => (perRun[i] ?? []).some((j) => at(j.completed_at) === end)) ?? idxs[0]!,
    });
  }

  const greenCount = commitStats.filter((r) => r.green).length;
  const selected = greenCount >= 5 ? commitStats.filter((r) => r.green) : commitStats;
  const waits = selected.map((r) => r.wait);
  const waitSorted = num(waits);
  const wait = {
    p50: percentile(waitSorted, 0.5),
    p95: percentile(waitSorted, 0.95),
    samples: waits.length,
    green: greenCount >= 5,
  };

  const queueSorted = num(queues);
  const queueP50 = percentile(queueSorted, 0.5);
  const queue = {
    p50: queueP50,
    p95: percentile(queueSorted, 0.95),
    shareOfWait: wait.p50 ? queueP50 / wait.p50 : 0,
  };

  const lastCounts = new Map<string, number>();
  for (const r of selected) lastCounts.set(r.last, (lastCounts.get(r.last) ?? 0) + 1);

  const all: FamilyStat[] = [...byFamily.entries()]
    .map(([name, a]) => {
      const sorted = num(a.durations);
      const familyTotal = a.durations.reduce((x, y) => x + y, 0);
      return {
        name,
        shards: a.shards.size,
        jobs: a.durations.length,
        totalMs: familyTotal,
        p50: percentile(sorted, 0.5),
        p95: percentile(sorted, 0.95),
        share: totalMs ? familyTotal / totalMs : 0,
        failed: a.bad,
        finished: a.ok + a.bad,
        failRate: a.ok + a.bad ? a.bad / (a.ok + a.bad) : 0,
        lastCount: lastCounts.get(name) ?? 0,
      };
    })
    .sort((a, b) => b.totalMs - a.totalMs);

  const families = all.slice(0, top);
  const shownShare = families.reduce((s, f) => s + f.share, 0);
  const tail = {
    shownShare,
    hiddenFamilies: Math.max(0, all.length - families.length),
    hiddenShare: Math.max(0, 1 - shownShare),
    totalVariants: new Set(timed.map((j) => j.name)).size,
  };

  // Critical path = the family whose removal actually moves the median wait. Ranking by
  // "finishes last most often" picks up trailing notification jobs that save you 16 seconds.
  let critical: Report["critical"] = null;
  for (const [name, count] of lastCounts) {
    const without = num(selected.map((r) => (r.last === name ? r.wait - r.gap : r.wait)));
    const savingMs = wait.p50 - percentile(without, 0.5);
    if (savingMs > (critical?.savingMs ?? 0)) {
      critical = { name, lastShare: count / selected.length, savingMs };
    }
  }
  if (critical && critical.savingMs < 30_000) critical = null;

  // Where the wait actually goes: the median slowest job is 11m but the median wait is 27m, and the
  // difference is `needs:` edges. Infer them from timing — a job starting as another ends is gated on it.
  const p50Of = new Map(all.map((f) => [f.name, f.p50]));
  const pathCounts = new Map<string, number>();
  const onPath = new Map<string, number>();
  let measuredPaths = 0;
  for (const cs of selected) {
    const chain = criticalChain(
      (perRun[cs.gating] ?? []).filter((j) => j.run_attempt === 1),
      key,
    );
    if (!chain.length) continue;
    measuredPaths++;
    if (chain.length >= 2) pathCounts.set(chain.join("\u0000"), (pathCounts.get(chain.join("\u0000")) ?? 0) + 1);
    for (const f of new Set(chain)) onPath.set(f, (onPath.get(f) ?? 0) + 1);
  }

  const topPath = [...pathCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  const rawSteps = topPath ? topPath[0].split("\u0000").map((name) => ({ name, p50: p50Of.get(name) ?? 0 })) : [];
  const rawTotal = rawSteps.reduce((s, x) => s + x.p50, 0);
  // Gate jobs and notification steps ride the chain at 0-3 seconds. They are on the path but they
  // are not the path, and printing them buries the jobs that actually cost the wait.
  const pathSteps = rawSteps.filter((s) => s.p50 >= Math.max(5_000, rawTotal * 0.03));
  const pathTotal = pathSteps.reduce((s, x) => s + x.p50, 0);
  const criticalPath =
    topPath && pathSteps.length >= 2 && pathTotal > 0
      ? {
          steps: pathSteps,
          totalMs: pathTotal,
          shareOfWait: wait.p50 ? pathTotal / wait.p50 : 0,
          matched: topPath[1],
          measured: measuredPaths,
          coverage: [...onPath.entries()]
            .map(([name, n]) => ({ name, share: n / measuredPaths, p50: p50Of.get(name) ?? 0 }))
            .sort((a, b) => b.share * b.p50 - a.share * a.p50)
            .slice(0, 3),
        }
      : null;

  // Is the p95 one family blowing up, or everything degrading together? Different fix either way.
  const tailCut = percentile(num(selected.map((r) => r.wait)), 0.9);
  const slowCommits = selected.filter((r) => r.wait >= tailCut);
  const tailLast = new Map<string, number>();
  for (const r of slowCommits) tailLast.set(r.last, (tailLast.get(r.last) ?? 0) + 1);
  const tailTop = [...tailLast.entries()].sort((a, b) => b[1] - a[1])[0];
  const spread = {
    ratio: wait.p50 ? wait.p95 / wait.p50 : 0,
    driver: tailTop && slowCommits.length && tailTop[1] / slowCommits.length >= 0.5 ? tailTop[0] : null,
  };

  // Runs that kept going after a newer push replaced them — pure waste, fixed by a `concurrency` block.
  const endOf = perRun.map((js) => {
    const ends = js.map((j) => at(j.completed_at)).filter((n) => !Number.isNaN(n));
    return ends.length ? Math.max(...ends) : NaN;
  });
  const workflowGroups = new Map<string, number[]>();
  runs.forEach((r, i) => {
    const k = `${r.name ?? ""}\u0000${r.head_branch ?? ""}`;
    (workflowGroups.get(k) ?? workflowGroups.set(k, []).get(k)!).push(i);
  });
  let supersededRuns = 0;
  let supersededMs = 0;
  let supersededUsd = 0;
  for (const idxs of workflowGroups.values()) {
    for (const i of idxs) {
      if (runs[i]!.conclusion === "cancelled" || Number.isNaN(endOf[i]!)) continue;
      const replaced = idxs.some(
        (j) =>
          j !== i &&
          runs[j]!.head_sha !== runs[i]!.head_sha &&
          at(runs[j]!.created_at) > at(runs[i]!.created_at) &&
          at(runs[j]!.created_at) < endOf[i]!,
      );
      if (!replaced) continue;
      supersededRuns++;
      for (const j of perRun[i] ?? []) {
        supersededMs += ms(j.started_at, j.completed_at);
        supersededUsd += jobRealUsd.get(j.id) ?? 0;
      }
    }
  }

  const inside = buildInside(timed, families, key, opts.inside);

  // Flaky, two signals: rerun attempts, and the same commit disagreeing across runs.
  const flakyRerun = new Map<string, number>();
  let rerunRuns = 0;
  for (const jobs of perRun) {
    if (!jobs.some((j) => j.run_attempt > 1)) continue;
    rerunRuns++;
    const byJob = new Map<string, Job[]>();
    for (const j of jobs) (byJob.get(j.name) ?? byJob.set(j.name, []).get(j.name)!).push(j);
    for (const [name, attempts] of byJob) {
      attempts.sort((a, b) => a.run_attempt - b.run_attempt);
      const failedAt = attempts.findIndex((a) => a.conclusion === "failure");
      if (failedAt < 0) continue;
      if (attempts.slice(failedAt + 1).some((a) => a.conclusion === "success")) {
        const k = key(name);
        flakyRerun.set(k, (flakyRerun.get(k) ?? 0) + 1);
      }
    }
  }

  // Same job, same workflow, same commit, different answers. Scoping to the exact job name matters:
  // with 11 workflows per push, "the commit passed and failed" is otherwise just one always-red job.
  const bySha = new Map<string, Map<string, { ok: boolean; bad: boolean }>>();
  perRun.forEach((jobs, i) => {
    const run = runs[i];
    if (!run) return;
    const fams = bySha.get(run.head_sha) ?? bySha.set(run.head_sha, new Map()).get(run.head_sha)!;
    for (const j of jobs) {
      if (j.conclusion !== "success" && j.conclusion !== "failure") continue;
      const k = `${run.name ?? ""}\u0000${j.name}`;
      const e = fams.get(k) ?? fams.set(k, { ok: false, bad: false }).get(k)!;
      if (j.conclusion === "success") e.ok = true;
      else e.bad = true;
    }
  });
  const flakySameCommit = new Map<string, number>();
  for (const fams of bySha.values())
    for (const [k, e] of fams)
      if (e.ok && e.bad) {
        const name = key(k.split("\u0000")[1]!);
        flakySameCommit.set(name, (flakySameCommit.get(name) ?? 0) + 1);
      }

  const flaky = [...new Set([...flakyRerun.keys(), ...flakySameCommit.keys()])]
    .map((name) => ({
      name,
      reruns: flakyRerun.get(name) ?? 0,
      sameCommit: flakySameCommit.get(name) ?? 0,
    }))
    // A single disagreement is not evidence. Reruns are, because someone chose to press the button.
    .filter((f) => f.reruns > 0 || f.sameCommit >= 2)
    .sort((a, b) => b.reruns + b.sameCommit - (a.reruns + a.sameCommit))
    .slice(0, 8);

  const failing = all
    .filter((f) => f.failed > 0 && f.finished >= 5) // a 1-of-1 failure is not a 100% failure rate
    .sort((a, b) => b.failRate - a.failRate)
    .slice(0, 5)
    .map((f) => ({
      name: f.name,
      finished: f.finished,
      failed: f.failed,
      rate: f.failRate,
      burnedMs: burnedMs.get(f.name) ?? 0,
      burnedUsd: burnedUsd.get(f.name) ?? 0,
    }));

  // Jobs that fail more often than they pass are burning runner time to tell you nothing.
  const mostlyFailing = all.filter((f) => f.finished >= 5 && f.failRate > 0.5);
  const failingTotal = {
    families: mostlyFailing.length,
    burnedMs: mostlyFailing.reduce((s, f) => s + (burnedMs.get(f.name) ?? 0), 0),
    burnedUsd: mostlyFailing.reduce((s, f) => s + (burnedUsd.get(f.name) ?? 0), 0),
    monthlyUsd: 0,
  };

  const dates = runs.map((r) => at(r.created_at)).filter((n) => !Number.isNaN(n));
  const from = dates.length ? new Date(Math.min(...dates)) : new Date();
  const to = dates.length ? new Date(Math.max(...dates)) : new Date();
  // No clamping to a day: 300 runs of a busy repo can span hours, and pretending
  // otherwise silently understates every per-month figure.
  const windowDays = Math.max((to.getTime() - from.getTime()) / 86_400_000, 1 / 24);
  const perMonth = 30 / windowDays;

  return {
    repo,
    private: opts.private ?? false,
    grouped: !opts.ungrouped,
    runs: runs.length,
    commits: byCommit.size,
    runsPerCommit: byCommit.size ? runs.length / byCommit.size : 0,
    events: opts.events ?? [],
    allEvents: opts.allEvents ?? false,
    jobs: timed.length,
    from: from.toISOString(),
    to: to.toISOString(),
    windowDays,
    extrapolated: windowDays < 7,
    wait,
    queue,
    totalHours: totalMs / 3_600_000,
    cost: {
      ...cost,
      realWindowUsd: opts.private ? cost.imputedMonthlyUsd : largerUsd,
      imputedMonthlyUsd: cost.imputedMonthlyUsd * perMonth,
      realMonthlyUsd: (opts.private ? cost.imputedMonthlyUsd : largerUsd) * perMonth,
    },
    families,
    tail,
    critical,
    criticalSpread: lastCounts.size,
    criticalPath,
    spread,
    // Every top family finishing in under a minute means this window is linters and label bots,
    // not the test suite. Say so rather than presenting it as the repo's CI.
    lowSignal: families.length > 0 && families.every((f) => f.p50 < 60_000),
    superseded: {
      runs: supersededRuns,
      hours: supersededMs / 3_600_000,
      share: totalMs ? supersededMs / totalMs : 0,
      windowUsd: supersededUsd,
    },
    inside,
    flaky,
    rerunRuns,
    failing,
    failingTotal: { ...failingTotal, monthlyUsd: failingTotal.burnedUsd * perMonth },
    requests: opts.requests ?? 0,
  };
}

const CHAIN_SLACK_MS = 15_000; // a dependent job starts a few seconds after its predecessor finishes
const CHAIN_GAP_MS = 120_000; // a bigger hole means the job was waiting on something else entirely

/**
 * Walk backwards from the last job: its predecessor is whatever finished just before it started.
 * This reconstructs the `needs:` chain without fetching or parsing a single line of workflow YAML.
 */
export function criticalChain(jobs: Job[], key: (n: string) => string): string[] {
  const usable = jobs.filter((j) => j.started_at && j.completed_at && j.conclusion !== "skipped");
  if (!usable.length) return [];

  let cur = usable.reduce((a, b) => (at(b.completed_at) > at(a.completed_at) ? b : a));
  const path: string[] = [];
  const seen = new Set<string>();

  for (let hop = 0; hop < 12; hop++) {
    const fam = key(cur.name);
    if (seen.has(fam)) break;
    seen.add(fam);
    path.unshift(fam);

    const start = at(cur.started_at);
    const preds = usable.filter((j) => key(j.name) !== fam && at(j.completed_at) <= start + CHAIN_SLACK_MS);
    if (!preds.length) break;
    // Latest finisher wins; on a tie the longer job is the likelier gate.
    const best = preds.reduce((a, b) => {
      const d = at(b.completed_at) - at(a.completed_at);
      if (d !== 0) return d > 0 ? b : a;
      return ms(b.started_at, b.completed_at) > ms(a.started_at, a.completed_at) ? b : a;
    });
    if (start - at(best.completed_at) > CHAIN_GAP_MS) break;
    cur = best;
  }
  return path;
}

/** Visibility = 1 − the largest single step's share. A composite action scores ~0 and is worthless to break down. */
function buildInside(
  timed: Job[],
  families: FamilyStat[],
  key: (n: string) => string,
  wanted?: string,
): Report["inside"] {
  if (!families.length) return null;
  const scored = families.map((f) => ({ f, steps: stepStats(timed, f.name, key) }));
  const visibility = (steps: StepStat[]) => (steps.length ? 1 - (steps[0]?.share ?? 1) : 0);

  const explicit = wanted
    ? scored.find((s) => s.f.name.toLowerCase().includes(wanted.toLowerCase()))
    : undefined;
  if (wanted && !explicit) return null;

  const slowest = scored[0]!;
  const chosen = explicit ?? scored.find((s) => visibility(s.steps) >= 0.35) ?? slowest;
  const shown = chosen.steps.filter((s) => s.share >= 0.01).slice(0, 8);

  return {
    job: chosen.f.name,
    stepCount: chosen.steps.length,
    steps: shown.length ? shown : chosen.steps.slice(0, 8),
    collapsed: Math.max(0, chosen.steps.length - (shown.length || Math.min(8, chosen.steps.length))),
    visibility: visibility(chosen.steps),
    dominantStep: (chosen.steps[0]?.share ?? 0) > 0.6 ? (chosen.steps[0]?.name ?? null) : null,
    skipped:
      chosen !== slowest && (slowest.steps[0]?.share ?? 0) > 0.6
        ? { name: slowest.f.name, step: slowest.steps[0]!.name, share: slowest.steps[0]!.share }
        : null,
  };
}

function stepStats(jobs: Job[], familyName: string, key: (n: string) => string): StepStat[] {
  const byStep = new Map<string, number[]>();
  for (const j of jobs) {
    if (key(j.name) !== familyName) continue;
    for (const s of j.steps ?? []) {
      if (!s.started_at || !s.completed_at) continue;
      const arr = byStep.get(s.name) ?? byStep.set(s.name, []).get(s.name)!;
      arr.push(ms(s.started_at, s.completed_at));
    }
  }
  const stats = [...byStep.entries()].map(([name, ds]) => ({ name, p50: percentile(num(ds), 0.5), share: 0 }));
  const sum = stats.reduce((a, s) => a + s.p50, 0);
  for (const s of stats) s.share = sum ? s.p50 / sum : 0;
  return stats.sort((a, b) => b.p50 - a.p50);
}
