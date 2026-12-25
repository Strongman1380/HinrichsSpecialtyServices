const actions = [
  'verifyBaseline', 'verifyCandidates', 'deployBackend', 'verifyBackend',
  'publishFrontend', 'verifyRelease', 'restore', 'verifyRestored',
];

// Adapters must verify immutable candidates and include backend compatibility in verifyRestored.
// A rejected or unrecognized deployment outcome retains the lease for inspection.
export async function runReleaseTransaction({ lease, ...operations }) {
  if (!lease || ['assertHeld', 'retain', 'release'].some(name => typeof lease[name] !== 'function') ||
      actions.some(name => typeof operations[name] !== 'function')) {
    throw new Error('A shared lease and every release transaction operation are required.');
  }

  let backendAttempted = false;
  const checked = async (name, ...args) => {
    await lease.assertHeld();
    const result = await operations[name](...args);
    await lease.assertHeld();
    return result;
  };
  const verified = async (name, ...args) => {
    if (await checked(name, ...args) !== true) throw new Error(`${name} did not verify successfully.`);
  };

  try {
    await verified('verifyBaseline');
    await verified('verifyCandidates');
    await lease.assertHeld();
    backendAttempted = true;
    const receipt = await operations.deployBackend();
    await lease.assertHeld();
    if (!receipt) throw new Error('The backend deployment returned no receipt.');
    await verified('verifyBackend', receipt);

    const frontend = await checked('publishFrontend');
    if (frontend === 'restore-required') {
      // This outcome is permitted only after the adapter confirms the upload has stopped.
      await verified('restore');
      await verified('verifyRestored', receipt);
      await lease.release();
      return { status: 'restored' };
    }
    if (frontend !== 'published') throw new Error('The frontend deployment outcome is ambiguous.');
    await verified('verifyRelease', receipt);
    await lease.release();
    return { status: 'published' };
  } catch (error) {
    if (!backendAttempted) {
      try {
        await lease.assertHeld();
        await lease.release();
      } catch (releaseError) {
        lease.retain();
        throw new AggregateError([error, releaseError], 'Preflight failed; lock cleanup requires inspection.');
      }
      throw error;
    }
    lease.retain();
    throw error;
  }
}
