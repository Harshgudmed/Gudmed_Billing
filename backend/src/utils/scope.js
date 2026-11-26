// Per-doctor data isolation helpers.
//
// When the caller is a doctor, their view of doctor-owned records
// (appointments, consultations, ...) is limited to their own. Returns the
// doctor's userId to force into a `where.doctorId`, or null for every other
// role (admins, receptionists, etc. see everything).
//
// NOTE: data scoping is intentionally INDEPENDENT of AUTH_ENFORCED. The login
// flag only controls whether a token is *required* and the demo master
// password — it must not weaken per-doctor isolation. As long as a doctor is
// logged in (their JWT carries role=doctor), they are scoped, even in demo mode.
import { db } from '../config/db.js'

export function scopedDoctorId(req) {
  if (req.user?.role === 'doctor') return req.user.userId
  return null
}

// Doctors only see/touch their own patients — those they have an appointment
// or consultation with. Returns a Prisma `where` fragment for the doctor, or
// null for every other role (admins, receptionists, etc. see everything).
// Shared by patientController.js (reads) and uploadRoutes.js's patient-
// document upload/delete (writes) — a doctor must not reach a patient they
// don't treat through either path.
export function doctorPatientFilter(req) {
  if (req.user?.role !== 'doctor') return null
  const doctorId = req.user.userId
  return {
    OR: [
      { appointments: { some: { doctorId } } },
      { consultations: { some: { doctorId } } },
    ],
  }
}

// True when this doctor is linked to the given patient. Used to gate
// single-patient reads and writes.
export async function doctorOwnsPatient(doctorId, patientId) {
  const match = await db.patient.findFirst({
    where: {
      id: patientId,
      OR: [
        { appointments: { some: { doctorId } } },
        { consultations: { some: { doctorId } } },
      ],
    },
    select: { id: true },
  })
  return Boolean(match)
}
