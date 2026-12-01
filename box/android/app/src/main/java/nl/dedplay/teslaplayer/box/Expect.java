package nl.dedplay.teslaplayer.box;

/**
 * Otomatik onay yalnızca kullanıcı Kutu ayarları sayfasından bir işlem başlattığında ve kısa bir süre
 * (ör. 45 sn) etkin olur. Böylece erişilebilirlik hizmeti başka hiçbir pencereye dokunmaz.
 */
final class Expect {
    private static volatile String what = "";
    private static volatile long until = 0;

    private Expect() {}

    static void set(String action, long ms) {
        what = action;
        until = System.currentTimeMillis() + ms;
    }

    static boolean active() {
        return System.currentTimeMillis() < until;
    }

    static String what() {
        return active() ? what : "";
    }

    static void clear() {
        until = 0;
        what = "";
    }
}
