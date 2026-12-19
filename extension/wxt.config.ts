import { defineConfig } from 'wxt';

export default defineConfig({
  manifestVersion: 3,
  manifest: ({ browser }) => ({
    name: 'X Feed Intelligence',
    short_name: 'XFI',
    version: '0.8.0',
    description: 'Save visible X feed posts locally while you browse. Read-only, private, with pause/resume and an offline demo.',
    icons: {
      16: 'icon-16.png',
      32: 'icon-32.png',
      48: 'icon-48.png',
      128: 'icon-128.png',
    },
    optional_host_permissions: ['https://x.com/*'],
    permissions: browser === 'firefox' ? ['alarms', 'downloads', 'storage'] : ['alarms', 'downloads', 'storage', 'offscreen'],
    ...(browser === 'firefox' ? {
      browser_specific_settings: {
        gecko: {
          id: '{3bca689a-468a-4cd7-aa08-d61a8a83ed39}',
          strict_min_version: '140.0',
          // A user-triggered local JSON export moves visible social content outside the browser.
          data_collection_permissions: {
            required: ['websiteContent', 'personallyIdentifyingInfo', 'personalCommunications'],
          },
        },
      },
    } : { minimum_chrome_version: '116' }),
    action: {
      default_title: 'Open X Feed Intelligence',
      default_popup: 'popup.html',
    },
  }),
});
