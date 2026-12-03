'use client'

/**
 * @module components/checklists/ImageViewer
 * @description Modal visor a pantalla completa para inspección de evidencias multimedia (fotografías y videos)
 *              de checklists e inspecciones de Tacos Gavilan.
 * @businessRules
 * - Soporta navegación por teclado (`Escape`, `ArrowLeft`, `ArrowRight`) y botones táctiles explícitos (`type="button"`).
 * - Detecta y reproduce videos HTML5 (`mp4`, `webm`, `ogg`, `mov`, `quicktime`) con soporte para URLs firmadas.
 * - Normaliza el índice de paginación con módulo seguro (`safeIndex + 1`) para evitar contadores fuera de rango.
 * @dataFlow
 * - Props (`isOpen`, `images`, `currentIndex`, `onNext`, `onPrev`, `onClose`) -> `getEmbeddableImageUrl` -> Lightbox fullscreen.
 * @notes
 * - [2026-12-03] Corregido contador `safeIndex + 1`, agregado `type="button"` en todos los botones y soporte `dark:*`.
 */

import React, { useEffect } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { X, ChevronLeft, ChevronRight } from 'lucide-react'
import { getEmbeddableImageUrl } from '@/lib/imageUtils'

interface ImageViewerProps {
    isOpen: boolean
    onClose: () => void
    images: string[]
    currentIndex: number
    onNext: () => void
    onPrev: () => void
}

export function ImageViewer({ isOpen, onClose, images, currentIndex, onNext, onPrev }: ImageViewerProps) {
    // Keyboard navigation
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (!isOpen) return
            if (e.key === 'Escape') onClose()
            if (e.key === 'ArrowRight') onNext()
            if (e.key === 'ArrowLeft') onPrev()
        }
        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [isOpen, onNext, onPrev, onClose])

    if (!isOpen || !Array.isArray(images) || images.length === 0) return null

    const safeIndex = ((currentIndex % images.length) + images.length) % images.length
    const currentUrl = getEmbeddableImageUrl(images[safeIndex] || '')
    const cleanUrl = (currentUrl || '').split('?')[0].toLowerCase()
    const isVideo = Boolean(cleanUrl.match(/\.(mp4|webm|ogg|mov|quicktime)$/))

    return (
        <AnimatePresence>
            {isOpen && (
                <motion.div
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="fixed inset-0 h-[100dvh] max-h-[100dvh] z-[10000] bg-slate-950/95 dark:bg-black/95 flex items-center justify-center backdrop-blur-sm pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))]"
                    onClick={onClose}
                    role="dialog"
                    aria-modal="true"
                >
                    {/* Close Button */}
                    <button
                        type="button"
                        aria-label="Cerrar visor"
                        className="absolute top-[max(0.75rem,env(safe-area-inset-top))] right-4 min-w-[44px] min-h-[44px] p-2.5 bg-white/15 hover:bg-white/25 dark:bg-slate-800/80 dark:hover:bg-slate-700 rounded-full text-white transition z-20 flex items-center justify-center border border-white/15 cursor-pointer"
                        onClick={(e) => {
                            e.stopPropagation()
                            onClose()
                        }}
                    >
                        <X size={22} />
                    </button>

                    {/* Navigation Buttons */}
                    {images.length > 1 && (
                        <>
                            <button
                                type="button"
                                aria-label="Anterior"
                                className="absolute left-3 sm:left-4 min-w-[44px] min-h-[44px] p-3 bg-white/15 hover:bg-white/25 dark:bg-slate-800/80 dark:hover:bg-slate-700 rounded-full text-white transition z-20 flex items-center justify-center border border-white/15 cursor-pointer"
                                onClick={(e) => {
                                    e.stopPropagation()
                                    onPrev()
                                }}
                            >
                                <ChevronLeft size={28} />
                            </button>
                            <button
                                type="button"
                                aria-label="Siguiente"
                                className="absolute right-3 sm:right-4 min-w-[44px] min-h-[44px] p-3 bg-white/15 hover:bg-white/25 dark:bg-slate-800/80 dark:hover:bg-slate-700 rounded-full text-white transition z-20 flex items-center justify-center border border-white/15 cursor-pointer"
                                onClick={(e) => {
                                    e.stopPropagation()
                                    onNext()
                                }}
                            >
                                <ChevronRight size={28} />
                            </button>
                        </>
                    )}

                    {/* Image / Video Container */}
                    <div
                        className="relative w-full h-full max-w-7xl max-h-[calc(100dvh-2rem)] px-4 pt-12 pb-14 flex items-center justify-center"
                        onClick={(e) => e.stopPropagation()}
                    >
                        {isVideo ? (
                            <motion.video
                                key={`vid-${safeIndex}`}
                                initial={{ opacity: 0, scale: 0.94 }}
                                animate={{ opacity: 1, scale: 1 }}
                                transition={{ type: 'spring', stiffness: 300, damping: 30 }}
                                src={currentUrl}
                                className="max-w-full max-h-full object-contain rounded-xl shadow-2xl bg-black"
                                controls
                                autoPlay
                                playsInline
                            />
                        ) : (
                            <motion.img
                                key={`img-${safeIndex}`}
                                initial={{ opacity: 0, scale: 0.94 }}
                                animate={{ opacity: 1, scale: 1 }}
                                transition={{ type: 'spring', stiffness: 300, damping: 30 }}
                                src={currentUrl}
                                alt="Evidence Fullscreen"
                                referrerPolicy="no-referrer"
                                className="max-w-full max-h-full object-contain rounded-xl shadow-2xl"
                            />
                        )}

                        {/* Safe Counter */}
                        <div className="absolute bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-1/2 -translate-x-1/2 px-4 py-1.5 bg-slate-900/80 dark:bg-slate-800/90 backdrop-blur rounded-full text-white text-sm font-semibold border border-white/15 tabular-nums">
                            {safeIndex + 1} / {images.length}
                        </div>
                    </div>
                </motion.div>
            )}
        </AnimatePresence>
    )
}
