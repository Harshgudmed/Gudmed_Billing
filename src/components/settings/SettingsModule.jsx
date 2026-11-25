import { useState, useEffect, lazy, Suspense } from 'react'
import { toFormValues, fromFormValues } from '@/lib/orgSettingsSchema'
import { clearOrgCache } from '@/lib/orgSettings'
import { isModuleOn } from '@/lib/roleConfig'
import { requiredNameSchema, optionalMobileSchema } from '@/lib/schemas/patientFormSchema'
import { PhoneInput } from '@/components/common/PhoneInput'
import { drName } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Settings, Building2, Users, Package, Link2, Database, Search,
  Save, Plus, Edit, Eye, CheckCircle, XCircle, AlertCircle, RefreshCw, Loader2, Clock, Palette,
  MessageCircle, Bell, DoorOpen, Network, MonitorPlay, ShieldCheck, Zap, Landmark, UserCog, Undo2, ShoppingCart,
} from 'lucide-react'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from '@/components/ui/dialog'
import { toast } from 'sonner'
import { z } from 'zod'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import client from '@/api/client'
import { showApiError } from '@/lib/apiRequest'
import { useServerPagination } from '@/lib/useServerPagination'
import { useLiveData } from '@/lib/useLiveData'
import { useDebounce } from '@/lib/useDebounce'
import { Pagination } from '@/components/common/Pagination'
import { FilterBar, FilterSelect } from '@/components/common/FilterBar'
import IntegrationsHub from './IntegrationsHub'
import PurchaseSettings from '@/components/purchase/PurchaseSettings'
import RoomsManager from './RoomsManager'
import DepartmentsManager from './DepartmentsManager'
import { ChoiceCards, ToggleCard } from '@/components/common/ChoiceCards'
import { CancellationCharges } from './CancellationCharges'
// lazy: the display-board manager is a module in its own right, sitting in one
// Settings tab. A static import put it in the Settings bundle for everyone who
// opens Settings to change a phone number.
const DisplayBoardsModule = lazy(() => import('../display-boards/DisplayBoardsModule'))

const ORG_ID = 'org-demo'
const ITEMS_PER_PAGE = 10

// Each choice says what it does for the staff, not what it is called — the
// person setting up the hospital picks a way of working, not a code.
const REFUND_MODE_CHOICES = [
  { value: 'approval', Icon: ShieldCheck, title: 'Approval first',
    description: 'The counter raises the refund. Finance (or an administrator) approves it before any money goes back to the patient.',
    steps: ['Counter raises refund', 'Finance approves', 'Patient gets money'] },
  { value: 'instant', Icon: Zap, title: 'Instant at the counter',
    description: 'The counter pays the money back straight away. No one else checks it.',
    steps: ['Counter refunds', 'Patient gets money'] },
]
const PAYMENT_MODE_CHOICES = [
  { value: 'finance', Icon: Landmark, title: 'Finance Controller pays',
    description: 'Finance records each payment against an approved vendor bill. It counts as paid at once.',
    steps: ['Finance records payment', 'Bill is paid'] },
  { value: 'officer_finance', Icon: Users, title: 'Purchase Officer records, Finance approves',
    description: 'The purchase officer enters each payment; Finance approves it before it counts as paid. An administrator can act as an emergency override, including on a payment they entered.',
    steps: ['Purchase Officer records', 'Finance approves', 'Bill is paid'] },
  { value: 'admin', Icon: UserCog, title: 'Administrator only',
    description: 'Only an administrator records vendor payments — for a small hospital where one person handles the money.',
    steps: ['Administrator records', 'Bill is paid'] },
]
const RETURN_MODE_CHOICES = [
  { value: 'approval', Icon: ShieldCheck, title: 'Purchase Officer approves',
    description: 'The store raises the return. Stock goes down and the debit note is made only after the purchase officer approves it.',
    steps: ['Store raises return', 'Purchase Officer approves', 'Stock goes down + debit note'] },
  { value: 'direct', Icon: Zap, title: 'Store posts it directly',
    description: 'The store’s return takes the goods out of stock and makes the debit note straight away.',
    steps: ['Store raises return', 'Stock goes down + debit note'] },
]

const ROLE_LABELS = {
  super_admin: 'Super Administrator',
  admin: 'Hospital Administrator',
  doctor: 'Doctor/Physician',
  nurse: 'Nurse',
  receptionist: 'Receptionist',
  pharmacist: 'Pharmacist',
  billing_clerk: 'Billing Clerk',
  inventory_manager: 'Inventory Manager',
  finance_controller: 'Finance Controller',
  purchase_officer: 'Purchase Officer',
  store_keeper: 'Store Keeper',
}

// The Users filter row's role dropdown, from the same list the form uses.
const ROLE_FILTER_OPTIONS = [
  { value: 'all', label: 'All Roles' },
  ...Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label })),
]

import { INDIAN_STATES } from '@/components/patients/utils/patientUtils'

// Staff are people with names and mobile numbers, exactly like patients, so the
// rules come from the same place the patient form uses rather than being
// re-typed loosely here. Before this, `fullName` accepted "A1 Sharma" and
// `phone` accepted literally anything — no length, no digits check, and the
// field had no <FormMessage/> to have shown a complaint even if it had one.
const userSchema = z.object({
  fullName: requiredNameSchema('Full name'),
  email: z.string().email('Valid email required'),
  role: z.string().min(1, 'Role is required'),
  departmentId: z.string().optional(),
  phone: optionalMobileSchema('Phone'),
  specialization: z.string().optional(),
  // Required when creating (validated in onSubmitUser); on edit, blank means "keep".
  password: z.string().optional().or(z.literal('')),
})

// All toggleable system modules (Dashboard & Settings are always available).
// `key` must match the keys used by the sidebar's MODULE_BY_PATH map in App.jsx.
const ALL_MODULES = [
  { key: 'patients',             label: 'Patients Records',     description: 'Patient records and registration' },
  { key: 'consultations',        label: 'Consultations',        description: 'Doctor consultations and notes' },
  { key: 'preTriage',            label: 'Pre-Triage',           description: 'Initial screening before registration/triage' },
  { key: 'queue',                label: 'Queue',                description: 'Unified patient queue across service areas' },
  { key: 'laboratory',           label: 'Laboratory',           description: 'Lab test catalog, orders, and results' },
  { key: 'radiology',            label: 'Radiology',            description: 'Radiology exam catalog, orders, and reports' },
  { key: 'dayCare',              label: 'Day Care',             description: 'Same-day procedures with same-day discharge' },
  { key: 'ambulance',            label: 'Ambulance',            description: 'Patient transport trips and charges' },
  { key: 'insurance',            label: 'Insurance / TPA',      description: 'Payer policies and claim tracking' },
  { key: 'deathCertificate',     label: 'Death Certificates',   description: 'Issue and track death certificates' },
  { key: 'inpatient',            label: 'Inpatient (IPD)',      description: 'Admissions, wards/beds, IPD billing, and discharge' },
  { key: 'ot',                   label: 'Operation Theatre',    description: 'Theatre list, case bookings, and the surgical record' },
  { key: 'purchase',             label: 'Purchase & Supply Chain', description: 'Requests, RFQs, orders, goods receipt, stock, store indents, returns, vendor bills and payments' },
  { key: 'pharmacy',             label: 'Pharmacy',             description: 'Drug inventory, dispensing, and sales' },
  { key: 'doctorAccountability', label: 'Doctor Accountability', description: 'Doctor commissions and settlements' },
  { key: 'assetManagement',      label: 'Facility Management / IBMS', description: 'Equipment register, warranty/AMC and maintenance tracking' },
  { key: 'inventory',            label: 'Inventory',            description: 'Stock management across departments' },
  { key: 'accounting',           label: 'Accounting',           description: 'Financial accounting and reporting' },
]

export default function SettingsModule() {
  const [activeTab, setActiveTab] = useState('organization')
  const [showUserDialog, setShowUserDialog] = useState(false)
  const [showDeptDialog, setShowDeptDialog] = useState(false)
  const [editingUser, setEditingUser] = useState(null)
  const [savingOrg, setSavingOrg] = useState(false)
  const [departments, setDepartments] = useState([])
  const [organization, setOrganization] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  // Server-side paginated users list (Settings → Users). The DB slices, so the
  // browser only ever holds one page — the same endpoint still returns the full
  // list to the app's doctor dropdowns when called without page/limit.
  // Typing filters on the SERVER, not in the page that happens to be loaded.
  // With ten users per page and a thousand-odd staff, a browser-side filter
  // would only ever search the ten rows in front of you — the endpoint already
  // matches on fullName and email (settingsController.getUsers), so the search
  // just had to be handed to it. Debounced so a name is one request, not eight.
  const [userSearch, setUserSearch] = useState('')
  const [roleFilter, setRoleFilter] = useState('all')
  const debouncedUserSearch = useDebounce(userSearch, 300)
  const usersPagination = useServerPagination('/settings', {
    // `role` is filtered in the DB (settingsController.getUsers), so it narrows
    // every page — not only the ten rows on screen.
    perPage: ITEMS_PER_PAGE,
    params: { resource: 'users', search: debouncedUserSearch, role: roleFilter === 'all' ? '' : roleFilter },
  })

  const [orgForm, setOrgForm] = useState({
    name: '', slug: '', email: '', phone: '', address: '', city: '',
    region: 'Maharashtra', openingTime: '08:00', closingTime: '17:00',
    appointmentDuration: '30', primaryColor: '#2563eb', secondaryColor: '#7c3aed',
    navbarColor: '#ffffff', moduleHeaderColor: '', logoUrl: '',
    // Hospital-configurable settings — declared once in orgSettingsSchema.js, so
    // the defaults here, the loader below and the saver cannot fall out of step.
    ...toFormValues({}),
  })

  // Each switch starts as the hospital would see it with nothing saved: on,
  // except modules that stay off until enabled (roleConfig.isModuleOn).
  const [modules, setModules] = useState(
    Object.fromEntries(ALL_MODULES.map(m => [m.key, isModuleOn(m.key, {})]))
  )

  const userForm = useForm({
    // Validate when the user LEAVES a field, not only when they press Save.
    // react-hook-form defaults to mode: 'onSubmit', so every one of these forms was
    // silent until submit — a receptionist filled the whole thing, pressed Save and
    // only then learned which field was wrong, with nothing marked until that
    // moment. CLAUDE.md's validation section asks for the message under the field
    // the moment focus leaves it; this is the one line that turns that on.
    mode: 'onBlur',
    resolver: zodResolver(userSchema),
    defaultValues: { fullName: '', email: '', role: '', departmentId: '', phone: '', specialization: '', password: '' },
  })

  async function fetchAll() {
    setLoading(true)
    setError(null)
    try {
      const [orgRes, deptsRes] = await Promise.all([
        client.get('/settings'),
        client.get('/settings?resource=departments'),
      ])
      if (orgRes.success && orgRes.data) {
        setOrganization(orgRes.data)
        setOrgForm({
          name: orgRes.data.name || '',
          slug: orgRes.data.slug || '',
          email: orgRes.data.email || '',
          phone: orgRes.data.phone || '',
          address: orgRes.data.address || '',
          city: orgRes.data.city || '',
          region: orgRes.data.region || 'Maharashtra',
          openingTime: orgRes.data.settings?.workingHours?.start || '08:00',
          closingTime: orgRes.data.settings?.workingHours?.end || '17:00',
          appointmentDuration: String(orgRes.data.settings?.appointmentDuration || 30),
          primaryColor: orgRes.data.primaryColor || '#2563eb',
          secondaryColor: orgRes.data.secondaryColor || '#7c3aed',
          navbarColor: orgRes.data.settings?.navbarColor || '#ffffff',
          moduleHeaderColor: orgRes.data.settings?.moduleHeaderColor || '',
          logoUrl: orgRes.data.logoUrl || '',
          ...toFormValues(orgRes.data.settings || {}),
        })
        if (orgRes.data.modulesEnabled) setModules(prev => ({ ...prev, ...orgRes.data.modulesEnabled }))
      }
      if (deptsRes.success) setDepartments(deptsRes.data || [])
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { fetchAll() }, [])

  // The staff list is live: a user added or deactivated by another administrator
  // shows up here on its own, which is why there is no Refresh button.
  //
  // Deliberately NOT fetchAll: that re-reads the organisation into orgForm, and
  // a push arriving while somebody is typing in these boxes would throw their
  // half-finished edit away. A form is not a list.
  useLiveData('settings', usersPagination.refresh)


  useEffect(() => {
    if (editingUser) {
      userForm.reset({
        fullName: editingUser.fullName,
        email: editingUser.email,
        role: editingUser.role,
        departmentId: editingUser.departmentId || '',
        phone: editingUser.phone || '',
        specialization: editingUser.specialization || '',
        password: '',
      })
    } else {
      userForm.reset({ fullName: '', email: '', role: '', departmentId: '', phone: '', specialization: '', password: '' })
    }
  }, [editingUser])

  async function saveOrganization() {
    setSavingOrg(true)
    try {
      const res = await client.patch('/settings', {
        resource: 'organization',
        name: orgForm.name, slug: orgForm.slug, email: orgForm.email,
        phone: orgForm.phone, address: orgForm.address, city: orgForm.city,
        region: orgForm.region, primaryColor: orgForm.primaryColor,
        secondaryColor: orgForm.secondaryColor, logoUrl: orgForm.logoUrl,
        settings: {
          ...(organization?.settings || {}), // preserve other keys (integrations, logo, …)
          workingHours: { start: orgForm.openingTime, end: orgForm.closingTime },
          appointmentDuration: parseInt(orgForm.appointmentDuration),
          navbarColor: orgForm.navbarColor,
          moduleHeaderColor: orgForm.moduleHeaderColor,
          // Lab / receipt settings — hospital controls what shows on receipts
          ...fromFormValues(orgForm),
        },
      })
      if (res.success) {
        toast.success('Organization settings saved successfully')
        clearOrgCache() // invalidate print cache so next print uses new org details
        window.dispatchEvent(new CustomEvent('navbarColorChange', { detail: orgForm.navbarColor }))
        window.dispatchEvent(new CustomEvent('hospitalNameChange', { detail: orgForm.name }))
        window.dispatchEvent(new CustomEvent('brandingChange', { detail: {
          navbarColor: orgForm.navbarColor,
          primaryColor: orgForm.primaryColor,
          secondaryColor: orgForm.secondaryColor,
          headerColor: orgForm.moduleHeaderColor,
          hospitalName: orgForm.name,
        }}))
        window.dispatchEvent(new CustomEvent('organizationSettingsChange', { detail: orgForm }))
      } else toast.error(res.error || 'Failed to save')
    } catch (err) {
      // The server now checks every field and says which one is wrong ("Enter a
      // valid email address", "Closing time must be after opening time") —
      // show that, not a generic "Failed".
      showApiError(err, 'Could not save organization settings')
    }
    finally { setSavingOrg(false) }
  }

  async function toggleModule(key) {
    const newModules = { ...modules, [key]: !modules[key] }
    setModules(newModules)
    // Update the sidebar immediately (it listens for this event)
    window.dispatchEvent(new CustomEvent('modulesChange', { detail: newModules }))
    // The event only reaches screens that are already mounted. Anything opened
    // AFTER the toggle reads getOrgRaw(), which serves a process-lifetime cache
    // — so without this, navigating from here to Billing showed the module list
    // as it was before the switch, until a full page reload.
    clearOrgCache()
    try {
      await client.patch('/settings', { resource: 'organization', modulesEnabled: newModules })
      toast.success(`${key} module ${newModules[key] ? 'enabled' : 'disabled'}`)
    } catch {
      toast.error('Failed to update module settings')
      setModules(modules)
      // Put the cache back in step with the rollback too, or the screens that
      // did not see this event keep serving the change that failed to save.
      clearOrgCache()
      window.dispatchEvent(new CustomEvent('modulesChange', { detail: modules }))
    }
  }

  async function onSubmitUser(data) {
    try {
      // Drop an empty password so an edit without a reset keeps the existing one.
      const password = (data.password || '').trim()
      const payload = { ...data, password: password || undefined, departmentId: data.departmentId || null }
      if (editingUser) {
        const res = await client.patch('/settings', { resource: 'user', id: editingUser.id, ...payload })
        if (!res.success) throw new Error(res.error || 'Failed to update user')
        toast.success('User updated successfully')
      } else {
        if (password.length < 6) {
          userForm.setError('password', { message: 'Set a password (min 6 characters) so the user can log in' })
          return
        }
        const res = await client.post('/settings', { resource: 'user', organizationId: ORG_ID, ...payload, isActive: true })
        if (!res.success) throw new Error(res.error || 'Failed to create user')
        toast.success('User added successfully')
      }
      setShowUserDialog(false)
      setEditingUser(null)
      userForm.reset()
      usersPagination.refresh()
    } catch (e) { toast.error(e.message) }
  }

  async function handleToggleUserStatus(user) {
    try {
      const res = await client.patch('/settings', { resource: 'user-status', id: user.id, isActive: !user.isActive })
      if (res.success) { toast.success('User status updated'); usersPagination.refresh() }
      else toast.error(res.error || 'Failed')
    } catch { toast.error('Failed to update user status') }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <Loader2 className="h-8 w-8 animate-spin mx-auto mb-4 text-[#2E4168]" />
          <p className="text-gray-500">Loading settings...</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="text-center">
          <AlertCircle className="h-12 w-12 mx-auto mb-4 text-red-400" />
          <h3 className="text-lg font-medium mb-2">Failed to Load Settings</h3>
          <p className="text-gray-500 mb-4">{error}</p>
          <Button onClick={fetchAll}><RefreshCw className="h-4 w-4 mr-2" />Retry</Button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between module-header px-6 py-4 shadow-sm -mx-6 mb-6">
        <div>
          <h1 className="text-3xl font-bold flex items-center gap-2">
            <Settings className="h-8 w-8 opacity-80" />
            Settings
          </h1>
          <p className="opacity-80">Configure your hospital management system</p>
        </div>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className={isModuleOn('purchase', modules) ? 'grid w-full grid-cols-7' : 'grid w-full grid-cols-6'}>
          <TabsTrigger value="organization"><Building2 className="h-4 w-4 mr-2" />Organization</TabsTrigger>
          <TabsTrigger value="users"><Users className="h-4 w-4 mr-2" />Users</TabsTrigger>
          <TabsTrigger value="displayBoards"><MonitorPlay className="h-4 w-4 mr-2" />TV Boards</TabsTrigger>
          <TabsTrigger value="rooms"><DoorOpen className="h-4 w-4 mr-2" />Rooms</TabsTrigger>
          <TabsTrigger value="modules"><Package className="h-4 w-4 mr-2" />Modules</TabsTrigger>
          {isModuleOn('purchase', modules) && <TabsTrigger value="purchase"><ShoppingCart className="h-4 w-4 mr-2" />Purchase</TabsTrigger>}
          <TabsTrigger value="integrations"><Link2 className="h-4 w-4 mr-2" />Integrations</TabsTrigger>
        </TabsList>

        {/* Organization Tab */}
        <TabsContent value="organization" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Hospital Information</CardTitle>
              <CardDescription>Basic information about your healthcare facility</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Hospital Name</Label>
                  <Input value={orgForm.name} onChange={e => setOrgForm(p => ({ ...p, name: e.target.value }))} />
                </div>
                <div className="space-y-2">
                  <Label>URL Slug</Label>
                  <Input value={orgForm.slug} onChange={e => setOrgForm(p => ({ ...p, slug: e.target.value }))} />
                </div>
                <div className="space-y-2">
                  <Label>Email</Label>
                  <Input type="email" value={orgForm.email} onChange={e => setOrgForm(p => ({ ...p, email: e.target.value }))} />
                </div>
                <div className="space-y-2">
                  <Label>Phone</Label>
                  <Input value={orgForm.phone} onChange={e => setOrgForm(p => ({ ...p, phone: e.target.value }))} />
                </div>
              </div>
              <Separator />
              <div className="space-y-2">
                <Label>Address</Label>
                <Textarea value={orgForm.address} onChange={e => setOrgForm(p => ({ ...p, address: e.target.value }))} rows={2} />
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="space-y-2">
                  <Label>City</Label>
                  <Input value={orgForm.city} onChange={e => setOrgForm(p => ({ ...p, city: e.target.value }))} />
                </div>
                <div className="space-y-2">
                  <Label>State</Label>
                  <Select value={orgForm.region} onValueChange={v => setOrgForm(p => ({ ...p, region: v }))}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {INDIAN_STATES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Country</Label>
                  <Input defaultValue="India" disabled />
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Clock className="h-5 w-5" />Working Hours</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <div className="space-y-2">
                  <Label>Opening Time</Label>
                  <Input type="time" value={orgForm.openingTime} onChange={e => setOrgForm(p => ({ ...p, openingTime: e.target.value }))} />
                </div>
                <div className="space-y-2">
                  <Label>Closing Time</Label>
                  <Input type="time" value={orgForm.closingTime} onChange={e => setOrgForm(p => ({ ...p, closingTime: e.target.value }))} />
                </div>
                <div className="space-y-2">
                  <Label>Appointment Duration</Label>
                  <Select value={orgForm.appointmentDuration} onValueChange={v => setOrgForm(p => ({ ...p, appointmentDuration: v }))}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="15">15 minutes</SelectItem>
                      <SelectItem value="30">30 minutes</SelectItem>
                      <SelectItem value="45">45 minutes</SelectItem>
                      <SelectItem value="60">60 minutes</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label>Timezone</Label>
                  <Select defaultValue="kolkata">
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="kolkata">Asia/Kolkata (IST)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Palette className="h-5 w-5" />Branding</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Primary Color</Label>
                  <div className="flex gap-2">
                    <Input type="color" value={orgForm.primaryColor} onChange={e => {
                      const val = e.target.value
                      setOrgForm(p => ({ ...p, primaryColor: val }))
                      window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, primaryColor: val } }))
                    }} className="w-16 h-10 cursor-pointer" />
                    <Input value={orgForm.primaryColor} onChange={e => {
                      const val = e.target.value
                      setOrgForm(p => ({ ...p, primaryColor: val }))
                      if (/^#[0-9A-Fa-f]{6}$/.test(val)) {
                        window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, primaryColor: val } }))
                      }
                    }} className="flex-1" />
                  </div>
                </div>
                <div className="space-y-2">
                  <Label>Secondary Color</Label>
                  <div className="flex gap-2">
                    <Input type="color" value={orgForm.secondaryColor} onChange={e => {
                      const val = e.target.value
                      setOrgForm(p => ({ ...p, secondaryColor: val }))
                      window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, secondaryColor: val } }))
                    }} className="w-16 h-10 cursor-pointer" />
                    <Input value={orgForm.secondaryColor} onChange={e => {
                      const val = e.target.value
                      setOrgForm(p => ({ ...p, secondaryColor: val }))
                      if (/^#[0-9A-Fa-f]{6}$/.test(val)) {
                        window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, secondaryColor: val } }))
                      }
                    }} className="flex-1" />
                  </div>
                </div>
              </div>

              {/* Navbar Color */}
              <div className="space-y-2">
                <Label>Sidebar / Navbar Color</Label>
                <p className="text-xs text-gray-500">Sets the background color of the left navigation sidebar across all pages.</p>
                <div className="flex gap-2 items-center">
                  <Input type="color" value={orgForm.navbarColor} onChange={e => {
                    const val = e.target.value
                    setOrgForm(p => ({ ...p, navbarColor: val }))
                    window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, navbarColor: val } }))
                  }} className="w-16 h-10 cursor-pointer" />
                  <Input value={orgForm.navbarColor} onChange={e => {
                    const val = e.target.value
                    setOrgForm(p => ({ ...p, navbarColor: val }))
                    if (/^#[0-9A-Fa-f]{6}$/.test(val)) {
                      window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, navbarColor: val } }))
                    }
                  }} className="w-36" placeholder="#ffffff" />
                  <button
                    type="button"
                    className="text-xs text-gray-400 hover:text-gray-600 underline"
                    onClick={() => {
                      setOrgForm(p => ({ ...p, navbarColor: '#ffffff' }))
                      window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, navbarColor: '#ffffff' } }))
                    }}
                  >
                    Reset to white
                  </button>
                </div>
               
              </div>

              {/* Module Header Color */}
              <div className="space-y-2">
                <Label>Module Header Color</Label>
                <p className="text-xs text-gray-500">Applied to the title bar at the top of every module. Leave blank to keep the default transparent background.</p>
                <div className="flex gap-2 items-center">
                  <Input type="color" value={orgForm.moduleHeaderColor || '#f0f4f8'} onChange={e => {
                    const val = e.target.value
                    setOrgForm(p => ({ ...p, moduleHeaderColor: val }))
                    window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, moduleHeaderColor: val } }))
                  }} className="w-16 h-10 cursor-pointer" />
                  <Input value={orgForm.moduleHeaderColor} onChange={e => {
                    const val = e.target.value
                    setOrgForm(p => ({ ...p, moduleHeaderColor: val }))
                    window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, moduleHeaderColor: val } }))
                  }} placeholder="Leave blank for default" className="flex-1" />
                  {orgForm.moduleHeaderColor && (
                    <Button variant="outline" size="sm" onClick={() => {
                      setOrgForm(p => ({ ...p, moduleHeaderColor: '' }))
                      window.dispatchEvent(new CustomEvent('brandingChange', { detail: { ...orgForm, moduleHeaderColor: '' } }))
                    }}>Reset</Button>
                  )}
                </div>
                {orgForm.moduleHeaderColor && (() => {
                  const c = orgForm.moduleHeaderColor.replace('#', '')
                  const r = parseInt(c.substring(0, 2), 16)
                  const g = parseInt(c.substring(2, 4), 16)
                  const b = parseInt(c.substring(4, 6), 16)
                  const textColor = (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5 ? '#fff' : '#111'
                  return (
                    <div className="rounded-lg px-4 py-3 text-sm border flex items-center justify-between mt-1" style={{ backgroundColor: orgForm.moduleHeaderColor, color: textColor }}>
                      <span className="font-bold text-base">Module Title</span>
                      <span className="text-xs opacity-75">Preview of header area</span>
                    </div>
                  )
                })()}
              </div>

              <div className="space-y-2">
                <Label>Hospital Logo URL</Label>
                <Input placeholder="https://example.com/logo.png" value={orgForm.logoUrl} onChange={e => setOrgForm(p => ({ ...p, logoUrl: e.target.value }))} />
              </div>
            </CardContent>
          </Card>

          {/* Lab / Receipt settings — hospital decides what appears on printed receipts */}
          <Card>
            <CardHeader>
              <CardTitle>Lab / Receipt Settings</CardTitle>
              <CardDescription>These appear on lab bills &amp; receipts. Leave blank to hide (pathology is GST-exempt).</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>GST No</Label>
                <Input placeholder="e.g. 06AABC...1Z5" value={orgForm.gstNo} onChange={e => setOrgForm(p => ({ ...p, gstNo: e.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>CIN No</Label>
                <Input placeholder="Company Identification No." value={orgForm.cin} onChange={e => setOrgForm(p => ({ ...p, cin: e.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>SAC Code</Label>
                <Input placeholder="e.g. 999316 (healthcare)" value={orgForm.sacCode} onChange={e => setOrgForm(p => ({ ...p, sacCode: e.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>Lab Code / CC Code</Label>
                <Input placeholder="e.g. S02" value={orgForm.labCode} onChange={e => setOrgForm(p => ({ ...p, labCode: e.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>Website</Label>
                <Input placeholder="www.yourhospital.com" value={orgForm.website} onChange={e => setOrgForm(p => ({ ...p, website: e.target.value }))} />
              </div>
              <div className="space-y-2">
                <Label>Default Home Collection Charge (₹)</Label>
                <Input type="number" min="0" placeholder="e.g. 150" value={orgForm.homeCollectionCharge} onChange={e => setOrgForm(p => ({ ...p, homeCollectionCharge: e.target.value }))} />
              </div>
              <div className="space-y-2 md:col-span-2">
                <Label>Receipt Footer Note (optional)</Label>
                <Input placeholder="Extra note printed at bottom of receipts" value={orgForm.receiptFooter} onChange={e => setOrgForm(p => ({ ...p, receiptFooter: e.target.value }))} />
              </div>
              <label className="flex items-center gap-2 md:col-span-2 text-sm cursor-pointer">
                <input type="checkbox" checked={orgForm.showEmptyReceiptFields} onChange={e => setOrgForm(p => ({ ...p, showEmptyReceiptFields: e.target.checked }))} />
                Show empty fields as "NA" on receipts  Unchecked = hide empty fields (cleaner).
              </label>
            </CardContent>
          </Card>

          {/* Cancellation & refund — each hospital decides for itself. One takes
              the money back at the counter, another sends it to finance first. */}
          <Card className="overflow-hidden shadow-sm">
            <CardHeader className="border-b bg-gray-50/70">
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Undo2 className="h-5 w-5" /></span>
                <div>
                  <CardTitle>Cancellation &amp; Refund</CardTitle>
                  <CardDescription>
                    What happens when a bill, lab test, scan or medicine sale is cancelled, and how the patient gets the money back.
                    Applies to Billing, Pharmacy, Radiology and Laboratory.
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="grid gap-6 pt-6">
              <div>
                <ChoiceCards
                  legend="1. Who releases the refund?"
                  name="refundMode"
                  value={orgForm.refundMode}
                  onChange={v => setOrgForm(p => ({ ...p, refundMode: v }))}
                  options={REFUND_MODE_CHOICES}
                />
              </div>
              <div>
                <ToggleCard
                  title="The person who raised a refund may also approve it"
                  description="Leave off so a second person checks every refund. Turn on where one administrator does both."
                  checked={orgForm.refundSelfApproval}
                  onChange={v => setOrgForm(p => ({ ...p, refundSelfApproval: v }))}
                  disabled={orgForm.refundMode === 'instant'}
                  disabledNote="Not needed with instant refunds: there is no approval step."
                />
              </div>
              <CancellationCharges
                before={orgForm.cancelChargeBeforeWorkPct}
                after={orgForm.cancelChargeAfterWorkPct}
                onBefore={(v) => setOrgForm(p => ({ ...p, cancelChargeBeforeWorkPct: v }))}
                onAfter={(v) => setOrgForm(p => ({ ...p, cancelChargeAfterWorkPct: v }))}
              />
            </CardContent>
          </Card>

          <div className="flex justify-end">
            <Button onClick={saveOrganization} disabled={savingOrg}>
              {savingOrg ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Save className="h-4 w-4 mr-2" />}
              Save
            </Button>
          </div>
        </TabsContent>

        {/* Purchase Tab — every Purchase setting in one place: how the hospital pays
            vendors, returns goods and asks for rates (saved with the organization),
            then the setup an administrator keeps (units, categories, approval rules). */}
        {isModuleOn('purchase', modules) && (
          <TabsContent value="purchase" className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>How this hospital runs purchasing</CardTitle>
                <CardDescription>Who pays vendors, how returns are approved, and when the vendor's invoice is needed.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-6">
                <ChoiceCards
                  legend="Who pays vendors"
                  name="purchasePaymentMode"
                  value={orgForm.purchasePaymentMode}
                  onChange={v => setOrgForm(p => ({ ...p, purchasePaymentMode: v }))}
                  options={PAYMENT_MODE_CHOICES}
                />
                <ChoiceCards
                  legend="Returns to vendors"
                  name="purchaseReturnMode"
                  value={orgForm.purchaseReturnMode}
                  onChange={v => setOrgForm(p => ({ ...p, purchaseReturnMode: v }))}
                  options={RETURN_MODE_CHOICES}
                />
                <ToggleCard
                  title="E-mail RFQs to vendors"
                  description="When an RFQ is sent, each vendor with an e-mail address gets the list of items by e-mail. Needs E-mail (SMTP) set up in Settings → Integrations. Vendors' rates are still entered here."
                  checked={orgForm.rfqEmailVendors}
                  onChange={v => setOrgForm(p => ({ ...p, rfqEmailVendors: v }))}
                />
                <ToggleCard
                  title="Require the vendor's invoice before paying a bill"
                  description="When on, a bill cannot be paid until the vendor's invoice file is attached to it (on the bill's “Invoice & documents” section). Keeps payments tied to a real invoice."
                  checked={orgForm.purchaseRequireBillInvoice}
                  onChange={v => setOrgForm(p => ({ ...p, purchaseRequireBillInvoice: v }))}
                />
                <div className="space-y-1">
                  <Label htmlFor="purchase-terms">Default Terms &amp; Conditions for purchase orders</Label>
                  <Textarea id="purchase-terms" rows={4}
                    placeholder="Leave blank to use the built-in default (deliver to the hospital's stores, inspect on receipt, etc.)"
                    value={orgForm.purchaseDefaultTerms}
                    onChange={e => setOrgForm(p => ({ ...p, purchaseDefaultTerms: e.target.value }))} />
                  <p className="text-xs text-gray-500">Every new order starts with this printed on it — changed per order if needed.</p>
                </div>
                <div className="flex justify-end">
                  <Button onClick={saveOrganization} disabled={savingOrg}>
                    {savingOrg ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Save className="h-4 w-4 mr-2" />}
                    Save
                  </Button>
                </div>
              </CardContent>
            </Card>

            {/* The setup an administrator keeps — units, categories, approval rules
                (plus the readiness checklist) — reused from the same screen Integrations opened. */}
            <PurchaseSettings />
          </TabsContent>
        )}

        {/* Users Tab */}
        <TabsContent value="users" className="space-y-4">
          {/* The shared filter row (components/common/FilterBar). The role
              dropdown is new: searching "doctor" found nobody, because the box
              matches names and emails — the server has always accepted a role
              filter, the screen just never offered one. */}
          <FilterBar
            search={userSearch}
            onSearchChange={setUserSearch}
            placeholder="Search by name or email…"
            active={!!userSearch || roleFilter !== 'all'}
            onClear={() => { setUserSearch(''); setRoleFilter('all') }}
          >
            <FilterSelect value={roleFilter} onChange={setRoleFilter} className="w-48" options={ROLE_FILTER_OPTIONS} />
          </FilterBar>
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-4">
              <div>
                <CardTitle>User Management</CardTitle>
                <CardDescription>Add, edit, and manage user accounts</CardDescription>
              </div>
              <Dialog open={showUserDialog} onOpenChange={open => { setShowUserDialog(open); if (!open) setEditingUser(null) }}>
                <DialogTrigger asChild>
                  <Button onClick={() => { setEditingUser(null) }}>
                    <Plus className="h-4 w-4 mr-2" />Add User
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>{editingUser ? 'Edit User' : 'Add New User'}</DialogTitle>
                    <DialogDescription>{editingUser ? 'Update user information' : 'Create a new user account'}</DialogDescription>
                  </DialogHeader>
                  <Form {...userForm}>
                    <form onSubmit={userForm.handleSubmit(onSubmitUser)} className="space-y-4">
                      <FormField control={userForm.control} name="fullName" render={({ field }) => (
                        <FormItem><FormLabel>Full Name</FormLabel><FormControl><Input placeholder="Dr. Priya Mehta" {...field} /></FormControl><FormMessage /></FormItem>
                      )} />
                      <FormField control={userForm.control} name="email" render={({ field }) => (
                        <FormItem><FormLabel>Email</FormLabel><FormControl><Input type="email" placeholder="user@hospital.in" {...field} /></FormControl><FormMessage /></FormItem>
                      )} />
                      <FormField control={userForm.control} name="password" render={({ field }) => (
                        <FormItem>
                          <FormLabel>{editingUser ? 'New Password' : 'Password'}</FormLabel>
                          <FormControl>
                            <PasswordInput
                              autoComplete="new-password"
                              placeholder={editingUser ? 'Leave blank to keep current password' : 'Min 6 characters'}
                              {...field}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )} />
                      <FormField control={userForm.control} name="role" render={({ field }) => (
                        <FormItem>
                          <FormLabel>Role</FormLabel>
                          <Select onValueChange={field.onChange} value={field.value}>
                            <FormControl><SelectTrigger><SelectValue placeholder="Select role" /></SelectTrigger></FormControl>
                            <SelectContent>
                              {Object.entries(ROLE_LABELS).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )} />
                      <FormField control={userForm.control} name="departmentId" render={({ field }) => (
                        <FormItem>
                          <FormLabel>Department</FormLabel>
                          <div className="flex gap-2 items-center w-full">
                            <div className="flex-1 min-w-0">
                              <Select onValueChange={field.onChange} value={field.value}>
                                <FormControl><SelectTrigger className="w-full truncate"><SelectValue placeholder="Select department" /></SelectTrigger></FormControl>
                                <SelectContent>
                                  {departments.map(d => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
                                </SelectContent>
                              </Select>
                            </div>
                            <Button 
                              type="button" 
                              variant="outline" 
                              className="shrink-0 h-10 border-dashed text-gray-500 hover:text-primary hover:border-primary transition-colors" 
                              onClick={() => setShowDeptDialog(true)} 
                              title="Add or Manage Departments"
                            >
                              <Plus className="h-4 w-4 mr-1" />
                              Add
                            </Button>
                          </div>
                        </FormItem>
                      )} />
                      {/* PhoneInput, not Input: it strips +91, leading zeros,
                          spaces and letters as they are typed or pasted, so the
                          value reaching the form is already the bare 10 digits
                          the schema checks. The placeholder said "+91 98765
                          43210" while nothing accepted or removed a +91.
                          <FormMessage/> was missing too, so the field could not
                          have reported a problem even once it had rules. */}
                      <FormField control={userForm.control} name="phone" render={({ field }) => (
                        <FormItem>
                          <FormLabel>Phone</FormLabel>
                          <FormControl>
                            <PhoneInput placeholder="98765 43210" value={field.value ?? ''} onChange={field.onChange} onBlur={field.onBlur} name={field.name} />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )} />
                      <FormField control={userForm.control} name="specialization" render={({ field }) => (
                        <FormItem><FormLabel>Specialization</FormLabel><FormControl><Input placeholder="General Practice" {...field} /></FormControl></FormItem>
                      )} />
                      <DialogFooter>
                        <Button type="submit">{editingUser ? 'Update' : 'Create'} User</Button>
                      </DialogFooter>
                    </form>
                  </Form>
                </DialogContent>
              </Dialog>

              <Dialog open={showDeptDialog} onOpenChange={setShowDeptDialog}>
                <DialogContent className="max-w-2xl">
                  <DepartmentsManager departments={departments} onChanged={() => fetchAll()} />
                </DialogContent>
              </Dialog>

            </CardHeader>
            <CardContent>
              {!usersPagination.loading && usersPagination.rows.length === 0 ? (
                <div className="text-center py-8">
                  <Users className="h-12 w-12 mx-auto mb-4 text-gray-400" />
                  <h3 className="text-lg font-medium mb-2">No Users Found</h3>
                  <p className="text-gray-500 mb-4">Add your first user to get started.</p>
                  <Button onClick={() => setShowUserDialog(true)}><Plus className="h-4 w-4 mr-2" />Add User</Button>
                </div>
              ) : (
                <div className="border rounded-lg">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>User</TableHead>
                        <TableHead>Role</TableHead>
                        <TableHead>Department</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {usersPagination.rows.map(user => (
                          <TableRow key={user.id}>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                <Avatar className="h-8 w-8">
                                  <AvatarFallback>{user.fullName.split(' ').map(n => n[0]).join('').slice(0, 2)}</AvatarFallback>
                                </Avatar>
                                <div>
                                  {/* Only doctors carry the title — a coordinator or
                                      admin must not become "Dr.". drName() is
                                      idempotent, so a name already stored as
                                      "Dr. Aanya" doesn't become "Dr. Dr. Aanya". */}
                                  <p className="font-medium">{user.role === 'doctor' ? drName(user.fullName) : user.fullName}</p>
                                  <p className="text-xs text-gray-500">{user.email}</p>
                                </div>
                              </div>
                            </TableCell>
                            <TableCell><Badge variant="outline">{ROLE_LABELS[user.role] || user.role}</Badge></TableCell>
                            <TableCell>{user.department?.name || '-'}</TableCell>
                            <TableCell>
                              <Badge variant={user.isActive ? 'default' : 'secondary'}>
                                {user.isActive ? 'active' : 'inactive'}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <div className="flex gap-1">
                                <Button variant="ghost" size="sm" onClick={() => { setEditingUser(user); setShowUserDialog(true) }}>
                                  <Edit className="h-4 w-4" />
                                </Button>
                                <Button variant="ghost" size="sm" onClick={() => handleToggleUserStatus(user)}>
                                  {user.isActive ? <XCircle className="h-4 w-4 text-red-500" /> : <CheckCircle className="h-4 w-4 text-green-500" />}
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        ))}
                    </TableBody>
                  </Table>
                  <Pagination page={usersPagination.page} totalPages={usersPagination.totalPages} onPageChange={usersPagination.setPage} />
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* TV Boards Tab */}
        <TabsContent value="displayBoards" className="space-y-4">
          <Suspense fallback={null}>
            <DisplayBoardsModule />
          </Suspense>
        </TabsContent>

        {/* Modules Tab */}
        <TabsContent value="modules" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Module Configuration</CardTitle>
              <CardDescription>Enable or disable system modules</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {ALL_MODULES.map(({ key, label, description }) => {
                  const enabled = isModuleOn(key, modules)
                  return (
                    <div key={key} className="flex items-center justify-between p-4 border rounded-lg">
                      <div className="flex items-center gap-4">
                        <div className={`h-10 w-10 rounded-lg flex items-center justify-center ${enabled ? 'bg-primary/20 text-primary' : 'bg-gray-100 text-gray-400'}`}>
                          <Package className="h-5 w-5" />
                        </div>
                        <div>
                          <p className="font-medium">{label}</p>
                          <p className="text-sm text-gray-500">{description}</p>
                        </div>
                      </div>
                      <Switch checked={enabled} onCheckedChange={() => toggleModule(key)} />
                    </div>
                  )
                })}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* Rooms Tab — Floors/Rooms, doctor linking, Doctor Sitting Type, schedules, overrides */}
        <TabsContent value="rooms" className="space-y-4">
          <RoomsManager />
        </TabsContent>

        {/* Integrations Tab — 4-card launcher; click a card to open its screen */}
        <TabsContent value="integrations" className="space-y-4">
          <IntegrationsHub
            settings={organization?.settings || {}}
            modules={modules}
            onSaved={(newSettings) => setOrganization((o) => ({ ...o, settings: newSettings }))}
          />
        </TabsContent>

        {/* Notifications Tab */}
        <TabsContent value="notifications" className="space-y-4">
          <Card>
            {/* <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <MessageCircle className="h-5 w-5 text-green-600" />
                WhatsApp Notifications
              </CardTitle>
              <CardDescription>
                Configure how the system sends WhatsApp messages to patients and staff.
                Currently uses <strong>wa.me links</strong> (free). Set an API key below to enable
                fully automatic sending without any staff action.
              </CardDescription>
            </CardHeader> */}
            <CardContent className="space-y-5">

              {/* wa.me mode info */}
              {/* <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-800">
                <strong>Current mode: wa.me links</strong> — After each action a WhatsApp chat opens
                with the message pre-filled. Staff clicks Send. No cost, no API needed.
              </div> */}

              {/* Pharmacy team number */}
              {/* <div className="space-y-1.5">
                <Label className="text-sm font-medium">Pharmacy Team WhatsApp Number</Label>
                <Input
                  placeholder="e.g. 9876543210 (without +91)"
                  defaultValue={typeof window !== 'undefined' ? localStorage.getItem('wa_pharmacy_team') || '' : ''}
                  onChange={e => localStorage.setItem('wa_pharmacy_team', e.target.value)}
                />
                <p className="text-xs text-gray-500">
                  Used to notify pharmacy staff when a new prescription is created.
                  Also set <code>WHATSAPP_PHARMACY_TEAM_PHONE</code> in backend .env for server-side sending.
                </p>
              </div> */}

              {/* Post-consultation auto-prompt */}
              {/* <div className="flex items-center justify-between border rounded-lg p-3">
                <div>
                  <p className="text-sm font-medium">Post-consultation workflow prompt</p>
                  <p className="text-xs text-gray-500">Show WhatsApp & purchase options after every consultation is saved</p>
                </div>
                <Switch
                  defaultChecked={typeof window !== 'undefined' ? localStorage.getItem('wa_post_consultation') !== 'false' : true}
                  onCheckedChange={v => localStorage.setItem('wa_post_consultation', String(v))}
                />
              </div> */}

              {/* WhatsApp API section */}
              {/* <div className="space-y-3 pt-2 border-t">
                <div className="flex items-center gap-2">
                  <Bell className="h-4 w-4 text-orange-500" />
                  <p className="text-sm font-semibold">Upgrade to Automatic Sending (WhatsApp Business API)</p>
                </div>
                <p className="text-xs text-gray-500">
                  When an API key is set in the backend <code>.env</code> file, messages are sent
                  automatically without any staff action. Supported providers:
                </p>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  {[
                    { name: 'WATI', env: 'WHATSAPP_PROVIDER=wati', url: 'app.wati.io' },
                    { name: 'Twilio', env: 'WHATSAPP_PROVIDER=twilio', url: 'twilio.com' },
                    { name: 'Meta Cloud API', env: 'WHATSAPP_PROVIDER=meta', url: 'developers.facebook.com' },
                    { name: '360dialog', env: 'WHATSAPP_PROVIDER=360dialog', url: '360dialog.com' },
                  ].map(p => (
                    <div key={p.name} className="border rounded p-2 bg-gray-50">
                      <p className="font-semibold">{p.name}</p>
                      <p className="text-gray-400 font-mono">{p.env}</p>
                    </div>
                  ))}
                </div>
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                  <strong>How to activate:</strong> Add <code>WHATSAPP_API_KEY</code>, <code>WHATSAPP_API_URL</code>,
                  and <code>WHATSAPP_PROVIDER</code> to <code>backend/.env</code> then restart the server.
                  The system will automatically switch from wa.me links to direct API sending.
                </div>
              </div> */}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Backup Tab */}
        <TabsContent value="backup" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Database className="h-5 w-5" />Backup & Restore</CardTitle>
              <CardDescription>Manage database backups and data recovery</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Honest status: backups are handled by the managed database host,
                  not by this screen. The previous hard-coded "daily 2:00 AM / 245 MB"
                  rows implied an in-app backup system that does not exist. */}
              <div className="p-4 bg-amber-50 border border-amber-200 rounded-lg">
                <div className="flex items-center gap-2 mb-2">
                  <Database className="h-5 w-5 text-amber-600" />
                  <span className="font-medium text-amber-800">Backups are managed by the database host</span>
                </div>
                <p className="text-sm text-amber-700">
                  This hospital's data is stored in a managed PostgreSQL database. Backup schedule,
                  retention and restore are configured in the hosting provider's console — not from this
                  screen. In-app backup download and restore are not available yet. Please confirm the
                  provider's backup and recovery settings with your administrator.
                </p>
              </div>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  )
}
