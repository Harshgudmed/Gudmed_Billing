// Postgres transaction-scoped advisory locks, used to serialize a
// read-then-write that no unique index guards (OT slot booking, lab/order result
// de-duplication). The lock is held until the surrounding transaction ends, so
// the second caller waits and then sees the first caller's committed row.
//
// MUST be called inside db.$transaction, as the FIRST thing in it — before the
// read it protects — or it serializes nothing.

// Fold any identifier into the 64-bit signed key pg_advisory_xact_lock takes.
// A collision between two different tokens is harmless: the worst case is one
// transaction briefly waiting on an unrelated one. Prefix a token by its kind
// (e.g. `surgeon:${id}`) when two id spaces share this function so they don't
// serialize against each other by accident.
export function advisoryLockKey(token) {
  let h = 0n
  for (const ch of String(token)) h = (h * 31n + BigInt(ch.charCodeAt(0))) % 9223372036854775783n
  return h
}

export async function pgAdvisoryXactLock(tx, token) {
  if (token === null || token === undefined || token === '') return
  await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock($1)', advisoryLockKey(token))
}
