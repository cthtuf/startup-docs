// Sweep — a safety net for lost review events. Every sweep.intervalMs (15 minutes by default) the bot walks the
// organization's repos with review enabled and puts into the process queue the open PRs that have no bot review on
// the current head. The event is synthetic (pull_request/synchronize); from there the path is the webhook's: the gate,
// the dedup by head SHA and the review lock prevent a double review if the webhook did arrive after all.
//
// Forgejo may lose deliveries that GitHub can redeliver. A durable queue also skips heads it already knows.
// Enabled for either provider with sweep.enabled / BOT_SWEEP.

import { resolveReviewCfg, alreadyReviewed } from './review.mjs';
import { isBotUser } from './forge/common.mjs';

// A candidate: open, not a draft, not from the bot, with a head SHA.
const sweepable = (pr, botLogin) =>
  pr.state === 'open' && !pr.draft && !!pr.head?.sha && !isBotUser(pr.user?.type, pr.user?.login, botLogin);

// Which PRs of a repo to queue: candidates without a bot review on the current head.
// reviewsOf(number) — the PR's reviews (I/O outside). Pure over its inputs.
export async function sweepTargets(pulls, reviewsOf, botLogin) {
  const out = [];
  for (const pr of (pulls || []).filter((p) => sweepable(p, botLogin))) {
    if (!alreadyReviewed(await reviewsOf(pr.number), pr.head.sha, botLogin)) out.push(pr);
  }
  return out;
}

// A synthetic pull_request event shaped like a GitHub webhook — reviewGateDecision and processEvent accept it.
export function sweepJob(repo, pr) {
  return {
    delivery: `sweep:${repo.full_name}#${pr.number}@${pr.head.sha}`,
    event: 'pull_request',
    payload: {
      action: 'synchronize',
      repository: repo,
      pull_request: { number: pr.number, head: { ref: pr.head.ref, sha: pr.head.sha }, base: { ref: pr.base?.ref } },
      sender: { login: 'sweep', type: 'User' },
    },
  };
}

// I/O. One pass: { repos, queued, dropped }. enqueue(job) → false when the queue is full (the next pass picks it up).
export async function runSweep({ forge, cfg, enqueue, knownHead = () => false }) {
  const token = await forge.tokenFor(cfg.stateRepo);
  const repos = await forge.listOrgRepos(token, cfg);
  let queued = 0;
  let dropped = 0;
  for (const name of repos) {
    const full = `${cfg.org}/${name}`;
    const { meta } = await forge.loadRepoMeta(token, cfg, name);
    const rc = resolveReviewCfg({ ...cfg, repos: { [name]: meta } }, name);
    if (!rc.enabled) continue;
    const pulls = await forge.listOpenPulls(token, full);
    const untracked = (pulls || []).filter((pr) => !knownHead({ repo: full, prNumber: pr.number, headSha: pr.head?.sha }));
    const targets = await sweepTargets(untracked, (n) => forge.listReviews(token, full, n), rc.botLogin);
    const repo = { name, full_name: full, owner: { login: cfg.org } };
    for (const pr of targets) {
      const result = enqueue(sweepJob(repo, pr));
      if (result === 'accepted' || result === true) queued++;
      else if (result !== 'duplicate') dropped++;
    }
  }
  return { repos: repos.length, queued, dropped };
}
