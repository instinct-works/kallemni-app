package com.kallemni.app;

import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/** Room crypto: PBKDF2-HMAC-SHA256 then AES-GCM, byte-compatible with the web app. */
final class Crypto {
    static final byte[] SALT = "kallemni-salt-v1".getBytes(java.nio.charset.StandardCharsets.UTF_8);

    static String normalize(String room) {
        return room == null ? "" : room.toUpperCase().replaceAll("[^A-Z0-9]", "");
    }

    static byte[] key(String room) throws GeneralSecurityException {
        byte[] pw = ("kallemni-room:" + normalize(room)).getBytes(java.nio.charset.StandardCharsets.UTF_8);
        return pbkdf2(pw, SALT, 60000, 32);
    }

    static byte[] pbkdf2(byte[] password, byte[] salt, int iters, int len) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(password, "HmacSHA256"));
        int hLen = mac.getMacLength();
        int blocks = (len + hLen - 1) / hLen;
        byte[] out = new byte[blocks * hLen];
        for (int i = 1; i <= blocks; i++) {
            mac.update(salt);
            mac.update(new byte[]{(byte) (i >>> 24), (byte) (i >>> 16), (byte) (i >>> 8), (byte) i});
            byte[] u = mac.doFinal();
            byte[] t = u.clone();
            for (int j = 1; j < iters; j++) {
                u = mac.doFinal(u);
                for (int k = 0; k < hLen; k++) t[k] ^= u[k];
            }
            System.arraycopy(t, 0, out, (i - 1) * hLen, hLen);
        }
        return Arrays.copyOf(out, len);
    }

    static byte[] encrypt(byte[] key, byte[] plain) throws GeneralSecurityException {
        byte[] iv = new byte[12];
        new SecureRandom().nextBytes(iv);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, iv));
        byte[] ct = c.doFinal(plain);
        byte[] out = new byte[12 + ct.length];
        System.arraycopy(iv, 0, out, 0, 12);
        System.arraycopy(ct, 0, out, 12, ct.length);
        return out;
    }

    static byte[] decrypt(byte[] key, byte[] data) {
        if (data == null || data.length < 29) return null;
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, data, 0, 12));
            return c.doFinal(data, 12, data.length - 12);
        } catch (Exception e) {
            return null;
        }
    }
}
