import { createHash } from 'node:crypto';
import { safePath } from './release-artifact.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const keysAre = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

function pinPlan(input) {
  if (!keysAre(input, ['transaction', 'baseline', 'publicBaseline', 'candidate', 'operations']) ||
      typeof input.transaction !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(input.transaction) ||
      !digest(input.baseline) || !digest(input.publicBaseline) || !digest(input.candidate) || !Array.isArray(input.operations) || !input.operations.length) {
    throw new Error('Invalid release journal plan.');
  }
  const sources = new Set(), targets = new Set();
  const operations = input.operations.map(operation => {
    if (!keysAre(operation, ['source', 'target', 'oldHash', 'newHash']) ||
        typeof operation.source !== 'string' || typeof operation.target !== 'string' ||
        !(operation.oldHash === null || digest(operation.oldHash)) || !digest(operation.newHash) ||
        operation.oldHash === operation.newHash) throw new Error('Invalid release journal operation.');
    const source = safePath(operation.source), target = safePath(operation.target);
    if (source === target || sources.has(source) || targets.has(target)) throw new Error('Duplicate release journal path.');
    sources.add(source); targets.add(target);
    return Object.freeze({ source, target, oldHash: operation.oldHash, newHash: operation.newHash });
  });
  if ([...sources].some(source => targets.has(source))) throw new Error('Release journal paths overlap.');
  return Object.freeze({ transaction: input.transaction, baseline: input.baseline, publicBaseline: input.publicBaseline, candidate: input.candidate, operations: Object.freeze(operations) });
}

function pinInventory(input) {
  if (!Array.isArray(input) || !input.length) throw new Error('Verified inventory is required.');
  const seen = new Set();
  const entries = input.map(entry => {
    if (!keysAre(entry, ['path', 'hash']) || typeof entry.path !== 'string' || !digest(entry.hash)) throw new Error('Invalid inventory entry.');
    const name = safePath(entry.path);
    if (seen.has(name)) throw new Error('Duplicate inventory entry.');
    seen.add(name);
    return Object.freeze({ path: name, hash: entry.hash });
  });
  return Object.freeze(entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// Digests must be independently approved, and each inventory must come from
// a separately verified full snapshot or public release artifact.
export const releaseJournalInventoryDigest = inventory => hash(JSON.stringify(pinInventory(inventory)));
export const releaseJournalPlanDigest = input => hash(JSON.stringify(pinPlan(input)));

function verifyScope(plan, scope) {
  if (!keysAre(scope, ['full', 'public', 'candidate'])) throw new Error('Verified scope inventories are required.');
  const fullEntries = pinInventory(scope.full), publicEntries = pinInventory(scope.public), candidateEntries = pinInventory(scope.candidate);
  if (hash(JSON.stringify(fullEntries)) !== plan.baseline || hash(JSON.stringify(publicEntries)) !== plan.publicBaseline ||
      hash(JSON.stringify(candidateEntries)) !== plan.candidate) throw new Error('Release scope digest mismatch.');
  const full = new Map(fullEntries.map(entry => [entry.path, entry.hash]));
  const prior = new Map(publicEntries.map(entry => [entry.path, entry.hash]));
  const candidate = new Map(candidateEntries.map(entry => [entry.path, entry.hash]));
  const privatePath = name => name !== '.htaccess' && name.split('/').some(part => part.startsWith('.') || /^(private|backup|uploads)$/i.test(part));
  if ([...prior.keys(), ...candidate.keys()].some(privatePath)) throw new Error('Public release contains a private or hidden path.');
  for (const [name, oldHash] of prior) {
    if (full.get(name) !== oldHash) throw new Error('Public baseline is not owned by the full snapshot.');
    if (!candidate.has(name)) throw new Error('Candidate removes a public file.');
  }
  for (const required of ['crm/index.html', 'release-manifest.json']) {
    if (!prior.has(required) || !candidate.has(required)) throw new Error('Required release file is missing.');
  }
  const indexFile = name => /^crm\/index\.html(?:\.(?:gz|br))?$/.test(name);
  for (const [name, newHash] of candidate) {
    const oldHash = prior.get(name);
    if (!name.startsWith('crm/') && name !== 'release-manifest.json' && oldHash !== newHash) throw new Error('Candidate changes an unrelated public file.');
    if (!name.startsWith('crm/')) continue;
    if (oldHash && !indexFile(name) && oldHash !== newHash) throw new Error('Candidate changes an existing CRM asset.');
    if (!oldHash && (!name.startsWith('crm/assets/') || !/\.(?:m?js|css|png|jpe?g|webp|avif|gif|svg|ico|woff2?|ttf|otf)(?:\.(?:gz|br))?$/i.test(name) || /\.(?:php\d*|phtml|phar|cgi|pl|py|sh|asp|aspx|jsp)(?:\.|$)/i.test(name))) {
      throw new Error('Candidate adds an unsafe CRM asset.');
    }
    if (/\.(?:gz|br)$/.test(name) && !candidate.has(name.replace(/\.(?:gz|br)$/, ''))) throw new Error('Candidate has an orphaned compression sibling.');
  }
  const changed = candidateEntries.filter(entry => prior.get(entry.path) !== entry.hash).map(entry => entry.path).sort();
  const targets = plan.operations.map(operation => operation.target);
  if (JSON.stringify([...targets].sort()) !== JSON.stringify(changed) || targets.at(-1) !== 'release-manifest.json') throw new Error('Journal operations do not match the scoped release.');
  const indexPos = targets.indexOf('crm/index.html');
  if (indexPos >= 0 && targets.some((target, i) => i > indexPos && target.startsWith('crm/'))) throw new Error('CRM entry point must follow assets and sidecars.');
  for (const operation of plan.operations) {
    if (operation.source !== `.hsst-stage-${plan.transaction}/${operation.target}` || candidate.get(operation.target) !== operation.newHash ||
        (full.get(operation.target) || null) !== operation.oldHash || (full.has(operation.target) && prior.get(operation.target) !== operation.oldHash)) {
      throw new Error('Journal target is not owned by the approved release.');
    }
  }
}

function eventHash(event) {
  return hash(JSON.stringify([event.sequence, event.kind, event.index, event.plan, event.previous, event.operation]));
}

function makeEvent(sequence, kind, index, plan, previous, operation) {
  const body = { sequence, kind, index, plan, previous, operation };
  return Object.freeze({ ...body, hash: eventHash(body) });
}

// Store contract: readHead is an independently protected, durable, monotonic
// authority; append atomically persists both the event and its CAS head. A
// mutable file, an FTP file, or a store that can replay old heads is unsuitable.
export function createScopedReleaseJournal({ lease, store, plan: input, approvedPlanDigest, scope, observe, mutate }) {
  if (!lease || typeof lease.assertHeld !== 'function' || typeof lease.retain !== 'function' ||
      !store || ['readHead', 'readEvents', 'append'].some(name => typeof store[name] !== 'function') ||
      typeof observe !== 'function' || typeof mutate !== 'function') throw new Error('Journal requires trusted storage, lease and adapters.');
  const plan = pinPlan(input), planHash = hash(JSON.stringify(plan));
  if (!digest(approvedPlanDigest) || approvedPlanDigest !== planHash) throw new Error('Independently approved journal plan is required.');
  verifyScope(plan, scope);
  let busy = false;

  async function exclusive(fn) {
    if (busy) throw new Error('Journal is already in use.');
    busy = true;
    try { return await fn(); } catch (error) { lease.retain(); throw error; } finally { busy = false; }
  }

  async function checked(fn) {
    await lease.assertHeld();
    const value = await fn();
    await lease.assertHeld();
    return value;
  }

  async function read() {
    const head = await checked(() => store.readHead(plan.transaction));
    const events = await checked(() => store.readEvents(plan.transaction));
    if (head === null && Array.isArray(events) && events.length === 0) return { sequence: 0, hash: null, next: 0, pending: false, finalized: false };
    if (!keysAre(head, ['sequence', 'hash']) || !Number.isSafeInteger(head.sequence) || head.sequence < 1 || !digest(head.hash) ||
        !Array.isArray(events) || events.length !== head.sequence) throw new Error('Journal head or event inventory is invalid.');
    let previous = null, next = 0, pending = false, finalized = false;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (!keysAre(event, ['sequence', 'kind', 'index', 'plan', 'previous', 'operation', 'hash']) ||
          event.sequence !== i + 1 || event.plan !== planHash || event.previous !== previous || event.hash !== eventHash(event)) {
        throw new Error('Journal event integrity failed.');
      }
      if (i === 0) {
        if (event.kind !== 'begin' || event.index !== null || event.operation !== null) throw new Error('Journal start is invalid.');
      } else if (event.kind === 'finalize') {
        if (finalized || pending || next !== plan.operations.length || event.index !== null || event.operation !== null || i !== events.length - 1) throw new Error('Journal finalization is invalid.');
        finalized = true;
      } else {
        if (finalized) throw new Error('Journal is already finalized.');
        if (next >= plan.operations.length || event.index !== next || JSON.stringify(event.operation) !== JSON.stringify(plan.operations[next]) ||
            event.kind !== (pending ? 'complete' : 'intent')) throw new Error('Journal event order is invalid.');
        if (pending) next++;
        pending = !pending;
      }
      previous = event.hash;
    }
    if (head.hash !== previous) throw new Error('Journal head does not match events.');
    return { sequence: head.sequence, hash: head.hash, next, pending, finalized };
  }

  async function append(state, kind, index, operation) {
    const event = makeEvent(state.sequence + 1, kind, index, planHash, state.hash, operation);
    const accepted = await checked(() => store.append(plan.transaction, { sequence: state.sequence, hash: state.hash }, event));
    if (accepted !== true) throw new Error('Journal append was not confirmed.');
    const after = await read();
    if (after.sequence !== event.sequence || after.hash !== event.hash) throw new Error('Journal append read-back failed.');
    return after;
  }

  async function observed(operation) {
    const state = await checked(() => observe(operation));
    if (!keysAre(state, ['sourceHash', 'targetHash']) ||
        !(state.sourceHash === null || digest(state.sourceHash)) || !(state.targetHash === null || digest(state.targetHash))) {
      throw new Error('Remote observation was not verified.');
    }
    if (state.sourceHash === operation.newHash && state.targetHash === operation.oldHash) return 'not-applied';
    if (state.sourceHash === null && state.targetHash === operation.newHash) return 'applied';
    throw new Error('Remote operation state is ambiguous.');
  }

  return Object.freeze({
    async initialize() {
      return exclusive(async () => {
        const state = await read();
        if (state.sequence !== 0) throw new Error('Journal already exists.');
        await append(state, 'begin', null, null);
        return true;
      });
    },
    async executeNext() {
      return exclusive(async () => {
        let state = await read();
        if (!state.sequence || state.pending || state.finalized || state.next >= plan.operations.length) throw new Error('Journal cannot start another operation.');
        const operation = plan.operations[state.next];
        if (await observed(operation) !== 'not-applied') throw new Error('Remote operation precondition failed.');
        state = await append(state, 'intent', state.next, operation);
        if (await observed(operation) !== 'not-applied') throw new Error('Remote operation changed after intent.');
        await checked(() => mutate(operation));
        if (await observed(operation) !== 'applied') throw new Error('Remote operation was not verified.');
        await append(state, 'complete', state.next, operation);
        return true;
      });
    },
    async inspectPending() {
      return exclusive(async () => {
        const state = await read();
        if (!state.pending) throw new Error('Journal has no pending operation.');
        const result = await observed(plan.operations[state.next]);
        // Inspection never clears uncertainty or authorizes a retry.
        lease.retain();
        return result;
      });
    },
    async finalize() {
      return exclusive(async () => {
        const state = await read();
        if (!state.sequence || state.pending || state.finalized || state.next !== plan.operations.length) throw new Error('Journal cannot finalize before all operations are verified.');
        await append(state, 'finalize', null, null);
        return true;
      });
    },
    async status() {
      return exclusive(async () => {
        const state = await read();
        return Object.freeze({ finalized: state.finalized, pending: state.pending, verifiedOperations: state.next, totalOperations: plan.operations.length });
      });
    },
  });
}
