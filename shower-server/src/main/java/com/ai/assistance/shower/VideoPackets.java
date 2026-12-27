package com.ai.assistance.shower;

import android.media.ImageReader;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.view.Surface;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.util.ArrayDeque;

/** Small per-display encoded packet ring. Slow readers rejoin at an IDR, never at an orphan P slice. */
final class VideoPackets {
    private static final int MAX_BYTES = 540 * 1024;
    private static final int HEADER = 5;
    private final ArrayDeque<byte[]> packets = new ArrayDeque<>();
    private byte[] config = new byte[0];
    final Surface surface;
    private final MediaCodec encoder;
    private final Thread drain;
    private final ImageReader fallback;
    int requestedFps;
    private int sequence;
    private int generation;
    private long activeUntil;
    private long lastOutput = SystemClock.elapsedRealtime();
    private long syncRequested;
    private volatile boolean closed;
    private boolean failed;
    private int bitrateKbps;

    static VideoPackets create(int width, int height, int fps, int bitRate) {
        try {
            return new VideoPackets(width, height, fps, bitRate);
        } catch (IOException | RuntimeException unavailable) {
            Main.logToFile("AVC unavailable, using virtual-display captures", unavailable);
            return new VideoPackets(width, height);
        }
    }

    // Adapted from RustDesk MainService.createSurface: without AVC the display
    // still needs a draining surface for the picker, local preview and JPEG.
    private VideoPackets(int width, int height) {
        encoder = null;
        fallback = ImageReader.newInstance(width, height, android.graphics.PixelFormat.RGBA_8888, 4);
        surface = fallback.getSurface();
        HandlerThread thread = new HandlerThread("ShowerReader");
        drain = thread;
        thread.start();
        fallback.setOnImageAvailableListener(reader -> {
            try (android.media.Image ignored = reader.acquireLatestImage()) {
                // JPEG uses the existing display-scoped screenshot path.
            }
        }, new Handler(thread.getLooper()));
    }

    VideoPackets(int width, int height, int fps, int bitRate) throws IOException {
        fallback = null;
        requestedFps = fps;
        bitrateKbps = bitRate / 1000;
        MediaFormat format = MediaFormat.createVideoFormat("video/avc", width, height);
        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
        format.setInteger(MediaFormat.KEY_BIT_RATE, bitRate);
        format.setInteger(MediaFormat.KEY_FRAME_RATE, fps);
        format.setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER, fps);
        format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1);
        format.setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0);
        format.setLong(MediaFormat.KEY_REPEAT_PREVIOUS_FRAME_AFTER, 500_000L);
        encoder = MediaCodec.createEncoderByType("video/avc");
        Surface input = null;
        try {
            encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
            input = encoder.createInputSurface();
            encoder.start();
            surface = input;
        } catch (RuntimeException error) {
            if (input != null) input.release();
            encoder.release();
            throw error;
        }
        drain = new Thread(this::drainEncoder, "ShowerEncoder");
        drain.setDaemon(true);
        drain.start();
    }

    private void drainEncoder() {
        MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        while (!closed) try {
            int index = encoder.dequeueOutputBuffer(info, 10_000);
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                configure(encoder.getOutputFormat());
            } else if (index >= 0) {
                try {
                    publish(encoder.getOutputBuffer(index), info);
                } finally {
                    encoder.releaseOutputBuffer(index, false);
                }
            }
        } catch (IllegalStateException error) {
            if (!closed) {
                Main.logToFile("Encoder drain failed: " + error, error);
                failed();
            }
            return;
        }
    }

    boolean supportsAvc() {
        return encoder != null;
    }

    synchronized boolean active() {
        return activeUntil > SystemClock.elapsedRealtime();
    }

    synchronized boolean stalled() {
        return SystemClock.elapsedRealtime() - lastOutput > 500;
    }

    VideoPackets replacement(int width, int height, int fps, int targetKbps) throws IOException {
        return new VideoPackets(width, height, fps, (targetKbps > 0 ? targetKbps : bitrateKbps) * 1000);
    }

    private synchronized void configure(MediaFormat format) {
        ByteBuffer sps = format.getByteBuffer("csd-0");
        ByteBuffer pps = format.getByteBuffer("csd-1");
        if (sps == null || pps == null) return;
        config = ByteBuffer.allocate(sps.remaining() + pps.remaining()).put(sps).put(pps).array();
        packets.clear();
    }

    private synchronized void publish(ByteBuffer buffer, MediaCodec.BufferInfo info) {
        if (closed || buffer == null || info.size <= 0) return;
        if ((info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0) {
            config = new byte[info.size];
            buffer.get(config);
            packets.clear();
            return;
        }
        lastOutput = SystemClock.elapsedRealtime();
        if (activeUntil < lastOutput) {
            packets.clear();
            return;
        }
        boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
        int prefix = key ? config.length : 0;
        if (info.size + prefix > MAX_BYTES || (info.flags & MediaCodec.BUFFER_FLAG_PARTIAL_FRAME) != 0) {
            packets.clear();
            return;
        }
        if (packets.isEmpty() && !key) return;
        ByteBuffer packet = ByteBuffer.allocate(HEADER + prefix + info.size);
        packet.putInt(++sequence).put((byte) (key ? 1 : 0));
        if (key) packet.put(config);
        packet.put(buffer);
        if (packets.size() >= 5) packets.removeFirst();
        packets.addLast(packet.array());
        notifyAll();
    }

    private synchronized void failed() {
        failed = true;
        notifyAll();
    }

    synchronized byte[] next(int after, int targetKbps, boolean refresh) {
        if (closed) return null;
        int epoch = generation;
        if (!active()) packets.clear();
        if (targetKbps > 0 && targetKbps != bitrateKbps) {
            Bundle params = new Bundle();
            params.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, targetKbps * 1000);
            encoder.setParameters(params);
            bitrateKbps = targetKbps;
        }
        long now = SystemClock.elapsedRealtime();
        activeUntil = now + 2400;
        // Let the shared source notice a new viewer even when no frames arrive.
        long deadline = after > 0 && !refresh ? now + 300 : activeUntil;
        while (!closed && generation == epoch) {
            if (failed) throw new IllegalStateException("Video encoder unavailable");
            int number = sequence - packets.size();
            byte[] latestKey = null;
            for (byte[] packet : packets) {
                ++number;
                if (!refresh && after > 0 && number == after + 1) return packet;
                if (number > after && packet[4] != 0) latestKey = packet;
            }
            if (latestKey != null) return latestKey;
            now = SystemClock.elapsedRealtime();
            if (deadline <= now) break;
            if ((refresh || after == 0 || sequence != after || packets.isEmpty()) && now - syncRequested >= 300) {
                Bundle params = new Bundle();
                params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
                encoder.setParameters(params);
                syncRequested = now;
            }
            try {
                wait(Math.min(350, deadline - now));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        return null;
    }

    synchronized void reset() {
        generation++;
        packets.clear();
        activeUntil = 0;
        notifyAll();
    }

    synchronized void continueAfter(VideoPackets previous) {
        sequence = previous.close();
    }

    int close() {
        synchronized (this) {
            closed = true;
            reset();
        }
        if (fallback != null) {
            ((HandlerThread) drain).quitSafely();
        }
        try {
            drain.join(1000);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
        if (fallback != null) fallback.close();
        else {
            encoder.release();
            surface.release();
        }
        return sequence;
    }
}
