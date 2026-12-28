#!/usr/bin/env node
// taxme-mcp — MCP server for the Canton of Bern tax portal TaxMe / BE-Login.
//
// BE-Login has no public API; login goes through SwissID/AGOV. This server
// drives the portal with Playwright: a persistent profile keeps the session,
// and `taxme_login` opens a visible window for the interactive login.
//
// Read helpers expose the account statement and the list of returns. Edit
// helpers navigate and FILL a return: open it, walk the menu sections, read
// the fields on a page, set values (text / radio / checkbox), click buttons
// (Neuen Eintrag erfassen, Speichern, Nächste Seite …) and read the results.
// Filling the JSF form has quirks. A radio is set through its label, or failing
// that with a dispatched change event, because the input itself is hidden and
// the widget only commits on `change` — and then read back, because a group the
// server re-renders can come back unanswered. The edit view opens in its own
// tab. The amount fields take whole francs only: a value they alter is read
// back and reported as a warning rather than quietly accepted. A field the
// portal has switched off is refused, because the browser never submits a
// disabled input however set it looks afterwards.
//
// SAFETY: this server fills DRAFTS. The final submission (Abschluss →
// einreichen) is only done by `taxme_submit_return`, which requires an
// explicit confirm:true. Nothing is submitted otherwise.
//
// SESSION CACHING: the AGOV/SwissID session is kept alive across server
// restarts. A persistent Chromium profile keeps the trusted-device state (so
// AGOV does not re-prompt 2FA), and — because a persistent profile drops
// session cookies when the browser closes — every successful call also mirrors
// the full session (incl. session cookies) to `state.json` via
// `storageState()`. On startup we re-seed the fresh context from that file, so
// once you run `taxme_login` the session survives restarts until it genuinely
// expires. See `seedFromState` / `saveState` below.
//
// Env:
//   TAXME_PROFILE   browser profile dir  (default: ~/.taxme-mcp/profile;
//                   empty = a throwaway profile, nothing is kept)
//   TAXME_STATE     storageState json    (default: ~/.taxme-mcp/state.json;
//                   empty = do not cache the session at all)
//   TAXME_BROWSER   chrome | chrome-canary | edge | brave | chromium | abs. path
//                   (default: prefer an installed signed browser — see below)
//   TAXME_CHROMIUM  legacy alias for TAXME_BROWSER
//   TAXME_BASE_URL  portal base URL (default: the real BE-Login) — this exists so
//                   the test suite can point the automation at a local fixture
//                   instead of the live portal of a real taxpayer.

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'playwright';
import { existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

// Name and version come from package.json, never from a second copy here:
// `npm version` only bumps package.json, so a hardcoded string silently
// advertises a stale version to every client.
const PKG = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// An environment variable that is SET, even to the empty string, is the answer.
// Falling back to the default on an empty value makes it impossible to say "no
// session cache" or "no browser preference", and it lets a caller that tried to
// isolate itself — a test above all — silently pick up the real profile, and
// with it the real taxpayer's logged-in session.
const envOr = (name, fallback) => (process.env[name] !== undefined ? process.env[name] : fallback);

// TaxMe answers a click by rebuilding the page around it and says nothing when
// it is finished, so the automation pauses wherever the DOM is known to be
// replaced underneath it. Twelve of those pauses come to fifty seconds of doing
// nothing per pass — earned by the portal, and not by the DOM fixture the tests
// drive, which has already answered by the time the first one starts. Waiting
// for it anyway was most of what a test run cost, and a suite too slow to run
// twice is one that gets run once. So the pauses take a scale, and only the
// pauses: no timeout is derived from it, so a run at a tenth still proves what
// a real one does about how long the automation waits before it gives up. It
// only ever shortens — anything outside (0, 1] is a typo rather than a way to
// make the portal slower, and a typo gets the default.
const WAIT_SCALE = (() => {
  const n = Number(envOr('TAXME_WAIT_SCALE', '1'));
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 1;
})();
// Not zero at the bottom: a pause of nothing is a yield that lets the next line
// run in the same frame as the click, which is the one thing these may not be.
const pause = (p, ms) => p.waitForTimeout(Math.max(25, Math.round(ms * WAIT_SCALE)));

const PROFILE = envOr('TAXME_PROFILE', join(homedir(), '.taxme-mcp', 'profile'));
const STATE = envOr('TAXME_STATE', join(homedir(), '.taxme-mcp', 'state.json'));
const BASE = envOr('TAXME_BASE_URL', 'https://www.belogin.directories.be.ch').replace(/\/+$/, '');
if (!BASE) throw new Error('TAXME_BASE_URL is set but empty — refusing to guess a portal URL');
// Throws here, at startup, rather than turning into a confusing failure inside
// the first tool call. Also the host the post-login redirect must land on.
const HOST = new URL(BASE).host;
const CASES = `${BASE}/taxme-npo/facelets/caseSelection.jsf`;
const KONTOAUSZUG = `${BASE}/taxme-bezug/gui/kontoauszug/forderungen`;

// Prefer an installed, signed browser. BE-Login authenticates through
// SwissID/AGOV, and only a signed system browser can reach the macOS platform
// authenticator: Playwright's bundled Chromium reports
// isUserVerifyingPlatformAuthenticatorAvailable() === false, so a passkey is
// never offered and the login falls back to password plus SMS. With Chrome the
// same login is one Touch ID confirmation. Override with TAXME_BROWSER
// (chrome | chrome-canary | edge | brave | chromium | absolute path).
const BROWSERS = {
  chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'chrome-canary': '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  edge: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  brave: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
};

function findChromium() {
  const want = envOr('TAXME_BROWSER', process.env.TAXME_CHROMIUM || '');
  if (want && want !== 'chromium') {
    const path = BROWSERS[want] || want;
    // Name the variable the value actually came from, so the fix is obvious.
    const from = process.env.TAXME_BROWSER !== undefined ? 'TAXME_BROWSER' : 'TAXME_CHROMIUM';
    if (!existsSync(path)) throw new Error(`${from}="${want}" not found (looked at ${path})`);
    return path;
  }
  if (!want) {
    for (const key of ['chrome', 'chrome-canary', 'edge', 'brave']) {
      if (existsSync(BROWSERS[key])) return BROWSERS[key];
    }
  }
  try { const p = chromium.executablePath(); if (p && existsSync(p)) return p; } catch { /* scan */ }
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (existsSync(cache)) {
    for (const d of readdirSync(cache).filter(n => n.startsWith('chromium-')).sort().reverse()) {
      for (const rel of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) {
        const p = join(cache, d, rel);
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined;
}

// Re-seed a fresh context from the cached storageState. A persistent Chromium
// profile drops non-persistent session cookies when it closes, so on startup we
// inject the cookies we saved after the last successful call — restoring the
// AGOV/SwissID session without a fresh login. Best-effort: a missing or corrupt
// state file just means we start logged-out and `taxme_login` is needed.
async function seedFromState(c) {
  if (!STATE || !existsSync(STATE)) return;
  try {
    const saved = JSON.parse(readFileSync(STATE, 'utf8'));
    if (Array.isArray(saved.cookies) && saved.cookies.length) {
      await c.addCookies(saved.cookies).catch(() => {});
    }
    // storageState() saves origins too, and this threw them away — so any
    // authentication state the portal keeps in localStorage was lost on a
    // restart while the comment above promised the full session came back.
    for (const o of saved.origins || []) {
      if (!o?.origin || !Array.isArray(o.localStorage) || !o.localStorage.length) continue;
      const page = await c.newPage().catch(() => null);
      if (!page) continue;
      try {
        await page.goto(o.origin, { waitUntil: 'domcontentloaded', timeout: 15000 });
        await page.evaluate(entries => {
          for (const { name, value } of entries) {
            try { localStorage.setItem(name, value); } catch { /* quota or a blocked origin */ }
          }
        }, o.localStorage);
      } catch { /* an origin we cannot reach is one we cannot seed */ }
      await page.close().catch(() => {});
    }
  } catch { /* ignore unreadable/corrupt state.json */ }
}

// Mirror the live session (incl. session cookies + origins) to state.json so it
// survives a server restart. Called after login and after every successful,
// authenticated call. Best-effort — never throws into a tool result.
// Returns what actually happened, so a caller can stop promising persistence
// it did not get: 'saved', 'disabled' (TAXME_STATE is empty by choice), or
// 'failed'. It still never throws into a tool result.
async function saveState(c = ctx) {
  try {
    if (!STATE) return 'disabled';
    if (!c) return 'failed';
    // A session cookie is password-equivalent: whoever reads this file is
    // logged in as the taxpayer. It was written with the process umask, which
    // on a normal machine means every local user could read it.
    mkdirSync(dirname(STATE), { recursive: true, mode: 0o700 });
    chmodSync(dirname(STATE), 0o700);
    await c.storageState({ path: STATE });
    chmodSync(STATE, 0o600);
    return 'saved';
  } catch { return 'failed'; }
}

let ctx = null, headed = false;
let shotDir = null;   // private, 0700, made on first use
async function browser(wantHeaded = false) {
  if (ctx && (headed || !wantHeaded)) return ctx;
  if (ctx) { await ctx.close().catch(() => {}); ctx = null; }
  // An empty TAXME_PROFILE means "no persistent profile": Playwright then uses a
  // throwaway directory, so nothing of the session is left on disk.
  // The profile holds the trusted-device state and the live session in
  // Chromium's own store — the same material as state.json, and it was created
  // with the process umask.
  if (PROFILE) {
    mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
    try { chmodSync(PROFILE, 0o700); } catch { /* not ours to tighten */ }
  }
  const launch = () => chromium.launchPersistentContext(PROFILE, {
    headless: !wantHeaded, executablePath: findChromium(),
    locale: 'de-CH', viewport: { width: 1400, height: 1000 },
  });
  try {
    ctx = await launch();
  } catch (e) {
    // A browser killed rather than closed leaves SingletonLock behind and Chrome
    // then refuses to start at all, so every later call fails the same way.
    if (!PROFILE || !/ProcessSingleton|SingletonLock/.test(e.message || '')) throw e;
    for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try { rmSync(join(PROFILE, f), { force: true }); } catch { /* nothing to clear */ }
    }
    ctx = await launch();
  }
  // A browser that goes away takes its context with it: a crash, somebody
  // quitting it, or the login window being closed, which every later tool
  // goes on using. `ctx` kept pointing at the dead context, so every tool
  // answered "Target page, context or browser has been closed" until the
  // server itself was restarted, and nothing in that message said so.
  // Forgotten when it closes, the next call starts a browser again and seeds
  // it from the saved session. Only if it is still the current one: the
  // switch to a visible window above closes the old context itself.
  const mine = ctx;
  mine.on('close', () => { if (ctx === mine) { ctx = null; headed = false; editPage = null; } });
  headed = wantHeaded;
  await seedFromState(mine);
  return mine;
}

// The "work page": the TaxMe edit tab if open, else the main BE-Login page.
// The tab taxme_open_return last landed on. Picking "the first edit tab" instead
// meant that opening a second return left every later tool on the first one:
// values read from, and written into, a different tax year than the one the
// caller had just opened — reported as success either way.
let editPage = null;

async function page() {
  const c = await browser(headed);
  if (editPage && !editPage.isClosed()) return editPage;
  const pages = c.pages();
  const edit = pages.find(p => p.url().includes('/tmo') && p.url().includes('edit.jsf'));
  return edit || pages[pages.length - 1] || await c.newPage();
}

// A tab for the reading tools, which navigate away from wherever they are.
// They used to be handed the edit tab, so checking the session or the account
// statement in the middle of filling a return navigated that tab off the form
// — unsaved values and all — and every later edit tool then worked on the case
// list. The open return is left alone.
async function readingPage() {
  const c = await browser(headed);
  if (!editPage || editPage.isClosed()) return page();
  const other = c.pages().find(p => p !== editPage && !p.isClosed());
  return other || c.newPage();
}

// A URL that belongs to the identity provider rather than to the portal. Used
// by `ensure` to spot an expired session, and by `taxme_open_return` to say why
// the edit view it clicked on never appeared.
const looksLikeLogin = u =>
  u.includes('swissid.ch') || u.includes('agov') || u.includes('/Portal/Error') || /\/login|anmeld/i.test(u);

// Which tax year an open edit view says it is. The breadcrumb was the only
// place this was read from, and a breadcrumb only carries the year on a page
// that prints a "TaxMe 2025 >" line: a half-finished return comes back up
// where it was left, and the Abschluss page has no such line, so on exactly
// that page the check was skipped and the year the caller had asked for was
// echoed back as though the page had confirmed it. The title says it too, and
// so does the heading of every other page.
//
// This said it was "asked only of a page that shows the return's own menu",
// which is not what the caller does: it asks whenever there is a menu OR a
// "TaxMe 2025 >" breadcrumb, so a page with a breadcrumb and no readable menu
// gets this far. The comment is written down here because the case list names
// every year there is, and taking that for an open return is the mistake the
// menu check exists to catch — the case list carries no such breadcrumb, so
// nothing is broken today, but the guard is the weaker of the two claims and
// this is the one place anybody would look to find out which.
async function shownYear(p, breadcrumb) {
  const crumb = /TaxMe\s+(\d{4})/.exec(breadcrumb || '');
  if (crumb) return crumb[1];
  const text = await p.evaluate(() => `${document.title}\n${document.body.innerText}`).catch(() => '');
  const m = /TaxMe\s+(\d{4})/.exec(text);
  return m ? m[1] : null;
}

async function ensure(p, url, timeout = 30000) {
  const res = await p.goto(url, { waitUntil: 'domcontentloaded', timeout });
  await pause(p, 2500);
  // A 404 or a maintenance page is not a session. Only the login heuristics
  // below used to decide, so any page that merely did not look like a login
  // form was reported as authenticated — and the cached state refreshed on the
  // strength of it.
  const code = res?.status?.() ?? 200;
  if (code >= 400) return 'unreachable';
  const u = p.url();
  if (looksLikeLogin(u)) return 'login_required';
  const body = await p.innerText('body').catch(() => '');
  if (/Angemeldet als:\s*(Benutzer|\n|$)/.test(body)) return 'login_required';
  // And a page that names nobody is no session either. The BE-Login sign-in
  // page is served on the portal's own address with 200, carries no IdP host in
  // its URL and no "Angemeldet als" at all, so the two checks above let it
  // through: on 2026-12-28 taxme_status said ok over that very page. Every
  // portal page of a live session names its user in the header. A page that
  // names nobody and asks to sign in is the sign-in page; one that names
  // nobody and asks for nothing (a maintenance page) is left to the reader,
  // which says the page is not what it expected rather than "log in again".
  if (!/Angemeldet als:[^\S\n]*\S/.test(body) && /anmeld|login|swissid|agov/i.test(body)) return 'login_required';
  await saveState();   // confirmed live session — refresh the cached state
  return 'ok';
}

// ---- read helpers ----
async function readAccountStatement(p) {
  const st = await ensure(p, KONTOAUSZUG);
  // Only a session problem is a session problem: "unreachable" told the caller
  // to log in again when the portal had answered 404.
  if (st !== 'ok') return { status: st };
  await pause(p, 2500);
  const text = await p.innerText('body');
  // A year heading stands alone on its line. Any "20xx" anywhere in the text
  // used to start a new block, and a Kontoauszug is full of dates — the 2024
  // assessment falls due on 30.09.2025 — so a due date closed the year it was
  // printed under and opened another one, and the amounts below it were
  // reported against the year of that date. The statement then said 2025 was
  // settled while the page showed over a thousand francs still open.
  const blocks = new Map();
  let current = null;
  for (const line of text.split('\n')) {
    const t = line.trim();
    const head = /^(?:Steuerjahr|Jahr)?\s*(20\d{2})\s*:?$/.exec(t);
    if (head) { current = head[1]; if (!blocks.has(current)) blocks.set(current, []); continue; }
    // "Aktuelle Jahre" is a summary of its own and belongs to no tax year.
    if (/^Aktuelle Jahre/.test(t)) { current = null; continue; }
    if (current) blocks.get(current).push(line);
  }
  const years = {};
  for (const [year, lines] of blocks) {
    const block = lines.join('\n');
    const grab = label => { const r = new RegExp(label + "\\s+([0-9'’.]+)").exec(block); return r ? r[1].replace(/[’']/g, "'") : null; };
    const kg = grab('Kantons- und Gemeindesteuern'), bund = grab('Direkte Bundessteuer');
    if (kg !== null || bund !== null) years[year] = { kantons_gemeinde: kg, bund, gemeindeabgaben: grab('Gemeindeabgaben') };
  }
  // An empty result reads as "nothing outstanding", which is an answer, not a
  // parse failure. If the page carries the amounts but no heading we could tie
  // them to, say so rather than reporting a clean slate the page never showed.
  if (!Object.keys(years).length) {
    if (/Kantons- und Gemeindesteuern|Direkte Bundessteuer/.test(text)) {
      return { status: 'unparsable', error: 'Der Kontoauszug zeigt Beträge, aber keine Jahresüberschrift, der sie sich zuordnen lassen — bitte im Portal nachsehen.' };
    }
    // And the wider half of the same mistake. Nothing above proves the page we
    // parsed is a Kontoauszug: `ensure` only rules out a redirect to the login
    // and an HTTP error, so any 200 the portal serves under this link — a
    // maintenance notice, an error page, a redesign — parses to zero years and
    // came back as status ok with no open amounts. That is a clean slate read
    // off a page which was never asked the question, and it is wrong in the
    // direction that costs money. An empty answer needs the statement's own
    // furniture to stand on.
    if (!/Kontoauszug|Forderung|Offene Beträge/i.test(text)) {
      return {
        status: 'unparsable',
        error: 'Die Seite hinter dem Kontoauszug-Link sieht nicht nach einem Kontoauszug aus — ob etwas offen ist, lässt sich daraus nicht sagen; bitte im Portal nachsehen.',
        page: text.replace(/\s+/g, ' ').trim().slice(0, 200),
      };
    }
  }
  return { status: 'ok', open_amounts_chf: years };
}

async function listReturns(p) {
  const st = await ensure(p, CASES);
  // Only a session problem is a session problem: "unreachable" told the caller
  // to log in again when the portal had answered 404.
  if (st !== 'ok') return { status: st };
  await pause(p, 4000);
  const rows = await p.evaluate(() => {
    const out = [];
    for (const tr of document.querySelectorAll('table tr')) {
      const cells = [...tr.querySelectorAll('td, th')].map(c => c.innerText.replace(/\s+/g, ' ').trim());
      // A data row, not a header: "Steuererklärung / Status" as a header used to
      // become a return with the status "Status". A year is what makes it real.
      if (tr.querySelector('th')) continue;
      if (cells.length >= 2 && /\b20\d{2}\b/.test(cells[0])) {
        // What can be done with the case from this row (print, receipt, view):
        // the labels taxme_download needs, read off the row itself.
        const actions = [...tr.querySelectorAll('a, button, input[type=submit], input[type=button], input[type=image]')]
          .map(e => (e.innerText || e.value || e.title || e.alt || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        out.push({ fall: cells[0], status: cells[1], ...(actions.length > 1 ? { actions } : {}) });
      }
    }
    return out;
  });
  // An empty list is an answer, and it reads as "there is nothing to file" — the
  // same shape the Kontoauszug was fixed for, on the tool that is called first
  // and whose answer decides whether anybody looks any further. Nothing above
  // proves the page we parsed is the case list: `ensure` rules out a redirect to
  // the login and an HTTP error, so any 200 the portal serves under this link —
  // a maintenance notice, an error page, a redesign — produced no rows and came
  // back as status ok with no returns at all. A missed deadline is the cost of
  // that one, and the taxpayer never sees the page it was read off.
  if (!rows.length) {
    const body = await p.innerText('body').catch(() => '');
    // The narrower half first, because the page can settle which it is: a list
    // that names returns none of which parsed into a row is a layout we did not
    // understand, not an empty list.
    if (/Steuererklärung\s+20\d{2}|Steuerperiode\s+20\d{2}/.test(body)) {
      return {
        status: 'unparsable',
        error: 'Die Fallübersicht führt Steuererklärungen, aber keine liess sich als Zeile mit Jahr und Status lesen — bitte im Portal nachsehen.',
      };
    }
    if (!/Fallübersicht|Steuererklärung|Steuerperiode|Veranlagung/i.test(body)) {
      return {
        status: 'unparsable',
        error: 'Die Seite hinter der Fallübersicht sieht nicht nach einer Fallübersicht aus — ob es Steuererklärungen gibt, lässt sich daraus nicht sagen; bitte im Portal nachsehen.',
        page: body.replace(/\s+/g, ' ').trim().slice(0, 200),
      };
    }
  }
  return { status: 'ok', returns: rows };
}

// The three words this portal prints directly beneath a menu entry to say what
// state that form is in. They are what makes a line of the page text a menu
// entry rather than page content: readMenu pairs them up, and taxme_results
// uses them to tell the "Ergebnisse" in the left menu — which is on every page
// of the return — from the "Ergebnisse" that heads the calculation. Kept in one
// place because the two would otherwise drift apart.
const MENU_STATUS = '^(?:Formular in Bearbeitung|Abgeschlossenes Formular|Ausgeschaltet aufgrund Ihrer Eingaben)$';

// Left menu of the edit view: section name -> status
async function readMenu(p) {
  return p.evaluate(src => {
    const status = new RegExp(src);
    const items = [];
    const body = document.body.innerText.split('\n').map(s => s.trim()).filter(Boolean);
    for (let i = 0; i < body.length - 1; i++) {
      if (status.test(body[i + 1])) items.push({ section: body[i], status: body[i + 1] });
    }
    return items;
  }, MENU_STATUS);
}

// Does this line of the page text come from something that HEADS what follows
// it? A line the word "Ergebnisse" begins is not yet a heading: German writes
// the same refusal either way round, and "Ergebnisse lassen sich erst berechnen,
// wenn die Fehler im Formular korrigiert sind" puts it in front of a sentence.
// Word order is the portal's phrasing and says nothing about which page is
// open. The DOM says which is which — a heading tag, a legend, a caption, a th,
// an element carrying role=heading, or one of the title/header/heading/caption
// classes a JSF panel writes its own name into — and a refusal banner is none of
// them. Compared on collapsed whitespace, because a line of innerText joins
// table cells with tabs where the element's own text does not.
async function headsSomething(p, line) {
  const want = String(line).replace(/\s+/g, ' ').trim();
  if (!want) return false;
  return p.evaluate(w => {
    const tags = 'h1,h2,h3,h4,h5,h6,legend,caption,th,summary,[role=heading]';
    for (const e of document.querySelectorAll('*')) {
      const cls = typeof e.className === 'string' ? e.className : '';
      // Substring, not a word, because these class names are written every way
      // a framework can think of — ui-panel-title, panelHeader, sectionHeading.
      // A false yes here only leaves the answer where it already was; a false no
      // refuses a calculation that is really on the page.
      if (!/title|header|heading|caption/i.test(cls + ' ' + (e.id || '')) && !e.matches(tags)) continue;
      if ((e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim() === w) return true;
    }
    return false;
  }, want);
}

// Interactive fields on the current page. `limit` keeps a tool result readable;
// resolution passes none, because a form with more than sixty boxes is exactly
// the kind where the field you want is the sixty-first — and it used to be
// unreachable even when addressed by its exact id.
async function readFields(p, limit = 60) {
  const all = await p.evaluate(() => {
    const fields = [];
    for (const e of document.querySelectorAll('input:not([type=hidden]), select, textarea')) {
      if (!e.offsetParent && e.type !== 'radio' && e.type !== 'checkbox') continue;
      const row = e.closest('tr') || e.closest('.form-group') || e.parentElement;
      let label = '';
      if (e.labels && e.labels[0]) label = e.labels[0].innerText;
      const ctxTxt = row ? row.innerText.replace(/\s+/g, ' ').trim().slice(0, 90) : '';
      // A tool result goes straight into the model's context. On the AGOV login
      // page one of these inputs is the account password, and reporting its
      // value put the credential there for the sake of describing a form whose
      // shape is the only thing anyone needs.
      const masked = e.type === 'password' && e.value ? '(hidden)' : e.value;
      fields.push({
        id: e.id, tag: e.tagName.toLowerCase(), type: e.type || '',
        // The name of a radio is the question it answers — the browser groups
        // the buttons by it and by nothing else. Reported, because on a joint
        // return the same question is put to both spouses in one table row and
        // the ids alone do not say which button belongs with which.
        ...(e.type === 'radio' && e.name ? { name: e.name } : {}),
        value: (e.type === 'radio' || e.type === 'checkbox') ? (e.checked ? 'checked' : 'unchecked') + ':' + e.value : masked,
        label: (label || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        context: ctxTxt,
        // A field the portal has switched off — a whole section can be
        // "Ausgeschaltet aufgrund Ihrer Eingaben" — takes no value at all, and
        // saying so here is what lets the fill refuse it instead of pretending.
        ...(e.disabled || e.readOnly ? { locked: e.disabled ? 'disabled' : 'readonly' } : {}),
      });
    }
    return fields;
  });
  return limit === null ? all : all.slice(0, limit);
}

// A field list for a tool result: cut to a readable length, and SAYING SO.
// taxme_get_fields learned to report the cut, but the three tools that hand the
// page back after acting on it — goto_section, fill, click — kept slicing in
// silence, and they are the ones a caller reads to check what just happened. A
// Wertschriftenverzeichnis holds well over sixty boxes, so sixty of them came
// back looking like the whole form, and `fields_after` did not contain the very
// box the fill had just written to: a successful fill that reads like one that
// never landed. The cut says how much is missing and where to get it.
async function fieldList(p, key = 'fields', limit = 60) {
  const all = await readFields(p, null);
  return {
    [key]: all.slice(0, limit),
    ...(all.length > limit
      ? { truncated: all.length - limit, total: all.length, hint: 'pass limit to taxme_get_fields to see more; taxme_fill resolves against all of them regardless' }
      : {}),
  };
}

// Where we are, with nothing that could be replayed. An AGOV/OIDC step carries
// the authorisation code, the state and a session id in its query string, and a
// JSF portal is fond of ;jsessionid= in the path. A snapshot goes straight into
// the model's context, so it gets the shape of the location and nothing more.
function safeUrl(u) {
  try {
    const x = new URL(u);
    // An opaque URL has no origin: new URL('about:blank').origin is the string
    // "null" and its pathname is "blank", so concatenating them reported the
    // browser as sitting at "nullblank". These carry nothing to redact.
    if (x.origin === 'null' || x.origin === '') return `${x.protocol}${x.pathname}`;
    return `${x.origin}${x.pathname.replace(/;jsessionid=[^/;?]*/i, ';jsessionid=…')}${x.search ? '?…' : ''}`;
  } catch { return '(unparsable url)'; }
}

// What an error says, as far as it may go into an answer: its first line, with
// an address in it cut the way safeUrl cuts one. Below that line Playwright
// writes what the browser went through. A wait lists every address the window
// was on, and a login window that is closed half way is an ordinary end of a
// wait: the answer then carried the code, the state and the session id of each
// step, which is what safeUrl keeps out of a snapshot. A click that does not go
// through quotes the element it found, its link included, and a name that fits
// two elements quotes both. So it is one line that passes and not a list of
// things that are cut, because the next shape of message is not on such a list.
//
// Two things below it are worth telling. A browser that does not start says why
// itself, a missing display for instance: there is no page yet to quote from,
// so that is told up to the library's own log. And why an element could not be
// used is something a caller can act on: it is looked for in the library's
// fixed words, so nothing of the page comes along with it.
const WHY = /element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport|inert)|intercepts pointer events|option being selected is not enabled|did not find some options/g;
function said(e) {
  const text = String(e?.message || e).trim();
  const [words] = text.split(/^browserType\./.test(text) ? /\r?\nCall log:/ : /\r?\n/);
  const why = text.slice(words.length).match(WHY)?.at(-1);
  return words.replace(/https?:\/\/[^\s"'<>]+/g, u => safeUrl(u)) + (why ? ` (${why})` : '');
}

async function snapshot(p, wantShot) {
  const crumb = await p.evaluate(() => {
    // Only content elements: `*` also matches <html>, which has two children
    // and contains every string on the page, so the fallback used to return the
    // whole document as a "breadcrumb".
    const el = [...document.querySelectorAll('div, span, p, td, li, h1, h2, h3')]
      .find(n => /Sie befinden sich derzeit/.test(n.textContent || '') && n.children.length < 3);
    const m = document.body.innerText.match(/TaxMe \d{4} >[^\n]*/);
    return m ? m[0] : (el ? el.textContent.replace(/\s+/g, ' ').trim().slice(0, 200) : '');
  });
  const out = { url: safeUrl(p.url()), breadcrumb: crumb };
  if (wantShot) {
    // A screenshot of a tax return is as sensitive as the return. It used to go
    // into the shared temp directory under a name made of a millisecond stamp:
    // two servers a millisecond apart overwrite each other, and everyone on the
    // machine can read the result. A private directory, made once, 0700.
    shotDir ??= mkdtempSync(join(tmpdir(), 'taxme-shots-'));
    const path = join(shotDir, `shot-${randomUUID()}.png`);
    // The path used to be reported whether or not anything was written, so a
    // caller was told a screenshot of the submission existed when none did.
    try {
      await p.screenshot({ path });
      chmodSync(path, 0o600);
      out.screenshot = path;
    } catch (e) {
      out.screenshot_error = e.message.split('\n')[0].slice(0, 120);
    }
  }
  return out;
}

// The answer every tool owes when the page it is standing on carries no menu.
// The menu is on every page of a return and on no other page — several
// findings here rest on that — so no menu means we are not on the return at
// all: the session died, the tab was navigated away, nothing was ever opened.
// taxme_menu was taught to say so and the four other places that read a menu
// were not, each of them then dressing the same page up as a smaller problem
// than it is: "this return has no such section", or worse, that section's
// fields. One sentence, in one place, because they are all one situation.
const noReturnHere = async (p, extra = '') => ({
  error: `Auf dieser Seite steht kein Menü einer Steuererklärung — es ist keine offen (bitte taxme_open_return), oder die Sitzung ist abgelaufen${extra}.`,
  ...(await snapshot(p)),
});

// Did a click aimed at a menu entry land somewhere else? Asking whether the
// breadcrumb CONTAINS the name that was clicked is the substring test this file
// has been bitten by twice, and the menu of this portal is full of names that
// nest: "Wertschriften" is a prefix of "Wertschriftenverzeichnis" — the pair
// `byText` needed `rxExact` for. So a refused click that left the browser on
// Wertschriftenverzeichnis answered "yes, the breadcrumb says Wertschriften",
// and that page's seventy boxes came back under the name of the section that
// was never opened.
//
// The evidence is which entry the breadcrumb NAMES, so that is what is read. A
// breadcrumb is a PATH and the page it describes is the end of it, so it is
// read as a path: split into its steps, and the last step that names any entry
// of this menu is where we are.
//
// Taking the longest match anywhere in the line was the first attempt at that,
// and it reads a path as a bag of words: on "TaxMe 2025 >
// Wertschriftenverzeichnis > Einkünfte" — a portal naming the section you came
// through as well as the one you are on — the longest entry is the ancestor, so
// an Einkünfte that had opened perfectly well was reported as "the portal is
// still showing another page" and the navigation that worked was refused. By
// this rule's own reckoning below, that is the worse failure of the two.
//
// Taking the LAST match anywhere in the line was the second, and it still reads
// the line rather than the path — which the fixture's one nesting pair could
// not show, because German nests section names both ways round and only one of
// them was there. "Wertschriften" sits at the FRONT of
// "Wertschriftenverzeichnis", and a qualifier sits in front of its noun:
// "Einkünfte" is the END of "Übrige Einkünfte". On the breadcrumb of the latter
// the last match is the shorter, nested name, so both halves of this check
// inverted at once. A click on "Übrige Einkünfte" that the portal had opened
// was refused as "it is showing another page", and a click on "Einkünfte" that
// the portal had REFUSED — leaving the browser on Übrige Einkünfte — was waved
// through, and that page's boxes came back under the name of the section nobody
// had reached. Within one step the longest entry is the right reading whichever
// end the nesting is at, because a step holds one name and a longer name that
// fits contains every shorter one inside it.
//
// A breadcrumb that names no entry of this menu settles nothing, and nothing is
// claimed from it. Nor does one that names an entry the clicked label BEGINS
// WITH — a shortened form of the very name we clicked: a breadcrumb is free to
// shorten a label and this portal's short forms are menu entries in their own
// right, so that reading is ambiguous, and an earlier version refused exactly
// the case its own commit message promised it allowed.
//
// Every other entry is a different page and is a refusal, whatever its length:
// a longer one because no breadcrumb lengthens a label, and an unrelated one —
// "Einkünfte" after a click on "Wertschriftenverzeichnis" — because the portal
// refusing to leave the page you were on is the whole reason this exists, and
// that page's name is usually the shorter of the two. The rule is prefix, not
// length; saying length would wave through the refusal it was written to catch.
function landedOn(crumb, menu) {
  // The portal writes ">" between the steps; the two typographic arrows cost
  // nothing here and a breadcrumb built from one of them would otherwise be a
  // single long step, which is the reading being replaced.
  const steps = String(crumb || '').toLowerCase().split(/[>›»]/);
  let landed = '';
  for (let k = steps.length - 1; k >= 0 && !landed; k--) {
    for (const m of menu) {
      const s = (m.section || '').toLowerCase();
      if (!s || !steps[k].includes(s)) continue;
      if (s.length > landed.length) landed = s;
    }
  }
  return landed;
}

function wentElsewhere(crumb, menu, wanted) {
  const landed = landedOn(crumb, menu);
  const want = String(wanted).toLowerCase();
  return landed && landed !== want && !want.startsWith(landed) ? landed : '';
}

// The same reading asked the other way round: does the breadcrumb SAY we are on
// the entry that was clicked? "It does not contradict us" and "it says so" are
// two different answers and this file had only ever needed the first, because
// the only question was whether to refuse. A breadcrumb naming no entry of this
// menu gives neither, and a tool that reads a number off the page needs to know
// that it is standing on nothing.
function crumbNames(crumb, menu, wanted) {
  const landed = landedOn(crumb, menu);
  const want = String(wanted).toLowerCase();
  return !!landed && (landed === want || want.startsWith(landed));
}

// Set a single radio/checkbox to a WANTED state (label click, else JS click +
// change). The wanted state used to be assumed: the fallback ended with
// `checked = true` unconditionally, so unchecking a box clicked it off and then
// forced it back on — and reported success. On a tax return that is an answer
// inverted, which is worse than any error.
async function setChoice(p, id, want = true) {
  const lbl = p.locator(`label[for="${id}"]`);
  if (await lbl.count() && await lbl.first().isVisible().catch(() => false)) {
    await lbl.first().click();
    // A label click toggles; if the widget did not land where it was asked to,
    // fall through to setting it outright rather than trusting the click.
    const now = await p.evaluate(i => document.getElementById(i)?.checked, id);
    if (now === want) return;
  }
  await p.evaluate(({ i, want }) => {
    const r = document.getElementById(i);
    if (!r) return;
    if (r.checked !== want) r.click();
    r.checked = want;
    r.dispatchEvent(new Event('change', { bubbles: true }));
  }, { i: id, want });
}

// What a caller may say to tick or clear a checkbox. Only `true`, "true",
// "checked" and 1 used to mean ticked and everything else — including "ja",
// "yes" and "1" — quietly meant cleared, which was then read back and reported
// as the state that had been asked for. taxme_get_fields shows such a box as
// "unchecked:ja", so "ja" is the obvious thing for a caller to send back, and
// it answered the opposite question: on a tax return, church tax liability
// recorded as "no" while the reply said the box was set as requested. A word
// neither list knows is now refused, as it already was for a radio.
const CHECKBOX_ON = ['true', 'checked', 'ja', 'yes', 'on', 'x', '1'];
const CHECKBOX_OFF = ['false', 'unchecked', 'nein', 'no', 'off', '0', ''];
function wantChecked(value) {
  if (typeof value === 'boolean') return value;
  const v = String(value).trim().toLowerCase();
  if (CHECKBOX_ON.includes(v)) return true;
  if (CHECKBOX_OFF.includes(v)) return false;
  return null;
}

// Which radio buttons make up ONE question. The browser answers that with the
// name attribute and with nothing else, but this used to go by "the radios
// sharing this table row" — and a joint return puts the same question to both
// spouses side by side in a single row. So the two groups were run together,
// and picking the wanted option out of that combined list answered for
// whichever spouse came first in the DOM, even when the caller had addressed
// the other one by its exact id. The row is only the fallback for a widget
// that carries no name at all.
const sameRadioGroup = (a, b) => (a.name || b.name ? a.name === b.name : a.context === b.context);

// Resolve a target (exact id, then exact label, then a substring) to one field.
// A substring that matches several fields used to take the first quietly, which
// on a tax form means filling a number into whichever box happened to come
// first in the DOM. Ambiguity is now an error that names the candidates.
async function resolveField(p, target) {
  const fields = await readFields(p, null);
  const want = String(target).toLowerCase();
  const exactId = fields.find(x => x.id === target);
  if (exactId) return exactId;
  const exactLabel = fields.filter(x => (x.label || '').toLowerCase() === want);
  if (exactLabel.length === 1) return exactLabel[0];
  // Only things a caller could address and would want to fill: a submit button
  // has no id and its row context happens to contain every label on the page.
  const usable = fields.filter(x => x.id && !/^(submit|button|reset|image|file)$/.test(x.type));
  // A label match beats a context match — the context is the whole row, so it
  // matches a neighbouring field just as readily as the intended one.
  const byLabel = usable.filter(x => (x.label || '').toLowerCase().includes(want));
  const loose = byLabel.length ? byLabel : usable.filter(x => (x.context || '').toLowerCase().includes(want));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) {
    // A radio group is many inputs and one question. Matching all of its
    // members is not ambiguity — fillOne picks the member by value below.
    // Two groups in one row are two questions, and that is ambiguity.
    if (loose.every(x => x.type === 'radio' && sameRadioGroup(x, loose[0]))) return loose[0];
    const e = new Error(`"${target}" passt auf ${loose.length} Felder — bitte eine id angeben: ${loose.map(x => x.id).slice(0, 8).join(', ')}`);
    e.ambiguous = true;
    throw e;
  }
  return undefined;
}

// A locked field cannot be answered, and the difference matters: the widgets
// that carry a <label> merely made Playwright retry the click for thirty
// seconds before giving up, but the label-less JSF widgets went down the
// JavaScript fallback, which set `checked` outright, dispatched the change and
// reported the box as ticked. The browser never submits a disabled input, so
// the portal never heard the answer that had just been reported as given.
const lockedResult = (target, f) => ({
  target, ok: false, locked: f.locked,
  error: `Feld "${f.id}" ist ${f.locked === 'readonly' ? 'schreibgeschützt' : 'deaktiviert'} — das Portal nimmt hier keinen Wert entgegen`,
});

async function fillOne(p, target, value) {
  const f = await resolveField(p, target);
  if (!f) return { target, ok: false, error: 'Feld nicht gefunden' };
  if (f.locked) return lockedResult(target, f);
  if (f.type === 'radio') {
    // value can be the radio value or a label; find the matching radio in the group
    const all = await readFields(p, null);
    const group = all.filter(x => x.type === 'radio' && sameRadioGroup(x, f));
    // No fallback to the resolved field: an unknown value used to select
    // whichever radio the lookup happened to land on and call it a success.
    //
    // And a label the widget does not have is no label to match against. The
    // JSF radios here carry no <label for> — that is the whole reason setChoice
    // has a fallback — so readFields reports label:"" for every one of them,
    // and an empty value then matched the first button of the group and set it:
    // a confession answered as evangelisch-reformiert, the change event fired
    // at the portal, ok:true reported back, and nobody had asked for any of it.
    const want = String(value).toLowerCase();
    const pick = group.find(x => x.value.endsWith(':' + value))
      || group.find(x => x.label && x.label.toLowerCase() === want);
    if (!pick) {
      return {
        target, ok: false,
        error: `Wert "${value}" gibt es in dieser Gruppe nicht`,
        options: group.map(x => ({ id: x.id, value: x.value.split(':').slice(1).join(':'), label: x.label })),
      };
    }
    // The member the value picked, not the one the lookup landed on: a group
    // can have a single option switched off.
    if (pick.locked) return lockedResult(target, pick);
    await setChoice(p, pick.id, true);
    // And read it back. Every other kind of field here does — the checkbox
    // because claiming a state without looking is how an inverted answer went
    // unnoticed, the text box because the whole-franc converter alters what it
    // is given, the dropdown because a readback that fails is not proof. The
    // radio was the one path that looked at nothing at all and returned ok on
    // the strength of having called setChoice. A JSF group is re-rendered by
    // the server when it hears the change, and it can come back unanswered, or
    // under ids that are not the ones we just set; either way the reply said
    // the option was chosen. A radio on a tax return decides a civil status, a
    // confession, which of two spouses claims a deduction.
    const stuck = await p.evaluate(i => document.getElementById(i)?.checked, pick.id);
    if (stuck !== true) {
      return {
        target, ok: false, set: pick.id,
        error: stuck === undefined
          ? `Das Optionsfeld "${pick.id}" ist nach dem Setzen nicht mehr auf der Seite — ob die Antwort angekommen ist, lässt sich nicht bestätigen`
          : `Die Option "${value}" blieb nicht ausgewählt — das Portal hat die Antwort nicht übernommen`,
      };
    }
    return { target, ok: true, set: pick.id };
  }
  if (f.type === 'checkbox') {
    const want = wantChecked(value);
    if (want === null) {
      return {
        target, ok: false,
        error: `Wert "${value}" ist für eine Checkbox weder ein Ja noch ein Nein`,
        accepts: { ja: [...CHECKBOX_ON], nein: [...CHECKBOX_OFF] },
      };
    }
    const isOn = f.value.startsWith('checked');
    if (want !== isOn) await setChoice(p, f.id, want);
    // Read it back. Claiming a state without looking is how the inverted
    // checkbox went unnoticed in the first place.
    const now = await p.evaluate(i => document.getElementById(i)?.checked, f.id);
    if (now !== want) return { target, ok: false, error: `Checkbox blieb ${now ? 'gesetzt' : 'leer'}`, checkbox: now };
    return { target, ok: true, checkbox: want };
  }
  // JSF ids contain colons ("form:tab:0:betrag"), so `#id` is not a valid CSS
  // selector — the attribute form is the only one that works here.
  const loc = p.locator(`[id="${f.id}"]`);
  if (f.tag === 'select') {
    // What the dropdown offers, asked BEFORE anything is chosen — the same
    // question the radio group is asked one branch up, and for the same two
    // reasons. It answers what an unknown value should be answered with, and
    // it names the option to pick so the pick itself cannot miss.
    //
    // Neither was done here. A dropdown cannot be typed into, so the value was
    // handed to Playwright as an option value and, when that failed, as a
    // visible label — and "failed" for `selectOption` means waiting the full
    // default timeout for an option that is never going to appear. A value the
    // list does not have cost sixty seconds and came back as a raw Playwright
    // call log where the radio answers `Wert "geschieden" gibt es in dieser
    // Gruppe nicht` in half a second with the options that do exist; naming an
    // option by the text on it — which taxme_get_fields shows and this tool
    // invites — cost thirty seconds of that for a fill that then worked. A
    // batch is filled one item after another, so a handful of those outlives
    // the client's own request timeout while the browser is still being driven.
    const options = await loc.evaluate(e => [...e.options].map(
      o => ({ value: o.value, label: (o.textContent || '').replace(/\s+/g, ' ').trim() }))).catch(() => null);
    if (!options) return { target, ok: false, error: 'Die Auswahlliste liess sich nicht lesen', selected: f.id };
    const asked = String(value);
    // Value first, then the visible label — the radio's order, so that a list
    // whose option values are also somebody's labels resolves the same way in
    // both places.
    const pick = options.find(o => o.value === asked) || options.find(o => o.label === asked);
    if (!pick) return { target, ok: false, error: `Wert "${value}" gibt es in dieser Liste nicht`, selected: f.id, options };
    await loc.selectOption({ value: pick.value });
    // And read back what the widget HOLDS, then compare. Reading it back was
    // as far as this went: only a readback that THREW counted as a failure,
    // and whatever it returned was reported in the reply's own `value` field
    // beside ok:true, where it reads as the portal confirming the choice
    // rather than contradicting it.
    //
    // That is the radio's mistake in the one field type left holding it. A JSF
    // select is re-rendered by the server exactly as a JSF radio group is, and
    // it can come back the way it was: the option was picked, the change
    // fired, and the widget is empty again. The round that taught the radio to
    // look counted checkbox, text and select as the three that already did —
    // and of those three the select was the one that looked without comparing.
    const chosen = await loc.evaluate(e => {
      const o = e.selectedOptions?.[0];
      return o ? { value: o.value, label: (o.textContent || '').replace(/\s+/g, ' ').trim() } : { value: '', label: '' };
    }).catch(() => null);
    if (chosen === null) return { target, ok: false, error: 'Wert liess sich nach dem Setzen nicht zurücklesen', selected: f.id };
    if (chosen.value !== pick.value) {
      return {
        target, ok: false, selected: f.id, value: chosen.value,
        error: chosen.value || chosen.label
          ? `Die Auswahl "${value}" blieb nicht stehen — das Feld zeigt "${chosen.label || chosen.value}"; das Portal hat die Antwort nicht übernommen`
          : `Die Auswahl "${value}" blieb nicht stehen — das Feld ist wieder leer; das Portal hat die Antwort nicht übernommen`,
      };
    }
    return { target, ok: true, selected: f.id, value: chosen.value };
  }
  // Nothing here fills a password. taxme_login is the only thing that should
  // ever touch one, and it hands the keyboard to the human; a fill against a
  // password box would put the value in the request, the readback and the
  // warning text — three copies in the model's context.
  if (f.type === 'password') {
    return { target, ok: false, error: 'Passwortfelder werden nicht befüllt — die Anmeldung läuft über taxme_login.' };
  }
  await loc.fill(String(value));
  // Read the value back. The amount fields are whole-franc converters that
  // reject or truncate anything with a decimal part, and reporting "ok" while
  // the field holds something else is how a wrong number ends up in a tax
  // return. So the quirk is not silently corrected, it is reported.
  const after = await loc.inputValue().catch(() => null);
  if (after === null) return { target, ok: false, error: 'Wert liess sich nach dem Setzen nicht zurücklesen', filled: f.id };
  const out = { target, ok: true, filled: f.id, value: after };
  if (after !== null && after !== String(value)) {
    out.warning = `Feld übernahm "${after}" statt "${value}" — Beträge in ganzen Franken erfassen.`;
  }
  return out;
}

const cssStr = s => String(s).replace(/["\\]/g, '\\$&');                       // for [value="…"]
const rxExact = s => new RegExp(`^\\s*${String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`);

// Resolve a visible label to one element: an exact match first, a substring one
// only as a fallback. The menu and the button bar are full of names that are
// prefixes of each other — "Speichern" / "Speichern und schliessen",
// "Wertschriften" / "Wertschriftenverzeichnis" — and `:has-text()` matches
// substrings, so simply taking the first hit clicks the wrong thing.
async function byText(p, label, withInputs = false) {
  // A name that names nothing matches everything. The last resort below is
  // `:has-text("…")`, and `:has-text("")` is true of every element on the page,
  // so an empty or blank label resolved to whichever link or button happened to
  // come first in the DOM and every caller then acted on it as if it had been
  // asked for: taxme_goto_section navigated the open form to the first menu
  // entry — unsaved values and all, which is the very thing readingPage exists
  // to avoid — and reported it back as `section: "Personalien"`, and
  // taxme_click pressed the first button there is. That is resolveField's
  // "took the first quietly" mistake on the path that clicks rather than fills,
  // and taxme_fill already refuses a blank target outright. Nothing is found
  // for a name nobody gave, and the callers say so in their own words.
  if (!String(label ?? '').trim()) return null;
  const v = cssStr(label);
  const exact = [p.locator('a, button').filter({ hasText: rxExact(label) })];
  if (withInputs) exact.push(p.locator(`input[type=submit][value="${v}"], input[type=button][value="${v}"]`));
  // The edit and delete controls of a table row are image inputs: no value, no
  // text, nothing a label can name. taxme_get_fields lists them by id
  // (button_edit_id_…, button_delete_id_…), so an exact id is accepted as the
  // name of a clickable element. Only exact, only clickable elements, and only
  // after the exact-text matches, so a word never resolves to an id by accident.
  if (withInputs) exact.push(p.locator(['input[type=image]', 'input[type=submit]', 'input[type=button]', 'button', 'a'].map(t => `${t}[id="${v}"]`).join(', ')));
  for (const t of exact) if (await t.count()) return t.first();
  // Widgets such as the receipts upload live in an iframe, and their controls
  // are styled elements rather than buttons ("✓ Übernehmen"). Child frames are
  // searched for an exact label before any substring fallback runs, so a
  // longer action on the page never wins over the exact one in the widget.
  // Only visible elements that behave like controls count there: plain text
  // that happens to read the same is no button.
  if (withInputs && p.frames) {
    const iconThen = new RegExp(`^[^\\p{L}\\p{N}]*${String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'u');
    for (const f of p.frames()) {
      if (f === p.mainFrame()) continue;
      const inFrame = [
        f.locator('a, button').filter({ hasText: rxExact(label) }),
        f.locator(`input[type=submit][value="${v}"], input[type=button][value="${v}"]`),
        f.locator('[onclick], [role=button], [tabindex], [class*=btn], [class*=button]').filter({ hasText: iconThen }),
      ];
      for (const t of inFrame) {
        const vis = t.filter({ visible: true });
        if (await vis.count().catch(() => 0)) return vis.last();
      }
    }
  }
  const loose = [p.locator(`a:has-text("${v}"), button:has-text("${v}")`)];
  if (withInputs) loose.push(p.locator(`input[type=submit][value*="${v}"], input[type=button][value*="${v}"]`));
  for (const t of loose) if (await t.count()) return t.first();
  return null;
}

// The controls that file the return, by the labels taxme_submit_return looks
// for, in the order it tries them. byText falls back to a substring, so what a
// lookup for one of these can find is anything that contains it: the pattern
// is made from the list, and the two cannot drift apart.
const SUBMIT_LABELS = ['Steuererklärung einreichen', 'Einreichen', 'Definitiv freigeben', 'Freigeben'];
const SUBMIT_RX = new RegExp(SUBMIT_LABELS.map(l => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');

// Filing the return is taxme_submit_return's and nobody else's: that is the
// promise at the top of this file and in the README. It did not hold. Every
// tool that presses something finds its element through byText, which takes a
// label, a part of one or an id, and nothing between the lookup and the click
// knew which control is the irreversible one. taxme_click with "Steuererklärung
// einreichen" on the Abschluss page filed the return without a confirm, a dry
// run or a look at whether it was filed already, and so did taxme_download.
// So the question is asked of the element that was found, not of the words it
// was asked for by: an id or half a word resolves to the same button. What is
// read is what taxme_submit_return goes by, the words on the control. Its id
// is not: a form may well be named after the page it is on, and every button
// in it would then be out of reach. An element that cannot be read is not
// pressed either, because a read that failed is not a button that said it was
// harmless.
async function refuseSubmitControl(el) {
  const said = await el.evaluate(e => {
    const words = x => typeof x === 'string' && x.trim();
    const text = [e.value, e.innerText || e.textContent].filter(words);
    // An image button has neither a value nor a text. What it shows a person
    // is its alt or its title, and those are only read for such a button: the
    // tooltip of a save button may well mention filing.
    return text.length ? text : [e.alt, e.title, e.getAttribute('aria-label')].filter(words);
  }).catch(() => null);
  if (!said) throw new Error('das Element liess sich nicht lesen — es wurde nichts geklickt');
  // Read the way a person reads it: a soft hyphen or a non-breaking space in
  // the label must not hide the word.
  const plain = t => t.normalize('NFKC').replace(/[\u00ad\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  const hit = said.map(plain).find(t => SUBMIT_RX.test(t));
  // Said as what is known. The match is on words, so a control that files
  // nothing can be caught by it, and the answer must not tell a model that it
  // has found the submit button and how to confirm it.
  if (hit) throw new Error(`"${hit.slice(0, 80)}" sieht nach dem Knopf aus, der die Steuererklärung einreicht, und wird hier nicht geklickt. Einreichen geht nur über taxme_submit_return — es wurde nichts geklickt`);
}

async function clickByText(p, label) {
  const before = p.url();
  const el = await byText(p, label, true);
  if (!el) throw new Error(`kein klickbares Element "${label}"`);
  await refuseSubmitControl(el);
  // What the button says, read before the click takes the page away. The reply
  // used to echo the label the caller had sent, and the last resort above is a
  // substring match: on a page whose only save button reads "Speichern und
  // schliessen", asking for "Speichern" closed the form and came back saying
  // "Speichern" had been clicked, so the next tool worked on a form that was no
  // longer open.
  const real = (await el.evaluate(e => (e.value || e.innerText || e.alt || e.title || '').replace(/\s+/g, ' ').trim()).catch(() => '')) || label;
  // TaxMe asks before deleting a table row ("wirklich löschen?") through
  // window.confirm, and Playwright dismisses every dialog nobody listens for,
  // so a delete click came back as pressed while the row stayed. The dialog is
  // accepted only for a row delete button resolved by its exact id; any other
  // click keeps the default and a dialog it raises is still dismissed.
  // Checked on the element that was resolved, not on the label: a button whose
  // visible text happened to read like an id would otherwise get the handler.
  const elId = await el.evaluate(e => e.id || '').catch(() => '');
  const accept = /^button_delete_/.test(label) && elId === label ? d => d.accept().catch(() => {}) : null;
  if (accept) p.once('dialog', accept);
  try {
    await el.click({ timeout: 10000 });
    await pause(p, 4000).catch(() => {});
    await p.waitForLoadState('domcontentloaded').catch(() => {});
  } finally {
    if (accept) p.off('dialog', accept);
  }
  return { clicked: real, ...(real === label ? {} : { requested: label }), url_changed: p.url() !== before };
}

// Receipts go up through a file chooser. The paths are checked before the
// browser is touched: only absolute paths to regular files of a type the
// portal takes, and none larger than it accepts, so a typo or a directory
// never reaches the upload and a tax return never receives the wrong kind of
// file.
const UPLOAD_TYPES = /\.(pdf|jpe?g|png)$/i;
const UPLOAD_MAX = 10 * 1024 * 1024;
async function checkUploads(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('files: mindestens ein Pfad nötig');
  const { statSync } = await import('node:fs');
  const { isAbsolute, basename } = await import('node:path');
  for (const f of files) {
    if (typeof f !== 'string' || !isAbsolute(f)) throw new Error(`kein absoluter Pfad: ${f}`);
    if (!UPLOAD_TYPES.test(f)) throw new Error(`nur PDF, JPEG oder PNG: ${basename(f)}`);
    let st;
    try { st = statSync(f); } catch { throw new Error(`Datei nicht gefunden: ${basename(f)}`); }
    if (!st.isFile()) throw new Error(`keine Datei: ${basename(f)}`);
    if (st.size > UPLOAD_MAX) throw new Error(`grösser als 10 MB: ${basename(f)}`);
  }
  return files.map(f => basename(f));
}

// The portal may post the file in the background. A fixed pause reported
// "uploaded" while the request could still be running, and the next click
// would have cut it off. So the page is watched until every file name shows
// up, for at most UPLOAD_WAIT; whatever has not appeared by then is reported
// as pending rather than as done.
const UPLOAD_WAIT = 30000;
async function uploadFiles(p, files, names) {
  // The portal's widget is not a plain form: the file input can sit in an
  // iframe and the "Weitere Belege vom Computer" control is a styled element,
  // not an <a> or <button>. So every frame is searched, the input first, then
  // any element carrying that text, and the file chooser it opens is answered.
  // The iframe may still be loading when the page itself is ready, so the
  // search is repeated on fresh frames for up to 10 s before giving up.
  let input = null, btn = null;
  for (const until = Date.now() + 10000; ;) {
    for (const f of p.frames()) { const l = f.locator('input[type=file]'); if (await l.count().catch(() => 0)) { input = l.first(); break; } }
    if (!input) for (const f of p.frames()) { const l = f.getByText(/Weitere Belege vom Computer/); if (await l.count().catch(() => 0)) { btn = l.last(); break; } }
    if (input || btn || Date.now() > until) break;
    await pause(p, 500).catch(() => {});
  }
  if (input) {
    await input.setInputFiles(files);
  } else {
    if (!btn) throw new Error('kein Datei-Upload auf dieser Seite — zuerst "Belege hinzufügen" öffnen');
    const [chooser] = await Promise.all([p.waitForEvent('filechooser', { timeout: 10000 }), btn.click({ timeout: 10000 })]);
    await chooser.setFiles(files);
  }
  const shown = async () => {
    let t = '';
    for (const f of p.frames()) t += '\n' + ((await f.evaluate(() => document.body ? document.body.innerText : '').catch(() => '')) || '');
    return names.filter(n => t.includes(n));
  };
  const until = Date.now() + UPLOAD_WAIT;
  let listed = await shown();
  while (listed.length < names.length && Date.now() < until) {
    await pause(p, 1000).catch(() => {});
    listed = await shown();
  }
  // A widget can show the chosen name before its request has finished, so the
  // network has to settle as well before the upload is reported as done.
  await p.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  return { uploaded: names, listed, ...(listed.length < names.length ? { pending: names.filter(n => !listed.includes(n)) } : {}) };
}

// Printouts and receipts come either as a download or as a PDF opened in a
// new tab. The target is checked first: an absolute path ending in .pdf, in an
// existing directory, and not an existing file, so nothing on disk is ever
// overwritten by a printout.
async function checkTarget(path) {
  const { existsSync: ex, statSync } = await import('node:fs');
  const { isAbsolute, dirname } = await import('node:path');
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error(`kein absoluter Pfad: ${path}`);
  if (!/\.pdf$/i.test(path)) throw new Error('Ziel muss auf .pdf enden');
  if (ex(path)) throw new Error('Ziel existiert schon — es wird nichts überschrieben');
  let d; try { d = statSync(dirname(path)); } catch { throw new Error('Zielordner existiert nicht'); }
  if (!d.isDirectory()) throw new Error('Zielordner existiert nicht');
}

async function downloadPdf(p, el, path) {
  const c = p.context();
  const { writeFileSync, statSync, linkSync, unlinkSync, copyFileSync, constants: fsConstants } = await import('node:fs');
  // Every listener is in place before the click: a download on this page or on
  // any tab the click opens, and any PDF the browser receives. Registering them
  // afterwards could miss an event that fires while the click is still
  // settling, and fetching the tab's URL a second time fails for a printout
  // that was produced by a POST or a one-time link.
  const dls = [], pdfs = [], tabs = [];
  const onDl = d => dls.push(d);
  const onPage = t => { tabs.push({ t, at: Date.now() }); t.on('download', onDl); };
  // The body is read at once: once the browser hands a response over to the
  // download manager it can no longer be read back.
  const onResp = r => { if (/pdf/i.test(r.headers()['content-type'] || '')) pdfs.push(r.body().catch(() => null)); };
  // Both ways into this function, the current page and a row of the case
  // list, take the label from the caller: see refuseSubmitControl.
  await refuseSubmitControl(el);
  p.on('download', onDl); c.on('page', onPage); c.on('response', onResp);
  try {
    await el.click({ timeout: 10000 });
    for (const until = Date.now() + 60000; !dls.length && !pdfs.length && Date.now() < until;) {
      if (tabs.length && Date.now() - tabs[0].at > 20000) break;
      await new Promise(r => { setTimeout(r, 250); });
    }
    // A download announces itself right after its response, so a moment more
    // lets it arrive before the received body is used instead.
    if (!dls.length) await new Promise(r => { setTimeout(r, 1500); });
    const bodies = (await Promise.all(pdfs)).filter(b => b && b.subarray(0, 5).toString('latin1') === '%PDF-');
    if (!dls.length && !bodies.length) throw new Error('nach dem Klick kam weder ein Download noch ein PDF');
    // Written so that an existing file is never replaced, even one that
    // appeared while the browser was busy: a download is saved beside the
    // target and hard-linked into place (link fails if the name exists); a
    // received PDF is written with the exclusive flag.
    if (dls.length) {
      const part = `${path}.part-${process.pid}-${Date.now()}`;
      await dls[0].saveAs(part);
      try {
        try { linkSync(part, path); } catch (e) {
          // File-provider folders (OneDrive, iCloud) refuse hard links; an
          // exclusive copy keeps the same never-overwrite guarantee there.
          if (!/EPERM|ENOTSUP|EXDEV|EOPNOTSUPP/.test(e.code || '')) throw e;
          copyFileSync(part, path, fsConstants.COPYFILE_EXCL);
        }
      } finally { try { unlinkSync(part); } catch { /* gone already */ } }
    } else {
      writeFileSync(path, bodies[bodies.length - 1], { flag: 'wx', mode: 0o600 });
    }
  } finally {
    p.off('download', onDl); c.off('page', onPage); c.off('response', onResp);
    for (const { t } of tabs) await t.close().catch(() => {});
  }
  const head = readFileSync(path).subarray(0, 5).toString('latin1');
  if (head !== '%PDF-') { rmSync(path, { force: true }); throw new Error('die geladene Datei ist kein PDF'); }
  return { saved: path, bytes: statSync(path).size };
}

// What the portal saying "this return is in" looks like. Read after the click,
// where it is the proof that the submission happened, and before it as well,
// because the same sentence sits on the Abschluss page of a return that was
// filed at some earlier point — and a sentence that was already there proves
// nothing about a button pressed afterwards.
const SUBMITTED_RX = /wurde eingereicht|erfolgreich eingereicht|Einreichung erfolgreich|eingereicht am/i;

// ---- tool definitions ----
const TOOLS = [
  { name: 'taxme_status', description: 'Check whether the BE-Login/TaxMe session is alive (ok) or an interactive SwissID/AGOV login is needed (login_required). Call this before anything else; it also refreshes the cached session.', inputSchema: { type: 'object', properties: {} } },
  { name: 'taxme_login', description: 'Open a visible window for the SwissID/AGOV login (waits up to 8 min). Only status "ok" means the login went through: the portal is asked afterwards whether anybody is logged in, because the login page is served on the portal\'s own address and being there proves nothing. A login that was never completed comes back as login_required, and nothing is cached.', inputSchema: { type: 'object', properties: {} } },
  { name: 'taxme_account_statement', description: 'Open tax amounts (CHF) per tax year. Amounts are only reported under a year the statement itself puts them under; if none can be, the answer is status "unparsable" rather than an empty list that would read as nothing owed. A page that is not a Kontoauszug at all — a maintenance notice, an error page — is "unparsable" too: an empty list is only reported when the statement itself is on the page.', inputSchema: { type: 'object', properties: {} } },
  { name: 'taxme_list_returns', description: 'Tax returns with status. An empty list is only reported when the case list itself is on the page: a page that is not one — a maintenance notice, an error page — and a list whose rows could not be read are both status "unparsable", because "there is nothing to file" must not be concluded from a page that was never asked the question.', inputSchema: { type: 'object', properties: {} } },
  { name: 'taxme_open_return', description: 'Open a tax return (year) for editing; returns the menu sections. Handles the edit popup tab. Only status "ok" means the return is open: the page is checked against the year that was asked for, so a login page or another case comes back as login_required / not_open / wrong_year instead.', inputSchema: { type: 'object', properties: { year: { type: 'number' } }, required: ['year'] } },
  { name: 'taxme_menu', description: 'Left-menu sections of the open return with their status. A page carrying no such menu is no return: that comes back as an error naming where the browser is, not as an empty list of sections.', inputSchema: { type: 'object', properties: {} } },
  { name: 'taxme_goto_section', description: 'Click a menu section by name (substring) in the open return; returns the fields on that page, cut at 60 like taxme_get_fields and saying so with truncated/total. Landing there is checked: TaxMe refuses to open a section while the form still has errors, and the page it hands back instead comes back as an error naming the section you are really on — not as that section\'s fields under the name you asked for. Which section that is is decided by the menu entry the breadcrumb names, not by the name appearing somewhere in it, because these names nest both ways round ("Wertschriften" at the front of "Wertschriftenverzeichnis", "Einkünfte" at the end of "Übrige Einkünfte"). A breadcrumb is a path and the page is the end of it, so it is read as a path: the last of its steps that names an entry of this menu, and within that step the longest entry, since a longer name that fits contains every shorter one nested inside it. A page carrying no menu is no return at all — an expired session lands on the login form — and comes back as an error saying so.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  { name: 'taxme_get_fields', description: 'List interactive fields on the current page (id, type, value, label, context, name for a radio — the group, i.e. the one question, its button belongs to — and locked when the portal has switched the field off; a locked field takes no value). Long forms are cut at limit (default 60) and the reply says how many were left out; taxme_fill still resolves against every field.', inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'how many fields to return (default 60)' } } } },
  { name: 'taxme_snapshot', description: 'Current page breadcrumb/url; set screenshot:true for a PNG path.', inputSchema: { type: 'object', properties: { screenshot: { type: 'boolean' } } } },
  { name: 'taxme_fill', description: 'Set fields on the current page. Each value: {target, value}. target = field id OR a label/context substring. value must be text, a number or true/false — text→typed (use whole francs for amounts), radio→option value or label, checkbox→true/false (ja/nein, 1/0 and on/off are understood too). A value that is neither a yes nor a no, an option neither a radio group nor a dropdown has (the reply lists the ones it does), and a field the portal has switched off are all refused rather than guessed at, and every value is read back afterwards and compared with what was asked for — a radio the portal hands back unanswered, and a dropdown it hands back on another option or on none, come back as ok:false, not as set.', inputSchema: { type: 'object', properties: { values: { type: 'array', items: { type: 'object', properties: { target: { type: 'string' }, value: {} }, required: ['target', 'value'] } } }, required: ['values'] } },
  { name: 'taxme_click', description: 'Click a button/link by visible text (e.g. "Neuen Eintrag erfassen", "Speichern", "Nächste Seite", "Vorherige Seite", "Ändern"). An exact label wins; failing that a substring matches, and the reply names the button that was actually pressed. The edit/delete image buttons of a table row have no text: pass their exact id from taxme_get_fields (e.g. "button_edit_id_…"); for a "button_delete_id_…" the portal\'s delete confirmation is accepted. An empty or blank label is refused rather than resolved — an empty substring matches every element on the page, so it would press whichever button comes first.', inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] } },
  { name: 'taxme_upload', description: 'Attach files on a "Belege hinzufügen" page of the open return (open it first with taxme_click on the row\'s "Belege hinzufügen" button id). files = absolute paths to existing PDF, JPEG or PNG files of at most 10 MB each; anything else is refused before the browser is touched. Uses the page\'s file input, or the "Weitere Belege vom Computer" button when the input is hidden behind it, and waits until the page lists each file (up to 30 s) and reports any it does not show as pending. The return itself is not filed by this.', inputSchema: { type: 'object', properties: { files: { type: 'array', items: { type: 'string' } } }, required: ['files'] } },
  { name: 'taxme_download', description: 'Save a printout or receipt as PDF: clicks the button/link named by label (same lookup as taxme_click, ids included) on the current page — or, with year, in that row of the case list (taxme_list_returns shows each row\'s actions) — and stores the download, or the PDF a new tab opens, at path. path = absolute, ends in .pdf, its directory exists, the file does not; nothing is overwritten, and a file that is not a PDF is removed again.', inputSchema: { type: 'object', properties: { label: { type: 'string' }, path: { type: 'string' }, year: { type: 'number' } }, required: ['label', 'path'] } },
  { name: 'taxme_results', description: 'Read the Ergebnisse / Steuerberechnung of the open return. Reaching that section is a precondition, and it is settled the way taxme_goto_section settles it — by the menu entry the breadcrumb names — before a word of the page is read: a portal that refused to open the section comes back as an error naming the page you are really on instead of that page\'s text. A breadcrumb that names no entry of this menu settles nothing there, though, and where it has settled nothing the page itself has to say the section is open before an amount is read off it: the calculation is only ever read from a line the word HEADS — never from the left-menu entry, which is on every page of the return — and, absent a breadcrumb naming the entry, only when that line IS a heading of the page (a heading tag, a legend, a caption, a title/header panel) rather than a sentence beginning with the same word, since a refusal banner can be written either way round and word order is the portal\'s phrasing, not evidence about which page is open. A click that landed on a page with no menu at all — an expired session lands on the login form — is reported as no return being open, not as a page carrying no calculation.', inputSchema: { type: 'object', properties: {} } },
  { name: 'taxme_submit_return', description: 'DANGER: final submission (Abschluss → Steuererklärung einreichen). Irreversible. Requires confirm:true; otherwise returns a dry-run of the Abschluss page, naming in would_click the one button a confirmed call would press. Reaching that page is a precondition: if no submit button is there, the call is refused rather than pressing whatever the current page happens to offer. A page that already reports the return as filed (already_submitted) is refused too, confirm:true and all — a confirmation that was on the page beforehand could not prove anything about a second click. A page whose text could not be read at all (page_unreadable) is refused for the same reason one step further back: a read that failed is not a page that said no. In both cases the submit button is named as not_clicked rather than would_click, because nothing would be pressed. And a page carrying no menu at all is no return — an expired session lands on the login form — which is said in those words rather than as the Abschluss page merely not being open.', inputSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } } },
];

const server = new Server({ name: PKG.name, version: PKG.version }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

// Take the browser down with us. A client that disconnects, or a Ctrl-C, used
// to leave a Chromium running on the profile — which then holds the very lock
// the next start has to break, and keeps a logged-in session open on a machine
// nobody is watching.
let goingDown = false;
async function shutdown() {
  if (goingDown) return;
  goingDown = true;
  // With a deadline. Closing the context in good order can outlast any wait a
  // client is prepared to make — measured here, it did not come back at all
  // until a kill signal arrived. Exiting is enough to take the browser down:
  // Playwright ends the browsers it started when this process goes.
  const closing = ctx ? ctx.close().catch(() => {}) : null;
  if (closing) await Promise.race([closing, new Promise(r => { setTimeout(r, 1500); })]);
  process.exit(0);
}
server.onclose = () => { void shutdown(); };
// A client that goes away closes our stdin, and the transport does not report
// that as a close. So the promise above — no Chromium left running on the
// profile, no logged-in session on a machine nobody is watching — was kept for
// a signal and not for a disconnect: the browser child held this process
// alive, and the two of them stayed until somebody killed them.
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// One tool call at a time. Every one of them drives the same page: two running
// together interleave, so one call's navigation lands while the other is
// mid-fill, and an answer — or a value written into a tax return — belongs to
// neither request. A client is free to pipeline requests, so this is not exotic.
let turnQueue = Promise.resolve();
function takeTurn() {
  let release;
  const held = new Promise(r => { release = r; });
  const ourTurn = turnQueue;
  turnQueue = turnQueue.then(() => held);
  return ourTurn.then(() => release);
}

server.setRequestHandler(CallToolRequestSchema, async req => {
  const { name, arguments: args = {} } = req.params;
  const text = s => ({ content: [{ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 1) }] });
  const release = await takeTurn();
  try {
    if (name === 'taxme_status') { const p = await readingPage(); return text({ status: await ensure(p, CASES) }); }
    if (name === 'taxme_login') {
      const c = await browser(true);
      const p = c.pages()[0] || await c.newPage();
      await p.goto(CASES, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await p.bringToFront().catch(() => {});
      // Host equality, not "the string appears somewhere". A SwissID URL carries
      // the portal address inside its redirect parameter, so a substring test
      // was satisfied while still sitting on the login page — and the session
      // was then cached as if authentication had completed.
      //
      // And the login page of this portal is served on the portal's own host, so
      // host equality alone was satisfied by the navigation this tool had just
      // made itself: waitForURL found its condition already true and returned
      // before anybody had touched the keyboard. Driven against the fixture with
      // nobody logging in, the tool answered status ok and "BE-Login/AGOV
      // erfolgreich, Session in state.json gespeichert" over a browser sitting on
      // the AGOV form, wrote a state file with no session in it, and the very
      // next call came back login_required. looksLikeLogin is how `ensure` tells
      // a login page from a portal page, and it is what was missing here.
      await p.waitForURL(u => {
        try {
          const x = new URL(String(u));
          return x.host === HOST && !x.pathname.includes('Error') && !looksLikeLogin(String(u));
        } catch { return false; }
      }, { timeout: 480000 });
      await pause(p, 3000);
      // And then ask the portal rather than the address bar. An address is not
      // an answer to "is anybody logged in": the portal answers 200 with a page
      // that merely says "Angemeldet als: Benutzer" when the login went nowhere,
      // which is precisely why `ensure` looks for that — and this tool, the one
      // whose whole job is to establish the session, was the one place that
      // never asked. It also refreshes state.json on the way, so a session is
      // cached only once something has confirmed there is one.
      const live = await ensure(p, CASES);
      if (live !== 'ok') {
        return text({
          status: live,
          message: live === 'login_required'
            ? 'Die Anmeldung ist nicht abgeschlossen — das Portal weist niemanden als angemeldet aus. Bitte taxme_login erneut aufrufen und die AGOV/SwissID-Anmeldung im Fenster zu Ende führen; es wurde nichts zwischengespeichert.'
            : 'Nach der Anmeldung hat das Portal nicht geantwortet wie erwartet — ob eine Session besteht, lässt sich nicht sagen; bitte im Portal nachsehen.',
        });
      }
      // It used to say the session was cached whatever had happened — including
      // when caching is switched off, which is a promise the next restart breaks.
      const cached = await saveState();
      return text({
        status: 'ok',
        session_cache: cached,
        message: cached === 'saved'
          ? 'BE-Login/AGOV erfolgreich, Session in state.json gespeichert (überlebt Server-Neustarts).'
          : cached === 'disabled'
            ? 'BE-Login/AGOV erfolgreich. TAXME_STATE ist leer — die Session wird NICHT zwischengespeichert und ist nach einem Neustart weg.'
            : 'BE-Login/AGOV erfolgreich, aber die Session konnte nicht gespeichert werden — nach einem Neustart ist ein neuer Login nötig.',
      });
    }
    if (name === 'taxme_account_statement') return text(await readAccountStatement(await readingPage()));
    if (name === 'taxme_list_returns') return text(await listReturns(await readingPage()));

    if (name === 'taxme_open_return') {
      const c = await browser(headed);
      const main = c.pages().find(x => x.url().includes('caseSelection')) || c.pages()[0] || await c.newPage();
      const st = await ensure(main, CASES);
      if (st === 'login_required') return text({ status: 'login_required', message: 'Bitte zuerst taxme_login.' });
      if (st !== 'ok') return text({ status: st, message: 'Das Portal hat nicht geantwortet wie erwartet.' });
      await pause(main, 3000);
      const link = await byText(main, `Steuererklärung ${args.year}`);
      if (!link) {
        // Why the link is not there is two different answers, and the same page
        // settles which: a year that does not exist is one, a case list the
        // portal did not serve is another — and this reported the first over the
        // second, with an empty list of what there is instead as the evidence.
        const listed = await listReturns(main);
        return text(listed.status === 'ok'
          ? { error: `Steuererklärung ${args.year} nicht gefunden`, returns: listed.returns }
          : { status: listed.status, error: `Steuererklärung ${args.year} liess sich nicht öffnen: ${listed.error || 'die Fallübersicht war nicht lesbar'}` });
      }
      // The year is the caller's text too, and it is part of the name the
      // link was looked up by: see refuseSubmitControl.
      await refuseSubmitControl(link);
      // Both sides swallowed, not just the wait. Promise.all rejects the
      // moment EITHER side does, and the click is the side that fails for
      // reasons which have nothing to do with the tab: Playwright waits for the
      // page to settle after a click and gives up at its own timeout, so a
      // portal that goes back to the server to build the edit view lands the
      // click, opens the popup, and still throws — and the rejection takes the
      // popup with it. The sibling epost server was found doing exactly this
      // with a download: the file arrived, the click timed out, and the
      // finished download was discarded by the failure of a step that had
      // already succeeded. The click's outcome is not the evidence here and
      // never was; the tab is, and everything below already interrogates it —
      // no popup leaves `ep` as the case list, where the menu and year checks
      // refuse it in their own words.
      const [popup] = await Promise.all([ c.waitForEvent('page', { timeout: 15000 }).catch(() => null), link.click().catch(() => {}) ]);
      const ep = popup || main;
      await ep.waitForLoadState('domcontentloaded'); await pause(ep, 7000);
      await ep.bringToFront().catch(() => {});
      // What the tab that opened actually shows, before anything is promised
      // about it. This used to report the year it had been asked for and call
      // the return open on the strength of the click alone: when the session
      // died between the case list and the edit view the caller was told the
      // 2025 return was open while the tab sat on the AGOV login form, and when
      // the portal opened a different case every later fill went into the wrong
      // tax year under the right heading.
      const menu = await readMenu(ep);
      const snap = await snapshot(ep);
      const crumbYear = /TaxMe\s+(\d{4})/.exec(snap.breadcrumb || '')?.[1] || null;
      // The popup is not the return, and leaving it open would make it the page
      // every later tool works on. Take it away again.
      const giveUp = async (status, error, extra = {}) => {
        if (popup) await popup.close().catch(() => {});
        return text({ status, error, ...extra, ...snap });
      };
      if (!menu.length && !crumbYear) {
        const login = looksLikeLogin(ep.url());
        return giveUp(
          login ? 'login_required' : 'not_open',
          login
            ? `Statt Steuererklärung ${args.year} kam die Anmeldung — bitte zuerst taxme_login.`
            : `Steuererklärung ${args.year} liess sich nicht öffnen: die Seite zeigt weder Menü noch Steuererklärung.`);
      }
      // What the page says it is, wherever it says it — not only in the
      // breadcrumb, which half the pages of this portal do not print.
      const shown = await shownYear(ep, snap.breadcrumb);
      if (!shown) {
        return giveUp('not_open',
          `Die geöffnete Seite nennt kein Steuerjahr — dass dies die Steuererklärung ${args.year} ist, lässt sich nicht bestätigen.`);
      }
      if (String(args.year) !== shown) {
        return giveUp('wrong_year',
          `Das Portal hat Steuererklärung ${shown} geöffnet, nicht ${args.year} — es wurde nichts geändert.`,
          { opened_year: Number(shown) });
      }
      // Remember which tab this is. Every later tool works on the return that
      // was actually opened, not on whichever edit tab happens to come first.
      if (editPage && editPage !== ep && !editPage.isClosed()) await editPage.close().catch(() => {});
      editPage = ep;
      // The year the page showed, which is the same number as the one that was
      // asked for or we would not be here — reported from the page all the same,
      // because that is the one this tool has any evidence for.
      return text({ status: 'ok', year: Number(shown), breadcrumb: snap.breadcrumb, menu });
    }
    if (name === 'taxme_menu') {
      const p = await page();
      const menu = await readMenu(p);
      // An empty menu is not a return that has no sections. The menu is on every
      // page of the return — three separate findings here rest on that — so no
      // menu means we are not on the return at all: the session died, the tab
      // was navigated away, nothing was ever opened. Handing back an empty list
      // reads as "your return has nothing in it", which is the same empty answer
      // read off a page that was never asked the question that the Kontoauszug
      // and the case list were fixed for. Where the browser really is, instead.
      if (!menu.length) return text(await noReturnHere(p));
      return text({ menu });
    }
    if (name === 'taxme_get_fields') {
      // Say so when the list was cut, rather than presenting sixty of ninety
      // fields as if that were the form.
      const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 60;
      return text(await fieldList(await page(), 'fields', limit));
    }
    if (name === 'taxme_snapshot') return text(await snapshot(await page(), args.screenshot));

    if (name === 'taxme_goto_section') {
      const p = await page();
      // expand a collapsed parent if needed by clicking the parent group first is not required for JSF here
      const el = await byText(p, args.name);
      if (!el) {
        // Not finding the entry has two causes, and the menu settles which:
        // this return has no such section, or we are not on a return. With
        // nothing open this answered the first — "Menüpunkt … nicht gefunden"
        // over an empty list of sections — about the case list, or about the
        // AGOV login form. taxme_menu was taught the difference a round ago
        // and the tool beside it, reading the same menu off the same page, was
        // not.
        const menu = await readMenu(p);
        return text(menu.length ? { error: `Menüpunkt "${args.name}" nicht gefunden`, menu } : await noReturnHere(p));
      }
      // What the entry really says, read before the click takes the page away.
      // The search falls back to a substring, so the name that was asked for is
      // not necessarily the one written on the menu entry — and it is the entry
      // that was clicked, so it is the entry the landing has to be measured
      // against. Same reason taxme_click stopped echoing the label it was given.
      const wanted = (await el.evaluate(e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => '')) || String(args.name);
      // The lookup is not limited to the menu: any link or button on the page
      // answers to its name, the one that files the return included.
      await refuseSubmitControl(el);
      await el.click({ timeout: 10000 });
      await pause(p, 5000); await p.waitForLoadState('domcontentloaded').catch(() => {});
      await saveState();
      const snap = await snapshot(p);
      const crumb = snap.breadcrumb;
      const menu = await readMenu(p);
      // And check the click landed. TaxMe refuses to open a section while the
      // form still has errors: the click arrives, the section you were on comes
      // back with a banner, and this handed that page's fields back as "the
      // fields on that page" — the tool description and the README both say
      // "its fields". Driven against the fixture, asking for Abschluss while the
      // portal refused it returned the Einkünfte page's Bruttolohn box, with no
      // error and nothing to suggest the navigation had not happened; a caller
      // then fills the number it was going to fill, into another section's form.
      // taxme_results and taxme_submit_return were each taught to check exactly
      // this, one round apart, and the tool whose entire job is opening a
      // section was left believing its own click. Two things say where the
      // portal really put us — the menu and the breadcrumb — and the check that
      // was written read only the second, and read it as a substring.
      //
      // The menu answers the wider question first, and it was not asked at all:
      // a click can land somewhere that is not this return, and the plainest
      // way there is the session dying between opening the return and clicking
      // the next entry — the menu link goes to the edit view, the portal bounces
      // it to AGOV, and the breadcrumb of a login form is empty. An empty
      // breadcrumb was read as "settles nothing", so the check stood down and
      // the AGOV form's own boxes came back as `section: "Personalien"`, user
      // name and password field and all. taxme_menu refuses that very page.
      if (!menu.length) {
        return text(await noReturnHere(
          p, ` — "${wanted}" wurde also nicht geöffnet, und dort wurde nichts geändert`));
      }
      // Then which entry of the menu the breadcrumb names — the rule lives in
      // `wentElsewhere` above, because taxme_results needs the same answer.
      if (wentElsewhere(crumb, menu, wanted)) {
        return text({
          error: `Das Portal hat "${wanted}" nicht geöffnet — es zeigt weiterhin eine andere Seite; dort wurde nichts geändert`,
          breadcrumb: crumb, menu,
        });
      }
      return text({ section: wanted, breadcrumb: crumb, ...(await fieldList(p)) });
    }
    if (name === 'taxme_fill') {
      if (!Array.isArray(args.values)) return text({ error: 'values muss eine Liste von {target, value} sein' });
      // Checked before a browser is touched. An item without `value` reached
      // the fill and wrote the literal string "undefined" into the field — a
      // malformed request quietly corrupting a draft tax return. Only the
      // `undefined` spelling was caught, and every other way of saying nothing
      // took the same road: `null` typed "null" into the field, an object typed
      // "[object Object]", an empty array wiped it, and each came back as a
      // successful fill. A value is a piece of text, a number or a yes/no.
      const scalar = v => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
      const badItem = args.values.findIndex(v =>
        !v || typeof v !== 'object'
        || typeof v.target !== 'string' || !v.target.trim()
        || !Object.hasOwn(v, 'value') || !scalar(v.value));
      if (badItem >= 0) {
        return text({ error: `values[${badItem}] braucht ein nicht-leeres target und ein value (Text, Zahl oder true/false)`, got: args.values[badItem] ?? null });
      }
      const p = await page();
      const results = [];
      for (const v of args.values) {
        // One unfillable field must not abort the batch: the fields before it
        // are already changed in the portal, and losing that report is worse
        // than the failure itself.
        try { results.push(await fillOne(p, v.target, v.value)); }
        catch (e) { results.push({ target: v.target, ok: false, error: said(e) }); }
        await pause(p, 600);
      }
      await saveState();
      return text({ results, ...(await fieldList(p, 'fields_after')) });
    }
    if (name === 'taxme_download') {
      await checkTarget(args.path);
      let p;
      if (args.year) {
        p = await readingPage();
        const st = await ensure(p, CASES);
        if (st !== 'ok') return text({ status: st });
        await pause(p, 3000);
        // The row is found the way taxme_list_returns reads it: the year in the
        // first cell of a data row, so a date elsewhere in another row never
        // decides which case is printed.
        const idx = await p.locator('table tr').evaluateAll((trs, y) => trs.findIndex(tr => {
          if (tr.querySelector('th')) return false;
          const first = tr.querySelector('td');
          return !!first && new RegExp(`\\b${y}\\b`).test(first.innerText);
        }), Number(args.year));
        if (idx < 0) throw new Error(`keine Zeile für ${args.year} in der Fallübersicht`);
        const row = p.locator('table tr').nth(idx);
        const el = row.locator('a, button, input[type=submit], input[type=button]').filter({ hasText: rxExact(args.label) })
          .or(row.locator(`input[type=submit][value="${cssStr(args.label)}"], input[type=button][value="${cssStr(args.label)}"]`)).first();
        if (!(await el.count())) throw new Error(`"${args.label}" steht nicht in der Zeile ${args.year}`);
        return text(await downloadPdf(p, el, args.path));
      }
      p = await page();
      const el = await byText(p, args.label, true);
      if (!el) throw new Error(`kein klickbares Element "${args.label}"`);
      return text(await downloadPdf(p, el, args.path));
    }
    if (name === 'taxme_upload') { const names = await checkUploads(args.files); const p = await page(); const r = await uploadFiles(p, args.files, names); await saveState(); return text({ ...r, breadcrumb: (await snapshot(p)).breadcrumb, ...(await fieldList(p)) }); }
    if (name === 'taxme_click') { const p = await page(); const r = await clickByText(p, args.label); await saveState(); return text({ ...r, breadcrumb: (await snapshot(p)).breadcrumb, ...(await fieldList(p)) }); }
    if (name === 'taxme_results') {
      const p = await page();
      // The click used to be optional and its failure swallowed, after which
      // this returned a slice of whatever page was open — a personal-details
      // form presented as a tax calculation.
      const el = await byText(p, 'Ergebnisse');
      // The same two causes as in taxme_goto_section, and the same menu settles
      // which: a return with no Ergebnisse entry is one thing, a page that is
      // no return at all is another, and this reported the first over both.
      if (!el) {
        const menu = await readMenu(p);
        return text(menu.length ? { error: 'Menüpunkt "Ergebnisse" nicht gefunden', menu } : await noReturnHere(p));
      }
      // What the entry really says, read before the click takes the page away —
      // the landing is measured against the entry that was clicked, not against
      // the word this tool went looking for. Same reason taxme_goto_section
      // reads it, and the same reason taxme_click stopped echoing its argument.
      const opened = (await el.evaluate(e => (e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim()).catch(() => '')) || 'Ergebnisse';
      try {
        await el.click();
      } catch (e) {
        return text({ error: `"Ergebnisse" liess sich nicht öffnen: ${e.message.split('\n')[0].slice(0, 120)}` });
      }
      await pause(p, 6000);
      // Where the portal actually put us, asked of the two things that say so —
      // the menu and the breadcrumb — before a word of the page is read as a
      // calculation. taxme_goto_section asks both of a click on any menu entry;
      // this tool clicks a menu entry too and asked neither, settling instead
      // for what the page text says about itself.
      //
      // That was enough only for as long as the word "Ergebnisse" never
      // appeared in the content of a page that is not the results page. It is a
      // refusal banner away from doing so: the portal will not compute anything
      // while the form still has errors, and a banner that says which section it
      // is refusing puts the word on the overview page you are left on. The
      // anchor below then lands on the banner, an overview page totals things up
      // so the amount two checks further down is right there underneath it, and
      // the page came back as `text` with the portal's own refusal as its first
      // line and another section's total as the tax bill — the exact failure the
      // menu-status anchor was written to stop, one word of German later.
      const menu = await readMenu(p);
      if (!menu.length) return text(await noReturnHere(p, ' — die Steuerberechnung wurde nicht gelesen'));
      const crumb = (await snapshot(p, false)).breadcrumb;
      if (wentElsewhere(crumb, menu, opened)) {
        return text({
          error: `Das Portal hat "${opened}" nicht geöffnet — es zeigt weiterhin eine andere Seite; es wurde keine Berechnung gelesen`,
          breadcrumb: crumb, menu,
        });
      }
      const body = (await p.innerText('body')).replace(/\n{2,}/g, '\n');
      // The word appears in the navigation as well, and that entry comes first
      // in the DOM: slicing from the first occurrence returned menu text, and
      // on a page with a long menu the 1500-character window ran out before
      // the calculation. The panel is the later one.
      //
      // But taking the LAST occurrence still leaves the menu entry as the
      // anchor on every page that is not the results page — and the menu is on
      // every page of the return, so "the word Ergebnisse is here" could not
      // fail, exactly as the same test for "Abschluss" could not. TaxMe refuses
      // to open a section while the form still has errors: the click lands, the
      // overview you were on comes back with a banner, and this then handed
      // that page back as the tax calculation. An overview page totals things
      // up, so the amount demanded below was on it too, and the portal's own
      // error banner came back inside the "calculation".
      //
      // What tells the two apart is what sits underneath: the menu entry is the
      // line "Ergebnisse" with one of the portal's three form-status words
      // directly beneath it. Anything else is content, and content is the only
      // thing worth slicing from. It says nothing about WHICH page the content
      // belongs to — that is the check above, and this used to be read as
      // though it answered both.
      //
      // Being content is not enough on its own either, because "this line
      // contains the word" is not "this line names the section". The refusal
      // banner contains it: a portal that will not compute anything while the
      // form still has errors says which section it is refusing. The landing
      // check above catches that only where the breadcrumb names an entry of
      // this menu, and a breadcrumb naming none settles nothing there by design
      // — rightly, since this portal shortens labels and writes words that are
      // no menu entry at all, and refusing a navigation that worked is the
      // worse failure. But nothing was then left between the banner and the
      // answer, and moving the landing check in front of this one left that gap
      // exactly as it was found: with an unrecognised word in the breadcrumb
      // the refusal came back as `text`, the portal's own sentence as line one
      // and the overview page's total as the tax bill, with no error at all.
      //
      // A heading NAMES what it heads, so the word comes first on the line,
      // while a sentence about the section carries it somewhere inside. That is
      // the difference between "Ergebnisse" or "Ergebnisse 2025" and "… die
      // Ergebnisse lassen sich erst danach berechnen".
      //
      // But it is the difference between two ways of writing one sentence, and
      // German writes that refusal either way round: "Ergebnisse lassen sich
      // erst berechnen, wenn die Fehler im Formular korrigiert sind" says the
      // identical thing with the word in front, and that line heads it. Under a
      // breadcrumb naming no entry of this menu — where the landing check above
      // stands down by design — the refusal came back as `text` exactly as it
      // did before this rule existed, the portal's own sentence as line one and
      // the overview page's total as the tax bill. So the rule was never the
      // thing it was written as: it read the portal's phrasing and reported it
      // as evidence about which page is open. What page is open has two
      // witnesses here and neither of them is a word order, and one of the two
      // has to say so before an amount is read off it. They are checked below,
      // once the anchor line is known.
      const lines = body.split('\n');
      const isMenuStatus = new RegExp(MENU_STATUS);
      const headsIt = /^Ergebnisse\b/;
      let at = -1;
      for (let k = lines.length - 1; k >= 0; k--) {
        const line = lines[k].trim();
        if (!headsIt.test(line)) continue;
        if (line === 'Ergebnisse' && isMenuStatus.test((lines[k + 1] || '').trim())) continue;
        at = k;
        break;
      }
      if (at < 0) {
        // Two different failures, and the menu settles which — the same menu
        // this tool already asks BEFORE the click, and the same one taxme_menu
        // and taxme_goto_section ask about the page they land on. Asking the
        // page text for the word "Ergebnisse" instead was the smaller question:
        // it separated "the section did not open" from "there is nothing here
        // called Ergebnisse", and the second of those is what a dead session
        // looks like from here. The menu entry is a link to the edit view, the
        // portal bounces it to AGOV, and the AGOV form carries no such word —
        // so a caller who asked for the tax bill was told "die Seite nach dem
        // Klick enthält keine Ergebnisse", over an empty breadcrumb and without
        // even the url of where the browser had ended up. That reads as "the
        // portal has not computed anything", which is a real state of this
        // portal and has its own message two checks further down: an empty
        // answer read off a page that was never asked the question, the mistake
        // the Kontoauszug, the case list and taxme_menu were each fixed for.
        //
        // Both of those are now settled before the click's own text is read at
        // all, so what is left here is a page that carries this return's menu,
        // whose breadcrumb does not contradict the entry we clicked, and on
        // which no line heads a calculation — including the page the portal
        // leaves you on when it refuses to compute one and says so in a
        // sentence naming the section it is refusing.
        return text({
          error: 'Das Portal hat "Ergebnisse" nicht geöffnet — die Seite führt den Menüpunkt, zeigt aber keine Berechnung; bitte im Portal prüfen',
          breadcrumb: crumb,
        });
      }
      // The two witnesses. The breadcrumb naming the entry that was clicked is
      // the reading taxme_goto_section already uses, asked positively for once:
      // "it says we are here", not "it does not say we are elsewhere" — which is
      // all an unrecognised word ever amounted to, and which the check above
      // rightly refuses to turn into a refusal. Failing that, the anchor line has
      // to be an element that heads something rather than a sentence that starts
      // with the right word.
      //
      // Either one on its own is enough, and that is deliberate. A portal that
      // writes its own words in the breadcrumb still gets read as long as the
      // calculation hangs from a heading, and a portal that heads nothing — the
      // Abschluss page of this one carries no breadcrumb at all, so pages
      // without one exist — still gets read as long as the breadcrumb names the
      // section. What is refused is the page that offers neither, which is the
      // page where nothing but the portal's phrasing said this was a
      // calculation. A menu built out of heading tags would answer the second
      // witness with the entry that is on every page of the return — which is
      // why that entry is skipped a few lines above, and why this is asked at
      // all only where the breadcrumb has said nothing.
      if (!crumbNames(crumb, menu, opened) && !(await headsSomething(p, lines[at]))) {
        return text({
          error: 'Das Portal hat "Ergebnisse" nicht geöffnet — die Zeile mit dem Wort ist keine Überschrift der Seite, und der Breadcrumb nennt keinen Menüpunkt dieser Steuererklärung; es wurde keine Berechnung gelesen, bitte im Portal prüfen',
          breadcrumb: crumb,
        });
      }
      const rest = lines.slice(at).join('\n');
      const slice = rest.slice(0, 1500);
      // And it has to look like a calculation. Any digit used to count, so
      // "Für Steuerjahr 2025 ist keine Berechnung verfügbar" came back as a
      // successful result — a year is a digit. An amount is the evidence.
      //
      // A date is not one either, and it still got through: 30.09.2025 ends in
      // a dot and two digits exactly as 4'321.00 does, and this portal stamps
      // a date on every page it serves. So the very sentence that check was
      // written for came back as a calculation again, as soon as the page
      // carried a "Stand der Daten" beneath it. The dates go before the amount
      // is looked for.
      const figures = slice.replace(/\b\d{1,2}\.\d{1,2}\.(?:\d{4}|\d{2})\b/g, ' ');
      if (!/\d[\d'’.]*[.,]\d{2}\b/.test(figures)) {
        return text({ error: 'Unter "Ergebnisse" steht keine Berechnung', breadcrumb: crumb, text: slice });
      }
      await saveState();
      // Cut, and say so. A calculation with more rows than fit was presented
      // as the whole of it.
      return text({
        text: slice,
        ...(rest.length > 1500 ? { truncated: rest.length - 1500, hint: 'die Berechnung ist länger als der zurückgegebene Ausschnitt' } : {}),
      });
    }
    if (name === 'taxme_submit_return') {
      const p = await page();
      // Getting to Abschluss is a precondition, not a nicety. It used to be
      // attempted, its failure swallowed, and the search for an "einreichen" or
      // "freigeben" button then run against whatever page was open — which is
      // how a confirmed call reaches an irreversible action that belongs to
      // something else entirely.
      const el = await byText(p, 'Abschluss');
      // And here too. Nothing is pressed either way, so this is a diagnosis
      // rather than a danger — but "this return has no Abschluss" is a strange
      // enough thing to be told that a caller may go looking for the entry
      // under another name instead of logging in again.
      if (!el) {
        const menu = await readMenu(p);
        return text(menu.length
          ? { submitted: false, error: 'Menüpunkt "Abschluss" nicht gefunden — es wurde nichts geklickt', menu }
          : { submitted: false, ...(await noReturnHere(p, ' — es wurde nichts geklickt')) });
      }
      try {
        await el.click();
      } catch (e) {
        return text({ submitted: false, error: `"Abschluss" liess sich nicht öffnen: ${e.message.split('\n')[0].slice(0, 120)}` });
      }
      await pause(p, 6000);
      // And confirm we are actually there. Testing the page text for the word
      // "Abschluss" did not do that: it is a menu entry, the menu is on every
      // page of the return, and the entry had just been found there — so the
      // check passed wherever the click had ended up, and could not fail at
      // all. TaxMe refuses to open Abschluss while the form still has errors:
      // the click lands, the section you were on comes back with a banner, and
      // the dry run then announced "Abschluss-Seite geöffnet" over a breadcrumb
      // reading "Einkünfte" and offered that page's "Speichern" as the button a
      // confirmed call would press.
      //
      // The submission control is the evidence, and the only evidence worth
      // anything here: the thing the real call presses is what says we are on
      // the page that has it. So it is looked for first, before a word is said
      // about the page — for the dry run too, which exists to show what would
      // be pressed and can only do that once it knows.
      let submit = null, wanted = null;
      for (const label of SUBMIT_LABELS) {
        const b = await byText(p, label, true);
        if (b) { submit = b; wanted = label; break; }
      }
      // And what the page says about the return before anything is pressed.
      // The proof of a submission is a sentence in the page text, and that
      // sentence used to be read only afterwards — so a page that was already
      // carrying it answered for the click as well. A return that is already in
      // comes back to an Abschluss page reading "Ihre Steuererklärung wurde
      // eingereicht"; the portal then refused the second click, nothing left the
      // browser, and this reported submitted:true on the strength of a sentence
      // that had been there all along. That is the one wrong answer this server
      // must never give, and it was being given by the very check written to
      // prevent it. Read here, the same sentence settles two questions instead:
      // why there is no button, and whether a confirmation found later is this
      // call's doing or an earlier one's.
      //
      // A read that failed is not a page that said no. Swallowed into an empty
      // string it became "the return is not already filed", and the
      // irreversible click then went ahead on the strength of a page nobody had
      // managed to read — after which the post-click read of that same
      // pre-existing sentence would report submitted:true, which is the exact
      // answer the pre-read exists to prevent. The window is narrow, because
      // the button was located a moment earlier and a DOM that answers that
      // answers this; a navigation landing between the two is what would do it.
      // Narrow is not none, and the safe reading of "I could not tell" is to
      // press nothing.
      const bodyBefore = await p.innerText('body').catch(() => null);
      const already = bodyBefore === null || SUBMITTED_RX.test(bodyBefore);
      const unreadable = bodyBefore === null;
      if (!submit) {
        // Where the click landed, before a word is said about why there is no
        // button on it. taxme_menu, taxme_goto_section and taxme_results each
        // ask the menu about the page they end up on — the menu is on every
        // page of a return and on no other, so a page carrying none is no
        // return at all: the Abschluss entry links to the edit view, a session
        // that died in the meantime is bounced to AGOV, and that form has
        // neither menu nor button. The tool that offers an irreversible button
        // was the last one still answering "die Abschluss-Seite ist nicht
        // offen" about it, which is true of the page and describes the wrong
        // problem: it is what the portal refusing to open Abschluss over a
        // form error looks like, a real state of this portal, so a caller is
        // sent to fix a form when what is needed is a fresh login.
        //
        // Only where the page settles nothing else. A page nobody could read
        // stays page_unreadable — readMenu would fail on it for the same
        // reason and prove nothing — and a page that reports the return as
        // filed keeps that reading, because a portal is free to confirm a
        // submission somewhere outside the return, and "no return is open" is
        // the wrong thing to say about a page that just said the thing is in.
        const menu = (unreadable || already) ? null : await readMenu(p).catch(() => null);
        if (menu && !menu.length) {
          return text({ submitted: false, ...(await noReturnHere(p, ' — es wurde nichts eingereicht')) });
        }
        return text({
          submitted: false,
          ...(already && !unreadable ? { already_submitted: true } : {}),
          // The flag as well as the sentence. The description and the README
          // both name page_unreadable as the key for this, and this was the one
          // of the three branches that carried it in prose only — so a caller
          // reading the keys saw no flag at all, which is what the plain "we
          // never reached the page" case looks like: the wrong diagnosis of the
          // right refusal, one layer down from the one already fixed here.
          ...(unreadable ? { page_unreadable: true } : {}),
          // Which of the three it is, rather than the guess this used to offer:
          // the page itself answers that, and a return that is already filed is
          // not the same problem as a page we never reached — nor as a page
          // that could not be read, which is a third thing again and must not
          // be dressed up as either.
          error: unreadable
            ? 'Die Seite liess sich nicht lesen, und einen Einreiche-Button gibt es darauf nicht — es wurde nichts eingereicht'
            : already
              ? 'Die Steuererklärung ist laut Seite bereits eingereicht, und einen Einreiche-Button gibt es nicht mehr — es wurde nichts eingereicht'
              : 'Kein Einreiche-Button auf der Seite — die Abschluss-Seite ist nicht offen; es wurde nichts eingereicht',
          ...(await snapshot(p, args.confirm === true)),
        });
      }
      // What the button really says, read before a click can take the page
      // away. The search falls back to a substring, so the label that was
      // looked for is not necessarily the one written on the button.
      const clicked = (await submit.evaluate(e => (e.value || e.innerText || '').replace(/\s+/g, ' ').trim()).catch(() => '')) || wanted;
      const snap = await snapshot(p, args.confirm !== true);
      if (args.confirm !== true) {
        return text({
          dry_run: true,
          ...(already && !unreadable ? { already_submitted: true } : {}),
          ...(unreadable ? { page_unreadable: true } : {}),
          // A dry run exists to tell a caller what confirming would do. On a
          // return that is already in it said "Abschluss-Seite geöffnet" and
          // held up the button — an invitation to file the thing a second time,
          // over a page plainly reporting the first.
          message: unreadable
            ? 'Nicht eingereicht. Der Seitentext liess sich nicht lesen, also lässt sich nicht sagen, ob die Steuererklärung schon eingereicht ist — ein Aufruf mit confirm:true wird deshalb abgelehnt und drückt nichts.'
            : already
            ? 'Nicht eingereicht. Die Seite weist die Steuererklärung als bereits eingereicht aus — ein Aufruf mit confirm:true wird deshalb abgelehnt und drückt nichts. Bitte im Portal prüfen.'
            : 'Nicht eingereicht. Abschluss-Seite geöffnet. Zum tatsächlichen Einreichen taxme_submit_return mit confirm:true aufrufen.',
          // would_click is a promise about the confirmed call — the tool
          // description and the README both spell it out as "the one button a
          // confirmed call would press". On a page that already reports the
          // return as filed the confirmed call presses nothing and refuses, so
          // naming a button under that key was the dry run promising exactly
          // what the same tool now declines to do. The button is still on the
          // page and is still named, under a key that says what will happen to
          // it, and `buttons` below describes the page as it always did.
          ...(already ? { not_clicked: clicked } : { would_click: clicked }),
          ...snap,
          buttons: (await readFields(p)).filter(f => /submit|button/.test(f.type)),
        });
      }
      // Nothing is pressed on a page that already reports the return as filed.
      // Whatever came back afterwards could not be attributed to this click, so
      // the call could never answer honestly — and finding out costs an
      // irreversible button press on a return that has already had one.
      if (already) {
        return text({
          // Not would_click: this call is the confirmed one, and it is pressing
          // nothing. The button is named for what it is — the thing on the page
          // that was left alone.
          submitted: false, not_clicked: clicked,
          ...(unreadable ? { page_unreadable: true } : { already_submitted: true }),
          error: unreadable
            ? 'Der Seitentext liess sich vor dem Klick nicht lesen — es wurde nichts gedrückt, weil sich hinterher nicht ablesen liesse, ob eine gefundene Bestätigung von diesem Aufruf stammt. Bitte im Portal prüfen und erneut versuchen.'
            : 'Die Seite wies die Steuererklärung schon vor dem Klick als eingereicht aus — es wurde nichts gedrückt, weil sich an dieser Seite nicht ablesen liesse, ob dieser Aufruf etwas bewirkt hat. Bitte im Portal prüfen.',
          ...(await snapshot(p, true)),
        });
      }
      await submit.click();
      await pause(p, 6000);
      // A click is not a submission. The portal can reject the return for its
      // own reasons — validation, an expired session — and this reported
      // "submitted: true" purely because something with the right label had
      // been pressed. That is the one wrong answer this server must never give.
      const body = await p.innerText('body').catch(() => '');
      const confirmed = SUBMITTED_RX.test(body);
      if (!confirmed) {
        return text({
          submitted: false,
          clicked,
          error: 'Der Button wurde geklickt, aber die Seite bestätigt keine Einreichung — bitte im Portal prüfen, bevor erneut eingereicht wird.',
          ...(await snapshot(p, true)),
        });
      }
      return text({ submitted: true, clicked, ...(await snapshot(p, true)) });
    }
    return text({ error: `unknown tool ${name}` });
  } catch (e) {
    return { content: [{ type: 'text', text: 'ERROR: ' + said(e) }], isError: true };
  } finally {
    // Whatever happened, the next caller gets its turn.
    release();
  }
});

await server.connect(new StdioServerTransport());
