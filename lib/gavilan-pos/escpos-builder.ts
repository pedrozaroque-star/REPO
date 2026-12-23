/**
 * @module lib/gavilan-pos/escpos-builder
 * @description Motor isomórfico (navegador + Node.js) de generación binaria ESC/POS y enrutador de hardware
 *              físico para terminales Gavilan POS (tableta Android 14 YF_031B + impresoras Ethernet TCP :9100
 *              Toast TP200 / Epson TM-T88 / Epson TM-L90 + impresoras USB + cajón de dinero RJ12).
 *
 * @businessRules
 * - Marca oficial estricta: siempre imprime `TACOS GAVILAN` (nunca "Tacos El Gavilan") y precios en USD.
 * - Regla sucursales Los Ángeles (#5, #6, #7): usa `formatCustomerStoreName` en recibos de cliente para
 *   imprimir siempre `Los Angeles (Vernon & Broadway)`, `Los Angeles (Central & Washington)` y
 *   `Los Angeles (Slauson & Broadway)`.
 * - Apertura de cajón RJ12: dispara ambos pines estándar (`ESC p 0` Pin 2 + `ESC p 1` Pin 5) cuando la
 *   operación involucra efectivo (`openDrawer = true`) o en perfil `DRAWER_ONLY`.
 * - Prioridad de transporte físico:
 *   1) Puente nativo Android APK (`window.GavilanHardware`) -> TCP `:9100` directo desde la tableta (funciona
 *      incluso cargando Gavilan POS desde Vercel en la nube, cero PC requerida) o USB Host nativo.
 *   2) Navegador Chrome en LAN local -> endpoint `/api/gavilan-pos/overview` (`TEST_TCP_PRINT` con `rawEscPosBase64`)
 *      cuando corre contra el servidor local (bloqueado en `VERCEL=1` por anti-SSRF).
 *   3) WebUSB (`navigator.usb`) para impresoras USB directas en Chrome Android bajo HTTPS/localhost.
 *
 * @dataFlow
 * - `app/gavilan-pos/terminal/page.tsx` -> `buildEscPosReceiptBytes()` -> `dispatchHardwarePrint()`
 *   -> `window.GavilanHardware` (APK Android 14) | `/api/gavilan-pos/overview` (LAN PC) | WebUSB.
 *
 * @notes
 * - Sanitiza caracteres acentuados a ASCII limpio (`normalize('NFD')`) para máxima compatibilidad con
 *   tablas de código térmicas ESC/POS sin caracteres corruptos.
 */

import { formatCustomerStoreName } from '@/lib/customer-store-names'
import { groupLinesByPlate, groupLinesBySeparator, lineTotal, plateWord, type DiningMode, type RegisterCartLine } from '@/lib/gavilan-pos/register-layout'
import {
    GAVILAN_POS_TIPS_ENABLED,
    evaluateBulkPrepTimePolicy,
    getBulkHotBeverageOllaMultiplier,
    isBulkHotBeverage96Oz,
    type Full16SectionZReport,
} from '@/lib/gavilan-pos/pos-engine'
import { normalizeEdgeHubUrl, printViaEdgeHubWithFailover } from '@/lib/gavilan-pos/edge-hub-client'

export type PrinterTransportMode = 'TCP_9100' | 'USB' | 'NONE'
export type EscPosPrinterProfile = 'TP200_80MM' | 'EPSON_L90_LABEL' | 'DRAWER_ONLY'

export interface TerminalConfig {
    terminalId: string
    terminalLabel: string
    storeNumber: number
    defaultDiningOption: DiningMode
    printerTransport: PrinterTransportMode
    printerIpPort: string
    labelPrinterIpPort: string
    backupPrinterIpPort?: string
    edgeHubUrl?: string
    autoPrintReceipt: boolean
    autoOpenDrawerOnCash: boolean
    autoPrintBagLabel: boolean
    kioskPinLocked: boolean
    receiptHeader: string
    receiptFooter: string
}

export const TERMINAL_CONFIG_STORAGE_KEY = 'gavilan_pos_terminal_config_v1'

export const DEFAULT_TERMINAL_CONFIG: TerminalConfig = {
    terminalId: 'caja_1',
    terminalLabel: 'CAJA 1',
    storeNumber: 14,
    defaultDiningOption: 'TO GO',
    printerTransport: 'TCP_9100',
    printerIpPort: '192.168.192.172:9100',
    labelPrinterIpPort: '192.168.192.168:9100',
    backupPrinterIpPort: '',
    edgeHubUrl: '',
    autoPrintReceipt: true,
    autoOpenDrawerOnCash: true,
    autoPrintBagLabel: false,
    kioskPinLocked: false,
    receiptHeader: 'TACOS GAVILAN',
    receiptFooter: 'GRACIAS POR SU PREFERENCIA',
}

export interface NativeAndroidDeviceInfo {
    model: string
    manufacturer: string
    androidRelease: string
    sdkInt: number
    appVersion: string
    localIpv4: string
    isDeviceOwner: boolean
    isLockTaskActive: boolean
    currentUrl: string
    usbPrinterCount: number
    deviceMode?: string
    kdsStation?: string
}

export interface GuardianStatusInfo {
    appVersion: string
    deviceModel: string
    androidRelease: string
    sdkInt: number
    isDeviceOwner: boolean
    isLockTaskActive: boolean
    statusBarDisabled: boolean
    networkType: 'ETHERNET' | 'WIFI' | 'NONE' | string
    ipAddress: string
    uptimeMinutes: number
    freeRamMb: number
    totalRamMb: number
    usbDevicesCount: number
    deviceMode: string
    kdsStation: string
    storeNumber: number
}

export interface GavilanHardwareBridge {
    getDeviceInfo: () => string
    getGuardianStatus?: () => string
    printEscPosTcp: (host: string, port: number, base64Data: string) => string
    printEscPosUsb: (base64Data: string) => string
    scanLanPrinters: (subnetPrefix: string) => string
    enterKioskMode?: () => boolean
    exitKioskMode?: () => boolean
    openServerConfigDialog?: () => void
    setTerminalServerUrl?: (url: string) => boolean
    getTerminalServerUrl?: () => string
    getDeviceMode?: () => string
    setDeviceMode?: (mode: string, station: string) => boolean
    playKdsChime?: () => boolean
    installOtaApk?: (apkUrl: string, expectedSha256: string) => string
}

declare global {
    interface Window {
        GavilanHardware?: GavilanHardwareBridge
    }
}

export function getNativeAndroidBridge(): GavilanHardwareBridge | null {
    if (typeof window === 'undefined') return null
    const bridge = window.GavilanHardware
    if (!bridge || typeof bridge.printEscPosTcp !== 'function') return null
    return bridge
}

export function readNativeAndroidDeviceInfo(): NativeAndroidDeviceInfo | null {
    const bridge = getNativeAndroidBridge()
    if (!bridge || typeof bridge.getDeviceInfo !== 'function') return null
    try {
        const raw = bridge.getDeviceInfo()
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return null
        return {
            model: String(parsed.model || 'Android'),
            manufacturer: String(parsed.manufacturer || ''),
            androidRelease: String(parsed.androidRelease || '14'),
            sdkInt: Number(parsed.sdkInt || 34),
            appVersion: String(parsed.appVersion || '1.0.0'),
            localIpv4: String(parsed.localIpv4 || ''),
            isDeviceOwner: Boolean(parsed.isDeviceOwner),
            isLockTaskActive: Boolean(parsed.isLockTaskActive),
            currentUrl: String(parsed.currentUrl || ''),
            usbPrinterCount: Number(parsed.usbPrinterCount || 0),
            deviceMode: parsed.deviceMode ? String(parsed.deviceMode) : undefined,
            kdsStation: parsed.kdsStation ? String(parsed.kdsStation) : undefined,
        }
    } catch {
        return null
    }
}

export function readNativeGuardianStatus(): GuardianStatusInfo | null {
    const bridge = getNativeAndroidBridge()
    if (!bridge) return null
    if (typeof bridge.getGuardianStatus === 'function') {
        try {
            const parsed = JSON.parse(bridge.getGuardianStatus())
            if (parsed && typeof parsed === 'object') {
                return {
                    appVersion: String(parsed.appVersion || '1.2.0'),
                    deviceModel: String(parsed.deviceModel || parsed.model || 'Android'),
                    androidRelease: String(parsed.androidRelease || '14'),
                    sdkInt: Number(parsed.sdkInt || 34),
                    isDeviceOwner: Boolean(parsed.isDeviceOwner),
                    isLockTaskActive: Boolean(parsed.isLockTaskActive),
                    statusBarDisabled: Boolean(parsed.statusBarDisabled),
                    networkType: String(parsed.networkType || 'NONE').toUpperCase(),
                    ipAddress: String(parsed.ipAddress || parsed.localIpv4 || ''),
                    uptimeMinutes: Number(parsed.uptimeMinutes || 0),
                    freeRamMb: Number(parsed.freeRamMb || 0),
                    totalRamMb: Number(parsed.totalRamMb || 0),
                    usbDevicesCount: Number(parsed.usbDevicesCount || parsed.usbPrinterCount || 0),
                    deviceMode: String(parsed.deviceMode || 'POS'),
                    kdsStation: String(parsed.kdsStation || ''),
                    storeNumber: Number(parsed.storeNumber || 14),
                }
            }
        } catch {
            // fallback to basic getDeviceInfo
        }
    }
    const basic = readNativeAndroidDeviceInfo()
    if (!basic) return null
    return {
        appVersion: basic.appVersion,
        deviceModel: basic.model,
        androidRelease: basic.androidRelease,
        sdkInt: basic.sdkInt,
        isDeviceOwner: basic.isDeviceOwner,
        isLockTaskActive: basic.isLockTaskActive,
        statusBarDisabled: basic.isDeviceOwner && basic.isLockTaskActive,
        networkType: basic.localIpv4 ? 'ETHERNET' : 'NONE',
        ipAddress: basic.localIpv4,
        uptimeMinutes: 0,
        freeRamMb: 0,
        totalRamMb: 0,
        usbDevicesCount: basic.usbPrinterCount,
        deviceMode: basic.deviceMode || 'POS',
        kdsStation: basic.kdsStation || '',
        storeNumber: 14,
    }
}

export function loadTerminalConfig(): TerminalConfig {
    if (typeof window === 'undefined') return { ...DEFAULT_TERMINAL_CONFIG }
    try {
        const raw = window.localStorage.getItem(TERMINAL_CONFIG_STORAGE_KEY)
        if (!raw) return { ...DEFAULT_TERMINAL_CONFIG }
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_TERMINAL_CONFIG }
        return {
            ...DEFAULT_TERMINAL_CONFIG,
            ...parsed,
            storeNumber: Number(parsed.storeNumber) > 0 ? Number(parsed.storeNumber) : DEFAULT_TERMINAL_CONFIG.storeNumber,
        }
    } catch {
        return { ...DEFAULT_TERMINAL_CONFIG }
    }
}

export function saveTerminalConfig(cfg: TerminalConfig): void {
    if (typeof window === 'undefined') return
    try {
        window.localStorage.setItem(TERMINAL_CONFIG_STORAGE_KEY, JSON.stringify(cfg))
    } catch {
        // ignore storage quota errors
    }
}

export function sanitizeEscPosAscii(input: string): string {
    return String(input || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[¡¿]/g, '')
        .replace(/[—–]/g, '-')
        .replace(/[×]/g, 'x')
        .replace(/[·•]/g, '|')
        .replace(/[^\x20-\x7E\n]/g, '')
}

function pushBytes(out: number[], bytes: number[]): void {
    for (let i = 0; i < bytes.length; i++) out.push(bytes[i])
}

function pushText(out: number[], text: string): void {
    const clean = sanitizeEscPosAscii(text)
    for (let i = 0; i < clean.length; i++) {
        out.push(clean.charCodeAt(i) & 0x7f)
    }
}

function padColumns(left: string, right: string, width: number): string {
    const l = sanitizeEscPosAscii(left)
    const r = sanitizeEscPosAscii(right)
    if (l.length + r.length + 1 >= width) {
        const maxLeft = Math.max(4, width - r.length - 1)
        return `${l.slice(0, maxLeft)} ${r}`
    }
    return `${l}${' '.repeat(width - l.length - r.length)}${r}`
}

export function bytesToBase64(bytes: Uint8Array): string {
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(bytes).toString('base64')
    }
    let binary = ''
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i])
    }
    return btoa(binary)
}

export function parseLanIpPort(rawTarget: string): { ok: true; host: string; port: number } | { ok: false; error: string } {
    const cleaned = String(rawTarget || '').trim()
    const match = cleaned.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?$/)
    if (!match) {
        return { ok: false, error: 'IP de impresora invalida. Usa formato 192.168.x.x:9100' }
    }
    const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]
    if (octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) {
        return { ok: false, error: 'Octetos IP fuera de rango (0-255).' }
    }
    const [a, b] = octets
    const isPrivate = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
    if (!isPrivate) {
        return { ok: false, error: 'Solo se permiten impresoras en red local privada (192.168.x.x, 10.x.x.x, 172.16-31.x.x).' }
    }
    const port = match[5] ? Number(match[5]) : 9100
    if (port !== 9100 && port !== 9101 && port !== 9102) {
        return { ok: false, error: 'Puerto no permitido (usa 9100, 9101 o 9102).' }
    }
    return { ok: true, host: octets.join('.'), port }
}

export interface EscPosReceiptPayload {
    profile: EscPosPrinterProfile
    terminalLabel: string
    storeName: string
    storePhone?: string
    orderNumber: number
    diningOption: DiningMode
    customerName?: string
    vehicleLabel?: string
    lines: RegisterCartLine[]
    rawSubtotal: number
    totalDiscount: number
    discountLabel?: string | null
    subtotal: number
    taxRatePct: number
    taxAmount: number
    totalAmount: number
    tenderLabel: string
    cashChangeDue?: number
    authCode?: string
    openDrawer: boolean
    headerText?: string
    footerText?: string
    timestampText?: string
    isRush?: boolean
    /** Pre-tax tip collected on card/cash */
    tipAmount?: number
    /** USDA FNS EBT CalFresh remaining FoodBalance line */
    ebtFoodBalance?: number | null
    /** Loyalty phone enrolled/checked-in on receipt */
    loyaltyPhone?: string | null
    loyaltyPointsEarned?: number
    /** Card signature required (>=$100 threshold) */
    signatureRequired?: boolean
    signatureCaptured?: boolean
    /** Gift card 8627... masked number + remaining/new balance */
    giftCardMaskedNumber?: string | null
    giftCardNewBalance?: number | null
    /** Store-and-Forward offline capture flag */
    isOfflineSaf?: boolean
}

/**
 * Generates exact ESC/POS binary bytes (`Uint8Array`) + Base64 for:
 * - `TP200_80MM` (42-column thermal receipt + cut + optional RJ12 drawer kick)
 * - `EPSON_L90_LABEL` (32-column liner-free bag label + cut)
 * - `DRAWER_ONLY` (pure RJ12 Pin 2 + Pin 5 solenoid pulse, 0 paper)
 */
export function buildEscPosPayload(input: EscPosReceiptPayload): { bytes: Uint8Array; base64: string; byteLength: number } {
    const out: number[] = []
    const ESC_INIT = [0x1b, 0x40]
    const ALIGN_LEFT = [0x1b, 0x61, 0x00]
    const ALIGN_CENTER = [0x1b, 0x61, 0x01]
    const SIZE_NORMAL = [0x1d, 0x21, 0x00]
    const SIZE_DOUBLE = [0x1d, 0x21, 0x11]
    const SIZE_TALL = [0x1d, 0x21, 0x01]
    const BOLD_ON = [0x1b, 0x45, 0x01]
    const BOLD_OFF = [0x1b, 0x45, 0x00]
    const INVERT_ON = [0x1d, 0x42, 0x01]
    const INVERT_OFF = [0x1d, 0x42, 0x00]
    const CUT_PARTIAL = [0x1d, 0x56, 0x42, 0x00]
    const DRAWER_PIN2 = [0x1b, 0x70, 0x00, 0x19, 0xfa]
    const DRAWER_PIN5 = [0x1b, 0x70, 0x01, 0x19, 0xfa]

    pushBytes(out, ESC_INIT)

    if (input.profile === 'DRAWER_ONLY') {
        pushBytes(out, DRAWER_PIN2)
        pushBytes(out, DRAWER_PIN5)
        const bytes = new Uint8Array(out)
        return { bytes, base64: bytesToBase64(bytes), byteLength: bytes.length }
    }

    const customerSafeStore = formatCustomerStoreName(input.storeName, 'en')
    const nowText =
        input.timestampText ||
        new Date().toLocaleString('en-US', {
            timeZone: 'America/Los_Angeles',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
        })

    if (input.profile === 'EPSON_L90_LABEL') {
        const W = 32
        pushBytes(out, ALIGN_CENTER)
        pushBytes(out, SIZE_DOUBLE)
        pushText(out, `#${input.orderNumber} ${input.diningOption}\n`)
        if (input.isRush) {
            pushBytes(out, SIZE_NORMAL)
            pushBytes(out, INVERT_ON)
            pushText(out, ` *** PRIORIDAD RUSH *** \n`)
            pushBytes(out, INVERT_OFF)
        }
        const labelBulkPolicy = evaluateBulkPrepTimePolicy(
            input.lines.map(l => ({ name: l.name, qty: l.qty })),
            input.diningOption === 'DRIVE-THRU' ? 'DRIVE_THRU' : input.diningOption === 'TO GO' ? 'PICKUP' : 'IN_STORE',
            { subtotalUsd: input.rawSubtotal || input.subtotal }
        )
        if (labelBulkPolicy.requiresExtendedPrep) {
            pushBytes(out, SIZE_NORMAL)
            pushBytes(out, INVERT_ON)
            pushText(out, ` *** PREP ${labelBulkPolicy.estimatedPrepMinutes} MIN OBLIGATORIO *** \n`)
            pushBytes(out, INVERT_OFF)
        }
        pushBytes(out, SIZE_NORMAL)
        pushBytes(out, BOLD_ON)
        pushText(out, `TACOS GAVILAN | ${input.terminalLabel}\n`)
        pushBytes(out, BOLD_OFF)
        if (input.customerName || input.vehicleLabel) {
            pushText(out, `${[input.customerName, input.vehicleLabel].filter(Boolean).join(' - ')}\n`)
        }
        pushText(out, `${'-'.repeat(W)}\n`)
        pushBytes(out, ALIGN_LEFT)

        const groups = groupLinesByPlate(input.lines)
        for (const grp of groups) {
            if (groups.length > 1) {
                pushBytes(out, BOLD_ON)
                pushText(out, `=== ${plateWord(input.diningOption, true)} ${grp.plate} ===\n`)
                pushBytes(out, BOLD_OFF)
            }
            const sepGroups = groupLinesBySeparator(grp.lines)
            for (let sgIdx = 0; sgIdx < sepGroups.length; sgIdx++) {
                const sg = sepGroups[sgIdx]
                if (sgIdx > 0) {
                    pushText(out, `${'-'.repeat(W)}\n`)
                }
                for (const line of sg.lines) {
                    pushBytes(out, BOLD_ON)
                    pushText(out, `[ ] ${line.qty}x ${line.name}\n`)
                    pushBytes(out, BOLD_OFF)
                    if (isBulkHotBeverage96Oz(line.name)) {
                        const totalOz = line.qty * Math.max(1, getBulkHotBeverageOllaMultiplier(line.name)) * 96
                        pushBytes(out, INVERT_ON)
                        pushText(out, ` ! CAJA 96OZ/OLLA (${totalOz}oz) - NO VASO ! \n`)
                        pushBytes(out, INVERT_OFF)
                    }
                    for (const m of line.modifiers) {
                        if (m.isAlert) pushBytes(out, INVERT_ON)
                        const countPrefix = (m.count || 1) > 1 ? `${m.count}x ` : ''
                        pushText(out, `   * ${countPrefix}${m.name}\n`)
                        if (m.isAlert) pushBytes(out, INVERT_OFF)
                    }
                }
            }
        }
        pushText(out, `${'-'.repeat(W)}\n`)
        pushText(out, `${nowText}\n\n\n`)
        pushBytes(out, CUT_PARTIAL)
        const bytes = new Uint8Array(out)
        return { bytes, base64: bytesToBase64(bytes), byteLength: bytes.length }
    }

    // Standard 80mm Customer Receipt (42 columns)
    const W = 42
    pushBytes(out, ALIGN_CENTER)
    pushBytes(out, SIZE_DOUBLE)
    pushText(out, `${input.headerText || 'TACOS GAVILAN'}\n`)
    pushBytes(out, SIZE_NORMAL)
    pushText(out, `${customerSafeStore}\n`)
    if (input.storePhone) {
        pushText(out, `Tel: ${input.storePhone}\n`)
    }
    pushText(out, `${nowText}\n`)
    pushText(out, `${'-'.repeat(W)}\n`)
    pushBytes(out, SIZE_TALL)
    pushBytes(out, BOLD_ON)
    pushText(out, `ORDEN #${input.orderNumber}  (${input.diningOption})\n`)
    pushBytes(out, BOLD_OFF)
    pushBytes(out, SIZE_NORMAL)
    if (input.isRush) {
        pushBytes(out, INVERT_ON)
        pushText(out, ` *** PRIORIDAD RUSH *** \n`)
        pushBytes(out, INVERT_OFF)
    }
    const receiptBulkPolicy = evaluateBulkPrepTimePolicy(
        input.lines.map(l => ({ name: l.name, qty: l.qty })),
        input.diningOption === 'DRIVE-THRU' ? 'DRIVE_THRU' : input.diningOption === 'TO GO' ? 'PICKUP' : 'IN_STORE',
        { subtotalUsd: input.rawSubtotal || input.subtotal }
    )
    if (receiptBulkPolicy.requiresExtendedPrep) {
        pushBytes(out, INVERT_ON)
        pushText(out, ` *** TIEMPO PREP: ${receiptBulkPolicy.estimatedPrepMinutes} MIN OBLIGATORIO *** \n`)
        pushBytes(out, INVERT_OFF)
    }
    if (input.customerName || input.vehicleLabel) {
        pushText(out, `${[input.customerName, input.vehicleLabel].filter(Boolean).join(' | ')}\n`)
    }
    pushText(out, `Terminal: ${input.terminalLabel}\n`)
    pushText(out, `${'-'.repeat(W)}\n`)

    pushBytes(out, ALIGN_LEFT)
    const groups = groupLinesByPlate(input.lines)
    for (const grp of groups) {
        if (groups.length > 1) {
            pushBytes(out, BOLD_ON)
            pushText(out, `-- ${plateWord(input.diningOption, true)} ${grp.plate} --\n`)
            pushBytes(out, BOLD_OFF)
        }
        const sepGroups = groupLinesBySeparator(grp.lines)
        for (let sgIdx = 0; sgIdx < sepGroups.length; sgIdx++) {
            const sg = sepGroups[sgIdx]
            if (sgIdx > 0) {
                pushText(out, `${'-'.repeat(W)}\n`)
            }
            for (const line of sg.lines) {
                const totalStr = `$${lineTotal(line).toFixed(2)}`
                pushText(out, `${padColumns(`${line.qty}x ${line.name}`, totalStr, W)}\n`)
                if (isBulkHotBeverage96Oz(line.name)) {
                    const totalOz = line.qty * Math.max(1, getBulkHotBeverageOllaMultiplier(line.name)) * 96
                    pushBytes(out, INVERT_ON)
                    pushText(out, ` ! CAJA 96OZ/OLLA (${totalOz}oz) NO VASO ! \n`)
                    pushBytes(out, INVERT_OFF)
                }
                for (const m of line.modifiers) {
                    const countPrefix = (m.count || 1) > 1 ? `${m.count}x ` : ''
                    const extraStr = m.price > 0 ? `+$${(m.price * (m.count || 1)).toFixed(2)}` : ''
                    if (m.isAlert) pushBytes(out, INVERT_ON)
                    pushText(out, `${padColumns(`   ${countPrefix}${m.name}`, extraStr, W)}\n`)
                    if (m.isAlert) pushBytes(out, INVERT_OFF)
                }
            }
        }
    }

    pushText(out, `${'-'.repeat(W)}\n`)
    pushText(out, `${padColumns('Subtotal', `$${input.rawSubtotal.toFixed(2)}`, W)}\n`)
    if (input.totalDiscount > 0) {
        pushText(out, `${padColumns(input.discountLabel || 'Descuento', `-$${input.totalDiscount.toFixed(2)}`, W)}\n`)
    }
    pushText(out, `${padColumns(`Tax (${input.taxRatePct.toFixed(2)}%)`, `$${input.taxAmount.toFixed(2)}`, W)}\n`)
    if (GAVILAN_POS_TIPS_ENABLED && typeof input.tipAmount === 'number' && input.tipAmount > 0) {
        pushText(out, `${padColumns('Propina / Tip', `$${input.tipAmount.toFixed(2)}`, W)}\n`)
    }
    pushBytes(out, BOLD_ON)
    pushBytes(out, SIZE_TALL)
    pushText(out, `${padColumns('TOTAL USD', `$${input.totalAmount.toFixed(2)}`, W)}\n`)
    pushBytes(out, SIZE_NORMAL)
    pushBytes(out, BOLD_OFF)
    pushText(out, `${'-'.repeat(W)}\n`)
    pushText(out, `Pago: ${input.tenderLabel}\n`)
    if (typeof input.cashChangeDue === 'number' && input.cashChangeDue > 0) {
        pushBytes(out, BOLD_ON)
        pushText(out, `${padColumns('CAMBIO', `$${input.cashChangeDue.toFixed(2)}`, W)}\n`)
        pushBytes(out, BOLD_OFF)
    }
    if (typeof input.ebtFoodBalance === 'number' && Number.isFinite(input.ebtFoodBalance)) {
        pushBytes(out, BOLD_ON)
        pushText(out, `${padColumns('EBT FoodBalance', `$${input.ebtFoodBalance.toFixed(2)}`, W)}\n`)
        pushBytes(out, BOLD_OFF)
    }
    if (input.giftCardMaskedNumber) {
        pushText(out, `${padColumns('Gift Card', input.giftCardMaskedNumber, W)}\n`)
        if (typeof input.giftCardNewBalance === 'number') {
            pushText(out, `${padColumns('Gift Card Balance', `$${input.giftCardNewBalance.toFixed(2)}`, W)}\n`)
        }
    }
    if (input.authCode) {
        pushText(out, `Auth: ${input.authCode}${input.isOfflineSaf ? ' [SAF OFFLINE]' : ''}\n`)
    }
    if (input.loyaltyPhone) {
        const ptsText = input.loyaltyPointsEarned ? ` (+${input.loyaltyPointsEarned} pts)` : ''
        pushText(out, `Gavilan Rewards: ${input.loyaltyPhone}${ptsText}\n`)
    }
    if (input.signatureRequired) {
        pushText(out, `\n`)
        pushText(out, input.signatureCaptured ? `Firma digital capturada en CFD (OK)\n` : `X ____________________________________\n`)
        pushText(out, `Firma Cliente (>= $100.00 USD)\n`)
    }
    pushText(out, `\n`)
    pushBytes(out, ALIGN_CENTER)
    pushText(out, `${input.footerText || 'GRACIAS POR SU VISITA'}\n`)
    pushText(out, `tacosgavilan.com\n\n\n\n`)
    pushBytes(out, CUT_PARTIAL)

    if (input.openDrawer) {
        pushBytes(out, DRAWER_PIN2)
        pushBytes(out, DRAWER_PIN5)
    }

    const bytes = new Uint8Array(out)
    return { bytes, base64: bytesToBase64(bytes), byteLength: bytes.length }
}

export interface HardwarePrintResult {
    ok: boolean
    transportUsed: 'ANDROID_TCP' | 'ANDROID_USB' | 'LAN_SERVER_BRIDGE' | 'WEBUSB' | 'SIMULATED_NONE'
    bytesLength: number
    message: string
}

async function tryWebUsbPrint(bytes: Uint8Array): Promise<HardwarePrintResult> {
    const nav = typeof navigator !== 'undefined' ? (navigator as any) : null
    if (!nav?.usb) {
        return {
            ok: false,
            transportUsed: 'WEBUSB',
            bytesLength: bytes.length,
            message: 'WebUSB no disponible en este navegador (requiere HTTPS o la APK nativa Gavilan POS).',
        }
    }
    try {
        const existing = await nav.usb.getDevices()
        let device = existing?.[0]
        if (!device) {
            device = await nav.usb.requestDevice({ filters: [{ classCode: 7 }] })
        }
        await device.open()
        if (device.configuration === null) {
            await device.selectConfiguration(1)
        }
        const iface = device.configuration.interfaces.find((i: any) =>
            i.alternates.some((a: any) => a.interfaceClass === 7)
        ) || device.configuration.interfaces[0]
        await device.claimInterface(iface.interfaceNumber)
        const outEndpoint = iface.alternate.endpoints.find((e: any) => e.direction === 'out')
        if (!outEndpoint) {
            throw new Error('La impresora USB no expuso endpoint OUT.')
        }
        await device.transferOut(outEndpoint.endpointNumber, bytes)
        await device.close()
        return {
            ok: true,
            transportUsed: 'WEBUSB',
            bytesLength: bytes.length,
            message: `Impresion USB directa exitosa (${bytes.length} bytes enviados por WebUSB).`,
        }
    } catch (err: any) {
        return {
            ok: false,
            transportUsed: 'WEBUSB',
            bytesLength: bytes.length,
            message: err?.message || 'Error al imprimir por WebUSB.',
        }
    }
}

/**
 * Unified hardware print router:
 * 1) Inside Gavilan POS Android APK -> direct TCP `:9100` socket or native Android USB Host API.
 * 2) Inside Chrome browser -> local LAN server `/api/gavilan-pos/overview` (`TEST_TCP_PRINT`) or WebUSB.
 */
export async function dispatchHardwarePrint(params: {
    config: TerminalConfig
    payload: EscPosReceiptPayload
    targetIpOverride?: string
    authHeaders?: Record<string, string>
}): Promise<HardwarePrintResult> {
    const built = buildEscPosPayload(params.payload)
    const transport = params.config.printerTransport
    if (transport === 'NONE') {
        return {
            ok: true,
            transportUsed: 'SIMULATED_NONE',
            bytesLength: built.byteLength,
            message: 'Impresion desactivada en Ajustes de Caja (solo registro en base de datos).',
        }
    }

    const nativeBridge = getNativeAndroidBridge()

    if (transport === 'USB') {
        if (nativeBridge && typeof nativeBridge.printEscPosUsb === 'function') {
            try {
                const rawRes = nativeBridge.printEscPosUsb(built.base64)
                const parsed = JSON.parse(rawRes)
                return {
                    ok: Boolean(parsed?.ok),
                    transportUsed: 'ANDROID_USB',
                    bytesLength: built.byteLength,
                    message: String(parsed?.message || (parsed?.ok ? 'Impreso por USB nativo Android.' : 'Sin impresora USB detectada.')),
                }
            } catch (err: any) {
                return {
                    ok: false,
                    transportUsed: 'ANDROID_USB',
                    bytesLength: built.byteLength,
                    message: err?.message || 'Error en puente USB Android.',
                }
            }
        }
        return tryWebUsbPrint(built.bytes)
    }

    // TCP_9100 route
    const targetRaw = params.targetIpOverride || (
        params.payload.profile === 'EPSON_L90_LABEL'
            ? params.config.labelPrinterIpPort
            : params.config.printerIpPort
    )
    const parsedTarget = parseLanIpPort(targetRaw)
    if (!parsedTarget.ok) {
        return {
            ok: false,
            transportUsed: nativeBridge ? 'ANDROID_TCP' : 'LAN_SERVER_BRIDGE',
            bytesLength: built.byteLength,
            message: parsedTarget.error,
        }
    }

    // Priority 1: Store Edge Hub LAN (:8765) with real DLE EOT status check & automatic backup printer failover
    const cleanHubUrl = normalizeEdgeHubUrl(params.config.edgeHubUrl)
    const parsedBackup = params.config.backupPrinterIpPort ? parseLanIpPort(params.config.backupPrinterIpPort) : null
    if (cleanHubUrl) {
        const hubRes = await printViaEdgeHubWithFailover(cleanHubUrl, {
            host: parsedTarget.host,
            port: parsedTarget.port,
            backupHost: parsedBackup?.ok ? parsedBackup.host : undefined,
            backupPort: parsedBackup?.ok ? parsedBackup.port : undefined,
            rawEscPosBase64: built.base64,
            checkStatus: true,
        })
        if (hubRes.ok) {
            return {
                ok: true,
                transportUsed: 'LAN_SERVER_BRIDGE',
                bytesLength: built.byteLength,
                message: hubRes.message,
            }
        }
        // If Edge Hub is temporarily offline, fall through cleanly to native Android TCP or Next.js LAN bridge
    }

    // Priority 2: Native Android APK opens raw TCP socket directly on the tablet's RJ45/Wi-Fi LAN (with backup failover)
    if (nativeBridge) {
        try {
            const rawRes = nativeBridge.printEscPosTcp(parsedTarget.host, parsedTarget.port, built.base64)
            const parsed = JSON.parse(rawRes)
            if (parsed?.ok) {
                return {
                    ok: true,
                    transportUsed: 'ANDROID_TCP',
                    bytesLength: built.byteLength,
                    message: String(parsed?.message || `Impresion TCP directa exitosa en ${parsedTarget.host}:${parsedTarget.port} (${built.byteLength} bytes).`),
                }
            }
            if (parsedBackup?.ok) {
                const bkRes = JSON.parse(nativeBridge.printEscPosTcp(parsedBackup.host, parsedBackup.port, built.base64))
                if (bkRes?.ok) {
                    return {
                        ok: true,
                        transportUsed: 'ANDROID_TCP',
                        bytesLength: built.byteLength,
                        message: `Impresora primaria falló — impreso en respaldo ${parsedBackup.host}:${parsedBackup.port} (${built.byteLength} bytes).`,
                    }
                }
            }
            return {
                ok: false,
                transportUsed: 'ANDROID_TCP',
                bytesLength: built.byteLength,
                message: String(parsed?.message || `No se pudo conectar a ${parsedTarget.host}:${parsedTarget.port}.`),
            }
        } catch (err: any) {
            return {
                ok: false,
                transportUsed: 'ANDROID_TCP',
                bytesLength: built.byteLength,
                message: err?.message || 'Error en puente TCP nativo Android.',
            }
        }
    }

    // Priority 2: Chrome browser -> local PC Next.js server TCP bridge
    try {
        const res = await fetch('/api/gavilan-pos/overview', {
            method: 'POST',
            credentials: 'include',
            headers: {
                'Content-Type': 'application/json',
                ...(params.authHeaders || {}),
            },
            signal: AbortSignal.timeout(12_000),
            body: JSON.stringify({
                action: 'TEST_TCP_PRINT',
                targetIpPort: `${parsedTarget.host}:${parsedTarget.port}`,
                printerProfile: params.payload.profile,
                rawEscPosBase64: built.base64,
                receiptHeader: params.payload.headerText || params.config.receiptHeader,
                receiptFooter: params.payload.footerText || params.config.receiptFooter,
            }),
        })
        const data = await res.json().catch(() => ({}))
        if (data?.cloudRestricted) {
            return {
                ok: false,
                transportUsed: 'LAN_SERVER_BRIDGE',
                bytesLength: built.byteLength,
                message: 'En nube Vercel la impresion TCP :9100 requiere abrir Caja 1 desde la APK nativa Gavilan POS (o probar desde tu servidor PC local).',
            }
        }
        const pr = data?.printResult
        return {
            ok: Boolean(res.ok && pr?.connected),
            transportUsed: 'LAN_SERVER_BRIDGE',
            bytesLength: pr?.bytesLength ?? built.byteLength,
            message: String(pr?.message || data?.error || 'No se recibio respuesta de la impresora.'),
        }
    } catch (err: any) {
        return {
            ok: false,
            transportUsed: 'LAN_SERVER_BRIDGE',
            bytesLength: built.byteLength,
            message: err?.message || 'Error de red al contactar puente de impresion local.',
        }
    }
}

export async function dispatchLanPrinterScan(params: {
    subnetPrefix?: string
    authHeaders?: Record<string, string>
}): Promise<{ ok: boolean; scannedSubnet: string; printers: { ipPort: string; latencyMs: number }[]; message?: string }> {
    const nativeBridge = getNativeAndroidBridge()
    if (nativeBridge && typeof nativeBridge.scanLanPrinters === 'function') {
        try {
            const raw = nativeBridge.scanLanPrinters(params.subnetPrefix || '')
            const parsed = JSON.parse(raw)
            return {
                ok: Boolean(parsed?.ok),
                scannedSubnet: String(parsed?.scannedSubnet || params.subnetPrefix || 'LAN'),
                printers: Array.isArray(parsed?.printers) ? parsed.printers : [],
                message: parsed?.message ? String(parsed.message) : undefined,
            }
        } catch (err: any) {
            return { ok: false, scannedSubnet: '', printers: [], message: err?.message || 'Error en escaner LAN Android.' }
        }
    }

    try {
        const res = await fetch('/api/gavilan-pos/overview', {
            method: 'POST',
            credentials: 'include',
            headers: {
                'Content-Type': 'application/json',
                ...(params.authHeaders || {}),
            },
            signal: AbortSignal.timeout(25_000),
            body: JSON.stringify({
                action: 'SCAN_WAREHOUSE_PRINTERS',
                subnetPrefix: params.subnetPrefix || undefined,
            }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data?.ok) {
            return { ok: false, scannedSubnet: '', printers: [], message: data?.error || 'Error escaneando red local.' }
        }
        if (data?.scanResult?.cloudRestricted) {
            return {
                ok: false,
                scannedSubnet: data.scanResult.scannedSubnet || '',
                printers: [],
                message: 'El escaner LAN :9100 requiere la APK nativa Gavilan POS o correr en servidor local PC.',
            }
        }
        return {
            ok: true,
            scannedSubnet: String(data?.scanResult?.scannedSubnet || ''),
            printers: Array.isArray(data?.scanResult?.discoveredPrinters) ? data.scanResult.discoveredPrinters : [],
        }
    } catch (err: any) {
        return { ok: false, scannedSubnet: '', printers: [], message: err?.message || 'Timeout escaneando subred.' }
    }
}

/**
 * Generates real 42-column 80mm ESC/POS thermal binary bytes for the complete
 * 16-Section Manager Z-Report (all 16 sections ON, including CASH_OVER_SHORT,
 * TOTAL_REMOVAL, LABOR, and EMPLOYEE_SIGNATURE).
 */
export function buildEscPosZReportPayload(
    report: Full16SectionZReport
): { bytes: Uint8Array; base64: string; byteLength: number } {
    const out: number[] = []
    const W = 42
    const ESC_INIT = [0x1b, 0x40]
    const ALIGN_LEFT = [0x1b, 0x61, 0x00]
    const ALIGN_CENTER = [0x1b, 0x61, 0x01]
    const SIZE_NORMAL = [0x1d, 0x21, 0x00]
    const SIZE_TALL = [0x1d, 0x21, 0x01]
    const BOLD_ON = [0x1b, 0x45, 0x01]
    const BOLD_OFF = [0x1b, 0x45, 0x00]
    const CUT_PARTIAL = [0x1d, 0x56, 0x42, 0x00]
    const usd = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`
    const lineSep = `${'-'.repeat(W)}\n`
    const sectionHead = (idx: number, title: string) => {
        pushBytes(out, BOLD_ON)
        pushText(out, `[${idx}/16] ${title}\n`)
        pushBytes(out, BOLD_OFF)
    }

    pushBytes(out, ESC_INIT)
    pushBytes(out, ALIGN_CENTER)
    pushBytes(out, BOLD_ON)
    pushBytes(out, SIZE_TALL)
    pushText(out, `TACOS GAVILAN - REPORTE Z\n`)
    pushBytes(out, SIZE_NORMAL)
    pushText(out, `Sucursal #${report.storeNumber} ${report.storeName}\n`)
    pushBytes(out, BOLD_OFF)
    pushText(out, `Fecha Operativa: ${report.businessDate} (${report.shiftLabel})\n`)
    pushText(out, `Cerrado por: ${report.closedBy}\n`)
    pushText(out, `${'='.repeat(W)}\n`)

    pushBytes(out, ALIGN_LEFT)

    // 1. SALES_TAX
    sectionHead(1, 'VENTAS E IMPUESTOS (SALES_TAX)')
    pushText(out, `${padColumns('Gross Sales', usd(report.salesTax.grossSales), W)}\n`)
    pushText(out, `${padColumns('Net Sales', usd(report.salesTax.netSales), W)}\n`)
    pushText(out, `${padColumns('Taxable Sales', usd(report.salesTax.taxableSales), W)}\n`)
    pushText(out, `${padColumns('EBT Non-Taxable', usd(report.salesTax.nonTaxableEbtSales), W)}\n`)
    pushText(out, `${padColumns(`Sales Tax (${report.salesTax.taxRatePct.toFixed(2)}%)`, usd(report.salesTax.taxCollected), W)}\n`)
    pushText(out, lineSep)

    // 2. SALES_CATEGORIES
    sectionHead(2, 'CATEGORIAS (SALES_CATEGORIES)')
    if (report.salesCategories.length === 0) {
        pushText(out, `  (Sin categorias registradas)\n`)
    } else {
        for (const cat of report.salesCategories.slice(0, 16)) {
            pushText(out, `${padColumns(`${cat.category} (${cat.qty})`, usd(cat.amount), W)}\n`)
        }
    }
    pushText(out, lineSep)

    // 3. REVENUE_CENTER
    sectionHead(3, 'CENTRO DE INGRESOS (REVENUE_CENTER)')
    pushText(out, `${padColumns(`${report.revenueCenter.name} (${report.revenueCenter.orderCount})`, usd(report.revenueCenter.netSales), W)}\n`)
    pushText(out, lineSep)

    // 4. PAYMENT_DETAILS
    sectionHead(4, 'DETALLE ORDENES (PAYMENT_DETAILS)')
    pushText(out, `${padColumns('Ordenes / Pagadas', `${report.paymentDetails.orderCount} / ${report.paymentDetails.paidOrderCount}`, W)}\n`)
    pushText(out, `${padColumns('Pendientes Ventanilla', `${report.paymentDetails.pendingWindowCount} (${usd(report.paymentDetails.pendingWindowTotal)})`, W)}\n`)
    pushText(out, `${padColumns('Ticket Promedio', usd(report.paymentDetails.avgTicket), W)}\n`)
    pushText(out, `${padColumns('Offline SAF', `${report.paymentDetails.offlineSafCount} (${usd(report.paymentDetails.offlineSafTotal)})`, W)}\n`)
    pushText(out, lineSep)

    // 5. SERVER_TIP_OUTS (hidden while GAVILAN_POS_TIPS_ENABLED = false)
    if (GAVILAN_POS_TIPS_ENABLED) {
        sectionHead(5, 'PROPINAS (SERVER_TIP_OUTS)')
        pushText(out, `${padColumns('Propinas Tarjeta', usd(report.serverTipOuts.cardTips), W)}\n`)
        pushText(out, `${padColumns('Propinas Efectivo Decl.', usd(report.serverTipOuts.declaredCashTips), W)}\n`)
        pushText(out, `${padColumns('Total Propinas', usd(report.serverTipOuts.totalTips), W)}\n`)
        pushText(out, lineSep)
    }

    // 6. TOTAL_VOID
    sectionHead(6, 'ANULACIONES (TOTAL_VOID)')
    pushText(out, `${padColumns('Voids / Waste / Refunds', `${report.totalVoid.voidCount} / ${report.totalVoid.wasteCount} / ${report.totalVoid.refundCount}`, W)}\n`)
    pushText(out, `${padColumns('Monto Estimado Voids', usd(report.totalVoid.estimatedVoidAmount), W)}\n`)
    pushText(out, lineSep)

    // 7. TOTAL_DISCOUNTS
    sectionHead(7, 'DESCUENTOS (TOTAL_DISCOUNTS)')
    pushText(out, `${padColumns(`Ordenes (${report.totalDiscounts.discountedOrdersCount})`, `-${usd(report.totalDiscounts.totalDiscountAmount)}`, W)}\n`)
    for (const d of report.totalDiscounts.byReason.slice(0, 8)) {
        pushText(out, `${padColumns(`  ${d.reason} (${d.count})`, `-${usd(d.amount)}`, W)}\n`)
    }
    pushText(out, lineSep)

    // 8. CREDIT_CARD_BREAKDOWN
    sectionHead(8, 'TARJETAS Y GIFT CARDS')
    pushText(out, `${padColumns('Tarjetas Ventas', usd(report.creditCardBreakdown.cardSales), W)}\n`)
    if (GAVILAN_POS_TIPS_ENABLED) {
        pushText(out, `${padColumns('Tarjetas + Propinas', usd(report.creditCardBreakdown.cardTotalWithTips), W)}\n`)
    }
    pushText(out, `${padColumns('Gift Cards (8627)', usd(report.creditCardBreakdown.giftCardSales), W)}\n`)
    pushText(out, lineSep)

    // 9. PAYMENTS_BREAKDOWN
    sectionHead(9, 'DESGLOSE PAGOS (PAYMENTS_BREAKDOWN)')
    pushText(out, `${padColumns('Efectivo (Cash)', usd(report.paymentsBreakdown.cash), W)}\n`)
    pushText(out, `${padColumns('Tarjeta (Card)', usd(report.paymentsBreakdown.card), W)}\n`)
    pushText(out, `${padColumns('EBT CalFresh (0% Tax)', usd(report.paymentsBreakdown.ebtFood), W)}\n`)
    pushText(out, `${padColumns('EBT Cash', usd(report.paymentsBreakdown.ebtCash), W)}\n`)
    pushText(out, `${padColumns('Gift Card', usd(report.paymentsBreakdown.giftCard), W)}\n`)
    pushText(out, `${padColumns('Delivery 3PD', usd(report.paymentsBreakdown.delivery3pd), W)}\n`)
    pushBytes(out, BOLD_ON)
    pushText(out, `${padColumns('TOTAL RECAUDADO USD', usd(report.paymentsBreakdown.total), W)}\n`)
    pushBytes(out, BOLD_OFF)
    pushText(out, lineSep)

    // 10. PAYOUT_BREAKDOWN
    sectionHead(10, 'MOVIMIENTOS CAJON (PAYOUT_BREAKDOWN)')
    pushText(out, `${padColumns('Paid In', usd(report.payoutBreakdown.paidIns), W)}\n`)
    pushText(out, `${padColumns('Safe Drops', `-${usd(report.payoutBreakdown.safeDrops)}`, W)}\n`)
    pushText(out, `${padColumns('Paid Outs', `-${usd(report.payoutBreakdown.paidOuts)}`, W)}\n`)
    pushText(out, `${padColumns('Cash Refunds', `-${usd(report.payoutBreakdown.cashRefunds)}`, W)}\n`)
    pushText(out, `${padColumns('No-Sale (PIN Auditados)', `${report.payoutBreakdown.noSaleCount}`, W)}\n`)
    pushText(out, lineSep)

    // 11. DEPOSIT_SUMMARY
    sectionHead(11, 'DEPOSITO (DEPOSIT_SUMMARY)')
    pushText(out, `${padColumns('Fondo Inicial', usd(report.depositSummary.startingBank), W)}\n`)
    pushText(out, `${padColumns('Efectivo Esperado', usd(report.depositSummary.expectedCloseoutCash), W)}\n`)
    pushText(out, `${padColumns('Deposito Esperado', usd(report.depositSummary.expectedDeposit), W)}\n`)
    pushText(out, lineSep)

    // 12. DELIVERY
    sectionHead(12, 'CANALES (DELIVERY / DINE / DT)')
    pushText(out, `${padColumns('For Here', usd(report.delivery.forHere), W)}\n`)
    pushText(out, `${padColumns('To Go', usd(report.delivery.toGo), W)}\n`)
    pushText(out, `${padColumns('Drive-Thru', usd(report.delivery.driveThru), W)}\n`)
    pushText(out, `${padColumns('Delivery 3PD', usd(report.delivery.delivery3pd), W)}\n`)
    pushText(out, lineSep)

    // 13. TOTAL_REMOVAL (ON!)
    sectionHead(13, 'ITEMS REMOVIDOS (TOTAL_REMOVAL ON)')
    pushText(out, `${padColumns('Items Removidos', `${report.totalRemoval.removedItemsCount}`, W)}\n`)
    pushText(out, `${padColumns('Valor Estimado', usd(report.totalRemoval.removedItemsEstimatedUsd), W)}\n`)
    pushText(out, lineSep)

    // 14. LABOR (ON!)
    sectionHead(14, 'NOMINA Y DESCANSOS CA (LABOR ON)')
    pushText(out, `${padColumns('Personal / Horas', `${report.labor.activeStaffCount} / ${report.labor.totalLaborHours.toFixed(2)}h`, W)}\n`)
    pushText(out, `${padColumns('Labor Est. / % Venta', `${usd(report.labor.estimatedLaborCostUsd)} (${report.labor.laborPctOfNetSales.toFixed(1)}%)`, W)}\n`)
    pushText(out, `${padColumns('Alertas 5a Hora CA', `${report.labor.mealPenaltyWarnings}`, W)}\n`)
    pushText(out, lineSep)

    // 15. CASH_OVER_SHORT (ON!)
    sectionHead(15, 'ARQUEO CIEGO (CASH_OVER_SHORT ON)')
    pushText(out, `${padColumns('Efectivo Esperado', usd(report.cashOverShort.expectedCash), W)}\n`)
    pushText(out, `${padColumns('Efectivo Contado', usd(report.cashOverShort.countedCash), W)}\n`)
    pushBytes(out, BOLD_ON)
    const sign = report.cashOverShort.variance > 0 ? '+' : ''
    pushText(out, `${padColumns(`DIFERENCIA (${report.cashOverShort.status})`, `${sign}${usd(report.cashOverShort.variance)}`, W)}\n`)
    pushBytes(out, BOLD_OFF)
    pushText(out, lineSep)

    // 16. EMPLOYEE_SIGNATURE (ON!)
    sectionHead(16, 'FIRMA GERENTE (EMPLOYEE_SIGNATURE ON)')
    pushText(out, `Gerente: ${report.employeeSignature.managerName}\n`)
    pushText(out, report.employeeSignature.signed ? `Firma digital verificada en POS (OK)\n` : `X ____________________________________\n`)
    pushText(out, `\n\n\n`)
    pushBytes(out, CUT_PARTIAL)

    const bytes = new Uint8Array(out)
    return { bytes, base64: bytesToBase64(bytes), byteLength: bytes.length }
}

/** Sends a pre-built ESC/POS Z-Report buffer to the terminal's configured thermal printer. */
export async function dispatchZReportHardwarePrint(params: {
    config: TerminalConfig
    report: Full16SectionZReport
    authHeaders?: Record<string, string>
}): Promise<HardwarePrintResult> {
    const built = buildEscPosZReportPayload(params.report)
    const transport = params.config.printerTransport
    if (transport === 'NONE') {
        return {
            ok: true,
            transportUsed: 'SIMULATED_NONE',
            bytesLength: built.byteLength,
            message: `Reporte Z ESC/POS generado (${built.byteLength} bytes, impresora en modo NONE).`,
        }
    }
    const nativeBridge = getNativeAndroidBridge()
    if (transport === 'USB') {
        if (nativeBridge && typeof nativeBridge.printEscPosUsb === 'function') {
            try {
                const parsed = JSON.parse(nativeBridge.printEscPosUsb(built.base64))
                return {
                    ok: Boolean(parsed?.ok),
                    transportUsed: 'ANDROID_USB',
                    bytesLength: built.byteLength,
                    message: String(parsed?.message || 'Reporte Z enviado a impresora USB.'),
                }
            } catch (err: any) {
                return { ok: false, transportUsed: 'ANDROID_USB', bytesLength: built.byteLength, message: err?.message || 'Error USB Android.' }
            }
        }
        return tryWebUsbPrint(built.bytes)
    }
    const parsedTarget = parseLanIpPort(params.config.printerIpPort)
    if (!parsedTarget.ok) {
        return { ok: false, transportUsed: nativeBridge ? 'ANDROID_TCP' : 'LAN_SERVER_BRIDGE', bytesLength: built.byteLength, message: parsedTarget.error }
    }
    if (nativeBridge) {
        try {
            const parsed = JSON.parse(nativeBridge.printEscPosTcp(parsedTarget.host, parsedTarget.port, built.base64))
            return {
                ok: Boolean(parsed?.ok),
                transportUsed: 'ANDROID_TCP',
                bytesLength: built.byteLength,
                message: String(parsed?.message || (parsed?.ok ? `Reporte Z impreso en ${parsedTarget.host}:${parsedTarget.port}` : 'Error de impresion TCP.')),
            }
        } catch (err: any) {
            return { ok: false, transportUsed: 'ANDROID_TCP', bytesLength: built.byteLength, message: err?.message || 'Error puente TCP Android.' }
        }
    }
    try {
        const res = await fetch('/api/gavilan-pos/overview', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...(params.authHeaders || {}) },
            signal: AbortSignal.timeout(12_000),
            body: JSON.stringify({
                action: 'TEST_TCP_PRINT',
                targetIpPort: `${parsedTarget.host}:${parsedTarget.port}`,
                printerProfile: 'TP200_80MM',
                rawEscPosBase64: built.base64,
            }),
        })
        const data = await res.json().catch(() => ({}))
        if (data?.cloudRestricted) {
            return {
                ok: false,
                transportUsed: 'LAN_SERVER_BRIDGE',
                bytesLength: built.byteLength,
                message: 'En nube Vercel la impresion TCP :9100 requiere abrir desde la APK nativa Gavilan POS o servidor local.',
            }
        }
        const pr = data?.printResult
        return {
            ok: Boolean(res.ok && pr?.connected),
            transportUsed: 'LAN_SERVER_BRIDGE',
            bytesLength: pr?.bytesLength ?? built.byteLength,
            message: String(pr?.message || data?.error || 'Sin respuesta de la impresora.'),
        }
    } catch (err: any) {
        return { ok: false, transportUsed: 'LAN_SERVER_BRIDGE', bytesLength: built.byteLength, message: err?.message || 'Error de red en impresion.' }
    }
}

export interface EscPosTimeSlipPayload {
    storeNumber: number
    storeName: string
    businessDate: string
    terminalLabel?: string
    employeeName: string
    employeeRole: string
    punchType: string
    punchLabel: string
    punchTimeLabel: string
    clockInLabel?: string
    clockOutLabel?: string
    totalHours: number
    unpaidMealMinutes: number
    paidRestMinutes: number
    payableHours: number
    regularHours: number
    overtime15Hours: number
    doubleTime20Hours: number
    cashTipsDeclaredUsd?: number
    californiaAttestationSigned: boolean
    mealWaiverSigned?: boolean
    mealPenaltyWarning?: boolean
    ronosSynced: boolean
}

/**
 * Generates real 42-column 80mm ESC/POS thermal binary bytes for an Employee Time Clock
 * & California Labor Code §512/§226.7 Attestation Slip (Clock In / Break / Lunch / Clock Out).
 */
export function buildEscPosTimeSlip(
    slip: EscPosTimeSlipPayload
): { bytes: Uint8Array; base64: string; byteLength: number } {
    const out: number[] = []
    const W = 42
    const ESC_INIT = [0x1b, 0x40]
    const ALIGN_LEFT = [0x1b, 0x61, 0x00]
    const ALIGN_CENTER = [0x1b, 0x61, 0x01]
    const SIZE_NORMAL = [0x1d, 0x21, 0x00]
    const SIZE_TALL = [0x1d, 0x21, 0x01]
    const BOLD_ON = [0x1b, 0x45, 0x01]
    const BOLD_OFF = [0x1b, 0x45, 0x00]
    const CUT_PARTIAL = [0x1d, 0x56, 0x42, 0x00]
    const usd = (n: number) => `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`
    const hrs = (n: number) => `${(Number.isFinite(n) ? n : 0).toFixed(2)}h`
    const sep = `${'-'.repeat(W)}\n`

    pushBytes(out, ESC_INIT)
    pushBytes(out, ALIGN_CENTER)
    pushBytes(out, BOLD_ON)
    pushBytes(out, SIZE_TALL)
    pushText(out, `TACOS GAVILAN\n`)
    pushBytes(out, SIZE_NORMAL)
    pushText(out, `RELOJ CHECADOR / TIME SLIP\n`)
    pushBytes(out, BOLD_OFF)
    pushText(out, `Sucursal #${slip.storeNumber} ${slip.storeName}\n`)
    if (slip.terminalLabel) {
        pushText(out, `Terminal: ${slip.terminalLabel} | Fecha: ${slip.businessDate}\n`)
    } else {
        pushText(out, `Fecha Operativa: ${slip.businessDate}\n`)
    }
    pushText(out, `${'='.repeat(W)}\n`)

    pushBytes(out, ALIGN_LEFT)
    pushBytes(out, BOLD_ON)
    pushText(out, `EMPLEADO: ${slip.employeeName}\n`)
    pushBytes(out, BOLD_OFF)
    pushText(out, `PUESTO:   ${slip.employeeRole}\n`)
    pushText(out, sep)

    pushBytes(out, ALIGN_CENTER)
    pushBytes(out, BOLD_ON)
    pushBytes(out, SIZE_TALL)
    pushText(out, `${slip.punchLabel.toUpperCase()}\n`)
    pushBytes(out, SIZE_NORMAL)
    pushText(out, `${slip.punchTimeLabel}\n`)
    pushBytes(out, BOLD_OFF)
    pushBytes(out, ALIGN_LEFT)
    pushText(out, sep)

    if (slip.clockInLabel) {
        pushText(out, `${padColumns('Entrada (Time In)', slip.clockInLabel, W)}\n`)
    }
    if (slip.clockOutLabel) {
        pushText(out, `${padColumns('Salida (Time Out)', slip.clockOutLabel, W)}\n`)
    }
    pushText(out, `${padColumns('Horas Totales (Total hrs)', hrs(slip.totalHours), W)}\n`)
    pushText(out, `${padColumns('Lunch No Pagado (Unpaid)', `${Math.round(slip.unpaidMealMinutes)} min`, W)}\n`)
    pushText(out, `${padColumns('Breaks Pagados (Paid)', `${Math.round(slip.paidRestMinutes)} min`, W)}\n`)
    pushText(out, sep)

    pushBytes(out, BOLD_ON)
    pushText(out, `DESGLOSE CALIFORNIA (5 REGLAS OT)\n`)
    pushBytes(out, BOLD_OFF)
    pushText(out, `${padColumns('Regular (1.0x)', hrs(slip.regularHours), W)}\n`)
    pushText(out, `${padColumns('Overtime (1.5x >8h/>40h)', hrs(slip.overtime15Hours), W)}\n`)
    pushText(out, `${padColumns('Double-Time (2.0x >12h)', hrs(slip.doubleTime20Hours), W)}\n`)
    pushBytes(out, BOLD_ON)
    pushText(out, `${padColumns('HORAS PAGABLES (PAY. HRS)', hrs(slip.payableHours), W)}\n`)
    pushBytes(out, BOLD_OFF)

    if (typeof slip.cashTipsDeclaredUsd === 'number' && Number.isFinite(slip.cashTipsDeclaredUsd)) {
        pushText(out, sep)
        pushBytes(out, BOLD_ON)
        pushText(out, `${padColumns('PROPINAS EFECTIVO DECL.', usd(Math.max(0, slip.cashTipsDeclaredUsd)), W)}\n`)
        pushBytes(out, BOLD_OFF)
    }

    pushText(out, sep)
    pushBytes(out, BOLD_ON)
    pushText(out, `CUMPLIMIENTO CALIFORNIA §512 / §226.7\n`)
    pushBytes(out, BOLD_OFF)
    pushText(out, `${padColumns('Atestacion Descansos CA', slip.californiaAttestationSigned ? 'SI (FIRMADA)' : 'NO / REVISION HR', W)}\n`)
    if (slip.mealWaiverSigned) {
        pushText(out, `${padColumns('Meal Waiver (5-6h)', 'FIRMADO DIGITAL', W)}\n`)
    }
    if (slip.mealPenaltyWarning) {
        pushBytes(out, BOLD_ON)
        pushText(out, `ALERTA: REVISION PENALIDAD 5A HORA CA\n`)
        pushBytes(out, BOLD_OFF)
    }
    pushText(out, `${padColumns('Sincronizacion RONOS', slip.ronosSynced ? 'OK (SYNCED)' : 'PENDIENTE', W)}\n`)
    pushText(out, sep)
    pushText(out, `Firma Empleado:\n\nX ____________________________________\n`)
    pushText(out, `\n\n\n`)
    pushBytes(out, CUT_PARTIAL)

    const bytes = new Uint8Array(out)
    return { bytes, base64: bytesToBase64(bytes), byteLength: bytes.length }
}

/** Sends a pre-built ESC/POS Employee Time Slip to the terminal's configured thermal printer. */
export async function dispatchTimeSlipHardwarePrint(params: {
    config: TerminalConfig
    slip: EscPosTimeSlipPayload
    authHeaders?: Record<string, string>
}): Promise<HardwarePrintResult> {
    const built = buildEscPosTimeSlip(params.slip)
    const transport = params.config.printerTransport
    if (transport === 'NONE') {
        return {
            ok: true,
            transportUsed: 'SIMULATED_NONE',
            bytesLength: built.byteLength,
            message: `Ticket de Tiempo ESC/POS generado (${built.byteLength} bytes, impresora en modo NONE).`,
        }
    }
    const nativeBridge = getNativeAndroidBridge()
    if (transport === 'USB') {
        if (nativeBridge && typeof nativeBridge.printEscPosUsb === 'function') {
            try {
                const parsed = JSON.parse(nativeBridge.printEscPosUsb(built.base64))
                return {
                    ok: Boolean(parsed?.ok),
                    transportUsed: 'ANDROID_USB',
                    bytesLength: built.byteLength,
                    message: String(parsed?.message || 'Ticket de Tiempo enviado a impresora USB.'),
                }
            } catch (err: any) {
                return { ok: false, transportUsed: 'ANDROID_USB', bytesLength: built.byteLength, message: err?.message || 'Error USB Android.' }
            }
        }
        return tryWebUsbPrint(built.bytes)
    }
    const parsedTarget = parseLanIpPort(params.config.printerIpPort)
    if (!parsedTarget.ok) {
        return { ok: false, transportUsed: nativeBridge ? 'ANDROID_TCP' : 'LAN_SERVER_BRIDGE', bytesLength: built.byteLength, message: parsedTarget.error }
    }
    if (nativeBridge) {
        try {
            const parsed = JSON.parse(nativeBridge.printEscPosTcp(parsedTarget.host, parsedTarget.port, built.base64))
            return {
                ok: Boolean(parsed?.ok),
                transportUsed: 'ANDROID_TCP',
                bytesLength: built.byteLength,
                message: String(parsed?.message || (parsed?.ok ? `Ticket de Tiempo impreso en ${parsedTarget.host}:${parsedTarget.port}` : 'Error de impresion TCP.')),
            }
        } catch (err: any) {
            return { ok: false, transportUsed: 'ANDROID_TCP', bytesLength: built.byteLength, message: err?.message || 'Error puente TCP Android.' }
        }
    }
    try {
        const res = await fetch('/api/gavilan-pos/overview', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', ...(params.authHeaders || {}) },
            signal: AbortSignal.timeout(12_000),
            body: JSON.stringify({
                action: 'TEST_TCP_PRINT',
                targetIpPort: `${parsedTarget.host}:${parsedTarget.port}`,
                printerProfile: 'TP200_80MM',
                rawEscPosBase64: built.base64,
            }),
        })
        const data = await res.json().catch(() => ({}))
        if (data?.cloudRestricted) {
            return {
                ok: false,
                transportUsed: 'LAN_SERVER_BRIDGE',
                bytesLength: built.byteLength,
                message: 'En nube Vercel la impresion TCP :9100 requiere abrir desde la APK nativa Gavilan POS o servidor local.',
            }
        }
        const pr = data?.printResult
        return {
            ok: Boolean(res.ok && pr?.connected),
            transportUsed: 'LAN_SERVER_BRIDGE',
            bytesLength: pr?.bytesLength ?? built.byteLength,
            message: String(pr?.message || data?.error || 'Sin respuesta de la impresora.'),
        }
    } catch (err: any) {
        return { ok: false, transportUsed: 'LAN_SERVER_BRIDGE', bytesLength: built.byteLength, message: err?.message || 'Error de red en impresion.' }
    }
}
