import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.railrelay.mobile',
  appName: 'RailRelay',
  webDir: 'dist',
  ios: { contentInset: 'automatic' },
  android: { allowMixedContent: false },
  plugins: {
    PushNotifications: {
      presentationOptions: ['badge', 'sound'],
    },
  },
};

export default config;
