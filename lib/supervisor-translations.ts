/**
 * @module lib/supervisor-translations
 * @description Diccionario bilingüe (ES -> EN) para secciones y preguntas de inspecciones de supervisores
 *              y checklists gerenciales de Tacos Gavilan.
 * @businessRules
 * - Soporta coincidencia tolerante a acentos, mayúsculas/minúsculas, espacios extras y variantes de grados
 *   (`100 °F`, `100°F`, ``100 `F``, `100 F`) para inmunidad ante correcciones tipográficas en BD.
 * - Si el idioma solicitado es `'es'`, retorna el texto original sin alterarlo.
 * @dataFlow
 * - Consumido por `hooks/useDynamicChecklist.ts`, `lib/scoreCalculator.ts`, `lib/inspection-helpers.ts` y `components/ChecklistReviewModal.tsx`.
 * @notes
 * - Incluye variantes legacy de preguntas históricas para preservar legibilidad al revisar inspecciones pasadas.
 */

export const SUPERVISOR_TRANSLATIONS: Record<string, { en: string }> = {
    // ============================================================
    // SECTION: Servicio al Cliente (section_id: 137)
    // ============================================================
    "Saluda y despide cordialmente": { en: "Greets and says goodbye cordially" },
    "Atiende con paciencia y respeto": { en: "Serves with patience and respect" },
    "Entrega órdenes con frase de cierre (Ya esta su orden, Gracias!! )": { en: "Delivers orders with closing phrase (Your order is ready, Thank you!!)" },
    // Legacy variant (keep for backward compat with old saved answers)
    "Entrega órdenes con frase de cierre": { en: "Delivers orders with closing phrase" },
    "Evita charlas personales en línea": { en: "Avoids personal chats on the line" },
    "Atencion y Entrega inmediata de ordenes de plataformas": { en: "Immediate attention and delivery of platform orders" },

    // ============================================================
    // SECTION: Procedimiento de Carnes (section_id: 138)
    // ============================================================
    "Plancha limpia y sin residuos": { en: "Grill clean and residue-free" },
    "Controla temperatura (420° sellado / 300° reposo)": { en: "Controls temperature (420° searing / 300° resting)" },
    // Legacy variant
    "Controla temperatura (450°/300°) y tiempos": { en: "Controls temperature (450°/300°) and times" },
    "Respeta porciones de carne al ras de la cuchara": { en: "Respects meat portions level with the spoon" },
    "Escurre y voltea las carnes en las vaporeras de servicio": { en: "Drains and flips meats in the service steamers" },
    // Legacy variant
    "Escurre carnes y rota producto (FIFO)": { en: "Drains meats and rotates product (FIFO)" },
    "Cocinar al momento buche, carnitas y chorizo": { en: "Cook buche, carnitas and chorizo to order" },
    "Controla la cantidad de carnes cocinadas en base a la demanda de la venta": { en: "Controls the amount of cooked meats based on sales demand" },
    // Legacy
    "Utensilios limpios, no golpear espátulas": { en: "Utensils clean, no banging spatulas" },
    "Vigila cebolla asada y porciones": { en: "Monitors grilled onions and portions" },

    // ============================================================
    // SECTION: Preparación de Alimentos (section_id: 139)
    // ============================================================
    "Quesadillas bien calientes, sin quemar": { en: "Quesadillas hot, not burnt" },
    "Mulitas con tortillas media-doradas y queso derretido": { en: "Mulitas with half-golden tortillas and melted cheese" },
    "Tortas con el pan medio-tostado, con mayo y aguacate untado": { en: "Tortas with half-toasted bread, with mayo and avocado spread" },
    "Burritos bien enrollados, con la tortilla blandita, no dorada": { en: "Burritos well rolled, with soft tortilla, not toasted" },
    // Legacy variant
    "Burritos bien enrollados, sin dorar de más": { en: "Burritos well rolled, not over-toasted" },
    "Frijoles de la olla bien calientes y cebollas asadas apropiadamente": { en: "Pot beans hot and onions grilled properly" },
    "Olla de champurrado en temperatura correcta (LOW)": { en: "Champurrado pot at correct temperature (LOW)" },
    "Uso de guantes blancos": { en: "White gloves usage" },
    "En ordenes de UBER cumple con la cantidad de condimentos necesarios para cada orden": { en: "In Uber orders, provides the necessary amount of condiments for each order" },
    "En ordenes DriveThru cumple la cantidad de condimentos necesarios para cada orden": { en: "In DriveThru orders, provides the necessary amount of condiments for each order" },
    // Legacy
    "Respeta porciones estándar (cucharas)": { en: "Respects standard portions (spoons)" },
    "Stickers correctos donde aplica": { en: "Correct stickers where applicable" },

    // ============================================================
    // SECTION: Seguimiento a Tortillas (section_id: 140)
    // ============================================================
    "Mantener tortillas bien calientes": { en: "Keep tortillas hot" },
    "Controlar cantidad de tortillas en base a la demanda": { en: "Control tortilla quantity based on demand" },
    // Legacy
    "Tortillas bien calientes (aceite solo en orillas)": { en: "Tortillas hot (oil only on edges)" },
    "Máx 5 tacos por plato (presentación)": { en: "Max 5 tacos per plate (presentation)" },
    "Reponer a tiempo y mantener frescura": { en: "Restock on time and maintain freshness" },

    // ============================================================
    // SECTION: Limpieza General y Baños (section_id: 141)
    // ============================================================
    "Estacionamiento y cuarto de basura limpios": { en: "Parking lot and dumpster area clean" },
    "Baños con insumos completos y sin olores": { en: "Bathrooms stocked and odor-free" },
    "Comedor se conserva limpio (pisos, mesas, sillas, basureros)": { en: "Dining area kept clean (floors, tables, chairs, trash cans)" },
    "Salsabar limpio y surtido": { en: "Salsa bar clean and stocked" },
    "Fuente de sodas y aguas frescas llenas y limpio": { en: "Soda fountain and agua fresca full and clean" },
    "Prohibido el uso de guantes blancos para cobrar y limpiar": { en: "White gloves prohibited for handling cash and cleaning" },
    "Cubetas rojas con sanitizer tibio": { en: "Red buckets with warm sanitizer" },
    "Uso de guantes negros para limpieza (opcional)": { en: "Black gloves for cleaning (optional)" },
    "Ventanas DriveThru limpias": { en: "DriveThru windows clean" },
    // Legacy
    "Exterior y basureros limpios": { en: "Exterior and dumpsters clean" },

    // ============================================================
    // SECTION: Checklists y Bitácoras (section_id: 142)
    // ============================================================
    "Checklist apertura/cierre completo": { en: "Opening/Closing checklist complete" },
    "Bitácora de temperaturas al día": { en: "Temperature log up to date" },
    "Registros de limpieza firmados": { en: "Cleaning logs signed" },

    // ============================================================
    // SECTION: Aseo Personal (section_id: 143)
    // ============================================================
    "Uniforme limpio y completo": { en: "Uniform clean and complete" },
    "Uñas cortas, sin joyas/auriculares": { en: "Nails short, no jewelry/headphones" },
    "Uso correcto de gorra y guantes": { en: "Correct use of hat and gloves" },

    // ============================================================
    // SECTION: Equipo/Estaciones (section_id: 175) — NEW
    // ============================================================
    "Temperatura de agua caliente en lavamanos (100 `F)": { en: "Hot water temperature at handwashing sink (100°F)" },
    "Camara fria funcionando y sus ventiladores limpios": { en: "Walk-in cooler working and fans clean" },

    // ============================================================
    // SECTION TITLES (used by useDynamicChecklist)
    // ============================================================
    "Servicio al Cliente": { en: "Customer Service" },
    "Procedimiento de Carnes": { en: "Meat Procedures" },
    "Preparación de Alimentos": { en: "Food Preparation" },
    "Seguimiento a Tortillas": { en: "Tortilla Monitoring" },
    "Limpieza General y Baños": { en: "General Cleaning & Bathrooms" },
    "Checklists y Bitácoras": { en: "Checklists & Logs" },
    "Aseo Personal": { en: "Personal Grooming" },
    "Equipo/Estaciones": { en: "Equipment/Stations" },

    // ============================================================
    // MANAGER CHECKLIST SPECIFIC (used in ChecklistReviewModal)
    // ============================================================
    "COCINA Y LÍNEA DE PREPARACIÓN": { en: "Kitchen & Prep Line" },
    "No hay basura ni aceite debajo de las parrillas y equipos": { en: "No trash or oil under grills and equipment" },
    "Todos los productos están a la temperatura adecuada": { en: "All products are at the proper temperature" },
    "Los protectores contra estornudos están limpios (huellas, etc.)": { en: "Sneeze guards are clean (fingerprints, etc.)" },
    "Pisos limpios y secos (incluyendo esquinas y desagües)": { en: "Floors clean and dry (including corners and drains)" },
    "Botes de basura limpios y con bolsa": { en: "Trash cans clean and lined" },
    "Utensilios limpios y organizados": { en: "Utensils clean and organized" }
}

/**
 * Normaliza una clave de texto eliminando tildes, backticks/grados (`°`, `º`, `` ` ``),
 * mayúsculas y puntuación/espacios redundantes para permitir búsquedas insensibles a typos.
 */
export function normalizeTranslationKey(input: string): string {
    if (!input) return ''
    return input
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[`´°º]/g, ' ')
        .replace(/(\d+)\s*f\b/g, '$1f')
        .replace(/[^\p{L}\p{N}\s/]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim()
}

// Índice precomputado para búsqueda O(1) tolerante a acentos, mayúsculas y variantes °F / `F
const NORMALIZED_SUPERVISOR_TRANSLATIONS: Map<string, string> = new Map()
const NORMALIZED_EN_TO_ES: Map<string, string> = new Map()

for (const [esKey, entry] of Object.entries(SUPERVISOR_TRANSLATIONS)) {
    const normEs = normalizeTranslationKey(esKey)
    if (normEs && !NORMALIZED_SUPERVISOR_TRANSLATIONS.has(normEs)) {
        NORMALIZED_SUPERVISOR_TRANSLATIONS.set(normEs, entry.en)
    }
    const normEn = normalizeTranslationKey(entry.en)
    if (normEn && !NORMALIZED_EN_TO_ES.has(normEn)) {
        NORMALIZED_EN_TO_ES.set(normEn, esKey)
    }
}

export function getTranslatedSupervisor(text: string, lang: 'es' | 'en'): string {
    if (!text) return ''
    if (lang === 'es') {
        // Si ya viene en inglés (ej. dato guardado en EN), intentar traducir de regreso a ES si coincide
        const normEn = normalizeTranslationKey(text)
        if (NORMALIZED_EN_TO_ES.has(normEn) && !NORMALIZED_SUPERVISOR_TRANSLATIONS.has(normEn)) {
            return NORMALIZED_EN_TO_ES.get(normEn)!
        }
        return text
    }

    // 1. Búsqueda exacta
    if (SUPERVISOR_TRANSLATIONS[text]?.en) return SUPERVISOR_TRANSLATIONS[text].en

    // 2. Búsqueda con trim
    const trimmed = text.trim()
    if (trimmed !== text && SUPERVISOR_TRANSLATIONS[trimmed]?.en) return SUPERVISOR_TRANSLATIONS[trimmed].en

    // 3. Búsqueda normalizada (inmune a acentos, mayúsculas, `F vs °F, puntuación)
    const normalized = normalizeTranslationKey(trimmed)
    const normalizedMatch = NORMALIZED_SUPERVISOR_TRANSLATIONS.get(normalized)
    if (normalizedMatch) return normalizedMatch

    return text
}
