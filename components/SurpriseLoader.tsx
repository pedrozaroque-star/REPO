/**
 * @module components/SurpriseLoader
 * @description Indicador de carga oficial y obligatorio de Tacos Gavilan (SM TEG) que alterna
 *              el Logo de Tacos Gavilan (`/logo.png`) y la marca "Ya está." (`/ya_esta.png`)
 *              sobre fondo 100% transparente con las dos partículas orbitales suaves (rojo y amarillo).
 *
 * @businessRules
 * - OBLIGATORIO en TODO módulo, página, pestaña, tabla, modal de datos, `app/loading.tsx`
 *   y `ProtectedRoute` siempre que se carguen o recarguen datos (ver `.agents/rules/mandatory-surprise-loader.md`).
 * - Única excepción: íconos compactos `<Loader2 className="animate-spin" />` dentro de botones
 *   pequeños de acción (ej. "Guardando...", "Sincronizando...").
 * - Estética original obligatoria: **SIEMPRE fondo 100% transparente** (sin círculo blanco detrás
 *   ni velo blanco que tape el fondo de cubitos ni las barras de navegación), conservando el
 *   tamaño protagonista (`w-64 h-64`) y el intercambio original `scale(1.1) rotate(0deg)` ↔
 *   `scale(0.75) rotate(12deg)` con partículas suaves rojo/amarillo orbitando en `3s`.
 * - 100% retrocompatible con `<SurpriseLoader />` sin props.
 * - Soporta modos flexibles: inline (`size: 'sm' | 'md' | 'lg'`), pantalla completa transparente
 *   (`fullScreen`) y superposición traslúcida sobre tablas/paneles existentes (`overlay`).
 *
 * @dataFlow
 * - Componente presentacional puro (sin estado React, sin timers JS, sin efectos ni red).
 * - Depende de los `@keyframes` GPU-composited definidos en `app/globals.css`
 *   (`.teg-loader-stage-logo`, `.teg-loader-stage-yaesta`, `.teg-loader-orbit`,
 *   `.teg-loader-orb-red`, `.teg-loader-orb-yellow`) y de los assets precargados en
 *   `app/layout.tsx` (`/logo.png` 512x512 y `/ya_esta.png` 1196x333).
 *
 * @notes
 * - Fix crítico de rendimiento (iPhone Safari / WebKit y tablets 24/7):
 *   Se eliminaron por completo `setInterval(600)`, `useState`, `transition-all`, `blur-sm` en
 *   capas rotatorias y la etiqueta `<style>` inyectada en línea que chocaba con Tailwind `spin`.
 * - Toda la coreografía (`teg-loader-swap` 1.4s simétrico con desfase `-0.7s` + órbita `3s` con
 *   `radial-gradient`) corre exclusivamente en el hilo compositor de GPU (`transform` + `opacity`),
 *   manteniendo 60fps fluidos incluso cuando el hilo principal de JS procesa datos de 15 tiendas.
 * - Respeta `@media (prefers-reduced-motion: reduce)` mostrando el logo estático sin parpadeos.
 */

export interface SurpriseLoaderProps {
    message?: string
    subMessage?: string
    size?: 'sm' | 'md' | 'lg'
    fullScreen?: boolean
    overlay?: boolean
    className?: string
}

const SIZE_CONFIG = {
    sm: {
        inlineWrapper: 'min-h-[180px] py-4',
        stage: 'w-32 h-32',
        logo: 'w-28 h-28',
        yaEsta: 'w-32 h-auto',
        orb: 'w-4 h-4',
        messageGap: 'mt-4',
        messageText: 'text-xs sm:text-sm',
        subMessageText: 'text-[11px] sm:text-xs',
    },
    md: {
        inlineWrapper: 'min-h-[380px] sm:min-h-[400px] py-4',
        stage: 'w-64 h-64',
        logo: 'w-64 h-64',
        yaEsta: 'w-64 h-auto',
        orb: 'w-7 h-7',
        messageGap: 'mt-8',
        messageText: 'text-sm',
        subMessageText: 'text-xs',
    },
    lg: {
        inlineWrapper: 'min-h-[400px] py-6',
        stage: 'w-64 h-64',
        logo: 'w-64 h-64',
        yaEsta: 'w-64 h-auto',
        orb: 'w-7 h-7',
        messageGap: 'mt-8',
        messageText: 'text-sm',
        subMessageText: 'text-xs',
    },
} as const

export function SurpriseLoader({
    message,
    subMessage,
    size,
    fullScreen = false,
    overlay = false,
    className = '',
}: SurpriseLoaderProps = {}) {
    const effectiveSize: 'sm' | 'md' | 'lg' = size ?? (fullScreen ? 'lg' : 'md')
    const cfg = SIZE_CONFIG[effectiveSize]

    // Fiel al original: SIEMPRE bg-transparent en flujo normal y fullScreen (sin sábana blanca).
    // Solo `overlay` aplica un velo traslúcido neutro sobre tablas/paneles con datos visibles debajo.
    const containerModeClass = fullScreen
        ? 'w-full min-h-[70dvh] bg-transparent px-4 py-8'
        : overlay
            ? 'absolute inset-0 z-30 bg-slate-900/5 dark:bg-slate-950/50 backdrop-blur-[2px] rounded-[inherit] px-4 py-4'
            : `w-full bg-transparent px-4 ${cfg.inlineWrapper}`

    return (
        <div
            role="status"
            aria-live="polite"
            aria-busy="true"
            className={`flex flex-col items-center justify-center select-none ${containerModeClass} ${className}`.trim()}
        >
            <div className={`relative flex items-center justify-center shrink-0 ${cfg.stage}`}>
                {/* Etapa 1: Logo oficial Tacos Gavilan (512x512 intrínseco, CLS = 0) */}
                <div className="teg-loader-stage-logo absolute inset-0 flex items-center justify-center pointer-events-none">
                    <img
                        src="/logo.png"
                        alt="Tacos Gavilan"
                        width={512}
                        height={512}
                        decoding="sync"
                        loading="eager"
                        fetchPriority="high"
                        draggable={false}
                        className={`${cfg.logo} drop-shadow-[0_10px_14px_rgba(0,0,0,0.12)] object-contain pointer-events-none select-none`}
                    />
                </div>

                {/* Etapa 2: "Ya está." (1196x333 intrínseco, CLS = 0) */}
                <div className="teg-loader-stage-yaesta absolute inset-0 flex items-center justify-center pointer-events-none">
                    <img
                        src="/ya_esta.png"
                        alt="¡Ya está!"
                        width={1196}
                        height={333}
                        decoding="sync"
                        loading="eager"
                        fetchPriority="high"
                        draggable={false}
                        className={`${cfg.yaEsta} aspect-[1196/333] drop-shadow-[0_10px_14px_rgba(0,0,0,0.12)] object-contain pointer-events-none select-none`}
                    />
                </div>

                {/* Partículas orbitales originales (radial-gradient suave 100% GPU, cero filter: blur) */}
                <div
                    aria-hidden="true"
                    className="teg-loader-orbit absolute inset-0 pointer-events-none"
                >
                    <span
                        className={`teg-loader-orb-red absolute -top-1 left-1/2 -translate-x-1/2 rounded-full ${cfg.orb}`}
                    />
                    <span
                        className={`teg-loader-orb-yellow absolute -bottom-1 left-1/2 -translate-x-1/2 rounded-full ${cfg.orb}`}
                    />
                </div>
            </div>

            {message ? (
                <p
                    className={`${cfg.messageGap} ${cfg.messageText} font-medium text-slate-500 dark:text-slate-400 text-center max-w-md`}
                >
                    {message}
                </p>
            ) : (
                <span className="sr-only">Cargando...</span>
            )}

            {subMessage ? (
                <p
                    className={`mt-1 ${cfg.subMessageText} text-slate-400 dark:text-slate-500 text-center max-w-md`}
                >
                    {subMessage}
                </p>
            ) : null}
        </div>
    )
}

export default SurpriseLoader
