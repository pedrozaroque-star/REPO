/**
 * @module hooks/useDynamicChecklist
 * @description Hook React para la carga dinámica, cacheo (`localStorage`) y traducción bilingüe
 *              de plantillas de checklists e inspecciones de Tacos Gavilan.
 * @businessRules
 * - Aplica estrategia Cache-First con revalidación en segundo plano (SWR) con versión `v4` para garantizar
 *   campos de política híbrida de fotos (`photo_policy`, `applies_only_drivethru`, `title_en`, `text_en`).
 * - Filtra estrictamente plantillas activas (`templates.active = true`) y excluye preguntas desactivadas (`active = false`),
 *   con ordenamiento determinista `(order_index ASC, id ASC)`.
 * - En inglés (`lang === 'en'`), prioriza `title_en` y `text_en` de BD antes del diccionario estático de respaldo.
 * - Cumple `.agents/rules/server-db-protection.md`: proyección explícita de columnas escalares (cero `SELECT *`).
 * @dataFlow
 * - Supabase (`templates`, `template_sections`, `template_questions`) -> `localStorage` -> Hook State.
 * @notes
 * - [2026-12-03] Reemplazados todos los `SELECT *` por columnas explícitas, añadido filtro `active = true`,
 *   desempate `.order('id', { ascending: true })`, traducción DB-first (`title_en`/`text_en`), campos
 *   `photo_policy` / `applies_only_drivethru` y caché `checklist_template_v4_`.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { getSupabaseClient } from '@/lib/supabase'
import { useLanguage } from '@/lib/i18n'
import { getTranslatedQuestion, getTranslatedSection, getTranslatedTemplate } from '@/lib/checklist-translations'
import { getTranslatedSupervisor } from '@/lib/supervisor-translations'
import { normalizePhotoPolicy, type PhotoPolicy } from '@/lib/inspection-photo-rotation'

export interface Question {
    id: string
    section_id: string
    text: string
    original_text?: string
    text_en?: string | null
    type: string
    order_index: number
    required_photo?: boolean
    required_comment?: boolean
    photo_policy?: PhotoPolicy
    applies_only_drivethru?: boolean
    active?: boolean
    created_at?: string
}

export interface Section {
    id: string
    template_id: string
    title: string
    original_title?: string
    title_en?: string | null
    color_theme: string
    order_index: number
    questions: Question[]
}

export interface Template {
    id: string
    code: string
    title: string
    type: string
    sections: Section[]
}

const CACHE_PREFIX = 'checklist_template_v10_'

export function useDynamicChecklist(templateCode: string) {
    const { language } = useLanguage()
    const [data, setData] = useState<Template | null>(null)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [isCached, setIsCached] = useState(false)

    const isMountedRef = useRef(true)
    const hasDataRef = useRef(false)

    useEffect(() => {
        isMountedRef.current = true
        return () => {
            isMountedRef.current = false
        }
    }, [])

    const fetchTemplate = useCallback(async (isRefresh = false) => {
        if (!templateCode) {
            if (isMountedRef.current) setLoading(false)
            return
        }

        const cacheKey = `${CACHE_PREFIX}${templateCode}_${language}`
        let loadedFromCache = false

        if (!isRefresh && typeof window !== 'undefined') {
            const cached = localStorage.getItem(cacheKey)
            if (cached) {
                try {
                    const parsed = JSON.parse(cached)
                    if (isMountedRef.current) {
                        setData(parsed)
                        hasDataRef.current = true
                        setIsCached(true)
                        setLoading(false)
                        loadedFromCache = true
                    }
                } catch (e) {
                    console.error('[useDynamicChecklist] Error parsing cache:', e)
                }
            }
        }

        try {
            if (isMountedRef.current && !loadedFromCache && !hasDataRef.current) {
                setLoading(true)
            }

            const supabase = await getSupabaseClient()

            // A. Get Template (explicit scalar columns, strictly active = true, no SELECT *)
            const { data: templateData, error: templateError } = await supabase
                .from('templates')
                .select('id, code, title, type')
                .eq('code', templateCode)
                .eq('active', true)
                .order('id', { ascending: true })
                .limit(1)
                .maybeSingle()

            if (templateError) throw templateError
            if (!templateData) throw new Error(`Plantilla no encontrada: ${templateCode}`)

            // B. Get Sections (explicit scalar columns + deterministic id tie-breaker)
            const { data: sectionsData, error: sectionsError } = await supabase
                .from('template_sections')
                .select('id, template_id, title, title_en, color_theme, order_index')
                .eq('template_id', templateData.id)
                .order('order_index', { ascending: true })
                .order('id', { ascending: true })

            if (sectionsError) throw sectionsError

            // C. Get Questions (explicit scalar columns, exclude inactive, deterministic id tie-breaker)
            let allQuestions: Question[] = []
            if (sectionsData && sectionsData.length > 0) {
                const sectionIds = sectionsData.map(s => s.id)
                const { data: questionsData, error: questionsError } = await supabase
                    .from('template_questions')
                    .select('id, section_id, text, text_en, type, order_index, required_photo, required_comment, photo_policy, applies_only_drivethru, active, created_at')
                    .in('section_id', sectionIds)
                    .or('active.is.null,active.eq.true')
                    .order('order_index', { ascending: true })
                    .order('id', { ascending: true })

                if (questionsError) throw questionsError
                allQuestions = (questionsData || []) as Question[]
            }

            // D. Assemble with bilingual translation (DB title_en / text_en prioritized in EN)
            const lang = (language === 'en' ? 'en' : 'es') as 'es' | 'en'
            const assembledSections: Section[] = (sectionsData || []).map(section => {
                const sectionQuestions = allQuestions
                    .filter(q => q.section_id === section.id)
                    .map(q => {
                        let finalTranslation: string
                        if (lang === 'en' && typeof q.text_en === 'string' && q.text_en.trim().length > 0) {
                            finalTranslation = q.text_en.trim()
                        } else {
                            const translatedById = getTranslatedQuestion(q.id, q.text, lang)
                            finalTranslation =
                                translatedById === q.text ? getTranslatedSupervisor(q.text, lang) : translatedById
                        }

                        return {
                            ...q,
                            original_text: q.text,
                            text_en: q.text_en ?? null,
                            text: finalTranslation,
                            photo_policy: normalizePhotoPolicy(q),
                            required_comment: Boolean(q.required_comment),
                            applies_only_drivethru: Boolean(q.applies_only_drivethru),
                        }
                    })

                let finalTitle: string
                if (lang === 'en' && typeof section.title_en === 'string' && section.title_en.trim().length > 0) {
                    finalTitle = section.title_en.trim()
                } else {
                    const translatedById = getTranslatedSection(section.id, section.title, lang)
                    finalTitle =
                        translatedById === section.title ? getTranslatedSupervisor(section.title, lang) : translatedById
                }

                return {
                    ...section,
                    original_title: section.title,
                    title_en: section.title_en ?? null,
                    title: finalTitle,
                    questions: sectionQuestions,
                }
            })

            const finalData: Template = {
                ...templateData,
                title: getTranslatedTemplate(templateCode, templateData.title, lang),
                sections: assembledSections,
            }

            if (!isMountedRef.current) return

            setData(finalData)
            hasDataRef.current = true
            setIsCached(false)
            setError(null)

            if (typeof window !== 'undefined') {
                try {
                    localStorage.setItem(cacheKey, JSON.stringify(finalData))
                } catch {
                    // Quota exceeded in storage — non-fatal
                }
            }
        } catch (err: any) {
            console.error('[useDynamicChecklist] Error fetching dynamic checklist:', err)
            if (isMountedRef.current && !loadedFromCache && !hasDataRef.current) {
                setError(err?.message || 'Error al cargar la plantilla')
            }
        } finally {
            if (isMountedRef.current) {
                setLoading(false)
            }
        }
    }, [templateCode, language])

    useEffect(() => {
        if (templateCode) {
            fetchTemplate()
        } else {
            setLoading(false)
        }
    }, [fetchTemplate, templateCode])

    const refresh = useCallback(() => fetchTemplate(true), [fetchTemplate])

    return useMemo(
        () => ({
            data,
            loading,
            error,
            isCached,
            refresh,
        }),
        [data, loading, error, isCached, refresh]
    )
}
