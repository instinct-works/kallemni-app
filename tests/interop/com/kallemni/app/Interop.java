package com.kallemni.app;

import java.util.Base64;

/** Prints what the Java side produces so the JS side can check it, and vice versa. */
public class Interop {
    static String hex(byte[] b) { StringBuilder sb = new StringBuilder(); for (byte x : b) sb.append(String.format("%02x", x)); return sb.toString(); }

    public static void main(String[] a) throws Exception {
        String room = a[0];
        byte[] key = Crypto.key(room);

        // 1. can Java open a packet the browser produced?
        byte[] fromJs = Base64.getDecoder().decode(a[1]);
        byte[] plain = Crypto.decrypt(key, fromJs);
        System.out.println("KEYHEX " + hex(key));
        System.out.println("PLAINTEXT " + (plain == null ? "null" : new String(plain, "UTF-8")));

        // 2. a packet only Java produced, for the browser to open
        byte[] body = ("from-java-" + room).getBytes("UTF-8");
        System.out.println("ENC " + Base64.getEncoder().encodeToString(Crypto.encrypt(key, body)));

        // 3. mu-law: decode the browser's bytes and re-encode them
        byte[] jsMulaw = Base64.getDecoder().decode(a[2]);
        short[] pcm = Mulaw.decode(jsMulaw);
        float[] f32 = new float[pcm.length];
        for (int i = 0; i < pcm.length; i++) f32[i] = pcm[i] / 32768.0f;
        System.out.println("MULAW " + Base64.getEncoder().encodeToString(Mulaw.encode(f32)));

        // 4. a room code that differs only in case or punctuation must give the same key
        System.out.println("NORM " + Crypto.normalize(a[3]));
    }
}
