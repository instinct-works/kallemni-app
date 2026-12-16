package com.kallemni.app;

/** G.711 mu-law, 8 kHz narrowband speech, same tables as the web app. */
final class Mulaw {
    private static final int BIAS = 0x84;

    static byte[] encode(float[] f32) {
        byte[] out = new byte[f32.length];
        for (int i = 0; i < f32.length; i++) {
            float x = f32[i] < -1f ? -1f : (f32[i] > 1f ? 1f : f32[i]);
            int sign = x < 0 ? 0x80 : 0;
            int mag = Math.round(Math.abs(x) * 32767f);
            if (mag > 32635) mag = 32635;
            mag += BIAS;
            int exponent = 7;
            for (int mask = 0x4000; (mag & mask) == 0 && exponent > 0; mask >>= 1) exponent--;
            int mantissa = (mag >> (exponent + 3)) & 0x0f;
            out[i] = (byte) ((~(sign | (exponent << 4) | mantissa)) & 0xff);
        }
        return out;
    }

    static short[] decode(byte[] u) {
        short[] out = new short[u.length];
        for (int i = 0; i < u.length; i++) {
            int v = (~u[i]) & 0xff;
            int sign = v & 0x80;
            int exponent = (v >> 4) & 0x07;
            int mantissa = v & 0x0f;
            int t = (((mantissa << 3) + BIAS) << exponent) - BIAS;
            out[i] = (short) (sign != 0 ? -t : t);
        }
        return out;
    }
}
