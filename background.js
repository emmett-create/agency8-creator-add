// Agency 8 — Creator Add
// background.js — OAuth, Google Sheets API, message handling

const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';

// How long a client's cached Vertical dropdown list is trusted before
// re-reading the sheet — was unbounded before 2026-10-01 (see getVerticalOptions
// caller below), which is what let Murad's list go stale for weeks.
const VERTICAL_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// Per-client hardcoded overrides, same reasoning as the isPaidSystem branch
// below — Brodo's sheet (2026-10-26, Emmett) turned out to have multiple
// conflicting Vertical validation rules at different row ranges (an old
// 11-item list at the very top rows, an unrelated list further down), none
// of which matched the real live dropdown Emmett confirmed directly from
// the sheet's own "Data validation rules" panel. Reading the sheet dynamically
// isn't reliable here, so this client's list is hardcoded instead, keyed by
// spreadsheet ID.
const CLIENT_VERTICAL_OVERRIDES = {
  '13PXK5rMfw2S53AZLU57MhwEfv1TWwQS0LYIE7xZHOx0': [  // Brodo
    'Health / Wellness', 'Beauty / Skincare', 'Fashion / Lifestyle', 'Cool Guys',
    'Models', 'Moms/dads', 'College', 'Travel', 'Creatives', 'Food / Bev',
    'Professionals', 'Target Girl', 'Pilates Princess', 'Runner',
    'Professional Athlete', 'Sports', 'Olympics', 'Beauty/Skin Guru',
    'Elevated Fitness', 'Erewhon Shopper Vibes', 'Fitness / Athelete',
    'Functional Wellness Experts', 'Inspirational Women',
    'Longevity & Wellness Types', 'Model off Duty', 'Moms', 'Athlete',
    'Fitness', 'Professional', 'Runners', 'Skiers', 'Sober Living',
    'Tennis Players', 'The Hard To Impress Friend', 'The Pay-It-Forward Friend',
    'The Stress Free Jet Setter', 'Wellness', 'young professionals',
  ],
};

importScripts('clients.js');  // shared DEFAULT_CLIENTS — see clients.js

// Initialise storage on install; merge new defaults on update
chrome.runtime.onInstalled.addListener(async (details) => {
  const stored = await chrome.storage.sync.get('clients');
  if (!stored.clients) {
    await chrome.storage.sync.set({ clients: DEFAULT_CLIENTS });
  } else if (details.reason === 'update') {
    // Refresh any stored client whose name still matches a current default —
    // previously this only ever ADDED brand-new clients, so a client whose
    // spreadsheet ID (or tab) changed here in code was never picked up by
    // anyone who already had the old entry stored. They'd stay silently
    // pointed at the stale sheet forever (this is exactly what happened to
    // Merit's ID change on 2026-07-23 — reported 2026-08-27 as "update/
    // duplicate detection isn't working," which it wasn't, since duplicate
    // checks were running against the wrong, retired spreadsheet).
    // Custom clients a teammate added by hand (name not in DEFAULT_CLIENTS)
    // are left untouched.
    const defaultsByName = new Map(DEFAULT_CLIENTS.map(c => [c.name, c]));
    const merged = stored.clients.map(c => defaultsByName.get(c.name) || c);
    const existingNames = new Set(stored.clients.map(c => c.name));
    const toAdd = DEFAULT_CLIENTS.filter(c => !existingNames.has(c.name));
    await chrome.storage.sync.set({ clients: [...merged, ...toAdd] });
  }
});

// ── OAuth ────────────────────────────────────────────────────────────────────

// getToken() is called from several independent places (see call sites below)
// with no coordination between them. If two calls land close together before
// either has a cached token yet, each used to launch its own
// chrome.identity.launchWebAuthFlow — but Chrome only allows ONE such flow in
// flight per extension at a time, and the second call throws "Error: Only
// one web auth flow is allowed at a time." (Emma's report, 2026-09-21).
//
// The in-memory _tokenPromise lock below handles concurrent calls within one
// service-worker lifetime, but that's not the whole story — it recurred for
// Emma again on 2026-10-14. Root cause: launchWebAuthFlow's interactive
// prompt can sit open for a while waiting on the user to click through
// Google's account/consent screen, which is easily long enough for Chrome to
// idle out and restart the MV3 service worker. That wipes _tokenPromise, so
// a second call arriving in the new instance sees no lock and starts its own
// flow — which Chrome's identity API still rejects, because the ORIGINAL
// flow (whose JS-side promise our restarted worker forgot about) is still
// genuinely open. Fixed by adding a second lock in chrome.storage.session,
// which survives a service-worker restart within the same browser session;
// a staleness timeout lets it self-heal if a flow is abandoned (closed
// without finishing) instead of ever deadlocking future token requests.
let _tokenPromise = null;
const AUTH_LOCK_STALE_MS = 2 * 60 * 1000; // generous for clicking through Google's consent screen

async function getToken() {
  // The _tokenPromise check below used to come AFTER an `await` (the cached-
  // token storage read), which left a window where two getToken() calls
  // arriving close together (e.g. the popup's own on-open load racing a
  // manual "↻ refresh" click) could both pass the check before either set
  // _tokenPromise, so both went on to call launchAuthFlow() and Chrome's
  // identity API genuinely rejected the second with "Only one web auth flow
  // is allowed at a time" (Menna's report, 2026-11-03). Checking and setting
  // _tokenPromise synchronously, with no await in between, closes that gap —
  // JS won't interleave two calls across a span with no await point.
  if (_tokenPromise) return _tokenPromise;

  _tokenPromise = (async () => {
    const stored = await chrome.storage.session.get(['token', 'tokenExpiry']);
    if (stored.token && stored.tokenExpiry > Date.now() + 60_000) {
      return stored.token;
    }
    const token = await runAuthFlow();
    // Belt-and-suspenders: launchAuthFlow should always reject rather than
    // resolve with a falsy token now, but never let a bad token reach the
    // Sheets API as "Bearer null"/"Bearer undefined" (Ginger's report,
    // 2026-11-12 — see launchAuthFlow for the actual bug this guards against).
    if (!token) throw new Error('Google sign-in did not return a valid token. Please try again.');
    return token;
  })();

  try {
    return await _tokenPromise;
  } finally {
    _tokenPromise = null;
  }
}

async function runAuthFlow() {
  const { authFlowLock } = await chrome.storage.session.get('authFlowLock');
  const lockIsFresh = authFlowLock && (Date.now() - authFlowLock.startedAt) < AUTH_LOCK_STALE_MS;

  if (lockIsFresh) {
    // A flow is already open — possibly started by a service-worker instance
    // that no longer exists. Wait on it instead of launching a second one.
    const fromOtherFlow = await waitForTokenFromOtherFlow();
    if (fromOtherFlow) return fromOtherFlow;
    // The other flow finished without producing a token (failed, or its lock
    // went stale) — fall through and try ourselves.
  }

  await chrome.storage.session.set({ authFlowLock: { startedAt: Date.now() } });
  try {
    return await launchAuthFlow();
  } finally {
    await chrome.storage.session.remove('authFlowLock');
  }
}

async function waitForTokenFromOtherFlow() {
  const deadline = Date.now() + AUTH_LOCK_STALE_MS;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 750));
    const stored = await chrome.storage.session.get(['token', 'tokenExpiry', 'authFlowLock']);
    if (stored.token && stored.tokenExpiry > Date.now() + 60_000) return stored.token;
    if (!stored.authFlowLock) return null; // the other flow finished (or failed) and cleared the lock
  }
  return null; // timed out — caller will treat the lock as stale and take over
}

async function launchAuthFlow() {
  const clientId = await getClientId();
  if (!clientId) throw new Error('NO_CLIENT_ID');

  const redirectUri = chrome.identity.getRedirectURL();
  const authUrl = new URL('https://accounts.google.com/o/oauth2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('response_type', 'token');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/spreadsheets');
  authUrl.searchParams.set('prompt', 'select_account');

  return new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow(
      { url: authUrl.toString(), interactive: true },
      async (responseUrl) => {
        if (chrome.runtime.lastError || !responseUrl) {
          reject(new Error(chrome.runtime.lastError?.message || 'Auth cancelled'));
          return;
        }
        const hash = new URL(responseUrl).hash.substring(1);
        const params = new URLSearchParams(hash);

        // Google redirects back with #error=... (not #access_token=...) when
        // sign-in fails partway through — e.g. the consent step gets denied
        // or interrupted. This used to fall through silently: token ended up
        // null, but the code cached and resolved it anyway, so the NEXT call
        // sent "Authorization: Bearer null" to the Sheets API and surfaced as
        // a confusing "invalid authentication credentials" error two steps
        // downstream from the real failure (Ginger's report, 2026-11-12).
        // Catch it here instead, with a message that actually points at
        // Google sign-in.
        const error = params.get('error');
        if (error) {
          reject(new Error(`Google sign-in failed (${error}). Please try again.`));
          return;
        }

        const token = params.get('access_token');
        if (!token) {
          reject(new Error('Google sign-in did not return an access token. Please try again.'));
          return;
        }
        const expiresIn = parseInt(params.get('expires_in') || '3600');
        await chrome.storage.session.set({
          token,
          tokenExpiry: Date.now() + expiresIn * 1000,
        });
        resolve(token);
      }
    );
  });
}

async function getClientId() {
  const stored = await chrome.storage.sync.get('oauthClientId');
  return stored.oauthClientId || DEFAULT_OAUTH_CLIENT_ID;
}

// A cached token can go bad before its local expiry timer runs out (Google-
// side revocation, password change, etc.) — Sheets then rejects it with the
// same "invalid authentication credentials" 401 every call site below sees.
// Without this, the extension would keep reusing and re-failing on that same
// dead token forever. Clearing it here means the NEXT click gets a fresh
// interactive sign-in instead of repeating the same cryptic error.
async function clearTokenOn401(status) {
  if (status === 401) await chrome.storage.session.remove(['token', 'tokenExpiry']);
}

// ── Sheets helpers ────────────────────────────────────────────────────────────

// Find the master list tab and return { headers, sheetName }
// Searches all tabs for one that has "Name" + "Clean IG Handle" columns.
async function getHeaders(token, spreadsheetId, tabOverride) {
  const cacheKey = `headers_${spreadsheetId}${tabOverride ? '_' + tabOverride : ''}`;
  const cached = await chrome.storage.local.get(cacheKey);
  const entry = cached[cacheKey];
  // Expire after 5 minutes so column renames are picked up quickly
  if (entry?.ts && Date.now() - entry.ts < 5 * 60 * 1000) return entry;

  // If a specific tab is specified, use it directly without scanning
  if (tabOverride) {
    const resp = await fetch(
      `${SHEETS_API}/${spreadsheetId}/values/${encodeURIComponent(tabOverride)}!1:1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) {
      await clearTokenOn401(resp.status);
      throw new Error(`Could not read tab "${tabOverride}" (${resp.status})`);
    }
    const data    = await resp.json();
    const headers = data.values?.[0] || [];
    const result  = { headers, sheetName: tabOverride, ts: Date.now() };
    await chrome.storage.local.set({ [cacheKey]: result });
    return result;
  }

  // Get all tab names
  const metaResp = await fetch(
    `${SHEETS_API}/${spreadsheetId}?fields=sheets.properties.title`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!metaResp.ok) {
    await clearTokenOn401(metaResp.status);
    throw new Error(`Could not read spreadsheet (${metaResp.status})`);
  }
  const meta = await metaResp.json();
  const allTabs = (meta.sheets || []).map(s => s.properties.title);

  // Try likely master list tab names first to save API calls
  const preferred = ['Master List', '1 Master List', 'Sheet1', 'Roster', 'Creators'];
  const tabs = [
    ...preferred.filter(p => allTabs.some(t => t.toLowerCase() === p.toLowerCase())),
    ...allTabs.filter(t => !preferred.some(p => p.toLowerCase() === t.toLowerCase())),
  ];

  // Try each tab; pick the first one that looks like a master list
  for (const tab of tabs) {
    const resp = await fetch(
      `${SHEETS_API}/${spreadsheetId}/values/${encodeURIComponent(tab)}!1:1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) {
      // A 401 here means every remaining tab will fail the same way — don't
      // keep probing, and don't let it surface as "Could not find master
      // list tab" (true cause masked: the token itself is bad).
      if (resp.status === 401) {
        await clearTokenOn401(resp.status);
        throw new Error('Could not read spreadsheet (401)');
      }
      continue;
    }
    const data    = await resp.json();
    const headers = data.values?.[0] || [];
    const lower   = headers.map(h => h.trim().toLowerCase());
    const hasName = lower.some(h => h === 'name');
    const hasIG   = lower.some(h => h.includes('ig handle') || h.includes('ig link'));
    if (hasName && hasIG) {
      const result = { headers, sheetName: tab, ts: Date.now() };
      await chrome.storage.local.set({ [cacheKey]: result });
      return result;
    }
  }

  throw new Error(`Could not find master list tab. Tabs found: ${tabs.join(', ')}`);
}

// Build a row array matching the sheet's exact column order.
// Columns from the master list:
//   A: Owner  B: Name  C: IG Link  D: Clean IG Handle
//   E: TikTok Link  F: Clean TT Handle  G: E-mail
//   H: Primary Platform  I: Followers on Primary Platform
//   J: Gender  K: Vertical  L: Location  M: Age  … (campaign cols)
function buildRow(headers, creator) {
  const row = new Array(headers.length).fill('');

  const set = (needle, value) => {
    if (!value && value !== 0) return;
    const idx = headers.findIndex(
      h => h.trim().toLowerCase() === needle.toLowerCase()
    );
    if (idx >= 0) row[idx] = value;
  };

  set('Owner',                          creator.owner);
  set('Name',                          creator.name);
  set('IG Link',                        creator.igLink);
  set('Clean IG Handle',                creator.igHandle);
  set('Clean Handle',                   creator.igHandle);  // Tushy variant
  set('TikTok Link',                    creator.ttLink);
  set('Clean TT Handle',                creator.ttHandle);
  set('E-mail',                         creator.email);
  set('Email',                          creator.email);
  set('Emails',                         creator.email);  // Tushy variant
  set('Email Address',                  creator.email);  // Stardust variant
  set('Primary Platform',               creator.primaryPlatform);
  set('Followers on Primary Platform',  creator.followers ? String(creator.followers) : '');
  set('Followers on Primary',           creator.followers ? String(creator.followers) : '');  // Stardust variant
  set('Gender',                         creator.gender);
  set('Vertical',                       creator.vertical);
  set('Archetype',                      creator.vertical);  // Ilia variant
  set('Location',                       creator.location);
  set('Age',                            creator.age);

  const igF = creator.igFollowers ?? 0;
  const ttF = creator.ttFollowers ?? 0;
  set('IG Followers',    igF);
  set('TikTok Followers', ttF);
  set('Total Followers',  igF + ttF);

  return row;
}

async function appendRow(token, spreadsheetId, sheetName, row) {
  // Use a batch update writing ONLY cells with actual values.
  // This preserves mid-row and trailing formulas the extension doesn't touch.
  const colLetter = (i) => i < 26
    ? String.fromCharCode(65 + i)
    : String.fromCharCode(64 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));

  const cells = row
    .map((val, i) => ({ col: i, values: [[val]] }))
    .filter(({ values }) => values[0][0] !== '' && values[0][0] != null);

  if (!cells.length) return;

  // Row targeting used to be "scan A:J ourselves, write to lastRow + 1" — two
  // adds racing each other (two team members, or the same person clicking two
  // profiles back to back) could both read the same lastRow before either
  // write landed, so both wrote into the SAME row: one creator's Name/TikTok
  // cells, a different creator's IG cell. Found 2026-12-17 (Glossier,
  // Mackenzie Baker) — row 612 had Lauren Amundrud's name/TikTok paired with
  // a stranger's IG link, and the wrong person got outreached as a result.
  //
  // Fix: claim the row atomically via Sheets' own values:append on a SINGLE
  // column (the first one this row actually sets) instead of guessing a row
  // number ourselves — append is handled server-side by Google, so two
  // concurrent calls can never be handed the same row. Every other field then
  // writes to that CONFIRMED row, not a guessed one.
  const [claim, ...rest] = cells;
  const claimCol = colLetter(claim.col);
  const appendUrl = `${SHEETS_API}/${spreadsheetId}/values/${encodeURIComponent(`${sheetName}!${claimCol}:${claimCol}`)}:append?valueInputOption=USER_ENTERED`;
  const appendResp = await fetch(appendUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ values: claim.values }),
  });

  if (!appendResp.ok) {
    await clearTokenOn401(appendResp.status);
    const err = await appendResp.json().catch(() => ({}));
    throw new Error(err.error?.message || `HTTP ${appendResp.status}`);
  }
  const appendData = await appendResp.json();
  const updatedRange = appendData.updates?.updatedRange || '';
  const rowMatch = updatedRange.match(/(\d+)(?::|$)/);
  if (!rowMatch) throw new Error(`Could not determine the row Sheets assigned (got range "${updatedRange}")`);
  const newRow = Number(rowMatch[1]);

  if (!rest.length) return appendData;

  const data = rest.map(({ col, values }) => ({ range: `${sheetName}!${colLetter(col)}${newRow}`, values }));

  const url = `${SHEETS_API}/${spreadsheetId}/values:batchUpdate`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
  });

  if (!resp.ok) {
    await clearTokenOn401(resp.status);
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error?.message || `HTTP ${resp.status}`);
  }
  return resp.json();
}

// ── Duplicate check ───────────────────────────────────────────────────────────

async function checkDuplicates(igHandle, ttHandle, spreadsheetId) {
  const token = await getToken();
  const stored = await chrome.storage.sync.get('clients');
  const clients = stored.clients || DEFAULT_CLIENTS;

  if (!spreadsheetId) return [];

  const client = clients.find(c => c.id === spreadsheetId);
  const result = await checkOneSheet(token, spreadsheetId, igHandle, ttHandle).catch(() => ({ found: false }));
  return result.found && client
    ? [{ name: client.name, id: spreadsheetId, rowIndex: result.rowIndex, sheetName: result.sheetName }]
    : [];
}

async function checkOneSheet(token, spreadsheetId, igHandle, ttHandle) {
  let sheetName = 'Sheet1';
  try {
    const info = await getHeaders(token, spreadsheetId);
    sheetName = info.sheetName;
  } catch { /* use default */ }

  // Fetch a wide column range — some clients' sheets have extra leading columns
  // (e.g. Approval, Notes) that push Clean IG/TT Handle past column G.
  const resp = await fetch(
    `${SHEETS_API}/${spreadsheetId}/values/${encodeURIComponent(sheetName)}!A:AZ`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!resp.ok) return { found: false };
  const data = await resp.json();
  const rows = data.values || [];
  if (rows.length < 2) return { found: false };

  const headers = rows[0].map(h => h.trim().toLowerCase());
  const igIdx = headers.findIndex(h => h === 'clean ig handle' || h === 'clean handle');  // Tushy uses 'Clean Handle'
  const ttIdx = headers.findIndex(h => h === 'clean tt handle');

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (igHandle && igIdx >= 0 && r[igIdx]?.toLowerCase() === igHandle.toLowerCase()) return { found: true, rowIndex: i + 1, sheetName };
    if (ttHandle && ttIdx >= 0 && r[ttIdx]?.toLowerCase() === ttHandle.toLowerCase()) return { found: true, rowIndex: i + 1, sheetName };
  }
  return { found: false };
}

// ── Vertical dropdown options ─────────────────────────────────────────────────
// Reads the data-validation dropdown list from the Vertical column of a sheet.

function colIndexToLetter(idx) {
  let letter = '';
  let n = idx + 1; // convert to 1-based
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

async function getVerticalOptions(token, spreadsheetId, tabOverride) {
  const { headers, sheetName } = await getHeaders(token, spreadsheetId, tabOverride);
  // Some sheets (Ilia, confirmed 2026-09-25) call this column "Archetype"
  // instead of "Vertical" — same concept, different label. madegood-paid-system
  // already treats these as synonyms elsewhere; this extension didn't yet.
  const vertIdx = headers.findIndex(h => {
    const t = h.trim().toLowerCase();
    return t.includes('vertical') || t.includes('archetype');
  });
  if (vertIdx < 0) throw new Error(`No "Vertical" column found. Headers: ${headers.join(', ')}`);

  const col   = colIndexToLetter(vertIdx);
  const range = encodeURIComponent(`${sheetName}!${col}2:${col}20`);
  const url   =
    `${SHEETS_API}/${spreadsheetId}` +
    `?ranges=${range}&includeGridData=true` +
    `&fields=sheets(data(rowData(values(dataValidation))))`;

  const resp = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!resp.ok) throw new Error(`Sheets API error ${resp.status}`);

  const data = await resp.json();
  const rows = data?.sheets?.[0]?.data?.[0]?.rowData || [];

  // Find first cell that has data validation
  let validation = null;
  for (const row of rows) {
    const v = row?.values?.[0]?.dataValidation;
    if (v) { validation = v; break; }
  }

  // No validation rule found — fall back to reading existing unique values
  if (!validation) {
    const valResp = await fetch(
      `${SHEETS_API}/${spreadsheetId}/values/${encodeURIComponent(sheetName)}!${col}2:${col}2000`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!valResp.ok) return [];
    const existing = [...new Set((await valResp.json()).values?.flat().map(v => v.trim()).filter(Boolean) || [])];
    return existing.sort();
  }

  // ONE_OF_LIST: options hardcoded in the rule
  if (validation.condition?.type === 'ONE_OF_LIST') {
    return validation.condition.values.map(v => v.userEnteredValue);
  }

  // ONE_OF_RANGE: options come from another range (e.g. =Sheet2!A1:A20)
  if (validation.condition?.type === 'ONE_OF_RANGE') {
    const ref      = validation.condition.values?.[0]?.userEnteredValue || '';
    const cleanRef = ref.replace(/^=["']?|["']?$/g, '');
    const rangeResp = await fetch(
      `${SHEETS_API}/${spreadsheetId}/values/${encodeURIComponent(cleanRef)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!rangeResp.ok) return [];
    return (await rangeResp.json()).values?.flat().filter(Boolean) || [];
  }

  return [];
}

// ── Update existing creator row ───────────────────────────────────────────────

async function updateCreatorRow(token, spreadsheetId, sheetName, rowIndex, creator) {
  const { headers } = await getHeaders(token, spreadsheetId);
  const updates = [];

  const addUpdate = (needle, value) => {
    if (value == null || value === '') return;
    const idx = headers.findIndex(h => h.trim().toLowerCase() === needle.toLowerCase());
    if (idx >= 0) updates.push({
      range: `${sheetName}!${colIndexToLetter(idx)}${rowIndex}`,
      values: [[value]],
    });
  };

  // Same field set as buildRow (used for a brand-new add) — previously this
  // only refreshed follower counts/platform/email on an existing duplicate
  // row, silently skipping name/links/handles/gender/vertical/location/age
  // even though the popup form has current values for all of them at the
  // moment "Update" is clicked.
  if (creator.name)            addUpdate('Name', creator.name);
  if (creator.igLink)          addUpdate('IG Link', creator.igLink);
  if (creator.igHandle)        { addUpdate('Clean IG Handle', creator.igHandle); addUpdate('Clean Handle', creator.igHandle); }
  if (creator.ttLink)          addUpdate('TikTok Link', creator.ttLink);
  if (creator.ttHandle)        addUpdate('Clean TT Handle', creator.ttHandle);
  if (creator.primaryPlatform) addUpdate('Primary Platform', creator.primaryPlatform);
  if (creator.followers)       { addUpdate('Followers on Primary Platform', String(creator.followers)); addUpdate('Followers on Primary', String(creator.followers)); }
  if (creator.email)           { addUpdate('E-mail', creator.email); addUpdate('Email', creator.email); addUpdate('Emails', creator.email); addUpdate('Email Address', creator.email); }
  if (creator.gender)          addUpdate('Gender', creator.gender);
  if (creator.vertical)        addUpdate('Vertical', creator.vertical);
  if (creator.location)        addUpdate('Location', creator.location);
  if (creator.age)             addUpdate('Age', creator.age);

  const igF = creator.igFollowers ?? 0;
  const ttF = creator.ttFollowers ?? 0;
  if (creator.igFollowers != null) addUpdate('IG Followers', igF);
  if (creator.ttFollowers != null) addUpdate('TikTok Followers', ttF);
  if (creator.igFollowers != null || creator.ttFollowers != null) addUpdate('Total Followers', igF + ttF);

  if (!updates.length) return;

  const resp = await fetch(`${SHEETS_API}/${spreadsheetId}/values:batchUpdate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: updates }),
  });
  if (!resp.ok) {
    await clearTokenOn401(resp.status);
    const err = await resp.json().catch(() => ({}));
    throw new Error(err.error?.message || `HTTP ${resp.status}`);
  }
  return resp.json();
}

// ── External link scanning (linktree, beacons, etc.) ─────────────────────────
// Fetches up to 3 external bio links and searches for TikTok handles and emails.

const IG_SKIP = /^(p|reel|reels|stories|explore|accounts|about|legal|press|api|_)$/i;

function extractIGHandleFromText(text) {
  const matches = text.matchAll(/instagram\.com\/?\\?\/?\@?([\w.]+)/gi);
  for (const m of matches) {
    const handle = m[1];
    if (!IG_SKIP.test(handle)) return handle;
  }
  return null;
}

async function fetchExternalLinks(urls) {
  let tiktokHandle = null;
  let igHandle     = null;
  let email        = null;

  // Sites that aggregate many brand TikTok links — fetching these causes wrong handle detection
  const SKIP_FOR_TT = ['shopmy.us', 'shopmy.co', 'shop.app', 'ltk.com', 'liketoknow.it',
                        'amazon.com', 'magic-links.com', 'linkinbio.at', 'beacons.ai'];

  for (const url of urls.slice(0, 3)) {
    try {
      const urlHost = new URL(url).hostname.replace(/^www\./, '');
      const skipTT  = SKIP_FOR_TT.some(s => urlHost.includes(s));

      const resp = await fetch(url, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
            'AppleWebKit/537.36 (KHTML, like Gecko) ' +
            'Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
      });
      if (!resp.ok) continue;
      const html = await resp.text();

      // TikTok handle: skip shopping/affiliate sites that list many brand handles
      if (!tiktokHandle && !skipTT) {
        const ndMatch = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
        const searchText = ndMatch ? (() => {
          try { return JSON.stringify(JSON.parse(ndMatch[1])); } catch { return html; }
        })() : html;

        const allHandles = [...searchText.matchAll(/tiktok\.com\/@([\w.]+)/gi)]
          .map(m => m[1])
          .filter(h => h !== h.toUpperCase()); // skip all-caps like NYFW, UTA, etc.

        if (allHandles.length > 0) {
          const freq = {};
          allHandles.forEach(h => { const lc = h.toLowerCase(); freq[lc] = (freq[lc] || 0) + 1; });
          tiktokHandle = Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0];
        }
      }

      // Instagram handle: same approach — direct match first, then __NEXT_DATA__
      if (!igHandle) {
        igHandle = extractIGHandleFromText(html);
        if (!igHandle) {
          const ndMatch = html.match(/<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
          if (ndMatch) {
            try {
              igHandle = extractIGHandleFromText(JSON.stringify(JSON.parse(ndMatch[1])));
            } catch { /* malformed JSON, ignore */ }
          }
        }
      }

      // Email: prefer mailto: links (more reliable), fall back to text pattern
      if (!email) {
        const mailtoMatch = html.match(/mailto:([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/i);
        if (mailtoMatch) {
          email = mailtoMatch[1];
        } else {
          const emailMatch = html.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
          if (emailMatch) email = emailMatch[0];
        }
      }

      if (tiktokHandle && igHandle && email) break;
    } catch { /* skip unreachable links */ }
  }

  return { tiktokHandle, igHandle, email };
}

// ── TikTok follower count lookup ─────────────────────────────────────────────

async function getTikTokFollowers(handle) {
  try {
    const resp = await fetch(`https://www.tiktok.com/@${handle}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ' +
          'AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Chrome/120.0.0.0 Safari/537.36',
      },
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    const match = html.match(
      /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
    );
    if (!match) return null;
    const data = JSON.parse(match[1]);
    const stats =
      data?.['__DEFAULT_SCOPE__']?.['webapp.user-detail']?.userInfo?.stats;
    return stats?.followerCount ?? null;
  } catch {
    return null;
  }
}

// ── Message handler ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  (async () => {
    try {
      switch (request.action) {

        case 'addCreator': {
          const token = await getToken();
          const { headers, sheetName } = await getHeaders(token, request.spreadsheetId, request.tabOverride);
          const row = buildRow(headers, request.creator);
          await appendRow(token, request.spreadsheetId, sheetName, row);
          sendResponse({ success: true });
          break;
        }

        case 'checkDuplicates': {
          const dupes = await checkDuplicates(request.igHandle, request.ttHandle, request.spreadsheetId);
          sendResponse({ duplicates: dupes });
          break;
        }

        case 'updateCreator': {
          const token = await getToken();
          await Promise.all(request.duplicates.map(d =>
            updateCreatorRow(token, d.id, d.sheetName, d.rowIndex, request.creator)
          ));
          sendResponse({ success: true });
          break;
        }

        case 'getTikTokFollowers': {
          const followers = await getTikTokFollowers(request.handle);
          sendResponse({ followers });
          break;
        }

        case 'getClients': {
          const stored = await chrome.storage.sync.get('clients');
          sendResponse({ clients: stored.clients || DEFAULT_CLIENTS });
          break;
        }

        case 'getVerticalOptions': {
          if (CLIENT_VERTICAL_OVERRIDES[request.spreadsheetId]) {
            sendResponse({ options: CLIENT_VERTICAL_OVERRIDES[request.spreadsheetId] });
            break;
          }
          // Paid system entries use a hardcoded vertical list
          if (request.isPaidSystem) {
            sendResponse({ options: [
              'Health / Wellness','Beauty / Skincare','Fashion / Lifestyle',
              'Cool Guys','Models','Parents','Student','Travel','Creatives',
              'Food / Bev','Professionals','Fitness','Couple',
            ]});
            break;
          }
          try {
            // Cached, but with a real expiry — a client's dropdown list DOES
            // change (Murad's was silently stale for weeks, found 2026-10-01:
            // the old version of this cache never expired at all, so once
            // someone opened the popup for a sheet, everyone kept seeing that
            // same snapshot forever even after the sheet's own list grew).
            // request.forceRefresh lets the popup's manual "↻ refresh" link
            // bypass this immediately without waiting out the TTL.
            // Keyed by tab too — some clients (e.g. Magna / Magna Creatine
            // List) share a spreadsheetId but use different tabs, and a
            // spreadsheetId-only key would serve one tab's cached list to
            // the other.
            const cacheKey = `verticals_${request.spreadsheetId}${request.tabOverride ? '_' + request.tabOverride : ''}`;
            const cached = await chrome.storage.local.get(cacheKey);
            const entry = cached[cacheKey];
            const fresh = entry && Array.isArray(entry.options) && (Date.now() - entry.cachedAt) < VERTICAL_CACHE_TTL_MS;
            if (fresh && !request.forceRefresh) {
              sendResponse({ options: entry.options });
              break;
            }
            const token = await getToken();
            const options = await getVerticalOptions(token, request.spreadsheetId, request.tabOverride);
            await chrome.storage.local.set({ [cacheKey]: { options, cachedAt: Date.now() } });
            sendResponse({ options });
          } catch(e) {
            sendResponse({ options: [], error: e.message });
          }
          break;
        }

        case 'fetchExternalLinks': {
          const result = await fetchExternalLinks(request.urls || []);
          sendResponse(result);
          break;
        }

        case 'getIGProfile': {
          try {
            const resp = await fetch(`https://www.instagram.com/${request.handle}/`, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              },
            });
            if (!resp.ok) { sendResponse({}); break; }
            const html = await resp.text();
            const result = {};
            // Follower count
            const followerMatch = html.match(/"follower_count"\s*:\s*(\d+)/) ||
                                  html.match(/"edge_followed_by"\s*:\s*\{\s*"count"\s*:\s*(\d+)/);
            if (followerMatch) result.followers = parseInt(followerMatch[1]);
            // Email from biography
            const bioMatch = html.match(/"biography"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            if (bioMatch) {
              const bio = bioMatch[1].replace(/\\n/g, '\n').replace(/\\"/g, '"');
              const emailMatch = bio.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
              if (emailMatch) result.email = emailMatch[0];
            }
            sendResponse(result);
          } catch { sendResponse({}); }
          break;
        }

        case 'getRedirectUrl': {
          sendResponse({ url: chrome.identity.getRedirectURL() });
          break;
        }

        case 'signOut': {
          await chrome.storage.session.remove(['token', 'tokenExpiry']);
          sendResponse({ success: true });
          break;
        }

        default:
          sendResponse({ error: 'Unknown action' });
      }
    } catch (e) {
      sendResponse({ error: e.message });
    }
  })();
  return true; // keep channel open for async response
});
