using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;

namespace ELauncher.Shower
{
    // One encoder per display and format, entirely inside the verified RDP child.
    // The existing private pipe drains packets, never desktop handles.
    internal sealed class AgentVideo
    {
        private const string Library = "ShowerAvc.dll";
        [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
        [DllImport(Library)] private static extern IntPtr OpenAvc(int width, int height, int fps, int kbps);
        [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
        [DllImport(Library)] private static extern int EncodeAvc(IntPtr encoder, IntPtr pixels, int stride, [Out] byte[] bytes, int capacity);
        [DefaultDllImportSearchPaths(DllImportSearchPath.AssemblyDirectory | DllImportSearchPath.System32)]
        [DllImport(Library)] private static extern void CloseAvc(IntPtr encoder);

        private static readonly Dictionary<Guid, AgentVideo> Streams = new Dictionary<Guid, AgentVideo>();
        private readonly Queue<Dictionary<string, object>> packets = new Queue<Dictionary<string, object>>();
        private readonly Stopwatch idle = Stopwatch.StartNew();
        private readonly Guid id;
        private readonly int session;
        private int fps, bitrateKbps;
        private bool refresh;
        private readonly bool avc;
        private bool stopped;
        private AgentFailure error;

        private AgentVideo(Guid id, int session, int fps, bool avc)
        {
            this.id = id;
            this.session = session;
            this.fps = fps;
            this.avc = avc;
        }

        public static Dictionary<string, object> Read(Dictionary<string, object> args, int session, out AgentFailure failure)
        {
            Guid id;
            int fps;
            string codec = AgentJson.Get(args, "codec") as string;
            failure = null;
            if (!Guid.TryParseExact(AgentJson.Get(args, "id") as string, "D", out id)
                || (codec != "h264" && codec != "jpeg")
                || !AgentJson.TryGetInt(AgentJson.Get(args, "fps"), out fps) || fps < 1 || fps > 120)
            {
                failure = new AgentFailure("INVALID_ARGUMENT", "invalid video options");
                return null;
            }
            var pending = new Dictionary<string, object> { { "pending", true } };
            AgentVideo stream;
            lock (Streams)
            {
                Streams.TryGetValue(id, out stream);
                if (object.Equals(AgentJson.Get(args, "stop"), true))
                {
                    if (stream != null)
                    {
                        lock (stream.packets)
                        {
                            stream.stopped = true;
                            stream.packets.Clear();
                            Monitor.PulseAll(stream.packets);
                        }
                        Streams.Remove(id);
                    }
                    return pending;
                }
                if (stream == null)
                {
                    stream = new AgentVideo(id, session, fps, codec == "h264");
                    Streams.Add(id, stream);
                    new Thread(stream.Produce) { IsBackground = true, Name = "shower-encoder" }.Start();
                }
            }
            lock (stream.packets)
            {
                stream.idle.Restart();
                stream.fps = fps;
                AgentJson.TryGetInt(AgentJson.Get(args, "bitrateKbps"), out stream.bitrateKbps);
                if (object.Equals(AgentJson.Get(args, "refresh"), true)) stream.refresh = true;
                if (stream.packets.Count == 0 && stream.error == null) Monitor.Wait(stream.packets, 35);
                if (stream.error != null) { failure = stream.error; return null; }
                return stream.packets.Count > 0 ? stream.packets.Dequeue() : pending;
            }
        }

        private void Produce()
        {
            IntPtr encoder = IntPtr.Zero;
            try
            {
                var bytes = new byte[AgentCaptureLimits.DefaultMaxBytes * 3 / 4];
                int width = 0, height = 0, encoderRate = 0, encoderKbps = 0;
                bool needKey = true;
                var clock = new Stopwatch();
                for (;;)
                {
                    clock.Restart();
                    int rate, kbps;
                    bool restart;
                    lock (packets)
                    {
                        if (stopped || idle.ElapsedMilliseconds > 3000) return;
                        rate = fps;
                        kbps = bitrateKbps;
                        restart = refresh || rate != encoderRate || kbps != encoderKbps;
                        refresh = false;
                    }
                    Rectangle screen;
                    string reason;
                    if (AgentNative.CurrentProcessSessionId() != session || !AgentDesktop.TryGetScreen(out screen, out reason))
                    {
                        Fail("SHOWER_AUTH_REQUIRED");
                        return;
                    }
                    Dictionary<string, object> frame;
                    if (!avc)
                    {
                        AgentFailure failure;
                        frame = AgentCapture.Capture(new AgentCaptureLimits(), null, out failure);
                        if (frame == null) { Fail(failure.Code); return; }
                        frame["codec"] = "jpeg";
                        frame["key"] = true;
                    }
                    else
                    {
                        int w, h;
                        AgentCapture.ScaleToFit(screen.Width, screen.Height, 1920, 1080, out w, out h);
                        w &= ~1;
                        h &= ~1;
                        if (restart || w != width || h != height)
                        {
                            if (encoder != IntPtr.Zero) CloseAvc(encoder);
                            encoder = IntPtr.Zero;
                            width = w;
                            height = h;
                            encoderRate = rate;
                            encoderKbps = kbps;
                            needKey = true;
                            lock (packets) packets.Clear();
                            encoder = OpenAvc(width, height, rate, kbps);
                            if (encoder == IntPtr.Zero) { Fail("SHOWER_UNSUPPORTED"); return; }
                        }
                        frame = CaptureAvc(encoder, screen, width, height, bytes);
                    }
                    if (frame != null)
                    {
                        lock (packets)
                        {
                            if (stopped) return;
                            if (packets.Count >= 4) { packets.Clear(); needKey = true; }
                            if ((bool)frame["key"]) needKey = false;
                            if (!needKey) { packets.Enqueue(frame); Monitor.PulseAll(packets); }
                        }
                    }
                    int wait = 1000 / rate - (int)clock.ElapsedMilliseconds;
                    if (wait > 0) Thread.Sleep(wait);
                }
            }
            catch (Exception) { Fail("SHOWER_UNSUPPORTED"); }
            finally
            {
                if (encoder != IntPtr.Zero) CloseAvc(encoder);
                lock (Streams)
                {
                    AgentVideo current;
                    if (error == null && Streams.TryGetValue(id, out current) && current == this) Streams.Remove(id);
                }
            }
        }

        private void Fail(string code)
        {
            lock (packets)
            {
                packets.Clear();
                error = new AgentFailure(code, "child desktop video unavailable");
                Monitor.PulseAll(packets);
            }
        }

        private static Dictionary<string, object> CaptureAvc(IntPtr encoder, Rectangle screen, int width, int height, byte[] bytes)
        {
            int length;
            using (var source = AgentCapture.GrabScreen(screen))
            using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb))
            {
                var bounds = new Rectangle(0, 0, width, height);
                using (Graphics graphics = Graphics.FromImage(bitmap)) graphics.DrawImage(source, bounds);
                BitmapData pixels = bitmap.LockBits(bounds, ImageLockMode.ReadOnly, bitmap.PixelFormat);
                try { length = EncodeAvc(encoder, pixels.Scan0, pixels.Stride, bytes, bytes.Length); }
                finally { bitmap.UnlockBits(pixels); }
            }
            if (length < 0) throw new InvalidOperationException("encoder failed");
            if (length == 0) return null;
            bool key = false;
            for (int i = 3; i < length; i++)
            {
                if ((bytes[i] & 31) == 5 && bytes[i - 1] == 1 && bytes[i - 2] == 0 && bytes[i - 3] == 0)
                { key = true; break; }
            }
            return new Dictionary<string, object> {
                { "width", screen.Width }, { "height", screen.Height },
                { "imageWidth", width }, { "imageHeight", height },
                { "codec", "h264" }, { "key", key }, { "data", Convert.ToBase64String(bytes, 0, length) }
            };
        }
    }
}
