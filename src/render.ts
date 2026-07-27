import type { Report } from "./analyze.ts";

const color = process.env.NO_COLOR ? false : process.stdout.isTTY;
const c = (code: string) => (s: string | number) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c("1");
const dim = c("2");
const cyan = c("36");
const yellow = c("33");

const RULE = "─".repeat(64);

export function fmtDuration(msVal: number): string {
  const s = Math.round(msVal / 1000);
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
}

const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

const fmtSpan = (days: number) => (days < 2 ? `${(days * 24).toFixed(1)}h` : `${Math.round(days)} days`);
const fmtHours = (h: number) => (h >= 100 ? Math.round(h).toLocaleString("en-US") : h.toFixed(1));

/** Windows measured in hours are the common case on busy repos — say so instead of printing "27 Jul – 27 Jul". */
function fmtWindow(r: Report): string {
  const runs = `last ${r.runs} runs`;
  if (r.windowDays < 2) {
    const span = r.windowDays * 24;
    const day = new Date(r.to).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
    return `${runs} · ${span.toFixed(1)} hours · ${day}`;
  }
  return `${runs} · ${Math.round(r.windowDays)} days · ${fmtDate(r.from)} – ${fmtDate(r.to)}`;
}

const triggerNote = (r: Report) =>
  r.events.length ? `${r.events.join(" + ")} only` : r.allEvents ? "every trigger" : "push and PR triggers";

const pct = (n: number) => `${Math.round(n * 100)}%`;
const usd = (n: number) =>
  n >= 1000 ? `$${Math.round(n).toLocaleString("en-US")}` : n >= 10 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`;

function bar(share: number, width = 22): string {
  const filled = Math.max(1, Math.round(share * width));
  return "▓".repeat(filled) + "░".repeat(Math.max(0, width - filled));
}

/** Truncate from the middle: sibling job names differ in the tail, and cutting the tail makes them identical. */
const pad = (s: string, n: number) =>
  s.length <= n ? s.padEnd(n) : `${s.slice(0, Math.ceil(n / 2) - 1)}…${s.slice(-(Math.floor(n / 2) - 1))}`;

export function renderTerminal(r: Report): string {
  const L: string[] = [""];
  L.push(`  ${bold(cyan("ci-audit"))}  ${bold(r.repo)}`);
  L.push(dim(`  ${fmtWindow(r)} · ${triggerNote(r)}`));
  L.push("");

  // The headline is the wait, not the fleet total — nobody feels aggregate CI-hours.
  L.push(
    `  ⏱  ${bold(`${fmtDuration(r.wait.p50)} median wait ${r.wait.green ? "for green" : "per commit"}`)}` +
      dim(`  ·  ${fmtDuration(r.wait.p95)} at p95`),
  );
  // Queue time is only worth a line when it is actually part of the problem. Silence is a finding.
  const queueNote =
    r.queue.shareOfWait >= 0.05 ? `  ·  ⏳ ${fmtDuration(r.queue.p50)} median queue (${pct(r.queue.shareOfWait)} of wait)` : "";
  L.push(dim(`     ${fmtHours(r.totalHours)} CI-hours across ${r.jobs} jobs${queueNote}`));
  L.push(
    dim(`     ${r.commits} commits · ${r.runs} runs · `) +
      (r.runsPerCommit >= 4 ? yellow(`${r.runsPerCommit.toFixed(1)} workflow runs per push`) : dim(`${r.runsPerCommit.toFixed(1)} runs per push`)),
  );

  if (r.cost.realWindowUsd >= 1) {
    L.push("");
    L.push(
      `  💸 ${bold(usd(r.cost.realWindowUsd))} billed in this window` +
        dim(r.private ? " at GitHub-hosted rates" : ` — ${r.cost.largerRunnerJobs} larger-runner jobs, billed even on public repos`),
    );
  }
  L.push("");

  if (r.lowSignal) {
    L.push(yellow(`  ⚠ every job here finishes in under a minute — this window is automation, not a test suite.`));
    L.push(yellow(`    The real CI may run on a trigger not sampled (try --events all) or outside Actions.`));
    L.push("");
  }

  const head = r.grouped ? "SLOWEST JOB FAMILIES" : "SLOWEST JOBS";
  L.push(`  ${bold(head)}${" ".repeat(Math.max(1, 30 - head.length))}${dim(r.grouped ? "shards    total      p50    share" : "  jobs    total      p50    share")}`);
  L.push(`  ${dim(RULE)}`);
  for (const f of r.families) {
    L.push(
      `  ${pad(f.name, 30)}${String(r.grouped ? f.shards : f.jobs).padStart(6)}${fmtDuration(f.totalMs).padStart(9)}${fmtDuration(f.p50).padStart(9)}${pct(f.share).padStart(9)}`,
    );
  }
  if (r.tail.hiddenFamilies) {
    L.push(
      dim(
        `  top ${r.families.length} = ${pct(r.tail.shownShare)} of CI time · ${r.tail.hiddenFamilies} more ${r.grouped ? "families" : "jobs"} = ${pct(r.tail.hiddenShare)}` +
          (r.grouped ? ` (${r.tail.totalVariants} job variants total)` : ""),
      ),
    );
  }
  L.push("");

  // The gap between "slowest job is 11m" and "median wait is 27m" is dependency chains, not one slow job.
  if (r.criticalPath) {
    L.push(`  🎯 ${bold("critical path")} ${dim(`(inferred from timing · ${pct(r.criticalPath.matched / r.criticalPath.measured)} of commits)`)}`);
    // Wrap: a five-job chain on one line runs past 150 columns and stops being screenshot-able.
    const wrapped: string[] = [];
    let cur = "";
    for (const s of r.criticalPath.steps) {
      const piece = `${s.name} (${fmtDuration(s.p50)})`;
      const joined = cur ? `${cur} → ${piece}` : piece;
      if (cur && joined.length > 66) {
        wrapped.push(`${cur} →`);
        cur = piece;
      } else cur = joined;
    }
    wrapped.push(`${cur}  =  ${bold(fmtDuration(r.criticalPath.totalMs))}`);
    for (const [i, w] of wrapped.entries()) L.push(`     ${i ? "  " : ""}${w}`);
    if (r.criticalPath.shareOfWait > 0)
      L.push(`     → ${bold(pct(Math.min(1, r.criticalPath.shareOfWait)))} of the ${fmtDuration(r.wait.p50)} median wait is these ${r.criticalPath.steps.length} jobs in sequence`);
    // Only worth saying about a job big enough for the advice to be true.
    const lead = r.criticalPath.coverage[0];
    if (lead && lead.share >= 0.5 && lead.p50 >= 30_000)
      L.push(`     → ${lead.name} is on the path in ${pct(lead.share)} of commits — a minute saved there is a minute saved everywhere`);
  } else if (r.critical) {
    L.push(`  🎯 ${bold("critical path")}: ${cyan(r.critical.name)} finishes last in ${pct(r.critical.lastShare)} of commits`);
    if (r.critical.savingMs > 0)
      L.push(`     → eliminating it would cut median wait by ~${bold(fmtDuration(r.critical.savingMs))}`);
  } else {
    L.push(dim(`  🎯 no consistent bottleneck — the last job varies across ${r.criticalSpread} ${r.grouped ? "families" : "jobs"}`));
  }
  if (r.spread.ratio >= 2) {
    const ratio = r.spread.ratio >= 10 ? `${Math.round(r.spread.ratio)}×` : `${r.spread.ratio.toFixed(1)}×`;
    L.push(
      dim(`     p95 is ${ratio} the median — `) +
        dim(r.spread.driver ? `${r.spread.driver} is last in most slow runs` : "the tail is broad, not one job"),
    );
  }
  L.push("");

  if (r.superseded.runs) {
    L.push(
      `  ♻️  ${bold(`${r.superseded.runs} superseded runs`)} ran to completion on commits a newer push had already replaced`,
    );
    L.push(
      dim(`     ${fmtHours(r.superseded.hours)} CI-hours (${pct(r.superseded.share)} of total`) +
        dim(r.superseded.windowUsd >= 1 ? `, ${usd(r.superseded.windowUsd)}) — ` : ") — ") +
        dim(`a concurrency block with cancel-in-progress reclaims it`),
    );
    L.push("");
  }

  if (r.inside) {
    L.push(`  ${bold("INSIDE")}  ${bold(cyan(r.inside.job))}   ${dim("(p50 per step)")}`);
    L.push(`  ${dim(RULE)}`);
    if (r.inside.skipped) {
      L.push(yellow(`  ⓘ skipped ${r.inside.skipped.name} (slower): ${pct(r.inside.skipped.share)} of it is one step,`));
      L.push(yellow(`    "${r.inside.skipped.step}" — nothing left for the API to break down.`));
      L.push("");
    }
    if (r.inside.dominantStep) {
      L.push(yellow(`  ⚠ ${pct(1 - r.inside.visibility)} of this job is a single step, "${r.inside.dominantStep}" —`));
      L.push(yellow(`    a composite action or one big script. The API can't see inside either.`));
    }
    for (const s of r.inside.steps) {
      L.push(`  ${dim(bar(s.share))}  ${pad(s.name, 26)}${fmtDuration(s.p50).padStart(8)} ${pct(s.share).padStart(5)}`);
    }
    if (r.inside.collapsed) L.push(dim(`  ${" ".repeat(24)}+ ${r.inside.collapsed} steps under 1%`));
    if (r.inside.stepCount > 25)
      L.push(dim(`  ${" ".repeat(24)}${r.inside.stepCount} steps in one job — worth a look on its own`));
    L.push("");
  }

  if (r.failing.length) {
    L.push(`  ${bold("MOST FAILING")}${" ".repeat(22)}${dim("runs  failed   rate  burned      $")}`);
    L.push(`  ${dim(RULE)}`);
    for (const f of r.failing)
      L.push(
        `  ${pad(f.name, 30)}${String(f.finished).padStart(6)}${String(f.failed).padStart(8)}${pct(f.rate).padStart(7)}` +
          `${fmtDuration(f.burnedMs).padStart(9)}${(f.burnedUsd >= 0.01 ? usd(f.burnedUsd) : "—").padStart(7)}`,
      );
    if (r.failingTotal.families) {
      L.push(
        yellow(
          `  ${r.failingTotal.families} ${r.failingTotal.families === 1 ? (r.grouped ? "family fails" : "job fails") : (r.grouped ? "families fail" : "jobs fail")} more than half the time, burning ` +
            `${fmtDuration(r.failingTotal.burnedMs)} of runner time` +
            (r.failingTotal.burnedUsd >= 1 ? ` (${usd(r.failingTotal.burnedUsd)}, ~${usd(r.failingTotal.monthlyUsd)}/mo)` : ""),
        ),
      );
    }
    L.push("");
  }

  L.push(`  ${bold("FLAKY")} ${dim("(reruns · same job, same commit, different answer)")}`);
  L.push(`  ${dim(RULE)}`);
  if (r.flaky.length) {
    const anyReruns = r.flaky.some((f) => f.reruns > 0);
    L.push(dim(`  ${" ".repeat(46)}${anyReruns ? "reruns  same-commit" : "  same-commit"}`));
    for (const f of r.flaky)
      L.push(
        `  ${pad(f.name, 46)}${anyReruns ? String(f.reruns).padStart(6) : ""}${String(f.sameCommit).padStart(12)}`,
      );
  } else {
    L.push(dim(`  no evidence in this window — ${r.rerunRuns} of ${r.runs} runs were rerun, no job disagreed with itself twice`));
  }
  L.push("");

  // Extrapolations live down here. The measured number gets the headline; the guesses get a footnote.
  const differs = r.cost.imputedMonthlyUsd > r.cost.realMonthlyUsd * 1.05;
  L.push(
    dim(
      `  ⓘ projected: ${r.cost.realWindowUsd >= 1 ? `~${usd(r.cost.realMonthlyUsd)}/mo real` : "~$0/mo real (public repo, standard runners)"}` +
        (!r.private && differs ? ` · ~${usd(r.cost.imputedMonthlyUsd)}/mo if every job were billed` : ""),
    ),
  );
  if (r.extrapolated)
    L.push(dim(`    extrapolated from ${fmtSpan(r.windowDays)} — weekday/weekend mix not represented`));
  if (r.cost.selfHostedJobs) L.push(dim(`  ⚠ ${r.cost.selfHostedJobs} jobs on self-hosted runners — time counted, cost unknowable`));
  if (r.cost.unknownRunnerJobs) L.push(dim(`  ⚠ ${r.cost.unknownRunnerJobs} jobs with unrecognised runner labels — excluded from cost`));
  L.push(dim(`  ⓘ step timing is share of wall-clock, not billed time · ${r.requests} API requests`));
  L.push("");
  return L.join("\n");
}

export function renderMarkdown(r: Report): string {
  const L: string[] = [];
  L.push(`## ci-audit — \`${r.repo}\``);
  L.push(`_${fmtWindow(r)} · ${triggerNote(r)}_`);
  L.push("");
  L.push(
    `**${fmtDuration(r.wait.p50)} median wait ${r.wait.green ? "for green" : "per commit"}**, ${fmtDuration(r.wait.p95)} at p95.` +
      ` ${fmtHours(r.totalHours)} CI-hours across ${r.jobs} jobs, ${r.commits} commits, ${r.runs} runs.` +
      (r.queue.p50 ? ` Queue time: ${fmtDuration(r.queue.p50)} median (${pct(r.queue.shareOfWait)} of the wait).` : ""),
  );
  L.push("");
  L.push(
    r.cost.realMonthlyUsd >= 1
      ? `**${usd(r.cost.realMonthlyUsd)}/mo real cost**${r.private ? "" : ` (${r.cost.largerRunnerJobs} larger-runner jobs — billed even on public repos)`}. ~${usd(r.cost.imputedMonthlyUsd)}/mo if every job were billed (hypothetical).`
      : `~$0 real cost (public repo on standard runners). ~${usd(r.cost.imputedMonthlyUsd)}/mo if private (hypothetical).`,
  );
  if (r.extrapolated) L.push(`> ⚠ Monthly figures are extrapolated from ${(r.windowDays * 24).toFixed(1)} hours of activity.`);
  L.push("");

  if (r.lowSignal)
    L.push(
      "> ⚠ Every job in this window finishes in under a minute — this is automation, not a test suite. The real CI may run on a trigger not sampled (`--events all`) or outside Actions.\n",
    );
  L.push(`### Slowest job ${r.grouped ? "families" : "jobs"}`);
  L.push(`| ${r.grouped ? "Family" : "Job"} | ${r.grouped ? "Shards" : "Jobs"} | Total | p50 | Share | Failed |`);
  L.push("|---|---|---|---|---|---|");
  for (const f of r.families)
    L.push(
      `| ${f.name} | ${r.grouped ? f.shards : f.jobs} | ${fmtDuration(f.totalMs)} | ${fmtDuration(f.p50)} | ${pct(f.share)} | ${pct(f.failRate)} |`,
    );
  if (r.tail.hiddenFamilies)
    L.push(`\n_Top ${r.families.length} = ${pct(r.tail.shownShare)} of CI time; ${r.tail.hiddenFamilies} more = ${pct(r.tail.hiddenShare)}._`);
  L.push("");

  L.push("### Critical path");
  if (r.criticalPath) {
    L.push(
      `\`${r.criticalPath.steps.map((s) => `${s.name} (${fmtDuration(s.p50)})`).join(" → ")}\` = **${fmtDuration(r.criticalPath.totalMs)}**` +
        ` — ${pct(Math.min(1, r.criticalPath.shareOfWait))} of the ${fmtDuration(r.wait.p50)} median wait, in sequence.` +
        ` Inferred from job timing on ${pct(r.criticalPath.matched / r.criticalPath.measured)} of commits.`,
    );
    const lead = r.criticalPath.coverage[0];
    if (lead && lead.share >= 0.5)
      L.push(`\n\`${lead.name}\` is on the path in ${pct(lead.share)} of commits — a minute saved there is a minute saved everywhere.`);
  } else if (r.critical) {
    L.push(
      `\`${r.critical.name}\` finishes last in ${pct(r.critical.lastShare)} of commits.` +
        (r.critical.savingMs > 0 ? ` Eliminating it would cut median wait by ~${fmtDuration(r.critical.savingMs)}.` : ""),
    );
  } else {
    L.push(`No consistent bottleneck — the last job varies across ${r.criticalSpread} ${r.grouped ? "families" : "jobs"}.`);
  }
  if (r.spread.ratio >= 2)
    L.push(
      `\np95 is ${r.spread.ratio.toFixed(1)}× the median — ${r.spread.driver ? `\`${r.spread.driver}\` is last in most slow runs.` : "the tail is broad, not one job."}`,
    );
  if (r.superseded.runs) {
    L.push("");
    L.push(
      `### Superseded work\n${r.superseded.runs} runs ran to completion on commits a newer push had already replaced — ` +
        `${fmtHours(r.superseded.hours)} CI-hours, ${pct(r.superseded.share)} of total` +
        (r.superseded.windowUsd >= 1 ? `, ${usd(r.superseded.windowUsd)}` : "") +
        `. A \`concurrency\` block with \`cancel-in-progress: true\` reclaims it.`,
    );
  }
  L.push("");

  if (r.inside) {
    L.push(`### Inside \`${r.inside.job}\``);
    if (r.inside.dominantStep)
      L.push(`> ⚠ ${pct(1 - r.inside.visibility)} of this job is a single step, \`${r.inside.dominantStep}\` — likely a composite action the API can't see inside.\n`);
    L.push("| Step | p50 | Share |");
    L.push("|---|---|---|");
    for (const s of r.inside.steps) L.push(`| ${s.name} | ${fmtDuration(s.p50)} | ${pct(s.share)} |`);
    if (r.inside.collapsed) L.push(`| _+ ${r.inside.collapsed} steps under 1%_ | | |`);
    L.push("");
  }

  L.push("### Flaky");
  if (r.flaky.length) {
    L.push("| Job | Flaky reruns | Same-commit disagreements |");
    L.push("|---|---|---|");
    for (const f of r.flaky) L.push(`| ${f.name} | ${f.reruns} | ${f.sameCommit} |`);
  } else {
    L.push(`_No evidence in this window — ${r.rerunRuns} of ${r.runs} runs were rerun, and no commit both passed and failed._`);
  }
  L.push("");

  if (r.failing.length) {
    L.push("### Most failing");
    L.push("| Job | Runs | Failed | Rate | Time burned | $ |");
    L.push("|---|---|---|---|---|---|");
    for (const f of r.failing)
      L.push(
        `| ${f.name} | ${f.finished} | ${f.failed} | ${pct(f.rate)} | ${fmtDuration(f.burnedMs)} | ${f.burnedUsd >= 0.01 ? usd(f.burnedUsd) : "—"} |`,
      );
    if (r.failingTotal.families)
      L.push(
        `\n**${r.failingTotal.families} ${r.grouped ? "families" : "jobs"} fail more than half the time**, burning ${fmtDuration(r.failingTotal.burnedMs)} of runner time` +
          (r.failingTotal.burnedUsd >= 1 ? ` (${usd(r.failingTotal.burnedUsd)}, ~${usd(r.failingTotal.monthlyUsd)}/mo).` : "."),
      );
    L.push("");
  }

  const notes = [
    r.cost.selfHostedJobs ? `${r.cost.selfHostedJobs} self-hosted jobs — time counted, cost unknowable` : "",
    r.cost.unknownRunnerJobs ? `${r.cost.unknownRunnerJobs} jobs with unrecognised runner labels excluded from cost` : "",
    "Step timing is share of wall-clock, not billed time.",
  ].filter(Boolean);
  L.push(notes.map((n) => `- ${n}`).join("\n"));
  L.push("");
  return L.join("\n");
}
