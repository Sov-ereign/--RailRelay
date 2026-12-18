import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.railrelay.mobile',
  appName: 'RailRelay',
  webDir: 'dist',
  ios: { contentInset: 'automatic' },
  android: { allowMixedContent: false },
  plugins: {
    LocalNotifications: {
      smallIcon: 'ic_stat_railrelay',
      iconColor: '#1b286b',
      sound: 'railrelay_loud_train_alert.wav',
      presentationOptions: ['badge', 'sound', 'banner', 'list'],
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound'],
    },
  },
};

export default config;
