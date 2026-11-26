// Online consultations — a Google Meet on the doctor's OWN Google Calendar.
//
// Each doctor connects their Google account once (Google Calendar card on their
// profile → OAuth consent → the refresh token is sealed and kept in
// GoogleCalendarConnection). From then on an appointment booked with them as
// consultationMode 'online' gets a calendar event with a Meet link, and the link
// goes to the patient and the doctor by WhatsApp and e-mail.
//
// syncMeet() is the one entry point the appointment controller calls after any
// change (book, edit, reschedule, cancel, bulk status, delete). It compares what
// the appointment says with the event it last wrote and does whatever closes the
// gap: create, move, re-host on a new doctor, or delete. It never throws — a
// Google failure must not undo a booking — it records meetSyncStatus 'failed'
// with the reason in words, and the screen offers "Retry Meet link".
//
// Plain fetch against Google's REST endpoints; no SDK dependency.
import jwt from 'jsonwebtoken'
import { db } from '../config/db.js'
import { JWT_SECRET } from '../config/security.js'
import { sealSecret, openSecret, sendMail, emailSettingsOf, emailSetupProblem, escapeHtml } from './mailer.js'
import { HOSPITAL_TZ, ymdInZone, zonedDateTimeToUtc, formatTime12h, formatDayMonth } from './dates.js'
import { parseTimetable } from './doctorTimetable.js'
import { patientFullName, PATIENT_NAME_SELECT } from './patientName.js'
import whatsapp from '../services/whatsappService.js'

const CLIENT_ID     = process.env.Google_Auth_Client_ID || process.env.GOOGLE_CLIENT_ID || ''
const CLIENT_SECRET = process.env.Google_Auth_Client_Secret || process.env.GOOGLE_CLIENT_SECRET || ''
const REDIRECT_URI  = process.env.GOOGLE_REDIRECT_URI || ''
const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar.events']
const CAL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'

// Statuses whose visit is still ahead — the only ones that hold a live event.
const UPCOMING = ['scheduled', 'confirmed', 'checked_in']
// Statuses that void the visit — their event is deleted.
const VOIDED = ['cancelled', 'no_show']

export const googleConfigured = () => !!(CLIENT_ID && CLIENT_SECRET && REDIRECT_URI)

// ── OAuth ────────────────────────────────────────────────────────────────────

/** The Google consent URL for this doctor. `state` is signed so the callback knows who it is for. */
export function consentUrl({ userId, organizationId }) {
  if (!googleConfigured()) throw new Error('Google sign-in is not set up on the server (client ID, secret or redirect URI missing)')
  const state = jwt.sign({ p: 'gcal', uid: userId, org: organizationId }, JWT_SECRET, { expiresIn: '15m' })
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent', // always returns a refresh token, even on a reconnect
    include_granted_scopes: 'true',
    state,
  })
  return `https://accounts.google.com/o/oauth2/v2/auth?${q}`
}

/** Finishes the consent: trades the code for tokens and keeps the refresh token. Returns the Google e-mail. */
export async function completeConsent({ code, state }) {
  let claims
  try { claims = jwt.verify(String(state || ''), JWT_SECRET) } catch { throw new Error('The Google sign-in link expired — press Connect again') }
  if (claims.p !== 'gcal' || !claims.uid) throw new Error('This Google sign-in was not started from the app')

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' }),
  })
  const tok = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Google refused the sign-in: ${tok.error_description || tok.error || res.status}`)
  if (!tok.refresh_token) throw new Error('Google did not grant offline access — press Connect again and allow calendar access')
  if (!String(tok.scope || '').includes('calendar.events')) throw new Error('Calendar access was not allowed — press Connect again and tick the calendar permission')

  // The id_token came straight from Google's token endpoint over TLS, so its
  // payload can be read without re-verifying the signature.
  let googleEmail = ''
  try { googleEmail = JSON.parse(Buffer.from(tok.id_token.split('.')[1], 'base64url').toString()).email || '' } catch { /* optional */ }

  const user = await db.user.findFirst({ where: { id: claims.uid, organizationId: claims.org }, select: { id: true } })
  if (!user) throw new Error('Your account could not be found')

  const data = { organizationId: claims.org, googleEmail, refreshTokenEnc: sealSecret(tok.refresh_token), status: 'active', connectedAt: new Date() }
  await db.googleCalendarConnection.upsert({ where: { userId: user.id }, create: { userId: user.id, ...data }, update: data })
  tokenCache.set(user.id, { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 })
  return googleEmail
}

/** Forgets a doctor's connection and revokes it at Google (best effort). */
export async function disconnect(userId) {
  const conn = await db.googleCalendarConnection.findUnique({ where: { userId } })
  if (!conn) return
  tokenCache.delete(userId)
  try {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(openSecret(conn.refreshTokenEnc))}`, { method: 'POST' })
  } catch { /* already revoked or unreadable — deleting the row is what matters */ }
  await db.googleCalendarConnection.delete({ where: { userId } })
}

const tokenCache = new Map() // userId → { token, exp }

class GoogleError extends Error {
  constructor(message, status) { super(message); this.status = status }
}

async function accessTokenFor(userId) {
  const hit = tokenCache.get(userId)
  if (hit && hit.exp > Date.now()) return hit.token

  const conn = await db.googleCalendarConnection.findUnique({ where: { userId } })
  if (!conn || conn.status !== 'active') throw new GoogleError('NOT_CONNECTED', 0)

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, refresh_token: openSecret(conn.refreshTokenEnc), grant_type: 'refresh_token' }),
  })
  const tok = await res.json().catch(() => ({}))
  if (!res.ok) {
    // invalid_grant = the doctor revoked access, changed password, or (while the
    // consent screen is in Testing) the 7-day token lifetime ran out.
    if (tok.error === 'invalid_grant') {
      await db.googleCalendarConnection.update({ where: { userId }, data: { status: 'revoked' } })
      throw new GoogleError('REVOKED', 401)
    }
    throw new GoogleError(`Google token refresh failed: ${tok.error_description || tok.error || res.status}`, res.status)
  }
  tokenCache.set(userId, { token: tok.access_token, exp: Date.now() + (tok.expires_in - 60) * 1000 })
  return tok.access_token
}

async function calendar(userId, method, path = '', { query = {}, body } = {}) {
  const token = await accessTokenFor(userId)
  const qs = new URLSearchParams(query).toString()
  const res = await fetch(`${CAL}${path}${qs ? `?${qs}` : ''}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 204) return null
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new GoogleError(json?.error?.message || `Google Calendar error ${res.status}`, res.status)
  return json
}

// ── Connections, for screens ─────────────────────────────────────────────────

export async function connectionOf(userId) {
  const c = await db.googleCalendarConnection.findUnique({ where: { userId }, select: { googleEmail: true, status: true, connectedAt: true } })
  return c || null
}

/** Ids of this hospital's doctors whose Google Calendar is connected and working. */
export async function connectedDoctorIds(organizationId) {
  const rows = await db.googleCalendarConnection.findMany({ where: { organizationId, status: 'active' }, select: { userId: true } })
  return rows.map((r) => r.userId)
}

// ── The appointment ↔ event reconciliation ──────────────────────────────────

const APT_SELECT = {
  id: true, organizationId: true, status: true, doctorId: true,
  appointmentDate: true, appointmentTime: true,
  consultationMode: true, patientEmail: true,
  meetLink: true, googleEventId: true, meetHostId: true, meetEventStart: true, meetSyncStatus: true,
  patient: { select: { ...PATIENT_NAME_SELECT, phonePrimary: true, email: true } },
  doctor: { select: { id: true, fullName: true, phone: true, email: true, preferences: true } },
}

function slotOf(apt) {
  const start = zonedDateTimeToUtc(ymdInZone(new Date(apt.appointmentDate)), apt.appointmentTime)
  const minutes = Number(parseTimetable(apt.doctor?.preferences)?.slotDuration) || 15
  return { start, end: new Date(start.getTime() + minutes * 60_000) }
}

function problemInWords(e, doctorName) {
  const dr = doctorName ? `Dr. ${String(doctorName).replace(/^dr\.?\s*/i, '')}` : 'The doctor'
  if (e?.message === 'NOT_CONNECTED') return `${dr} hasn't connected Google Calendar — they can connect it from their profile`
  if (e?.message === 'REVOKED') return `${dr}'s Google Calendar connection has expired — they need to reconnect it from their profile`
  if (/not set up on the server/.test(e?.message || '')) return e.message
  return `Google Calendar: ${e?.message || 'unknown error'}`
}

// One reconciliation per appointment at a time: a booking followed at once by
// an edit must not create two events.
const inFlight = new Map()

/**
 * Brings the appointment's Meet event in line with the appointment. Never throws.
 * `beforeDelete`: the appointment row is about to be deleted — treat it as cancelled.
 * Returns the appointment's meet fields after the sync.
 */
export function syncMeet(appointmentId, opts = {}) {
  const prev = inFlight.get(appointmentId) || Promise.resolve()
  const run = prev.catch(() => {}).then(() => reconcile(appointmentId, opts))
  inFlight.set(appointmentId, run)
  run.finally(() => { if (inFlight.get(appointmentId) === run) inFlight.delete(appointmentId) }).catch(() => {})
  return run
}

async function reconcile(appointmentId, { beforeDelete = false } = {}) {
  const apt = await db.appointment.findUnique({ where: { id: appointmentId }, select: APT_SELECT }).catch(() => null)
  if (!apt) return null
  const save = (data) => db.appointment.update({ where: { id: apt.id }, data, select: { meetLink: true, meetSyncStatus: true, meetSyncError: true, googleEventId: true } })

  const voided = beforeDelete || VOIDED.includes(apt.status)
  const online = apt.consultationMode === 'online'
  const wanted = online && !voided && UPCOMING.includes(apt.status) && !!apt.doctorId
  let notice = null

  try {
    // 1. An event that should no longer exist where it is: deleted.
    if (apt.googleEventId && (!online || voided || apt.meetHostId !== apt.doctorId)) {
      try {
        await calendar(apt.meetHostId, 'DELETE', `/${encodeURIComponent(apt.googleEventId)}`, { query: { sendUpdates: 'none' } })
      } catch (e) {
        // Already gone, or the old host disconnected — nothing left to delete.
        if (![404, 410].includes(e.status) && !['NOT_CONNECTED', 'REVOKED'].includes(e.message)) throw e
      }
      const kept = voided ? 'cancelled' : !online ? 'in_person' : null
      if (kept) notice = kept
      const cleared = { googleEventId: null, meetHostId: null, meetEventStart: null, meetLink: wanted ? null : apt.meetLink, meetSyncStatus: null, meetSyncError: null }
      if (beforeDelete) { await notifyMeet(apt, 'cancelled'); return null }
      Object.assign(apt, cleared)
      await save(cleared)
    }

    if (!wanted) {
      if (notice) notifyMeet(apt, notice)
      // An online visit that is no longer upcoming (started, completed) keeps its link as history.
      if (!online && apt.meetSyncStatus) return save({ meetSyncStatus: null, meetSyncError: null })
      return { meetLink: apt.meetLink, meetSyncStatus: apt.meetSyncStatus }
    }

    const { start, end } = slotOf(apt)
    const patientName = patientFullName(apt.patient) || 'Patient'
    const summary = `Online consultation — ${patientName}`
    const description = `Gudmed online consultation with ${patientName}${apt.patient?.phonePrimary ? ` (${apt.patient.phonePrimary})` : ''}.\nAppointment ID: ${apt.id}`

    // 2. No event yet: created, with a Meet.
    if (!apt.googleEventId) {
      if (!googleConfigured()) throw new Error('Google sign-in is not set up on the server (client ID, secret or redirect URI missing)')
      await save({ meetSyncStatus: 'pending', meetSyncError: null })
      let ev = await calendar(apt.doctorId, 'POST', '', {
        query: { conferenceDataVersion: '1', sendUpdates: 'none' },
        body: {
          summary, description,
          start: { dateTime: start.toISOString(), timeZone: HOSPITAL_TZ },
          end:   { dateTime: end.toISOString(),   timeZone: HOSPITAL_TZ },
          conferenceData: { createRequest: { requestId: `${apt.id}-${Date.now()}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
          reminders: { useDefault: true },
        },
      })
      // The Meet is usually ready in the response; if Google is still making it, ask once more.
      if (!ev.hangoutLink) {
        await new Promise((r) => setTimeout(r, 1500))
        ev = await calendar(apt.doctorId, 'GET', `/${encodeURIComponent(ev.id)}`)
      }
      if (!ev.hangoutLink) throw new Error('Google created the event but no Meet link — check that Google Meet is enabled for this account')
      const out = await save({
        googleEventId: ev.id, meetLink: ev.hangoutLink, meetHostId: apt.doctorId, meetEventStart: start,
        meetSyncStatus: 'created', meetSyncError: null,
      })
      notifyMeet({ ...apt, meetLink: ev.hangoutLink }, 'created')
      return out
    }

    // 3. The event exists but the slot moved: moved with it (same Meet link).
    if (!apt.meetEventStart || apt.meetEventStart.getTime() !== start.getTime()) {
      await calendar(apt.doctorId, 'PATCH', `/${encodeURIComponent(apt.googleEventId)}`, {
        query: { sendUpdates: 'none' },
        body: { summary, description, start: { dateTime: start.toISOString(), timeZone: HOSPITAL_TZ }, end: { dateTime: end.toISOString(), timeZone: HOSPITAL_TZ } },
      })
      const out = await save({ meetEventStart: start, meetSyncStatus: 'created', meetSyncError: null, meetReminderSentAt: null })
      notifyMeet(apt, 'rescheduled')
      return out
    }

    if (apt.meetSyncStatus !== 'created') return save({ meetSyncStatus: 'created', meetSyncError: null })
    return { meetLink: apt.meetLink, meetSyncStatus: 'created' }
  } catch (e) {
    const why = problemInWords(e, apt.doctor?.fullName)
    console.error(`[GoogleMeet] appointment ${apt.id}:`, e.message)
    if (beforeDelete) return null
    return save({ meetSyncStatus: 'failed', meetSyncError: why }).catch(() => null)
  }
}

// ── Telling the patient and the doctor ──────────────────────────────────────

const drLabel = (name) => (name ? `Dr. ${String(name).replace(/^dr\.?\s*/i, '')}` : 'your doctor')

function messageFor(apt, kind, who, orgName) {
  const when = `${formatTime12h(apt.appointmentTime) || apt.appointmentTime} on ${formatDayMonth(apt.appointmentDate)}`
  const patient = patientFullName(apt.patient) || 'the patient'
  const withWhom = who === 'patient' ? `with ${drLabel(apt.doctor?.fullName)}` : `with ${patient}`
  const link = apt.meetLink
  const lines = {
    created:     ['Online consultation booked', `Your online consultation ${withWhom} is at ${when}.`, link && `Join on Google Meet: ${link}`],
    rescheduled: ['Online consultation rescheduled', `Your online consultation ${withWhom} has moved to ${when}.`, link && `The Meet link is unchanged: ${link}`],
    reminder:    ['Online consultation starting soon', `Your online consultation ${withWhom} starts at ${when}.`, link && `Join on Google Meet: ${link}`],
    cancelled:   ['Online consultation cancelled', `Your online consultation ${withWhom} at ${when} has been cancelled.`],
    in_person:   ['Consultation changed to in-person', `Your consultation ${withWhom} at ${when} is now an in-person visit. The Google Meet link will no longer be used.`],
  }[kind]
  const [subject, ...body] = lines.filter(Boolean)
  return { subject: `${subject}${orgName ? ` — ${orgName}` : ''}`, title: subject, body }
}

/**
 * Sends the Meet news to the patient and the doctor, on WhatsApp and by e-mail.
 * Never throws; returns what happened per channel, including wa.me links when no
 * WhatsApp API is configured (the screen opens those for staff to send).
 */
export async function notifyMeet(apt, kind) {
  const result = { whatsapp: [], email: [], waLinks: [] }
  try {
    const org = await db.organization.findUnique({ where: { id: apt.organizationId }, select: { name: true, settings: true } })
    const mail = emailSettingsOf(org?.settings)
    const mailProblem = emailSetupProblem(mail)
    const people = [
      { who: 'patient', phone: apt.patient?.phonePrimary, email: apt.patientEmail || apt.patient?.email },
      { who: 'doctor',  phone: apt.doctor?.phone,         email: apt.doctor?.email },
    ]
    await Promise.all(people.map(async (p) => {
      const msg = messageFor(apt, kind, p.who, org?.name)
      if (p.phone) {
        const r = await whatsapp.sendMessage(p.phone, `*${msg.title}*\n\n${msg.body.join('\n')}${org?.name ? `\n\n— ${org.name}` : ''}`)
        if (r?.type === 'wa_link') result.waLinks.push({ who: p.who, url: r.url })
        result.whatsapp.push({ who: p.who, ok: !!r?.sent, error: r?.error })
      }
      if (p.email && !mailProblem) {
        const html = `<p><strong>${escapeHtml(msg.title)}</strong></p>${msg.body.map((l) => `<p>${escapeHtml(l).replace(/(https:\/\/meet\.google\.com\/\S+)/, '<a href="$1">$1</a>')}</p>`).join('')}${org?.name ? `<p>— ${escapeHtml(org.name)}</p>` : ''}`
        try {
          await sendMail(mail, { to: p.email, subject: msg.subject, html, text: msg.body.join('\n') })
          result.email.push({ who: p.who, ok: true })
        } catch (e) {
          result.email.push({ who: p.who, ok: false, error: e.message })
        }
      }
    }))
    const anySent = result.whatsapp.some((r) => r.ok) || result.email.some((r) => r.ok)
    if (anySent && kind !== 'cancelled') {
      await db.appointment.update({ where: { id: apt.id }, data: { meetNotifiedAt: new Date() } }).catch(() => {})
    }
  } catch (e) {
    console.error(`[GoogleMeet] notify ${kind} for ${apt.id}:`, e.message)
  }
  return result
}

/** Re-sends the current link (the "Resend link" action). */
export async function resendMeet(appointmentId) {
  const apt = await db.appointment.findUnique({ where: { id: appointmentId }, select: APT_SELECT })
  if (!apt?.meetLink) return null
  return notifyMeet(apt, 'created')
}

// ── The 15-minute reminder ───────────────────────────────────────────────────

const REMINDER_LEAD_MS = 15 * 60_000

async function sendDueReminders() {
  const now = Date.now()
  // Today and tomorrow (hospital days) cover a slot just after midnight.
  const from = new Date(now - 24 * 3600_000)
  const to = new Date(now + 24 * 3600_000)
  const due = await db.appointment.findMany({
    where: {
      consultationMode: 'online',
      meetLink: { not: null },
      googleEventId: { not: null },
      meetReminderSentAt: null,
      status: { in: UPCOMING },
      appointmentDate: { gte: from, lte: to },
    },
    select: APT_SELECT,
  })
  for (const apt of due) {
    const { start } = slotOf(apt)
    const lead = start.getTime() - now
    if (lead > REMINDER_LEAD_MS || lead < -5 * 60_000) continue
    // Claim it first, so a second server instance cannot send it again.
    const { count } = await db.appointment.updateMany({ where: { id: apt.id, meetReminderSentAt: null }, data: { meetReminderSentAt: new Date() } })
    if (count === 1) await notifyMeet(apt, 'reminder')
  }
}

let reminderTimer = null
/** Starts the once-a-minute reminder sweep. A missed minute is caught up on the next one. */
export function startMeetReminders() {
  if (reminderTimer) return
  const tick = () => sendDueReminders().catch((e) => console.error('[GoogleMeet] reminder sweep:', e.message))
  reminderTimer = setInterval(tick, 60_000)
  reminderTimer.unref?.()
  setTimeout(tick, 10_000).unref?.()
}
