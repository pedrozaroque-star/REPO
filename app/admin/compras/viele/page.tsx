/**
 * @module admin/compras/viele
 * @description Módulo interactivo de Compras e Inventario Viele & Sons para Tacos Gavilan.
 *              Permite capturar conteo físico de sobrantes, calcula automáticamente el pedido sugerido
 *              (ORDER = MAX(0, PAR - SOBRANTE)), permite ajustes manuales, y ejecuta el checkout directo
 *              en el portal de Viele & Sons bajo crédito comercial Net 30 con emisión de orden oficial Sage 100.
 *              Incorpora reordenamiento Drag & Drop por sucursal persistente en Supabase y visualización de
 *              fechas en formato estándar de EE.UU. (MM/DD/YYYY).
 *
 * @businessRules
 * - Marca oficial: Tacos Gavilan (estrictamente).
 * - Multi-tienda: Las 15 sucursales operan con su propia cuenta oficial en Viele & Sons.
 * - Secuencia por defecto: Secuencia oficial del Order Guide de Viele & Sons (jarabes de soda BIB primero).
 * - Personalización por sucursal: Cada gerente puede arrastrar y soltar (Drag & Drop) los insumos con el mouse
 *   para alinearlos con la distribución física de su almacén / bodega.
 * - FÓRMULA DE PEDIDO: SUGERIDO = MAX(0, PAR - SOBRANTE).
 * - Formato de fechas: Estándar estadounidense MM/DD/YYYY y US full date strings.
 * - Se permite sobreescribir el pedido final si se requieren cajas adicionales para eventos o contingencias.
 * - Soporte Bilingüe: Integrado con useLanguage() de lib/i18n.tsx.
 * - Prevención de órdenes accidentales: Modal de confirmación explícito antes del envío en vivo.
 * - Días de entrega: Siempre los días martes (getNextTuesday), editable para contingencias o cierres.
 * - Comprador: Campo en blanco por defecto. Viele & Sons solicitó no enviar 'AFV' automáticamente.
 * - Paleta visual: Tema claro (Light Mode) del sistema con fondos slate-50/50, tarjetas blancas, acentos ámbar/esmeralda.
 *
 * @dataFlow
 * - GET /api/viele/catalog?storeId=X → Catálogo maestro de 89 insumos ordenados según la tienda.
 * - GET /api/viele/custom-order?storeId=X → Detecta si la sucursal tiene orden personalizado.
 * - PUT /api/viele/custom-order → Persiste el nuevo orden tras soltar (drop) una fila.
 * - DELETE /api/viele/custom-order?storeId=X → Restablece al orden oficial del Order Guide.
 * - GET /api/viele/pars?storeId=X → PARs base de inventario para la sucursal seleccionada.
 * - PUT /api/viele/pars → Guarda actualizaciones de niveles PAR para la sucursal en viele_store_pars.
 * - POST /api/viele/orders → Envío de orden (borrador local o live checkout contra Viele API).
 *
 * @notes
 * - [2026-09-07] Implementación de Drag & Drop por sucursal y formato de fechas USA (MM/DD/YYYY).
 * - [2026-09-07] Refactorización total de interfaz visual para respetar la paleta oficial clara de SM TEG.
 * - [2026-09-07] Edición dinámica de niveles PAR directamente en tabla con persistencia atómica en viele_store_pars.
 * - [2026-09-07] Corrección de partición de facturas eliminando startsWith('B') para evitar que platos BG6IN se clasifiquen como sodas.
 * - [2026-09-07] Estandarización obligatoria de separadores de miles ($X,XXX.XX y X,XXX) con formatCurrency y formatNumber.
 * - [2026-09-13] FIX CRÍTICO: Eliminado fallback fantasma y sincronización precisa de orderRows al restablecer orden.
 * - [2026-09-21] AUDITORÍA & SEGURIDAD:
 *   1. Eliminada exposición de credenciales en bundle cliente; importación exclusiva de lib/viele-stores-public.
 *   2. Aislamiento de estado por sucursal con AbortController, limpieza de filas al conmutar y bloqueo en loading.
 *   3. Envío con modos inequívocos ('live' | 'draft') y validación de membresía contra catálogo activo.
 *   4. Manejo de éxito parcial (HTTP 207): descuento inmediato de sodas confirmadas para reintentos seguros.
 * - [2026-09-27] ADAPTACIÓN RESPONSIVA: Refactorización de modales de confirmación y éxito con max-h-[92vh], flex flex-col, sticky footer y scroll interno para pantallas de computadoras compactas (1366x768).
 * - [2026-09-27] CAPTURA LIMPIA DE SOBRANTES: En nueva captura, sobrante inicia en blanco (sin placeholder '0'), sugerido en 0 y pedido final en 0. Evita resta automática contra PAR y mantiene totales en 0 hasta que el usuario capture sobrantes, eliminando ruido visual.
 * - [2026-12-02] CONSERVACIÓN DE SOBRANTES CON PEDIDO 0 & FECHA US: `handleSaveDraft` y `handleConfirmLiveSubmit` ahora incluyen líneas con sobrante capturado aunque `finalOrder === 0` (`leftoverCaptured: true`) para trazabilidad telescópica en `viele_order_items`; selector nativo de fecha de entrega migrado a `UsDateInput` (`MM/DD/YYYY`).
 * - [2026-09-28] CUSTOMER PO EN BLANCO: Representante de Viele & Sons informó que 'AFV' en Customer PO causa conflicto. Se eliminó el fallback 'AFV' de: estado inicial UI, handler del servidor, y formulario de checkout del portal. El campo ahora se envía vacío por defecto.
 */

'use client';

import { useState, useEffect, useMemo, useRef, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import ProtectedRoute, { useAuth } from '@/components/ProtectedRoute';
import { useLanguage } from '@/lib/i18n';
import { VIELE_PUBLIC_STORES, matchStoreIdWithScope, formatUsDate, formatUsFullDate, formatCurrency, formatNumber } from '@/lib/viele-stores-public';
import { formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display';
import { isVieleSoda } from '@/lib/viele-catalog-data';
import UsDateInput from '@/components/ui/UsDateInput';
import { 
  Printer, 
  Save, 
  Send, 
  Search, 
  History, 
  Package, 
  CheckCircle, 
  AlertTriangle, 
  X, 
  Plus, 
  Minus,
  Truck,
  GripVertical,
  RotateCcw,
  Check,
  Upload,
  Camera,
  Lock
} from 'lucide-react';

interface CatalogItem {
  item_code: string;
  description: string;
  uom: string;
  unit_price: number;
  category: string;
  image_file: string;
  sort_order: number;
  is_soda?: boolean;
  is_chemical?: boolean;
  previous_price?: number | null;
  price_change_percent?: number | null;
  price_changed_at?: string | null;
  price_status?: 'increased' | 'decreased' | 'unchanged' | 'new' | null;
  last_scanned_at?: string | null;
}

interface OrderRow {
  item: CatalogItem;
  par: number;
  isParEmpty?: boolean;
  leftover: string; // string para permitir borrado limpio en input
  suggested: number;
  finalOrder: number;
}

// Calcula el próximo martes habitual de entrega de Viele & Sons
function getNextTuesday(from = new Date()): string {
  const d = new Date(from);
  // Zona horaria de California
  const laStr = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const [y, m, day] = laStr.split('-').map(Number);
  const cur = new Date(Date.UTC(y, m - 1, day, 12, 0, 0));
  const dayOfWeek = cur.getUTCDay(); // 0 = Dom, 1 = Lun, 2 = Mar, 3 = Mie, 4 = Jue, 5 = Vie, 6 = Sab
  
  // Días de entrega siempre serán los días martes (2)
  let daysToAdd = (2 - dayOfWeek + 7) % 7;
  if (daysToAdd === 0) {
    daysToAdd = 7; // Si hoy ya es martes, programar para el próximo ciclo
  }
  cur.setUTCDate(cur.getUTCDate() + daysToAdd);
  return cur.toISOString().split('T')[0];
}

function getDayOfWeekName(dateStr: string): string {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const name = dt.toLocaleDateString('es-MX', { weekday: 'long', timeZone: 'UTC' });
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function isTuesday(dateStr: string): boolean {
  if (!dateStr) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return dt.getUTCDay() === 2;
}

function getAuthHeaders(extraHeaders: Record<string, string> = {}): Record<string, string> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('teg_token') : null;
  return {
    ...extraHeaders,
    ...(token ? { 'Authorization': `Bearer ${token}` } : {})
  };
}

function VieleOrderContent() {
  const { t } = useLanguage();
  const { user } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();

  // Control de acceso y tiendas autorizadas por rol (RBAC)
  const userRole = (user?.role || '').toLowerCase();
  const isManager = userRole === 'manager' || userRole === 'gerente' || userRole === 'asistente';
  const isSupervisor = userRole === 'supervisor';
  const isAdmin = userRole === 'admin';
  const userStoreId = user?.store_id ? String(user.store_id) : null;
  const supervisorScope = user?.store_scope || [];

  const allowedStores = useMemo(() => {
    const all = sortStoresAlphabetically(Object.values(VIELE_PUBLIC_STORES), (s) => s.storeName);
    if (isAdmin) return all;
    if (isSupervisor) {
      return all.filter(s => matchStoreIdWithScope(s.storeId, supervisorScope));
    }
    if (isManager && userStoreId) {
      return all.filter(s => s.storeId === Number(userStoreId));
    }
    return all;
  }, [isAdmin, isSupervisor, isManager, userStoreId, supervisorScope]);

  const initialStoreId = useMemo(() => {
    const urlSid = searchParams.get('storeId');
    if (isManager && userStoreId) return userStoreId;
    if (urlSid && (isAdmin || allowedStores.some(s => String(s.storeId) === urlSid))) return urlSid;
    if (allowedStores.length > 0 && !allowedStores.some(s => String(s.storeId) === '14')) {
      return String(allowedStores[0].storeId);
    }
    return '14';
  }, [searchParams, isManager, userStoreId, isAdmin, allowedStores]);

  const [storeId, setStoreId] = useState<string>(initialStoreId);

  // Auto-sincronizar storeId cuando los datos de usuario cargan asíncronamente
  useEffect(() => {
    if (isManager && userStoreId && storeId !== userStoreId) {
      setStoreId(userStoreId);
    } else if (isSupervisor && allowedStores.length > 0 && !allowedStores.some(s => String(s.storeId) === storeId)) {
      setStoreId(String(allowedStores[0].storeId));
    }
  }, [isManager, userStoreId, isSupervisor, allowedStores, storeId]);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [pars, setPars] = useState<Record<string, number>>({});
  const [orderRows, setOrderRows] = useState<Record<string, OrderRow>>({});
  
  // Filtros de búsqueda
  const [searchQuery, setSearchQuery] = useState('');
  
  // Fecha de entrega: Siempre los días martes (con opción de modificar por emergencias o cierres)
  const [shipDate, setShipDate] = useState<string>(() => getNextTuesday());

  // Modal de confirmación de checkout: Campo comprador en blanco por defecto (Viele solicita no enviar 'AFV')
  const [isConfirmModalOpen, setIsConfirmModalOpen] = useState(false);
  const [buyerName, setBuyerName] = useState('');
  const [poNumber, setPoNumber] = useState('');
  const [notes, setNotes] = useState('');
  
  // Drag & Drop y orden personalizado por sucursal
  const [hasCustomOrder, setHasCustomOrder] = useState<boolean>(false);
  const [isSavingCustomOrder, setIsSavingCustomOrder] = useState<boolean>(false);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [customOrderToast, setCustomOrderToast] = useState<string | null>(null);
  const [isSavingPars, setIsSavingPars] = useState<boolean>(false);

  // Modal de vista previa de imagen
  const [imagePreviewItem, setImagePreviewItem] = useState<CatalogItem | null>(null);
  const [isUploadingImage, setIsUploadingImage] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Estados de proceso
  const [loading, setLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitSuccess, setSubmitSuccess] = useState<any>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // 1. Cargar Catálogo Maestro (con orden específico de tienda), PARs y estado de orden personalizado
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;

    // Limpiar inmediatamente el estado previo para evitar contaminación entre sucursales
    setLoading(true);
    setErrorMessage(null);
    setCatalog([]);
    setOrderRows({});
    setPars({});

    async function loadData() {
      try {
        const [catRes, parRes, customOrderRes] = await Promise.all([
          fetch(`/api/viele/catalog?storeId=${storeId}`, { signal, headers: getAuthHeaders() }),
          fetch(`/api/viele/pars?storeId=${storeId}`, { signal, headers: getAuthHeaders() }),
          fetch(`/api/viele/custom-order?storeId=${storeId}`, { signal, headers: getAuthHeaders() })
        ]);

        if (signal.aborted) return;

        const catJson = await catRes.json();
        const parJson = await parRes.json();
        const customOrderJson = await customOrderRes.json();

        if (signal.aborted) return;

        if (!catRes.ok || !catJson.success) {
          throw new Error(catJson.error || 'Error al cargar catálogo de la sucursal');
        }

        if (customOrderJson.success) {
          setHasCustomOrder(Boolean(customOrderJson.hasCustomOrder));
        }

        const storePars = parJson.success ? parJson.pars || {} : {};
        setPars(storePars);

        const storeItems = (catJson.data || []) as CatalogItem[];
        setCatalog(storeItems);

        // Inicializar estado de filas exclusivamente para los artículos de esta tienda
        // En nueva captura, sobrante inicia en blanco, sugerido en 0 y pedido final en 0
        const rows: Record<string, OrderRow> = {};
        storeItems.forEach((item: CatalogItem) => {
          const par = storePars[item.item_code] ?? 0;
          rows[item.item_code] = {
            item,
            par,
            leftover: '',
            suggested: 0,
            finalOrder: 0
          };
        });
        setOrderRows(rows);
      } catch (err: any) {
        if (signal.aborted) return;
        setErrorMessage(err.message || 'Error cargando datos de Viele & Sons');
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    }

    loadData();

    return () => {
      controller.abort();
    };
  }, [storeId]);

  // Drag & Drop: Inicio de arrastre con el mouse
  const handleDragStart = (e: React.DragEvent<HTMLTableRowElement>, index: number) => {
    if (searchQuery) return; // Deshabilitar arrastre mientras se filtra con buscador
    setDraggedIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', index.toString());
  };

  // Drag & Drop: Posicionamiento sobre otra fila
  const handleDragOver = (e: React.DragEvent<HTMLTableRowElement>, index: number) => {
    if (searchQuery) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverIndex !== index) {
      setDragOverIndex(index);
    }
  };

  const handleDragEnd = () => {
    setDraggedIndex(null);
    setDragOverIndex(null);
  };

  // Drag & Drop: Soltar fila y persistir orden para esta sucursal
  const handleDrop = async (e: React.DragEvent<HTMLTableRowElement>, targetIndex: number) => {
    e.preventDefault();
    if (draggedIndex === null || draggedIndex === targetIndex || searchQuery) {
      setDraggedIndex(null);
      setDragOverIndex(null);
      return;
    }

    const reordered = [...catalog];
    const [movedItem] = reordered.splice(draggedIndex, 1);
    reordered.splice(targetIndex, 0, movedItem);

    const updatedCatalog = reordered.map((item, idx) => ({
      ...item,
      sort_order: idx + 1
    }));

    setCatalog(updatedCatalog);
    setDraggedIndex(null);
    setDragOverIndex(null);
    setHasCustomOrder(true);

    setIsSavingCustomOrder(true);
    try {
      const orderPayload = updatedCatalog.map((item, idx) => ({
        itemCode: item.item_code,
        sortOrder: idx + 1
      }));

      const saveRes = await fetch('/api/viele/custom-order', {
        method: 'PUT',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          storeId: parseInt(storeId),
          itemCodes: updatedCatalog.map(item => item.item_code),
          order: orderPayload
        })
      });
      const saveJson = await saveRes.json();
      if (saveJson.success) {
        setCustomOrderToast(t('viele.custom_order_toast'));
        setTimeout(() => setCustomOrderToast(null), 3500);
      }
    } catch (err) {
      console.error('Error guardando orden personalizado:', err);
    } finally {
      setIsSavingCustomOrder(false);
    }
  };

  // Restablecer al orden oficial del Order Guide de Viele & Sons
  const handleResetToOfficialOrder = async () => {
    if (!confirm('¿Deseas restablecer el orden de los productos al oficial de Viele & Sons?')) {
      return;
    }
    setIsSavingCustomOrder(true);
    try {
      const res = await fetch(`/api/viele/custom-order?storeId=${storeId}`, {
        method: 'DELETE',
        headers: getAuthHeaders()
      });
      const data = await res.json();
      if (data.success) {
        setHasCustomOrder(false);
        const catRes = await fetch(`/api/viele/catalog?storeId=${storeId}`, {
          headers: getAuthHeaders()
        });
        const catJson = await catRes.json();
        if (catJson.success && catJson.data) {
          const filteredCatalog = catJson.data as CatalogItem[];
          setCatalog(filteredCatalog);

          // Sincronizar orderRows: preservar datos existentes, agregar items faltantes
          setOrderRows(prev => {
            const updated = { ...prev };
            filteredCatalog.forEach((item: CatalogItem) => {
              if (!updated[item.item_code]) {
                const par = pars[item.item_code] ?? 0;
                updated[item.item_code] = {
                  item,
                  par,
                  leftover: '',
                  suggested: 0,
                  finalOrder: 0
                };
              } else {
                // Actualizar referencia al item (puede cambiar sort_order)
                updated[item.item_code] = {
                  ...updated[item.item_code],
                  item
                };
              }
            });
            return updated;
          });
        }
        setCustomOrderToast(t('viele.official_order_active'));
        setTimeout(() => setCustomOrderToast(null), 3500);
      }
    } catch (err) {
      console.error('Error restableciendo orden:', err);
    } finally {
      setIsSavingCustomOrder(false);
    }
  };

  // Manejador de cambio en "Sobrante"
  const handleLeftoverChange = (code: string, val: string) => {
    setOrderRows(prev => {
      const current = prev[code];
      if (!current) return prev;

      // Si el input se deja en blanco (o se borra todo), dejar en blanco y no hacer resta en sugerido
      if (val.trim() === '') {
        return {
          ...prev,
          [code]: {
            ...current,
            leftover: '',
            suggested: 0,
            finalOrder: 0
          }
        };
      }

      const numVal = Math.max(0, parseFloat(val) || 0);
      const suggested = Math.max(0, Math.ceil(current.par - numVal));
      return {
        ...prev,
        [code]: {
          ...current,
          leftover: val,
          suggested,
          finalOrder: Math.round(suggested)
        }
      };
    });
  };

  // Detección de niveles PAR modificados respecto a la base de datos
  const modifiedParsCount = useMemo(() => {
    let count = 0;
    Object.entries(orderRows).forEach(([code, row]) => {
      const originalPar = pars[code] ?? 0;
      if (row.par !== originalPar) {
        count++;
      }
    });
    return count;
  }, [orderRows, pars]);

  // Manejador de cambio en "PAR"
  const handleParChange = (code: string, val: string) => {
    const isBlank = val.trim() === '';
    const numVal = isBlank ? 0 : Math.max(0, parseInt(val, 10) || 0);

    setOrderRows(prev => {
      const current = prev[code];
      if (!current) return prev;

      const hasLeftover = current.leftover.trim() !== '';
      const leftoverNum = hasLeftover ? (parseFloat(current.leftover) || 0) : 0;
      // Solo calcular sugerido si hay sobrante capturado; si está en blanco, sugerido es 0
      const newSuggested = hasLeftover ? Math.max(0, Math.ceil(numVal - leftoverNum)) : 0;
      const wasFinalOrderSynced = current.finalOrder === current.suggested;

      return {
        ...prev,
        [code]: {
          ...current,
          par: numVal,
          isParEmpty: isBlank,
          suggested: newSuggested,
          finalOrder: wasFinalOrderSynced ? newSuggested : current.finalOrder
        }
      };
    });
  };

  // Guardar Niveles PAR en Supabase (/api/viele/pars)
  const handleSavePars = async () => {
    setIsSavingPars(true);
    setErrorMessage(null);
    try {
      const parsPayload: Record<string, number> = {};
      Object.entries(orderRows).forEach(([code, row]) => {
        parsPayload[code] = row.par;
      });

      const res = await fetch('/api/viele/pars', {
        method: 'PUT',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          storeId: parseInt(storeId),
          pars: parsPayload
        })
      });

      const data = await res.json();
      if (!data.success) throw new Error(data.error);

      // Actualizar estado base de pars para limpiar contador de modificados
      setPars(parsPayload);
      setCustomOrderToast(t('viele.pars_saved_toast'));
      setTimeout(() => setCustomOrderToast(null), 4000);
    } catch (err: any) {
      setErrorMessage(err.message || 'Error al guardar niveles PAR');
    } finally {
      setIsSavingPars(false);
    }
  };

  // Manejador de cambio manual en "Pedido Final"
  const handleFinalOrderChange = (code: string, newQty: number) => {
    const validQty = Math.max(0, Math.round(newQty));
    setOrderRows(prev => {
      const current = prev[code];
      if (!current) return prev;
      return {
        ...prev,
        [code]: {
          ...current,
          finalOrder: validQty
        }
      };
    });
  };

  // Filtrado de filas visibles: Búsqueda rápida
  const filteredItems = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return catalog;
    return catalog.filter(item =>
      item.item_code.toLowerCase().includes(q) || 
      item.description.toLowerCase().includes(q) ||
      item.category.toLowerCase().includes(q)
    );
  }, [catalog, searchQuery]);

  // Totales calculados en tiempo real con separación para las 2 facturas de Viele & Sons
  const summary = useMemo(() => {
    let orderedItemsCount = 0;
    let totalCases = 0;
    let subtotal = 0;

    let sodaItemsCount = 0;
    let sodaCases = 0;
    let sodaSubtotal = 0;

    let generalItemsCount = 0;
    let generalCases = 0;
    let generalSubtotal = 0;

    Object.values(orderRows).forEach(row => {
      if (row.finalOrder > 0) {
        orderedItemsCount++;
        totalCases += row.finalOrder;
        const ext = row.finalOrder * row.item.unit_price;
        subtotal += ext;

        const isSoda = row.item.is_soda || isVieleSoda(row.item.item_code);
        if (isSoda) {
          sodaItemsCount++;
          sodaCases += row.finalOrder;
          sodaSubtotal += ext;
        } else {
          generalItemsCount++;
          generalCases += row.finalOrder;
          generalSubtotal += ext;
        }
      }
    });

    // Tax = 0 antes del envío. El tax real lo confirma V&S después del checkout.
    const sodaTax = 0;
    const sodaGrandTotal = parseFloat(sodaSubtotal.toFixed(2));

    const generalTax = 0;
    const generalGrandTotal = parseFloat(generalSubtotal.toFixed(2));

    const estTax = 0;
    const grandTotal = parseFloat(subtotal.toFixed(2));

    return {
      orderedItemsCount,
      totalCases,
      subtotal: parseFloat(subtotal.toFixed(2)),
      estTax,
      grandTotal,
      isSplit: sodaCases > 0 && generalCases > 0,
      sodas: {
        itemsCount: sodaItemsCount,
        totalCases: sodaCases,
        subtotal: parseFloat(sodaSubtotal.toFixed(2)),
        estTax: sodaTax,
        grandTotal: sodaGrandTotal
      },
      general: {
        itemsCount: generalItemsCount,
        totalCases: generalCases,
        subtotal: parseFloat(generalSubtotal.toFixed(2)),
        estTax: generalTax,
        grandTotal: generalGrandTotal
      }
    };
  }, [orderRows]);

  // Guardar Borrador
  const handleSaveDraft = async () => {
    if (loading || isSubmitting || catalog.length === 0) return;
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const activeCatalogCodes = new Set(catalog.map(c => c.item_code));
      const itemsToSubmit = Object.values(orderRows)
        .filter(r => activeCatalogCodes.has(r.item.item_code) && (r.finalOrder > 0 || r.leftover.trim() !== ''))
        .map(r => {
          const hasLeftover = r.leftover.trim() !== '';
          return {
            itemCode: r.item.item_code,
            description: r.item.description,
            uom: r.item.uom,
            unitPrice: r.item.unit_price,
            parQuantity: r.par,
            leftoverQuantity: hasLeftover ? Math.max(0, parseFloat(r.leftover) || 0) : 0,
            leftoverCaptured: hasLeftover,
            orderQuantity: Math.round(r.finalOrder),
            isSoda: r.item.is_soda || isVieleSoda(r.item.item_code)
          };
        });

      if (itemsToSubmit.length === 0) {
        throw new Error('Debe capturar al menos un sobrante o un pedido válido de la sucursal actual.');
      }

      const res = await fetch('/api/viele/orders', {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          storeId: parseInt(storeId),
          action: 'draft',
          items: itemsToSubmit,
          shipDate,
          buyerName,
          customerPo: poNumber || `BORRADOR-${Date.now()}`,
          notes,
          submitLive: false,
          isSimulation: false
        })
      });

      const data = await res.json();
      if (!data.success) throw new Error(data.error);

      if (data.split) {
        alert(`✅ Borradores gemelos guardados en Supabase:\n• Sodas: ${data.orderNumberSodas}\n• Insumos: ${data.orderNumberGeneral}`);
      } else {
        alert(`✅ Borrador guardado exitosamente en Supabase (Orden: ${data.orderNumber})`);
      }
    } catch (err: any) {
      setErrorMessage(err.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  // Enviar Pedido en Vivo a Viele & Sons
  const handleConfirmLiveSubmit = async () => {
    if (loading || isSubmitting || catalog.length === 0) return;
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const activeCatalogCodes = new Set(catalog.map(c => c.item_code));
      const itemsToSubmit = Object.values(orderRows)
        .filter(r => activeCatalogCodes.has(r.item.item_code) && (r.finalOrder > 0 || r.leftover.trim() !== ''))
        .map(r => {
          const hasLeftover = r.leftover.trim() !== '';
          return {
            itemCode: r.item.item_code,
            description: r.item.description,
            uom: r.item.uom,
            unitPrice: r.item.unit_price,
            parQuantity: r.par,
            leftoverQuantity: hasLeftover ? Math.max(0, parseFloat(r.leftover) || 0) : 0,
            leftoverCaptured: hasLeftover,
            orderQuantity: Math.round(r.finalOrder),
            isSoda: r.item.is_soda || isVieleSoda(r.item.item_code)
          };
        });

      if (!itemsToSubmit.some(i => i.orderQuantity > 0)) {
        throw new Error('Debe ordenar al menos un producto válido de la sucursal actual.');
      }

      const res = await fetch('/api/viele/orders', {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          storeId: parseInt(storeId),
          action: 'live',
          items: itemsToSubmit,
          shipDate,
          buyerName,
          customerPo: poNumber.trim() || buyerName.trim(),
          notes,
          submitLive: true
        })
      });

      const data = await res.json();

      // Manejo de éxito parcial (HTTP 207 o data.partialSuccess)
      if (res.status === 207 || data.partialSuccess) {
        // Descontar sodas ya confirmadas en Viele & Sons para no duplicarlas si se reintenta
        setOrderRows(prev => {
          const next = { ...prev };
          for (const code in next) {
            const itm = next[code];
            if (itm.item.is_soda || isVieleSoda(itm.item.item_code)) {
              next[code] = { ...itm, finalOrder: 0 };
            }
          }
          return next;
        });

        setIsConfirmModalOpen(false);
        alert(`⚠️ ÉXITO PARCIAL:\n${data.message || data.error}\n\nLa orden de Sodas (${data.orderNumberSodas}) ya quedó registrada en Viele & Sons y en el sistema. Las sodas han sido descontadas para que pueda reintentar únicamente los insumos generales.`);
        return;
      }

      if (!data.success) throw new Error(data.error);

      setSubmitSuccess(data);
      setIsConfirmModalOpen(false);
    } catch (err: any) {
      setErrorMessage(err.message);
      setIsConfirmModalOpen(false);
    } finally {
      setIsSubmitting(false);
    }
  };

  const currentStoreAccount = VIELE_PUBLIC_STORES[parseInt(storeId)];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800 p-4 md:px-8 md:pt-8 pb-8">
      {/* Toast Flotante de Confirmación de Guardado de Orden de Sucursal */}
      {customOrderToast && (
        <div className="fixed top-20 right-6 z-50 bg-emerald-600 text-white px-4 py-2.5 rounded-xl shadow-xl font-bold text-sm flex items-center gap-2 animate-in fade-in slide-in-from-top-3 border border-emerald-500">
          <Check className="w-4 h-4 text-emerald-200" />
          <span>{customOrderToast}</span>
        </div>
      )}

      {/* Header Principal */}
      <div className="max-w-7xl mx-auto mb-6">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4 border-b border-slate-200 pb-5">
          <div>
            <div className="flex items-center gap-3">
              <span className="p-2.5 bg-amber-50 text-amber-600 rounded-xl border border-amber-200 shadow-sm">
                <Truck className="w-6 h-6" />
              </span>
              <div>
                <h1 className="text-2xl font-bold tracking-tight text-slate-900 flex items-center gap-3">
                  {t('viele.title')}
                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold uppercase tracking-wide">
                    Sage 100 Net 30
                  </span>
                </h1>
                <p className="text-sm text-slate-500 mt-0.5">
                  {t('viele.subtitle')}
                </p>
              </div>
            </div>
          </div>

          {/* Acciones Rápidas */}
          <div className="flex items-center gap-3 flex-wrap">
            <Link
              href={`/admin/compras/viele/print-sheet?storeId=${storeId}`}
              className="inline-flex items-center gap-2 px-4 py-2 bg-white hover:bg-slate-50 text-slate-700 rounded-xl font-semibold text-sm border border-slate-200 transition shadow-sm cursor-pointer"
            >
              <Printer className="w-4 h-4 text-amber-600" />
              {t('viele.print_sheet')}
            </Link>

            <Link
              href="/admin/compras/viele/historial"
              className="inline-flex items-center gap-2 px-4 py-2 bg-white hover:bg-slate-50 text-slate-700 rounded-xl font-semibold text-sm border border-slate-200 transition shadow-sm"
            >
              <History className="w-4 h-4 text-blue-600" />
              {t('viele.history')}
            </Link>
          </div>
        </div>

        {/* Barra de Control: Selector de Tienda, Fecha y Búsqueda */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-5 bg-white p-5 rounded-2xl border border-slate-200 shadow-sm">
          {/* Selector de Tienda */}
          <div>
            <label className="block text-xs font-bold text-slate-600 uppercase tracking-wider mb-1.5 flex items-center justify-between">
              <span>{t('viele.store')}</span>
              {isManager && <Lock className="w-3.5 h-3.5 text-amber-500 inline" />}
            </label>
            {isManager && userStoreId ? (
              <div className="w-full bg-amber-50 border border-amber-300 rounded-xl px-3.5 py-2.5 text-amber-900 font-semibold text-sm cursor-not-allowed flex items-center justify-between shadow-xs">
                <span>🌮 {formatStoreDisplayName(currentStoreAccount?.storeName || Number(storeId))} — Sage: {currentStoreAccount?.sageCustomerCode}</span>
                <Lock className="w-4 h-4 text-amber-600" />
              </div>
            ) : (
              <select
                value={storeId}
                onChange={(e) => {
                  setStoreId(e.target.value);
                  router.push(`/admin/compras/viele?storeId=${e.target.value}`);
                }}
                className="w-full bg-white border border-slate-300 rounded-xl px-3.5 py-2.5 text-slate-900 font-semibold text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 cursor-pointer shadow-sm"
              >
                {allowedStores.map(acc => (
                  <option key={acc.storeId} value={acc.storeId}>
                    🌮 {formatStoreDisplayName(acc.storeName)} — Sage: {acc.sageCustomerCode}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Selector de Fecha de Entrega */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="block text-xs font-bold text-slate-600 uppercase tracking-wider">
                {t('viele.delivery_date')}
              </label>
              {!isTuesday(shipDate) && (
                <button
                  type="button"
                  onClick={() => setShipDate(getNextTuesday())}
                  className="text-[11px] text-amber-600 hover:text-amber-800 font-semibold underline cursor-pointer"
                  title="Restablecer al próximo ciclo habitual de martes"
                >
                  Restablecer a Martes
                </button>
              )}
            </div>
            <UsDateInput
              value={shipDate}
              onChange={(iso) => setShipDate(iso)}
              required
              ariaLabel={t('viele.delivery_date')}
              inputClassName={`w-full bg-white border rounded-xl pl-3.5 pr-9 py-2 text-slate-900 font-semibold text-sm focus:outline-none focus:ring-2 shadow-sm ${
                isTuesday(shipDate)
                  ? 'border-slate-300 focus:ring-emerald-500'
                  : 'border-amber-400 focus:ring-amber-500 bg-amber-50/20'
              }`}
            />
            {!isTuesday(shipDate) && (
              <p className="mt-1.5 text-xs text-amber-700 font-medium flex items-center gap-1.5">
                <span>⚠️</span>
                <span>Entrega modificada para {getDayOfWeekName(shipDate)}</span>
              </p>
            )}
          </div>

          {/* Buscador Rápido */}
          <div>
            <label className="block text-xs font-bold text-slate-600 uppercase tracking-wider mb-1.5">
              Búsqueda Rápida
            </label>
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('viele.search_placeholder')}
                className="w-full bg-white border border-slate-300 rounded-xl pl-10 pr-10 py-2 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 shadow-sm placeholder:text-slate-400"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute right-3 top-2.5 text-slate-400 hover:text-slate-600"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Barra de Estado de Orden Personalizado por Sucursal & Controles Drag & Drop */}
        <div className="mt-4 bg-white px-4 py-3 rounded-2xl border border-slate-200 shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="text-xs font-bold text-slate-600 uppercase tracking-wider">
              Disposición de Almacén:
            </span>
            {hasCustomOrder ? (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-800 border border-amber-200 shadow-xs">
                <span>⭐</span> {t('viele.custom_order_active')} ({currentStoreAccount?.storeName})
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-700 border border-slate-200">
                <span>📋</span> {t('viele.official_order_active')} (Order Guide)
              </span>
            )}
            <span className="text-xs text-slate-400 hidden lg:inline">
              • Arrastra cualquier fila con el mouse para adaptar la lista al recorrido de tu bodega
            </span>
          </div>

          <div className="flex items-center gap-2 self-end sm:self-auto">
            {/* Botón Guardar PARs */}
            <button
              type="button"
              onClick={handleSavePars}
              disabled={isSavingPars || modifiedParsCount === 0}
              className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold transition shadow-xs ${
                modifiedParsCount > 0
                  ? 'bg-amber-600 hover:bg-amber-700 text-white shadow-md ring-2 ring-amber-400/60 animate-pulse cursor-pointer'
                  : 'bg-slate-100 text-slate-400 border border-slate-200 cursor-not-allowed'
              }`}
              title={t('viele.par_input_title')}
            >
              <Save className="w-3.5 h-3.5" />
              {isSavingPars ? t('viele.saving_pars') : modifiedParsCount > 0 ? `${t('viele.save_pars')} (${modifiedParsCount})` : t('viele.save_pars')}
            </button>

            {hasCustomOrder && (
              <button
                type="button"
                onClick={handleResetToOfficialOrder}
                disabled={isSavingCustomOrder}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-50 hover:bg-amber-50 text-slate-700 hover:text-amber-800 rounded-xl text-xs font-bold border border-slate-200 transition shadow-xs cursor-pointer"
                title={t('viele.reset_to_official')}
              >
                <RotateCcw className="w-3.5 h-3.5 text-amber-600" />
                {t('viele.reset_to_official')}
              </button>
            )}
            {isSavingCustomOrder && (
              <span className="text-xs font-bold text-amber-600 animate-pulse flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-amber-500 animate-ping" />
                Guardando orden...
              </span>
            )}
          </div>
        </div>

        {/* Tarjetas Gemelas de Facturación Viele & Sons */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-5">
          {/* Factura 1: Sodas BIB */}
          <div className={`p-4 rounded-2xl border transition-all ${
            summary.sodas.totalCases > 0 
              ? 'bg-gradient-to-br from-indigo-50 to-purple-50/40 border-indigo-200 shadow-sm' 
              : 'bg-white border-slate-200 opacity-85'
          }`}>
            <div className="flex items-center justify-between mb-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-100 text-indigo-800">
                <span className="px-1.5 py-0.5 bg-indigo-200/60 rounded text-[10px] font-black uppercase tracking-wider">BIB</span>
                Factura 1: Sodas (BIB)
              </span>
              <span className="text-xs text-indigo-700 font-semibold">
                {formatNumber(summary.sodas.itemsCount)} SKUs pedidos
              </span>
            </div>
            <div className="flex items-baseline justify-between mt-2">
              <div>
                <span className="text-2xl font-bold text-indigo-950 tabular-nums">
                  {formatCurrency(summary.sodas.grandTotal)}
                </span>
                <span className="block text-[11px] text-slate-500 font-medium">
                  Subtotal: {formatCurrency(summary.sodas.subtotal)} · Tax pendiente de confirmación por V&S
                </span>
              </div>
              <div className="text-right">
                <span className="text-xl font-bold text-indigo-700 tabular-nums">
                  {formatNumber(summary.sodas.totalCases)}
                </span>
                <span className="block text-[10px] uppercase font-semibold text-slate-400">cajas</span>
              </div>
            </div>
          </div>

          {/* Factura 2: Insumos Generales */}
          <div className={`p-4 rounded-2xl border transition-all ${
            summary.general.totalCases > 0 
              ? 'bg-gradient-to-br from-amber-50 to-orange-50/40 border-amber-200 shadow-sm' 
              : 'bg-white border-slate-200 opacity-85'
          }`}>
            <div className="flex items-center justify-between mb-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">
                <span className="px-1.5 py-0.5 bg-amber-200/60 rounded text-[10px] font-black uppercase tracking-wider">GEN</span>
                Factura 2: Insumos Generales
              </span>
              <span className="text-xs text-amber-700 font-semibold">
                {formatNumber(summary.general.itemsCount)} SKUs pedidos
              </span>
            </div>
            <div className="flex items-baseline justify-between mt-2">
              <div>
                <span className="text-2xl font-bold text-amber-950 tabular-nums">
                  {formatCurrency(summary.general.grandTotal)}
                </span>
                <span className="block text-[11px] text-slate-500 font-medium">
                  Subtotal: {formatCurrency(summary.general.subtotal)} · Tax pendiente de confirmación por V&S
                </span>
              </div>
              <div className="text-right">
                <span className="text-xl font-bold text-amber-700 tabular-nums">
                  {formatNumber(summary.general.totalCases)}
                </span>
                <span className="block text-[10px] uppercase font-semibold text-slate-400">cajas</span>
              </div>
            </div>
          </div>

          {/* Factura 3: Total Combinado */}
          <div className={`p-4 rounded-2xl border transition-all ${
            summary.totalCases > 0
              ? 'bg-gradient-to-br from-emerald-50 to-teal-50/40 border-emerald-200 shadow-sm'
              : 'bg-white border-slate-200 opacity-85'
          }`}>
            <div className="flex items-center justify-between mb-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800">
                <span className="px-1.5 py-0.5 bg-emerald-200/60 rounded text-[10px] font-black uppercase tracking-wider">TOTAL</span>
                Total Combinado
              </span>
              <span className="text-[10px] font-semibold uppercase tracking-wider px-2 py-0.5 rounded-md bg-emerald-600 text-white shadow-xs">
                {summary.isSplit ? '2 Facturas Viele & Sons' : '1 Factura Viele & Sons'}
              </span>
            </div>
            <div className="flex items-baseline justify-between mt-2">
              <div>
                <span className="text-2xl font-bold text-emerald-950 tabular-nums">
                  {formatCurrency(summary.grandTotal)}
                </span>
                <span className="block text-[11px] text-slate-500 font-medium">
                  Subtotal productos: {formatCurrency(summary.subtotal)} · Tax confirmado por V&S al enviar
                </span>
              </div>
              <div className="text-right">
                <span className="text-xl font-bold text-emerald-700 tabular-nums">
                  {formatNumber(summary.totalCases)}
                </span>
                <span className="block text-[10px] uppercase font-semibold text-slate-400">cajas totales</span>
              </div>
            </div>
          </div>
        </div>

      </div>

      {/* Banner de Error */}
      {errorMessage && (
        <div className="max-w-7xl mx-auto mb-6 p-4 bg-red-50 border border-red-200 rounded-2xl flex items-center gap-3 text-red-700 shadow-sm">
          <AlertTriangle className="w-5 h-5 text-red-500 shrink-0" />
          <p className="text-sm font-semibold">{errorMessage}</p>
        </div>
      )}

      {/* Tabla Interactiva de Insumos */}
      <div className="max-w-7xl mx-auto bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-sm">
        {loading ? (
          <div className="py-24 text-center text-slate-400">
            <Package className="w-12 h-12 mx-auto animate-bounce mb-3 text-amber-500" />
            <p className="text-base font-bold text-slate-700">Cargando catálogo maestro y niveles PAR de {currentStoreAccount?.storeName}...</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 text-slate-600 text-xs font-bold uppercase tracking-wider border-b border-slate-200">
                  <th className="py-3.5 px-2 w-10 text-center" title={t('viele.drag_handle_title')}>
                    <GripVertical className="w-4 h-4 mx-auto text-slate-400" />
                  </th>
                  <th className="py-3.5 px-3 w-12 text-center">#</th>
                  <th className="py-3.5 px-3 w-16 text-center">{t('viele.table.photo')}</th>
                  <th className="py-3.5 px-3 w-28 text-center">{t('viele.table.sku')}</th>
                  <th className="py-3.5 px-4">{t('viele.table.description')}</th>
                  <th className="py-3.5 px-3 w-24 text-right">{t('viele.table.price')}</th>
                  <th className="py-3.5 px-3 w-20 text-center bg-amber-50/70 text-amber-900">{t('viele.table.par')}</th>
                  <th className="py-3.5 px-3 w-24 text-center bg-slate-100/70 text-slate-700">{t('viele.table.leftover')}</th>
                  <th className="py-3.5 px-3 w-24 text-center bg-blue-50/70 text-blue-800">{t('viele.table.suggested')}</th>
                  <th className="py-3.5 px-4 w-36 text-center bg-emerald-50/70 text-emerald-800">{t('viele.table.final_order')}</th>
                  <th className="py-3.5 px-4 w-28 text-right">{t('viele.table.extended')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredItems.map((item, index) => {
                  // GUARD: Solo renderizar items que existen en el estado real de orderRows.
                  // Previene el bug de "espejismo visual" donde un item se mostraba con PAR/pedido
                  // correcto visualmente, pero no existía en el estado de React y se perdía al enviar.
                  const row = orderRows[item.item_code];
                  if (!row) return null;

                  const isOrdered = row.finalOrder > 0;
                  const extendedAmount = row.finalOrder * item.unit_price;
                  const isDraggingThis = draggedIndex === index;
                  const isDragOverThis = dragOverIndex === index;

                  return (
                    <tr 
                      key={item.item_code}
                      draggable={!searchQuery}
                      onDragStart={(e) => handleDragStart(e, index)}
                      onDragOver={(e) => handleDragOver(e, index)}
                      onDragEnd={handleDragEnd}
                      onDrop={(e) => handleDrop(e, index)}
                      className={`transition-all ${
                        isOrdered ? 'bg-emerald-50/30' : 'hover:bg-slate-50/80'
                      } ${
                        isDragOverThis ? 'border-t-2 border-amber-500 bg-amber-50/60 shadow-inner' : ''
                      } ${
                        isDraggingThis ? 'opacity-30 bg-slate-200' : ''
                      }`}
                    >
                      {/* Agarradera Drag & Drop */}
                      <td
                        className={`py-2.5 px-2 text-center select-none ${
                          searchQuery
                            ? 'cursor-not-allowed opacity-25 text-slate-300'
                            : 'cursor-grab active:cursor-grabbing text-slate-400 hover:text-amber-600'
                        }`}
                        title={searchQuery ? 'Limpia la búsqueda para arrastrar y reordenar' : t('viele.drag_handle_title')}
                      >
                        <GripVertical className="w-4 h-4 mx-auto" />
                      </td>

                      {/* Correlativo */}
                      <td className="py-2.5 px-3 text-center text-xs text-slate-400 tabular-nums font-medium">
                        {index + 1}
                      </td>

                      {/* Miniatura Fotográfica — Clic para vista previa */}
                      <td className="py-2.5 px-4 text-center">
                        <button
                          onClick={() => setImagePreviewItem(item)}
                          className="group relative w-10 h-10 bg-white rounded-lg p-0.5 border border-slate-200 shadow-sm mx-auto flex items-center justify-center overflow-hidden cursor-pointer hover:ring-2 hover:ring-amber-400 hover:border-amber-400 transition-all"
                          title={`${t('viele.image_preview.view_title')} ${item.description}`}
                        >
                          <img
                            src={item.image_file}
                            alt={item.item_code}
                            className="w-full h-full object-contain"
                            onError={(e) => {
                              (e.target as HTMLImageElement).src = '/images/viele/placeholder.png';
                            }}
                          />
                          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/20 transition-colors flex items-center justify-center">
                            <Camera className="w-3.5 h-3.5 text-white opacity-0 group-hover:opacity-100 transition-opacity drop-shadow" />
                          </div>
                        </button>
                      </td>

                      {/* Código SKU */}
                      <td className="py-2.5 px-4 text-center">
                        <span className="font-mono font-bold text-xs px-2.5 py-1 rounded bg-slate-100 text-slate-800 border border-slate-200">
                          {item.item_code}
                        </span>
                      </td>

                      {/* Descripción y UOM */}
                      <td className="py-2.5 px-4">
                        <div className="font-bold text-slate-900 text-sm leading-snug">
                          {item.description}
                        </div>
                        <div className="flex items-center gap-2 mt-0.5">
                          <span className="text-xs text-slate-500 font-semibold uppercase">
                            UOM: <strong className="text-slate-700">{item.uom}</strong>
                          </span>
                          <span className="text-xs text-slate-300">•</span>
                          <span className="text-xs text-slate-500">
                            {item.category}
                          </span>
                        </div>
                      </td>

                      {/* Precio Unitario (Sincronizado automáticamente) */}
                      <td className="py-2.5 px-4 text-right tabular-nums text-slate-700 text-xs font-medium">
                        {formatCurrency(item.unit_price)}
                      </td>

                      {/* Nivel PAR editable con flechas ↑↓ y Enter */}
                      <td className="py-2.5 px-3 text-center bg-amber-50/40">
                        <input
                          type="number"
                          min="0"
                          step="1"
                          data-par-index={index}
                          value={row.isParEmpty ? '' : row.par}
                          onChange={(e) => handleParChange(item.item_code, e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowDown' || e.key === 'Enter') {
                              e.preventDefault();
                              const next = document.querySelector<HTMLInputElement>(
                                `input[data-par-index="${index + 1}"]`
                              );
                              if (next) { next.focus(); next.select(); }
                            } else if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              const prev = document.querySelector<HTMLInputElement>(
                                `input[data-par-index="${index - 1}"]`
                              );
                              if (prev) { prev.focus(); prev.select(); }
                            }
                          }}
                          onFocus={(e) => e.target.select()}
                          placeholder="0"
                          className={`w-16 text-center font-bold tabular-nums py-1.5 rounded-lg text-sm shadow-sm transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 ${
                            (pars[item.item_code] ?? 0) !== row.par
                              ? 'bg-amber-100 text-amber-950 border-2 border-amber-500 font-extrabold shadow-amber-200/50'
                              : 'bg-white text-amber-900 border border-amber-200 hover:border-amber-400'
                          }`}
                          title={t('viele.par_input_title')}
                        />
                      </td>

                      {/* Input Sobrante — Flechas ↑↓ y Enter para navegar rápido */}
                      <td className="py-2.5 px-4 text-center bg-slate-50/50">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          data-leftover-index={index}
                          value={row.leftover}
                          onChange={(e) => handleLeftoverChange(item.item_code, e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowDown' || e.key === 'Enter') {
                              e.preventDefault();
                              const next = document.querySelector<HTMLInputElement>(
                                `input[data-leftover-index="${index + 1}"]`
                              );
                              if (next) { next.focus(); next.select(); }
                            } else if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              const prev = document.querySelector<HTMLInputElement>(
                                `input[data-leftover-index="${index - 1}"]`
                              );
                              if (prev) { prev.focus(); prev.select(); }
                            }
                          }}
                          onFocus={(e) => e.target.select()}
                          placeholder=""
                          className={`w-16 text-center font-bold tabular-nums py-1.5 rounded-lg text-sm shadow-sm transition-all focus:outline-none focus:ring-2 focus:ring-amber-500 ${
                            row.leftover.trim() !== ''
                              ? 'bg-amber-50/60 border-2 border-amber-400 text-slate-900 font-extrabold'
                              : 'bg-white border border-slate-300 text-slate-900'
                          }`}
                        />
                      </td>

                      {/* Sugerido (PAR - Sobrante) */}
                      <td className={`py-2.5 px-4 text-center tabular-nums text-sm ${
                        row.suggested > 0
                          ? 'bg-blue-50/40 text-blue-800 font-bold'
                          : 'bg-slate-50/20 text-slate-400 font-medium'
                      }`}>
                        {row.suggested}
                      </td>

                      {/* Pedido Final (Controles + Input) */}
                      <td className={`py-2.5 px-4 text-center ${isOrdered ? 'bg-emerald-50/30' : 'bg-slate-50/20'}`}>
                        <div className="flex items-center justify-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleFinalOrderChange(item.item_code, row.finalOrder - 1)}
                            className="w-7 h-7 flex items-center justify-center bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold transition border border-slate-300 shadow-sm"
                          >
                            <Minus className="w-3.5 h-3.5" />
                          </button>
                          <input
                            type="number"
                            min="0"
                            value={row.finalOrder}
                            onChange={(e) => handleFinalOrderChange(item.item_code, parseInt(e.target.value) || 0)}
                            className={`w-14 text-center font-bold tabular-nums py-1 rounded-md border text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 shadow-sm ${
                              isOrdered
                                ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                                : 'bg-white text-slate-400 border-slate-300'
                            }`}
                          />
                          <button
                            type="button"
                            onClick={() => handleFinalOrderChange(item.item_code, row.finalOrder + 1)}
                            className="w-7 h-7 flex items-center justify-center bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md font-bold transition border border-slate-300 shadow-sm"
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>

                      {/* Importe Extendido */}
                      <td className={`py-2.5 px-4 text-right tabular-nums text-xs ${
                        isOrdered ? 'font-bold text-slate-900' : 'font-medium text-slate-400'
                      }`}>
                        {formatCurrency(extendedAmount)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Floating Sticky Footer con Resumen y Acciones */}
      <div className="sticky bottom-[70px] lg:bottom-4 z-30 max-w-7xl mx-auto bg-white/95 backdrop-blur-md border border-slate-200 px-4 sm:px-6 py-4 rounded-2xl shadow-xl mt-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          {/* Métricas del Pedido */}
          <div className="flex items-center gap-5 flex-wrap">
            <div>
              <span className="text-xs text-slate-500 uppercase font-bold block">
                {t('viele.summary.ordered_items')}
              </span>
              <span className="text-lg font-bold text-slate-900 tabular-nums">
                {formatNumber(summary.orderedItemsCount)} <span className="text-xs font-normal text-slate-400">/ {formatNumber(catalog.length)}</span>
              </span>
            </div>

            <div className="border-l border-slate-200 pl-5">
              <span className="text-xs text-slate-500 uppercase font-bold block">
                {t('viele.summary.total_cases')}
              </span>
              <span className="text-xl font-bold text-slate-800 tabular-nums">
                {formatNumber(summary.totalCases)} <span className="text-xs font-normal text-slate-500">cajas</span>
              </span>
            </div>

            {/* Factura 1: Sodas */}
            <div className="border-l border-slate-200 pl-5 hidden sm:block">
              <span className="text-[11px] text-indigo-700 uppercase font-bold flex items-center gap-1.5">
                <span className="px-1.5 py-0.2 bg-indigo-100 rounded text-[9px] font-black uppercase">BIB</span>
                Sodas ({formatNumber(summary.sodas.totalCases)} cjs)
              </span>
              <span className="text-base font-bold text-indigo-950 tabular-nums">
                {formatCurrency(summary.sodas.grandTotal)}
              </span>
            </div>

            {/* Factura 2: Insumos */}
            <div className="border-l border-slate-200 pl-5 hidden sm:block">
              <span className="text-[11px] text-amber-700 uppercase font-bold flex items-center gap-1.5">
                <span className="px-1.5 py-0.2 bg-amber-100 rounded text-[9px] font-black uppercase">GEN</span>
                Insumos ({formatNumber(summary.general.totalCases)} cjs)
              </span>
              <span className="text-base font-bold text-amber-950 tabular-nums">
                {formatCurrency(summary.general.grandTotal)}
              </span>
            </div>

            {/* Total Combinado */}
            <div className="border-l border-slate-200 pl-5">
              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-500 uppercase font-bold block">
                  {t('viele.summary.grand_total')}
                </span>
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 uppercase">
                  {summary.isSplit ? '2 Facturas V&S' : '1 Factura V&S'}
                </span>
              </div>
              <span className="text-2xl font-bold text-emerald-700 tabular-nums">
                {formatCurrency(summary.grandTotal)}
              </span>
            </div>
          </div>

          {/* Botones de Acción */}
          <div className="flex items-center gap-3">
            {modifiedParsCount > 0 && (
              <button
                type="button"
                onClick={handleSavePars}
                disabled={loading || isSavingPars || catalog.length === 0}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-bold text-sm rounded-xl shadow-md shadow-amber-600/20 transition cursor-pointer animate-pulse"
                title={t('viele.par_input_title')}
              >
                <Save className="w-4 h-4" />
                {isSavingPars ? t('viele.saving_pars') : `${t('viele.save_pars')} (${modifiedParsCount})`}
              </button>
            )}

            <button
              onClick={handleSaveDraft}
              disabled={loading || isSubmitting || summary.totalCases === 0 || catalog.length === 0}
              className="inline-flex items-center gap-2 px-4 py-2.5 bg-white hover:bg-slate-50 disabled:opacity-50 text-slate-700 font-bold text-sm rounded-xl border border-slate-300 transition shadow-sm cursor-pointer"
            >
              <Save className="w-4 h-4 text-slate-500" />
              {t('viele.save_draft')}
            </button>

            <button
              onClick={() => setIsConfirmModalOpen(true)}
              disabled={loading || isSubmitting || summary.totalCases === 0 || catalog.length === 0}
              className="inline-flex items-center gap-2 px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold text-sm rounded-xl shadow-lg shadow-emerald-600/20 transition cursor-pointer"
            >
              <Send className="w-4 h-4" />
              {t('viele.submit_order')}
            </button>
          </div>
        </div>
      </div>

      {/* Modal de Confirmación de Envío Oficial a Viele & Sons */}
      {isConfirmModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-3 sm:p-4 md:p-6 overflow-hidden">
          <div className="bg-white border border-slate-200 rounded-2xl max-w-xl w-full max-h-[92vh] flex flex-col shadow-2xl text-slate-900 overflow-hidden animate-in fade-in zoom-in-95">
            {/* Header Fijo */}
            <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5 sm:px-6 sm:py-4 bg-white shrink-0">
              <div className="flex items-center gap-3">
                <span className="p-2 bg-emerald-50 text-emerald-600 rounded-xl border border-emerald-200 shadow-sm">
                  <Truck className="w-5 h-5 sm:w-6 sm:h-6" />
                </span>
                <div>
                  <h3 className="text-base sm:text-lg font-bold text-slate-900">
                    {t('viele.modal.confirm_title')}
                  </h3>
                  <p className="text-xs text-slate-500 font-medium">
                    {formatStoreDisplayName(currentStoreAccount?.storeName || Number(storeId))} · Sage 100: {currentStoreAccount?.sageCustomerCode}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsConfirmModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
                aria-label={t('viele.modal.btn_cancel')}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Contenido con Scroll Vertical Interno */}
            <div className="overflow-y-auto px-5 py-4 sm:px-6 sm:py-5 flex-1 min-h-0 space-y-4 text-sm text-slate-700">
              <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                {t('viele.modal.confirm_desc')}
              </p>

              {/* Tarjeta de Resumen Operativo */}
              <div className="bg-slate-50 p-3.5 sm:p-4 rounded-xl border border-slate-200 space-y-2.5 text-xs sm:text-sm">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pb-2 border-b border-slate-200/80">
                  <div>
                    <span className="text-[11px] font-semibold text-slate-500 block uppercase tracking-wider">
                      {t('viele.modal.store_label')}
                    </span>
                    <strong className="text-slate-900 font-bold text-sm">
                      {formatStoreDisplayName(currentStoreAccount?.storeName || Number(storeId))}
                    </strong>
                  </div>
                  <div>
                    <span className="text-[11px] font-semibold text-slate-500 block uppercase tracking-wider">
                      Sage 100 Customer ID:
                    </span>
                    <span className="font-mono text-amber-800 font-bold text-sm">
                      {currentStoreAccount?.sageCustomerCode}
                    </span>
                  </div>
                </div>

                <div className="flex justify-between items-center py-1">
                  <div>
                    <span className="text-[11px] font-semibold text-slate-500 block uppercase tracking-wider">
                      {t('viele.modal.date_label')}
                    </span>
                    <span className="text-sm font-semibold text-slate-900 tabular-nums">
                      {formatUsDate(shipDate)}
                    </span>
                    <span className="text-xs text-slate-500 font-medium ml-1.5">
                      ({formatUsFullDate(shipDate, 'en-US')})
                    </span>
                  </div>
                  {!isTuesday(shipDate) && (
                    <span className="px-2 py-0.5 bg-amber-50 text-amber-800 border border-amber-200 rounded-lg text-xs font-semibold">
                      Entrega especial programada
                    </span>
                  )}
                </div>

                {/* Desglose Dual de Facturación */}
                <div className="pt-2 border-t border-slate-200 space-y-2">
                  {summary.sodas.totalCases > 0 && (
                    <div className="flex items-center justify-between bg-indigo-50/70 p-2.5 rounded-lg border border-indigo-100 text-xs">
                      <span className="font-bold text-indigo-900 flex items-center gap-1.5">
                        <span className="px-1.5 py-0.5 bg-indigo-200/60 rounded text-[10px] font-black uppercase tracking-wider">BIB</span>
                        Factura 1 (Sodas):
                      </span>
                      <div className="text-right tabular-nums">
                        <span className="font-semibold text-indigo-950">{formatNumber(summary.sodas.totalCases)} cajas</span>
                        <span className="text-slate-400 mx-1">•</span>
                        <strong className="text-indigo-700 font-bold">{formatCurrency(summary.sodas.grandTotal)}</strong>
                      </div>
                    </div>
                  )}
                  {summary.general.totalCases > 0 && (
                    <div className="flex items-center justify-between bg-amber-50/70 p-2.5 rounded-lg border border-amber-100 text-xs">
                      <span className="font-bold text-amber-900 flex items-center gap-1.5">
                        <span className="px-1.5 py-0.5 bg-amber-200/60 rounded text-[10px] font-black uppercase tracking-wider">GEN</span>
                        Factura 2 (Insumos Generales):
                      </span>
                      <div className="text-right tabular-nums">
                        <span className="font-semibold text-amber-950">{formatNumber(summary.general.totalCases)} cajas</span>
                        <span className="text-slate-400 mx-1">•</span>
                        <strong className="text-amber-700 font-bold">{formatCurrency(summary.general.grandTotal)}</strong>
                      </div>
                    </div>
                  )}
                  {summary.isSplit && (
                    <p className="text-[11px] text-slate-500 leading-snug px-1">
                      <strong>Protocolo Oficial Viele & Sons:</strong> Se generarán automáticamente 2 órdenes correlativas independientes para emitir facturas separadas de Sodas e Insumos tal como lo requiere el proveedor.
                    </p>
                  )}
                </div>

                <div className="flex justify-between items-center border-t border-slate-200 pt-2">
                  <span className="text-slate-700 font-bold text-sm">{t('viele.modal.total_label')}</span>
                  <div className="text-right">
                    <strong className="text-emerald-700 font-bold tabular-nums text-lg">{formatCurrency(summary.grandTotal)}</strong>
                    <span className="text-xs text-slate-500 font-medium block">
                      {formatNumber(summary.totalCases)} cajas en total
                    </span>
                  </div>
                </div>
              </div>

              {/* Inputs del Comprador */}
              <div className="space-y-3 pt-1">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-bold text-slate-700">
                      {t('viele.modal.buyer_label')}
                    </label>
                    <span className="text-[11px] text-slate-500 font-medium px-2 py-0.5 bg-slate-50 border border-slate-200 rounded">
                      Opcional
                    </span>
                  </div>
                  <input
                    type="text"
                    value={buyerName}
                    onChange={(e) => setBuyerName(e.target.value)}
                    className="w-full bg-white border border-slate-300 rounded-xl px-3.5 py-2 text-slate-900 font-bold font-mono text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 uppercase shadow-sm"
                    placeholder="Dejar en blanco o escribir nombre"
                  />
                  {/* Botones de Comprador Registrado en Viele */}
                  <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                    <span className="text-[10px] text-slate-500 font-semibold">Registrados en Viele & Sons:</span>
                    {(['AFV', 'LEWIS', 'MARK', 'PV'] as const).map(code => (
                      <button
                        key={code}
                        type="button"
                        onClick={() => setBuyerName(code)}
                        className={`px-2 py-0.5 text-xs font-bold rounded-lg transition-colors cursor-pointer ${
                          buyerName === code
                            ? 'bg-amber-500 text-slate-950 font-bold shadow-sm'
                            : 'bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-200'
                        }`}
                      >
                        {code}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    {t('viele.modal.po_label')}
                  </label>
                  <input
                    type="text"
                    value={poNumber}
                    onChange={(e) => setPoNumber(e.target.value)}
                    placeholder="Referencia de orden (opcional)"
                    className="w-full bg-white border border-slate-300 rounded-xl px-3.5 py-2 text-slate-900 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 shadow-sm"
                  />
                  <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                    <span className="text-[10px] text-slate-500 font-semibold">Referencias / Químicos:</span>
                    {(['CHEMICAL', 'MARK / CHEMICAL', 'LEWIS/CHEMICALS', 'PV/ CHEMICAL'] as const).map(refCode => (
                      <button
                        key={refCode}
                        type="button"
                        onClick={() => setPoNumber(refCode)}
                        className={`px-2 py-0.5 text-[11px] font-bold rounded-lg transition-colors cursor-pointer ${
                          poNumber === refCode
                            ? 'bg-emerald-600 text-white font-bold shadow-sm'
                            : 'bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-200'
                        }`}
                      >
                        {refCode}
                      </button>
                    ))}
                  </div>
                  <p className="text-[10px] text-slate-500 mt-1">
                    Si ambos campos se dejan en blanco, el campo Customer PO se enviará vacío a Viele & Sons.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    {t('viele.modal.notes_label')}
                  </label>
                  <textarea
                    rows={2}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Instrucciones de entrega para el chofer..."
                    className="w-full bg-white border border-slate-300 rounded-xl px-3.5 py-2 text-slate-900 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 resize-none shadow-sm"
                  />
                </div>
              </div>
            </div>

            {/* Footer Fijo con Botones Visibles Siempre */}
            <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-5 py-3 sm:px-6 sm:py-3.5 bg-slate-50/95 backdrop-blur-sm shrink-0">
              <div className="flex flex-col text-left">
                <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                  {t('viele.modal.total_label')}
                </span>
                <span className="text-base sm:text-lg font-bold text-emerald-700 tabular-nums">
                  {formatCurrency(summary.grandTotal)}
                  <span className="text-xs font-normal text-slate-500 ml-1.5">
                    ({formatNumber(summary.totalCases)} cajas)
                  </span>
                </span>
              </div>

              <div className="flex items-center gap-2 sm:gap-3">
                <button
                  type="button"
                  onClick={() => setIsConfirmModalOpen(false)}
                  disabled={isSubmitting}
                  className="px-3.5 py-2 text-sm font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 rounded-xl transition cursor-pointer"
                >
                  {t('viele.modal.btn_cancel')}
                </button>

                <button
                  type="button"
                  onClick={handleConfirmLiveSubmit}
                  disabled={isSubmitting}
                  className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold text-sm rounded-xl shadow-lg shadow-emerald-600/20 transition flex items-center gap-2 cursor-pointer shrink-0"
                >
                  {isSubmitting ? (
                    <>
                      <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                      {t('viele.modal.sending')}
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      {t('viele.modal.btn_confirm')}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Éxito al Finalizar Orden */}
      {submitSuccess && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-3 sm:p-4 overflow-hidden">
          <div className="bg-white border border-emerald-200 rounded-2xl max-w-md w-full max-h-[92vh] flex flex-col shadow-2xl text-center text-slate-900 overflow-hidden animate-in fade-in zoom-in-95">
            <div className="overflow-y-auto p-5 sm:p-6 flex-1 min-h-0 space-y-4">
              <div className="w-14 h-14 sm:w-16 sm:h-16 bg-emerald-50 text-emerald-600 border border-emerald-200 rounded-full flex items-center justify-center mx-auto shadow-sm">
                <CheckCircle className="w-8 h-8 sm:w-10 sm:h-10" />
              </div>

              <div>
                <h3 className="text-lg sm:text-xl font-bold text-slate-900 mb-1.5">
                  {t('viele.modal.success_title')}
                </h3>
                <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                  {submitSuccess.split ? (
                    <>
                      Se generaron exitosamente las <strong>2 facturas oficiales</strong> en Viele & Sons:
                    </>
                  ) : (
                    t('viele.modal.success_desc')
                  )}
                </p>
              </div>

              {submitSuccess.split ? (
                <div className="bg-slate-50 p-3.5 sm:p-4 rounded-xl border border-slate-200 text-left space-y-2.5">
                  {/* Factura Sodas */}
                  <div className="p-2.5 sm:p-3 bg-indigo-50/80 rounded-xl border border-indigo-100 flex items-center justify-between">
                    <div>
                      <span className="text-[11px] font-bold text-indigo-900 block flex items-center gap-1">
                        <span className="px-1.5 py-0.5 bg-indigo-200/60 rounded text-[10px] font-black uppercase tracking-wider">BIB</span>
                        Factura 1 (Sodas BIB)
                      </span>
                      <span className="text-base sm:text-lg font-bold text-indigo-950 font-mono">
                        {submitSuccess.orderNumberSodas}
                      </span>
                    </div>
                    <span className="text-sm font-bold tabular-nums text-indigo-700">
                      {formatCurrency(submitSuccess.sodasTotal)}
                    </span>
                  </div>

                  {/* Factura Insumos */}
                  <div className="p-2.5 sm:p-3 bg-amber-50/80 rounded-xl border border-amber-100 flex items-center justify-between">
                    <div>
                      <span className="text-[11px] font-bold text-amber-900 block flex items-center gap-1">
                        <span className="px-1.5 py-0.5 bg-amber-200/60 rounded text-[10px] font-black uppercase tracking-wider">GEN</span>
                        Factura 2 (Insumos Generales)
                      </span>
                      <span className="text-base sm:text-lg font-bold text-amber-950 font-mono">
                        {submitSuccess.orderNumberGeneral}
                      </span>
                    </div>
                    <span className="text-sm font-bold tabular-nums text-amber-700">
                      {formatCurrency(submitSuccess.generalTotal)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between border-t border-slate-200 pt-2 text-xs">
                    <span className="text-slate-500 font-bold">Total Facturado Combinado:</span>
                    <span className="text-sm sm:text-base font-bold tabular-nums text-emerald-700">
                      {formatCurrency(submitSuccess.totalAmount)}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 text-center">
                  <span className="text-xs text-slate-500 uppercase font-bold block mb-1">
                    {t('viele.modal.order_number_label')}
                  </span>
                  <span className="text-xl sm:text-2xl font-bold text-emerald-700 font-mono tracking-wider">
                    {submitSuccess.orderNumber}
                  </span>
                  <div className="text-xs text-slate-500 mt-1">
                    {submitSuccess.isSimulation ? 'Simulación verificada' : 'Confirmada oficialmente en Sage 100'}
                  </div>
                </div>
              )}

              <div className="flex flex-col gap-2 pt-2">
                <Link
                  href="/admin/compras/viele/historial"
                  className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm rounded-xl transition shadow-md shadow-emerald-600/20"
                >
                  {t('viele.modal.btn_view_history')}
                </Link>
                <button
                  type="button"
                  onClick={() => setSubmitSuccess(null)}
                  className="w-full py-2 text-sm font-bold text-slate-500 hover:text-slate-800 transition cursor-pointer"
                >
                  {t('viele.modal.btn_new_order')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* ═══════ MODAL: Vista Previa de Imagen del Producto ═══════ */}
      {imagePreviewItem && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }}>
          <div className="bg-white rounded-2xl shadow-2xl max-w-lg w-full overflow-hidden animate-in fade-in zoom-in-95 duration-200">
            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <div className="flex-1 min-w-0">
                <h3 className="text-lg font-bold text-slate-900 truncate">
                  {imagePreviewItem.description}
                </h3>
                <div className="flex items-center gap-2 mt-0.5">
                  <span className="font-mono font-bold text-xs px-2 py-0.5 rounded bg-slate-200 text-slate-700">
                    {imagePreviewItem.item_code}
                  </span>
                  <span className="text-xs text-slate-500">{imagePreviewItem.category}</span>
                </div>
              </div>
              <button
                onClick={() => { setImagePreviewItem(null); setIsUploadingImage(false); }}
                className="ml-3 p-1.5 rounded-lg hover:bg-slate-200 text-slate-400 hover:text-slate-600 transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Imagen Grande */}
            <div className="p-6 flex items-center justify-center bg-white" style={{ minHeight: 280 }}>
              <img
                src={imagePreviewItem.image_file + '?t=' + Date.now()}
                alt={imagePreviewItem.description}
                className="max-w-full max-h-72 object-contain rounded-xl border border-slate-100 shadow-sm"
                onError={(e) => {
                  (e.target as HTMLImageElement).src = '/images/viele/placeholder.png';
                }}
              />
            </div>

            {/* Controles */}
            <div className="px-6 py-4 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-3">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="hidden"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file || !imagePreviewItem) return;

                  // Validate size
                  if (file.size > 5 * 1024 * 1024) {
                    alert(t('viele.image_preview.file_too_large'));
                    return;
                  }

                  setIsUploadingImage(true);
                  try {
                    const formData = new FormData();
                    formData.append('itemCode', imagePreviewItem.item_code);
                    formData.append('file', file);

                    const res = await fetch('/api/viele/update-image', {
                      method: 'POST',
                      headers: getAuthHeaders(),
                      body: formData
                    });
                    const data = await res.json();

                    if (data.success) {
                      // Update the catalog in state with new image URL
                      setCatalog(prev => prev.map(c =>
                        c.item_code === imagePreviewItem.item_code
                          ? { ...c, image_file: data.imageUrl }
                          : c
                      ));
                      // Update the preview item
                      setImagePreviewItem(prev => prev ? { ...prev, image_file: data.imageUrl } : null);
                    } else {
                      alert(`Error: ${data.error}`);
                    }
                  } catch (err) {
                    console.error('Upload error:', err);
                    alert(t('viele.image_preview.upload_error'));
                  } finally {
                    setIsUploadingImage(false);
                    // Reset file input
                    if (fileInputRef.current) fileInputRef.current.value = '';
                  }
                }}
              />
              <button
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploadingImage}
                className="flex items-center gap-2 px-4 py-2.5 bg-amber-500 hover:bg-amber-600 disabled:bg-slate-300 text-white font-bold text-sm rounded-xl transition-colors cursor-pointer shadow-sm"
              >
                {isUploadingImage ? (
                  <>
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    {t('viele.image_preview.uploading')}
                  </>
                ) : (
                  <>
                    <Upload className="w-4 h-4" />
                    {t('viele.image_preview.change_btn')}
                  </>
                )}
              </button>
              <button
                onClick={() => { setImagePreviewItem(null); setIsUploadingImage(false); }}
                className="px-4 py-2.5 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold text-sm rounded-xl transition-colors cursor-pointer"
              >
                {t('viele.image_preview.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function VieleOrderPage() {
  return (
    <ProtectedRoute allowedRoles={['admin', 'supervisor', 'manager', 'asistente']}>
      <Suspense fallback={<div className="p-8 text-center text-slate-500">Cargando pedido...</div>}>
        <VieleOrderContent />
      </Suspense>
    </ProtectedRoute>
  );
}
