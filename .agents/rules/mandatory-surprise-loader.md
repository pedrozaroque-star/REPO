---
trigger: always_on
description: "Regla obligatoria global del indicador de carga oficial SurpriseLoader (Logo Tacos Gavilan <-> '¡Ya está!') en SM TEG: exige usarlo en TODO módulo, página, pestaña, tabla, modal de datos, app/loading.tsx y ProtectedRoute; prohíbe spinners genéricos (Loader2, bordes giratorios) o textos planos 'Cargando...' para carga de datos, y fija su arquitectura 100% GPU CSS sin timers JS."
---

# ⏳ REGLA OBLIGATORIA: INDICADOR DE CARGA OFICIAL `SurpriseLoader` (LOGO TACOS GAVILAN ↔ "¡YA ESTÁ!")

Esta regla es **permanente y obligatoria** para **TODOS** los módulos, páginas (`app/`), pestañas, paneles, tablas, modales de datos y componentes (`components/`) de **SM TEG — Tacos Gavilan**.

## ✅ Uso Obligatorio (`components/SurpriseLoader.tsx`)
Siempre que cualquier pantalla o sub-vista esté cargando o recargando datos (carga inicial, cambio de filtro/fecha/sucursal, cambio de pestaña, carga de detalle en modal, verificación de sesión o `<Suspense fallback={...}>`), DEBE mostrar `<SurpriseLoader />`:

```ts
export interface SurpriseLoaderProps {
  message?: string      // Mensaje bilingüe vía t('...') debajo de la animación
  subMessage?: string   // Subtítulo opcional bilingüe vía t('...')
  size?: 'sm' | 'md' | 'lg'
  fullScreen?: boolean  // Pantalla completa fija (app/loading.tsx, ProtectedRoute, cargas globales)
  overlay?: boolean     // Superposición semitransparente sobre tablas/paneles existentes (padre con `relative`)
  className?: string
}
```

### Variantes Aprobadas según Contexto
1. **Ruta global / Guardia de sesión / Pantalla completa (`app/loading.tsx`, `ProtectedRoute.tsx`, cargas iniciales)**:
   - `<SurpriseLoader fullScreen />` (usa `size="lg"`, `min-h-[70dvh]`, **100% transparente `bg-transparent`** sin cubrir el fondo ni las barras de navegación).
2. **Página completa / Sección principal / `<Suspense fallback={...}>`**:
   - `<SurpriseLoader message={t('...')} />` (`size="md"` por defecto, `w-64 h-64` fiel al original, `bg-transparent`).
3. **Tarjeta compacta / Pestaña / Tabla / Modal cargando datos**:
   - `<SurpriseLoader size="sm" message={t('...')} />` (`min-h-[180px]`, caja `w-32 h-32`, `bg-transparent`).
4. **Recarga al cambiar filtros/fechas/tienda sin saltar el layout**:
   - Contenedor padre con `relative` + `<SurpriseLoader overlay message={t('...')} />` (velo traslúcido neutro sin fondo blanco opaco).
5. **Bilingüe obligatorio (Protocolo i18n)**:
   - Siempre pasar `message={t('modulo.cargando')}` desde `useLanguage()`; nunca duplicar un `<p>Cargando...</p>` extra encima o debajo de `<SurpriseLoader />`.

## 🚫 Prohibido Estrictamente
1. **Cero spinners genéricos para carga de datos**: PROHIBIDO usar `<Loader2 className="animate-spin" />`, círculos CSS giratorios (`border-t-transparent animate-spin`), cajas grises genéricas o texto plano `"Cargando..."` / `"Loading..."` como pantalla o sección de carga de datos.
2. **Cero fondos blancos ni círculos artificiales detrás**: PROHIBIDO agregar un círculo blanco/borde detrás del logo o de `"Ya está."`, o un fondo blanco opaco (`bg-white/90`) en `fullScreen`. La animación debe flotar **siempre sobre fondo transparente (`bg-transparent`)** fiel al diseño original.
3. **Única excepción permitida**: Íconos compactos `<Loader2 className="w-4 h-4 animate-spin" />` **exclusivamente dentro de botones pequeños de acción** (ej. `"Guardando..."`, `"Sincronizando..."`, `"Exportando..."`, `"Enviando..."`).

## 🚀 Integridad de Rendimiento (60fps en iPhone Safari y Tablets 24/7)
- **PROHIBIDO** reintroducir `setInterval`, `setTimeout`, `useState` de etapas, `transition-all`, `filter: blur` sobre capas rotatorias o etiquetas `<style>` inline dentro de `components/SurpriseLoader.tsx`.
- Toda la coreografía original Logo (`/logo.png`) ↔ `"Ya está."` (`/ya_esta.png`) (`teg-loader-swap` `1.4s` con `scale(1.1) rotate(0deg)` ↔ `scale(0.75) rotate(12deg)` y desfase `-0.7s`) y las partículas orbitales suaves con `radial-gradient` (`3s`) DEBEN permanecer 100% en CSS GPU-composited (`transform: translate3d/scale/rotate` + `opacity` únicamente) dentro de `app/globals.css`, con `<link rel="preload" as="image" ... />` en `app/layout.tsx` y soporte a `@media (prefers-reduced-motion: reduce)`.
