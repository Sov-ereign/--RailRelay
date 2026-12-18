package app.railrelay.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ContentResolver;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        createNotificationChannels();
    }

    private void createNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) {
            return;
        }

        registerChannel(
            manager,
            "railrelay_risk_critical",
            "Critical Connection Alerts",
            "Urgent alerts for missed connections, high transfer risk, and major delay surges.",
            NotificationManager.IMPORTANCE_HIGH
        );
        registerChannel(
            manager,
            "railrelay_risk_updates",
            "Connection & Delay Updates",
            "Updates for moderate transfer risk and recovered connections.",
            NotificationManager.IMPORTANCE_DEFAULT
        );
        // Remove the legacy silent/default station alarm channel so upgraded installs pick up the loud alarm sound.
        manager.deleteNotificationChannel("railrelay_station_alarms");

        Uri alarmSoundUri = Uri.parse(
            ContentResolver.SCHEME_ANDROID_RESOURCE + "://" + getPackageName() + "/raw/railrelay_loud_train_alert"
        );
        AudioAttributes alarmAudioAttributes = new AudioAttributes.Builder()
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .setUsage(AudioAttributes.USAGE_ALARM)
            .build();

        NotificationChannel alarmChannel = new NotificationChannel(
            "railrelay_station_alarms_v2",
            "Station Approach Alarms",
            NotificationManager.IMPORTANCE_HIGH
        );
        alarmChannel.setDescription("Loud alarm alerts triggered before arrival at your selected station.");
        alarmChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        alarmChannel.enableVibration(true);
        alarmChannel.setVibrationPattern(new long[] { 0, 500, 250, 500, 250, 500 });
        alarmChannel.enableLights(true);
        alarmChannel.setLightColor(Color.parseColor("#C7F36B"));
        alarmChannel.setSound(alarmSoundUri, alarmAudioAttributes);
        manager.createNotificationChannel(alarmChannel);
    }

    private void registerChannel(
        NotificationManager manager,
        String id,
        String name,
        String description,
        int importance
    ) {
        NotificationChannel channel = new NotificationChannel(id, name, importance);
        channel.setDescription(description);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        channel.enableVibration(true);
        channel.enableLights(true);
        channel.setLightColor(Color.parseColor("#C7F36B"));
        manager.createNotificationChannel(channel);
    }
}
