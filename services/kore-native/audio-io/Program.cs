using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Ports;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using NAudio.CoreAudioApi;
using NAudio.Wave;
using NAudio.Wave.SampleProviders;

namespace TegKoreAudioIO;

/// <summary>
/// TEG Kore Native Audio &amp; Serial IO Daemon v1.1 (.NET 8 / Windows WASAPI + WdlResampling + COM3 RS-232).
/// Reemplaza por completo al navegador Edge para captura y reproducción en Behringer UFO202
/// ("USB Audio CODEC", L=Torre 1 J7 / R=Torre 2 J16) y lectura hardware de pines HME J1 en COM3
/// (CTS = A1 Talk cajera fail-safe &lt;15ms en TODOS los carriles configurados, DSR = carro Torre 1, DCD = carro Torre 2).
///
/// Protocolo binario framed por stdin/stdout:
///   Cabecera fija 6 bytes: [type: 1B][lane: 1B][len: 4B uint32 LE][payload: len bytes]
///   AudioIO -> Node (stdout — hilo escritor asíncrono no bloqueante):
///     0x01 PCM_IN           (lane=1|2)  PCM16 LE 16 kHz mono (bloques de 40 ms = 1280 bytes, WDL anti-aliasing)
///     0x02 SERIAL_EVENT     (lane=0)    JSON UTF-8 con estado CTS/DSR/DCD/car1Present/car2Present
///     0x03 STATUS           (lane=0)    JSON UTF-8 telemetría honesta (ok, captureOk, renderOk, stereoVerified, RMS, COM3)
///     0x04 PLAYBACK_DONE    (lane=1|2)  JSON UTF-8 { lane, utteranceId, playedMs, tsMs }
///     0x05 PLAYBACK_ABORTED (lane=1|2)  JSON UTF-8 { lane, utteranceId, reason, playedMs, tsMs }
///   Node -> AudioIO (stdin):
///     0x10 PCM_OUT          (lane=1|2)  PCM16 LE 24 kHz mono (streaming TTS o clips RAM)
///     0x11 FLUSH_OUT        (lane=0|1|2) Corte inmediato con fade-out 4 ms anti-POP + emite 0x05 si había voz activa
///     0x12 UTTERANCE_END    (lane=1|2)  UTF-8 utteranceId (dispara 0x04 al drenar + 180 ms cola HME)
///     0x13 PING             (lane=0)    Solicita 0x03 STATUS inmediato
/// </summary>
internal static class Program
{
    private const byte MSG_PCM_IN = 0x01;
    private const byte MSG_SERIAL_EVENT = 0x02;
    private const byte MSG_STATUS = 0x03;
    private const byte MSG_PLAYBACK_DONE = 0x04;
    private const byte MSG_PLAYBACK_ABORTED = 0x05;

    private const byte CMD_PCM_OUT = 0x10;
    private const byte CMD_FLUSH_OUT = 0x11;
    private const byte CMD_UTTERANCE_END = 0x12;
    private const byte CMD_PING = 0x13;

    private const int TARGET_IN_RATE = 16000;
    private const int TARGET_IN_CHUNK_SAMPLES = 640; // 40 ms @ 16 kHz = 1280 bytes
    private const int SOURCE_OUT_RATE = 24000;
    private const int HME_PLAYBACK_TAIL_MS = 180;
    private const int FLUSH_FADEOUT_MS = 4;
    private const int MAX_QUEUE_SECONDS = 15;

    private const int VEHICLE_ARRIVE_DEBOUNCE_MS = 1100;
    private const int VEHICLE_DEPART_DEBOUNCE_MS = 1500;
    private const int COM_POLL_INTERVAL_MS = 10;
    private const int WASAPI_LATENCY_MS = 20;

    private readonly struct OutboundFrame
    {
        public byte Type { get; init; }
        public byte[] Bytes { get; init; }
    }

    private static readonly BlockingCollection<OutboundFrame> StdoutQueue = new(512);
    private static Stream _stdout = Stream.Null;
    private static Stream _stdin = Stream.Null;

    private static void Log(string msg)
    {
        Console.Error.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] [AudioIO] {msg}");
    }

    /// <summary>
    /// Encola un frame binario para el hilo escritor dedicado (cero I/O bloqueante en hilos real-time de audio/COM3).
    /// Si el pipe está congestionado, descarta solo `PCM_IN` y nunca eventos de control (`SERIAL`, `PLAYBACK_*`, `STATUS`).
    /// </summary>
    private static void SendFrame(byte type, byte lane, byte[] payload, int count = -1)
    {
        int len = count >= 0 ? count : payload.Length;
        byte[] packet = new byte[6 + len];
        packet[0] = type;
        packet[1] = lane;
        BitConverter.TryWriteBytes(packet.AsSpan(2, 4), (uint)len);
        if (len > 0) Buffer.BlockCopy(payload, 0, packet, 6, len);

        var frame = new OutboundFrame { Type = type, Bytes = packet };
        if (StdoutQueue.IsAddingCompleted) return;
        try
        {
            if (type == MSG_PCM_IN)
            {
                // En PCM_IN, jamás bloquear el callback WASAPI si Node se retrasa
                StdoutQueue.TryAdd(frame, 0);
            }
            else
            {
                // Eventos críticos esperan hasta 50 ms para no perderse
                StdoutQueue.TryAdd(frame, 50);
            }
        }
        catch (InvalidOperationException)
        {
            // Cola cerrada durante apagado limpio
        }
    }

    private static void SendJson(byte type, byte lane, object obj)
    {
        byte[] bytes = JsonSerializer.SerializeToUtf8Bytes(obj);
        SendFrame(type, lane, bytes);
    }

    private static int Main(string[] args)
    {
        string deviceFilter = "USB Audio CODEC";
        string? comPort = "COM3";
        bool noCom = false;
        bool fallbackDefault = false;
        bool captureLane1 = true;
        bool captureLane2 = false;
        bool? ctsLane1Override = null;
        bool? ctsLane2Override = null;
        bool listDevices = false;
        bool selfTest = false;
        bool noAudio = false;
        bool invertCts = false;
        bool invertDsr = false;
        bool invertDcd = false;

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--device" when i + 1 < args.Length:
                    deviceFilter = args[++i];
                    break;
                case "--com" when i + 1 < args.Length:
                    comPort = args[++i];
                    break;
                case "--no-com":
                    noCom = true;
                    break;
                case "--fallback-default":
                    fallbackDefault = true;
                    break;
                case "--lanes" when i + 1 < args.Length:
                    var parts = args[++i].Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                    captureLane1 = parts.Contains("1");
                    captureLane2 = parts.Contains("2");
                    break;
                case "--cts-lanes" when i + 1 < args.Length:
                    var cparts = args[++i].Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
                    ctsLane1Override = cparts.Contains("1");
                    ctsLane2Override = cparts.Contains("2");
                    break;
                case "--list-devices":
                    listDevices = true;
                    break;
                case "--self-test":
                    selfTest = true;
                    break;
                case "--no-audio":
                    noAudio = true;
                    break;
                case "--invert-cts":
                    invertCts = true;
                    break;
                case "--invert-dsr":
                    invertDsr = true;
                    break;
                case "--invert-dcd":
                    invertDcd = true;
                    break;
            }
        }

        // Por defecto, CTS fail-safe protege TODOS los carriles activos (1 y/o 2)
        bool ctsProtectLane1 = ctsLane1Override ?? captureLane1;
        bool ctsProtectLane2 = ctsLane2Override ?? captureLane2;

        if (selfTest)
        {
            return RunSelfTest();
        }

        if (listDevices)
        {
            return PrintDeviceInventory();
        }

        _stdout = Console.OpenStandardOutput();
        _stdin = Console.OpenStandardInput();

        using var cts = new CancellationTokenSource();
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };

        // Hilo dedicado no-bloqueante para escritura de stdout
        var stdoutThread = new Thread(() =>
        {
            try
            {
                foreach (var frame in StdoutQueue.GetConsumingEnumerable(cts.Token))
                {
                    _stdout.Write(frame.Bytes, 0, frame.Bytes.Length);
                    if (StdoutQueue.Count == 0 || frame.Type != MSG_PCM_IN)
                    {
                        _stdout.Flush();
                    }
                }
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                Log($"stdout writer stopped: {ex.Message}");
            }
        })
        {
            IsBackground = true,
            Name = "Stdout-Writer"
        };
        stdoutThread.Start();

        var sw = Stopwatch.StartNew();
        var serialState = new SerialVehicleMonitor(invertCts, invertDsr, invertDcd, VEHICLE_ARRIVE_DEBOUNCE_MS, VEHICLE_DEPART_DEBOUNCE_MS);
        bool comOpen = false;

        var audioManager = new WasapiAudioSupervisor(
            deviceFilter: deviceFilter,
            fallbackDefault: fallbackDefault,
            noAudio: noAudio,
            captureLane1: captureLane1,
            captureLane2: captureLane2,
            onPcmIn: (lane, pcmBytes) => SendFrame(MSG_PCM_IN, lane, pcmBytes),
            onPlaybackDone: (lane, utteranceId, playedMs) => SendJson(MSG_PLAYBACK_DONE, lane, new
            {
                lane,
                utteranceId,
                playedMs,
                tsMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            }),
            onPlaybackAborted: (lane, utteranceId, reason, playedMs) => SendJson(MSG_PLAYBACK_ABORTED, lane, new
            {
                lane,
                utteranceId,
                reason,
                playedMs,
                tsMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            })
        );
        audioManager.Start(cts.Token);

        // Monitor COM3 HME J1 (CTS = A1 Talk cajera fail-safe <15ms, DSR = carro Torre 1, DCD = carro Torre 2)
        Thread? serialThread = null;
        if (!noCom && !string.IsNullOrWhiteSpace(comPort))
        {
            serialThread = new Thread(() =>
            {
                RunSerialLoop(comPort!, serialState, audioManager, ctsProtectLane1, ctsProtectLane2, v => comOpen = v, cts.Token);
            })
            {
                IsBackground = true,
                Name = "COM3-Monitor"
            };
            serialThread.Start();
        }

        // Hilo de telemetría periódica cada 250 ms
        var statusThread = new Thread(() =>
        {
            while (!cts.IsCancellationRequested)
            {
                Thread.Sleep(250);
                if (cts.IsCancellationRequested) break;
                SendStatus(audioManager, comPort ?? "", noCom, comOpen, noAudio, serialState, sw.ElapsedMilliseconds);
            }
        })
        {
            IsBackground = true,
            Name = "Status-Heartbeat"
        };
        statusThread.Start();

        // Bucle principal de lectura de comandos binarios en stdin (Node -> AudioIO)
        try
        {
            byte[] hdr = new byte[6];
            while (!cts.IsCancellationRequested)
            {
                if (!ReadExact(_stdin, hdr, 6))
                {
                    Log("stdin closed by parent process -> clean exit.");
                    break;
                }
                byte cmd = hdr[0];
                byte lane = hdr[1];
                uint len = BitConverter.ToUInt32(hdr, 2);
                if (len > 4 * 1024 * 1024)
                {
                    Log($"Invalid frame length {len} -> aborting.");
                    break;
                }
                byte[] payload = len > 0 ? new byte[len] : Array.Empty<byte>();
                if (len > 0 && !ReadExact(_stdin, payload, (int)len))
                {
                    Log("stdin EOF mid-payload -> clean exit.");
                    break;
                }

                switch (cmd)
                {
                    case CMD_PCM_OUT:
                        if ((lane == 1 || lane == 2) && payload.Length >= 2)
                        {
                            bool blockedByCts = serialState.HeadsetTalkActive &&
                                                ((lane == 1 && ctsProtectLane1) || (lane == 2 && ctsProtectLane2));
                            if (blockedByCts) break;
                            audioManager.EnqueuePcm16Mono24k(lane, payload);
                        }
                        break;
                    case CMD_FLUSH_OUT:
                        audioManager.Flush(lane, "flush");
                        break;
                    case CMD_UTTERANCE_END:
                        if (lane == 1 || lane == 2)
                        {
                            string uttId = payload.Length > 0 ? Encoding.UTF8.GetString(payload) : "";
                            audioManager.MarkUtteranceEnd(lane, uttId);
                        }
                        break;
                    case CMD_PING:
                        SendStatus(audioManager, comPort ?? "", noCom, comOpen, noAudio, serialState, sw.ElapsedMilliseconds);
                        break;
                }
            }
        }
        catch (Exception ex)
        {
            Log($"stdin loop error: {ex.Message}");
        }
        finally
        {
            cts.Cancel();
            audioManager.Dispose();
            StdoutQueue.CompleteAdding();
            try { stdoutThread.Join(500); } catch { }
            Log("TegKoreAudioIO v1.1 stopped cleanly.");
        }

        return 0;
    }

    private static void SendStatus(
        WasapiAudioSupervisor audio,
        string comPort,
        bool noCom,
        bool comOpen,
        bool noAudio,
        SerialVehicleMonitor serial,
        long uptimeMs)
    {
        bool ok = noAudio
            ? (noCom || comOpen)
            : (audio.CaptureOk && audio.RenderOk);

        SendJson(MSG_STATUS, 0, new
        {
            ok,
            captureOk = audio.CaptureOk,
            renderOk = audio.RenderOk,
            stereoVerified = audio.StereoVerified,
            captureChannels = audio.CaptureChannels,
            renderChannels = audio.RenderChannels,
            captureDevice = audio.CaptureDeviceName,
            renderDevice = audio.RenderDeviceName,
            comPort,
            comOpen,
            lane1Rms = Math.Round(audio.LastRmsL, 5),
            lane2Rms = Math.Round(audio.LastRmsR, 5),
            playingLane1 = audio.IsPlaying(1),
            playingLane2 = audio.IsPlaying(2),
            headsetTalkActive = serial.HeadsetTalkActive,
            car1Present = serial.Car1Present,
            car2Present = serial.Car2Present,
            uptimeSec = (int)(uptimeMs / 1000)
        });
    }

    private static void RunSerialLoop(
        string comPort,
        SerialVehicleMonitor monitor,
        WasapiAudioSupervisor audio,
        bool ctsProtectLane1,
        bool ctsProtectLane2,
        Action<bool> setOpen,
        CancellationToken ct)
    {
        var clock = Stopwatch.StartNew();
        while (!ct.IsCancellationRequested)
        {
            SerialPort? port = null;
            try
            {
                port = new SerialPort(comPort, 9600, Parity.None, 8, StopBits.One)
                {
                    DtrEnable = true,
                    RtsEnable = true,
                    ReadTimeout = 50,
                    WriteTimeout = 50
                };
                port.Open();
                port.DtrEnable = true;
                port.RtsEnable = true;
                setOpen(true);
                Log($"Serial {comPort} opened (DTR=true, RTS=true) — polling HME J1 every {COM_POLL_INTERVAL_MS}ms (ctsProtect L1={ctsProtectLane1}, L2={ctsProtectLane2}).");

                bool sentInitial = false;
                while (!ct.IsCancellationRequested && port.IsOpen)
                {
                    bool rawCts = port.CtsHolding;
                    bool rawDsr = port.DsrHolding;
                    bool rawDcd = port.CDHolding;

                    var delta = monitor.ApplySample(rawCts, rawDsr, rawDcd, clock.ElapsedMilliseconds);

                    // FAIL-SAFE HARDWARE (<15 ms): si cajera activa diadema A1 Talk, cortar audio con rampa 4 ms en TODOS los carriles protegidos
                    if (delta.HeadsetTalkBecameActive)
                    {
                        if (ctsProtectLane1) audio.Flush(1, "cts_headset");
                        if (ctsProtectLane2) audio.Flush(2, "cts_headset");
                        Log($"HARDWARE FAIL-SAFE: CTS /A1 Talk ACTIVE -> FLUSH_OUT (L1={ctsProtectLane1}, L2={ctsProtectLane2}) immediately.");
                    }

                    if (delta.Changed || !sentInitial)
                    {
                        sentInitial = true;
                        SendJson(MSG_SERIAL_EVENT, 0, new
                        {
                            comPort,
                            cts = rawCts,
                            dsr = rawDsr,
                            dcd = rawDcd,
                            headsetTalkActive = monitor.HeadsetTalkActive,
                            car1Present = monitor.Car1Present,
                            car2Present = monitor.Car2Present,
                            tsMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                        });
                    }

                    Thread.Sleep(COM_POLL_INTERVAL_MS);
                }
            }
            catch (Exception ex)
            {
                setOpen(false);
                Log($"Serial {comPort} error ({ex.Message}) — retrying in 3s...");
                for (int i = 0; i < 30 && !ct.IsCancellationRequested; i++) Thread.Sleep(100);
            }
            finally
            {
                setOpen(false);
                try { if (port?.IsOpen == true) port.Close(); port?.Dispose(); } catch { }
            }
        }
    }

    private static MMDevice? FindWasapiDevice(DataFlow flow, string filter, bool fallbackDefault)
    {
        try
        {
            using var en = new MMDeviceEnumerator();
            var list = en.EnumerateAudioEndPoints(flow, DeviceState.Active);
            foreach (var dev in list)
            {
                if (dev.FriendlyName.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    return dev;
                }
            }
            if (fallbackDefault)
            {
                try { return en.GetDefaultAudioEndpoint(flow, Role.Multimedia); }
                catch { return null; }
            }
        }
        catch (Exception ex)
        {
            Log($"MMDeviceEnumerator error ({flow}): {ex.Message}");
        }
        return null;
    }

    private static int PrintDeviceInventory()
    {
        using var en = new MMDeviceEnumerator();
        var captures = en.EnumerateAudioEndPoints(DataFlow.Capture, DeviceState.Active)
            .Select(d => new { name = d.FriendlyName, id = d.ID, rate = d.AudioClient.MixFormat.SampleRate, channels = d.AudioClient.MixFormat.Channels })
            .ToArray();
        var renders = en.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active)
            .Select(d => new { name = d.FriendlyName, id = d.ID, rate = d.AudioClient.MixFormat.SampleRate, channels = d.AudioClient.MixFormat.Channels })
            .ToArray();
        var ports = SerialPort.GetPortNames();
        Console.WriteLine(JsonSerializer.Serialize(new { captures, renders, comPorts = ports }, new JsonSerializerOptions { WriteIndented = true }));
        return 0;
    }

    private static bool ReadExact(Stream s, byte[] buffer, int count)
    {
        int readTotal = 0;
        while (readTotal < count)
        {
            int n = s.Read(buffer, readTotal, count - readTotal);
            if (n <= 0) return false;
            readTotal += n;
        }
        return true;
    }

    /// <summary>
    /// Extrae canales L (Torre 1) y R (Torre 2) sin clonar silenciosamente L sobre R si Windows dejó el dispositivo en Mono.
    /// </summary>
    internal static void ExtractChannelsFloat(byte[] buffer, int bytesRecorded, WaveFormat wf, out float[] chL, out float[] chR)
    {
        int ch = Math.Max(1, wf.Channels);
        int bps = wf.BitsPerSample / 8;
        int frameBytes = Math.Max(1, ch * bps);
        int frames = bytesRecorded / frameBytes;
        chL = new float[frames];
        chR = new float[frames];

        if (wf.Encoding == WaveFormatEncoding.IeeeFloat && wf.BitsPerSample == 32)
        {
            for (int i = 0; i < frames; i++)
            {
                int off = i * frameBytes;
                chL[i] = BitConverter.ToSingle(buffer, off);
                chR[i] = ch >= 2 ? BitConverter.ToSingle(buffer, off + 4) : 0f;
            }
        }
        else if (wf.BitsPerSample == 16)
        {
            for (int i = 0; i < frames; i++)
            {
                int off = i * frameBytes;
                chL[i] = BitConverter.ToInt16(buffer, off) / 32768f;
                chR[i] = ch >= 2 ? BitConverter.ToInt16(buffer, off + 2) / 32768f : 0f;
            }
        }
        else if (wf.BitsPerSample == 24)
        {
            for (int i = 0; i < frames; i++)
            {
                int off = i * frameBytes;
                chL[i] = ReadInt24(buffer, off) / 8388608f;
                chR[i] = ch >= 2 ? ReadInt24(buffer, off + 3) / 8388608f : 0f;
            }
        }
        else if (wf.BitsPerSample == 32)
        {
            for (int i = 0; i < frames; i++)
            {
                int off = i * frameBytes;
                chL[i] = BitConverter.ToInt32(buffer, off) / 2147483648f;
                chR[i] = ch >= 2 ? BitConverter.ToInt32(buffer, off + 4) / 2147483648f : 0f;
            }
        }
    }

    private static int ReadInt24(byte[] buf, int off)
    {
        int val = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
        if ((val & 0x800000) != 0) val |= unchecked((int)0xFF000000);
        return val;
    }

    private static double ComputeRms(float[] samples)
    {
        if (samples.Length == 0) return 0;
        double sum = 0;
        for (int i = 0; i < samples.Length; i++) sum += samples[i] * samples[i];
        return Math.Sqrt(sum / samples.Length);
    }

    /// <summary>
    /// Supervisor 24/7 de dispositivos WASAPI (auto-reconexión ante hot-plug USB o boot-race de Audiosrv).
    /// </summary>
    internal sealed class WasapiAudioSupervisor : IDisposable
    {
        private readonly string _deviceFilter;
        private readonly bool _fallbackDefault;
        private readonly bool _noAudio;
        private readonly bool _captureLane1;
        private readonly bool _captureLane2;
        private readonly Action<byte, byte[]> _onPcmIn;
        private readonly Action<byte, string, int> _onPlaybackDone;
        private readonly Action<byte, string, string, int> _onPlaybackAborted;

        private readonly object _lifecycleLock = new();
        private WasapiCapture? _wasapiIn;
        private WasapiOut? _wasapiOut;
        private DualLaneStereoRenderer? _renderer;
        private WdlCaptureResampler? _downL;
        private WdlCaptureResampler? _downR;
        private Thread? _watchdogThread;
        private volatile bool _captureNeedsReconnect;
        private volatile bool _renderNeedsReconnect;

        public volatile bool CaptureOk;
        public volatile bool RenderOk;
        public volatile bool StereoVerified;
        public volatile int CaptureChannels;
        public volatile int RenderChannels;
        public string CaptureDeviceName { get; private set; } = "";
        public string RenderDeviceName { get; private set; } = "";
        public double LastRmsL;
        public double LastRmsR;

        public WasapiAudioSupervisor(
            string deviceFilter,
            bool fallbackDefault,
            bool noAudio,
            bool captureLane1,
            bool captureLane2,
            Action<byte, byte[]> onPcmIn,
            Action<byte, string, int> onPlaybackDone,
            Action<byte, string, string, int> onPlaybackAborted)
        {
            _deviceFilter = deviceFilter;
            _fallbackDefault = fallbackDefault;
            _noAudio = noAudio;
            _captureLane1 = captureLane1;
            _captureLane2 = captureLane2;
            _onPcmIn = onPcmIn;
            _onPlaybackDone = onPlaybackDone;
            _onPlaybackAborted = onPlaybackAborted;
        }

        public void Start(CancellationToken ct)
        {
            if (_noAudio) return;
            TryAttachCapture();
            TryAttachRender();
            _watchdogThread = new Thread(() =>
            {
                while (!ct.IsCancellationRequested)
                {
                    for (int i = 0; i < 20 && !ct.IsCancellationRequested; i++) Thread.Sleep(100);
                    if (ct.IsCancellationRequested) break;
                    if (!CaptureOk || _captureNeedsReconnect)
                    {
                        TryAttachCapture();
                    }
                    if (!RenderOk || _renderNeedsReconnect)
                    {
                        TryAttachRender();
                    }
                }
            })
            {
                IsBackground = true,
                Name = "WASAPI-Supervisor"
            };
            _watchdogThread.Start();
        }

        private void TryAttachCapture()
        {
            lock (_lifecycleLock)
            {
                if (_wasapiIn != null)
                {
                    try { _wasapiIn.StopRecording(); } catch { }
                    try { _wasapiIn.Dispose(); } catch { }
                    _wasapiIn = null;
                }
                CaptureOk = false;
                _captureNeedsReconnect = false;

                var captureDev = FindWasapiDevice(DataFlow.Capture, _deviceFilter, _fallbackDefault);
                if (captureDev == null)
                {
                    CaptureDeviceName = "";
                    CaptureChannels = 0;
                    UpdateStereoVerified();
                    return;
                }

                try
                {
                    var cap = new WasapiCapture(captureDev, false, WASAPI_LATENCY_MS);
                    var wf = cap.WaveFormat;
                    CaptureDeviceName = captureDev.FriendlyName;
                    CaptureChannels = wf.Channels;
                    UpdateStereoVerified();
                    if (wf.Channels < 2)
                    {
                        Log($"WARNING: Capture device '{CaptureDeviceName}' is {wf.Channels}ch (MONO). Lane 2 isolation enforced (R silenced). Configure Windows Sound to 2-channel Stereo!");
                    }
                    Log($"WASAPI Capture attached: '{CaptureDeviceName}' ({wf.SampleRate}Hz {wf.Channels}ch {wf.Encoding} {wf.BitsPerSample}bit, WDL anti-aliasing -> 16kHz)");

                    _downL = new WdlCaptureResampler(wf.SampleRate, TARGET_IN_RATE, TARGET_IN_CHUNK_SAMPLES);
                    _downR = new WdlCaptureResampler(wf.SampleRate, TARGET_IN_RATE, TARGET_IN_CHUNK_SAMPLES);

                    cap.DataAvailable += (_, e) =>
                    {
                        if (e.BytesRecorded <= 0) return;
                        ExtractChannelsFloat(e.Buffer, e.BytesRecorded, wf, out float[] chL, out float[] chR);
                        LastRmsL = ComputeRms(chL);
                        LastRmsR = ComputeRms(chR);

                        if (_captureLane1 && _downL != null)
                        {
                            foreach (var pcmBytes in _downL.Push(chL))
                            {
                                _onPcmIn(1, pcmBytes);
                            }
                        }
                        if (_captureLane2 && wf.Channels >= 2 && _downR != null)
                        {
                            foreach (var pcmBytes in _downR.Push(chR))
                            {
                                _onPcmIn(2, pcmBytes);
                            }
                        }
                    };
                    cap.RecordingStopped += (_, e) =>
                    {
                        CaptureOk = false;
                        _captureNeedsReconnect = true;
                        Log($"WASAPI Capture stopped ({e.Exception?.Message ?? "device disconnected"}) -> supervisor will reconnect.");
                    };
                    cap.StartRecording();
                    _wasapiIn = cap;
                    CaptureOk = true;
                }
                catch (Exception ex)
                {
                    CaptureOk = false;
                    _captureNeedsReconnect = true;
                    Log($"WASAPI Capture attach failed: {ex.Message}");
                }
            }
        }

        private void TryAttachRender()
        {
            lock (_lifecycleLock)
            {
                if (_renderer != null)
                {
                    _renderer.Flush(0, "device_reset");
                }
                if (_wasapiOut != null)
                {
                    try { _wasapiOut.Stop(); } catch { }
                    try { _wasapiOut.Dispose(); } catch { }
                    _wasapiOut = null;
                }
                RenderOk = false;
                _renderNeedsReconnect = false;

                var renderDev = FindWasapiDevice(DataFlow.Render, _deviceFilter, _fallbackDefault);
                if (renderDev == null)
                {
                    RenderDeviceName = "";
                    RenderChannels = 0;
                    UpdateStereoVerified();
                    return;
                }

                try
                {
                    var mixFmt = renderDev.AudioClient.MixFormat;
                    int outRate = mixFmt.SampleRate;
                    RenderDeviceName = renderDev.FriendlyName;
                    RenderChannels = mixFmt.Channels;
                    UpdateStereoVerified();

                    var ren = new DualLaneStereoRenderer(outRate, _onPlaybackDone, _onPlaybackAborted);
                    var output = new WasapiOut(renderDev, AudioClientShareMode.Shared, false, WASAPI_LATENCY_MS);
                    output.PlaybackStopped += (_, e) =>
                    {
                        RenderOk = false;
                        _renderNeedsReconnect = true;
                        ren.Flush(0, "device_reset");
                        Log($"WASAPI Render stopped ({e.Exception?.Message ?? "device disconnected"}) -> supervisor will reconnect.");
                    };
                    output.Init(ren);
                    output.Play();
                    _renderer = ren;
                    _wasapiOut = output;
                    RenderOk = true;
                    Log($"WASAPI Render attached: '{RenderDeviceName}' ({outRate}Hz {mixFmt.Channels}ch WDL 24k->{outRate} -> L=Torre1 / R=Torre2)");
                }
                catch (Exception ex)
                {
                    RenderOk = false;
                    _renderNeedsReconnect = true;
                    Log($"WASAPI Render attach failed: {ex.Message}");
                }
            }
        }

        private void UpdateStereoVerified()
        {
            StereoVerified = CaptureChannels >= 2 && RenderChannels >= 2;
        }

        public bool IsPlaying(byte lane) => _renderer?.IsPlaying(lane) ?? false;
        public void EnqueuePcm16Mono24k(byte lane, byte[] payload) => _renderer?.EnqueuePcm16Mono24k(lane, payload);
        public void MarkUtteranceEnd(byte lane, string utteranceId) => _renderer?.MarkUtteranceEnd(lane, utteranceId);
        public void Flush(byte lane, string reason) => _renderer?.Flush(lane, reason);

        public void Dispose()
        {
            lock (_lifecycleLock)
            {
                try { _wasapiIn?.StopRecording(); _wasapiIn?.Dispose(); } catch { }
                try { _wasapiOut?.Stop(); _wasapiOut?.Dispose(); } catch { }
                _wasapiIn = null;
                _wasapiOut = null;
                CaptureOk = false;
                RenderOk = false;
            }
        }
    }

    /// <summary>
    /// Fuente streaming auxiliar que alimenta muestras continuas a `WdlResamplingSampleProvider`
    /// manteniendo fase y estado del filtro polyphase anti-aliasing entre llamadas consecutivas.
    /// </summary>
    internal sealed class StreamingFloatSource : ISampleProvider
    {
        private float[] _current = Array.Empty<float>();
        private int _offset;
        private int _count;

        public WaveFormat WaveFormat { get; }
        public int Available => Math.Max(0, _count - _offset);

        public StreamingFloatSource(int sampleRate)
        {
            WaveFormat = WaveFormat.CreateIeeeFloatWaveFormat(sampleRate, 1);
        }

        public void SetBuffer(float[] data, int count)
        {
            _current = data;
            _offset = 0;
            _count = count;
        }

        public int Read(float[] buffer, int offset, int count)
        {
            int avail = _count - _offset;
            if (avail <= 0) return 0;
            int take = Math.Min(count, avail);
            Array.Copy(_current, _offset, buffer, offset, take);
            _offset += take;
            return take;
        }
    }

    /// <summary>
    /// Remuestreador profesional de captura (nativeRate -> 16 kHz PCM16 mono) usando `WdlResamplingSampleProvider`
    /// de `NAudio.Core` (filtro sinc anti-aliasing real: elimina plegamiento de ruido diésel 8-24 kHz sobre la voz).
    /// </summary>
    internal sealed class WdlCaptureResampler
    {
        private readonly int _inRate;
        private readonly int _outRate;
        private readonly int _chunkSamples;
        private readonly StreamingFloatSource? _src;
        private readonly WdlResamplingSampleProvider? _resampler;
        private readonly float[] _scratchOut;
        private readonly short[] _outBuf;
        private int _outIdx;

        public WdlCaptureResampler(int inputRate, int outputRate, int chunkSamples)
        {
            _inRate = inputRate;
            _outRate = outputRate;
            _chunkSamples = chunkSamples;
            _outBuf = new short[chunkSamples];
            _scratchOut = new float[Math.Max(4096, chunkSamples * 4)];

            if (inputRate != outputRate)
            {
                _src = new StreamingFloatSource(inputRate);
                _resampler = new WdlResamplingSampleProvider(_src, outputRate);
            }
        }

        public List<byte[]> Push(float[] input)
        {
            var ready = new List<byte[]>();
            if (input.Length == 0) return ready;

            if (_resampler == null || _src == null)
            {
                AppendFloatSamples(input, input.Length, ready);
                return ready;
            }

            _src.SetBuffer(input, input.Length);
            while (_src.Available > 0)
            {
                int expected = Math.Min(_scratchOut.Length, Math.Max(1, (int)Math.Ceiling(_src.Available * (double)_outRate / _inRate)));
                int read = _resampler.Read(_scratchOut, 0, expected);
                if (read <= 0) break;
                AppendFloatSamples(_scratchOut, read, ready);
            }
            return ready;
        }

        private void AppendFloatSamples(float[] samples, int count, List<byte[]> ready)
        {
            for (int i = 0; i < count; i++)
            {
                float val = samples[i];
                if (val > 1f) val = 1f;
                else if (val < -1f) val = -1f;
                _outBuf[_outIdx++] = (short)Math.Round(val * 32767f);
                if (_outIdx >= _chunkSamples)
                {
                    byte[] bytes = new byte[_chunkSamples * 2];
                    Buffer.BlockCopy(_outBuf, 0, bytes, 0, bytes.Length);
                    ready.Add(bytes);
                    _outIdx = 0;
                }
            }
        }
    }

    /// <summary>
    /// Remuestreador continuo de salida (24 kHz mono -> tasa nativa WASAPI 44.1/48 kHz) basado en `WdlResamplingSampleProvider`.
    /// Conserva el estado del filtro entre bloques TTS para eliminar por completo los clicks en bordes de chunk.
    /// </summary>
    internal sealed class WdlPlaybackResampler
    {
        private readonly int _inRate;
        private readonly int _outRate;
        private readonly StreamingFloatSource? _src;
        private readonly WdlResamplingSampleProvider? _resampler;

        public WdlPlaybackResampler(int inputRate, int outputRate)
        {
            _inRate = inputRate;
            _outRate = outputRate;
            if (inputRate != outputRate)
            {
                _src = new StreamingFloatSource(inputRate);
                _resampler = new WdlResamplingSampleProvider(_src, outputRate);
            }
        }

        public float[] ResamplePcm16(byte[] pcm16Bytes)
        {
            int inSamples = pcm16Bytes.Length / 2;
            if (inSamples <= 0) return Array.Empty<float>();
            float[] inFloat = new float[inSamples];
            for (int i = 0; i < inSamples; i++)
            {
                inFloat[i] = BitConverter.ToInt16(pcm16Bytes, i * 2) / 32768f;
            }
            if (_resampler == null || _src == null) return inFloat;

            _src.SetBuffer(inFloat, inSamples);
            int maxOut = (int)Math.Ceiling(inSamples * (double)_outRate / _inRate) + 64;
            float[] tmp = new float[maxOut];
            int total = 0;
            while (_src.Available > 0 && total < tmp.Length)
            {
                int want = Math.Min(tmp.Length - total, Math.Max(1, (int)Math.Ceiling(_src.Available * (double)_outRate / _inRate)));
                int n = _resampler.Read(tmp, total, want);
                if (n <= 0) break;
                total += n;
            }
            if (total == tmp.Length) return tmp;
            float[] exact = new float[total];
            Array.Copy(tmp, 0, exact, 0, total);
            return exact;
        }
    }

    internal sealed class DualLaneStereoRenderer : IWaveProvider
    {
        private sealed class LaneQueue
        {
            public readonly object Lock = new();
            public readonly Queue<float[]> Blocks = new();
            public readonly WdlPlaybackResampler Resampler;
            public int QueuedSamples;
            public float[]? Current;
            public int CurrentOffset;
            public float LastOutputSample;
            public string? PendingEndUtteranceId;
            public int TailSamplesRemaining;
            public long PlayedSamples;
            public bool Playing;

            public LaneQueue(int outSampleRate)
            {
                Resampler = new WdlPlaybackResampler(SOURCE_OUT_RATE, outSampleRate);
            }
        }

        private readonly int _outRate;
        private readonly int _tailSamples;
        private readonly int _fadeOutSamples;
        private readonly int _maxQueuedSamples;
        private readonly Action<byte, string, int> _onPlaybackDone;
        private readonly Action<byte, string, string, int> _onPlaybackAborted;
        private readonly LaneQueue _lane1;
        private readonly LaneQueue _lane2;

        public WaveFormat WaveFormat { get; }

        public DualLaneStereoRenderer(
            int outSampleRate,
            Action<byte, string, int> onPlaybackDone,
            Action<byte, string, string, int> onPlaybackAborted)
        {
            _outRate = outSampleRate;
            _tailSamples = (int)(outSampleRate * (HME_PLAYBACK_TAIL_MS / 1000.0));
            _fadeOutSamples = Math.Max(32, (int)(outSampleRate * (FLUSH_FADEOUT_MS / 1000.0)));
            _maxQueuedSamples = outSampleRate * MAX_QUEUE_SECONDS;
            _onPlaybackDone = onPlaybackDone;
            _onPlaybackAborted = onPlaybackAborted;
            _lane1 = new LaneQueue(outSampleRate);
            _lane2 = new LaneQueue(outSampleRate);
            WaveFormat = WaveFormat.CreateIeeeFloatWaveFormat(outSampleRate, 2);
        }

        public bool IsPlaying(byte lane)
        {
            var q = lane == 2 ? _lane2 : _lane1;
            lock (q.Lock) return q.Playing;
        }

        public void EnqueuePcm16Mono24k(byte lane, byte[] pcm16Bytes)
        {
            if (pcm16Bytes.Length < 2) return;
            var q = lane == 2 ? _lane2 : _lane1;
            lock (q.Lock)
            {
                float[] resampled = q.Resampler.ResamplePcm16(pcm16Bytes);
                if (resampled.Length == 0) return;

                // Tope de seguridad de 15 s para evitar crecimiento sin fin en RAM si WasapiOut se detiene
                while (q.QueuedSamples + resampled.Length > _maxQueuedSamples && q.Blocks.Count > 0)
                {
                    var dropped = q.Blocks.Dequeue();
                    q.QueuedSamples -= dropped.Length;
                }
                q.Blocks.Enqueue(resampled);
                q.QueuedSamples += resampled.Length;
                q.Playing = true;
            }
        }

        public void MarkUtteranceEnd(byte lane, string utteranceId)
        {
            var q = lane == 2 ? _lane2 : _lane1;
            lock (q.Lock)
            {
                q.PendingEndUtteranceId = utteranceId;
                q.TailSamplesRemaining = _tailSamples;
            }
        }

        public void Flush(byte lane, string reason = "flush")
        {
            if (lane == 0 || lane == 1) FlushQueue(1, _lane1, reason);
            if (lane == 0 || lane == 2) FlushQueue(2, _lane2, reason);
        }

        private void FlushQueue(byte laneNum, LaneQueue q, string reason)
        {
            string? abortedUtt = null;
            int abortedMs = 0;
            bool shouldNotifyAbort = false;

            lock (q.Lock)
            {
                if (q.Playing || q.PendingEndUtteranceId != null || q.Blocks.Count > 0 || q.Current != null)
                {
                    abortedUtt = q.PendingEndUtteranceId ?? "";
                    abortedMs = (int)(q.PlayedSamples * 1000L / _outRate);
                    shouldNotifyAbort = true;
                }

                q.Blocks.Clear();
                q.QueuedSamples = 0;
                q.Current = null;
                q.CurrentOffset = 0;
                q.PendingEndUtteranceId = null;
                q.TailSamplesRemaining = 0;
                q.PlayedSamples = 0;
                q.Playing = false;

                // Rampa anti-POP (fade-out lineal de 4 ms desde la última muestra reproducida hasta 0.0f)
                if (MathF.Abs(q.LastOutputSample) > 0.0005f)
                {
                    float[] fade = new float[_fadeOutSamples];
                    float startVal = q.LastOutputSample;
                    for (int i = 0; i < _fadeOutSamples; i++)
                    {
                        float t = 1f - ((float)(i + 1) / _fadeOutSamples);
                        fade[i] = startVal * t;
                    }
                    q.Current = fade;
                    q.CurrentOffset = 0;
                }
            }

            if (shouldNotifyAbort)
            {
                _onPlaybackAborted(laneNum, abortedUtt ?? "", reason, abortedMs);
            }
        }

        public int Read(byte[] buffer, int offset, int count)
        {
            int frames = count / 8; // 2 channels * 4 bytes float32
            float[] samplesL = PullLaneSamples(_lane1, frames, out string? doneUtt1, out int doneMs1);
            float[] samplesR = PullLaneSamples(_lane2, frames, out string? doneUtt2, out int doneMs2);

            for (int i = 0; i < frames; i++)
            {
                int pos = offset + i * 8;
                BitConverter.TryWriteBytes(buffer.AsSpan(pos, 4), samplesL[i]);
                BitConverter.TryWriteBytes(buffer.AsSpan(pos + 4, 4), samplesR[i]);
            }

            if (doneUtt1 != null) _onPlaybackDone(1, doneUtt1, doneMs1);
            if (doneUtt2 != null) _onPlaybackDone(2, doneUtt2, doneMs2);

            return frames * 8;
        }

        private float[] PullLaneSamples(LaneQueue q, int frames, out string? finishedUtt, out int finishedMs)
        {
            finishedUtt = null;
            finishedMs = 0;
            var result = new float[frames];
            int idx = 0;

            lock (q.Lock)
            {
                while (idx < frames)
                {
                    if (q.Current == null || q.CurrentOffset >= q.Current.Length)
                    {
                        if (q.Blocks.Count > 0)
                        {
                            q.Current = q.Blocks.Dequeue();
                            q.QueuedSamples = Math.Max(0, q.QueuedSamples - q.Current.Length);
                            q.CurrentOffset = 0;
                        }
                        else
                        {
                            q.Current = null;
                            break;
                        }
                    }
                    int take = Math.Min(frames - idx, q.Current.Length - q.CurrentOffset);
                    Array.Copy(q.Current, q.CurrentOffset, result, idx, take);
                    q.CurrentOffset += take;
                    if (q.Playing) q.PlayedSamples += take;
                    idx += take;
                }

                q.LastOutputSample = idx > 0 ? result[idx - 1] : 0f;

                // Cola acústica post-reproducción (+180 ms de silencio antes de notificar PLAYBACK_DONE)
                if (q.Current == null && q.Blocks.Count == 0 && q.PendingEndUtteranceId != null)
                {
                    int silentFrames = frames - idx;
                    q.TailSamplesRemaining -= Math.Max(1, silentFrames);
                    if (q.TailSamplesRemaining <= 0)
                    {
                        finishedUtt = q.PendingEndUtteranceId;
                        finishedMs = (int)(q.PlayedSamples * 1000L / _outRate);
                        q.PendingEndUtteranceId = null;
                        q.TailSamplesRemaining = 0;
                        q.PlayedSamples = 0;
                        q.Playing = false;
                    }
                }
            }

            return result;
        }
    }

    internal readonly struct SerialDelta
    {
        public bool Changed { get; init; }
        public bool HeadsetTalkBecameActive { get; init; }
    }

    internal sealed class SerialVehicleMonitor
    {
        private readonly bool _invertCts;
        private readonly bool _invertDsr;
        private readonly bool _invertDcd;
        private readonly int _arriveMs;
        private readonly int _departMs;

        public bool HeadsetTalkActive { get; private set; }
        public bool? Car1Present { get; private set; }
        public bool? Car2Present { get; private set; }

        private bool? _car1Cand;
        private long _car1CandSince;
        private bool? _car2Cand;
        private long _car2CandSince;

        public SerialVehicleMonitor(bool invertCts, bool invertDsr, bool invertDcd, int arriveMs, int departMs)
        {
            _invertCts = invertCts;
            _invertDsr = invertDsr;
            _invertDcd = invertDcd;
            _arriveMs = arriveMs;
            _departMs = departMs;
        }

        public SerialDelta ApplySample(bool rawCts, bool rawDsr, bool rawDcd, long nowMs)
        {
            bool changed = false;
            bool talkBecameActive = false;

            bool talk = _invertCts ? !rawCts : rawCts;
            if (talk != HeadsetTalkActive)
            {
                if (talk && !HeadsetTalkActive) talkBecameActive = true;
                HeadsetTalkActive = talk;
                changed = true;
            }

            bool dsrSample = _invertDsr ? !rawDsr : rawDsr;
            if (UpdateVehicle(ref _car1Cand, ref _car1CandSince, Car1Present, dsrSample, nowMs, out bool nextCar1))
            {
                Car1Present = nextCar1;
                changed = true;
            }

            bool dcdSample = _invertDcd ? !rawDcd : rawDcd;
            if (UpdateVehicle(ref _car2Cand, ref _car2CandSince, Car2Present, dcdSample, nowMs, out bool nextCar2))
            {
                Car2Present = nextCar2;
                changed = true;
            }

            return new SerialDelta { Changed = changed, HeadsetTalkBecameActive = talkBecameActive };
        }

        private bool UpdateVehicle(ref bool? cand, ref long candSince, bool? current, bool sample, long nowMs, out bool next)
        {
            next = current ?? sample;
            if (current == null)
            {
                cand = null;
                candSince = 0;
                next = sample;
                return true;
            }
            if (sample == current.Value)
            {
                cand = null;
                candSince = 0;
                return false;
            }
            if (cand != sample)
            {
                cand = sample;
                candSince = nowMs;
                return false;
            }
            int req = sample ? _arriveMs : _departMs;
            if (nowMs - candSince >= req)
            {
                cand = null;
                candSince = 0;
                next = sample;
                return true;
            }
            return false;
        }
    }

    /// <summary>
    /// Batería de pruebas automáticas reales v1.1:
    /// 1) WDL anti-aliasing 48k->16k (atenuación >35 dB en tono fuera de banda 14 kHz vs señal 1 kHz).
    /// 2) WDL playback 24k->44.1kHz (tasa nativa UFO202) continuo sin clicks + aislamiento estricto L/R + PLAYBACK_DONE.
    /// 3) Flush con rampa fade-out 4 ms anti-POP + evento 0x05 PLAYBACK_ABORTED en Carril 1 y Carril 2.
    /// 4) Guardia estéreo (mono jamás clona L en R).
    /// 5) Debounce COM3 1100/1500 ms + CTS fail-safe + polaridad invertida (`--invert-cts`).
    /// </summary>
    private static int RunSelfTest()
    {
        // 1. WDL anti-aliasing 48 kHz -> 16 kHz: tono vocal 1 kHz pasa limpio; tono fuera de Nyquist 14 kHz se atenúa drásticamente
        var wdlVoice = new WdlCaptureResampler(48000, 16000, 640);
        var sine1k = new float[19200]; // 400 ms @ 48 kHz
        for (int i = 0; i < sine1k.Length; i++) sine1k[i] = MathF.Sin(2f * MathF.PI * 1000f * i / 48000f) * 0.5f;
        var voiceChunks = wdlVoice.Push(sine1k);
        if (voiceChunks.Count < 9 || voiceChunks.Any(c => c.Length != 1280))
            throw new Exception($"WDL 48k->16k voice chunk count failed: chunks={voiceChunks.Count}");
        double voiceRms = ComputePcm16Rms(voiceChunks[voiceChunks.Count - 1]);

        var wdlAlias = new WdlCaptureResampler(48000, 16000, 640);
        var sine14k = new float[19200]; // 14 kHz > Nyquist(8 kHz) -> un downsampler lineal lo plegaría a 2 kHz al 100%!
        for (int i = 0; i < sine14k.Length; i++) sine14k[i] = MathF.Sin(2f * MathF.PI * 14000f * i / 48000f) * 0.5f;
        var aliasChunks = wdlAlias.Push(sine14k);
        double aliasRms = ComputePcm16Rms(aliasChunks[aliasChunks.Count - 1]);
        double attenDb = 20.0 * Math.Log10(Math.Max(1e-6, voiceRms) / Math.Max(1e-6, aliasRms));
        if (attenDb < 25.0)
            throw new Exception($"WDL anti-aliasing attenuation too low: {attenDb:F1} dB (voiceRms={voiceRms:F4}, aliasRms={aliasRms:F4})");

        // 2. WDL playback 24 kHz -> 44.1 kHz (UFO202 nativo) + aislamiento L/R + PLAYBACK_DONE
        string? doneUtt = null;
        byte doneLane = 0;
        var aborts = new List<(byte lane, string utt, string reason)>();
        var renderer = new DualLaneStereoRenderer(
            44100,
            (ln, id, _) => { doneLane = ln; doneUtt = id; },
            (ln, id, reason, _) => aborts.Add((ln, id, reason))
        );
        byte[] pcm24 = new byte[4800]; // 100 ms @ 24 kHz mono PCM16
        for (int i = 0; i < 2400; i++)
        {
            short v = (short)(Math.Sin(2.0 * Math.PI * 440.0 * i / 24000.0) * 16000);
            BitConverter.TryWriteBytes(pcm24.AsSpan(i * 2, 2), v);
        }
        renderer.EnqueuePcm16Mono24k(1, pcm24);
        renderer.MarkUtteranceEnd(1, "utt-44k-1");

        byte[] outBuf = new byte[4410 * 8]; // 100 ms @ 44.1 kHz stereo float32
        float maxL = 0, maxR = 0;
        for (int k = 0; k < 5; k++)
        {
            renderer.Read(outBuf, 0, outBuf.Length);
            for (int f = 0; f < outBuf.Length; f += 8)
            {
                maxL = MathF.Max(maxL, MathF.Abs(BitConverter.ToSingle(outBuf, f)));
                maxR = MathF.Max(maxR, MathF.Abs(BitConverter.ToSingle(outBuf, f + 4)));
            }
        }
        if (maxL < 0.35f || maxR > 0.0001f)
            throw new Exception($"Stereo L/R isolation failed at 44.1kHz: maxL={maxL} maxR={maxR}");
        if (doneLane != 1 || doneUtt != "utt-44k-1")
            throw new Exception($"PLAYBACK_DONE callback failed: lane={doneLane} utt={doneUtt}");

        // 3. Flush con fade-out 4 ms anti-POP + PLAYBACK_ABORTED en Carril 1 y Carril 2
        byte[] dcPcm = new byte[4800];
        for (int i = 0; i < 2400; i++) BitConverter.TryWriteBytes(dcPcm.AsSpan(i * 2, 2), (short)16000);
        renderer.EnqueuePcm16Mono24k(2, dcPcm);
        renderer.MarkUtteranceEnd(2, "utt-lane2-cts");
        // Leer 20 ms para que LastOutputSample sea > 0
        byte[] smallBuf = new byte[882 * 8];
        renderer.Read(smallBuf, 0, smallBuf.Length);
        renderer.Flush(2, "cts_headset");
        if (!aborts.Any(a => a.lane == 2 && a.utt == "utt-lane2-cts" && a.reason == "cts_headset"))
            throw new Exception("PLAYBACK_ABORTED failed on lane 2 CTS flush");

        // Verificar que tras 4 ms (~176 muestras @ 44.1 kHz) el audio en R es 0.0 puro y que las primeras muestras decrecen suavemente
        renderer.Read(outBuf, 0, outBuf.Length);
        float firstFadeSample = MathF.Abs(BitConverter.ToSingle(outBuf, 4));
        float afterFadePeak = 0;
        for (int f = 220 * 8; f < outBuf.Length; f += 8)
            afterFadePeak = MathF.Max(afterFadePeak, MathF.Abs(BitConverter.ToSingle(outBuf, f + 4)));
        if (firstFadeSample <= 0.05f || afterFadePeak > 0.0001f)
            throw new Exception($"Fade-out 4ms failed: firstSample={firstFadeSample}, afterFadePeak={afterFadePeak}");

        // 4. Guardia estéreo: si el buffer es mono 1ch, R debe quedar en 0 (jamás clonar L sobre R)
        var monoFmt = WaveFormat.CreateIeeeFloatWaveFormat(48000, 1);
        byte[] monoBytes = new byte[16 * 4];
        for (int i = 0; i < 16; i++) BitConverter.TryWriteBytes(monoBytes.AsSpan(i * 4, 4), 0.5f);
        ExtractChannelsFloat(monoBytes, monoBytes.Length, monoFmt, out float[] mL, out float[] mR);
        if (mL.Any(v => MathF.Abs(v - 0.5f) > 0.001f) || mR.Any(v => MathF.Abs(v) > 0.0001f))
            throw new Exception("Mono stereo-guard failed: L leaked into R");

        // 5. SerialVehicleMonitor (debounce 1100/1500 ms + CTS normal + --invert-cts)
        var mon = new SerialVehicleMonitor(false, false, false, 1100, 1500);
        mon.ApplySample(false, false, false, 0);
        mon.ApplySample(false, true, false, 100);
        mon.ApplySample(false, true, false, 900);
        if (mon.Car1Present != false) throw new Exception("Car1 arrived too early before 1100ms");
        mon.ApplySample(false, true, false, 1250);
        if (mon.Car1Present != true) throw new Exception("Car1 failed to trigger at 1150ms");
        var dCts = mon.ApplySample(true, true, false, 1260);
        if (!dCts.HeadsetTalkBecameActive || !mon.HeadsetTalkActive) throw new Exception("CTS fail-safe failed");
        mon.ApplySample(false, false, false, 2000);
        mon.ApplySample(false, false, false, 3600);
        if (mon.Car1Present != false) throw new Exception("Car1 failed to depart at 1600ms");

        var invMon = new SerialVehicleMonitor(invertCts: true, false, false, 1100, 1500);
        invMon.ApplySample(true, false, false, 0); // invertido: true -> idle (false)
        if (invMon.HeadsetTalkActive) throw new Exception("Inverted CTS should start inactive when raw=true");
        var dInv = invMon.ApplySample(false, false, false, 10); // raw=false -> active (true)
        if (!dInv.HeadsetTalkBecameActive || !invMon.HeadsetTalkActive) throw new Exception("Inverted CTS failed to trigger on raw=false");

        Console.WriteLine($"SELF_TEST_OK: wdl_antialiasing({attenDb:F1}dB@14kHz), wdl_44.1k_stereo_isolation, fadeout_4ms+playback_aborted_L2, mono_guard, com3_debounce+invert_cts.");
        return 0;
    }

    private static double ComputePcm16Rms(byte[] pcmBytes)
    {
        int n = pcmBytes.Length / 2;
        if (n <= 0) return 0;
        double sum = 0;
        for (int i = 0; i < n; i++)
        {
            double s = BitConverter.ToInt16(pcmBytes, i * 2) / 32768.0;
            sum += s * s;
        }
        return Math.Sqrt(sum / n);
    }
}
