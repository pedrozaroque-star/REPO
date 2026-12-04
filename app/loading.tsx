/**
 * @module app/loading
 * @description Pantalla de carga global a nivel de ruta (Next.js App Router) para SM TEG — Tacos Gavilan.
 *
 * @businessRules
 * - Renderiza obligatoriamente el indicador oficial `<SurpriseLoader fullScreen />` durante
 *   transiciones de navegación y carga de segmentos del servidor (ver `.agents/rules/mandatory-surprise-loader.md`).
 *
 * @dataFlow
 * - Next.js App Router Suspense boundary -> `SurpriseLoader` (presentacional puro 100% CSS GPU).
 *
 * @notes
 * - Cero estado React y cero timers JS: se pinta y anima a 60fps desde el primer frame
 *   aprovechando los assets precargados en `app/layout.tsx` (`/logo.png` y `/ya_esta.png`).
 */

import SurpriseLoader from '@/components/SurpriseLoader'

export default function Loading() {
    return <SurpriseLoader fullScreen />
}
