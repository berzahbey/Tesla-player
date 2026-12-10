package nl.dedplay.teslaplayer.box;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.util.Log;

/**
 * Yedek başlatıcı: bazı kutularda (Çin ROM'ları) açılış olayı (BOOT_COMPLETED) uygulamaya hiç gelmiyor ya da
 * dakikalarca gecikiyor. Bu iş "kalıcı" olarak kaydedilir; Android onu yeniden başlatmadan sonra kendisi geri yükler
 * ve süresi geçtiği için hemen çalıştırır → bekçi (hotspot + sunucu) açılış olayı gelmese de başlar.
 * Bekçi çalıştıkça iş sürekli ileri ertelenir, yani kutu açıkken hiç çalışmaz.
 */
public class BootJob extends JobService {
    private static final int ID = 4711;

    static void arm(Context c) {
        try {
            JobScheduler js = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            JobInfo job = new JobInfo.Builder(ID, new ComponentName(c, BootJob.class))
                    .setPersisted(true)
                    .setMinimumLatency(90_000)
                    .setOverrideDeadline(120_000)
                    .build();
            js.schedule(job);
        } catch (Throwable t) {
            Log.w("TeslaPlayerBox", "Yedek başlatıcı kurulamadı: " + t.getMessage());
        }
    }

    @Override
    public boolean onStartJob(JobParameters params) {
        Log.i("TeslaPlayerBox", "Yedek başlatıcı çalıştı");
        KeeperService.start(this, "yedek başlatıcı");
        arm(this);
        return false;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }
}
