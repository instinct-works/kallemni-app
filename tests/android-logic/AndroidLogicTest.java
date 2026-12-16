import java.lang.reflect.Method;

/**
 * Exercises the Android sources' pure logic on a plain JVM: android.jar is on the classpath so the
 * classes load, but nothing here touches a device, a service or the WebView.
 * Prints one line per check; the Node runner asserts on them.
 */
public class AndroidLogicTest {
    static String call(String cls, String method, String arg) throws Exception {
        Method m = Class.forName(cls).getDeclaredMethod(method, String.class);
        m.setAccessible(true);
        Object out = m.invoke(null, arg);
        return out == null ? "<null>" : out.toString();
    }

    /** ASCII-safe: the JVM's stdout charset on CI is not UTF-8, so nothing Arabic goes out raw. */
    static String esc(String v) {
        if (v == null) return "<null>";
        StringBuilder sb = new StringBuilder();
        for (char c : v.toCharArray()) {
            if (c > 0x7e || c < 0x20) sb.append(String.format("\\u%04x", (int) c));
            else sb.append(c);
        }
        return sb.toString();
    }

    public static void main(String[] a) throws Exception {
        String svc = "com.kallemni.app.PttService";
        String[][] plates = {
            {"1234 أ ب ج", "1234أبج"},
            {" 123 أ ب ج ", "123أبج"},
            {"١٢٣٤ أ ب ج", "1234أبج"},
            {"۱۲۳ ب ج د", "123بجد"},
            {"12 أ ب ج", ""},
            {"12345 أ ب ج", ""},
            {"1234 أ ب", ""},
            {"1234 abc", ""},
            {"", ""},
            {"1234أبج", "1234أبج"},
        };
        for (String[] p : plates) {
            System.out.println("PLATE\t" + esc(p[0]) + "\t" + esc(call(svc, "normPlate", p[0])) + "\t" + esc(p[1]));
        }

        String[][] esc = {
            {"it's", "it\\'s"},
            {"back\\slash", "back\\\\slash"},
            {"two\nlines", "two lines"},
            {"عادي", "عادي"},
        };
        for (String[] e : esc) {
            System.out.println("JSSTR\t" + esc(e[0]) + "\t" + esc(call(svc, "jsStr", e[0])) + "\t" + esc(e[1]));
        }

        System.out.println("NORMALIZE\tlong\t" + call("com.kallemni.app.Crypto", "normalize", "wt-wdb9-kd6w-jcmw-5f"));
    }
}
