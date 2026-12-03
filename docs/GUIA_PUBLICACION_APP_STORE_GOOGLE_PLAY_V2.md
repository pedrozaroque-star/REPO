# 🚀 Guía Oficial de Publicación — Tacos Gavilan App V2 (Apple App Store & Google Play)

**Identificador Oficial (*Bundle ID* / *Package Name*):** `com.tacosgavilan.mobile`  
**Versión:** `2.1.0` (`SDK 58` · Android `compileSdkVersion 37` / `targetSdkVersion 36` / Android 16 · `appVersionSource: "remote"`)  
**Proyecto EAS:** `@roquepv/tacos-gavilan-app` (`ce1d5d66-fbb1-46e3-bfc6-9921590ba7da`)  
**Dominio Backend y Políticas en Vivo:** `https://tacosgavilan.vercel.app`  
**Dirección Corporativa Oficial:** `Tacos Gavilan · 5182 Malabar Street, Vernon, CA 90058`  
**Correo Oficial de Soporte y Privacidad:** `support@tacosgavilan.com`

---

## 1. Compilados de Producción (EAS Build — SDK 58 + Google Maps)

Variables cargadas en EAS (`production`, `preview`, `development`):
- `EXPO_PUBLIC_GOOGLE_MAPS_API_KEY` (cargada como variable de entorno en EAS, cero claves hardcodeadas en Git).
- `EXPO_PUBLIC_API_URL=https://tacosgavilan.vercel.app`

### A) Android — App Bundle Oficial (`.aab`) para Google Play Console
- **Build Producción V2 (`versionCode: 5`, SDK 58, `compileSdkVersion: 37` + Google Maps + 45 assets V2) — ✅ COMPILADO Y FIRMADO:**  
  - Logs EAS: `https://expo.dev/accounts/roquepv/projects/tacos-gavilan-app/builds/a0ee2d84-7216-43a8-863b-466b6218c187`
  - Descarga directa `.aab`: `https://expo.dev/artifacts/eas/ACiZzs1odGPFAPmAj9JODEWXaz3bv0mmZg6y9gQ71Tw.aab`
  - Copia local lista en tu PC: `C:\Users\pedro\Desktop\gavilan-app\releases\TacosGavilan-v2.1.0-production-vc5.aab`
- **Keystore Oficial en EAS:** `Build Credentials vSTJcUeKSY (default)`
- **Subida a Google Play Console:**
  1. Descarga el `.aab` desde el enlace del build en Expo (o vía `eas submit --platform android --profile production` una vez cargada tu llave JSON de Google Play Service Account).
  2. Súbelo en **Google Play Console → Testing → Internal testing** (o **Production**) para `com.tacosgavilan.mobile`.

### B) iOS — Compilado Oficial (`.ipa`) para TestFlight y App Store Connect
Por ser el primer compilado iOS en EAS de `com.tacosgavilan.mobile`, Apple exige un inicio de sesión interactivo **una sola vez** con tu **Apple Developer ID + código 2FA** para crear y firmar el *Distribution Certificate* (Certificado de Distribución) y *Provisioning Profile*. Ejecuta en PowerShell:

```powershell
cd C:\Users\pedro\Desktop\gavilan-app
npx eas-cli@latest build --platform ios --profile production
```
- Cuando pregunte `Do you want to log in to your Apple account?`, elige **`Y`** e ingresa tu **Apple ID** (cuenta activa de Apple Developer Program) y el código 2FA de tu iPhone/Mac.
- Cuando termine el compilado (`.ipa`), súbelo directo a **TestFlight / App Store Connect** con:
```powershell
npx eas-cli@latest submit --platform ios --profile production
```

---

## 2. Capturas Oficiales V2 y Gráficos Listos para Subir

Carpeta local en tu PC: `C:\Users\pedro\Desktop\gavilan-app\store-assets\v2\`

### Apple App Store Connect — iPhone 6.9" Display (`1320 × 2868 px`)
Subir en el espacio principal **iPhone 6.9" Display** (Apple escala automáticamente a 6.7", 6.5" y 6.1"):
1. `ios-iphone-6.9\01_welcome_brand.png` — Bienvenida *Los Angeles · Since 1992*
2. `ios-iphone-6.9\02_home_menu.png` — Inicio V2 (*Authentic Mexican Food · Ya está.*, Pickup/Delivery, Especialidades)
3. `ios-iphone-6.9\03_our_menu_tacos.png` — Menú interactivo de Tacos con fotos reales y precios USD
4. `ios-iphone-6.9\04_stores_15_locations.png` — Directorio de 15 sucursales con horarios en vivo y entrecalles de Los Ángeles
5. `ios-iphone-6.9\05_google_maps_15_stores.png` — Mapa interactivo en Google Maps con los 15 pines en el Sur de California
6. `ios-iphone-6.9\06_favorites.png` — Favoritos guardados con sincronización en la nube
7. `ios-iphone-6.9\07_account_support.png` — Cuenta opcional (Email OTP), preferencias bilingües y centro de Soporte y Legal

### Google Play Console — Teléfono (`1080 × 1920 px`) + Gráficos Obligatorios
- **App Icon (`512 × 512 px`):** `google-play-graphics\app-icon-512x512.png`
- **Feature Graphic (`1024 × 500 px`):** `google-play-graphics\feature-graphic-1024x500.png`
- **Phone Screenshots (`1080 × 1920 px`):** los 7 archivos en `android-phone\01_welcome_brand.png` a `07_account_support.png`

---

## 3. Credenciales y Notas para Revisores (App Store Review & Google Play Review)

> [!IMPORTANT]
> **Control de Seguridad en Vercel:** La variable `ALLOW_REVIEWER_TEST_OTP=true` se deja activa en Vercel **únicamente durante el proceso de revisión de Apple y Google**. En cuanto ambas tiendas aprueben la app, apágala o bórrala en Vercel (`vercel env rm ALLOW_REVIEWER_TEST_OTP production`) para máxima seguridad.

Copia y pega en **App Store Connect → App Review Information → Sign-in Information & Notes** y en **Google Play Console → App content → App access**:

- **Reviewer Test Email (Email OTP):** `reviewer@tacosgavilan.com`
- **6-Digit Verification Code (OTP):** `123456`
- *(Opcional SMS backup si el revisor prueba teléfono: `+1 (213) 555-0199` / código `123456`)*

### Review Notes (Texto oficial listo para pegar en inglés):
> **Guest Mode, Optional Email Sign-In & Physical Food Ordering (Guideline 3.1.3(e) & 5.1.1(v)):**
> 1. **No Login Required (Guest Mode by Default):** Customers can browse all 15 Tacos Gavilan restaurant locations in Southern California, view live store hours, explore our interactive map, call any store, save device favorites, and place Pickup or Delivery orders for physical food & beverages via our official hosted ordering portal (`order.online` / DoorDash Storefront & Toast POS — exempt from In-App Purchase under Guideline 3.1.3(e)) without creating an account.
> 2. **Optional Email OTP Sign-In (Reviewer Demo Credentials):** To test optional sign-in, profile editing, cloud-synced favorites, and permanent account deletion, tap **Account → Sign In with Email Code** and enter:
>    - **Email:** `reviewer@tacosgavilan.com`
>    - **6-Digit Verification Code:** `123456`
> 3. **Permanent Account Deletion (In-App & Web — Guideline 5.1.1(v)):** While signed in, scroll to the bottom of the **Account** tab and tap **Delete My Account** to permanently erase the account and associated cloud data in real time. Customers can also request web self-service deletion anytime at `https://tacosgavilan.vercel.app/app/delete-account` (supports both Email OTP and Phone OTP).
> 4. **In-App Support, Legal, Allergens & Accessibility:** All Privacy Policy (California CCPA/CPRA, CalOPPA, COPPA), Terms of Service (California SB 478, CLRA), FDA FASTER Act 9 Major Allergens, ADA/Unruh WCAG 2.1 AA disclosures, and 15-branch customer support are built directly inside the app (**Account → Support & Legal**) without redirecting out of the app.
> 5. **Foreground Location ("When In Use" Only):** Location permission is strictly optional and used only when the user taps **"Near Me"** to calculate distance in miles and sort our 15 locations. Background location is never requested.

---

## 4. URLs Públicas Obligatorias (Verificadas `HTTP 200` en Producción)

- **Privacy Policy URL:** `https://tacosgavilan.vercel.app/app/privacy`
- **Terms of Service URL:** `https://tacosgavilan.vercel.app/app/terms`
- **Support URL / Marketing URL:** `https://tacosgavilan.vercel.app/app/support`
- **Account Deletion URL (Google Play Data Safety):** `https://tacosgavilan.vercel.app/app/delete-account`

---

## 5. Textos Oficiales de Ficha de Tiendas (*Store Listing* — V2)

### Inglés (`en-US`)
- **App Name:** `Tacos Gavilan`
- **Subtitle (máx. 30 caracteres):** `Authentic Mexican Grill`
- **Promotional Text (App Store, máx. 170 caracteres):**  
  `Order fresh off the grill for Pickup or Delivery from all 15 Tacos Gavilan locations across Southern California. Los Angeles tradition since 1992. Ya está.`
- **Short Description (Google Play, máx. 80 caracteres):**  
  `Order Pickup or Delivery from 15 Tacos Gavilan locations in Southern California.`
- **Full Description:**
  > Experience the authentic flavor of **Tacos Gavilan** — Los Angeles tradition since 1992, fresh off the grill across 15 Southern California locations.
  >
  > **WHAT YOU CAN DO:**
  > • **Order Pickup or Delivery:** Pick your favorite branch, tap straight into our tacos, burritos, mulitas, quesadillas, tortas, aguas frescas, and Fiesta Platters, and complete your order directly inside the app.
  > • **Interactive Map & 15 SoCal Locations:** Explore all 15 restaurants on our interactive map, sort by closest distance using optional "Near Me" GPS, check live open/closing & holiday hours, call any location with one tap, or get turn-by-turn directions.
  > • **Save & Sync Favorites:** Keep your go-to cravings on your device in Guest Mode, or optionally sign in with a 6-digit email verification code to sync favorites across devices.
  > • **100% Bilingual (English & Español):** Switch instantly between English and Spanish anytime.
  > • **Guest Mode First:** Browse menus, locate branches, and place orders without ever being forced to create an account.
- **Keywords (App Store, máx. 100 caracteres):**  
  `tacos,gavilan,mexican food,burritos,asada,pastor,pickup,delivery,los angeles,taqueria,mulitas`
- **What's New / Release Notes (`2.1.0`):**  
  `Introducing the all-new Tacos Gavilan app experience: redesigned menu showcase, direct dish ordering, interactive 15-store map with Near Me GPS, cloud-synced favorites, 6-digit email code sign-in, and complete in-app support & legal center.`

### Español (`es-US` / `es-MX`)
- **Nombre de la App:** `Tacos Gavilan`
- **Subtítulo (máx. 30 caracteres):** `Auténtico Sabor a la Parrilla`
- **Descripción Breve (Google Play, máx. 80 caracteres):**  
  `Pide para recoger o a domicilio en las 15 sucursales de Tacos Gavilan.`
- **Descripción Completa:**
  > Disfruta el auténtico sabor de **Tacos Gavilan** — tradición en Los Ángeles desde 1992, recién salido de la parrilla en nuestras 15 sucursales del Sur de California.
  >
  > **FUNCIONES PRINCIPALES:**
  > • **Ordena para Recoger (Pickup) o a Domicilio (Delivery):** Elige tu sucursal favorita, abre directamente tus tacos, burritos, mulitas, quesadillas, tortas, aguas frescas o Charolas Fiesta y completa tu pedido dentro de la app.
  > • **Mapa Interactivo y 15 Sucursales:** Explora nuestras 15 ubicaciones en el mapa, ordena por cercanía con GPS opcional ("Cerca de mí"), consulta horarios reales y festivos en vivo, llama en un toque o abre indicaciones paso a paso.
  > • **Guarda y Sincroniza tus Favoritos:** Guarda tus antojos en tu dispositivo como invitado o inicia sesión opcionalmente con un código de 6 dígitos por correo para sincronizarlos entre dispositivos.
  > • **100% Bilingüe (Español e Inglés):** Cambia el idioma al instante cuando quieras.
  > • **Sin Registro Obligatorio:** Explora el menú, ubica sucursales y ordena de inmediato en modo invitado.

---

## 6. Matriz Oficial de Privacidad (App Store App Privacy & Google Play Data Safety)

| Dato | ¿Se recopila? | ¿Vinculado al usuario? | ¿Tracking / Anuncios? | Propósito |
| :--- | :--- | :--- | :--- | :--- |
| **Correo Electrónico (Email Address)** | Sí (Opcional, solo si inicia sesión) | Sí | **No** | Funcionalidad de la App (Autenticación Email OTP de 6 dígitos, sincronización de favoritos y gestión/eliminación de cuenta). |
| **Teléfono (Phone Number)** | Opcional (perfil) | Sí | **No** | Funcionalidad de la App (perfil opcional del cliente). |
| **Nombre (Name)** | Opcional (perfil) | Sí | **No** | Funcionalidad de la App (personalización de cuenta). |
| **Ubicación aproximada / precisa (Location)** | Solo en primer plano (*When In Use*) | **No** (se calcula en el dispositivo, no se vende ni rastrea) | **No** | Funcionalidad de la App (*"Near Me" / "Cerca de mí"* y mapa de 15 sucursales). |
| **Datos de Pago (Financial Info)** | Procesados en checkout hospedado PCI-DSS (`order.online` / DoorDash Storefront / Stripe) | No almacenados en los servidores de Tacos Gavilan | **No** | Procesamiento de órdenes de comida física. |
| **Eliminación de Cuenta** | **Sí** (dentro de la app en *Cuenta* + portal web `/app/delete-account`) | — | — | Cumple Apple Guideline `5.1.1(v)` y Google Play Account Deletion Policy. |
