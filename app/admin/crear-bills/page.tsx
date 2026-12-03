/**
 * @module CrearBillsPage
 * @description Módulo administrativo para la sincronización y creación automática de Bills en QuickBooks Online
 *              a partir de:
 *              1) Invoices emitidos por La Bodega Central (Warehouse) a las tiendas.
 *              2) Las 3 facturas semanales de Viele & Sons (Sodas, Insumos Generales y Químicos Imperial Chemical)
 *                 sincronizadas desde el portal Wholesail.
 * 
 * @businessRules
 * - Pestaña 1: La Bodega Central (Warehouse):
 *   - Vendor: "Tacos El Gavilan - Warehouse" (ID: 116)
 *   - Terms: "15" (Net 30)
 *   - Cuenta Contable: "50010 COGS Purchases:Prep Foods" (ID: 71)
 * - Pestaña 2: Viele & Sons (Wholesail):
 *   - Vendor: "Viele & Sons" (ID: 1)
 *   - Terms: "Net 60" (ID: 4, DueDate = TxnDate + 60 días)
 *   - DocNumber: Número de factura de Wholesail sin el sufijo '-IN' (ej. 'W150396-IN' -> 'W150396', '5031164-IN' -> '5031164')
 *   - Cuentas Contables automáticas:
 *     * Sodas (BIB 5 Gal) -> "50001 COGS Purchases:Beverages" (ID: 103)
 *     * Insumos Generales -> "53050 Restaurant Supplies" (ID: 22), con split automático de Cloro ('3BLEA')
 *       hacia "51170 Janitorial Supplies" (ID: 79)
 *     * Químicos (Imperial Chemical / 50xxxxx / PO CHEMICAL) -> "51170 Janitorial Supplies" (ID: 79)
 * 
 * @dataFlow
 * - UI -> /api/quickbooks/bills (Warehouse) & /api/quickbooks/viele-bills (Viele & Sons / Wholesail) -> QuickBooks Online API v3
 * 
 * @notes
 * - Soporta filtrado por tienda, categoría, fechas, estado (Todos, Pendientes, Creados) y búsqueda por número o monto.
 * - Validación estricta anti-duplicados para evitar registrar dos veces el mismo gasto.
 * - [2026-12-02] Carga diferida (lazy-load) de pestaña Bodega, banner QBO 401 compartido con Viele & Sons,
 *   AbortController + secuencia anti-race, candado síncrono anti-doble-clic, popup OAuth endurecido (e.origin + cleanup),
 *   feedback de fallos parciales con variante warning, validación de fechas y cumplimiento visual SM TEG + i18n 100%.
 */

'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
    Receipt, RefreshCw, CheckCircle2, Clock, Search, Store,
    Calendar, ExternalLink, ShieldCheck, X,
    Building2, CheckSquare, Square, DollarSign, Eye, AlertCircle,
    Check, AlertTriangle, ChevronUp, ChevronDown, ArrowUpDown, Truck
} from 'lucide-react';
import { useLanguage } from '@/lib/i18n';
import { WarehouseInvoiceRecord, STORE_QB_MAPPINGS } from '@/types/quickbooks-bills';
import { compareStoreNamesAlphabetically, formatStoreDisplayName, sortStoresAlphabetically } from '@/lib/store-display';
import VieleWholesailBillsTab from '@/components/quickbooks/VieleWholesailBillsTab';

export type SortKey = 'docNumber' | 'txnDate' | 'dueDate' | 'storeName' | 'totalAmount' | 'hasBill';

export interface SortConfig {
    key: SortKey;
    direction: 'asc' | 'desc';
}

const currencyFormatter = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2
});

export function formatCurrency(val: number): string {
    return currencyFormatter.format(val || 0);
}

/**
 * Formatea una fecha ISO (YYYY-MM-DD) al estándar de Los Angeles, USA: MM-DD-YYYY (mm-dd-aaaa).
 */
export function formatLaDate(dateStr: string | null | undefined): string {
    if (!dateStr) return '';
    const clean = String(dateStr).trim().split('T')[0];
    const parts = clean.split('-');
    if (parts.length === 3 && parts[0].length === 4) {
        const [yyyy, mm, dd] = parts;
        return `${mm.padStart(2, '0')}-${dd.padStart(2, '0')}-${yyyy}`;
    }
    const slashParts = clean.split('/');
    if (slashParts.length === 3 && slashParts[2].length === 4) {
        const [mm, dd, yyyy] = slashParts;
        return `${mm.padStart(2, '0')}-${dd.padStart(2, '0')}-${yyyy}`;
    }
    return clean;
}

/**
 * Permite buscar fechas por formato ISO (YYYY-MM-DD), guiones LA (MM-DD-YYYY) o diagonales (MM/DD/YYYY).
 */
function matchesDateSearch(dateStr: string | null | undefined, term: string): boolean {
    if (!dateStr || !term) return false;
    const raw = String(dateStr).toLowerCase();
    const laDash = formatLaDate(dateStr).toLowerCase();
    const laSlash = laDash.replace(/-/g, '/');
    return raw.includes(term) || laDash.includes(term) || laSlash.includes(term);
}

export default function CrearBillsPage() {
    const { t } = useLanguage();

    const [activeProviderTab, setActiveProviderTab] = useState<'warehouse' | 'viele'>('viele');
    const [invoices, setInvoices] = useState<WarehouseInvoiceRecord[]>([]);

    const [isLoading, setIsLoading] = useState<boolean>(false);
    const [isSyncing, setIsSyncing] = useState<boolean>(false);
    const [selectedStore, setSelectedStore] = useState<string>('all');
    const [selectedStatus, setSelectedStatus] = useState<'all' | 'pending' | 'created'>('all');
    const [searchTerm, setSearchTerm] = useState<string>('');
    const [selectedDocNumbers, setSelectedDocNumbers] = useState<Set<string>>(new Set());

    // Sorting state (Default: by Store and by Date)
    const [sortConfig, setSortConfig] = useState<SortConfig>({
        key: 'storeName',
        direction: 'asc'
    });

    // Modals
    const [confirmModal, setConfirmModal] = useState<{
        isOpen: boolean;
        invoice?: WarehouseInvoiceRecord;
        billDate?: string;
        dueDate?: string;
    }>({ isOpen: false });

    const [batchModal, setBatchModal] = useState<{
        isOpen: boolean;
    }>({ isOpen: false });

    const [viewBillModal, setViewBillModal] = useState<{
        isOpen: boolean;
        invoice?: WarehouseInvoiceRecord;
    }>({ isOpen: false });

    const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
    const [isAuthError, setIsAuthError] = useState<boolean>(false);
    const [vieleReloadTrigger, setVieleReloadTrigger] = useState<number>(0);
    const [toastMessage, setToastMessage] = useState<{
        type: 'success' | 'warning' | 'error';
        text: string;
    } | null>(null);

    // Request sequence / abort control, synchronous locks, lazy-load guard & OAuth listener cleanup
    const reqSeqRef = useRef<number>(0);
    const abortRef = useRef<AbortController | null>(null);
    const submitLockRef = useRef<boolean>(false);
    const hasLoadedWarehouseRef = useRef<boolean>(false);
    const activeProviderTabRef = useRef<'warehouse' | 'viele'>(activeProviderTab);
    const oauthCleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        activeProviderTabRef.current = activeProviderTab;
    }, [activeProviderTab]);

    // Auto-dismiss toast (longer window for warning/error feedback)
    useEffect(() => {
        if (toastMessage) {
            const delayMs = toastMessage.type === 'success' ? 5000 : 8000;
            const timer = setTimeout(() => setToastMessage(null), delayMs);
            return () => clearTimeout(timer);
        }
    }, [toastMessage]);

    // Cleanup abort controller and OAuth popup listener on unmount
    useEffect(() => {
        return () => {
            abortRef.current?.abort();
            oauthCleanupRef.current?.();
        };
    }, []);

    // Fetch Warehouse invoices and bills from API with AbortController + sequence counter
    const loadData = async (options: { isManualSync?: boolean; silentToast?: boolean } = {}) => {
        const { isManualSync = false, silentToast = false } = options;

        abortRef.current?.abort();
        const controller = new AbortController();
        abortRef.current = controller;
        const reqId = ++reqSeqRef.current;

        try {
            if (isManualSync) setIsSyncing(true);
            else setIsLoading(true);

            const res = await fetch('/api/quickbooks/bills?limit=150', {
                signal: controller.signal
            });
            const data = await res.json().catch(() => null);
            if (reqId !== reqSeqRef.current) return;

            if (!res.ok || !data?.success) {
                const errMsg = data?.error || `HTTP ${res.status}: ${t('create_bills.error_load_warehouse')}`;
                if (data?.isAuthError || res.status === 401) {
                    setIsAuthError(true);
                }
                throw new Error(errMsg);
            }

            setIsAuthError(false);
            if (Array.isArray(data.invoices)) {
                setInvoices(data.invoices);
                if (isManualSync && !silentToast) {
                    setToastMessage({
                        type: 'success',
                        text: t('create_bills.toast_synced')
                    });
                }
            }
        } catch (err: any) {
            if (err?.name === 'AbortError' || reqId !== reqSeqRef.current) return;
            console.error('Error loading bills data:', err);
            setToastMessage({
                type: 'error',
                text: err?.message || t('create_bills.error_connection')
            });
        } finally {
            if (reqId === reqSeqRef.current) {
                setIsLoading(false);
                setIsSyncing(false);
            }
        }
    };

    // Handle OAuth reconnect popup (strict origin check, blocked-popup warning & closed-window cleanup)
    const handleReconnectQuickBooks = () => {
        oauthCleanupRef.current?.();

        const width = 600;
        const height = 700;
        const left = (window.screen.width - width) / 2;
        const top = (window.screen.height - height) / 2;

        const popup = window.open(
            '/api/integrations/quickbooks/auth',
            'qb_auth_popup',
            `width=${width},height=${height},left=${left},top=${top}`
        );

        if (!popup || popup.closed) {
            setToastMessage({
                type: 'warning',
                text: t('create_bills.error_popup_blocked')
            });
            return;
        }

        let pollTimer: ReturnType<typeof setInterval> | null = null;

        const cleanup = () => {
            window.removeEventListener('message', handleMessage);
            if (pollTimer !== null) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
            if (oauthCleanupRef.current === cleanup) {
                oauthCleanupRef.current = null;
            }
        };

        const handleMessage = (e: MessageEvent) => {
            if (e.origin !== window.location.origin) return;
            if (e.data === 'qb_authorized') {
                cleanup();
                setIsAuthError(false);
                if (activeProviderTabRef.current === 'warehouse') {
                    hasLoadedWarehouseRef.current = true;
                    loadData({ isManualSync: true });
                } else {
                    setVieleReloadTrigger((prev) => prev + 1);
                }
            }
        };

        window.addEventListener('message', handleMessage);
        pollTimer = setInterval(() => {
            if (popup.closed) {
                cleanup();
            }
        }, 500);

        oauthCleanupRef.current = cleanup;
    };

    // Lazy-load Warehouse tab only when activated (avoids unnecessary QBO call on default 'viele' mount)
    useEffect(() => {
        if (activeProviderTab === 'warehouse' && !hasLoadedWarehouseRef.current) {
            hasLoadedWarehouseRef.current = true;
            loadData({ isManualSync: false });
        }
    }, [activeProviderTab]);

    // Clear batch selection when store, status, or search changes to prevent submitting hidden/stale rows
    useEffect(() => {
        setSelectedDocNumbers(new Set());
    }, [selectedStore, selectedStatus, searchTerm]);

    // Global Escape key listener to close modals
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !isSubmitting) {
                if (confirmModal.isOpen) setConfirmModal({ isOpen: false });
                if (batchModal.isOpen) setBatchModal({ isOpen: false });
                if (viewBillModal.isOpen) setViewBillModal({ isOpen: false });
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [confirmModal.isOpen, batchModal.isOpen, viewBillModal.isOpen, isSubmitting]);

    // Invoices scoped to selected store (for reactive KPIs)
    const storeInvoices = useMemo(() => {
        if (selectedStore === 'all') return invoices;
        return invoices.filter((inv) => inv.storeId === selectedStore || (inv.storeName || '').toLowerCase() === selectedStore.toLowerCase());
    }, [invoices, selectedStore]);

    // Dynamic reactive summary based on current store selection
    const displaySummary = useMemo(() => {
        let pendingCount = 0;
        let createdCount = 0;
        let pendingAmount = 0;
        let createdAmount = 0;
        let totalAmount = 0;

        for (const inv of storeInvoices) {
            const amt = Number(inv.totalAmount) || 0;
            totalAmount += amt;
            if (inv.hasBill) {
                createdCount++;
                createdAmount += amt;
            } else {
                pendingCount++;
                pendingAmount += amt;
            }
        }

        return {
            totalCount: storeInvoices.length,
            pendingCount,
            createdCount,
            pendingAmount: Math.round(pendingAmount * 100) / 100,
            createdAmount: Math.round(createdAmount * 100) / 100,
            totalAmount: Math.round(totalAmount * 100) / 100
        };
    }, [storeInvoices]);

    // Filtered invoices
    const filteredInvoices = useMemo(() => {
        return invoices.filter((inv) => {
            // Filter by store
            if (selectedStore !== 'all') {
                if (inv.storeId !== selectedStore && (inv.storeName || '').toLowerCase() !== selectedStore.toLowerCase()) {
                    return false;
                }
            }

            // Filter by status
            if (selectedStatus === 'pending' && inv.hasBill) return false;
            if (selectedStatus === 'created' && !inv.hasBill) return false;

            // Search filter with flexible syntax (#, $, commas)
            if (searchTerm.trim() !== '') {
                const term = searchTerm.toLowerCase().replace(/[#$,]/g, '').trim();
                const docClean = (inv.docNumber || '').toLowerCase().replace(/#/g, '');
                const matchDoc = docClean.includes(term);
                const matchStore =
                    (inv.storeName || '').toLowerCase().includes(term) ||
                    formatStoreDisplayName(inv.storeName).toLowerCase().includes(term);
                const matchCustomer = (inv.customerName || '').toLowerCase().includes(term);
                const rawAmt = (inv.totalAmount ?? 0).toString();
                const formattedAmt = formatCurrency(inv.totalAmount ?? 0).toLowerCase().replace(/[$,]/g, '');
                const matchAmount = rawAmt.includes(term) || formattedAmt.includes(term);
                const matchDate = matchesDateSearch(inv.txnDate, term) || matchesDateSearch(inv.dueDate, term);
                const matchBill = inv.bill ? (
                    (inv.bill.billId || '').toLowerCase().includes(term) ||
                    (inv.bill.docNumber || '').toLowerCase().includes(term)
                ) : false;

                if (!matchDoc && !matchStore && !matchCustomer && !matchAmount && !matchDate && !matchBill) {
                    return false;
                }
            }

            return true;
        });
    }, [invoices, selectedStore, selectedStatus, searchTerm]);

    // Request column sorting toggle
    const requestSort = (key: SortKey) => {
        setSortConfig((prev) => {
            if (prev.key === key) {
                return {
                    key,
                    direction: prev.direction === 'asc' ? 'desc' : 'asc'
                };
            }
            const initialDirection: 'asc' | 'desc' =
                key === 'storeName' || key === 'dueDate' || key === 'hasBill' ? 'asc' : 'desc';
            return { key, direction: initialDirection };
        });
    };

    // Sorted invoices with multi-level sorting (Default: Store A-Z, then Date)
    const sortedInvoices = useMemo(() => {
        const list = [...filteredInvoices];
        return list.sort((a, b) => {
            const dir = sortConfig.direction === 'asc' ? 1 : -1;

            if (sortConfig.key === 'storeName') {
                const storeCmp = compareStoreNamesAlphabetically(a.storeName, b.storeName);
                if (storeCmp !== 0) return storeCmp * dir;
                // Secondary sort by txnDate (chronological within store)
                const dateCmp = (a.txnDate || '').localeCompare(b.txnDate || '');
                if (dateCmp !== 0) return dateCmp * dir;
                // Tertiary sort by docNumber
                const numA = parseInt((a.docNumber || '').replace(/\D/g, ''), 10) || 0;
                const numB = parseInt((b.docNumber || '').replace(/\D/g, ''), 10) || 0;
                return (numA - numB) * dir;
            }

            if (sortConfig.key === 'txnDate') {
                const dateCmp = (a.txnDate || '').localeCompare(b.txnDate || '');
                if (dateCmp !== 0) return dateCmp * dir;
                // Secondary: storeName
                const storeCmp = compareStoreNamesAlphabetically(a.storeName, b.storeName);
                if (storeCmp !== 0) return storeCmp;
                const numA = parseInt((a.docNumber || '').replace(/\D/g, ''), 10) || 0;
                const numB = parseInt((b.docNumber || '').replace(/\D/g, ''), 10) || 0;
                return (numA - numB) * dir;
            }

            if (sortConfig.key === 'dueDate') {
                const dueCmp = (a.dueDate || '').localeCompare(b.dueDate || '');
                if (dueCmp !== 0) return dueCmp * dir;
                return compareStoreNamesAlphabetically(a.storeName, b.storeName);
            }

            if (sortConfig.key === 'docNumber') {
                const numA = parseInt((a.docNumber || '').replace(/\D/g, ''), 10) || 0;
                const numB = parseInt((b.docNumber || '').replace(/\D/g, ''), 10) || 0;
                if (numA !== numB) return (numA - numB) * dir;
                return (a.docNumber || '').localeCompare(b.docNumber || '') * dir;
            }

            if (sortConfig.key === 'totalAmount') {
                const diff = (Number(a.totalAmount) || 0) - (Number(b.totalAmount) || 0);
                if (diff !== 0) return diff * dir;
                return compareStoreNamesAlphabetically(a.storeName, b.storeName);
            }

            if (sortConfig.key === 'hasBill') {
                const valA = a.hasBill ? 1 : 0;
                const valB = b.hasBill ? 1 : 0;
                if (valA !== valB) return (valA - valB) * dir;
                const storeCmp = compareStoreNamesAlphabetically(a.storeName, b.storeName);
                if (storeCmp !== 0) return storeCmp;
                return (a.txnDate || '').localeCompare(b.txnDate || '');
            }

            return 0;
        });
    }, [filteredInvoices, sortConfig]);

    // Strictly pending selected invoices (re-verifies !hasBill after any refresh)
    const selectedPendingInvoices = useMemo(() => {
        return invoices.filter((inv) => !inv.hasBill && selectedDocNumbers.has(inv.docNumber));
    }, [invoices, selectedDocNumbers]);

    // Total accumulated amount of currently selected pending batch
    const selectedTotalAmount = useMemo(() => {
        const sum = selectedPendingInvoices.reduce((acc, inv) => acc + (Number(inv.totalAmount) || 0), 0);
        return Math.round(sum * 100) / 100;
    }, [selectedPendingInvoices]);

    const MAX_BATCH_SIZE = 50;

    const visiblePendingInvoices = useMemo(() => {
        return sortedInvoices.filter((inv) => !inv.hasBill);
    }, [sortedInvoices]);

    const selectableVisiblePending = useMemo(() => {
        return visiblePendingInvoices.slice(0, MAX_BATCH_SIZE);
    }, [visiblePendingInvoices]);

    const allVisiblePendingSelected = useMemo(() => {
        return (
            selectableVisiblePending.length > 0 &&
            selectableVisiblePending.every((inv) => selectedDocNumbers.has(inv.docNumber))
        );
    }, [selectableVisiblePending, selectedDocNumbers]);

    // List of unique stores from mapping
    const storeOptions = useMemo(() => {
        return sortStoresAlphabetically(
            Object.values(STORE_QB_MAPPINGS).map((m) => ({
                id: m.storeId,
                name: formatStoreDisplayName(m.storeName)
            })),
            (s) => s.name
        );
    }, []);

    // Handle single bill creation
    const handleOpenConfirmSingle = (inv: WarehouseInvoiceRecord) => {
        const safeBillDate = inv.txnDate || '';
        const safeDueDate = inv.dueDate && safeBillDate && inv.dueDate >= safeBillDate ? inv.dueDate : safeBillDate;
        setConfirmModal({
            isOpen: true,
            invoice: inv,
            billDate: safeBillDate,
            dueDate: safeDueDate
        });
    };

    const handleConfirmSingleCreate = async () => {
        if (!confirmModal.invoice || confirmModal.invoice.hasBill || submitLockRef.current) return;

        const billDateVal = (confirmModal.billDate || '').trim();
        const dueDateVal = (confirmModal.dueDate || '').trim();
        if (!billDateVal || !dueDateVal) {
            setToastMessage({
                type: 'warning',
                text: t('create_bills.error_date_required')
            });
            return;
        }
        if (dueDateVal < billDateVal) {
            setToastMessage({
                type: 'warning',
                text: t('create_bills.error_invalid_dates')
            });
            return;
        }

        submitLockRef.current = true;
        setIsSubmitting(true);
        const docNumber = confirmModal.invoice.docNumber;

        try {
            const res = await fetch('/api/quickbooks/bills', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    invoiceDocNumbers: [docNumber],
                    customOptions: {
                        billDate: billDateVal,
                        dueDate: dueDateVal
                    }
                })
            });

            const data = await res.json().catch(() => null);
            if (data?.isAuthError || res.status === 401) {
                setIsAuthError(true);
            }

            if (res.ok && data?.success && data?.results?.[0]?.success) {
                const createdBill = data.results[0].bill;
                setIsAuthError(false);
                setToastMessage({
                    type: 'success',
                    text: t('create_bills.success_single').replace('{id}', String(createdBill?.Id || docNumber))
                });
                setConfirmModal({ isOpen: false });

                // Deselect if it was selected in batch
                setSelectedDocNumbers((prev) => {
                    const next = new Set(prev);
                    next.delete(docNumber);
                    return next;
                });

                // Update local state directly
                setInvoices((prev) =>
                    prev.map((item) =>
                        item.docNumber === docNumber
                            ? {
                                  ...item,
                                  hasBill: true,
                                  bill: {
                                      billId: String(createdBill?.Id || ''),
                                      docNumber: createdBill?.DocNumber || item.docNumber,
                                      txnDate: createdBill?.TxnDate || billDateVal,
                                      dueDate: createdBill?.DueDate || dueDateVal,
                                      totalAmount:
                                          createdBill?.TotalAmt !== undefined && createdBill?.TotalAmt !== null
                                              ? Number(createdBill.TotalAmt)
                                              : item.totalAmount,
                                      createdAt: new Date().toISOString(),
                                      vendorName: createdBill?.VendorRef?.name || 'Tacos El Gavilan - Warehouse',
                                      departmentName: createdBill?.DepartmentRef?.name
                                  }
                              }
                            : item
                    )
                );
            } else {
                setToastMessage({
                    type: 'error',
                    text: data?.results?.[0]?.error || data?.error || t('create_bills.error_create_single')
                });
            }
        } catch (err: any) {
            setToastMessage({
                type: 'error',
                text: err?.message || t('create_bills.error_request_qb')
            });
        } finally {
            submitLockRef.current = false;
            setIsSubmitting(false);
        }
    };

    // Handle batch selection (capped at backend MAX_BATCH_SIZE = 50)
    const toggleSelectDocNumber = (doc: string) => {
        setSelectedDocNumbers((prev) => {
            const next = new Set(prev);
            if (next.has(doc)) {
                next.delete(doc);
            } else if (next.size < MAX_BATCH_SIZE) {
                next.add(doc);
            }
            return next;
        });
    };

    const handleSelectAllVisiblePending = () => {
        if (visiblePendingInvoices.length === 0) return;

        setSelectedDocNumbers((prev) => {
            if (allVisiblePendingSelected) {
                const next = new Set(prev);
                visiblePendingInvoices.forEach((inv) => next.delete(inv.docNumber));
                return next;
            }
            return new Set(selectableVisiblePending.map((inv) => inv.docNumber));
        });
    };

    const handleConfirmBatchCreate = async () => {
        const pendingDocNumbers = selectedPendingInvoices.map((inv) => inv.docNumber);
        if (pendingDocNumbers.length === 0 || submitLockRef.current) return;

        submitLockRef.current = true;
        setIsSubmitting(true);

        try {
            const res = await fetch('/api/quickbooks/bills', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    invoiceDocNumbers: pendingDocNumbers
                })
            });

            const data = await res.json().catch(() => null);
            const authExpired = Boolean(data?.isAuthError || res.status === 401);
            if (authExpired) {
                setIsAuthError(true);
            }

            if (!Array.isArray(data?.results)) {
                setToastMessage({
                    type: 'error',
                    text: data?.error || t('create_bills.error_batch_empty_response')
                });
                return;
            }

            const results = data.results as Array<{ docNumber?: string; success?: boolean; error?: string }>;
            const successfulResults = results.filter((r) => r.success);
            const failedResults = results.filter((r) => !r.success);
            const successCount = successfulResults.length;
            const failCount = failedResults.length;
            const firstError = failedResults[0]?.error || data?.error || t('create_bills.error_batch');

            if (!res.ok && successCount === 0) {
                setToastMessage({
                    type: 'error',
                    text: firstError
                });
                return;
            }

            if (successCount > 0 && failCount > 0) {
                setToastMessage({
                    type: 'warning',
                    text: t('create_bills.partial_batch_toast')
                        .replace('{success}', String(successCount))
                        .replace('{failed}', String(failCount))
                        .replace('{detail}', firstError)
                });
                setSelectedDocNumbers(new Set());
                setBatchModal({ isOpen: false });
                if (!authExpired) {
                    await loadData({ isManualSync: true, silentToast: true });
                }
            } else if (successCount > 0) {
                if (!authExpired) {
                    setIsAuthError(false);
                }
                setToastMessage({
                    type: 'success',
                    text: t('create_bills.success_batch').replace('{success}', String(successCount))
                });
                setSelectedDocNumbers(new Set());
                setBatchModal({ isOpen: false });
                if (!authExpired) {
                    await loadData({ isManualSync: true, silentToast: true });
                }
            } else {
                setToastMessage({
                    type: 'error',
                    text: firstError
                });
            }
        } catch (err: any) {
            setToastMessage({
                type: 'error',
                text: err?.message || t('create_bills.error_batch_request')
            });
        } finally {
            submitLockRef.current = false;
            setIsSubmitting(false);
        }
    };

    return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 p-4 md:p-8 space-y-6">
            {/* TOAST FEEDBACK */}
            {toastMessage && (
                <div
                    role="status"
                    className={`fixed bottom-6 right-6 z-50 flex items-center gap-3 px-5 py-3.5 rounded-xl shadow-2xl border text-sm font-medium max-w-lg transition-all transform animate-in slide-in-from-bottom-5 ${
                        toastMessage.type === 'success'
                            ? 'bg-emerald-600 text-white border-emerald-500 shadow-emerald-500/20'
                            : toastMessage.type === 'warning'
                              ? 'bg-amber-600 text-white border-amber-500 shadow-amber-500/20'
                              : 'bg-rose-600 text-white border-rose-500 shadow-rose-500/20'
                    }`}
                >
                    {toastMessage.type === 'success' ? (
                        <CheckCircle2 className="w-5 h-5 flex-shrink-0" />
                    ) : toastMessage.type === 'warning' ? (
                        <AlertTriangle className="w-5 h-5 flex-shrink-0" />
                    ) : (
                        <AlertCircle className="w-5 h-5 flex-shrink-0" />
                    )}
                    <span>{toastMessage.text}</span>
                    <button
                        onClick={() => setToastMessage(null)}
                        aria-label={t('create_bills.aria_close_toast')}
                        className="ml-2 hover:opacity-75 cursor-pointer"
                    >
                        <X className="w-4 h-4" />
                    </button>
                </div>
            )}

            {/* HEADER */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-white dark:bg-slate-900 p-6 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm">
                <div className="space-y-1">
                    <div className="flex items-center gap-3">
                        <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-xl border border-emerald-200/60 dark:border-emerald-800/60">
                            <Receipt className="w-6 h-6" />
                        </div>
                        <div>
                            <h1 className="text-2xl font-bold text-slate-900 dark:text-white tracking-tight flex items-center gap-2.5">
                                {t('create_bills.title')}
                                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                    QuickBooks Online
                                </span>
                            </h1>
                            <p className="text-sm text-slate-500 dark:text-slate-400">
                                {t('create_bills.subtitle')}
                            </p>
                        </div>
                    </div>
                </div>

                <div className="flex items-center gap-3">
                    {activeProviderTab === 'warehouse' && (
                        <button
                            onClick={() => loadData({ isManualSync: true })}
                            disabled={isSyncing || isLoading}
                            className="inline-flex items-center gap-2 px-4 py-2.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700/80 text-slate-700 dark:text-slate-200 text-sm font-semibold rounded-xl transition-all border border-slate-200 dark:border-slate-700 shadow-sm disabled:opacity-50 cursor-pointer"
                        >
                            <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin text-emerald-600' : ''}`} />
                            <span>{isSyncing ? t('create_bills.syncing') : t('create_bills.sync_btn')}</span>
                        </button>
                    )}
                </div>
            </div>

            {/* PROVIDER TABS: LA BODEGA vs VIELE & SONS (WHOLESAIL) */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <button
                    onClick={() => setActiveProviderTab('warehouse')}
                    className={`p-4 rounded-2xl border text-left transition-all flex items-center gap-3.5 cursor-pointer ${
                        activeProviderTab === 'warehouse'
                            ? 'bg-emerald-600 text-white border-emerald-500 shadow-lg shadow-emerald-600/15'
                            : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 border-slate-200/80 dark:border-slate-800 hover:border-emerald-300 dark:hover:border-emerald-700'
                    }`}
                >
                    <div
                        className={`p-3 rounded-xl shrink-0 ${
                            activeProviderTab === 'warehouse'
                                ? 'bg-white/20 text-white'
                                : 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400'
                        }`}
                    >
                        <Store className="w-5 h-5" />
                    </div>
                    <div>
                        <div className="font-bold text-sm flex items-center gap-2">
                            <span>{t('create_bills.tab_warehouse')}</span>
                            <span
                                className={`text-[10px] font-mono px-2 py-0.5 rounded-full ${
                                    activeProviderTab === 'warehouse'
                                        ? 'bg-white/20 text-white'
                                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                                }`}
                            >
                                {t('create_bills.tab_warehouse_badge')}
                            </span>
                        </div>
                        <p
                            className={`text-xs mt-0.5 ${
                                activeProviderTab === 'warehouse'
                                    ? 'text-emerald-100'
                                    : 'text-slate-500 dark:text-slate-400'
                            }`}
                        >
                            {t('create_bills.tab_warehouse_sub')}
                        </p>
                    </div>
                </button>

                <button
                    onClick={() => setActiveProviderTab('viele')}
                    className={`p-4 rounded-2xl border text-left transition-all flex items-center gap-3.5 cursor-pointer ${
                        activeProviderTab === 'viele'
                            ? 'bg-indigo-600 text-white border-indigo-500 shadow-lg shadow-indigo-600/15'
                            : 'bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 border-slate-200/80 dark:border-slate-800 hover:border-indigo-300 dark:hover:border-indigo-700'
                    }`}
                >
                    <div
                        className={`p-3 rounded-xl shrink-0 ${
                            activeProviderTab === 'viele'
                                ? 'bg-white/20 text-white'
                                : 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400'
                        }`}
                    >
                        <Truck className="w-5 h-5" />
                    </div>
                    <div>
                        <div className="font-bold text-sm flex items-center gap-2">
                            <span>{t('create_bills.tab_viele')}</span>
                            <span
                                className={`text-[10px] font-mono px-2 py-0.5 rounded-full ${
                                    activeProviderTab === 'viele'
                                        ? 'bg-white/20 text-white'
                                        : 'bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300'
                                }`}
                            >
                                {t('create_bills.tab_viele_badge')}
                            </span>
                        </div>
                        <p
                            className={`text-xs mt-0.5 ${
                                activeProviderTab === 'viele'
                                    ? 'text-indigo-100'
                                    : 'text-slate-500 dark:text-slate-400'
                            }`}
                        >
                            {t('create_bills.tab_viele_sub')}
                        </p>
                    </div>
                </button>
            </div>

            {/* SHARED QBO AUTH EXPIRATION WARNING BANNER (BOTH VIELE & WAREHOUSE TABS) */}
            {isAuthError && (
                <div className="bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700/60 rounded-2xl p-4 flex flex-col sm:flex-row items-center justify-between gap-4 shadow-sm animate-in fade-in duration-300">
                    <div className="flex items-center gap-3">
                        <div className="p-2.5 bg-amber-500/10 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 rounded-xl shrink-0">
                            <AlertTriangle className="w-6 h-6" />
                        </div>
                        <div>
                            <h4 className="text-sm font-bold text-slate-900 dark:text-white">
                                {t('create_bills.auth_expired_title')}
                            </h4>
                            <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                                {t('create_bills.auth_expired_desc')}
                            </p>
                        </div>
                    </div>
                    <button
                        onClick={handleReconnectQuickBooks}
                        className="w-full sm:w-auto px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-sm transition-colors flex items-center justify-center gap-2 shrink-0 cursor-pointer"
                    >
                        <ExternalLink size={14} />
                        <span>{t('create_bills.btn_reconnect')}</span>
                    </button>
                </div>
            )}

            {activeProviderTab === 'viele' ? (
                <VieleWholesailBillsTab
                    onNotify={setToastMessage}
                    onAuthError={setIsAuthError}
                    reloadTrigger={vieleReloadTrigger}
                />
            ) : (
                <>

            {/* SUMMARY KPIS */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {/* Pending Invoices */}
                <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-amber-600 dark:text-amber-400 uppercase tracking-wider">
                            {t('create_bills.kpi_pending')}
                        </span>
                        <div className="p-2 bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 rounded-lg">
                            <Clock className="w-4 h-4" />
                        </div>
                    </div>
                    <div className="mt-3 flex items-baseline justify-between">
                        <span className="text-3xl font-bold text-slate-900 dark:text-white">
                            {displaySummary.pendingCount}
                        </span>
                        <span className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                            {formatCurrency(displaySummary.pendingAmount)}
                        </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {t('create_bills.kpi_pending_sub')}
                    </p>
                </div>

                {/* Created Bills */}
                <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 uppercase tracking-wider">
                            {t('create_bills.kpi_created')}
                        </span>
                        <div className="p-2 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 rounded-lg">
                            <CheckCircle2 className="w-4 h-4" />
                        </div>
                    </div>
                    <div className="mt-3 flex items-baseline justify-between">
                        <span className="text-3xl font-bold text-slate-900 dark:text-white">
                            {displaySummary.createdCount}
                        </span>
                        <span className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                            {formatCurrency(displaySummary.createdAmount)}
                        </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {t('create_bills.kpi_created_sub')}
                    </p>
                </div>

                {/* Total Invoiced */}
                <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-blue-600 dark:text-blue-400 uppercase tracking-wider">
                            {t('create_bills.kpi_total')}
                        </span>
                        <div className="p-2 bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 rounded-lg">
                            <DollarSign className="w-4 h-4" />
                        </div>
                    </div>
                    <div className="mt-3 flex items-baseline justify-between">
                        <span className="text-3xl font-bold text-slate-900 dark:text-white">
                            {displaySummary.totalCount}
                        </span>
                        <span className="text-sm font-semibold text-blue-600 dark:text-blue-400">
                            {formatCurrency(displaySummary.totalAmount)}
                        </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {t('create_bills.kpi_total_sub')}
                    </p>
                </div>

                {/* Integration Status */}
                <div className="bg-white dark:bg-slate-900 p-5 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm">
                    <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-purple-600 dark:text-purple-400 uppercase tracking-wider">
                            {t('create_bills.kpi_connection')}
                        </span>
                        <div className="p-2 bg-purple-50 dark:bg-purple-950/50 text-purple-600 dark:text-purple-400 rounded-lg">
                            <ShieldCheck className="w-4 h-4" />
                        </div>
                    </div>
                    <div className="mt-3 flex items-baseline justify-between">
                        <span className="text-lg font-bold text-slate-900 dark:text-white flex items-center gap-2">
                            <span className={`w-2.5 h-2.5 rounded-full ${isAuthError ? 'bg-amber-500 animate-pulse' : 'bg-emerald-500'}`}></span>
                            Tacos Gavilan
                        </span>
                        {isAuthError ? (
                            <button
                                onClick={handleReconnectQuickBooks}
                                className="text-xs font-bold px-2.5 py-1 bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 rounded-full border border-amber-300 dark:border-amber-700 hover:bg-amber-200 transition-colors cursor-pointer flex items-center gap-1"
                            >
                                <ExternalLink size={11} />
                                <span>{t('create_bills.btn_reconnect_short')}</span>
                            </button>
                        ) : (
                            <span className="text-xs font-bold px-2 py-0.5 bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 rounded-full border border-purple-200 dark:border-purple-800">
                                PROD
                            </span>
                        )}
                    </div>
                    <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                        {t('create_bills.kpi_warehouse_vendor_meta')}
                    </p>
                </div>
            </div>

            {/* FILTERS & SEARCH */}
            <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-3">
                    {/* Store Selector */}
                    <div className="relative">
                        <select
                            value={selectedStore}
                            onChange={(e) => setSelectedStore(e.target.value)}
                            aria-label={t('create_bills.filter_store')}
                            className="pl-9 pr-8 py-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm font-semibold text-slate-800 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 appearance-none cursor-pointer"
                        >
                            <option value="all">{t('create_bills.all_stores')}</option>
                            {storeOptions.map((store) => (
                                <option key={store.id} value={store.id}>
                                    {store.name}
                                </option>
                            ))}
                        </select>
                        <Building2 className="w-4 h-4 text-slate-500 dark:text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    </div>

                    {/* Status Tabs */}
                    <div className="inline-flex p-1 bg-slate-100 dark:bg-slate-800/80 rounded-xl border border-slate-200 dark:border-slate-700">
                        <button
                            onClick={() => setSelectedStatus('all')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                selectedStatus === 'all'
                                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-sm'
                                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                            }`}
                        >
                            {t('create_bills.status_all')} ({displaySummary.totalCount})
                        </button>
                        <button
                            onClick={() => setSelectedStatus('pending')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                                selectedStatus === 'pending'
                                    ? 'bg-amber-500 text-white shadow-sm'
                                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                            }`}
                        >
                            <span className="w-1.5 h-1.5 rounded-full bg-amber-200"></span>
                            {t('create_bills.status_pending')} ({displaySummary.pendingCount})
                        </button>
                        <button
                            onClick={() => setSelectedStatus('created')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
                                selectedStatus === 'created'
                                    ? 'bg-emerald-600 text-white shadow-sm'
                                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                            }`}
                        >
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-200"></span>
                            {t('create_bills.status_created')} ({displaySummary.createdCount})
                        </button>
                    </div>
                </div>

                {/* Search Bar */}
                <div className="relative flex-1 max-w-md">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                        type="text"
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                        placeholder={t('create_bills.search_placeholder')}
                        className="w-full pl-9 pr-8 py-2 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-sm text-slate-900 dark:text-white placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/20"
                    />
                    {searchTerm && (
                        <button
                            onClick={() => setSearchTerm('')}
                            aria-label={t('create_bills.aria_clear_search')}
                            className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                        >
                            <X className="w-3.5 h-3.5" />
                        </button>
                    )}
                </div>
            </div>

            {/* BATCH ACTION BAR (Shown when pending items are selected) */}
            {selectedPendingInvoices.length > 0 && (
                <div className="sticky top-4 z-30 bg-emerald-50 dark:bg-emerald-950/80 border border-emerald-200 dark:border-emerald-800/80 p-4 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg backdrop-blur-sm animate-in fade-in slide-in-from-top-2">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-emerald-600 text-white rounded-lg shrink-0">
                            <CheckSquare className="w-5 h-5" />
                        </div>
                        <div>
                            <div className="flex items-center gap-2 flex-wrap">
                                <p className="text-sm font-bold text-emerald-950 dark:text-emerald-100">
                                    {t('create_bills.batch_bar_count').replace('{count}', String(selectedPendingInvoices.length))}
                                </p>
                                <span className="text-xs font-bold font-mono px-2 py-0.5 bg-emerald-200/80 dark:bg-emerald-900 text-emerald-900 dark:text-emerald-200 rounded-md">
                                    {t('create_bills.batch_bar_amount').replace('{amount}', formatCurrency(selectedTotalAmount))}
                                </span>
                            </div>
                            <p className="text-xs text-emerald-700 dark:text-emerald-300">
                                {t('create_bills.batch_bar_desc')}
                            </p>
                        </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                        <button
                            onClick={() => setSelectedDocNumbers(new Set())}
                            disabled={isSubmitting}
                            className="px-3 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white disabled:opacity-50 cursor-pointer"
                        >
                            {t('create_bills.btn_deselect')}
                        </button>
                        <button
                            onClick={() => setBatchModal({ isOpen: true })}
                            disabled={isSubmitting}
                            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold rounded-xl shadow-md transition-all flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                        >
                            <Receipt className="w-4 h-4" />
                            <span>{t('create_bills.batch_create_btn')} ({selectedPendingInvoices.length})</span>
                        </button>
                    </div>
                </div>
            )}

            {/* INVOICES TABLE */}
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200/80 dark:border-slate-800 shadow-sm overflow-hidden">
                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                        <thead>
                            <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/75 dark:bg-slate-800/50 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                <th className="p-4 w-12 text-center">
                                    <button
                                        onClick={handleSelectAllVisiblePending}
                                        disabled={visiblePendingInvoices.length === 0 || isSubmitting}
                                        title={t('create_bills.title_select_all_visible')}
                                        aria-label={t('create_bills.aria_select_all_visible')}
                                        className="text-slate-500 hover:text-slate-800 dark:hover:text-white disabled:opacity-40 cursor-pointer"
                                    >
                                        {allVisiblePendingSelected ? (
                                            <CheckSquare className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                                        ) : (
                                            <Square className="w-4 h-4" />
                                        )}
                                    </button>
                                </th>
                                <th 
                                    className="p-4 cursor-pointer hover:bg-slate-100/75 dark:hover:bg-slate-800/80 transition-colors select-none group"
                                    onClick={() => requestSort('docNumber')}
                                    title={t('create_bills.sort_by_invoice')}
                                >
                                    <div className="flex items-center gap-1.5">
                                        <span>{t('create_bills.th_invoice')}</span>
                                        {sortConfig.key === 'docNumber' ? (
                                            sortConfig.direction === 'asc' ? (
                                                <ChevronUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            ) : (
                                                <ChevronDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            )
                                        ) : (
                                            <ArrowUpDown className="w-3.5 h-3.5 opacity-0 group-hover:opacity-40 transition-opacity" />
                                        )}
                                    </div>
                                </th>
                                <th 
                                    className="p-4 cursor-pointer hover:bg-slate-100/75 dark:hover:bg-slate-800/80 transition-colors select-none group"
                                    onClick={() => requestSort('txnDate')}
                                    title={t('create_bills.sort_by_date')}
                                >
                                    <div className="flex items-center gap-1.5">
                                        <span>{t('create_bills.th_date')}</span>
                                        {sortConfig.key === 'txnDate' ? (
                                            sortConfig.direction === 'asc' ? (
                                                <ChevronUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            ) : (
                                                <ChevronDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            )
                                        ) : (
                                            <ArrowUpDown className="w-3.5 h-3.5 opacity-0 group-hover:opacity-40 transition-opacity" />
                                        )}
                                    </div>
                                </th>
                                <th 
                                    className="p-4 cursor-pointer hover:bg-slate-100/75 dark:hover:bg-slate-800/80 transition-colors select-none group"
                                    onClick={() => requestSort('dueDate')}
                                    title={t('create_bills.sort_by_due_date')}
                                >
                                    <div className="flex items-center gap-1.5">
                                        <span>{t('create_bills.th_due_date')}</span>
                                        {sortConfig.key === 'dueDate' ? (
                                            sortConfig.direction === 'asc' ? (
                                                <ChevronUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            ) : (
                                                <ChevronDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            )
                                        ) : (
                                            <ArrowUpDown className="w-3.5 h-3.5 opacity-0 group-hover:opacity-40 transition-opacity" />
                                        )}
                                    </div>
                                </th>
                                <th 
                                    className="p-4 cursor-pointer hover:bg-slate-100/75 dark:hover:bg-slate-800/80 transition-colors select-none group"
                                    onClick={() => requestSort('storeName')}
                                    title={t('create_bills.sort_by_store')}
                                >
                                    <div className="flex items-center gap-1.5">
                                        <span>{t('create_bills.th_store')}</span>
                                        {sortConfig.key === 'storeName' ? (
                                            sortConfig.direction === 'asc' ? (
                                                <ChevronUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            ) : (
                                                <ChevronDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            )
                                        ) : (
                                            <ArrowUpDown className="w-3.5 h-3.5 opacity-0 group-hover:opacity-40 transition-opacity" />
                                        )}
                                    </div>
                                </th>
                                <th 
                                    className="p-4 text-right cursor-pointer hover:bg-slate-100/75 dark:hover:bg-slate-800/80 transition-colors select-none group"
                                    onClick={() => requestSort('totalAmount')}
                                    title={t('create_bills.sort_by_amount')}
                                >
                                    <div className="flex items-center justify-end gap-1.5">
                                        <span>{t('create_bills.th_amount')}</span>
                                        {sortConfig.key === 'totalAmount' ? (
                                            sortConfig.direction === 'asc' ? (
                                                <ChevronUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            ) : (
                                                <ChevronDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            )
                                        ) : (
                                            <ArrowUpDown className="w-3.5 h-3.5 opacity-0 group-hover:opacity-40 transition-opacity" />
                                        )}
                                    </div>
                                </th>
                                <th 
                                    className="p-4 text-center cursor-pointer hover:bg-slate-100/75 dark:hover:bg-slate-800/80 transition-colors select-none group"
                                    onClick={() => requestSort('hasBill')}
                                    title={t('create_bills.sort_by_status')}
                                >
                                    <div className="flex items-center justify-center gap-1.5">
                                        <span>{t('create_bills.th_status')}</span>
                                        {sortConfig.key === 'hasBill' ? (
                                            sortConfig.direction === 'asc' ? (
                                                <ChevronUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            ) : (
                                                <ChevronDown className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                            )
                                        ) : (
                                            <ArrowUpDown className="w-3.5 h-3.5 opacity-0 group-hover:opacity-40 transition-opacity" />
                                        )}
                                    </div>
                                </th>
                                <th className="p-4 text-right">{t('create_bills.th_actions')}</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                            {isLoading ? (
                                <tr>
                                    <td colSpan={8} className="p-12 text-center text-slate-400">
                                        <div className="flex flex-col items-center justify-center gap-3">
                                            <RefreshCw className="w-8 h-8 animate-spin text-emerald-600" />
                                            <p className="font-semibold text-slate-600 dark:text-slate-300">
                                                {t('create_bills.loading_invoices')}
                                            </p>
                                        </div>
                                    </td>
                                </tr>
                            ) : sortedInvoices.length === 0 ? (
                                <tr>
                                    <td colSpan={8} className="p-12 text-center text-slate-400">
                                        <div className="flex flex-col items-center justify-center gap-2">
                                            <Receipt className="w-10 h-10 stroke-1 text-slate-300 dark:text-slate-600" />
                                            <p className="font-semibold text-slate-600 dark:text-slate-300">
                                                {t('create_bills.no_invoices')}
                                            </p>
                                        </div>
                                    </td>
                                </tr>
                            ) : (
                                sortedInvoices.map((inv) => {
                                    const isSelected = selectedDocNumbers.has(inv.docNumber);
                                    return (
                                        <tr
                                            key={inv.invoiceId || inv.docNumber}
                                            className={`hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors ${
                                                isSelected ? 'bg-emerald-50/50 dark:bg-emerald-950/20' : ''
                                            }`}
                                        >
                                            {/* Select Checkbox */}
                                            <td className="p-4 text-center">
                                                {inv.hasBill ? (
                                                    <span className="text-emerald-500 opacity-40">
                                                        <Check className="w-4 h-4 mx-auto" />
                                                    </span>
                                                ) : (
                                                    <button
                                                        onClick={() => toggleSelectDocNumber(inv.docNumber)}
                                                        disabled={isSubmitting}
                                                        aria-label={t('create_bills.aria_select_invoice').replace('{doc}', inv.docNumber)}
                                                        className="text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 disabled:opacity-50 cursor-pointer"
                                                    >
                                                        {isSelected ? (
                                                            <CheckSquare className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                                                        ) : (
                                                            <Square className="w-4 h-4" />
                                                        )}
                                                    </button>
                                                )}
                                            </td>

                                            {/* Invoice Number */}
                                            <td className="p-4 font-bold text-slate-900 dark:text-white">
                                                <div className="flex items-center gap-2">
                                                    <span className="font-mono text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-md border border-emerald-200/50 dark:border-emerald-800/50">
                                                        #{inv.docNumber}
                                                    </span>
                                                </div>
                                            </td>

                                            {/* Invoice Date (LA-USA MM-DD-YYYY) */}
                                            <td className="p-4 text-slate-600 dark:text-slate-300 font-medium font-mono text-xs">
                                                {formatLaDate(inv.txnDate)}
                                            </td>

                                            {/* Due Date (LA-USA MM-DD-YYYY) */}
                                            <td className="p-4 text-slate-500 dark:text-slate-400 font-mono text-xs">
                                                {formatLaDate(inv.dueDate)}
                                            </td>

                                            {/* Store / Location */}
                                            <td className="p-4">
                                                <div className="flex flex-col">
                                                    <span className="font-bold text-slate-900 dark:text-white">
                                                        {formatStoreDisplayName(inv.storeName)}
                                                    </span>
                                                    <span className="text-xs text-slate-400 font-mono">
                                                        {inv.customerName}
                                                    </span>
                                                </div>
                                            </td>

                                            {/* Total Amount */}
                                            <td className="p-4 text-right font-bold text-slate-900 dark:text-white font-mono">
                                                {formatCurrency(inv.totalAmount)}
                                            </td>

                                            {/* Bill Status */}
                                            <td className="p-4 text-center">
                                                {inv.hasBill ? (
                                                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 shadow-sm">
                                                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                                        {t('create_bills.badge_created')}
                                                    </span>
                                                ) : (
                                                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 border border-amber-200 dark:border-amber-800 shadow-sm">
                                                        <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                                                        {t('create_bills.badge_pending')}
                                                    </span>
                                                )}
                                            </td>

                                            {/* Action Button */}
                                            <td className="p-4 text-right">
                                                {inv.hasBill ? (
                                                    <button
                                                        onClick={() => setViewBillModal({ isOpen: true, invoice: inv })}
                                                        disabled={isSubmitting}
                                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold rounded-lg transition-colors border border-slate-200 dark:border-slate-700 disabled:opacity-50 cursor-pointer"
                                                    >
                                                        <Eye className="w-3.5 h-3.5" />
                                                        <span>{t('create_bills.btn_view_bill')}</span>
                                                    </button>
                                                ) : (
                                                    <button
                                                        onClick={() => handleOpenConfirmSingle(inv)}
                                                        disabled={isSubmitting}
                                                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold rounded-lg shadow-sm hover:shadow transition-all disabled:opacity-50 cursor-pointer"
                                                    >
                                                        <Receipt className="w-3.5 h-3.5" />
                                                        <span>{t('create_bills.btn_create_bill')}</span>
                                                    </button>
                                                )}
                                            </td>
                                        </tr>
                                    );
                                })
                            )}
                        </tbody>
                    </table>
                </div>
            </div>

            {/* CONFIRM SINGLE BILL CREATION MODAL */}
            {confirmModal.isOpen && confirmModal.invoice && (
                <div 
                    className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4"
                    onClick={(e) => {
                        if (e.target === e.currentTarget && !isSubmitting) {
                            setConfirmModal({ isOpen: false });
                        }
                    }}
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        className="bg-white dark:bg-slate-900 rounded-3xl max-w-lg w-full border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden animate-in zoom-in-95"
                    >
                        <div className="p-6 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-xl">
                                    <Receipt className="w-6 h-6" />
                                </div>
                                <div>
                                    <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                                        {t('create_bills.modal_title')}
                                    </h3>
                                    <p className="text-xs text-slate-500 dark:text-slate-400">
                                        {t('create_bills.modal_subtitle')}
                                    </p>
                                </div>
                            </div>
                            <button
                                onClick={() => setConfirmModal({ isOpen: false })}
                                disabled={isSubmitting}
                                aria-label={t('create_bills.aria_close_modal')}
                                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 space-y-4 text-sm">
                            <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl space-y-2.5 border border-slate-200/60 dark:border-slate-700/60">
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400 text-xs">
                                        {t('create_bills.field_vendor')}:
                                    </span>
                                    <span className="font-bold text-slate-900 dark:text-white">
                                        Tacos El Gavilan - Warehouse
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400 text-xs">
                                        {t('create_bills.field_doc_number')}:
                                    </span>
                                    <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                                        #{confirmModal.invoice.docNumber}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400 text-xs">
                                        {t('create_bills.field_location')}:
                                    </span>
                                    <span className="font-bold text-slate-900 dark:text-white">
                                        {formatStoreDisplayName(confirmModal.invoice.departmentName || confirmModal.invoice.storeName)}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400 text-xs">
                                        {t('create_bills.field_class')}:
                                    </span>
                                    <span className="font-bold text-slate-900 dark:text-white">
                                        {formatStoreDisplayName(confirmModal.invoice.className || confirmModal.invoice.storeName)}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400 text-xs">
                                        {t('create_bills.field_account')}:
                                    </span>
                                    <span className="font-bold text-slate-900 dark:text-white">
                                        50010 COGS Purchases:Prep Foods
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400 text-xs">
                                        {t('create_bills.field_terms')}:
                                    </span>
                                    <span className="font-semibold text-slate-900 dark:text-white">
                                        {t('create_bills.warehouse_terms_value')}
                                    </span>
                                </div>
                                <div className="border-t border-slate-200 dark:border-slate-700 pt-2 flex justify-between items-center">
                                    <span className="text-slate-700 dark:text-slate-300 font-bold text-xs uppercase">
                                        {t('create_bills.field_amount')}:
                                    </span>
                                    <span className="text-lg font-bold font-mono text-emerald-600 dark:text-emerald-400">
                                        {formatCurrency(confirmModal.invoice.totalAmount)}
                                    </span>
                                </div>
                            </div>

                            {/* Dates Configuration (LA-USA MM-DD-YYYY) */}
                            <div className="grid grid-cols-2 gap-3 pt-2">
                                <div>
                                    <label htmlFor="input-bill-date" className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                                        {t('create_bills.field_bill_date')} (MM-DD-YYYY)
                                    </label>
                                    <label className="relative flex items-center justify-between w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono font-bold text-slate-900 dark:text-white focus-within:ring-2 focus-within:ring-emerald-500/30 cursor-pointer">
                                        <span>{formatLaDate(confirmModal.billDate)}</span>
                                        <Calendar className="w-3.5 h-3.5 text-slate-400" />
                                        <input
                                            id="input-bill-date"
                                            type="date"
                                            value={confirmModal.billDate || ''}
                                            onChange={(e) => {
                                                const val = e.target.value;
                                                if (!val) return;
                                                setConfirmModal((prev) => ({
                                                    ...prev,
                                                    billDate: val,
                                                    dueDate: prev.dueDate && prev.dueDate < val ? val : prev.dueDate
                                                }));
                                            }}
                                            onClick={(e) => {
                                                try {
                                                    (e.currentTarget as any).showPicker?.();
                                                } catch {}
                                            }}
                                            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                                        />
                                    </label>
                                </div>
                                <div>
                                    <label htmlFor="input-due-date" className="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">
                                        {t('create_bills.field_due_date')} (MM-DD-YYYY)
                                    </label>
                                    <label className="relative flex items-center justify-between w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono font-bold text-slate-900 dark:text-white focus-within:ring-2 focus-within:ring-emerald-500/30 cursor-pointer">
                                        <span>{formatLaDate(confirmModal.dueDate)}</span>
                                        <Calendar className="w-3.5 h-3.5 text-slate-400" />
                                        <input
                                            id="input-due-date"
                                            type="date"
                                            value={confirmModal.dueDate || ''}
                                            min={confirmModal.billDate || undefined}
                                            onChange={(e) => {
                                                const val = e.target.value;
                                                if (!val) return;
                                                setConfirmModal((prev) => ({
                                                    ...prev,
                                                    dueDate: prev.billDate && val < prev.billDate ? prev.billDate : val
                                                }));
                                            }}
                                            onClick={(e) => {
                                                try {
                                                    (e.currentTarget as any).showPicker?.();
                                                } catch {}
                                            }}
                                            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
                                        />
                                    </label>
                                </div>
                            </div>
                        </div>

                        <div className="p-6 bg-slate-50/50 dark:bg-slate-800/40 border-t border-slate-100 dark:border-slate-800 flex justify-end gap-3">
                            <button
                                onClick={() => setConfirmModal({ isOpen: false })}
                                disabled={isSubmitting}
                                className="px-4 py-2 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                            >
                                {t('create_bills.cancel')}
                            </button>
                            <button
                                onClick={handleConfirmSingleCreate}
                                disabled={isSubmitting}
                                className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold rounded-xl shadow-md transition-all flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                            >
                                {isSubmitting ? (
                                    <>
                                        <RefreshCw className="w-4 h-4 animate-spin" />
                                        <span>{t('create_bills.creating')}</span>
                                    </>
                                ) : (
                                    <>
                                        <CheckCircle2 className="w-4 h-4" />
                                        <span>{t('create_bills.confirm_create')}</span>
                                    </>
                                )}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* CONFIRM BATCH BILL CREATION MODAL */}
            {batchModal.isOpen && (
                <div 
                    className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4"
                    onClick={(e) => {
                        if (e.target === e.currentTarget && !isSubmitting) {
                            setBatchModal({ isOpen: false });
                        }
                    }}
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        className="bg-white dark:bg-slate-900 rounded-3xl max-w-lg w-full border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden animate-in zoom-in-95"
                    >
                        <div className="p-6 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-xl">
                                    <Receipt className="w-6 h-6" />
                                </div>
                                <div>
                                    <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                                        {t('create_bills.batch_create_confirm').replace('{count}', String(selectedPendingInvoices.length))}
                                    </h3>
                                    <p className="text-xs text-slate-500 dark:text-slate-400">
                                        {t('create_bills.batch_modal_subtitle')}
                                    </p>
                                </div>
                            </div>
                            <button
                                onClick={() => setBatchModal({ isOpen: false })}
                                disabled={isSubmitting}
                                aria-label={t('create_bills.aria_close_modal')}
                                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 space-y-4 text-sm">
                            <p className="text-slate-600 dark:text-slate-300">
                                {t('create_bills.batch_create_desc')}
                            </p>

                            <div className="max-h-48 overflow-y-auto bg-slate-50 dark:bg-slate-800/50 p-3 rounded-xl border border-slate-200 dark:border-slate-700 divide-y divide-slate-200 dark:divide-slate-700">
                                {selectedPendingInvoices.map((inv) => (
                                    <div key={inv.docNumber} className="py-2 flex items-center justify-between text-xs">
                                        <span className="font-mono font-bold text-slate-800 dark:text-slate-200">
                                            #{inv.docNumber} ({formatStoreDisplayName(inv.storeName)})
                                        </span>
                                        <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                                            {formatCurrency(inv.totalAmount)}
                                        </span>
                                    </div>
                                ))}
                            </div>

                            <div className="pt-2 px-1 flex justify-between items-center text-xs font-bold text-slate-700 dark:text-slate-300">
                                <span>{t('create_bills.batch_modal_total')}:</span>
                                <span className="font-mono text-emerald-600 dark:text-emerald-400 text-sm">
                                    {formatCurrency(selectedTotalAmount)}
                                </span>
                            </div>
                        </div>

                        <div className="p-6 bg-slate-50/50 dark:bg-slate-800/40 border-t border-slate-100 dark:border-slate-800 flex justify-end gap-3">
                            <button
                                onClick={() => setBatchModal({ isOpen: false })}
                                disabled={isSubmitting}
                                className="px-4 py-2 text-sm font-semibold text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white cursor-pointer"
                            >
                                {t('create_bills.cancel')}
                            </button>
                            <button
                                onClick={handleConfirmBatchCreate}
                                disabled={isSubmitting || selectedPendingInvoices.length === 0}
                                className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold rounded-xl shadow-md transition-all flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                            >
                                {isSubmitting ? (
                                    <>
                                        <RefreshCw className="w-4 h-4 animate-spin" />
                                        <span>{t('create_bills.creating')}</span>
                                    </>
                                ) : (
                                    <>
                                        <CheckCircle2 className="w-4 h-4" />
                                        <span>{t('create_bills.batch_create_btn')} ({selectedPendingInvoices.length})</span>
                                    </>
                                )}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* VIEW BILL DETAILS MODAL */}
            {viewBillModal.isOpen && viewBillModal.invoice && (
                <div 
                    className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4"
                    onClick={(e) => {
                        if (e.target === e.currentTarget) {
                            setViewBillModal({ isOpen: false });
                        }
                    }}
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        className="bg-white dark:bg-slate-900 rounded-3xl max-w-md w-full border border-slate-200 dark:border-slate-800 shadow-2xl overflow-hidden animate-in zoom-in-95"
                    >
                        <div className="p-6 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                            <div className="flex items-center gap-3">
                                <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-xl">
                                    <CheckCircle2 className="w-6 h-6" />
                                </div>
                                <div>
                                    <h3 className="text-lg font-bold text-slate-900 dark:text-white">
                                        {t('create_bills.modal_details_title')}
                                    </h3>
                                    <p className="text-xs text-slate-500 dark:text-slate-400">
                                        {t('create_bills.modal_details_subtitle')}
                                    </p>
                                </div>
                            </div>
                            <button
                                onClick={() => setViewBillModal({ isOpen: false })}
                                aria-label={t('create_bills.aria_close_modal')}
                                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg cursor-pointer"
                            >
                                <X className="w-5 h-5" />
                            </button>
                        </div>

                        <div className="p-6 space-y-3 text-sm">
                            <div className="bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl space-y-2.5 border border-slate-200/60 dark:border-slate-700/60 text-xs">
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400">
                                        {t('create_bills.field_bill_id')}:
                                    </span>
                                    <span className="font-mono font-bold text-slate-900 dark:text-white">
                                        {viewBillModal.invoice.bill?.billId || '—'}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400">
                                        {t('create_bills.field_doc_number')}:
                                    </span>
                                    <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                                        #{viewBillModal.invoice.bill?.docNumber || viewBillModal.invoice.docNumber}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400">
                                        {t('create_bills.field_vendor')}:
                                    </span>
                                    <span className="font-bold text-slate-900 dark:text-white">
                                        {viewBillModal.invoice.bill?.vendorName || 'Tacos El Gavilan - Warehouse'}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400">
                                        {t('create_bills.field_location')}:
                                    </span>
                                    <span className="font-bold text-slate-900 dark:text-white">
                                        {formatStoreDisplayName(
                                            viewBillModal.invoice.bill?.departmentName || viewBillModal.invoice.storeName
                                        )}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400">
                                        {t('create_bills.field_bill_date')}:
                                    </span>
                                    <span className="font-mono font-semibold text-slate-900 dark:text-white">
                                        {formatLaDate(viewBillModal.invoice.bill?.txnDate || viewBillModal.invoice.txnDate)}
                                    </span>
                                </div>
                                <div className="flex justify-between items-center">
                                    <span className="text-slate-500 dark:text-slate-400">
                                        {t('create_bills.field_due_date')}:
                                    </span>
                                    <span className="font-mono font-semibold text-slate-900 dark:text-white">
                                        {formatLaDate(viewBillModal.invoice.bill?.dueDate || viewBillModal.invoice.dueDate)}
                                    </span>
                                </div>
                                <div className="border-t border-slate-200 dark:border-slate-700 pt-2 flex justify-between items-center">
                                    <span className="text-slate-700 dark:text-slate-300 font-bold uppercase">
                                        {t('create_bills.field_amount')}:
                                    </span>
                                    <span className="text-base font-bold font-mono text-emerald-600 dark:text-emerald-400">
                                        {formatCurrency(
                                            viewBillModal.invoice.bill?.totalAmount ?? viewBillModal.invoice.totalAmount
                                        )}
                                    </span>
                                </div>
                            </div>
                        </div>

                        <div className="p-6 bg-slate-50/50 dark:bg-slate-800/40 border-t border-slate-100 dark:border-slate-800 flex justify-end">
                            <button
                                onClick={() => setViewBillModal({ isOpen: false })}
                                className="px-5 py-2 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-600 text-sm font-bold rounded-xl transition-colors cursor-pointer"
                            >
                                {t('create_bills.understood')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
                </>
            )}
        </div>
    );
}
