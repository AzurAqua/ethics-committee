import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { runKeepalive } from '../scripts/supabase-keepalive.mjs';

const requestConfig = {
  supabaseUrl: '  https://test.supabase.co///  ',
  publishableKey: '  example-test-key\n'
};

test('keep-alive row is readable by anon and protected from client writes', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create table auth.users (id uuid primary key, email_confirmed_at timestamptz);
      create function auth.uid() returns uuid language sql stable as 'select null::uuid';
    `);
    for (const migration of [
      '20261104000000_player_records.sql',
      '20261207000000_service_keepalive.sql',
      '20261207000000_service_keepalive.sql'
    ]) {
      await db.exec(await readFile(new URL(`../supabase/migrations/${migration}`, import.meta.url), 'utf8'));
    }

    const permissionDenied = { code: '42501', message: /permission denied/ };
    await db.exec('set role anon');
    assert.deepEqual((await db.query('select id from public.service_keepalive')).rows, [{ id: 1 }]);
    await assert.rejects(() => db.query('select * from public.player_records'), permissionDenied);
    await assert.rejects(() => db.query(
      "select public.apply_track_action(1, 1, 'light', 0, null::uuid)"
    ), permissionDenied);

    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      for (const statement of [
        'insert into public.service_keepalive (id) values (1) on conflict do nothing',
        'update public.service_keepalive set updated_at = now()',
        'delete from public.service_keepalive'
      ]) {
        await assert.rejects(() => db.query(statement), permissionDenied, `${role}: ${statement}`);
      }
    }
  } finally {
    await db.close();
  }
});

test('keep-alive sends the expected GET and accepts a single id 1 row', async () => {
  let called = false;
  await runKeepalive({
    ...requestConfig,
    fetchImpl: async (url, options) => {
      called = true;
      assert.equal(url, 'https://test.supabase.co/rest/v1/service_keepalive?select=id&limit=1');
      assert.equal(options.method, 'GET');
      assert.deepEqual(options.headers, { apikey: 'example-test-key', accept: 'application/json' });
      assert.ok(options.signal instanceof AbortSignal);
      return Response.json([{ id: 1 }]);
    }
  });
  assert.equal(called, true);
});

test('keep-alive rejects an empty row array even with HTTP 200', async () => {
  await assert.rejects(runKeepalive({
    ...requestConfig,
    fetchImpl: async () => Response.json([])
  }), /expected exactly one row with id 1/);
});

test('keep-alive rejects a non-200 response even with the expected row', async () => {
  await assert.rejects(runKeepalive({
    ...requestConfig,
    fetchImpl: async () => Response.json([{ id: 1 }], { status: 201 })
  }), /returned HTTP 201/);
});

test('keep-alive rejects missing configuration before fetching', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; };
  await assert.rejects(runKeepalive({ publishableKey: requestConfig.publishableKey, fetchImpl }), /SUPABASE_URL is required/);
  await assert.rejects(runKeepalive({ supabaseUrl: requestConfig.supabaseUrl, fetchImpl }), /SUPABASE_PUBLISHABLE_KEY is required/);
  assert.equal(called, false);
});
