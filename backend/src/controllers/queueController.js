import { db } from '../config/db.js'
import { getOrgId, getActor } from "../lib/reqContext.js";
import { emitDisplayRefresh, emitDataChanged } from "../lib/realtime.js";
import { z } from 'zod'
import { nextQueueNumber } from '../utils/queueNumber.js'
import { getPagination, paginationMeta } from '../lib/pagination.js'
import { priorityRank, QUEUE_ORDER_BY } from '../lib/queuePriority.js'
import { dayRange, todayRange } from '../lib/dates.js'
import { syncAppointmentsToQueue, NOT_QUEUEABLE, VISIT_OVER, keepVisitInStep } from '../lib/queueSync.js'
import { isOwned } from '../lib/tenant.js'
import { PATIENT_NAME_SELECT, patientFullName } from '../lib/patientName.js'
import { roleWorksIn } from '../lib/roleModules.js'
import { scopedDoctorId } from '../utils/scope.js'

/**
 * Why this person may not move this queue entry, or null. The queue is run by
 * reception and the administrator for everyone, and by a doctor for their own
 * patients — booked with them, returning to them, or a walk-in nobody has yet.
 * A doctor could complete another doctor's patient and call Dr B's next one;
 * a nurse, who has no queue, could call patients in.
 */
function queueWriteProblem(req, entry) {
  if (!roleWorksIn(req.user?.role, 'queue')) return 'You do not run the queue'
  const me = scopedDoctorId(req)
  if (me && entry?.assignedToId && entry.assignedToId !== me && entry.followUpDoctorId !== me) {
    return 'This patient is in another doctor\'s queue'
  }
  return null
}

const OVER_WORDS = {
  completed: 'completed',
  cancelled: 'cancelled',
  no_show: 'marked as a no-show',
  rescheduled: 'rescheduled to another slot',
}

/**
 * Why this queue entry can no longer be called in, alerted, completed or
 * re-prioritised, or null. A visit that is over — on the queue row itself or on
 * its appointment — has left the queue. The queue screen offers no buttons on
 * such a row (QueueRow); this refuses the same for any caller, which is what
 * stopped a rescheduled visit's old row being called in at its old slot.
 * `entry` carries `status` and `appointment: { status }`.
 */
function visitOverProblem(entry) {
  const over = [entry?.status, entry?.appointment?.status].find((s) => VISIT_OVER.includes(s))
  return over
    ? `This visit is already ${OVER_WORDS[over] || over}, so it is no longer in the queue. Refresh the queue to see who is waiting.`
    : null
}

const queueSchema = z.object({
  patientId: z.string(),
  // Set when reception/staff add a walk-in to the queue on behalf of an
  // existing appointment (rather than a pure walk-in) — links the two
  // features via QueueManagement.appointmentId.
  appointmentId: z.string().optional(),
  serviceArea: z.string(),
  serviceType: z.string().optional(),
  priority: z.string().default('normal'),
  assignedToId: z.string().optional(),
  assignedRoom: z.string().optional(),
  roomId: z.string().optional(),
  visitType: z.enum(['new', 'follow_up']).default('new'),
  // Only meaningful for a 'follow_up' entry in a shared (multiple-doctor)
  // room — see lib/activeDoctor.js. Ignored otherwise.
  followUpDoctorId: z.string().optional(),
})

// PATCH /:id — whitelist only. organizationId/patientId/queueNumber are never
// client-writable (mass-assignment protection — matches the pattern used in
// appointmentController.js).
const queueUpdateSchema = z.object({
  status: z.enum(['waiting', 'called', 'in_progress', 'completed', 'cancelled', 'no_show']).optional(),
  priority: z.string().optional(),
  assignedToId: z.string().optional(),
  assignedRoom: z.string().optional(),
  roomId: z.string().optional(),
  visitType: z.enum(['new', 'follow_up']).optional(),
  followUpDoctorId: z.string().nullable().optional(),
  estimatedWaitMinutes: z.number().optional(),
  displayMessage: z.string().optional(),
})

// How often the appointment→queue self-heal may actually run, per org+date
// range. Keyed by range as well as org because "today" and a historical range
// are different scans, and a user paging through last month must not starve
// today's heal (or vice versa).
const SYNC_EVERY_MS = 60_000
const lastSyncAt = new Map() // `${orgId}|${startDate}|${endDate}` -> epoch ms

const SEARCHABLE_PATIENT_FIELDS = ['firstName', 'middleName', 'lastName', 'mrn', 'phonePrimary']

function queueSearchWhere(search) {
  const terms = String(search || '').trim().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return null

  return {
    AND: terms.map((term) => ({
      OR: [
        { queueNumber: { contains: term, mode: 'insensitive' } },
        ...SEARCHABLE_PATIENT_FIELDS.map((field) => ({
          patient: { is: { [field]: { contains: term, mode: 'insensitive' } } },
        })),
      ],
    })),
  }
}

async function syncIfDue(organizationId, startDate, endDate) {
  const key = `${organizationId}|${startDate || ''}|${endDate || ''}`
  const now = Date.now()
  if (now - (lastSyncAt.get(key) || 0) < SYNC_EVERY_MS) return
  // Stamped BEFORE awaiting, so concurrent requests in the same window (several
  // open queue tabs polling together) do not all start their own sync.
  lastSyncAt.set(key, now)
  await syncAppointmentsToQueue(organizationId, startDate, endDate)
}

// GET /api/triage  (reads queue data)
export async function getQueue(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const { serviceArea, status, search, startDate, endDate, roomId } = req.query
    const { page, limit, skip } = getPagination(req.query)

    // The queue is derived from appointments — a patient with an appointment
    // today is in the queue, with no check-in step (client's rule).
    //
    // Booking now writes the queue row in the same transaction as the
    // appointment, so this sync is no longer what makes a new patient appear;
    // it is the self-heal for rows that predate that, for imported/seeded
    // appointments, and for slot or room changes.
    //
    // That matters because this screen now POLLS every 5s. The sync is not
    // cheap — it scans the day's appointments and took ~2.2s against this
    // dataset — so running it on every poll would put a permanent 2s query on
    // the pool for each open queue tab. Throttled per org+range, exactly like
    // the display board's healTodaysQueue().
    if (startDate || endDate) {
      await syncIfDue(ORG_ID, startDate, endDate)
    }

    // Everything except the status filter. The per-status tile counts are built
    // from this so that clicking one tile (which sets `status`) narrows the
    // table WITHOUT collapsing the other tiles to zero — the counts stay a
    // stable breakdown of the current date/search scope.
    const baseWhere = { organizationId: ORG_ID }
    if (serviceArea && serviceArea !== 'all') baseWhere.serviceArea = serviceArea
    if (roomId) baseWhere.roomId = roomId
    // Day boundaries in the HOSPITAL's timezone, not the server's — a dev laptop
    // runs in IST and Render runs in UTC, so the old parse shifted "today" by 5h30m
    // and hid patients from the production queue.
    if (startDate || endDate) {
      baseWhere.joinedQueueAt = dayRange(startDate, endDate)
    }
    const searchWhere = queueSearchWhere(search)
    if (searchWhere) Object.assign(baseWhere, searchWhere)

    // A DOCTOR sees only THEIR OWN patients' queue — the ones booked with them
    // (assignedToId) or returning to them (followUpDoctorId) — never the rest of
    // the hospital's. Admin/reception see everything. Combined via AND so it
    // still respects any active search/date/status filter above.
    // (No-op while AUTH_ENFORCED is off in dev, since there is no actor role
    // then; it takes effect in production where the role comes from the token.)
    const actor = getActor(req)
    if (actor.role === 'doctor' && actor.id) {
      const mine = { OR: [{ assignedToId: actor.id }, { followUpDoctorId: actor.id }] }
      baseWhere.AND = baseWhere.AND
        ? [...(Array.isArray(baseWhere.AND) ? baseWhere.AND : [baseWhere.AND]), mine]
        : [mine]
    }

    // The listed page (and its total) additionally honour the status filter.
    const where = (status && status !== 'all')
      ? { ...baseWhere, status }
      : baseWhere

    // priorityRank first (urgent group on top), then joinedQueueAt — which is
    // stamped to "now" on a priority change, so a newly-urgent patient lands at
    // the BOTTOM of the urgent group (the client's rule). See QUEUE_ORDER_BY for
    // why createdAt is the final tiebreak and why this must stay one shared
    // constant rather than a copy re-typed at each call site.
    const orderBy = QUEUE_ORDER_BY

    // Counts span the whole filtered set, not just this page — otherwise the
    // header tiles would only ever count the rows currently on screen.
    // `summary` is the shape useServerPagination already exposes to callers.
    const [queue, total, byStatus] = await Promise.all([
      db.queueManagement.findMany({
        where,
        take: limit,
        skip,
        orderBy,
        include: {
          patient: {
            select: { ...PATIENT_NAME_SELECT, phonePrimary: true, gender: true, dateOfBirth: true },
          },
        },
      }),
      db.queueManagement.count({ where }),
      db.queueManagement.groupBy({ by: ['status'], where: baseWhere, _count: { _all: true } }),
    ])

    const now = new Date()
    const TERMINAL = ['completed', 'cancelled', 'no_show']
    const queueWithWaitTime = queue.map(item => {
      // Wait time = time spent waiting to be seen, so it must STOP counting once
      // the patient leaves the waiting state — otherwise a patient seen days ago
      // shows an ever-growing wait of hundreds of hours. Freeze at the first
      // "attended" moment; fall back to updatedAt for a terminal row that was
      // never called, and only keep ticking against `now` while still waiting.
      const attendedAt = item.serviceStartedAt || item.calledAt || item.serviceCompletedAt
      const endRef = attendedAt ? new Date(attendedAt)
        : TERMINAL.includes(item.status) ? new Date(item.updatedAt)
        : now
      const waitTime = item.joinedQueueAt
        ? Math.max(0, Math.floor((endRef.getTime() - new Date(item.joinedQueueAt).getTime()) / 60000))
        : 0
      return { ...item, waitTime }
    })

    res.json({
      success: true,
      data: queueWithWaitTime,
      pagination: paginationMeta(page, limit, total),
      summary: Object.fromEntries(byStatus.map(r => [r.status, r._count._all])),
    })
  } catch (err) {
    next(err)
  }
}

// POST /api/triage  (adds patient to queue)
export async function addToQueue(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const validatedData = queueSchema.parse(req.body)
    // Every caller-supplied id is org-checked, not just the room. Without the
    // patient/appointment guards a crafted request could join another hospital's
    // patient to this queue — and the appointmentId upsert below would return
    // THEIR existing queue row (patient name and all) in the response, making it
    // a cross-tenant read as well as a write.
    if (validatedData.roomId && !(await isOwned('room', validatedData.roomId, ORG_ID))) {
      return res.status(400).json({ success: false, error: 'Room not found' })
    }
    if (validatedData.patientId && !(await isOwned('patient', validatedData.patientId, ORG_ID))) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }
    if (validatedData.appointmentId) {
      // Ownership AND liveness in one read. isOwned() only proves the row exists
      // in this org — it cannot see the status, and a cancelled appointment still
      // exists. Without the status check this endpoint put the patient the
      // receptionist had just cancelled back on the queue and the public display
      // board, which is how three such rows reached production (the queue rows
      // were created a MONTH after their appointment was cancelled).
      const appointment = await db.appointment.findFirst({
        where: { id: validatedData.appointmentId, organizationId: ORG_ID },
        select: { status: true },
      })
      if (!appointment) {
        return res.status(404).json({ success: false, error: 'Appointment not found' })
      }
      if (NOT_QUEUEABLE.includes(appointment.status)) {
        return res.status(409).json({
          success: false,
          code: 'APPOINTMENT_NOT_LIVE',
          error: `This appointment is ${appointment.status} — it cannot be added to the queue.`,
        })
      }
    }
    if (validatedData.assignedToId && !(await isOwned('user', validatedData.assignedToId, ORG_ID))) {
      return res.status(404).json({ success: false, error: 'Doctor not found' })
    }
    // followUpDoctorId is a doctor id too — org-check it, as assignedToId above,
    // so a queue row can't link to a foreign or non-existent doctor.
    if (validatedData.followUpDoctorId && !(await isOwned('user', validatedData.followUpDoctorId, ORG_ID))) {
      return res.status(404).json({ success: false, error: 'Doctor not found' })
    }
    const patientInclude = { patient: { select: { ...PATIENT_NAME_SELECT, } } }

    // Derive the numeric sort key from the priority string up front so both the
    // upsert and the plain create store it (the queue is ordered on this).
    const createData = {
      organizationId: ORG_ID,
      ...validatedData,
      priorityRank: priorityRank(validatedData.priority),
      queueNumber: await nextQueueNumber(db, ORG_ID, validatedData.serviceArea),
      status: 'waiting',
    }

    // appointmentId is @unique on QueueManagement — upsert instead of create
    // so re-submitting for the same appointment (e.g. a double-click, or the
    // appointment was already checked in via appointmentController.update())
    // returns the existing entry instead of a 500 unique-constraint error.
    const queueItem = validatedData.appointmentId
      ? await db.queueManagement.upsert({
          where: { appointmentId: validatedData.appointmentId },
          create: createData,
          update: {},
          include: patientInclude,
        })
      : await db.queueManagement.create({
          data: createData,
          include: patientInclude,
        })

    emitDisplayRefresh(ORG_ID) // push: a new patient joined the queue
    res.status(201).json({ success: true, data: queueItem, message: 'Added to queue' })
  } catch (err) {
    next(err)
  }
}

// PATCH /api/triage/:id  (update queue item status)
export async function updateQueue(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const { id } = req.params

    // Verify the queue item belongs to this org before mutating it — the old
    // code updated by id alone with no ownership check (cross-tenant IDOR:
    // any authenticated caller could modify any other org's queue item).
    const existing = await db.queueManagement.findFirst({
      where: { id, organizationId: ORG_ID },
      select: {
        id: true, status: true, priorityRank: true, assignedToId: true, followUpDoctorId: true,
        appointmentId: true, appointment: { select: { status: true } },
      },
    })
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Queue item not found' })
    }
    const refused = queueWriteProblem(req, existing)
    if (refused) return res.status(403).json({ success: false, error: refused })
    const over = visitOverProblem(existing)
    if (over) return res.status(409).json({ success: false, code: 'VISIT_OVER', error: over })

    // Whitelist + auto-set the matching timestamp on a status change — the old
    // code passed `req.body` straight to Prisma with no validation at all.
    const validatedData = queueUpdateSchema.parse(req.body)
    // A booked visit is voided from Appointments, which voids its bill and
    // commission as well. Voided here, the bill stayed live and the appointment
    // still read "scheduled" while the patient had left the queue.
    if (existing.appointmentId && ['cancelled', 'no_show'].includes(validatedData.status)) {
      return res.status(409).json({
        success: false,
        code: 'USE_APPOINTMENTS',
        error: 'This patient has a booked appointment. Cancel it or mark it a no-show from Appointments, so the appointment and its bill change with it.',
      })
    }
    // A doctor does not hand a patient to someone else's queue.
    const me = scopedDoctorId(req)
    if (me && validatedData.assignedToId && validatedData.assignedToId !== me) {
      return res.status(403).json({ success: false, error: 'Reception moves a patient to another doctor' })
    }
    // Org-check assignedToId for every caller (the doctor-self rule above only
    // runs for doctors, so an admin/reception edit could otherwise set a
    // foreign or non-existent doctor id).
    if (validatedData.assignedToId && !(await isOwned('user', validatedData.assignedToId, ORG_ID))) {
      return res.status(404).json({ success: false, error: 'Doctor not found' })
    }
    if (validatedData.roomId && !(await isOwned('room', validatedData.roomId, ORG_ID))) {
      return res.status(400).json({ success: false, error: 'Room not found' })
    }
    if (validatedData.followUpDoctorId && !(await isOwned('user', validatedData.followUpDoctorId, ORG_ID))) {
      return res.status(400).json({ success: false, error: 'Doctor not found' })
    }
    const data = { ...validatedData }
    if (validatedData.status === 'called') data.calledAt = new Date()
    else if (validatedData.status === 'in_progress') data.serviceStartedAt = new Date()
    else if (validatedData.status === 'completed') data.serviceCompletedAt = new Date()
    
    // Keep the numeric sort key in step with the priority string so a priority
    // change actually reorders the queue on the next read.
    if (validatedData.priority !== undefined) {
      const newRank = priorityRank(validatedData.priority)
      // Reset joinedQueueAt to current time when priority is changed (up or down)
      // so they go to the bottom of their new priority group.
      if (existing.priorityRank !== undefined && newRank !== existing.priorityRank) {
        data.joinedQueueAt = new Date()
      }
      data.priorityRank = newRank
    }

    // The appointment moves with its queue row, in the same transaction: called
    // in here is "in consultation" there, completed here is completed there.
    const { item, appointmentMoved } = await db.$transaction(async (tx) => {
      const row = await tx.queueManagement.update({
        where: { id },
        data,
        include: {
          patient: { select: { ...PATIENT_NAME_SELECT, } },
        },
      })
      const moved = validatedData.status && validatedData.status !== existing.status
        ? await keepVisitInStep(tx, { organizationId: ORG_ID, appointmentIds: [existing.appointmentId], changed: 'queue', status: validatedData.status })
        : 0
      return { item: row, appointmentMoved: moved > 0 }
    })
    emitDisplayRefresh(ORG_ID) // push: a queue entry changed (room/status/etc.)
    if (appointmentMoved) emitDataChanged(ORG_ID, 'appointments') // the Appointments screen re-reads too
    res.json({ success: true, data: item })
  } catch (err) {
    next(err)
  }
}

/**
 * POST /api/queue/call-next — the doctor's one button.
 *
 * A consultation ends and the next one begins as a single event: the doctor
 * finishes with whoever is in the room and waves the next person in. Doing that
 * previously meant two separate row actions on the reception screen (mark the
 * current patient completed, then mark the next one called), which is not
 * something a doctor can do from their desk mid-clinic — so in practice nobody
 * did, `in_progress` stayed empty, and the board could never say who was next.
 *
 * One transaction, so the room can never briefly show two patients in progress
 * or none at all:
 *   1. whoever is in_progress in this room  → completed
 *   2. the first waiting patient            → in_progress
 *
 * The patient after that then reads as "you are next" on the board with no
 * further action (see displayController) — which is the whole point: the
 * warning comes from the queue moving, not from someone remembering to send it.
 */
export async function callNextPatient(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const roleRefused = queueWriteProblem(req, null)
    if (roleRefused) return res.status(403).json({ success: false, error: roleRefused })
    // A doctor calls their own next patient: who they are comes from the login,
    // not the request — sending Dr B's id called Dr B's patient in.
    const { roomId, queueEntryId } = req.body || {}
    const doctorId = scopedDoctorId(req) || req.body?.doctorId
    if (!roomId && !doctorId && !queueEntryId) {
      return res.status(400).json({ success: false, error: 'roomId, doctorId or queueEntryId is required' })
    }
    if (roomId && !(await isOwned('room', roomId, ORG_ID))) {
      return res.status(404).json({ success: false, error: 'Room not found' })
    }

    // Calling a SPECIFIC patient in (reception picking someone out of order —
    // they stepped out, or an urgent case) still has to close whoever is
    // currently in the room, so it runs the same transaction with the target
    // pinned instead of taken from the head of the queue.
    let pinned = null
    if (queueEntryId) {
      pinned = await db.queueManagement.findFirst({
        where: { id: queueEntryId, organizationId: ORG_ID },
        select: { id: true, status: true, roomId: true, assignedToId: true, followUpDoctorId: true, appointment: { select: { status: true } } },
      })
      if (!pinned) return res.status(404).json({ success: false, error: 'Queue item not found' })
      const pinnedRefused = queueWriteProblem(req, pinned)
      if (pinnedRefused) return res.status(403).json({ success: false, error: pinnedRefused })
      const over = visitOverProblem(pinned)
      if (over) return res.status(409).json({ success: false, code: 'VISIT_OVER', error: over })
    }

    // Scope to the room (a shared room's queue is the room's, not one doctor's)
    // and to TODAY, so an old unfinished row from a previous day can never be
    // picked up as "the next patient".
    const scope = { organizationId: ORG_ID, joinedQueueAt: todayRange() }
    // A pinned entry defines its own room, so the patient it replaces is the
    // one in THAT room — not whatever room the caller happened to name.
    if (pinned?.roomId) scope.roomId = pinned.roomId
    else if (roomId) scope.roomId = roomId

    // Narrow to ONE doctor's queue whenever we know which doctor is asking.
    //
    // Two or three doctors really can sit in the same room at once (the
    // timetable does not forbid overlapping shifts in one room — see
    // otherConcurrentDoctors, which exists precisely to surface it). Scoping
    // only by room in that situation is dangerous, not merely untidy: Dr A
    // pressing "call next" would COMPLETE whichever patient happened to be in
    // progress in that room — quite possibly Dr B's, mid-consultation — and
    // then call in whoever was at the head of the shared list, again possibly
    // Dr B's patient.
    //
    // A patient belongs to a doctor by who they are booked with
    // (`assignedToId`) or, for a follow-up in a shared room, by who they saw
    // before (`followUpDoctorId`). Walk-ins carry neither and are left
    // callable by ANY doctor sitting in the room, which matches how the board
    // groups them: an unassigned patient folds into whoever is active, so
    // whichever doctor calls first takes them.
    if (!pinned && doctorId) {
      scope.OR = [
        { assignedToId: doctorId },
        { followUpDoctorId: doctorId },
        { assignedToId: null },
      ]
    }

    const result = await db.$transaction(async (tx) => {
      const current = await tx.queueManagement.findFirst({
        where: { ...scope, status: 'in_progress', id: { not: pinned?.id } },
        orderBy: { serviceStartedAt: 'asc' },
        select: { id: true, appointmentId: true },
      })
      let appointmentsMoved = 0
      if (current) {
        await tx.queueManagement.update({
          where: { id: current.id },
          data: { status: 'completed', serviceCompletedAt: new Date() },
        })
        // The patient leaving the room has finished their visit: their
        // appointment is completed with it.
        appointmentsMoved += await keepVisitInStep(tx, { organizationId: ORG_ID, appointmentIds: [current.appointmentId], changed: 'queue', status: 'completed' })
      }

      // Who walks in next. "Alert" is a PROMISE to the patient — the board told
      // them "you're next, get ready" — so the person a human deliberately
      // alerted (status 'called') must be the one who actually comes in. Only if
      // nobody has been alerted do we fall back to the head of the plain waiting
      // list. Without this, call-next treated 'called' and 'waiting' as equal and
      // just took the top of the queue by priority+time, so a higher-priority or
      // earlier-arriving patient could be called in over the one shown in orange
      // on the wall — the alerted patient was left standing while someone below
      // them was waved in.
      //
      // Same QUEUE_ORDER_BY the board and the queue list sort by, so the
      // patient the SCREEN shows at the top of the orange highlights is
      // exactly the one who gets called.
      // Claiming the next patient is a compare-and-set, not a read followed by a
      // write. Two doctors pressing "Call in" for the same room in the same moment
      // both ran `findFirst` before either ran `update`: Postgres' default READ
      // COMMITTED isolation lets both read the same row, so both updated it and
      // both were told "Now serving <the same patient>". One person was called into
      // two rooms and the person behind them was skipped with nothing on the board
      // to show it — worse still because "Alert next" had already promised them
      // they were next.
      //
      // `updateMany` carrying the expected status in its WHERE makes the database
      // arbitrate: the first writer matches, the second matches zero rows and
      // re-reads. Reproduced on the first attempt before this change; see
      // backend/scripts/queue-race.mjs.
      const claim = async (fromStatus) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          const candidate = pinned ?? await tx.queueManagement.findFirst({
            where: { ...scope, status: fromStatus },
            orderBy: QUEUE_ORDER_BY,
            select: { id: true },
          })
          if (!candidate) return null

          const claimed = await tx.queueManagement.updateMany({
            // status is the guard: if another call took this row a microsecond ago
            // it is no longer `fromStatus`, so count comes back 0 and we look again.
            // A pinned patient is claimed from any live status, never from a
            // visit that ended a moment ago (refused up front; this closes the gap).
            where: { id: candidate.id, status: pinned ? { notIn: VISIT_OVER } : fromStatus },
            data: { status: 'in_progress', serviceStartedAt: new Date(), calledAt: new Date() },
          })
          if (claimed.count === 1) return candidate.id
          if (pinned) return null   // a pinned patient someone else already took
        }
        // Five losses in a row means a queue busy enough that the caller should
        // simply try again rather than silently serve nobody.
        throw Object.assign(new Error('Another counter called a patient at the same moment. Please press again.'),
          { status: 409, code: 'QUEUE_CONTENDED' })
      }

      const claimedId = (await claim('called')) ?? (await claim('waiting'))
      if (!claimedId) return { completedId: current?.id ?? null, nowServing: null, appointmentsMoved }

      // Promote the patient AFTER this one to 'called' — the board's whole
      // "You're next · Be ready" mechanism is `status === 'called'`, and until
      // now nothing but a hand-pressed Alert button ever wrote it. A doctor
      // using the one button this endpoint exists to be therefore produced no
      // warning at all: the person who should have been getting their reports
      // out found out when they were waved in.
      //
      // Same QUEUE_ORDER_BY as the claim above, so the patient warned is exactly
      // the one the next press will call. `updateMany` with the status in the
      // WHERE for the same reason claim() uses it — two doctors finishing at
      // once must not both promote, and the loser writing nothing is correct.
      const upNext = await tx.queueManagement.findFirst({
        where: { ...scope, status: 'waiting', id: { not: claimedId } },
        orderBy: QUEUE_ORDER_BY,
        select: { id: true },
      })
      if (upNext) {
        await tx.queueManagement.updateMany({
          where: { id: upNext.id, status: 'waiting' },
          data: { status: 'called', calledAt: new Date() },
        })
      }

      const nowServing = await tx.queueManagement.findUnique({
        where: { id: claimedId },
        include: { patient: { select: PATIENT_NAME_SELECT } },
      })
      // …and the patient walking in is now in consultation on Appointments too.
      appointmentsMoved += await keepVisitInStep(tx, { organizationId: ORG_ID, appointmentIds: [nowServing.appointmentId], changed: 'queue', status: 'in_progress' })
      return { completedId: current?.id ?? null, nowServing, upNextId: upNext?.id ?? null, appointmentsMoved }
    })
    const { appointmentsMoved, ...outcome } = result

    emitDisplayRefresh(ORG_ID) // push: next patient called — the board's main live event
    if (appointmentsMoved > 0) emitDataChanged(ORG_ID, 'appointments')
    res.json({
      success: true,
      data: outcome,
      message: outcome.nowServing
        ? `Now serving ${patientFullName(outcome.nowServing.patient)}`
        : 'Queue is empty — nobody left to call',
    })
  } catch (err) {
    next(err)
  }
}

// POST/DELETE /api/queue/:id/prescription-uploaded — the display board's actual
// "you are next" trigger (see Smart Waiting Time in the client requirements):
// stamped by the GudMed/Scribble prescription-upload webhook once it exists,
// and by a manual "Prescription Ready" staff button in the meantime — both
// call the same setter so the display board never has to know which one
// fired it. DELETE undoes a misclick, or resets when a different patient is
// called into the room before the marked one.
//
// markPrescriptionUploaded and clearPrescriptionUploaded are two thin routes
// over one shared setter — they differ only in the value written, so a
// duplicate-code scan (jscpd) flagged the near-identical find/404/update shape
// that used to be copy-pasted between them.
async function setPrescriptionUploaded(req, res, next, value) {
  try {
    const ORG_ID = getOrgId(req)
    const { id } = req.params
    const existing = await db.queueManagement.findFirst({
      where: { id, organizationId: ORG_ID },
      select: { id: true, assignedToId: true, followUpDoctorId: true },
    })
    if (!existing) return res.status(404).json({ success: false, error: 'Queue item not found' })
    // A doctor may only flip the board signal for their OWN patient, as every
    // other queue write enforces — otherwise Dr A could fire "patient ready" on
    // the public board for Dr B's patient.
    const refused = queueWriteProblem(req, existing)
    if (refused) return res.status(403).json({ success: false, error: refused })

    const item = await db.queueManagement.update({ where: { id }, data: { prescriptionUploadedAt: value } })
    emitDisplayRefresh(ORG_ID) // push: "prescription ready / you are next" — the board's you-are-next trigger
    res.json({ success: true, data: item })
  } catch (err) {
    next(err)
  }
}

export const markPrescriptionUploaded = (req, res, next) => setPrescriptionUploaded(req, res, next, new Date())
export const clearPrescriptionUploaded = (req, res, next) => setPrescriptionUploaded(req, res, next, null)
