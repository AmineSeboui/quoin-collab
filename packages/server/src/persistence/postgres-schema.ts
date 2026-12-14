export type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end?(): Promise<void>;
};

/**
 * Creates the two tables, or brings a table made by an older version up to date. Safe to run on every start.
 * A room's snapshot lives in `quoin_rooms` and the changes saved since in `quoin_room_updates`, which go with
 * the room when it is deleted.
 */
export async function migrateRooms(pool: Queryable): Promise<void> {
  await pool.query(
    `create table if not exists quoin_rooms (
       name text primary key,
       state bytea not null,
       updated_at timestamptz not null default now()
     )`,
  );
  // Rooms are listed by prefix where a deployment namespaces them per tenant, and the primary key's index
  // cannot serve a LIKE under most collations. This one can.
  await pool.query(`create index if not exists quoin_rooms_name_prefix on quoin_rooms (name text_pattern_ops)`);
  await pool.query(`alter table quoin_rooms add column if not exists vector bytea`);
  await pool.query(`alter table quoin_rooms add column if not exists through_seq bigint not null default 0`);
  await pool.query(
    `create table if not exists quoin_room_updates (
       name text not null references quoin_rooms (name) on delete cascade on update cascade,
       seq bigint generated always as identity,
       change bytea not null,
       primary key (name, seq)
     )`,
  );
}
