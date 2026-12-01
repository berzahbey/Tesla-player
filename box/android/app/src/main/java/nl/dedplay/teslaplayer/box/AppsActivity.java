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
        for (ResolveInfo r : apps) names.add(String.valueOf(r.loadLabel(pm)));

        ListView lv = new ListView(this);
        lv.setBackgroundColor(Color.rgb(17, 17, 17));
        lv.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_list_item_1, names));
        lv.setOnItemClickListener((parent, view, pos, id) -> {
            ResolveInfo r = apps.get(pos);
            Intent i = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                    .setClassName(r.activityInfo.packageName, r.activityInfo.name)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try { startActivity(i); } catch (Exception e) { Toast.makeText(this, e.getMessage(), Toast.LENGTH_LONG).show(); }
        });
        setContentView(lv);
    }
}
