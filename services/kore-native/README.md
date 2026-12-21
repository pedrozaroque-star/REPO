# TEG-KoreNative — Servicio Nativo Windows para Drive-Thru (Cero Edge)

Reemplazo 100% nativo de Windows para el navegador Edge en los Mini PCs de Drive-Thru de **Tacos Gavilan** (piloto `#6 LA Central`, `DESKTOP-93C0BMK`, Behringer UFO202 + HME J1 `COM3` + `TEG-DT-RelayBridge`).

## Arquitectura
1. **Capa de Hardware Nativa C# (`.NET 8`)** — [`audio-io/Program.cs`](./audio-io/Program.cs) -> `TegKoreAudioIO.exe`
   - **WASAPI Capture** directo sobre `"USB Audio CODEC"` (`Behringer UFO202`): separa **Canal L (Torre 1 / J7)** y **Canal R (Torre 2 / J16)** a PCM16 `16 kHz` limpio (idéntico al audio de las diademas y `dt-shadow`, sin filtros agresivos ni navegador).
   - **WASAPI Render** con aislamiento estéreo estricto (`Canal L = Torre 1` para disparar `TEG-DT-RelayBridge` en `<15 ms`, `Canal R = Torre 2`).
   - **Monitor RS-232 `COM3`** cada `15 ms`: `CTS` (diadema cajera A1 Talk -> **fail-safe hardware `<15 ms`** que vacía audio al instante), `DSR` (carro Torre 1, debounce `1100/1500 ms`), `DCD` (carro Torre 2).
2. **Cerebro Nativo TypeScript / Node.js** — [`engine/`](./engine/)
   - **Oído**: `gemini-transcribe-live-1` (`v1beta` WebSocket) con **`customVocabulary`** de Tacos Gavilan (`vocab.ts`).
   - **Cerebro Determinista (`order-brain.ts`)**: Fast-Path `0 ms` (*"Es todo" -> cierre inmediato a ventanilla*, aclaraciones `Regular/Super/Grande/Chica`, guardia `Sopes` vs `sobres`, guardia cantidad `>=15`, `86'd` en tiempo real) + **`gemini-3.5-flash-lite`** ejecutando las herramientas oficiales de `lib/drive-thru-kore-order.ts`.
   - **Voz Híbrida (`voice-synth.ts`)**: clips pre-cacheados en RAM (`0 ms`) + streaming TTS `Kore` sobre `gemini-4-live` (`~410 ms` TTFA).
   - **Tableta Espejo (`tablet-sync.ts`)**: publica `KoreLiveBroadcastSnapshot` al canal exacto de `KoreCashierFullscreenBoard` sin cambiar nada a las cajeras.

## Modos de ejecución
```powershell
# 1. Compilar y autoverificar capa nativa C# (.NET 8)
dotnet build services\kore-native\audio-io\TegKoreAudioIO.csproj -c Release
.\services\kore-native\audio-io\bin\Release\net8.0-windows\win-x64\TegKoreAudioIO.exe --self-test

# 2. Banco de pruebas offline sobre un audio real (.wav)
npx tsx services\kore-native\engine\index.ts --replay path\to\lane1_order.wav

# 3. Modo Sombra en tienda (escucha real + armado de ticket, 0 audio hacia la bocina)
npx tsx services\kore-native\engine\index.ts --shadow-only --store 6 --store-code LACENTRAL --lanes 1

# 4. Modo Producción en vivo (Torre 1)
npx tsx services\kore-native\engine\index.ts --live --store 6 --store-code LACENTRAL --lanes 1
```
