package com.kallemni.app;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.Charset;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/** Minimal MQTT 3.1.1 client over TLS. No third-party code, no Android APIs. */
final class Mqtt {
    interface Listener {
        void onMessage(String topic, byte[] payload);
        void onState(String state);
    }

    private static final Charset UTF8 = Charset.forName("UTF-8");

    private final String host;
    private final int port;
    private final String clientId;
    private final Listener listener;

    private SSLSocket sock;
    private InputStream in;
    private OutputStream out;
    private volatile boolean closed;
    private Thread reader;
    private Thread pinger;
    private final Object wlock = new Object();
    private int pid = 1;

    Mqtt(String host, int port, String clientId, Listener listener) {
        this.host = host;
        this.port = port;
        this.clientId = clientId;
        this.listener = listener;
    }

    void connect() throws IOException {
        SSLSocket s = (SSLSocket) SSLSocketFactory.getDefault().createSocket();
        s.connect(new InetSocketAddress(host, port), 15000);
        SSLParameters p = s.getSSLParameters();
        p.setEndpointIdentificationAlgorithm("HTTPS");
        s.setSSLParameters(p);
        s.setSoTimeout(0);
        s.startHandshake();
        sock = s;
        in = s.getInputStream();
        out = s.getOutputStream();

        byte[] vh = concat(str("MQTT"), new byte[]{4, 0x02, 0, 60}, str(clientId));
        write(0x10, vh);

        byte[] connack = readPacket();
        if (connack == null || connack.length < 2 || connack[1] != 0) {
            throw new IOException("broker refused connection");
        }
        startReader();
        startPinger();
        listener.onState("connected");
    }

    void subscribe(String topic) throws IOException {
        int id = nextPid();
        byte[] vh = concat(new byte[]{(byte) (id >> 8), (byte) id}, str(topic), new byte[]{1});
        write(0x82, vh);
    }

    void publish(String topic, byte[] payload) throws IOException {
        int id = nextPid();
        byte[] vh = concat(str(topic), new byte[]{(byte) (id >> 8), (byte) id}, payload);
        write(0x32, vh);
    }

    private synchronized int nextPid() {
        pid = pid >= 60000 ? 1 : pid + 1;
        return pid;
    }

    private void write(int header, byte[] body) throws IOException {
        synchronized (wlock) {
            if (out == null) throw new IOException("not connected");
            ByteArrayOutputStream bo = new ByteArrayOutputStream(body.length + 5);
            bo.write(header);
            int n = body.length;
            do {
                int d = n % 128;
                n /= 128;
                if (n > 0) d |= 0x80;
                bo.write(d);
            } while (n > 0);
            bo.write(body);
            out.write(bo.toByteArray());
            out.flush();
        }
    }

    private byte[] readPacket() throws IOException {
        int h = in.read();
        if (h < 0) return null;
        int mul = 1, len = 0, d;
        do {
            d = in.read();
            if (d < 0) return null;
            len += (d & 0x7f) * mul;
            mul *= 128;
        } while ((d & 0x80) != 0);
        byte[] body = new byte[len];
        int off = 0;
        while (off < len) {
            int r = in.read(body, off, len - off);
            if (r < 0) return null;
            off += r;
        }
        byte[] pkt = new byte[len + 1];
        pkt[0] = (byte) h;
        System.arraycopy(body, 0, pkt, 1, len);
        return pkt;
    }

    private void startReader() {
        reader = new Thread(new Runnable() {
            @Override public void run() {
                try {
                    for (;;) {
                        byte[] pkt = readPacket();
                        if (pkt == null) break;
                        int type = (pkt[0] >> 4) & 0x0f;
                        int qos = (pkt[0] >> 1) & 0x03;
                        if (type == 3) {
                            int tlen = ((pkt[1] & 0xff) << 8) | (pkt[2] & 0xff);
                            String topic = new String(pkt, 3, tlen, UTF8);
                            int pos = 3 + tlen;
                            if (qos > 0) {
                                int id = ((pkt[pos] & 0xff) << 8) | (pkt[pos + 1] & 0xff);
                                pos += 2;
                                try { write(0x40, new byte[]{(byte) (id >> 8), (byte) id}); } catch (IOException ignored) { }
                            }
                            byte[] payload = new byte[pkt.length - pos];
                            System.arraycopy(pkt, pos, payload, 0, payload.length);
                            listener.onMessage(topic, payload);
                        }
                    }
                } catch (IOException ignored) {
                } finally {
                    if (!closed) listener.onState("offline");
                }
            }
        });
        reader.setDaemon(true);
        reader.start();
    }

    private void startPinger() {
        pinger = new Thread(new Runnable() {
            @Override public void run() {
                while (!closed) {
                    try { Thread.sleep(45000); } catch (InterruptedException e) { return; }
                    try { write(0xc0, new byte[0]); } catch (IOException e) { return; }
                }
            }
        });
        pinger.setDaemon(true);
        pinger.start();
    }

    void close() {
        closed = true;
        try { write(0xe0, new byte[0]); } catch (IOException ignored) { }
        try { if (sock != null) sock.close(); } catch (IOException ignored) { }
    }

    private static byte[] str(String s) {
        byte[] b = s.getBytes(UTF8);
        return concat(new byte[]{(byte) (b.length >> 8), (byte) b.length}, b);
    }

    private static byte[] concat(byte[]... parts) {
        int n = 0;
        for (byte[] p : parts) n += p.length;
        byte[] out = new byte[n];
        int off = 0;
        for (byte[] p : parts) {
            System.arraycopy(p, 0, out, off, p.length);
            off += p.length;
        }
        return out;
    }
}
