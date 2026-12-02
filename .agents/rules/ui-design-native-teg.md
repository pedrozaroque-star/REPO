---
trigger: always_on
description: "Regla obligatoria de diseño visual nativo SM TEG en Tacos Gavilan: prohíbe cabeceras/tarjetas negras con gradientes oscuros tipo IA, selects/fechas ilegibles sobre fondos negros, íconos de brillitos (Sparkles) y excesos neón; exige interfaz limpia, blanca, clara y 100% legible igual que Orden Diaria, Viele & Sons y Traslados."
---

# 🎨 REGLA OBLIGATORIA: DISEÑO VISUAL NATIVO SM TEG (CERO DISEÑO OSCURO "TIPO IA")

Esta regla aplica a **TODOS** los módulos, páginas (`app/`), modales y componentes (`components/`) de **SM TEG — Tacos Gavilan**.

## 🚫 Prohibido Estrictamente
1. **Cero cabeceras o banners hero negros/oscuros con gradientes "tipo IA"**:
   - PROHIBIDO usar bloques con `bg-gradient-to-r from-slate-900 via-red-950 to-slate-900`, `from-slate-950 via-red-950`, `from-red-950 via-slate-900`, `from-indigo-950`, `from-zinc-900` o similares en modo claro.
2. **Cero controles de entrada (`<select>`, `<input type="date">`, `<input>`) oscuros en modo claro**:
   - PROHIBIDO poner `bg-slate-900` / `text-white` sobre selectores y campos de fecha en pantallas claras (hacen ilegibles las opciones y ocultan el ícono de calendario en Chrome).
3. **Cero pies de tabla o modales con franjas negras sólidas en modo claro**:
   - PROHIBIDO `tr className="bg-slate-900 text-white"` en `<tfoot>` o encabezados oscuros en modales; usar siempre `bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-white border-t-2 border-slate-300 dark:border-slate-700`.
4. **Cero adornos genéricos de IA**:
   - Evitar badges con `Sparkles` (brillitos), textos grandilocuentes tipo "AI Dashboard", sombras neón o mezclas de botones arcoíris (morado + ámbar + verde + rojo a la vez).

## ✅ Estándar Obligatorio SM TEG (Referencia: `app/inventory/transfers/page.tsx` y `app/inventory/orders/page.tsx`)
1. **Cabecera limpia sobre fondo claro**:
   - Título `text-xl md:text-2xl font-bold text-slate-900 dark:text-white` con ícono en caja sutil `bg-red-50 dark:bg-red-950/40 text-red-600 border border-red-200 rounded-xl p-2.5` y subtítulo `text-slate-500 dark:text-slate-400`, separado por `border-b border-slate-200 dark:border-slate-800`.
2. **Barra de filtros blanca y 100% legible**:
   - Contenedor `bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 shadow-2xs`.
   - Controles `<select>` e `<input>` siempre claros: `bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100`.
3. **Jerarquía de botones sobria**:
   - Acción principal en rojo corporativo (`bg-red-600 hover:bg-red-700 text-white`).
   - Acciones secundarias (Exportar Excel, Imprimir PDF, Traslados, Actualizar) limpias en blanco con borde (`bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50`).
4. **Tarjetas resumen con acento sutil**:
   - Fondo blanco (`bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800`), opcionalmente con franja lateral `border-l-4 border-l-red-600` y sub-tarjetas `bg-slate-50 dark:bg-slate-800/60`.
5. **Compatibilidad real con Dark Mode del usuario**:
   - Respetar el modo oscuro únicamente mediante prefijos `dark:*` cuando el usuario active explícitamente el interruptor de tema en la barra superior.
