# 🎨 Guía de Branding Nativo en DoorDash Storefront & Checklist Oficial App Store / Google Play (2026)

**Marca Oficial:** Tacos Gavilan (15 Sucursales Activas — Sur de California)  
**Fecha:** 25 de noviembre de 2026 (`America/Los_Angeles`)  
**Arquitectura Vigente (Verificada en iPhone Físico — Single Live WebView + Safe Cosmetic CSS + Barra In-Flow de Checkout):** App móvil nativa (`com.tacosgavilan.mobile`, v2.1.0, Expo SDK 58, EAS `@roquepv/tacos-gavilan-app`, `projectId: ce1d5d66-fbb1-46e3-bfc6-9921590ba7da`) + experiencia web pública en `tacosgavilan.com` y `/ordenar`, conectadas limpiamente a **DoorDash Storefront (`order.online`, Business ID `137616`)** sincronizado con **Toast POS (`In Store Menu`, precios de tienda)**.

> [!IMPORTANT]
> **Lección Verificada en iPhone Físico (25 nov 2026 — Por Qué Single Live WebView Reemplazó al Modal en Frío):**  
> En pruebas reales en iPhone físico, abrir un segundo `<Modal><WebView>` en frío para `/checkout` rompió el estado SPA / `sessionStorage` de `order.online` haciendo que DoorDash rebotara al menú naranja de la sucursal. Por ello la arquitectura verificada en producción mantiene **Menú, Carrito y Checkout dentro de un único `<NativeWebView>` vivo** (`sharedCookiesEnabled: true`, `incognito: false`, **cero `onMessage`**, **cero links de "Abrir en navegador externo"** en el flujo nativo), aplicando cosmética CSS oficial (`lib/storefront-theme-css.ts`, `#DA291C`, `ForMainFrameOnly={true}`) y mostrando una **barra nativa in-flow `#50050A` debajo de `TabsHeader`** (`< Atrás` + `Pago Seguro` + `Salir ×`) al entrar a `/checkout` para salir en 1 toque sin tocar la barra de estado / Dynamic Island. Combinar esto con el cambio de 5 minutos en **DoorDash Merchant Portal (`#EC731D → #DA291C`)** garantiza la misma imagen en Web, iOS y Android.

---

## Parte 1 — Guía Paso a Paso (5 Minutos) en DoorDash Merchant Portal (`merchant.doordash.com`)

Estos ajustes aplican en el **plan Starter actual (`$0/mes` + procesamiento de pagos)** sin contratar paquetes adicionales, y actualizan automáticamente la apariencia de `order.online` tanto en la app iOS/Android como en `tacosgavilan.com`.

### Paso 1: Ingresar a la Configuración de Storefront
1. Inicia sesión en **[DoorDash Merchant Portal](https://merchant.doordash.com/)** con la cuenta corporativa de **Tacos Gavilan** (`Business ID: 137616`).
2. En el menú lateral izquierdo, entra a **Online Ordering** / **Commerce Platform** → **Storefront** (y revisa también **Settings** → **Store Settings** si alguna sucursal tiene sobreescritura individual).
3. Entra a **Customize** / **Brand & Design** (Personalización de Marca).

### Paso 2: Reemplazar el Naranja Actual (`#EC731D`) por los Colores Oficiales de Tacos Gavilan
Según el manual oficial *Gavilan Brand Standards*:
- **Primary Brand Color (*Color Primario / Botones CTA y Acentos*):** **`#DA291C`** *(Pantone 485 C — Rojo Oficial Tacos Gavilan)* — reemplaza el naranja genérico `#EC731D` que hoy muestra `order.online`.
- **Secondary / Highlight Accent (*Si el portal habilita acento secundario*):** **`#FFC72C`** *(Pantone 123 C — Dorado Oficial)* o **`#FE5000`** *(Pantone 021 C)*.
- **Background (*Fondo*):** Mantener **Blanco limpio (`#FFFFFF`)** para máxima legibilidad de menú y fotos de comida, en armonía con la transición desde la cortina de carga de la app.

### Paso 3: Subir Logo Oficial y Fotografía Hero Real
1. **Store Logo (*Logo del Restaurante*):**
   - Sube el archivo oficial circular en alta resolución: `public/tacosgavilan-web/img/logo.png` *(idéntico a `tacosgavilan.com` — fondo limpio, sin borde amarillo inventado, estrictamente **Tacos Gavilan**)*.
2. **Header / Hero Banner Image (*Imagen de Portada*):**
   - Sube fotografía real verificada de la parrilla/platillos de `public/tacosgavilan-web/img/` (ej. `hero-bg-1200.webp` o versión JPG/PNG en alta resolución de la parrilla/tacos de `C:\Users\pedro\OneDrive\Imágenes\Gavilan`).
   - Verifica en vista móvil (*Mobile Preview*) que el encuadre no corte el logo ni sature el texto blanco.
3. **Typography & Menu Layout (*Tipografía y Miniaturas de Menú*):**
   - Selecciona una fuente Google Font *sans-serif* limpia y contundente (ej. **Montserrat** o **Poppins / Inter** en *bold* para títulos) que armonice con *Gotham Ultra* de la marca.
   - Activa **Large Menu Item Photos (*Miniaturas grandes*)** para que las fotos reales de los tacos, burritos, mulitas y aguas frescas sean las protagonistas visuales.

### Paso 4: Verificar Nombres Canónicos de las 15 Sucursales (En Especial Los Ángeles #5, #6 y #7)
Confirma en **Store Settings** que las 3 sucursales de la ciudad de Los Ángeles muestren sus **entrecalles oficiales** de forma inequívoca (nunca solo `"Broadway"`, `"Central"` o `"Slauson"`):

| # Interno | Storefront Store ID | Nombre Oficial de Cara al Cliente (*Customer-Facing*) | URL Canónica `order.online` |
| :---: | :---: | :--- | :--- |
| **#5** | `260769` | **Tacos Gavilan — Los Angeles (Vernon & Broadway)** | `https://order.online/store/tacos-gavilan-los-angeles-260769` |
| **#6** | `260847` | **Tacos Gavilan — Los Angeles (Central & Washington)** | `https://order.online/store/tacos-gavilan-los-angeles-260847` |
| **#7** | `23989119` | **Tacos Gavilan — Los Angeles (Slauson & Broadway)** | `https://order.online/store/tacos-gavilan-slauson-broadway-23989119` |
| **#12** | `1327857` | **Tacos Gavilan — Norwalk** *(menú `STOREFRONT_Toast Storefront Menu-allday` confirmado activo)* | `https://order.online/store/tacos-gavilan-norwalk-1327857` |

*(Las otras 11 sucursales activas: Rialto `841931`, West Covina `725035`, Azusa `718169`, Hollywood `551916`, Santa Ana `724574`, La Puente `963464`, Huntington Park `260849`, Bell `260912`, Lynwood `727877`, South Gate `846517`, Downey `302620`.)*

### Paso 5 (Opcional — Subdominio Propio `order.tacosgavilan.com`): Qué Preguntar a Aaron Kicklighter
En la estructura de precios de lista de **DoorDash Commerce Platform**:
- **Starter:** `$0/sucursal/mes` (0% comisión, solo tarifa de procesamiento ~`2.9%–3.3% + $0.30`) — incluye `order.online` + personalización visual en Merchant Portal.
- **Boost:** `~$54–$99/sucursal/mes` (`$810–$1,485/mes` en 15 tiendas) — agrega sitio web de marca + **dominio/subdominio personalizado (`CNAME`)** + email marketing.
- **Pro:** `~$249/sucursal/mes` (**`~$3,735/mes`** = **`~$44,820/año`** en precio de lista para 15 tiendas) — incluye su *Branded Mobile App* + lealtad multicanal.

Si en el futuro Carlos desea usar **`order.tacosgavilan.com`** (vía registro DNS `CNAME`) **sin pagar el paquete Pro de `$3,735/mes`**, se puede enviar esta consulta puntual a **Aaron Kicklighter (`aaron.kicklighter@doordash.com`)**:
> *"Hi Aaron — we operate 15 active Tacos Gavilan locations on DoorDash Storefront (Business ID 137616). We are keeping our own customer-facing website (`tacosgavilan.com`) and mobile companion app rather than migrating to the $249/store Pro mobile app. Could you confirm: (1) whether our 15-store account can enable a custom Storefront subdomain (`order.tacosgavilan.com` via DNS CNAME) and full brand hex color (`#DA291C`) / logo / banner theming on our current tier or at a negotiated multi-unit flat rate, and (2) confirm written compatibility for loading our own Storefront URLs inside our official Tacos Gavilan iOS/Android WebView (strict HTTPS allowlist, zero JS injection on checkout/payment views, zero `onMessage` / form interception)?"*

---

## Parte 2 — Checklist Actualizado 2026 para Publicación iOS (App Store) & Android (Google Play)

**Identificadores Verificados en `gavilan-app/app.json`:**
- **App Name:** `Tacos Gavilan`
- **iOS `bundleIdentifier`:** `com.tacosgavilan.mobile` | **`supportsTablet`:** `false` | **`scheme`:** `tacosgavilan`
- **Android `package`:** `com.tacosgavilan.mobile` | **`compileSdkVersion` / `targetSdkVersion`:** `36` *(cumple el requisito obligatorio de Google Play API 36+ vigente desde agosto de 2026)*
- **EAS Project:** `@roquepv/tacos-gavilan-app` (`ce1d5d66-fbb1-46e3-bfc6-9921590ba7da`)
- **URLs Legales en Producción (`HTTP 200`):**
  - Privacy Policy: `https://tacosgavilan.vercel.app/app/privacy`
  - Terms of Service: `https://tacosgavilan.vercel.app/app/terms`
  - Support URL: `https://tacosgavilan.vercel.app/app/support`
  - Account Deletion URL: `https://tacosgavilan.vercel.app/app/delete-account`

---

### A. Cumplimiento Apple App Store (*App Store Review Guidelines* — Vigente 2026)

| Guideline Apple | Regla Oficial 2026 | Cómo Cumple Tacos Gavilan App | Estado |
| :--- | :--- | :--- | :--- |
| **Guideline `3.1.3(e)`** *(Goods and Services Outside of the App)* | Comida física y entrega a domicilio **DEBEN** cobrarse con métodos de pago externos (tarjeta, Apple Pay) y **NO** con *In-App Purchase (IAP)*. *(⚠️ **Corrección crítica:** en las guías vigentes de Apple, **`3.1.5` es Cryptocurrencies**; cualquier nota de revisión antigua que cite `3.1.5(a)` debe actualizarse a **`3.1.3(e)`**.)* | Todo cobro de alimentos físicos ocurre dentro del checkout hospedado PCI-DSS (`order.online` / Stripe / Apple Pay). Cero bienes digitales ni suscripciones. | `IMPLEMENTED_LOCAL` |
| **Guideline `4.2`** *(Minimum Functionality)* | La app debe ofrecer valor nativo real más allá de un sitio web empaquetado (*repackaged website*). | Experiencia nativa real en Expo / React Native: directorio verificado de 15 sucursales, GPS opcional *When In Use* (`Near Me` en RAM), horarios reales en vivo (`America/Los_Angeles` con turno nocturno), llamadas `tel:`, rutas en Apple/Google Maps, sucursal preferida persistente, soporte bilingüe `EN/ES`, cortina de marca sin *white flash*, y encabezado nativo unificado sin aspecto de navegador. | `IMPLEMENTED_LOCAL` |
| **Guideline `5.1.1(v)`** *(Account Deletion & Guest Mode)* | No exigir registro obligatorio para funciones no dependientes de cuenta; si ofrece cuenta, debe permitir eliminación permanente **dentro de la app** y vía web. | **Guest Mode** activo por defecto (navega y ordena sin cuenta). Inicio de sesión opcional (OTP) con eliminación permanente en la pestaña *Account* + portal web `/app/delete-account`. | `IMPLEMENTED_LOCAL` |
| **Guideline `2.5.6` & `WKWebView` Apple Pay (Dual-WebView)** | Contenido web debe usar WebKit (`WKWebView`) limpiamente. En `react-native-webview` v13.16.1 (`apple/RNCWebViewImpl.m` L1834–1840 y L1519–1522), activar `enableApplePay={true}` hace que `resetupScripts:` omita `WKUserScript` y `evaluateJS:` omita scripts para no desactivar `ApplePaySession`. | **Arquitectura Dual-WebView con Sesión Compartida (`app/(tabs)/menu.tsx`)**: **WebView #1 (Menú `/store/*`)** usa `WEBVIEW_THEMED_MENU_SECURITY_CONFIG` (`enableApplePay: false`) con CSS cosmético seguro (`lib/storefront-theme-css.ts`, `ForMainFrameOnly={true}`, **cero `onMessage`**); al navegar a `/checkout` o pasarelas (`isStorefrontCheckoutUrl`), transfiere con cookies compartidas (`WKWebsiteDataStore.default()`) al **Checkout Modal WebView #2** (`WEBVIEW_SECURITY_CONFIG`, `enableApplePay: true`, **CERO `injectedJavaScript`**, **CERO `injectedJavaScriptBeforeContentLoaded`**, **CERO `onMessage`**). Respaldo explícito a **`SFSafariViewController`** (*Open in Browser*). | `IMPLEMENTED_LOCAL` *(pendiente prueba física iPhone)* |
| **Guideline `2.1` / `2.3` / `2.5.5`** | App completa, probada en dispositivo físico, metadata honesta (sin prometer integración nativa que no exista), funcional en redes IPv6-only. | Cero trackers falsos, cero ETAs/calorías inventadas, cero menciones de "integración nativa Toast" en la ficha de tienda. | `NOT_TESTED` *(en dispositivo físico)* |

#### Texto Actualizado Listo para Pegar en Apple *App Review Information → Notes*
```text
Tacos Gavilan Official Customer App (15 Southern California Locations — DoorDash Storefront Business ID: 137616)

1. Physical Food Ordering & Payment (Guideline 3.1.3(e) & Dual-WebView Architecture):
   Tacos Gavilan sells physical restaurant food for Pickup and Delivery only. No digital goods, subscriptions, or IAP items are offered. The Menu tab displays Tacos Gavilan's official hosted DoorDash Storefront ordering portal (order.online, synced to our Toast POS) using a hardened Dual-WebView shared-session architecture with a strict deny-by-default HTTPS allowlist and zero onMessage bridges:
   - Menu WebView (/store/*): applies cosmetic-only Tacos Gavilan brand CSS tokens (#DA291C, main-frame only, zero cookie/form/storage reads, never touches Cloudflare Turnstile or provider attributions).
   - Checkout Modal WebView (/checkout, /payment, Stripe, Apple Pay): opens automatically with shared cookies (WKWebsiteDataStore.default()), enableApplePay=true, and ZERO injected JavaScript so Apple Pay and PCI-DSS payment iframes operate completely untouched.

2. Native App Utility Beyond Web (Guideline 4.2):
   The app provides a native 15-location Southern California directory, optional foreground-only GPS distance sorting ("Near Me", computed locally in RAM and never transmitted), live America/Los_Angeles open/closed hours including overnight shifts, one-tap store calling, native Apple Maps turn-by-turn directions, persistent preferred store selection, bilingual English/Spanish UI, and unified native brand navigation.

3. Guest Mode & Optional Account Deletion (Guideline 5.1.1(v)):
   No login is required to browse locations or place orders (Guest Mode). To test optional account sign-in and permanent in-app account deletion under the Account tab, use Reviewer Demo Credentials:
   - Phone / Email: 2135550199 / reviewer@tacosgavilan.com
   - 6-Digit Verification Code (OTP): 123456
   Web deletion portal: https://tacosgavilan.vercel.app/app/delete-account
```

---

### B. Cumplimiento Google Play (*Google Play Developer Policies* — Vigente 2026)

| Política Google Play | Requisito Oficial 2026 | Configuración / Acción Requerida en Tacos Gavilan | Estado |
| :--- | :--- | :--- | :--- |
| **Target API Level** | Obligatorio apuntar a **Android API 36 (Android 16)** o superior para nuevas apps y actualizaciones desde el 31 de agosto de 2026. | Configurado en `gavilan-app/app.json` (`expo-build-properties`: `compileSdkVersion: 36`, `targetSdkVersion: 36`). | `IMPLEMENTED_LOCAL` |
| **Webviews & Affiliate Spam + Minimum Functionality** | Prohíbe apps que solo envuelvan sitios web sin permiso del propietario o sin utilidad nativa. Exige demostrar propiedad del negocio y aportar funciones nativas reales. | 1) Declarar `https://tacosgavilan.com` en Play Console y enlazar la app desde el sitio oficial.<br>2) Publicar **Digital Asset Links (`/.well-known/assetlinks.json`)** (plantilla exacta abajo).<br>3) Documentar en *App Access / Review Notes* que Tacos Gavilan es titular de las 15 sucursales (`Business ID: 137616`).<br>4) Valor nativo real (GPS RAM, 15 tiendas, horarios en vivo, mapas, llamadas, bilingüe). | `IMPLEMENTED_LOCAL` *(falta publicar `assetlinks.json` tras obtener SHA-256 de Play Console)* |
| **WebView JS Interface Security (`answer/10768383`)** | No exponer interfaces JavaScript nativas privilegiadas (`@JavascriptInterface` / `postMessage`) a páginas externas. | **Cero `onMessage` / `@JavascriptInterface`** en toda la app; política *deny-by-default* con allowlist exacta HTTPS (`lib/webview-security.ts`); WebView #1 (`/store/*`) aplica solo CSS cosmético `ForMainFrameOnly={true}` sin lectura de cookies/storage/formularios ni llamadas de red, y WebView #2 (Checkout Modal) corre con **cero `injectedJavaScript`**. | `IMPLEMENTED_LOCAL` |
| **Payments Policy** | Alimentos físicos y delivery están exentos de Google Play Billing; NO usar Play Billing. | Procesamiento de pagos PCI-DSS directo en `order.online` dentro de Checkout Modal WebView #2 limpio. | `IMPLEMENTED_LOCAL` |
| **Google Pay en Android WebView (`PaymentRequest API`)** | Soportado oficialmente en **Android WebView 137+** y **Google Play Services 25.18.30+** solo si la app incluye:<br>• `androidx.webkit:webkit:1.14.0+`<br>• `<queries>` en `AndroidManifest.xml` para `org.chromium.intent.action.PAY`, `IS_READY_TO_PAY` y `UPDATE_PAYMENT_DETAILS`<br>• `WebSettingsCompat.setPaymentRequestEnabled(settings, true)`<br>• Si se usa *User-Agent* personalizado, anexar `"GOOGLE_PAY_SUPPORTED"`. | Checkout Modal WebView #2 activa `paymentRequestEnabled: true` + `sharedCookiesEnabled: true` sin scripts inyectados. Si en la prueba física en Android `order.online` no muestra Google Pay dentro del WebView, el cliente paga con tarjeta en el WebView o abre la vista segura en **Chrome Custom Tabs** (*Open in Browser*). | `NOT_TESTED` *(verificar en Android físico)* |
| **Account Deletion & Data Safety** | Ruta de eliminación in-app + URL web pública + declaración exacta de ubicación efímera (*not collected / processed on-device only*). | In-app en *Account* + `https://tacosgavilan.vercel.app/app/delete-account`. Ubicación `ACCESS_COARSE_LOCATION` / `ACCESS_FINE_LOCATION` solo en primer plano (bloqueados permisos de fondo en `app.json`). | `IMPLEMENTED_LOCAL` |

#### Plantilla Oficial de Digital Asset Links (`https://tacosgavilan.com/.well-known/assetlinks.json`)
Antes de enviar a producción en Google Play, coloca este archivo servido con `Content-Type: application/json` en `https://tacosgavilan.com/.well-known/assetlinks.json`, reemplazando el marcador por la huella **SHA-256 real** de **Google Play Console → Setup → App signing → App signing key certificate**:

```json
[
  {
    "relation": [
      "delegate_permission/common.handle_all_urls"
    ],
    "target": {
      "namespace": "android_app",
      "package_name": "com.tacosgavilan.mobile",
      "sha256_cert_fingerprints": [
        "REEMPLAZAR_CON_SHA256_REAL_DE_GOOGLE_PLAY_APP_SIGNING_CONSOLE"
      ]
    }
  }
]
```
*(Si también se prueba con firma local/EAS antes de Play App Signing, se pueden incluir ambas huellas SHA-256 en el arreglo `sha256_cert_fingerprints`.)*

---

### C. Matriz Obligatoria de Pruebas en Dispositivos Físicos (*Physical Device QA Matrix*)

> [!CAUTION]
> **Regla de Honestidad Operativa:** Ninguna función de pago o WebView puede marcarse como `DEVICE_TESTED_IOS` o `DEVICE_TESTED_ANDROID` usando solo el navegador web o emulador. Ejecutar esta matriz completa en **dispositivos físicos reales** mediante **TestFlight** (iPhone: iOS actual + iOS anterior soportado) y **Google Play Internal Testing / APK EAS** (Android 12, Android 14/15 y Android 16 / API 36 en Pixel y Samsung).

| # | Flujo de Prueba Obligatorio | iPhone Físico (`WKWebView`) | Android Físico (`Android WebView`, API 31–36) | Criterio de Aprobación (*Pass Criteria*) |
| :---: | :--- | :---: | :---: | :--- |
| **1** | **Arranque, Cortina de Marca y Tema Cosmético WebView #1** | `[ ]` | `[ ]` | Cero *white flash*, cero spinner genérico de DoorDash, header unificado Tacos Gavilan con nombre canónico de sucursal (`Los Angeles (Vernon & Broadway)`, etc.), botones y acentos del menú `/store/*` renderizados en rojo oficial `#DA291C` (sin naranja `#EC731D`), logo duplicado oculto y carrito/`Sign In` 100% tocables. |
| **2** | **Modo Invitado (*Guest Mode*)** | `[ ]` | `[ ]` | Navegar las 15 sucursales, abrir menú y llegar hasta pantalla de pago sin solicitar registro obligatorio. |
| **3** | **GPS *Near Me* + Horarios Reales `America/Los_Angeles`** | `[ ]` | `[ ]` | Solicita permiso *While Using the App* únicamente al tocar el botón; ordena por millas en RAM; refleja estado Abierto/Cerrado correcto incluso en madrugada (`12:00 AM–4:00 AM`). |
| **4** | **Cambio de Sucursal y Cambio Pickup ↔ Delivery** | `[ ]` | `[ ]` | Muestra confirmación si hay interacción activa en el carrito; recarga limpia sin doble remontaje (`incognito` reservado solo a *Reset Session*); URLs llevan `?hideModal=true&pickup=true` o `&delivery=true` (probar también **Norwalk `#1327857`**). |
| **5** | **Transición Dual-WebView (Menú → Checkout Modal WebView #2) y Pago con Tarjeta** | `[ ]` | `[ ]` | Al tocar *Checkout*, el Checkout Modal WebView #2 se abre automáticamente conservando el carrito intacto vía cookies compartidas (`WKWebsiteDataStore.default()` / `CookieManager`); iframes PCI de Stripe cargan sin scripts inyectados; tarjeta declinada muestra error honesto; orden de prueba aprobada entra al **Toast POS** de la sucursal (con procedimiento acordado de *void/refund*). |
| **6** | **Apple Pay (iOS) & Google Pay (Android) en Checkout Modal WebView #2** | `[ ]` | `[ ]` | Verificar que el Checkout Modal limpio (`enableApplePay: true`, `paymentRequestEnabled: true`, cero scripts inyectados) muestre y complete Apple Pay / Google Pay; si la pasarela lo restringe, confirmar tarjeta directa y *Open in Browser* (`SFSafariViewController` / Chrome Custom Tabs) sin perder sucursal. |
| **7** | **3D Secure (`3DS2`) & Retos *Cloudflare Turnstile*** | `[ ]` | `[ ]` | El reto `challenges.cloudflare.com` / `hooks.stripe.com` se muestra intacto sobre la pantalla (la cortina respeta timeout de seguridad y `storefront-theme-css.ts` nunca oculta ni estila `turnstile/overlay`) y permite completarlo sin bucles. |
| **8** | **Inicio de Sesión Email OTP & Eliminación de Cuenta** | `[ ]` | `[ ]` | Login opcional con código de 6 dígitos funciona; *Delete My Account* elimina permanentemente el registro en Supabase y limpia sesión; `/app/delete-account` responde `HTTP 200`. |
| **9** | **Idioma Bilingüe (`EN` por defecto ↔ `ES`)** | `[ ]` | `[ ]` | Arranca en inglés (`EN`), cambia en 1 toque a español (`ES`) incluyendo nombres canónicos `Los Ángeles (Central y Washington)`, `(Vernon y Broadway)`, `(Slauson y Broadway)`. |
| **10** | **Modo Offline, Error SSL/HTTP & Recuperación** | `[ ]` | `[ ]` | Al activar Modo Avión muestra estado offline amigable con botón *Retry* y recuperación explícita *Open in Browser*; volver de segundo plano (*background/foreground*) conserva el carrito intacto. |

---

### Resumen de Clasificación Actual (2026-11-24)
```text
gavilan-app v2.1.0 Dual-WebView Option B (Themed Menu #1 + Clean Checkout Modal #2):    IMPLEMENTED_LOCAL (Verified)
tacosgavilan.com & /ordenar Web Ordering Upgrade (15 stores, Pickup/Delivery, GPS):     IMPLEMENTED_LOCAL (Verified)
DoorDash Merchant Portal Native Branding (#DA291C, Logo, Hero — Web + Server Reinforce): PENDING_PORTAL_CLICK (5 min)
Digital Asset Links (/.well-known/assetlinks.json):                                     PENDING_PLAY_SIGNING_SHA256
iOS Physical Checkout & Dual-WebView Cookie Handoff (iPhone / TestFlight):              NOT_TESTED
Android Physical Checkout & Dual-WebView Cookie Handoff (Android 12–16 / Play Internal): NOT_TESTED
App Store / Google Play Public Approval:                                                NOT_SUBMITTED
```
