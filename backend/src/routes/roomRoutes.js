import { Router } from 'express'
import {
  getFloors, createFloor, deleteFloor,
  getRooms, getRoom, createRoom, updateRoom, deleteRoom, suggestRoomNumber, getRoomsPickerList,
  setOverride, clearOverride, removeDoctorFromRoom,
} from '../controllers/roomController.js'
import { downloadFloorTemplate, importFloors, exportFloors } from '../controllers/bulkFloorController.js'
import { downloadRoomSetupTemplate, importRoomSetup, exportRoomSetup } from '../controllers/bulkRoomSetupController.js'
import { uploadSingleExcel } from '../lib/uploadExcel.js'
import { authorize } from '../middleware/auth.js'

const router = Router()

// Rooms/floors are hospital-structure config: creating, editing, deleting and
// bulk-importing them is the administrator's and front desk's job. Reads (the
// room picker, suggestions, exports) stay open to every role, since the whole
// app assigns patients to rooms. `authorize` always lets admin/super_admin
// through, so this is admin + receptionist. Without it any authenticated role
// could overwrite the hospital's floors, rooms and doctor shifts.
const manageRooms = authorize('receptionist')

router.get('/floors', getFloors)
router.post('/floors', manageRooms, createFloor)
// Bulk routes sit before /floors/:id so "template"/"export" aren't read as ids.
router.get('/floors/template', downloadFloorTemplate)
router.get('/floors/export', exportFloors)
router.post('/floors/import', manageRooms, uploadSingleExcel, importFloors)
router.delete('/floors/:id', manageRooms, deleteFloor)

// Bulk setup (floors + rooms + doctor shifts in one sheet) — before /:id.
router.get('/setup/template', downloadRoomSetupTemplate)
router.get('/setup/export', exportRoomSetup)
router.post('/setup/import', manageRooms, uploadSingleExcel, importRoomSetup)

router.get('/suggest-number', suggestRoomNumber)
router.get('/picker-list', getRoomsPickerList)

router.get('/', getRooms)
router.get('/:id', getRoom)
router.post('/', manageRooms, createRoom)
router.patch('/:id', manageRooms, updateRoom)
router.delete('/:id', manageRooms, deleteRoom)

router.post('/:id/override', manageRooms, setOverride)
router.delete('/:id/override', manageRooms, clearOverride)
router.delete('/:id/doctors/:doctorId', manageRooms, removeDoctorFromRoom)

export default router
