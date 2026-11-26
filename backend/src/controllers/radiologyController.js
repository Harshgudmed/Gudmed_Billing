import { db } from '../config/db.js'
import { getOrgId, getActor } from "../lib/reqContext.js";
import { nextSeriesNumber } from "../lib/counters.js";
import { stripIdentity } from '../lib/stripIdentity.js'
import { resolveRequestedById } from '../lib/requestedBy.js'
import { todayRange, dayRange, parseScheduleDay } from '../lib/dates.js'
import { z } from 'zod'
import { PATIENT_SNAPSHOT_SELECT } from '../utils/patientSnapshot.js'
import { patientSearchWhere } from '../lib/patientSearch.js'
import { isOwned } from '../lib/tenant.js'
import { auditIpd } from '../inpatient/audit.js'
import { orderCancelCheck } from '../lib/invoiceFulfillment.js'

// ── Zod Schemas ────────────────────────────────────────────────────────────────

const examSchema = z.object({
  examName: z.string().min(1),
  examCategory: z.string().min(1),
  examCode: z.string().optional(),
  modality: z.string().optional(),
  bodyPart: z.string().optional(),
  description: z.string().optional(),
  preparationInstructions: z.string().optional(),
  estimatedDuration: z.number().int().positive().optional(),
  price: z.number().nonnegative().optional(),
  contrastRequired: z.boolean().optional(),
})

const orderSchema = z.object({
  patientId: z.string().min(1),
  examId: z.string().min(1),
  consultationId: z.string().optional(),
  clinicalIndication: z.string().optional(),
  provisionalDiagnosis: z.string().optional(),
  relevantHistory: z.string().optional(),
  urgency: z.string().optional(),
  scheduledDate: z.string().optional(),
  notes: z.string().optional(),
})

const reportSchema = z.object({
  orderId: z.string().min(1),
  technique: z.string().optional(),
  findings: z.string().optional(),
  impression: z.string().optional(),
  recommendations: z.string().optional(),
  hasCriticalFindings: z.boolean().optional(),
  criticalFindings: z.string().optional(),
  criticalNotifiedTo: z.string().optional(),
  comparedWithPrevious: z.boolean().optional(),
  comparisonNotes: z.string().optional(),
  dicomStudyUid: z.string().optional(),
  templateUsed: z.string().optional(),
  images: z.any().optional(),
  // reportedById/verifiedById/verifiedAt are NOT client fields — a report is
  // created as a draft (nothing is verified yet) and who wrote/signed it comes
  // from the session, never the body. See signerId() below.
})

const orderUpdateSchema = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  urgency: z.string().optional(),
  clinicalIndication: z.string().optional(),
  provisionalDiagnosis: z.string().optional(),
  relevantHistory: z.string().optional(),
  notes: z.string().optional(),
  scheduledDate: z.string().optional(),
  cancellationReason: z.string().optional(),
}).passthrough()

const reportUpdateSchema = z.object({
  id: z.string().min(1),
  technique: z.string().optional(),
  findings: z.string().optional(),
  impression: z.string().optional(),
  recommendations: z.string().optional(),
  hasCriticalFindings: z.boolean().optional(),
  criticalFindings: z.string().optional(),
  criticalNotifiedTo: z.string().optional(),
  comparedWithPrevious: z.boolean().optional(),
  comparisonNotes: z.string().optional(),
  status: z.string().optional(),
  // verifiedAt is a client timestamp ("now"); verifiedById is NOT accepted —
  // it is always the logged-in actor, resolved in the handler.
  verifiedAt: z.string().datetime().optional(),
}).passthrough()

const examUpdateSchema = z.object({
  id: z.string().min(1),
  examName: z.string().optional(),
  examCategory: z.string().optional(),
  examCode: z.string().optional(),
  modality: z.string().optional(),
  bodyPart: z.string().optional(),
  description: z.string().optional(),
  preparationInstructions: z.string().optional(),
  estimatedDuration: z.number().int().positive().optional(),
  price: z.number().nonnegative().optional(),
  contrastRequired: z.boolean().optional(),
  isActive: z.boolean().optional(),
}).passthrough()

// ── Helpers ────────────────────────────────────────────────────────────────────

// Shared patient snapshot fields — single source of truth (see utils/patientSnapshot).
const patientSelect = PATIENT_SNAPSHOT_SELECT

/**
 * Who writes or signs a report — the acting user, but only once they are
 * proved to be THIS hospital's user. Mirrors laboratoryController.js's
 * signerId(): never resolveRequestedById, which falls back to the org's
 * oldest active user and would print a real radiologist's name under a
 * report they never saw. An unattributable report must stay blank instead.
 */
async function signerId(client, organizationId, req) {
  const id = getActor(req).id
  if (!id) return null
  const user = await client.user.findFirst({ where: { id, organizationId }, select: { id: true } })
  return user?.id ?? null
}

// ── GET /api/radiology ─────────────────────────────────────────────────────────

export const getAll = async (req, res, next) => {
  try {
    const ORGANIZATION_ID = getOrgId(req)
    const { resource, status, urgency, examCategory, orderId, search, startDate, endDate, critical } = req.query

    // Pagination. NOTE: a second `Math.min(limit, 1000)` used to sit below this and
    // silently overrode the 2000 cap, so `?limit=2000` returned only 1000 rows and
    // the rest of the catalogue was unreachable (1927 exams → 927 invisible).
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 2000)
    const offset = Math.max(0, parseInt(req.query.offset) || 0)

    if (resource === 'exams') {
      const where = {
        organizationId: ORGANIZATION_ID,
        isActive: true,
        ...(examCategory ? { examCategory } : {}),
      }
      // Server-side search, so a picker never has to download the whole catalogue.
      if (search) {
        where.OR = [
          { examName: { contains: search, mode: 'insensitive' } },
          { examCode: { contains: search, mode: 'insensitive' } },
          { modality: { contains: search, mode: 'insensitive' } },
          { bodyPart: { contains: search, mode: 'insensitive' } },
        ]
      }
      const [data, total] = await Promise.all([
        db.radiologyExam.findMany({
          where,
          take: limit,
          skip: offset,
          orderBy: [{ examCategory: 'asc' }, { examName: 'asc' }],
        }),
        db.radiologyExam.count({ where }),
      ])

      const hasMore = (offset + limit) < total
      const page = Math.floor(offset / limit) + 1
      const totalPages = Math.ceil(total / limit)

      return res.json({
        success: true,
        data,
        meta: {
          total,
          limit,
          offset,
          page,
          totalPages,
          hasMore
        },
      })
    }

    if (resource === 'orders') {
      const where = {
        organizationId: ORGANIZATION_ID,
        ...(status ? { status } : {}),
        ...(urgency ? { urgency } : {}),
        ...(examCategory ? { exam: { examCategory } } : {}),
      }
      // Search on the server: the screen only holds one 15-row page, so a
      // browser-side filter could never see an order on page 2.
      const searchWhere = patientSearchWhere(search, 'patient', (term) => [
        { orderNumber: { contains: term, mode: 'insensitive' } },
      ])
      if (searchWhere) Object.assign(where, searchWhere)
      // dayRange resolves the day boundaries in the hospital's timezone.
      if (startDate || endDate) where.orderDate = dayRange(startDate, endDate)
      const [data, total] = await Promise.all([
        db.radiologyOrder.findMany({
          where,
          take: limit,
          skip: offset,
          include: {
            patient: { select: patientSelect },
            exam: true,
            report: true,
          },
          orderBy: { createdAt: 'desc' },
        }),
        db.radiologyOrder.count({ where }),
      ])

      const hasMore = (offset + limit) < total
      const page = Math.floor(offset / limit) + 1
      const totalPages = Math.ceil(total / limit)

      return res.json({
        success: true,
        data,
        meta: { total, limit, offset, page, totalPages, hasMore },
      })
    }

    if (resource === 'reports') {
      // This hospital's reports only. The list had no organizationId at all, so
      // every hospital's admin saw every hospital's radiology reports — with the
      // patient's name and the exam — the one list in this module that was not
      // scoped (orders, exams and stats all were).
      const where = {
        organizationId: ORGANIZATION_ID,
        ...(orderId ? { orderId } : {}),
        // draft / preliminary / final — the same values the Verify button sets.
        ...(status ? { status } : {}),
        ...(critical === 'true' ? { hasCriticalFindings: true } : {}),
      }
      // The Reports tab had no search or filter at all — only page numbers — so
      // finding one patient's report meant paging through every report in the
      // hospital. Same rule as the Orders list above (patientSearchWhere plus the
      // order number), one level deeper: a report reaches the patient through its
      // order, so the whole clause sits under `order`.
      const searchWhere = patientSearchWhere(search, 'patient', (term) => [
        { orderNumber: { contains: term, mode: 'insensitive' } },
      ])
      if (searchWhere) where.order = { ...(where.order || {}), ...searchWhere }
      if (examCategory) where.order = { ...(where.order || {}), exam: { examCategory } }
      // "Reported on", in the hospital's days (the shared dayRange). Every
      // report has this date — a draft carries the moment it was started — so a
      // date range never silently drops the drafts.
      if (startDate || endDate) where.reportedAt = dayRange(startDate, endDate)
      const [data, total] = await Promise.all([
        db.radiologyReport.findMany({
          where,
          take: limit,
          skip: offset,
          include: {
            order: {
              include: {
                patient: { select: patientSelect },
                exam: true,
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
        db.radiologyReport.count({ where }),
      ])

      const hasMore = (offset + limit) < total
      const page = Math.floor(offset / limit) + 1
      const totalPages = Math.ceil(total / limit)

      return res.json({
        success: true,
        data,
        meta: { total, limit, offset, page, totalPages, hasMore },
      })
    }

    if (resource === 'stats') {
      const today = todayRange()
      const [pending, inProgress, completedToday, criticalFindings, totalExams] =
        await Promise.all([
          db.radiologyOrder.count({ where: { organizationId: ORGANIZATION_ID, status: 'pending' } }),
          db.radiologyOrder.count({ where: { organizationId: ORGANIZATION_ID, status: 'in_progress' } }),
          db.radiologyOrder.count({ where: { organizationId: ORGANIZATION_ID, status: 'completed', orderDate: today } }),
          db.radiologyReport.count({
            where: { order: { organizationId: ORGANIZATION_ID }, hasCriticalFindings: true, verifiedAt: null },
          }),
          db.radiologyExam.count({ where: { organizationId: ORGANIZATION_ID, isActive: true } }),
        ])
      return res.json({ success: true, data: { pending, inProgress, completedToday, criticalFindings, totalExams } })
    }

    return res.status(400).json({ success: false, error: 'Invalid resource. Use: exams, orders, reports, stats' })
  } catch (err) {
    next(err)
  }
}

// ── POST /api/radiology ────────────────────────────────────────────────────────

export const create = async (req, res, next) => {
  try {
    const ORGANIZATION_ID = getOrgId(req)
    const { resource } = req.body

    if (resource === 'exam') {
      const parsed = examSchema.safeParse(req.body)
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Validation error', details: parsed.error.issues })
      }
      const {
        examName, examCategory, examCode, modality, bodyPart,
        description, preparationInstructions, estimatedDuration, price, contrastRequired,
      } = parsed.data

      const data = await db.radiologyExam.create({
        data: {
          organizationId: ORGANIZATION_ID,
          isActive: true,
          examName,
          examCategory,
          ...(examCode !== undefined ? { examCode } : {}),
          ...(modality !== undefined ? { modality } : {}),
          ...(bodyPart !== undefined ? { bodyPart } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(preparationInstructions !== undefined ? { preparationInstructions } : {}),
          ...(estimatedDuration !== undefined ? { estimatedDuration } : {}),
          ...(price !== undefined ? { price } : {}),
          ...(contrastRequired !== undefined ? { contrastRequired } : {}),
        },
      })
      return res.json({ success: true, data })
    }

    if (resource === 'order') {
      const parsed = orderSchema.safeParse(req.body)
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Validation error', details: parsed.error.issues })
      }
      const {
        patientId, examId, consultationId,
        clinicalIndication, provisionalDiagnosis, relevantHistory,
        urgency, scheduledDate, notes,
      } = parsed.data

      const actorId = getActor(req).id

      // patientId/examId are caller-supplied: without these guards an order (and
      // the patient demographics echoed back in the response) could be attached
      // to another hospital's patient. Shared isOwned tenant guard.
      if (!(await isOwned('patient', patientId, ORGANIZATION_ID))) {
        return res.status(404).json({ success: false, error: 'Patient not found' })
      }
      // isOwned only checks the org, not isActive — the exam picker (getAll
      // resource=exams) already filters isActive:true, but a retired exam's id
      // kept in a stale cache (or a direct call) must not still be orderable.
      const exam = await db.radiologyExam.findFirst({
        where: { id: examId, organizationId: ORGANIZATION_ID },
        select: { id: true, isActive: true },
      })
      if (!exam || exam.isActive === false) {
        return res.status(404).json({ success: false, error: 'Exam not found' })
      }
      // consultationId is optional but, like patientId/examId, caller-supplied —
      // without this check an order could link to another hospital's consultation.
      if (consultationId && !(await isOwned('consultation', consultationId, ORGANIZATION_ID))) {
        return res.status(404).json({ success: false, error: 'Consultation not found' })
      }

      // Atomic per-org counter inside the insert's transaction — `RAD${Date.now()}`
      // collided on the @unique orderNumber for two orders in the same millisecond.
      const data = await db.$transaction(async (tx) => {
        const orderNumber = await nextSeriesNumber(tx, ORGANIZATION_ID, 'RAD_ORDER', 'RAD')
        const requestedById = await resolveRequestedById(tx, ORGANIZATION_ID, actorId)

        return tx.radiologyOrder.create({
          data: {
            organizationId: ORGANIZATION_ID,
            orderNumber,
            patientId,
            examId,
            requestedById,
            status: 'pending',
            ...(consultationId !== undefined ? { consultationId } : {}),
            ...(clinicalIndication !== undefined ? { clinicalIndication } : {}),
            ...(provisionalDiagnosis !== undefined ? { provisionalDiagnosis } : {}),
            ...(relevantHistory !== undefined ? { relevantHistory } : {}),
            ...(urgency !== undefined ? { urgency } : {}),
            // Checked like a reschedule: a real day, not in the past. Blank = none.
            ...(scheduledDate ? { scheduledDate: parseScheduleDay(scheduledDate) } : {}),
            ...(notes !== undefined ? { notes } : {}),
          },
          include: {
            patient: { select: patientSelect },
            exam: true,
          },
        })
      })
      return res.json({ success: true, data })
    }

    if (resource === 'report') {
      const parsed = reportSchema.safeParse(req.body)
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Validation error', details: parsed.error.issues })
      }
      const {
        orderId, technique, findings, impression, recommendations,
        hasCriticalFindings, criticalFindings, criticalNotifiedTo,
        comparedWithPrevious, comparisonNotes,
        dicomStudyUid, templateUsed, images,
      } = parsed.data

      // Tenant guard: only report against an order that belongs to this org.
      // Without this, a caller could stamp a report onto ANOTHER org's order and
      // (below) flip that foreign order to 'reported'.
      const ownedOrder = await db.radiologyOrder.findFirst({
        where: { id: orderId, organizationId: ORGANIZATION_ID },
        select: { id: true, status: true },
      })
      if (!ownedOrder) return res.status(404).json({ success: false, error: 'Radiology order not found' })
      // A cancelled order never happened — a report must not resurrect it.
      if (ownedOrder.status === 'cancelled') {
        return res.status(409).json({ success: false, error: 'This radiology order was cancelled; a report cannot be filed against it.' })
      }

      const fields = {
        ...(technique !== undefined ? { technique } : {}),
        ...(findings !== undefined ? { findings } : {}),
        ...(impression !== undefined ? { impression } : {}),
        ...(recommendations !== undefined ? { recommendations } : {}),
        ...(hasCriticalFindings !== undefined ? { hasCriticalFindings } : {}),
        ...(criticalFindings !== undefined ? { criticalFindings } : {}),
        ...(criticalNotifiedTo !== undefined ? { criticalNotifiedTo } : {}),
        ...(comparedWithPrevious !== undefined ? { comparedWithPrevious } : {}),
        ...(comparisonNotes !== undefined ? { comparisonNotes } : {}),
        ...(dicomStudyUid !== undefined ? { dicomStudyUid } : {}),
        ...(templateUsed !== undefined ? { templateUsed } : {}),
        ...(images !== undefined ? { images } : {}),
        // Who wrote it — the logged-in user, never the request body.
        reportedById: await signerId(db, ORGANIZATION_ID, req),
      }

      // RadiologyReport.orderId is @unique: a plain create on a re-submit would
      // throw P2002 as a raw 500. Upsert instead (edit the existing report), and
      // flip the order to 'reported' in the SAME transaction so a report can't
      // be saved while the order is left stuck 'pending'. status defaults to
      // 'draft' only on first create — a later edit keeps whatever it reached.
      const data = await db.$transaction(async (tx) => {
        const existing = await tx.radiologyReport.findUnique({ where: { orderId }, select: { id: true } })
        const report = existing
          ? await tx.radiologyReport.update({ where: { id: existing.id }, data: fields })
          : await tx.radiologyReport.create({ data: { organizationId: ORGANIZATION_ID, orderId, status: 'draft', ...fields } })
        await tx.radiologyOrder.update({ where: { id: orderId }, data: { status: 'reported' } })
        return report
      })

      return res.json({ success: true, data })
    }

    return res.status(400).json({ success: false, error: 'Invalid resource. Use: exam, order, report' })
  } catch (err) {
    next(err)
  }
}

// ── PATCH /api/radiology ───────────────────────────────────────────────────────

export const update = async (req, res, next) => {
  try {
    const ORGANIZATION_ID = getOrgId(req)
    const { resource } = req.body

    if (resource === 'order') {
      const parsed = orderUpdateSchema.safeParse(req.body)
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Validation error', details: parsed.error.issues })
      }
      // `rescheduleReason` goes to the audit trail, not a column.
      const { id, resource: _r, rescheduleReason, ...fields } = parsed.data
      // .passthrough() keeps every unnamed key and they are spread straight into
      // update({ data }) — one shared list decides what a client may never move.
      stripIdentity(fields, 'radiologyOrder')

      // Tenant guard: only touch an order that belongs to this org.
      const owned = await db.radiologyOrder.findFirst({
        where: { id, organizationId: ORGANIZATION_ID },
        select: { id: true, status: true, scheduledDate: true, orderDate: true, orderNumber: true },
      })
      if (!owned) return res.status(404).json({ success: false, error: 'Radiology order not found' })

      // Cancelling a scan — the lab order's rules: only before the scan is
      // started, with a reason, and never with the patient's money kept
      // (lib/invoiceFulfillment.js orderCancelCheck); its own unpaid bill goes
      // with it. There were no rules: a completed scan could be cancelled, and a
      // paid one was, while the screen said a refund had been sent.
      let cancelBill = null
      if (fields.status === 'cancelled') {
        if (owned.status !== 'pending') {
          return res.status(409).json({ success: false, title: "Can't cancel", error: 'This scan has already been started, so it can no longer be cancelled.' })
        }
        if (!String(fields.cancellationReason || '').trim()) {
          return res.status(400).json({ success: false, title: 'Reason needed', error: 'Please give a reason for cancelling this scan.' })
        }
        const check = await orderCancelCheck(db, ORGANIZATION_ID, 'radiology', owned.orderNumber)
        if (check.refusal) return res.status(409).json({ success: false, ...check.refusal })
        cancelBill = check.cancelBill || null
      }

      // Moving the scan to another day — the same rules as a lab order: only
      // before the scan is started, with a reason, kept in the audit trail.
      // It used to take any date (past, or not a date at all) from any status,
      // and the screen wrote the reason over the order's notes.
      if (fields.scheduledDate !== undefined) {
        if (owned.status !== 'pending') {
          return res.status(409).json({ success: false, title: "Can't reschedule", error: 'This scan has already been started, so its date can no longer be changed.' })
        }
        if (!String(rescheduleReason || '').trim()) {
          return res.status(400).json({ success: false, title: 'Reason needed', error: 'Please give a reason for rescheduling.' })
        }
        fields.scheduledDate = parseScheduleDay(fields.scheduledDate)
      }

      const include = { patient: { select: patientSelect }, exam: true, report: true }
      const data = await db.$transaction(async (tx) => {
        if (fields.status === 'cancelled') {
          // orderCancelCheck above ran against `db`, before this transaction —
          // a payment landing in that gap would otherwise still cancel the scan
          // while `amountPaid: { lte: 0 }` below matched zero rows, leaving a
          // cancelled scan with a stranded, still-live paid bill. Re-check the
          // bill's live state here, inside the transaction, right before writing.
          if (cancelBill) {
            const live = await tx.invoice.findFirst({ where: { id: cancelBill.id, organizationId: ORGANIZATION_ID }, select: { amountPaid: true } })
            if (live && live.amountPaid > 0.005) {
              throw Object.assign(new Error(`This scan is paid on ${cancelBill.invoiceNumber}. Cancel it in Billing with "Cancel & refund" so the patient gets the money back.`), { status: 409 })
            }
          }
          // Only while still pending as the write lands: a scan started in the
          // same instant wins over a cancel read a moment earlier.
          const { count } = await tx.radiologyOrder.updateMany({
            where: { id, organizationId: ORGANIZATION_ID, status: 'pending' },
            data: { status: 'cancelled', cancellationReason: String(fields.cancellationReason).trim() },
          })
          if (count === 0) throw Object.assign(new Error('This scan has already been started, so it can no longer be cancelled.'), { status: 409 })
          if (cancelBill) {
            await tx.invoice.updateMany({
              where: { id: cancelBill.id, organizationId: ORGANIZATION_ID, amountPaid: { lte: 0 }, status: { not: 'cancelled' } },
              data: { status: 'cancelled', paymentStatus: 'cancelled', cancelledAt: new Date(), cancellationReason: `Scan cancelled: ${String(fields.cancellationReason).trim()}` },
            })
          }
          return tx.radiologyOrder.findFirst({ where: { id, organizationId: ORGANIZATION_ID }, include })
        }
        if (fields.scheduledDate !== undefined) {
          // Same compare-and-set as cancel: a scan started in the same instant
          // the reschedule lands must win, not be silently overwritten by a
          // date change read against a now-stale "still pending" snapshot.
          const { count } = await tx.radiologyOrder.updateMany({
            where: { id, organizationId: ORGANIZATION_ID, status: 'pending' },
            data: fields,
          })
          if (count === 0) throw Object.assign(new Error('This scan has already been started, so its date can no longer be changed.'), { status: 409 })
          return tx.radiologyOrder.findFirst({ where: { id, organizationId: ORGANIZATION_ID }, include })
        }
        return tx.radiologyOrder.update({ where: { id }, data: fields, include })
      })
      if (fields.scheduledDate !== undefined) {
        await auditIpd(req, ORGANIZATION_ID, {
          action: 'reschedule',
          entityType: 'radiology.order',
          entityId: id,
          before: { scheduledDate: owned.scheduledDate || owned.orderDate },
          after: { scheduledDate: fields.scheduledDate, rescheduleReason: String(rescheduleReason).trim() },
        })
      }
      return res.json({ success: true, data })
    }

    if (resource === 'report') {
      const parsed = reportUpdateSchema.safeParse(req.body)
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Validation error', details: parsed.error.issues })
      }
      const { id, resource: _r, ...fields } = parsed.data
      // .passthrough() keeps every unnamed key and they are spread straight into
      // update({ data }) — one shared list decides what a client may never move.
      stripIdentity(fields, 'radiologyReport')

      // Whoever signs it off is the logged-in user, not whatever the body claims.
      if (fields.verifiedAt) {
        fields.verifiedAt = new Date(fields.verifiedAt)
        fields.verifiedById = await signerId(db, ORGANIZATION_ID, req)
      }

      // Tenant guard via the parent order's org (RadiologyReport.organizationId is
      // nullable). Blocks cross-tenant tampering with radiology report content.
      const owned = await db.radiologyReport.findFirst({
        where: { id, order: { organizationId: ORGANIZATION_ID } },
        select: {
          id: true, verifiedAt: true, findings: true, impression: true,
          recommendations: true, hasCriticalFindings: true, criticalFindings: true,
        },
      })
      if (!owned) return res.status(404).json({ success: false, error: 'Radiology report not found' })

      // A verified report is signed. It may be amended — radiologists do correct
      // reports — but the change has to say why, and the record has to keep both
      // versions. The schema has carried amendmentReason / amendedAt / amendedById
      // since the table was written; nothing had ever filled them in.
      const CLINICAL = ['findings', 'impression', 'recommendations', 'hasCriticalFindings', 'criticalFindings']
      const changed = CLINICAL.filter((f) => fields[f] !== undefined && fields[f] !== owned[f])
      const reason = String(req.body?.amendmentReason || '').trim()
      if (owned.verifiedAt && changed.length && !reason) {
        return res.status(409).json({
          success: false,
          error: 'This report is already verified. To change it, give the reason for the amendment.',
          code: 'AMENDMENT_REASON_REQUIRED',
        })
      }
      if (owned.verifiedAt && changed.length) {
        fields.amendmentReason = reason
        fields.amendedAt = new Date()
        fields.amendedById = getActor(req).id || null
      }

      const data = await db.radiologyReport.update({
        where: { id },
        data: fields,
      })

      // …and a trace of who changed what, through the shared audit writer.
      if (owned.verifiedAt && changed.length) {
        await auditIpd(req, ORGANIZATION_ID, {
          action: 'amend',
          entityType: 'radiology.report',
          entityId: id,
          before: Object.fromEntries(changed.map((f) => [f, owned[f]])),
          after: { ...Object.fromEntries(changed.map((f) => [f, data[f]])), amendmentReason: reason },
        })
      }
      return res.json({ success: true, data })
    }

    if (resource === 'exam') {
      const parsed = examUpdateSchema.safeParse(req.body)
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: 'Validation error', details: parsed.error.issues })
      }
      const { id, resource: _r, ...fields } = parsed.data
      // .passthrough() keeps every unnamed key and they are spread straight into
      // update({ data }) — one shared list decides what a client may never move.
      stripIdentity(fields, 'radiologyExam')

      // Tenant guard: only touch an exam catalog entry that belongs to this org.
      const owned = await db.radiologyExam.findFirst({ where: { id, organizationId: ORGANIZATION_ID }, select: { id: true } })
      if (!owned) return res.status(404).json({ success: false, error: 'Radiology exam not found' })

      const data = await db.radiologyExam.update({
        where: { id },
        data: fields,
      })
      return res.json({ success: true, data })
    }

    return res.status(400).json({ success: false, error: 'Invalid resource. Use: order, report, exam' })
  } catch (err) {
    next(err)
  }
}
