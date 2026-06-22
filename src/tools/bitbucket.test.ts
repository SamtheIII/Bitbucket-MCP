/**
 * Manual integration test — runs every tool against the live Bitbucket API.
 * Run with:  npx ts-node src/tools/bitbucket.test.ts
 */
import dotenv from 'dotenv';
import path from 'path';
dotenv.config({ path: [path.resolve(__dirname, '../../.env.local'), path.resolve(__dirname, '../../.env')] });

import axios from 'axios';
import { getAuthHeader, getWorkspace } from '../auth';

const BB_BASE = 'https://api.bitbucket.org/2.0';

// ---- helpers (copy of what's in bitbucket.ts) ----

function authHeaders() {
  return { Authorization: getAuthHeader() };
}

async function apiGet<T = unknown>(path: string, params?: Record<string, unknown>): Promise<T> {
  const res = await axios.get<T>(`${BB_BASE}${path}`, { headers: authHeaders(), params });
  return res.data;
}

// ---- test runner ----

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>) {
  process.stdout.write(`  ${name} ... `);
  try {
    await fn();
    process.stdout.write('PASS\n');
    passed++;
  } catch (err) {
    const msg = axios.isAxiosError(err)
      ? `HTTP ${err.response?.status} — ${JSON.stringify(err.response?.data)}`
      : String(err);
    process.stdout.write(`FAIL\n    ${msg}\n`);
    failed++;
  }
}

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

// ---- tests ----

async function main() {
  const workspace = getWorkspace();
  process.stdout.write(`\nBitbucket MCP — integration tests\n`);
  process.stdout.write(`Workspace: ${workspace}\n\n`);

  // Repo slug and sample data discovered during tests for use by later tests
  let firstRepo = '';
  let samplePrId: number | null = null;
  let sampleCommitHash: string | null = null;
  let sampleFilePath: string | null = null;
  const shortHash = () => (sampleCommitHash ?? '').slice(0, 8) || 'n/a';

  // ---- 1. list_repos ----
  await test('list_repos', async () => {
    // Fetch all pages to get the full repo count
    const allRepos: Array<{ slug?: string; name?: string }> = [];
    let nextUrl: string | null = `${BB_BASE}/repositories/${workspace}?pagelen=50&sort=-updated_on`;
    while (nextUrl) {
      const res = (await axios.get(nextUrl, { headers: authHeaders() })) as { data: { values?: Array<{ slug?: string; name?: string }>; next?: string } };
      allRepos.push(...(res.data.values ?? []));
      nextUrl = res.data.next ?? null;
    }
    assert(allRepos.length > 0, 'should return at least one repo');
    if (!firstRepo && allRepos[0]?.slug) {
      firstRepo = allRepos[0].slug;
    }
    process.stdout.write(`    → found ${allRepos.length} repos, using "${firstRepo}"\n`);
  });

  if (!firstRepo) {
    process.stdout.write('\nNo repo available — skipping remaining tests.\n');
    process.exit(1);
  }

  // ---- 2. search_by_pr_title ----
  await test('search_by_pr_title (keyword "IDS")', async () => {
    const data = await apiGet<{ values?: Array<{ id?: number; title?: string; source?: { commit?: { hash?: string } } }> }>(
      `/repositories/${workspace}/${firstRepo}/pullrequests`,
      { q: 'title ~ "IDS"', state: 'MERGED', pagelen: 5 },
    );
    const prs = data.values ?? [];
    process.stdout.write(`    → found ${prs.length} PRs matching "IDS"\n`);
    if (prs.length > 0) {
      samplePrId = prs[0].id ?? null;
      sampleCommitHash = prs[0].source?.commit?.hash ?? null;
      process.stdout.write(`    → using PR #${samplePrId}, commit ${shortHash()}\n`);
    }
  });

  // Fall back to any recent merged PR if keyword search returned nothing
  if (!samplePrId) {
    await test('search_by_pr_title fallback — any recent merged PR', async () => {
      const data = await apiGet<{ values?: Array<{ id?: number; title?: string; source?: { commit?: { hash?: string } } }> }>(
        `/repositories/${workspace}/${firstRepo}/pullrequests`,
        { state: 'MERGED', pagelen: 1 },
      );
      const prs = data.values ?? [];
      assert(prs.length > 0, 'should have at least one merged PR');
      samplePrId = prs[0].id ?? null;
      sampleCommitHash = prs[0].source?.commit?.hash ?? null;
      process.stdout.write(`    → fallback PR #${samplePrId} — "${prs[0].title}"\n`);
    });
  }

  // ---- 3. get_changed_files (PR) ----
  if (samplePrId) {
    await test(`get_changed_files — PR #${samplePrId}`, async () => {
      const data = await apiGet<{ values?: Array<{ new?: { path?: string }; lines_added?: number; lines_removed?: number }> }>(
        `/repositories/${workspace}/${firstRepo}/pullrequests/${samplePrId}/diffstat`,
        { pagelen: 20 },
      );
      const files = data.values ?? [];
      assert(files.length > 0, 'should have at least one changed file');
      // Prefer a source code file that is likely to still exist on main
      const preferred = files.find((f) => /\.(ts|tsx|js|jsx|py|java|cs|go)$/.test(f.new?.path ?? ''));
      sampleFilePath = preferred?.new?.path ?? files[0].new?.path ?? null;
      process.stdout.write(`    → ${files.length} files changed, using: "${sampleFilePath}"\n`);
    });
  }

  // ---- 4. get_diff (PR) ----
  if (samplePrId) {
    await test(`get_diff — PR #${samplePrId}`, async () => {
      const diff = await axios.get<string>(
        `${BB_BASE}/repositories/${workspace}/${firstRepo}/pullrequests/${samplePrId}/diff`,
        { headers: authHeaders(), responseType: 'text' },
      );
      assert(typeof diff.data === 'string' && diff.data.length > 0, 'diff should be non-empty text');
      process.stdout.write(`    → ${diff.data.length.toLocaleString()} chars\n`);
    });
  }

  // ---- 5. get_diff (commit) ----
  if (sampleCommitHash) {
    await test(`get_diff — commit ${shortHash()}`, async () => {
      const diff = await axios.get<string>(
        `${BB_BASE}/repositories/${workspace}/${firstRepo}/diff/${sampleCommitHash}`,
        { headers: authHeaders(), responseType: 'text' },
      );
      assert(typeof diff.data === 'string', 'diff should be text');
      process.stdout.write(`    → ${diff.data.length.toLocaleString()} chars\n`);
    });
  }

  // ---- 6. get_file_content ----
  await test('get_file_content — fetch a live file', async () => {
    const repoInfo = await apiGet<{ mainbranch?: { name?: string } }>(
      `/repositories/${workspace}/${firstRepo}`,
    );
    const branch = repoInfo.mainbranch?.name ?? 'main';

    // Try the PR's changed file first; if it's been deleted, browse the root tree
    async function tryFetch(path: string): Promise<string | null> {
      try {
        const res = await axios.get<string>(
          `${BB_BASE}/repositories/${workspace}/${firstRepo}/src/${branch}/${path}`,
          { headers: authHeaders(), responseType: 'text' },
        );
        return res.data;
      } catch { return null; }
    }

    let content: string | null = sampleFilePath ? await tryFetch(sampleFilePath) : null;

    if (!content) {
      // Browse root tree and try each file until one succeeds
      const tree = await apiGet<{ values?: Array<{ type?: string; path?: string }> }>(
        `/repositories/${workspace}/${firstRepo}/src/${branch}/`,
      );
      for (const entry of (tree.values ?? [])) {
        if (entry.type !== 'commit_file' || !entry.path) continue;
        content = await tryFetch(entry.path);
        if (content) { sampleFilePath = entry.path; break; }
      }
    }

    assert(content !== null && content.length > 0, 'could not fetch any file from this repo');
    process.stdout.write(`    → "${sampleFilePath}" — ${content!.length.toLocaleString()} chars on "${branch}"\n`);
  });

  // ---- 7. get_commit_history_for_file ----
  if (sampleFilePath) {
    await test(`get_commit_history_for_file — "${sampleFilePath}"`, async () => {
      const data = await apiGet<{ values?: Array<{ hash?: string; message?: string; date?: string }> }>(
        `/repositories/${workspace}/${firstRepo}/commits`,
        { path: sampleFilePath, pagelen: 10 },
      );
      const commits = data.values ?? [];
      assert(commits.length > 0, 'should have at least one commit for this file');
      process.stdout.write(`    → ${commits.length} commits found\n`);
      if (!sampleCommitHash && commits[0]?.hash) sampleCommitHash = commits[0].hash;
    });
  }

  // ---- 8. get_changed_files (commit) ----
  if (sampleCommitHash) {
    await test(`get_changed_files — commit ${shortHash()}`, async () => {
      const data = await apiGet<{ values?: Array<{ new?: { path?: string } }> }>(
        `/repositories/${workspace}/${firstRepo}/diffstat/${sampleCommitHash}`,
        { pagelen: 20 },
      );
      const files = data.values ?? [];
      assert(files.length > 0, 'should have at least one changed file');
      process.stdout.write(`    → ${files.length} files changed\n`);
    });
  }

  // ---- 9. get_related_prs ----
  if (samplePrId && sampleCommitHash) {
    await test(`get_related_prs — PR #${samplePrId}`, async () => {
      // Get commit from the PR's source
      const pr = await apiGet<{ source?: { commit?: { hash?: string } } }>(
        `/repositories/${workspace}/${firstRepo}/pullrequests/${samplePrId}`,
      );
      const hash = pr.source?.commit?.hash;
      if (hash) {
        const prs = await apiGet<{ values?: Array<{ id?: number }> }>(
          `/repositories/${workspace}/${firstRepo}/commit/${hash}/pullrequests`,
          { pagelen: 10 },
        );
        process.stdout.write(`    → ${prs.values?.length ?? 0} PRs share commits with PR #${samplePrId}\n`);
      } else {
        process.stdout.write(`    → no source commit on PR, skipping\n`);
      }
    });
  }

  // ---- 10. search_by_jira_id (broad search) ----
  await test('search_by_jira_id — PRs with branch/title containing "IDS"', async () => {
    // Use a partial key that's likely to exist in the workspace
    const q = 'source.branch.name ~ "IDS" OR title ~ "IDS"';
    const data = await apiGet<{ values?: Array<{ id?: number; title?: string }> }>(
      `/repositories/${workspace}/${firstRepo}/pullrequests`,
      { q, state: 'MERGED', pagelen: 5 },
    );
    process.stdout.write(`    → ${data.values?.length ?? 0} PRs found\n`);
    if (data.values && data.values.length > 0) {
      process.stdout.write(`    → sample: "${data.values[0].title}"\n`);
    }
  });

  // ---- summary ----
  process.stdout.write(`\n${passed + failed} tests: ${passed} passed, ${failed} failed\n\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${String(err)}\n`);
  process.exit(1);
});
