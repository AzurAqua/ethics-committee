import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  applyAction, candlelightCap, cellState, emptyRecord, legalActions, normalizeCandlelight, toggleCandlelight
} from '../src/tracks.js';

test('both ends can advance and retreat without skipping a cell', () => {
  let record = emptyRecord();
  assert.deepEqual(legalActions(record, 0, 1), ['light']);
  assert.deepEqual(legalActions(record, 0, 30), ['gray']);
  assert.deepEqual(legalActions(record, 0, 2), []);
  record = applyAction(record, 0, 1, 'light');
  record = applyAction(record, 0, 30, 'gray');
  assert.deepEqual([1, 2, 29, 30].map((cell) => legalActions(record, 0, cell)), [
    ['unlight'], ['light'], ['gray'], ['ungray']
  ]);
  record = applyAction(record, 0, 30, 'ungray');
  record = applyAction(record, 0, 1, 'unlight');
  assert.deepEqual(record.lit, [0, 0, 0, 0]);
  assert.deepEqual(record.grey, [0, 0, 0, 0]);
  assert.throws(() => applyAction(record, 0, 2, 'light'));
});

test('only the last empty cell offers a choice and a filled track can still retreat', () => {
  const record = { lit: [0, 0, 0, 7], grey: [0, 0, 0, 7], revision: 14 };
  assert.deepEqual(legalActions(record, 3, 8), ['light', 'gray']);
  const left = applyAction(record, 3, 8, 'light');
  const right = applyAction(record, 3, 8, 'gray');
  assert.equal(cellState(left, 3, 8), 'lit');
  assert.equal(cellState(right, 3, 8), 'grey');
  assert.deepEqual(legalActions(left, 3, 8), ['unlight']);
  assert.deepEqual(legalActions(right, 3, 8), ['ungray']);
  assert.deepEqual(right.grey.slice(0, 3), [0, 0, 0]);
});

test('candlelight follows the humanity track and preserves freely toggled cells', () => {
  const empty = emptyRecord();
  assert.equal(candlelightCap(empty), 0);
  assert.deepEqual(empty.candlelight, []);

  const revealed = applyAction(empty, 3, 1, 'light');
  assert.equal(candlelightCap(revealed), 10);
  assert.deepEqual(revealed.candlelight, Array(10).fill(true));

  let record = revealed;
  for (const cell of [10, 1, 5]) {
    const next = toggleCandlelight(record, cell);
    assert.deepEqual(next.candlelight, record.candlelight.map((lit, index) => index === cell - 1 ? !lit : lit));
    assert.equal(next.revision, record.revision + 1);
    record = next;
  }
  assert.deepEqual(revealed.candlelight, Array(10).fill(true));
  record = toggleCandlelight(record, 5);
  assert.equal(record.candlelight[4], true);
  assert.deepEqual(applyAction(record, 0, 1, 'light').candlelight, record.candlelight);
  assert.deepEqual(applyAction(record, 3, 15, 'gray').candlelight, record.candlelight);

  const grown = applyAction(record, 3, 2, 'light');
  assert.deepEqual(grown.candlelight, [...record.candlelight, true]);
  const trimmed = applyAction(toggleCandlelight(grown, 11), 3, 2, 'unlight');
  assert.deepEqual(trimmed.candlelight, record.candlelight);
  assert.deepEqual(applyAction(trimmed, 3, 2, 'light').candlelight, grown.candlelight);

  const hidden = applyAction(trimmed, 3, 1, 'unlight');
  assert.equal(candlelightCap(hidden), 0);
  assert.deepEqual(hidden.candlelight, []);
  assert.deepEqual(applyAction(hidden, 3, 1, 'light').candlelight, Array(10).fill(true));
});

test('candlelight normalizes legacy records and rejects cells outside the active cap', () => {
  const legacy = { lit: [0, 0, 0, 15], grey: [0, 0, 0, 0], revision: 15 };
  assert.equal(candlelightCap(legacy), 24);
  assert.deepEqual(normalizeCandlelight(legacy), Array(24).fill(true));
  assert.deepEqual(normalizeCandlelight({ ...legacy, candlelight: [false, null] }), [false, ...Array(23).fill(true)]);
  assert.equal(toggleCandlelight(legacy, 24).candlelight[23], false);
  for (const cell of [0, -1, 25, 1.5, '2', null]) {
    assert.throws(() => toggleCandlelight(legacy, cell), /该烛光格不存在/);
  }
  assert.throws(() => toggleCandlelight(emptyRecord(), 1), /该烛光格不存在/);
});

const player = '00000000-0000-0000-0000-000000000001';
const other = '00000000-0000-0000-0000-000000000002';
const unverified = '00000000-0000-0000-0000-000000000003';
const migrations = new URL('../supabase/migrations/', import.meta.url);

async function applyMigration(db, file) {
  await db.exec(await readFile(new URL(file, migrations), 'utf8'));
}

async function setupRecords(db) {
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key, email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as
      'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
    grant usage on schema auth to authenticated;
    insert into auth.users values ('${player}', now()), ('${other}', now()), ('${unverified}', null);
  `);
  await applyMigration(db, '20261104000000_player_records.sql');
}

test('production SQL isolates player records and rejects stale or illegal changes', async () => {
  const db = new PGlite();
  try {
    await setupRecords(db);
    await applyMigration(db, '20261207120000_candlelight.sql');
    const identity = (id) => db.query("select set_config('request.jwt.claim.sub', $1, false)", [id]);
    const mutation = async (track, cell, action, revision, expectedPlayer = player) => (
      await db.query('select public.apply_track_action($1, $2, $3, $4, $5) as result',
        [track, cell, action, revision, expectedPlayer])
    ).rows[0].result;
    const records = () => db.query('select player_id, lit, grey, revision from public.player_records');

    await db.exec('set role anon');
    await assert.rejects(records);
    await assert.rejects(() => mutation(1, 1, 'light', 0));
    await db.exec('set role authenticated');
    await identity(unverified);
    await assert.rejects(() => mutation(1, 1, 'light', 0, unverified), /Verified account/);
    await identity(player);
    assert.deepEqual(await mutation(1, 1, 'light', 0), {
      lit: [1, 0, 0, 0], grey: [0, 0, 0, 0], candlelight: [], revision: 1, conflict: false
    });
    assert.deepEqual(await mutation(1, 30, 'gray', 0), {
      lit: [1, 0, 0, 0], grey: [0, 0, 0, 0], candlelight: [], revision: 1, conflict: true
    });
    await assert.rejects(() => mutation(1, 3, 'light', 1), /legal boundary/);
    await assert.rejects(() => db.query('update public.player_records set revision = 0'));
    const updated = await mutation(4, 15, 'gray', 1);
    assert.deepEqual(updated.grey, [0, 0, 0, 1]);
    assert.equal(updated.revision, 2);
    await identity(other);
    assert.equal((await records()).rows.length, 0);
    await assert.rejects(() => mutation(1, 30, 'gray', 0), /Verified account/);
    await mutation(1, 30, 'gray', 0, other);
    assert.deepEqual((await records()).rows.map((row) => row.player_id), [other]);
    await identity(player);
    assert.deepEqual((await records()).rows.map((row) => row.player_id), [player]);
    assert.equal((await records()).rows[0].revision, 2);
  } finally {
    await db.close();
  }
});

test('candlelight SQL backfills safely and shares track revision and access controls', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await setupRecords(db);
  await db.query('insert into public.player_records (player_id, lit, grey, revision) values ($1, $2, $3, $4)', [
    player, [1, 0, 0, 2], [0, 1, 0, 2], 7
  ]);
  const migration = '20261207120000_candlelight.sql';
  await applyMigration(db, migration);
  const getRecord = async (id) => (await db.query(
    'select lit, grey, candlelight, revision from public.player_records where player_id = $1', [id]
  )).rows[0];
  const initial = { lit: [1, 0, 0, 2], grey: [0, 1, 0, 2], candlelight: Array(11).fill(true), revision: 7 };
  assert.deepEqual(await getRecord(player), initial);

  const identity = (id) => db.query("select set_config('request.jwt.claim.sub', $1, false)", [id]);
  const toggle = async (cell, revision, owner = player) => (await db.query(
    'select public.toggle_candlelight($1, $2, $3) as result', [cell, revision, owner]
  )).rows[0].result;
  const apply = async (cell, action, revision) => (await db.query(
    'select public.apply_track_action(4, $1, $2, $3, $4) as result', [cell, action, revision, player]
  )).rows[0].result;

  await db.exec('set role anon');
  await assert.rejects(() => toggle(1, 7), { code: '42501', message: /permission denied/ });
  await db.exec('set role authenticated');
  await assert.rejects(() => toggle(1, 7), /Verified account/);
  await identity(unverified);
  await assert.rejects(() => toggle(1, 0, unverified), /Verified account/);
  await identity(other);
  await assert.rejects(() => toggle(1, 7), /Verified account/);
  await assert.rejects(() => toggle(1, 0, other), /Invalid cell/);
  await identity(player);

  const dimmed = initial.candlelight.slice();
  dimmed[10] = false;
  assert.deepEqual(await toggle(11, 7), { ...initial, candlelight: dimmed, revision: 8, conflict: false });
  dimmed[0] = false;
  const latest = { ...initial, candlelight: dimmed, revision: 9 };
  assert.deepEqual(await toggle(1, 8), { ...latest, conflict: false });
  assert.deepEqual(await toggle(5, 8), { ...latest, conflict: true });
  assert.deepEqual(await apply(3, 'light', 8), { ...latest, conflict: true });
  for (const cell of [0, 12, null]) {
    await assert.rejects(() => toggle(cell, 9), { code: '22023', message: /Invalid cell/ });
  }
  assert.deepEqual(await getRecord(player), latest);

  await db.exec('reset role');
  await db.query('insert into public.player_records (player_id, lit, candlelight) values ($1, $2, $3), ($4, $5, $6)', [
    other, [0, 0, 0, 1], [false, true], unverified, [0, 0, 0, 0], [false]
  ]);
  await applyMigration(db, migration);
  assert.deepEqual(await getRecord(player), latest);
  assert.deepEqual((await getRecord(other)).candlelight, [false, ...Array(9).fill(true)]);
  assert.deepEqual((await getRecord(unverified)).candlelight, []);

  await db.exec('set role authenticated');
  assert.deepEqual(await apply(3, 'light', 9), {
    ...latest, lit: [1, 0, 0, 3], candlelight: [...dimmed, true], revision: 10, conflict: false
  });
  assert.deepEqual(await apply(3, 'unlight', 10), { ...latest, revision: 11, conflict: false });
  assert.deepEqual((await apply(2, 'unlight', 11)).candlelight, dimmed.slice(0, 10));
  assert.deepEqual((await apply(1, 'unlight', 12)).candlelight, []);
  await assert.rejects(() => toggle(1, 13), /Invalid cell/);
  assert.deepEqual((await apply(1, 'light', 13)).candlelight, Array(10).fill(true));
  assert.equal((await toggle(1, 14)).candlelight[0], false);
  assert.equal((await toggle(1, 15)).candlelight[0], true);
  assert.equal((await getRecord(player)).revision, 16);
});
