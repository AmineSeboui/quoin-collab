import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { postgresPersistence } from '../src/persistence/postgres.ts';

type Pool = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
};
type PgModule = { default: { Pool: new (config: { connectionString?: string; options?: string }) => Pool } };

const url = process.env.DATABASE_URL;
const PG = 'pg';
const pg = url === undefined ? null : ((await import(/* @vite-ignore */ PG)) as PgModule).default;
const connect = (options?: string): Pool => {
  if (pg === null) throw new Error('DATABASE_URL is not set.');
  return new pg.Pool({ connectionString: url, options });
};
const schema = `quoin_collab_test_${randomUUID().replace(/-/g, '')}`;

const docWith = (text: string): Y.Doc => {
  const doc = new Y.Doc();
  doc.getText('quoin').insert(0, text);
  return doc;
};
const textOf = (state: Uint8Array | null): string => {
  const doc = new Y.Doc();
  if (state !== null) Y.applyUpdate(doc, state);
  return doc.getText('quoin').toString();
};
const stateOf = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);
const copyOf = (doc: Y.Doc): Y.Doc => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, stateOf(doc));
  return copy;
};

/** A pool whose compactions wait at the write until released, to put two of them in a chosen order. */
const heldAtCompaction = (inner: Pool) => {
  let release = () => {};
  let reached = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  const pool = {
    query: async (text: string, values?: unknown[]) => {
      if (text.includes('with folded as')) {
        reached();
        await gate;
      }
      return inner.query(text, values);
    },
  };
  return { pool, waiting, release };
};

describe.skipIf(url === undefined)('postgresPersistence', () => {
  let pool: Pool;
  const room = () => `room-${randomUUID()}`;
  const updatesOf = async (name: string) =>
    (await pool.query(`select octet_length(change) as bytes from quoin_room_updates where name = $1`, [name])).rows;
  const snapshotOf = async (name: string): Promise<Uint8Array> =>
    new Uint8Array(
      (await pool.query(`select state from quoin_rooms where name = $1`, [name])).rows[0]?.state as Uint8Array,
    );

  beforeAll(async () => {
    const admin = connect();
    await admin.query(`create schema ${schema}`);
    await admin.end();
    pool = connect(`-c search_path=${schema}`);
    await postgresPersistence(pool).migrate();
  });

  afterAll(async () => {
    await pool?.query(`drop schema ${schema} cascade`);
    await pool?.end();
  });

  it('loads what it saved, and null for a room never written', async () => {
    const store = postgresPersistence(pool);
    const name = room();
    await store.save(name, stateOf(docWith('written down')));
    expect(textOf(await store.load(name))).toBe('written down');
    expect(await store.load(room())).toBeNull();
  });

  it('writes only what changed after the first save, however large the document', async () => {
    const store = postgresPersistence(pool);
    const name = room();
    const doc = docWith('x'.repeat(200_000));
    await store.save(name, stateOf(doc));
    const snapshot = await snapshotOf(name);

    doc.getText('quoin').insert(0, 'one more line\n');
    await store.save(name, stateOf(doc));

    expect(await snapshotOf(name)).toEqual(snapshot);
    const appended = await updatesOf(name);
    expect(appended).toHaveLength(1);
    expect(Number(appended[0]?.bytes)).toBeLessThan(100);
    expect(textOf(await store.load(name))).toBe(`one more line\n${'x'.repeat(200_000)}`);
  });

  it('folds the changes back into one snapshot once enough have piled up', async () => {
    const store = postgresPersistence(pool, { compactAfter: 3 });
    const name = room();
    const doc = docWith('start');
    await store.save(name, stateOf(doc));
    for (const word of [' one', ' two']) {
      doc.getText('quoin').insert(doc.getText('quoin').length, word);
      await store.save(name, stateOf(doc));
    }
    expect(await updatesOf(name)).toHaveLength(2);

    doc.getText('quoin').insert(doc.getText('quoin').length, ' three');
    await store.save(name, stateOf(doc));
    expect(await updatesOf(name)).toHaveLength(0);
    expect(textOf(await snapshotOf(name))).toBe('start one two three');
    expect(textOf(await store.load(name))).toBe('start one two three');
  });

  it('keeps a deletion, which adds nothing to what a state vector can see', async () => {
    const store = postgresPersistence(pool);
    const name = room();
    const doc = docWith('keep this, drop this');
    await store.save(name, stateOf(doc));
    doc.getText('quoin').delete(9, 11);
    await store.save(name, stateOf(doc));
    expect(textOf(await store.load(name))).toBe('keep this');
  });

  it('keeps both sides when two instances save what each of them changed', async () => {
    const name = room();
    const first = postgresPersistence(pool);
    const second = postgresPersistence(pool);
    const base = docWith('shared');
    await first.save(name, stateOf(base));

    const ada = copyOf(base);
    const grace = copyOf(base);
    ada.getText('quoin').insert(0, 'ada ');
    grace.getText('quoin').insert(6, ' grace');
    await Promise.all([first.save(name, stateOf(ada)), second.save(name, stateOf(grace))]);

    const merged = copyOf(ada);
    Y.applyUpdate(merged, stateOf(grace));
    expect(textOf(await first.load(name))).toBe(merged.getText('quoin').toString());
  });

  it('loses nothing when saves and compactions from several instances overlap', async () => {
    const name = room();
    const base = docWith('');
    await postgresPersistence(pool).save(name, stateOf(base));
    const editors = [0, 1, 2].map(() => ({ store: postgresPersistence(pool, { compactAfter: 2 }), doc: copyOf(base) }));

    for (let round = 0; round < 8; round += 1) {
      editors.forEach(({ doc }, i) => doc.getText('quoin').insert(0, `${i}:${round};`));
      await Promise.all(editors.map(({ store, doc }) => store.save(name, stateOf(doc))));
    }

    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, (await postgresPersistence(pool).load(name)) ?? new Uint8Array());
    for (const [i, { doc }] of editors.entries()) {
      const missing = Y.diffUpdate(stateOf(doc), Y.encodeStateVector(loaded));
      expect(Y.parseUpdateMeta(missing).to.size, `instance ${i} lost an edit`).toBe(0);
    }
  });

  it('drops a compaction another one overtook, rather than writing back an older snapshot', async () => {
    const name = room();
    const base = docWith('base');
    await postgresPersistence(pool).save(name, stateOf(base));
    const ada = copyOf(base);
    ada.getText('quoin').insert(0, 'ada ');
    const grace = copyOf(base);
    grace.getText('quoin').insert(4, ' grace');

    const slow = heldAtCompaction(pool);
    const behind = postgresPersistence(slow.pool, { compactAfter: 1 }).save(name, stateOf(ada));
    await slow.waiting;
    await postgresPersistence(pool, { compactAfter: 1 }).save(name, stateOf(grace));
    slow.release();
    await behind;

    const text = textOf(await postgresPersistence(pool).load(name));
    expect(text).toContain('ada');
    expect(text).toContain('grace');
  });

  it('writes a room again when it was deleted while still open', async () => {
    const store = postgresPersistence(pool);
    const name = room();
    const doc = docWith('first');
    await store.save(name, stateOf(doc));
    doc.getText('quoin').insert(5, ' and more');
    await store.save(name, stateOf(doc));
    await pool.query(`delete from quoin_rooms where name = $1`, [name]);

    expect(await updatesOf(name)).toHaveLength(0);
    doc.getText('quoin').insert(0, 'still open: ');
    await store.save(name, stateOf(doc));
    expect(textOf(await store.load(name))).toBe('still open: first and more');
  });

  it('adds to a room written by an older version without overwriting it', async () => {
    const store = postgresPersistence(pool);
    const name = room();
    const older = docWith('from before');
    await pool.query(`insert into quoin_rooms (name, state) values ($1, $2)`, [name, Buffer.from(stateOf(older))]);

    await store.save(name, stateOf(docWith('from now')));
    const text = textOf(await store.load(name));
    expect(text).toContain('from before');
    expect(text).toContain('from now');
  });

  it('upgrades a table an older version made, and running it again changes nothing', async () => {
    const legacy = `${schema}_legacy`;
    const admin = connect();
    await admin.query(`create schema ${legacy}`);
    const old = connect(`-c search_path=${legacy}`);
    try {
      await old.query(
        `create table quoin_rooms (name text primary key, state bytea not null, updated_at timestamptz not null default now())`,
      );
      await old.query(`insert into quoin_rooms (name, state) values ('kept', $1)`, [
        Buffer.from(stateOf(docWith('kept'))),
      ]);
      const store = postgresPersistence(old);
      await store.migrate();
      await store.migrate();
      expect(textOf(await store.load('kept'))).toBe('kept');
    } finally {
      await old.end();
      await admin.query(`drop schema ${legacy} cascade`);
      await admin.end();
    }
  });
});
