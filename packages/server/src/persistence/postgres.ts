import * as Y from 'yjs';
import type { Persistence } from './persistence.ts';
import { migrateRooms, type Queryable } from './postgres-schema.ts';

export type PostgresOptions = {
  /**
   * Whether closing this persistence also closes the pool. False by default, because a pool handed in from
   * outside is usually shared with the rest of an application, and closing it would take that down too. Pass
   * true only when the pool was created for this and nothing else reads it.
   */
  closePool?: boolean;
  /** How many saved changes a room collects before they are folded back into its snapshot. 50 by default. */
  compactAfter?: number;
};

const EMPTY_VECTOR = Y.encodeStateVector(new Y.Doc());

const bytes = (value: unknown): Uint8Array => new Uint8Array(value as Uint8Array);

const LATER_CHANGES = `from quoin_room_updates u where u.name = r.name and u.seq > r.through_seq`;

/** One statement, so the snapshot and the changes after it are read as they stood at a single moment. */
async function readRoom(pool: Queryable, room: string) {
  const { rows } = await pool.query(
    `select r.state, r.through_seq::text as through,
            array(select u.change ${LATER_CHANGES} order by u.seq) as changes,
            (select max(u.seq)::text ${LATER_CHANGES}) as last
       from quoin_rooms r where r.name = $1`,
    [room],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    state: bytes(row.state),
    changes: (row.changes as unknown[]).map(bytes),
    through: String(row.through),
    last: row.last === null ? null : String(row.last),
  };
}

async function storedVector(pool: Queryable, room: string) {
  const { rows } = await pool.query(
    `select r.vector, (select count(*)::int ${LATER_CHANGES}) as pending from quoin_rooms r where r.name = $1`,
    [room],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return { vector: row.vector === null ? EMPTY_VECTOR : bytes(row.vector), pending: Number(row.pending) };
}

async function insertRoom(pool: Queryable, room: string, state: Uint8Array, vector: Uint8Array): Promise<boolean> {
  const { rows } = await pool.query(
    `insert into quoin_rooms (name, state, vector) values ($1, $2, $3) on conflict (name) do nothing returning name`,
    [room, Buffer.from(state), Buffer.from(vector)],
  );
  return rows.length > 0;
}

/**
 * Appends a change under the room's row lock, which is taken before the sequence number is drawn: two saves of
 * one room therefore commit in the order of their numbers, and a compaction never passes over one still in flight.
 */
async function appendChange(pool: Queryable, room: string, change: Uint8Array, vector: Uint8Array): Promise<boolean> {
  const { rows } = await pool.query(
    `with room as (update quoin_rooms set vector = $3, updated_at = now() where name = $1 returning name)
     insert into quoin_room_updates (name, change) select name, $2 from room returning seq`,
    [room, Buffer.from(change), Buffer.from(vector)],
  );
  return rows.length > 0;
}

/**
 * Folds the changes into the snapshot and drops them, in one statement that applies only if no other compaction
 * moved the room on in the meantime. A change appended after the read keeps a higher number and stays.
 */
async function compact(pool: Queryable, room: string): Promise<void> {
  const stored = await readRoom(pool, room);
  if (stored === null || stored.last === null) return;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, stored.state);
  for (const change of stored.changes) Y.applyUpdate(doc, change);
  const state = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  doc.destroy();
  await pool.query(
    `with folded as (
       update quoin_rooms set state = $2, vector = $3, through_seq = $4, updated_at = now()
        where name = $1 and through_seq = $5 returning name
     )
     delete from quoin_room_updates u using folded where u.name = folded.name and u.seq <= $4`,
    [room, Buffer.from(state), Buffer.from(vector), stored.last, stored.through],
  );
}

/**
 * Keeps each room as a snapshot plus the changes saved since, folded together every `compactAfter` saves. A save
 * writes only what is new since the stored state vector, so its cost grows with the change rather than with the
 * document. The vector stored is never ahead of what is stored, so a save racing another one from a second
 * instance writes a little twice at worst and never loses anything. Pass a `pg` Pool, a Neon Pool or a client
 * inside a transaction, which all answer `query`. Call `migrate` once at startup, or create the tables yourself
 * from the statements it runs.
 */
export function postgresPersistence(
  pool: Queryable,
  { closePool = false, compactAfter = 50 }: PostgresOptions = {},
): Persistence & { migrate(): Promise<void> } {
  return {
    migrate: () => migrateRooms(pool),
    load: async (room) => {
      const stored = await readRoom(pool, room);
      if (stored === null) return null;
      return stored.changes.length === 0 ? stored.state : Y.mergeUpdates([stored.state, ...stored.changes]);
    },
    save: async (room, state) => {
      const vector = Y.encodeStateVectorFromUpdate(state);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const known = await storedVector(pool, room);
        if (known === null) {
          if (await insertRoom(pool, room, state, vector)) return;
        } else if (await appendChange(pool, room, Y.diffUpdate(state, known.vector), vector)) {
          if (known.pending + 1 >= compactAfter) await compact(pool, room);
          return;
        }
      }
      throw new Error(`Room ${room} was created or deleted under every attempt to save it.`);
    },
    close: async () => {
      if (closePool) await pool.end?.();
    },
  };
}
