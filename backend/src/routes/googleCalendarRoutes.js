import { Router } from 'express'
import { status, connectUrl, remove, doctors } from '../controllers/googleCalendarController.js'

const router = Router()

router.get('/status', status)
router.get('/connect-url', connectUrl)
router.get('/doctors', doctors)
router.delete('/', remove)

export default router
