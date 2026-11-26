import { Router } from 'express'
import { getAll, getOne, getCalendarCounts, getStats, checkSlot, create, update, remove, reschedule, bulkUpdateStatus, retryMeet, resendMeetLink } from '../controllers/appointmentController.js'
import { validate } from '../middleware/validate.js'
import { createAppointmentSchema, updateAppointmentSchema, bulkUpdateStatusSchema } from '../validations/appointment.validation.js'

const router = Router()

router.get('/', getAll)
router.get('/calendar-counts', getCalendarCounts)
router.get('/stats', getStats)   // must be before '/:id' so "stats" isn't read as an id
router.get('/check-slot', checkSlot)   // before '/:id' too — "check-slot" is not an id
router.get('/:id', getOne)
router.post('/', validate(createAppointmentSchema), create)
router.post('/:id/reschedule', reschedule)
router.post('/:id/meet/retry', retryMeet)       // online consultation: make the Google Meet again after a failure
router.post('/:id/meet/resend', resendMeetLink) // online consultation: send the link to patient and doctor again
router.patch('/bulk/status', validate(bulkUpdateStatusSchema), bulkUpdateStatus)   // before '/:id' so "bulk" isn't an id
router.patch('/:id', validate(updateAppointmentSchema), update)
router.delete('/:id', remove)

export default router
