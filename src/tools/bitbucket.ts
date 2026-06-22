import axios from 'axios';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getAuthHeader, getWorkspace } from '../auth';

const BB_BASE = 'https://api.bitbucket.org/2.0';
const DIFF_CHAR_LIMIT = 50_000;

const http = axios.create({ timeout: 30_000 });

http.interceptors.response.use(
  (res) => res,
  async (err: unknown) => {
    if (!axios.isAxiosError(err) || !err.config) return Promise.reject(err);
    const cfg = err.config as typeof err.config & { _retried?: boolean };
    if (err.response?.status === 429 && !cfg._retried) {
      cfg._retried = true;
      const after = Math.min(parseInt(String(err.response.headers['retry-after'] ?? '5'), 10), 30);
      await new Promise<void>((r) => setTimeout(r, after * 1_000));
      return http.request(cfg);
    }
    return Promise.reject(err);
  },
);

interface PrNode {
  id?: number;
  title?: string;
  description?: string;
  state?: string;
  author?: { display_name?: string; nickname?: string };
  source?: { branch?: { name?: string }; commit?: { hash?: string } };
  destination?: { branch?: { name?: string } };
  created_on?: string;
  updated_on?: string;
  links?: { html?: { href?: string } };
}

interface CommitNode {
  hash?: string;
  message?: string;
  author?: { raw?: string; user?: { display_name?: string } };
  date?: string;
}

interface DiffstatEntry {
  status?: string;
  old?: { path?: string };
  new?: { path?: string };
  lines_added?: number;
  lines_removed?: number;
}

interface CommentNode {
  id?: number;
  content?: { raw?: string };
  created_on?: string;
  author?: { display_name?: string; nickname?: string };
}

interface RepoNode {
  slug?: string;
  name?: string;
  full_name?: string;
  description?: string;
  language?: string;
  is_private?: boolean;
  updated_on?: string;
  mainbranch?: { name?: string };
}

interface PagedResponse<T> {
  values?: T[];
  next?: string;
}

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

function toolError(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true as const };
}

class ApiError extends Error {}

function fail(err: unknown) {
  if (err instanceof ApiError) return toolError(err.message);
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const body = err.response?.data;
    const detail = body?.error?.message ?? body?.message ?? `HTTP ${status}`;
    return toolError(
      err.response
        ? `Bitbucket API error ${status}: ${detail}`
        : 'Bitbucket API request failed (network error)',
    );
  }
  if (err instanceof Error) return toolError(err.message);
  return toolError('Unexpected server error');
}

function authHeaders() {
  return { Authorization: getAuthHeader() };
}

async function apiGet<T = unknown>(path: string, params?: Record<string, unknown>): Promise<T> {
  const res = await http.get<T>(`${BB_BASE}${path}`, { headers: authHeaders(), params });
  return res.data;
}

async function apiGetText(path: string): Promise<string> {
  const res = await http.get<string>(`${BB_BASE}${path}`, {
    headers: authHeaders(),
    responseType: 'text',
  });
  return res.data;
}

async function getAllPages<T>(
  path: string,
  params?: Record<string, unknown>,
  maxItems?: number,
): Promise<T[]> {
  const items: T[] = [];
  let url: string | null = `${BB_BASE}${path}`;
  let first = true;

  while (url && (maxItems === undefined || items.length < maxItems)) {
    // Cast to avoid TypeScript 6 circular-inference error in strict mode
    const res = (await http.get(url, {
      headers: authHeaders(),
      params: first ? params : undefined,
    })) as { data: PagedResponse<T> };
    first = false;
    const page: PagedResponse<T> = res.data;
    if (page.values) items.push(...page.values);
    url = page.next ?? null;
  }

  return maxItems !== undefined ? items.slice(0, maxItems) : items;
}

function escapeQuery(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function validateFilePath(filePath: string): void {
  // decodeURIComponent first to catch percent-encoded traversal like %2e%2e
  const decoded = decodeURIComponent(filePath.replace(/%(?![0-9a-fA-F]{2})/g, '%25'));
  if (/(?:^|\/)\.\.(?:\/|$)/.test(decoded)) {
    throw new ApiError(
      `Invalid filePath "${filePath}": path traversal sequences ("..") are not allowed`,
    );
  }
}

async function runConcurrent<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  async function worker() {
    let item: T | undefined;
    while ((item = queue.shift()) !== undefined) {
      await fn(item);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function isPrNumber(ref: string): boolean {
  return /^\d+$/.test(ref.trim());
}

function pickPr(pr: PrNode) {
  return {
    id: pr.id,
    title: pr.title,
    state: pr.state,
    author: pr.author?.display_name ?? pr.author?.nickname,
    sourceBranch: pr.source?.branch?.name,
    targetBranch: pr.destination?.branch?.name,
    sourceCommit: pr.source?.commit?.hash,
    created: pr.created_on,
    updated: pr.updated_on,
    url: pr.links?.html?.href,
  };
}

function pickCommit(c: CommitNode) {
  return {
    hash: c.hash,
    message: (c.message ?? '').split('\n')[0],
    author: c.author?.user?.display_name ?? c.author?.raw,
    date: c.date,
  };
}

function pickDiffstat(entry: DiffstatEntry) {
  return {
    status: entry.status,
    path: entry.new?.path ?? entry.old?.path,
    linesAdded: entry.lines_added ?? 0,
    linesRemoved: entry.lines_removed ?? 0,
  };
}

async function searchPrsByJiraId(workspace: string, repo: string, jiraId: string): Promise<PrNode[]> {
  const safe = escapeQuery(jiraId);
  const q = `title ~ "${safe}" OR source.branch.name ~ "${safe}"`;
  const openPrs = await getAllPages<PrNode>(
    `/repositories/${workspace}/${repo}/pullrequests`,
    { q, state: 'OPEN', pagelen: 50 },
    100,
  );
  const mergedPrs = await getAllPages<PrNode>(
    `/repositories/${workspace}/${repo}/pullrequests`,
    { q, state: 'MERGED', pagelen: 50 },
    100,
  );
  const seen = new Set<number>();
  const all: PrNode[] = [];
  for (const pr of [...openPrs, ...mergedPrs]) {
    if (pr.id && !seen.has(pr.id)) { seen.add(pr.id); all.push(pr); }
  }
  return all;
}

async function searchCommitsByJiraId(workspace: string, repo: string, jiraId: string): Promise<CommitNode[]> {
  const commits = await getAllPages<CommitNode>(
    `/repositories/${workspace}/${repo}/commits`,
    { pagelen: 50 },
    300,
  );
  const pattern = jiraId.toUpperCase();
  return commits.filter((c) => (c.message ?? '').toUpperCase().includes(pattern));
}

async function getPrsForCommit(workspace: string, repo: string, commitHash: string): Promise<PrNode[]> {
  try {
    const data = await apiGet<PagedResponse<PrNode>>(
      `/repositories/${workspace}/${repo}/commit/${commitHash}/pullrequests`,
      { pagelen: 20 },
    );
    return data.values ?? [];
  } catch (err) {
    const msg = axios.isAxiosError(err)
      ? `HTTP ${err.response?.status ?? 'network error'}`
      : String(err);
    process.stderr.write(`getPrsForCommit ${commitHash.slice(0, 8)}: ${msg}\n`);
    return [];
  }
}

export function registerBitbucketTools(server: McpServer) {
  const repoSlugRequired = z.string().min(1).describe('Repository slug (e.g. my-repo)');
  const repoSlugOptional = z.string().optional().describe('Repository slug — omit to search all repos in the workspace');

  server.registerTool(
    'search_by_jira_id',
    {
      description:
        'Search Bitbucket for PRs and commits related to a Jira issue ID. ' +
        'Finds PRs where the ID appears in the title or source branch name, and commits where it appears in the message.',
      inputSchema: {
        jiraId: z
          .string()
          .regex(/^[A-Z][A-Z0-9]+-\d+$/i, 'Expected a Jira issue key like PROJ-123')
          .describe('Jira issue key (e.g. PROJ-123)'),
        repoSlug: repoSlugOptional,
      },
    },
    async ({ jiraId, repoSlug }) => {
      try {
        const workspace = getWorkspace();
        const upperJiraId = jiraId.toUpperCase();

        let repoSlugs: string[];
        if (repoSlug) {
          repoSlugs = [repoSlug];
        } else {
          const repos = await getAllPages<RepoNode>(`/repositories/${workspace}`, { pagelen: 50 });
          repoSlugs = repos.map((r) => r.slug ?? '').filter(Boolean);
        }

        const results: Record<string, { prs: ReturnType<typeof pickPr>[]; commits: ReturnType<typeof pickCommit>[] }> = {};

        await runConcurrent(repoSlugs, 5, async (repo) => {
          const [prs, commits] = await Promise.all([
            searchPrsByJiraId(workspace, repo, upperJiraId),
            searchCommitsByJiraId(workspace, repo, upperJiraId),
          ]);
          if (prs.length > 0 || commits.length > 0) {
            results[repo] = { prs: prs.map(pickPr), commits: commits.map(pickCommit) };
          }
        });

        const totalPrs = Object.values(results).reduce((n, r) => n + r.prs.length, 0);
        const totalCommits = Object.values(results).reduce((n, r) => n + r.commits.length, 0);

        return ok({ jiraId: upperJiraId, totalPrs, totalCommits, results });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'search_by_pr_title',
    {
      description:
        'Search pull requests by keyword in the title. Returns PR details, description, comments, and changed files.',
      inputSchema: {
        query: z.string().min(1).describe('Keyword(s) to search for in PR titles'),
        repoSlug: repoSlugRequired,
        state: z
          .enum(['OPEN', 'MERGED', 'DECLINED', 'ALL'])
          .optional()
          .describe('PR state filter (default: ALL)'),
        limit: z
          .number().int().positive().max(25).optional()
          .describe('Max PRs to return, including their comments and changed files (default 10, max 25)'),
      },
    },
    async ({ query, repoSlug, state = 'ALL', limit = 10 }) => {
      try {
        const workspace = getWorkspace();
        const repo = repoSlug;
        const q = `title ~ "${escapeQuery(query)}"`;

        let prs: PrNode[];
        if (state === 'ALL') {
          const [open, merged] = await Promise.all([
            getAllPages<PrNode>(`/repositories/${workspace}/${repo}/pullrequests`, { q, state: 'OPEN', pagelen: 50 }, 50),
            getAllPages<PrNode>(`/repositories/${workspace}/${repo}/pullrequests`, { q, state: 'MERGED', pagelen: 50 }, 50),
          ]);
          const seen = new Set<number>();
          prs = [];
          for (const pr of [...open, ...merged]) {
            if (pr.id && !seen.has(pr.id)) { seen.add(pr.id); prs.push(pr); }
          }
        } else {
          prs = await getAllPages<PrNode>(
            `/repositories/${workspace}/${repo}/pullrequests`,
            { q, state, pagelen: 50 },
            50,
          );
        }

        prs = prs.slice(0, limit);

        const enriched = await Promise.all(
          prs.map(async (pr) => {
            const [comments, diffstat] = await Promise.all([
              getAllPages<CommentNode>(`/repositories/${workspace}/${repo}/pullrequests/${pr.id}/comments`, { pagelen: 50 }, 100),
              getAllPages<DiffstatEntry>(`/repositories/${workspace}/${repo}/pullrequests/${pr.id}/diffstat`, { pagelen: 100 }, 500),
            ]);
            return {
              ...pickPr(pr),
              description: pr.description,
              comments: comments.map((c) => ({
                id: c.id,
                author: c.author?.display_name ?? c.author?.nickname,
                created: c.created_on,
                body: c.content?.raw,
              })),
              changedFiles: diffstat.map(pickDiffstat),
            };
          }),
        );

        return ok({ query, repo, found: enriched.length, pullRequests: enriched });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'get_changed_files',
    {
      description:
        'Get the list of files changed in a pull request or commit, with per-file line add/remove counts.',
      inputSchema: {
        ref: z.string().min(1).describe('PR number (e.g. "42") or commit hash (e.g. "a1b2c3d4")'),
        repoSlug: repoSlugRequired,
      },
    },
    async ({ ref, repoSlug }) => {
      try {
        const workspace = getWorkspace();
        const repo = repoSlug;
        let diffstat: DiffstatEntry[];
        let kind: 'pr' | 'commit';

        if (isPrNumber(ref)) {
          kind = 'pr';
          diffstat = await getAllPages<DiffstatEntry>(
            `/repositories/${workspace}/${repo}/pullrequests/${ref}/diffstat`,
            { pagelen: 100 },
            500,
          );
        } else {
          kind = 'commit';
          diffstat = await getAllPages<DiffstatEntry>(
            `/repositories/${workspace}/${repo}/diffstat/${ref}`,
            { pagelen: 100 },
            500,
          );
        }

        const files = diffstat.map(pickDiffstat);
        const totalAdded = files.reduce((n, f) => n + f.linesAdded, 0);
        const totalRemoved = files.reduce((n, f) => n + f.linesRemoved, 0);

        return ok({ ref, kind, repo, totalFiles: files.length, totalAdded, totalRemoved, files });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'get_diff',
    {
      description:
        'Get the full unified diff for a pull request or commit. ' +
        `Diffs larger than ${DIFF_CHAR_LIMIT.toLocaleString()} characters are truncated at a line boundary.`,
      inputSchema: {
        ref: z.string().min(1).describe('PR number (e.g. "42") or commit hash (e.g. "a1b2c3d4")'),
        repoSlug: repoSlugRequired,
      },
    },
    async ({ ref, repoSlug }) => {
      try {
        const workspace = getWorkspace();
        const repo = repoSlug;
        let diff: string;
        let kind: 'pr' | 'commit';

        if (isPrNumber(ref)) {
          kind = 'pr';
          diff = await apiGetText(`/repositories/${workspace}/${repo}/pullrequests/${ref}/diff`);
        } else {
          kind = 'commit';
          diff = await apiGetText(`/repositories/${workspace}/${repo}/diff/${ref}`);
        }

        let truncated = false;
        if (diff.length > DIFF_CHAR_LIMIT) {
          const sliced = diff.slice(0, DIFF_CHAR_LIMIT);
          const lastNewline = sliced.lastIndexOf('\n');
          diff = lastNewline > 0 ? sliced.slice(0, lastNewline + 1) : sliced;
          truncated = true;
        }

        return ok({ ref, kind, repo, truncated, diff });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'get_file_content',
    {
      description:
        'Get the full content of a file at a given branch name or commit hash. ' +
        "If no ref is given, the repository's default branch is used.",
      inputSchema: {
        filePath: z.string().min(1).describe('Path to the file within the repository (e.g. src/auth.ts)'),
        ref: z.string().optional().describe("Branch name or commit hash (defaults to the repo's main branch)"),
        repoSlug: repoSlugRequired,
      },
    },
    async ({ filePath, ref, repoSlug }) => {
      try {
        validateFilePath(filePath);

        const workspace = getWorkspace();
        const repo = repoSlug;

        let resolvedRef = ref;
        if (!resolvedRef) {
          const repoInfo = await apiGet<RepoNode>(`/repositories/${workspace}/${repo}`);
          resolvedRef = repoInfo.mainbranch?.name ?? 'main';
        }

        const content = await apiGetText(`/repositories/${workspace}/${repo}/src/${resolvedRef}/${filePath}`);

        return ok({ filePath, ref: resolvedRef, repo, content });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'get_commit_history_for_file',
    {
      description:
        'Get the commit history for a specific file, showing who changed it and how frequently.',
      inputSchema: {
        filePath: z.string().min(1).describe('Path to the file within the repository (e.g. src/auth.ts)'),
        repoSlug: repoSlugRequired,
        limit: z
          .number().int().positive().max(200).optional()
          .describe('Maximum number of commits to return (default 50)'),
      },
    },
    async ({ filePath, repoSlug, limit = 50 }) => {
      try {
        const workspace = getWorkspace();
        const repo = repoSlug;

        const commits = await getAllPages<CommitNode>(
          `/repositories/${workspace}/${repo}/commits`,
          { path: filePath, pagelen: 50 },
          limit,
        );

        if (commits.length === 0) {
          return toolError(`No commits found for ${filePath} — check the file path and repo slug`);
        }

        const picked = commits.map(pickCommit);

        const authorCounts: Record<string, number> = {};
        for (const c of picked) {
          const a = c.author ?? 'unknown';
          authorCounts[a] = (authorCounts[a] ?? 0) + 1;
        }
        const topAuthors = Object.entries(authorCounts)
          .sort((a, b) => b[1] - a[1])
          .map(([author, count]) => ({ author, commits: count }));

        return ok({
          filePath,
          repo,
          totalCommits: picked.length,
          firstCommit: picked[picked.length - 1]?.date,
          latestCommit: picked[0]?.date,
          topAuthors,
          commits: picked,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'get_related_prs',
    {
      description:
        'Find other pull requests that touched the same files as a given PR or commit. ' +
        'Useful for discovering related work and potential conflict areas.',
      inputSchema: {
        ref: z.string().min(1).describe('PR number (e.g. "42") or commit hash (e.g. "a1b2c3d4")'),
        repoSlug: repoSlugRequired,
      },
    },
    async ({ ref, repoSlug }) => {
      try {
        const workspace = getWorkspace();
        const repo = repoSlug;

        let sourcePrId: number | null = null;
        let sourceCommitHash: string | null = null;
        let diffstat: DiffstatEntry[];

        if (isPrNumber(ref)) {
          sourcePrId = parseInt(ref, 10);
          const [pr, ds] = await Promise.all([
            apiGet<PrNode>(`/repositories/${workspace}/${repo}/pullrequests/${ref}`),
            getAllPages<DiffstatEntry>(`/repositories/${workspace}/${repo}/pullrequests/${ref}/diffstat`, { pagelen: 100 }, 500),
          ]);
          sourceCommitHash = pr.source?.commit?.hash ?? null;
          diffstat = ds;
        } else {
          sourceCommitHash = ref;
          diffstat = await getAllPages<DiffstatEntry>(
            `/repositories/${workspace}/${repo}/diffstat/${ref}`,
            { pagelen: 100 },
            500,
          );
        }

        if (diffstat.length === 0) {
          return ok({ ref, repo, relatedPrs: [], message: 'No changed files found for this ref' });
        }

        const topFiles = diffstat
          .map((e) => ({ path: e.new?.path ?? e.old?.path ?? '', changed: (e.lines_added ?? 0) + (e.lines_removed ?? 0) }))
          .filter((f) => f.path)
          .sort((a, b) => b.changed - a.changed)
          .slice(0, 5)
          .map((f) => f.path);

        const commitHashSets = await Promise.all(
          topFiles.map(async (path) => {
            const commits = await getAllPages<CommitNode>(
              `/repositories/${workspace}/${repo}/commits`,
              { path, pagelen: 5 },
              5,
            );
            return commits.map((c) => c.hash ?? '').filter(Boolean);
          }),
        );

        const allHashes = new Set<string>();
        for (const hashes of commitHashSets) {
          for (const h of hashes) {
            if (h !== sourceCommitHash) allHashes.add(h);
          }
        }

        const prMap = new Map<number, { pr: ReturnType<typeof pickPr> }>();

        await Promise.all(
          Array.from(allHashes).map(async (hash) => {
            const prs = await getPrsForCommit(workspace, repo, hash);
            for (const pr of prs) {
              if (!pr.id || pr.id === sourcePrId) continue;
              if (!prMap.has(pr.id)) prMap.set(pr.id, { pr: pickPr(pr) });
            }
          }),
        );

        const relatedPrs = Array.from(prMap.values())
          .sort((a, b) => (b.pr.updated ?? '').localeCompare(a.pr.updated ?? ''));

        return ok({
          ref,
          repo,
          sourceFiles: topFiles,
          relatedPrCount: relatedPrs.length,
          relatedPrs: relatedPrs.map((r) => r.pr),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    'list_repos',
    {
      description: 'List all repositories in the configured Bitbucket workspace.',
      inputSchema: {
        limit: z
          .number().int().positive().optional()
          .describe('Maximum number of repositories to return (omit to get all)'),
      },
    },
    async ({ limit }) => {
      try {
        const workspace = getWorkspace();
        const repos = await getAllPages<RepoNode>(
          `/repositories/${workspace}`,
          { pagelen: 50, sort: '-updated_on' },
          limit,
        );

        const picked = repos.map((r) => ({
          slug: r.slug,
          name: r.name,
          fullName: r.full_name,
          description: r.description,
          language: r.language,
          isPrivate: r.is_private,
          defaultBranch: r.mainbranch?.name,
          updatedOn: r.updated_on,
        }));

        return ok({ workspace, total: picked.length, repositories: picked });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
