// A doctor's own Google Calendar connection, for online (Google Meet)
// consultations — see lib/googleMeet.js.
import { getOrgId } from '../lib/reqContext.js'
import { consentUrl, completeConsent, disconnect, connectionOf, connectedDoctorIds, googleConfigured } from '../lib/googleMeet.js'

const myId = (req) => req.user?.userId || req.user?.id

// GET /google-calendar/status — the signed-in user's connection.
export async function status(req, res, next) {
  try {
    res.json({ success: true, data: { configured: googleConfigured(), role: req.user?.role || null, connection: await connectionOf(myId(req)) } })
  } catch (err) { next(err) }
}

// GET /google-calendar/connect-url — where the Connect button sends a doctor.
export async function connectUrl(req, res, next) {
  try {
    if (req.user?.role !== 'doctor') {
      return res.status(403).json({ success: false, error: 'Only a doctor can connect their own Google Calendar' })
    }
    res.json({ success: true, data: { url: consentUrl({ userId: myId(req), organizationId: getOrgId(req) }) } })
  } catch (err) {
    res.status(400).json({ success: false, error: err.message })
  }
}

// DELETE /google-calendar — disconnect the signed-in user's account.
export async function remove(req, res, next) {
  try {
    await disconnect(myId(req))
    res.json({ success: true, message: 'Google Calendar disconnected' })
  } catch (err) { next(err) }
}

// GET /google-calendar/doctors — which doctors can take online appointments.
export async function doctors(req, res, next) {
  try {
    res.json({ success: true, data: { configured: googleConfigured(), doctorIds: await connectedDoctorIds(getOrgId(req)) } })
  } catch (err) { next(err) }
}

// GET /google-calendar/oauth/callback — Google sends the doctor back here (public:
// the signed `state` says who it is for). Answers with a redirect to the app.
export async function oauthCallback(req, res) {
  const app = (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, '')
  // The doctor lands back on their Appointments page, whose Google Calendar card reads these.
  const path = process.env.GOOGLE_CONNECTED_PATH || '/doctor/appointments'
  const back = (params) => res.redirect(`${app}${path}?${new URLSearchParams({ googleCalendar: params.status, ...params })}`)
  if (req.query.error) return back({ status: 'error', message: req.query.error === 'access_denied' ? 'Google access was not allowed' : String(req.query.error) })
  try {
    const email = await completeConsent({ code: String(req.query.code || ''), state: req.query.state })
    back({ status: 'ok', email })
  } catch (err) {
    back({ status: 'error', message: err.message })
  }
}
