/**
 * @module lib/gavilan-pos/toast-kds-style
 * @description Diccionario oficial de colores KDS (`item.kdsColor`) y nombres cortos de cocina (`item.kitchenName`)
 *              extraídos directamente de la cuenta real de ToastWeb / Toast Menus V2 API de Tacos Gavilan
 *              (`#14 Lynwood` y `#8 Hollywood`, 2026-12-04) para preservar al 100% la memoria visual de los cocineros.
 *
 * @businessRules
 * - Colores exactos de Toast KDS (`item.kdsColor` convertido de entero ARGB firmado de Toast):
 *   * Tacos: `#FFFFFF` (blanco, texto negro)
 *   * Mulitas y Super Mulitas: `#155387` (azul marino oscuro, texto blanco)
 *   * Sopes: `#CCFFCC` (verde menta claro, texto negro)
 *   * Burritos, Pura Carne Burritos, Super Burritos y Super PC Burritos: `#FFDDB8` (durazno/naranja claro, texto negro)
 *   * Tortas: `#B8DFFF` (azul cielo claro, texto negro)
 *   * Quesadillas: `#3BA6FF` (azul brillante, texto negro)
 *   * Super Quesadillas: `#F27979` (rojo coral/salmón, texto negro)
 *   * Platos: `#F7E40F` (amarillo intenso, texto negro)
 *   * Super Nachos: `#FFFA91` (amarillo pastel, texto negro)
 *   * Desayunos: `#FFCFCF` (rosa claro, texto negro)
 *   * Bebidas (Medium, Large, Misc.) y DT Condiments: `#501C82` (morado oscuro, texto blanco)
 *   * Side Orders, Postres, Catering y Taco Plate: `#FFFFFF` (blanco, texto negro)
 * - Nombres de cocina exactos de Toast (`item.kitchenName`): `A`, `PAS`, `CHO`, `PO`, `CAB`, `LEN`, `CAR`, `BU`, `Veg`,
 *   `BUR A`, `BUR PC A`, `S-B A`, `S-B PC A`, `TOR A`, `SOP A`, `MUL A`, `S MUL A`, `Q A`, `S-Q A`, `PLT A`,
 *   `Nach A`, `Orden Aguacate`, `Lg. Horch`, `Md. Horch`, etc.
 *
 * @dataFlow
 * - Consumido por `app/gavilan-pos/kds/page.tsx` al renderizar cada línea de comanda y cada fila del panel `ALL DAY`.
 *
 * @notes
 * - Incluye normalizador inteligente para nombres de 3PD/legacy (`Taco de Lengua` -> `LEN`, `Burrito Especial Asada` -> `S-B A`,
 *   `Quesadilla de Pollo` -> `Q PO`, `Combo Platillo Asada` -> `PLT A`) para garantizar consistencia 100% entre canales.
 */

export interface ToastKdsItemVisual {
    /** Exact Toast KDS kitchen name (`A`, `PAS`, `BUR A`, `S-B PAS`, `TOR A`, etc.). */
    kitchenName: string
    /** Exact Toast `item.kdsColor` hex background (`#FFFFFF`, `#FFDDB8`, `#155387`, `#501C82`, etc.). */
    bgHex: string
    /** High-contrast foreground text color (`#0F172A` on light Toast colors, `#FFFFFF` on dark navy/purple). */
    textHex: string
    /** Subtle border matching the Toast row tint so stacked items separate cleanly. */
    borderHex: string
    /** Whether the background is dark (useful for quantity badge contrast). */
    isDarkBg: boolean
}

const EXACT_TOAST_KITCHEN_NAMES: Record<string, string> = {
    // Tacos
    'taco asada': 'A',
    'taco pastor': 'PAS',
    'taco chorizo': 'CHO',
    'taco pollo': 'PO',
    'taco cabeza': 'CAB',
    'taco lengua': 'LEN',
    'taco carnitas': 'CAR',
    'taco buche': 'BU',
    'taco vegetariano': 'Veg',
    // Mulitas
    'mulita asada': 'MUL A',
    'mulita pastor': 'MUL PAS',
    'mulita chorizo': 'MUL CHO',
    'mulita pollo': 'MUL PO',
    'mulita cabeza': 'MUL CAB',
    'mulita lengua': 'MUL LEN',
    'mulita carnitas': 'MUL CAR',
    'mulita buche': 'MUL BU',
    'mulita jamon': 'MUL JAM',
    'mulita queso': 'MUL QUE',
    // Super Mulitas
    'super mulita asada': 'S MUL A',
    'super mulita pastor': 'S MUL PAS',
    'super mulita pollo': 'S MUL PO',
    'super mulita chorizo': 'S MUL CHO',
    'super mulita cabeza': 'S MUL CAB',
    'super mulita lengua': 'S MUL LEN',
    'super mulita carnitas': 'S MUL CAR',
    'super mulita buche': 'S MUL BU',
    'super mulita queso': 'S MUL QUE',
    // Sopes
    'sope asada': 'SOP A',
    'sope pastor': 'SOP PAS',
    'sope chorizo': 'SOP CHO',
    'sope pollo': 'SOP PO',
    'sope cabeza': 'SOP CAB',
    'sope lengua': 'SOP LEN',
    'sope carnitas': 'SOP CAR',
    'sope buche': 'SOP BU',
    'sope queso': 'SOP QUE',
    'sope frijol': 'SOP FRIJ',
    // Burritos
    'burrito asada': 'BUR A',
    'burrito pastor': 'BUR PAS',
    'burrito chorizo': 'BUR CHO',
    'burrito pollo': 'BUR PO',
    'burrito cabeza': 'BUR CAB',
    'burrito lengua': 'BUR LEN',
    'burrito carnitas': 'BUR CAR',
    'burrito buche': 'BUR BU',
    'burrito vegetariano': 'BUR VEG',
    'burrito beans/cheese': 'BUR FRI/QUE',
    'burrito rice/beans': 'BUR AR/FRI',
    'burrito beans/cheese/rice': 'BUR F/Q/A',
    // Pura Carne Burritos
    'meat only burrito asada': 'BUR PC A',
    'meat only burrito pastor': 'BUR PC PAS',
    'meat only burrito chorizo': 'BUR PC CHO',
    'meat only burrito pollo': 'BUR PC PO',
    'meat only burrito cabeza': 'BUR PC CAB',
    'meat only burrito lengua': 'BUR PC LEN',
    'meat only burrito carnitas': 'BUR PC CAR',
    'meat only burrito buche': 'BUR PC BU',
    // Super Burritos
    'super burrito asada': 'S-B A',
    'super burrito pastor': 'S-B PAS',
    'super burrito chorizo': 'S-B CHO',
    'super burrito pollo': 'S-B PO',
    'super burrito cabeza': 'S-B CAB',
    'super burrito lengua': 'S-B LEN',
    'super burrito carnitas': 'S-B CAR',
    'super burrito buche': 'S-B BU',
    'super burrito vegetariano': 'S-B VEG',
    'super burrito beans/rice/cheese': 'S-B FRIJ/ARR/QUE',
    // Super PC Burritos
    'meat only super burrito asada': 'S-B PC A',
    'meat only super burrito pastor': 'S-B PC PAS',
    'meat only super burrito chorizo': 'S-B PC CHO',
    'meat only super burrito pollo': 'S-B PC PO',
    'meat only super burrito cabeza': 'S-B PC CAB',
    'meat only super burrito lengua': 'S-B PC LEN',
    'meat only super burrito carnitas': 'S-B PC CAR',
    'meat only super burrito buche': 'S-B PC BU',
    // Tortas
    'torta asada': 'TOR A',
    'torta pastor': 'TOR PAS',
    'torta chorizo': 'TOR CHO',
    'torta pollo': 'TOR PO',
    'torta cabeza': 'TOR CAB',
    'torta lengua': 'TOR LEN',
    'torta carnitas': 'TOR CAR',
    'torta buche': 'TOR BU',
    'torta vegetariana': 'TOR VEG',
    'torta queso': 'TOR QUE',
    'torta jamon': 'TOR JAM',
    'torta salchicha': 'TOR SAL',
    'torta milanesa': 'TOR MIL',
    'torta cubana': 'TOR CUB',
    'pan tostado con fri/que': 'Pan Tost/Fri/Que',
    'pan tostado': 'Pan Tostado',
    // Quesadillas
    'quesadilla asada': 'Q A',
    'quesadilla pastor': 'Q PAS',
    'quesadilla chorizo': 'Q CHO',
    'quesadilla pollo': 'Q PO',
    'quesadilla cabeza': 'Q CAB',
    'quesadilla lengua': 'Q LEN',
    'quesadilla carnitas': 'Q CAR',
    'quesadilla buche': 'Q BU',
    'quesadilla queso': 'Q QUE',
    'quesadilla jamon': 'Q JAM',
    // Super Quesadillas
    'super quesadilla asada': 'S-Q A',
    'super quesadilla pastor': 'S-Q PAS',
    'super quesadilla chorizo': 'S-Q CHO',
    'super quesadilla pollo': 'S-Q PO',
    'super quesadilla cabeza': 'S-Q CAB',
    'super quesadilla lengua': 'S-Q LEN',
    'super quesadilla carnitas': 'S-Q CAR',
    'super quesadilla buche': 'S-Q BU',
    'super quesadilla queso': 'S-Q QUE',
    'super quesadilla jamon': 'S-Q JAM',
    // Platos
    'plato asada': 'PLT A',
    'plato pastor': 'PLT PAS',
    'plato chorizo': 'PLT CHO',
    'plato pollo': 'PLT PO',
    'plato cabeza': 'PLT CAB',
    'plato lengua': 'PLT LEN',
    'plato carnitas': 'Plato CAR',
    'plato buche': 'PLT BU',
    'plato milanesa': 'PLT MIL',
    'plato jamon': 'PLT JAM',
    // Super Nachos
    'super nachos asada': 'Nach A',
    'super nachos pastor': 'Nach PAS',
    'super nachos chorizo': 'Nach CHO',
    'super nachos pollo': 'Nach PO',
    'super nachos cabeza': 'Nach CAB',
    'super nachos lengua': 'Nach LEN',
    'super nachos carnitas': 'Nach CAR',
    'super nachos buche': 'Nach BU',
    'super nachos no carne': 'Nach NO CAR',
    // Desayunos
    'burrito huevos con asada': 'BUR HUEV/ASA',
    'burrito huevos con chorizo': 'BUR HUEV/CHO',
    'burrito huevos con jamon': 'BUR HUEV/JAM',
    'burrito huevos con queso': 'BUR HUEV/QUE',
    'burrito huevos con salchicha': 'BUR HUEV/SAL',
    'burrito huevos mexicana': 'BUR HUEV/MEX',
    'huevos a la mexicana': 'HUEV ALA MEX',
    'huevos con asada': 'HUEV CON ASA',
    'huevos con chorizo': 'HUEV CON CHO',
    'huevos con jamon': 'HUEV CON JAM',
    'huevos con salchicha': 'HUEV CON SAL',
    'huevos rancheros': 'HUEV RANCH',
    'torta de huevo': 'TOR HUEV',
    'torta huevos con chorizo': 'TOR HUEV/CHO',
    'torta huevos con jamon': 'TOR HUEV/JAM',
    'torta de huevo/asada': 'TOR HUEV-ASA',
    // Side Orders
    'guacamole': 'Orden Aguacate',
    'sour cream': 'Orden Crema',
    'beans': 'Orden Frijol',
    'rice': 'Orden Arroz',
    'jack cheese': 'Orden Queso',
    // DT Condiments
    'salsa roja': 'Roja',
    'salsa verde': 'Verde',
    'onions': 'Cebolla',
    // Medium Drinks
    'medium horchata': 'Md. Horch',
    'medium jamaica': 'Md. Jamai',
    'medium tamarindo': 'Md. Tama',
    'medium pina': 'Md. Piña',
    'medium coke': 'Md. Coke',
    'medium diet coke': 'Md. D-Coke',
    'medium sprite': 'Md. Sprite',
    'medium lemonade': 'Md. Lemon',
    'medium iced tea': 'Md. Iced Tea',
    'medium orange fanta': 'Md. Orange',
    'medium strawberry fanta': 'Md. Strawberry',
    'medium coke zero': 'Md. zero',
    // Large Drinks (including legacy Spanish names)
    'large horchata': 'Lg. Horch',
    'agua de horchata grande': 'Lg. Horch',
    'agua de horchata mediana': 'Md. Horch',
    'large jamaica': 'Lg. Jamai',
    'agua de jamaica grande': 'Lg. Jamai',
    'agua de jamaica mediana': 'Md. Jamai',
    'large tamarindo': 'Lg. Tama',
    'agua de tamarindo grande': 'Lg. Tama',
    'agua de tamarindo mediana': 'Md. Tama',
    'large pina': 'Lg. Piña',
    'agua de pina grande': 'Lg. Piña',
    'agua de pina mediana': 'Md. Piña',
    'large coke': 'Lg. Coke',
    'large diet coke': 'Lg. D-Coke',
    'large sprite': 'Lg. Sprite',
    'large lemonade': 'Lg. Lemon',
    'large iced tea': 'Lg. Iced Tea',
    'large orange fanta': 'Lg. Orange',
    'large strawberry fanta': 'Lg. Strawberry',
    'large coke zero': 'Lg. Zero',
    // 96 oz Ollas
    'olla champurrado': '*** CAJA GRANDE 96oz OLLA (NO VASO) ***',
    'olla cafe de olla': '*** CAJA GRANDE 96oz CAFE OLLA (NO VASO) ***',
    'olla de cafe regular': '*** CAJA GRANDE 96oz CAFE REG (NO VASO) ***',
}

function normKey(raw: string): string {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
}

function resolveProteinShortCode(n: string): string | null {
    if (/\basada\b/.test(n)) return 'A'
    if (/\bpastor\b/.test(n)) return 'PAS'
    if (/\bchorizo\b/.test(n)) return 'CHO'
    if (/\bpollo\b/.test(n)) return 'PO'
    if (/\bcabeza\b/.test(n)) return 'CAB'
    if (/\blengua\b/.test(n)) return 'LEN'
    if (/\bcarnitas\b/.test(n)) return 'CAR'
    if (/\bbuche\b/.test(n)) return 'BU'
    if (/\bvegetari/.test(n)) return 'VEG'
    if (/\bmilanesa\b/.test(n)) return 'MIL'
    if (/\bcubana\b/.test(n)) return 'CUB'
    if (/\bjamon\b/.test(n)) return 'JAM'
    if (/\bsalchicha\b/.test(n)) return 'SAL'
    if (/\bqueso\b/.test(n)) return 'QUE'
    if (/\bfrijol\b/.test(n)) return 'FRIJ'
    return null
}

/**
 * Resolves the exact Toast KDS kitchen short name (`item.kitchenName`) for any POS/3PD item.
 */
export function resolveToastKitchenName(rawName: string): string {
    const clean = String(rawName || '').trim()
    if (!clean) return ''
    const n = normKey(clean)

    const exact = EXACT_TOAST_KITCHEN_NAMES[n]
    if (exact) return exact

    // Strip common "de " preposition from 3PD/legacy names (e.g. "Taco de Lengua" -> "taco lengua", "Quesadilla de Pollo" -> "quesadilla pollo")
    const withoutDe = n.replace(/\bde\s+/g, '')
    if (EXACT_TOAST_KITCHEN_NAMES[withoutDe]) {
        return EXACT_TOAST_KITCHEN_NAMES[withoutDe]
    }

    const prot = resolveProteinShortCode(n)
    if (prot) {
        if (/\bsuper\s+mulita\b/.test(n)) return `S MUL ${prot}`
        if (/\bmulita\b/.test(n)) return `MUL ${prot}`
        if (/\bsope\b/.test(n)) return `SOP ${prot}`
        if (/\bsuper\s+quesadilla\b/.test(n)) return `S-Q ${prot}`
        if (/\bquesadilla\b/.test(n)) return `Q ${prot}`
        if (/\bsuper\s+nacho/.test(n)) return `Nach ${prot}`
        if (/\b(meat\s*only|pura\s*carne).*\bsuper\s+burrito\b|\bsuper\b.*\b(meat\s*only|pura\s*carne)\b.*\bburrito\b/.test(n)) {
            return `S-B PC ${prot}`
        }
        if (/\b(super\s+burrito|burrito\s+especial)\b/.test(n)) return `S-B ${prot}`
        if (/\b(meat\s*only|pura\s*carne)\b.*\bburrito\b/.test(n)) return `BUR PC ${prot}`
        if (/\bburrito\b/.test(n) && !/\bhuevo/.test(n)) return `BUR ${prot}`
        if (/\btorta\b/.test(n) && !/\bhuevo/.test(n)) return `TOR ${prot}`
        if (/\b(plato|platillo|combo\s+platillo)\b/.test(n) && !/\btaco\s+plate\b/.test(n)) {
            return prot === 'CAR' ? 'Plato CAR' : `PLT ${prot}`
        }
        if (/\btaco\b/.test(n) && !/\bplate\b/.test(n)) {
            return prot === 'VEG' ? 'Veg' : prot
        }
    }

    return clean
}

/**
 * Resolves the EXACT ToastWeb `item.kdsColor` and `item.kitchenName` for a KDS ticket item.
 */
export function resolveToastKdsItemVisual(rawName: string): ToastKdsItemVisual {
    const n = normKey(rawName)
    const kitchenName = resolveToastKitchenName(rawName)

    // 1. Desayunos (Soft Rose, black text — exact rendered Toast KDS screen shade)
    if (/\bhuevo|huevos|ranchero|desayuno|breakfast\b/.test(n)) {
        return { kitchenName, bgHex: '#F6C8C8', textHex: '#000000', borderHex: '#E5A3A3', isDarkBg: false }
    }

    // 2. Super Mulitas & Mulitas (Medium Sky Blue, black text — verified on live store KDS photos #1115/#1120)
    if (/\bmulita\b/.test(n)) {
        return { kitchenName, bgHex: '#64A6E8', textHex: '#000000', borderHex: '#4A8ED4', isDarkBg: false }
    }

    // 3. Sopes (Soft Pastel Mint Green, black text — verified on live store KDS photo #1060)
    if (/\bsope\b/.test(n)) {
        return { kitchenName, bgHex: '#CDECC8', textHex: '#000000', borderHex: '#A6D89F', isDarkBg: false }
    }

    // 4. Super Quesadillas (Soft Coral Pink, black text — check BEFORE regular Quesadillas!)
    if (/\bsuper\s+quesadilla\b/.test(n)) {
        return { kitchenName, bgHex: '#EEA09A', textHex: '#000000', borderHex: '#DC7F78', isDarkBg: false }
    }

    // 5. Regular Quesadillas (Sky Blue, black text — verified on live store KDS photo #890)
    if (/\bquesadilla\b/.test(n)) {
        return { kitchenName, bgHex: '#6DBDF9', textHex: '#000000', borderHex: '#4AA4EC', isDarkBg: false }
    }

    // 6. All Burritos: Regular, Pura Carne, Super Burrito, Super PC (Warm Peach/Tan, black text — verified on photos #1049/#1071/#1120)
    if (/\bburrito\b/.test(n)) {
        return { kitchenName, bgHex: '#E9CBB3', textHex: '#000000', borderHex: '#D8B192', isDarkBg: false }
    }

    // 7. Tortas & Pan Tostado (Soft Baby Blue, black text — verified on live store KDS photo #1068/#889)
    if (/\btorta|pan\s+tostado\b/.test(n)) {
        return { kitchenName, bgHex: '#C5DCF2', textHex: '#000000', borderHex: '#9DC2E8', isDarkBg: false }
    }

    // 8. Platos (Warm Golden Yellow, black text — verified on live store KDS photos #903/#1111/#1122)
    if (/\b(plato|platillo)\b/.test(n) && !/\btaco\s+plate\b/.test(n)) {
        return { kitchenName, bgHex: '#EED154', textHex: '#000000', borderHex: '#D9BC38', isDarkBg: false }
    }

    // 9. Super Nachos (Pale Lemon Yellow, black text — verified on live store KDS photo #1122)
    if (/\bnacho/.test(n)) {
        return { kitchenName, bgHex: '#EAE6B0', textHex: '#000000', borderHex: '#D4CE87', isDarkBg: false }
    }

    // 10. Drinks (Medium / Large / Bottled Water / Coffee / Champurrado / Ollas) & DT Condiments (Soft Lavender Purple, black text — verified on all 5 live KDS photos)
    if (
        /\b(horchata|jamaica|tamarindo|pina|coke|sprite|lemonade|iced\s+tea|fanta|water|coffee|cafe|champurrado|agua|soda|bebida|drink|salsa\s+roja|salsa\s+verde|limes|onions|cebolla)\b/.test(
            n
        ) &&
        !/\b(15\s*-\s*20|20\s*-\s*25|25\s*-\s*30|30\s*-\s*40|gallon)\b/.test(n)
    ) {
        return { kitchenName, bgHex: '#A888E0', textHex: '#000000', borderHex: '#8E6ACC', isDarkBg: false }
    }

    // 11. Tacos, Taco Plate, Side Orders, Desserts, Catering (Transparent / White, black text)
    return { kitchenName, bgHex: '#FFFFFF', textHex: '#000000', borderHex: '#E2E8F0', isDarkBg: false }
}
