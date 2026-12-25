// The session is the whole point of the persistent profile: an AGOV login costs
// the user a Touch ID confirmation, so a restart must not ask for another one.
// These tests log in against the fixture, restart, and check that no second
// login happened — and that a state file the caller switched off stays off.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync, statSync, readlinkSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { start } from './fixture-portal.mjs';
import { startServer } from './client.mjs';

const SLOW = { timeout: 300000 };
const REAL_STATE = join(homedir(), '.taxme-mcp', 'state.json');
let portal, scratch;
const servers = [];

const spawnServer = async (env) => {
  const s = await startServer({ TAXME_BASE_URL: portal.base, ...env }, { timeout: 240000 });
  servers.push(s);
  return s;
};

before(async () => {
  portal = await start();
  scratch = mkdtempSync(join(tmpdir(), 'taxme-session-'));
});
after(async () => {
  await Promise.all(servers.map(s => s.stop()));
  await portal?.close();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
});

// Whether the fixture's AGOV page completes by itself decides what "logged out"
// means, so every test says which world it is in rather than inheriting it.
const human = present => portal.control({ autoLogin: present });

describe('session caching', () => {
  const stateFile = () => join(scratch, 'state.json');

  test('a login is mirrored to state.json', SLOW, async () => {
    await human(true);   // the fixture stands in for the person at the keyboard
    const srv = await spawnServer({ TAXME_STATE: stateFile(), TAXME_PROFILE: join(scratch, 'p1') });
    const { data } = await srv.call('taxme_login');
    assert.equal(data.status, 'ok', JSON.stringify(data));
    assert.match(data.message, /state\.json/);
    assert.equal(portal.state.logins, 1, 'exactly one login');
    assert.ok(existsSync(stateFile()), 'the session was written');
    assert.ok(readFileSync(stateFile(), 'utf8').includes(portal.SESSION),
      'a session cookie is dropped when a persistent profile closes, so it has to be in the file');
  });

  test('a restart with a fresh profile reuses it instead of logging in again', SLOW, async () => {
    await human(false);   // nobody is there to log in again
    const srv = await spawnServer({ TAXME_STATE: stateFile(), TAXME_PROFILE: join(scratch, 'p2') });
    const { data } = await srv.call('taxme_status');
    assert.equal(data.status, 'ok', 'the cached session did not survive the restart');
    assert.equal(portal.state.logins, 1, 'a second login was triggered');
  });

  test('a fresh profile with no state file is simply logged out', SLOW, async () => {
    await human(false);
    const srv = await spawnServer({ TAXME_STATE: join(scratch, 'absent.json'), TAXME_PROFILE: join(scratch, 'p3') });
    const { data } = await srv.call('taxme_status');
    assert.equal(data.status, 'login_required');
  });

  test('a corrupt state file means logged out, not a crash', SLOW, async () => {
    await human(false);
    const broken = join(scratch, 'broken.json');
    writeFileSync(broken, '{ this is not json');
    const srv = await spawnServer({ TAXME_STATE: broken, TAXME_PROFILE: join(scratch, 'p4') });
    const { data, isError } = await srv.call('taxme_status');
    assert.equal(isError, false);
    assert.equal(data.status, 'login_required');
  });

  test('an empty TAXME_STATE means no session cache — never the real one', SLOW, async () => {
    // The `env || default` form would silently fall back to the state file of
    // the actual taxpayer here, and this test would drive the real portal.
    await human(false);
    const before = existsSync(REAL_STATE) ? statSync(REAL_STATE).mtimeMs : null;
    const srv = await spawnServer({ TAXME_STATE: '', TAXME_PROFILE: join(scratch, 'p5') });
    const { data } = await srv.call('taxme_status');
    assert.equal(data.status, 'login_required', 'no state file means no session');
    const now = existsSync(REAL_STATE) ? statSync(REAL_STATE).mtimeMs : null;
    assert.equal(now, before, `${REAL_STATE} was read or written by a test`);
  });
});

describe('what counts as a completed login', () => {
  test('being on the portal is not being logged in to it', SLOW, async () => {
    // taxme_login waited for the browser to reach the portal's host and called
    // that the login. But the login page is served on the portal's own host —
    // the fixture's AGOV page is, and so is BE-Login's own — so the condition
    // was already true when the tool's very first navigation landed there:
    // waitForURL returned before anybody had touched the keyboard. Driven
    // against the fixture with nobody logging in, the tool answered status ok
    // and "BE-Login/AGOV erfolgreich, Session in state.json gespeichert" over a
    // browser sitting on the AGOV form, wrote a state file with no session in
    // it, and the next call came back login_required. That cannot be tested by
    // leaving nobody at the keyboard — a fixed tool then waits the full eight
    // minutes, which is the point of it — so the human is let through here and
    // the portal is the thing that says nobody is logged in: "Angemeldet als:
    // Benutzer", the 200 that looks normal and is not a session, which `ensure`
    // was taught to catch and this tool never asked about at all.
    await human(true);
    await portal.control({ anonymous: true });
    const stateFile = join(scratch, 'anon.json');
    const srv = await spawnServer({ TAXME_STATE: stateFile, TAXME_PROFILE: join(scratch, 'p6') });
    const { data } = await srv.call('taxme_login');
    await portal.control({ anonymous: false });
    assert.notEqual(data.status, 'ok',
      `a login that never happened was reported as done: ${JSON.stringify(data)}`);
    assert.equal(data.status, 'login_required', JSON.stringify(data));
    assert.match(data.message, /nicht abgeschlossen/);
    assert.ok(!existsSync(stateFile),
      'and nothing was cached — the promise of a session that survives a restart was the worst part of it');
  });

  test('a login that does go through is still reported as one', SLOW, async () => {
    // The other half: the check must not turn every login into a failure.
    await human(true);
    const srv = await spawnServer({ TAXME_STATE: join(scratch, 'good.json'), TAXME_PROFILE: join(scratch, 'p7') });
    const { data } = await srv.call('taxme_login');
    assert.equal(data.status, 'ok', JSON.stringify(data));
    assert.equal(data.session_cache, 'saved');
    assert.ok(readFileSync(join(scratch, 'good.json'), 'utf8').includes(portal.SESSION));
  });
});

describe('a login nobody finishes', () => {
  test('a login window that is closed is reported without the addresses it went through', SLOW, async () => {
    // Closing the window is how a person gives up, and it ends the wait in an
    // error. Playwright lists below it every address the window was on during
    // the wait, and the step of a login carries its code, its state and a
    // session id there.
    await human(false);
    await portal.control({ endlessLogin: true });
    const s = await spawnServer({});
    try {
      const answer = s.call('taxme_login');
      // Several steps, so that some of them fall into the wait.
      for (const until = Date.now() + 60000; portal.state.loginSteps < 8 && Date.now() < until;) {
        await new Promise(r => { setTimeout(r, 100); });
      }
      assert.ok(portal.state.loginSteps >= 8, 'the login window did not get anywhere, so nothing was tested');
      spawnSync('pkill', ['-9', '-f', join(s.scratch, 'profile')]);
      const { raw, isError } = await answer;
      assert.ok(isError, raw);
      assert.match(raw, /^ERROR: page\.\w+: [^\n]+$/, 'one line that says what ended');
      assert.ok(!raw.includes(portal.IN_ADDRESS), 'a value out of the address of a login step is in the answer');
    } finally {
      await portal.control({ endlessLogin: false });
    }
  });

  test('an address in an error is cut the way a snapshot cuts one', SLOW, async () => {
    // A browser that cannot get to a page names the address it was given, and
    // it does so in the first line, where no log has to be left out.
    const s = await spawnServer({ TAXME_BASE_URL: `http://example:${portal.IN_ADDRESS}@127.0.0.1:1` });
    const { raw, isError } = await s.call('taxme_status');
    assert.ok(isError, raw);
    assert.match(raw, /^ERROR: page\.goto: [^\n]+ http:\/\/127\.0\.0\.1:1\/taxme-npo\/[^\n]+$/, raw);
    assert.ok(!raw.includes(portal.IN_ADDRESS), 'what the address was given to log in with is in the answer');
  });
});

describe('a client that disconnects', () => {
  test('takes the server and its browser down with it', SLOW, async () => {
    human(false);
    const s = await spawnServer({});
    // Any call that needs a page starts the browser.
    assert.equal((await s.call('taxme_status')).data.status, 'login_required');
    const onProfile = () => spawnSync('pgrep', ['-f', join(s.scratch, 'profile')], { encoding: 'utf8' }).stdout.trim();
    assert.notEqual(onProfile(), '', 'the browser should be running before the disconnect');
    const t = Date.now();
    await s.stop();
    // stop() falls back to a kill after five seconds. Leaving unprompted is
    // well inside that, and it is the only thing a real client does.
    assert.ok(Date.now() - t < 4000, `took ${Date.now() - t} ms`);
    assert.equal(await s.exited, 0);
    await new Promise(r => { setTimeout(r, 1500); });
    assert.equal(onProfile(), '', 'a browser is still running on the profile');
  });
});

describe('a browser that goes away', () => {
  test('is started again by the next call, with the session that was saved', SLOW, async () => {
    // The other way round: the browser leaves and the server stays. Chrome
    // crashes, is quit, or the login window is closed. The server held on to
    // the dead browser and answered every later call with Playwright's "has
    // been closed" until somebody restarted it.
    await human(false);   // nobody is there to log in again: the session has to come from the file
    const state = join(scratch, 'state-gone.json');
    writeFileSync(state, JSON.stringify({
      cookies: [{
        name: 'TAXMESESSION', value: portal.SESSION, domain: '127.0.0.1', path: '/',
        expires: -1, httpOnly: false, secure: false, sameSite: 'Lax',
      }],
      origins: [],
    }));
    const s = await spawnServer({ TAXME_STATE: state });
    assert.equal((await s.call('taxme_status')).data.status, 'ok');
    const profile = join(s.scratch, 'profile');
    const onProfile = () => spawnSync('pgrep', ['-f', profile], { encoding: 'utf8' }).stdout.trim();
    assert.notEqual(onProfile(), '', 'the browser should be running before it is killed');
    // Killed, not closed: nothing gets to tidy up, as in a crash.
    spawnSync('pkill', ['-9', '-f', profile]);
    for (let i = 0; i < 100 && onProfile() !== ''; i++) await new Promise(r => { setTimeout(r, 100); });
    assert.equal(onProfile(), '', 'the browser could not be killed, so nothing was tested');
    // The server learns that its browser has gone when the pipe to it closes,
    // which is a moment after the process table says so, and how long that
    // moment is depends on the machine. So it is asked until it answers, for
    // ten seconds at most, and then once more: a restart has to last.
    let again;
    for (const until = Date.now() + 10000; ;) {
      again = await s.call('taxme_status');
      if (again.data.status === 'ok' || Date.now() > until) break;
      await new Promise(r => { setTimeout(r, 250); });
    }
    assert.equal(again.data.status, 'ok', `after the browser went: ${again.raw.slice(0, 200)}`);
    assert.equal((await s.call('taxme_status')).data.status, 'ok', 'the call after the restart');
    assert.notEqual(onProfile(), '', 'no browser was started again');
  });
});

describe('a profile another browser is holding', () => {
  test('clears the stale lock and starts anyway', SLOW, async () => {
    await human(false);
    const profile = join(scratch, 'contended');
    // The first server keeps the profile — the same situation a browser that
    // was killed rather than closed leaves behind.
    const holder = await spawnServer({ TAXME_STATE: join(scratch, 'h.json'), TAXME_PROFILE: profile });
    await holder.call('taxme_status');
    const lockBefore = readlinkSync(join(profile, 'SingletonLock'));

    const second = await spawnServer({ TAXME_STATE: join(scratch, 's.json'), TAXME_PROFILE: profile });
    const { data, isError } = await second.call('taxme_status');
    assert.equal(isError, false, 'the second server could not start a browser at all');
    assert.ok(['ok', 'login_required'].includes(data.status), JSON.stringify(data));
    assert.notEqual(readlinkSync(join(profile, 'SingletonLock')), lockBefore,
      'the lock was never re-taken, so the launch cannot have been the one that healed it');
  });
});
