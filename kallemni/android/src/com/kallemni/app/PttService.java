package com.kallemni.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;

import java.util.Random;

/**
 * Quiet background relay: holds the room connection, plays incoming clips, posts a notification
 * for each one. It never opens the microphone and never puts the device in call mode.
 */
public class PttService extends Service implements Mqtt.Listener {
    static final String TAG = "Kallemni";
    static final String ACTION_START = "com.kallemni.action.START";
    static final String ACTION_SEND = "com.kallemni.action.SEND";
    static final String ACTION_STOP = "com.kallemni.action.STOP";
    static final String EXTRA_ROOM = "room";
    static final String EXTRA_B64 = "b64";

    static final String CH_RUN = "running";
    static final String CH_CLIP = "clips";
    static final int NOTIF_RUN = 1001;
    static final int NOTIF_CLIP = 1002;

    static final String[] HOSTS = {"broker.hivemq.com", "broker.emqx.io"};
    static final int PORT = 8883;
    static final String TOPIC_PREFIX = "kallemni/v1/";
    static final int CHUNK = 6000;

    interface Ui { void onEvent(String js); }

    static volatile PttService instance;
    static volatile Ui ui;

    private final Handler main = new Handler(Looper.getMainLooper());
    private String room;
    private String selfId;
    private volatile String myName = "";
    private volatile String myPlate = "";
    private volatile int myStatus = 0;
    private volatile String peerPlate = "";
    private volatile int peerStatus = 0;

    static String normPlate(String in) {
        if (in == null) return "";
        final String L = "\u0623\u0625\u0622\u0627\u0628\u062A\u062B\u062C\u062D\u062E\u062F\u0630\u0631\u0632\u0633\u0634\u0635\u0636\u0637\u0638\u0639\u063A\u0641\u0642\u0643\u0644\u0645\u0646\u0647\u0648\u064A\u0649\u0629\u0621";
        StringBuilder d = new StringBuilder(), l = new StringBuilder();
        for (int i = 0; i < in.length(); i++) {
            char c = in.charAt(i);
            if (c >= '\u0660' && c <= '\u0669') c = (char) ('0' + (c - 0x0660));
            if (c >= '\u06F0' && c <= '\u06F9') c = (char) ('0' + (c - 0x06F0));
            if (c >= '0' && c <= '9') d.append(c);
            else if (L.indexOf(c) >= 0) l.append(c);
        }
        if (d.length() < 3 || d.length() > 4 || l.length() != 3) return "";
        return d.toString() + l.toString();
    }

    private boolean hasMeta() { return myPlate.length() > 0 || myStatus != 0; }
    private byte[] key;
    private Mqtt mqtt;
    private volatile boolean connecting;
    private int hostIdx;
    private int retryMs = 2000;
    private volatile String status = "idle";
    private volatile long lastPeer;
    private volatile short[] lastClip;
    private final java.util.List<short[]> lastMessage = new java.util.ArrayList<short[]>();
    private volatile double lastClipSec;

    @Override public void onCreate() {
        super.onCreate();
        instance = this;
        selfId = getSharedPreferences("kallemni", MODE_PRIVATE).getString("selfId", null);
        if (selfId == null) {
            selfId = randId(8);
            getSharedPreferences("kallemni", MODE_PRIVATE).edit().putString("selfId", selfId).apply();
        }
        createChannels();
        startForeground(NOTIF_RUN, runNotification("متصل", false));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null) return START_STICKY;
        String a = intent.getAction();
        if (ACTION_STOP.equals(a)) {
            closeConnection();
            try {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                nm.cancel(NOTIF_RUN);
                nm.cancel(NOTIF_CLIP);
            } catch (Exception ignored) { }
            if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_START.equals(a)) {
            String nm = intent.getStringExtra("name");
            if (nm != null) myName = nm;
            String r = intent.getStringExtra(EXTRA_ROOM);
            if (r != null && !r.isEmpty()) {
                String norm = Crypto.normalize(r);
                if (!norm.equals(room)) {
                    room = norm;
                    getSharedPreferences("kallemni", MODE_PRIVATE).edit().putString("room", norm).apply();
                    try { key = Crypto.key(norm); } catch (Exception e) { key = null; }
                    closeConnection();
                }
            } else if (room == null) {
                room = getSharedPreferences("kallemni", MODE_PRIVATE).getString("room", null);
                if (room != null) {
                    try { key = Crypto.key(room); } catch (Exception e) { key = null; }
                }
            }
            startForeground(NOTIF_RUN, runNotification(status, false));
            connectAsync();
            return START_STICKY;
        }
        if (ACTION_SEND.equals(a)) {
            String b64 = intent.getStringExtra(EXTRA_B64);
            if (b64 != null) {
                startStream();
                pushPcm(Base64.decode(b64, Base64.NO_WRAP));
                endStream();
            }
            return START_STICKY;
        }
        return START_STICKY;
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onDestroy() {
        closeConnection();
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.cancel(NOTIF_RUN);
            nm.cancel(NOTIF_CLIP);
        } catch (Exception ignored) { }
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE);
        else stopForeground(true);
        instance = null;
        super.onDestroy();
    }

    /* ---------------- connection ---------------- */

    private synchronized void closeConnection() {
        if (mqtt != null) {
            try { mqtt.close(); } catch (Exception ignored) { }
            mqtt = null;
        }
        connecting = false;
    }

    void connectAsync() {
        if (room == null || key == null) return;
        synchronized (this) {
            if (connecting) return;
            if (mqtt != null && "connected".equals(status)) return;
            connecting = true;
        }
        setStatus("connecting");
        new Thread(new Runnable() {
            @Override public void run() {
                Mqtt candidate = null;
                try {
                    String host = HOSTS[hostIdx % HOSTS.length];
                    candidate = new Mqtt(host, PORT, "kal-" + randId(12), PttService.this);
                    candidate.connect();
                    candidate.subscribe(TOPIC_PREFIX + room + "/+");
                    synchronized (PttService.this) {
                        closeConnection();
                        mqtt = candidate;
                        connecting = false;
                    }
                    retryMs = 2000;
                    setStatus("connected");
                    hello();
                } catch (Exception e) {
                    Log.i(TAG, "connect failed: " + e);
                    if (candidate != null) { try { candidate.close(); } catch (Exception ignored) { } }
                    synchronized (PttService.this) { connecting = false; }
                    scheduleRetry();
                }
            }
        }).start();
    }

    private void scheduleRetry() {
        setStatus(isOnline() ? "retrying" : "offline");
        int wait = retryMs;
        retryMs = Math.min(retryMs * 2, 30000);
        hostIdx++;
        main.postDelayed(new Runnable() {
            @Override public void run() { connectAsync(); }
        }, wait);
    }

    private boolean isOnline() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            NetworkInfo ni = cm.getActiveNetworkInfo();
            return ni != null && ni.isConnected();
        } catch (Exception e) { return true; }
    }

    private void setStatus(String s) {
        status = s;
        String label;
        if ("connected".equals(s)) label = "متصل";
        else if ("connecting".equals(s)) label = "بيوصل…";
        else if ("offline".equals(s)) label = "مفيش نت";
        else label = "بيعيد المحاولة…";
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.notify(NOTIF_RUN, runNotification(label, "connected".equals(s)));
        if (ui != null) ui.onEvent("window.__kalNative && window.__kalNative.onStatus('" + s + "')");
    }

    /* ---------------- sending (streaming) ---------------- */

    private int streamMsgId = 0;
    private int streamSeq = 0;
    private volatile long sentBytes = 0;

    synchronized void startStream() {
        streamMsgId = (streamMsgId + 1) & 0x7fffffff;
        streamSeq = 0;
        sentBytes = 0;
    }

    void pushPcm(final byte[] pcm) {
        final int msgId = streamMsgId;
        final int seq = streamSeq++;
        publishChunk(msgId, seq, 0, pcm);
    }

    void endStream() {
        publishChunk(streamMsgId, streamSeq, streamSeq + 1, new byte[0]);
    }

    private void publishChunk(final int msgId, final int seq, final int total, final byte[] data) {
        new Thread(new Runnable() {
            @Override public void run() {
                Mqtt m; byte[] k; String r;
                synchronized (PttService.this) { m = mqtt; k = key; r = room; }
                if (m == null || k == null || r == null) { Log.i(TAG, "chunk dropped: not connected"); return; }
                try {
                    byte[] nb = myName.getBytes("UTF-8");
                    boolean meta = hasMeta();
                    byte[] pb = meta ? myPlate.getBytes("UTF-8") : new byte[0];
                    byte[] body = new byte[(meta ? 12 : 10) + nb.length + pb.length + data.length];
                    body[0] = (byte) (meta ? 3 : 1);
                    body[1] = (byte) (msgId >>> 24);
                    body[2] = (byte) (msgId >>> 16);
                    body[3] = (byte) (msgId >>> 8);
                    body[4] = (byte) msgId;
                    body[5] = (byte) (seq >> 8);
                    body[6] = (byte) seq;
                    body[7] = (byte) (total >> 8);
                    body[8] = (byte) total;
                    body[9] = (byte) nb.length;
                    System.arraycopy(nb, 0, body, 10, nb.length);
                    int dataAt = 10 + nb.length;
                    if (meta) {
                        body[dataAt] = (byte) pb.length;
                        System.arraycopy(pb, 0, body, dataAt + 1, pb.length);
                        body[dataAt + 1 + pb.length] = (byte) myStatus;
                        dataAt += 2 + pb.length;
                    }
                    System.arraycopy(data, 0, body, dataAt, data.length);
                    m.publish(TOPIC_PREFIX + r + "/" + selfId, Crypto.encrypt(k, body));
                    sentBytes += data.length;
                    if (total != 0 && ui != null) {
                        ui.onEvent("window.__kalNative && window.__kalNative.onSent(" + (sentBytes / 8000.0) + ")");
                    }
                } catch (Exception e) {
                    Log.i(TAG, "publish failed: " + e);
                    setStatus("retrying");
                    connectAsync();
                }
            }
        }).start();
    }

    private void hello() {
        new Thread(new Runnable() {
            @Override public void run() {
                Mqtt m; byte[] k; String r;
                synchronized (PttService.this) { m = mqtt; k = key; r = room; }
                if (m == null || k == null) return;
                try {
                    byte[] nb = myName.getBytes("UTF-8");
                    boolean meta = hasMeta();
                    byte[] pb = meta ? myPlate.getBytes("UTF-8") : new byte[0];
                    byte[] body = new byte[(meta ? 4 : 2) + nb.length + pb.length];
                    body[0] = (byte) (meta ? 4 : 2);
                    body[1] = (byte) nb.length;
                    System.arraycopy(nb, 0, body, 2, nb.length);
                    if (meta) {
                        body[2 + nb.length] = (byte) pb.length;
                        System.arraycopy(pb, 0, body, 3 + nb.length, pb.length);
                        body[3 + nb.length + pb.length] = (byte) myStatus;
                    }
                    m.publish(TOPIC_PREFIX + r + "/" + selfId, Crypto.encrypt(k, body));
                }
                catch (Exception ignored) { }
            }
        }).start();
    }

    /* ---------------- receiving ---------------- */

    @Override public void onState(String state) {
        if ("connected".equals(state)) {
            retryMs = 2000;
            setStatus("connected");
        } else if ("offline".equals(state)) {
            synchronized (this) { mqtt = null; connecting = false; }
            scheduleRetry();
        }
    }

    @Override public void onMessage(String topic, byte[] payload) {
        String id = topic.substring(topic.lastIndexOf('/') + 1);
        if (id.equals(selfId)) return;
        byte[] k = key;
        if (k == null) return;
        byte[] plain = Crypto.decrypt(k, payload);
        if (plain == null || plain.length < 5) return;
        lastPeer = System.currentTimeMillis();
        if (plain[0] == 2 || plain[0] == 4) {
            int hlen = plain.length > 1 ? (plain[1] & 0xff) : 0;
            if (hlen > 0 && plain.length >= 2 + hlen) {
                try { peerName = new String(plain, 2, hlen, "UTF-8"); } catch (Exception ignored) { }
            }
            if (plain[0] == 4) {
                int hp = 2 + hlen;
                int hplen = hp < plain.length ? (plain[hp] & 0xff) : 0;
                if (hplen > 0 && plain.length >= hp + 1 + hplen) {
                    try { peerPlate = new String(plain, hp + 1, hplen, "UTF-8"); } catch (Exception ignored) { }
                } else peerPlate = "";
                peerStatus = plain.length > hp + 1 + hplen ? (plain[hp + 1 + hplen] & 0xff) : 0;
            }
            emitPeer(true);
            return;
        }
        if (plain[0] != 1 && plain[0] != 3) return;

        int msgId = ((plain[1] & 0xff) << 24) | ((plain[2] & 0xff) << 16) | ((plain[3] & 0xff) << 8) | (plain[4] & 0xff);
        int seq = ((plain[5] & 0xff) << 8) | (plain[6] & 0xff);
        int total = ((plain[7] & 0xff) << 8) | (plain[8] & 0xff);
        int nlen = plain.length > 9 ? (plain[9] & 0xff) : 0;
        if (nlen > 0 && plain.length >= 10 + nlen) {
            try { peerName = new String(plain, 10, nlen, "UTF-8"); } catch (Exception ignored) { }
        }
        int dataStart = 10 + nlen;
        if (plain[0] == 3) {
            int plen = dataStart < plain.length ? (plain[dataStart] & 0xff) : 0;
            if (plen > 0 && plain.length >= dataStart + 1 + plen) {
                try { peerPlate = new String(plain, dataStart + 1, plen, "UTF-8"); } catch (Exception ignored) { }
            } else peerPlate = "";
            peerStatus = plain.length > dataStart + 1 + plen ? (plain[dataStart + 1 + plen] & 0xff) : 0;
            dataStart += 2 + plen;
        }
        byte[] data = new byte[Math.max(0, plain.length - dataStart)];
        System.arraycopy(plain, dataStart, data, 0, data.length);

        if (seq == 0 && data.length > 0) {
            synchronized (lastMessage) { lastMessage.clear(); }
            lastClipSec = 0;
            notifyClip();
        }
        if (data.length > 0) {
            short[] pcm = Mulaw.decode(data);
            lastClipSec += pcm.length / 8000.0;
            synchronized (lastMessage) { if (lastMessage.size() < 400) lastMessage.add(pcm); }
            enqueue(pcm);
        }
        if (total != 0 && seq + 1 >= total) {
            synchronized (lastMessage) {
                int n = 0;
                for (short[] c : lastMessage) n += c.length;
                short[] all = new short[n];
                int off = 0;
                for (short[] c : lastMessage) { System.arraycopy(c, 0, all, off, c.length); off += c.length; }
                lastClip = all;
            }
            emitRecv(lastClipSec);
        }
    }

    /* ---- streaming playback: one AudioTrack per message, audio focus only while it plays ---- */

    private final java.util.concurrent.LinkedBlockingQueue<short[]> playQ = new java.util.concurrent.LinkedBlockingQueue<short[]>();
    private volatile boolean playerRunning;

    private void enqueue(short[] pcm) {
        playQ.add(pcm);
        if (!playerRunning) startPlayer();
    }

    private void startPlayer() {
        playerRunning = true;
        new Thread(new Runnable() {
            @Override public void run() {
                AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
                AudioFocusRequest afr = null;
                boolean granted;
                if (Build.VERSION.SDK_INT >= 26) {
                    AudioAttributes aa = new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build();
                    afr = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                            .setAudioAttributes(aa).build();
                    granted = am.requestAudioFocus(afr) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
                } else {
                    granted = am.requestAudioFocus(null, AudioManager.STREAM_MUSIC,
                            AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
                }
                if (!granted) {
                    playQ.clear();
                    playerRunning = false;
                    return;
                }
                AudioTrack t = null;
                try {
                    t = new AudioTrack(AudioManager.STREAM_MUSIC, 8000, AudioFormat.CHANNEL_OUT_MONO,
                            AudioFormat.ENCODING_PCM_16BIT, 16000, AudioTrack.MODE_STREAM);
                    t.play();
                    long idleSince = System.currentTimeMillis();
                    for (;;) {
                        short[] chunk = playQ.poll(400, java.util.concurrent.TimeUnit.MILLISECONDS);
                        if (chunk == null) {
                            if (System.currentTimeMillis() - idleSince > 900) break;
                            continue;
                        }
                        idleSince = System.currentTimeMillis();
                        int off = 0;
                        while (off < chunk.length) {
                            int n = t.write(chunk, off, Math.min(4000, chunk.length - off));
                            if (n <= 0) break;
                            off += n;
                        }
                    }
                    Thread.sleep(200);
                    t.stop();
                } catch (Exception e) {
                    Log.i(TAG, "play failed: " + e);
                } finally {
                    if (t != null) { try { t.release(); } catch (Exception ignored) { } }
                    if (Build.VERSION.SDK_INT >= 26 && afr != null) am.abandonAudioFocusRequest(afr);
                    else am.abandonAudioFocus(null);
                    playQ.clear();
                    playerRunning = false;
                }
            }
        }).start();
    }

    private volatile String peerName = "";

    void setName(String n) { myName = n == null ? "" : n; hello(); }

    void setMeta(String n, String p, int st) {
        if (n != null) myName = n;
        myPlate = normPlate(p);
        myStatus = st & 0xff;
        hello();
    }

    private static String jsStr(String v) {
        if (v == null) return "";
        return v.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ");
    }

    private void emitPeer(boolean online) {
        if (ui != null) ui.onEvent("window.__kalNative && window.__kalNative.onPeer(" + online + ",'" + jsStr(peerName) + "','" + jsStr(peerPlate) + "'," + peerStatus + ")");
    }

    private void emitRecv(double sec) {
        if (ui != null) ui.onEvent("window.__kalNative && window.__kalNative.onRecv(" + sec + ",'" + jsStr(peerName) + "')");
    }

    String stateJson() {
        boolean peer = (System.currentTimeMillis() - lastPeer) < 45000;
        return "{\"status\":\"" + status + "\",\"peer\":" + peer + "}";
    }

    void playLast() {
        short[] c = lastClip;
        if (c != null) enqueue(c);
    }

    /* ---------------- notifications ---------------- */

    private void createChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel run = new NotificationChannel(CH_RUN, "كلمني شغال", NotificationManager.IMPORTANCE_LOW);
        run.setShowBadge(false);
        run.setSound(null, null);
        nm.createNotificationChannel(run);
        NotificationChannel clip = new NotificationChannel(CH_CLIP, "رسائل وصلت", NotificationManager.IMPORTANCE_DEFAULT);
        clip.setSound(null, null);
        clip.enableVibration(true);
        clip.setVibrationPattern(new long[]{0, 120, 80, 120});
        nm.createNotificationChannel(clip);
    }

    private PendingIntent openApp(int extra) {
        Intent i = new Intent(this, MainActivity.class);
        i.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (extra != 0) i.putExtra("clip", extra);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(this, extra, i, flags);
    }

    private Notification runNotification(String label, boolean live) {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CH_RUN) : new Notification.Builder(this);
        b.setContentTitle("كلمني")
                .setContentText(label + " · صاحبك " + (System.currentTimeMillis() - lastPeer < 45000 ? "موجود" : "بعيد"))
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setOngoing(true)
                .setShowWhen(false)
                .setContentIntent(openApp(0));
        if (Build.VERSION.SDK_INT >= 21) b.setColor(0xFFC9A227);
        return b.build();
    }

    private void notifyClip() {
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CH_CLIP) : new Notification.Builder(this);
        b.setContentTitle("وصلتك رسالة من صاحبك")
                .setContentText("دوس تسمعها")
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setAutoCancel(true)
                .setContentIntent(openApp((int) System.currentTimeMillis()));
        if (Build.VERSION.SDK_INT >= 21) b.setColor(0xFFC9A227);
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.notify(NOTIF_CLIP, b.build());
    }

    static String randId(int n) {
        String chars = "abcdefghijklmnopqrstuvwxyz0123456789";
        Random r = new Random();
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < n; i++) sb.append(chars.charAt(r.nextInt(chars.length())));
        return sb.toString();
    }
}
