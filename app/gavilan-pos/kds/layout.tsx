/**
 * @module app/gavilan-pos/kds/layout
 * @description Layout dedicado de Pantalla Cocina KDS Gavilan POS (Android 14 YF_031B / Monitor HDMI / PWA Pantalla Completa).
 *              Vincula el manifiesto dedicado `/manifest-gavilan-kds.json` y desactiva zoom táctil accidental.
 *
 * @businessRules
 * - Orientación horizontal de cocina (`landscape`) sin barra administrativa de TEG.
 * - Marca estricta: `Tacos Gavilan`.
 *
 * @dataFlow
 * - Next.js App Router layout wrapper para `/gavilan-pos/kds`.
 */
import type { Metadata, Viewport } from 'next'

export const metadata: Metadata = {
    title: 'Gavilan KDS — Pantalla Cocina | Tacos Gavilan',
    description: 'Pantalla dedicada de cocina KDS sin papel con soporte de estaciones y Bump Bar USB para Tacos Gavilan.',
    manifest: '/manifest-gavilan-kds.json',
}

export const viewport: Viewport = {
    width: 'device-width',
    initialScale: 1,
    maximumScale: 1,
    userScalable: false,
    themeColor: '#dc2626',
}

export default function GavilanPosKdsLayout({ children }: { children: React.ReactNode }) {
    return <>{children}</>
}
