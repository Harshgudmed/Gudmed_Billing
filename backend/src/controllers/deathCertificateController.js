import { db } from '../config/db.js'
import { nextSeriesNumber } from '../lib/counters.js'
import { patientSearchWhere } from '../lib/patientSearch.js'
import { getOrgId } from "../lib/reqContext.js";
import { listResponse } from "../lib/pagination.js";
import { PATIENT_NAME_SELECT } from '../lib/patientName.js'

export async function getAll(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const { search, place, status } = req.query
    const where = { organizationId: ORG_ID }
    if (place && place !== 'all') where.placeOfDeath = place
    if (status === 'issued') where.issuedAt = { not: null }
    else if (status === 'pending') where.issuedAt = null
    else if (status === 'maternal') where.isMaternalDeath = true
    // The cause of death is a CHAIN of four columns, not one — the statutory form
    // records what killed the patient in (a) and the underlying condition in (b),
    // (c) or (d). There has never been a `causeOfDeath` column, so searching it
    // made every request 400 from the first keystroke, taking the row list and all
    // four stat cards with it. Searching only (a) would restore the screen but
    // still miss the disease, which is usually recorded further down the chain.
    const searchWhere = patientSearchWhere(search, 'patient', (term) => [
      { certificateNumber: { contains: term, mode: 'insensitive' } },
      { immediateCause: { contains: term, mode: 'insensitive' } },
      { antecedentCauseB: { contains: term, mode: 'insensitive' } },
      { antecedentCauseC: { contains: term, mode: 'insensitive' } },
      { antecedentCauseD: { contains: term, mode: 'insensitive' } },
    ])
    if (searchWhere) Object.assign(where, searchWhere)
    const include = {
      patient: { select: { ...PATIENT_NAME_SELECT, mrn: true } },
      certifiedBy: { select: { id: true, fullName: true } },
    }
    // Stat cards count across the WHOLE filtered set, not just this page.
    const body = await listResponse(db.deathCertificate, {
      where, include, orderBy: { dateOfDeath: 'desc' }, req,
      summary: async () => {
        const [total, issued, maternal] = await Promise.all([
          db.deathCertificate.count({ where }),
          db.deathCertificate.count({ where: { ...where, issuedAt: { not: null } } }),
          db.deathCertificate.count({ where: { ...where, isMaternalDeath: true } }),
        ])
        return { total, issued, pendingIssuance: total - issued, maternal }
      },
    })
    res.json(body)
  } catch (err) {
    next(err)
  }
}

export async function create(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const {
      patientId, dateOfDeath, timeOfDeath, placeOfDeath, locationDetails,
      ageAtDeathYears, ageAtDeathMonths, ageAtDeathDays, sex, maritalStatus, occupation, address,
      immediateCause, antecedentCauseB, antecedentCauseC, antecedentCauseD, otherConditions,
      mannerOfDeath, autopsyPerformed, autopsyFindings,
      isMaternalDeath, pregnancyRelated,
      certifiedById, certifierQualification, licenseNumber,
    } = req.body

    // Cross-tenant guard: the patient must belong to the caller's org. Without
    // this, a foreign patientId from the body would be linked (or trip an FK
    // 500). Mirrors the check in preTriage/consultation/billing controllers.
    if (!patientId) return res.status(400).json({ success: false, error: 'patientId is required' })
    const patient = await db.patient.findFirst({ where: { id: patientId, organizationId: ORG_ID }, select: { id: true } })
    if (!patient) return res.status(404).json({ success: false, error: 'Patient not found' })

    // Defensive: only link a certifier if that user actually exists in this org.
    // Prevents FK constraint errors when the selected doctor isn't present
    // (e.g. data migrated without the user records). certifiedById is optional.
    let safeCertifiedById = null
    if (certifiedById) {
      const certifier = await db.user.findFirst({
        where: { id: certifiedById, organizationId: ORG_ID },
        select: { id: true },
      })
      safeCertifiedById = certifier ? certifiedById : null
    }

    const cert = await db.$transaction(async (tx) => {
      const certNumber = await nextSeriesNumber(tx, ORG_ID, 'DEATH_CERT', 'DC')
      return tx.deathCertificate.create({
        data: {
          organizationId: ORG_ID,
          certificateNumber: certNumber,
        patientId,
        dateOfDeath: new Date(dateOfDeath),
        timeOfDeath: timeOfDeath || null,
        placeOfDeath,
        locationDetails: locationDetails || null,
        ageAtDeathYears: ageAtDeathYears ?? null,
        ageAtDeathMonths: ageAtDeathMonths ?? null,
        ageAtDeathDays: ageAtDeathDays ?? null,
        sex,
        maritalStatus: maritalStatus || null,
        occupation: occupation || null,
        address: address || null,
        immediateCause,
        antecedentCauseB: antecedentCauseB || null,
        antecedentCauseC: antecedentCauseC || null,
        antecedentCauseD: antecedentCauseD || null,
        otherConditions: otherConditions || null,
        mannerOfDeath,
        autopsyPerformed: autopsyPerformed || false,
        autopsyFindings: autopsyFindings || null,
        isMaternalDeath: isMaternalDeath || false,
        pregnancyRelated: pregnancyRelated || null,
        certifiedById: safeCertifiedById,
        certifierQualification: certifierQualification || null,
        licenseNumber: licenseNumber || null,
        certificationDate: new Date(),
      },
      include: {
        patient: { select: { ...PATIENT_NAME_SELECT, mrn: true } },
        certifiedBy: { select: { id: true, fullName: true } },
      },
    })
    })
    res.json({ success: true, data: cert })
  } catch (err) {
    next(err)
  }
}

export async function update(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const { id, issuedTo, issuedToRelationship, ...rest } = req.body
    if (!id) return res.status(400).json({ success: false, error: 'id is required' })
    // Tenant guard: only touch a certificate that belongs to this org.
    const existing = await db.deathCertificate.findFirst({ where: { id, organizationId: ORG_ID }, select: { id: true, issuedAt: true } })
    if (!existing) return res.status(404).json({ success: false, error: 'Death certificate not found' })
    // A death certificate is a legal document: once issued (issuedAt set) it is
    // finalized and must not be edited. Only drafts (issuedAt null) are editable.
    if (existing.issuedAt) return res.status(409).json({ success: false, error: 'Issued certificate cannot be edited' })
    const data = {}
    if (issuedTo !== undefined) {
      data.issuedTo = issuedTo
      data.issuedToRelationship = issuedToRelationship || null
      data.issuedAt = new Date()
    }
    const allowed = ['dateOfDeath','timeOfDeath','placeOfDeath','locationDetails','immediateCause',
      'antecedentCauseB','antecedentCauseC','antecedentCauseD','otherConditions','mannerOfDeath',
      'autopsyPerformed','autopsyFindings','isMaternalDeath','pregnancyRelated','certifierQualification','licenseNumber']
    for (const k of allowed) {
      if (rest[k] !== undefined) data[k] = rest[k]
    }
    if (data.dateOfDeath) data.dateOfDeath = new Date(data.dateOfDeath)

    const cert = await db.deathCertificate.update({
      where: { id },
      data,
      include: {
        patient: { select: { ...PATIENT_NAME_SELECT, mrn: true } },
        certifiedBy: { select: { id: true, fullName: true } },
      },
    })
    res.json({ success: true, data: cert })
  } catch (err) {
    next(err)
  }
}

export async function remove(req, res, next) {
  try {
    const ORG_ID = getOrgId(req)
    const { id } = req.query
    if (!id) return res.status(400).json({ success: false, error: 'id is required' })
    // A death certificate is a legal document: once issued (issuedAt set) it is
    // finalized and must not be deleted, the same rule update() already applies
    // to editing. Only drafts (issuedAt null) may be removed.
    const existing = await db.deathCertificate.findFirst({ where: { id, organizationId: ORG_ID }, select: { id: true, issuedAt: true } })
    if (!existing) return res.status(404).json({ success: false, error: 'Death certificate not found' })
    if (existing.issuedAt) return res.status(409).json({ success: false, error: 'Issued certificate cannot be deleted' })
    await db.deathCertificate.delete({ where: { id: existing.id } })
    res.json({ success: true })
  } catch (err) {
    next(err)
  }
}
