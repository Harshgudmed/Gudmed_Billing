import { Router } from 'express'
import {
  sendConsultationNotification,
  sendPrescriptionNotification,
  sendLabResultNotification,
  sendRadiologyNotification,
  notifyPharmacyTeam,
} from '../controllers/notificationController.js'
import { handleIncoming } from '../controllers/whatsappBotController.js'
import { inbox, markRead } from '../controllers/inboxController.js'
import { authorize } from '../middleware/auth.js'

const router = Router()

// The signed-in person's own in-app notifications (the bell in the header) —
// open to every role, since everyone has a bell.
router.get('/inbox',               inbox)
router.patch('/inbox',             markRead)

// Sending a prescription to the patient over WhatsApp carries the patient's
// medicines AND their selling prices. Gate it to the pharmacy counter, the
// treating doctor and the billing/front desk — not every authenticated role.
// (authorize always also lets admin/super_admin through.)
router.post('/consultation',       sendConsultationNotification)
router.post('/prescription',       authorize('pharmacist', 'doctor', 'billing', 'billing_clerk', 'receptionist'), sendPrescriptionNotification)
router.post('/lab-result',         sendLabResultNotification)
router.post('/radiology-report',   sendRadiologyNotification)
router.post('/pharmacy-team',      notifyPharmacyTeam)

// WhatsApp two-way bot webhook (Twilio calls this when patient replies)
router.get('/whatsapp-webhook',    (_req, res) => res.sendStatus(200))
router.post('/whatsapp-webhook',   handleIncoming)

export default router
