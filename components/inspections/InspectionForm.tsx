'use client'

/**
 * @module components/inspections/InspectionForm
 * @description Formulario móvil-first de auditoría e inspección de supervisores (`/inspecciones/nueva` y `/inspecciones/editar/[id]`)
 *              para sucursales de Tacos Gavilan con estándar visual nativo SM TEG y soporte completo Dark Mode.
 * @businessRules
 * - Regla #1 (Correo del Supervisor): Los supervisores deben tener su Gmail corporativo conectado (`google_email_connected`)
 *   para que las notificaciones de hallazgos salgan desde su propio buzón (`preferredUserId`); `admin` está exento.
 * - Regla #2a (GPS al final en creación): Validación GPS obligatoria al alcanzar >= 95% de avance y dentro de `<= 100 m`
 *   de la sucursal seleccionada usando coordenadas de tienda y respaldo canónico (`lib/store-coordinates.ts`), sin bypass.
 * - Regla #2b (Edición por Admin): En modo edición (`initialData.id`), un `admin` no requiere validación GPS física.
 * - Regla #3 (Cierre automático): Inspecciones sin ítems fallados, sin parciales y sin comentarios inline se auto-aprueban;
 *   cualquier hallazgo o comentario abre flujo `action_required` hacia gerencia de sucursal.
 * - Regla #5 (`N/A` sin castigo): Pasa `allowNA={true}` a `DynamicQuestion` y calcula puntajes con `computeInspectionScores()`
 *   excluyendo `N/A` del denominador (semáforo unificado `87 / 70`, 8 secciones incluyendo `equipment_score`).
 * - Zona horaria estricta `America/Los_Angeles` (`getLABusinessDateISO`, `getLATimeHHMM`, `getLAShift`) con corte 6:00 AM.
 * @dataFlow
 * - `useDynamicChecklist('supervisor_inspection_v1')` + `GET /api/inspections/last-findings?storeId=X`
 *   -> captura bilingüe estable (`question_id`, `original_title`, `original_text`) + selfie (`uploadPhotos`)
 *   -> `POST` / `PUT /api/inspections/submit` (con `idempotency_key` y bloqueo síncrono `isSubmittingRef`).
 * @notes
 * - [2026-12-03] Rediseño integral Fase 2B: barra sticky limpia con navegación por las 8 secciones y filtros
 *   (`Todas | Pendientes | Fallas`), tarjeta colapsable de hallazgos previos, borrador aislado en `localStorage`
 *   sin TTL destructivo ni pérdida de `startTime`/`locationValidated`, corrección del crash `user.id.slice`,
 *   cero `window.alert`/`window.confirm` bloqueantes y cumplimiento estricto de `ui-design-native-teg.md`.
 * - [2026-12-03] Puente MilesIQ ↔ Inspecciones: tras crear inspección (`POST`), sincroniza `teg_supervisor_active_store`
 *   (vía `normalizeStoreName`), `teg_supervisor_active_store_date` (`getLABusinessDateISO`) y evento `teg:active-store-updated`,
 *   valida GPS contra pin DB + `CANONICAL_STORE_COORDINATES` (`min`), aplica guardia mismo-día LA al borrador y muestra
 *   estado claro de `sideEffects.mileage` (creado `+X.XX mi`, commute IRS, ya registrado o error no bloqueante).
 * - [2026-12-03] Fase B2B (Política Híbrida de Fotos 3 Capas + Auto-N/A Drive-Thru): integra `lib/inspection-photo-rotation.ts`
 *   (4 fijas + 4 sorpresa diarias deterministas + foto/comentario obligatorio en hallazgos), auto-N/A inteligente
 *   según `stores.has_drive_thru`, barra compacta de fotos requeridas hoy y manejo de errores servidor `REQUIRED_PHOTOS_MISSING`
 *   y `FINDING_COMMENT_REQUIRED`.
 * - [2026-12-03] Rediseño Móvil + Arranque Guiado en 3 Pasos (`setup -> audit -> finish`): header sticky `top-14 lg:top-0`
 *   ultra-compacto (~92px en recorrido, jamás tapado por el TopNav móvil), recorrido por defecto 1 sección a la vez con
 *   alternancia `Por sección` / `Ver todas`, selectores `text-base sm:text-sm` (cero auto-zoom iOS), `scroll-mt-40`,
 *   resumen de cierre con salto directo a faltantes y modal Gmail con `max-h-[90dvh] overflow-y-auto`.
 */

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Camera,
  Car,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ClipboardCheck,
  Clock,
  History,
  Layers,
  LayoutList,
  Loader2,
  MapPin,
  RefreshCw,
  Send,
  ShieldCheck,
  Shuffle,
  Store,
  Trash2,
  X,
} from 'lucide-react'
import { getSupabaseClient, formatStoreName } from '@/lib/supabase'
import { useDynamicChecklist } from '@/hooks/useDynamicChecklist'
import DynamicQuestion from '@/components/checklists/DynamicQuestion'
import { ImageViewer } from '@/components/checklists/ImageViewer'
import { useLanguage } from '@/lib/i18n'
import SurpriseLoader from '@/components/SurpriseLoader'
import { sortStoresAlphabetically } from '@/lib/store-display'
import { uploadPhotos } from '@/lib/uploadPhotos'
import {
  CANONICAL_STORE_COORDINATES,
  haversineDistanceMiles,
  normalizeStoreName,
} from '@/lib/store-coordinates'
import {
  computeInspectionScores,
  formatInspectionDate,
  getInspectionRoleCapabilities,
  getInspectionScoreStyles,
  getLABusinessDateISO,
  getLAShift,
  getLATimeHHMM,
  isAnswerNA,
  resolveInspectionAnswersForForm,
} from '@/lib/inspection-helpers'
import {
  ROTATING_PHOTO_COUNT_PER_VISIT,
  getEffectivePhotoRequirement,
  isDriveThruQuestionAutoNA,
  selectDailyRotatingPhotoQuestionIds,
  type EffectivePhotoRequirement,
} from '@/lib/inspection-photo-rotation'

export interface InspectionStoreOption {
  id: string | number
  name: string
  code?: string | null
  latitude?: number | null
  longitude?: number | null
  supervisor_id?: string | number | null
  has_drive_thru?: boolean | null
}

export interface InspectionFormProps {
  user: any
  initialData?: any
  stores: InspectionStoreOption[]
  initialStoreId?: number | string | null
}

interface GpsCoordsState {
  latitude: number
  longitude: number
  accuracy: number | null
  distanceMeters: number
}

interface LastFindingItem {
  section: string
  sectionKey: string | null
  label: string
  score: number | null
  severity: 'fail' | 'partial' | 'note'
  comment: string
  photos: string[]
}

interface LastFindingsResponse {
  hasPrevious: boolean
  storeId: number
  storeName: string
  lastInspection: {
    id: number
    inspectionDate: string
    daysSinceLastVisit: number | null
    shift: string | null
    overallScore: number | null
    supervisorId: number
    supervisorName: string
    observaciones: string | null
    correctionStatus: string
    correctionNotes: string | null
    correctionPhotosCount: number
    findingsCount: number
    failedItemsCount: number
    partialItemsCount: number
  } | null
  findings: LastFindingItem[]
}

type QuestionFilterMode = 'all' | 'pending' | 'failed'
type InspectionWizardStep = 'setup' | 'audit' | 'finish'
type AuditViewMode = 'section' | 'all'

const MAX_GPS_METERS = 100
const METERS_PER_MILE = 1609.344
const DRAFT_PREFIX = 'teg_inspection_draft_v2'

const GPS_GUIDANCE: Record<'es' | 'en', {
  iosSteps: string[]
  androidSteps: string[]
  unavailable: string
  distanceDetail: (dist: number, acc: number | null) => string
}> = {
  es: {
    iosSteps: [
      'En Safari: toca "aA" en la barra de direcciones -> Configuración del sitio web -> Ubicación -> Permitir y recarga.',
      'En Ajustes del iPhone: Privacidad y seguridad -> Localización -> Sitios web de Safari -> Al usar la app + Ubicación precisa.',
    ],
    androidSteps: [
      'En Chrome: toca el ícono de Candado o Ajustes junto a la dirección -> Permisos -> Ubicación -> Permitir.',
      'Recarga la página y vuelve a tocar Validar Ubicación. Tu borrador está guardado automáticamente.',
    ],
    unavailable: 'Tu dispositivo no pudo obtener señal GPS. Activa la ubicación del teléfono y acércate a una ventana o entrada.',
    distanceDetail: (dist, acc) =>
      `Distancia medida: ${Math.round(dist)} m (límite ${MAX_GPS_METERS} m${acc !== null ? ` · precisión ±${Math.round(acc)} m` : ''}).`,
  },
  en: {
    iosSteps: [
      'In Safari: tap "aA" in the address bar -> Website Settings -> Location -> Allow, then reload.',
      'In iPhone Settings: Privacy & Security -> Location Services -> Safari Websites -> While Using the App + Precise Location.',
    ],
    androidSteps: [
      'In Chrome: tap the Lock/Tune icon in the address bar -> Permissions -> Location -> Allow.',
      'Reload the page and tap Validate Location again. Your draft is saved automatically.',
    ],
    unavailable: 'Your device could not acquire GPS signal. Enable Location Services and step near an entrance or window.',
    distanceDetail: (dist, acc) =>
      `Measured distance: ${Math.round(dist)} m (limit ${MAX_GPS_METERS} m${acc !== null ? ` · accuracy ±${Math.round(acc)} m` : ''}).`,
  },
}

const GMAIL_INSPECTION_COPY: Record<'es' | 'en', {
  description: string
  accountLabel: string
  accountPlaceholder: string
  whyDesc: string
  draftSafeNote: string
}> = {
  es: {
    description:
      'Para enviar los hallazgos y comentarios de tu inspección al Gerente de sucursal, conecta tu correo corporativo de Tacos Gavilan.',
    accountLabel: 'Tu cuenta corporativa',
    accountPlaceholder: 'tunombre@tacosgavilan.com',
    whyDesc:
      'El Gerente recibirá las observaciones directamente desde TU correo corporativo @tacosgavilan.com (no Gmail personal).',
    draftSafeNote:
      'Tu avance queda guardado automáticamente y se restaurará exactamente donde lo dejaste al regresar.',
  },
  en: {
    description:
      'To send your inspection findings and comments to the Store Manager, connect your Tacos Gavilan corporate email.',
    accountLabel: 'Your corporate account',
    accountPlaceholder: 'yourname@tacosgavilan.com',
    whyDesc:
      'The Store Manager will receive observations directly from YOUR @tacosgavilan.com email (not personal Gmail).',
    draftSafeNote:
      'Your progress is saved automatically and will restore exactly where you left off upon return.',
  },
}

interface MileageSyncNoticeState {
  tone: 'success' | 'info' | 'warning'
  title: string
  detail: string
}

const MILES_SYNC_COPY: Record<'es' | 'en', {
  title: string
  fallback: string
  routeDetail: (origin: string, destination: string, miles: number | null) => string
}> = {
  es: {
    title: 'MilesIQ sincronizado automáticamente',
    fallback: 'Tu viaje entre sucursales quedó registrado en MilesIQ.',
    routeDetail: (origin, destination, miles) =>
      `${origin} → ${destination}${miles !== null ? ` · +${miles.toFixed(2)} mi` : ''}`,
  },
  en: {
    title: 'MilesIQ automatically synced',
    fallback: 'Your inter-store drive has been logged in MilesIQ.',
    routeDetail: (origin, destination, miles) =>
      `${origin} → ${destination}${miles !== null ? ` · +${miles.toFixed(2)} mi` : ''}`,
  },
}

function formatMileageSyncNotice(
  mileage: any,
  lang: 'es' | 'en',
  t: (key: string) => string
): MileageSyncNoticeState | null {
  if (!mileage || typeof mileage !== 'object') return null

  if (mileage.created === true) {
    const rawOrigin =
      mileage.origin_name ?? mileage.origin ?? mileage.originName ?? mileage.trip?.origin_name ?? ''
    const rawDest =
      mileage.destination_name ??
      mileage.destination ??
      mileage.destinationName ??
      mileage.trip?.destination_name ??
      ''
    const rawMiles =
      mileage.distance_miles ?? mileage.distanceMiles ?? mileage.trip?.distance_miles ?? null
    const parsedMiles =
      rawMiles !== null && rawMiles !== undefined && Number.isFinite(Number(rawMiles))
        ? Number(rawMiles)
        : null

    const cleanOrigin = rawOrigin ? formatStoreName(String(rawOrigin)) || String(rawOrigin) : ''
    const cleanDest = rawDest ? formatStoreName(String(rawDest)) || String(rawDest) : ''

    const detail =
      cleanOrigin && cleanDest
        ? MILES_SYNC_COPY[lang].routeDetail(cleanOrigin, cleanDest, parsedMiles)
        : parsedMiles !== null
          ? `+${parsedMiles.toFixed(2)} mi`
          : typeof mileage.message === 'string' && mileage.message.trim()
            ? mileage.message.trim()
            : MILES_SYNC_COPY[lang].fallback

    return {
      tone: 'success',
      title: MILES_SYNC_COPY[lang].title,
      detail,
    }
  }

  const reason = String(mileage.reason || '').trim().toLowerCase()
  if (reason === 'first_visit_commute') {
    return {
      tone: 'info',
      title: 'MilesIQ',
      detail: t('inspections.miles_sync_commute_notice'),
    }
  }
  if (reason === 'already_at_destination' || reason === 'recent_duplicate') {
    return {
      tone: 'info',
      title: 'MilesIQ',
      detail: t('inspections.miles_sync_already_notice'),
    }
  }
  if (reason === 'error') {
    return {
      tone: 'warning',
      title: 'MilesIQ',
      detail: t('inspections.miles_sync_error_notice'),
    }
  }
  return null
}

function buildAuthHeaders(includeJson = true): Record<string, string> {
  const headers: Record<string, string> = {}
  if (includeJson) headers['Content-Type'] = 'application/json'
  if (typeof window !== 'undefined') {
    const token = window.localStorage.getItem('teg_token')
    if (token) headers['Authorization'] = `Bearer ${token}`
  }
  return headers
}

const USED_IDEM_KEYS_STORAGE_KEY = 'teg_inspection_used_idem_keys_v1'

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `insp_${crypto.randomUUID()}`
  }
  return `insp_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`
}

function readUsedIdempotencyKeys(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(USED_IDEM_KEYS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string' && k.length > 0) : []
  } catch {
    return []
  }
}

function isIdempotencyKeyUsed(key?: string | null): boolean {
  if (!key || typeof key !== 'string') return false
  return readUsedIdempotencyKeys().includes(key.trim())
}

function markIdempotencyKeyUsed(key?: string | null): void {
  if (typeof window === 'undefined' || !key || typeof key !== 'string') return
  const clean = key.trim()
  if (!clean) return
  try {
    const existing = readUsedIdempotencyKeys().filter(k => k !== clean)
    existing.push(clean)
    // Keep last 40 keys to bound storage cleanly
    window.localStorage.setItem(USED_IDEM_KEYS_STORAGE_KEY, JSON.stringify(existing.slice(-40)))
  } catch {
    // non-fatal
  }
}

function resolveStoreCoordinatePins(store: InspectionStoreOption | undefined): Array<{ lat: number; lng: number }> {
  if (!store) return []
  const pins: Array<{ lat: number; lng: number }> = []

  const dbLat = store.latitude !== null && store.latitude !== undefined ? Number(store.latitude) : NaN
  const dbLng = store.longitude !== null && store.longitude !== undefined ? Number(store.longitude) : NaN
  if (Number.isFinite(dbLat) && Number.isFinite(dbLng) && !(dbLat === 0 && dbLng === 0)) {
    pins.push({ lat: dbLat, lng: dbLng })
  }

  const numericId = Number(store.id)
  const canonicalById = Number.isFinite(numericId)
    ? Object.values(CANONICAL_STORE_COORDINATES).find(loc => loc.id === numericId)
    : undefined
  const normalized = normalizeStoreName(store.name)
  const canonicalByName = CANONICAL_STORE_COORDINATES[normalized]
  const canonical = canonicalById || canonicalByName
  if (canonical && Number.isFinite(canonical.lat) && Number.isFinite(canonical.lng)) {
    pins.push({ lat: canonical.lat, lng: canonical.lng })
  }

  return pins
}

function isQuestionAnsweredAndValid(
  q: { id: string; type?: string; required_photo?: boolean },
  answers: Record<string, any>,
  questionPhotos: Record<string, string[]>,
  questionComments: Record<string, string>,
  effectiveReq?: EffectivePhotoRequirement,
  enforceThreeLayerPolicy = true
): { complete: boolean; missingAnswer: boolean; missingPhoto: boolean; missingComment: boolean } {
  const val = answers[q.id]
  const photoCount = Array.isArray(questionPhotos[q.id]) ? questionPhotos[q.id].length : 0

  if (q.type === 'photo') {
    const missingPhoto = photoCount === 0
    return { complete: !missingPhoto, missingAnswer: false, missingPhoto, missingComment: false }
  }

  let hasValue = false
  if (isAnswerNA(val)) {
    hasValue = true
  } else if (q.type === 'text') {
    hasValue = typeof val === 'string' && val.trim().length > 0
  } else if (q.type === 'number') {
    hasValue = val !== undefined && val !== null && String(val).trim() !== '' && Number.isFinite(Number(val))
  } else {
    hasValue = val !== undefined && val !== null && (typeof val !== 'string' || val.trim().length > 0)
  }

  const needsPhoto = enforceThreeLayerPolicy
    ? Boolean(effectiveReq?.required)
    : Boolean(q.required_photo) && !isAnswerNA(val)
  const missingPhoto = needsPhoto && photoCount === 0
  const needsComment = enforceThreeLayerPolicy && Boolean(effectiveReq?.commentRequiredOnFinding)
  const hasComment = typeof questionComments[q.id] === 'string' && questionComments[q.id].trim().length > 0
  const missingComment = needsComment && !hasComment
  const missingAnswer = !hasValue

  return {
    complete: !missingAnswer && !missingPhoto && !missingComment,
    missingAnswer,
    missingPhoto,
    missingComment,
  }
}

function isQuestionFinding(
  q: { id: string; type?: string },
  answers: Record<string, any>,
  questionComments: Record<string, string>
): boolean {
  const val = answers[q.id]
  const hasComment = Boolean(questionComments[q.id]?.trim())
  if (hasComment) return true
  if (isAnswerNA(val) || val === undefined || val === null || val === '') return false
  if (q.type === 'yes_no') return String(val).toUpperCase() === 'NO'
  const num = Number(val)
  if (Number.isFinite(num) && (q.type === 'compliance' || q.type === 'score_100')) {
    return num < 100
  }
  return false
}

export default function InspectionForm({
  user,
  initialData,
  stores,
  initialStoreId,
}: InspectionFormProps) {
  const router = useRouter()
  const { t, language } = useLanguage()
  const lang: 'es' | 'en' = language === 'en' ? 'en' : 'es'

  const mode: 'create' | 'edit' = initialData?.id ? 'edit' : 'create'
  const capabilities = useMemo(() => getInspectionRoleCapabilities(user), [user])
  const isAdminUser = capabilities.normalizedRole === 'admin'
  const isAdminEditExempt = mode === 'edit' && capabilities.canAdminEditWithoutGps

  // Sorted stores excluding Bodega (id = 99) unless editing an existing record on it
  const sortedStores = useMemo(() => {
    const filtered = (stores || []).filter(s => {
      const idNum = Number(s.id)
      if (idNum === 99 && String(initialData?.store_id || '') !== '99') return false
      return true
    })
    return sortStoresAlphabetically(filtered, (s: InspectionStoreOption) => s.name, { pinSpecialFirst: false })
  }, [stores, initialData?.store_id])

  // Dynamic template hook
  const {
    data: template,
    loading: checklistLoading,
    error: checklistError,
    refresh: refreshChecklist,
  } = useDynamicChecklist('supervisor_inspection_v1')

  const sections = useMemo(() => template?.sections || [], [template])
  const allQuestions = useMemo(() => sections.flatMap((s: any) => s.questions || []), [sections])

  // Core Form State (America/Los_Angeles strictly)
  const resolvedInitialStoreId = useMemo(() => {
    if (initialData?.store_id !== undefined && initialData?.store_id !== null && String(initialData.store_id) !== '') {
      return String(initialData.store_id)
    }
    if (initialStoreId !== undefined && initialStoreId !== null && String(initialStoreId) !== '') {
      return String(initialStoreId)
    }
    return ''
  }, [initialData?.store_id, initialStoreId])

  const [formData, setFormData] = useState(() => ({
    store_id: resolvedInitialStoreId,
    inspection_date: initialData?.inspection_date
      ? String(initialData.inspection_date).substring(0, 10)
      : getLABusinessDateISO(),
    inspection_time: initialData?.inspection_time
      ? String(initialData.inspection_time).slice(0, 5)
      : getLATimeHHMM(),
    shift: initialData?.shift || getLAShift(),
    observaciones: initialData?.observaciones || '',
  }))

  const [answers, setAnswers] = useState<Record<string, any>>({})
  const [questionComments, setQuestionComments] = useState<Record<string, string>>({})
  const [questionPhotos, setQuestionPhotos] = useState<Record<string, string[]>>({})
  const [startTime, setStartTime] = useState<string>(() =>
    initialData?.start_time ? String(initialData.start_time).slice(0, 5) : getLATimeHHMM()
  )
  const [inspectorPhoto, setInspectorPhoto] = useState<string | null>(initialData?.inspector_photo_url || null)
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() =>
    initialData?.idempotency_key || generateIdempotencyKey()
  )
  const idempotencyKeyRef = useRef<string>(idempotencyKey)
  idempotencyKeyRef.current = idempotencyKey

  // UI & Flow State
  const [loading, setLoading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploadingSelfie, setUploadingSelfie] = useState(false)
  const [selfieError, setSelfieError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [formSuccess, setFormSuccess] = useState<string | null>(null)
  const [mileageSyncNotice, setMileageSyncNotice] = useState<MileageSyncNoticeState | null>(null)
  const [highlightedMissingIds, setHighlightedMissingIds] = useState<Set<string>>(new Set())
  const [step, setStep] = useState<InspectionWizardStep>(() => (mode === 'edit' ? 'audit' : 'setup'))
  const [auditViewMode, setAuditViewMode] = useState<AuditViewMode>('section')
  const [filterMode, setFilterMode] = useState<QuestionFilterMode>('all')
  const [activeSectionId, setActiveSectionId] = useState<string>('')

  // GPS State
  const [locationValidated, setLocationValidated] = useState<boolean>(isAdminEditExempt)
  const [validatingLocation, setValidatingLocation] = useState(false)
  const [gpsCoords, setGpsCoords] = useState<GpsCoordsState | null>(null)
  const [gpsError, setGpsError] = useState<{ title: string; detail: string; steps?: string[] } | null>(null)

  // Gmail OAuth State (Regla #1 de Carlos)
  const [googleConnected, setGoogleConnected] = useState(true)
  const [isGmailModalOpen, setIsGmailModalOpen] = useState(false)

  // Draft State
  const [draftRestoredBanner, setDraftRestoredBanner] = useState(false)
  const [draftSavedLabelVisible, setDraftSavedLabelVisible] = useState(false)
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  const [confirmingExit, setConfirmingExit] = useState(false)

  // Last Findings Card State
  const [lastFindings, setLastFindings] = useState<LastFindingsResponse | null>(null)
  const [loadingLastFindings, setLoadingLastFindings] = useState(false)
  const [showLastFindings, setShowLastFindings] = useState(true)

  // Fullscreen Image Viewer (for selfie and last-findings photos)
  const [viewerOpen, setViewerOpen] = useState(false)
  const [viewerImages, setViewerImages] = useState<string[]>([])
  const [viewerIndex, setViewerIndex] = useState(0)

  // Refs for race-free lifecycle & persistence
  const isSubmittingRef = useRef(false)
  const allowNavigationRef = useRef(false)
  const restoringDraftRef = useRef(false)
  const initialHydratedIdRef = useRef<string | number | null>(null)
  const draftRestoredForEditRef = useRef(false)
  const draftLoadedRef = useRef(false)
  const prevStoreIdRef = useRef<string>(resolvedInitialStoreId)
  const autoNaAppliedIdsRef = useRef<Set<string>>(new Set())
  const selfieInputRef = useRef<HTMLInputElement>(null)
  const questionElementsRef = useRef<Record<string, HTMLDivElement | null>>({})
  const sectionElementsRef = useRef<Record<string, HTMLElement | null>>({})

  const currentDraftKey = useMemo(() => {
    const uid = user?.id ? String(user.id) : 'anon'
    const scope = mode === 'edit' ? String(initialData?.id ?? 'edit') : formData.store_id || 'new'
    return `${DRAFT_PREFIX}:${uid}:${mode}:${scope}`
  }, [user?.id, mode, initialData?.id, formData.store_id])

  // Keep activeSectionId pointing at a valid section whenever template sections load
  useEffect(() => {
    if (sections.length === 0) return
    setActiveSectionId(prev => (prev && sections.some((s: any) => s.id === prev) ? prev : sections[0].id))
  }, [sections])

  // Keep admin edit exemption synced if user loads late
  useEffect(() => {
    if (isAdminEditExempt) {
      setLocationValidated(true)
      setGpsError(null)
    }
  }, [isAdminEditExempt])

  // Sync initialStoreId if passed asynchronously before selection
  useEffect(() => {
    if (mode === 'create' && initialStoreId && !formData.store_id && !draftRestoredBanner) {
      const nextId = String(initialStoreId)
      prevStoreIdRef.current = nextId
      setFormData(prev => ({ ...prev, store_id: nextId }))
    }
  }, [initialStoreId, mode, formData.store_id, draftRestoredBanner])

  // Check Gmail connection (Regla #1: supervisors only; admin exempt)
  useEffect(() => {
    let active = true
    const checkGoogleAuth = async () => {
      if (!user?.id || isAdminUser) {
        if (active) setGoogleConnected(true)
        return
      }
      try {
        const supabase = await getSupabaseClient()
        const { data } = await supabase
          .from('users')
          .select('google_email_connected')
          .eq('id', user.id)
          .maybeSingle()
        if (active) setGoogleConnected(Boolean(data?.google_email_connected))
      } catch {
        // Keep optimistic true on transient lookup issues; server handles fallback
      }
    }
    checkGoogleAuth()

    // Clean OAuth callback query params while preserving storeId and other params
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href)
      if (url.searchParams.has('success') || url.searchParams.has('rt') || url.searchParams.has('ge')) {
        url.searchParams.delete('rt')
        url.searchParams.delete('ge')
        url.searchParams.delete('success')
        const cleanSearch = url.searchParams.toString()
        window.history.replaceState({}, '', cleanSearch ? `${url.pathname}?${cleanSearch}` : url.pathname)
      }
    }

    return () => {
      active = false
    }
  }, [user?.id, isAdminUser])

  // Hydrate initialData once when editing (100% bilingual via resolveInspectionAnswersForForm)
  useEffect(() => {
    if (mode !== 'edit' || !initialData?.id || sections.length === 0) return
    if (initialHydratedIdRef.current === initialData.id) return
    if (draftRestoredForEditRef.current) {
      initialHydratedIdRef.current = initialData.id
      return
    }

    const resolved = resolveInspectionAnswersForForm(initialData.answers, sections)
    setAnswers(resolved.answers)
    setQuestionComments(resolved.comments)
    setQuestionPhotos(resolved.photos)
    if (initialData.start_time) setStartTime(String(initialData.start_time).slice(0, 5))
    if (initialData.inspector_photo_url) setInspectorPhoto(initialData.inspector_photo_url)
    initialHydratedIdRef.current = initialData.id
  }, [mode, initialData, sections])

  // Restore isolated draft (never deletes on restore, never wipes startTime or locationValidated, no destructive 2h TTL)
  useEffect(() => {
    if (draftLoadedRef.current || typeof window === 'undefined') return
    if (!user?.id) return

    draftLoadedRef.current = true
    const uid = String(user.id)

    try {
      let rawDraft: string | null = null
      let matchedKey: string | null = null

      if (mode === 'edit' && initialData?.id) {
        const editKey = `${DRAFT_PREFIX}:${uid}:edit:${initialData.id}`
        rawDraft = window.localStorage.getItem(editKey)
        if (rawDraft) matchedKey = editKey
      } else {
        const preferredKey = `${DRAFT_PREFIX}:${uid}:create:${resolvedInitialStoreId || 'new'}`
        rawDraft = window.localStorage.getItem(preferredKey)
        if (rawDraft) {
          matchedKey = preferredKey
        } else if (!resolvedInitialStoreId) {
          // Find most recently updated create draft for this user
          const prefix = `${DRAFT_PREFIX}:${uid}:create:`
          let bestTime = 0
          for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i)
            if (!k || !k.startsWith(prefix)) continue
            const candidateRaw = window.localStorage.getItem(k)
            if (!candidateRaw) continue
            try {
              const parsed = JSON.parse(candidateRaw)
              const hasContent =
                Object.keys(parsed.answers || {}).length > 0 ||
                Boolean(parsed.inspectorPhoto) ||
                Boolean(parsed.formData?.observaciones?.trim())
              if (hasContent && (parsed._savedAt || 0) > bestTime) {
                bestTime = parsed._savedAt || 1
                rawDraft = candidateRaw
                matchedKey = k
              }
            } catch {
              // ignore corrupted entry
            }
          }
        }
      }

      if (rawDraft && matchedKey) {
        const draft = JSON.parse(rawDraft)
        const hasMeaningfulData =
          Object.keys(draft.answers || {}).length > 0 ||
          Boolean(draft.inspectorPhoto) ||
          Boolean(draft.formData?.observaciones?.trim())

        if (hasMeaningfulData) {
          const todayLA = getLABusinessDateISO()
          const draftBusinessDate =
            typeof draft.businessDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(draft.businessDate)
              ? draft.businessDate
              : typeof draft.formData?.inspection_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(draft.formData.inspection_date)
                ? draft.formData.inspection_date
                : null
          const isSameBusinessDay = draftBusinessDate === todayLA

          restoringDraftRef.current = true
          if (mode === 'edit') draftRestoredForEditRef.current = true
          if (draft.formData) {
            prevStoreIdRef.current = String(draft.formData.store_id || '')
            setFormData(prev => ({
              ...prev,
              ...draft.formData,
              store_id:
                mode === 'edit'
                  ? prev.store_id
                  : String(draft.formData.store_id ?? prev.store_id ?? ''),
              ...(mode === 'create' && !isSameBusinessDay
                ? {
                    inspection_date: todayLA,
                    inspection_time: getLATimeHHMM(),
                    shift: getLAShift(),
                  }
                : {}),
            }))
          }
          if (draft.answers && typeof draft.answers === 'object') {
            setAnswers(draft.answers)
            if (Object.keys(draft.answers).length > 0) {
              setStep('audit')
            }
          }
          if (draft.questionComments && typeof draft.questionComments === 'object') {
            setQuestionComments(draft.questionComments)
          }
          if (draft.questionPhotos && typeof draft.questionPhotos === 'object') {
            setQuestionPhotos(draft.questionPhotos)
          }
          if (draft.inspectorPhoto) setInspectorPhoto(draft.inspectorPhoto)

          if (mode === 'edit' || isSameBusinessDay) {
            if (draft.startTime) setStartTime(String(draft.startTime).slice(0, 5))
            if (mode === 'create') {
              const draftKey = typeof draft.idempotencyKey === 'string' ? draft.idempotencyKey.trim() : ''
              if (draftKey && !isIdempotencyKeyUsed(draftKey)) {
                setIdempotencyKey(draftKey)
              } else {
                setIdempotencyKey(generateIdempotencyKey())
              }
            }
            if (draft.gpsCoords && typeof draft.gpsCoords === 'object') {
              setGpsCoords(draft.gpsCoords)
            }
            if (draft.locationValidated || isAdminEditExempt) {
              setLocationValidated(true)
            }
          } else {
            // Next-day draft: drop stale GPS/startTime/idempotencyKey so MilesIQ chronology & GPS stay fresh
            setStartTime(getLATimeHHMM())
            setGpsCoords(null)
            setLocationValidated(isAdminEditExempt)
            setIdempotencyKey(generateIdempotencyKey())
          }

          setDraftRestoredBanner(true)
          // Release restore guard on next tick so future manual store changes still reset GPS
          setTimeout(() => {
            restoringDraftRef.current = false
          }, 0)
        }
      }
    } catch {
      // ignore storage errors
    }
  }, [user?.id, mode, initialData?.id, resolvedInitialStoreId, isAdminEditExempt])

  // Reset GPS & rotate idempotency_key ONLY when user manually changes store (never during draft restore or admin edit)
  useEffect(() => {
    if (restoringDraftRef.current) return
    if (prevStoreIdRef.current === formData.store_id) return
    const previousStoreId = prevStoreIdRef.current
    prevStoreIdRef.current = formData.store_id

    if (mode === 'create') {
      // Scrub previous store's orphan draft if it carried the same idempotency_key so switching stores
      // (e.g. Azusa -> Rialto) NEVER leaves a poisoned cross-store draft behind in localStorage.
      if (typeof window !== 'undefined' && previousStoreId) {
        try {
          const uid = user?.id ? String(user.id) : 'anon'
          const prevKey = `${DRAFT_PREFIX}:${uid}:create:${previousStoreId}`
          const prevRaw = window.localStorage.getItem(prevKey)
          if (prevRaw) {
            const parsed = JSON.parse(prevRaw)
            const sharedKey = parsed?.idempotencyKey && parsed.idempotencyKey === idempotencyKeyRef.current
            const hasRealContent =
              Object.keys(parsed?.answers || {}).length > 0 ||
              Object.keys(parsed?.questionPhotos || {}).some(k => Array.isArray(parsed.questionPhotos[k]) && parsed.questionPhotos[k].length > 0) ||
              Boolean(parsed?.inspectorPhoto) ||
              Boolean(parsed?.formData?.observaciones?.trim())
            if (sharedKey || !hasRealContent) {
              window.localStorage.removeItem(prevKey)
            }
          }
        } catch {
          // non-fatal
        }
      }
      setIdempotencyKey(generateIdempotencyKey())
    }

    if (!isAdminEditExempt) {
      setLocationValidated(false)
      setGpsCoords(null)
      setGpsError(null)
    }
  }, [formData.store_id, isAdminEditExempt, mode, user?.id])

  // iOS Safari bfcache guard: if page is restored from back/forward cache with a used idempotencyKey, rotate immediately
  useEffect(() => {
    if (typeof window === 'undefined' || mode !== 'create') return
    const handlePageShow = (e: PageTransitionEvent) => {
      if (e.persisted && isIdempotencyKeyUsed(idempotencyKeyRef.current)) {
        isSubmittingRef.current = false
        setLoading(false)
        setIdempotencyKey(generateIdempotencyKey())
      }
    }
    window.addEventListener('pageshow', handlePageShow)
    return () => window.removeEventListener('pageshow', handlePageShow)
  }, [mode])

  // Fetch "Hallazgos de la última visita" whenever store_id changes
  useEffect(() => {
    const storeIdNum = Number(formData.store_id)
    if (!formData.store_id || !Number.isFinite(storeIdNum) || storeIdNum <= 0) {
      setLastFindings(null)
      return
    }

    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 30_000)
    let active = true

    const loadLastFindings = async () => {
      setLoadingLastFindings(true)
      try {
        const res = await fetch(`/api/inspections/last-findings?storeId=${storeIdNum}`, {
          method: 'GET',
          credentials: 'include',
          headers: buildAuthHeaders(false),
          signal: controller.signal,
        })
        if (!res.ok) {
          if (active) setLastFindings(null)
          return
        }
        const data: LastFindingsResponse = await res.json()
        if (active) {
          setLastFindings(data)
          setShowLastFindings(Boolean(data?.findings && data.findings.length > 0))
        }
      } catch {
        if (active) setLastFindings(null)
      } finally {
        clearTimeout(timeoutId)
        if (active) setLoadingLastFindings(false)
      }
    }

    loadLastFindings()
    return () => {
      active = false
      clearTimeout(timeoutId)
      controller.abort()
    }
  }, [formData.store_id])

  const selectedStoreObj = useMemo(
    () => sortedStores.find(s => String(s.id) === String(formData.store_id)),
    [sortedStores, formData.store_id]
  )

  const hasDriveThru = useMemo<boolean | undefined>(() => {
    if (!selectedStoreObj) return undefined
    if (selectedStoreObj.has_drive_thru === false) return false
    if (selectedStoreObj.has_drive_thru === true) return true
    return undefined
  }, [selectedStoreObj])

  // Deterministic 4 surprise rotating photos per store + LA business date (create mode only; never force today's rotation on historical edits)
  const dailyRotatingIds = useMemo(() => {
    if (mode !== 'create') return new Set<number>()
    const storeIdNum = Number(formData.store_id)
    if (!formData.store_id || !Number.isFinite(storeIdNum) || storeIdNum <= 0 || allQuestions.length === 0) {
      return new Set<number>()
    }
    const activeQs = allQuestions.filter((q: any) => q.active !== false)
    return selectDailyRotatingPhotoQuestionIds(
      activeQs,
      storeIdNum,
      formData.inspection_date || getLABusinessDateISO(),
      { count: ROTATING_PHOTO_COUNT_PER_VISIT, hasDriveThru }
    )
  }, [mode, formData.store_id, formData.inspection_date, allQuestions, hasDriveThru])

  // Smart Auto-N/A for Drive-Thru questions when store has has_drive_thru === false (create mode only)
  useEffect(() => {
    if (mode !== 'create' || !formData.store_id || allQuestions.length === 0) return
    const driveThruQs = allQuestions.filter((q: any) => Boolean(q.applies_only_drivethru))
    if (driveThruQs.length === 0) return

    if (hasDriveThru === false) {
      setAnswers(prev => {
        let changed = false
        const next = { ...prev }
        for (const q of driveThruQs) {
          const cur = next[q.id]
          if (cur === undefined || cur === null || cur === '') {
            next[q.id] = 'NA'
            autoNaAppliedIdsRef.current.add(q.id)
            changed = true
          }
        }
        return changed ? next : prev
      })
    } else if (hasDriveThru === true && autoNaAppliedIdsRef.current.size > 0) {
      setAnswers(prev => {
        let changed = false
        const next = { ...prev }
        for (const q of driveThruQs) {
          if (autoNaAppliedIdsRef.current.has(q.id) && isAnswerNA(next[q.id])) {
            delete next[q.id]
            autoNaAppliedIdsRef.current.delete(q.id)
            changed = true
          }
        }
        return changed ? next : prev
      })
    }
  }, [mode, formData.store_id, hasDriveThru, allQuestions])

  // Effective 3-layer photo & finding-comment requirement per question
  const photoReqMap = useMemo(() => {
    const map = new Map<string, EffectivePhotoRequirement>()
    for (const q of allQuestions) {
      map.set(
        q.id,
        getEffectivePhotoRequirement(q, {
          rotatingIds: mode === 'create' ? dailyRotatingIds : new Set<number>(),
          answerValue: answers[q.id],
          hasDriveThru,
        })
      )
    }
    return map
  }, [allQuestions, mode, dailyRotatingIds, answers, hasDriveThru])

  // Compact photo progress summary for sticky bar (create mode with store selected)
  const photoSummary = useMemo(() => {
    let fixedTotal = 0
    let fixedDone = 0
    let surpriseTotal = 0
    let surpriseDone = 0
    let findingTotal = 0
    let findingDone = 0
    let firstMissingPhotoId: string | null = null

    for (const q of allQuestions) {
      const req = photoReqMap.get(q.id)
      if (!req?.required) continue
      const hasPhoto = Array.isArray(questionPhotos[q.id]) && questionPhotos[q.id].length > 0
      if (!hasPhoto && !firstMissingPhotoId) {
        firstMissingPhotoId = q.id
      }

      if (req.reason === 'always') {
        fixedTotal++
        if (hasPhoto) fixedDone++
      } else if (req.isSurpriseToday || req.reason === 'rotating') {
        surpriseTotal++
        if (hasPhoto) surpriseDone++
      } else if (req.reason === 'on_finding') {
        findingTotal++
        if (hasPhoto) findingDone++
      }
    }

    const totalRequired = fixedTotal + surpriseTotal + findingTotal
    const totalDone = fixedDone + surpriseDone + findingDone

    return {
      fixedTotal,
      fixedDone,
      surpriseTotal,
      surpriseDone,
      findingTotal,
      findingDone,
      totalRequired,
      totalDone,
      firstMissingPhotoId,
    }
  }, [allQuestions, photoReqMap, questionPhotos])

  // Compute unified scores & progress (single source of truth!)
  const scores = useMemo(
    () => computeInspectionScores(sections, answers, questionComments),
    [sections, answers, questionComments]
  )

  const enforceThreeLayerPolicy = mode === 'create'

  const validationMap = useMemo(() => {
    const map = new Map<
      string,
      { complete: boolean; missingAnswer: boolean; missingPhoto: boolean; missingComment: boolean }
    >()
    for (const q of allQuestions) {
      map.set(
        q.id,
        isQuestionAnsweredAndValid(
          q,
          answers,
          questionPhotos,
          questionComments,
          photoReqMap.get(q.id),
          enforceThreeLayerPolicy
        )
      )
    }
    return map
  }, [allQuestions, answers, questionPhotos, questionComments, photoReqMap, enforceThreeLayerPolicy])

  const missingQuestions = useMemo(
    () => allQuestions.filter((q: any) => !validationMap.get(q.id)?.complete),
    [allQuestions, validationMap]
  )

  const completionStatus = useMemo(() => {
    const total = allQuestions.length
    if (total === 0) return { answered: 0, total: 0, percent: 0 }
    const answered = total - missingQuestions.length
    return {
      answered,
      total,
      percent: Math.round((answered / total) * 100),
    }
  }, [allQuestions.length, missingQuestions.length])

  const scoreStyles = useMemo(() => getInspectionScoreStyles(scores.overallScore), [scores.overallScore])

  // Continuous isolated auto-save (debounced 1.2s + immediate on beforeunload)
  const saveDraftRef = useRef<() => void>(() => {})
  saveDraftRef.current = () => {
    if (typeof window === 'undefined' || isSubmittingRef.current) return
    try {
      const hasData =
        Object.keys(answers).length > 0 ||
        Object.keys(questionComments).some(k => Boolean(questionComments[k]?.trim())) ||
        Object.keys(questionPhotos).some(k => Array.isArray(questionPhotos[k]) && questionPhotos[k].length > 0) ||
        Boolean(inspectorPhoto) ||
        Boolean(formData.observaciones?.trim())
      if (!hasData) return

      const payload = {
        formData,
        answers,
        questionComments,
        questionPhotos,
        startTime,
        inspectorPhoto,
        locationValidated,
        gpsCoords,
        idempotencyKey,
        businessDate: getLABusinessDateISO(),
        _savedAt: Date.now(),
      }
      window.localStorage.setItem(currentDraftKey, JSON.stringify(payload))
      // Clean generic ":new" slot once a store has been chosen in create mode
      if (mode === 'create' && formData.store_id) {
        const uid = user?.id ? String(user.id) : 'anon'
        const genericKey = `${DRAFT_PREFIX}:${uid}:create:new`
        if (genericKey !== currentDraftKey) {
          window.localStorage.removeItem(genericKey)
        }
      }
      setDraftSavedLabelVisible(true)
    } catch {
      // Storage quota exceeded — non-fatal
    }
  }

  useEffect(() => {
    if (restoringDraftRef.current) return
    const timer = setTimeout(() => {
      saveDraftRef.current()
    }, 1200)
    return () => clearTimeout(timer)
  }, [answers, questionComments, questionPhotos, formData, inspectorPhoto, locationValidated, gpsCoords, currentDraftKey])

  // Protect accidental page unload while preserving draft
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      saveDraftRef.current()
      if (completionStatus.answered > 0 && !isSubmittingRef.current && !allowNavigationRef.current) {
        e.preventDefault()
        e.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [completionStatus.answered])

  const clearCurrentDraft = useCallback(
    (submittedIdemKey?: string) => {
      if (typeof window === 'undefined') return
      try {
        window.localStorage.removeItem(currentDraftKey)
        const uid = user?.id ? String(user.id) : 'anon'
        if (mode === 'create') {
          window.localStorage.removeItem(`${DRAFT_PREFIX}:${uid}:create:new`)
          if (submittedIdemKey) {
            const prefix = `${DRAFT_PREFIX}:${uid}:create:`
            const keysToRemove: string[] = []
            for (let i = 0; i < window.localStorage.length; i++) {
              const k = window.localStorage.key(i)
              if (!k || !k.startsWith(prefix)) continue
              try {
                const raw = window.localStorage.getItem(k)
                if (!raw) continue
                const parsed = JSON.parse(raw)
                if (parsed?.idempotencyKey === submittedIdemKey) {
                  keysToRemove.push(k)
                }
              } catch {
                // ignore malformed entry
              }
            }
            for (const k of keysToRemove) {
              window.localStorage.removeItem(k)
            }
          }
        }
      } catch {
        // ignore
      }
    },
    [currentDraftKey, user?.id, mode]
  )

  const handleDiscardDraft = () => {
    clearCurrentDraft()
    autoNaAppliedIdsRef.current.clear()
    setDraftRestoredBanner(false)
    setConfirmingDiscard(false)
    setDraftSavedLabelVisible(false)
    if (mode === 'edit' && initialData) {
      const resolved = resolveInspectionAnswersForForm(initialData.answers, sections)
      setAnswers(resolved.answers)
      setQuestionComments(resolved.comments)
      setQuestionPhotos(resolved.photos)
      setInspectorPhoto(initialData.inspector_photo_url || null)
      setFormData(prev => ({
        ...prev,
        observaciones: initialData.observaciones || '',
      }))
    } else {
      setAnswers({})
      setQuestionComments({})
      setQuestionPhotos({})
      setInspectorPhoto(null)
      setLocationValidated(false)
      setGpsCoords(null)
      setGpsError(null)
      setStartTime(getLATimeHHMM())
      setIdempotencyKey(generateIdempotencyKey())
      setStep('setup')
      setFilterMode('all')
      setAuditViewMode('section')
      setFormData({
        store_id: resolvedInitialStoreId,
        inspection_date: getLABusinessDateISO(),
        inspection_time: getLATimeHHMM(),
        shift: getLAShift(),
        observaciones: '',
      })
    }
  }

  // OAuth redirect preserving exact pathname + search (NEVER hardcodes /inspecciones/nueva!)
  const saveDraftAndRedirect = () => {
    saveDraftRef.current()
    allowNavigationRef.current = true
    const returnPath =
      typeof window !== 'undefined'
        ? `${window.location.pathname}${window.location.search}`
        : '/inspecciones/nueva'
    window.location.href = `/api/auth/google/start?returnUrl=${encodeURIComponent(returnPath)}&userId=${encodeURIComponent(String(user?.id || ''))}`
  }

  const handleBackClick = () => {
    if (completionStatus.answered > 0 && !isSubmittingRef.current) {
      setConfirmingExit(true)
    } else {
      router.push('/inspecciones')
    }
  }

  const confirmExitNow = () => {
    saveDraftRef.current()
    allowNavigationRef.current = true
    setConfirmingExit(false)
    router.push('/inspecciones')
  }

  // Selfie Upload (single WebP compression via lib/uploadPhotos.ts, real error propagation, resets input value)
  const handleInspectorPhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files || e.target.files.length === 0) return
    const file = e.target.files[0]

    setSelfieError(null)
    setFormError(null)
    setUploadingSelfie(true)

    try {
      const urls = await uploadPhotos([file], 'checklist-photos', 'inspector-evidence')
      if (urls.length === 0) {
        setSelfieError(t('inspections.form.dynamic.upload_error'))
      } else {
        setInspectorPhoto(urls[0])
      }
    } catch (err: any) {
      setSelfieError(err?.message || t('inspections.form.dynamic.upload_error'))
    } finally {
      setUploadingSelfie(false)
      if (selfieInputRef.current) selfieInputRef.current.value = ''
    }
  }

  // Answer / Comment / Photo handlers clearing missing highlight automatically
  const handleAnswer = (questionId: string, val: any) => {
    autoNaAppliedIdsRef.current.delete(questionId)
    setAnswers(prev => ({ ...prev, [questionId]: val }))
    setFormError(null)
    if (highlightedMissingIds.has(questionId)) {
      setHighlightedMissingIds(prev => {
        const next = new Set(prev)
        next.delete(questionId)
        return next
      })
    }
  }

  const handleCommentChange = (questionId: string, val: string) => {
    setQuestionComments(prev => ({ ...prev, [questionId]: val }))
    if (val.trim().length > 0 && highlightedMissingIds.has(questionId)) {
      setHighlightedMissingIds(prev => {
        const next = new Set(prev)
        next.delete(questionId)
        return next
      })
    }
  }

  const handlePhotosChange = (questionId: string, urls: string[]) => {
    setQuestionPhotos(prev => ({ ...prev, [questionId]: urls }))
    if (urls.length > 0 && highlightedMissingIds.has(questionId)) {
      setHighlightedMissingIds(prev => {
        const next = new Set(prev)
        next.delete(questionId)
        return next
      })
    }
  }

  const goToStep = useCallback((nextStep: InspectionWizardStep) => {
    setStep(nextStep)
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
  }, [])

  const activeSectionIndex = useMemo(() => {
    if (sections.length === 0) return 0
    const idx = sections.findIndex((s: any) => s.id === activeSectionId)
    return idx >= 0 ? idx : 0
  }, [sections, activeSectionId])

  const scrollToQuestion = useCallback(
    (questionId: string) => {
      const ownerSection = sections.find((s: any) => (s.questions || []).some((q: any) => q.id === questionId))
      if (ownerSection) {
        setActiveSectionId(ownerSection.id)
      }
      setFilterMode('all')
      setStep('audit')
      setTimeout(() => {
        const el = questionElementsRef.current[questionId]
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      }, 90)
    },
    [sections]
  )

  const scrollToSection = useCallback(
    (sectionId: string) => {
      setActiveSectionId(sectionId)
      setFilterMode('all')
      setStep('audit')
      if (auditViewMode === 'section') {
        if (typeof window !== 'undefined') {
          window.scrollTo({ top: 0, behavior: 'smooth' })
        }
      } else {
        setTimeout(() => {
          const el = sectionElementsRef.current[sectionId]
          if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' })
          }
        }, 60)
      }
    },
    [auditViewMode]
  )

  const jumpToNextPending = () => {
    const firstMissing = missingQuestions[0]
    if (!firstMissing) return
    setHighlightedMissingIds(new Set([firstMissing.id]))
    scrollToQuestion(firstMissing.id)
  }

  // GPS Validation (Regla #2a: mandatory <= 100m at >= 95% completion, NO bypass!)
  const validateLocation = () => {
    setGpsError(null)
    setFormError(null)

    if (!formData.store_id) {
      setFormError(t('inspections.form.alerts.select_store'))
      return
    }

    const selectedStore = sortedStores.find(s => String(s.id) === String(formData.store_id))
    const pins = resolveStoreCoordinatePins(selectedStore)
    if (pins.length === 0) {
      setGpsError({
        title: t('inspections.form.alerts.location_error'),
        detail: t('inspections.no_store_coords'),
      })
      return
    }

    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGpsError({
        title: t('inspections.form.alerts.location_error'),
        detail: GPS_GUIDANCE[lang].unavailable,
      })
      return
    }

    setValidatingLocation(true)
    saveDraftRef.current()

    navigator.geolocation.getCurrentPosition(
      position => {
        const userLat = position.coords.latitude
        const userLon = position.coords.longitude
        const accuracy = Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : null
        let distanceMeters = Infinity
        for (const pin of pins) {
          const m = haversineDistanceMiles(userLat, userLon, pin.lat, pin.lng) * METERS_PER_MILE
          if (m < distanceMeters) distanceMeters = m
        }

        setValidatingLocation(false)

        if (distanceMeters <= MAX_GPS_METERS) {
          setGpsCoords({
            latitude: userLat,
            longitude: userLon,
            accuracy,
            distanceMeters: Math.round(distanceMeters),
          })
          setLocationValidated(true)
          setGpsError(null)
        } else {
          setLocationValidated(false)
          setGpsCoords(null)
          setGpsError({
            title: t('inspections.form.alerts.location_far'),
            detail: `${GPS_GUIDANCE[lang].distanceDetail(distanceMeters, accuracy)} ${t('inspections.form.gps.required_hint')}`,
          })
        }
      },
      error => {
        setValidatingLocation(false)
        const isIOS =
          typeof navigator !== 'undefined' &&
          (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))

        if (error.code === 1) {
          setGpsError({
            title: t('inspections.form.alerts.location_error'),
            detail: t('inspections.form.gps.required_hint'),
            steps: isIOS ? GPS_GUIDANCE[lang].iosSteps : GPS_GUIDANCE[lang].androidSteps,
          })
        } else if (error.code === 2) {
          setGpsError({
            title: t('inspections.form.alerts.location_error'),
            detail: GPS_GUIDANCE[lang].unavailable,
          })
        } else if (error.code === 3) {
          setGpsError({
            title: t('inspections.form.alerts.gps_timeout'),
            detail: GPS_GUIDANCE[lang].unavailable,
          })
        } else {
          setGpsError({
            title: t('inspections.form.alerts.location_error'),
            detail: error.message || GPS_GUIDANCE[lang].unavailable,
          })
        }
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
    )
  }

  // Authoritative Submit via POST / PUT /api/inspections/submit
  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()

    // Regla #1: Supervisors must have corporate Gmail connected; Admins are exempt
    if (!isAdminUser && !googleConnected) {
      saveDraftRef.current()
      setIsGmailModalOpen(true)
      return
    }

    // Synchronous double-submit guard (fixes race condition)
    if (isSubmittingRef.current || loading) return

    setFormError(null)

    if (!user?.id) {
      setFormError(t('inspections.form.alerts.session_expired'))
      return
    }
    if (!formData.store_id) {
      setFormError(t('inspections.form.alerts.select_store'))
      goToStep('setup')
      return
    }
    if (!inspectorPhoto) {
      setFormError(t('inspections.form.evidence.missing'))
      goToStep('setup')
      return
    }

    // Unified single-source-of-truth validation (checks answer + 3-layer required photos + mandatory finding comments!)
    if (missingQuestions.length > 0) {
      const missingSet = new Set<string>(missingQuestions.map((q: any) => q.id))
      setHighlightedMissingIds(missingSet)

      const missingAnswerQs = missingQuestions.filter((q: any) => validationMap.get(q.id)?.missingAnswer)
      const missingPhotoQs = missingQuestions.filter(
        (q: any) => !validationMap.get(q.id)?.missingAnswer && validationMap.get(q.id)?.missingPhoto
      )
      const missingCommentQs = missingQuestions.filter(
        (q: any) =>
          !validationMap.get(q.id)?.missingAnswer &&
          !validationMap.get(q.id)?.missingPhoto &&
          validationMap.get(q.id)?.missingComment
      )

      if (missingAnswerQs.length > 0) {
        setFormError(t('inspections.form.alerts.missing_items').replace('{n}', String(missingQuestions.length)))
        scrollToQuestion(missingAnswerQs[0].id)
      } else if (missingPhotoQs.length > 0) {
        setFormError(t('inspections.errors.required_photos_missing').replace('{n}', String(missingPhotoQs.length)))
        scrollToQuestion(missingPhotoQs[0].id)
      } else if (missingCommentQs.length > 0) {
        setFormError(t('inspections.errors.finding_comment_required').replace('{n}', String(missingCommentQs.length)))
        scrollToQuestion(missingCommentQs[0].id)
      } else {
        setFormError(t('inspections.form.alerts.missing_items').replace('{n}', String(missingQuestions.length)))
        scrollToQuestion(missingQuestions[0].id)
      }
      return
    }

    // Reglas #2a / #2b: GPS mandatory unless Admin editing
    if (!isAdminEditExempt && (!locationValidated || !gpsCoords)) {
      setFormError(t('inspections.form.gps.required_hint'))
      goToStep('finish')
      return
    }

    isSubmittingRef.current = true
    setLoading(true)
    setUploadProgress(15)

    const progressInterval = setInterval(() => {
      setUploadProgress(prev => {
        if (prev >= 88) return prev
        return prev + (prev < 50 ? 10 : 3)
      })
    }, 450)

    let serverScrollTargetId: string | null = null
    let serverDirectErrorMsg: string | null = null

    try {
      // Build stable bilingual-proof JSONB answers payload
      const richAnswers: Record<string, any> = {}
      const textPhotos: Record<string, string[]> = {}

      sections.forEach((section: any) => {
        const canonicalSectionTitle = section.original_title || section.title
        const itemsObj: Record<string, any> = {}

        ;(section.questions || []).forEach((q: any, idx: number) => {
          const canonicalText = q.original_text || q.text
          const qPhotos = Array.isArray(questionPhotos[q.id]) ? questionPhotos[q.id] : []

          itemsObj[`i${idx}`] = {
            question_id: q.id,
            label: canonicalText,
            original_text: canonicalText,
            display_label: q.text,
            score: answers[q.id],
            comment: (questionComments[q.id] || '').trim(),
            photos: qPhotos,
          }

          if (qPhotos.length > 0) {
            textPhotos[canonicalText.toLowerCase().trim()] = qPhotos
            const displayNorm = String(q.text || '').toLowerCase().trim()
            if (displayNorm && displayNorm !== canonicalText.toLowerCase().trim()) {
              textPhotos[displayNorm] = qPhotos
            }
          }
        })

        richAnswers[canonicalSectionTitle] = {
          score: scores.sectionScores[section.title] ?? null,
          original_title: canonicalSectionTitle,
          title: section.title,
          items: itemsObj,
        }
      })

      richAnswers['__question_photos'] = questionPhotos
      richAnswers['__text_photos'] = textPhotos

      // Strict clean photos list (NEVER resurrects deleted photos on edit!)
      const cleanPhotos = Array.from(
        new Set(
          Object.values(questionPhotos)
            .flat()
            .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        )
      )

      let effectiveIdempotencyKey = idempotencyKey
      if (mode === 'create' && (!effectiveIdempotencyKey || isIdempotencyKeyUsed(effectiveIdempotencyKey))) {
        effectiveIdempotencyKey = generateIdempotencyKey()
        idempotencyKeyRef.current = effectiveIdempotencyKey
        setIdempotencyKey(effectiveIdempotencyKey)
      }

      const requestBody: Record<string, any> =
        mode === 'edit'
          ? {
              id: Number(initialData.id),
              store_id: Number(formData.store_id),
              inspector_photo_url: inspectorPhoto,
              answers: richAnswers,
              photos: cleanPhotos,
              observaciones: formData.observaciones.trim(),
              ...(gpsCoords ? { latitude: gpsCoords.latitude, longitude: gpsCoords.longitude } : {}),
            }
          : {
              store_id: Number(formData.store_id),
              inspector_photo_url: inspectorPhoto,
              latitude: gpsCoords?.latitude,
              longitude: gpsCoords?.longitude,
              answers: richAnswers,
              photos: cleanPhotos,
              observaciones: formData.observaciones.trim(),
              start_time: startTime || getLATimeHHMM(),
              idempotency_key: effectiveIdempotencyKey,
            }

      setUploadProgress(45)

      const res = await fetch('/api/inspections/submit', {
        method: mode === 'edit' ? 'PUT' : 'POST',
        credentials: 'include',
        headers: buildAuthHeaders(true),
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify(requestBody),
      })

      const data = await res.json().catch(() => ({}))
      clearInterval(progressInterval)

      if (!res.ok) {
        if (data?.code === 'GPS_OUT_OF_RANGE' || data?.code === 'GPS_REQUIRED') {
          setLocationValidated(false)
          setGpsCoords(null)
          setGpsError({
            title: t('inspections.form.alerts.location_far'),
            detail: data?.error || t('inspections.form.gps.required_hint'),
          })
        } else if (data?.code === 'REQUIRED_PHOTOS_MISSING') {
          const ids: string[] = Array.isArray(data?.missingPhotoQuestions)
            ? data.missingPhotoQuestions
                .map((item: any) => String(item?.questionId ?? item?.id ?? ''))
                .filter(Boolean)
            : []
          if (ids.length > 0) {
            setHighlightedMissingIds(new Set(ids))
            serverScrollTargetId = ids[0]
          }
          serverDirectErrorMsg =
            data?.error ||
            t('inspections.errors.required_photos_missing').replace('{n}', String(ids.length || 1))
        } else if (data?.code === 'FINDING_COMMENT_REQUIRED') {
          const ids: string[] = Array.isArray(data?.missingFindingComments)
            ? data.missingFindingComments
                .map((item: any) => String(item?.questionId ?? item?.id ?? ''))
                .filter(Boolean)
            : []
          if (ids.length > 0) {
            setHighlightedMissingIds(new Set(ids))
            serverScrollTargetId = ids[0]
          }
          serverDirectErrorMsg =
            data?.error ||
            t('inspections.errors.finding_comment_required').replace('{n}', String(ids.length || 1))
        }
        throw new Error(data?.error || t('inspections.form.alerts.error_saving'))
      }

      // Verificación estricta post-envío: JAMÁS limpiar borrador ni marcar éxito si el servidor no devolvió
      // un registro real perteneciente a la MISMA sucursal solicitada (defensa contra falsos positivos).
      const savedInspectionId = Number(data?.inspection?.id)
      const savedInspectionStoreId = Number(data?.inspection?.store_id)
      const expectedStoreId = Number(formData.store_id)
      if (!Number.isFinite(savedInspectionId) || savedInspectionId <= 0 || savedInspectionStoreId !== expectedStoreId) {
        if (mode === 'create') {
          const rotated = generateIdempotencyKey()
          idempotencyKeyRef.current = rotated
          setIdempotencyKey(rotated)
        }
        throw new Error(t('inspections.errors.store_mismatch_retry'))
      }

      setUploadProgress(100)
      if (mode === 'create') {
        markIdempotencyKeyUsed(effectiveIdempotencyKey)
        clearCurrentDraft(effectiveIdempotencyKey)
        const nextKey = generateIdempotencyKey()
        idempotencyKeyRef.current = nextKey
        setIdempotencyKey(nextKey)
      } else {
        clearCurrentDraft()
      }
      allowNavigationRef.current = true

      // Puente MilesIQ ↔ Inspecciones: al crear nueva inspección (NO edición), sincronizar tienda activa + notificar al tracker
      if (mode === 'create' && typeof window !== 'undefined') {
        try {
          const inspectedStore = sortedStores.find(s => String(s.id) === String(formData.store_id))
          const rawStoreName = inspectedStore?.name || data?.inspection?.store_name || ''
          const canonicalStore = rawStoreName ? normalizeStoreName(String(rawStoreName)) : ''
          if (canonicalStore) {
            const today = getLABusinessDateISO()
            window.localStorage.setItem('teg_supervisor_active_store', canonicalStore)
            window.localStorage.setItem('teg_supervisor_active_store_date', today)
            window.dispatchEvent(
              new CustomEvent('teg:active-store-updated', {
                detail: { store: canonicalStore, date: today },
              })
            )
          }
        } catch {
          // localStorage unavailable — non-fatal
        }
      }

      const syncedMileage =
        mode === 'create' ? formatMileageSyncNotice(data?.sideEffects?.mileage, lang, t) : null
      setMileageSyncNotice(syncedMileage)

      setFormSuccess(
        mode === 'edit'
          ? t('inspections.review.status_updated')
          : data?.autoApproved
            ? t('inspections.form.actions.auto_approve_hint')
            : t('inspections.form.alerts.saving')
      )

      if (syncedMileage) {
        await new Promise(resolve => setTimeout(resolve, 1400))
      }

      router.push('/inspecciones')
    } catch (err: any) {
      clearInterval(progressInterval)
      isSubmittingRef.current = false
      setLoading(false)
      setUploadProgress(0)
      const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      setFormError(
        isTimeout
          ? t('inspections.timeout_error')
          : serverDirectErrorMsg ||
              `${t('inspections.form.alerts.error_saving')}: ${err?.message || t('inspections.alerts.network_error')}`
      )
      if (serverScrollTargetId) {
        const targetId = serverScrollTargetId
        setTimeout(() => {
          scrollToQuestion(targetId)
        }, 80)
      }
    }
  }
  const selectedStoreLabel = selectedStoreObj ? formatStoreName(selectedStoreObj.name) : ''
  const safeTxId = String(idempotencyKey || user?.id || 'TX').slice(0, 12)
  const willAutoApprove =
    mode === 'create' && scores.findingsCount === 0 && scores.inlineCommentsCount === 0

  // Blocking Saving Overlay (SM TEG clean light + dark:*)
  if (loading) {
    return (
      <div className="fixed inset-0 z-[100] bg-white/95 dark:bg-slate-950/95 backdrop-blur-md flex flex-col items-center justify-center p-6">
        <div className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 shadow-lg text-center space-y-4">
          <SurpriseLoader
            size="sm"
            message={t('inspections.form.alerts.saving')}
            subMessage={formSuccess || t('inspections.form.alerts.syncing')}
            className="min-h-0 py-2"
          />

          <div className="space-y-1.5">
            <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
              <div
                className="h-full rounded-full bg-red-600 transition-[width] duration-300"
                style={{ width: `${Math.min(100, Math.max(0, Math.round(uploadProgress)))}%` }}
              />
            </div>
            <span className="inline-block text-xs font-bold text-red-600 dark:text-red-400 tabular-nums">
              {Math.round(uploadProgress)}%
            </span>
          </div>

          {mileageSyncNotice && (
            <div
              className={`rounded-xl px-3.5 py-2.5 text-left flex items-start gap-2.5 border ${
                mileageSyncNotice.tone === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800'
                  : mileageSyncNotice.tone === 'warning'
                    ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800'
                    : 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700'
              }`}
            >
              {mileageSyncNotice.tone === 'warning' ? (
                <AlertCircle size={16} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              ) : (
                <CheckCircle2
                  size={16}
                  className={`shrink-0 mt-0.5 ${
                    mileageSyncNotice.tone === 'success'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                />
              )}
              <div className="min-w-0">
                <p
                  className={`text-xs font-bold ${
                    mileageSyncNotice.tone === 'success'
                      ? 'text-emerald-800 dark:text-emerald-300'
                      : mileageSyncNotice.tone === 'warning'
                        ? 'text-amber-900 dark:text-amber-200'
                        : 'text-slate-800 dark:text-slate-200'
                  }`}
                >
                  {mileageSyncNotice.title}
                </p>
                <p
                  className={`text-xs leading-snug ${
                    mileageSyncNotice.tone === 'success'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : mileageSyncNotice.tone === 'warning'
                        ? 'text-amber-800 dark:text-amber-300'
                        : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  {mileageSyncNotice.detail}
                </p>
              </div>
            </div>
          )}

          <div className="h-2.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden border border-slate-200 dark:border-slate-700 w-full">
            <div
              className="h-full bg-red-600 transition-all duration-300"
              style={{ width: `${Math.min(100, Math.max(5, uploadProgress))}%` }}
            />
          </div>

          <p className="text-xs text-slate-400 dark:text-slate-500 font-mono">
            {t('inspections.transaction_id')}: {safeTxId}
          </p>
        </div>
      </div>
    )
  }

  // Initial Template Loading
  if (checklistLoading && sections.length === 0) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center p-6">
        <SurpriseLoader size="md" message={`${t('inspections.form.supervision_header')}...`} />
      </div>
    )
  }

  // Template Load Error State (never stuck on 0/0!)
  if (checklistError && sections.length === 0) {
    return (
      <div className="max-w-xl mx-auto px-4 py-12">
        <div className="bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900/60 rounded-2xl p-6 text-center space-y-4 shadow-2xs">
          <div className="w-12 h-12 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 dark:border-red-900 mx-auto flex items-center justify-center">
            <AlertCircle size={24} />
          </div>
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-slate-900 dark:text-white">
              {t('inspections.alerts.load_error')}
            </h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">{checklistError}</p>
          </div>
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => router.push('/inspecciones')}
              className="px-4 py-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-sm font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              {t('inspections.edit.error_back')}
            </button>
            <button
              type="button"
              onClick={refreshChecklist}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold cursor-pointer"
            >
              <RefreshCw size={15} />
              <span>{t('common.refresh')}</span>
            </button>
          </div>
        </div>
      </div>
    )
  }

  const renderInlineBanners = () => (
    <>
      {/* Inline Exit Confirmation Banner (ZERO window.confirm!) */}
      {confirmingExit && (
        <div className="bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm text-amber-900 dark:text-amber-200">
            <AlertCircle size={18} className="shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <p className="font-medium">{t('inspections.form.actions.back_confirm')}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmingExit(false)}
              className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={confirmExitNow}
              className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold cursor-pointer"
            >
              {t('inspections.edit.error_back')}
            </button>
          </div>
        </div>
      )}

      {/* Draft Restored Banner (with inline Discard confirmation — ZERO window.confirm!) */}
      {draftRestoredBanner && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 border-l-4 border-l-emerald-600 rounded-2xl p-3.5 sm:p-4 shadow-2xs space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs sm:text-sm font-medium text-slate-800 dark:text-slate-200">
              <CheckCircle2 size={16} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>{t('inspections.form.draft.restored_banner')}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {!confirmingDiscard ? (
                <>
                  <button
                    type="button"
                    onClick={() => setConfirmingDiscard(true)}
                    className="min-h-[38px] px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                  >
                    {t('inspections.form.draft.discard_btn')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setDraftRestoredBanner(false)}
                    aria-label={t('common.close')}
                    className="min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  >
                    <X size={16} />
                  </button>
                </>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-red-700 dark:text-red-300">
                    {t('inspections.form.draft.discard_confirm')}
                  </span>
                  <button
                    type="button"
                    onClick={() => setConfirmingDiscard(false)}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    onClick={handleDiscardDraft}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold cursor-pointer"
                  >
                    {t('planner.confirm_modal.confirm')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Inline Global Form Error Banner */}
      {formError && (
        <div className="bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 rounded-2xl p-3.5 sm:p-4 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 text-sm font-semibold text-red-800 dark:text-red-300 min-w-0">
            <AlertCircle size={18} className="shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
            <div className="space-y-1.5 min-w-0">
              <p className="break-words">{formError}</p>
              {missingQuestions.length > 0 && (
                <button
                  type="button"
                  onClick={jumpToNextPending}
                  className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-red-300 dark:border-red-700 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-100/60 cursor-pointer"
                >
                  <span>{t('inspections.form.nav.jump_next_pending')}</span>
                </button>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setFormError(null)}
            aria-label={t('common.close')}
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg text-red-500 hover:bg-red-100 dark:hover:bg-red-900/40 cursor-pointer shrink-0"
          >
            <X size={16} />
          </button>
        </div>
      )}
    </>
  )

  const sectionsToRender =
    filterMode !== 'all' || auditViewMode === 'all'
      ? sections.map((section: any, idx: number) => ({ section, idx }))
      : sections[activeSectionIndex]
        ? [{ section: sections[activeSectionIndex], idx: activeSectionIndex }]
        : []

  return (
    <div className="w-full min-h-[calc(100dvh-3.5rem)] bg-slate-50 dark:bg-slate-950 pb-24 lg:pb-10 font-sans">
      {/* ==================================================================== */}
      {/* PASO 1: SETUP ("Inicio de Visita") — Clean guided start (Mobile & PC) */}
      {/* ==================================================================== */}
      {step === 'setup' && (
        <>
          <header className="sticky top-14 lg:top-0 z-30 h-14 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 shadow-2xs">
            <div className="max-w-3xl mx-auto h-full px-3 sm:px-5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={handleBackClick}
                  aria-label={t('inspections.edit.error_back')}
                  className="min-w-[44px] min-h-[44px] shrink-0 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-center transition-colors cursor-pointer"
                >
                  <ArrowLeft size={18} />
                </button>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                      {t('inspections.wizard.step1_title')}
                    </h1>
                    <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-600 dark:text-slate-300 tabular-nums">
                      1/3
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {completionStatus.answered > 0 && formData.store_id && (
                  <button
                    type="button"
                    onClick={() => goToStep('audit')}
                    className="min-h-[36px] px-2.5 py-1 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-bold tabular-nums cursor-pointer"
                  >
                    {completionStatus.answered}/{completionStatus.total}
                  </button>
                )}
                <span className="inline-flex items-center px-2.5 py-1 rounded-xl text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700">
                  {formData.shift}
                </span>
              </div>
            </div>
          </header>

          <div className="max-w-3xl mx-auto px-3 sm:px-5 pt-4 space-y-4">
            {renderInlineBanners()}

            <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-400 px-0.5">
              {t('inspections.wizard.step1_subtitle')}
            </p>

            {/* CARD 1: Store, Shift & LA Business Date */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="p-2 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 shrink-0">
                    <ClipboardCheck size={18} />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                      {mode === 'edit' ? t('inspections.actions.edit') : t('inspections.form.supervision_header')}
                    </h2>
                    {draftSavedLabelVisible && (
                      <p className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                        {t('inspections.form.draft.saved_just_now')}
                      </p>
                    )}
                  </div>
                </div>

                {isAdminEditExempt && (
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 text-xs font-semibold">
                    <ShieldCheck size={14} className="shrink-0" />
                    <span>{t('inspections.form.gps.admin_edit_exempt')}</span>
                  </span>
                )}
              </div>

              <div className="space-y-3">
                {/* Store Selector (text-base sm:text-sm -> ZERO iOS Safari auto-zoom!) */}
                <div>
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 uppercase tracking-wide mb-1.5">
                    {t('inspections.form.fields.store')}
                  </label>
                  <select
                    value={formData.store_id}
                    onChange={e => {
                      setFormData(prev => ({ ...prev, store_id: e.target.value }))
                      setFormError(null)
                    }}
                    disabled={mode === 'edit'}
                    className="w-full min-h-[48px] px-3 py-2.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-semibold text-base sm:text-sm outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/20 disabled:opacity-60 cursor-pointer"
                  >
                    <option value="">{t('inspections.form.fields.select_placeholder')}</option>
                    {sortedStores.map(s => (
                      <option key={String(s.id)} value={String(s.id)}>
                        {formatStoreName(s.name)}
                      </option>
                    ))}
                  </select>

                  {formData.store_id && hasDriveThru !== undefined && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {hasDriveThru === false ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300">
                          <Car size={13} className="shrink-0 text-slate-500 dark:text-slate-400" />
                          <span>{t('inspections.photo_policy.auto_na_no_drivethru')}</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                          <Car size={13} className="shrink-0" />
                          <span>Drive-Thru</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {/* Shift & Date/Time */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 uppercase tracking-wide mb-1.5">
                      {t('inspections.form.fields.shift')}
                    </label>
                    <select
                      value={formData.shift}
                      onChange={e => setFormData(prev => ({ ...prev, shift: e.target.value }))}
                      disabled={mode === 'edit'}
                      className="w-full min-h-[46px] px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 font-semibold text-base sm:text-sm outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/20 disabled:opacity-60 cursor-pointer"
                    >
                      <option value="AM">{t('inspections.form.fields.morning')}</option>
                      <option value="PM">{t('inspections.form.fields.afternoon')}</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400 uppercase tracking-wide mb-1.5">
                      {t('inspections.form.fields.date')} · {t('inspections.form.fields.time')}
                    </label>
                    <div className="min-h-[46px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2 text-sm font-semibold text-slate-800 dark:text-slate-200 tabular-nums">
                      <span>{formatInspectionDate(formData.inspection_date, lang)}</span>
                      <span className="inline-flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
                        <Clock size={12} className="shrink-0" />
                        {startTime}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* CARD 2A: Today's 3-Layer Photo Policy Preview (once store is selected) */}
            {mode === 'create' && formData.store_id && photoSummary.totalRequired > 0 && (
              <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 px-4 py-3.5 shadow-2xs space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-bold text-slate-900 dark:text-white tabular-nums">
                    <Camera size={15} className="shrink-0 text-red-600 dark:text-red-400" />
                    <span>
                      {t('inspections.photo_policy.summary_bar')
                        .replace('{done}', String(photoSummary.totalDone))
                        .replace('{total}', String(photoSummary.totalRequired))}
                    </span>
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200 tabular-nums">
                    {photoSummary.fixedTotal} {t('inspections.photo_policy.fixed_short')}
                  </span>
                  {photoSummary.surpriseTotal > 0 && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 font-semibold text-blue-700 dark:text-blue-300 tabular-nums">
                      <Shuffle size={12} className="shrink-0" />
                      {photoSummary.surpriseTotal} {t('inspections.photo_policy.surprise_short')}
                    </span>
                  )}
                  {photoSummary.findingTotal > 0 && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 font-semibold text-amber-800 dark:text-amber-300 tabular-nums">
                      <AlertCircle size={12} className="shrink-0" />
                      {photoSummary.findingTotal} {t('inspections.photo_policy.finding_short')}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 font-semibold text-red-700 dark:text-red-300">
                    + Selfie
                  </span>
                </div>
              </section>
            )}

            {/* CARD 2B: Collapsible "Hallazgos de la última visita" */}
            {formData.store_id && (loadingLastFindings || lastFindings?.hasPrevious) && (
              <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 border-l-4 border-l-amber-500 shadow-2xs overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowLastFindings(prev => !prev)}
                  className="w-full min-h-[52px] px-4 sm:px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-400 border border-amber-200 dark:border-amber-800 shrink-0">
                      <History size={18} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                          {t('inspections.form.last_findings.title')}
                        </h3>
                        {lastFindings?.lastInspection && (
                          <span
                            className={`px-2 py-0.5 rounded-md border text-[11px] font-bold tabular-nums ${
                              getInspectionScoreStyles(lastFindings.lastInspection.overallScore).badgeClass
                            }`}
                          >
                            {lastFindings.lastInspection.overallScore !== null
                              ? `${lastFindings.lastInspection.overallScore}%`
                              : 'N/A'}
                          </span>
                        )}
                        {lastFindings?.findings && lastFindings.findings.length > 0 && (
                          <span className="px-2 py-0.5 rounded-md bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-[11px] font-semibold tabular-nums">
                            {t('inspections.form.nav.findings_count').replace('{n}', String(lastFindings.findings.length))}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        {loadingLastFindings
                          ? t('inspections.form.last_findings.loading')
                          : lastFindings?.lastInspection
                            ? t('inspections.form.last_findings.last_visit_meta')
                                .replace(
                                  '{date}',
                                  formatInspectionDate(lastFindings.lastInspection.inspectionDate, lang)
                                )
                                .replace(
                                  '{score}',
                                  String(lastFindings.lastInspection.overallScore ?? 'N/A')
                                )
                            : t('inspections.form.last_findings.subtitle')}
                      </p>
                    </div>
                  </div>

                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-slate-600 dark:text-slate-300 shrink-0">
                    <span className="hidden sm:inline">
                      {showLastFindings
                        ? t('inspections.form.last_findings.toggle_hide')
                        : t('inspections.form.last_findings.toggle_show')}
                    </span>
                    {showLastFindings ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                  </span>
                </button>

                {showLastFindings && !loadingLastFindings && lastFindings?.hasPrevious && (
                  <div className="px-4 sm:px-5 pb-4 pt-1 border-t border-slate-100 dark:border-slate-800 space-y-2.5">
                    {lastFindings.findings.length === 0 ? (
                      <div className="flex items-center gap-2 text-xs font-medium text-emerald-700 dark:text-emerald-300 py-2">
                        <CheckCircle2 size={15} className="shrink-0" />
                        <span>{t('inspections.form.last_findings.none')}</span>
                      </div>
                    ) : (
                      <div className="space-y-2 pt-2">
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          {t('inspections.form.last_findings.subtitle')}
                        </p>
                        {lastFindings.findings.map((finding, idx) => (
                          <div
                            key={`${finding.section}-${idx}`}
                            className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-3 space-y-1.5"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400 block">
                                  {finding.section}
                                </span>
                                <p className="text-xs sm:text-sm font-semibold text-slate-900 dark:text-white">
                                  {finding.label}
                                </p>
                              </div>
                              <span
                                className={`shrink-0 px-2 py-0.5 rounded-md text-[11px] font-bold border ${
                                  finding.severity === 'fail'
                                    ? 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800'
                                    : finding.severity === 'partial'
                                      ? 'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                                }`}
                              >
                                {finding.severity === 'fail'
                                  ? t('inspections.form.dynamic.does_not_comply')
                                  : finding.severity === 'partial'
                                    ? t('inspections.form.dynamic.partial')
                                    : `${finding.score ?? '—'}%`}
                              </span>
                            </div>
                            {finding.comment && (
                              <p className="text-xs text-slate-700 dark:text-slate-300 italic break-words">
                                &ldquo;{finding.comment}&rdquo;
                              </p>
                            )}
                            {finding.photos && finding.photos.length > 0 && (
                              <div className="flex items-center gap-2 pt-1 overflow-x-auto">
                                {finding.photos.map((url, pIdx) => (
                                  <button
                                    key={url}
                                    type="button"
                                    onClick={() => {
                                      setViewerImages(finding.photos)
                                      setViewerIndex(pIdx)
                                      setViewerOpen(true)
                                    }}
                                    aria-label={t('inspections.form.dynamic.preview_media')}
                                    className="shrink-0 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 hover:opacity-90 cursor-pointer"
                                  >
                                    <img
                                      src={url}
                                      alt={finding.label}
                                      className="w-12 h-12 object-cover"
                                      referrerPolicy="no-referrer"
                                    />
                                  </button>
                                ))}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {lastFindings.lastInspection?.observaciones && (
                      <div className="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800/50 rounded-xl p-2.5 border border-slate-200 dark:border-slate-700">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          {t('inspections.form.final_notes.title')}:{' '}
                        </span>
                        {lastFindings.lastInspection.observaciones}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* CARD 3: Inspector Arrival Selfie (clean centered mobile card with flex-wrap & w-9 h-9 delete) */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs">
              <div className="flex flex-col sm:flex-row items-center gap-4">
                <div className="shrink-0">
                  {inspectorPhoto ? (
                    <div className="relative pt-1 pr-1">
                      <button
                        type="button"
                        onClick={() => {
                          setViewerImages([inspectorPhoto])
                          setViewerIndex(0)
                          setViewerOpen(true)
                        }}
                        aria-label={t('inspections.form.dynamic.preview_media')}
                        className="block rounded-2xl overflow-hidden border-2 border-emerald-500 shadow-sm cursor-pointer"
                      >
                        <img
                          src={inspectorPhoto}
                          alt={t('inspections.form.evidence.title')}
                          className="w-28 h-28 sm:w-32 sm:h-32 object-cover"
                          referrerPolicy="no-referrer"
                        />
                      </button>
                      <button
                        type="button"
                        onClick={() => setInspectorPhoto(null)}
                        aria-label={t('inspections.form.dynamic.remove_media')}
                        className="absolute -top-1 -right-1 w-9 h-9 rounded-full bg-red-600 hover:bg-red-700 text-white flex items-center justify-center shadow-sm border-2 border-white dark:border-slate-900 cursor-pointer"
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  ) : (
                    <label
                      className={`cursor-pointer w-32 h-32 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-red-400 dark:hover:border-red-700 hover:bg-red-50/40 dark:hover:bg-red-950/20 flex flex-col items-center justify-center gap-2 transition-colors ${
                        uploadingSelfie ? 'opacity-60 pointer-events-none' : ''
                      }`}
                    >
                      {uploadingSelfie ? (
                        <>
                          <Loader2 size={24} className="text-red-600 animate-spin" />
                          <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                            {t('inspections.form.evidence.uploading')}
                          </span>
                        </>
                      ) : (
                        <>
                          <div className="w-11 h-11 rounded-xl bg-red-50 dark:bg-red-950/40 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900/60 flex items-center justify-center">
                            <Camera size={22} />
                          </div>
                          <span className="text-xs font-bold text-slate-800 dark:text-slate-200 text-center px-2">
                            {t('inspections.form.evidence.take_selfie')}
                          </span>
                        </>
                      )}
                      <input
                        ref={selfieInputRef}
                        type="file"
                        accept="image/*"
                        capture="user"
                        className="hidden"
                        onChange={handleInspectorPhotoUpload}
                        disabled={uploadingSelfie}
                      />
                    </label>
                  )}
                </div>

                <div className="flex-1 min-w-0 text-center sm:text-left space-y-1.5">
                  <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2">
                    <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                      {t('inspections.form.evidence.title')}
                    </h3>
                    {inspectorPhoto ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[11px] font-semibold">
                        <Check size={12} strokeWidth={3} /> OK
                      </span>
                    ) : (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 text-[11px] font-semibold">
                        {t('inspections.form.evidence.mandatory')}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                    {t('inspections.form.evidence.subtitle')}
                  </p>

                  {selfieError && (
                    <div className="mt-2 inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs font-semibold text-red-700 dark:text-red-300">
                      <AlertCircle size={14} className="shrink-0" />
                      <span>{selfieError}</span>
                    </div>
                  )}
                </div>
              </div>
            </section>

            {/* Primary CTA to launch Step 2 (NEVER dump 44 questions before clicking Start!) */}
            <div className="space-y-2 pt-1">
              <button
                type="button"
                disabled={!formData.store_id}
                onClick={() => {
                  if (!formData.store_id) {
                    setFormError(t('inspections.form.alerts.select_store'))
                    return
                  }
                  setFormError(null)
                  goToStep('audit')
                }}
                className="w-full min-h-[52px] px-5 py-3 rounded-2xl bg-red-600 hover:bg-red-700 disabled:bg-slate-200 dark:disabled:bg-slate-800 disabled:text-slate-500 dark:disabled:text-slate-400 disabled:cursor-not-allowed text-white font-bold text-sm sm:text-base flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
              >
                <span>
                  {t('inspections.wizard.start_btn')}
                  {sections.length > 0 ? ` (${sections.length})` : ''}
                </span>
                <ArrowRight size={18} />
              </button>

              {formData.store_id && !inspectorPhoto && (
                <p className="text-center text-xs text-amber-700 dark:text-amber-300 font-medium">
                  {t('inspections.form.evidence.mandatory')} · {t('inspections.form.evidence.take_selfie')}
                </p>
              )}
            </div>
          </div>
        </>
      )}

      {/* ==================================================================== */}
      {/* PASO 2: AUDIT ("Recorrido por Secciones") — Ultra-compact sticky bar */}
      {/* ==================================================================== */}
      {step === 'audit' && (
        <>
          <header className="sticky top-14 lg:top-0 z-30 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 shadow-2xs">
            <div className="max-w-4xl mx-auto px-2.5 sm:px-5 py-1.5 space-y-1.5">
              {/* Row 1 (~42px): Visit Info back | Store | Progress · Photos · Score (ALL visible on 360px!) */}
              <div className="flex items-center justify-between gap-1.5 min-h-[40px]">
                <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => goToStep('setup')}
                    aria-label={t('inspections.wizard.visit_info_btn')}
                    title={t('inspections.wizard.visit_info_btn')}
                    className="min-w-[40px] min-h-[40px] px-2 sm:px-2.5 shrink-0 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 inline-flex items-center justify-center gap-1.5 text-xs font-semibold transition-colors cursor-pointer"
                  >
                    <ArrowLeft size={16} className="shrink-0" />
                    <span className="hidden sm:inline">{t('inspections.wizard.visit_info_btn')}</span>
                  </button>

                  <div className="min-w-0">
                    <div className="flex items-center gap-1 text-xs sm:text-sm font-bold text-slate-900 dark:text-white truncate">
                      <Store size={13} className="shrink-0 text-red-600 dark:text-red-400" />
                      <span className="truncate">
                        {selectedStoreLabel || t('inspections.form.fields.select_placeholder')}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Live Compact KPI Pills — ALL visible on 360px! */}
                <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => goToStep('finish')}
                    title={t('inspections.wizard.go_to_finish')}
                    className="min-h-[34px] px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] sm:text-xs font-bold text-slate-700 dark:text-slate-200 tabular-nums cursor-pointer hover:bg-slate-200/70 dark:hover:bg-slate-700"
                  >
                    {completionStatus.answered}/{completionStatus.total}
                  </button>

                  {mode === 'create' && formData.store_id && photoSummary.totalRequired > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        if (photoSummary.firstMissingPhotoId) {
                          setHighlightedMissingIds(new Set([photoSummary.firstMissingPhotoId]))
                          scrollToQuestion(photoSummary.firstMissingPhotoId)
                        }
                      }}
                      title={t('inspections.photo_policy.summary_bar')
                        .replace('{done}', String(photoSummary.totalDone))
                        .replace('{total}', String(photoSummary.totalRequired))}
                      className={`min-h-[34px] inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] sm:text-xs font-bold tabular-nums cursor-pointer ${
                        photoSummary.totalDone >= photoSummary.totalRequired
                          ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                          : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100'
                      }`}
                    >
                      <Camera size={12} className="shrink-0 text-red-600 dark:text-red-400" />
                      <span>
                        {photoSummary.totalDone}/{photoSummary.totalRequired}
                      </span>
                    </button>
                  )}

                  <div
                    className={`min-h-[34px] inline-flex items-center px-2 sm:px-2.5 py-1 rounded-lg border font-bold text-xs sm:text-sm tabular-nums ${scoreStyles.badgeClass}`}
                    title={t('inspections.review.score')}
                  >
                    {scores.overallScore !== null ? `${scores.overallScore}%` : t('inspections.form.dynamic.na')}
                  </div>
                </div>
              </div>

              {/* Row 2 (~38px): Scrollable 8 Section Chips + Section/All Toggle + Findings Filter */}
              {sections.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <div className="flex items-center gap-1.5 overflow-x-auto flex-1 min-w-0 no-scrollbar">
                    {sections.map((sec: any, idx: number) => {
                      const secQs = sec.questions || []
                      const secDone = secQs.filter((q: any) => validationMap.get(q.id)?.complete).length
                      const secHasFindings = secQs.some((q: any) => isQuestionFinding(q, answers, questionComments))
                      const isComplete = secQs.length > 0 && secDone === secQs.length
                      const isSelected = filterMode === 'all' && activeSectionId === sec.id

                      return (
                        <button
                          key={sec.id}
                          type="button"
                          onClick={() => scrollToSection(sec.id)}
                          className={`shrink-0 min-h-[36px] inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-red-600 border-red-600 text-white shadow-2xs'
                              : isComplete
                                ? 'bg-emerald-50/80 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/60 text-emerald-800 dark:text-emerald-300'
                                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                          }`}
                        >
                          <span className="tabular-nums opacity-80">{idx + 1}.</span>
                          <span className="max-w-[96px] sm:max-w-[130px] truncate">{sec.title}</span>
                          <span className="tabular-nums text-[11px] opacity-85">
                            {secDone}/{secQs.length}
                          </span>
                          {secHasFindings ? (
                            <span
                              className={`w-2 h-2 rounded-full shrink-0 ${
                                isSelected ? 'bg-amber-300' : 'bg-amber-500'
                              }`}
                            />
                          ) : isComplete ? (
                            <Check
                              size={12}
                              strokeWidth={3}
                              className={`shrink-0 ${
                                isSelected ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'
                              }`}
                            />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>

                  {/* Compact Toggle (By Section / View All) + Findings Filter */}
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        setFilterMode('all')
                        setAuditViewMode(prev => (prev === 'section' ? 'all' : 'section'))
                      }}
                      title={
                        auditViewMode === 'section'
                          ? t('inspections.wizard.view_all_sections')
                          : t('inspections.wizard.section_mode')
                      }
                      className="min-h-[36px] inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {auditViewMode === 'section' ? (
                        <>
                          <LayoutList size={13} className="shrink-0 text-slate-500 dark:text-slate-400" />
                          <span className="hidden sm:inline">{t('inspections.wizard.view_all_sections')}</span>
                        </>
                      ) : (
                        <>
                          <Layers size={13} className="shrink-0 text-red-600 dark:text-red-400" />
                          <span className="hidden sm:inline">{t('inspections.wizard.section_mode')}</span>
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => setFilterMode(prev => (prev === 'failed' ? 'all' : 'failed'))}
                      title={t('inspections.form.nav.filter_failed')}
                      className={`min-h-[36px] inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-bold tabular-nums cursor-pointer transition-colors ${
                        filterMode === 'failed'
                          ? 'bg-amber-500 border-amber-500 text-white'
                          : scores.findingsCount > 0
                            ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300'
                            : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <AlertCircle size={13} className="shrink-0" />
                      <span>{scores.findingsCount}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Flush Slim Progress Bar */}
            <div className="h-[3px] w-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
              <div
                className={`h-full transition-all duration-300 ${
                  completionStatus.percent >= 95 ? 'bg-emerald-600' : 'bg-red-600'
                }`}
                style={{ width: `${completionStatus.percent}%` }}
              />
            </div>
          </header>

          {/* AUDIT BODY (1 active section by default, or all sections / filtered findings) */}
          <div className="max-w-4xl mx-auto px-2.5 sm:px-5 pt-3.5 space-y-4">
            {renderInlineBanners()}

            {filterMode !== 'all' && (
              <div className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs font-semibold text-amber-900 dark:text-amber-200">
                <span className="inline-flex items-center gap-1.5">
                  <AlertCircle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
                  <span>
                    {filterMode === 'failed'
                      ? `${t('inspections.form.nav.filter_failed')} (${scores.findingsCount})`
                      : `${t('inspections.form.nav.filter_pending')} (${missingQuestions.length})`}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setFilterMode('all')}
                  className="min-h-[32px] px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-200 text-xs font-bold cursor-pointer"
                >
                  {t('inspections.form.nav.filter_all')}
                </button>
              </div>
            )}

            <div className="space-y-4">
              {sectionsToRender.map(({ section, idx }) => {
                const secQuestions: any[] = section.questions || []
                const visibleQuestions = secQuestions.filter((q: any) => {
                  if (filterMode === 'pending') return !validationMap.get(q.id)?.complete
                  if (filterMode === 'failed') return isQuestionFinding(q, answers, questionComments)
                  return true
                })

                if (filterMode !== 'all' && visibleQuestions.length === 0) {
                  return null
                }

                const secScore = scores.sectionScores[section.title] ?? null
                const secScoreStyle = getInspectionScoreStyles(secScore)
                const secDoneCount = secQuestions.filter((q: any) => validationMap.get(q.id)?.complete).length

                return (
                  <section
                    key={section.id}
                    ref={el => {
                      sectionElementsRef.current[section.id] = el
                    }}
                    className="scroll-mt-40 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-hidden"
                  >
                    {/* Clean SM TEG Section Header */}
                    <div className="px-3.5 sm:px-5 py-3 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="shrink-0 w-7 h-7 sm:w-8 sm:h-8 rounded-xl bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900/60 flex items-center justify-center font-bold text-xs sm:text-sm tabular-nums">
                          {idx + 1}
                        </span>
                        <div className="min-w-0">
                          <h3 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white leading-snug">
                            {section.title}
                          </h3>
                          <p className="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                            {secDoneCount}/{secQuestions.length} · {idx + 1}/{sections.length}
                          </p>
                        </div>
                      </div>

                      <span
                        className={`shrink-0 px-2.5 py-1 rounded-lg border text-xs font-bold tabular-nums ${secScoreStyle.badgeClass}`}
                      >
                        {secScore !== null ? `${secScore}%` : t('inspections.form.dynamic.na')}
                      </span>
                    </div>

                    <div className="p-2.5 sm:p-4 space-y-3">
                      {visibleQuestions.map((question: any) => {
                        const originalIdx = secQuestions.findIndex((item: any) => item.id === question.id)
                        const isHighlightedMissing = highlightedMissingIds.has(question.id)
                        const vState = validationMap.get(question.id)
                        const effectiveReq = photoReqMap.get(question.id)
                        const effectiveRequiredPhoto = enforceThreeLayerPolicy
                          ? Boolean(effectiveReq?.required)
                          : Boolean(question.required_photo || effectiveReq?.reason === 'always')
                        const autoNA =
                          isDriveThruQuestionAutoNA(question, hasDriveThru) && isAnswerNA(answers[question.id])

                        return (
                          <div
                            key={question.id}
                            ref={el => {
                              questionElementsRef.current[question.id] = el
                            }}
                            className={`scroll-mt-40 rounded-2xl transition-all ${
                              isHighlightedMissing
                                ? 'ring-2 ring-red-500 ring-offset-2 ring-offset-white dark:ring-offset-slate-900 animate-pulse'
                                : ''
                            }`}
                          >
                            <DynamicQuestion
                              question={{ ...question, required_photo: effectiveRequiredPhoto }}
                              index={originalIdx >= 0 ? originalIdx : 0}
                              value={answers[question.id]}
                              photos={questionPhotos[question.id] || []}
                              onChange={val => handleAnswer(question.id, val)}
                              onPhotosChange={urls => handlePhotosChange(question.id, urls)}
                              comment={questionComments[question.id] || ''}
                              onCommentChange={val => handleCommentChange(question.id, val)}
                              allowNA={true}
                              photoReason={effectiveReq?.reason}
                              isSurprisePhoto={Boolean(effectiveReq?.isSurpriseToday)}
                              isAutoNA={autoNA}
                              commentRequired={enforceThreeLayerPolicy && Boolean(effectiveReq?.commentRequiredOnFinding)}
                            />
                            {isHighlightedMissing && vState && (
                              <div className="mt-1.5 px-3 py-1.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs font-semibold text-red-700 dark:text-red-300 flex items-center gap-1.5">
                                <AlertCircle size={13} className="shrink-0" />
                                <span>
                                  {vState.missingPhoto && !vState.missingAnswer
                                    ? t('inspections.form.dynamic.photo_required')
                                    : vState.missingComment && !vState.missingAnswer
                                      ? t('inspections.photo_policy.comment_required')
                                      : t('inspections.form.dynamic.no_answer')}
                                </span>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </section>
                )
              })}

              {filterMode !== 'all' &&
                sections.every((sec: any) => {
                  const secQs = sec.questions || []
                  return (
                    secQs.filter((q: any) =>
                      filterMode === 'pending'
                        ? !validationMap.get(q.id)?.complete
                        : isQuestionFinding(q, answers, questionComments)
                    ).length === 0
                  )
                }) && (
                  <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-8 text-center space-y-3">
                    <CheckCircle2 size={28} className="mx-auto text-emerald-600 dark:text-emerald-400" />
                    <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                      {filterMode === 'failed'
                        ? t('inspections.form.nav.all_clear')
                        : t('inspections.form.nav.answered_of')
                            .replace('{answered}', String(completionStatus.answered))
                            .replace('{total}', String(completionStatus.total))}
                    </p>
                    <button
                      type="button"
                      onClick={() => setFilterMode('all')}
                      className="min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      {t('inspections.form.nav.filter_all')}
                    </button>
                  </div>
                )}

              {/* Clean Section Footer Navigation Bar */}
              {filterMode === 'all' && sections.length > 0 && (
                auditViewMode === 'section' ? (
                  <div className="space-y-2.5 pt-1">
                    <div className="grid grid-cols-2 gap-2.5">
                      <button
                        type="button"
                        onClick={() => {
                          if (activeSectionIndex > 0) {
                            const prevSec = sections[activeSectionIndex - 1]
                            if (prevSec) scrollToSection(prevSec.id)
                          } else {
                            goToStep('setup')
                          }
                        }}
                        className="min-h-[48px] px-3 py-2.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <ChevronLeft size={16} className="shrink-0" />
                        <span className="truncate">
                          {activeSectionIndex > 0
                            ? t('inspections.wizard.prev_section')
                            : t('inspections.wizard.visit_info_btn')}
                        </span>
                      </button>

                      {activeSectionIndex < sections.length - 1 ? (
                        <button
                          type="button"
                          onClick={() => {
                            const nextSec = sections[activeSectionIndex + 1]
                            if (nextSec) scrollToSection(nextSec.id)
                          }}
                          className="min-h-[48px] px-3 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 shadow-sm cursor-pointer transition-colors"
                        >
                          <span className="truncate">
                            {t('inspections.wizard.next_section')} ({activeSectionIndex + 2}/{sections.length})
                          </span>
                          <ChevronRight size={16} className="shrink-0" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => goToStep('finish')}
                          className="min-h-[48px] px-3 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-1.5 shadow-sm cursor-pointer transition-colors"
                        >
                          <span className="truncate">{t('inspections.wizard.go_to_finish')}</span>
                          <ArrowRight size={16} className="shrink-0" />
                        </button>
                      )}
                    </div>

                    {activeSectionIndex < sections.length - 1 && (
                      <button
                        type="button"
                        onClick={() => goToStep('finish')}
                        className="w-full min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                      >
                        <MapPin size={14} className="text-red-600 dark:text-red-400 shrink-0" />
                        <span>
                          {t('inspections.wizard.go_to_finish')} ({completionStatus.percent}%)
                        </span>
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => goToStep('finish')}
                      className="w-full min-h-[52px] px-5 py-3 rounded-2xl bg-red-600 hover:bg-red-700 text-white font-bold text-sm sm:text-base flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
                    >
                      <span>{t('inspections.wizard.go_to_finish')}</span>
                      <ArrowRight size={18} />
                    </button>
                  </div>
                )
              )}
            </div>
          </div>
        </>
      )}

      {/* ==================================================================== */}
      {/* PASO 3: FINISH ("Cierre, GPS y Envío") — Summary + Notes + GPS + Send */}
      {/* ==================================================================== */}
      {step === 'finish' && (
        <>
          <header className="sticky top-14 lg:top-0 z-30 h-14 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200 dark:border-slate-800 shadow-2xs">
            <div className="max-w-3xl mx-auto h-full px-3 sm:px-5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <button
                  type="button"
                  onClick={() => goToStep('audit')}
                  aria-label={t('inspections.wizard.prev_section')}
                  className="min-w-[44px] min-h-[44px] shrink-0 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 flex items-center justify-center transition-colors cursor-pointer"
                >
                  <ArrowLeft size={18} />
                </button>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h1 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                      {t('inspections.wizard.finish_step_title')}
                    </h1>
                    <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[11px] font-bold text-slate-600 dark:text-slate-300 tabular-nums">
                      3/3
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <span className="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                  {completionStatus.answered}/{completionStatus.total}
                </span>
                <div
                  className={`px-2.5 py-1 rounded-lg border font-bold text-xs sm:text-sm tabular-nums ${scoreStyles.badgeClass}`}
                >
                  {scores.overallScore !== null ? `${scores.overallScore}%` : t('inspections.form.dynamic.na')}
                </div>
              </div>
            </div>
          </header>

          <form onSubmit={handleSubmit} className="max-w-3xl mx-auto px-3 sm:px-5 pt-4 space-y-4">
            {renderInlineBanners()}

            {/* SUMMARY CARD: Score + 8 Sections Grid + Photos + Selfie + Missing Items Jump List */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-sm sm:text-base font-bold text-slate-900 dark:text-white">
                    <Store size={15} className="shrink-0 text-red-600 dark:text-red-400" />
                    <span className="truncate">{selectedStoreLabel || t('inspections.form.fields.select_placeholder')}</span>
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums mt-0.5">
                    {formatInspectionDate(formData.inspection_date, lang)} · {formData.shift} ·{' '}
                    {t('inspections.form.nav.answered_of')
                      .replace('{answered}', String(completionStatus.answered))
                      .replace('{total}', String(completionStatus.total))}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => goToStep('setup')}
                  className="min-h-[38px] px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {t('inspections.wizard.visit_info_btn')}
                </button>
              </div>

              {/* Quick Status Pills */}
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-bold tabular-nums ${scoreStyles.badgeClass}`}>
                  {t('inspections.review.score')}:{' '}
                  {scores.overallScore !== null ? `${scores.overallScore}%` : t('inspections.form.dynamic.na')}
                </span>

                {scores.findingsCount > 0 ? (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 font-semibold tabular-nums">
                    <AlertCircle size={13} className="shrink-0" />
                    {t('inspections.form.nav.findings_count').replace('{n}', String(scores.findingsCount))}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 font-semibold">
                    <CheckCircle2 size={13} className="shrink-0" />
                    {t('inspections.form.nav.all_clear')}
                  </span>
                )}

                {mode === 'create' && photoSummary.totalRequired > 0 && (
                  <span
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border font-semibold tabular-nums ${
                      photoSummary.totalDone >= photoSummary.totalRequired
                        ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                        : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-700 dark:text-red-300'
                    }`}
                  >
                    <Camera size={13} className="shrink-0" />
                    {t('inspections.photo_policy.summary_bar')
                      .replace('{done}', String(photoSummary.totalDone))
                      .replace('{total}', String(photoSummary.totalRequired))}
                  </span>
                )}
              </div>

              {/* Missing Selfie Guard with direct 1-tap camera upload */}
              {!inspectorPhoto && (
                <div className="rounded-xl bg-red-50 dark:bg-red-950/35 border border-red-200 dark:border-red-800 p-3 flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-red-800 dark:text-red-300">
                    <Camera size={15} className="shrink-0" />
                    <span>{t('inspections.form.evidence.missing')}</span>
                  </div>
                  <label className="min-h-[40px] px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer">
                    {uploadingSelfie ? <Loader2 size={14} className="animate-spin" /> : <Camera size={14} />}
                    <span>{t('inspections.form.evidence.take_selfie')}</span>
                    <input
                      type="file"
                      accept="image/*"
                      capture="user"
                      className="hidden"
                      onChange={handleInspectorPhotoUpload}
                      disabled={uploadingSelfie}
                    />
                  </label>
                </div>
              )}

              {/* 8-Section Clickable Breakdown Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {sections.map((sec: any, idx: number) => {
                  const secQs = sec.questions || []
                  const secDone = secQs.filter((q: any) => validationMap.get(q.id)?.complete).length
                  const secScore = scores.sectionScores[sec.title] ?? null
                  const secStyle = getInspectionScoreStyles(secScore)
                  const isComplete = secQs.length > 0 && secDone === secQs.length
                  return (
                    <button
                      key={sec.id}
                      type="button"
                      onClick={() => scrollToSection(sec.id)}
                      className="text-left rounded-xl p-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 hover:border-red-300 dark:hover:border-red-700 transition-colors cursor-pointer space-y-1"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 tabular-nums">
                          {idx + 1}. {secDone}/{secQs.length}
                        </span>
                        <span
                          className={`px-1.5 py-0.5 rounded-md border text-[11px] font-bold tabular-nums ${secStyle.badgeClass}`}
                        >
                          {secScore !== null ? `${secScore}%` : t('inspections.form.dynamic.na')}
                        </span>
                      </div>
                      <p className="text-xs font-semibold text-slate-900 dark:text-white leading-snug line-clamp-2">
                        {sec.title}
                      </p>
                      {!isComplete && (
                        <span className="inline-block text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                          {secQs.length - secDone} {t('inspections.form.nav.filter_pending').toLowerCase()}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>

              {/* Clickable Missing Questions / Photos / Comments Jump List */}
              {missingQuestions.length > 0 && (
                <div className="rounded-xl bg-amber-50/70 dark:bg-amber-950/25 border border-amber-200 dark:border-amber-800 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                      <AlertCircle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>
                        {t('inspections.form.nav.filter_pending')} ({missingQuestions.length})
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={jumpToNextPending}
                      className="text-xs font-bold text-red-700 dark:text-red-400 hover:underline cursor-pointer"
                    >
                      {t('inspections.form.nav.jump_next_pending')}
                    </button>
                  </div>
                  <div className="max-h-52 overflow-y-auto space-y-1.5 pr-1">
                    {missingQuestions.map((q: any) => {
                      const vState = validationMap.get(q.id)
                      const ownerSec = sections.find((s: any) => (s.questions || []).some((item: any) => item.id === q.id))
                      const reasonLabel =
                        vState?.missingPhoto && !vState?.missingAnswer
                          ? t('inspections.form.dynamic.photo_required')
                          : vState?.missingComment && !vState?.missingAnswer
                            ? t('inspections.photo_policy.comment_required')
                            : t('inspections.form.dynamic.no_answer')
                      return (
                        <button
                          key={q.id}
                          type="button"
                          onClick={() => {
                            setHighlightedMissingIds(new Set([q.id]))
                            scrollToQuestion(q.id)
                          }}
                          className="w-full min-h-[44px] text-left px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-amber-200 dark:border-amber-800/70 hover:border-red-400 flex items-center justify-between gap-2 cursor-pointer transition-colors"
                        >
                          <div className="min-w-0">
                            {ownerSec && (
                              <span className="block text-[10px] font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400 truncate">
                                {ownerSec.title}
                              </span>
                            )}
                            <span className="block text-xs font-semibold text-slate-900 dark:text-white truncate">
                              {q.text}
                            </span>
                            <span className="block text-[11px] font-semibold text-red-600 dark:text-red-400">
                              {reasonLabel}
                            </span>
                          </div>
                          <ChevronRight size={15} className="shrink-0 text-slate-400" />
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </section>

            {/* FINAL OBSERVATIONS CARD (text-base sm:text-sm -> ZERO iOS auto-zoom!) */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-2.5">
              <label
                htmlFor="inspection-final-notes"
                className="block text-sm font-bold text-slate-900 dark:text-white"
              >
                {t('inspections.form.final_notes.title')}
              </label>
              <textarea
                id="inspection-final-notes"
                value={formData.observaciones}
                onChange={e => setFormData(prev => ({ ...prev, observaciones: e.target.value }))}
                rows={4}
                placeholder={t('inspections.form.final_notes.placeholder')}
                className="w-full p-3.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 text-base sm:text-sm font-medium outline-none focus:border-red-500 focus:ring-2 focus:ring-red-500/20 resize-y"
              />
            </section>

            {/* GPS VALIDATION & SUBMISSION PANEL (Regla #2a >= 95% <= 100m sin bypass; Regla #2b Admin exento; Regla #3) */}
            <section className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 sm:p-5 shadow-2xs space-y-3.5">
              {mode === 'create' && (
                <div
                  className={`rounded-xl px-3.5 py-2.5 border text-xs font-medium flex items-center gap-2 ${
                    willAutoApprove
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300'
                      : 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                  }`}
                >
                  {willAutoApprove ? (
                    <>
                      <CheckCircle2 size={15} className="shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span>{t('inspections.form.actions.auto_approve_hint')}</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle size={15} className="shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>
                        {t('inspections.form.nav.findings_count').replace('{n}', String(scores.findingsCount))} ·{' '}
                        {t('inspections.correction.status_action_required')}
                      </span>
                    </>
                  )}
                </div>
              )}

              {/* GPS Status Banner */}
              {isAdminEditExempt ? (
                <div className="rounded-xl px-3.5 py-2.5 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs font-semibold text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
                  <ShieldCheck size={16} className="shrink-0" />
                  <span>{t('inspections.form.gps.admin_edit_exempt')}</span>
                </div>
              ) : locationValidated && gpsCoords ? (
                <div className="rounded-xl px-3.5 py-2.5 bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs font-semibold text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <MapPin size={15} className="shrink-0" />
                    <span className="break-words">
                      {t('inspections.form.gps.verified_badge')} ({gpsCoords.distanceMeters} m
                      {gpsCoords.accuracy !== null ? ` · ±${Math.round(gpsCoords.accuracy)} m` : ''})
                    </span>
                  </div>
                  <Check size={15} strokeWidth={3} className="shrink-0" />
                </div>
              ) : (
                <div className="rounded-xl px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 flex items-center gap-2">
                  <MapPin size={15} className="shrink-0 text-red-600 dark:text-red-400" />
                  <span>{t('inspections.form.gps.required_hint')}</span>
                </div>
              )}

              {/* Inline GPS Error + Step-by-Step iOS/Android Instructions (ZERO window.alert!) */}
              {gpsError && (
                <div className="rounded-xl p-3.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 space-y-2 text-xs text-red-800 dark:text-red-200">
                  <div className="flex items-start justify-between gap-2">
                    <div className="font-bold flex items-center gap-1.5">
                      <AlertCircle size={15} className="shrink-0 text-red-600 dark:text-red-400" />
                      <span>{gpsError.title}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setGpsError(null)}
                      aria-label={t('common.close')}
                      className="min-w-[32px] min-h-[32px] flex items-center justify-center rounded-lg text-red-500 hover:text-red-700 cursor-pointer shrink-0"
                    >
                      <X size={14} />
                    </button>
                  </div>
                  <p>{gpsError.detail}</p>
                  {gpsError.steps && gpsError.steps.length > 0 && (
                    <ul className="list-disc pl-4 space-y-1 text-red-700 dark:text-red-300">
                      {gpsError.steps.map((stepTxt, i) => (
                        <li key={i}>{stepTxt}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Primary Action Row */}
              <div className="space-y-2.5 pt-1">
                <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums flex items-center justify-between">
                  <span>{t('inspections.form.actions.progress')}</span>
                  <span className="font-bold text-slate-900 dark:text-white">
                    {completionStatus.answered}/{completionStatus.total} ({completionStatus.percent}%)
                  </span>
                </div>

                {locationValidated || isAdminEditExempt ? (
                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full min-h-[52px] px-6 py-3 rounded-2xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-sm sm:text-base flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer"
                  >
                    {loading ? (
                      <Loader2 size={18} className="animate-spin" />
                    ) : (
                      <>
                        <Send size={16} />
                        <span>
                          {mode === 'edit'
                            ? t('inspections.form.actions.save_changes')
                            : t('inspections.form.actions.finish')}
                        </span>
                      </>
                    )}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={validateLocation}
                    disabled={validatingLocation || loading || completionStatus.percent < 95}
                    className={`w-full min-h-[52px] px-6 py-3 rounded-2xl font-bold text-sm sm:text-base flex items-center justify-center gap-2 transition-colors ${
                      completionStatus.percent >= 95
                        ? 'bg-red-600 hover:bg-red-700 text-white shadow-sm cursor-pointer'
                        : 'bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-400 border border-slate-300 dark:border-slate-700 cursor-not-allowed'
                    }`}
                  >
                    {validatingLocation ? (
                      <>
                        <Loader2 size={16} className="animate-spin" />
                        <span>{t('inspections.form.gps.checking')}</span>
                      </>
                    ) : completionStatus.percent < 95 ? (
                      <>
                        <MapPin size={16} />
                        <span>
                          {t('inspections.form.actions.complete_requirement')} ({completionStatus.percent}%)
                        </span>
                      </>
                    ) : (
                      <>
                        <MapPin size={16} />
                        <span>{t('inspections.form.actions.validate_location')}</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </section>
          </form>
        </>
      )}

      {/* CLEAN SM TEG GMAIL CONNECTION MODAL (Regla #1 de Carlos — Tacos Gavilan sin tilde + dark:* + max-h-[90dvh]) */}
      {isGmailModalOpen && (
        <div
          onClick={() => setIsGmailModalOpen(false)}
          className="fixed inset-0 bg-slate-950/60 backdrop-blur-xs z-[150] flex items-center justify-center p-3 sm:p-4"
        >
          <div
            onClick={e => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl max-w-md w-full max-h-[90dvh] overflow-y-auto border border-slate-200 dark:border-slate-800"
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 sticky top-0 bg-white dark:bg-slate-900 z-10">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 shrink-0 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/60 flex items-center justify-center">
                  <svg viewBox="0 0 24 24" className="w-5 h-5" aria-hidden="true">
                    <path
                      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                      fill="#4285F4"
                    />
                    <path
                      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                      fill="#34A853"
                    />
                    <path
                      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.84z"
                      fill="#FBBC05"
                    />
                    <path
                      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                      fill="#EA4335"
                    />
                  </svg>
                </div>
                <div className="min-w-0">
                  <h2 className="text-base font-bold text-slate-900 dark:text-white truncate">
                    {t('planner.gmail_modal.title')}
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                    {t('planner.gmail_modal.subtitle_brand')}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsGmailModalOpen(false)}
                aria-label={t('common.close')}
                className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-5 space-y-3.5">
              <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                {GMAIL_INSPECTION_COPY[lang].description}
              </p>

              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-3 space-y-1">
                <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide">
                  {GMAIL_INSPECTION_COPY[lang].accountLabel}
                </p>
                <p className="text-sm font-bold text-slate-900 dark:text-white">
                  {GMAIL_INSPECTION_COPY[lang].accountPlaceholder}
                </p>
              </div>

              <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 p-3 flex items-start gap-2 text-xs text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 size={15} className="shrink-0 mt-0.5" />
                <span>{GMAIL_INSPECTION_COPY[lang].draftSafeNote}</span>
              </div>

              <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-3 flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300">
                <ShieldCheck size={15} className="shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                <div>
                  <span className="font-bold block mb-0.5">{t('planner.gmail_modal.why_required')}</span>
                  <span>{GMAIL_INSPECTION_COPY[lang].whyDesc}</span>
                </div>
              </div>

              <div className="pt-1 space-y-2">
                <button
                  type="button"
                  onClick={saveDraftAndRedirect}
                  className="w-full min-h-[46px] px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-sm flex items-center justify-center gap-2 shadow-2xs transition-colors cursor-pointer"
                >
                  <span>{t('planner.gmail_modal.connect_now')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsGmailModalOpen(false)}
                  className="w-full min-h-[44px] px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  {t('planner.gmail_modal.cancel_draft')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen Image Viewer (Selfie + Last Visit Findings Photos) */}
      <ImageViewer
        isOpen={viewerOpen}
        onClose={() => setViewerOpen(false)}
        images={viewerImages}
        currentIndex={viewerIndex}
        onNext={() => setViewerIndex(prev => (prev + 1) % Math.max(viewerImages.length, 1))}
        onPrev={() =>
          setViewerIndex(prev => (prev - 1 + Math.max(viewerImages.length, 1)) % Math.max(viewerImages.length, 1))
        }
      />
    </div>
  )
}
