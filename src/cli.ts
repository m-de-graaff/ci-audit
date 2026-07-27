#!/usr/bin/env node
import { parseArgs } from "node:util";
import { GitHub, findToken, mapPool, type Job, type Run } from "./github.ts";
import { analyze } from "./analyze.ts";
import { renderMarkdown, renderTerminal } from "./render.ts";

const HELP = `
  ci-audit <owner/repo> [options]

  See where your CI time actually goes.

  --days <n>       cover the last n days (spreads the sample across them)
  --runs <n>       runs to analyze (default 200, max 1000)
  --sample         quick pass, stays under the 60 req/hr unauthenticated limit
  --branch <name>  only runs on this branch
  --workflow <f>   only this workflow (file name, e.g. ci.yml)
  --events <list>  only these triggers (default: all but cron/bot triggers; "all" keeps everything)
  --ungrouped      don't collapse matrix shards into job families
  --inside <job>   which job to break down per step (default: slowest visible one)
  --json           machine-readable output
  --markdown       markdown output
  --token <t>      GitHub token (default: $GITHUB_TOKEN, $GH_TOKEN, or \`gh auth token\`)
`;

/** Evenly spaced across the fetched window, so a 30-day audit isn't just yesterday. */
function stratify(runs: Run[], n: number): Run[] {
  if (runs.length <= n) return runs;
  const stride = runs.length / n;
  return Array.from({ length: n }, (_, i) => runs[Math.floor(i * stride)]!);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      days: { type: "string" },
      runs: { type: "string" },
      sample: { type: "boolean" },
      branch: { type: "string" },
      workflow: { type: "string" },
      events: { type: "string" },
      ungrouped: { type: "boolean" },
      inside: { type: "string" },
      json: { type: "boolean" },
      markdown: { type: "boolean" },
      token: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });

  const repo = positionals[0];
  if (!repo || values.help) {
    console.log(HELP);
    process.exitCode = repo ? 0 : 1; // not process.exit — it truncates a piped stdout
    return;
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Expected owner/repo, got "${repo}"`);

  const token = findToken(values.token);
  const quiet = values.json || values.markdown;
  let limit = Math.min(1000, Math.max(1, Number(values.runs ?? 200)));
  if (values.sample) limit = 50;
  if (!token && !values.sample) {
    if (!quiet)
      console.error("! No token found (GITHUB_TOKEN or `gh auth login`). Unauthenticated = 60 req/hr — sampling 50 runs.");
    limit = Math.min(limit, 50);
  }

  const days = values.days ? Math.max(1, Number(values.days)) : undefined;
  const since = days ? new Date(Date.now() - days * 86_400_000) : undefined;

  const gh = new GitHub(token);
  const progress = !quiet && process.stderr.isTTY;
  if (progress) process.stderr.write(`  fetching runs…\r`);
  const meta = await gh.repo(repo);
  // Scheduled and bot-triggered runs are not a wait anyone experiences, and on some repos they are
  // 100% of the recent run list. Dropped by default; --events all keeps them.
  const all = values.events === "all";
  const events = all ? [] : (values.events ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  const fetched = await gh.listRuns(repo, {
    limit,
    since,
    events,
    all,
    branch: values.branch,
    workflow: values.workflow,
  });
  if (!fetched.length) throw new Error(`No completed workflow runs found for ${repo}`);
  const runs = since ? stratify(fetched, limit) : fetched;

  const jobsPerRun = await mapPool<Run, Job[]>(
    runs,
    5, // GitHub's secondary limit trips well before the documented 100 concurrent

    (r) => gh.listJobs(repo, r.id),
    (done, total) => {
      if (progress) process.stderr.write(`  fetching jobs ${done}/${total}…\r`);
    },
  );
  if (progress) process.stderr.write(" ".repeat(40) + "\r");

  const report = analyze(repo, runs, jobsPerRun, {
    inside: values.inside,
    ungrouped: values.ungrouped,
    requests: gh.requests,
    private: meta.private,
    events,
    allEvents: all,
  });
  if (!report.jobs)
    throw new Error(
      `Found ${runs.length} runs but no jobs with timing data — every job was skipped (path filters) or is still running.\n` +
        `Try a wider window (--days 14) or a different trigger (--events all).`,
    );
  if (values.inside && !report.inside) throw new Error(`No job family matching "${values.inside}" in the top results`);

  if (values.json) console.log(JSON.stringify(report, null, 2));
  else if (values.markdown) console.log(renderMarkdown(report));
  else console.log(renderTerminal(report));
}

main().catch((err: Error) => {
  console.error(`\nci-audit: ${err.message}`);
  process.exitCode = 1;
});
