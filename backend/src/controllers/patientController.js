import { db } from '../config/db.js'
import { patientSearchWhere } from '../lib/patientSearch.js'
import { patientFullName, PATIENT_NAME_SELECT } from '../lib/patientName.js'
import { optionalMobileSchema, normalizeIndianMobile } from '../lib/phone.js'
import { dayRange, ymdInZone } from '../lib/dates.js'
import { generateUHID } from '../lib/counters.js'
import { getOrgId } from "../lib/reqContext.js";
import { PATIENT_DOC_ROLES } from '../lib/patientDocumentUpload.js'
import { doctorPatientFilter, doctorOwnsPatient } from '../utils/scope.js'
import { z } from 'zod'

// Who keeps the patient register (deactivating a patient). Mirrored on the
// Patients screen (PatientsModule canRemove).
const PATIENT_REGISTRARS = new Set(['admin', 'super_admin', 'receptionist'])

// A UHID is a plain 10-digit number. Nothing else: no prefix, no date, no
// dashes — one format the front desk can read out over a phone and a patient
// can copy off a card.
//
// The old generator was `UHID` + today's date + 4 random digits, which was
// neither 10 digits nor reliably unique: 10,000 random values collide constantly
// once a day carries hundreds of registrations (the same birthday-paradox bug
// that `utils/queueNumber.js` was already rewritten to fix). It also left the
// database carrying four different shapes at once — MRN-26-1049513,
// MRN100469, UHID202607178657 and DEMOFLOW-UHID202607177658.
//
// The generator itself now lives in lib/counters.js alongside the other atomic
// series, so pre-triage's patient conversion mints UHIDs the same way instead
// of rolling its own.

// Letters (any script), spaces and ' . - — the same allow-list every
// registration form enforces (src/components/common/textFieldUtils.js
// NAME_PATTERN). Without it the API stored "J0hn9" that no screen would accept.
const NAME_PATTERN = /^[\p{L}\s'.-]*$/u
const personName = (label) => z.string().trim()
  .min(2, `${label} must be at least 2 characters`)
  .regex(NAME_PATTERN, `${label} can only contain letters`)

const patientSchema = z.object({
  firstName: personName('First name'),
  middleName: z.string().optional(),
  lastName: personName('Last name'),
  // Must be a real, parseable date that is not in the future. Previously plain
  // `z.string()`: a future date (age comes out negative) was stored, and an
  // unparseable value ("not-a-date") passed zod, then `new Date('Invalid Date')`
  // reached Prisma and threw a 500. Guard it here so both become a clean 400.
  dateOfBirth: z.string().refine((v) => {
    const d = new Date(v)
    return !Number.isNaN(d.getTime()) && d.getTime() <= Date.now()
  }, { message: 'Date of birth must be a valid date in the past' })
    // …and not an impossible age. 1850 for 1950 is a typing slip; stored, it
    // prints a 176-year-old on every report. Same limit as the forms
    // (src/lib/schemas/patientFormSchema.js MAX_AGE_YEARS).
    .refine((v) => {
      const oldest = new Date()
      oldest.setFullYear(oldest.getFullYear() - 130)
      return new Date(v).getTime() >= oldest.getTime() - 864e5
    }, { message: 'Date of birth cannot be more than 130 years ago' }),
  gender: z.enum(['male', 'female', 'other']),
  // Normalised + validated on the way in — see lib/phone.js. Previously
  // `z.string()`, which accepted anything and let country codes ("919876543210")
  // and junk ("788775657656") become permanent rows.
  phonePrimary: optionalMobileSchema(z, 'Primary phone'),
  phoneSecondary: optionalMobileSchema(z, 'Secondary phone'),
  email: z.string().email().optional().or(z.literal('')),
  // Address. These are listed here because zod strips anything it does not name:
  // dropping them from this object (commit b055d1f) silently deleted the address
  // in transit — the form collected it, the table had columns for it, the API
  // answered 201, and the row was written without it. No error, nobody told.
  houseNumber: z.string().optional(),
  street: z.string().optional(),
  locality: z.string().optional(),
  city: z.string().trim().min(2, 'City must be at least 2 characters'),
  district: z.string().optional(),
  state: z.string().trim().min(1, 'State is required'),
  // 6 digits, and never starting with 0 — no Indian PIN does, and 000000 is a
  // placeholder typed to get past the box. Same rule as the forms.
  pincode: z.string().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit PIN code (it cannot start with 0)'),
  emergencyContactName: z.string().optional(),
  emergencyContactPhone: optionalMobileSchema(z, 'Emergency contact phone'),
  emergencyContactRelationship: z.string().optional(),
  bloodGroup: z.string().optional(),
  allergies: z.array(z.string()).optional(),
  chronicConditions: z.array(z.string()).optional(),
  currentMedications: z.array(z.string()).optional(),
  hasInsurance: z.boolean().default(false),
  insuranceProvider: z.string().optional(),
  insuranceId: z.string().optional(),
  insuranceExpiryDate: z.string().optional(),
  maritalStatus: z.string().optional(),
  referredBy: z.string().optional(),
  mlcNumber: z.string().optional(),
  occupation: z.string().optional(),
  isVip: z.boolean().default(false),
  notes: z.string().optional(),
})

const PHONE_FIELDS = ['phonePrimary', 'phoneSecondary', 'emergencyContactPhone']

// Is this edit's value the one already stored? The edit form posts every field
// back, dates as 'YYYY-MM-DD' (the stored value is a Date).
function sameAsStored(sent, stored) {
  if (stored instanceof Date) return String(sent ?? '').slice(0, 10) === ymdInZone(stored)
  return String(sent ?? '').trim() === String(stored ?? '').trim()
}

// 'dateOfBirth' → 'Date of birth', for a refusal staff read.
const fieldLabel = (field) => {
  const words = String(field).replace(/([A-Z])/g, ' $1').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

// Whitelist of fields a client may change via update. System/identity fields
// (organizationId, mrn, isActive, id, timestamps) are NEVER here, so a
// request body can't overwrite them (mass-assignment protection).
const PATIENT_EDITABLE_FIELDS = [
  'firstName', 'middleName', 'lastName', 'dateOfBirth', 'gender',
  'phonePrimary', 'phoneSecondary', 'email',
  'houseNumber', 'street', 'locality', 'city', 'district', 'state', 'pincode',
  'emergencyContactName',
  'emergencyContactPhone', 'emergencyContactRelationship', 'bloodGroup',
  'allergies', 'chronicConditions', 'currentMedications', 'hasInsurance',
  'insuranceProvider', 'insuranceId', 'insuranceExpiryDate', 'maritalStatus',
  'referredBy', 'mlcNumber', 'occupation', 'isVip', 'notes',
]

export async function getAll(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const search = req.query.search || ''
    // Default to active only so soft-deleted (deactivated) patients drop out of
    // the main list. Pass ?status=inactive or ?status=all to see deactivated ones.
    const status = req.query.status || 'active'
    const limit = Math.min(Number(req.query.limit) || 50, 1000) // NaN-safe + hard cap
    const offset = Math.max(Number(req.query.offset) || 0, 0)   // NaN/negative → 0

    const where = { organizationId }
    if (status === 'active') where.isActive = true
    else if (status === 'inactive') where.isActive = false

    // Registration-date range filter (Today / This Week / This Month / custom).
    const { startDate, endDate } = req.query
    // Day boundaries in the hospital's timezone (see lib/dates.js) — the old parse
    // used the SERVER's timezone, so prod (UTC) and dev (IST) disagreed by 5h30m.
    if (startDate || endDate) {
      where.createdAt = dayRange(startDate, endDate)
    }

    const searchWhere = patientSearchWhere(search, null)
    if (searchWhere) {
      where.AND = [...(where.AND || []), ...searchWhere.AND]
    }

    // Doctors are limited to their own patients. Combine with any search filter via AND
    // so we don't clobber the search OR above.
    const docFilter = doctorPatientFilter(req)
    if (docFilter) {
      where.AND = [...(where.AND || []), docFilter]
    }

    const [patients, total] = await Promise.all([
      db.patient.findMany({
        where,
        take: limit,
        skip: offset,
        orderBy: { createdAt: 'desc' },
        // Never expose the patient-portal credential hash to staff-facing APIs.
        omit: { passwordHash: true },
        include: {
          _count: {
            select: {
              labOrders: { where: { results: { some: {} } } },
              radiologyOrders: { where: { report: { isNot: null } } },
              admissions: { where: { status: 'admitted' } },
              patientDocuments: true,
            },
          },
        },
      }),
      db.patient.count({ where }),
    ])

    const data = patients.map((p) => {
      const { _count, ...patientData } = p;
      return {
        ...patientData,
        labReportCount: _count?.labOrders || 0,
        radiologyReportCount: _count?.radiologyOrders || 0,
        admittedCount: _count?.admissions || 0,
        documentCount: _count?.patientDocuments || 0,
      }
    })

    res.json({ success: true, data, meta: { total, limit, offset, hasMore: offset + limit < total } })
  } catch (err) {
    next(err)
  }
}

export async function getOne(req, res, next) {
  try {
    const organizationId = getOrgId(req)

    const patient = await db.patient.findFirst({
      where: { id: req.params.id, organizationId },
      omit: { passwordHash: true }, // never leak the patient-portal credential hash
    })
    if (!patient) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    // A doctor may only view their own patients — treat others as not found so we
    // don't reveal that the record exists.
    if (doctorPatientFilter(req) && !(await doctorOwnsPatient(req.user.userId, patient.id))) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    res.json({ success: true, data: patient })
  } catch (err) {
    next(err)
  }
}

export async function getRecords(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id } = req.params
    const patient = await db.patient.findFirst({ where: { id, organizationId } })
    if (!patient) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    if (doctorPatientFilter(req) && !(await doctorOwnsPatient(req.user.userId, id))) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    const [labOrders, radiologyOrders, admissions, appointments, invoices, patientDocuments] = await Promise.all([
      db.labOrder.findMany({
        where: { patientId: id },
        include: { results: { include: { test: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      db.radiologyOrder.findMany({
        where: { patientId: id },
        include: { exam: true, report: true },
        orderBy: { createdAt: 'desc' },
      }),
      db.admission.findMany({
        where: { patientId: id },
        include: { bed: { include: { ward: true } } },
        orderBy: { admissionDate: 'desc' },
      }),
      db.appointment.findMany({
        where: { patientId: id },
        include: {
          doctor: { select: { id: true, fullName: true, specialization: true } },
        },
        orderBy: { appointmentDate: 'desc' },
      }),
      db.invoice.findMany({
        where: { patientId: id },
        orderBy: { invoiceDate: 'desc' },
      }),
      db.patientDocument.findMany({
        where: { patientId: id },
        orderBy: { uploadedAt: 'desc' },
      }),
    ])

    // Billing summary using Database Aggregation
    const billingStats = await db.invoice.aggregate({
      where: {
        patientId: id,
        status: { not: 'cancelled' },
        paymentStatus: { not: 'cancelled' },
      },
      _sum: { totalAmount: true, amountPaid: true, balanceDue: true },
      _count: { _all: true },
    })

    const totalBilled = billingStats._sum.totalAmount || 0;
    const totalPaid = billingStats._sum.amountPaid || 0;
    const balanceDue = billingStats._sum.balanceDue != null 
      ? billingStats._sum.balanceDue 
      : (totalBilled - totalPaid);

    res.json({
      success: true,
      data: {
        labOrders, radiologyOrders, admissions, appointments, invoices, patientDocuments,
        billing: { totalBilled, totalPaid, balanceDue, invoiceCount: billingStats._count._all },
      },
    })
  } catch (err) {
    next(err)
  }
}

// GET /patients/:id/documents?consultationId=&admissionId=
// A patient's uploaded documents, newest first. Pass a consultationId (OPD) or
// admissionId (IPD) to see only the ones tagged to that visit — the same panel
// drives the patient profile (no filter) and a single OPD/IPD visit.
export async function listDocuments(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id } = req.params
    const { consultationId, admissionId } = req.query

    const patient = await db.patient.findFirst({ where: { id, organizationId }, select: { id: true } })
    if (!patient) return res.status(404).json({ success: false, error: 'Patient not found' })
    // A doctor sees documents only for their own patients, as everywhere else.
    if (doctorPatientFilter(req) && !(await doctorOwnsPatient(req.user.userId, id))) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    const where = { patientId: id, organizationId }
    if (consultationId) where.consultationId = consultationId
    if (admissionId) where.admissionId = admissionId

    // Cap the read: a patient's document history must not load unbounded into
    // the response/memory. 200 is far above any real per-patient or per-visit
    // document count, and the newest are kept (orderBy desc).
    const documents = await db.patientDocument.findMany({ where, orderBy: { uploadedAt: 'desc' }, take: 200 })

    // uploadedById/verifiedById are plain columns (no relation), so both names
    // are resolved in one extra lookup rather than a join.
    const userIds = [...new Set([
      ...documents.map((d) => d.uploadedById),
      ...documents.map((d) => d.verifiedById),
    ].filter(Boolean))]
    const users = userIds.length
      ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } })
      : []
    const nameById = Object.fromEntries(users.map((u) => [u.id, u.fullName]))

    res.json({
      success: true,
      data: documents.map((d) => ({
        ...d,
        uploadedByName: d.uploadedById ? nameById[d.uploadedById] || null : null,
        verifiedByName: d.verifiedById ? nameById[d.verifiedById] || null : null,
      })),
    })
  } catch (err) {
    next(err)
  }
}

export async function create(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const validatedData = patientSchema.parse(req.body)

    // A UHID identifies a PERSON, not a visit. Somebody coming back — a
    // follow-up, a new complaint, a relative booking for them — must keep the
    // number they were given the first time, or their history splits in two and
    // the "is this a follow-up?" fee logic stops recognising them.
    //
    // Nothing checked for this, so re-registering someone silently minted a
    // second UHID: "Ramesh Suresh Chandrakant", same phone and same date of
    // birth, ended up as two patients registered three hours apart.
    //
    // Same phone + same date of birth is the match: names are typed
    // inconsistently ("Ramesh" / "ramesh kumar"), but those two together are
    // deliberate data that a returning patient repeats.
    if (validatedData.phonePrimary && validatedData.dateOfBirth) {
      const existing = await db.patient.findFirst({
        where: {
          organizationId,
          phonePrimary: validatedData.phonePrimary,
          dateOfBirth: new Date(validatedData.dateOfBirth),
        },
        select: PATIENT_NAME_SELECT,
      })
      if (existing) {
        // 409, not a silent merge: reception must SEE that this person already
        // exists and decide, rather than have two records quietly become one.
        // The existing record is returned so the UI can offer "use this patient".
        return res.status(409).json({
          success: false,
          code: 'PATIENT_EXISTS',
          error: `${patientFullName(existing)} is already registered with UHID ${existing.mrn} (same phone and date of birth). Use the existing record instead of creating a new one.`,
          data: existing,
        })
      }
    }

    const patientData = {
      organizationId,
      firstName: validatedData.firstName,
      middleName: validatedData.middleName,
      lastName: validatedData.lastName,
      dateOfBirth: new Date(validatedData.dateOfBirth),
      gender: validatedData.gender,
      phonePrimary: validatedData.phonePrimary,
      phoneSecondary: validatedData.phoneSecondary,
      email: validatedData.email || null,
      houseNumber: validatedData.houseNumber,
      street: validatedData.street,
      locality: validatedData.locality,
      city: validatedData.city,
      district: validatedData.district,
      state: validatedData.state,
      pincode: validatedData.pincode || null,
      emergencyContactName: validatedData.emergencyContactName,
      emergencyContactPhone: validatedData.emergencyContactPhone,
      emergencyContactRelationship: validatedData.emergencyContactRelationship,
      bloodGroup: validatedData.bloodGroup,
      allergies: validatedData.allergies ? JSON.stringify(validatedData.allergies) : null,
      chronicConditions: validatedData.chronicConditions ? JSON.stringify(validatedData.chronicConditions) : null,
      currentMedications: validatedData.currentMedications ? JSON.stringify(validatedData.currentMedications) : null,
      hasInsurance: validatedData.hasInsurance,
      insuranceProvider: validatedData.insuranceProvider,
      insuranceId: validatedData.insuranceId,
      insuranceExpiryDate: validatedData.insuranceExpiryDate ? new Date(validatedData.insuranceExpiryDate) : null,
      maritalStatus: validatedData.maritalStatus,
      referredBy: validatedData.referredBy,
      mlcNumber: validatedData.mlcNumber,
      occupation: validatedData.occupation,
      isVip: validatedData.isVip,
      notes: validatedData.notes,
    };

    if (req.body.appointment && req.body.appointment.doctorId && req.body.appointment.appointmentDate) {
      const appt = req.body.appointment;
      patientData.appointments = {
        create: {
          organizationId,
          doctorId: appt.doctorId,
          departmentId: appt.departmentId || null,
          appointmentDate: new Date(appt.appointmentDate),
          appointmentTime: appt.appointmentTime || '09:00',
          appointmentType: appt.appointmentType || 'new_patient',
          priority: appt.priority || 'normal',
          notes: appt.notes || null,
        }
      };
    }

    // The UHID is drawn INSIDE the transaction that writes the patient, so a
    // number is never burned by a create that then fails, and two concurrent
    // registrations cannot receive the same one.
    const patient = await db.$transaction(async (tx) => {
      return tx.patient.create({
        data: { ...patientData, mrn: await generateUHID(tx, organizationId) },
        omit: { passwordHash: true }, // never leak the patient-portal credential hash
        include: { appointments: true },
      })
    })

    await db.auditLog.create({
      data: {
        organizationId,
        action: 'create',
        entityType: 'patient',
        entityId: patient.id,
        description: `Patient ${patient.mrn} registered`,
      },
    }).catch(() => {})

    res.status(201).json({
      success: true,
      data: patient,
      message: `Patient registered successfully. UHID: ${patient.mrn}`,
    })
  } catch (err) {
    next(err)
  }
}

export async function update(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id } = req.params
    const body = req.body

    const patient = await db.patient.findFirst({ where: { id, organizationId } })
    if (!patient) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    // Doctors may only update their own patients
    const docFilter = doctorPatientFilter(req)
    if (docFilter && !(await doctorOwnsPatient(req.user.userId, id))) {
      return res.status(403).json({ success: false, error: 'Unauthorized' })
    }

    // Only copy whitelisted fields — ignore anything else the client sends.
    const updateData = {}
    for (const key of PATIENT_EDITABLE_FIELDS) {
      if (body[key] !== undefined) updateData[key] = body[key]
    }

    // An edit passes registration's rules (patientSchema) — field by field, for
    // the fields it sends. This route used to take req.body as it came, so a
    // first name "J0hn9", a date of birth in 1800, a cleared city or state and
    // PIN 000000 were all saved although registration refuses every one, and a
    // required field could be emptied.
    //
    // A value the edit does not CHANGE is not re-judged: the form posts every
    // field back, and a record saved before a rule existed (a blank city, a
    // one-letter surname) must not stop reception correcting its address — the
    // same reason the phone check below lets an untouched legacy number through.
    const changed = Object.keys(updateData).filter((f) => !PHONE_FIELDS.includes(f) && !sameAsStored(updateData[f], patient[f]))
    for (const field of Object.keys(updateData)) {
      if (!PHONE_FIELDS.includes(field) && !changed.includes(field)) delete updateData[field]
    }
    if (changed.length) {
      // null means "clear it": allowed for an optional field, refused ("Required")
      // for one registration requires.
      const checked = patientSchema
        .pick(Object.fromEntries(changed.map((f) => [f, true])))
        .safeParse(Object.fromEntries(changed.map((f) => [f, updateData[f] ?? undefined])))
      if (!checked.success) {
        return res.status(400).json({
          success: false,
          error: checked.error.issues.map((i) => (i.message === 'Required' ? `${fieldLabel(i.path[0])} is required` : i.message)).join('. '),
          details: checked.error.issues, // per field, for the edit form (issuesToFieldErrors)
        })
      }
      for (const field of changed) updateData[field] = checked.data[field] ?? null
    }

    // Edits go through the same phone rules as registration. This route takes
    // req.body directly (no zod schema), so without this an edit was the open
    // back door: a number rejected at registration could still be pasted in
    // here and stored, country code and all.
    //
    // But a NEW rule must not make EXISTING rows uneditable. 511 patients were
    // saved with a bad phone before this validation existed, and 267 of those
    // cannot be repaired automatically (stripping "91" off 914291170526 leaves
    // 4291170526, which is not a mobile number at all — the digits themselves
    // are wrong). The edit form prefills every field from the stored record, so
    // rejecting an unchanged bad value would mean nobody could fix that
    // patient's ADDRESS either — the legacy phone would hold the whole record
    // hostage. So: reject only what this edit actually tries to CHANGE.
    for (const field of PHONE_FIELDS) {
      if (updateData[field] === undefined) continue
      const raw = updateData[field]
      if (raw == null || String(raw).trim() === '') { updateData[field] = null; continue }

      const clean = normalizeIndianMobile(raw)
      if (clean) { updateData[field] = clean; continue }   // fixable → store it clean

      // Unrepairable. Untouched legacy value: leave it exactly as it was and let
      // the rest of the edit through. Genuinely new input: reject it.
      if (String(raw) === String(patient[field] ?? '')) {
        delete updateData[field]
        continue
      }
      return res.status(400).json({
        success: false,
        error: `${field} must be a 10-digit Indian mobile number (received "${raw}")`,
      })
    }

    // Already checked against patientSchema's date-of-birth rule above.
    if (updateData.dateOfBirth) updateData.dateOfBirth = new Date(updateData.dateOfBirth)
    if (updateData.insuranceExpiryDate) updateData.insuranceExpiryDate = new Date(updateData.insuranceExpiryDate)
    if (Array.isArray(updateData.allergies)) updateData.allergies = JSON.stringify(updateData.allergies)
    if (Array.isArray(updateData.chronicConditions)) updateData.chronicConditions = JSON.stringify(updateData.chronicConditions)
    if (Array.isArray(updateData.currentMedications)) updateData.currentMedications = JSON.stringify(updateData.currentMedications)

    const updatedPatient = await db.patient.update({
      where: { id },
      data: updateData,
      omit: { passwordHash: true }, // never leak the patient-portal credential hash
    })

    await db.auditLog.create({
      data: {
        organizationId,
        action: 'update',
        entityType: 'patient',
        entityId: patient.id,
        description: `Patient ${patient.mrn} updated`,
      },
    }).catch(() => {})

    res.json({ success: true, data: updatedPatient })
  } catch (err) {
    next(err)
  }
}

// The patient register is the front desk's: reception and the administrator
// take a patient off the active list and put them back. A doctor deactivated
// another doctor's patient. With login off (the demo) there is no role, and the
// demo may.
function registrarRefused(req, res) {
  const role = req.user?.role
  if (role && !PATIENT_REGISTRARS.has(role)) {
    res.status(403).json({ success: false, error: 'Patients are removed from the list by reception or the administrator' })
    return true
  }
  return false
}

export async function remove(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id } = req.params
    if (registrarRefused(req, res)) return
    // SOFT DELETE: a patient's medical/legal record must never be erased
    // (record-retention; admissions/bills/results point to it). We mark the
    // patient inactive so they drop out of the active list but all history is
    // preserved. updateMany is org-scoped → also returns count for not-found.
    const result = await db.patient.updateMany({
      where: { id, organizationId },
      data: { isActive: false },
    })
    if (result.count === 0) {
      return res.status(404).json({ success: false, error: "Patient not found" })
    }
    res.json({ success: true, message: "Patient deactivated" })
  } catch (err) {
    next(err)
  }
}

// Active ⇄ Inactive from the list's status dropdown. isActive is kept out of
// PATIENT_EDITABLE_FIELDS on purpose, so this is the only way to reactivate.
export async function setStatus(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id } = req.params
    if (registrarRefused(req, res)) return
    const { isActive } = req.body ?? {}
    if (typeof isActive !== "boolean") {
      return res.status(400).json({ success: false, error: "isActive must be true or false" })
    }
    const result = await db.patient.updateMany({
      where: { id, organizationId },
      data: { isActive },
    })
    if (result.count === 0) {
      return res.status(404).json({ success: false, error: "Patient not found" })
    }
    res.json({ success: true, message: isActive ? "Patient reactivated" : "Patient deactivated" })
  } catch (err) {
    next(err)
  }
}

// Same roles allowed to upload/manage a patient's documents (uploadRoutes.js,
// PatientDocumentsPanel.jsx canManage) — this route had no role check at all
// until now, so any authenticated staff member (e.g. a lab tech with no
// business reviewing a KYC/claim document) could call it.
const DOCUMENT_REVIEWERS = new Set(PATIENT_DOC_ROLES)

export async function verifyDocument(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id, docId } = req.params
    const { status, reason } = req.body

    if (!DOCUMENT_REVIEWERS.has(req.user?.role)) {
      return res.status(403).json({ success: false, error: 'Only clinical or front-desk staff can verify a document' })
    }
    if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
      return res.status(400).json({ success: false, error: "Invalid verification status" })
    }
    // A doctor verifies documents only for their own patients, as everywhere else.
    if (doctorPatientFilter(req) && !(await doctorOwnsPatient(req.user.userId, id))) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    const doc = await db.patientDocument.findFirst({
      where: { id: docId, patientId: id, organizationId }
    })

    if (!doc) {
      return res.status(404).json({ success: false, error: "Document not found" })
    }

    const updated = await db.patientDocument.update({
      where: { id: docId },
      data: {
        verificationStatus: status,
        rejectionReason: status === 'REJECTED' ? reason : null,
        verifiedById: req.user.userId,
        verifiedAt: new Date(),
      }
    })

    res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}

// The four DPDP-consent fields on a patient, returned to the documents panel so
// it can show the checkbox already ticked (and who took it) — the same shape
// setConsent returns, so the panel can reuse the response after a toggle.
const CONSENT_SELECT = {
  dpdpConsentAt: true,
  dpdpConsentById: true,
  dpdpConsentByName: true,
  dpdpConsentByRole: true,
}

// Read the patient's current DPDP consent (for the documents panel to render).
export async function getConsent(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id } = req.params
    // A doctor only sees their own patients, as everywhere else.
    if (doctorPatientFilter(req) && !(await doctorOwnsPatient(req.user.userId, id))) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }
    const patient = await db.patient.findFirst({
      where: { id, organizationId },
      select: CONSENT_SELECT,
    })
    if (!patient) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }
    res.json({ success: true, data: patient })
  } catch (err) {
    next(err)
  }
}

// Record, or withdraw, the patient's consent to collect and process their data
// under the DPDP Act. Who took it is snapshotted (name + role) so the legal
// record survives that staff account later changing; withdrawing clears all
// four fields together.
export async function setConsent(req, res, next) {
  try {
    const organizationId = getOrgId(req)
    const { id } = req.params
    const { given } = req.body

    if (!DOCUMENT_REVIEWERS.has(req.user?.role)) {
      return res.status(403).json({ success: false, error: 'Only clinical or front-desk staff can record patient consent' })
    }
    if (typeof given !== 'boolean') {
      return res.status(400).json({ success: false, error: 'given must be true (consent taken) or false (withdrawn)' })
    }
    // A doctor records consent only for their own patients.
    if (doctorPatientFilter(req) && !(await doctorOwnsPatient(req.user.userId, id))) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    // Confirm the patient is in this hospital before writing (the id comes from
    // the URL — never trust it to be in-tenant).
    const patient = await db.patient.findFirst({ where: { id, organizationId }, select: { id: true } })
    if (!patient) {
      return res.status(404).json({ success: false, error: 'Patient not found' })
    }

    const updated = await db.patient.update({
      where: { id },
      data: given
        ? {
            dpdpConsentAt: new Date(),
            dpdpConsentById: req.user.userId,
            dpdpConsentByName: req.user.fullName || null,
            dpdpConsentByRole: req.user.role || null,
          }
        : { dpdpConsentAt: null, dpdpConsentById: null, dpdpConsentByName: null, dpdpConsentByRole: null },
      select: CONSENT_SELECT,
    })

    res.json({ success: true, data: updated })
  } catch (err) {
    next(err)
  }
}
