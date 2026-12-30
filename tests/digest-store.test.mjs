import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, stat, rm, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDigestStore } from '../lib/digest-store.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'digest-checkpoint-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'digests.json');
}
test('concurrent first reads wait for existing checkpoints and writes retain private modes', async t => {
  const file = await fixture(t);
  await writeFile(file, JSON.stringify({ digests: [{ id: 'old', status: 'running', pipeline: { nodes: [] } }] }));
  const store = createDigestStore({ file });
  const [first, list, second] = await Promise.all([store.get('old'), store.list(), store.get('old')]);
  assert.equal(first.id, 'old');
  assert.equal(second.id, 'old');
  assert.equal(list[0].status, 'interrupted');
  assert.equal(list[0].retryable, true);
  assert.equal(list[0].pipeline, undefined);
  await store.put({ id: 'new', status: 'done' });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).digests.map(d => d.id), ['new', 'old']);
});
test('failed checkpoint writes reject instead of claiming success and later writes recover', async t => {
  const file = await fixture(t);
  const store = createDigestStore({ file });
  await store.load();
  await mkdir(file); // destination is deliberately not a regular file
  await assert.rejects(store.put({ id: 'first' }));
  await rm(file, { recursive: true });
  await store.put({ id: 'second' });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).digests.map(d => d.id), ['second', 'first']);
});
test('corrupt checkpoints are reported and never overwritten by a new empty store', async t => {
  const file = await fixture(t);
  await writeFile(file, 'not json');
  const store = createDigestStore({ file });
  await assert.rejects(store.get('old'));
  await assert.rejects(store.put({ id: 'new' }));
  assert.equal(await readFile(file, 'utf8'), 'not json');
});

const sid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const snapshotDir = file => `${file}.snapshots`;
async function snapshot(file, id, bytes = 10) {
  await mkdir(snapshotDir(file), { recursive: true });
  await writeFile(join(snapshotDir(file), `${id}.json`), 'x'.repeat(bytes));
}
async function exists(path) {
  try { await stat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
const digest = (id, snapshots = []) => ({ id, status: 'done', snapshots: snapshots.map(snapshotId => ({ id: snapshotId })) });

test('deleting a digest removes its snapshots and keeps snapshots still referenced by another digest', async t => {
  const file = await fixture(t);
  const [one, two] = [sid(1), sid(2)];
  const store = createDigestStore({ file });
  await store.load();
  await snapshot(file, one, 20);
  await snapshot(file, two, 30);
  await store.put(digest('a', [one, two]));
  await store.put(digest('b', [two]));
  assert.equal(await store.remove('missing'), false);
  assert.equal(await store.remove('a'), true);
  assert.equal(await exists(join(snapshotDir(file), `${one}.json`)), false);
  assert.equal(await exists(join(snapshotDir(file), `${two}.json`)), true, "b still needs the shared snapshot");
  await store.remove('b');
  assert.deepEqual(await readdir(snapshotDir(file)), []);
});

test('loading prunes orphan snapshot files but keeps referenced ones', async t => {
  const file = await fixture(t);
  const [kept, orphan] = [sid(3), sid(4)];
  await snapshot(file, kept, 15);
  await snapshot(file, orphan, 25);
  await writeFile(file, JSON.stringify({ version: 1, digests: [digest('saved', [kept])] }));
  const store = createDigestStore({ file });
  await store.load();
  assert.equal(await exists(join(snapshotDir(file), `${kept}.json`)), true);
  assert.equal(await exists(join(snapshotDir(file), `${orphan}.json`)), false);
});

test('evicting the oldest digest past the report limit also removes its snapshots', async t => {
  const file = await fixture(t);
  const oldest = sid(5);
  const store = createDigestStore({ file });
  await store.load();
  await snapshot(file, oldest, 12);
  await store.put(digest('d-01', [oldest]));
  assert.equal(await exists(join(snapshotDir(file), `${oldest}.json`)), true, "the oldest report owns a snapshot before eviction");
  for (let i = 2; i <= 61; i++) await store.put(digest(`d-${String(i).padStart(2, '0')}`));
  const ids = (await store.list()).map(item => item.id);
  assert.equal(ids.length, 60);
  assert.equal(ids.includes('d-01'), false);
  assert.equal(ids.includes('d-61'), true);
  assert.equal(await exists(join(snapshotDir(file), `${oldest}.json`)), false);
});

test('the snapshot quota evicts oldest snapshot-bearing reports while keeping the newest one', async t => {
  const file = await fixture(t);
  const [one, two, three, four] = [sid(6), sid(7), sid(8), sid(9)];
  const store = createDigestStore({ file, snapshotQuotaBytes: 100 });
  await store.load();
  for (const [id, bytes] of [[one, 80], [two, 80], [three, 80], [four, 150]]) await snapshot(file, id, bytes);
  await store.put(digest('a', [one]));
  assert.equal(await exists(join(snapshotDir(file), `${one}.json`)), true);
  await store.put(digest('b', [two]));
  assert.deepEqual((await store.list()).map(item => item.id), ['b']);
  assert.equal(await exists(join(snapshotDir(file), `${one}.json`)), false);
  assert.equal(await exists(join(snapshotDir(file), `${two}.json`)), true);
  await store.put(digest('c', [three]));
  assert.deepEqual((await store.list()).map(item => item.id), ['c']);
  assert.equal(await exists(join(snapshotDir(file), `${two}.json`)), false);
  await store.put(digest('d', [four]));
  assert.deepEqual((await store.list()).map(item => item.id), ['d'], "the newest report is never dropped by its own quota check");
  assert.equal(await exists(join(snapshotDir(file), `${four}.json`)), true);
});
