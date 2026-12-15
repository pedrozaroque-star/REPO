/**
 * @module lib/remote-control-agent-script
 * @description Generador oficial del Agente Windows (`teg-agent.ps1`) y del Instalador de 1 Clic
 *              (`.ps1` y `.cmd` autoelevable) para las PCs de las 15 sucursales de Tacos Gavilan.
 *
 * @businessRules
 * - Cero dependencias externas: corre en PowerShell 5.1+ nativo de Windows 10 y Windows 11 sin requerir Python ni Node.js.
 * - Control real del Volumen Maestro y Mute de Windows mediante COM CoreAudio API (`IAudioEndpointVolume`) compilado en memoria vía C# (`Add-Type`).
 * - Watchdog autónomo (*Self-Healing*):
 *   * Revisa cada 30s que Windows no esté en Mute y cumpla el volumen mínimo configurado.
 *   * Evita suspensión/hibernación/apagado de pantalla (`powercfg`).
 *   * Reabre Chrome/Edge en la ruta configurada (`/order-ready-board`) si el navegador se cerró por accidente.
 * - Blindaje (*Hardening*): aplica política de registro `AutoplayAllowlist` para Chrome y Edge en los dominios oficiales
 *   de Tacos Gavilan para que la bocina AI nunca requiera clic manual tras un apagón o reinicio.
 * - Instalación híbrida de 1 clic: si `action1InstallerUrl` está configurado en SM TEG, descarga e instala
 *   silenciosamente el agente `.msi` de Action1 en el mismo paso junto con `TEG-Remote-Agent`.
 * - Auto-actualización remota (`update_agent`): descarga el script oficial actualizado desde SM TEG sin visitar la tienda.
 *
 * @dataFlow
 * - Admin en `/admin/control-remoto` -> GET `/api/remote-control/installer` -> `.cmd` / `.ps1` específico de la sucursal
 * - PC Windows -> Scheduled Task `TEG-Remote-Agent` -> `POST /api/remote-control/agent/heartbeat` (cada 60s) & `GET /api/remote-control/agent/poll` (cada 15s) & `POST /api/remote-control/agent/ack`.
 *
 * @notes
 * - [2026-12-11] Blindaje crítico del instalador 1-Clic (`.cmd` y `.ps1`) para Windows 11 / Mini PCs nuevas:
 *   1) Se corrige el cierre silencioso (`ExitCode -196608`) cuando el usuario Windows contiene espacios en `%TEMP%` usando `C:\Users\Public\TEG_Remote_Install`, variables `$env:B64FILE`/`$env:PS1FILE` y comillas explícitas `[char]34` en `Start-Process -ArgumentList`.
 *   2) Se escribe `.ps1` con UTF-8 BOM para evitar corrupción de caracteres no-ASCII en PowerShell 5.1.
 *   3) Se protege `[2/5]` (`powercfg /h off` en Mini PCs Modern Standby S0) y `[3/5]` (`curl.exe -fsSL`) contra excepciones `NativeCommandError` bajo `$ErrorActionPreference = 'Stop'`.
 *   4) Se reemplazan nombres de grupo en inglés (`BUILTIN\Users` / `Administrators`) por SIDs universales (`*S-1-5-18`, `*S-1-5-32-544`, `*S-1-5-32-545`) en `icacls`, y la tarea programada `TEG-Remote-Agent` usa explícitamente `-UserId "$targetUser" -LogonType Interactive -RunLevel Highest` con disparo `AtLogOn` + repetición Watchdog cada `3 min` (evita el bug de Windows 11 donde `-GroupId Users -RunLevel Highest` no arranca tras un reinicio en frío).
 *   5) Se envuelve todo el instalador en `try/catch` con pausa obligatoria y verificación en vivo del primer `/poll` contra `tacosgavilan.vercel.app`.
 * - [2026-12-15] Auditoría forense 24/7 para Mini PC Drive-Thru (PowerShell 5.1):
 *   1) Liberación determinista de punteros COM (`Marshal.FinalReleaseComObject`) en `TegAudio.VolumeController` y tabla virtual `IAudioEndpointVolume` completa (slots #14–#17 `VolumeStepUp/Down`, `QueryHardwareSupport`, `GetVolumeRange`).
 *   2) Cierre explícito en `finally` de `$agentMutex`, `Ping`, `UdpClient`, `TcpClient` + `$ar.AsyncWaitHandle` y `BaseResponse` HTTP en `Invoke-StoreNetworkDiscovery` (cero fugas de handles Win32).
 *   3) Lectura pasiva sin bloqueo (`FileShare.ReadWrite | FileShare.Delete`) de `dt-shadow\status.json` (`peakL`, `peakR`, `rmsL`, `rmsR`) cuando existe en Mini PCs Drive-Thru, con CERO acceso a `COM3` para no interferir jamás con Microsoft Edge Web Serial.
 */

import {
  REMOTE_AGENT_LATEST_VERSION,
  sanitizePcWatchdogConfig,
  type PcWatchdogConfig,
} from '@/lib/remote-control'

export interface InstallerBuildParams {
  baseUrl: string
  storeCode: string
  storeName: string
  deviceKey: string
  displayName: string
  agentToken: string
  watchdog: PcWatchdogConfig
  action1InstallerUrl?: string | null
  action1InstallToken?: string | null
}

function escapePsSingleQuoted(val: string): string {
  return val.replace(/'/g, "''")
}

/**
 * Devuelve el código fuente completo del agente residente `teg-agent.ps1` (v1.0.0).
 * También lo sirve `/api/remote-control/agent/script` para auto-actualización remota (`update_agent`).
 */
export function buildWindowsAgentScriptSource(): string {
  return `# ==============================================================================
# Tacos Gavilan - TEG Store Remote Agent v${REMOTE_AGENT_LATEST_VERSION}
# Agente oficial Windows (Watchdog + Control de Volumen Real + Telemetria + Comandos)
# Cero dependencias externas - Compatible con Windows 10 / Windows 11 (PowerShell 5.1+)
# ==============================================================================
$ErrorActionPreference = 'Continue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$AgentVersion = '${REMOTE_AGENT_LATEST_VERSION}'
$InstallDir   = 'C:\\ProgramData\\TacosGavilan\\RemoteAgent'
$ConfigPath   = Join-Path $InstallDir 'config.json'
$LogPath      = Join-Path $InstallDir 'agent.log'
$ScriptPath   = Join-Path $InstallDir 'teg-agent.ps1'

function Write-TegLog {
    param([string]$Message, [string]$Level = 'INFO')
    try {
        $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        $line = "[$ts] [$Level] $Message"
        Add-Content -Path $LogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
        if ((Test-Path $LogPath) -and ((Get-Item $LogPath).Length -gt 2097152)) {
            $tail = Get-Content -Path $LogPath -Tail 400 -ErrorAction SilentlyContinue
            Set-Content -Path $LogPath -Value $tail -Encoding UTF8 -ErrorAction SilentlyContinue
        }
    } catch {}
}

# Evitar instancias duplicadas mediante Mutex global por sesion
$mutexCreated = $false
$agentMutex = New-Object System.Threading.Mutex($true, 'Local\\TEGStoreRemoteAgentMutex', [ref]$mutexCreated)
if (-not $mutexCreated) {
    try { $agentMutex.Close() } catch {}
    Write-TegLog 'Otra instancia del agente ya esta corriendo. Saliendo limpiamente.' 'INFO'
    exit 0
}

# Cargar CoreAudio COM API en C# para leer/fijar Volumen Maestro y Mute reales de Windows (sin fuga de handles COM)
$coreAudioCode = @"
using System;
using System.Runtime.InteropServices;

namespace TegAudio {
    [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioEndpointVolume {
        int RegisterControlChangeNotify(IntPtr pNotify);
        int UnregisterControlChangeNotify(IntPtr pNotify);
        int GetChannelCount(out int pnChannelCount);
        int SetMasterVolumeLevel(float fLevelDB, Guid pguidEventContext);
        int SetMasterVolumeLevelScalar(float fLevel, Guid pguidEventContext);
        int GetMasterVolumeLevel(out float pfLevelDB);
        int GetMasterVolumeLevelScalar(out float pfLevel);
        int SetChannelVolumeLevel(uint nChannel, float fLevelDB, Guid pguidEventContext);
        int SetChannelVolumeLevelScalar(uint nChannel, float fLevel, Guid pguidEventContext);
        int GetChannelVolumeLevel(uint nChannel, out float pfLevelDB);
        int GetChannelVolumeLevelScalar(uint nChannel, out float pfLevel);
        int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, Guid pguidEventContext);
        int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
        int GetVolumeStepInfo(out uint pnStep, out uint pnStepCount);
        int VolumeStepUp(Guid pguidEventContext);
        int VolumeStepDown(Guid pguidEventContext);
        int QueryHardwareSupport(out uint pdwHardwareSupportMask);
        int GetVolumeRange(out float pfVolumeMindB, out float pfVolumeMaxdB, out float pfVolumeIncrementdB);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        int Activate(ref Guid id, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object interfacePointer);
    }

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppDevice);
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumeratorComObject {}

    public static class VolumeController {
        private static void ReleaseCom(object obj) {
            if (obj != null && Marshal.IsComObject(obj)) {
                try { Marshal.FinalReleaseComObject(obj); } catch {}
            }
        }

        private static void WithDefaultRenderVolume(Action<IAudioEndpointVolume> action) {
            IMMDeviceEnumerator enumerator = null;
            IMMDevice speakers = null;
            object volObj = null;
            try {
                enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
                int hr = enumerator.GetDefaultAudioEndpoint(0, 1, out speakers);
                if (hr != 0 || speakers == null) {
                    throw new InvalidOperationException("No active render audio endpoint (HRESULT=" + hr + ").");
                }
                Guid iid = typeof(IAudioEndpointVolume).GUID;
                int hrAct = speakers.Activate(ref iid, 23, IntPtr.Zero, out volObj);
                if (hrAct != 0 || volObj == null) {
                    throw new InvalidOperationException("Failed to activate IAudioEndpointVolume (HRESULT=" + hrAct + ").");
                }
                action((IAudioEndpointVolume)volObj);
            } finally {
                ReleaseCom(volObj);
                ReleaseCom(speakers);
                ReleaseCom(enumerator);
            }
        }

        public static int GetVolumePercent() {
            int pct = 0;
            WithDefaultRenderVolume(delegate(IAudioEndpointVolume vol) {
                float level;
                vol.GetMasterVolumeLevelScalar(out level);
                pct = (int)Math.Round(level * 100.0f);
            });
            return pct;
        }

        public static bool GetMute() {
            bool mute = false;
            WithDefaultRenderVolume(delegate(IAudioEndpointVolume vol) {
                vol.GetMute(out mute);
            });
            return mute;
        }

        public static void SetVolumePercent(int pct) {
            if (pct < 0) pct = 0;
            if (pct > 100) pct = 100;
            WithDefaultRenderVolume(delegate(IAudioEndpointVolume vol) {
                vol.SetMasterVolumeLevelScalar(pct / 100.0f, Guid.Empty);
            });
        }

        public static void SetMute(bool mute) {
            WithDefaultRenderVolume(delegate(IAudioEndpointVolume vol) {
                vol.SetMute(mute, Guid.Empty);
            });
        }
    }
}
"@

$audioReady = $false
try {
    if (-not ([System.Management.Automation.PSTypeName]'TegAudio.VolumeController').Type) {
        Add-Type -TypeDefinition $coreAudioCode -Language CSharp -ErrorAction Stop
    }
    $audioReady = $true
} catch {
    Write-TegLog "Advertencia cargando TegAudio COM API: $($_.Exception.Message)" 'WARN'
}

# Cargar motor nativo GDI+ DPI-Aware y control de raton/teclado (user32.dll) para Visor en Vivo dentro de SM TEG
$screenCode = @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace TegScreen {
    public class CaptureResult {
        public string ImageBase64;
        public int OrigWidth;
        public int OrigHeight;
        public int SentWidth;
        public int SentHeight;
        public int ByteSize;
        public int MonitorCount;
        public int ActiveMonitorIndex;
        public string MonitorsJson;
    }

    public static class ScreenCapturer {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private static bool _dpiInit = false;

        public static void EnsureDpiAware() {
            if (!_dpiInit) {
                bool ok = false;
                try { ok = SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
                if (!ok) {
                    try { SetProcessDpiAwareness(2); ok = true; } catch {}
                }
                if (!ok) {
                    try { SetProcessDPIAware(); } catch {}
                }
                _dpiInit = true;
            }
        }

        public static Screen[] GetOrderedScreens() {
            EnsureDpiAware();
            Screen[] all = Screen.AllScreens;
            if (all == null || all.Length == 0) {
                return new Screen[] { Screen.PrimaryScreen };
            }
            System.Collections.Generic.List<Screen> list = new System.Collections.Generic.List<Screen>(all);
            list.Sort(delegate(Screen a, Screen b) {
                if (a.Primary != b.Primary) return a.Primary ? -1 : 1;
                if (a.Bounds.Left != b.Bounds.Left) return a.Bounds.Left.CompareTo(b.Bounds.Left);
                return a.Bounds.Top.CompareTo(b.Bounds.Top);
            });
            return list.ToArray();
        }

        public static Rectangle GetTargetBounds(int monitorIndex, out int resolvedIndex) {
            Screen[] screens = GetOrderedScreens();
            if (screens.Length <= 1) {
                resolvedIndex = 0;
                return screens[0].Bounds;
            }
            if (monitorIndex < 0) {
                resolvedIndex = -1;
                int minX = int.MaxValue;
                int minY = int.MaxValue;
                int maxX = int.MinValue;
                int maxY = int.MinValue;
                for (int i = 0; i < screens.Length; i++) {
                    Rectangle sb = screens[i].Bounds;
                    if (sb.Left < minX) minX = sb.Left;
                    if (sb.Top < minY) minY = sb.Top;
                    if (sb.Right > maxX) maxX = sb.Right;
                    if (sb.Bottom > maxY) maxY = sb.Bottom;
                }
                return new Rectangle(minX, minY, Math.Max(1, maxX - minX), Math.Max(1, maxY - minY));
            }
            if (monitorIndex >= screens.Length) monitorIndex = screens.Length - 1;
            resolvedIndex = monitorIndex;
            return screens[monitorIndex].Bounds;
        }

        private static string BuildMonitorsJson(Screen[] screens) {
            System.Text.StringBuilder sb = new System.Text.StringBuilder();
            char q = (char)34;
            sb.Append("[");
            for (int i = 0; i < screens.Length; i++) {
                if (i > 0) sb.Append(",");
                Rectangle b = screens[i].Bounds;
                sb.Append("{").Append(q).Append("index").Append(q).Append(":").Append(i)
                  .Append(",").Append(q).Append("width").Append(q).Append(":").Append(b.Width)
                  .Append(",").Append(q).Append("height").Append(q).Append(":").Append(b.Height)
                  .Append(",").Append(q).Append("primary").Append(q).Append(":").Append(screens[i].Primary ? "true" : "false")
                  .Append("}");
            }
            sb.Append("]");
            return sb.ToString();
        }

        private static ImageCodecInfo GetJpegCodec() {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            for (int i = 0; i < codecs.Length; i++) {
                if (codecs[i].MimeType == "image/jpeg") return codecs[i];
            }
            return null;
        }

        public static CaptureResult CaptureJpegBase64(int maxWidth, long quality, int monitorIndex) {
            EnsureDpiAware();
            if (maxWidth < 640) maxWidth = 640;
            if (maxWidth > 1920) maxWidth = 1920;
            if (quality < 25) quality = 25;
            if (quality > 85) quality = 85;

            Screen[] screens = GetOrderedScreens();
            int resolvedIdx = 0;
            Rectangle bounds = GetTargetBounds(monitorIndex, out resolvedIdx);
            int origW = bounds.Width;
            int origH = bounds.Height;
            int targetW = origW;
            int targetH = origH;

            if (origW > maxWidth) {
                double ratio = (double)maxWidth / (double)origW;
                targetW = maxWidth;
                targetH = Math.Max(1, (int)Math.Round(origH * ratio));
            }

            using (Bitmap rawBmp = new Bitmap(origW, origH, PixelFormat.Format24bppRgb)) {
                using (Graphics g = Graphics.FromImage(rawBmp)) {
                    g.Clear(Color.FromArgb(15, 23, 42));
                    bool capturedDesktop = false;
                    try {
                        if (resolvedIdx < 0 && screens.Length > 1) {
                            for (int i = 0; i < screens.Length; i++) {
                                Rectangle sb = screens[i].Bounds;
                                g.CopyFromScreen(sb.Left, sb.Top, sb.Left - bounds.Left, sb.Top - bounds.Top, sb.Size, CopyPixelOperation.SourceCopy);
                            }
                            capturedDesktop = true;
                        } else {
                            g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, new Size(origW, origH), CopyPixelOperation.SourceCopy);
                            capturedDesktop = true;
                        }
                    } catch {
                        g.Clear(Color.FromArgb(15, 23, 42));
                        using (Font f1 = new Font("Segoe UI", 26f, FontStyle.Bold))
                        using (Font f2 = new Font("Segoe UI", 16f, FontStyle.Regular))
                        using (Brush b1 = new SolidBrush(Color.White))
                        using (Brush b2 = new SolidBrush(Color.FromArgb(148, 163, 184))) {
                            g.DrawString("Windows Lock Screen / Escritorio Seguro", f1, b1, new PointF(60f, 120f));
                            g.DrawString("Usa el boton Action1 (60 FPS) arriba para desbloquear sesion Windows.", f2, b2, new PointF(60f, 180f));
                        }
                    }
                    if (capturedDesktop) {
                        try {
                            Point cur = Cursor.Position;
                            int cx = cur.X - bounds.Left;
                            int cy = cur.Y - bounds.Top;
                            if (cx >= 0 && cy >= 0 && cx < origW && cy < origH) {
                                using (Pen outerPen = new Pen(Color.White, 3f))
                                using (Pen innerPen = new Pen(Color.FromArgb(239, 68, 68), 2f)) {
                                    g.SmoothingMode = SmoothingMode.AntiAlias;
                                    g.DrawEllipse(outerPen, cx - 8, cy - 8, 16, 16);
                                    g.DrawEllipse(innerPen, cx - 6, cy - 6, 12, 12);
                                }
                            }
                        } catch {}
                    }
                }

                Bitmap finalBmp = rawBmp;
                Bitmap resizedBmp = null;
                try {
                    if (targetW != origW || targetH != origH) {
                        resizedBmp = new Bitmap(targetW, targetH, PixelFormat.Format24bppRgb);
                        using (Graphics rg = Graphics.FromImage(resizedBmp)) {
                            rg.InterpolationMode = InterpolationMode.Bilinear;
                            rg.CompositingQuality = CompositingQuality.HighSpeed;
                            rg.DrawImage(rawBmp, 0, 0, targetW, targetH);
                        }
                        finalBmp = resizedBmp;
                    }

                    using (MemoryStream ms = new MemoryStream()) {
                        ImageCodecInfo codec = GetJpegCodec();
                        if (codec != null) {
                            using (EncoderParameters ep = new EncoderParameters(1)) {
                                ep.Param[0] = new EncoderParameter(Encoder.Quality, quality);
                                finalBmp.Save(ms, codec, ep);
                            }
                        } else {
                            finalBmp.Save(ms, ImageFormat.Jpeg);
                        }
                        byte[] bytes = ms.ToArray();
                        CaptureResult res = new CaptureResult();
                        res.ImageBase64 = Convert.ToBase64String(bytes);
                        res.OrigWidth = origW;
                        res.OrigHeight = origH;
                        res.SentWidth = targetW;
                        res.SentHeight = targetH;
                        res.ByteSize = bytes.Length;
                        res.MonitorCount = screens.Length;
                        res.ActiveMonitorIndex = resolvedIdx;
                        res.MonitorsJson = BuildMonitorsJson(screens);
                        return res;
                    }
                } finally {
                    if (resizedBmp != null) resizedBmp.Dispose();
                }
            }
        }
    }

    public static class InputController {
        [DllImport("user32.dll")]
        private static extern bool SetCursorPos(int X, int Y);

        [DllImport("user32.dll")]
        private static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);

        [DllImport("user32.dll")]
        private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

        private const uint MOUSEEVENTF_LEFTDOWN  = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP    = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP   = 0x0010;
        private const uint MOUSEEVENTF_WHEEL     = 0x0800;
        private const uint KEYEVENTF_KEYUP       = 0x0002;
        private const byte VK_LWIN               = 0x5B;
        private const byte VK_D                  = 0x44;

        private static Point ToScreenPoint(double xPct, double yPct, int monitorIndex) {
            int resolvedIdx = 0;
            Rectangle b = ScreenCapturer.GetTargetBounds(monitorIndex, out resolvedIdx);
            if (xPct < 0.0) xPct = 0.0;
            if (xPct > 1.0) xPct = 1.0;
            if (yPct < 0.0) yPct = 0.0;
            if (yPct > 1.0) yPct = 1.0;
            int px = b.Left + (int)Math.Round(xPct * (b.Width - 1));
            int py = b.Top + (int)Math.Round(yPct * (b.Height - 1));
            return new Point(px, py);
        }

        public static void Click(double xPct, double yPct, string button, bool doubleClick, int monitorIndex) {
            Point p = ToScreenPoint(xPct, yPct, monitorIndex);
            SetCursorPos(p.X, p.Y);
            Thread.Sleep(25);
            if (button == "right") {
                mouse_event(MOUSEEVENTF_RIGHTDOWN, 0, 0, 0, UIntPtr.Zero);
                Thread.Sleep(25);
                mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
            } else {
                mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                Thread.Sleep(25);
                mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                if (doubleClick) {
                    Thread.Sleep(60);
                    mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
                    Thread.Sleep(25);
                    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
                }
            }
        }

        public static void Scroll(double xPct, double yPct, int delta, int monitorIndex) {
            Point p = ToScreenPoint(xPct, yPct, monitorIndex);
            SetCursorPos(p.X, p.Y);
            Thread.Sleep(15);
            mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta, UIntPtr.Zero);
        }

        public static void SendPlainText(string text) {
            if (string.IsNullOrEmpty(text)) return;
            System.Text.StringBuilder sb = new System.Text.StringBuilder();
            for (int i = 0; i < text.Length; i++) {
                char c = text[i];
                if (c == '+' || c == '^' || c == '%' || c == '~' || c == '(' || c == ')' || c == '{' || c == '}' || c == '[' || c == ']') {
                    sb.Append('{').Append(c).Append('}');
                } else {
                    sb.Append(c);
                }
            }
            SendKeys.SendWait(sb.ToString());
        }

        public static void SendHotkey(string key) {
            if (string.IsNullOrEmpty(key)) return;
            string k = key.Trim().ToLowerInvariant();
            if (k == "win_d") {
                keybd_event(VK_LWIN, 0, 0, UIntPtr.Zero);
                keybd_event(VK_D, 0, 0, UIntPtr.Zero);
                Thread.Sleep(35);
                keybd_event(VK_D, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                keybd_event(VK_LWIN, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
                return;
            }
            string mapped = null;
            if (k == "enter") mapped = "{ENTER}";
            else if (k == "backspace") mapped = "{BACKSPACE}";
            else if (k == "tab") mapped = "{TAB}";
            else if (k == "escape") mapped = "{ESC}";
            else if (k == "f5") mapped = "{F5}";
            else if (k == "f11") mapped = "{F11}";
            else if (k == "ctrl_r") mapped = "^r";
            else if (k == "ctrl_shift_r") mapped = "^+r";
            else if (k == "ctrl_l") mapped = "^l";
            else if (k == "ctrl_a") mapped = "^a";
            else if (k == "ctrl_c") mapped = "^c";
            else if (k == "ctrl_v") mapped = "^v";
            else if (k == "alt_f4") mapped = "%{F4}";
            else if (k == "alt_tab") mapped = "%{TAB}";
            else if (k == "up") mapped = "{UP}";
            else if (k == "down") mapped = "{DOWN}";
            else if (k == "left") mapped = "{LEFT}";
            else if (k == "right") mapped = "{RIGHT}";
            else if (k == "space") mapped = " ";
            if (mapped != null) {
                SendKeys.SendWait(mapped);
            }
        }
    }
}
"@

$screenReady = $false
try {
    if (-not ([System.Management.Automation.PSTypeName]'TegScreen.ScreenCapturer').Type) {
        Add-Type -TypeDefinition $screenCode -Language CSharp -ReferencedAssemblies @('System.Drawing', 'System.Windows.Forms') -ErrorAction Stop
    }
    $screenReady = $true
} catch {
    Write-TegLog "Advertencia cargando TegScreen GDI+/Input API: $($_.Exception.Message)" 'WARN'
}

if (-not (Test-Path $ConfigPath)) {
    Write-TegLog "Archivo config.json no encontrado en $ConfigPath. Deteniendo." 'ERROR'
    exit 1
}

function Load-AgentConfig {
    return (Get-Content -Path $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Save-AgentConfig {
    param($Cfg)
    $json = $Cfg | ConvertTo-Json -Depth 10
    Set-Content -Path $ConfigPath -Value $json -Encoding UTF8
}

$Config = Load-AgentConfig
$Headers = @{
    'Authorization' = "Bearer $($Config.agentToken)"
    'Content-Type'  = 'application/json'
    'User-Agent'    = "TEG-Store-Agent/$AgentVersion"
}

$script:LastAutoHealAt = $null
$script:LastAutoHealAction = $null
$script:HardeningApplied = $false

function Get-BrowserExecutable {
    $candidates = @(
        "$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe",
        "\${env:ProgramFiles(x86)}\\Google\\Chrome\\Application\\chrome.exe",
        "$env:LocalAppData\\Google\\Chrome\\Application\\chrome.exe",
        "$env:ProgramFiles\\Microsoft\\Edge\\Application\\msedge.exe",
        "\${env:ProgramFiles(x86)}\\Microsoft\\Edge\\Application\\msedge.exe"
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) {
            $name = if ($p -match 'chrome\\.exe$') { 'chrome' } else { 'msedge' }
            return @{ Path = $p; Name = $name }
        }
    }
    return $null
}

function Apply-WindowsHardening {
    param([string]$BaseUrl)
    $actions = New-Object System.Collections.Generic.List[string]
    try {
        # 1. Evitar suspension, hibernacion y apagado de pantalla en corriente alterna
        & powercfg /change monitor-timeout-ac 0 | Out-Null
        & powercfg /change standby-timeout-ac 0 | Out-Null
        & powercfg /change hibernate-timeout-ac 0 | Out-Null
        & powercfg /change disk-timeout-ac 0 | Out-Null
        & powercfg /h off 2>$null | Out-Null
        # Desactivar suspension selectiva USB (evita desconexion de bocinas USB)
        & powercfg /setacvalueindex SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 0 2>$null | Out-Null
        & powercfg /setactive SCHEME_CURRENT 2>$null | Out-Null
        $actions.Add('Politica de energia 24/7 aplicada (sin suspension/hibernacion/USB sleep)')
    } catch {
        $actions.Add("Aviso energia: $($_.Exception.Message)")
    }

    try {
        # 2. Politicas Chrome y Edge: permitir Autoplay de audio en Tacos Gavilan (bocina siempre lista)
        $uri = [System.Uri]$BaseUrl
        $originPattern = "$($uri.Scheme)://$($uri.Host)"
        $policyPaths = @(
            'HKLM:\\SOFTWARE\\Policies\\Google\\Chrome',
            'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Edge'
        )
        foreach ($regRoot in $policyPaths) {
            if (-not (Test-Path $regRoot)) { New-Item -Path $regRoot -Force | Out-Null }
            Set-ItemProperty -Path $regRoot -Name 'AutoplayAllowed' -Value 1 -Type DWord -Force
            Set-ItemProperty -Path $regRoot -Name 'HighEfficiencyModeEnabled' -Value 0 -Type DWord -Force -ErrorAction SilentlyContinue
            $allowList = Join-Path $regRoot 'AutoplayAllowlist'
            if (-not (Test-Path $allowList)) { New-Item -Path $allowList -Force | Out-Null }
            Set-ItemProperty -Path $allowList -Name '1' -Value 'https://tacosgavilan.vercel.app' -Type String -Force
            Set-ItemProperty -Path $allowList -Name '2' -Value 'https://tacosgavilan.com' -Type String -Force
            Set-ItemProperty -Path $allowList -Name '3' -Value 'https://www.tacosgavilan.com' -Type String -Force
            Set-ItemProperty -Path $allowList -Name '4' -Value $originPattern -Type String -Force
        }
        $actions.Add('AutoplayAllowlist de Chrome/Edge configurado para Tacos Gavilan')
    } catch {
        $actions.Add("Aviso registro Chrome/Edge: $($_.Exception.Message)")
    }

    $script:HardeningApplied = $true
    return ($actions -join '; ')
}

function Launch-StoreBrowser {
    param([string]$Url, [bool]$Fullscreen = $false)
    $browser = Get-BrowserExecutable
    if (-not $browser) {
        throw 'No se encontro Google Chrome ni Microsoft Edge instalado.'
    }
    $argsList = @(
        '--autoplay-policy=no-user-gesture-required',
        '--no-first-run',
        '--disable-session-crashed-bubble',
        '--disable-infobars'
    )
    if ($Fullscreen) {
        $argsList += '--start-fullscreen'
    }
    $argsList += $Url
    Start-Process -FilePath $browser.Path -ArgumentList $argsList
    return "Navegador $($browser.Name) abierto hacia $Url"
}

$script:HardwareInfo = $null
function Get-CachedHardwareInfo {
    if ($null -ne $script:HardwareInfo) { return $script:HardwareInfo }
    $brand = $null
    $model = $null
    $serial = $null
    $cpuName = $null
    $mac = $null
    $placeholderPattern = '^(to be filled.*|default string.*|system product.*|system version.*|system manufacturer.*|system serial.*|chassis serial.*|type1productconfigid|not specified|not applicable|none|n/a|o\.e\.m\..*|0+|123456789)$'

    try {
        $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
        if ($cs) {
            $b = ([string]$cs.Manufacturer).Trim()
            if ($b -and ($b -notmatch $placeholderPattern)) { $brand = $b }
            $m = ([string]$cs.Model).Trim()
            if ($m -and ($m -notmatch $placeholderPattern)) { $model = $m }
        }
    } catch {}

    try {
        $csp = Get-CimInstance Win32_ComputerSystemProduct -ErrorAction SilentlyContinue
        if ($csp) {
            $ver = ([string]$csp.Version).Trim()
            $isTrivialVer = ($ver -match '^(rev\s*|v)?\d+(\.\d+)*$') -or ($ver.Length -lt 3)
            if ($ver -and (-not $isTrivialVer) -and ($ver -notmatch $placeholderPattern)) {
                if ($model -and ($model -ne $ver) -and ($ver -notlike "*$model*") -and ($model -notlike "*$ver*")) {
                    $model = "$ver ($model)"
                } elseif (-not $model) {
                    $model = $ver
                }
            }
            if (-not $serial) {
                $idn = ([string]$csp.IdentifyingNumber).Trim()
                if ($idn -and ($idn -notmatch $placeholderPattern)) { $serial = $idn }
            }
        }
    } catch {}

    try {
        $bios = Get-CimInstance Win32_BIOS -ErrorAction SilentlyContinue
        if ($bios) {
            $sn = ([string]$bios.SerialNumber).Trim()
            if ($sn -and ($sn -notmatch $placeholderPattern)) { $serial = $sn }
        }
    } catch {}

    try {
        $proc = Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($proc -and $proc.Name) { $cpuName = ([string]$proc.Name).Trim() }
    } catch {}

    try {
        $nic = Get-CimInstance Win32_NetworkAdapterConfiguration -ErrorAction SilentlyContinue |
            Where-Object { $_.IPEnabled -and $_.MACAddress } |
            Sort-Object { -not [bool]$_.DefaultIPGateway } |
            Select-Object -First 1
        if ($nic) { $mac = ([string]$nic.MACAddress).Trim() }
    } catch {}

    $script:HardwareInfo = @{
        hardwareBrand = $brand
        hardwareModel = $model
        serialNumber  = $serial
        cpuModel      = $cpuName
        macAddress    = $mac
    }
    return $script:HardwareInfo
}

function Get-SystemTelemetry {
    $hw = Get-CachedHardwareInfo
    $cpuPct = $null
    $ramUsedPct = $null
    $ramTotalGb = $null
    $diskFreeGb = $null
    $diskTotalGb = $null
    $uptimeSec = $null
    $osVersion = $null
    $localIp = $null
    $volPct = $null
    $isMuted = $null
    $audioDevice = $null
    $browserRunning = $false
    $browserName = $null
    $activeTitle = $null

    try {
        $cpu = (Get-CimInstance Win32_Processor -ErrorAction SilentlyContinue | Measure-Object -Property LoadPercentage -Average).Average
        if ($null -ne $cpu) { $cpuPct = [math]::Round([double]$cpu, 1) }
    } catch {}

    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
        if ($os) {
            $osVersion = "$($os.Caption) ($($os.Version))"
            $totalKb = [double]$os.TotalVisibleMemorySize
            $freeKb  = [double]$os.FreePhysicalMemory
            if ($totalKb -gt 0) {
                $ramTotalGb = [math]::Round($totalKb / 1048576, 1)
                $ramUsedPct = [math]::Round((($totalKb - $freeKb) / $totalKb) * 100, 1)
            }
            $uptimeSec = [int][math]::Floor(((Get-Date) - $os.LastBootUpTime).TotalSeconds)
        }
    } catch {}

    try {
        $disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'" -ErrorAction SilentlyContinue
        if ($disk -and $disk.Size -gt 0) {
            $diskFreeGb  = [math]::Round([double]$disk.FreeSpace / 1GB, 1)
            $diskTotalGb = [math]::Round([double]$disk.Size / 1GB, 1)
        }
    } catch {}

    try {
        $ipObj = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
            Select-Object -First 1
        if ($ipObj) { $localIp = $ipObj.IPAddress }
    } catch {}

    if ($audioReady) {
        try {
            $volPct  = [TegAudio.VolumeController]::GetVolumePercent()
            $isMuted = [TegAudio.VolumeController]::GetMute()
        } catch {}
    }

    try {
        $sound = Get-CimInstance Win32_SoundDevice -ErrorAction SilentlyContinue |
            Where-Object { $_.Status -eq 'OK' } | Select-Object -First 1
        if ($sound) { $audioDevice = $sound.Name }
    } catch {}

    try {
        $procs = Get-Process -Name 'chrome', 'msedge' -ErrorAction SilentlyContinue
        if ($procs) {
            $browserRunning = $true
            $withTitle = $procs | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -First 1
            if ($withTitle) {
                $browserName = $withTitle.ProcessName
                $activeTitle = $withTitle.MainWindowTitle
            } else {
                $browserName = ($procs | Select-Object -First 1).ProcessName
            }
        }
    } catch {}

    $dtShadowInfo = $null
    try {
        $shadowStatusPath = 'C:\\ProgramData\\TEG-RemoteAgent\\dt-shadow\\status.json'
        if (Test-Path -LiteralPath $shadowStatusPath) {
            $fs = $null
            $sr = $null
            $rawShadow = $null
            try {
                $shareMode = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
                $fs = New-Object System.IO.FileStream($shadowStatusPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $shareMode)
                if ($fs.Length -gt 0 -and $fs.Length -le 32768) {
                    $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
                    $rawShadow = $sr.ReadToEnd()
                }
            } finally {
                if ($null -ne $sr) { try { $sr.Dispose() } catch {} }
                elseif ($null -ne $fs) { try { $fs.Dispose() } catch {} }
            }
            if (-not [string]::IsNullOrWhiteSpace($rawShadow)) {
                $stObj = $rawShadow | ConvertFrom-Json
                if ($stObj) {
                    $ageSec = $null
                    try {
                        $lwUtc = (Get-Item -LiteralPath $shadowStatusPath -ErrorAction Stop).LastWriteTimeUtc
                        $ageSec = [int][math]::Max(0, [math]::Round(((Get-Date).ToUniversalTime() - $lwUtc).TotalSeconds))
                    } catch {}
                    $dtShadowInfo = @{
                        running   = [bool]$stObj.running
                        peakL     = $stObj.peakL
                        peakR     = $stObj.peakR
                        rmsL      = $stObj.rmsL
                        rmsR      = $stObj.rmsR
                        updatedAt = $stObj.updatedAt
                        ageSec    = $ageSec
                    }
                }
            }
        }
    } catch {}

    $telOut = @{
        hostname           = $env:COMPUTERNAME
        osVersion          = $osVersion
        localIp            = $localIp
        hardwareBrand      = $hw.hardwareBrand
        hardwareModel      = $hw.hardwareModel
        serialNumber       = $hw.serialNumber
        cpuModel           = $hw.cpuModel
        macAddress         = $hw.macAddress
        cpuPct             = $cpuPct
        ramUsedPct         = $ramUsedPct
        ramTotalGb         = $ramTotalGb
        diskFreeGb         = $diskFreeGb
        diskTotalGb        = $diskTotalGb
        uptimeSec          = $uptimeSec
        volumePct          = $volPct
        isMuted            = $isMuted
        audioDevice        = $audioDevice
        browserRunning     = $browserRunning
        browserName        = $browserName
        activeWindowTitle  = $activeTitle
        hardeningApplied   = $script:HardeningApplied
        lastAutoHealAt     = $script:LastAutoHealAt
        lastAutoHealAction = $script:LastAutoHealAction
    }
    if ($null -ne $dtShadowInfo) {
        $telOut['dtShadow'] = $dtShadowInfo
    }
    return $telOut
}

function Invoke-WatchdogCheck {
    param($Cfg)
    $wd = $Cfg.watchdog
    if (-not $wd -or -not $wd.watchdogEnabled) { return }

    if ($audioReady) {
        try {
            $curMute = [TegAudio.VolumeController]::GetMute()
            $curVol  = [TegAudio.VolumeController]::GetVolumePercent()
            if ($wd.forceUnmute -and $curMute) {
                [TegAudio.VolumeController]::SetMute($false)
                $script:LastAutoHealAt = (Get-Date).ToUniversalTime().ToString('o')
                $script:LastAutoHealAction = 'Auto-desmuteo de Windows por Watchdog'
                Write-TegLog $script:LastAutoHealAction 'WARN'
            }
            $minVol = [int]$wd.minVolumePct
            if ($minVol -gt 0 -and $curVol -lt $minVol) {
                [TegAudio.VolumeController]::SetVolumePercent($minVol)
                $script:LastAutoHealAt = (Get-Date).ToUniversalTime().ToString('o')
                $script:LastAutoHealAction = "Volumen restaurado automaticamente de $curVol% a $minVol%"
                Write-TegLog $script:LastAutoHealAction 'WARN'
            }
        } catch {}
    }

    if ($wd.autoLaunchBrowser) {
        try {
            $hasBrowser = Get-Process -Name 'chrome', 'msedge' -ErrorAction SilentlyContinue | Select-Object -First 1
            if (-not $hasBrowser) {
                $targetPath = if ($wd.targetPath) { $wd.targetPath } else { '/order-ready-board' }
                $fullUrl = "$($Cfg.baseUrl.TrimEnd('/'))$targetPath"
                Launch-StoreBrowser -Url $fullUrl -Fullscreen ([bool]$wd.kioskFullscreen) | Out-Null
                $script:LastAutoHealAt = (Get-Date).ToUniversalTime().ToString('o')
                $script:LastAutoHealAction = "Navegador reabierto automaticamente hacia $targetPath"
                Write-TegLog $script:LastAutoHealAction 'WARN'
            }
        } catch {
            Write-TegLog "Error Watchdog reabriendo navegador: $($_.Exception.Message)" 'ERROR'
        }
    }
}

function Send-CommandAck {
    param(
        [string]$CommandId,
        [string]$Status,
        [int]$ExitCode = 0,
        [string]$Output = '',
        [string]$ErrorMessage = $null
    )
    try {
        $ackBody = @{
            commandId    = $CommandId
            status       = $Status
            exitCode     = $ExitCode
            output       = $Output
            errorMessage = $ErrorMessage
            telemetry    = (Get-SystemTelemetry)
        } | ConvertTo-Json -Depth 8 -Compress
        Invoke-RestMethod -Uri "$($Config.baseUrl.TrimEnd('/'))/api/remote-control/agent/ack" -Method Post -Headers $Headers -Body ([System.Text.Encoding]::UTF8.GetBytes($ackBody)) -TimeoutSec 20 | Out-Null
    } catch {
        Write-TegLog "Fallo enviando ACK para comando $($CommandId) - $($_.Exception.Message)" 'ERROR'
    }
}

function Invoke-RemoteCommand {
    param($Cmd)
    $cmdId   = $Cmd.id
    $cmdType = $Cmd.command_type
    $payload = $Cmd.payload
    Write-TegLog "Ejecutando comando remoto [$cmdType] ($cmdId)" 'INFO'

    try {
        switch ($cmdType) {
            'set_volume' {
                if (-not $audioReady) { throw 'API de audio CoreAudio no disponible en esta sesion.' }
                $vol = [int]$payload.volumePct
                if ($vol -lt 0) { $vol = 0 }
                if ($vol -gt 100) { $vol = 100 }
                [TegAudio.VolumeController]::SetMute($false)
                [TegAudio.VolumeController]::SetVolumePercent($vol)
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output "Volumen maestro de Windows fijado en $vol% (Mute desactivado)."
            }
            'unmute_audio' {
                if (-not $audioReady) { throw 'API de audio CoreAudio no disponible en esta sesion.' }
                [TegAudio.VolumeController]::SetMute($false)
                $vol = [TegAudio.VolumeController]::GetVolumePercent()
                if ($vol -lt 50) {
                    [TegAudio.VolumeController]::SetVolumePercent(85)
                    $vol = 85
                }
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output "Audio de Windows desmuteado (volumen actual: $vol%)."
            }
            'test_audio' {
                if ($audioReady) {
                    [TegAudio.VolumeController]::SetMute($false)
                }
                [System.Media.SystemSounds]::Exclamation.Play()
                [console]::Beep(880, 220)
                Start-Sleep -Milliseconds 120
                [console]::Beep(1174, 280)
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output 'Tono de prueba reproducido por la salida de audio predeterminada de Windows.'
            }
            'reopen_board' {
                $targetPath = if ($payload.targetPath) { [string]$payload.targetPath } elseif ($Config.watchdog.targetPath) { [string]$Config.watchdog.targetPath } else { '/order-ready-board' }
                $url = if ($targetPath -match '^https?://') { $targetPath } else { "$($Config.baseUrl.TrimEnd('/'))$targetPath" }
                $fs = if ($null -ne $payload.fullscreen) { [bool]$payload.fullscreen } else { [bool]$Config.watchdog.kioskFullscreen }
                $msg = Launch-StoreBrowser -Url $url -Fullscreen $fs
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output $msg
            }
            'open_url' {
                $url = [string]$payload.url
                if (-not ($url -match '^https?://')) {
                    if ($url.StartsWith('/')) { $url = "$($Config.baseUrl.TrimEnd('/'))$url" }
                    else { throw 'URL invalida: debe iniciar con https:// o /' }
                }
                $fs = [bool]$payload.fullscreen
                $msg = Launch-StoreBrowser -Url $url -Fullscreen $fs
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output $msg
            }
            'restart_browser' {
                Get-Process -Name 'chrome', 'msedge' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
                Start-Sleep -Seconds 2
                $targetPath = if ($payload.targetPath) { [string]$payload.targetPath } elseif ($Config.watchdog.targetPath) { [string]$Config.watchdog.targetPath } else { '/order-ready-board' }
                $url = "$($Config.baseUrl.TrimEnd('/'))$targetPath"
                $fs = if ($null -ne $payload.fullscreen) { [bool]$payload.fullscreen } else { [bool]$Config.watchdog.kioskFullscreen }
                $msg = Launch-StoreBrowser -Url $url -Fullscreen $fs
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output "Navegador reiniciado. $msg"
            }
            'clear_browser_cache' {
                Get-Process -Name 'chrome', 'msedge' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
                Start-Sleep -Seconds 2
                $cacheDirs = @(
                    "$env:LocalAppData\\Google\\Chrome\\User Data\\Default\\Cache",
                    "$env:LocalAppData\\Google\\Chrome\\User Data\\Default\\Code Cache",
                    "$env:LocalAppData\\Microsoft\\Edge\\User Data\\Default\\Cache",
                    "$env:LocalAppData\\Microsoft\\Edge\\User Data\\Default\\Code Cache"
                )
                $cleaned = 0
                foreach ($dir in $cacheDirs) {
                    if (Test-Path $dir) {
                        Remove-Item -Path "$dir\\*" -Recurse -Force -ErrorAction SilentlyContinue
                        $cleaned++
                    }
                }
                $targetPath = if ($Config.watchdog.targetPath) { [string]$Config.watchdog.targetPath } else { '/order-ready-board' }
                $url = "$($Config.baseUrl.TrimEnd('/'))$targetPath"
                $msg = Launch-StoreBrowser -Url $url -Fullscreen ([bool]$Config.watchdog.kioskFullscreen)
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output "Cache limpiada ($cleaned carpetas preservando sesion) y navegador reabierto. $msg"
            }
            'apply_hardening' {
                $res = Apply-WindowsHardening -BaseUrl $Config.baseUrl
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output $res
            }
            'sync_watchdog_config' {
                if ($payload.watchdog) {
                    $Config.watchdog = $payload.watchdog
                    Save-AgentConfig -Cfg $Config
                }
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output 'Configuracion de Watchdog sincronizada localmente.'
            }
            'collect_diagnostics' {
                $t = Get-SystemTelemetry
                $out = $t | ConvertTo-Json -Depth 6
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output $out
            }
            'reboot_pc' {
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output 'Reinicio de Windows programado en 5 segundos.'
                Start-Sleep -Seconds 2
                & shutdown.exe /r /t 5 /f /c "Reinicio remoto solicitado desde SM TEG Tacos Gavilan"
            }
            'run_powershell' {
                $psCode = [string]$payload.script
                if ([string]::IsNullOrWhiteSpace($psCode)) { throw 'Script PowerShell vacio.' }
                $sb = [scriptblock]::Create($psCode)
                $rawOut = & $sb 2>&1 | Out-String
                $exitCode = if ($null -ne $LASTEXITCODE) { [int]$LASTEXITCODE } else { 0 }
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode $exitCode -Output $rawOut.Trim()
            }
            'update_agent' {
                $scriptUrl = "$($Config.baseUrl.TrimEnd('/'))/api/remote-control/agent/script"
                $newSource = Invoke-RestMethod -Uri $scriptUrl -Method Get -Headers $Headers -TimeoutSec 30
                if ([string]::IsNullOrWhiteSpace($newSource) -or ($newSource -notmatch 'TEG Store Remote Agent')) {
                    throw 'Descarga de actualizacion del agente invalida.'
                }
                Set-Content -Path $ScriptPath -Value $newSource -Encoding UTF8
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output 'Agente actualizado exitosamente. Reiniciando servicio local...'
                try { $agentMutex.ReleaseMutex() } catch {}
                try { $agentMutex.Dispose() } catch {}
                Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', $ScriptPath)
                exit 0
            }
            'start_screen_session' {
                if (-not $screenReady) { throw 'API nativa TegScreen (GDI+/Input) no disponible en esta sesion.' }
                $sid = [string]$payload.sessionId
                if ([string]::IsNullOrWhiteSpace($sid)) { throw 'Falta sessionId para visor de pantalla.' }
                $q = if ($payload.quality) { [int]$payload.quality } else { 55 }
                $mw = if ($payload.maxWidth) { [int]$payload.maxWidth } else { 1440 }
                $mi = if ($null -ne $payload.monitorIndex) { [int]$payload.monitorIndex } else { -1 }
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output "Sesion de pantalla en vivo iniciada ($sid)."
                Start-LiveScreenSession -SessionId $sid -InitialQuality $q -InitialMaxWidth $mw -InitialMonitorIndex $mi
            }
            'scan_store_network' {
                $scanSummary = Invoke-StoreNetworkDiscovery
                Send-CommandAck -CommandId $cmdId -Status 'succeeded' -ExitCode 0 -Output $scanSummary
            }
            default {
                Send-CommandAck -CommandId $cmdId -Status 'failed' -ExitCode 1 -ErrorMessage "Tipo de comando no soportado por el agente Windows: $cmdType"
            }
        }
    } catch {
        $errMsg = $_.Exception.Message
        Write-TegLog "Error ejecutando [$cmdType]: $errMsg" 'ERROR'
        Send-CommandAck -CommandId $cmdId -Status 'failed' -ExitCode 1 -ErrorMessage $errMsg
    }
}

function Invoke-ScreenInputEvents {
    param($Events, [int]$MonitorIndex = -1)
    if (-not $screenReady -or -not $Events) { return }
    foreach ($ev in $Events) {
        try {
            $t = [string]$ev.type
            $targetMon = if ($null -ne $ev.monitorIndex) { [int]$ev.monitorIndex } else { $MonitorIndex }
            if ($t -eq 'click') {
                $btn = if ($ev.button -eq 'right') { 'right' } else { 'left' }
                [TegScreen.InputController]::Click([double]$ev.xPct, [double]$ev.yPct, $btn, $false, $targetMon)
            } elseif ($t -eq 'dblclick') {
                [TegScreen.InputController]::Click([double]$ev.xPct, [double]$ev.yPct, 'left', $true, $targetMon)
            } elseif ($t -eq 'scroll') {
                [TegScreen.InputController]::Scroll([double]$ev.xPct, [double]$ev.yPct, [int]$ev.delta, $targetMon)
            } elseif ($t -eq 'type') {
                [TegScreen.InputController]::SendPlainText([string]$ev.text)
            } elseif ($t -eq 'hotkey') {
                [TegScreen.InputController]::SendHotkey([string]$ev.key)
            }
            Start-Sleep -Milliseconds 30
        } catch {
            Write-TegLog "Aviso ejecutando evento pantalla ($($ev.type)): $($_.Exception.Message)" 'WARN'
        }
    }
}

function Start-LiveScreenSession {
    param(
        [string]$SessionId,
        [int]$InitialQuality = 55,
        [int]$InitialMaxWidth = 1440,
        [int]$InitialMonitorIndex = -1
    )
    Write-TegLog "Iniciando transmision de pantalla en vivo ($SessionId, monitor=$InitialMonitorIndex)..." 'INFO'
    $quality = $InitialQuality
    $maxWidth = $InitialMaxWidth
    $monitorIndex = $InitialMonitorIndex
    $consecutiveErrs = 0
    $startedAt = Get-Date
    $frameUrl = "$($Config.baseUrl.TrimEnd('/'))/api/remote-control/agent/screen-frame"

    while (((Get-Date) - $startedAt).TotalMinutes -lt 12) {
        try {
            $effectiveMaxW = if ($monitorIndex -lt 0 -and $maxWidth -ge 1280) { [math]::Max($maxWidth, 1600) } else { $maxWidth }
            $cap = [TegScreen.ScreenCapturer]::CaptureJpegBase64($effectiveMaxW, $quality, $monitorIndex)
            if ($cap.ImageBase64.Length -gt 210000) {
                $fallbackW = if ($monitorIndex -lt 0) { 1440 } else { [math]::Min($maxWidth, 1024) }
                $cap = [TegScreen.ScreenCapturer]::CaptureJpegBase64($fallbackW, 38, $monitorIndex)
            }
            if ($cap.ImageBase64.Length -gt 215000) {
                $cap = [TegScreen.ScreenCapturer]::CaptureJpegBase64(1120, 32, $monitorIndex)
            }
            $monitorsArr = @()
            try {
                if ($cap.MonitorsJson) {
                    $parsedMon = $cap.MonitorsJson | ConvertFrom-Json
                    if ($parsedMon) { $monitorsArr = @($parsedMon) }
                }
            } catch {}

            $bodyObj = @{
                sessionId          = $SessionId
                imageBase64        = $cap.ImageBase64
                origWidth          = $cap.OrigWidth
                origHeight         = $cap.OrigHeight
                sentWidth          = $cap.SentWidth
                sentHeight         = $cap.SentHeight
                byteSize           = $cap.ByteSize
                monitorCount       = $cap.MonitorCount
                activeMonitorIndex = $cap.ActiveMonitorIndex
                monitors           = $monitorsArr
                capturedAt         = (Get-Date).ToUniversalTime().ToString('o')
            } | ConvertTo-Json -Depth 5 -Compress

            $resp = Invoke-RestMethod -Uri $frameUrl -Method Post -Headers $Headers -Body ([System.Text.Encoding]::UTF8.GetBytes($bodyObj)) -TimeoutSec 15
            $consecutiveErrs = 0

            if (-not $resp -or -not $resp.active) {
                Write-TegLog "Sesion de pantalla en vivo cerrada por el servidor ($SessionId)." 'INFO'
                break
            }

            if ($resp.quality) { $quality = [int]$resp.quality }
            if ($resp.maxWidth) { $maxWidth = [int]$resp.maxWidth }
            if ($null -ne $resp.monitorIndex) { $monitorIndex = [int]$resp.monitorIndex }

            $hadInputs = $false
            if ($resp.inputEvents -and $resp.inputEvents.Count -gt 0) {
                $hadInputs = $true
                Invoke-ScreenInputEvents -Events $resp.inputEvents -MonitorIndex $cap.ActiveMonitorIndex
            }

            if ($hadInputs) {
                Start-Sleep -Milliseconds 250
            } else {
                Start-Sleep -Milliseconds 950
            }
        } catch {
            $consecutiveErrs++
            Write-TegLog "Error en sesion pantalla ($consecutiveErrs): $($_.Exception.Message)" 'WARN'
            if ($consecutiveErrs -ge 6) {
                Write-TegLog "Sesion de pantalla terminada tras 6 errores consecutivos." 'WARN'
                break
            }
            Start-Sleep -Milliseconds 1200
        }
    }
    Write-TegLog "Transmision de pantalla finalizada ($SessionId)." 'INFO'
}

function Invoke-StoreNetworkDiscovery {
    Write-TegLog 'Iniciando escaneo automatico de dispositivos TEG en la red local (LAN)...' 'INFO'
    $myIp = $null
    try {
        $ipObj = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object {
            $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown'
        } | Select-Object -First 1
        if ($ipObj) { $myIp = [string]$ipObj.IPAddress }
    } catch {}

    $subnet = $null
    $discovered = New-Object System.Collections.Generic.List[object]

    if ($myIp -and ($myIp -match '^(\\d+\\.\\d+\\.\\d+)\\.\\d+$')) {
        $prefix = $Matches[1]
        $subnet = "$prefix.0/24"

        # 1. Barrido rapido ICMP asincrono sobre .1..254 (~2s) para refrescar tabla ARP
        $pingTasks = New-Object System.Collections.Generic.List[object]
        for ($i = 1; $i -le 254; $i++) {
            $tIp = "$prefix.$i"
            $pObj = $null
            try {
                $pObj = New-Object System.Net.NetworkInformation.Ping
                $pingTasks.Add([PSCustomObject]@{ Ping = $pObj; Task = $pObj.SendPingAsync($tIp, 350) })
            } catch {
                if ($null -ne $pObj) { try { $pObj.Dispose() } catch {} }
            }
        }
        try {
            $allTasks = @($pingTasks | ForEach-Object { $_.Task })
            if ($allTasks.Count -gt 0) {
                [System.Threading.Tasks.Task]::WaitAll($allTasks, 2500) | Out-Null
            }
        } catch {}
        foreach ($pt in $pingTasks) { try { $pt.Ping.Dispose() } catch {} }

        # 2. Descubrimiento UDP SSDP/UPnP (Smart TVs Samsung/LG, impresoras, dispositivos red)
        $ssdpLocations = @{}
        $udp = $null
        try {
            $udp = New-Object System.Net.Sockets.UdpClient
            $udp.Client.ReceiveTimeout = 400
            $ep = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Parse('239.255.255.250'), 1900)
            $crlf = [string][char]13 + [string][char]10
            $dq = [string][char]34
            $msearch = 'M-SEARCH * HTTP/1.1' + $crlf + 'HOST: 239.255.255.250:1900' + $crlf + 'MAN: ' + $dq + 'ssdp:discover' + $dq + $crlf + 'MX: 1' + $crlf + 'ST: ssdp:all' + $crlf + $crlf
            $mbytes = [System.Text.Encoding]::ASCII.GetBytes($msearch)
            $udp.Send($mbytes, $mbytes.Length, $ep) | Out-Null
            $deadline = (Get-Date).AddMilliseconds(1600)
            while ((Get-Date) -lt $deadline) {
                try {
                    $remEp = New-Object System.Net.IPEndPoint([System.Net.IPAddress]::Any, 0)
                    $respBytes = $udp.Receive([ref]$remEp)
                    $respText = [System.Text.Encoding]::ASCII.GetString($respBytes)
                    $srcIp = $remEp.Address.ToString()
                    if (($srcIp -like "$prefix.*") -and (-not $ssdpLocations.ContainsKey($srcIp))) {
                        if ($respText -match '(?im)^LOCATION:\\s*(https?://[^\\r\\n]+)') {
                            $ssdpLocations[$srcIp] = $Matches[1].Trim()
                        }
                    }
                } catch { break }
            }
        } catch {} finally {
            if ($null -ne $udp) { try { $udp.Close() } catch {} }
        }

        # 3. Leer tabla ARP de vecinos activos (Get-NetNeighbor con respaldo arp -a)
        $arpEntries = New-Object System.Collections.Generic.List[object]
        try {
            $neighs = Get-NetNeighbor -AddressFamily IPv4 -ErrorAction Stop | Where-Object {
                $_.IPAddress -like "$prefix.*" -and $_.LinkLayerAddress -and
                $_.LinkLayerAddress -ne '00-00-00-00-00-00' -and $_.LinkLayerAddress -ne 'FF-FF-FF-FF-FF-FF' -and
                $_.State -ne 'Unreachable'
            } | Select-Object -First 60
            foreach ($n in $neighs) {
                $arpEntries.Add([PSCustomObject]@{
                    ip  = [string]$n.IPAddress
                    mac = ([string]$n.LinkLayerAddress -replace '-', ':').ToUpper()
                })
            }
        } catch {
            try {
                $arpRaw = & arp.exe -a 2>$null
                foreach ($line in $arpRaw) {
                    if ($line -match '^\\s*(\\d+\\.\\d+\\.\\d+\\.\\d+)\\s+([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})\\s+') {
                        $aIp = $Matches[1]
                        $aMac = ($Matches[2] -replace '-', ':').ToUpper()
                        if (($aIp -like "$prefix.*") -and ($aMac -ne 'FF:FF:FF:FF:FF:FF') -and ($arpEntries.Count -lt 60)) {
                            $arpEntries.Add([PSCustomObject]@{ ip = $aIp; mac = $aMac })
                        }
                    }
                }
            } catch {}
        }

        # 4. Identificar cada vecino (DNS, puertos clave, Samsung TV :8001, HTTP title, UPnP XML)
        foreach ($entry in $arpEntries) {
            $ip = $entry.ip
            $mac = $entry.mac
            $hName = $null
            try {
                $dt = [System.Net.Dns]::GetHostEntryAsync($ip)
                if ($dt.Wait(220)) { $hName = [string]$dt.Result.HostName }
            } catch {}

            $openPorts = New-Object System.Collections.Generic.List[string]
            foreach ($port in @(8001, 9100, 3389, 5555, 80)) {
                $tcp = $null
                $ar = $null
                try {
                    $tcp = New-Object System.Net.Sockets.TcpClient
                    $ar = $tcp.BeginConnect($ip, $port, $null, $null)
                    if ($ar.AsyncWaitHandle.WaitOne(200, $false) -and $tcp.Connected) {
                        $openPorts.Add([string]$port)
                        $tcp.EndConnect($ar)
                    }
                } catch {} finally {
                    if ($null -ne $ar) { try { $ar.AsyncWaitHandle.Close() } catch {} }
                    if ($null -ne $tcp) { try { $tcp.Close() } catch {} }
                }
            }

            $samsungTv = $null
            if ($openPorts.Contains('8001')) {
                try {
                    $tvRes = Invoke-RestMethod -Uri "http://$($ip):8001/api/v2/" -TimeoutSec 2 -ErrorAction Stop
                    if ($tvRes -and $tvRes.device) {
                        $samsungTv = @{
                            name       = [string]$tvRes.device.name
                            modelName  = [string]$tvRes.device.modelName
                            os         = [string]$tvRes.device.OS
                            resolution = [string]$tvRes.device.resolution
                            powerState = [string]$tvRes.device.PowerState
                            id         = [string]$tvRes.device.id
                        }
                    }
                } catch {}
            }

            $httpTitle = $null
            if ($openPorts.Contains('80') -and (-not $samsungTv)) {
                $webRes = $null
                try {
                    $webRes = Invoke-WebRequest -Uri "http://$($ip)/" -UseBasicParsing -TimeoutSec 2 -MaximumRedirection 2 -ErrorAction Stop
                    if ($webRes -and $webRes.Content -and ($webRes.Content -match '(?is)<title[^>]*>([^<]{2,120})</title>')) {
                        $httpTitle = ([System.Net.WebUtility]::HtmlDecode($Matches[1]) -replace '\\s+', ' ').Trim()
                    }
                } catch {} finally {
                    if ($webRes -and $webRes.BaseResponse) { try { $webRes.BaseResponse.Close() } catch {} }
                }
            }

            $upnpInfo = $null
            if ($ssdpLocations.ContainsKey($ip)) {
                $xmlRes = $null
                try {
                    $xmlRes = Invoke-WebRequest -Uri $ssdpLocations[$ip] -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
                    if ($xmlRes -and $xmlRes.Content) {
                        [xml]$xDoc = $xmlRes.Content
                        $devNode = $xDoc.root.device
                        if ($devNode) {
                            $upnpInfo = @{
                                friendlyName = [string]$devNode.friendlyName
                                manufacturer = [string]$devNode.manufacturer
                                modelName    = [string]$devNode.modelName
                                serialNumber = [string]$devNode.serialNumber
                                deviceType   = [string]$devNode.deviceType
                            }
                        }
                    }
                } catch {} finally {
                    if ($xmlRes -and $xmlRes.BaseResponse) { try { $xmlRes.BaseResponse.Close() } catch {} }
                }
            }

            $discovered.Add(@{
                ip        = $ip
                mac       = $mac
                hostname  = $hName
                ports     = @($openPorts)
                httpTitle = $httpTitle
                samsungTv = $samsungTv
                upnp      = $upnpInfo
            })
        }
    }

    # 5. Perifericos locales conectados directamente a esta PC (impresoras fisicas + bocinas/audio)
    $usbPrinters = New-Object System.Collections.Generic.List[string]
    try {
        $prns = Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue
        foreach ($prn in $prns) {
            $pn = ([string]$prn.Name).Trim()
            if ($pn -and ($pn -notmatch '(?i)(Microsoft Print to PDF|OneNote|Microsoft XPS|Fax|Send To)')) {
                $usbPrinters.Add($pn)
            }
        }
    } catch {}

    $audioDevs = New-Object System.Collections.Generic.List[string]
    try {
        $snds = Get-CimInstance Win32_SoundDevice -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'OK' }
        foreach ($sd in $snds) {
            $sn = ([string]$sd.Name).Trim()
            if ($sn) { $audioDevs.Add($sn) }
        }
    } catch {}

    $scanBody = @{
        subnet           = $subnet
        scannerIp        = $myIp
        devices          = @($discovered)
        localPeripherals = @{
            printers     = @($usbPrinters)
            audioDevices = @($audioDevs)
        }
    } | ConvertTo-Json -Depth 6 -Compress

    $scanUrl = "$($Config.baseUrl.TrimEnd('/'))/api/remote-control/agent/lan-scan"
    $apiRes = Invoke-RestMethod -Uri $scanUrl -Method Post -Headers $Headers -Body ([System.Text.Encoding]::UTF8.GetBytes($scanBody)) -TimeoutSec 25
    $summary = "Escaneo LAN ($subnet): $($apiRes.scannedTotal) hosts detectados, $($apiRes.tegDevicesCount) equipos TEG, $($apiRes.tvsAutoSynced) TVs sincronizadas, $($apiRes.usbPrintersCount) impresoras PC."
    Write-TegLog $summary 'INFO'
    return $summary
}

Write-TegLog "TEG Store Remote Agent v$AgentVersion iniciado para $($Config.storeCode) ($($Config.deviceKey))" 'INFO'

# Aplicar hardening base al arrancar si preventSleep esta activo
if ($Config.watchdog -and $Config.watchdog.preventSleep) {
    Apply-WindowsHardening -BaseUrl $Config.baseUrl | Out-Null
}

$lastHeartbeat = [DateTime]::MinValue
$lastWatchdog  = [DateTime]::MinValue
$lastPoll      = [DateTime]::MinValue
$lastLanScan   = [DateTime]::MinValue

while ($true) {
    try {
        $now = Get-Date
        # Horario de baja actividad (04:15 - 06:59 AM hora local tienda): espaciar red para cuidar cuotas
        $minsOfDay = ($now.Hour * 60) + $now.Minute
        $isDeadHours = ($minsOfDay -ge 255 -and $minsOfDay -lt 420)
        $hbIntervalSec   = if ($isDeadHours) { 300 } else { 180 }
        $pollIntervalSec = if ($isDeadHours) { 120 } else { 20 }

        # 1. Watchdog local cada 30 segundos (100% local, cero consumo de red/Vercel)
        if (($now - $lastWatchdog).TotalSeconds -ge 30) {
            Invoke-WatchdogCheck -Cfg $Config
            $lastWatchdog = $now
        }

        # 2. Heartbeat completo cada 180s (300s en madrugada)
        if (($now - $lastHeartbeat).TotalSeconds -ge $hbIntervalSec) {
            $hbPayload = @{
                agentVersion = $AgentVersion
                telemetry    = (Get-SystemTelemetry)
            } | ConvertTo-Json -Depth 8 -Compress
            $hbRes = Invoke-RestMethod -Uri "$($Config.baseUrl.TrimEnd('/'))/api/remote-control/agent/heartbeat" -Method Post -Headers $Headers -Body ([System.Text.Encoding]::UTF8.GetBytes($hbPayload)) -TimeoutSec 20
            if ($hbRes -and $hbRes.desiredConfig) {
                $Config.watchdog = $hbRes.desiredConfig
                Save-AgentConfig -Cfg $Config
            }
            $lastHeartbeat = $now
        }

        # 3. Polling de comandos pendientes cada 20s (120s en madrugada)
        if (($now - $lastPoll).TotalSeconds -ge $pollIntervalSec) {
            $pollRes = Invoke-RestMethod -Uri "$($Config.baseUrl.TrimEnd('/'))/api/remote-control/agent/poll" -Method Get -Headers $Headers -TimeoutSec 20
            if ($pollRes -and $pollRes.commands) {
                foreach ($cmd in $pollRes.commands) {
                    Invoke-RemoteCommand -Cmd $cmd
                }
            }
            $lastPoll = $now
        }

        # 4. Escaneo automatico de dispositivos TEG en la red LAN (1 vez al instalar/arrancar y cada 6h fuera de madrugada)
        if (($lastHeartbeat -ne [DateTime]::MinValue) -and (-not $isDeadHours) -and (($now - $lastLanScan).TotalSeconds -ge 21600)) {
            try {
                Invoke-StoreNetworkDiscovery | Out-Null
            } catch {
                Write-TegLog "Aviso en escaneo LAN automatico: $($_.Exception.Message)" 'WARN'
            }
            $lastLanScan = $now
        }
    } catch {
        Write-TegLog "Error en ciclo principal: $($_.Exception.Message)" 'WARN'
    }

    Start-Sleep -Seconds 10
}
`
}

/**
 * Genera el script instalador `.ps1` específico para una sucursal (1 solo paso):
 * - Instala `TEG Store Agent` + `config.json` con token único de la sucursal.
 * - Registra la Tarea Programada `TEG-Remote-Agent` con privilegios elevados al iniciar sesión.
 * - Aplica Hardening inicial (energía 24/7 + Chrome/Edge AutoplayAllowlist).
 * - Opcionalmente descarga e instala Action1 Agent (`.msi`) si está configurado globalmente.
 * - Inicia el agente en vivo inmediatamente.
 */
export function buildWindowsInstallerPs1(params: InstallerBuildParams): string {
  const wd = sanitizePcWatchdogConfig(params.watchdog)
  const cleanBaseUrl = params.baseUrl.trim().replace(/\/+$/, '')
  const agentSourceB64 = Buffer.from(buildWindowsAgentScriptSource(), 'utf8').toString('base64')
  const action1Url = (params.action1InstallerUrl || '').trim()
  const action1Token = (params.action1InstallToken || '').trim()

  const configObject = {
    baseUrl: cleanBaseUrl,
    storeCode: params.storeCode,
    storeName: params.storeName,
    deviceKey: params.deviceKey,
    displayName: params.displayName,
    agentToken: params.agentToken,
    installedAt: new Date().toISOString(),
    watchdog: wd,
  }
  const configJsonB64 = Buffer.from(JSON.stringify(configObject, null, 2), 'utf8').toString('base64')

  return `# ==============================================================================
# Instalador 1-Clic Tacos Gavilan - Control Remoto de Sucursal
# Sucursal: ${params.storeName} (${params.storeCode})
# Equipo:   ${params.displayName}
# Generado: ${new Date().toISOString()}
# ==============================================================================
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$q = [string][char]34

# Verificar privilegios de Administrador (auto-elevar si es necesario)
$currentPrincipal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $currentPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host 'Solicitando permisos de Administrador...' -ForegroundColor Yellow
    Start-Process powershell.exe -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ($q + $PSCommandPath + $q))
    exit 0
}

try {
Write-Host ''
Write-Host '================================================================' -ForegroundColor Cyan
Write-Host '  TACOS GAVILAN - INSTALADOR REMOTO 1 CLIC (SM TEG + ACTION1)  ' -ForegroundColor Cyan
Write-Host "  Sucursal: ${escapePsSingleQuoted(params.storeName)} (${escapePsSingleQuoted(params.storeCode)})" -ForegroundColor White
Write-Host "  Equipo:   ${escapePsSingleQuoted(params.displayName)}" -ForegroundColor White
Write-Host "  Servidor: ${escapePsSingleQuoted(cleanBaseUrl)}" -ForegroundColor DarkGray
Write-Host '================================================================' -ForegroundColor Cyan
Write-Host ''

$InstallDir = 'C:\\ProgramData\\TacosGavilan\\RemoteAgent'
New-Item -Path $InstallDir -ItemType Directory -Force | Out-Null

# 1. Guardar config.json y teg-agent.ps1
Write-Host '[1/5] Instalando archivos de TEG Store Agent...' -ForegroundColor Yellow
$configPath = Join-Path $InstallDir 'config.json'
$configBytes = [System.Convert]::FromBase64String('${configJsonB64}')
[System.IO.File]::WriteAllBytes($configPath, $configBytes)

$agentBytes = [System.Convert]::FromBase64String('${agentSourceB64}')
$agentPath = Join-Path $InstallDir 'teg-agent.ps1'
[System.IO.File]::WriteAllBytes($agentPath, $agentBytes)

# Proteger config.json usando SIDs universales (compatible con Windows en Espanol e Ingles)
try {
    $prevEap1 = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & icacls $configPath /inheritance:r /grant:r "*S-1-5-18:(F)" "*S-1-5-32-544:(F)" "*S-1-5-32-545:(R)" 2>&1 | Out-Null
    $ErrorActionPreference = $prevEap1
} catch {
    $ErrorActionPreference = 'Stop'
}

# 2. Aplicar politicas base de energia 24/7 y Chrome/Edge AutoplayAllowlist (fail-safe en Windows 11 Modern Standby S0)
Write-Host '[2/5] Aplicando blindaje Windows (sin suspension + Autoplay bocina Chrome/Edge)...' -ForegroundColor Yellow
try {
    $prevEap2 = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & powercfg /change monitor-timeout-ac 0 2>&1 | Out-Null
    & powercfg /change standby-timeout-ac 0 2>&1 | Out-Null
    & powercfg /change hibernate-timeout-ac 0 2>&1 | Out-Null
    & powercfg /h off 2>&1 | Out-Null
    $ErrorActionPreference = $prevEap2
} catch {
    $ErrorActionPreference = 'Stop'
    Write-Host "      Aviso politicas de energia (se continua): $($_.Exception.Message)" -ForegroundColor DarkYellow
}
try {
    foreach ($regRoot in @('HKLM:\\SOFTWARE\\Policies\\Google\\Chrome', 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Edge')) {
        if (-not (Test-Path $regRoot)) { New-Item -Path $regRoot -Force | Out-Null }
        Set-ItemProperty -Path $regRoot -Name 'AutoplayAllowed' -Value 1 -Type DWord -Force
        $allowList = Join-Path $regRoot 'AutoplayAllowlist'
        if (-not (Test-Path $allowList)) { New-Item -Path $allowList -Force | Out-Null }
        Set-ItemProperty -Path $allowList -Name '1' -Value 'https://tacosgavilan.vercel.app' -Type String -Force
        Set-ItemProperty -Path $allowList -Name '2' -Value 'https://tacosgavilan.com' -Type String -Force
        Set-ItemProperty -Path $allowList -Name '3' -Value 'https://www.tacosgavilan.com' -Type String -Force
        Set-ItemProperty -Path $allowList -Name '4' -Value '${escapePsSingleQuoted(cleanBaseUrl)}' -Type String -Force
    }
} catch {
    Write-Host "      Aviso registro Chrome/Edge (se continua): $($_.Exception.Message)" -ForegroundColor DarkYellow
}

# 3. Instalar Action1 Agent silenciosamente si no esta instalado aun y se configuro URL de MSI en SM TEG
$action1Url = '${escapePsSingleQuoted(action1Url)}'
$action1Token = '${escapePsSingleQuoted(action1Token)}'
$a1Existing = Get-Service -Name 'A1Agent' -ErrorAction SilentlyContinue
if ($a1Existing) {
    Write-Host '[3/5] Action1 Agent ya esta instalado y registrado en esta PC (se mantiene activo).' -ForegroundColor Green
} elseif (-not [string]::IsNullOrWhiteSpace($action1Url)) {
    Write-Host '[3/5] Descargando e instalando Action1 Remote Desktop Agent...' -ForegroundColor Yellow
    $prevEap3 = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $msiPath = Join-Path $InstallDir 'Action1_TacosGavilan_Agent.msi'
        Remove-Item -Path $msiPath -Force -ErrorAction SilentlyContinue
        $curlExe = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
        if ($curlExe) {
            & curl.exe -fsSL --connect-timeout 30 --max-time 180 -o $msiPath $action1Url 2>&1 | Out-Null
        } else {
            Invoke-WebRequest -Uri $action1Url -OutFile $msiPath -UseBasicParsing -TimeoutSec 180
        }
        if (-not (Test-Path $msiPath) -or ((Get-Item $msiPath).Length -lt 100000)) {
            throw 'La descarga del archivo Action1 .msi quedo incompleta.'
        }
        $msiArgs = @('/i', ($q + $msiPath + $q), '/quiet', '/qn', '/norestart')
        if (-not [string]::IsNullOrWhiteSpace($action1Token)) {
            $msiArgs += "INSTALLATION_TOKEN=$action1Token"
        }
        $p = Start-Process -FilePath 'msiexec.exe' -ArgumentList $msiArgs -Wait -PassThru
        if ($p.ExitCode -eq 0 -or $p.ExitCode -eq 3010) {
            Write-Host '      Action1 instalado y registrado correctamente.' -ForegroundColor Green
        } else {
            Write-Host "      Action1 devolvio codigo $($p.ExitCode) (revisar en consola Action1)." -ForegroundColor DarkYellow
        }
        Remove-Item -Path $msiPath -Force -ErrorAction SilentlyContinue
    } catch {
        Write-Host "      Aviso instalando Action1: $($_.Exception.Message)" -ForegroundColor DarkYellow
    } finally {
        $ErrorActionPreference = $prevEap3
    }
} else {
    Write-Host '[3/5] URL de instalador Action1 no configurada aun (se omitio; puedes instalarlo despues desde SM TEG).' -ForegroundColor DarkGray
}

# 4. Registrar Tarea Programada confiable para Windows 10/11 (usuario interactivo explicito + AtLogOn + Watchdog cada 3 min)
Write-Host '[4/5] Registrando servicio programado TEG-Remote-Agent...' -ForegroundColor Yellow
$taskName = 'TEG-Remote-Agent'
try {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue | Out-Null
} catch {}

$targetUser = if (-not [string]::IsNullOrWhiteSpace($env:USERDOMAIN)) { "$env:USERDOMAIN\\$env:USERNAME" } else { "$env:COMPUTERNAME\\$env:USERNAME" }
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File " + $q + $agentPath + $q)
$triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $targetUser
try {
    $repTemplate = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(3) -RepetitionInterval (New-TimeSpan -Minutes 3)
    $triggerLogon.Repetition = $repTemplate.Repetition
    $triggerLogon.Repetition.StopAtDurationEnd = $false
} catch {}
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

try {
    $principal = New-ScheduledTaskPrincipal -UserId $targetUser -LogonType Interactive -RunLevel Highest
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $triggerLogon -Principal $principal -Settings $settings -Force | Out-Null
} catch {
    Write-Host "      Reintentando tarea programada con respaldo sin filtro de usuario..." -ForegroundColor DarkYellow
    try {
        $fallbackTrigger = New-ScheduledTaskTrigger -AtLogOn
        $fallbackPrincipal = New-ScheduledTaskPrincipal -UserId $targetUser -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $fallbackTrigger -Principal $fallbackPrincipal -Settings $settings -Force | Out-Null
    } catch {
        Write-Host "      Aviso creando tarea programada (se continuara arrancando el agente): $($_.Exception.Message)" -ForegroundColor DarkYellow
    }
}

# 5. Detener cualquier instancia previa de teg-agent.ps1 (para liberar Mutex y recargar el nuevo config.json) y arrancar limpio
Write-Host '[5/5] Reiniciando TEG Store Agent v${REMOTE_AGENT_LATEST_VERSION} con su token nuevo y detectando dispositivos TEG...' -ForegroundColor Yellow
try {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
} catch {}
try {
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessId -ne $PID -and $_.CommandLine -like '*teg-agent.ps1*'
    } | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 600
} catch {}
try {
    Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
} catch {}
Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ($q + $agentPath + $q)) -ErrorAction SilentlyContinue
Write-Host '      Escaneando PC, bocina, impresoras, Smart TVs, tabletas y Gateway Toast (~10 seg)...' -ForegroundColor Cyan
Start-Sleep -Seconds 10

# Verificacion en vivo de proceso activo y conexion real contra SM TEG
$runningAgent = Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessId -ne $PID -and $_.CommandLine -like '*teg-agent.ps1*'
} | Select-Object -First 1
if ($runningAgent) {
    Write-Host "      [OK] Agente activo en segundo plano (PID $($runningAgent.ProcessId))." -ForegroundColor Green
} else {
    Write-Host '      [AVISO] El proceso en segundo plano no aparecio aun; revisando agent.log...' -ForegroundColor DarkYellow
}
try {
    $cfgLoaded = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $testHeaders = @{
        'Authorization' = "Bearer $($cfgLoaded.agentToken)"
        'User-Agent'    = 'TEG-Store-Installer/${REMOTE_AGENT_LATEST_VERSION}'
    }
    Invoke-RestMethod -Uri "${escapePsSingleQuoted(cleanBaseUrl)}/api/remote-control/agent/poll" -Method Get -Headers $testHeaders -TimeoutSec 15 -ErrorAction Stop | Out-Null
    Write-Host '      [OK] Conexion verificada con SM TEG (Token aceptado por el servidor).' -ForegroundColor Green
} catch {
    Write-Host "      [ERROR RED] No se pudo conectar a SM TEG: $($_.Exception.Message)" -ForegroundColor Red
}
$logPath = Join-Path $InstallDir 'agent.log'
if (Test-Path $logPath) {
    $recentLogs = Get-Content -LiteralPath $logPath -Tail 4 -ErrorAction SilentlyContinue
    if ($recentLogs) {
        Write-Host '      Ultimas lineas de agent.log:' -ForegroundColor DarkGray
        foreach ($ln in $recentLogs) { Write-Host "        $ln" -ForegroundColor DarkGray }
    }
}

Write-Host ''
Write-Host '================================================================' -ForegroundColor Green
Write-Host '  LISTO! PC Y DISPOSITIVOS DE LA SUCURSAL ENVIADOS A SM TEG     ' -ForegroundColor Green
Write-Host "  Sucursal: ${escapePsSingleQuoted(params.storeName)}" -ForegroundColor White
Write-Host "  Equipo:   ${escapePsSingleQuoted(params.displayName)}" -ForegroundColor White
Write-Host '  - Inventario PC (Marca, Modelo, S/N, CPU, MAC, IP) automatico ' -ForegroundColor White
Write-Host '  - Escaneo LAN automatico (TVs, Impresoras, Tabletas, Toast)   ' -ForegroundColor White
Write-Host '  Abre /admin/control-remoto en SM TEG para ver toda la tienda. ' -ForegroundColor White
Write-Host '================================================================' -ForegroundColor Green
Write-Host ''
Read-Host 'Presiona ENTER para cerrar esta ventana'
} catch {
    Write-Host ''
    Write-Host '================================================================' -ForegroundColor Red
    Write-Host '  ERROR DURANTE LA INSTALACION DEL AGENTE TEG                   ' -ForegroundColor Red
    Write-Host "  Detalle: $($_.Exception.Message)" -ForegroundColor Yellow
    if ($_.InvocationInfo -and $_.InvocationInfo.ScriptLineNumber) {
        Write-Host "  Linea:   $($_.InvocationInfo.ScriptLineNumber)" -ForegroundColor Yellow
    }
    Write-Host '================================================================' -ForegroundColor Red
    Write-Host ''
    Read-Host 'Toma foto de este mensaje y presiona ENTER para cerrar'
    exit 1
}
`
}

/**
 * Envuelve el instalador `.ps1` en un archivo `.cmd` de doble clic para Windows
 * (evita bloqueos de ExecutionPolicy, tolera espacios en usuario/%TEMP%,
 * escribe UTF-8 BOM para PowerShell 5.1 y solicita UAC automaticamente).
 */
export function buildWindowsInstallerCmd(params: InstallerBuildParams): string {
  const ps1 = buildWindowsInstallerPs1(params)
  const ps1Base64Utf8 = Buffer.from(ps1, 'utf8').toString('base64')
  const safeStoreSlug = params.storeCode.replace(/[^A-Z0-9_-]/gi, '')

  // Dividir Base64 en bloques seguros para cmd.exe (max ~7000 chars por linea)
  const chunkSize = 1800
  const chunks: string[] = []
  for (let i = 0; i < ps1Base64Utf8.length; i += chunkSize) {
    chunks.push(ps1Base64Utf8.slice(i, i + chunkSize))
  }

  const writeChunksLines = chunks
    .map((chunk, idx) =>
      idx === 0
        ? `> "%B64FILE%" echo ${chunk}`
        : `>> "%B64FILE%" echo ${chunk}`
    )
    .join('\r\n')

  return [
    '@echo off',
    'setlocal EnableExtensions',
    `title Tacos Gavilan - Instalador Remoto 1 Clic (${safeStoreSlug})`,
    'echo ================================================================',
    `echo   Tacos Gavilan - Instalador Remoto 1 Clic (${safeStoreSlug})`,
    'echo ================================================================',
    'echo Preparando instalador (no cierres esta ventana)...',
    'set "TMPDIR=C:\\Users\\Public\\TEG_Remote_Install"',
    'if not exist "%TMPDIR%" mkdir "%TMPDIR%" >nul 2>&1',
    'echo ok>"%TMPDIR%\\.wtest" 2>nul',
    'if exist "%TMPDIR%\\.wtest" (',
    '  del /f /q "%TMPDIR%\\.wtest" >nul 2>&1',
    ') else (',
    '  set "TMPDIR=%TEMP%\\TEG_Remote_Install"',
    '  if not exist "%TMPDIR%" mkdir "%TMPDIR%" >nul 2>&1',
    ')',
    'set "B64FILE=%TMPDIR%\\installer.b64"',
    'set "PS1FILE=%TMPDIR%\\Instalar-TEG-PC.ps1"',
    writeChunksLines,
    'echo Abriendo instalador como Administrador (haz clic en "Si" en el aviso de Windows)...',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference=\'Stop\'; try { $b64 = (Get-Content -LiteralPath $env:B64FILE -Raw) -replace \'\\s\', \'\'; $bom = [byte[]](239,187,191); $raw = [Convert]::FromBase64String($b64); $out = New-Object byte[] ($bom.Length + $raw.Length); [Buffer]::BlockCopy($bom, 0, $out, 0, $bom.Length); [Buffer]::BlockCopy($raw, 0, $out, $bom.Length, $raw.Length); [IO.File]::WriteAllBytes($env:PS1FILE, $out); $q = [string][char]34; Start-Process -FilePath \'powershell.exe\' -Verb RunAs -ArgumentList @(\'-NoProfile\', \'-ExecutionPolicy\', \'Bypass\', \'-File\', ($q + $env:PS1FILE + $q)) } catch { Write-Host (\'[ERROR] \' + $_.Exception.Message) -ForegroundColor Red; exit 1 }"',
    'if errorlevel 1 (',
    '  echo.',
    '  echo [ERROR] No se pudo iniciar el instalador elevado.',
    '  echo Haz clic en "Si" cuando Windows pida permiso de Administrador.',
    '  pause',
    '  exit /b 1',
    ')',
    'endlocal',
    'exit /b 0',
    '',
  ].join('\r\n')
}
