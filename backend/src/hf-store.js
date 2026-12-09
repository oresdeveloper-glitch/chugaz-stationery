// Durable small-state store backed by a Hugging Face dataset repository.
//
// A free Hugging Face Space has an ephemeral disk, and the Vercel Blob store
// can be suspended; neither can be trusted to keep account records. A dataset
// repository is persistent, free, and reachable from every instance, so it is
// used as the account overlay when HF_TOKEN is configured. HF_TOKEN is a Space
// secret - never ship it in the code or the git repository.

const REPO = process.env.HF_DATA_REPO || 'chugaz/chugaz-shop-data';
const BRANCH = process.env.HF_DATA_BRANCH || 'main';
const API = (process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/$/, '');

function enabled() {
  return !!process.env.HF_TOKEN;
}

function headers(json) {
  const h = { Authorization: `Bearer ${process.env.HF_TOKEN}` };
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

async function request(url, options = {}) {
  const res = await fetch(url, { ...options, headers: { ...headers(!!options.body), ...(options.headers || {}) } });
  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`Hugging Face store error ${res.status}: ${detail}`);
  }
  return res.json();
}

// Hub tree entries carry lastModified; a remembered entry's own `at` is the
// authoritative clock, but the timestamp keeps the per-instance cache honest.
async function list(prefix) {
  const url = `${API}/api/datasets/${REPO}/tree/${BRANCH}?recursive=true&expand=false`;
  const items = await request(url);
  if (!items) return [];
  return items
    .filter((i) => i && i.type === 'file' && String(i.path).startsWith(prefix) && String(i.path).endsWith('.json'))
    .map((i) => ({ pathname: i.path, uploadedAt: i.lastModified || new Date().toISOString() }));
}

async function read(pathname) {
  const url = `${API}/datasets/${REPO}/resolve/${BRANCH}/${pathname}`;
  const res = await fetch(url, { headers: headers(false) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Hugging Face store error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  try {
    return await res.json();
  } catch (_) {
    return null;
  }
}

// Overwriting a path is a normal commit; no file is ever deleted, so a stale
// instance cannot resurrect an account through an older snapshot.
async function write(pathname, payload) {
  const body = {
    summary: `sync account ${pathname.split('/').pop()}`,
    files: [{ path: pathname, content: JSON.stringify(payload), encoding: 'utf-8' }],
  };
  return request(`${API}/api/datasets/${REPO}/commit/${BRANCH}`, {
    method: 'POST',
    headers: headers(true),
    body: JSON.stringify(body),
  });
}

async function diagnose() {
  if (!enabled()) return { ok: false, error: 'HF_TOKEN not configured', repo: REPO };
  try {
    const items = await list('state/');
    return { ok: true, repo: REPO, branch: BRANCH, entries: items.length };
  } catch (e) {
    return { ok: false, repo: REPO, error: String((e && e.message) || e) };
  }
}

module.exports = { enabled, list, read, write, diagnose, REPO, BRANCH };
