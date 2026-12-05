/**
 * @module app/gavilan-pos/terminal/layout
 * @description Layout dedicado de Terminal Física Gavilan POS (Android 14 YF_031B / PWA Pantalla Completa).
 *              Vincula el manifiesto dedicado `/manifest-gavilan-pos.json` y desactiva zoom táctil accidental.
 *
 * @businessRules
 * - Orientación horizontal de caja registradora (`landscape`) sin barra administrativa de TEG.
 * - Marca estricta: `Tacos Gavilan`.
 *
 * @dataFlow
 * - Next.js App Router layout wrapper para `/gavilan-pos/terminal`.
 */
import type { Metadata, Viewport } from 'next'

export const metadata: Metadata = {
    title: 'Gavilan POS — Terminal Caja 1 | Tacos Gavilan',
    description: 'Terminal física dedicada de Caja Registradora para Tacos Gavilan (Android 14 / Ethernet LAN / ESC-POS).',
    manifest: '/manifest-gavilan-pos.json',
}

export const viewport: Viewport = {
    width: 'device-width',
    initialScale: 1,
    maximumScale: 1,
    userScalable: false,
    themeColor: '#dc2626',
}

export default function GavilanPosTerminalLayout({ children }: { children: React.ReactNode }) {
    return <>{children}</>
}
