/**
 * Where a room's document rests while nobody is connected. `save` is handed the room's whole merged Yjs state,
 * and a store may keep it whole or keep only what changed since it last saved; `load` hands back a state that
 * holds everything saved, and null means the room has never been written.
 */
export type Persistence = {
  load(room: string): Promise<Uint8Array | null>;
  save(room: string, state: Uint8Array): Promise<void>;
  close?(): Promise<void>;
};
