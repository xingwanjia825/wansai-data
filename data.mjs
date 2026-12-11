const DAY = 86_400_000;
const SKILLS_ORIGIN = 'https://www.skills.sh';
const REPO_API = 'https://api.github.com';
const TOPICS = ['ai-agents', 'agent-framework', 'agent-skills'];
const denverHour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Denver', hour: '2-digit', hourCycle: 'h23' });

export function isoDate(time) {
  return new Date(time).toISOString().slice(0, 10);
}

export function snapshotBoundary(time, requestedAt) {
  const ms = new Date(time).getTime();
  const utcMidnight = Date.parse(isoDate(ms));
  const manual = Date.parse(requestedAt);
  const since = manual > utcMidnight && manual <= ms ? manual : utcMidnight;
  const hour = Number(denverHour.format(ms));
  if (hour < 7) return since;
  // Denver's offset is stable between 07:00 and the end of that local day, including DST transition days.
  const localSeven = (Math.floor(ms / 3_600_000) - hour + 7) * 3_600_000;
  return Math.max(since, localSeven);
}

export function daysEndingOn(at, length = 14) {
  const first = Date.parse(isoDate(at)) - length * DAY;
  return Array.from({ length }, (_, index) => isoDate(first + index * DAY));
}

export function installationTrend(history, id, days) {
  return days.map(day => {
    const value = history[day]?.[id];
    return Number.isInteger(value) && value >= 0 ? value : null;
  });
}

function starCounts(weeks, cutoff) {
  const byDate = new Map();
  for (const { week, days: counts } of weeks) {
    if (!Number.isInteger(week) || !Array.isArray(counts)) continue;
    counts.forEach((value, index) => {
      const start = week * 1000 + index * DAY;
      if (start + DAY <= cutoff && Number.isInteger(value) && value >= 0) byDate.set(start, value);
    });
  }
  return byDate;
}

export function starTrend(weeks, days, observedAt) {
  const counts = starCounts(weeks, observedAt === undefined ? Infinity : Date.parse(observedAt));
  return days.map(day => counts.get(Date.parse(day)) ?? null);
}

function normalizeSkills(items) {
  const seen = new Set();
  return items.flatMap(item => {
    const { source, name, installs: count } = item;
    const slug = item.skillId ?? item.slug;
    if (typeof source !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(source) ||
        typeof slug !== 'string' || !/^[\w.-]+$/.test(slug) ||
        !Number.isInteger(count) || count < 0 || typeof name !== 'string') return [];
    const id = source + '/' + slug;
    if (id.split('/').some(segment => segment === '.' || segment === '..') || seen.has(id)) return [];
    seen.add(id);
    const namespace = source.includes('/') ? '/' : '/site/';
    const tags = Array.isArray(item.tags) ? item.tags.filter(tag => typeof tag === 'string' && tag.trim()) : [];
    return [{ id, source, name, count, url: SKILLS_ORIGIN + namespace + id, ...(tags.length ? { tags } : {}) }];
  });
}

export function readPublicSkillList(html) {
  const chunks = [...html.matchAll(/self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/gs)];
  const flight = chunks.map(chunk => JSON.parse(chunk[1])).join('');
  for (const line of flight.split('\n')) {
    if (!line.includes('"initialSkills":')) continue;
    const decoded = JSON.parse(line.slice(line.indexOf(':') + 1));
    if (Array.isArray(decoded?.[3]?.initialSkills)) {
      const list = normalizeSkills(decoded[3].initialSkills);
      if (list.length) return list;
    }
  }
  throw new Error('skills.sh 公开榜单格式无法识别');
}

async function request(url, options, accept, token) {
  const headers = { Accept: accept, 'User-Agent': 'Skill-Radar/1.0' };
  if (url.startsWith(REPO_API)) headers['X-GitHub-Api-Version'] = '2026-03-10';
  if (token) headers.Authorization = 'Bearer ' + token;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(12_000)]);
  const response = await options.fetch(url, { headers, signal });
  if (!response.ok) {
    const error = new Error(new URL(url).hostname + ' HTTP ' + response.status);
    error.status = response.status;
    throw error;
  }
  return response;
}

async function fetchSkills(path, options) {
  if (!options.skillsToken) {
    const response = await request(SKILLS_ORIGIN + (path === 'trending' ? '/trending' : '/'), options, 'text/html');
    return readPublicSkillList(await response.text());
  }
  const url = SKILLS_ORIGIN + '/api/v1/skills?view=' + path + '&per_page=500';
  const response = await request(url, options, 'application/json', options.skillsToken);
  const list = normalizeSkills((await response.json()).data ?? []);
  if (!list.length) throw new Error('skills.sh API 返回空榜单');
  return list;
}

async function fetchSkillTotal(item, options) {
  if (options.skillsToken) {
    const response = await request(SKILLS_ORIGIN + '/api/v1/skills/' + item.id, options, 'application/json', options.skillsToken);
    const { installs } = await response.json();
    return Number.isInteger(installs) && installs >= 0 ? installs : null;
  }
  const response = await request(item.url, options, 'text/html');
  const html = await response.text();
  for (const [, raw] of html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    const entry = JSON.parse(raw).interactionStatistic;
    if (entry?.interactionType === 'https://schema.org/InstallAction' &&
        Number.isInteger(entry.userInteractionCount) && entry.userInteractionCount >= 0) return entry.userInteractionCount;
  }
  return null;
}

async function fetchArchivedTotals(day, options) {
  const url = 'https://raw.githubusercontent.com/LinklyAI/best-skills/main/data/' + day + '/raw/skills-sh.csv';
  const response = await request(url, options, 'text/csv');
  const csv = await response.text();
  if (!csv.startsWith('view,rank,source,name,installs,')) return {};
  // Only all-time rows contain cumulative counts. These identifier columns are unquoted slugs.
  const rows = csv.matchAll(/^all-time,\d+,([\w.-]+(?:\/[\w.-]+)?),([\w.-]+),(\d+),/gm);
  return Object.fromEntries(Array.from(rows, ([, source, slug, count]) => [source + '/' + slug, Number(count)]));
}

async function syncSkills(previous, at, options) {
  const [allTime, trending] = await Promise.all([fetchSkills('all-time', options), fetchSkills('trending', options)]);
  const day = isoDate(at);
  const top = trending.slice(0, 100);
  const counts = Object.fromEntries(allTime.map(item => [item.id, item.count]));
  const savedToday = previous.history[day] ?? {};
  const additional = top.filter(item => !(item.id in counts))
    .sort((a, b) => Number(a.id in savedToday) - Number(b.id in savedToday)).slice(0, 16);
  const totals = { ...savedToday, ...counts };
  await Promise.allSettled(additional.map(async item => {
    const total = await fetchSkillTotal(item, options);
    if (total !== null) totals[item.id] = total;
  }));
  const history = { ...previous.history, [day]: totals };
  const missingDays = daysEndingOn(at, 7).filter(date => !Object.keys(history[date] ?? {}).length);
  await Promise.allSettled(missingDays.map(async date => {
    const archived = await fetchArchivedTotals(date, options);
    if (Object.keys(archived).length) history[date] = archived;
  }));
  for (const day of Object.keys(history).sort().slice(0, -16)) delete history[day];
  return { allTime, trending: top, history, updatedAt: at };
}

async function githubJson(path, options) {
  const response = await request(REPO_API + path, options, 'application/vnd.github+json', options.githubToken);
  return response.json();
}

async function fetchProjects(options) {
  const lists = await Promise.all(TOPICS.map(topic => {
    const query = encodeURIComponent('topic:' + topic + ' archived:false fork:false stars:>=100');
    return githubJson('/search/repositories?sort=stars&order=desc&per_page=100&q=' + query, options);
  }));
  const repos = new Map();
  for (const { items, incomplete_results: incomplete } of lists) {
    if (incomplete || !Array.isArray(items)) throw new Error('GitHub 仓库搜索结果不完整');
    for (const repo of items) {
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo.full_name) || !Number.isInteger(repo.stargazers_count)) continue;
      const id = repo.full_name.toLowerCase();
      if (repos.has(id)) continue;
      repos.set(id, {
        id, name: repo.full_name, source: 'GitHub', url: 'https://github.com/' + repo.full_name,
        description: repo.description ?? '', total: repo.stargazers_count,
        tags: [...(repo.topics ?? []), repo.language].filter(tag => typeof tag === 'string' && tag.trim()),
      });
    }
  }
  const items = [...repos.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)).slice(0, 100);
  if (!items.length) throw new Error('GitHub 仓库搜索返回空结果');
  return items;
}

async function syncProjects(previous, at, options) {
  const projects = { ...previous };
  const errors = [];
  if (!projects.updatedAt || Date.parse(projects.updatedAt) < snapshotBoundary(at, options.requestedAt)) {
    try {
      projects.items = await fetchProjects(options);
      projects.updatedAt = at;
    } catch (error) {
      errors.push(error.message);
    }
  }

  const tracked = new Set(projects.items.map(item => item.id));
  projects.history = Object.fromEntries(Object.entries(projects.history).filter(([id]) => tracked.has(id)));
  const queue = projects.items
    .filter(({ id }) => !projects.history[id] || isoDate(projects.history[id].at) < isoDate(at))
    .sort((a, b) => (projects.history[a.id]?.at ?? '').localeCompare(projects.history[b.id]?.at ?? ''))
    .slice(0, options.githubBatch);
  for (let index = 0; index < queue.length; index += 4) {
    if (options.signal.aborted) break;
    const results = await Promise.allSettled(queue.slice(index, index + 4).map(async item => {
      const weeks = await githubJson('/repos/' + item.id + '/stargazers/history?per_page=4', options);
      if (!Array.isArray(weeks) || !weeks.length || !weeks.every(entry =>
        Number.isInteger(entry?.week) && Array.isArray(entry.days) && entry.days.length > 0 &&
        entry.days.length <= 7 && entry.days.every(value => Number.isInteger(value) && value >= 0))) {
        throw new Error('GitHub 星标历史格式无法识别');
      }
      projects.history[item.id] = { at, weeks };
    }));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) errors.push(failures[0].reason.message);
    if (failures.some(result => [403, 429].includes(result.reason.status))) break;
  }
  if (Object.values(projects.history).some(history => history.at === at)) projects.historyUpdatedAt = at;
  return { ...projects, error: errors[0] ?? null };
}

export function emptyState() {
  return {
    skills: { allTime: [], trending: [], history: {}, updatedAt: null, error: null },
    projects: { items: [], history: {}, updatedAt: null, historyUpdatedAt: null, error: null },
  };
}

export async function collect(previous, options = {}) {
  const config = {
    fetch: globalThis.fetch.bind(globalThis),
    now: new Date(),
    githubBatch: 12,
    signal: AbortSignal.timeout(23_000),
    ...options,
  };
  const at = new Date(config.now).toISOString();
  const both = await Promise.allSettled([
    syncSkills(previous.skills, at, config),
    syncProjects(previous.projects, at, config),
  ]);
  const [skills, projects] = both;
  return {
    skills: skills.status === 'fulfilled' ? skills.value : { ...previous.skills, error: skills.reason.message },
    projects: projects.status === 'fulfilled' ? projects.value : { ...previous.projects, error: projects.reason.message },
  };
}

export function buildDashboard(state, now = new Date()) {
  const skillDays = daysEndingOn(now, 7);
  const repoDays = daysEndingOn(now);
  const repoDates = repoDays.map(day => Date.parse(day));
  const cutoff = new Date(now).getTime();
  const countsByProject = new Map();
  const weekCoverage = new Map();
  for (const { id } of state.projects.items) {
    const history = state.projects.history[id];
    if (!history) continue;
    const counts = starCounts(history.weeks, Math.min(Date.parse(history.at), cutoff));
    countsByProject.set(id, counts);
    const dates = [...counts.keys()].sort((a, b) => a - b);
    // Seven consecutive recorded days, shared by every project in this ranking.
    for (let index = 6; index < dates.length; index++) {
      if (dates[index] - dates[index - 6] === 6 * DAY) {
        const end = dates[index];
        weekCoverage.set(end, (weekCoverage.get(end) ?? 0) + 1);
      }
    }
  }
  let weekEnd = null;
  if (weekCoverage.size) {
    const candidates = [...weekCoverage.keys()].sort((a, b) => b - a);
    const minCoverage = state.projects.items.length >= 20 ? Math.ceil(state.projects.items.length * 0.5) : 1;
    weekEnd = candidates.find(day => weekCoverage.get(day) >= minCoverage) ??
      candidates.reduce((best, day) => weekCoverage.get(day) > weekCoverage.get(best) ? day : best, candidates[0]);
  }
  const weekDates = weekEnd === null ? [] : Array.from({ length: 7 }, (_, index) => weekEnd - index * DAY);
  const projectItems = state.projects.items.map(item => {
    const counts = countsByProject.get(item.id);
    const trend = repoDates.map(day => counts?.get(day) ?? null);
    const lastWeek = weekDates.map(day => counts?.get(day));
    const growth = lastWeek.length && lastWeek.every(Number.isInteger) ? lastWeek.reduce((sum, value) => sum + value, 0) : null;
    return { ...item, trend, growth };
  });
  const sampled = state.skills.history[isoDate(state.skills.updatedAt ?? now)] ?? {};
  const skillTotal = new Map([...Object.entries(sampled), ...state.skills.allTime.map(item => [item.id, item.count])]);
  function skillView(items, growth) {
    return items.slice(0, 100).map(item => ({
      id: item.id, name: item.name, source: item.source, url: item.url,
      ...(item.tags?.length ? { tags: item.tags } : {}),
      total: skillTotal.get(item.id) ?? null, growth: growth ? item.count : null,
      trend: installationTrend(state.skills.history, item.id, skillDays),
    }));
  }
  return {
    skills: {
      days: skillDays,
      historySources: [
        { name: 'skills.sh', url: SKILLS_ORIGIN },
        { name: 'Best Skills by @BlueeonY', url: 'https://github.com/LinklyAI/best-skills', license: 'https://creativecommons.org/licenses/by/4.0/' },
        { name: 'Skillselion Agent Skill Decay Census', url: 'https://skillselion.com/research/agent-skill-decay-census-2026-11', license: 'https://creativecommons.org/licenses/by/4.0/' },
      ],
      updatedAt: state.skills.updatedAt,
      stale: Boolean(state.skills.error),
      views: { growth: skillView(state.skills.trending, true), total: skillView(state.skills.allTime, false) },
    },
    projects: {
      days: repoDays,
      growthThrough: weekEnd === null ? null : isoDate(weekEnd),
      updatedAt: state.projects.updatedAt,
      historyUpdatedAt: state.projects.historyUpdatedAt,
      trackedCount: projectItems.length,
      stale: Boolean(state.projects.error),
      views: {
        growth: projectItems.filter(item => item.growth !== null).sort((a, b) => b.growth - a.growth),
        total: projectItems,
      },
    },
  };
}
