# Tacos Gavilan — Delivery Sync Bridge (Extensión Privada Chrome Manifest V3)

Extensión interna y privada de **Tacos Gavilan** para mantener sincronizadas de forma legítima las sesiones autorizadas de **DoorDash**, **Uber Eats** y **Grubhub** hacia `/admin/conciliar-delivery` (**Producción** en `https://tacosgavilan.vercel.app` y **Localhost** en `http://localhost:3000` de forma simultánea), **sin usar `DevToolsActivePort`**, **sin depender de `localhost:3000`** y **sin tocar la sesión personal del dueño**.

> **Seguridad y cumplimiento (*Compliance*)**:
> - **CERO bypass de CAPTCHA o 2FA**: el usuario autorizado inicia sesión normalmente en Chrome con su correo corporativo (`ap@tacosgavilan.com`) y verificación legítima (*OTP / Passkey / 2FA*).
> - **CERO apertura automática de pestañas**: la extensión nunca abre pestañas de login en tu navegador.
> - **Lista blanca estricta (*Strict Cookie Whitelist*)**: solo envía cookies mínimas de autenticación (excluye `selectedRestaurant` en Uber Eats y ~70 cookies de marketing/analítica en DoorDash).
> - **Llave revocable (*Scoped Token*)**: se autentica mediante un token `teg_dsync_...` almacenado como hash SHA-256 en Supabase, revocable con 1 clic en cualquier momento.

---

## Instalación y Configuración en 5 Pasos

### Paso 1 — Crear un Perfil Dedicado de Chrome para Finanzas (`ap@tacosgavilan.com`)
1. En Google Chrome, haz clic en tu ícono de perfil arriba a la derecha → **Agregar (*Add*)** → crea un perfil exclusivo llamado **`Tacos Gavilan Finanzas (AP)`**.
2. Usa este perfil únicamente con el correo corporativo **`ap@tacosgavilan.com`** (nunca mezcles tu cuenta personal de Uber o DoorDash en este perfil).
3. En la PC de desarrollo de Carlos (`localhost:3000`), también puedes cargar la misma extensión en su perfil de Chrome para validar cambios locales en tiempo real.

### Paso 2 — Instalación Automática en 1 Clic (Recomendado — CERO Copiar/Pegar Tokens)
1. En **`https://tacosgavilan.vercel.app/admin/conciliar-delivery`** → pestaña **3. Cobertura por Sucursal / Plataforma** → haz clic en **🔌 Extensión Chrome (`ap@tacosgavilan.com`)**.
2. Descarga el instalador `.zip` pre-configurado correspondiente:
   - **PC de Yasmín (Solo Producción)**: `TacosGavilan_Sync_PC_Yasmin.zip`
   - **PC de Carlos (Producción + Localhost)**: `TacosGavilan_Sync_PC_Carlos.zip`
3. Descomprime el `.zip` y haz doble clic en **`1_INSTALAR_AQUI.bat`**:
   - Copia automáticamente la extensión pre-configurada (con su `preset-config.json` y llave propia) en `C:\TacosGavilan\DeliverySync`.
   - Copia la ruta al portapapeles y abre `chrome://extensions` directamente.
   - En Chrome: activa **Modo de desarrollador (*Developer mode*)** → **Cargar extensión sin empaquetar (*Load unpacked*)** → presiona **`Ctrl+V`** y **Enter**.
4. **¡Listo!** La extensión lee automáticamente `preset-config.json` al instalarse (sin pegar tokens, sin escribir correos, sin tocar casillas) y comienza a sincronizar de inmediato. *(Nota de seguridad: `preset-config.json` se genera dinámicamente solo dentro del `.zip` descargado y NUNCA existe en el repositorio Git.)*

### Paso 3 — Carga Manual Opcional (Solo si desarrollas desde el repositorio sin `.zip`)
1. Si cargaste la carpeta cruda del repo (`chrome-extension/tacos-gavilan-delivery-sync`, sin `preset-config.json`):
2. En `/admin/conciliar-delivery` → Tab 3 → botón **🔌 Extensión Chrome (`ap@tacosgavilan.com`)** → presiona **Generar / Rotar Llave de Extensión (*Generate / Rotate Extension Key*)** y copia el token `teg_dsync_...`.
3. Haz clic en el ícono rojo/dorado **TG** en Chrome → pega el token en **Llave de Extensión (*Extension Key*)** → verifica `ap@tacosgavilan.com` y las casillas de **Producción** / **Localhost** → haz clic en **Guardar Configuración (*Save Settings*)**.

### Paso 4 — Iniciar Sesión en los Portales (Con `ap@tacosgavilan.com`)
Inicia sesión normalmente (con 2FA/OTP/Passkey) usando el perfil dedicado de Chrome:
- **Uber Eats Manager**: `https://merchants.ubereats.com/manager`
- **DoorDash Merchant Portal**: `https://merchant-portal.doordash.com/merchant`
- **Grubhub for Restaurants**: `https://restaurant.grubhub.com/`

A los **15 segundos** de iniciar sesión, la extensión detecta los tokens nuevos automáticamente y los envía cifrados (HTTPS + AES-256-GCM en servidor) a Tacos Gavilan. También puedes hacer clic en **🔄 Sincronizar Sesiones Ahora (*Sync Sessions Now*)** en el popup para confirmar al instante.

### Paso 5 — Operación Continua (Producción + Localhost Simultáneo) y Regla de Oro
- **Base de datos compartida (*Shared Supabase DB*)**: Producción (`https://tacosgavilan.vercel.app`) y `http://localhost:3000` comparten la misma base de datos Supabase. Sincronizar hacia Producción ya actualiza ambos entornos; dejar activado `localhost:3000` simultáneamente permite probar localmente al instante, y si `localhost:3000` está apagado la extensión reporta `Localhost apagado (Producción OK)` sin afectar Producción.
- **Mantenimiento cada ~10–11 días (Uber Eats)**: Uber Eats expira su cookie maestra `sid` del lado del servidor aproximadamente cada 11 días. En el **Día 10**, el sistema enviará una alerta proactiva por correo desde `noreply@tacosgavilan.com` a `ap@tacosgavilan.com` y `carlos@tacosgavilan.com`. Solo abre `merchants.ubereats.com` en este perfil de Chrome, inicia sesión (~30 segundos) y la extensión actualizará todo sola en 15 segundos.
- **Grubhub**: una vez sincronizado, Vercel Cron renueva su sesión automáticamente vía `/auth/refresh` (*Server-to-Server*). Solo necesitas abrir `restaurant.grubhub.com` si alguna vez llega una alerta de expiración.
- **⚠️ REGLA DE ORO**: **NUNCA presiones "Cerrar Sesión / Log Out"** dentro de los portales en este perfil de Chrome (cerrar la ventana de Chrome mantiene tus cookies vivas; presionar *Log Out* revoca la sesión inmediatamente en los servidores de Uber/DoorDash).
