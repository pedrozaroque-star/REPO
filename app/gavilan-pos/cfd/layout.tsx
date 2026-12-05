/**
 * @module app/gavilan-pos/cfd/layout
 * @description Layout dedicado de Pantalla Cliente (Customer-Facing Display — CFD) en Modo Claro SM TEG
 *              para las 15 sucursales de Tacos Gavilan.
 *
 * @businessRules
 * - Marca estricta `Tacos Gavilan`; desactiva zoom accidental en pantallas táctiles secundarias.
 *
 * @dataFlow
 * - Next.js App Router wrapper para `/gavilan-pos/cfd`.
 */
import type { Metadata, Viewport } from 'next'

export const metadata: Metadata = {
    title: 'Tacos Gavilan — Pantalla Cliente (CFD)',
    description: 'Pantalla interactiva para clientes en mostrador Tacos Gavilan (Carrito en vivo, Gavilan Rewards, Propinas, Firma y Recibo).',
    manifest: '/manifest-gavilan-pos.json',
}

export const viewport: Viewport = {
    width: 'device-width',
    initialScale: 1,
    maximumScale: 1,
    userScalable: false,
    themeColor: '#dc2626',
}

export default function GavilanPosCfdLayout({ children }: { children: React.ReactNode }) {
    return <>{children}</>
}
