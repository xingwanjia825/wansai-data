import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDashboard, collect, emptyState } from './data.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const dataDir = join(root, 'data');
const statePath = join(dataDir, 'state.json');
const rankingsPath = join(dataDir, 'rankings.json');
const seedPath = join(root, 'state-seed.json');

function loadInitialState() {
  for (const candidate of [statePath, seedPath]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (parsed?.skills && parsed?.projects) return parsed;
    } catch {}
  }
  return emptyState();
}

const now = new Date();
const previous = loadInitialState();
const latest = await collect(previous, {
  now,
  githubBatch: Number(process.env.GITHUB_BATCH || 100),
  githubToken: process.env.GITHUB_TOKEN || undefined,
  skillsToken: process.env.VERCEL_OIDC_TOKEN || undefined,
  requestedAt: now.toISOString(),
  signal: AbortSignal.timeout(120_000),
});

const dashboard = buildDashboard(latest, now);
mkdirSync(dataDir, { recursive: true });
writeFileSync(statePath, JSON.stringify(latest));
writeFileSync(rankingsPath, JSON.stringify(dashboard));

const projCoverage = dashboard.projects.days.map((day, index) => ({
  day,
  count: dashboard.projects.views.total.filter(item => item.trend[index] !== null).length,
}));

console.log(JSON.stringify({
  skills: {
    updatedAt: dashboard.skills.updatedAt,
    stale: dashboard.skills.stale,
    error: latest.skills.error,
    growthCount: dashboard.skills.views.growth.length,
    totalCount: dashboard.skills.views.total.length,
  },
  projects: {
    updatedAt: dashboard.projects.updatedAt,
    historyUpdatedAt: dashboard.projects.historyUpdatedAt,
    stale: dashboard.projects.stale,
    error: latest.projects.error,
    growthThrough: dashboard.projects.growthThrough,
    growthCount: dashboard.projects.views.growth.length,
    totalCount: dashboard.projects.views.total.length,
    recentCoverage: projCoverage.slice(-5),
  },
}, null, 2));

if (!dashboard.skills.views.total.length && !dashboard.projects.views.total.length) {
  process.exitCode = 1;
}
