# TEG-KoreNative v1.6.51 — Servicio Nativo Windows 11 Drive-Thru (Sin Navegador Edge)

Servicio de producción 24/7 para los Mini PCs de Drive-Thru de **Tacos Gavilan** (ej. `#6 LA Central` / `Los Ángeles (Central y Washington)`), reemplazando por completo al navegador Microsoft Edge.

> **Versión actual del motor:** `v1.6.51` (`KORE_NATIVE_ENGINE_VERSION` en `engine/types.ts`). Incluye:
> - Fixes auditoría 8:30 PM + `#1100` (`#1072`, `#1080`, `#1100`, `#3 003b3ddf`, `#4 c1be2657`, `#8 d9659eea`, `v1.6.51`): (1) **P0 `#1072` (`7bb3502f`)**: corrige la causa raíz en `modifier-extractor.ts` (`isModifierOnlyTurn` ya no interpreta `"No, that's okay, but can I get two al pastor?"` como solo-modificador por `no\s+\w+` -> `update_item` vacío), agrega guardia `additive_update_to_add` y `ANTI_LIE(missing_claimed_item)` impidiendo confirmar carnes ausentes del carrito; (2) **P1 `#1080` (`ec10e772`)**: guardia `#672` ampliada a `Plato <Carne>` (`Plato Asada`, `Plato Buche`, etc.), multi-carne y `"plato ..."` truncado tras tacos sueltos (`"En otro plato, uno de asada y uno de buche"` → `Taco Asada` + `Taco Buche` con nota `En otro plato`, cero `Corn/Flour`, excluido de `isRecapTurn` y `dedup_same_qty`); (3) **P1 `#1100` (`69ac92a2`)**: `split_line:fast` ya no parte ni borra líneas previas (`L3: 4x Taco Asada -> 2+2`, `-$7.96`) cuando ya se agregó otro platillo después (`L4: Burrito Asada`) o repiten el sustantivo del platillo (`"dos tacos de asada y dos de buche"`) sin palabra explícita de cambio/división (preserva `d5166671` `"One asada, one cheese."`); (4) **P1 `#4` (`c1be2657`)**: `index.ts` sincroniza `activeExpectation.kind = 'tier'|'drink_size'` con la pregunta real hablada y `contextual-ear.ts` bloquea reescribir fragmentos (`"ular"`, `"gular"`, `"uper"`) a carne (`"De pollo"`); (5) **P2 `#8` (`d9659eea`)**: omite `"Cortesía"` literal del resumen hablado (`"green salsa"`, no `"green salsa with Cortesía"`); y (6) **P2 `#3` (`003b3ddf`)**: `shouldReverifyBareYesOnClosing` salta la re-verificación de `~972 ms` en `"Yes."`/`"Sí."` tras `"¿Sería todo por hoy?"` (manteniéndola en `"Anything else?"`).
> - Fixes reales `#826` (`b17aac0a`), `#879` (`cbc229d1`), `d1861063`, `f5fb7577`, `00af7a23`, auditoría adversarial (`#37`/`#38`/`#39`) y bug Unicode `\b` en `ANY_DRINK_LINE_RE` (`v1.6.50`): corta doble pasada `fromRescue`, resuelve `open_menu + afterClosingPrompt` vía `close_condiments`, normaliza acentos/NFD y `code zero -> Coke Zero`, suma prompt neutro `>= 64_000 B`, queja pura `0 ms` acotada con gramática ES exacta (incl. `Lemonade`), `swap_rescue` rankeado con decremento parcial `quantity: 1` (`quítame`), `switch_followup_rescue` atómico con `pending.replaceLineId` (`quantity === 1`, `keepOldDrinkCue`, `"agarró la Coke Zero"` tras queja), `toolAddItem ||`, bloqueo de `canAutoConfirmOnDeparture()` tras error/corrección, verificación `0 ms` (`"¿Me agarró...?"` / `"Did you get my...?"`), cambio `Super <-> Regular` determinista en `update_item` y guardia `ANTI_LIE(tier_mismatch)`.
> - Reemplazo atómico de tamaño en bebida (`#7 85dbe584`), guardia de precio Taco Tuesday `$1.99` (`#8 epoch=17`) y espera pura en `0 ms` (`#6 530d3d6b`, `v1.6.49`).
> - Fixes reales de `150155` (`a526c20d`) y `150247` (`f9dbe124`, `v1.6.48`): bloquea bajada silenciosa `4x -> 1x` cuando repiten el platillo sin número explícito (`guard:blocked_implicit_qty_downgrade`), confirma líneas existentes cuando un número suelto coincide (`"four"` con `4x Taco Asada`), acorta el aviso al abrir orden separada (regla #12) y limpia `"con En plato separado"` → `"en plato separado"`.
> - Top 26 respuestas históricas en RAM (`151` clips) + `18` colas `ram_stitch` + LRU real en bóveda SSD `15,000` (`v1.6.47`).
> - Bloqueo universal de ecos absurdos tipo `"no manejamos linternas"` (`v1.6.46`, audio real `135733` / `8854603c`): ante palabras cortas no alimentarias mal oídas, Kora pide acercarse a la pantalla y repetir (`repeat_pull_screen_es/en` `1.00x`).
> - Multi-condimentos exactos (`v1.6.46`, `8854603c`): `"todos los condimentos, cebolla asada, salsa picante, frijolitos, todo"` registra las 3 cortesías `$0.00` sin colapsarlas a `3x Cebolla Asada` ni cobrar `Beans` (`$2.49`), y `ANTI_LIE` valida `frijol`/`cebolla asada`/`salsa`.
> - Fixes reales de audios `132453` (`"No salsa"` / `"Sin salsa"` / `"No jalapeños"` sin preguntar verde/roja), `131646` (anti-duplicado `"Regular"` sin `pending`, anti-pregunta fantasma Regular/Super, `"los tacos vienen plain"` actualiza en vez de triplicar, detector verbal de cajera ampliado) y `131428` (`"inside"` en inglés en vez de `"and Adentro"`, `localizeDishNameEn`, *Dual-Ear* en `"Yes"` aislado tras `"Anything else?"`).
> - Eliminación de oferta proactiva de condimentos extras (`v1.6.43`).
> - DSP `Wideband Clean Ear`: `85 Hz` Butterworth HPF + notches quirúrgicos `60 / 180 / 445 / 666.7 / 2000 / 3333 Hz`.
> - `FlushGeneration` en `TegKoreAudioIO.exe` (evita audio rezagado tras `FLUSH_OUT` / corte de cajera).
> - Café tamaño único (aclara Regular vs Café de Olla, reemplazo sin duplicación y cremas/azúcares acotados a 1 línea, `v1.6.44`).
> - Contraste Kore vs Toast POS y auto-aprendizaje con compuerta de regresión (`lib/kore-toast-contrast.ts`, `lib/kore-self-learning-pipeline.ts`).

## Arquitectura Desacoplada (3 Capas)

1. **Capa Hardware C# `.NET 8`** (`audio-io/Program.cs` -> `TegKoreAudioIO.exe`):
   - Captura y reproducción directa **WASAPI** sobre `"USB Audio CODEC"` (**Behringer UFO202**, `L = Torre 1 J7`, `R = Torre 2 J16`) con soporte nativo para **`WaveFormatExtensible` (`IEEE_FLOAT 32-bit`)** de Windows 11 y guardia estéreo (en Mono jamás clona Torre 1 sobre Torre 2).
   - Remuestreo continuo profesional mediante **`NAudio.Dsp.WdlResampler`** en modo push (`SetFeedMode(true)`): `48/44.1 kHz -> 16 kHz` con filtro sinc *anti-aliasing* (`>40 dB` @ 14 kHz) y `24 kHz -> 44.1/48 kHz` con 0 clicks y 0 deriva.
   - Protocolo binario framed con Magic Bytes **`0x54 0x47` (`'TG'`)** de 8 bytes (`[0x54][0x47][type][lane][len:4B LE]`), cola de control prioritaria separada de la cola `PCM_IN` (*drop-oldest*), rampa *fade-out* `4 ms` anti-POP y evento **`0x05 PLAYBACK_ABORTED`**.
   - Monitor hardware **`COM3` (HME J1)** cada **`10 ms`** (con *settling delay* `80 ms`, ataque instantáneo `0 ms` y *hold* de liberación `200 ms` en `CTS`, protección multi-carril `--cts-lanes 1,2` y polaridad configurable `--invert-cts`, `--invert-dsr`, `--invert-dcd`).
   - Supervisor WASAPI 24/7 con reconexión automática ante hot-plug USB o *boot race* de `Audiosrv`.

2. **Oído Dedicado** (`engine/transcriber.ts` + `engine/vocab.ts`):
   - `gemini-transcribe-live-1` (`es-US/en-US` + vocabulario cerrado `<=100` términos de Tacos Gavilan, 0 Tripa).
   - `SoftLinearLeveler` v1.2 con piso de ruido adaptativo acotado (`<= 0.042`, absorbe motores diésel sin jamás tragarse voz humana), limitador instantáneo (`0.0%` clipping), `connEpoch` anti-cruces entre autos, `audioStreamEnd` al mutear y filtro de etiquetas `[noise]`/`[music]`.

3. **Cerebro Determinista, Voz Híbrida y Espejo Tableta** (`engine/order-brain.ts`, `engine/voice-synth.ts`, `engine/tablet-sync.ts`, `engine/index.ts`):
   - **Fast-Path `0 ms`** + **`gemini-3.5-flash-lite`** con `responseSchema` estricto (incluyendo `register_driver_pickup.orders[]`), despacho exacto por `error_code`, guardias `>=15` / `86'd` / `breakfast_closed` y sanitizador sin onzas ni totales no pedidos.
   - **Voz `KoreVoiceSynth` aislada por carril**: clips en RAM (`0 ms`, hidratados desde WAV oficial o Supabase Storage `order-ready-tts`) + `gemini-4-live` con rotación proactiva (`7 min / 8 turnos / 95 s / goAway`) y presupuesto `<= 14 s < 18 s` watchdog.
   - **Espejo `KoreTabletSync`**: 100% compatible con `KoreCashierFullscreenBoard` (`kore-dt-live:store-{id}:lane-{1|2}`), reconexión exponencial, heartbeat `5 s / 12 s` (`<= 17 s < 22 s` watchdog), throttle `140 ms`, `remote_control` (`start`/`stop`/`takeover`/`release_takeover`) y clamps CHECK en `dt_kore_sim_sessions`.

## Compilación y Pruebas Locales

```powershell
# Compilar y ejecutar auto-prueba C# (.NET 8)
dotnet build services\kore-native\audio-io\TegKoreAudioIO.csproj -c Release
.\services\kore-native\audio-io\bin\Release\net8.0-windows\win-x64\TegKoreAudioIO.exe --self-test

# Publicar ejecutable autocontenido (cero .NET requerido en el Mini PC)
dotnet publish services\kore-native\audio-io\TegKoreAudioIO.csproj -c Release -r win-x64 /p:SelfContained=true /p:PublishSingleFile=true

# Verificar TypeScript estricto (aislado de .next/cache)
npx tsc -p services/kore-native/tsconfig.json --noEmit
```

## Modos de Ejecución

```powershell
# 1. Modo Sombra Seguro (por defecto — 0 audio a bocina, opcional --broadcast-shadow para espejo en tableta)
node --env-file=.env --dns-result-order=ipv4first --import tsx services/kore-native/engine/index.ts --shadow-only --broadcast-shadow --store 6 --lanes 1 --com COM3

# 2. Modo Producción En Vivo (Torre 1 o Dual-Lane 1,2)
node --env-file=.env --dns-result-order=ipv4first --import tsx services/kore-native/engine/index.ts --live --store 6 --lanes 1 --cts-lanes 1 --com COM3

# 3. Banco de Pruebas Offline sobre audio real (.wav)
node --env-file=.env --dns-result-order=ipv4first --import tsx services/kore-native/engine/index.ts --replay path\to\audio.wav --store 6
```

## Instalación como Servicio 24/7 en Windows 11

```powershell
# Ejecutar como Administrador en el Mini PC
.\services\kore-native\install-windows-service.ps1 -Mode shadow-only -BroadcastShadow -StoreId 6 -StoreCode LACENTRAL -Lanes "1" -ComPort COM3
```
