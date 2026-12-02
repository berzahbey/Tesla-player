package nl.dedplay.teslaplayer.box;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.os.Bundle;
import android.widget.ArrayAdapter;
import android.widget.ListView;
import android.widget.Toast;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/** Bu uygulama ana ekranken kutudaki diğer uygulamaları açmak için basit liste. */
public class AppsActivity extends Activity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        PackageManager pm = getPackageManager();
        List<ResolveInfo> apps = new ArrayList<>(MainActivity.launchables(pm));
        Collections.sort(apps, (a, b) -> String.valueOf(a.loadLabel(pm)).compareToIgnoreCase(String.valueOf(b.loadLabel(pm))));
        List<String> names = new ArrayList<>();
        for (ResolveInfo r : apps) {
            boolean sys = (r.activityInfo.applicationInfo.flags & android.content.pm.ApplicationInfo.FLAG_SYSTEM) != 0;
            boolean off = !r.activityInfo.applicationInfo.enabled;
            names.add(r.loadLabel(pm) + (sys ? "  · sistem" : "") + (off ? "  · kapalı" : ""));
        }

        ListView lv = new ListView(this);
        lv.setBackgroundColor(Color.rgb(17, 17, 17));
        lv.setAdapter(new ArrayAdapter<String>(this, android.R.layout.simple_list_item_1, names) {
            @Override
            public android.view.View getView(int position, android.view.View convertView, android.view.ViewGroup parent) {
                android.widget.TextView t = (android.widget.TextView) super.getView(position, convertView, parent);
                t.setTextSize(20);
                // Seçili satır sarı zeminde siyah yazı
                t.setTextColor(new android.content.res.ColorStateList(
                        new int[][]{{android.R.attr.state_selected}, {android.R.attr.state_focused}, {}},
                        new int[]{Color.BLACK, Color.BLACK, Color.WHITE}));
                return t;
            }
        });
        // Kumandayla seçili satır belirgin olsun (sarı)
        lv.setSelector(MainActivity.rounded(MainActivity.FOCUS_BG, 12, 0, 0));
        lv.setDrawSelectorOnTop(false);
        lv.setOnItemClickListener((parent, view, pos, id) -> {
            ResolveInfo r = apps.get(pos);
            Intent i = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                    .setClassName(r.activityInfo.packageName, r.activityInfo.name)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { startActivity(i); } catch (Exception e) { Toast.makeText(this, e.getMessage(), Toast.LENGTH_LONG).show(); }
        });
        // Uzun bas (kumandada OK'a basılı tut): kaldır / devre dışı bırak / uygulama bilgisi
        lv.setOnItemLongClickListener((parent, view, pos, id) -> {
            ResolveInfo r = apps.get(pos);
            String pkg = r.activityInfo.packageName;
            boolean sys = (r.activityInfo.applicationInfo.flags & android.content.pm.ApplicationInfo.FLAG_SYSTEM) != 0;
            String label = String.valueOf(r.loadLabel(pm));
            List<String> opts = new ArrayList<>();
            opts.add("Aç");
            if (!sys) opts.add("Kaldır");
            opts.add(sys ? "Uygulama bilgisi (Devre dışı bırak / Durdur / Verileri sil)" : "Uygulama bilgisi");
            new android.app.AlertDialog.Builder(this)
                    .setTitle(label + (sys ? " (sistem uygulaması)" : ""))
                    .setItems(opts.toArray(new String[0]), (d, which) -> {
                        String o = opts.get(which);
                        try {
                            if (o.equals("Aç")) {
                                startActivity(new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                                        .setClassName(pkg, r.activityInfo.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                            } else if (o.equals("Kaldır")) {
                                startActivity(new Intent(Intent.ACTION_DELETE, android.net.Uri.parse("package:" + pkg)));
                            } else {
                                startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                        android.net.Uri.parse("package:" + pkg)));
                            }
                        } catch (Exception e) { Toast.makeText(this, e.getMessage(), Toast.LENGTH_LONG).show(); }
                    })
                    .show();
            return true;
        });
        setContentView(lv);
    }

    @Override
    protected void onRestart() {
        super.onRestart();
        recreate(); // kaldırılan / kapatılan uygulamalar listeden düşsün
    }
}
