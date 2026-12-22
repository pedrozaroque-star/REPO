'use client'

/**
 * @module TiendasPage
 * @description Panel de control y administración para las tiendas de Tacos Gavilan.
 * @businessRules
 * - Permite crear y editar sucursales.
 * - Sincroniza direcciones, teléfonos y GUIDs desde la API de Toast.
 * - Integra campos dinámicos como Toast GUID (external_id), código postal (zip_code), Auto-Servicio (has_drive_thru) y estado activo (is_active).
 * - Las coordenadas de ubicación se eligen interactivamente en un mapa Picker de Leaflet.
 * @dataFlow
 * - Supabase ('stores' table) <-> TiendasPage (state)
 */

import { useEffect, useState } from 'react'
import { Store, MapPin, Search, Plus, X, Save, Trash2, Edit, RefreshCw } from 'lucide-react'
import { getSupabaseClient, formatStoreName } from '@/lib/supabase'
import { sortStoresAlphabetically } from '@/lib/store-display'
import SurpriseLoader from '@/components/SurpriseLoader'
import { motion, AnimatePresence } from 'framer-motion'
import { useLanguage } from '@/lib/i18n'
import dynamic from 'next/dynamic'

// Carga dinámica del mapa (Leaflet no funciona en SSR)
const MapPicker = dynamic(() => import('@/components/StoreMapPicker'), {
  ssr: false,
  loading: () => (
    <div className="h-[300px] w-full bg-slate-50 dark:bg-slate-900 rounded-xl flex items-center justify-center">
      <SurpriseLoader size="sm" />
    </div>
  )
})

// Helper to format time values for <input type="time">
const formatTimeForInput = (val: string | null | undefined): string => {
  if (!val || val.trim() === '') return ''
  // Handle HH:MM:SS or HH:MM format
  const parts = val.split(':')
  if (parts.length >= 2) {
    let hh = parts[0].padStart(2, '0')
    const mm = parts[1].padStart(2, '0')

    // HTML5 time inputs do not support "24:00", strictly 00:00 to 23:59
    if (hh === '24') hh = '00'

    return `${hh}:${mm}`
  }
  return val
}

// Garantiza que weekly_hours siempre contenga los 7 días completos (0=Dom..6=Sáb)
// soportando formatos legacy (objeto por día, arreglo parcial o string JSON) para evitar crashes en consumidores.
const ensureComplete7DayWeeklyHours = (
  rawWeekly: unknown,
  fallbackOpen?: string | null,
  fallbackClose?: string | null
): Array<{ day: number; open: string; close: string }> => {
  const defOpen = formatTimeForInput(fallbackOpen) || '10:00'
  const defClose = formatTimeForInput(fallbackClose) || '23:00'
  const byDay = new Map<number, { open: string; close: string }>()

  let source: unknown = rawWeekly
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source)
    } catch {
      source = []
    }
  }

  const normalizeSlot = (entry: any) => {
    const rawOpen = typeof entry?.open === 'string' ? entry.open.trim() : ''
    const rawClose = typeof entry?.close === 'string' ? entry.close.trim() : ''
    const open = rawOpen.toUpperCase() === 'CLOSED' ? 'CLOSED' : formatTimeForInput(rawOpen) || defOpen
    const close = rawClose.toUpperCase() === 'CLOSED' ? 'CLOSED' : formatTimeForInput(rawClose) || defClose
    return { open, close }
  }

  if (Array.isArray(source)) {
    for (const entry of source) {
      const d = Number(entry?.day)
      if (Number.isInteger(d) && d >= 0 && d <= 6) {
        byDay.set(d, normalizeSlot(entry))
      }
    }
  } else if (source && typeof source === 'object') {
    for (const [k, v] of Object.entries(source as Record<string, any>)) {
      const d = Number(k)
      if (Number.isInteger(d) && d >= 0 && d <= 6 && v && typeof v === 'object') {
        byDay.set(d, normalizeSlot(v))
      }
    }
  }

  return [0, 1, 2, 3, 4, 5, 6].map((day) => {
    const existing = byDay.get(day)
    return {
      day,
      open: existing?.open || defOpen,
      close: existing?.close || defClose,
    }
  })
}

export default function TiendasPage() {
  const { t } = useLanguage()
  const [stores, setStores] = useState<any[]>([])
  const [storesWithStats, setStoresWithStats] = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [searchTerm, setSearchTerm] = useState('')
  const [selectedStore, setSelectedStore] = useState<any>(null)

  // Edit/Create State
  const [isEditing, setIsEditing] = useState(false)
  const [editingStore, setEditingStore] = useState<any>(null)
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)

  const handleSync = async () => {
    if (!confirm('This will update addresses and phones from Toast. Continue?')) return
    setSyncing(true)
    try {
      const token = localStorage.getItem('teg_token')
      const res = await fetch('/api/admin/stores/sync-toast', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`
        }
      })
      const data = await res.json()
      if (data.success) {
        alert(`Sync Successful:\n- Created: ${data.created}\n- Updated: ${data.updated}\n- Errors: ${data.errors}`)
        fetchData()
      } else {
        alert('Error: ' + (data.error || 'Unknown'))
      }
    } catch (e: any) {
      alert('Connection error: ' + e.message)
    } finally {
      setSyncing(false)
    }
  }

  useEffect(() => {
    fetchData()
  }, [])

  const fetchData = async () => {
    try {
      const supabase = await getSupabaseClient()

      // Obtener tiendas
      const { data: storesData, error } = await supabase
        .from('stores')
        .select('*')
        .order('name')

      if (error) throw error

      const sortedStoresData = sortStoresAlphabetically(storesData || [], (s) => s.name)
      setStores(sortedStoresData)

      // Obtener estadísticas básicas (simuladas para carga rápida)
      const storesWithStatsData = sortedStoresData.map((store) => ({
        ...store,
        stats: {
          feedbackCount: 0,
          avgNPS: 0,
          avgInspection: 0
        }
      }))

      setStoresWithStats(storesWithStatsData)
      setLoading(false)
    } catch (err) {
      console.error('Error:', err)
      setLoading(false)
    }
  }

  const handleCreate = () => {
    setEditingStore({
      name: '',
      code: '',
      city: '',
      state: '',
      address: '',
      phone: '',
      hours: '',
      supervisor_name: '',
      is_active: true,
      opening_time: '10:00',
      closing_time: '23:00',
      weekly_hours: ensureComplete7DayWeeklyHours([], '10:00', '23:00'),
      latitude: null,
      longitude: null,
      external_id: '',
      has_drive_thru: false,
      zip_code: ''
    })
    setIsEditing(true)
  }

  const handleEdit = (store: any) => {
    setEditingStore({
      ...store,
      name: store.name || '',
      code: store.code || '',
      city: store.city || '',
      state: store.state || '',
      address: store.address || '',
      phone: store.phone || '',
      hours: store.hours || '',
      supervisor_name: store.supervisor_name || '',
      is_active: store.is_active,
      opening_time: store.opening_time || '',
      closing_time: store.closing_time || '',
      weekly_hours: ensureComplete7DayWeeklyHours(store.weekly_hours, store.opening_time, store.closing_time),
      latitude: store.latitude,
      longitude: store.longitude,
      external_id: store.external_id || '',
      has_drive_thru: store.has_drive_thru || false,
      zip_code: store.zip_code || ''
    })
    setIsEditing(true)
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)

    try {
      const token = localStorage.getItem('teg_token') || ''

      const completeWeeklyHours = ensureComplete7DayWeeklyHours(
        editingStore.weekly_hours,
        editingStore.opening_time,
        editingStore.closing_time
      )

      const payload = {
        id: editingStore.id || undefined,
        name: editingStore.name,
        code: editingStore.code,
        city: editingStore.city,
        state: editingStore.state,
        address: editingStore.address,
        phone: editingStore.phone,
        supervisor_name: editingStore.supervisor_name,
        is_active: !!editingStore.is_active,
        opening_time: editingStore.opening_time || null,
        closing_time: editingStore.closing_time || null,
        weekly_hours: completeWeeklyHours,
        latitude: editingStore.latitude,
        longitude: editingStore.longitude,
        external_id: editingStore.external_id || null,
        has_drive_thru: !!editingStore.has_drive_thru,
        zip_code: editingStore.zip_code || null
      }

      const res = await fetch('/api/stores', {
        method: editingStore.id ? 'PUT' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      })
      const result = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(result?.error || 'Error saving location')

      setIsEditing(false)
      fetchData()
    } catch (err) {
      console.error('Error al guardar:', err)
      alert('Error saving location')
    } finally {
      setSaving(false)
    }
  }

  const [geocoding, setGeocoding] = useState(false)

  const handleGeocode = async () => {
    const address = editingStore.address || ''
    const city = editingStore.city || ''
    const state = editingStore.state || ''
    const zip = editingStore.zip_code || ''

    if (!address && !city) {
      alert(t('tiendas.modal.errors.address_empty'))
      return
    }

    setGeocoding(true)
    try {
      const url = `/api/admin/stores/geocode?address=${encodeURIComponent(address)}&city=${encodeURIComponent(city)}&state=${encodeURIComponent(state)}&zip=${encodeURIComponent(zip)}`
      const res = await fetch(url)
      if (!res.ok) throw new Error(t('tiendas.modal.errors.address_not_found'))
      const data = await res.json()
      if (data && data.success) {
        setEditingStore((prev: any) => ({
          ...prev,
          latitude: data.lat,
          longitude: data.lng
        }))
      } else {
        alert(t('tiendas.modal.errors.address_not_found'))
      }
    } catch (err: any) {
      console.error('Error geocoding address:', err)
      alert(err.message || t('tiendas.modal.errors.geocoding_error'))
    } finally {
      setGeocoding(false)
    }
  }

  const filteredStores = storesWithStats.filter(store =>
    formatStoreName(store.name).toLowerCase().includes(searchTerm.toLowerCase()) ||
    store.name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
    store.code?.toLowerCase().includes(searchTerm.toLowerCase()) ||
    store.city?.toLowerCase().includes(searchTerm.toLowerCase())
  )

  if (loading) {
    return <SurpriseLoader fullScreen />
  }

  return (
    <div className="flex bg-transparent dark:bg-neutral-900 pb-20 font-sans relative overflow-hidden w-full min-h-screen">
      <div className="absolute inset-0 opacity-10 dark:opacity-40 pointer-events-none bg-[url('https://www.transparenttextures.com/patterns/cubes.png')]"></div>
      <main className="flex-1 flex flex-col h-full w-full relative">

        {/* STICKY HEADER */}
        <div className="bg-white/80 dark:bg-slate-900/80 backdrop-blur-md border-b border-gray-200 dark:border-slate-800 shadow-sm sticky top-14 lg:top-0 z-20 shrink-0 transition-all">
          <div className="max-w-7xl mx-auto px-4 md:px-8 h-16 flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-xl bg-orange-100 dark:bg-orange-900/30 flex items-center justify-center text-orange-600 dark:text-orange-400">
                <Store size={18} />
              </div>
              <h1 className="text-lg md:text-xl font-black text-gray-900 dark:text-white tracking-tight leading-none">{t('tiendas.title')}</h1>
            </div>

            {/* NEW: Sync Button */}
            <button
              onClick={handleSync}
              disabled={syncing}
              className="hidden md:flex items-center gap-2 rounded-xl bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 px-4 py-2.5 text-sm font-bold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-slate-700 transition-all disabled:opacity-50 shadow-sm"
            >
              <RefreshCw size={18} className={syncing ? 'animate-spin' : ''} />
              {syncing ? 'Syncing...' : 'Sync Toast'}
            </button>

            <button
              onClick={handleCreate}
              className="px-4 py-1.5 rounded-full bg-gray-900 dark:bg-slate-100 text-white dark:text-slate-900 flex items-center justify-center gap-2 hover:bg-black dark:hover:bg-white transition-transform active:scale-95 shadow-lg shadow-gray-200 dark:shadow-none font-bold text-xs uppercase tracking-wide"
            >
              <Plus size={16} strokeWidth={3} />
              <span className="hidden md:inline">{t('tiendas.new_store')}</span>
            </button>
          </div>
        </div>

        {/* MAIN CONTENT AREA */}
        <div className="flex-1 w-full max-w-7xl mx-auto px-4 md:px-8 py-8 animate-in fade-in slide-in-from-bottom-4 duration-500">

          {/* Search Bar */}
          <div className="relative group mb-8">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 group-focus-within:text-orange-500 transition-colors" size={18} />
            <input
              type="text"
              placeholder={t('tiendas.search_placeholder')}
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-12 pr-4 py-3 rounded-2xl bg-white/50 dark:bg-slate-900/50 backdrop-blur-sm border border-gray-100 dark:border-slate-800 outline-none focus:ring-4 focus:ring-orange-500/10 focus:border-orange-500/50 text-base font-bold text-gray-900 dark:text-white transition-all shadow-sm"
            />
          </div>

          {/* Stats Summary */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
            <div className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-2xl shadow-sm p-4 border border-gray-100 dark:border-slate-800">
              <p className="text-[10px] md:text-xs font-bold text-gray-400 dark:text-slate-500 uppercase tracking-widest mb-1">{t('tiendas.total')}</p>
              <p className="text-2xl md:text-3xl font-black text-gray-900 dark:text-white">{stores.length}</p>
            </div>
            <div className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-2xl shadow-sm p-4 border border-gray-100 dark:border-slate-800">
              <p className="text-[10px] md:text-xs font-bold text-gray-400 dark:text-slate-500 uppercase tracking-widest mb-1">{t('tiendas.active')}</p>
              <p className="text-2xl md:text-3xl font-black text-green-600 dark:text-green-500">{stores.filter(s => s.is_active).length}</p>
            </div>
          </div>

          {/* Stores Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {filteredStores.map((store) => (
              <div
                key={store.id}
                className="bg-white/90 dark:bg-slate-900/90 backdrop-blur-sm rounded-[2rem] shadow-sm hover:shadow-xl transition-all duration-300 border border-gray-100 dark:border-slate-800 overflow-hidden group flex flex-col"
              >
                <div className="p-6 flex-1 flex flex-col">
                  <div className="flex items-start justify-between mb-4">
                    <div className="flex-1 min-w-0 pr-4">
                      <div className="flex items-center gap-2 mb-2">
                        <span className="bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-400 px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider">
                          {store.code || 'S/C'}
                        </span>
                        <div className={`w-2 h-2 rounded-full ${store.is_active ? 'bg-green-500 animate-pulse' : 'bg-red-400'}`} />
                      </div>
                      <h3 className="text-xl font-black text-gray-900 dark:text-white leading-tight truncate tracking-tight">
                        {formatStoreName(store.name)}
                      </h3>
                      <div className="flex items-center gap-1.5 text-gray-500 dark:text-slate-400 mt-1">
                        <MapPin size={12} className="shrink-0" />
                        <p className="text-xs font-bold truncate">
                          {store.city}, {store.state}
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={() => handleEdit(store)}
                      className="p-2.5 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-2xl text-gray-400 hover:text-gray-900 dark:hover:text-white transition-all active:scale-90"
                    >
                      <Edit size={20} />
                    </button>
                  </div>

                  {store.supervisor_name && (
                    <div className="mb-6 bg-gray-50/50 dark:bg-slate-800/50 rounded-2xl p-4 flex items-center gap-3 border border-gray-100/50 dark:border-slate-800/50">
                      <div className="w-10 h-10 rounded-xl bg-white dark:bg-slate-800 flex items-center justify-center text-lg shadow-sm border border-gray-100 dark:border-slate-700">👮‍♂️</div>
                      <div className="min-w-0">
                        <p className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest">{t('tiendas.supervisor_label')}</p>
                        <p className="text-sm font-black text-gray-800 dark:text-slate-200 truncate">{store.supervisor_name}</p>
                      </div>
                    </div>
                  )}

                  <div className="flex items-center gap-2 mt-auto">
                    <button
                      onClick={() => setSelectedStore(selectedStore?.id === store.id ? null : store)}
                      className={`flex-1 py-3.5 rounded-2xl font-black text-[10px] uppercase tracking-widest transition-all ${selectedStore?.id === store.id
                        ? 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-400'
                        : 'bg-gray-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:shadow-lg active:scale-95'}`}
                    >
                      {selectedStore?.id === store.id ? t('tiendas.hide_details') : t('tiendas.view_details')}
                    </button>
                  </div>

                  {selectedStore?.id === store.id && (
                    <div className="mt-4 pt-4 border-t border-dashed border-gray-200 dark:border-slate-800 space-y-3">
                      <div className="flex justify-between items-start">
                        <span className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-wider mt-0.5">{t('tiendas.address')}</span>
                        <span className="text-xs font-bold text-gray-800 dark:text-slate-200 text-right max-w-[70%]">{store.address}</span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-wider">{t('tiendas.phone')}</span>
                        <span className="text-xs font-bold text-gray-800 dark:text-slate-200">{store.phone || 'N/A'}</span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-wider">{t('tiendas.hours')}</span>
                        <span className="text-xs font-bold text-gray-800 dark:text-slate-200">{store.hours || 'N/A'}</span>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>

          {filteredStores.length === 0 && (
            <div className="text-center py-20 opacity-50">
              <Store size={64} className="mx-auto text-gray-300 dark:text-slate-700 mb-4" />
              <p className="text-gray-900 dark:text-white font-black uppercase tracking-widest leading-none">{t('tiendas.empty_title')}</p>
              <p className="text-xs font-bold text-gray-400 dark:text-slate-500 uppercase tracking-widest mt-2 font-mono">{t('tiendas.empty_subtitle')}</p>
            </div>
          )}
        </div>
      </main>

      {/* MODAL EDITAR/CREAR */}
      <AnimatePresence>
        {isEditing && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 bg-gray-900/60 dark:bg-black/80 backdrop-blur-sm"
              onClick={() => setIsEditing(false)}
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 20 }}
              className="relative w-full max-w-2xl bg-white dark:bg-slate-900 rounded-[2.5rem] shadow-2xl overflow-hidden border border-gray-100 dark:border-slate-800 flex flex-col max-h-[90vh]"
            >
              <div className="p-8 overflow-y-auto no-scrollbar">
                <div className="flex justify-between items-center mb-8">
                  <h2 className="text-2xl font-black text-gray-900 dark:text-white tracking-tighter uppercase">
                    {editingStore?.id ? t('tiendas.modal.edit_title') : t('tiendas.modal.create_title')}
                  </h2>
                  <button onClick={() => setIsEditing(false)} className="p-2 hover:bg-gray-100 dark:hover:bg-slate-800 rounded-full transition-colors">
                    <X size={24} className="text-gray-400" />
                  </button>
                </div>

                <form onSubmit={handleSave} className="space-y-6">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">{t('tiendas.modal.fields.name')}</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20"
                        value={editingStore.name}
                        onChange={e => setEditingStore({ ...editingStore, name: e.target.value })}
                        required
                        placeholder="e.g.: Slauson"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">{t('tiendas.modal.fields.code')}</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20"
                        value={editingStore.code}
                        onChange={e => setEditingStore({ ...editingStore, code: e.target.value })}
                        required
                        placeholder="e.g.: SLA"
                      />
                    </div>
                    <div className="space-y-1.5 md:col-span-2">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">{t('tiendas.modal.fields.address')}</label>
                      <textarea
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20 resize-none"
                        value={editingStore.address}
                        onChange={e => setEditingStore({ ...editingStore, address: e.target.value })}
                        rows={2}
                        placeholder="e.g.: 200 W Slauson Ave"
                      />
                      <button
                        type="button"
                        onClick={handleGeocode}
                        disabled={geocoding}
                        className="mt-2 w-full md:w-auto px-5 py-2.5 bg-orange-50 dark:bg-orange-950/20 text-orange-600 dark:text-orange-400 font-black text-[10px] uppercase tracking-wider rounded-xl border border-orange-100 dark:border-orange-900/30 hover:bg-orange-100 dark:hover:bg-orange-900/30 transition-all disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                      >
                        {geocoding ? (
                          <>
                            <span className="w-3.5 h-3.5 border-2 border-orange-600 dark:border-orange-400 border-t-transparent animate-spin rounded-full"></span>
                            {t('tiendas.modal.saving') || 'Buscando...'}
                          </>
                        ) : (
                          <>
                            <span>📍</span>
                            {t('tiendas.modal.buttons.locate') || 'Localizar en mapa'}
                          </>
                        )}
                      </button>
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">{t('tiendas.modal.fields.city')}</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20"
                        value={editingStore.city}
                        onChange={e => setEditingStore({ ...editingStore, city: e.target.value })}
                        placeholder="e.g.: Los Angeles"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">{t('tiendas.modal.fields.state')}</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20"
                        value={editingStore.state}
                        onChange={e => setEditingStore({ ...editingStore, state: e.target.value })}
                        placeholder="e.g.: CA"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">{t('tiendas.modal.fields.phone')}</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20"
                        value={editingStore.phone}
                        onChange={e => setEditingStore({ ...editingStore, phone: e.target.value })}
                        placeholder="e.g.: (323) 234-0100"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">{t('tiendas.modal.fields.supervisor')}</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20"
                        value={editingStore.supervisor_name}
                        onChange={e => setEditingStore({ ...editingStore, supervisor_name: e.target.value })}
                        placeholder="e.g.: Juan Perez"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">Zip Code</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-50 dark:bg-slate-800 border-none rounded-2xl font-bold text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500/20"
                        value={editingStore.zip_code || ''}
                        onChange={e => setEditingStore({ ...editingStore, zip_code: e.target.value })}
                        placeholder="e.g. 90003"
                      />
                    </div>
                    <div className="space-y-1.5 opacity-60">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">Toast GUID (External ID)</label>
                      <input
                        className="w-full px-4 py-3 bg-gray-100 dark:bg-slate-800/80 border-none rounded-2xl font-bold text-gray-400 dark:text-slate-400 outline-none cursor-not-allowed"
                        value={editingStore.external_id || ''}
                        readOnly
                        placeholder="Autogenerado por Toast / Auto-assigned from Toast"
                      />
                    </div>
                    <div className="flex items-center gap-3 p-3 bg-gray-50 dark:bg-slate-800/50 rounded-2xl border border-gray-100 dark:border-slate-800/50">
                      <input
                        type="checkbox"
                        id="is_active"
                        checked={!!editingStore.is_active}
                        onChange={e => setEditingStore({ ...editingStore, is_active: e.target.checked })}
                        className="w-5 h-5 accent-orange-600 rounded-lg cursor-pointer"
                      />
                      <label htmlFor="is_active" className="text-xs font-black text-gray-700 dark:text-slate-300 uppercase tracking-wider cursor-pointer">
                        {t('usuarios.modal.fields.is_active') || 'Active Store'}
                      </label>
                    </div>
                    <div className="flex items-center gap-3 p-3 bg-gray-50 dark:bg-slate-800/50 rounded-2xl border border-gray-100 dark:border-slate-800/50">
                      <input
                        type="checkbox"
                        id="has_drive_thru"
                        checked={!!editingStore.has_drive_thru}
                        onChange={e => setEditingStore({ ...editingStore, has_drive_thru: e.target.checked })}
                        className="w-5 h-5 accent-orange-600 rounded-lg cursor-pointer"
                      />
                      <label htmlFor="has_drive_thru" className="text-xs font-black text-gray-700 dark:text-slate-300 uppercase tracking-wider cursor-pointer">
                        Has Drive-Thru
                      </label>
                    </div>
                  </div>

                  {/* ═══ MAPA DE UBICACIÓN ═══ */}
                  <div className="mt-8 space-y-3">
                    <div className="flex items-center justify-between">
                      <label className="text-[10px] font-black text-gray-400 dark:text-slate-500 uppercase tracking-widest ml-1">
                        Exact Location (Interactive Map)
                      </label>
                      <span className="text-[10px] text-orange-500 font-bold bg-orange-50 dark:bg-orange-900/20 px-2 py-0.5 rounded-full">
                        {editingStore.latitude ? '📍 Coordinates OK' : '⚠️ No location'}
                      </span>
                    </div>

                    <MapPicker
                      initialLat={editingStore.latitude || 34.0522}
                      initialLng={editingStore.longitude || -118.2437}
                      readOnly={false}
                      onChange={(lat, lng) => setEditingStore((prev: any) => ({ ...prev, latitude: lat, longitude: lng }))}
                    />
                    <p className="text-[10px] text-gray-400 text-center">
                      Drag the red marker to fine-tune the exact store location.
                    </p>
                  </div>

                  <div className="border-t border-gray-100 dark:border-slate-800 my-8"></div>

                  <h3 className="text-xs font-black text-gray-900 dark:text-white uppercase tracking-widest mb-4">Schedule Configuration</h3>

                  <div className="grid grid-cols-1 gap-5">


                    {/* Apertura / Cierre lógicos */}
                    <div className="grid grid-cols-2 gap-5">
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-black text-orange-600 dark:text-orange-400 uppercase tracking-widest ml-1">
                          ⏱️ Opening (Public)
                        </label>
                        <input
                          type="time"
                          className="w-full px-4 py-3 bg-orange-50/50 dark:bg-orange-900/10 border border-orange-100 dark:border-orange-900/30 rounded-2xl font-black text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500"
                          value={formatTimeForInput(editingStore.opening_time)}
                          onChange={e => setEditingStore({ ...editingStore, opening_time: e.target.value })}
                        />
                        <p className="text-[9px] text-gray-400 pl-1">Sales before this time will be 0.</p>
                      </div>
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-black text-orange-600 dark:text-orange-400 uppercase tracking-widest ml-1">
                          ⏱️ Closing (Public)
                        </label>
                        <input
                          type="time"
                          className="w-full px-4 py-3 bg-orange-50/50 dark:bg-orange-900/10 border border-orange-100 dark:border-orange-900/30 rounded-2xl font-black text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-orange-500"
                          value={formatTimeForInput(editingStore.closing_time)}
                          onChange={e => setEditingStore({ ...editingStore, closing_time: e.target.value })}
                        />
                        <p className="text-[9px] text-gray-400 pl-1">Last projected sales hour.</p>
                      </div>
                    </div>
                  </div>

                  {/* HORARIO SEMANAL DETALLADO */}
                  <div className="mt-4 bg-gray-50 dark:bg-slate-800/50 rounded-2xl p-4 border border-gray-100 dark:border-slate-800">
                    <div className="flex justify-between items-center mb-4">
                      <h4 className="text-xs font-black text-gray-700 dark:text-gray-300 uppercase tracking-widest">Detailed Weekly Schedule</h4>
                      <p className="text-[10px] text-gray-400">Define opening and closing by day</p>
                    </div>

                    <div className="space-y-2">
                      {['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map((dayName, index) => {
                        let jsDay = index + 1
                        if (index === 6) jsDay = 0 // Domingo = 0

                        const currentConfig = (editingStore.weekly_hours || []).find((h: any) => h.day === jsDay)

                        // Helper: returns value if it's a non-empty string, otherwise fallback
                        const safeVal = (v: any, fallback: string) => (typeof v === 'string' && v.trim() !== '') ? v : fallback

                        const defOpen = safeVal(editingStore.opening_time?.substring(0, 5), '10:00')
                        const defClose = safeVal(editingStore.closing_time?.substring(0, 5), '23:00')

                        const valOpen = safeVal(currentConfig?.open, defOpen)
                        const valClose = safeVal(currentConfig?.close, defClose)

                        const updateDay = (field: 'open' | 'close', value: string) => {
                          const newWeekly = [...(editingStore.weekly_hours || [])]
                          const dayIndex = newWeekly.findIndex((h: any) => h.day === jsDay)

                          if (dayIndex >= 0) {
                            newWeekly[dayIndex] = { ...newWeekly[dayIndex], [field]: value }
                          } else {
                            newWeekly.push({ day: jsDay, open: valOpen, close: valClose, [field]: value })
                          }
                          setEditingStore({ ...editingStore, weekly_hours: newWeekly })
                        }

                        return (
                          <div key={dayName} className="flex items-center justify-between gap-4 py-2 border-b border-gray-200 dark:border-slate-700 last:border-0">
                            <span className="w-20 text-[11px] font-bold text-gray-600 dark:text-gray-400 uppercase">{dayName}</span>
                            <div className="flex items-center gap-2">
                              <input
                                type="time"
                                className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-lg px-2 py-1 text-xs font-bold w-24 text-center"
                                value={formatTimeForInput(valOpen)}
                                onChange={e => updateDay('open', e.target.value)}
                              />
                              <span className="text-gray-300">-</span>
                              <input
                                type="time"
                                className="bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-lg px-2 py-1 text-xs font-bold w-24 text-center"
                                value={formatTimeForInput(valClose)}
                                onChange={e => updateDay('close', e.target.value)}
                              />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>

                  {/* BOTONES */}
                  <div className="flex gap-4 mt-8 pt-4 border-t border-gray-100 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() => setIsEditing(false)}
                      className="flex-1 py-4 rounded-2xl font-black text-[10px] uppercase tracking-widest bg-gray-100 dark:bg-slate-800 text-gray-500 dark:text-slate-400 hover:bg-gray-200 dark:hover:bg-slate-700 transition-all font-mono"
                    >
                      {t('tiendas.modal.cancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={saving}
                      className="flex-1 py-4 rounded-2xl font-black text-[10px] uppercase tracking-widest bg-orange-600 text-white hover:bg-orange-700 shadow-lg shadow-orange-200/50 dark:shadow-none transition-all active:scale-95 disabled:opacity-50"
                    >
                      {saving ? t('tiendas.modal.saving') : t('tiendas.modal.save')}
                    </button>
                  </div>
                </form>
              </div>
            </motion.div>
          </div>
        )
        }
      </AnimatePresence >
    </div >
  )
}