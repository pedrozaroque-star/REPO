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
using NAudio.Dsp;
using NAudio.Wave;

namespace TegKoreAudioIO;

/// <summary>
/// TEG Kore Native Audio &amp; Serial IO Daemon v1.2 (.NET 8 / Windows WASAPI + NAudio.Dsp.WdlResampler + COM3 RS-232).
/// Reemplaza por completo al navegador Edge para captura y reproducción en Behringer UFO202
/// ("USB Audio CODEC", L=Torre 1 J7 / R=Torre 2 J16) y lectura hardware de pines HME J1 en COM3
/// (CTS = A1 Talk cajera fail-safe &lt;15ms con hold de liberación 200ms, DSR = carro Torre 1, DCD = carro Torre 2).
///
/// Protocolo binario framed v1.2 por stdin/stdout con Magic Bytes:
///   Cabecera fija 8 bytes: [0x54 'T'][0x47 'G'][type: 1B][lane: 1B][len: 4B uint32 LE][payload: len bytes]
///   AudioIO -> Node (stdout — cola de control prioritaria + cola PCM_IN drop-oldest):
///     0x01 PCM_IN           (lane=1|2)  PCM16 LE 16 kHz mono (40 ms = 1280 B, WdlResampler sinc anti-aliasing)
///     0x02 SERIAL_EVENT     (lane=0)    JSON UTF-8 con estado CTS/DSR/DCD/car1Present/car2Present
///     0x03 STATUS           (lane=0)    JSON UTF-8 telemetría honesta (ok, captureOk, renderOk, stereoVerified, RMS, COM3)
///     0x04 PLAYBACK_DONE    (lane=1|2)  JSON UTF-8 { lane, utteranceId, playedMs, tsMs }
///     0x05 PLAYBACK_ABORTED (lane=1|2)  JSON UTF-8 { lane, utteranceId, reason, playedMs, tsMs }
///   Node -> AudioIO (stdin):
///     0x10 PCM_OUT          (lane=1|2)  PCM16 LE 24 kHz mono (streaming TTS o clips RAM)
///     0x11 FLUSH_OUT        (lane=0|1|2) Corte inmediato con fade-out 4 ms anti-POP + emite 0x05 si había voz activa
///     0x12 UTTERANCE_END    (lane=1|2)  UTF-8 utteranceId (garantiza 0x04 PLAYBACK_DONE o 0x05 PLAYBACK_ABORTED inmediato)
///     0x13 PING             (lane=0)    Solicita 0x03 STATUS inmediato
/// </summary>
internal static class Program
{
    private const byte MAGIC_0 = 0x54; // 'T'
    private const byte MAGIC_1 = 0x47; // 'G'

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
    private const int HME_PLAYBACK_TAIL_MS = 85;
    private const int HME_VOX_PRIMER_SAMPLES_24K = 480; // 20 ms @ 24 kHz = 960 bytes (-65 dBFS comfort-dither)
    private const int HME_VOX_PRIMER_FADEIN_SAMPLES_24K = 96; // 4 ms @ 24 kHz raised-cosine fade-in
    private const int HME_VOX_PRIMER_PEAK_PCM16 = 18; // ±18 / 32768 = -65.2 dBFS
    private const int FLUSH_FADEOUT_MS = 4;
    private const int MAX_QUEUE_SECONDS = 15;
    private const int MAX_PCM_IN_QUEUE = 64;

    private const int VEHICLE_ARRIVE_DEBOUNCE_MS = 800;
    private const int VEHICLE_DEPART_DEBOUNCE_MS = 2200;
    private const int CTS_ASSERT_DEBOUNCE_MS = 120;
    private const int CTS_RELEASE_HOLD_MS = 250;
    private const int COM_OPEN_SETTLE_MS = 80;
    private const int COM_POLL_INTERVAL_MS = 10;
    private const int WASAPI_LATENCY_MS = 20;

    internal static readonly byte[] HmeVoxPrimerPcm24k = BuildHmeVoxPrimerPcm24k();

    // GUID canónico de KSDATAFORMAT_SUBTYPE_IEEE_FLOAT (Windows 11 WASAPI Shared WaveFormatExtensible)
    internal static readonly Guid MEDIASUBTYPE_IEEE_FLOAT = new("00000003-0000-0010-8000-00aa00389b71");

    // Dos colas separadas para jamás bloquear hilos RT ni descartar eventos críticos de control
    private static readonly ConcurrentQueue<byte[]> ControlOutQueue = new();
    private static readonly ConcurrentQueue<byte[]> PcmOutQueue = new();
    private static readonly SemaphoreSlim OutSignal = new(0);
    private static int _pcmQueuedCount;
    private static volatile bool _stdoutStopped;
    private static volatile bool _comOpen;

    private static Stream _stdout = Stream.Null;
    private static Stream _stdin = Stream.Null;

    private static void Log(string msg)
    {
        Console.Error.WriteLine($"[{DateTime.Now:HH:mm:ss.fff}] [AudioIO] {msg}");
    }

    /// <summary>
    /// Encola un frame binario con magic bytes `0x54 0x47`.
    /// - Mensajes de control (`SERIAL`, `STATUS`, `PLAYBACK_*`): cola prioritaria sin bloqueo ni descarte.
    /// - `PCM_IN`: cola acotada con política drop-oldest (0 ms de espera en hilo WASAPI real-time).
    /// </summary>
    private static void SendFrame(byte type, byte lane, byte[] payload, int count = -1)
    {
        if (_stdoutStopped) return;
        int len = count >= 0 ? count : payload.Length;
        byte[] packet = new byte[8 + len];
        packet[0] = MAGIC_0;
        packet[1] = MAGIC_1;
        packet[2] = type;
        packet[3] = lane;
        BitConverter.TryWriteBytes(packet.AsSpan(4, 4), (uint)len);
        if (len > 0) Buffer.BlockCopy(payload, 0, packet, 8, len);

        if (type == MSG_PCM_IN)
        {
            PcmOutQueue.Enqueue(packet);
            int cur = Interlocked.Increment(ref _pcmQueuedCount);
            if (cur > MAX_PCM_IN_QUEUE && PcmOutQueue.TryDequeue(out _))
            {
                Interlocked.Decrement(ref _pcmQueuedCount);
            }
            else
            {
                OutSignal.Release();
            }
        }
        else
        {
            ControlOutQueue.Enqueue(packet);
            OutSignal.Release();
        }
    }

    private static void SendJson(byte type, byte lane, object obj)
    {
        byte[] bytes = JsonSerializer.SerializeToUtf8Bytes(obj);
        SendFrame(type, lane, bytes);
    }

    private static void SendPlaybackAborted(byte lane, string utteranceId, string reason, int playedMs)
    {
        SendJson(MSG_PLAYBACK_ABORTED, lane, new
        {
            lane,
            utteranceId,
            reason,
            playedMs,
            tsMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
        });
    }

    /// <summary>
    /// Construye determinísticamente 20 ms (480 muestras @ 24 kHz = 960 bytes) de dither triangular TPDF a -65 dBFS
    /// (pico ±18 unidades PCM16 con fade-in coseno elevado de 4 ms / 96 muestras) para abrir el expansor VOX de HME J7
    /// antes de la primera consonante oclusiva sin generar clic ni tono audible.
    /// </summary>
    private static byte[] BuildHmeVoxPrimerPcm24k()
    {
        byte[] buf = new byte[HME_VOX_PRIMER_SAMPLES_24K * 2];
        uint rng = 0x54471700u;
        static double NextUnit(ref uint s)
        {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            return (s & 0x00FFFFFFu) / (double)0x00FFFFFFu;
        }

        short maxAbs = 0;
        int maxIdx = HME_VOX_PRIMER_FADEIN_SAMPLES_24K;
        for (int i = 0; i < HME_VOX_PRIMER_SAMPLES_24K; i++)
        {
            double tpdf = NextUnit(ref rng) - NextUnit(ref rng); // [-1.0, +1.0] distribución triangular
            double env = i < HME_VOX_PRIMER_FADEIN_SAMPLES_24K
                ? 0.5 * (1.0 - Math.Cos(Math.PI * i / HME_VOX_PRIMER_FADEIN_SAMPLES_24K))
                : 1.0;
            int val = (int)Math.Round(tpdf * HME_VOX_PRIMER_PEAK_PCM16 * env);
            short clamped = (short)Math.Clamp(val, -HME_VOX_PRIMER_PEAK_PCM16, HME_VOX_PRIMER_PEAK_PCM16);
            if (i >= HME_VOX_PRIMER_FADEIN_SAMPLES_24K && Math.Abs((int)clamped) > maxAbs)
            {
                maxAbs = (short)Math.Abs((int)clamped);
                maxIdx = i;
            }
            BitConverter.TryWriteBytes(buf.AsSpan(i * 2, 2), clamped);
        }
        if (maxAbs < HME_VOX_PRIMER_PEAK_PCM16)
        {
            short cur = BitConverter.ToInt16(buf, maxIdx * 2);
            short target = cur < 0 ? (short)(-HME_VOX_PRIMER_PEAK_PCM16) : (short)HME_VOX_PRIMER_PEAK_PCM16;
            BitConverter.TryWriteBytes(buf.AsSpan(maxIdx * 2, 2), target);
        }
        return buf;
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

        // Hilo escritor dedicado: drena SIEMPRE toda la cola de control antes que PCM_IN
        var stdoutThread = new Thread(() =>
        {
            try
            {
                while (!cts.IsCancellationRequested)
                {
                    OutSignal.Wait(cts.Token);
                    bool wroteControl = false;
                    while (ControlOutQueue.TryDequeue(out byte[]? ctrl))
                    {
                        _stdout.Write(ctrl, 0, ctrl.Length);
                        wroteControl = true;
                    }
                    if (wroteControl) _stdout.Flush();

                    int drainedPcm = 0;
                    while (drainedPcm < 8 && ControlOutQueue.IsEmpty && PcmOutQueue.TryDequeue(out byte[]? pcm))
                    {
                        Interlocked.Decrement(ref _pcmQueuedCount);
                        _stdout.Write(pcm, 0, pcm.Length);
                        drainedPcm++;
                    }
                    if (drainedPcm > 0) _stdout.Flush();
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
        var serialState = new SerialVehicleMonitor(
            invertCts, invertDsr, invertDcd,
            VEHICLE_ARRIVE_DEBOUNCE_MS, VEHICLE_DEPART_DEBOUNCE_MS, CTS_RELEASE_HOLD_MS, CTS_ASSERT_DEBOUNCE_MS);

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
            onPlaybackAborted: (lane, utteranceId, reason, playedMs) => SendPlaybackAborted(lane, utteranceId, reason, playedMs)
        );
        audioManager.Start(cts.Token);

        Thread? serialThread = null;
        if (!noCom && !string.IsNullOrWhiteSpace(comPort))
        {
            serialThread = new Thread(() =>
            {
                RunSerialLoop(comPort!, serialState, audioManager, ctsProtectLane1, ctsProtectLane2, cts.Token);
            })
            {
                IsBackground = true,
                Name = "COM3-Monitor"
            };
            serialThread.Start();
        }

        var statusThread = new Thread(() =>
        {
            while (!cts.IsCancellationRequested)
            {
                Thread.Sleep(250);
                if (cts.IsCancellationRequested) break;
                SendStatus(audioManager, comPort ?? "", noCom, _comOpen, noAudio, serialState, sw.ElapsedMilliseconds);
            }
        })
        {
            IsBackground = true,
            Name = "Status-Heartbeat"
        };
        statusThread.Start();

        // Bucle principal de lectura de comandos binarios con sincronización por Magic Bytes `0x54 0x47`
        try
        {
            byte[] restHdr = new byte[6];
            while (!cts.IsCancellationRequested)
            {
                if (!ReadUntilMagic(_stdin))
                {
                    Log("stdin closed by parent process -> clean exit.");
                    break;
                }
                if (!ReadExact(_stdin, restHdr, 6))
                {
                    Log("stdin EOF mid-header -> clean exit.");
                    break;
                }
                byte cmd = restHdr[0];
                byte lane = restHdr[1];
                uint len = BitConverter.ToUInt32(restHdr, 2);
                if (len > 4 * 1024 * 1024)
                {
                    Log($"Invalid frame length {len} -> resyncing.");
                    continue;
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
                            bool blockedByCts = serialState.HeadsetTalkActive &&
                                                ((lane == 1 && ctsProtectLane1) || (lane == 2 && ctsProtectLane2));
                            // v1.7.0 (§A.1): JAMÁS hacer break silencioso cuando blockedByCts o !IsPlaying:
                            // todo CMD_UTTERANCE_END garantiza una respuesta terminal en ControlOutQueue.
                            if (blockedByCts || !audioManager.IsPlaying(lane) || !audioManager.MarkUtteranceEnd(lane, uttId))
                            {
                                bool ctsNow = blockedByCts || (serialState.HeadsetTalkActive &&
                                              ((lane == 1 && ctsProtectLane1) || (lane == 2 && ctsProtectLane2)));
                                SendPlaybackAborted(lane, uttId, ctsNow ? "cts_headset" : "flush", 0);
                                break;
                            }
                        }
                        break;
                    case CMD_PING:
                        SendStatus(audioManager, comPort ?? "", noCom, _comOpen, noAudio, serialState, sw.ElapsedMilliseconds);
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
            _stdoutStopped = true;
            cts.Cancel();
            audioManager.Dispose();
            try { stdoutThread.Join(500); } catch { }
            Log("TegKoreAudioIO v1.2 stopped cleanly.");
        }

        return 0;
    }

    private static bool ReadUntilMagic(Stream s)
    {
        int prev = -1;
        while (true)
        {
            int b = s.ReadByte();
            if (b < 0) return false;
            if (prev == MAGIC_0 && b == MAGIC_1) return true;
            prev = b;
        }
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

        var snap = serial.GetSnapshot();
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
            headsetTalkActive = snap.HeadsetTalkActive,
            car1Present = snap.Car1Present,
            car2Present = snap.Car2Present,
            uptimeSec = (int)(uptimeMs / 1000)
        });
    }

    private static void RunSerialLoop(
        string comPort,
        SerialVehicleMonitor monitor,
        WasapiAudioSupervisor audio,
        bool ctsProtectLane1,
        bool ctsProtectLane2,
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
                // Settling delay eléctrico FTDI/HME para evitar falsos transitorios al levantar DTR/RTS
                Thread.Sleep(COM_OPEN_SETTLE_MS);
                _comOpen = true;
                Log($"Serial {comPort} opened (DTR=true, RTS=true, settled {COM_OPEN_SETTLE_MS}ms) — polling HME J1 every {COM_POLL_INTERVAL_MS}ms (ctsProtect L1={ctsProtectLane1}, L2={ctsProtectLane2}).");

                bool sentInitial = false;
                while (!ct.IsCancellationRequested && port.IsOpen)
                {
                    bool rawCts = port.CtsHolding;
                    bool rawDsr = port.DsrHolding;
                    bool rawDcd = port.CDHolding;

                    var delta = monitor.ApplySample(rawCts, rawDsr, rawDcd, clock.ElapsedMilliseconds);

                    if (delta.TransientCtsSpikeMs > 0)
                    {
                        Log($"[DEBUG] Ignored transient COM3 CTS glitch ({delta.TransientCtsSpikeMs}ms < {CTS_ASSERT_DEBOUNCE_MS}ms) — 0 audio interruption.");
                    }

                    if (delta.HeadsetTalkBecameActive)
                    {
                        if (ctsProtectLane1) audio.Flush(1, "cts_headset");
                        if (ctsProtectLane2) audio.Flush(2, "cts_headset");
                        Log($"HARDWARE FAIL-SAFE: CTS /A1 Talk ACTIVE (>={CTS_ASSERT_DEBOUNCE_MS}ms sustained) -> FLUSH_OUT (L1={ctsProtectLane1}, L2={ctsProtectLane2}) immediately.");
                    }

                    if (delta.Changed || !sentInitial)
                    {
                        sentInitial = true;
                        var snap = monitor.GetSnapshot();
                        SendJson(MSG_SERIAL_EVENT, 0, new
                        {
                            comPort,
                            cts = rawCts,
                            dsr = rawDsr,
                            dcd = rawDcd,
                            headsetTalkActive = snap.HeadsetTalkActive,
                            car1Present = snap.Car1Present,
                            car2Present = snap.Car2Present,
                            tsMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                        });
                    }

                    Thread.Sleep(COM_POLL_INTERVAL_MS);
                }
            }
            catch (Exception ex)
            {
                _comOpen = false;
                // Si el puerto cae mientras CTS estaba activo, liberar HeadsetTalkActive para no bloquear Kora indefinidamente
                if (monitor.OnPortLost())
                {
                    var snap = monitor.GetSnapshot();
                    SendJson(MSG_SERIAL_EVENT, 0, new
                    {
                        comPort,
                        cts = false,
                        dsr = false,
                        dcd = false,
                        headsetTalkActive = snap.HeadsetTalkActive,
                        car1Present = snap.Car1Present,
                        car2Present = snap.Car2Present,
                        tsMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                    });
                }
                Log($"Serial {comPort} error ({ex.Message}) — retrying in 3s...");
                for (int i = 0; i < 30 && !ct.IsCancellationRequested; i++) Thread.Sleep(100);
            }
            finally
            {
                _comOpen = false;
                try { if (port?.IsOpen == true) port.Close(); port?.Dispose(); } catch { }
            }
        }
    }

    private static MMDevice? FindWasapiDevice(DataFlow flow, string filter, bool fallbackDefault)
    {
        MMDevice? matched = null;
        try
        {
            using var en = new MMDeviceEnumerator();
            var list = en.EnumerateAudioEndPoints(flow, DeviceState.Active);
            foreach (var dev in list)
            {
                if (matched == null && dev.FriendlyName.IndexOf(filter, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    matched = dev;
                }
                else
                {
                    // Liberar los COM wrappers de MMDevice que no se van a utilizar
                    dev.Dispose();
                }
            }
            if (matched != null) return matched;
            if (fallbackDefault)
            {
                try { return en.GetDefaultAudioEndpoint(flow, Role.Multimedia); }
                catch { return null; }
            }
        }
        catch (Exception ex)
        {
            matched?.Dispose();
            Log($"MMDeviceEnumerator error ({flow}): {ex.Message}");
        }
        return null;
    }

    private static int PrintDeviceInventory()
    {
        using var en = new MMDeviceEnumerator();
        var capList = en.EnumerateAudioEndPoints(DataFlow.Capture, DeviceState.Active);
        var captures = new List<object>();
        foreach (var d in capList)
        {
            try
            {
                var fmt = d.AudioClient.MixFormat;
                var sub = fmt is WaveFormatExtensible wfe ? wfe.SubFormat.ToString() : fmt.Encoding.ToString();
                captures.Add(new { name = d.FriendlyName, id = d.ID, rate = fmt.SampleRate, channels = fmt.Channels, encoding = fmt.Encoding.ToString(), bits = fmt.BitsPerSample, subFormat = sub });
            }
            finally { d.Dispose(); }
        }
        var renList = en.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active);
        var renders = new List<object>();
        foreach (var d in renList)
        {
            try
            {
                var fmt = d.AudioClient.MixFormat;
                var sub = fmt is WaveFormatExtensible wfe ? wfe.SubFormat.ToString() : fmt.Encoding.ToString();
                renders.Add(new { name = d.FriendlyName, id = d.ID, rate = fmt.SampleRate, channels = fmt.Channels, encoding = fmt.Encoding.ToString(), bits = fmt.BitsPerSample, subFormat = sub });
            }
            finally { d.Dispose(); }
        }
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
    /// Determina si un WaveFormat WASAPI es IEEE Float 32-bit, incluyendo `WaveFormatExtensible` con
    /// `SubFormat == MEDIASUBTYPE_IEEE_FLOAT` (el formato que devuelven el 100% de dispositivos WASAPI Shared en Win11).
    /// </summary>
    internal static bool IsIeeeFloat32Format(WaveFormat wf)
    {
        if (wf.BitsPerSample != 32) return false;
        if (wf.Encoding == WaveFormatEncoding.IeeeFloat) return true;
        if (wf.Encoding == WaveFormatEncoding.Extensible && wf is WaveFormatExtensible wfe)
        {
            return wfe.SubFormat == MEDIASUBTYPE_IEEE_FLOAT;
        }
        return false;
    }

    /// <summary>
    /// Extrae canales L (Torre 1) y R (Torre 2) soportando `WaveFormatExtensible` IEEE_FLOAT 32-bit,
    /// PCM 16/24/32-bit, y garantizando aislamiento estéreo (en Mono jamás clona L sobre R).
    /// </summary>
    internal static void ExtractChannelsFloat(byte[] buffer, int bytesRecorded, WaveFormat wf, out float[] chL, out float[] chR)
    {
        int ch = Math.Max(1, wf.Channels);
        int bps = wf.BitsPerSample / 8;
        int frameBytes = Math.Max(1, ch * bps);
        int frames = bytesRecorded / frameBytes;
        chL = new float[frames];
        chR = new float[frames];

        if (IsIeeeFloat32Format(wf))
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
    /// Supervisor 24/7 de dispositivos WASAPI (auto-reconexión ante hot-plug USB o boot-race de Audiosrv)
    /// con guardas estrictas `ReferenceEquals` + `_disposed` (cero bucles infinitos de reconexión).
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
        private MMDevice? _captureDevice;
        private MMDevice? _renderDevice;
        private DualLaneStereoRenderer? _renderer;
        private Thread? _watchdogThread;
        private volatile bool _captureNeedsReconnect;
        private volatile bool _renderNeedsReconnect;
        private volatile bool _disposed;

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
                while (!ct.IsCancellationRequested && !_disposed)
                {
                    for (int i = 0; i < 20 && !ct.IsCancellationRequested && !_disposed; i++) Thread.Sleep(100);
                    if (ct.IsCancellationRequested || _disposed) break;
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
                if (_disposed) return;
                var prevCap = _wasapiIn;
                _wasapiIn = null;
                if (prevCap != null)
                {
                    try { prevCap.StopRecording(); } catch { }
                    try { prevCap.Dispose(); } catch { }
                }
                try { _captureDevice?.Dispose(); } catch { }
                _captureDevice = null;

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
                    string fmtDesc = IsIeeeFloat32Format(wf) ? "IeeeFloat32" : $"{wf.Encoding}{wf.BitsPerSample}";
                    if (wf.Channels < 2)
                    {
                        Log($"WARNING: Capture device '{CaptureDeviceName}' is {wf.Channels}ch (MONO). Lane 2 isolation enforced (R silenced).");
                    }
                    Log($"WASAPI Capture attached: '{CaptureDeviceName}' ({wf.SampleRate}Hz {wf.Channels}ch {fmtDesc}, WdlResampler sinc -> 16kHz)");

                    // Resamplers locales por instancia de captura (cero contaminación entre reconexiones)
                    var downL = new WdlCaptureResampler(wf.SampleRate, TARGET_IN_RATE, TARGET_IN_CHUNK_SAMPLES);
                    var downR = new WdlCaptureResampler(wf.SampleRate, TARGET_IN_RATE, TARGET_IN_CHUNK_SAMPLES);

                    cap.DataAvailable += (_, e) =>
                    {
                        if (_disposed || !ReferenceEquals(_wasapiIn, cap) || e.BytesRecorded <= 0) return;
                        ExtractChannelsFloat(e.Buffer, e.BytesRecorded, wf, out float[] chL, out float[] chR);
                        LastRmsL = ComputeRms(chL);
                        LastRmsR = ComputeRms(chR);

                        if (_captureLane1)
                        {
                            foreach (var pcmBytes in downL.Push(chL))
                            {
                                _onPcmIn(1, pcmBytes);
                            }
                        }
                        if (_captureLane2 && wf.Channels >= 2)
                        {
                            foreach (var pcmBytes in downR.Push(chR))
                            {
                                _onPcmIn(2, pcmBytes);
                            }
                        }
                    };
                    cap.RecordingStopped += (_, e) =>
                    {
                        // Solo marcar reconexión si ESTE objeto sigue siendo el activo (evita bucle infinito al reconectar)
                        if (_disposed || !ReferenceEquals(_wasapiIn, cap)) return;
                        CaptureOk = false;
                        _captureNeedsReconnect = true;
                        Log($"WASAPI Capture stopped ({e.Exception?.Message ?? "device disconnected"}) -> supervisor will reconnect.");
                    };
                    _captureDevice = captureDev;
                    _wasapiIn = cap;
                    cap.StartRecording();
                    CaptureOk = true;
                }
                catch (Exception ex)
                {
                    _wasapiIn = null;
                    try { captureDev.Dispose(); } catch { }
                    _captureDevice = null;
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
                if (_disposed) return;
                if (_renderer != null)
                {
                    _renderer.Flush(0, "device_reset");
                }
                var prevOut = _wasapiOut;
                _wasapiOut = null;
                if (prevOut != null)
                {
                    try { prevOut.Stop(); } catch { }
                    try { prevOut.Dispose(); } catch { }
                }
                try { _renderDevice?.Dispose(); } catch { }
                _renderDevice = null;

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

                    AudioClient? activeAudioClient = null;
                    var ren = new DualLaneStereoRenderer(
                        outRate,
                        _onPlaybackDone,
                        _onPlaybackAborted,
                        () =>
                        {
                            try { return activeAudioClient?.CurrentPadding ?? 0; }
                            catch { return 0; }
                        });
                    var output = new WasapiOut(renderDev, AudioClientShareMode.Shared, false, WASAPI_LATENCY_MS);
                    output.PlaybackStopped += (_, e) =>
                    {
                        if (_disposed || !ReferenceEquals(_wasapiOut, output)) return;
                        RenderOk = false;
                        _renderNeedsReconnect = true;
                        ren.Flush(0, "device_reset");
                        Log($"WASAPI Render stopped ({e.Exception?.Message ?? "device disconnected"}) -> supervisor will reconnect.");
                    };
                    _renderDevice = renderDev;
                    _renderer = ren;
                    _wasapiOut = output;
                    output.Init(ren);
                    activeAudioClient = typeof(WasapiOut)
                        .GetField("audioClient", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)
                        ?.GetValue(output) as AudioClient;
                    output.Play();
                    RenderOk = true;
                    Log($"WASAPI Render attached: '{RenderDeviceName}' ({outRate}Hz {mixFmt.Channels}ch WdlResampler push 24k->{outRate} -> L=Torre1 / R=Torre2)");
                }
                catch (Exception ex)
                {
                    _wasapiOut = null;
                    try { renderDev.Dispose(); } catch { }
                    _renderDevice = null;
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
        public bool MarkUtteranceEnd(byte lane, string utteranceId) => _renderer?.MarkUtteranceEnd(lane, utteranceId) ?? false;
        public void Flush(byte lane, string reason) => _renderer?.Flush(lane, reason);

        public void Dispose()
        {
            _disposed = true;
            lock (_lifecycleLock)
            {
                var cap = _wasapiIn; _wasapiIn = null;
                var ren = _wasapiOut; _wasapiOut = null;
                try { cap?.StopRecording(); cap?.Dispose(); } catch { }
                try { ren?.Stop(); ren?.Dispose(); } catch { }
                try { _captureDevice?.Dispose(); } catch { }
                try { _renderDevice?.Dispose(); } catch { }
                _captureDevice = null;
                _renderDevice = null;
                CaptureOk = false;
                RenderOk = false;
            }
        }
    }

    /// <summary>
    /// Remuestreador profesional de captura (nativeRate -> 16 kHz PCM16 mono) usando `NAudio.Dsp.WdlResampler`
    /// directamente en `SetFeedMode(true)` (modo push continuo: 0 clicks, 0 deriva y &gt;40 dB anti-aliasing en 14 kHz).
    /// </summary>
    internal sealed class WdlCaptureResampler
    {
        private readonly int _inRate;
        private readonly int _outRate;
        private readonly int _chunkSamples;
        private readonly WdlResampler? _resampler;
        private float[] _scratchOut;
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
                _resampler = new WdlResampler();
                _resampler.SetMode(interp: true, filtercnt: 2, sinc: true, sinc_size: 64, sinc_interpsize: 32);
                _resampler.SetFilterParms(0.693f, 0.707f);
                _resampler.SetFeedMode(true);
                _resampler.SetRates(inputRate, outputRate);
            }
        }

        public List<byte[]> Push(float[] input)
        {
            var ready = new List<byte[]>();
            if (input.Length == 0) return ready;

            if (_resampler == null)
            {
                AppendFloatSamples(input, input.Length, ready);
                return ready;
            }

            _resampler.ResamplePrepare(input.Length, 1, out float[] inBuf, out int inOff);
            Array.Copy(input, 0, inBuf, inOff, input.Length);

            int maxOut = (int)Math.Ceiling(input.Length * (double)_outRate / _inRate) + 128;
            if (_scratchOut.Length < maxOut) _scratchOut = new float[maxOut];

            int produced = _resampler.ResampleOut(_scratchOut, 0, input.Length, maxOut, 1);
            if (produced > 0)
            {
                AppendFloatSamples(_scratchOut, produced, ready);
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
    /// Remuestreador continuo de salida (24 kHz mono -> tasa nativa WASAPI 44.1/48 kHz) usando `NAudio.Dsp.WdlResampler`
    /// directamente en `SetFeedMode(true)` -> 0 clicks en chunks arbitrarios y 0 deriva de muestras.
    /// </summary>
    internal sealed class WdlPlaybackResampler
    {
        private readonly int _inRate;
        private readonly int _outRate;
        private readonly WdlResampler? _resampler;

        public WdlPlaybackResampler(int inputRate, int outputRate)
        {
            _inRate = inputRate;
            _outRate = outputRate;
            if (inputRate != outputRate)
            {
                _resampler = new WdlResampler();
                _resampler.SetMode(interp: true, filtercnt: 2, sinc: false, sinc_size: 64, sinc_interpsize: 32);
                _resampler.SetFilterParms(0.693f, 0.707f);
                _resampler.SetFeedMode(true);
                _resampler.SetRates(inputRate, outputRate);
            }
        }

        public void Reset()
        {
            _resampler?.Reset(0.0);
        }

        public float[] ResamplePcm16(byte[] pcm16Bytes)
        {
            int inSamples = pcm16Bytes.Length / 2;
            if (inSamples <= 0) return Array.Empty<float>();

            if (_resampler == null)
            {
                float[] direct = new float[inSamples];
                for (int i = 0; i < inSamples; i++) direct[i] = BitConverter.ToInt16(pcm16Bytes, i * 2) / 32768f;
                return direct;
            }

            _resampler.ResamplePrepare(inSamples, 1, out float[] inBuf, out int inOff);
            for (int i = 0; i < inSamples; i++)
            {
                inBuf[inOff + i] = BitConverter.ToInt16(pcm16Bytes, i * 2) / 32768f;
            }

            int maxOut = (int)Math.Ceiling(inSamples * (double)_outRate / _inRate) + 128;
            float[] tmp = new float[maxOut];
            int produced = _resampler.ResampleOut(tmp, 0, inSamples, maxOut, 1);
            if (produced <= 0) return Array.Empty<float>();
            if (produced == tmp.Length) return tmp;
            float[] exact = new float[produced];
            Array.Copy(tmp, 0, exact, 0, produced);
            return exact;
        }
    }

    internal sealed class DualLaneStereoRenderer : IWaveProvider
    {
        private sealed class LaneQueue
        {
            public readonly object Lock = new();
            public readonly object ResampleLock = new();
            public readonly Queue<float[]> Blocks = new();
            public readonly WdlPlaybackResampler Resampler;
            public int QueuedSamples;
            public float[]? Current;
            public int CurrentOffset;
            public float LastOutputSample;
            public string? PendingEndUtteranceId;
            public int TailSamplesRemaining;
            public bool DrainingTail;
            public long PlayedSamples;
            public long FlushGeneration;
            public bool Playing;
            public bool FadingOut;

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
        private readonly Func<int>? _getHardwarePaddingFrames;
        private readonly LaneQueue _lane1;
        private readonly LaneQueue _lane2;

        public WaveFormat WaveFormat { get; }

        public DualLaneStereoRenderer(
            int outSampleRate,
            Action<byte, string, int> onPlaybackDone,
            Action<byte, string, string, int> onPlaybackAborted,
            Func<int>? getHardwarePaddingFrames = null)
        {
            _outRate = outSampleRate;
            _tailSamples = (int)(outSampleRate * (HME_PLAYBACK_TAIL_MS / 1000.0));
            _fadeOutSamples = Math.Max(32, (int)(outSampleRate * (FLUSH_FADEOUT_MS / 1000.0)));
            _maxQueuedSamples = outSampleRate * MAX_QUEUE_SECONDS;
            _onPlaybackDone = onPlaybackDone;
            _onPlaybackAborted = onPlaybackAborted;
            _getHardwarePaddingFrames = getHardwarePaddingFrames;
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

            // Capturar generación antes de remuestrear para descartar chunks obsoletos si COM3/Flush corre en paralelo
            // y detectar transición idle -> playing para anteponer 20 ms (-65 dBFS) de primer HME VOX (§A.2).
            long genBefore;
            bool prependVoxPrimer;
            lock (q.Lock)
            {
                genBefore = q.FlushGeneration;
                prependVoxPrimer = !q.Playing && q.Blocks.Count == 0;
            }

            byte[] pcmToResample = pcm16Bytes;
            if (prependVoxPrimer)
            {
                pcmToResample = new byte[HmeVoxPrimerPcm24k.Length + pcm16Bytes.Length];
                Buffer.BlockCopy(HmeVoxPrimerPcm24k, 0, pcmToResample, 0, HmeVoxPrimerPcm24k.Length);
                Buffer.BlockCopy(pcm16Bytes, 0, pcmToResample, HmeVoxPrimerPcm24k.Length, pcm16Bytes.Length);
            }

            // Remuestreo FUERA de `q.Lock` (no bloquea jamás el hilo real-time WASAPI Read)
            float[] resampled;
            lock (q.ResampleLock)
            {
                resampled = q.Resampler.ResamplePcm16(pcmToResample);
            }
            if (resampled.Length == 0) return;

            lock (q.Lock)
            {
                if (q.FlushGeneration != genBefore) return;
                while (q.QueuedSamples + resampled.Length > _maxQueuedSamples && q.Blocks.Count > 0)
                {
                    var dropped = q.Blocks.Dequeue();
                    q.QueuedSamples -= dropped.Length;
                }
                q.Blocks.Enqueue(resampled);
                q.QueuedSamples += resampled.Length;
                q.DrainingTail = false;
                q.Playing = true;
                q.FadingOut = false;
            }
        }

        public bool MarkUtteranceEnd(byte lane, string utteranceId)
        {
            var q = lane == 2 ? _lane2 : _lane1;
            lock (q.Lock)
            {
                if (!q.Playing) return false;
                q.PendingEndUtteranceId = utteranceId;
                q.DrainingTail = false;
                q.TailSamplesRemaining = _tailSamples;
                return true;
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

            // Invalidar de inmediato cualquier chunk TTS en vuelo antes de reiniciar el resampler
            lock (q.Lock)
            {
                q.FlushGeneration++;
            }

            lock (q.ResampleLock)
            {
                q.Resampler.Reset();
            }

            lock (q.Lock)
            {
                // Solo notificar aborto si había audio real activo (jamás emitir doble aborto durante el fade-out)
                if (q.Playing || q.PendingEndUtteranceId != null || q.Blocks.Count > 0 || (q.Current != null && !q.FadingOut))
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
                q.DrainingTail = false;
                q.PlayedSamples = 0;
                q.Playing = false;
                q.FadingOut = false;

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
                    q.FadingOut = true;
                }
            }

            if (shouldNotifyAbort)
            {
                _onPlaybackAborted(laneNum, abortedUtt ?? "", reason, abortedMs);
            }
        }

        public int Read(byte[] buffer, int offset, int count)
        {
            int frames = count / 8;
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
                            q.FadingOut = false;
                        }
                        else
                        {
                            q.Current = null;
                            q.FadingOut = false;
                            break;
                        }
                    }
                    int take = Math.Min(frames - idx, q.Current.Length - q.CurrentOffset);
                    Array.Copy(q.Current, q.CurrentOffset, result, idx, take);
                    q.CurrentOffset += take;
                    if (q.Playing) q.PlayedSamples += take;
                    idx += take;
                }

                // Usar result[frames - 1] (NO result[idx - 1]) para que en silencio real sea 0.0f y no genere POP en Flush
                q.LastOutputSample = frames > 0 ? result[frames - 1] : 0f;

                if (q.Current == null && q.Blocks.Count == 0 && q.PendingEndUtteranceId != null)
                {
                    if (!q.DrainingTail)
                    {
                        q.DrainingTail = true;
                        int hwPad = _getHardwarePaddingFrames != null
                            ? Math.Clamp(_getHardwarePaddingFrames(), 0, _outRate / 5)
                            : 0;
                        q.TailSamplesRemaining = _tailSamples + hwPad;
                    }
                    int silentFrames = frames - idx;
                    q.TailSamplesRemaining -= Math.Max(1, silentFrames);
                    if (q.TailSamplesRemaining <= 0)
                    {
                        finishedUtt = q.PendingEndUtteranceId;
                        finishedMs = (int)(q.PlayedSamples * 1000L / _outRate);
                        q.PendingEndUtteranceId = null;
                        q.TailSamplesRemaining = 0;
                        q.DrainingTail = false;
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
        public int TransientCtsSpikeMs { get; init; }
    }

    internal readonly struct SerialSnapshot
    {
        public bool HeadsetTalkActive { get; init; }
        public bool? Car1Present { get; init; }
        public bool? Car2Present { get; init; }
    }

    internal sealed class SerialVehicleMonitor
    {
        private readonly object _lock = new();
        private readonly bool _invertCts;
        private readonly bool _invertDsr;
        private readonly bool _invertDcd;
        private readonly int _arriveMs;
        private readonly int _departMs;
        private readonly int _ctsReleaseHoldMs;
        private readonly int _ctsAssertDebounceMs;

        private bool _headsetTalkActive;
        private long _ctsHighSinceMs = -1;
        private long _ctsLowSinceMs = -1;
        private bool? _car1Present;
        private bool? _car2Present;

        private bool? _car1Cand;
        private long _car1CandSince;
        private bool? _car2Cand;
        private long _car2CandSince;

        public bool HeadsetTalkActive { get { lock (_lock) return _headsetTalkActive; } }
        public bool? Car1Present { get { lock (_lock) return _car1Present; } }
        public bool? Car2Present { get { lock (_lock) return _car2Present; } }

        public SerialSnapshot GetSnapshot()
        {
            lock (_lock)
            {
                return new SerialSnapshot
                {
                    HeadsetTalkActive = _headsetTalkActive,
                    Car1Present = _car1Present,
                    Car2Present = _car2Present
                };
            }
        }

        public SerialVehicleMonitor(
            bool invertCts,
            bool invertDsr,
            bool invertDcd,
            int arriveMs,
            int departMs,
            int ctsReleaseHoldMs = 250,
            int ctsAssertDebounceMs = 120)
        {
            _invertCts = invertCts;
            _invertDsr = invertDsr;
            _invertDcd = invertDcd;
            _arriveMs = arriveMs;
            _departMs = departMs;
            _ctsReleaseHoldMs = ctsReleaseHoldMs;
            _ctsAssertDebounceMs = Math.Max(0, ctsAssertDebounceMs);
        }

        /// <summary>Limpia HeadsetTalkActive si COM3 se desconecta (preservando Car1/Car2 para no romper debounce al reconectar).</summary>
        public bool OnPortLost()
        {
            lock (_lock)
            {
                _ctsHighSinceMs = -1;
                _ctsLowSinceMs = -1;
                if (_headsetTalkActive)
                {
                    _headsetTalkActive = false;
                    return true;
                }
                return false;
            }
        }

        public SerialDelta ApplySample(bool rawCts, bool rawDsr, bool rawDcd, long nowMs)
        {
            lock (_lock)
            {
                bool changed = false;
                bool talkBecameActive = false;
                int transientSpikeMs = 0;

                // v1.7.0 (§A.3): CTS rising-edge debounce (>= 120 ms continuos antes de activar HeadsetTalkActive)
                // + liberación con hold anti-rebote (250 ms), filtrando picos inductivos de 0-20 ms con 0 cortes.
                bool talkSample = _invertCts ? !rawCts : rawCts;
                if (talkSample)
                {
                    _ctsLowSinceMs = -1;
                    if (!_headsetTalkActive)
                    {
                        if (_ctsAssertDebounceMs <= 0)
                        {
                            _headsetTalkActive = true;
                            _ctsHighSinceMs = -1;
                            talkBecameActive = true;
                            changed = true;
                        }
                        else if (_ctsHighSinceMs < 0)
                        {
                            _ctsHighSinceMs = nowMs;
                        }
                        else if (nowMs - _ctsHighSinceMs >= _ctsAssertDebounceMs)
                        {
                            _headsetTalkActive = true;
                            _ctsHighSinceMs = -1;
                            talkBecameActive = true;
                            changed = true;
                        }
                    }
                }
                else if (!_headsetTalkActive)
                {
                    if (_ctsHighSinceMs >= 0)
                    {
                        transientSpikeMs = (int)Math.Max(1L, nowMs - _ctsHighSinceMs);
                        _ctsHighSinceMs = -1;
                    }
                }
                else if (_headsetTalkActive)
                {
                    _ctsHighSinceMs = -1;
                    if (_ctsLowSinceMs < 0)
                    {
                        _ctsLowSinceMs = nowMs;
                    }
                    else if (nowMs - _ctsLowSinceMs >= _ctsReleaseHoldMs)
                    {
                        _headsetTalkActive = false;
                        _ctsLowSinceMs = -1;
                        changed = true;
                    }
                }

                bool dsrSample = _invertDsr ? !rawDsr : rawDsr;
                if (UpdateVehicle(ref _car1Cand, ref _car1CandSince, _car1Present, dsrSample, nowMs, out bool nextCar1))
                {
                    _car1Present = nextCar1;
                    changed = true;
                }

                bool dcdSample = _invertDcd ? !rawDcd : rawDcd;
                if (UpdateVehicle(ref _car2Cand, ref _car2CandSince, _car2Present, dcdSample, nowMs, out bool nextCar2))
                {
                    _car2Present = nextCar2;
                    changed = true;
                }

                return new SerialDelta
                {
                    Changed = changed,
                    HeadsetTalkBecameActive = talkBecameActive,
                    TransientCtsSpikeMs = transientSpikeMs
                };
            }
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
    /// Batería de pruebas automáticas reales v1.2:
    /// 1) `WaveFormatExtensible` (Windows 11 WASAPI Shared IEEE_FLOAT 32-bit) decodificado limpio sin estática Int32.
    /// 2) `NAudio.Dsp.WdlResampler` (`SetFeedMode(true)`): anti-aliasing 48k->16k (&gt;35 dB @ 14 kHz) y 44.1k->16k sin deriva.
    /// 3) `WdlPlaybackResampler` 24k->44.1kHz con 50 chunks fragmentados de 512 muestras: 0 clicks (maxDelta &lt; 0.08) + 0 deriva.
    /// 4) Aislamiento L/R, `PLAYBACK_DONE`, `Flush` con fade-out 4 ms sin doble `PLAYBACK_ABORTED`, y cero POP en silencio.
    /// 5) Guardia estéreo (mono jamás clona L en R) + `COM3` debounce + `CTS` release hold 200 ms + `--invert-cts`.
    /// </summary>
    private static int RunSelfTest()
    {
        // 1. WaveFormatExtensible IEEE_FLOAT 32-bit (Windows 11 WASAPI Shared)
        var wfe = WaveFormat.CreateIeeeFloatWaveFormat(48000, 2);
        // Construir explícitamente un WaveFormatExtensible real con Encoding=Extensible y SubFormat=IEEE_FLOAT
        var extFmt = new WaveFormatExtensible(48000, 32, 2);
        // Forzar SubFormat a IEEE_FLOAT mediante reflexión o deserialización binaria exacta de WaveFormatExtensible
        byte[] extBlob = new byte[40];
        using (var ms = new MemoryStream(extBlob))
        using (var bw = new BinaryWriter(ms))
        {
            bw.Write((ushort)0xFFFE); // WAVE_FORMAT_EXTENSIBLE
            bw.Write((ushort)2);      // 2 channels
            bw.Write((uint)48000);    // 48 kHz
            bw.Write((uint)(48000 * 8));
            bw.Write((ushort)8);      // blockAlign
            bw.Write((ushort)32);     // bitsPerSample
            bw.Write((ushort)22);     // cbSize
            bw.Write((ushort)32);     // wValidBitsPerSample
            bw.Write((uint)3);        // dwChannelMask (L|R)
            bw.Write(MEDIASUBTYPE_IEEE_FLOAT.ToByteArray());
        }
        WaveFormat parsedExt;
        var pinned = System.Runtime.InteropServices.GCHandle.Alloc(extBlob, System.Runtime.InteropServices.GCHandleType.Pinned);
        try
        {
            parsedExt = WaveFormat.MarshalFromPtr(pinned.AddrOfPinnedObject());
        }
        finally
        {
            pinned.Free();
        }
        if (parsedExt.Encoding != WaveFormatEncoding.Extensible || !IsIeeeFloat32Format(parsedExt))
            throw new Exception($"WaveFormatExtensible IEEE_FLOAT detection failed (Encoding={parsedExt.Encoding})");

        byte[] extAudio = new byte[16 * 8];
        for (int i = 0; i < 16; i++)
        {
            BitConverter.TryWriteBytes(extAudio.AsSpan(i * 8, 4), 0.25f);
            BitConverter.TryWriteBytes(extAudio.AsSpan(i * 8 + 4, 4), -0.50f);
        }
        ExtractChannelsFloat(extAudio, extAudio.Length, parsedExt, out float[] extL, out float[] extR);
        if (extL.Any(v => MathF.Abs(v - 0.25f) > 0.001f) || extR.Any(v => MathF.Abs(v + 0.50f) > 0.001f))
            throw new Exception($"WaveFormatExtensible IEEE_FLOAT decode corrupted: L[0]={extL[0]}, R[0]={extR[0]}");
        _ = wfe; _ = extFmt;

        // 2. WdlResampler push mode anti-aliasing 48k->16k (1 kHz voz vs 14 kHz fuera de banda)
        var wdlVoice = new WdlCaptureResampler(48000, 16000, 640);
        var sine1k = new float[19200];
        for (int i = 0; i < sine1k.Length; i++) sine1k[i] = MathF.Sin(2f * MathF.PI * 1000f * i / 48000f) * 0.5f;
        var voiceChunks = wdlVoice.Push(sine1k);
        if (voiceChunks.Count < 9 || voiceChunks.Any(c => c.Length != 1280))
            throw new Exception($"WdlCaptureResampler 48k->16k chunks failed: {voiceChunks.Count}");
        double voiceRms = ComputePcm16Rms(voiceChunks[voiceChunks.Count - 1]);

        var wdlAlias = new WdlCaptureResampler(48000, 16000, 640);
        var sine14k = new float[19200];
        for (int i = 0; i < sine14k.Length; i++) sine14k[i] = MathF.Sin(2f * MathF.PI * 14000f * i / 48000f) * 0.5f;
        var aliasChunks = wdlAlias.Push(sine14k);
        double aliasRms = ComputePcm16Rms(aliasChunks[aliasChunks.Count - 1]);
        double attenDb = 20.0 * Math.Log10(Math.Max(1e-6, voiceRms) / Math.Max(1e-6, aliasRms));
        if (attenDb < 35.0)
            throw new Exception($"WdlCaptureResampler anti-aliasing too low: {attenDb:F1} dB");

        // 3. WdlPlaybackResampler 24k -> 44.1k con 50 chunks fragmentados de 512 muestras: CERO clicks y CERO deriva
        var pbRes = new WdlPlaybackResampler(24000, 44100);
        var allOut = new List<float>();
        int globalIdx = 0;
        for (int c = 0; c < 50; c++)
        {
            byte[] chunk = new byte[512 * 2];
            for (int i = 0; i < 512; i++)
            {
                short s = (short)Math.Round(Math.Sin(2.0 * Math.PI * 440.0 * globalIdx++ / 24000.0) * 16384.0);
                BitConverter.TryWriteBytes(chunk.AsSpan(i * 2, 2), s);
            }
            allOut.AddRange(pbRes.ResamplePcm16(chunk));
        }
        double expectedOut = 50 * 512 * 44100.0 / 24000.0;
        double driftPct = Math.Abs(allOut.Count - expectedOut) / expectedOut * 100.0;
        float maxDelta = 0f;
        for (int i = 100; i < allOut.Count; i++)
        {
            maxDelta = MathF.Max(maxDelta, MathF.Abs(allOut[i] - allOut[i - 1]));
        }
        // Paso teórico de 440 Hz @ 44.1 kHz amp=0.5 es 0.5 * 2*pi*440/44100 = 0.0313 (antes era 0.348 = click 11x!)
        if (maxDelta > 0.06f || driftPct > 0.5)
            throw new Exception($"WdlPlaybackResampler 24k->44.1k failed: maxDelta={maxDelta:F4} drift={driftPct:F2}%");

        // 4. DualLaneStereoRenderer: aislamiento L/R, PLAYBACK_DONE, Flush anti-POP sin doble PLAYBACK_ABORTED
        string? doneUtt = null;
        byte doneLane = 0;
        var aborts = new List<(byte lane, string utt, string reason)>();
        var renderer = new DualLaneStereoRenderer(
            44100,
            (ln, id, _) => { doneLane = ln; doneUtt = id; },
            (ln, id, reason, _) => aborts.Add((ln, id, reason))
        );
        byte[] pcm24 = new byte[4800];
        for (int i = 0; i < 2400; i++)
        {
            short v = (short)(Math.Sin(2.0 * Math.PI * 440.0 * i / 24000.0) * 16000);
            BitConverter.TryWriteBytes(pcm24.AsSpan(i * 2, 2), v);
        }
        renderer.EnqueuePcm16Mono24k(1, pcm24);
        renderer.MarkUtteranceEnd(1, "utt-44k-1");
        byte[] outBuf = new byte[4410 * 8];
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
        if (maxL < 0.35f || maxR > 0.0001f || doneLane != 1 || doneUtt != "utt-44k-1")
            throw new Exception($"Stereo/DONE failed: maxL={maxL} maxR={maxR} doneLane={doneLane} doneUtt={doneUtt}");

        // Flush sobre L2 activo -> fade-out 4 ms + exactamente 1 PLAYBACK_ABORTED (un segundo Flush en FadingOut NO emite otro!)
        byte[] dcPcm = new byte[4800];
        for (int i = 0; i < 2400; i++) BitConverter.TryWriteBytes(dcPcm.AsSpan(i * 2, 2), (short)16000);
        renderer.EnqueuePcm16Mono24k(2, dcPcm);
        renderer.MarkUtteranceEnd(2, "utt-lane2-cts");
        byte[] smallBuf = new byte[882 * 8];
        renderer.Read(smallBuf, 0, smallBuf.Length);
        renderer.Flush(2, "cts_headset");
        renderer.Flush(2, "flush"); // segundo flush mientras FadingOut -> NO debe emitir segundo aborto!
        if (aborts.Count(a => a.lane == 2) != 1 || aborts[0].reason != "cts_headset")
            throw new Exception($"Double PLAYBACK_ABORTED guard failed: count={aborts.Count(a => a.lane == 2)}");

        // 5. Guardia estéreo Mono + HME VOX primer 20 ms (-65 dBFS) + COM3 CTS debounce 120 ms + release hold 250 ms
        if (HmeVoxPrimerPcm24k.Length != 960 || BitConverter.ToInt16(HmeVoxPrimerPcm24k, 0) != 0)
            throw new Exception($"HME VOX primer invalid length/fade-in: len={HmeVoxPrimerPcm24k.Length}");
        int primerPeak = 0;
        for (int i = 0; i < HmeVoxPrimerPcm24k.Length; i += 2)
            primerPeak = Math.Max(primerPeak, Math.Abs((int)BitConverter.ToInt16(HmeVoxPrimerPcm24k, i)));
        if (primerPeak != HME_VOX_PRIMER_PEAK_PCM16)
            throw new Exception($"HME VOX primer peak mismatch: {primerPeak} != {HME_VOX_PRIMER_PEAK_PCM16}");
        if (renderer.MarkUtteranceEnd(1, "idle-utt"))
            throw new Exception("MarkUtteranceEnd on idle lane must return false so CMD_UTTERANCE_END emits PLAYBACK_ABORTED");

        var monoFmt = WaveFormat.CreateIeeeFloatWaveFormat(48000, 1);
        byte[] monoBytes = new byte[16 * 4];
        for (int i = 0; i < 16; i++) BitConverter.TryWriteBytes(monoBytes.AsSpan(i * 4, 4), 0.5f);
        ExtractChannelsFloat(monoBytes, monoBytes.Length, monoFmt, out float[] mL, out float[] mR);
        if (mL.Any(v => MathF.Abs(v - 0.5f) > 0.001f) || mR.Any(v => MathF.Abs(v) > 0.0001f))
            throw new Exception("Mono stereo-guard failed");

        var mon = new SerialVehicleMonitor(false, false, false, 800, 2200, 250, 120);
        mon.ApplySample(false, false, false, 0);
        // Pico eléctrico transitorio de 20 ms (< 120 ms) -> ignorado con 0 cortes!
        var dSpikeOn = mon.ApplySample(true, false, false, 20);
        if (dSpikeOn.HeadsetTalkBecameActive || mon.HeadsetTalkActive)
            throw new Exception("CTS transient 0ms spike falsely triggered HeadsetTalkActive");
        var dSpikeOff = mon.ApplySample(false, false, false, 40);
        if (dSpikeOff.TransientCtsSpikeMs != 20 || mon.HeadsetTalkActive)
            throw new Exception($"CTS transient 20ms spike not tracked properly: spikeMs={dSpikeOff.TransientCtsSpikeMs}");
        // Pulso sostenido >= 120 ms -> activa HeadsetTalkActive!
        mon.ApplySample(true, false, false, 100);
        var dMid = mon.ApplySample(true, false, false, 210); // 110 ms < 120 ms -> aún no
        if (dMid.HeadsetTalkBecameActive || mon.HeadsetTalkActive)
            throw new Exception("CTS triggered before 120ms assert debounce");
        var dOn = mon.ApplySample(true, false, false, 220); // 120 ms >= 120 ms -> activa!
        if (!dOn.HeadsetTalkBecameActive || !mon.HeadsetTalkActive)
            throw new Exception("CTS failed to assert at 120ms sustained");
        mon.ApplySample(false, false, false, 300);
        mon.ApplySample(false, false, false, 480); // solo 180 ms bajo < 250 ms hold -> sigue true!
        if (!mon.HeadsetTalkActive) throw new Exception("CTS 250ms release hold released too early");
        mon.ApplySample(false, false, false, 560); // 260 ms >= 250 ms -> libera!
        if (mon.HeadsetTalkActive) throw new Exception("CTS failed to release after 250ms hold");

        Console.WriteLine($"SELF_TEST_OK: wf_extensible_float32, wdl_push_antialiasing({attenDb:F1}dB@14kHz), wdl_24k_44k_zero_clicks(maxDelta={maxDelta:F4},drift={driftPct:F2}%), vox_primer_20ms_-65dBFS, tail_85ms, fadeout_4ms+single_abort, mono_guard, cts_120ms_assert_250ms_hold.");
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
