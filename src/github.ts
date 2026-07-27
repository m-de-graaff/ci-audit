import { execFileSync } from "node:child_process";

const API = "https://api.github.com";

export interface Step {
  name: string;
  number: number;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}

export interface Job {
  id: number;
  run_id: number;
  run_attempt: number;
  name: string;
  conclusion: string | null;
  created_at: string | null; // queued at — started_at minus this is runner acquisition time
  started_at: string | null;
  completed_at: string | null;
  labels: string[];
  runner_name: string | null;
  steps?: Step[];
}

export interface Run {
  id: number;
  name: string | null;
  head_sha: string;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  event: string;
  head_branch: string | null;
  run_started_at: string | null;
  created_at: string;
  updated_at: string;
}

/** env first, then whatever `gh auth login` already stored. */
export function findToken(explicit?: string): string {
  const t = explicit || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (t) return t.trim();
  try {
    return execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The triggers a developer actually blocks on, queried one at a time. This has to be an API-side
 * allow-list, not a client-side filter: a repo with a cron every few minutes can fill all 1000
 * runs the API will page through, leaving no room for the CI you came to measure.
 * `pull_request_target` matters — on cal.com it is 152k runs and the entire test suite.
 */
export const CI_EVENTS = ["push", "pull_request", "pull_request_target", "merge_group"];

export class GitHub {
  requests = 0;
  rateRemaining = Infinity;

  private token: string;

  constructor(token: string) {
    this.token = token;
  }

  async get<T>(path: string): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      this.requests++;
      const res = await fetch(API + path, {
        headers: {
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "ci-audit",
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
      });

      const remaining = Number(res.headers.get("x-ratelimit-remaining"));
      if (!Number.isNaN(remaining)) this.rateRemaining = remaining;

      if (res.ok) return (await res.json()) as T;

      if (res.status === 404) throw new Error(`Not found: ${path} (private repo, typo, or token lacks access)`);
      if (res.status === 401) throw new Error("Bad credentials — check GITHUB_TOKEN or run `gh auth login`.");

      // 403/429: rate or secondary limit. Wait if it's short, otherwise bail with a real number.
      if (res.status === 403 || res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const reset = Number(res.headers.get("x-ratelimit-reset"));
        const waitMs = retryAfter
          ? retryAfter * 1000
          : remaining === 0 && reset
            ? reset * 1000 - Date.now()
            : 1000 * 2 ** attempt;
        // Secondary (burst) limits hand back a retry-after of a minute or two while the core budget
        // is still full. Waiting beats throwing away the 200 requests already spent.
        if (waitMs > 300_000) {
          const mins = Math.ceil(waitMs / 60_000);
          throw new Error(
            `Rate limited for ~${mins}m.` +
              (this.token ? " Try --runs with a smaller number." : " Authenticate (`gh auth login`) for 5,000 req/hr instead of 60."),
          );
        }
        if (attempt > 4) throw new Error(`Rate limited on ${path}`);
        if (waitMs > 5000 && process.stderr.isTTY)
          process.stderr.write(`  rate limited, waiting ${Math.ceil(waitMs / 1000)}s…\r`);
        await sleep(Math.max(waitMs, 1000));
        continue;
      }

      if (res.status >= 500 && attempt < 3) {
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new Error(`GitHub ${res.status} on ${path}`);
    }
  }

  /** Also the fail-fast check for a bad repo name — and tells us whether the $0 line is true. */
  async repo(repo: string): Promise<{ private: boolean }> {
    return this.get<{ private: boolean }>(`/repos/${repo}`);
  }

  /**
   * With `since`, pages back until the window is covered (GitHub caps us at 1000 runs); otherwise
   * stops at `limit`. Filters out triggers nobody waits on — cron, bots, issue and label events —
   * because on some repos an unfiltered "last 150 runs" is 150 cron runs and no CI at all.
   * An explicit `events` allow-list is pushed to the API instead; `events: []` keeps everything.
   */
  async listRuns(
    repo: string,
    opts: { limit: number; branch?: string; workflow?: string; since?: Date; events?: string[]; all?: boolean },
  ): Promise<Run[]> {
    const base = opts.workflow
      ? `/repos/${repo}/actions/workflows/${encodeURIComponent(opts.workflow)}/runs`
      : `/repos/${repo}/actions/runs`;
    const events = opts.all ? [""] : opts.events?.length ? opts.events : CI_EVENTS;
    const byId = new Map<number, Run>();

    for (const event of events) {
      let collected = 0;
      for (let page = 1; page <= 10; page++) {
        const q = new URLSearchParams({ per_page: "100", page: String(page), status: "completed" });
        if (opts.branch) q.set("branch", opts.branch);
        if (event) q.set("event", event);
        const body = await this.get<{ workflow_runs?: Run[] }>(`${base}?${q}`);
        const runs = body.workflow_runs ?? [];
        for (const r of runs) byId.set(r.id, r);
        collected += runs.length;
        if (runs.length < 100) break;
        // Each event fetches up to `limit` on its own; the merged list is sorted and trimmed after,
        // so one high-volume trigger can't crowd the others out of the sample.
        if (opts.since) {
          if (new Date(runs[runs.length - 1]!.created_at) < opts.since) break;
        } else if (collected >= opts.limit) break;
      }
    }

    const all = [...byId.values()].sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at));
    return opts.since ? all.filter((r) => new Date(r.created_at) >= opts.since!) : all.slice(0, opts.limit);
  }

  /** filter=all returns jobs from every attempt — that's what makes rerun-based flaky detection free. */
  async listJobs(repo: string, runId: number): Promise<Job[]> {
    const body = await this.get<{ jobs?: Job[] }>(
      `/repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=100`,
    );
    return body.jobs ?? [];
  }
}

/** Bounded-concurrency map. GitHub's secondary limit is 100 concurrent; 8 is polite and fast enough. */
export async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
  onProgress?: (done: number, total: number) => void,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
      onProgress?.(++done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}
