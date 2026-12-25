import { describe, expect, it, vi } from 'vitest';
import { createScopedReleaseJournal, releaseJournalInventoryDigest, releaseJournalPlanDigest } from '../../scripts/scoped-release-journal.mjs';

const digest = c => c.repeat(64);
function fixture() {
  const scope = {
    full: [{ path: 'crm/index.html', hash: digest('c') }, { path: 'release-manifest.json', hash: digest('e') }],
    public: [{ path: 'crm/index.html', hash: digest('c') }, { path: 'release-manifest.json', hash: digest('e') }],
    candidate: [{ path: 'crm/index.html', hash: digest('d') }, { path: 'release-manifest.json', hash: digest('f') }],
  };
  const plan = {
    transaction: 'txn-1', baseline: releaseJournalInventoryDigest(scope.full),
    publicBaseline: releaseJournalInventoryDigest(scope.public), candidate: releaseJournalInventoryDigest(scope.candidate),
    operations: [
      { source: '.hsst-stage-txn-1/crm/index.html', target: 'crm/index.html', oldHash: digest('c'), newHash: digest('d') },
      { source: '.hsst-stage-txn-1/release-manifest.json', target: 'release-manifest.json', oldHash: digest('e'), newHash: digest('f') },
    ],
  };
  const approvedPlanDigest = releaseJournalPlanDigest(plan);
  let head = null, events = [], remote = { sourceHash: digest('d'), targetHash: digest('c') };
  const lease = { assertHeld: vi.fn(async () => {}), retain: vi.fn() };
  const store = {
    readHead: vi.fn(async () => structuredClone(head)),
    readEvents: vi.fn(async () => structuredClone(events)),
    append: vi.fn(async (_id, expected, event) => {
      if ((head?.sequence || 0) !== expected.sequence || (head?.hash || null) !== expected.hash) return false;
      events.push(structuredClone(event)); head = { sequence: event.sequence, hash: event.hash };
      return true;
    }),
  };
  const observe = vi.fn(async () => structuredClone(remote));
  const mutate = vi.fn(async () => { remote = { sourceHash: null, targetHash: digest('d') }; });
  const build = (changes = {}) => createScopedReleaseJournal({ plan, scope, approvedPlanDigest, store, lease, observe, mutate, ...changes });
  return { plan, scope, approvedPlanDigest, store, lease, observe, mutate, build, setRemote: value => { remote = value; },
    editEvents: fn => { events = fn(events); }, editHead: fn => { head = fn(head); } };
}

describe('scoped release write-ahead journal', () => {
  it('durably records intent before mutation and completion after verified read-back', async () => {
    const f = fixture(), journal = f.build();
    await journal.initialize();
    f.mutate.mockImplementationOnce(async () => {
      const events = await f.store.readEvents();
      expect(events.map(event => event.kind)).toEqual(['begin', 'intent']);
      expect(events[1].operation).toEqual(f.plan.operations[0]);
      f.setRemote({ sourceHash: null, targetHash: digest('d') });
    });
    await expect(journal.executeNext()).resolves.toBe(true);
    expect((await f.store.readEvents()).map(event => event.kind)).toEqual(['begin', 'intent', 'complete']);
    expect(f.lease.retain).not.toHaveBeenCalled();
  });

  it('never mutates when intent append fails', async () => {
    const f = fixture(), journal = f.build();
    await journal.initialize();
    f.store.append.mockResolvedValueOnce(false);
    await expect(journal.executeNext()).rejects.toThrow('append');
    expect(f.mutate).not.toHaveBeenCalled();
    expect(f.lease.retain).toHaveBeenCalled();
  });

  it('retains and inspects an accepted mutation whose response was lost', async () => {
    const f = fixture(), journal = f.build();
    await journal.initialize();
    f.mutate.mockImplementationOnce(async () => {
      f.setRemote({ sourceHash: null, targetHash: digest('d') });
      throw new Error('connection lost');
    });
    await expect(journal.executeNext()).rejects.toThrow('connection lost');
    expect(f.lease.retain).toHaveBeenCalled();
    await expect(journal.inspectPending()).resolves.toBe('applied');
    expect((await f.store.readEvents()).map(event => event.kind)).toEqual(['begin', 'intent']);
    await expect(journal.executeNext()).rejects.toThrow('cannot start');
  });

  it('distinguishes an unexecuted intent and refuses ambiguous remote bytes', async () => {
    const f = fixture(), journal = f.build();
    await journal.initialize();
    f.mutate.mockRejectedValueOnce(new Error('timeout'));
    await expect(journal.executeNext()).rejects.toThrow('timeout');
    await expect(journal.inspectPending()).resolves.toBe('not-applied');
    f.setRemote({ sourceHash: digest('d'), targetHash: digest('e') });
    await expect(journal.inspectPending()).rejects.toThrow('ambiguous');
  });

  it.each(['dropped', 'altered', 'reordered', 'replayed-head'])(
    'rejects %s journal data before another mutation', async kind => {
      const f = fixture(), journal = f.build();
      await journal.initialize();
      f.mutate.mockRejectedValueOnce(new Error('timeout'));
      await expect(journal.executeNext()).rejects.toThrow('timeout');
      if (kind === 'dropped') f.editEvents(events => events.slice(0, 1));
      if (kind === 'altered') f.editEvents(events => { events[1].operation.target = 'crm/other.js'; return events; });
      if (kind === 'reordered') f.editEvents(events => events.reverse());
      if (kind === 'replayed-head') f.editHead(head => ({ ...head, hash: digest('f') }));
      await expect(journal.inspectPending()).rejects.toThrow();
      expect(f.mutate).toHaveBeenCalledTimes(1);
      expect(f.lease.retain).toHaveBeenCalled();
    },
  );

  it('detects a competing writer via atomic head comparison', async () => {
    const f = fixture(), one = f.build(), two = f.build();
    const outcomes = await Promise.allSettled([one.initialize(), two.initialize()]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter(result => result.status === 'rejected')).toHaveLength(1);
    expect(f.mutate).not.toHaveBeenCalled();
  });

  it('pins plan data and refuses a different baseline or overlapping paths', async () => {
    const f = fixture(), journal = f.build();
    await journal.initialize();
    f.plan.operations[0].target = 'crm/changed.js';
    await expect(journal.executeNext()).resolves.toBe(true);
    expect(() => f.build()).toThrow('approved journal plan');
    expect(() => releaseJournalPlanDigest({ ...f.plan, operations: [{ ...f.plan.operations[0], source: 'crm/changed.js' }] })).toThrow('Duplicate');
  });

  it('retains lock if lease ownership is lost after intent', async () => {
    const f = fixture(), journal = f.build();
    await journal.initialize();
    f.store.append.mockImplementationOnce(async (...args) => {
      const event = args[2];
      f.lease.assertHeld.mockRejectedValue(new Error('lease lost'));
      return event.kind === 'intent';
    });
    await expect(journal.executeNext()).rejects.toThrow('lease lost');
    expect(f.mutate).not.toHaveBeenCalled();
    expect(f.lease.retain).toHaveBeenCalled();
  });

  it('finalizes only after every approved operation is verified', async () => {
    const f = fixture(), journal = f.build();
    await journal.initialize();
    await expect(journal.finalize()).rejects.toThrow('before all operations');
    await journal.executeNext();
    await expect(journal.finalize()).rejects.toThrow('before all operations');
    f.setRemote({ sourceHash: digest('f'), targetHash: digest('e') });
    f.mutate.mockImplementationOnce(async () => f.setRemote({ sourceHash: null, targetHash: digest('f') }));
    await journal.executeNext();
    await expect(journal.finalize()).resolves.toBe(true);
    await expect(journal.status()).resolves.toEqual({ finalized: true, pending: false, verifiedOperations: 2, totalOperations: 2 });
    expect((await f.store.readEvents()).at(-1).kind).toBe('finalize');
    await expect(journal.executeNext()).rejects.toThrow('cannot start');
  });

  it('rejects a modified inventory even with an unchanged plan', () => {
    const f = fixture();
    f.scope.full[0].hash = digest('a');
    expect(() => f.build()).toThrow('scope digest mismatch');
  });

  it('rejects a source outside the exact transaction stage', () => {
    const f = fixture();
    f.plan.operations[0].source = '.hsst-stage-other/crm/index.html';
    expect(() => f.build({ approvedPlanDigest: releaseJournalPlanDigest(f.plan) })).toThrow('not owned');
  });

  it('rejects unmanifested existing targets even when their hashes are known', () => {
    const f = fixture(), name = 'crm/assets/occupied.js';
    f.scope.full.push({ path: name, hash: digest('a') });
    f.scope.candidate.push({ path: name, hash: digest('b') });
    f.plan.baseline = releaseJournalInventoryDigest(f.scope.full);
    f.plan.candidate = releaseJournalInventoryDigest(f.scope.candidate);
    f.plan.operations.unshift({ source: `.hsst-stage-txn-1/${name}`, target: name, oldHash: digest('a'), newHash: digest('b') });
    expect(() => f.build({ approvedPlanDigest: releaseJournalPlanDigest(f.plan) })).toThrow('not owned');
  });

  it('rejects changes outside CRM even if included in an approved-looking plan', () => {
    const f = fixture(), name = 'private.txt';
    f.scope.full.push({ path: name, hash: digest('a') });
    f.scope.public.push({ path: name, hash: digest('a') });
    f.scope.candidate.push({ path: name, hash: digest('b') });
    f.plan.baseline = releaseJournalInventoryDigest(f.scope.full);
    f.plan.publicBaseline = releaseJournalInventoryDigest(f.scope.public);
    f.plan.candidate = releaseJournalInventoryDigest(f.scope.candidate);
    f.plan.operations.unshift({ source: `.hsst-stage-txn-1/${name}`, target: name, oldHash: digest('a'), newHash: digest('b') });
    expect(() => f.build({ approvedPlanDigest: releaseJournalPlanDigest(f.plan) })).toThrow('unrelated public file');
  });

  it('rejects a candidate change missing from the operation plan', () => {
    const f = fixture();
    f.plan.operations.pop();
    expect(() => f.build({ approvedPlanDigest: releaseJournalPlanDigest(f.plan) })).toThrow('do not match');
  });

  it('rejects a newly introduced executable server-side asset', () => {
    const f = fixture(), name = 'crm/assets/evil.php.js';
    f.scope.candidate.push({ path: name, hash: digest('a') });
    f.plan.candidate = releaseJournalInventoryDigest(f.scope.candidate);
    f.plan.operations.unshift({ source: `.hsst-stage-txn-1/${name}`, target: name, oldHash: null, newHash: digest('a') });
    expect(() => f.build({ approvedPlanDigest: releaseJournalPlanDigest(f.plan) })).toThrow('unsafe CRM asset');
  });

  it('rejects hidden paths in the candidate public inventory', () => {
    const f = fixture(), name = 'crm/assets/.hidden.js';
    f.scope.candidate.push({ path: name, hash: digest('a') });
    f.plan.candidate = releaseJournalInventoryDigest(f.scope.candidate);
    f.plan.operations.unshift({ source: `.hsst-stage-txn-1/${name}`, target: name, oldHash: null, newHash: digest('a') });
    expect(() => f.build({ approvedPlanDigest: releaseJournalPlanDigest(f.plan) })).toThrow('private or hidden');
  });
});
