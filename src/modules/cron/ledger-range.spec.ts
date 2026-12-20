import { classifyLedgerRangeError, isLedgerRangeError } from './ledger-range';

describe('classifyLedgerRangeError', () => {
  const msg = 'startLedger must be within the ledger range: 65978338 - 66099297';

  it('treats a start just past the node tip as ahead (lagging node, not an outage)', () => {
    expect(classifyLedgerRangeError(msg, 66099298)).toEqual({
      kind: 'ahead',
      oldest: 65978338,
      latest: 66099297,
    });
  });

  it('treats a start below retention as behind', () => {
    expect(classifyLedgerRangeError(msg, 65000000)).toEqual({
      kind: 'behind',
      oldest: 65978338,
      latest: 66099297,
    });
  });

  it('ignores other errors', () => {
    expect(classifyLedgerRangeError('socket hang up', 1)).toBeNull();
    expect(classifyLedgerRangeError(undefined, 1)).toBeNull();
  });
});

describe('isLedgerRangeError', () => {
  it('matches the RPC range rejection only', () => {
    expect(isLedgerRangeError('startLedger must be within the ledger range: 1 - 2')).toBe(true);
    expect(isLedgerRangeError('timeout')).toBe(false);
  });
});
