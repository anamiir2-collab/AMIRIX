// =========================================================================
// amirix-user-admin — Edge Function (Deno) — AMIRIX v80
// -------------------------------------------------------------------------
// The ONLY place that creates or modifies AMIRIX accounts. The browser can
// ask; this function decides. The caller must carry a valid Supabase JWT
// AND have an active amirix_profiles row with role = 'admin'.
//
// Secrets: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are injected by the
// platform into this function's environment — they never exist in any
// client-side file, repository asset, or browser storage.
//
// Actions (POST JSON { action, ...payload }):
//   list            -> { users: [{user_id, email, full_name, role, active,
//                                 created_at, last_sign_in_at}] }
//   create          { email, password, full_name, role='warehouse' }
//   set_active      { user_id, active: boolean }
//   set_role        { user_id, role: 'admin'|'warehouse' }
//   reset_password  { email, password }
//
// Safety rules enforced here (not just in the UI):
//   - caller must be a signed-in admin (server-verified every call)
//   - new accounts are confirmed immediately (email_confirm: true) so the
//     manager can hand over the initial password without an email round-trip
//   - role is restricted to 'admin' | 'warehouse'
//   - an admin cannot demote or suspend themselves (avoids lockout)
//   - the last active admin can never be demoted/suspended
//   - delete/sign-out of users is deliberately NOT exposed
// =========================================================================

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

function fail(error: string, status = 400) {
  return json({ error }, status);
}

interface AdminEnv {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  SUPABASE_SECRET_KEYS?: string;
}

async function getServiceToken(env: AdminEnv) {
  // Support both the legacy injected variable and the newer secret-key map.
  if (env.SUPABASE_SERVICE_ROLE_KEY) return env.SUPABASE_SERVICE_ROLE_KEY;
  if (env.SUPABASE_SECRET_KEYS) {
    try {
      const keys = JSON.parse(env.SUPABASE_SECRET_KEYS);
      if (keys && typeof keys.default === 'string' && keys.default) return keys.default;
    } catch { /* malformed optional secret map */ }
  }
  throw new Error('Missing server-side Supabase secret key');
}

/** Wrap a Supabase REST/admin call and surface clean error messages. */
async function adminFetch(env: AdminEnv, path: string, init: RequestInit) {
  const token = await getServiceToken(env);
  const res = await fetch(env.SUPABASE_URL + path, {
    ...init,
    headers: {
      Authorization: 'Bearer ' + token,
      apikey: token,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const msg = (data && (data.message || data.error_description || data.error || data.msg)) || ('HTTP ' + res.status);
    throw new Error(String(msg));
  }
  return data;
}

/** The caller's profile row — null when the JWT is invalid. */
async function callerProfile(env: AdminEnv, authHeader: string | null) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const jwt = authHeader.slice('Bearer '.length).trim();
  if (!jwt || jwt === await getServiceToken(env)) return null; // never accept the bare service key
  // Verify the JWT against the auth server (no local decoding — no trust).
  let user: any = null;
  try {
    user = await adminFetch(env, '/auth/v1/user', { method: 'GET', headers: { Authorization: 'Bearer ' + jwt } });
  } catch {
    return null;
  }
  if (!user || !user.id) return null;
  const rows = await adminFetch(env,
    '/rest/v1/amirix_profiles?select=user_id,role,email,full_name,active&user_id=eq.' + encodeURIComponent(user.id),
    { method: 'GET' });
  const row = rows && rows[0];
  if (!row || row.active === false || row.role !== 'admin') return null;
  return row;
}

Deno.serve(async (req: Request) => {
  const env = (Deno.env.toObject() as unknown) as AdminEnv;
  if (!env.SUPABASE_URL || (!env.SUPABASE_SERVICE_ROLE_KEY && !env.SUPABASE_SECRET_KEYS)) {
    return fail('Function secrets are not configured (SUPABASE_URL / server-side secret key).', 500);
  }

  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return fail('POST only', 405);

  let body: any;
  try { body = await req.json(); } catch { return fail('Invalid JSON body'); }
  const action = String(body.action || '');

  // 1) authenticate + authorize the caller on EVERY call
  let caller: any;
  try {
    caller = await callerProfile(env, req.headers.get('authorization'));
  } catch (e) {
    return fail('Authorization check failed: ' + (e instanceof Error ? e.message : String(e)), 500);
  }
  if (!caller) return fail('Admin authorization required', 403);

  try {
    switch (action) {
      /* ------------------------------------------------------------ list */
      case 'list': {
        const users: any[] = [];
        let page = 1;
        const perPage = 200;
        // auth admin list (paginated)
        for (; page <= 10; page++) {
          const data = await adminFetch(env,
            '/auth/v1/admin/users?page=' + page + '&per_page=' + perPage, { method: 'GET' });
          const batch = (data && data.users) || [];
          users.push(...batch);
          if (batch.length < perPage) break;
        }
        const profiles = await adminFetch(env,
          '/rest/v1/amirix_profiles?select=user_id,role,email,full_name,active', { method: 'GET' });
        const byId = new Map<string, any>((profiles || []).map((p: any) => [p.user_id, p]));
        const out = users.map((u) => {
          const p = byId.get(u.id) || {};
          return {
            user_id: u.id,
            email: u.email || p.email || '',
            full_name: p.full_name || (u.user_metadata && u.user_metadata.full_name) || '',
            role: p.role || null,
            active: p.active !== false,
            created_at: u.created_at || null,
            last_sign_in_at: u.last_sign_in_at || null,
          };
        });
        // include profiles whose auth user row is missing (rare) for transparency
        for (const p of profiles || []) {
          if (!out.some((o) => o.user_id === p.user_id)) {
            out.push({ user_id: p.user_id, email: p.email || '', full_name: p.full_name || '', role: p.role, active: p.active !== false, created_at: null, last_sign_in_at: null });
          }
        }
        return json({ users: out });
      }

      /* ---------------------------------------------------------- create */
      case 'create': {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const fullName = String(body.full_name || '').trim();
        const role = body.role === 'admin' ? 'admin' : 'warehouse'; // whitelist
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail('Valid email required');
        if (password.length < 10) return fail('Password must be at least 10 characters');
        if (!fullName) return fail('Full name required');

        // duplicate check (auth + profile) for a clear message
        try {
          const dup = await adminFetch(env,
            '/rest/v1/amirix_profiles?select=user_id,email&email=eq.' + encodeURIComponent(email), { method: 'GET' });
          if (dup && dup.length) return fail('This email already has an account', 409);
        } catch { /* profiles table might be empty; auth check below still applies */ }

        const created = await adminFetch(env, '/auth/v1/admin/users', {
          method: 'POST',
          body: JSON.stringify({
            email,
            password,
            email_confirm: true, // manager hands over the initial password directly
            user_metadata: { full_name: fullName },
          }),
        });
        const userId = created && created.id;
        if (!userId) return fail('User created but no id returned', 500);

        // profile row (trigger may already have created it — upsert is idempotent)
        const existing = await adminFetch(env,
          '/rest/v1/amirix_profiles?select=user_id&user_id=eq.' + encodeURIComponent(userId), { method: 'GET' });
        if (existing && existing.length) {
          await adminFetch(env, '/rest/v1/amirix_profiles?user_id=eq.' + encodeURIComponent(userId), {
            method: 'PATCH',
            body: JSON.stringify({ role, email, full_name: fullName, active: true }),
          });
        } else {
          await adminFetch(env, '/rest/v1/amirix_profiles', {
            method: 'POST',
            body: JSON.stringify({ user_id: userId, role, email, full_name: fullName, active: true }),
          });
        }
        return json({ ok: true, user_id: userId, role });
      }

      /* ------------------------------------------------------- set_active */
      case 'set_active': {
        const userId = String(body.user_id || '');
        const active = body.active !== false;
        if (!userId) return fail('user_id required');
        if (!active && userId === caller.user_id) return fail('You cannot suspend your own account');
        const prof = await adminFetch(env,
          '/rest/v1/amirix_profiles?select=role,active&user_id=eq.' + encodeURIComponent(userId), { method: 'GET' });
        if (!prof || !prof.length) return fail('Profile not found', 404);
        if (prof[0].role === 'admin' && !active) {
          const admins = await adminFetch(env,
            '/rest/v1/amirix_profiles?select=user_id&role=eq.admin&active=eq.true', { method: 'GET' });
          if (admins && admins.length <= 1) return fail('The last active admin cannot be suspended');
        }
        await adminFetch(env, '/rest/v1/amirix_profiles?user_id=eq.' + encodeURIComponent(userId), {
          method: 'PATCH',
          body: JSON.stringify({ active }),
        });
        // ban/unban the auth user so an suspended account cannot refresh tokens
        await adminFetch(env, '/auth/v1/admin/users/' + encodeURIComponent(userId), {
          method: 'PUT',
          body: JSON.stringify({ ban_duration: active ? 'none' : '876000h' }),
        });
        return json({ ok: true });
      }

      /* --------------------------------------------------------- set_role */
      case 'set_role': {
        const userId = String(body.user_id || '');
        const role = String(body.role || '');
        if (!['admin', 'warehouse'].includes(role)) return fail('Role must be admin or warehouse');
        if (!userId) return fail('user_id required');
        if (userId === caller.user_id && role !== 'admin') return fail('You cannot demote your own account');
        if (role !== 'admin') {
          const prof = await adminFetch(env,
            '/rest/v1/amirix_profiles?select=role&user_id=eq.' + encodeURIComponent(userId), { method: 'GET' });
          if (prof && prof.length && prof[0].role === 'admin') {
            const admins = await adminFetch(env,
              '/rest/v1/amirix_profiles?select=user_id&role=eq.admin&active=eq.true', { method: 'GET' });
            if (admins && admins.length <= 1) return fail('The last active admin cannot be demoted');
          }
        }
        await adminFetch(env, '/rest/v1/amirix_profiles?user_id=eq.' + encodeURIComponent(userId), {
          method: 'PATCH',
          body: JSON.stringify({ role }),
        });
        return json({ ok: true });
      }

      /* --------------------------------------------------- reset_password */
      case 'reset_password': {
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (!email) return fail('email required');
        if (password.length < 10) return fail('Password must be at least 10 characters');
        const usersData = await adminFetch(env,
          '/auth/v1/admin/users?page=1&per_page=200', { method: 'GET' });
        const user = ((usersData && usersData.users) || []).find((u: any) => String(u.email).toLowerCase() === email);
        if (!user) return fail('No account with this email', 404);
        await adminFetch(env, '/auth/v1/admin/users/' + encodeURIComponent(user.id), {
          method: 'PUT',
          body: JSON.stringify({ password }),
        });
        return json({ ok: true });
      }

      default:
        return fail('Unknown action: ' + action);
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e), 500);
  }
});
