import { nextSeriesNumber } from '../lib/counters.js'
import { patientSearchWhere } from '../lib/patientSearch.js'
import { db } from '../config/db.js'
import { getOrgId, safeMoney } from "../lib/reqContext.js";
import { isOwned } from "../lib/tenant.js";
import { PATIENT_NAME_SELECT } from '../lib/patientName.js'
import { listResponse } from '../lib/pagination.js'

const patientSelect = { ...PATIENT_NAME_SELECT, mrn: true, phonePrimary: true }

// Statuses that consume the policy's coverage limit.
const CONSUMING = ['approved', 'settled']

// The only valid claim statuses. Anything outside this set is junk and rejected
// with 400 (previously any string was stored verbatim).
const CLAIM_STATUSES = ['pending', 'submitted', 'approved', 'rejected', 'settled']

// A claim's effective consumption against coverage — mirrors withUsage: the
// approved amount once known, otherwise the claimed amount.
function effectiveAmount(claim) {
  return claim.approvedAmount ?? claim.claimAmount ?? 0
}

// Money-safety guard: block a CONSUMING (approved/settled) claim from pushing a
// case's total usage past its coverageLimit (which would drive `balance`
// unboundedly negative). Sums the effective amount of OTHER consuming claims on
// the case and rejects if adding this one exceeds the limit.
// coverageLimit of 0/null is treated as NO coverage (limit 0), consistent with
// withUsage's `coverageLimit || 0`, so any positive consuming amount is rejected —
// the safer reading for money safety. Returns an error string or null.
// `client` lets the caller pass a transaction (tx) so the consumed-total read
// happens inside the same transaction that locks the case row — otherwise two
// concurrent claims both read the pre-state and both pass, overrunning the limit.
async function coverageError(caseId, orgId, newStatus, effAmount, excludeClaimId, client = db) {
  if (!CONSUMING.includes(newStatus)) return null
  const insCase = await client.insuranceCase.findFirst({
    where: { id: caseId, organizationId: orgId },
    select: {
      coverageLimit: true,
      claims: {
        where: excludeClaimId ? { id: { not: excludeClaimId } } : undefined,
        select: { status: true, claimAmount: true, approvedAmount: true },
      },
    },
  })
  if (!insCase) return null // case-existence is validated separately by the caller
  const limit = insCase.coverageLimit || 0
  const consumed = insCase.claims
    .filter((c) => CONSUMING.includes(c.status))
    .reduce((sum, c) => sum + effectiveAmount(c), 0)
  if (consumed + effAmount > limit) {
    return `Claim exceeds coverage limit: already consumed ${consumed} of ${limit}, this claim would add ${effAmount}`
  }
  return null
}

function withUsage(insCase) {
  const claims = insCase.claims || []
  const amountUsed = claims
    .filter((c) => CONSUMING.includes(c.status))
    .reduce((sum, c) => sum + (c.approvedAmount ?? c.claimAmount ?? 0), 0)
  const claimsPending = claims.filter((c) => ['pending', 'submitted'].includes(c.status)).length
  return { ...insCase, amountUsed, balance: (insCase.coverageLimit || 0) - amountUsed, claimsPending }
}

// ── Cases ────────────────────────────────────────────────────────────────────

async function getCases(req, res, ORG_ID) {
  const { search, payerType, status } = req.query
  const where = { organizationId: ORG_ID }
  if (payerType && payerType !== 'all') where.payerType = payerType
  if (status && status !== 'all') where.status = status
  const searchWhere = patientSearchWhere(search, 'patient', (term) => [
    { insurerName: { contains: term, mode: 'insensitive' } },
    { tpaName: { contains: term, mode: 'insensitive' } },
    { policyNumber: { contains: term, mode: 'insensitive' } },
  ])
  if (searchWhere) Object.assign(where, searchWhere)

  // Bounded list, not the whole table. This used to load EVERY case WITH every
  // claim and compute the tiles from that in-memory array — unbounded memory on
  // a large hospital. listResponse caps the rows (and returns the real `total`
  // plus a `truncated` flag the screen shows), while the tiles are counted in
  // the database over the whole filtered set, so they stay accurate past the cap.
  const body = await listResponse(db.insuranceCase, {
    req,
    where,
    include: {
      patient: { select: patientSelect },
      claims: { orderBy: { createdAt: 'desc' } },
    },
    orderBy: { createdAt: 'desc' },
  })
  body.data = body.data.map(withUsage)

  const [byPayer, claimsPending] = await Promise.all([
    db.insuranceCase.groupBy({ by: ['payerType'], where, _count: { _all: true } }),
    // Claims (across the filtered cases) still awaiting a decision — the same
    // ['pending','submitted'] set withUsage counts per case.
    db.insuranceClaim.count({ where: { status: { in: ['pending', 'submitted'] }, case: where } }),
  ])
  const payerCount = (type) => byPayer.find((g) => g.payerType === type)?._count._all || 0
  body.stats = {
    tpaPatients: payerCount('TPA'),
    insurancePatients: payerCount('INSURANCE'),
    claimsPending,
  }
  res.json(body)
}

// The Billing screen's claims list: one page of claims, newest first, filtered
// by status (one, or a comma list such as "approved,settled" for a tile) and a
// search, plus how many claims each status holds under the same search. The
// tiles are summed from those counts, so each one equals the rows its filter
// shows across the whole hospital — they were counted from the rows the browser
// held, and the "Approved / Settled" tile opened the approved ones only.
async function getClaims(req, res, ORG_ID) {
  const statuses = String(req.query.status || '').split(',').map((s) => s.trim()).filter(Boolean)
  if (statuses.some((s) => !CLAIM_STATUSES.includes(s))) {
    return res.status(400).json({ success: false, error: `status must be one of: ${CLAIM_STATUSES.join(', ')}` })
  }
  const searched = { organizationId: ORG_ID }
  const term = String(req.query.search || '').trim()
  if (term) {
    // A claim number is one word; the policy, insurer and patient are matched
    // word by word, as every patient search in the app is.
    const caseWhere = patientSearchWhere(term, 'patient', (t) => [
      { insurerName: { contains: t, mode: 'insensitive' } },
      { tpaName: { contains: t, mode: 'insensitive' } },
      { policyNumber: { contains: t, mode: 'insensitive' } },
    ])
    searched.OR = [{ claimNumber: { contains: term, mode: 'insensitive' } }, { case: caseWhere }]
  }
  const body = await listResponse(db.insuranceClaim, {
    req,
    where: statuses.length ? { ...searched, status: { in: statuses } } : searched,
    include: { case: { select: { insurerName: true, tpaName: true, policyNumber: true, patient: { select: patientSelect } } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    summary: async () => {
      const groups = await db.insuranceClaim.groupBy({ by: ['status'], where: searched, _count: { _all: true } })
      return {
        total: groups.reduce((sum, g) => sum + g._count._all, 0),
        byStatus: Object.fromEntries(groups.map((g) => [g.status, g._count._all])),
      }
    },
  })
  res.json(body)
}

// Optional date field → { ok, value }: absent/empty is null; a valid string is
// a Date; anything unparseable is `ok:false` so the caller returns a clean 400.
// A bare `new Date("not-a-date")` is a truthy Invalid Date — handing that to
// Prisma threw, and (before the awaits above) killed the whole process.
function parseOptionalDate(v) {
  if (v === undefined || v === null || v === '') return { ok: true, value: null }
  const d = new Date(v)
  if (Number.isNaN(d.getTime())) return { ok: false }
  return { ok: true, value: d }
}

async function createCase(req, res, ORG_ID) {
  const { patientId, payerType, insurerName, tpaName, policyNumber, coverageLimit, status, validFrom, validTo, notes } = req.body
  if (!patientId) return res.status(400).json({ success: false, error: 'patientId is required' })
  if (!insurerName) return res.status(400).json({ success: false, error: 'insurerName is required' })
  const patient = await db.patient.findFirst({ where: { id: patientId, organizationId: ORG_ID }, select: { id: true } })
  if (!patient) return res.status(400).json({ success: false, error: 'Patient not found in this organization' })

  const coverageVal = safeMoney(coverageLimit)
  if (coverageVal === null) return res.status(400).json({ success: false, error: 'coverageLimit must be a non-negative number' })

  const vf = parseOptionalDate(validFrom)
  if (!vf.ok) return res.status(400).json({ success: false, error: 'validFrom is not a valid date' })
  const vt = parseOptionalDate(validTo)
  if (!vt.ok) return res.status(400).json({ success: false, error: 'validTo is not a valid date' })

  const insCase = await db.insuranceCase.create({
    data: {
      organizationId: ORG_ID,
      patientId,
      payerType: payerType === 'TPA' ? 'TPA' : 'INSURANCE',
      insurerName,
      tpaName: tpaName || null,
      policyNumber: policyNumber || null,
      coverageLimit: coverageVal,
      status: status || 'Active',
      validFrom: vf.value,
      validTo: vt.value,
      notes: notes || null,
      createdById: req.user?.userId || null,
    },
    include: { patient: { select: patientSelect }, claims: true },
  })
  res.json({ success: true, data: withUsage(insCase) })
}

async function updateCase(req, res, ORG_ID) {
  const { id } = req.body
  if (!id) return res.status(400).json({ success: false, error: 'id is required' })
  // Tenant guard: only touch a case that belongs to this org (no cross-tenant write).
  if (!(await isOwned('insuranceCase', id, ORG_ID))) return res.status(404).json({ success: false, error: 'Insurance case not found' })
  const data = {}
  const allowed = ['insurerName', 'tpaName', 'policyNumber', 'status', 'notes']
  for (const k of allowed) if (req.body[k] !== undefined) data[k] = req.body[k] || null
  if (req.body.payerType !== undefined) data.payerType = req.body.payerType === 'TPA' ? 'TPA' : 'INSURANCE'
  if (req.body.coverageLimit !== undefined) {
    const v = safeMoney(req.body.coverageLimit)
    if (v === null) return res.status(400).json({ success: false, error: 'coverageLimit must be a non-negative number' })
    data.coverageLimit = v
  }
  if (req.body.validFrom !== undefined) {
    const vf = parseOptionalDate(req.body.validFrom)
    if (!vf.ok) return res.status(400).json({ success: false, error: 'validFrom is not a valid date' })
    data.validFrom = vf.value
  }
  if (req.body.validTo !== undefined) {
    const vt = parseOptionalDate(req.body.validTo)
    if (!vt.ok) return res.status(400).json({ success: false, error: 'validTo is not a valid date' })
    data.validTo = vt.value
  }

  const insCase = await db.insuranceCase.update({
    where: { id },
    data,
    include: { patient: { select: patientSelect }, claims: { orderBy: { createdAt: 'desc' } } },
  })
  res.json({ success: true, data: withUsage(insCase) })
}

// ── Claims ───────────────────────────────────────────────────────────────────

async function createClaim(req, res, ORG_ID) {
  const { caseId, claimAmount, approvedAmount, status, diagnosis, remarks } = req.body
  if (!caseId) return res.status(400).json({ success: false, error: 'caseId is required' })
  const insCase = await db.insuranceCase.findFirst({ where: { id: caseId, organizationId: ORG_ID }, select: { id: true } })
  if (!insCase) return res.status(400).json({ success: false, error: 'Insurance case not found' })

  const claimVal = safeMoney(claimAmount)
  const approvedVal = (approvedAmount == null || approvedAmount === '') ? null : safeMoney(approvedAmount)
  if (claimVal === null || approvedVal === null && !(approvedAmount == null || approvedAmount === ''))
    return res.status(400).json({ success: false, error: 'claimAmount / approvedAmount must be non-negative numbers' })

  const st = status || 'pending'
  if (!CLAIM_STATUSES.includes(st))
    return res.status(400).json({ success: false, error: `status must be one of: ${CLAIM_STATUSES.join(', ')}` })

  // Money-safety: a new approved/settled claim must not overrun the case
  // coverage. The check is done INSIDE the transaction after locking the case
  // row, so two concurrent claims serialise — the second reads the first's
  // now-committed amount and is correctly rejected, instead of both passing a
  // stale pre-transaction read and overrunning the limit.
  let claim
  try {
    claim = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "InsuranceCase" WHERE id = ${caseId} AND "organizationId" = ${ORG_ID} FOR UPDATE`
      const covErr = await coverageError(caseId, ORG_ID, st, approvedVal ?? claimVal ?? 0, null, tx)
      if (covErr) { const e = new Error(covErr); e.coverage = true; throw e }
      return tx.insuranceClaim.create({
        data: {
          organizationId: ORG_ID,
          caseId,
          claimNumber: await nextSeriesNumber(tx, ORG_ID, 'INS_CLAIM', 'CLM'),
          claimAmount: claimVal,
          approvedAmount: approvedVal,
          status: st,
          diagnosis: diagnosis || null,
          remarks: remarks || null,
          submittedAt: ['submitted', 'approved', 'rejected', 'settled'].includes(st) ? new Date() : null,
          settledAt: st === 'settled' ? new Date() : null,
          createdById: req.user?.userId || null,
        },
      })
    })
  } catch (e) {
    if (e.coverage) return res.status(400).json({ success: false, error: e.message })
    throw e
  }
  res.json({ success: true, data: claim })
}

async function updateClaim(req, res, ORG_ID) {
  const { id } = req.body
  if (!id) return res.status(400).json({ success: false, error: 'id is required' })
  // Tenant guard: only touch a claim that belongs to this org (blocks cross-tenant
  // tampering with claimAmount / approvedAmount / status). Fetch its current
  // values too, so we can validate the RESULT of the edit against coverage.
  const existing = await db.insuranceClaim.findFirst({
    where: { id, organizationId: ORG_ID },
    select: { id: true, caseId: true, status: true, claimAmount: true, approvedAmount: true },
  })
  if (!existing) return res.status(404).json({ success: false, error: 'Insurance claim not found' })
  const data = {}
  if (req.body.diagnosis !== undefined) data.diagnosis = req.body.diagnosis || null
  if (req.body.remarks !== undefined) data.remarks = req.body.remarks || null
  if (req.body.claimAmount !== undefined) {
    const v = safeMoney(req.body.claimAmount)
    if (v === null) return res.status(400).json({ success: false, error: 'claimAmount must be a non-negative number' })
    data.claimAmount = v
  }
  if (req.body.approvedAmount !== undefined) {
    if (req.body.approvedAmount === '' || req.body.approvedAmount == null) {
      data.approvedAmount = null
    } else {
      const v = safeMoney(req.body.approvedAmount)
      if (v === null) return res.status(400).json({ success: false, error: 'approvedAmount must be a non-negative number' })
      data.approvedAmount = v
    }
  }
  if (req.body.status !== undefined) {
    if (!CLAIM_STATUSES.includes(req.body.status))
      return res.status(400).json({ success: false, error: `status must be one of: ${CLAIM_STATUSES.join(', ')}` })
    data.status = req.body.status
    if (['submitted', 'approved', 'rejected', 'settled'].includes(req.body.status)) data.submittedAt = new Date()
    if (req.body.status === 'settled') data.settledAt = new Date()
  }

  // Money-safety: validate the claim's RESULTING state (post-edit status +
  // amounts) against the case coverage, excluding THIS claim from the already-
  // consumed sum so an in-place edit doesn't double-count itself.
  const resultStatus = data.status ?? existing.status
  const resultClaimAmount = data.claimAmount ?? existing.claimAmount
  const resultApprovedAmount = 'approvedAmount' in data ? data.approvedAmount : existing.approvedAmount
  const effAmount = resultApprovedAmount ?? resultClaimAmount ?? 0
  // Same money-safety race as createClaim: check coverage inside a transaction
  // that locks the case row, so a concurrent create/edit on the same case can't
  // slip past a stale read.
  let claim
  try {
    claim = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "InsuranceCase" WHERE id = ${existing.caseId} AND "organizationId" = ${ORG_ID} FOR UPDATE`
      const covErr = await coverageError(existing.caseId, ORG_ID, resultStatus, effAmount, existing.id, tx)
      if (covErr) { const e = new Error(covErr); e.coverage = true; throw e }
      return tx.insuranceClaim.update({ where: { id }, data })
    })
  } catch (e) {
    if (e.coverage) return res.status(400).json({ success: false, error: e.message })
    throw e
  }
  res.json({ success: true, data: claim })
}

// ── Dispatchers (resource-based) ───────────────────────────────────────────────

// NOTE the `await` on every delegate below. Without it, an async rejection in
// createCase/updateCase (e.g. a bad date reaching Prisma) escaped this try/catch,
// became an unhandledRejection, and — with no process-level handler — KILLED the
// whole Node process, taking the entire API down for every tenant. Awaiting the
// delegate keeps its errors inside the try, so they become a clean 500 (or the
// 400 the date guard now returns) instead of a crash.
export async function getAll(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    // ?resource=claims: the Billing screen's paged claims list. Otherwise cases,
    // each with its claims nested (the Insurance / TPA screen).
    if (req.query.resource === 'claims') return await getClaims(req, res, ORG_ID)
    return await getCases(req, res, ORG_ID)
  } catch (err) { next(err) }
}

export async function create(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    if (req.query.resource === 'claims') return await createClaim(req, res, ORG_ID)
    return await createCase(req, res, ORG_ID)
  } catch (err) { next(err) }
}

export async function update(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    if (req.query.resource === 'claims') return await updateClaim(req, res, ORG_ID)
    return await updateCase(req, res, ORG_ID)
  } catch (err) { next(err) }
}

export async function remove(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const { id, resource } = req.query
    if (!id) return res.status(400).json({ success: false, error: 'id is required' })
    // Tenant-scoped delete: the org filter ensures we can only delete OUR rows.
    const { count } = resource === 'claims'
      ? await db.insuranceClaim.deleteMany({ where: { id, organizationId: ORG_ID } })
      : await db.insuranceCase.deleteMany({ where: { id, organizationId: ORG_ID } }) // claims cascade
    if (count === 0) return res.status(404).json({ success: false, error: 'Not found' })
    res.json({ success: true })
  } catch (err) { next(err) }
}
