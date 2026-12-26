// worker/test/job-do.test.ts
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { env, reset, runInDurableObject, runDurableObjectAlarm } from 'cloudflare:test';
import { fetchMock } from './fetch-mock';
import songs from './fixtures/innertube-search-songs.json';
import albums from './fixtures/innertube-search-albums.json';
import artists from './fixtures/innertube-search-artists.json';
import { InnerTube } from '../src/innertube';
import type { JobDO } from '../src/job-do';
import { demoTokens } from '../src/spotify-demo';
import type { JobView } from '@shared/types';

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());
const music = () => fetchMock.get('https://music.youtube.com'); // anonymous search
const tv = () => fetchMock.get('https://www.youtube.com'); // TVHTML5 writes
const data = () => fetchMock.get('https://www.googleapis.com'); // Data API: create + read-back
const sp = () => fetchMock.get('https://api.spotify.com');
const SEARCH = { path: (p: string) => p.startsWith('/youtubei/v1/search'), method: 'POST' as const };
const CREATE = { path: (p: string) => p.startsWith('/youtube/v3/playlists?'), method: 'POST' as const };
const EDIT = { path: (p: string) => p.startsWith('/youtubei/v1/browse/edit_playlist'), method: 'POST' as const };
const q = (needle: string) => (b: unknown) => String(JSON.parse(String(b)).query ?? '').includes(needle); // match a search by its query (t1/t2 run in parallel)
const READBACK = { path: (p: string) => p.startsWith('/youtube/v3/playlistItems?'), method: 'GET' as const };
const pageOf = (vids: string[]) => ({ items: vids.map((videoId) => ({ contentDetails: { videoId } })) });
let added: string[] = []; // videoIds the job sent to browse/edit_playlist; the read-back mock echoes them (D15)
const captureAdds = (opts: { body?: unknown }) => {
  added.push(...JSON.parse(String(opts.body)).actions.map((a: { addedVideoId: string }) => a.addedVideoId));
  return { status: 'STATUS_SUCCEEDED' };
};
const entry = (id: string, name: string, extra: object = {}) => ({
  added_at: '2024-01-01T00:00:00Z',
  is_local: false,
  item: {
    id,
    name,
    type: 'track',
    duration_ms: 293000,
    artists: [{ name: 'Aphex Twin' }],
    album: { name: 'SAW' },
    ...extra,
  },
});
const payload = (id: string) => ({
  id,
  spotify: { clientId: 'c'.repeat(32), access: 'SA', refresh: 'SR', expiresAt: Date.now() + 3600_000 },
  google: { access: 'GA', refresh: 'GR', expiresAt: Date.now() + 3600_000 },
  selection: {
    liked: false,
    likedCount: 0,
    playlists: [{ id: 'P'.repeat(22), name: 'Deep Focus', description: null, isPublic: false, trackCount: 3 }],
    albums: [],
    artists: [],
  },
});

// workerd fires due alarms on its own inside the vitest pool: start()/resume() kick off a real tick immediately.
// So: poll until the job settles, and use runDurableObjectAlarm ONLY to fast-forward alarms scheduled in the future
// (backoff, the 24 h expiry); those are safe because no handler is in flight at that moment.
type Stub = DurableObjectStub<JobDO>;
const until = (stub: Stub, pred: (v: JobView) => boolean) =>
  vi.waitFor(
    async () => {
      const v = await stub.view();
      if (!v || !pred(v)) throw new Error(`not yet: ${v?.status}`);
    },
    { timeout: 10_000, interval: 25 },
  );
const settle = (stub: Stub) => until(stub, (v) => v.status === 'done' || v.status === 'failed');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('JobDO', () => {
  const id = 'job0000000000000000000001a';
  let stub: Stub;
  beforeEach(async () => {
    await reset();
    stub = env.JOB.get(env.JOB.idFromName(id + Math.random()));
    added = [];
  }); // reset(): KV is shared across tests in this pool; the match cache must not leak between cases

  it('moves a playlist end to end, lists review items, wipes spotify tokens on finish, yt tokens after 24 h, everything after 7 days', async () => {
    sp()
      .intercept({ path: (p) => p.startsWith(`/v1/playlists/${'P'.repeat(22)}/items`) })
      .reply(200, {
        total: 3,
        next: null,
        items: [
          entry('t1', 'Xtal'),
          entry('t2', 'Nothing Will Match This Zzz'),
          {
            added_at: null,
            is_local: true,
            item: {
              id: null,
              name: 'demo_v3.mp3',
              type: 'track',
              duration_ms: 1000,
              artists: [{ name: 'me' }],
              is_local: true,
            },
          },
        ],
      });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    music()
      .intercept({ ...SEARCH, body: q('Zzz') })
      .reply(200, { contents: {} })
      .times(2); // songs, then the videos fallback → nothing
    data().intercept(CREATE).reply(200, { id: 'PLnew' });
    tv().intercept(EDIT).reply(200, captureAdds);
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added)); // verify pass sees everything → done
    await stub.start(payload(id));
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.items[0]).toMatchObject({
      name: 'Deep Focus',
      status: 'done',
      ytId: 'PLnew',
      moved: 1,
      review: 2,
      total: 3,
    });
    expect(v.totals).toMatchObject({ tracks: 3, moved: 1, review: 2 });
    expect(v.recent.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['read', 'match', 'review', 'create', 'add', 'verify']),
    ); // the live feed
    expect(v.covers).toHaveLength(1); // the cover wall: one confident match
    expect(v.review.map((r) => r.reason).sort()).toEqual(['local_file', 'no_match'].sort());
    expect(v.ytConnected).toBe(true);
    await runInDurableObject(stub, (_, state) => {
      const row = state.storage.sql.exec('SELECT spotify_tokens, yt_tokens FROM job').one();
      expect(row.spotify_tokens).toBeNull();
      expect(row.yt_tokens).not.toBeNull();
    });
    expect(await env.MATCH_CACHE.get('m1:aphex twin|xtal')).toMatch(/^[\w-]{11}$/);
    // retention: the alarm drops the YouTube tokens 24 h after the finish and the whole record 7 days after
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec('UPDATE job SET finished_at = ?', Date.now() - 25 * 3600_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_, state) => {
      expect(state.storage.sql.exec('SELECT yt_tokens FROM job').one().yt_tokens).toBeNull();
    });
    expect((await stub.view())!.ytConnected).toBe(false);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec('UPDATE job SET finished_at = ?', Date.now() - 8 * 24 * 3600_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.view()).toBeNull();
  });

  it('backs off on throttling and resumes where it stopped', async () => {
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Xtal')] });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, '<html>throttled</html>');
    await stub.start(payload(id));
    await until(stub, (v) => v.throttledUntil !== null); // one tick did fetch + first search → throttled → backoff alarm armed for +5 s
    expect((await stub.view())!.status).toBe('running');
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    data().intercept(CREATE).reply(200, { id: 'PLnew' });
    tv().intercept(EDIT).reply(200, captureAdds);
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added));
    await runInDurableObject(stub, (_, state) => state.storage.sql.exec('UPDATE job SET throttled_until = 0'));
    expect(await runDurableObjectAlarm(stub)).toBe(true); // fast-forward the backoff alarm (nothing in flight while throttled)
    await settle(stub);
    expect((await stub.view())!.status).toBe('done');
  });

  it('passes over a refused playlist, moves the rest, and tries again once the wait is over', async () => {
    const log = vi.spyOn(console, 'log');
    const logged = (evt: string) =>
      log.mock.calls
        .map(String)
        .filter((l) => l.includes(`"${evt}"`))
        .map((l) => JSON.parse(l));
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Xtal')] })
      .times(2);
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    music()
      .intercept({ ...SEARCH, body: (b) => JSON.parse(String(b)).query === 'Aphex Twin' })
      .reply(200, artists);
    tv()
      .intercept({ path: (p) => p.startsWith('/youtubei/v1/subscription/subscribe'), method: 'POST' })
      .reply(200, {});
    const refusal = { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted' };
    let creates = 0;
    data()
      .intercept(CREATE)
      .reply(429, () => (creates++, { error: { ...refusal, errors: [{ reason: 'rateLimitExceeded' }] } })); // once: a second try fails on the un-mocked fetch
    const p = payload(id);
    const [first] = p.selection.playlists;
    await stub.start({
      ...p,
      selection: {
        ...p.selection,
        playlists: [first!, { ...first!, id: 'Q'.repeat(22), name: 'Second' }],
        artists: [{ id: 'R1', name: 'Aphex Twin' }],
      },
    });
    await until(stub, (v) => v.throttledUntil !== null);
    const v = (await stub.view())!;
    expect(creates).toBe(1); // the second playlist did not spend another 50 units on the same answer
    expect(v.status).toBe('running');
    expect(v.items.map((i) => [i.matched, i.status])).toEqual([
      [1, 'matching'],
      [1, 'matching'],
      [0, 'done'],
    ]);
    expect(v.playlistLimit!.daily).toBe(false);
    expect(v.playlistLimit!.until - Date.now()).toBeGreaterThan(55 * 60_000);
    expect(logged('playlist_refused')).toEqual([
      expect.objectContaining({
        limit: 'account',
        httpStatus: 429,
        detail: 'rateLimitExceeded · RESOURCE_EXHAUSTED · Resource has been exhausted',
        waitMinutes: 60,
        playlistsCreated: 0,
        playlistsRefused: 1,
        playlistsWaiting: 2,
        quotaUnits: 50,
      }),
    ]);

    // a pause and resume does not spend a try either
    await stub.pause();
    await stub.resume();
    await until(stub, (v) => v.throttledUntil !== null);
    expect(creates).toBe(1);

    let n = 0;
    data()
      .intercept(CREATE)
      .reply(200, () => ({ id: `PL${++n}` }))
      .times(2);
    tv().intercept(EDIT).reply(200, captureAdds).times(2);
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added))
      .times(2);
    await runInDurableObject(stub, (_, state) =>
      state.storage.sql.exec('UPDATE job SET throttled_until = 0, create_after = 0'),
    );
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await settle(stub);
    const done = (await stub.view())!;
    expect(done.status).toBe('done');
    expect(done.playlistLimit).toBeNull();
    expect(done.totals.moved).toBe(3);
    expect(logged('job_done')[0]).toMatchObject({
      playlistsCreated: 2,
      playlistsRefused: 1,
      playlistsWaiting: 0,
      quotaUnits: 152, // three creates and two read-backs
    });
    log.mockRestore();
  });

  it('gives a job YouTube has refused a playlist three days, any other one day, and says how far it got', async () => {
    await stub.start(payload(id));
    await stub.pause();
    await sleep(50);
    const age = (hours: number, refused: number) =>
      runInDurableObject(stub, (_, state) =>
        state.storage.sql.exec(
          "UPDATE job SET status = 'paused', create_refused = ?, created_at = ?",
          refused,
          Date.now() - hours * 3600_000,
        ),
      );
    await age(71, 1);
    await runDurableObjectAlarm(stub);
    expect((await stub.view())!.status).toBe('paused');
    const log = vi.spyOn(console, 'log');
    await age(73, 1);
    await runDurableObjectAlarm(stub);
    expect((await stub.view())!).toMatchObject({ status: 'failed', failure: 'timeout' });
    const failed = JSON.parse(log.mock.calls.map(String).find((l) => l.includes('"job_failed"'))!);
    log.mockRestore();
    expect(failed).toMatchObject({ failure: 'timeout', tracks: 3, moved: 0, playlistsRefused: 1, playlistsWaiting: 1 });
    await age(25, 0);
    await runDurableObjectAlarm(stub);
    expect((await stub.view())!.status).toBe('failed');
  });

  it('adds the newer columns to a job already under way', async () => {
    await stub.start(payload(id));
    await stub.pause();
    await runInDurableObject(stub, (instance, state) => {
      for (const c of ['create_after', 'create_limit', 'create_refused', 'first_refused_at', 'created_lists', 'units'])
        state.storage.sql.exec(`ALTER TABLE job DROP COLUMN ${c}`);
      state.storage.sql.exec('ALTER TABLE item DROP COLUMN blocked');
      new (instance.constructor as new (s: DurableObjectState, e: unknown) => unknown)(state, env);
      expect(state.storage.sql.exec('SELECT create_after, create_refused, units FROM job').one()).toMatchObject({
        create_after: null,
        create_refused: 0,
      });
      expect(state.storage.sql.exec('SELECT blocked FROM item').one()).toEqual({ blocked: 0 });
    });
  });

  it('pause stops work; resume continues; resolve writes; disconnect wipes and revokes the yt token', async () => {
    // No Spotify interceptor yet: the first native tick fails on the un-mocked fetch, re-arms +5 s, and the item is still `queued`.
    await stub.start(payload(id));
    await stub.pause();
    await sleep(50); // let the failing tick (if any) finish
    await runDurableObjectAlarm(stub); // whichever alarm is armed (retry or the 24 h expiry) → paused branch → re-arms expiry, moves nothing
    expect((await stub.view())!.status).toBe('paused');
    expect((await stub.view())!.items[0]!.status).toBe('queued');
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Nothing Will Match This Zzz')] });
    music()
      .intercept({ ...SEARCH, body: q('Zzz') })
      .reply(200, { contents: {} })
      .times(2);
    data().intercept(CREATE).reply(200, { id: 'PLnew' }); // nothing matched → verify has nothing to read back → no READBACK mock needed
    await stub.resume();
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.review.length).toBe(1);
    tv()
      .intercept({ ...EDIT, body: (b) => JSON.parse(String(b)).actions[0].addedVideoId === 'abcdefghijk' })
      .reply(200, { status: 'STATUS_SUCCEEDED' });
    expect(await stub.resolve(v.review[0]!.id, { action: 'manual', videoId: 'abcdefghijk' })).toEqual({ ok: true });
    expect((await stub.view())!.totals.moved).toBe(1);
    // a fix made while the playlist is still matching is 'matched', counted as found until the write pass adds it
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec("UPDATE item SET status = 'matching'");
      state.storage.sql.exec("UPDATE track SET status = 'review' WHERE status = 'moved'");
    });
    const again = (await stub.view())!;
    expect(await stub.resolve(again.review[0]!.id, { action: 'manual', videoId: 'abcdefghijk' })).toEqual({ ok: true });
    expect((await stub.view())!.totals).toMatchObject({ moved: 0, matched: 1 });
    let revoked = '';
    fetchMock
      .get('https://oauth2.googleapis.com')
      .intercept({ path: '/revoke', method: 'POST' })
      .reply(200, (o) => {
        revoked = String(o.body);
        return {};
      });
    await stub.disconnect();
    expect(revoked).toBe('token=GR');
    expect((await stub.view())!.ytConnected).toBe(false);
    expect(await stub.resolve(v.review[0]!.id, { action: 'skip' })).toEqual({ ok: false, error: 'not_reviewable' });
  });

  it('reads back after writing and re-drives a silent no-op until it converges (D15)', async () => {
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Xtal')] });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    data().intercept(CREATE).reply(200, { id: 'PLnew' });
    tv().intercept(EDIT).reply(200, captureAdds).times(2); // first add "succeeds" but…
    data().intercept(READBACK).reply(200, pageOf([])); // …the read-back shows nothing (the measured failure mode)
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added)); // after the re-drive it is there
    await stub.start(payload(id));
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.totals.moved).toBe(1);
    expect(v.review.length).toBe(0);
    expect(added.length).toBe(2); // written twice
    await runInDurableObject(stub, (_, state) => {
      expect(
        (state.storage.sql.exec('SELECT verify_passes FROM item').one() as { verify_passes: number }).verify_passes,
      ).toBe(2);
    });
  });

  it('gives up after MAX_VERIFY_PASSES and lists the song as write_failed', async () => {
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Xtal')] });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    data().intercept(CREATE).reply(200, { id: 'PLnew' });
    tv().intercept(EDIT).reply(200, captureAdds).times(4);
    data().intercept(READBACK).reply(200, pageOf([])).times(4); // never shows up
    await stub.start(payload(id));
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.review[0]).toMatchObject({ reason: 'write_failed', actionable: true });
    expect(v.totals.writeFailed).toBe(1);
  });

  it('adds a review choice made while its playlist is being verified', async () => {
    await stub.start(payload(id));
    await vi.waitFor(() =>
      runInDurableObject(stub, (_, state) => {
        if (!state.storage.sql.exec('SELECT attempt FROM job').one().attempt) throw new Error('first tick not done');
      }),
    );
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE item SET fetched = 1, status = 'verifying', yt_id = 'PL1'");
      sql.exec(`INSERT INTO track (item_id, pos, name, artists, status, video_id, yt_pl)
        SELECT id, 0, 'One', '["x"]', 'moved', 'aaaaaaaaaaa', 'PL1' FROM item`);
      sql.exec(`INSERT INTO track (item_id, pos, name, artists, status, reason)
        SELECT id, 1, 'Two', '["x"]', 'review', 'no_match' FROM item`);
    });
    added = ['aaaaaaaaaaa'];
    const choice = (await stub.view())!.review[0]!;
    expect(await stub.resolve(choice.id, { action: 'manual', videoId: 'bbbbbbbbbbb' })).toEqual({ ok: true });
    tv().intercept(EDIT).reply(200, captureAdds);
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added))
      .times(2);
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec('UPDATE job SET attempt = 0, throttled_until = 0');
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await settle(stub);
    expect(added).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb']);
    expect((await stub.view())!).toMatchObject({ status: 'done', totals: { moved: 2, matched: 0, review: 0 } });
  });

  it('likes a new pick for a liked song whose first video was gone', async () => {
    await stub.start(payload(id));
    await vi.waitFor(() =>
      runInDurableObject(stub, (_, state) => {
        if (!state.storage.sql.exec('SELECT attempt FROM job').one().attempt) throw new Error('first tick not done');
      }),
    );
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE item SET kind = 'liked', fetched = 1, status = 'verifying', yt_id = 'PL1'");
      sql.exec(`INSERT INTO track (item_id, pos, name, artists, status, reason, liked)
        SELECT id, 0, 'One', '["x"]', 'review', 'write_failed', 2 FROM item`);
    });
    const choice = (await stub.view())!.review[0]!;
    expect(await stub.resolve(choice.id, { action: 'manual', videoId: 'bbbbbbbbbbb' })).toEqual({ ok: true });
    tv().intercept(EDIT).reply(200, captureAdds);
    tv()
      .intercept({ path: (p) => p.startsWith('/youtubei/v1/like/like'), method: 'POST' })
      .reply(200, {}); // afterEach fails the test if this like is never sent
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added))
      .times(2); // the mirror, then the likes
    await runInDurableObject(stub, (_, state) => {
      state.storage.sql.exec('UPDATE job SET attempt = 0, throttled_until = 0');
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await settle(stub);
    expect((await stub.view())!).toMatchObject({ status: 'done', totals: { moved: 1, review: 0 } });
  });

  it('sends a collapsed match to review instead of silently merging it (D16)', async () => {
    // the measured case: the same song on two albums (two Spotify ids) → one YouTube video
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, {
        total: 2,
        next: null,
        items: [entry('t1', 'Xtal'), entry('t2', 'Xtal', { album: { name: 'Some Compilation' } })],
      });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs)
      .times(2); // both miss the cache at the same moment (parallel) and land on the same best video
    data().intercept(CREATE).reply(200, { id: 'PLnew' });
    tv().intercept(EDIT).reply(200, captureAdds);
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added));
    await stub.start(payload(id));
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.totals).toMatchObject({ moved: 1, review: 1, collapsed: 1 });
    expect(v.review[0]).toMatchObject({ reason: 'duplicate_match', collidesWith: 'Xtal' });
    expect(v.review[0]!.suggestion?.videoId).toMatch(/^[\w-]{11}$/); // "Use closest" adds it anyway
  });

  it('fails cleanly on expired YouTube auth and wipes both tokens', async () => {
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Xtal')] });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    data()
      .intercept(CREATE)
      .reply(401, { error: { code: 401, message: 'Invalid Credentials' } }); // token revoked: the first authenticated call fails
    await stub.start(payload(id));
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('failed');
    expect(v.failure).toBe('auth_expired');
    expect(v.ytConnected).toBe(false);
  });

  it('fails as no_channel, not an expired sign-in, when the Google account has no YouTube channel', async () => {
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/playlists/') })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Xtal')] });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    data()
      .intercept(CREATE)
      .reply(401, { error: { code: 401, errors: [{ reason: 'youtubeSignupRequired' }], message: 'Unauthorized' } });
    await stub.start(payload(id));
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('failed');
    expect(v.failure).toBe('no_channel');
  });

  it('asks for a new sign-in when Spotify refuses the refresh token (invalid_grant) instead of retrying', async () => {
    fetchMock
      .get('https://accounts.spotify.com')
      .intercept({ path: '/api/token', method: 'POST' })
      .reply(400, { error: 'invalid_grant', error_description: 'Refresh token revoked' });
    const p = payload(id);
    p.spotify.expiresAt = Date.now(); // due for a refresh on the first Spotify call
    await stub.start(p);
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('failed');
    expect(v.failure).toBe('auth_expired');
  });

  it('fails just the item when Spotify refuses a playlist (403 on playlists owned by others in Development Mode)', async () => {
    const other = 'Q'.repeat(22);
    sp()
      .intercept({ path: (p) => p.startsWith(`/v1/playlists/${'P'.repeat(22)}/items`) })
      .reply(200, { total: 1, next: null, items: [entry('t1', 'Xtal')] });
    sp()
      .intercept({ path: (p) => p.startsWith(`/v1/playlists/${other}/items`) })
      .reply(403, { error: { status: 403, message: 'Forbidden' } });
    music()
      .intercept({ ...SEARCH, body: q('Xtal') })
      .reply(200, songs);
    data().intercept(CREATE).reply(200, { id: 'PLnew' });
    tv().intercept(EDIT).reply(200, captureAdds);
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added));
    const p = payload(id);
    p.selection.playlists.push({
      id: other,
      name: 'Somebody else’s mix',
      description: null,
      isPublic: true,
      trackCount: 75,
    });
    await stub.start(p);
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.items.map((i) => i.status)).toEqual(['done', 'failed']);
    expect(v.items[1]).toMatchObject({ review: 1, moved: 0 });
    expect(v.review.find((r) => r.reason === 'not_accessible')).toMatchObject({
      title: 'Somebody else’s mix',
      itemName: 'Playlists',
      actionable: false,
    });
  });

  it('continues a full playlist in "<name> (2)" and verifies each part', async () => {
    // No Spotify interceptor: the first native tick backs off on the un-mocked fetch; seed a playlist at YouTube's cap meanwhile.
    await stub.start(payload(id));
    await vi.waitFor(() =>
      runInDurableObject(stub, (_, state) => {
        if (!state.storage.sql.exec('SELECT attempt FROM job').one().attempt) throw new Error('first tick not done');
      }),
    );
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE item SET fetched = 1, status = 'writing', yt_id = 'PL1'");
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
         INSERT INTO track (item_id, pos, name, artists, status, video_id, yt_pl)
         SELECT (SELECT id FROM item), i, 'x', 'y', 'moved', printf('v%010d', i), 'PL1' FROM n`,
      );
      sql.exec(
        "INSERT INTO track (item_id, pos, name, artists, status, video_id) SELECT id, 5000, 'Xtal', 'Aphex Twin', 'matched', 'abcdefghijk' FROM item",
      );
      sql.exec('UPDATE job SET attempt = 0, throttled_until = 0');
    });
    data()
      .intercept({ ...CREATE, body: (b) => JSON.parse(String(b)).snippet.title === 'Deep Focus (2)' })
      .reply(200, { id: 'PL2' });
    tv()
      .intercept({ ...EDIT, body: (b) => JSON.parse(String(b)).playlistId === 'PL2' })
      .reply(200, captureAdds);
    data()
      .intercept({ ...READBACK, path: (p) => p.includes('playlistId=PL1') })
      .reply(200, pageOf(Array.from({ length: 5000 }, (_, i) => `v${String(i).padStart(10, '0')}`)));
    data()
      .intercept({ ...READBACK, path: (p) => p.includes('playlistId=PL2') })
      .reply(200, () => pageOf(added));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.totals).toMatchObject({ moved: 5001, review: 0 });
    expect(added).toEqual(['abcdefghijk']);
  });

  it('writes and re-drives batches past SQLite’s 100 bound variables', async () => {
    await stub.start(payload(id));
    await vi.waitFor(() =>
      runInDurableObject(stub, (_, state) => {
        if (!state.storage.sql.exec('SELECT attempt FROM job').one().attempt) throw new Error('first tick not done');
      }),
    );
    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE item SET fetched = 1, status = 'writing', yt_id = 'PL1'");
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 149)
         INSERT INTO track (item_id, pos, name, artists, status, video_id)
         SELECT (SELECT id FROM item), i, 'x', 'y', 'matched', printf('v%010d', i) FROM n`,
      );
      sql.exec('UPDATE job SET attempt = 0, throttled_until = 0');
    });
    tv().intercept(EDIT).reply(200, captureAdds).times(4); // 100 + 50, then the re-drive of all 150
    data().intercept(READBACK).reply(200, pageOf([])); // first read-back: every song missing → 150 ids marked for redo
    data()
      .intercept(READBACK)
      .reply(200, () => pageOf(added));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.totals).toMatchObject({ moved: 150, review: 0 });
    expect(added).toHaveLength(300);
  });

  it('skips the like of a song YouTube no longer has, on the first pass and on a re-drive, and finishes', async () => {
    const LIKE = (id: string) => ({
      path: (p: string) => p.startsWith('/youtubei/v1/like/like'),
      method: 'POST' as const,
      body: (b: string) => JSON.parse(b).target.videoId === id,
    });
    const gone = { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } };
    const log = vi.spyOn(console, 'log');
    const [ok, dead, later] = ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'];
    sp()
      .intercept({ path: (p) => p.startsWith('/v1/me/tracks') })
      .reply(200, { total: 3, next: null, items: [entry('t1', 'One'), entry('t2', 'Two'), entry('t3', 'Three')] });
    await env.MATCH_CACHE.put('m1:aphex twin|one', ok!);
    await env.MATCH_CACHE.put('m1:aphex twin|two', dead!);
    await env.MATCH_CACHE.put('m1:aphex twin|three', later!);
    data().intercept(CREATE).reply(200, { id: 'PLnew' });
    tv().intercept(EDIT).reply(200, captureAdds);
    tv().intercept(LIKE(ok!)).reply(200, {});
    tv().intercept(LIKE(dead!)).reply(404, gone); // once: a second ask for it would be an un-mocked fetch
    tv().intercept(LIKE(later!)).reply(200, {}); // accepted, but missing from the read-back
    tv().intercept(LIKE(later!)).reply(404, gone); // gone by the re-drive
    const readBack = (list: string) => ({ ...READBACK, path: (p: string) => p.includes(`playlistId=${list}`) });
    data()
      .intercept(readBack('PLnew'))
      .reply(200, () => pageOf(added))
      .times(2);
    data()
      .intercept(readBack('LL'))
      .reply(200, pageOf([ok!]))
      .times(2);
    const p = payload(id);
    await stub.start({ ...p, selection: { ...p.selection, liked: true, likedCount: 3, playlists: [] } });
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.totals).toMatchObject({ tracks: 3, moved: 3, review: 0 }); // all three are in the mirror playlist
    expect(v.recent.filter((e) => e.sub?.startsWith('not liked')).map((e) => e.text)).toEqual([
      'Aphex Twin · Two',
      'Aphex Twin · Three',
    ]);
    // the dead matches leave the shared cache, the good one stays
    const cached = await Promise.all(['one', 'two', 'three'].map((k) => env.MATCH_CACHE.get(`m1:aphex twin|${k}`)));
    expect(cached).toEqual([ok, null, null]);
    const done = log.mock.calls.map(String).find((l) => l.includes('"job_done"'))!;
    log.mockRestore();
    expect(JSON.parse(done)).toMatchObject({ likesGone: 2 });
  });

  it('fails just the artist or album YouTube no longer has, and says so for a review choice', async () => {
    const gone = { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } };
    const post = (path: string) => ({
      path: (p: string) => p.startsWith(`/youtubei/v1/${path}`),
      method: 'POST' as const,
    });
    const noPlaylistId = JSON.parse(JSON.stringify(albums, (k, v) => (k === 'playlistId' ? undefined : v)));
    music().intercept(SEARCH).reply(200, albums);
    const album = (await new InnerTube(null).searchAlbums('x'))[0]!;
    const pick = { name: album.title, artist: 'Aphex Twin' };
    music().intercept(SEARCH).reply(200, albums);
    tv().intercept(post('like/like')).reply(404, gone); // the album's playlist is gone
    music().intercept(SEARCH).reply(200, noPlaylistId);
    music().intercept(post('browse')).reply(404, gone); // and so is the page that would name it
    music().intercept(SEARCH).reply(200, artists);
    tv().intercept(post('subscription/subscribe')).reply(404, gone);
    const p = payload(id);
    await stub.start({
      ...p,
      selection: {
        ...p.selection,
        playlists: [],
        albums: [
          { id: 'A1', ...pick },
          { id: 'A2', ...pick },
        ],
        artists: [{ id: 'R1', name: 'Aphex Twin' }],
      },
    });
    await settle(stub);
    const v = (await stub.view())!;
    expect(v.status).toBe('done');
    expect(v.items.map((i) => i.status)).toEqual(['failed', 'failed', 'failed']);

    await runInDurableObject(stub, (_, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT INTO item (id, ord, kind, name, status, yt_id) VALUES ('liked', 9, 'liked', 'Liked', 'done', 'PL1')",
      );
      sql.exec(
        `INSERT INTO track (item_id, pos, name, artists, status, reason) VALUES ('liked', 0, 'One', '["x"]', 'review', 'no_match')`,
      );
    });
    const song = (await stub.view())!.review.find((r) => r.title === 'One')!;
    tv().intercept(post('like/like')).reply(404, gone);
    expect(await stub.resolve(song.id, { action: 'manual', videoId: 'bbbbbbbbbbb' })).toEqual({
      ok: false,
      error: 'video_gone',
    });
    expect((await stub.view())!.review.some((r) => r.id === song.id)).toBe(true); // still there to choose another
  });

  it('reads the built-in demo library when the job carries demo tokens', async () => {
    const p = payload(id);
    p.spotify = demoTokens('deadbeef'.repeat(4));
    p.selection.playlists = [
      { id: 'demolatenights00000000', name: 'Late nights', description: null, isPublic: false, trackCount: 5 },
    ];
    await stub.start(p); // no Spotify mock is registered and net connect is off: the tracks can only come from spotify-demo.ts
    await until(stub, (v) => v.totals.tracks === 5);
    await stub.pause();
  });
  it('rejects oversize selections up front', async () => {
    expect(
      await stub.start({
        ...payload(id),
        selection: { liked: true, likedCount: 30000, playlists: [], albums: [], artists: [] },
      }),
    ).toEqual({ ok: false, error: 'too_large' });
    expect(await stub.view()).toBeNull();
  });
});
