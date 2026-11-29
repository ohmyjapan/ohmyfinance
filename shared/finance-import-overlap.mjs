import { isPending, isFinalStatement, pendingGroupKey, samePendingPurchases, pendingReviewCandidate } from './finance-pending.mjs';
// File occurrences are not bank transaction IDs. Reuse an entire matching group;
// never choose one saved draft arbitrarily from identical purchases.
const fail = () => { throw Object.assign(Error('Import source references do not match the original files'), { code: 'invalid-import-reference' }); };
const scope = (a, b) => String(a.ownerId) === String(b.ownerId) && String(a.accountId) === String(b.accountId);
const groups = (rows, keyFor = row => row.fingerprint) => {
  const result = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    if (!key) continue;
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(row);
  }
  return result;
};
const lines = rows => rows.map(r => r.line).sort((a, b) => a - b);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sortedLines = v => Array.isArray(v) && v.length > 0 && v.length <= 100 && v.every(n => Number.isSafeInteger(n) && n >= 2) && equal(v, [...new Set(v)].sort((a, b) => a - b));
const sameDecision = (a, b) => !!a && !!b && a.state === b.state && equal(a.lines, b.lines) && equal(a.target || null, b.target || null);

// Plan omf-aplus-statement-payment-review-20261105: the one eligibility rule for an explicit `billed` pairing, shared by the emitter below,
// the verifier and the writer (financeForecastResolutionService), so the candidate the page offers is the one the API accepts and the
// binding every reader verifies. The forecast is an expense line; the statement row is an expense of the same card (the ordinary case,
// unchanged), or — Aplus only — the same purchase the issuer kept under individual review (kind statement_review: a blank or adjusted
// お支払金額): same card, purchase date, merchant, positive purchase amount, currency and the billing month the forecast expected. Such a
// pairing names the source of the purchase and says nothing about its payment: the readers keep that forecast in review
// (financeService.pendingSettlements), nothing marks it finalized, paid, unpaid or closed, and a blank payment field is never read as zero.
export function resolutionTargetEligible(forecast, target) {
  if (!forecast || !target || forecast.kind !== 'expense' || !forecast.cardIdentifier || forecast.cardIdentifier !== target.cardIdentifier) return false;
  if (target.kind === 'expense') return true;
  if (target.kind !== 'statement_review' || forecast.provider !== 'aplus' || target.provider !== 'aplus') return false;
  const text = v => typeof v === 'string' && v.length > 0;
  return text(target.purchaseDate) && target.purchaseDate === forecast.purchaseDate
    && text(target.description) && text(forecast.description) && target.description.normalize('NFC') === forecast.description.normalize('NFC')
    && Number.isSafeInteger(target.purchaseAmount) && target.purchaseAmount > 0 && target.purchaseAmount === target.amount
    && target.amount === forecast.amount
    && (target.currency || 'JPY') === (forecast.currency || 'JPY') && text(target.statementMonth) && target.statementMonth === forecast.pendingPaymentMonth;
}

// The owner's decision on a forecast line (plan omf-aplus-reconciliation-resolution-20261104 R1, READBACK B4): `billed` names the rows of
// one finalized statement that are this forecast's bill, `closed` records that no bill is expected. A grouped decision (two identical
// forecasts paired with two statement rows) carries the same record on every one of its lines; a malformed record fails closed like a
// tampered binding. Records live on the pending batch under forecastResolutions.<line>.
export function forecastResolutions(batch) {
  const records = batch.forecastResolutions, result = new Map();
  if (records === undefined || records === null) return result;
  if (typeof records !== 'object' || Array.isArray(records) || !isPending(batch)) fail();
  for (const [key, record] of Object.entries(records)) {
    const line = Number(key), target = record?.target;
    if (!Number.isSafeInteger(line) || line < 2 || !record || typeof record !== 'object' || !['billed', 'closed'].includes(record.state) || !sortedLines(record.lines) || !record.lines.includes(line) || !Number.isSafeInteger(record.revision) || record.revision < 1 || typeof record.at !== 'string' || typeof record.note !== 'string') fail();
    if (record.state === 'billed' ? !target || typeof target !== 'object' || !/^[a-f0-9]{24}$/.test(target.importId) || target.importId === String(batch._id) || !/^[a-f0-9]{64}$/.test(target.sourceHash) || !sortedLines(target.lines) || target.lines.length !== record.lines.length : target !== undefined && target !== null) fail();
    result.set(line, record);
  }
  return result;
}

export function sourceReferenceGroups(batch) {
  const binding = batch.sourceReferences;
  if (binding === undefined || binding === null) return [];
  if (![1, 2, 3, 4].includes(binding.version) || binding.sourceHash !== batch.hash || !Array.isArray(binding.groups) || binding.groups.length > batch.rows.length) fail();
  // Explicit owner resolutions consume individual rows, including part of an otherwise identical group.
  // Validate the remaining automatic groups over the same free rows used by the emitter below.
  const resolutionLines = new Set(binding.groups.filter(g => g?.match === 'pending_resolution').flatMap(g => Array.isArray(g.lines) ? g.lines : []));
  const available = batch.rows.filter(r => !resolutionLines.has(r.line));
  const current = groups(available), seen = new Set(), seenLines = new Set();
  for (const group of binding.groups) {
    const candidate = group.match === 'pending_candidate', resolution = group.match === 'pending_resolution';
    const pending = group.match === 'pending_purchase' || candidate || resolution;
    if (group.match !== undefined && (!pending || binding.version < 2 || candidate && binding.version < 3 || resolution && binding.version !== 4)) fail();
    // A resolution group names its rows explicitly: the owner may pair one of two identical forecasts.
    const rows = resolution ? batch.rows.filter(r => group.lines.includes(r.line)) : pending ? available.filter(r => pendingGroupKey(batch, r) === group.fingerprint) : current.get(group.fingerprint);
    if (!rows?.length || seen.has(group.fingerprint) || !equal(group.lines, lines(rows))) fail();
    seen.add(group.fingerprint);
    for (const line of group.lines) { if (seenLines.has(line)) fail(); seenLines.add(line); }
    if (!['existing_import', 'source_overlap_review'].includes(group.state) || !Array.isArray(group.targets) || !group.targets.length || group.targets.length > 100) fail();
    if (candidate && group.state !== 'source_overlap_review') fail();
    const targets = new Set();
    for (const target of group.targets) {
      if (!/^[a-f0-9]{24}$/.test(target.importId) || target.importId === String(batch._id) || targets.has(target.importId) || !/^[a-f0-9]{64}$/.test(target.sourceHash)) fail();
      targets.add(target.importId);
      if (!Array.isArray(target.lines) || !target.lines.length || target.lines.some(n => !Number.isSafeInteger(n) || n < 2) || !equal(target.lines, [...new Set(target.lines)].sort((a, b) => a - b))) fail();
    }
    const exact = group.targets.length === 1 && group.targets[0].lines.length === rows.length;
    if (resolution ? group.state !== 'existing_import' || !exact : pending ? group.state === 'existing_import' && !exact : (group.state === 'existing_import') !== exact) fail();
  }
  return binding.groups;
}

// `previous` are the imports this batch may reference (the earlier ones); `history` is everything known about the account, including
// statements imported later, whose exact groups settle a forecast for every other statement (S1). At import time both are the stored
// account history; the creation-order rebuild passes the rebuilt earlier batches and the whole history.
// Each phase sees complete individual files. Between files it retains only row identities,
// matching results and settlement periods. The rebuild and the paged importer run the same rules.
function* matchingPhases(batch) {
  const identity = (id, line) => `${id}:${line}`;
  // Lines a finalized statement settled exactly, from the whole history: which statement did it, and its period for the recurrence rule.
  const settled = new Map();
  const settle = (key, period) => { if (!settled.has(key)) settled.set(key, period); };
  yield { source: 'history', visit(prior) {
    if (isPending(prior) && isFinalStatement(prior)) for (const row of activeImportRows(prior)) settle(identity(prior._id, row.line), prior.finalization.period);
    if (isFinalStatement(prior)) for (const group of sourceReferenceGroups(prior)) if (group.state === 'existing_import') for (const target of group.targets) for (const line of target.lines) settle(identity(target.importId, line), prior.finalization?.period || prior.period);
  } };
  // R1(b): the owner's billed decisions whose target is this statement become exact reference groups, ahead of every automatic rule. A
  // decision that no longer fits (rows gone, cards differ, the forecast settled exactly by another statement, rows already taken, a target
  // row the shared eligibility refuses) binds nothing; the rebuild report lists it as stale.
  const resolutionReferences = [], resolvedRows = new Set();
  if (!isPending(batch)) yield { source: 'resolutions', visit(prior) {
    if (!isPending(prior) || !prior.forecastResolutions) return;
    const records = forecastResolutions(prior), active = new Set(activeImportRows(prior).map(r => r.line)), seen = new Set();
    for (const record of records.values()) {
      if (record.state !== 'billed' || record.target.importId !== String(batch._id) || record.target.sourceHash !== batch.hash) continue;
      const key = record.lines.join(','); if (seen.has(key)) continue; seen.add(key);
      const forecast = record.lines.map(line => prior.rows.find(r => r.line === line)), rows = record.target.lines.map(line => batch.rows.find(r => r.line === line));
      const stale = !record.lines.every(line => sameDecision(records.get(line), record) && active.has(line) && !settled.has(identity(prior._id, line)))
        || rows.some(r => !r || resolvedRows.has(r.line)) || forecast.some((r, i) => !resolutionTargetEligible(r, rows[i]));
      if (stale) continue;
      for (const r of rows) resolvedRows.add(r.line);
      resolutionReferences.push({ match: 'pending_resolution', fingerprint: `resolution:${prior._id}:${key}`, lines: lines(rows), state: 'existing_import', targets: [{ importId: String(prior._id), sourceHash: prior.hash, lines: lines(forecast) }] });
    }
  } };
  const free = batch.rows.filter(r => !resolvedRows.has(r.line));
  const pendingRows = groups(free, row => pendingGroupKey(batch, row));
  const pendingGroups = new Map([...pendingRows.keys()].map(key => [key, []]));
  // A forecast the owner billed as another statement's rows is consumed: no statement matches it again, neither through the pending
  // groups nor through the Amex fingerprint (shared by a snapshot row and its statement row). A repeated snapshot still references it.
  const current = groups(free), candidates = new Map();
  const target = (prior, rows) => ({ importId: String(prior._id), sourceHash: prior.hash, lines: lines(rows) });
  const sorted = targets => targets.sort((a, b) => a.importId.localeCompare(b.importId));
  yield { source: 'purchases', visit(prior) {
    const bindings = sourceReferenceGroups(prior), decisions = forecastResolutions(prior);
    const inherited = new Set(bindings.flatMap(g => g.lines));
    const consumed = row => !isPending(batch) && decisions.get(row.line)?.state === 'billed';
    if (isPending(batch) || isPending(prior)) {
      const active = prior.rows.filter(row => !inherited.has(row.line) && !consumed(row));
      for (const [key, matching] of groups(active, row => pendingGroupKey(prior, row))) {
        const incoming = pendingRows.get(key);
        if (!incoming) continue;
        const open = matching.filter(row => decisions.get(row.line)?.state !== 'closed');
        const summary = rows => ({ target: target(prior, rows), exact: samePendingPurchases(incoming, rows) });
        const all = summary(matching);
        pendingGroups.get(key).push({ all, open: open.length === matching.length ? all : open.length ? summary(open) : null });
      }
    }
    for (const [fingerprint, rows] of groups(prior.rows)) {
      if (!current.has(fingerprint) || rows.some(r => inherited.has(r.line) || consumed(r))) continue;
      if (!candidates.has(fingerprint)) candidates.set(fingerprint, []);
      candidates.get(fingerprint).push(target(prior, rows));
    }
  } };
  const pendingReferences = [];
  for (const [fingerprint, matches] of pendingGroups) {
    const exact = list => list.length === 1 && list[0].exact;
    let eligible = matches.map(m => m.all);
    // A closed forecast can bind exactly. Otherwise only the still-open rows compete.
    if (!isPending(batch) && !exact(eligible)) eligible = matches.map(m => m.open).filter(Boolean);
    if (eligible.length) pendingReferences.push({ match: 'pending_purchase', fingerprint, lines: lines(pendingRows.get(fingerprint)),
      state: exact(eligible) ? 'existing_import' : 'source_overlap_review', targets: sorted(eligible.map(m => m.target)) });
  }
  const pendingLines = new Set(pendingReferences.flatMap(g => g.lines));
  const references = [...resolutionReferences, ...pendingReferences];
  for (const [fingerprint, targets] of candidates) {
    const rows = current.get(fingerprint);
    if (rows.some(row => pendingLines.has(row.line))) continue;
    references.push({ fingerprint, lines: lines(rows), state: targets.length === 1 && targets[0].lines.length === rows.length ? 'existing_import' : 'source_overlap_review', targets: sorted(targets) });
  }
  const matchedLines = new Set(references.flatMap(g => g.lines));
  const claimed = new Set();
  for (const group of references) if (group.state === 'existing_import') for (const target of group.targets) for (const line of target.lines) claimed.add(identity(target.importId, line));
  // A resolved forecast (billed or closed) is never a candidate target again: the owner's decision released its holds.
  const unmatched = [...pendingRows].filter(([, rows]) => !rows.some(r => matchedLines.has(r.line)));
  const reviewTargets = new Map(unmatched.map(([key]) => [key, []]));
  if (unmatched.length) yield { source: 'review', visit(prior) {
    const originals = activeImportRows(prior), decisions = forecastResolutions(prior);
    for (const [fingerprint, rows] of unmatched) {
      const matching = originals.filter(r => {
        const key = identity(prior._id, r.line);
        if (claimed.has(key) || decisions.has(r.line)) return false;
        if (isPending(prior) && settled.has(key)) {
          // A forecast a statement billed exactly is settled for every other statement. A closed forecast
          // can still recur in an older/revised snapshot; only activity after its confirmed period is independent of it.
          if (!isPending(batch)) return false;
          const period = settled.get(key);
          return pendingReviewCandidate({ ...batch, sourceStatus: 'pending' }, { ...rows[0], pendingPaymentMonth: rows[0].pendingPaymentMonth || rows[0].statementMonth }, { ...prior, sourceStatus: undefined, period }, { ...r, statementMonth: period.statementMonth });
        }
        // A statement whose coverage closed before the forecast's purchase date cannot be its bill (Aplus period.end is the month end,
        // Amex the processing range; a statement row dated after its coverage is refused at import, so an exact match is never dropped here).
        if (!isPending(batch) && isPending(prior) && batch.period?.end && batch.period.end < r.purchaseDate) return false;
        return pendingReviewCandidate(batch, rows[0], prior, r);
      });
      if (matching.length) reviewTargets.get(fingerprint).push(target(prior, matching));
    }
  } };
  const reviewReferences = [];
  for (const [fingerprint, targets] of reviewTargets) if (targets.length) {
    reviewReferences.push({ match: 'pending_candidate', fingerprint, lines: lines(pendingRows.get(fingerprint)), state: 'source_overlap_review', targets: sorted(targets) });
  }
  const result = { version: resolutionReferences.length ? 4 : reviewReferences.length ? 3 : pendingReferences.length ? 2 : 1, sourceHash: batch.hash, groups: [...references, ...reviewReferences] };
  sourceReferenceGroups({ ...batch, sourceReferences: result });
  return result;
}

const otherSource = (batch, prior) => scope(batch, prior) && String(prior._id) !== String(batch._id);

export function buildSourceReferences(batch, previous, history = previous) {
  const phases = matchingPhases(batch);
  for (let step = phases.next(); ; step = phases.next()) {
    if (step.done) return step.value;
    const { source, visit } = step.value;
    for (const prior of source === 'history' ? history : previous) if (otherSource(batch, prior)) visit(prior);
  }
}

export async function buildPagedSourceReferences(batch, readPhase) {
  const phases = matchingPhases(batch);
  for (let step = phases.next(); ; step = phases.next()) {
    if (step.done) return step.value;
    const { source, visit } = step.value;
    await readPhase(source, prior => { if (otherSource(batch, prior)) visit(prior); });
  }
}

export function verifySourceReferenceTarget(batch, group, target, prior) {
  if (!prior || String(prior._id) !== target.importId || !scope(batch, prior) || prior.hash !== target.sourceHash) fail();
  const resolved = forecastResolutions(prior), billed = line => resolved.get(line)?.state === 'billed';
  // A complete canonical group is accepted with or without the prior's resolved lines: the binding written before a resolution and
  // the one rebuilt after it both verify, so no write order can brick the account's reads.
  const complete = (full, chosen) => equal(chosen, lines(full)) || equal(chosen, lines(full.filter(r => !billed(r.line)))) || equal(chosen, lines(full.filter(r => !resolved.has(r.line))));
  if (group.match === 'pending_resolution') {
    if (isPending(batch) || !isPending(prior)) fail();
    const rows = batch.rows.filter(r => group.lines.includes(r.line)), forecast = prior.rows.filter(r => target.lines.includes(r.line));
    if (rows.length !== group.lines.length || forecast.length !== target.lines.length || rows.length !== forecast.length) fail();
    for (const line of target.lines) { const record = resolved.get(line); if (!record || record.state !== 'billed' || record.target.importId !== String(batch._id) || record.target.sourceHash !== batch.hash || !equal(record.target.lines, group.lines) || !equal(record.lines, target.lines)) fail(); }
    if (rows.some((r, i) => !resolutionTargetEligible(forecast[i], r)) || sourceReferenceGroups(prior).some(g => g.lines.some(line => target.lines.includes(line)))) fail();
    return;
  }
  if (group.match === 'pending_candidate') {
    const rows = prior.rows.filter(r => target.lines.includes(r.line));
    const current = batch.rows.find(r => group.lines.includes(r.line));
    const keys = new Set(rows.map(r => pendingGroupKey(prior, r)));
    // Preserve complete canonical groups, including repeated equal charges.
    const whole = activeImportRows(prior).filter(r => keys.has(pendingGroupKey(prior, r)));
    if (!equal(target.lines, lines(rows)) || !complete(whole, target.lines) || rows.some(r => !pendingReviewCandidate(batch, current, prior, r))) fail();
    return;
  }
  const pending = group.match === 'pending_purchase';
  const matching = prior.rows.filter(r => pending ? pendingGroupKey(prior, r) === group.fingerprint : r.fingerprint === group.fingerprint);
  if (!(pending ? complete(matching, target.lines) : equal(target.lines, lines(matching))) || sourceReferenceGroups(prior).some(g => g.lines.some(line => target.lines.includes(line)))) fail();
  if (pending) {
    if (!(isPending(batch) || isPending(prior))) fail();
    const exact = group.targets.length === 1 && samePendingPurchases(batch.rows.filter(r => group.lines.includes(r.line)), prior.rows.filter(r => target.lines.includes(r.line)));
    if ((group.state === 'existing_import') !== exact) fail();
  }
}

export function verifySourceReferences(batch, targets) {
  const result = sourceReferenceGroups(batch);
  for (const group of result) for (const target of group.targets) {
    verifySourceReferenceTarget(batch, group, target, targets.find(b => String(b._id) === target.importId));
  }
  return result;
}

export function activeImportRows(batch) {
  const excluded = new Set(sourceReferenceGroups(batch).flatMap(g => g.lines));
  return batch.rows.filter(row => !excluded.has(row.line));
}

export function sourceReferenceAt(batch, line) {
  return sourceReferenceGroups(batch).find(group => group.lines.includes(line)) || null;
}

export function purposeEvidence(values, evidence) {
  const conflict = ['purpose', 'customerId'].some(k => evidence[k]?.state === 'conflict');
  const known = values.purpose === 'company' || values.purpose === 'customer' && !!values.customerId;
  const source = evidence.purpose?.source || '', grade = evidence.purpose?.grade || '';
  return { state: conflict ? 'conflict' : !known ? 'unresolved' : grade === 'B' ? 'tentative' : 'supported', source, grade, reason: evidence.purpose?.reason || '' };
}
