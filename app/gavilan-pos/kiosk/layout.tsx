/**
 * @module app/gavilan-pos/kiosk/layout
 * @description Layout dedicado de Kiosco de Auto-Servicio (Self-Ordering Kiosk) de Gavilan POS en Modo Claro
 *              SM TEG — elimina las rentas SaaS de Toast Kiosk ($570/mes = $6,840/año en #6 LA Central y #8 Hollywood).
 *
 * @businessRules
 * - Marca estricta `Tacos Gavilan`; desactiva zoom accidental en pantallas táctiles verticales/horizontales.
 *
 * @dataFlow
 * - Next.js App Router wrapper para `/gavilan-pos/kiosk`.
 */
import type { Metadata, Viewport } from 'next'

export const metadata: Metadata = {
    title: 'Tacos Gavilan — Kiosco de Auto-Servicio',
    description: 'Kiosco interactivo bilingüe ES/EN de auto-servicio para Tacos Gavilan con Gavilan Rewards y envío directo a cocina KDS.',
    manifest: '/manifest-gavilan-pos.json',
}

export const viewport: Viewport = {
    width: 'device-width',
    initialScale: 1,
    maximumScale: 1,
    userScalable: false,
    themeColor: '#dc2626',
}

export default function GavilanPosKioskLayout({ children }: { children: React.ReactNode }) {
    return <>{children}</>
}
