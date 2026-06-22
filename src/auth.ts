const SLUG_RE = /^[a-zA-Z0-9_-]+$/;

let _authHeader: string | undefined;
let _workspace: string | undefined;

export function getAuthHeader(): string {
  if (_authHeader) return _authHeader;
  const email = process.env.BITBUCKET_EMAIL;
  const token = process.env.BITBUCKET_API_TOKEN;
  if (!email) throw new Error('BITBUCKET_EMAIL is required');
  if (!token) throw new Error('BITBUCKET_API_TOKEN is required');
  _authHeader = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');
  return _authHeader;
}

export function getWorkspace(): string {
  if (_workspace) return _workspace;
  const ws = process.env.BITBUCKET_WORKSPACE;
  if (!ws) throw new Error('BITBUCKET_WORKSPACE is required');

  let slug = ws;
  try {
    const url = new URL(ws);
    const first = url.pathname.split('/').filter(Boolean)[0];
    if (first) slug = first;
  } catch {
    // not a URL — use the value as-is
  }

  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `BITBUCKET_WORKSPACE does not contain a valid workspace slug. ` +
      `Got "${slug}" — expected something like "my-workspace". ` +
      `Set the env var to either the slug directly or a full workspace URL like ` +
      `https://bitbucket.org/my-workspace/workspace/overview/`,
    );
  }

  _workspace = slug;
  return _workspace;
}
