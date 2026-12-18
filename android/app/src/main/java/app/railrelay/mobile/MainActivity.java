package app.railrelay.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.graphics.Color;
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
        registerChannel(
            manager,
            "railrelay_station_alarms",
            "Station Approach Reminders",
            "Local reminders scheduled before arrival at your selected station.",
            NotificationManager.IMPORTANCE_HIGH
        );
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
