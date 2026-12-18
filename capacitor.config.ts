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
      iconColor: '#C7F36B',
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound'],
    },
  },
};

export default config;
