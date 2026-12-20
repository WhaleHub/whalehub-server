/**
 * Soroban RPC rejects getEvents when startLedger is outside the ledgers it
 * holds: "startLedger must be within the ledger range: <oldest> - <latest>".
 *
 * That error has two very different causes:
 *  - ahead: we asked for lastSeen+1 and the node that answered (RPC providers
 *    load-balance across nodes) is a ledger or two behind. Nothing is lost;
 *    just ask again on the next poll.
 *  - behind: we really did fall out of retention (long outage). Resume from
 *    the oldest ledger the node still has.
 */
export type LedgerRangeError =
  | { kind: 'ahead'; oldest: number; latest: number }
  | { kind: 'behind'; oldest: number; latest: number };

const RANGE_RE = /ledger range:\s*(\d+)\s*-\s*(\d+)/i;

export function classifyLedgerRangeError(
  message: string | undefined,
  startLedger: number,
): LedgerRangeError | null {
  const m = RANGE_RE.exec(message || '');
  if (!m) return null;
  const oldest = Number(m[1]);
  const latest = Number(m[2]);
  if (startLedger > latest) return { kind: 'ahead', oldest, latest };
  if (startLedger < oldest) return { kind: 'behind', oldest, latest };
  return null;
}

export function isLedgerRangeError(message: string | undefined): boolean {
  return RANGE_RE.test(message || '');
}
